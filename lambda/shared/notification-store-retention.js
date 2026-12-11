// The retention period of the notification store, in whole days: one item in
// the reserved key space of the `notifications` table. This module is the only
// writer of that item. It never reads or writes a notification: a change of the
// period touches no record, and the store applies the period when it reads.
//
// The period is read from the table on every call and never cached, so a
// change takes effect at the next create or get. A failed read is a storage
// failure; it never falls back to the default.
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_DAY_MS,
  NOTIFICATION_RECORD_VERSION,
  notificationRetentionKey,
  notificationStorageFailure,
  notificationValidationError,
} from './notification-store-record.js';

export const NOTIFICATION_RETENTION_DEFAULT_DAYS = 30;
export const NOTIFICATION_RETENTION_MIN_DAYS = 7;
export const NOTIFICATION_RETENTION_MAX_DAYS = 90;
export const NOTIFICATION_RETENTION_DAY_MS = NOTIFICATION_DAY_MS;

export const isNotificationRetentionDays = (value) =>
  Number.isInteger(value) &&
  value >= NOTIFICATION_RETENTION_MIN_DAYS &&
  value <= NOTIFICATION_RETENTION_MAX_DAYS;

// What every factory of the notification store needs. The table name defaults
// to NOTIFICATION_STORE_TABLE, read once here; this module sets it nowhere.
export const requireNotificationStorage = ({ ddb, tableName } = {}) => {
  const table = tableName ?? process.env.NOTIFICATION_STORE_TABLE;
  if (!ddb) throw notificationValidationError('ddb', 'required');
  if (!table) throw notificationValidationError('tableName', 'required');
  return { ddb, table };
};

export const createNotificationRetention = (options) => {
  const { ddb, table } = requireNotificationStorage(options);

  const readRetentionDays = async () => {
    let result;
    try {
      result = await ddb.send(
        new GetCommand({ TableName: table, Key: notificationRetentionKey(), ConsistentRead: true }),
      );
    } catch (cause) {
      throw notificationStorageFailure('readRetention', cause);
    }
    // An item written outside this module that cannot be used reads as the
    // default and is left as it is.
    const item = result?.Item;
    return item?.recordVersion === NOTIFICATION_RECORD_VERSION &&
      isNotificationRetentionDays(item.retentionDays)
      ? item.retentionDays
      : NOTIFICATION_RETENTION_DEFAULT_DAYS;
  };

  const writeRetentionDays = async (days) => {
    if (typeof days !== 'number' || Number.isNaN(days)) {
      throw notificationValidationError('retentionDays', 'invalid_type');
    }
    if (!Number.isInteger(days)) throw notificationValidationError('retentionDays', 'not_integer');
    if (!isNotificationRetentionDays(days)) {
      throw notificationValidationError('retentionDays', 'out_of_range');
    }
    try {
      // Unconditional: when two writes overlap, the last one wins. No `ttl`:
      // the setting never expires.
      await ddb.send(
        new PutCommand({
          TableName: table,
          Item: {
            ...notificationRetentionKey(),
            recordVersion: NOTIFICATION_RECORD_VERSION,
            retentionDays: days,
          },
        }),
      );
    } catch (cause) {
      throw notificationStorageFailure('writeRetention', cause);
    }
    return days;
  };

  return { readRetentionDays, writeRetentionDays };
};
