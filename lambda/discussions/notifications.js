// lambda/discussions — notification records for the messages of intent
// discussions, stored in the notification store (lambda/shared/notification-store.js).
//
// A saved message gives two kinds of record. Both are registered notification
// types (lambda/shared/notification-registry.js), which say how a record reads
// in the inbox and where it leads:
//   mention  one record per mentioned member, for that message. It is created
//            once and never changed by a later message.
//   reply    one record per member and thread, which always shows the latest
//            reply. Every member who is not the author and is not mentioned in
//            the message has it. A completed Quorum answer is a reply for
//            every member, the one who asked included.
//
// Every write works from what is stored at that moment: the message is read
// again, and the members of the space are read again. A redacted message gives
// records without message text; a message that is gone gives none.
//
// Redaction. The records of a message hold an excerpt of it. When the message
// is redacted, the text is taken out of them as well: out of its mention
// records, and out of the reply record of every member whose record still
// shows this message. A reply record that shows a later reply is not touched.
//
// A record is written whatever the recipient has chosen in their notification
// settings: the settings choose the channels a record is delivered on, not
// whether it is in the inbox. The one setting this module reads is the
// retention period of the platform, which decides when a new record expires.
//
// Durability. Before a message is written, a marker is put in the locks table.
// The post request writes the records after its broadcast and clears the
// marker. When it could not (a crash, a failed write, no time left), the marker
// stays, and the scheduled recovery pass writes the records. A Quorum answer
// is completed outside this service, so its marker is always settled by the
// pass, once the answer is complete. Writing the records again is safe: a
// mention record is created once, and the reply record is replaced only by a
// newer reply.
//
// A redaction has a marker of its own, put before the message is redacted. The
// redact request takes the text out of the records right away and leaves the
// marker: the recovery pass does it once more and clears the marker. The
// second run reaches a record that was being written during the first one.
//
// Removal. The records a member has of a space are deleted when the member is
// removed from it. The members route does that, not this module
// (lambda/shared/remove-space-member.js).
//
// No log line of this module holds message text, an excerpt or a name.

import { randomUUID } from 'node:crypto';
import { DeleteCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { DISCUSSION_MENTION_TYPE, DISCUSSION_REPLY_TYPE } from '../shared/notification-registry.js';
import { createNotificationSettings } from '../shared/notification-settings.js';
import { createNotificationStore } from '../shared/notification-store.js';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NOTIFICATION_TARGET_MAX_BYTES,
  personalRecipientKey,
} from '../shared/notification-store-record.js';
import {
  ddb,
  query,
  locksTable,
  notificationSettingsTable,
  notificationStoreTable,
} from './clients.js';
import {
  MENTION_EXCERPT_LENGTH,
  NOTIFICATION_ASSIST_WAIT_SECONDS,
  NOTIFICATION_AUTHOR_NAME_LENGTH,
  NOTIFICATION_INLINE_BUDGET_MS,
  NOTIFICATION_MARKER_DELAY_SECONDS,
  NOTIFICATION_RETRY_BASE_SECONDS,
  NOTIFICATION_RETRY_MAX_SECONDS,
  NOTIFICATION_WRITE_CONCURRENCY,
  PENDING_NOTIFICATIONS_INDEX,
  PENDING_NOTIFICATION_ATTRIBUTE,
  PENDING_NOTIFICATION_DUE_ATTRIBUTE,
} from './constants.js';
import {
  fetchDiscussionInScope,
  fetchMessageInDiscussion,
  fetchProjectIdForIntent,
  fetchProjectMemberIds,
} from './data-access.js';
import { getVal, isConditionalCheckFailed, mapMessage, nowSeconds } from './mappers.js';
import { intentScope } from './scope.js';

const logger = new Logger({ persistentKeys: { component: 'discussions' } });

// Message IDs are unique within a discussion only, so both source events name
// the discussion. A mention is one event per message; the replies of a thread
// are one event, whose record shows the latest of them.
export const mentionSourceEventId = (discussionId, messageId) =>
  `${DISCUSSION_MENTION_TYPE}:${discussionId}:${messageId}`;
export const replySourceEventId = (discussionId) => `${DISCUSSION_REPLY_TYPE}:${discussionId}`;

const PENDING_PARTITION = 'discussion';
const markerKey = (discussionId, messageId) => `notify:${discussionId}:${messageId}`;
const redactionMarkerKey = (discussionId, messageId) =>
  `notify-redaction:${discussionId}:${messageId}`;

// ─── Record content ───

const isHighSurrogate = (unit) => unit >= 0xd800 && unit <= 0xdbff;

// The first `length` UTF-16 units of well-formed text, one unit fewer when the
// cut would fall between the two halves of a character.
const headOf = (text, length) =>
  text.slice(0, isHighSurrogate(text.charCodeAt(length - 1)) ? length - 1 : length);

// The excerpt rule of the mention toast: the text when it has at most 140
// characters, otherwise its first 140 characters and '…'; the file names when
// the message has no text. Unlike the toast, the result is always well-formed
// Unicode, which the store requires.
export const notificationExcerpt = ({ content, attachments }) => {
  const text = (
    content || attachments.map((attachment) => attachment.filename).join(', ')
  ).toWellFormed();
  return text.length > MENTION_EXCERPT_LENGTH ? `${headOf(text, MENTION_EXCERPT_LENGTH)}…` : text;
};

// A redacted message gives no message text: no excerpt and no file name.
const recordDisplay = (message) => {
  const display = {};
  const authorName = String(message.authorName ?? '').toWellFormed();
  if (authorName) {
    display.authorName =
      authorName.length > NOTIFICATION_AUTHOR_NAME_LENGTH
        ? headOf(authorName, NOTIFICATION_AUTHOR_NAME_LENGTH)
        : authorName;
  }
  const excerpt = message.redacted ? '' : notificationExcerpt(message);
  if (excerpt) display.excerpt = excerpt;
  return display;
};

const mapBytes = (map) =>
  Object.entries(map).reduce(
    (bytes, [name, value]) => bytes + Buffer.byteLength(name) + Buffer.byteLength(value),
    0,
  );

// What a client needs to open the message. The entity ID is the only part
// without a length limit; it is left out when the map would not fit the store.
const recordTarget = (discussion, discussionId, messageId) => {
  const target = { discussionId, messageId };
  const entityType = String(getVal(discussion, 'entity_type')).toWellFormed();
  const entityId = String(getVal(discussion, 'entity_id')).toWellFormed();
  if (entityType) target.entityType = entityType;
  if (entityId) target.entityId = entityId;
  if (mapBytes(target) > NOTIFICATION_TARGET_MAX_BYTES) delete target.entityId;
  return target;
};

// The time a Quorum answer was completed. It is stored with the answer, apart
// from its last update: a redaction changes the last update, and an answer
// that counted from there would replace a newer reply and be unread again. An
// answer completed by a runtime that does not store the time yet has its last
// update only. Once such an answer is redacted, the time it was asked for
// counts, which is before every later reply.
const answerCompletedAt = (vertex, message) =>
  getVal(vertex, 'assist_completed_at') ||
  (message.redacted ? message.createdAt : message.updatedAt);

// ─── Writing the records of one message ───

// The platform sets how long a record is kept. The settings library reads the
// period for the first record and keeps it for some minutes, so the records of
// one message share one read at most.
let cachedStore;
const notificationStore = () => {
  const tableName = notificationStoreTable();
  const settingsTableName = notificationSettingsTable();
  if (cachedStore?.tableName !== tableName || cachedStore.settingsTableName !== settingsTableName) {
    const settings = createNotificationSettings({ ddb, tableName: settingsTableName });
    cachedStore = {
      tableName,
      settingsTableName,
      store: createNotificationStore({ ddb, tableName, retentionDays: settings.retentionDays }),
    };
  }
  return cachedStore.store;
};

const errorFields = (error) => ({
  errorName: error?.name,
  ...(error?.code ? { errorCode: error.code } : {}),
  ...(error?.field ? { errorField: error.field, errorReason: error.reason } : {}),
  ...(error?.cause?.name ? { causeName: error.cause.name } : {}),
});

const idsOf = ({ intentId, discussionId, messageId }) => ({ intentId, discussionId, messageId });

const SETTLED = { status: 'settled' };
const WAITING = { status: 'waiting' };

// Writes the records of one message as the message, its thread and the space
// are stored now. With `redaction`, it takes the message text out of the
// records that show the message instead, and creates none. Resolves to
// `{ status }`:
//   settled     nothing is left to write: every record is stored, or the
//               message gives none (it is gone, or it is a failed answer)
//   waiting     a Quorum answer that is still running
//   incomplete  a write failed or the time ran out; a later run completes it
// A failed read rejects.
const recordMessageNotifications = async (ids, { projectId, discussion, deadline }) => {
  const { intentId, discussionId, messageId, redaction = false } = ids;
  const spaceId = projectId ?? (await query((g) => fetchProjectIdForIntent(g, intentId)));
  if (!spaceId) return SETTLED;
  const thread =
    discussion ??
    (await query((g) => fetchDiscussionInScope(g, intentScope(intentId, spaceId), discussionId)));
  if (!thread) return SETTLED;
  const vertex = await query((g) => fetchMessageInDiscussion(g, discussionId, messageId));
  if (!vertex) return SETTLED;

  const message = mapMessage(vertex);
  const fromQuorum = message.authorType === 'agent';
  if (redaction) {
    // The marker precedes the redaction: without it, no text was purged.
    if (!message.redacted) return SETTLED;
  } else {
    if (fromQuorum && message.assistStatus === 'running') return WAITING;
    if (fromQuorum && message.assistStatus === 'failed') return SETTLED;
  }

  // A Quorum answer has no member as its author, and counts from the time it
  // was completed.
  const authorId = fromQuorum ? null : message.authorId;
  const occurredAt = Date.parse(
    fromQuorum ? answerCompletedAt(vertex, message) : message.createdAt,
  );
  const members = [...new Set(await query((g) => fetchProjectMemberIds(g, spaceId)))].filter(
    (userId) => userId !== authorId,
  );
  const mentions = new Set(message.mentions);
  const recipients = members.map((userId) => ({
    userId,
    kind: mentions.has(userId) ? 'mention' : 'reply',
  }));
  if (redaction) {
    // A mention record can be with a person who is no longer a member of the
    // space: the records of a deleted user stay until they expire.
    const left = message.mentions.filter(
      (userId) => userId !== authorId && !members.includes(userId),
    );
    recipients.push(...[...new Set(left)].map((userId) => ({ userId, kind: 'mention' })));
  }

  const store = notificationStore();
  const content = {
    projectId: spaceId,
    intentId,
    target: recordTarget(thread, discussionId, messageId),
    display: recordDisplay(message),
  };
  // The display content of a redacted message holds no message text.
  const withdraw = ({ userId, kind }) =>
    store.replaceNotificationDisplay({
      recipientKey: personalRecipientKey(userId),
      display: content.display,
      ...(kind === 'mention'
        ? { sourceEventId: mentionSourceEventId(discussionId, messageId) }
        : { sourceEventId: replySourceEventId(discussionId), occurrenceId: messageId }),
    });
  const create = ({ userId, kind }) =>
    kind === 'mention'
      ? store.createNotification({
          ...content,
          recipientKey: personalRecipientKey(userId),
          sourceEventId: mentionSourceEventId(discussionId, messageId),
          eventType: DISCUSSION_MENTION_TYPE,
        })
      : store.putLatestNotification({
          ...content,
          recipientKey: personalRecipientKey(userId),
          sourceEventId: replySourceEventId(discussionId),
          eventType: DISCUSSION_REPLY_TYPE,
          occurredAt,
          occurrenceId: messageId,
        });
  const write = redaction ? withdraw : create;

  const failures = { mention: [], reply: [] };
  let next = 0;
  const worker = async () => {
    while (next < recipients.length && Date.now() < deadline) {
      const recipient = recipients[next];
      next += 1;
      try {
        await write(recipient);
      } catch (error) {
        failures[recipient.kind].push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: NOTIFICATION_WRITE_CONCURRENCY }, worker));

  let retry = next < recipients.length;
  for (const [kind, errors] of Object.entries(failures)) {
    if (errors.length === 0) continue;
    // A request the store rejects is rejected again by every later run.
    const rejected = errors.filter((error) => error?.code === NOTIFICATION_STORE_VALIDATION_ERROR);
    if (rejected.length < errors.length) retry = true;
    const [first] = errors;
    logger.error('Discussion notification writes failed', {
      event: 'DiscussionNotificationWriteFailed',
      projectId: spaceId,
      ...idsOf(ids),
      kind,
      operation: first?.operation ?? (kind === 'mention' ? 'create' : 'putLatest'),
      failed: errors.length,
      rejected: rejected.length,
      ...errorFields(first),
    });
  }
  if (next < recipients.length) {
    logger.warn('Discussion notification writes left to recovery', {
      event: 'DiscussionNotificationWritesDeferred',
      projectId: spaceId,
      ...idsOf(ids),
      remaining: recipients.length - next,
    });
  }
  return retry ? { status: 'incomplete' } : SETTLED;
};

// ─── Markers (locks table) ───

const notificationsEnabled = (scope) =>
  scope?.kind === 'intent' && Boolean(notificationStoreTable());

// Puts the marker of a message that is about to be written, or of a Quorum
// answer that is about to start. Resolves to the marker, or to `null` when no
// records are stored for this scope (a v1 sprint, or no table configured).
// A failure rejects: the caller must not write the message without its marker.
export const markPendingNotification = async (
  scope,
  discussionId,
  messageId,
  { redaction = false } = {},
) => {
  if (!notificationsEnabled(scope)) return null;
  const now = nowSeconds();
  const marker = {
    lockId: (redaction ? redactionMarkerKey : markerKey)(discussionId, messageId),
    kind: 'notification',
    ...(redaction ? { redaction: true } : {}),
    [PENDING_NOTIFICATION_ATTRIBUTE]: PENDING_PARTITION,
    [PENDING_NOTIFICATION_DUE_ATTRIBUTE]: now + NOTIFICATION_MARKER_DELAY_SECONDS,
    intentId: scope.rootId,
    discussionId,
    messageId,
    markerToken: randomUUID(),
    attempts: 0,
    markedAt: now,
  };
  await ddb.send(new PutCommand({ TableName: locksTable(), Item: marker }));
  return marker;
};

// Both changes of a marker apply to the marker that was read only: a newer
// marker of the same message (a retried answer, a taken-over post) is kept.
const sendForMarker = async (command) => {
  try {
    await ddb.send(command);
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;
  }
};

const clearMarker = (marker) =>
  sendForMarker(
    new DeleteCommand({
      TableName: locksTable(),
      Key: { lockId: marker.lockId },
      ConditionExpression: '#markerToken = :token',
      ExpressionAttributeNames: { '#markerToken': 'markerToken' },
      ExpressionAttributeValues: { ':token': marker.markerToken },
    }),
  );

const rearmMarker = (marker) => {
  const attempts = Number.isInteger(marker.attempts) ? marker.attempts : 0;
  const delay = Math.min(
    NOTIFICATION_RETRY_BASE_SECONDS * 2 ** Math.min(attempts, 16),
    NOTIFICATION_RETRY_MAX_SECONDS,
  );
  return sendForMarker(
    new UpdateCommand({
      TableName: locksTable(),
      Key: { lockId: marker.lockId },
      UpdateExpression: 'SET #dueAt = :dueAt, #attempts = :attempts',
      ConditionExpression: '#markerToken = :token',
      ExpressionAttributeNames: {
        '#dueAt': PENDING_NOTIFICATION_DUE_ATTRIBUTE,
        '#attempts': 'attempts',
        '#markerToken': 'markerToken',
      },
      ExpressionAttributeValues: {
        ':dueAt': nowSeconds() + delay,
        ':attempts': attempts + 1,
        ':token': marker.markerToken,
      },
    }),
  );
};

const logRecordingFailure = (ids, operation, error) =>
  logger.error('Discussion notification recording failed', {
    event: 'DiscussionNotificationWriteFailed',
    ...idsOf(ids),
    kind: 'all',
    operation,
    ...errorFields(error),
  });

// ─── The post request ───

// Writes the records of a message the request has just saved, within a time
// budget, and clears the marker when nothing is left. Never rejects: whatever
// is missing afterwards is written by the recovery pass, and the post answers
// as it does without this step.
export const recordPostedMessageNotifications = async (marker, { projectId, discussion }) => {
  if (!marker) return;
  try {
    const { status } = await recordMessageNotifications(marker, {
      projectId,
      discussion,
      deadline: Date.now() + NOTIFICATION_INLINE_BUDGET_MS,
    });
    if (status !== 'settled') return;
  } catch (error) {
    logRecordingFailure(marker, 'read', error);
    return;
  }
  try {
    await clearMarker(marker);
  } catch (error) {
    logRecordingFailure(marker, 'clearMarker', error);
  }
};

// ─── The redact request ───

// Puts the marker of a message that is about to be redacted. Resolves and
// rejects as markPendingNotification does: the caller must not redact the
// message without its marker.
export const markPendingRedaction = (scope, discussionId, messageId) =>
  markPendingNotification(scope, discussionId, messageId, { redaction: true });

// Takes the message text out of the records of a message the request has just
// redacted, within a time budget. Never rejects. The marker stays: the
// recovery pass takes the text out once more and clears it.
export const withdrawRedactedMessageText = async (marker, { projectId, discussion }) => {
  if (!marker) return;
  try {
    await recordMessageNotifications(marker, {
      projectId,
      discussion,
      deadline: Date.now() + NOTIFICATION_INLINE_BUDGET_MS,
    });
  } catch (error) {
    logRecordingFailure(marker, 'read', error);
  }
};

// ─── The recovery pass ───

const settleMarker = async (marker, deadline) => {
  let status;
  try {
    ({ status } = await recordMessageNotifications(marker, { deadline }));
  } catch (error) {
    logRecordingFailure(marker, 'read', error);
    status = 'incomplete';
  }
  if (
    status === 'waiting' &&
    nowSeconds() - (marker.markedAt ?? 0) > NOTIFICATION_ASSIST_WAIT_SECONDS
  ) {
    logger.warn('Discussion notification marker of an answer that never completed cleared', {
      event: 'DiscussionNotificationAnswerAbandoned',
      ...idsOf(marker),
    });
    status = 'settled';
  }
  if (status === 'settled') {
    await clearMarker(marker);
    return 'cleared';
  }
  await rearmMarker(marker);
  return 'rearmed';
};

// Settles the markers that are due: writes the records of each message and
// clears its marker, or makes the marker due again later. Stops when the time
// budget is used; the markers that are left are due at the next pass. Resolves
// to the counts of the pass. A failure of the locks table rejects.
export const recoverPendingNotifications = async ({ timeBudgetMs }) => {
  const deadline = Date.now() + timeBudgetMs;
  const summary = { due: 0, cleared: 0, rearmed: 0 };
  if (!notificationStoreTable()) {
    throw new Error('NOTIFICATION_STORE_TABLE is not configured');
  }
  if (!notificationSettingsTable()) {
    throw new Error('NOTIFICATION_SETTINGS_TABLE is not configured');
  }
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: locksTable(),
        IndexName: PENDING_NOTIFICATIONS_INDEX,
        KeyConditionExpression: '#pending = :pending AND #dueAt <= :now',
        ExpressionAttributeNames: {
          '#pending': PENDING_NOTIFICATION_ATTRIBUTE,
          '#dueAt': PENDING_NOTIFICATION_DUE_ATTRIBUTE,
        },
        ExpressionAttributeValues: { ':pending': PENDING_PARTITION, ':now': nowSeconds() },
        Limit: 100,
        ExclusiveStartKey,
      }),
    );
    for (const marker of page.Items ?? []) {
      if (Date.now() >= deadline) return summary;
      summary.due += 1;
      const outcome = await settleMarker(marker, deadline);
      summary[outcome] += 1;
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return summary;
};
