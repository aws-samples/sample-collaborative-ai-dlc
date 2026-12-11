// The durable notification store: create a notification once per source event
// and recipient, get it by its ID, list the notifications of a recipient, mark
// one read, and record the outcome of a delivery attempt on a channel. It is a
// library on the existing `notifications` table; nothing calls it yet, and it
// writes no log line.
//
// A notification is two items written in one atomic write: the record, in the
// partition of its recipient, and a lookup entry that holds its identity. The
// lookup entry is what makes create idempotent: a second create of the same
// event for the same recipient is refused by it and answered with the stored
// record.
//
// The two updates each write one part of the record under a condition, never a
// whole record: a read update and a delivery update made at the same time are
// both kept, and neither can create an item or change an ID, a key or an
// expiry.
//
// Requests per call. Create, get and the updates use key reads and conditional
// writes only; the listing is the one Query, on the partition of its
// recipient. Nothing scans, and nothing deletes.
//   create, new     1 retention read + 1 write
//   create, replay  1 retention read + 1 write + 2 reads
//   each taken record place or reported conflict adds 1 write
//   get             1 retention read + at most 2 reads
//   list            1 retention read + the queries needed to decide the page
//   mark read       1 retention read + at most 2 reads + at most 1 write,
//                   and 1 more read when the write was refused
//   record delivery 1 retention read + at most 2 reads + at most 1 write
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  decodeNotificationCursor,
  encodeNotificationCursor,
  validateDeliveryChannel,
  validateDeliveryOutcome,
  validatePageSize,
} from './notification-store-inputs.js';
import {
  NOTIFICATION_SLOT_COUNT,
  NotificationStoreError,
  buildNotificationItem,
  buildNotificationLookupEntry,
  buildNotificationRecord,
  computeExpiresAt,
  deriveNotificationId,
  isExpired,
  isNotificationId,
  isSupportedLookupEntry,
  isSupportedRecord,
  isUsableCreatedAt,
  isUsableRecipientKey,
  notificationHomeSlot,
  notificationLookupKey,
  notificationRecordKey,
  notificationSortValue,
  notificationStorageFailure,
  toNotificationRecord,
  validateCreateRequest,
} from './notification-store-record.js';
import {
  createNotificationRetention,
  isNotificationRetentionDays,
  requireNotificationStorage,
} from './notification-store-retention.js';

// How many atomic writes of one create call may be answered with a reported
// conflict, or with a lookup entry that was gone again when it was read,
// before the call gives up with a storage failure. A conflict is reported only
// while another write on the same item is in progress, and that other write is
// not the one refused, so one caller always completes and the others then find
// its lookup entry. There is no wait between attempts. Moving to the next slot
// is not counted here: it ends after NOTIFICATION_SLOT_COUNT slots.
export const NOTIFICATION_CREATE_MAX_WRITE_ATTEMPTS = 10;

const WRITTEN = 'written';
const REPLAY = 'replay';
const SLOT_TAKEN = 'slotTaken';
const CONFLICT = 'conflict';

// Each item is written only if its key is free. `userId` is the partition key,
// so the condition is true exactly when no item has this key.
const IF_KEY_IS_FREE = {
  ConditionExpression: 'attribute_not_exists(#userId)',
  ExpressionAttributeNames: { '#userId': 'userId' },
};
const LOOKUP_POSITION = 0;
const RECORD_POSITION = 1;

// Why an atomic write was refused, from the reason DynamoDB gives per item
// position. A refusal by the lookup entry comes first: the notification exists,
// whatever else is reported. `null` means the write failed for another reason.
const refusalOf = (error) => {
  if (error?.name === 'TransactionConflictException') return CONFLICT;
  if (error?.name !== 'TransactionCanceledException') return null;
  const codes = (error.CancellationReasons ?? []).map((reason) => reason?.Code ?? 'None');
  if (codes[LOOKUP_POSITION] === 'ConditionalCheckFailed') return REPLAY;
  if (
    codes.some((code) => !['None', 'ConditionalCheckFailed', 'TransactionConflict'].includes(code))
  ) {
    return null;
  }
  if (codes.includes('TransactionConflict')) return CONFLICT;
  if (codes[RECORD_POSITION] === 'ConditionalCheckFailed') return SLOT_TAKEN;
  return null;
};

export const createNotificationStore = (options = {}) => {
  const { ddb, table } = requireNotificationStorage(options);
  const {
    clock = () => Date.now(),
    ids = deriveNotificationId,
    retention = createNotificationRetention({ ddb, tableName: table }),
  } = options;

  // The period is read once per call, before the clock, and never cached. A
  // reader that fails or returns a period that cannot be used is a storage
  // failure: assuming a period could show a record that has expired.
  const readRetentionDays = async () => {
    let days;
    try {
      days = await retention.readRetentionDays();
    } catch (error) {
      if (error instanceof NotificationStoreError) throw error;
      throw notificationStorageFailure('readRetention', error);
    }
    if (!isNotificationRetentionDays(days)) {
      throw notificationStorageFailure(
        'readRetention',
        new RangeError('The retention period that was read is not usable'),
      );
    }
    return days;
  };

  const readClock = (operation) => {
    let now;
    try {
      now = clock();
    } catch (cause) {
      throw notificationStorageFailure(operation, cause);
    }
    if (!isUsableCreatedAt(now)) {
      throw notificationStorageFailure(
        operation,
        new RangeError('The clock reading is not a usable time in milliseconds'),
      );
    }
    return now;
  };

  const notificationIdOf = ({ recipientKey, sourceEventId }) => {
    let notificationId;
    try {
      notificationId = ids({ recipientKey, sourceEventId });
    } catch (cause) {
      throw notificationStorageFailure('create', cause);
    }
    if (!isNotificationId(notificationId)) {
      throw notificationStorageFailure(
        'create',
        new TypeError('The derived notification ID is not usable'),
      );
    }
    return notificationId;
  };

  const read = async (Key, operation) => {
    try {
      const result = await ddb.send(
        new GetCommand({ TableName: table, Key, ConsistentRead: true }),
      );
      return result?.Item;
    } catch (cause) {
      throw notificationStorageFailure(operation, cause);
    }
  };

  // The stored item of the active record of this ID for this recipient:
  // `undefined` when there is no lookup entry, `null` when the notification
  // cannot be returned (an item that is missing, not supported, of another
  // notification, or expired).
  const findActiveItem = async (
    { recipientKey, notificationId },
    { now, retentionDays },
    operation,
  ) => {
    const lookup = await read(notificationLookupKey({ notificationId, recipientKey }), operation);
    if (lookup === undefined) return undefined;
    if (
      !isSupportedLookupEntry(lookup) ||
      lookup.notificationId !== notificationId ||
      lookup.recipientKey !== recipientKey
    ) {
      return null;
    }
    const item = await read(notificationRecordKey(recipientKey, lookup.recordTimestamp), operation);
    if (
      !isSupportedRecord(item) ||
      item.notificationId !== notificationId ||
      item.recipientKey !== recipientKey ||
      isExpired(item, { now, retentionDays })
    ) {
      return null;
    }
    return item;
  };

  // The same, as the record that is returned to a caller.
  const findActive = async (target, at, operation) => {
    const item = await findActiveItem(target, at, operation);
    return item ? toNotificationRecord(item) : item;
  };

  // One conditional write of one part of a record. Resolves to the item as it
  // is stored after the write, which the write itself reports, or to
  // `undefined` when the condition refused the write. A refused write stores
  // nothing, so an update can never create an item.
  const update = async (input, operation) => {
    let result;
    try {
      result = await ddb.send(
        new UpdateCommand({ TableName: table, ...input, ReturnValues: 'ALL_NEW' }),
      );
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return undefined;
      throw notificationStorageFailure(operation, error);
    }
    if (!isSupportedRecord(result?.Attributes)) {
      throw notificationStorageFailure(
        operation,
        new TypeError('The update did not report the stored record'),
      );
    }
    return result.Attributes;
  };

  // One atomic write of the lookup entry and the record. The item that refused
  // the write is never asked for: the store reads what it needs by key.
  const writeOnce = async (record, timestamp) => {
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table,
                Item: buildNotificationLookupEntry(record, timestamp),
                ...IF_KEY_IS_FREE,
              },
            },
            {
              Put: {
                TableName: table,
                Item: buildNotificationItem(record, timestamp),
                ...IF_KEY_IS_FREE,
              },
            },
          ],
        }),
      );
      return { outcome: WRITTEN };
    } catch (error) {
      const outcome = refusalOf(error);
      if (!outcome) throw notificationStorageFailure('create', error);
      return { outcome, error };
    }
  };

  // Resolves to `{ created: true, notification }` for a new notification and to
  // `{ created: false, notification }` for a replay, where `notification` is
  // the stored record, or `null` when that record is expired or cannot be used.
  // A replay never changes what is stored.
  const createNotification = async (request) => {
    const valid = validateCreateRequest(request);
    const notificationId = notificationIdOf(valid);
    const retentionDays = await readRetentionDays();
    const now = readClock('create');
    const record = buildNotificationRecord({
      request: valid,
      notificationId,
      createdAt: now,
      retentionDays,
    });
    const homeSlot = notificationHomeSlot(notificationId);

    let repeated = 0;
    let refusal;
    const repeat = () => {
      repeated += 1;
      if (repeated >= NOTIFICATION_CREATE_MAX_WRITE_ATTEMPTS) {
        throw notificationStorageFailure('create', refusal);
      }
    };

    for (let tried = 0; tried < NOTIFICATION_SLOT_COUNT;) {
      const timestamp = notificationSortValue(now, (homeSlot + tried) % NOTIFICATION_SLOT_COUNT);
      // In the last usable millisecond the highest slots are above 2^53 - 1.
      if (!Number.isSafeInteger(timestamp)) {
        tried += 1;
        continue;
      }
      const { outcome, error } = await writeOnce(record, timestamp);
      if (outcome === WRITTEN) return { created: true, notification: record };
      refusal = error;
      if (outcome === SLOT_TAKEN) {
        // Another item holds this place. It is not read and not changed.
        tried += 1;
      } else if (outcome === CONFLICT) {
        repeat();
      } else {
        const stored = await findActive(record, { now, retentionDays }, 'create');
        if (stored !== undefined) return { created: false, notification: stored };
        // The lookup entry that refused the write is gone again: write again.
        repeat();
      }
    }
    throw notificationStorageFailure('create', refusal);
  };

  // Resolves to the record, or to `null` when there is none for this recipient:
  // never issued, of another recipient, expired, or stored in a form this
  // version does not support. A get never writes.
  const getNotification = async (query) => {
    const { recipientKey, notificationId } = query ?? {};
    if (!isUsableRecipientKey(recipientKey) || !isNotificationId(notificationId)) return null;
    const retentionDays = await readRetentionDays();
    const now = readClock('get');
    const stored = await findActive(
      { recipientKey, notificationId },
      { now, retentionDays },
      'get',
    );
    return stored ?? null;
  };

  // The newest returnable items of one recipient below `position`, at most
  // `wanted` of them. An item that is not a supported record, or that its
  // stored expiry makes expired, is passed over. The walk ends at the first
  // record that the retention period alone makes expired: every record after
  // it is older, so it is expired as well.
  const readNewest = async ({ recipientKey, position, wanted }, { now, retentionDays }) => {
    const bounded = position !== undefined;
    const found = [];
    let ExclusiveStartKey;
    do {
      let result;
      try {
        result = await ddb.send(
          new QueryCommand({
            TableName: table,
            KeyConditionExpression: bounded
              ? '#userId = :recipientKey AND #timestamp < :position'
              : '#userId = :recipientKey',
            ExpressionAttributeNames: {
              '#userId': 'userId',
              ...(bounded && { '#timestamp': 'timestamp' }),
            },
            ExpressionAttributeValues: {
              ':recipientKey': recipientKey,
              ...(bounded && { ':position': position }),
            },
            ScanIndexForward: false,
            ConsistentRead: true,
            Limit: wanted - found.length,
            ExclusiveStartKey,
          }),
        );
      } catch (cause) {
        throw notificationStorageFailure('list', cause);
      }
      for (const item of result?.Items ?? []) {
        if (!isSupportedRecord(item)) continue;
        if (computeExpiresAt(item.createdAt, retentionDays) <= now) return found;
        if (isExpired(item, { now, retentionDays })) continue;
        found.push(item);
        if (found.length === wanted) return found;
      }
      ExclusiveStartKey = result?.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return found;
  };

  // Resolves to `{ notifications, cursor }`: at most `pageSize` records of the
  // recipient, newest first, as get returns them. `cursor` is present only when
  // a further record was found; passing it back gives the page that follows.
  // A recipient key that cannot name a recipient gives an empty page. A listing
  // never writes, and a failed one returns no part of a page.
  const listNotifications = async (query) => {
    const { recipientKey, cursor } = query ?? {};
    const pageSize = validatePageSize(query?.pageSize);
    const position =
      cursor === undefined || cursor === null
        ? undefined
        : decodeNotificationCursor(cursor, recipientKey);
    if (!isUsableRecipientKey(recipientKey)) return { notifications: [] };
    const retentionDays = await readRetentionDays();
    const now = readClock('list');

    // One more than the page: the further record decides whether a page follows.
    const found = await readNewest(
      { recipientKey, position, wanted: pageSize + 1 },
      { now, retentionDays },
    );
    const items = found.slice(0, pageSize);
    const page = { notifications: items.map(toNotificationRecord) };
    if (found.length > pageSize) {
      page.cursor = encodeNotificationCursor({ recipientKey, position: items.at(-1).timestamp });
    }
    return page;
  };

  // Resolves to the record, read, or to `null` when there is none for this
  // recipient, as for get. The first call records the time of the call as the
  // read time; a notification that is already read is returned as it is and
  // nothing is written. Only the read time is written, so a delivery outcome
  // recorded at the same time is kept. Safe to repeat.
  const markNotificationRead = async (query) => {
    const { recipientKey, notificationId } = query ?? {};
    if (!isUsableRecipientKey(recipientKey) || !isNotificationId(notificationId)) return null;
    const retentionDays = await readRetentionDays();
    const now = readClock('markRead');
    const item = await findActiveItem(
      { recipientKey, notificationId },
      { now, retentionDays },
      'markRead',
    );
    if (!item) return null;
    if (item.readAt !== undefined) return toNotificationRecord(item);

    const Key = notificationRecordKey(item.userId, item.timestamp);
    const written = await update(
      {
        Key,
        UpdateExpression: 'SET #readAt = :now',
        ConditionExpression: '#notificationId = :notificationId AND attribute_not_exists(#readAt)',
        ExpressionAttributeNames: { '#readAt': 'readAt', '#notificationId': 'notificationId' },
        ExpressionAttributeValues: { ':now': now, ':notificationId': notificationId },
      },
      'markRead',
    );
    if (written) return toNotificationRecord(written);

    // The write was refused. If another call marked the notification first,
    // its read time is the answer; in every other case there is no record. A
    // supported record at this key is a record of this recipient.
    const current = await read(Key, 'markRead');
    const markedByAnotherCall =
      isSupportedRecord(current) &&
      current.notificationId === notificationId &&
      current.readAt !== undefined;
    return markedByAnotherCall ? toNotificationRecord(current) : null;
  };

  // Records the outcome of a delivery attempt on one channel: `status` (`sent`
  // or `failed`) and the time of the call. Resolves to the record with that
  // outcome, or to `null` when there is none for this recipient, as for get.
  // The channel and the outcome are checked first, whatever the rest of the
  // call holds. Only the entry of this channel is written: the last outcome of
  // a channel stays, and the read time and the other channels are kept. Safe to
  // repeat.
  const recordNotificationDelivery = async (change) => {
    const { recipientKey, notificationId } = change ?? {};
    const channel = validateDeliveryChannel(change?.channel);
    const status = validateDeliveryOutcome(change?.outcome);
    if (!isUsableRecipientKey(recipientKey) || !isNotificationId(notificationId)) return null;
    const retentionDays = await readRetentionDays();
    const now = readClock('recordDelivery');
    const item = await findActiveItem(
      { recipientKey, notificationId },
      { now, retentionDays },
      'recordDelivery',
    );
    if (!item) return null;

    // The channel is passed as an attribute name, never as expression text.
    const written = await update(
      {
        Key: notificationRecordKey(item.userId, item.timestamp),
        UpdateExpression: 'SET #delivery.#channel = :entry',
        ConditionExpression: '#notificationId = :notificationId',
        ExpressionAttributeNames: {
          '#delivery': 'delivery',
          '#channel': channel,
          '#notificationId': 'notificationId',
        },
        ExpressionAttributeValues: {
          ':entry': { status, updatedAt: now },
          ':notificationId': notificationId,
        },
      },
      'recordDelivery',
    );
    // A refused write means the record is no longer this notification.
    return written ? toNotificationRecord(written) : null;
  };

  return {
    createNotification,
    getNotification,
    listNotifications,
    markNotificationRead,
    recordNotificationDelivery,
  };
};
