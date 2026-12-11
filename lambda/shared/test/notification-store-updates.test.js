// The read update and the delivery update of the notification store against
// DynamoDB Local, with the key of the deployed `notifications` table: the
// conditional writes, what a write reports, and calls made at the same time are
// the real ones. Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
  deriveNotificationId,
  notificationLookupKey,
} from '../notification-store-record.js';
import { createNotificationRetention } from '../notification-store-retention.js';
import { createNotificationStore } from '../notification-store.js';
import {
  allItems,
  cleanup,
  countingClient,
  createNotificationTable,
  ddb,
  deleteRawItem,
  getRawItem,
  partitionItems,
  putRawItem,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_123;
const TIME_LIMIT_MS = 120_000;
const CALLERS = 20;
const RUNS = 10;
const SENT = { status: 'sent' };
const FAILED = { status: 'failed' };

const recipient = () => `user#${randomUUID()}`;
const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

// Every request kind the stores of this file sent, for the check at the end.
const requestKinds = new Set();

// A store with its own clock on `tableName`. Without a table name the store
// gets a table of its own, for the tests that change the retention period or
// compare every item of the table.
const setup = async (tableName) => {
  const table = tableName ?? (await createNotificationTable('notification-updates'));
  const counting = countingClient();
  const client = {
    requests: counting.requests,
    reset: counting.reset,
    send: (command) => {
      requestKinds.add(command.constructor.name);
      return counting.send(command);
    },
  };
  const time = { now: T0 };
  return {
    tableName: table,
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName: table, clock: () => time.now }),
    retention: createNotificationRetention({ ddb, tableName: table }),
  };
};

// Creates `count` notifications for one recipient, one millisecond apart from
// `start`, and returns their records oldest first.
const seed = async (context, recipientKey, count, { start = T0, prefix = 'evt' } = {}) => {
  const records = [];
  for (let index = 0; index < count; index += 1) {
    context.time.now = start + index;
    const { notification } = await context.store.createNotification({
      recipientKey,
      sourceEventId: `${prefix}-${index}`,
      eventType: 'intent.completed',
      display: { title: `Titre ${prefix} ${index}`, excerpt: `抜粋 ${index} ✅` },
    });
    records.push(notification);
  }
  context.client.reset();
  return records;
};

const deliver = (store, { recipientKey, notificationId }, channel, outcome) =>
  store.recordNotificationDelivery({ recipientKey, notificationId, channel, outcome });

const rawRecordOf = async (tableName, { recipientKey, notificationId }) =>
  (await partitionItems(tableName, recipientKey)).find(
    (item) => item.notificationId === notificationId,
  );
const lookupEntryOf = (tableName, record) => getRawItem(tableName, notificationLookupKey(record));
const keyOf = ({ userId, timestamp }) => ({ userId, timestamp });
const byKey = (items) =>
  items.toSorted((a, b) => a.userId.localeCompare(b.userId, 'en') || a.timestamp - b.timestamp);

// A store on `context` whose first Update is preceded by `interfere`: what
// another caller does between the read and the write of this one.
const racingStore = (context, interfere) => {
  let done = false;
  const send = async (command) => {
    if (!done && command.constructor.name === 'UpdateCommand') {
      done = true;
      await interfere();
    }
    return context.client.send(command);
  };
  return createNotificationStore({
    ddb: { send },
    tableName: context.tableName,
    clock: () => context.time.now,
  });
};

let sharedTable;

beforeAll(async () => {
  requireDynamoDbLocal();
  // Shared by the tests that keep the default retention period of 30 days.
  sharedTable = await createNotificationTable('notification-updates');
});
afterAll(cleanup);

describe('notification store: read update', () => {
  it(
    'marks an unread notification read with the time of the call, and a repeat changes nothing',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record, untouched] = await seed(context, recipientKey, 2);
      const before = await rawRecordOf(context.tableName, record);
      const lookupBefore = await lookupEntryOf(context.tableName, record);
      const untouchedBefore = await rawRecordOf(context.tableName, untouched);

      context.time.now = T0 + 5000;
      const first = await context.store.markNotificationRead(record);
      const stored = await rawRecordOf(context.tableName, record);
      context.client.reset();
      context.time.now = T0 + 9000;
      const second = await context.store.markNotificationRead(record);

      expect(record).not.toHaveProperty('readAt');
      expect(first).toEqual({ ...record, readAt: T0 + 5000 });
      // Only the read time was written.
      expect(stored).toEqual({ ...before, readAt: T0 + 5000 });
      expect(second).toEqual(first);
      expect(context.client.requests).toEqual(['GetCommand', 'GetCommand', 'GetCommand']);
      expect(await rawRecordOf(context.tableName, record)).toEqual(stored);
      expect(await lookupEntryOf(context.tableName, record)).toEqual(lookupBefore);
      expect(await rawRecordOf(context.tableName, untouched)).toEqual(untouchedBefore);
      expect(await context.store.getNotification(record)).toEqual(first);
      const page = await context.store.listNotifications({ recipientKey, pageSize: 5 });
      expect(page).toEqual({ notifications: [untouched, first] });
    },
    TIME_LIMIT_MS,
  );

  it(
    'gives not-found for an ID that was never issued and creates nothing',
    async () => {
      const context = await setup();
      const recipientKey = recipient();
      await seed(context, recipientKey, 1);
      const before = byKey(await allItems(context.tableName));

      const result = await context.store.markNotificationRead({
        recipientKey,
        notificationId: deriveNotificationId({ recipientKey, sourceEventId: 'never' }),
      });

      expect(result).toBeNull();
      expect(context.client.requests).toEqual(['GetCommand', 'GetCommand']);
      expect(byKey(await allItems(context.tableName))).toEqual(before);
    },
    TIME_LIMIT_MS,
  );

  it(
    'marks a record one millisecond before its expiry and gives not-found at its expiry',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [early, late] = await seed(context, recipientKey, 2);
      const lateBefore = await rawRecordOf(context.tableName, late);

      context.time.now = early.expiresAt - 1;
      const marked = await context.store.markNotificationRead(early);
      context.time.now = late.expiresAt;
      context.client.reset();
      const expired = await context.store.markNotificationRead(late);

      expect(marked.readAt).toBe(early.expiresAt - 1);
      expect(expired).toBeNull();
      expect(context.client.requests).not.toContain('UpdateCommand');
      // The expired record is still stored, unchanged and unread.
      expect(await rawRecordOf(context.tableName, late)).toEqual(lateBefore);
    },
    TIME_LIMIT_MS,
  );

  it(
    'gives not-found for the ID of another recipient, leaves that record unread and creates nothing',
    async () => {
      const context = await setup();
      const [mine, theirs] = [recipient(), recipient()];
      const [record] = await seed(context, theirs, 1);
      const before = byKey(await allItems(context.tableName));

      const result = await context.store.markNotificationRead({
        recipientKey: mine,
        notificationId: record.notificationId,
      });

      expect(result).toBeNull();
      expect(context.client.requests).not.toContain('UpdateCommand');
      expect(byKey(await allItems(context.tableName))).toEqual(before);
      expect(await partitionItems(context.tableName, mine)).toEqual([]);
      expect(await context.store.getNotification(record)).toEqual(record);
    },
    TIME_LIMIT_MS,
  );

  it(
    'marks the record of one recipient of a source event and leaves the record of the other unread',
    async () => {
      const context = await setup(sharedTable);
      const request = { sourceEventId: `evt-${randomUUID()}`, eventType: 'intent.completed' };
      const { notification: mine } = await context.store.createNotification({
        ...request,
        recipientKey: recipient(),
      });
      // A recipient key that is not a personal key.
      const { notification: theirs } = await context.store.createNotification({
        ...request,
        recipientKey: `team#${randomUUID()}`,
      });
      const theirsBefore = await rawRecordOf(context.tableName, theirs);
      context.time.now = T0 + 100;

      const result = await context.store.markNotificationRead(mine);

      expect(mine.notificationId).not.toBe(theirs.notificationId);
      expect(result).toEqual({ ...mine, readAt: T0 + 100 });
      expect(await rawRecordOf(context.tableName, theirs)).toEqual(theirsBefore);
      expect(await context.store.getNotification(theirs)).toEqual(theirs);

      // The other recipient marks its own record later, with its own time.
      context.time.now = T0 + 200;
      expect(await context.store.markNotificationRead(theirs)).toEqual({
        ...theirs,
        readAt: T0 + 200,
      });
      expect((await context.store.getNotification(mine)).readAt).toBe(T0 + 100);
    },
    TIME_LIMIT_MS,
  );

  it(
    'gives not-found for an item that is not a supported record and leaves it unchanged',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);
      const raw = await rawRecordOf(context.tableName, record);
      const unsupported = { ...raw, recordVersion: 2 };
      await putRawItem(context.tableName, unsupported);

      const read = await context.store.markNotificationRead(record);
      const delivered = await deliver(context.store, record, 'email', SENT);

      expect(read).toBeNull();
      expect(delivered).toBeNull();
      expect(context.client.requests).not.toContain('UpdateCommand');
      expect(await getRawItem(context.tableName, keyOf(raw))).toEqual(unsupported);
    },
    TIME_LIMIT_MS,
  );

  it(
    'hides a 10-day-old record from the next update when the period is shortened to 7 days',
    async () => {
      const context = await setup();
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);
      context.time.now = T0 + 10 * DAY;
      const before = await partitionItems(context.tableName, recipientKey);

      await context.retention.writeRetentionDays(7);
      expect(await context.store.markNotificationRead(record)).toBeNull();
      expect(await deliver(context.store, record, 'email', SENT)).toBeNull();
      expect(await partitionItems(context.tableName, recipientKey)).toEqual(before);

      await context.retention.writeRetentionDays(30);
      const read = await context.store.markNotificationRead(record);
      const delivered = await deliver(context.store, record, 'email', SENT);
      expect(delivered).toEqual({
        ...record,
        readAt: T0 + 10 * DAY,
        delivery: { email: { status: 'sent', updatedAt: T0 + 10 * DAY } },
      });
      // No update rewrites a stored expiry.
      expect(read.expiresAt).toBe(record.expiresAt);
      expect(delivered.ttl).toBe(record.ttl);
    },
    TIME_LIMIT_MS,
  );
});

describe('notification store: delivery update', () => {
  it(
    'records the status and the time of the call for one channel and writes nothing else',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);
      const before = await rawRecordOf(context.tableName, record);
      const lookupBefore = await lookupEntryOf(context.tableName, record);
      context.time.now = T0 + 4000;

      const result = await deliver(context.store, record, 'email', SENT);

      const delivery = { email: { status: 'sent', updatedAt: T0 + 4000 } };
      expect(result).toEqual({ ...record, delivery });
      expect(result).not.toHaveProperty('readAt');
      expect(context.client.requests).toEqual([
        'GetCommand',
        'GetCommand',
        'GetCommand',
        'UpdateCommand',
      ]);
      expect(await rawRecordOf(context.tableName, record)).toEqual({ ...before, delivery });
      expect(await lookupEntryOf(context.tableName, record)).toEqual(lookupBefore);
      expect(await context.store.getNotification(record)).toEqual(result);
    },
    TIME_LIMIT_MS,
  );

  it(
    'keeps the outcomes of two channels apart, and reads channel names back exactly',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);

      context.time.now = T0 + 10;
      await deliver(context.store, record, 'in-app', SENT);
      context.time.now = T0 + 20;
      await deliver(context.store, record, 'web_push', FAILED);
      context.time.now = T0 + 30;
      const result = await deliver(context.store, record, `c${'9'.repeat(63)}`, SENT);

      expect(result.delivery).toEqual({
        'in-app': { status: 'sent', updatedAt: T0 + 10 },
        web_push: { status: 'failed', updatedAt: T0 + 20 },
        [`c${'9'.repeat(63)}`]: { status: 'sent', updatedAt: T0 + 30 },
      });
      expect(await context.store.getNotification(record)).toEqual(result);
    },
    TIME_LIMIT_MS,
  );

  it(
    'records an outcome on a read notification and keeps its read time',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);
      context.time.now = T0 + 10;
      await context.store.markNotificationRead(record);
      context.time.now = T0 + 20;

      const result = await deliver(context.store, record, 'email', SENT);

      expect(result).toEqual({
        ...record,
        readAt: T0 + 10,
        delivery: { email: { status: 'sent', updatedAt: T0 + 20 } },
      });
    },
    TIME_LIMIT_MS,
  );

  it(
    'keeps the notification stored, retrievable and listed after a failure that is recorded three times',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);

      for (const offset of [100, 200, 300]) {
        context.time.now = T0 + offset;
        await deliver(context.store, record, 'email', FAILED);
      }

      const expected = {
        ...record,
        delivery: { email: { status: 'failed', updatedAt: T0 + 300 } },
      };
      expect(await context.store.getNotification(record)).toEqual(expected);
      expect(await context.store.listNotifications({ recipientKey, pageSize: 5 })).toEqual({
        notifications: [expected],
      });
      const raw = await rawRecordOf(context.tableName, record);
      expect(Object.keys(raw.delivery.email).toSorted()).toEqual(['status', 'updatedAt']);
      expect(await partitionItems(context.tableName, recipientKey)).toHaveLength(1);
    },
    TIME_LIMIT_MS,
  );

  it(
    'records three outcomes of one channel as given; the ID, the key and the expiry do not move',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [older, record, newer] = await seed(context, recipientKey, 3);
      const before = await rawRecordOf(context.tableName, record);
      const results = [];

      for (const [offset, outcome] of [
        [100, SENT],
        [200, FAILED],
        [300, SENT],
      ]) {
        context.time.now = T0 + offset;
        results.push(await deliver(context.store, record, 'email', outcome));
      }

      expect(results.map((result) => result.delivery.email)).toEqual([
        { status: 'sent', updatedAt: T0 + 100 },
        { status: 'failed', updatedAt: T0 + 200 },
        { status: 'sent', updatedAt: T0 + 300 },
      ]);
      for (const result of results) {
        expect(result.notificationId).toBe(record.notificationId);
      }
      expect(await rawRecordOf(context.tableName, record)).toEqual({
        ...before,
        delivery: { email: { status: 'sent', updatedAt: T0 + 300 } },
      });
      const page = await context.store.listNotifications({ recipientKey, pageSize: 5 });
      expect(page.notifications.map((each) => each.notificationId)).toEqual(
        [newer, record, older].map((each) => each.notificationId),
      );
    },
    TIME_LIMIT_MS,
  );

  it(
    'gives not-found for an ID that was never issued and for the ID of another recipient, and creates nothing',
    async () => {
      const context = await setup();
      const [mine, theirs] = [recipient(), recipient()];
      const [record] = await seed(context, theirs, 1);
      const before = byKey(await allItems(context.tableName));

      const neverIssued = await deliver(
        context.store,
        {
          recipientKey: mine,
          notificationId: deriveNotificationId({ recipientKey: mine, sourceEventId: 'never' }),
        },
        'email',
        SENT,
      );
      const ofAnother = await deliver(
        context.store,
        { recipientKey: mine, notificationId: record.notificationId },
        'email',
        SENT,
      );

      expect(neverIssued).toBeNull();
      expect(ofAnother).toBeNull();
      expect(context.client.requests).not.toContain('UpdateCommand');
      expect(byKey(await allItems(context.tableName))).toEqual(before);
      expect(await context.store.getNotification(record)).toEqual(record);
    },
    TIME_LIMIT_MS,
  );

  it(
    'refuses a channel or an outcome that is not allowed without a storage request',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);
      const before = await rawRecordOf(context.tableName, record);

      const errors = [
        await rejectionOf(deliver(context.store, record, 'Email', SENT)),
        await rejectionOf(deliver(context.store, record, 'email', { status: 'delivered' })),
        await rejectionOf(
          deliver(context.store, record, 'email', { status: 'failed', error: 'mailbox full' }),
        ),
      ];

      for (const error of errors) expect(error).toBeInstanceOf(NotificationStoreError);
      expect(errors.map(({ code, field, reason }) => ({ code, field, reason }))).toEqual([
        { code: NOTIFICATION_STORE_VALIDATION_ERROR, field: 'channel', reason: 'not_allowed' },
        { code: NOTIFICATION_STORE_VALIDATION_ERROR, field: 'status', reason: 'not_allowed' },
        { code: NOTIFICATION_STORE_VALIDATION_ERROR, field: 'outcome', reason: 'unknown_field' },
      ]);
      expect(context.client.requests).toEqual([]);
      expect(await rawRecordOf(context.tableName, record)).toEqual(before);
    },
    TIME_LIMIT_MS,
  );

  it(
    'returns the stored record, with its read time and its outcomes, when the source event is created again',
    async () => {
      const context = await setup(sharedTable);
      const request = {
        recipientKey: recipient(),
        sourceEventId: 'evt-replay',
        eventType: 'intent.completed',
        display: { title: 'Premier titre', excerpt: '抜粋 ✅' },
      };
      const { notification } = await context.store.createNotification(request);
      context.time.now = T0 + 100;
      await context.store.markNotificationRead(notification);
      const updated = await deliver(context.store, notification, 'email', FAILED);
      const before = await partitionItems(context.tableName, request.recipientKey);
      context.time.now = T0 + 200;

      const replay = await context.store.createNotification({
        ...request,
        display: { title: 'Autre titre' },
      });

      expect(replay).toEqual({ created: false, notification: updated });
      expect(replay.notification).toMatchObject({
        notificationId: notification.notificationId,
        readAt: T0 + 100,
        delivery: { email: { status: 'failed', updatedAt: T0 + 100 } },
        display: request.display,
      });
      expect(await partitionItems(context.tableName, request.recipientKey)).toEqual(before);
    },
    TIME_LIMIT_MS,
  );
});

describe('notification store: conditional writes of the updates', () => {
  it(
    'returns the first read time when another call marked the notification between the read and the write',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);
      const raw = await rawRecordOf(context.tableName, record);
      const store = racingStore(context, () =>
        putRawItem(context.tableName, { ...raw, readAt: T0 + 5 }),
      );
      context.time.now = T0 + 9;

      const result = await store.markNotificationRead(record);

      expect(result).toEqual({ ...record, readAt: T0 + 5 });
      expect(await getRawItem(context.tableName, keyOf(raw))).toEqual({
        ...raw,
        readAt: T0 + 5,
      });
      // The refused write is followed by one more key read of the record.
      expect(context.client.requests).toEqual([
        'GetCommand',
        'GetCommand',
        'GetCommand',
        'UpdateCommand',
        'GetCommand',
      ]);
    },
    TIME_LIMIT_MS,
  );

  it(
    'creates no item and gives not-found when the record is gone at the time of the write',
    async () => {
      for (const update of [
        (store, record) => store.markNotificationRead(record),
        (store, record) => deliver(store, record, 'email', SENT),
      ]) {
        const context = await setup(sharedTable);
        const recipientKey = recipient();
        const [record] = await seed(context, recipientKey, 1);
        const raw = await rawRecordOf(context.tableName, record);
        const store = racingStore(context, () => deleteRawItem(context.tableName, keyOf(raw)));

        const result = await update(store, record);

        expect(result).toBeNull();
        expect(context.client.requests).toContain('UpdateCommand');
        expect(await partitionItems(context.tableName, recipientKey)).toEqual([]);
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'changes nothing and gives not-found when the place holds another notification at the time of the write',
    async () => {
      for (const update of [
        (store, record) => store.markNotificationRead(record),
        (store, record) => deliver(store, record, 'email', SENT),
      ]) {
        const context = await setup(sharedTable);
        const recipientKey = recipient();
        const [record] = await seed(context, recipientKey, 1);
        const raw = await rawRecordOf(context.tableName, record);
        const other = { ...raw, notificationId: 'another-notification' };
        const store = racingStore(context, () => putRawItem(context.tableName, other));

        const result = await update(store, record);

        expect(result).toBeNull();
        expect(await partitionItems(context.tableName, recipientKey)).toEqual([other]);
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'returns the record as the write reports it: a change made between the read and the write is in the result',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [first, second] = await seed(context, recipientKey, 2);
      const entry = { status: 'sent', updatedAt: T0 + 3 };
      const firstRaw = await rawRecordOf(context.tableName, first);
      const secondRaw = await rawRecordOf(context.tableName, second);
      context.time.now = T0 + 9;

      const read = await racingStore(context, () =>
        putRawItem(context.tableName, { ...firstRaw, delivery: { push: entry } }),
      ).markNotificationRead(first);
      const delivered = await deliver(
        racingStore(context, () => putRawItem(context.tableName, { ...secondRaw, readAt: T0 + 3 })),
        second,
        'email',
        FAILED,
      );

      expect(read).toEqual({ ...first, delivery: { push: entry }, readAt: T0 + 9 });
      expect(delivered).toEqual({
        ...second,
        readAt: T0 + 3,
        delivery: { email: { status: 'failed', updatedAt: T0 + 9 } },
      });
    },
    TIME_LIMIT_MS,
  );
});

describe('notification store: updates made at the same time', () => {
  // Every caller has its own store, as separate Lambda instances would.
  const storeAt = (tableName, now) => createNotificationStore({ ddb, tableName, clock: () => now });

  it(
    'keeps both a read update and a delivery update made at the same time',
    async () => {
      const context = await setup(sharedTable);
      for (let run = 0; run < RUNS; run += 1) {
        const recipientKey = recipient();
        const [record] = await seed(context, recipientKey, 1, { prefix: `run-${run}` });

        const [read, delivered] = await Promise.all([
          storeAt(context.tableName, T0 + 10).markNotificationRead(record),
          deliver(storeAt(context.tableName, T0 + 20), record, 'email', SENT),
        ]);

        const expected = {
          ...record,
          readAt: T0 + 10,
          delivery: { email: { status: 'sent', updatedAt: T0 + 20 } },
        };
        expect(await context.store.getNotification(record)).toEqual(expected);
        // Each call returns the record as its own write left it.
        expect(read.readAt).toBe(T0 + 10);
        expect(delivered.delivery.email).toEqual({ status: 'sent', updatedAt: T0 + 20 });
        expect(await partitionItems(context.tableName, recipientKey)).toHaveLength(1);
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'records one read time for 20 read updates made at the same time, and every call returns it',
    async () => {
      const context = await setup(sharedTable);
      for (let run = 0; run < RUNS; run += 1) {
        const recipientKey = recipient();
        const [record] = await seed(context, recipientKey, 1, { prefix: `run-${run}` });

        const results = await Promise.all(
          Array.from({ length: CALLERS }, (_unused, caller) =>
            storeAt(context.tableName, T0 + 100 + caller).markNotificationRead(record),
          ),
        );

        const stored = await context.store.getNotification(record);
        expect(stored.readAt).toBeGreaterThanOrEqual(T0 + 100);
        expect(stored.readAt).toBeLessThan(T0 + 100 + CALLERS);
        for (const result of results) expect(result).toEqual(stored);
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'keeps the outcomes of 20 channels recorded at the same time, and one entry for a channel recorded 20 times',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [many, same] = await seed(context, recipientKey, 2);

      await Promise.all(
        Array.from({ length: CALLERS }, (_unused, caller) =>
          deliver(storeAt(context.tableName, T0 + 100 + caller), many, `channel-${caller}`, SENT),
        ),
      );
      await Promise.all(
        Array.from({ length: CALLERS }, (_unused, caller) =>
          deliver(
            storeAt(context.tableName, T0 + 100 + caller),
            same,
            'email',
            caller % 2 ? SENT : FAILED,
          ),
        ),
      );

      const { delivery } = await context.store.getNotification(many);
      expect(Object.keys(delivery).toSorted()).toEqual(
        Array.from({ length: CALLERS }, (_unused, caller) => `channel-${caller}`).toSorted(),
      );
      for (let caller = 0; caller < CALLERS; caller += 1) {
        expect(delivery[`channel-${caller}`]).toEqual({
          status: 'sent',
          updatedAt: T0 + 100 + caller,
        });
      }
      // One of the 20 outcomes stays, whole: its status with its own time.
      const { email, ...others } = (await context.store.getNotification(same)).delivery;
      expect(others).toEqual({});
      const caller = email.updatedAt - (T0 + 100);
      expect(caller).toBeGreaterThanOrEqual(0);
      expect(caller).toBeLessThan(CALLERS);
      expect(email.status).toBe(caller % 2 ? 'sent' : 'failed');
    },
    TIME_LIMIT_MS,
  );
});

describe('notification store: requests of the updates', () => {
  it(
    'sends the same requests for a recipient with one record and for a recipient with 200 records',
    async () => {
      const context = await setup(sharedTable);
      const [single] = await seed(context, recipient(), 1, { prefix: 'single' });
      const many = await seed(context, recipient(), 200, { prefix: 'many' });
      const sequences = {};

      for (const [label, record] of [
        ['one', single],
        ['many', many[0]],
      ]) {
        context.client.reset();
        await context.store.markNotificationRead(record);
        await context.store.markNotificationRead(record);
        await deliver(context.store, record, 'email', SENT);
        await deliver(context.store, record, 'email', FAILED);
        sequences[label] = [...context.client.requests];
      }

      expect(sequences.many).toEqual(sequences.one);
      const writing = ['GetCommand', 'GetCommand', 'GetCommand', 'UpdateCommand'];
      const alreadyRead = ['GetCommand', 'GetCommand', 'GetCommand'];
      expect(sequences.one).toEqual([writing, alreadyRead, writing, writing].flat());
    },
    TIME_LIMIT_MS,
  );

  // Runs last in this file: every store above recorded the kind of each request.
  it('never sent a scan, a query for an update, or a delete', () => {
    expect(requestKinds.has('ScanCommand')).toBe(false);
    expect(requestKinds.has('DeleteCommand')).toBe(false);
    expect(
      [...requestKinds].filter(
        (kind) =>
          !['GetCommand', 'QueryCommand', 'TransactWriteCommand', 'UpdateCommand'].includes(kind),
      ),
    ).toEqual([]);
  });
});
