// lambda/discussions — notifications for the messages of intent discussions.
// This module is a producer: it publishes notification requests to the event
// bus of the platform (lambda/shared/notification-publisher.js). It does not
// write to the notification store and reads no notification setting; the
// writer of the store does both (lambda/shared/notification-ingest.js).
//
// A saved message gives two requests. Both are registered notification types
// (lambda/shared/notification-registry.js), which say how a record is stored,
// how it reads in the inbox and where it leads:
//   mention  for every mentioned member, for that message. Its record is
//            created once and never changed by a later message.
//   reply    for every member who is not the author and is not mentioned in
//            the message. Its record is one per member and thread and always
//            shows the latest reply. A completed Quorum answer is a reply for
//            every member, the one who asked included.
//
// Every publish works from what is stored at that moment: the message is read
// again, and the members of the space are read again. A redacted message gives
// requests without message text; a message that is gone gives none.
//
// Who is to be notified is decided here. Whether a member gets the record is
// decided by the writer: a member who has switched the type off gets none,
// and neither does a person who is no longer a member when the request is
// handled.
//
// Redaction. The records of a message hold an excerpt of it. When the message
// is redacted, this module asks the writer to take the text out of them as
// well: out of its mention records, and out of the reply record of every
// member whose record still shows this message. A reply record that shows a
// later reply is not touched.
//
// Durability. Before a message is written, a marker is put in the locks table.
// The post request publishes after its broadcast and clears the marker.
//
// Publishing a new notification is best effort, and is tried once. A publish
// has a deadline (lambda/shared/notification-publisher.js), so a bus that
// does not answer holds a post for that long and no longer. What the bus did
// not take is given up: it is logged, the marker is cleared all the same, and
// the notifications of that message are lost. A post never fails because of
// them.
//
// The marker stays when the request ended before it published (a crash), or
// when it could not read what to publish. The scheduled recovery pass
// publishes then, once as well. A Quorum answer is completed outside this
// service, so its marker is always settled by the pass, once the answer is
// complete. Publishing again is safe: the writer creates a mention record
// once and replaces a reply record with a newer reply only.
//
// A redaction has a marker of its own, put before the message is redacted. The
// redact request publishes the requests right away. The bus does not keep
// the order of its events, and a request that was published before the
// redaction, with the text, can still be on its way to the writer. The marker
// therefore stays until the requests of the redaction were published once
// more, at least NOTIFICATION_REDACTION_REPEAT_SECONDS after the redaction:
// by then, a request from before it was written or was given up. A request
// that was given up and is handled again later is written without its
// excerpt (lambda/shared/notification-ingest.js). The requests of a redaction
// are not given up: while the bus does not take them, the marker stays and
// the pass publishes them again.
//
// Removal. The records a member has of a space are deleted when the member is
// removed from it. The members route does that, not this module
// (lambda/shared/remove-space-member.js).
//
// No log line of this module holds message text, an excerpt or a name.

import { randomUUID } from 'node:crypto';
import { DeleteCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { notificationLine, withNotificationBody } from '../shared/notification-display.js';
import { NOTIFICATION_REPLACE_DISPLAY } from '../shared/notification-message.js';
import { createNotificationPublisher } from '../shared/notification-publisher.js';
import { DISCUSSION_MENTION_TYPE, DISCUSSION_REPLY_TYPE } from '../shared/notification-registry.js';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NOTIFICATION_TARGET_MAX_BYTES,
} from '../shared/notification-store-record.js';
import { ddb, eventBridge, query, locksTable, notificationRequestBus } from './clients.js';
import {
  MENTION_EXCERPT_LENGTH,
  NOTIFICATION_ASSIST_WAIT_SECONDS,
  NOTIFICATION_AUTHOR_NAME_LENGTH,
  NOTIFICATION_MARKER_DELAY_SECONDS,
  NOTIFICATION_REDACTION_REPEAT_SECONDS,
  NOTIFICATION_RETRY_BASE_SECONDS,
  NOTIFICATION_RETRY_MAX_SECONDS,
  NOTIFICATION_TITLE_LENGTH,
  PENDING_NOTIFICATIONS_INDEX,
  PENDING_NOTIFICATION_ATTRIBUTE,
  PENDING_NOTIFICATION_DUE_ATTRIBUTE,
} from './constants.js';
import {
  fetchDiscussionInScope,
  fetchIntentTitle,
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

// ─── Notification content ───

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

// What the thread of a message is about, and the start of a long message. A
// redacted message gives no body.
const withContext = (display, { message, discussion, intentTitle }) => {
  const threadTitle =
    getVal(discussion, 'entity_type') === 'intent'
      ? ''
      : notificationLine(getVal(discussion, 'entity_title'), NOTIFICATION_TITLE_LENGTH);
  const title = notificationLine(intentTitle, NOTIFICATION_TITLE_LENGTH);
  return withNotificationBody(
    {
      ...display,
      ...(title ? { intentTitle: title } : {}),
      ...(threadTitle ? { threadTitle } : {}),
    },
    message.redacted ? '' : message.content,
  );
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

// ─── Publishing the notifications of one message ───

let cachedPublisher;
const notificationPublisher = () => {
  const busName = notificationRequestBus();
  if (cachedPublisher?.busName !== busName) {
    cachedPublisher = {
      busName,
      publisher: createNotificationPublisher({ eventBridge, busName }),
    };
  }
  return cachedPublisher.publisher;
};

const errorFields = (error) => ({
  errorName: error?.name,
  ...(error?.code ? { errorCode: error.code } : {}),
  ...(error?.field ? { errorField: error.field, errorReason: error.reason } : {}),
  ...(error?.failed ? { failed: error.failed } : {}),
  ...(error?.cause?.name ? { causeName: error.cause.name } : {}),
});

const idsOf = ({ intentId, discussionId, messageId }) => ({ intentId, discussionId, messageId });

const SETTLED = { status: 'settled' };
const WAITING = { status: 'waiting' };

// Publishes the notification requests of one message as the message, its
// thread and the space are stored now. With `redaction`, the requests take the
// message text out of the records that show the message instead, and create
// none. Resolves to `{ status }`:
//   settled     nothing is left to publish: the bus took the requests, the
//               message gives none (it is gone, or it is a failed answer), or
//               its requests are given up (they are not valid and never will
//               be, or they are the requests of a new notification and the
//               bus did not take them)
//   waiting     a Quorum answer that is still running
//   incomplete  the bus did not take every request of a redaction; a later
//               run publishes them again
// A failed read rejects.
const publishMessageNotifications = async (ids, { projectId, discussion } = {}) => {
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
  const members = [...new Set(await query((g) => fetchProjectMemberIds(g, spaceId)))].filter(
    (userId) => userId !== authorId,
  );
  const mentions = new Set(message.mentions);
  const content = {
    projectId: spaceId,
    intentId,
    target: recordTarget(thread, discussionId, messageId),
    display: redaction
      ? recordDisplay(message)
      : withContext(recordDisplay(message), {
          message,
          discussion: thread,
          intentTitle: await query((g) => fetchIntentTitle(g, intentId)),
        }),
  };

  const mention = {
    eventType: DISCUSSION_MENTION_TYPE,
    sourceEventId: mentionSourceEventId(discussionId, messageId),
  };
  const reply = {
    eventType: DISCUSSION_REPLY_TYPE,
    sourceEventId: replySourceEventId(discussionId),
    occurrenceId: messageId,
    recipients: members.filter((userId) => !mentions.has(userId)),
  };
  const requests = redaction
    ? [
        {
          ...mention,
          action: NOTIFICATION_REPLACE_DISPLAY,
          // The display content of a redacted message holds no message text.
          display: content.display,
          // A mention record can be with a person who is no longer a member
          // of the space: the records of a deleted user stay until they expire.
          recipients: message.mentions.filter((userId) => userId !== authorId),
        },
        { ...reply, action: NOTIFICATION_REPLACE_DISPLAY, display: content.display },
      ]
    : [
        {
          ...content,
          ...mention,
          recipients: members.filter((userId) => mentions.has(userId)),
        },
        {
          ...content,
          ...reply,
          occurredAt: Date.parse(
            fromQuorum ? answerCompletedAt(vertex, message) : message.createdAt,
          ),
        },
      ];

  try {
    await notificationPublisher().publish(requests);
  } catch (error) {
    // A request that is not valid is not valid in any later run either. A new
    // notification is best effort: what the bus did not take, or did not
    // answer for by the deadline, is given up. Only the requests of a
    // redaction are published again.
    const rejected = error?.code === NOTIFICATION_STORE_VALIDATION_ERROR;
    const dropped = rejected || !redaction;
    logger.error('Discussion notifications not published', {
      event: 'DiscussionNotificationPublishFailed',
      projectId: spaceId,
      ...idsOf(ids),
      operation: 'publish',
      rejected,
      dropped,
      ...errorFields(error),
    });
    return dropped ? SETTLED : { status: 'incomplete' };
  }
  return SETTLED;
};

// ─── Markers (locks table) ───

const notificationsEnabled = (scope) =>
  scope?.kind === 'intent' && Boolean(notificationRequestBus());

// Puts the marker of a message that is about to be written, or of a Quorum
// answer that is about to start. Resolves to the marker, or to `null` when
// this scope gives no notifications (a v1 sprint, or no bus configured).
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

// Makes the marker due again: at `dueAt`, or after the delay of a failed
// attempt.
const rearmMarker = (marker, dueAt) => {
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
        ':dueAt': dueAt ?? nowSeconds() + delay,
        ':attempts': dueAt === undefined ? attempts + 1 : attempts,
        ':token': marker.markerToken,
      },
    }),
  );
};

const logPublishFailure = (ids, operation, error) =>
  logger.error('Discussion notifications not published', {
    event: 'DiscussionNotificationPublishFailed',
    ...idsOf(ids),
    operation,
    ...errorFields(error),
  });

// What happens to a marker whose requests the bus took. It is cleared; the
// marker of a redaction is cleared by a publish that is late enough to be the
// last one, and is made due at that time by an earlier one. Resolves to what
// was done.
const settlePublished = async (marker) => {
  const repeatAt = marker.redaction
    ? (marker.markedAt ?? 0) + NOTIFICATION_REDACTION_REPEAT_SECONDS
    : 0;
  if (nowSeconds() < repeatAt) {
    await rearmMarker(marker, repeatAt);
    return 'rearmed';
  }
  await clearMarker(marker);
  return 'cleared';
};

// ─── The post request ───

// Publishes the notifications of a message the request has just saved, and
// settles the marker: when the bus took them, and when it did not and they
// are given up. Never rejects, and a bus that does not answer holds it for
// the deadline of a publish at most: the post answers as it does without
// this step. The marker stays for the recovery pass when the message could
// not be read, and for the requests of a redaction the bus did not take.
export const publishPostedMessageNotifications = async (marker, { projectId, discussion }) => {
  if (!marker) return;
  try {
    const { status } = await publishMessageNotifications(marker, { projectId, discussion });
    if (status !== 'settled') return;
  } catch (error) {
    logPublishFailure(marker, 'read', error);
    return;
  }
  try {
    await settlePublished(marker);
  } catch (error) {
    logPublishFailure(marker, marker.redaction ? 'rearmMarker' : 'clearMarker', error);
  }
};

// ─── The redact request ───

// Puts the marker of a message that is about to be redacted. Resolves and
// rejects as markPendingNotification does: the caller must not redact the
// message without its marker.
export const markPendingRedaction = (scope, discussionId, messageId) =>
  markPendingNotification(scope, discussionId, messageId, { redaction: true });

// Publishes the requests that take the message text out of the records of a
// message the request has just redacted. Never rejects. The marker stays: the
// recovery pass publishes the requests once more and clears it.
export const withdrawRedactedMessageText = (marker, context) =>
  publishPostedMessageNotifications(marker, context);

// ─── The recovery pass ───

const settleMarker = async (marker) => {
  let status;
  try {
    ({ status } = await publishMessageNotifications(marker));
  } catch (error) {
    logPublishFailure(marker, 'read', error);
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
  if (status === 'settled') return settlePublished(marker);
  await rearmMarker(marker);
  return 'rearmed';
};

// Settles the markers that are due: publishes the notifications of each
// message and clears its marker, or makes the marker due again later. Stops
// when the time budget is used; the markers that are left are due at the next
// pass. Resolves to the counts of the pass. A failure of the locks table
// rejects.
export const recoverPendingNotifications = async ({ timeBudgetMs }) => {
  const deadline = Date.now() + timeBudgetMs;
  const summary = { due: 0, cleared: 0, rearmed: 0 };
  if (!notificationRequestBus()) {
    throw new Error('NOTIFICATION_REQUEST_BUS is not configured');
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
      const outcome = await settleMarker(marker);
      summary[outcome] += 1;
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return summary;
};
