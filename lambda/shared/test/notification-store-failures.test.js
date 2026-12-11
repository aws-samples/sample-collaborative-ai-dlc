// The notification store on a stub client: what DynamoDB Local cannot produce
// on demand (a failed request, a reported conflict, 1,000 taken record places),
// what must happen with no request at all, and one pass over the main path so
// it also runs where no container is available. The conditional writes
// themselves are tested against DynamoDB Local in notification-store.test.js.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
  deriveNotificationId,
  notificationHomeSlot,
  notificationLookupKey,
} from '../notification-store-record.js';
import { createNotificationRetention } from '../notification-store-retention.js';
import {
  NOTIFICATION_CREATE_MAX_WRITE_ATTEMPTS,
  createNotificationStore,
} from '../notification-store.js';
import {
  createNotificationStubDdb,
  transactionCanceled,
  transactionConflict,
} from './helpers/notification-stub-ddb.js';

const TABLE = 'notifications-test';
const DAY = 86_400_000;
const T0 = 1_800_000_000_123;
const RECIPIENT = 'user#7c9e6679-7425-40de-944b-e07fc1f90ae7';
const REQUEST = {
  recipientKey: RECIPIENT,
  sourceEventId: 'evt-0001',
  eventType: 'intent.completed',
};
const GUARD = {
  ConditionExpression: 'attribute_not_exists(#userId)',
  ExpressionAttributeNames: { '#userId': 'userId' },
};

const setup = (options = {}) => {
  const ddb = createNotificationStubDdb();
  const time = { now: T0, reads: 0 };
  const clock = () => {
    time.reads += 1;
    return time.now;
  };
  return {
    ddb,
    time,
    store: createNotificationStore({ ddb, tableName: TABLE, clock, ...options }),
  };
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

const nameOf = (command) => command.constructor.name;
const names = (ddb) => ddb.sends.map(nameOf);
const forget = (ddb) => {
  ddb.sends.length = 0;
};
const isRead = (command) => nameOf(command) === 'GetCommand';
const isRetentionRead = (command) =>
  isRead(command) && command.input.Key.userId === 'notification-store#retention-setting';
const isLookupRead = (command) =>
  isRead(command) && command.input.Key.userId.startsWith('notification-store#lookup#');
const isRecordRead = (command) =>
  isRead(command) && !command.input.Key.userId.startsWith('notification-store#');
const writtenTimestamps = (ddb) =>
  ddb
    .sent('TransactWriteCommand')
    .map((command) => command.input.TransactItems[1].Put.Item.timestamp);
const idWithHomeSlot = (slot) =>
  Array.from({ length: 50_000 }, (_unused, index) => `id-${index}`).find(
    (id) => notificationHomeSlot(id) === slot,
  );

const expectStorageFailure = (error, operation, cause) => {
  expect(error).toBeInstanceOf(NotificationStoreError);
  expect(error).toMatchObject({ code: NOTIFICATION_STORE_STORAGE_FAILURE, operation });
  expect(error.message).toBe(`Notification store storage failure during ${operation}`);
  if (cause) expect(error.cause).toBe(cause);
};

describe('notification store construction', () => {
  const saved = process.env.NOTIFICATION_STORE_TABLE;
  afterEach(() => {
    if (saved === undefined) delete process.env.NOTIFICATION_STORE_TABLE;
    else process.env.NOTIFICATION_STORE_TABLE = saved;
  });

  it('requires a database client and a table name', () => {
    delete process.env.NOTIFICATION_STORE_TABLE;
    const ddb = createNotificationStubDdb();
    for (const [options, field] of [
      [undefined, 'ddb'],
      [{ tableName: TABLE }, 'ddb'],
      [{ ddb }, 'tableName'],
      [{ ddb, tableName: '' }, 'tableName'],
    ]) {
      let error;
      try {
        createNotificationStore(options);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(NotificationStoreError);
      expect(error).toMatchObject({
        code: NOTIFICATION_STORE_VALIDATION_ERROR,
        field,
        reason: 'required',
      });
    }
    expect(ddb.sends).toEqual([]);
  });

  it('falls back to NOTIFICATION_STORE_TABLE, read at construction, and sends nothing', async () => {
    process.env.NOTIFICATION_STORE_TABLE = 'from-env';
    const ddb = createNotificationStubDdb();
    const store = createNotificationStore({ ddb, clock: () => T0 });
    expect(ddb.sends).toEqual([]);
    process.env.NOTIFICATION_STORE_TABLE = 'changed-later';

    const { notification } = await store.createNotification(REQUEST);
    await store.getNotification(notification);

    const tables = ddb.sends.flatMap((command) =>
      command.input.TransactItems
        ? command.input.TransactItems.map(({ Put }) => Put.TableName)
        : [command.input.TableName],
    );
    expect(new Set(tables)).toEqual(new Set(['from-env']));
  });

  it('prefers the table name it is given', async () => {
    process.env.NOTIFICATION_STORE_TABLE = 'from-env';
    const { ddb, store } = setup();
    await store.getNotification({
      recipientKey: RECIPIENT,
      notificationId: deriveNotificationId(REQUEST),
    });
    expect(ddb.sends.map((command) => command.input.TableName)).toEqual([TABLE, TABLE]);
  });

  it('defaults the clock, the ID derivation and the retention reader', async () => {
    const ddb = createNotificationStubDdb();
    await createNotificationRetention({ ddb, tableName: TABLE }).writeRetentionDays(45);
    const store = createNotificationStore({ ddb, tableName: TABLE });

    const before = Date.now();
    const { created, notification } = await store.createNotification(REQUEST);
    const after = Date.now();

    expect(created).toBe(true);
    expect(notification.createdAt).toBeGreaterThanOrEqual(before);
    expect(notification.createdAt).toBeLessThanOrEqual(after);
    expect(notification.notificationId).toBe(deriveNotificationId(REQUEST));
    expect(notification.expiresAt).toBe(notification.createdAt + 45 * DAY);
  });
});

describe('notification store main path on the stub', () => {
  it('creates once, replays and gets with the documented requests', async () => {
    const { ddb, store, time } = setup();
    const request = {
      ...REQUEST,
      projectId: 'project-1',
      display: { title: 'Intent terminé', body: '完了しました ✅' },
    };
    const notificationId = deriveNotificationId(REQUEST);
    const timestamp = T0 * 1000 + notificationHomeSlot(notificationId);
    const expiresAt = T0 + 30 * DAY;
    const record = {
      recordVersion: 1,
      notificationId,
      sourceEventId: 'evt-0001',
      recipientKey: RECIPIENT,
      eventType: 'intent.completed',
      projectId: 'project-1',
      createdAt: T0,
      expiresAt,
      ttl: Math.ceil(expiresAt / 1000),
      delivery: {},
      display: { title: 'Intent terminé', body: '完了しました ✅' },
    };
    const lookup = {
      userId: `notification-store#lookup#${notificationId}#${RECIPIENT}`,
      timestamp: 0,
      recordVersion: 1,
      notificationId,
      recipientKey: RECIPIENT,
      recordTimestamp: timestamp,
      createdAt: T0,
      expiresAt,
      ttl: record.ttl,
    };

    // A new notification: one retention read and one atomic write.
    expect(await store.createNotification(request)).toEqual({
      created: true,
      notification: record,
    });
    expect(names(ddb)).toEqual(['GetCommand', 'TransactWriteCommand']);
    expect(time.reads).toBe(1);
    // The lookup entry first, then the record; each only if its key is free.
    expect(ddb.sent('TransactWriteCommand')[0].input).toEqual({
      TransactItems: [
        { Put: { TableName: TABLE, Item: lookup, ...GUARD } },
        { Put: { TableName: TABLE, Item: { userId: RECIPIENT, timestamp, ...record }, ...GUARD } },
      ],
    });
    expect(ddb.all()).toHaveLength(2);

    // A replay with other fields, later: the stored record, nothing written.
    forget(ddb);
    time.now = T0 + 5 * DAY;
    expect(
      await store.createNotification({
        ...REQUEST,
        eventType: 'intent.failed',
        targetId: 'target-9',
        display: { title: 'changed' },
      }),
    ).toEqual({ created: false, notification: record });
    expect(names(ddb)).toEqual(['GetCommand', 'TransactWriteCommand', 'GetCommand', 'GetCommand']);
    expect(ddb.all()).toHaveLength(2);
    expect(ddb.get({ userId: RECIPIENT, timestamp })).toEqual({
      userId: RECIPIENT,
      timestamp,
      ...record,
    });

    // A get: the retention setting, the lookup entry and the record.
    forget(ddb);
    expect(await store.getNotification({ recipientKey: RECIPIENT, notificationId })).toEqual(
      record,
    );
    expect(names(ddb)).toEqual(['GetCommand', 'GetCommand', 'GetCommand']);

    // Every read is a strongly consistent key read on the table, and no request
    // asks for the item that refused a write.
    for (const command of ddb.sends) {
      expect(command.input).toMatchObject({ TableName: TABLE, ConsistentRead: true });
    }
    expect(ddb.sends.map((command) => command.input.Key)).toEqual([
      { userId: 'notification-store#retention-setting', timestamp: 0 },
      { userId: lookup.userId, timestamp: 0 },
      { userId: RECIPIENT, timestamp },
    ]);
  });

  it('sends no idempotency token and never asks for the refusing item', async () => {
    const { ddb, store } = setup();
    await store.createNotification(REQUEST);
    await store.createNotification(REQUEST);

    for (const command of ddb.sent('TransactWriteCommand')) {
      expect(command.input).not.toHaveProperty('ClientRequestToken');
      for (const { Put } of command.input.TransactItems) {
        expect(Put).not.toHaveProperty('ReturnValuesOnConditionCheckFailure');
      }
    }
  });

  it('returns null for an ID that was never issued and for another recipient', async () => {
    const { ddb, store } = setup();
    const { notification } = await store.createNotification(REQUEST);
    forget(ddb);

    expect(
      await store.getNotification({
        recipientKey: RECIPIENT,
        notificationId: deriveNotificationId({ ...REQUEST, sourceEventId: 'evt-never' }),
      }),
    ).toBeNull();
    expect(
      await store.getNotification({
        recipientKey: 'user#someone-else',
        notificationId: notification.notificationId,
      }),
    ).toBeNull();

    // Each stops at the lookup entry, and a get never writes.
    expect(names(ddb)).toEqual(['GetCommand', 'GetCommand', 'GetCommand', 'GetCommand']);
    expect(ddb.all()).toHaveLength(2);
  });

  it('returns a record until its expiry instant and not from it', async () => {
    const { store, time } = setup();
    const { notification } = await store.createNotification(REQUEST);

    time.now = T0 + 30 * DAY - 1;
    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 30 * DAY;
    expect(await store.getNotification(notification)).toBeNull();
  });

  it('applies the retention period in force at the time of the get', async () => {
    const { ddb, store, time } = setup();
    const retention = createNotificationRetention({ ddb, tableName: TABLE });
    const { notification } = await store.createNotification(REQUEST);
    const stored = ddb.all();
    time.now = T0 + 10 * DAY;

    await retention.writeRetentionDays(7);
    expect(await store.getNotification(notification)).toBeNull();

    await retention.writeRetentionDays(90);
    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 30 * DAY;
    expect(await store.getNotification(notification)).toBeNull();

    // Neither change touched the record or its lookup entry.
    expect(ddb.all().filter((item) => item.notificationId)).toEqual(stored);
  });

  it('answers a replay with no notification when the record is expired, missing or unsupported', async () => {
    const query = { recipientKey: RECIPIENT, notificationId: deriveNotificationId(REQUEST) };
    const lookupKey = notificationLookupKey(query);
    const recordOf = (ddb) => ddb.all().find((item) => item.userId === RECIPIENT);
    const changes = {
      expired: ({ time }) => {
        time.now = T0 + 30 * DAY;
      },
      'unsupported record': ({ ddb }) => ddb.put({ ...recordOf(ddb), recordVersion: 2 }),
      'record of another notification': ({ ddb }) =>
        ddb.put({ ...recordOf(ddb), notificationId: 'another-id' }),
      'unsupported lookup entry': ({ ddb }) => ddb.put({ ...ddb.get(lookupKey), recordVersion: 2 }),
      'missing record': ({ ddb }) =>
        ddb.put({ ...ddb.get(lookupKey), recordTimestamp: T0 * 1000 + 1000 }),
    };
    for (const change of Object.values(changes)) {
      const context = setup();
      await context.store.createNotification(REQUEST);
      change(context);
      const stored = context.ddb.all();

      expect(await context.store.createNotification(REQUEST)).toEqual({
        created: false,
        notification: null,
      });

      // Nothing new and nothing changed.
      expect(context.ddb.all()).toEqual(stored);
      expect(await context.store.getNotification(query)).toBeNull();
    }
  });

  it('returns null from get for stored items it cannot use, and leaves them', async () => {
    const { ddb, store } = setup();
    const { notification } = await store.createNotification(REQUEST);
    const other = await store.createNotification({ ...REQUEST, sourceEventId: 'evt-0002' });
    const lookupKey = notificationLookupKey(notification);
    const lookup = ddb.get(lookupKey);
    const record = ddb.get({ userId: RECIPIENT, timestamp: lookup.recordTimestamp });
    const otherTimestamp = ddb.get(notificationLookupKey(other.notification)).recordTimestamp;

    for (const tampered of [
      { ...lookup, recordVersion: 2 },
      { ...lookup, notificationId: other.notification.notificationId },
      { ...lookup, recipientKey: 'user#someone-else' },
      // The lookup entry points to the record of another notification.
      { ...lookup, recordTimestamp: otherTimestamp },
      { ...record, recordVersion: 2 },
      { ...record, recipientKey: 'user#someone-else' },
      { ...record, createdAt: 'yesterday' },
    ]) {
      ddb.put(tampered);
      const stored = ddb.all();

      expect(await store.getNotification(notification)).toBeNull();

      expect(ddb.all()).toEqual(stored);
      ddb.put(lookup);
      ddb.put(record);
    }
    expect(await store.getNotification(notification)).toEqual(notification);
    expect(ddb.sent('PutCommand')).toEqual([]);
  });
});

describe('notification store input that is refused before any request', () => {
  it.each([
    ['no request', undefined, 'request', 'invalid_type'],
    ['a request that is not a map', ['evt-0001'], 'request', 'invalid_type'],
    ['an unknown field', { ...REQUEST, priority: 'high' }, 'request', 'unknown_field'],
    ['no recipient key', { ...REQUEST, recipientKey: undefined }, 'recipientKey', 'required'],
    [
      'a reserved recipient key',
      { ...REQUEST, recipientKey: 'notification-store#retention-setting' },
      'recipientKey',
      'reserved',
    ],
    ['an empty source event ID', { ...REQUEST, sourceEventId: '' }, 'sourceEventId', 'required'],
    ['an event type that is not text', { ...REQUEST, eventType: 7 }, 'eventType', 'invalid_type'],
    [
      'a project ID that is too long',
      { ...REQUEST, projectId: 'p'.repeat(257) },
      'projectId',
      'too_long',
    ],
    [
      'display content over 4,096 bytes',
      { ...REQUEST, display: { body: 'é'.repeat(2047) } },
      'display',
      'too_long',
    ],
    [
      'display content that is not flat text',
      { ...REQUEST, display: { a: { b: 'c' } } },
      'display',
      'invalid_type',
    ],
  ])(
    'refuses %s with no request, no clock reading and no ID',
    async (_label, request, field, reason) => {
      const ids = vi.fn(deriveNotificationId);
      const retention = { readRetentionDays: vi.fn(async () => 30) };
      const { ddb, store, time } = setup({ ids, retention });

      const error = await rejectionOf(store.createNotification(request));

      expect(error).toBeInstanceOf(NotificationStoreError);
      expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
      expect(ddb.sends).toEqual([]);
      expect(time.reads).toBe(0);
      expect(ids).not.toHaveBeenCalled();
      expect(retention.readRetentionDays).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['no argument', undefined],
    ['null', null],
    ['no recipient key', { notificationId: deriveNotificationId(REQUEST) }],
    ['an empty recipient key', { recipientKey: '', notificationId: deriveNotificationId(REQUEST) }],
    [
      'a recipient key that is not text',
      { recipientKey: 42, notificationId: deriveNotificationId(REQUEST) },
    ],
    [
      'a recipient key that is too long',
      { recipientKey: `user#${'u'.repeat(508)}`, notificationId: deriveNotificationId(REQUEST) },
    ],
    [
      'a recipient key in the reserved key space',
      {
        recipientKey: 'notification-store#retention-setting',
        notificationId: deriveNotificationId(REQUEST),
      },
    ],
    ['no notification ID', { recipientKey: RECIPIENT }],
    ['an empty notification ID', { recipientKey: RECIPIENT, notificationId: '' }],
    ['a notification ID that is not text', { recipientKey: RECIPIENT, notificationId: 12345 }],
    [
      'a notification ID with a separator',
      { recipientKey: RECIPIENT, notificationId: 'abc#user#x' },
    ],
    [
      'a notification ID that is too long',
      { recipientKey: RECIPIENT, notificationId: 'a'.repeat(129) },
    ],
  ])('returns null from get for %s with no request', async (_label, query) => {
    const retention = { readRetentionDays: vi.fn(async () => 30) };
    const { ddb, store, time } = setup({ retention });

    expect(await store.getNotification(query)).toBeNull();

    expect(ddb.sends).toEqual([]);
    expect(time.reads).toBe(0);
    expect(retention.readRetentionDays).not.toHaveBeenCalled();
  });
});

describe('notification store storage failures', () => {
  it('raises a storage failure when the retention period cannot be read', async () => {
    const { ddb, store } = setup();
    const { notification } = await store.createNotification(REQUEST);
    const stored = ddb.all();
    const cause = new Error('ProvisionedThroughputExceededException');
    ddb.fail(isRetentionRead, cause);
    forget(ddb);

    expectStorageFailure(
      await rejectionOf(store.createNotification({ ...REQUEST, sourceEventId: 'evt-0002' })),
      'readRetention',
      cause,
    );
    expectStorageFailure(
      await rejectionOf(store.getNotification(notification)),
      'readRetention',
      cause,
    );

    // Never the default of 30 days: nothing was written and nothing else read.
    expect(names(ddb)).toEqual(['GetCommand', 'GetCommand']);
    expect(ddb.all()).toEqual(stored);
  });

  it.each([
    ['lookup entry', isLookupRead],
    ['record', isRecordRead],
  ])('raises a storage failure when the %s cannot be read', async (_label, matches) => {
    const { ddb, store } = setup();
    const { notification } = await store.createNotification(REQUEST);
    const cause = new Error('InternalServerError');
    ddb.fail(matches, cause);

    // A get is never answered with "not found", and a replay never with success.
    expectStorageFailure(await rejectionOf(store.getNotification(notification)), 'get', cause);
    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create', cause);
  });

  it.each([
    ['an error of the request', () => new Error('RequestLimitExceeded')],
    ['a cancellation with an unknown reason', () => transactionCanceled('None', 'ThrottlingError')],
    [
      'a cancellation for a reason on the lookup entry',
      () => transactionCanceled('ValidationError', 'None'),
    ],
    ['a cancellation with no refused item', () => transactionCanceled('None', 'None')],
    [
      'a cancellation without reasons',
      () => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' }),
    ],
  ])('raises a storage failure when the write fails with %s', async (_label, failure) => {
    const { ddb, store } = setup();
    const cause = failure();
    ddb.fail('TransactWriteCommand', cause);

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create', cause);

    // Not repeated, and nothing is stored.
    expect(ddb.sent('TransactWriteCommand')).toHaveLength(1);
    expect(ddb.all()).toEqual([]);
  });

  it.each([
    ['a conflict error', () => transactionConflict()],
    ['a conflict on the record', () => transactionCanceled('None', 'TransactionConflict')],
    ['a conflict on the lookup entry', () => transactionCanceled('TransactionConflict', 'None')],
    // A conflict is not a taken place: the same slot is written again.
    [
      'a conflict next to a taken record place',
      () => transactionCanceled('TransactionConflict', 'ConditionalCheckFailed'),
    ],
  ])('repeats the write in the same slot after %s', async (_label, conflict) => {
    const { ddb, store, time } = setup();
    ddb.fail('TransactWriteCommand', conflict(), 3);

    const { created, notification } = await store.createNotification(REQUEST);

    expect(created).toBe(true);
    const timestamp = T0 * 1000 + notificationHomeSlot(notification.notificationId);
    expect(writtenTimestamps(ddb)).toEqual([timestamp, timestamp, timestamp, timestamp]);
    expect(names(ddb)).toEqual(['GetCommand', ...Array(4).fill('TransactWriteCommand')]);
    expect(time.reads).toBe(1);
    expect(await store.getNotification(notification)).toEqual(notification);
  });

  it('gives up with a storage failure at the maximum number of write attempts', async () => {
    expect(NOTIFICATION_CREATE_MAX_WRITE_ATTEMPTS).toBe(10);

    const last = setup();
    last.ddb.fail('TransactWriteCommand', transactionConflict(), 9);
    expect((await last.store.createNotification(REQUEST)).created).toBe(true);
    expect(last.ddb.sent('TransactWriteCommand')).toHaveLength(10);

    const { ddb, store } = setup();
    const cause = transactionConflict();
    ddb.fail('TransactWriteCommand', cause);

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create', cause);

    expect(ddb.sent('TransactWriteCommand')).toHaveLength(10);
    expect(ddb.all()).toEqual([]);
  });

  it('treats a refusal by the lookup entry as a replay before anything else', async () => {
    const { ddb, store } = setup();
    const { notification } = await store.createNotification(REQUEST);
    forget(ddb);
    ddb.fail(
      'TransactWriteCommand',
      transactionCanceled('ConditionalCheckFailed', 'TransactionConflict'),
      1,
    );

    expect(await store.createNotification(REQUEST)).toEqual({ created: false, notification });
    expect(ddb.sent('TransactWriteCommand')).toHaveLength(1);
  });

  it('writes again when the lookup entry that refused the write is gone', async () => {
    const { ddb, store } = setup();
    ddb.fail('TransactWriteCommand', transactionCanceled('ConditionalCheckFailed', 'None'), 1);

    const { created, notification } = await store.createNotification(REQUEST);

    expect(created).toBe(true);
    expect(names(ddb)).toEqual([
      'GetCommand',
      'TransactWriteCommand',
      'GetCommand',
      'TransactWriteCommand',
    ]);
    expect(await store.getNotification(notification)).toEqual(notification);
  });

  it('counts a lookup entry that is gone against the maximum number of write attempts', async () => {
    const { ddb, store } = setup();
    const cause = transactionCanceled('ConditionalCheckFailed', 'None');
    ddb.fail('TransactWriteCommand', cause);

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create', cause);

    expect(ddb.sent('TransactWriteCommand')).toHaveLength(10);
    expect(ddb.sends.filter(isLookupRead)).toHaveLength(10);
    expect(ddb.all()).toEqual([]);
  });
});

describe('notification store slots', () => {
  const occupy = (ddb, slots, createdAt = T0) => {
    for (const slot of slots) {
      ddb.put({ userId: RECIPIENT, timestamp: createdAt * 1000 + slot, note: `taken-${slot}` });
    }
  };

  it('takes the next slot when the record place is taken and leaves the occupying items', async () => {
    const { ddb, store } = setup();
    const home = notificationHomeSlot(deriveNotificationId(REQUEST));
    occupy(ddb, [home, home + 1]);
    const occupying = ddb.all();

    const { created, notification } = await store.createNotification(REQUEST);

    expect(created).toBe(true);
    const base = T0 * 1000 + home;
    expect(writtenTimestamps(ddb)).toEqual([base, base + 1, base + 2]);
    expect(ddb.all().slice(0, 2)).toEqual(occupying);
    expect(ddb.get(notificationLookupKey(notification)).recordTimestamp).toBe(base + 2);
    // The occupying items were never read.
    expect(ddb.sends.filter(isRecordRead)).toEqual([]);
    expect(await store.getNotification(notification)).toEqual(notification);
    expect(await store.createNotification(REQUEST)).toEqual({ created: false, notification });
  });

  it('goes from slot 999 to slot 0 of the same millisecond', async () => {
    const notificationId = idWithHomeSlot(999);
    const { ddb, store } = setup({ ids: () => notificationId });
    occupy(ddb, [999]);

    const { created, notification } = await store.createNotification(REQUEST);

    expect(created).toBe(true);
    expect(writtenTimestamps(ddb)).toEqual([T0 * 1000 + 999, T0 * 1000]);
    expect(notification.createdAt).toBe(T0);
    expect(await store.getNotification(notification)).toEqual(notification);
  });

  it('raises a storage failure when all 1,000 slots are taken, after one try of each', async () => {
    const { ddb, store, time } = setup();
    occupy(
      ddb,
      Array.from({ length: 1000 }, (_unused, slot) => slot),
    );
    const occupying = ddb.all();
    const home = notificationHomeSlot(deriveNotificationId(REQUEST));

    const error = await rejectionOf(store.createNotification(REQUEST));

    expectStorageFailure(error, 'create');
    expect(error.cause?.name).toBe('TransactionCanceledException');
    expect(writtenTimestamps(ddb)).toEqual(
      Array.from({ length: 1000 }, (_unused, tried) => T0 * 1000 + ((home + tried) % 1000)),
    );
    expect(time.reads).toBe(1);
    // No occupying item was read or changed, and no lookup entry was written.
    expect(names(ddb).filter((name) => name === 'GetCommand')).toHaveLength(1);
    expect(ddb.all()).toEqual(occupying);
  });

  it('skips a slot whose sort value would not be an exact integer', async () => {
    const latest = 9_007_199_254_740;
    const notificationId = idWithHomeSlot(995);
    const { ddb, store, time } = setup({ ids: () => notificationId });
    time.now = latest;

    const { created, notification } = await store.createNotification(REQUEST);

    expect(created).toBe(true);
    // Slots 995 to 999 of this last millisecond are above 2^53 - 1.
    expect(writtenTimestamps(ddb)).toEqual([latest * 1000]);
    expect(Number.isSafeInteger(writtenTimestamps(ddb)[0])).toBe(true);
    expect(await store.getNotification(notification)).toEqual(notification);
  });
});

describe('notification store injected functions', () => {
  it.each([
    ['not a number', () => '1800000000123'],
    ['not an integer', () => 1_800_000_000_123.5],
    ['not a time', () => Number.NaN],
    ['negative', () => -1],
    ['too large for an exact sort value', () => 9_007_199_254_741],
    ['missing', () => undefined],
  ])('raises a storage failure for a clock reading that is %s', async (_label, clock) => {
    const { ddb, store } = setup({ clock });

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create');
    expectStorageFailure(
      await rejectionOf(
        store.getNotification({
          recipientKey: RECIPIENT,
          notificationId: deriveNotificationId(REQUEST),
        }),
      ),
      'get',
    );

    // Only the retention period was read; nothing was written.
    expect(ddb.sends.every(isRetentionRead)).toBe(true);
    expect(ddb.all()).toEqual([]);
  });

  it('raises a storage failure when the clock throws', async () => {
    const cause = new Error('no clock');
    const { ddb, store } = setup({
      clock: () => {
        throw cause;
      },
    });

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create', cause);
    expect(ddb.sent('TransactWriteCommand')).toEqual([]);
  });

  it.each([
    ['empty', () => ''],
    ['not text', () => 12345],
    ['text with a separator', () => 'abc#def'],
    ['too long', () => 'a'.repeat(129)],
    ['missing', () => undefined],
  ])('raises a storage failure for a derived ID that is %s', async (_label, ids) => {
    const { ddb, store } = setup({ ids });

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create');

    expect(ddb.sends).toEqual([]);
  });

  it('raises a storage failure when the ID derivation throws', async () => {
    const cause = new Error('no digest');
    const { ddb, store } = setup({
      ids: () => {
        throw cause;
      },
    });

    expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'create', cause);
    expect(ddb.sends).toEqual([]);
  });

  it('gives the ID derivation the recipient key and the source event ID only', async () => {
    const ids = vi.fn(deriveNotificationId);
    const { store } = setup({ ids });

    await store.createNotification({ ...REQUEST, projectId: 'project-1', display: { title: 't' } });

    expect(ids).toHaveBeenCalledTimes(1);
    expect(ids).toHaveBeenCalledWith({ recipientKey: RECIPIENT, sourceEventId: 'evt-0001' });
  });

  it.each([
    ['a value out of range', async () => 400],
    ['a value that is not a number', async () => '30'],
    ['no value', async () => undefined],
    ['a value that is not a number at all', async () => Number.NaN],
  ])(
    'raises a storage failure when the retention reader returns %s',
    async (_label, readRetentionDays) => {
      const { ddb, store, time } = setup({ retention: { readRetentionDays } });

      expectStorageFailure(await rejectionOf(store.createNotification(REQUEST)), 'readRetention');
      expectStorageFailure(
        await rejectionOf(
          store.getNotification({
            recipientKey: RECIPIENT,
            notificationId: deriveNotificationId(REQUEST),
          }),
        ),
        'readRetention',
      );

      expect(ddb.sends).toEqual([]);
      expect(time.reads).toBe(0);
    },
  );

  it('passes on the storage failure of the retention reader and wraps any other error', async () => {
    const failure = new NotificationStoreError(NOTIFICATION_STORE_STORAGE_FAILURE, 'failed', {
      operation: 'readRetention',
    });
    const passed = setup({
      retention: {
        readRetentionDays: async () => {
          throw failure;
        },
      },
    });
    expect(await rejectionOf(passed.store.createNotification(REQUEST))).toBe(failure);

    const cause = new TypeError('not a reader');
    const wrapped = setup({
      retention: {
        readRetentionDays: async () => {
          throw cause;
        },
      },
    });
    expectStorageFailure(
      await rejectionOf(wrapped.store.createNotification(REQUEST)),
      'readRetention',
      cause,
    );
    expect(wrapped.ddb.sends).toEqual([]);
  });

  it('uses the retention period of the injected reader', async () => {
    const { store } = setup({ retention: { readRetentionDays: async () => 7 } });
    const { notification } = await store.createNotification(REQUEST);
    expect(notification.expiresAt).toBe(T0 + 7 * DAY);
  });
});

describe('notification store outcomes', () => {
  it('tells not found, a validation error and a storage failure apart without the message', async () => {
    const { ddb, store } = setup();

    const notFound = await store.getNotification({
      recipientKey: RECIPIENT,
      notificationId: deriveNotificationId(REQUEST),
    });
    const validation = await rejectionOf(store.createNotification({ ...REQUEST, eventType: '' }));
    ddb.fail('GetCommand', new Error('unavailable'));
    const storage = await rejectionOf(
      store.getNotification({
        recipientKey: RECIPIENT,
        notificationId: deriveNotificationId(REQUEST),
      }),
    );

    expect(notFound).toBeNull();
    expect(validation.code).toBe(NOTIFICATION_STORE_VALIDATION_ERROR);
    expect(validation).toMatchObject({ field: 'eventType', reason: 'required' });
    expect(validation).not.toHaveProperty('operation');
    expect(storage.code).toBe(NOTIFICATION_STORE_STORAGE_FAILURE);
    expect(storage.operation).toBe('readRetention');
    expect(storage).not.toHaveProperty('field');
    expect(validation.code).not.toBe(storage.code);
  });
});

describe('notification store output', () => {
  const MARKERS = [
    'TITLE-7f3a',
    'BODY-9c1d',
    'FIELD-55aa',
    'EVENT-1b2c',
    'RECIPIENT-3d4e',
    'TYPE-6e7f',
  ];
  const request = {
    recipientKey: 'user#RECIPIENT-3d4e',
    sourceEventId: 'EVENT-1b2c',
    eventType: 'TYPE-6e7f',
    display: { title: 'TITLE-7f3a', body: 'BODY-9c1d — ünï' },
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes no log line and puts no caller value in an error message', async () => {
    const written = [];
    const capture = (...parts) => {
      written.push(parts.map(String).join(' '));
      return true;
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
      vi.spyOn(console, method).mockImplementation(capture);
    }
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);

    const { ddb, store } = setup();
    // Success: a create, a replay and a get.
    const { notification } = await store.createNotification(request);
    await store.createNotification(request);
    await store.getNotification(notification);
    // Refused input.
    const errors = [
      await rejectionOf(
        store.createNotification({ ...request, display: { body: `BODY-9c1d${'x'.repeat(4096)}` } }),
      ),
      await rejectionOf(store.createNotification({ ...request, 'FIELD-55aa': 'TITLE-7f3a' })),
      await rejectionOf(
        store.createNotification({ ...request, eventType: `TYPE-6e7f${'x'.repeat(128)}` }),
      ),
    ];
    // Storage failures of a write and of a read.
    ddb.fail('TransactWriteCommand', new Error('unavailable'), 1);
    errors.push(
      await rejectionOf(store.createNotification({ ...request, sourceEventId: 'EVENT-1b2c-2' })),
    );
    ddb.fail(isRecordRead, new Error('unavailable'), 1);
    errors.push(await rejectionOf(store.getNotification(notification)));

    vi.restoreAllMocks();

    expect(errors.map((error) => error?.code)).toEqual([
      NOTIFICATION_STORE_VALIDATION_ERROR,
      NOTIFICATION_STORE_VALIDATION_ERROR,
      NOTIFICATION_STORE_VALIDATION_ERROR,
      NOTIFICATION_STORE_STORAGE_FAILURE,
      NOTIFICATION_STORE_STORAGE_FAILURE,
    ]);
    // The modules write no log line at all.
    expect(written).toEqual([]);
    for (const error of errors) {
      const text = [error.message, String(error), error.stack, JSON.stringify(error)].join('\n');
      for (const marker of MARKERS) expect(text).not.toContain(marker);
    }
  });
});
