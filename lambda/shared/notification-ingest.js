// The writer of the notification store: it takes one message
// (lambda/shared/notification-message.js) and writes the records of its
// recipients. Every producer publishes its messages to the event bus of the
// platform (lambda/shared/notification-publisher.js), so every notification
// is handled here, the same way:
//   - the type must be registered (lambda/shared/notification-registry.js);
//   - a recipient who is no longer a member of the space of the notification
//     gets no record (lambda/shared/space-membership.js): a producer names
//     the members at the time of its request, and a request can be handled
//     much later, from the dead-letter queue for example. A message that
//     names no space is refused, as no recipient is a member of it;
//   - a recipient who has switched the type off gets no record
//     (lambda/shared/notification-settings.js);
//   - a record is kept for the retention period of the platform, from the
//     time of its event: the time the bus took the message, or the time of
//     the occurrence for a type stored as `latest`. So a message that is
//     handled late does not show as new. A record is never dated after it is
//     written: mark all read would skip it until that time. The bus gives
//     its time to the second, so it dates only the records that are stored
//     once: two occurrences of the same second would tie on it;
//   - the type says how its records are stored: once per source event, or as
//     the latest occurrence of it.
//
// A message can ask for the display content of stored records to be replaced
// instead (a producer whose text was purged at its source). It creates no
// record and is not a matter of the settings: a record that was written while
// its type was switched on is changed whatever the recipient chose since.
//
// Handling a message again is safe: a record that is stored once is created
// once, a record of the latest occurrence is replaced by a newer occurrence
// only, and a display replacement gives the same content again. A message is
// therefore either handled completely, or it fails and is handled again.
//
// A message that is handled late is written without its excerpt. The excerpt
// quotes the source of the notification, and that text can be purged there
// while the message is on its way (a discussion message that is redacted). A
// producer publishes its display replacement once more, later than
// NOTIFICATION_MESSAGE_FRESH_SECONDS after the purge, so a message that is
// handled within that time of its publication is corrected afterwards. An
// older one would bring the text back for good: it is one that was given up
// and is handled again by hand, from the dead-letter queue. Its recipients
// get the notification and not the text.
//
// This is a library and writes no log line. lambda/notification-ingest runs
// it on the events of the bus.
import {
  NOTIFICATION_REPLACE_DISPLAY,
  displayReplacementOf,
  parseNotificationMessage,
  recordRequestOf,
  requireSpaceOf,
} from './notification-message.js';
import { NOTIFICATION_STORAGE, notificationTypes } from './notification-registry.js';
import { createNotificationSettings } from './notification-settings.js';
import { createNotificationStore } from './notification-store.js';
import { notificationValidationError, spaceRecipientKey } from './notification-store-record.js';
import { membershipStore } from './space-membership.js';

export const NOTIFICATION_INGEST_FAILURE = 'NOTIFICATION_INGEST_FAILURE';

// How long after it was published a message is written with its excerpt. The
// bus and the function try a message for less than this time
// (terraform/modules/api/lambda/notification-ingest.tf), so nothing they
// hand over is older. A producer whose text can be purged repeats its display
// replacement after a longer time (NOTIFICATION_REDACTION_REPEAT_SECONDS of
// lambda/discussions). scripts/test/terraform-hardening.test.mjs compares
// the three.
export const NOTIFICATION_MESSAGE_FRESH_SECONDS = 960;

// The number of record writes of one message that are in flight at one time.
const WRITE_CONCURRENCY = 25;

// Some records of a message were not written. `failed` is their number and
// `cause` the first failure, an error of the notification store. Its message
// holds no value of the notification.
export class NotificationIngestError extends Error {
  constructor(failed, cause) {
    super('Notification records were not written', { cause });
    this.name = 'NotificationIngestError';
    this.code = NOTIFICATION_INGEST_FAILURE;
    this.failed = failed;
  }
}

// The content of a message without the text that quotes its source: the
// excerpt, and the longer body.
const withoutExcerpt = ({ display, ...content }) => {
  const { excerpt: _excerpt, body: _body, ...kept } = display ?? {};
  return Object.keys(kept).length > 0 ? { ...content, display: kept } : content;
};

// The time a record that is stored once is dated by: when the bus took its
// message, or the time of the write for an event that names no time or a
// later one.
const latestRecordTime = (publishedAt, now) =>
  Number.isSafeInteger(publishedAt) ? Math.min(publishedAt, now) : now;

// The time of an occurrence, or `limit` when the occurrence names a later
// one. A value that is no time is left for the store to refuse.
const notAfter = (occurredAt, limit) =>
  Number.isSafeInteger(occurredAt) ? Math.min(occurredAt, limit) : occurredAt;

// `ddb` is a DynamoDB document client. The two tables are the notification
// store and the notification settings; by default the ones the environment
// names. `types` is the registry of notification types; the registered ones
// unless a test supplies its own.
export const createNotificationIngest = (options = {}) => {
  const {
    ddb,
    storeTableName = process.env.NOTIFICATION_STORE_TABLE,
    settingsTableName = process.env.NOTIFICATION_SETTINGS_TABLE,
    memberships = membershipStore,
    types = notificationTypes,
    clock,
  } = options;
  const now = clock ?? (() => Date.now());
  const settings = createNotificationSettings({ ddb, tableName: settingsTableName, types, clock });
  const store = createNotificationStore({
    ddb,
    tableName: storeTableName,
    retentionDays: settings.retentionDays,
    clock,
  });

  // Runs `write` for every one of `userIds`, a few at a time. Throws a
  // NotificationIngestError when a write failed.
  const writeAll = async (userIds, write) => {
    const failures = [];
    let next = 0;
    const worker = async () => {
      while (next < userIds.length) {
        const userId = userIds[next];
        next += 1;
        try {
          await write(userId);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: WRITE_CONCURRENCY }, worker));
    if (failures.length > 0) throw new NotificationIngestError(failures.length, failures[0]);
  };

  // Writes the records of one message, given as the detail of its event.
  // `publishedAt` is the time of that event in epoch milliseconds: a message
  // that is older than NOTIFICATION_MESSAGE_FRESH_SECONDS, or that has no
  // time, is written without its excerpt.
  // Resolves to `{ recipients, written, expired }`: the number of people the
  // message names, the number of them a record was written for or was stored
  // already, and the number of them who got no record because its retention
  // period is over: a message handled again from the dead-letter queue after
  // that period, for example. A display replacement resolves to
  // `{ recipients, replaced }`, the
  // number of them whose record was changed. Throws a validation error for
  // a value that is not a message, for a type that is not registered and for
  // a message that creates records and names no space, a
  // storage failure when the settings cannot be read, the error of the
  // membership store when the members cannot be read, and a
  // NotificationIngestError when a record was not written.
  const ingest = async (message, { publishedAt } = {}) => {
    const { action, content, recipients, audience } = parseNotificationMessage(message);
    if (audience === 'space') {
      const destinations = await settings.getSpaceDeliveryDestinations({
        spaceId: content.projectId,
        eventType: content.eventType,
      });
      if (destinations.length === 0) return { recipients: 1, written: 0, expired: 0 };
      const fresh = now() - publishedAt <= NOTIFICATION_MESSAGE_FRESH_SECONDS * 1000;
      const { expired } = await store.createNotification(
        {
          ...(fresh ? content : withoutExcerpt(content)),
          recipientKey: spaceRecipientKey(content.projectId),
        },
        { occurredAt: latestRecordTime(publishedAt, now()) },
      );
      return expired
        ? { recipients: 1, written: 0, expired: 1 }
        : { recipients: 1, written: 1, expired: 0 };
    }
    const type = types.get(content.eventType);
    if (!type) throw notificationValidationError('eventType', 'unknown_type');

    if (action === NOTIFICATION_REPLACE_DISPLAY) {
      let replaced = 0;
      await writeAll(recipients, async (userId) => {
        const changed = await store.replaceNotificationDisplay(
          displayReplacementOf(content, userId),
        );
        if (changed) replaced += 1;
      });
      return { recipients: recipients.length, replaced };
    }

    requireSpaceOf(content);
    // No time is no number, and so is not fresh.
    const fresh = now() - publishedAt <= NOTIFICATION_MESSAGE_FRESH_SECONDS * 1000;
    const stored = fresh ? content : withoutExcerpt(content);
    const recordTime = latestRecordTime(publishedAt, now());
    // A person who was removed from the space since the request was published
    // gets no record: their records of the space were deleted with the removal.
    const members = await memberships.membersAmong(content.projectId, recipients);
    const enabled = await settings.enabledRecipients({
      userIds: members,
      eventType: type.id,
    });
    let expired = 0;
    await writeAll(enabled, async (userId) => {
      const request = recordRequestOf(stored, userId);
      const result =
        type.storage === NOTIFICATION_STORAGE.LATEST
          ? await store.putLatestNotification({
              ...request,
              occurredAt: notAfter(request.occurredAt, now()),
            })
          : await store.createNotification(request, { occurredAt: recordTime });
      if (result.expired) expired += 1;
    });
    return { recipients: recipients.length, written: enabled.length - expired, expired };
  };

  return { ingest };
};
