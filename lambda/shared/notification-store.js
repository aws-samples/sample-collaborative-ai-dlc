// The durable notification store: create a notification once per source event
// and recipient, replace the record of a source event with its latest
// occurrence, replace the display content of a record, get a notification by
// its ID, list the notifications of a recipient, count the unread ones, mark
// one read, mark all read, claim and record a delivery attempt on a
// channel, and delete the records of a recipient that belong to one project.
// It is a library on the notification store table and writes no log line. The
// Discussions service writes to it: it creates mention records, puts the
// latest reply of a thread and withdraws the text of a redacted message
// (lambda/discussions/notifications.js). The notification service of a
// signed-in person reads it and records the read state
// (lambda/notifications). The members route deletes the records of a member
// who is removed from a space (lambda/shared/remove-space-member.js).
//
// A notification is one item, keyed by its recipient and its ID. The ID is
// derived from the recipient and the source event, so a second create of the
// same event for the same recipient meets the stored item and is answered with
// it. Two local secondary indexes serve the reads that are not by key: every
// record of a recipient by creation time (the listing) and the unread records
// only (the unread count).
//
// Requests per call. Nothing scans, and only the deletion for a project
// deletes.
//   create, new      1 conditional write
//   create, replay   1 refused write + 1 read
//   put latest       1 conditional write, and 1 read when it was refused
//   replace display  1 conditional write
//   get              1 read
//   list             1 query, and 1 more for every page size + 1 expired
//                    records it passes over
//   count unread     1 query on the unread index
//   mark read        1 conditional write, and 1 read when it was refused
//   mark all read    1 query on the unread index, and 1 conditional write per
//                    unread record
//   claim/record delivery  1 conditional write
//   delete project   1 query for every 100 records of the recipient, and
//                    1 conditional delete for every record of the project
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  decodeNotificationCursor,
  encodeNotificationCursor,
  validateDeliveryChannel,
  validateDeliveryOccurrence,
  validateDeliveryOutcome,
  validatePageSize,
} from './notification-store-inputs.js';
import {
  NOTIFICATION_CREATED_AT_INDEX,
  NOTIFICATION_PARTITION_KEY,
  NOTIFICATION_RECORD_VERSION,
  NOTIFICATION_RETENTION_DEFAULT_DAYS,
  NOTIFICATION_SORT_KEY,
  NOTIFICATION_UNREAD_ATTRIBUTE,
  NOTIFICATION_UNREAD_INDEX,
  buildLatestNotificationItem,
  buildNotificationItem,
  deriveNotificationId,
  isExpired,
  isNotificationId,
  isNotificationRetentionDays,
  isUsableRecipientKey,
  notificationStorageFailure,
  notificationValidationError,
  toNotificationRecord,
  validateCreateRequest,
  validateDisplayReplacement,
  validateLatestRequest,
  validateOccurredAt,
  validateOccurrenceId,
  validateProjectDeletion,
} from './notification-store-record.js';

// The records of a recipient that one query of the deletion for a project
// reads, and so the most deletes that are sent at once.
const DELETION_PAGE_SIZE = 100;

// True for a stored record that is not expired, false for an expired one and
// for a key that holds no item: a comparison with an absent attribute is
// false. As a write condition it therefore also keeps an update from creating
// an item.
const IS_ACTIVE = '#expiresAt > :now';

// The number of writes of mark all read that are in flight at one time.
const MARK_ALL_CONCURRENCY = 25;

// `retentionDays` is the period a new record is kept: a number of days, or a
// function that returns one (it may be asynchronous), so that a platform
// setting can supply it. The store keeps no setting. It asks for the period
// when it creates a record and at no other time: a record carries its own
// expiry from then on, so no read depends on the period.
export const createNotificationStore = (options = {}) => {
  const {
    ddb,
    tableName = process.env.NOTIFICATION_STORE_TABLE,
    retentionDays = NOTIFICATION_RETENTION_DEFAULT_DAYS,
    clock = () => Date.now(),
  } = options;
  if (!ddb) throw notificationValidationError('ddb', 'required');
  if (!tableName) throw notificationValidationError('tableName', 'required');
  if (typeof retentionDays !== 'function' && !isNotificationRetentionDays(retentionDays)) {
    throw notificationValidationError('retentionDays', 'out_of_range');
  }

  // A period that cannot be read or cannot be used fails the create: assuming
  // one would store a record with an expiry that nobody chose.
  const readRetentionDays = async () => {
    if (typeof retentionDays !== 'function') return retentionDays;
    let days;
    try {
      days = await retentionDays();
    } catch (cause) {
      throw notificationStorageFailure('readRetention', cause);
    }
    if (!isNotificationRetentionDays(days)) {
      throw notificationStorageFailure(
        'readRetention',
        new RangeError('The retention period is not usable'),
      );
    }
    return days;
  };

  // Sends one request. Resolves to `undefined` when the condition of a write
  // refused it; a refused write stores nothing.
  const send = async (command, operation) => {
    try {
      return await ddb.send(command);
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return undefined;
      throw notificationStorageFailure(operation, error);
    }
  };

  // The record of this ID for this recipient, or `null` when there is none:
  // never issued, of another recipient, or expired.
  const findActive = async ({ recipientKey, notificationId }, now, operation) => {
    const { Item } = await send(
      new GetCommand({
        TableName: tableName,
        Key: { recipientKey, notificationId },
        ConsistentRead: true,
      }),
      operation,
    );
    return Item && !isExpired(Item, now) ? toNotificationRecord(Item) : null;
  };

  // One conditional write of one part of a record. Resolves to the record as
  // it is stored after the write, or to `undefined` when the write was refused.
  const update = async ({ recipientKey, notificationId }, input, operation) => {
    const written = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: { recipientKey, notificationId },
        ...input,
        ReturnValues: 'ALL_NEW',
      }),
      operation,
    );
    return written && toNotificationRecord(written.Attributes);
  };

  // `occurredAt` is the time of the event the notification is about, in epoch
  // milliseconds. The record takes it as its creation time and starts its
  // retention period there, so a request that is handled late is not shown as
  // new; without it, the record takes the time of the call. An event whose
  // retention period is already over is not written.
  //
  // Resolves to `{ created: true, notification }` for a new notification and to
  // `{ created: false, notification }` otherwise, where `notification` is
  // the stored record, or `null` when there is none or it has expired. The
  // result also holds `expired: true` when the event was not written because
  // its retention period is over. A replay never changes what is stored.
  const createNotification = async (request, { occurredAt } = {}) => {
    const valid = validateCreateRequest(request);
    const eventTime = occurredAt === undefined ? undefined : validateOccurredAt(occurredAt);
    const days = await readRetentionDays();
    const now = clock();
    const item = buildNotificationItem({
      request: valid,
      createdAt: eventTime ?? now,
      retentionDays: days,
    });
    const expired = isExpired(item, now);
    const written =
      !expired &&
      (await send(
        new PutCommand({
          TableName: tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(#recipientKey)',
          ExpressionAttributeNames: { '#recipientKey': NOTIFICATION_PARTITION_KEY },
        }),
        'create',
      ));
    if (written) return { created: true, notification: toNotificationRecord(item) };
    const notification = await findActive(item, now, 'create');
    return expired ? { created: false, expired, notification } : { created: false, notification };
  };

  // Stores the latest occurrence of a source event as the one record of that
  // event for the recipient (see validateLatestRequest). The record keeps its
  // ID. A newer occurrence replaces the whole record: it holds the new content,
  // is unread, has no delivery outcome, takes the time of the occurrence as its
  // creation time and starts its retention period there. An expired record
  // that is not deleted yet is replaced as well.
  //
  // The write is refused, and changes nothing, when the stored record shows
  // this occurrence (a replay, also one that names a later time) or a newer
  // one. Occurrences are ordered by their time and, at the same time, by
  // their ID, so the result does not depend on the order in which the writes
  // arrive.
  //
  // Resolves to `{ stored: true, notification }` when the record was written
  // and to `{ stored: false, notification }` when it was not, where
  // `notification` is the stored record, or `null` when there is none. An
  // occurrence whose retention period is already over is not written, and
  // the result also holds `expired: true`.
  const putLatestNotification = async (request) => {
    const { request: valid, occurredAt, occurrenceId } = validateLatestRequest(request);
    const days = await readRetentionDays();
    const now = clock();
    const item = buildLatestNotificationItem({
      request: valid,
      occurredAt,
      occurrenceId,
      retentionDays: days,
    });
    const expired = isExpired(item, now);
    const written =
      !expired &&
      (await send(
        new PutCommand({
          TableName: tableName,
          Item: item,
          ConditionExpression:
            'attribute_not_exists(#recipientKey) OR #expiresAt <= :now OR ' +
            '(#createdAt < :occurredAt AND #occurrenceId <> :occurrenceId) OR ' +
            '(#createdAt = :occurredAt AND #occurrenceId < :occurrenceId)',
          ExpressionAttributeNames: {
            '#recipientKey': NOTIFICATION_PARTITION_KEY,
            '#expiresAt': 'expiresAt',
            '#createdAt': 'createdAt',
            '#occurrenceId': 'occurrenceId',
          },
          ExpressionAttributeValues: {
            ':now': now,
            ':occurredAt': occurredAt,
            ':occurrenceId': occurrenceId,
          },
        }),
        'putLatest',
      ));
    if (written) return { stored: true, notification: toNotificationRecord(item) };
    const notification = await findActive(item, now, 'putLatest');
    return expired ? { stored: false, expired, notification } : { stored: false, notification };
  };

  // Replaces the display content of the record of a source event for one
  // recipient, when that record is stored (see validateDisplayReplacement). A
  // producer calls it for text that was purged at its source, a redacted
  // discussion message for example. Nothing else of the record changes: it
  // keeps its read state, its times and its delivery outcomes. A record that
  // is expired and not deleted yet is changed as well, since it still holds
  // the text. A record is never created.
  //
  // The time of the first replacement is stored as `displayReplacedAt`. It
  // tells a reader of the table stream that this change is not a newer
  // occurrence, which replaces the whole record and so has no such time.
  //
  // Resolves to `true` when a record was changed and to `false` when there was
  // none to change. Safe to repeat: a repeated call changes nothing.
  const replaceNotificationDisplay = async (replacement) => {
    const { recipientKey, sourceEventId, display, occurrenceId } =
      validateDisplayReplacement(replacement);
    const hasDisplay = Object.keys(display).length > 0;
    const shownOnly = occurrenceId !== undefined;
    const written = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: {
          recipientKey,
          notificationId: deriveNotificationId({ recipientKey, sourceEventId }),
        },
        UpdateExpression:
          'SET #replacedAt = if_not_exists(#replacedAt, :now)' +
          (hasDisplay ? ', #display = :display' : ' REMOVE #display'),
        // Both conditions are false for a key that holds no item.
        ConditionExpression: shownOnly
          ? '#occurrenceId = :occurrenceId'
          : 'attribute_exists(#recipientKey)',
        ExpressionAttributeNames: {
          '#display': 'display',
          '#replacedAt': 'displayReplacedAt',
          ...(shownOnly
            ? { '#occurrenceId': 'occurrenceId' }
            : { '#recipientKey': NOTIFICATION_PARTITION_KEY }),
        },
        ExpressionAttributeValues: {
          ':now': clock(),
          ...(hasDisplay ? { ':display': display } : {}),
          ...(shownOnly ? { ':occurrenceId': occurrenceId } : {}),
        },
      }),
      'replaceDisplay',
    );
    return Boolean(written);
  };

  // Resolves to the record, or to `null` when there is none for this recipient.
  const getNotification = async (query) => {
    const { recipientKey, notificationId } = query ?? {};
    if (!isUsableRecipientKey(recipientKey) || !isNotificationId(notificationId)) return null;
    return findActive({ recipientKey, notificationId }, clock(), 'get');
  };

  // One query on one index of the partition of a recipient. Expired records
  // are left out by the query itself.
  const query = (recipientKey, now, input, operation) =>
    send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: '#recipientKey = :recipientKey',
        FilterExpression: IS_ACTIVE,
        ExpressionAttributeNames: {
          '#recipientKey': NOTIFICATION_PARTITION_KEY,
          '#expiresAt': 'expiresAt',
        },
        ExpressionAttributeValues: { ':recipientKey': recipientKey, ':now': now },
        ConsistentRead: true,
        ...input,
      }),
      operation,
    );

  // Resolves to `{ notifications, cursor }`: at most `pageSize` records of the
  // recipient, newest first, as get returns them. `cursor` is present only when
  // a further record was found; passing it back gives the page that follows.
  // A recipient key that cannot name a recipient gives an empty page. A failed
  // listing returns no part of a page.
  const listNotifications = async (listing) => {
    const { recipientKey, cursor } = listing ?? {};
    const pageSize = validatePageSize(listing?.pageSize);
    const position =
      cursor === undefined || cursor === null ? undefined : decodeNotificationCursor(cursor);
    if (!isUsableRecipientKey(recipientKey)) return { notifications: [] };
    const now = clock();

    // One more than the page: the further record decides whether a page
    // follows. The limit of a query counts expired records as well, so the
    // query is repeated from where it stopped until the page is decided. Every
    // query has the same limit: a limit of what is still missing would, for a
    // page that is nearly full, pass over one expired record per query.
    const wanted = pageSize + 1;
    const found = [];
    let ExclusiveStartKey = position && { recipientKey, ...position };
    do {
      const result = await query(
        recipientKey,
        now,
        {
          IndexName: NOTIFICATION_CREATED_AT_INDEX,
          ScanIndexForward: false,
          Limit: wanted,
          ExclusiveStartKey,
        },
        'list',
      );
      found.push(...result.Items);
      ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey && found.length < wanted);

    const page = { notifications: found.slice(0, pageSize).map(toNotificationRecord) };
    if (found.length > pageSize) page.cursor = encodeNotificationCursor(page.notifications.at(-1));
    return page;
  };

  // Resolves to the number of records the listing would return that are not
  // read. It reads the unread index only, so its cost follows the number of
  // unread records, not the number of records.
  const countUnreadNotifications = async (counting) => {
    const { recipientKey } = counting ?? {};
    if (!isUsableRecipientKey(recipientKey)) return 0;
    const now = clock();
    let count = 0;
    let ExclusiveStartKey;
    do {
      const result = await query(
        recipientKey,
        now,
        { IndexName: NOTIFICATION_UNREAD_INDEX, Select: 'COUNT', ExclusiveStartKey },
        'countUnread',
      );
      count += result.Count;
      ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return count;
  };

  // Resolves to the record, or to `null` when there is none for this
  // recipient, as for get. The first call records the time of the call as the
  // read time and takes the record out of the unread index; a notification
  // that is already read is returned as it is. Only the read state is written,
  // so a delivery outcome recorded at the same time is kept. Safe to repeat.
  //
  // `occurrenceId` is optional: the occurrence the caller saw of a record that
  // shows the latest occurrence of its source event. With it, the record is
  // marked only while it still shows that occurrence. A record that a newer
  // occurrence replaced in between is another notification: it stays unread
  // and is returned as it is, without a read time. So is a record that holds
  // no occurrence.
  const markNotificationRead = async (target) => {
    const { recipientKey, notificationId, occurrenceId } = target ?? {};
    if (!isUsableRecipientKey(recipientKey) || !isNotificationId(notificationId)) return null;
    const seenOnly = occurrenceId !== undefined && occurrenceId !== null;
    const seen = seenOnly ? validateOccurrenceId(occurrenceId) : undefined;
    const now = clock();
    const written = await update(
      { recipientKey, notificationId },
      {
        UpdateExpression: 'SET #readAt = :now REMOVE #unread',
        ConditionExpression:
          `${IS_ACTIVE} AND attribute_not_exists(#readAt)` +
          (seenOnly ? ' AND #occurrenceId = :seen' : ''),
        ExpressionAttributeNames: {
          '#expiresAt': 'expiresAt',
          '#readAt': 'readAt',
          '#unread': NOTIFICATION_UNREAD_ATTRIBUTE,
          ...(seenOnly ? { '#occurrenceId': 'occurrenceId' } : {}),
        },
        ExpressionAttributeValues: { ':now': now, ...(seenOnly ? { ':seen': seen } : {}) },
      },
      'markRead',
    );
    // Refused: the record is already read, shows another occurrence, or there
    // is none. The stored record tells which, and gives the first read time.
    return written ?? findActive({ recipientKey, notificationId }, now, 'markRead');
  };

  // Marks every record of the recipient that is unread at the time of the
  // call, whatever their number, and resolves to the number it marked. It
  // reads the unread index only, up to the time of the call, so a record that
  // is created later stays unread. Each record is marked with a write that
  // names the unread time the query saw: a record that was replaced by a later
  // occurrence in between is another notification and stays unread, and a
  // record that was marked read in between keeps its first read time. Only the
  // read state is written. Safe to repeat. A recipient key that cannot name a
  // recipient marks nothing. A failed call may have marked some records.
  const markAllNotificationsRead = async (marking) => {
    const { recipientKey } = marking ?? {};
    if (!isUsableRecipientKey(recipientKey)) return 0;
    const now = clock();
    const markSeen = ({ notificationId, [NOTIFICATION_UNREAD_ATTRIBUTE]: seen }) =>
      send(
        new UpdateCommand({
          TableName: tableName,
          Key: { recipientKey, notificationId },
          UpdateExpression: 'SET #readAt = :now REMOVE #unread',
          ConditionExpression: `${IS_ACTIVE} AND #unread = :seen`,
          ExpressionAttributeNames: {
            '#expiresAt': 'expiresAt',
            '#readAt': 'readAt',
            '#unread': NOTIFICATION_UNREAD_ATTRIBUTE,
          },
          ExpressionAttributeValues: { ':now': now, ':seen': seen },
        }),
        'markAllRead',
      );

    let marked = 0;
    let ExclusiveStartKey;
    do {
      const result = await query(
        recipientKey,
        now,
        {
          IndexName: NOTIFICATION_UNREAD_INDEX,
          KeyConditionExpression: '#recipientKey = :recipientKey AND #unread <= :now',
          ExpressionAttributeNames: {
            '#recipientKey': NOTIFICATION_PARTITION_KEY,
            '#expiresAt': 'expiresAt',
            '#unread': NOTIFICATION_UNREAD_ATTRIBUTE,
          },
          ExclusiveStartKey,
        },
        'markAllRead',
      );
      for (let start = 0; start < result.Items.length; start += MARK_ALL_CONCURRENCY) {
        const written = await Promise.all(
          result.Items.slice(start, start + MARK_ALL_CONCURRENCY).map(markSeen),
        );
        marked += written.filter(Boolean).length;
      }
      ExclusiveStartKey = result.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return marked;
  };

  // Records the outcome of a delivery attempt on one channel: `status` (`sent`
  // or `failed`) and the time of the call. Resolves to the record with that
  // outcome, or to `null` when there is none for this recipient, as for get.
  // The channel and the outcome are checked first, whatever the rest of the
  // call holds. Only the entry of this channel is written: the last outcome of
  // a channel stays, and the read state and the other channels are kept. Safe
  // to repeat. With expectedOccurrence, only the occurrence the sender read
  // can be updated; a newer occurrence is left untouched.
  const writeNotificationDelivery = async (change, claim) => {
    const { recipientKey, notificationId } = change ?? {};
    const channel = validateDeliveryChannel(change?.channel);
    const status = claim ? 'failed' : validateDeliveryOutcome(change?.outcome);
    const expected =
      claim || change?.expectedOccurrence !== undefined
        ? validateDeliveryOccurrence(change?.expectedOccurrence)
        : undefined;
    if (!isUsableRecipientKey(recipientKey) || !isNotificationId(notificationId)) return null;
    const now = clock();
    // The channel is passed as an attribute name, never as expression text.
    const written = await update(
      { recipientKey, notificationId },
      {
        UpdateExpression: 'SET #delivery.#channel = :entry',
        ConditionExpression: [
          IS_ACTIVE,
          ...(expected
            ? [
                '#recordVersion = :version',
                '#createdAt = :created',
                expected.occurrenceId === undefined
                  ? 'attribute_not_exists(#occurrenceId)'
                  : '#occurrenceId = :occurrence',
              ]
            : []),
          ...(claim ? ['attribute_not_exists(#delivery.#channel)'] : []),
        ].join(' AND '),
        ExpressionAttributeNames: {
          '#expiresAt': 'expiresAt',
          '#delivery': 'delivery',
          '#channel': channel,
          ...(expected
            ? {
                '#recordVersion': 'recordVersion',
                '#createdAt': 'createdAt',
                '#occurrenceId': 'occurrenceId',
              }
            : {}),
        },
        ExpressionAttributeValues: {
          ':entry': { status, updatedAt: now },
          ':now': now,
          ...(expected
            ? { ':version': NOTIFICATION_RECORD_VERSION, ':created': expected.createdAt }
            : {}),
          ...(expected?.occurrenceId === undefined ? {} : { ':occurrence': expected.occurrenceId }),
        },
      },
      claim ? 'claimDelivery' : 'recordDelivery',
    );
    return written ?? null;
  };
  const recordNotificationDelivery = (change) => writeNotificationDelivery(change, false);

  // Reserve one attempt for a channel and occurrence. Until confirmed sent,
  // it stays failed: a crash or an uncertain response must not cause a second
  // external post. A replay or concurrent claim returns null.
  const claimNotificationDelivery = (change) => writeNotificationDelivery(change, true);

  // Deletes the records of one recipient that belong to one project, read or
  // not, expired or not (see validateProjectDeletion). The service that takes
  // the access to a project away from a person calls it: a member who is
  // removed from a space keeps no notification of that space. The records of
  // other projects and the records without a project stay.
  //
  // It reads the records of the recipient page by page and deletes those of
  // the project. Each delete is refused when the record is no longer one of
  // the project. A record that is written after its page was read stays.
  //
  // Resolves to the number of records deleted. Safe to repeat: a repeated call
  // deletes what is left. A failure leaves the records that were not reached.
  const deleteProjectNotifications = async (deletion) => {
    const { recipientKey, projectId } = validateProjectDeletion(deletion);
    const ofProject = {
      ConditionExpression: '#projectId = :projectId',
      ExpressionAttributeNames: { '#projectId': 'projectId' },
      ExpressionAttributeValues: { ':projectId': projectId },
    };
    let deleted = 0;
    let ExclusiveStartKey;
    do {
      const page = await send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: '#recipientKey = :recipientKey',
          FilterExpression: ofProject.ConditionExpression,
          ProjectionExpression: '#notificationId',
          ExpressionAttributeNames: {
            ...ofProject.ExpressionAttributeNames,
            '#recipientKey': NOTIFICATION_PARTITION_KEY,
            '#notificationId': NOTIFICATION_SORT_KEY,
          },
          ExpressionAttributeValues: {
            ...ofProject.ExpressionAttributeValues,
            ':recipientKey': recipientKey,
          },
          ConsistentRead: true,
          Limit: DELETION_PAGE_SIZE,
          ExclusiveStartKey,
        }),
        'deleteProject',
      );
      const outcomes = await Promise.all(
        page.Items.map(({ notificationId }) =>
          send(
            new DeleteCommand({
              TableName: tableName,
              Key: { recipientKey, notificationId },
              ...ofProject,
            }),
            'deleteProject',
          ),
        ),
      );
      deleted += outcomes.filter(Boolean).length;
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return deleted;
  };

  return {
    createNotification,
    putLatestNotification,
    replaceNotificationDisplay,
    getNotification,
    listNotifications,
    countUnreadNotifications,
    markNotificationRead,
    markAllNotificationsRead,
    recordNotificationDelivery,
    claimNotificationDelivery,
    deleteProjectNotifications,
  };
};
