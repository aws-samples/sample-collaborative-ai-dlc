import { afterEach, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
} from '../notification-store-record.js';
import {
  NOTIFICATION_RETENTION_DAY_MS,
  NOTIFICATION_RETENTION_DEFAULT_DAYS,
  NOTIFICATION_RETENTION_MAX_DAYS,
  NOTIFICATION_RETENTION_MIN_DAYS,
  createNotificationRetention,
} from '../notification-store-retention.js';
import { createNotificationStubDdb } from './helpers/notification-stub-ddb.js';

const TABLE = 'notifications-test';
const SETTING_KEY = { userId: 'notification-store#retention-setting', timestamp: 0 };

const setup = () => {
  const ddb = createNotificationStubDdb();
  return { ddb, retention: createNotificationRetention({ ddb, tableName: TABLE }) };
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('notification retention setting', () => {
  it('exposes the default, the range and the length of a day', () => {
    expect(NOTIFICATION_RETENTION_DEFAULT_DAYS).toBe(30);
    expect(NOTIFICATION_RETENTION_MIN_DAYS).toBe(7);
    expect(NOTIFICATION_RETENTION_MAX_DAYS).toBe(90);
    expect(NOTIFICATION_RETENTION_DAY_MS).toBe(86_400_000);
  });

  it('reads 30 days when nothing is stored', async () => {
    const { ddb, retention } = setup();
    expect(await retention.readRetentionDays()).toBe(30);
    expect(ddb.all()).toEqual([]);
  });

  it('reads the setting by its key with a strongly consistent read', async () => {
    const { ddb, retention } = setup();
    await retention.readRetentionDays();
    expect(ddb.sends).toHaveLength(1);
    expect(ddb.sent('GetCommand')[0].input).toEqual({
      TableName: TABLE,
      Key: SETTING_KEY,
      ConsistentRead: true,
    });
  });

  it('returns a valid stored value as stored', async () => {
    const { ddb, retention } = setup();
    ddb.put({ ...SETTING_KEY, recordVersion: 1, retentionDays: 45 });
    expect(await retention.readRetentionDays()).toBe(45);
  });

  it.each([7, 8, 30, 89, 90])('writes %i days and reads them back', async (days) => {
    const { ddb, retention } = setup();
    expect(await retention.writeRetentionDays(days)).toBe(days);
    expect(await retention.readRetentionDays()).toBe(days);
    // One item in the reserved key space, with no time-to-live value.
    expect(ddb.all()).toEqual([{ ...SETTING_KEY, recordVersion: 1, retentionDays: days }]);
  });

  it('writes unconditionally, so the last write wins', async () => {
    const { ddb, retention } = setup();
    await retention.writeRetentionDays(10);
    await retention.writeRetentionDays(20);
    expect(await retention.readRetentionDays()).toBe(20);
    const puts = ddb.sent('PutCommand');
    expect(puts).toHaveLength(2);
    for (const put of puts) {
      expect(put.input.TableName).toBe(TABLE);
      expect(put.input).not.toHaveProperty('ConditionExpression');
    }
  });

  it.each([
    [6, 'out_of_range'],
    [91, 'out_of_range'],
    [0, 'out_of_range'],
    [-1, 'out_of_range'],
    [30.5, 'not_integer'],
    [Number.POSITIVE_INFINITY, 'not_integer'],
    ['30', 'invalid_type'],
    [null, 'invalid_type'],
    [undefined, 'invalid_type'],
    [Number.NaN, 'invalid_type'],
    [{ days: 30 }, 'invalid_type'],
  ])('refuses %o with reason %s and leaves the stored 45', async (value, reason) => {
    const { ddb, retention } = setup();
    ddb.put({ ...SETTING_KEY, recordVersion: 1, retentionDays: 45 });

    const error = await rejectionOf(retention.writeRetentionDays(value));

    expect(error).toBeInstanceOf(NotificationStoreError);
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_VALIDATION_ERROR,
      field: 'retentionDays',
      reason,
    });
    expect(error.message).toBe(`Notification store validation failed: retentionDays ${reason}`);
    // Refused before any storage request.
    expect(ddb.sends).toEqual([]);
    expect(await retention.readRetentionDays()).toBe(45);
  });

  it.each([
    ['a value above the range', { recordVersion: 1, retentionDays: 400 }],
    ['a value below the range', { recordVersion: 1, retentionDays: 6 }],
    ['a text value', { recordVersion: 1, retentionDays: '45' }],
    ['a value that is not an integer', { recordVersion: 1, retentionDays: 30.5 }],
    ['no value', { recordVersion: 1 }],
    ['another record version', { recordVersion: 2, retentionDays: 45 }],
    ['no record version', { retentionDays: 45 }],
  ])('reads 30 for a stored item with %s and leaves it unchanged', async (_label, stored) => {
    const { ddb, retention } = setup();
    ddb.put({ ...SETTING_KEY, ...stored });

    expect(await retention.readRetentionDays()).toBe(30);

    expect(ddb.all()).toEqual([{ ...SETTING_KEY, ...stored }]);
    expect(ddb.sent('PutCommand')).toEqual([]);
  });

  it('replaces an unusable stored item on a valid write', async () => {
    const { ddb, retention } = setup();
    ddb.put({ ...SETTING_KEY, recordVersion: 1, retentionDays: 400 });
    expect(await retention.writeRetentionDays(60)).toBe(60);
    expect(await retention.readRetentionDays()).toBe(60);
  });

  it('reads the setting again on every call', async () => {
    const { ddb, retention } = setup();
    expect(await retention.readRetentionDays()).toBe(30);
    ddb.put({ ...SETTING_KEY, recordVersion: 1, retentionDays: 14 });
    expect(await retention.readRetentionDays()).toBe(14);
    expect(ddb.sent('GetCommand')).toHaveLength(2);
  });

  it('raises a storage failure when the read fails and never falls back to 30', async () => {
    const { ddb, retention } = setup();
    const cause = new Error('ProvisionedThroughputExceededException');
    ddb.fail('GetCommand', cause);

    const error = await rejectionOf(retention.readRetentionDays());

    expect(error).toBeInstanceOf(NotificationStoreError);
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'readRetention',
    });
    expect(error.cause).toBe(cause);
  });

  it('raises a storage failure when the write fails', async () => {
    const { ddb, retention } = setup();
    ddb.put({ ...SETTING_KEY, recordVersion: 1, retentionDays: 45 });
    const cause = new Error('InternalServerError');
    ddb.fail('PutCommand', cause);

    const error = await rejectionOf(retention.writeRetentionDays(60));

    expect(error).toBeInstanceOf(NotificationStoreError);
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'writeRetention',
    });
    expect(error.cause).toBe(cause);
    expect(ddb.get(SETTING_KEY).retentionDays).toBe(45);
  });

  describe('construction', () => {
    const saved = process.env.NOTIFICATION_STORE_TABLE;
    afterEach(() => {
      if (saved === undefined) delete process.env.NOTIFICATION_STORE_TABLE;
      else process.env.NOTIFICATION_STORE_TABLE = saved;
    });

    const constructionError = (options) => {
      try {
        createNotificationRetention(options);
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('requires a database client and a table name', () => {
      delete process.env.NOTIFICATION_STORE_TABLE;
      const ddb = createNotificationStubDdb();
      for (const [options, field] of [
        [undefined, 'ddb'],
        [{ tableName: TABLE }, 'ddb'],
        [{ ddb }, 'tableName'],
        [{ ddb, tableName: '' }, 'tableName'],
      ]) {
        const error = constructionError(options);
        expect(error).toBeInstanceOf(NotificationStoreError);
        expect(error).toMatchObject({
          code: NOTIFICATION_STORE_VALIDATION_ERROR,
          field,
          reason: 'required',
        });
      }
      expect(ddb.sends).toEqual([]);
    });

    it('falls back to NOTIFICATION_STORE_TABLE, read at construction', async () => {
      process.env.NOTIFICATION_STORE_TABLE = 'from-env';
      const ddb = createNotificationStubDdb();
      const retention = createNotificationRetention({ ddb });
      expect(ddb.sends).toEqual([]);
      process.env.NOTIFICATION_STORE_TABLE = 'changed-later';

      await retention.readRetentionDays();
      await retention.writeRetentionDays(8);

      expect(ddb.sends.map((command) => command.input.TableName)).toEqual(['from-env', 'from-env']);
    });

    it('prefers the table name it is given', async () => {
      process.env.NOTIFICATION_STORE_TABLE = 'from-env';
      const ddb = createNotificationStubDdb();
      await createNotificationRetention({ ddb, tableName: TABLE }).readRetentionDays();
      expect(ddb.sends[0].input.TableName).toBe(TABLE);
    });
  });
});
