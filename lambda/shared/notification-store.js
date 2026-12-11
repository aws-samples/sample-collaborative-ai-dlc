// The durable notification store: create a notification once per source event
// and recipient, and get it by its ID. It is a library on the existing
// `notifications` table; nothing calls it yet, and it writes no log line.
//
// A notification is two items written in one atomic write: the record, in the
// partition of its recipient, and a lookup entry that holds its identity. The
// lookup entry is what makes create idempotent: a second create of the same
// event for the same recipient is refused by it and answered with the stored
// record.
//
// Requests per call, all key reads and atomic writes (never a Query or a Scan):
//   create, new     1 retention read + 1 write
//   create, replay  1 retention read + 1 write + 2 reads
//   each taken record place or reported conflict adds 1 write
//   get             1 retention read + at most 2 reads
import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_SLOT_COUNT,
  NotificationStoreError,
  buildNotificationItem,
  buildNotificationLookupEntry,
  buildNotificationRecord,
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

  // The active record of this ID for this recipient: `undefined` when there is
  // no lookup entry, `null` when the notification cannot be returned (an item
  // that is missing, not supported, of another notification, or expired).
  const findActive = async (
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
    return toNotificationRecord(item);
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

  return { createNotification, getNotification };
};
