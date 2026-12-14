// The writer of the notification store: it takes one message
// (lambda/shared/notification-message.js) and writes the records of its
// recipients. Every producer publishes its messages to the event bus of the
// platform (lambda/shared/notification-publisher.js), so every notification
// is handled here, the same way:
//   - the type must be registered (lambda/shared/notification-registry.js);
//   - a recipient who has switched the type off gets no record
//     (lambda/shared/notification-settings.js);
//   - a record is kept for the retention period of the platform;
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
// This is a library and writes no log line. lambda/notification-ingest runs
// it on the events of the bus.
import {
  NOTIFICATION_REPLACE_DISPLAY,
  displayReplacementOf,
  parseNotificationMessage,
  recordRequestOf,
} from './notification-message.js';
import { NOTIFICATION_STORAGE, notificationTypes } from './notification-registry.js';
import { createNotificationSettings } from './notification-settings.js';
import { createNotificationStore } from './notification-store.js';
import { notificationValidationError } from './notification-store-record.js';

export const NOTIFICATION_INGEST_FAILURE = 'NOTIFICATION_INGEST_FAILURE';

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

// `ddb` is a DynamoDB document client. The two tables are the notification
// store and the notification settings; by default the ones the environment
// names. `types` is the registry of notification types; the registered ones
// unless a test supplies its own.
export const createNotificationIngest = (options = {}) => {
  const {
    ddb,
    storeTableName = process.env.NOTIFICATION_STORE_TABLE,
    settingsTableName = process.env.NOTIFICATION_SETTINGS_TABLE,
    types = notificationTypes,
    clock,
  } = options;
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
  // Resolves to `{ recipients, written }`: the number of people the message
  // names and the number of them a record was written for or was stored
  // already. A display replacement resolves to `{ recipients, replaced }`, the
  // number of them whose record was changed. Throws a validation error for
  // a value that is not a message and for a type that is not registered, a
  // storage failure when the settings cannot be read, and a
  // NotificationIngestError when a record was not written.
  const ingest = async (message) => {
    const { action, content, recipients } = parseNotificationMessage(message);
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

    const enabled = await settings.enabledRecipients({
      userIds: recipients,
      eventType: type.id,
    });
    await writeAll(enabled, (userId) => {
      const request = recordRequestOf(content, userId);
      return type.storage === NOTIFICATION_STORAGE.LATEST
        ? store.putLatestNotification(request)
        : store.createNotification(request);
    });
    return { recipients: recipients.length, written: enabled.length };
  };

  return { ingest };
};
