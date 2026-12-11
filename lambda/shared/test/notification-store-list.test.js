// The listing of the notification store against DynamoDB Local, with the key
// of the deployed `notifications` table: the query, its order and its pages are
// the real ones. Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
} from '../notification-store-record.js';
import { createNotificationRetention } from '../notification-store-retention.js';
import { createNotificationStore } from '../notification-store.js';
import {
  allItems,
  cleanup,
  countingClient,
  createNotificationTable,
  ddb,
  partitionItems,
  putRawItem,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_123;
const TIME_LIMIT_MS = 120_000;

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
// gets a table of its own, for the tests that change the retention period.
const setup = async (tableName) => {
  const table = tableName ?? (await createNotificationTable('notification-list'));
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

const newestFirst = (records) => records.toReversed();
const idsOf = (records) => records.map((record) => record.notificationId);
const byKey = (items) =>
  items.toSorted((a, b) => a.userId.localeCompare(b.userId, 'en') || a.timestamp - b.timestamp);

const walk = async (store, recipientKey, pageSize) => {
  const pages = [];
  let cursor;
  do {
    const page = await store.listNotifications({ recipientKey, pageSize, cursor });
    pages.push(page);
    cursor = page.cursor;
  } while (cursor !== undefined && pages.length < 1000);
  return pages;
};

let sharedTable;

beforeAll(async () => {
  requireDynamoDbLocal();
  // Shared by the tests that keep the default retention period of 30 days.
  sharedTable = await createNotificationTable('notification-list');
});
afterAll(cleanup);

describe('notification store: listing', () => {
  it(
    'returns three records of each of two recipients to their own recipient only, newest first',
    async () => {
      const context = await setup(sharedTable);
      const [first, second] = [recipient(), recipient()];
      const mine = await seed(context, first, 3, { prefix: 'mine' });
      const theirs = await seed(context, second, 3, { start: T0 + 1, prefix: 'theirs' });
      context.time.now = T0 + 1000;

      const page = await context.store.listNotifications({ recipientKey: first, pageSize: 10 });
      const otherPage = await context.store.listNotifications({
        recipientKey: second,
        pageSize: 10,
      });

      expect(page).toEqual({ notifications: newestFirst(mine) });
      expect(otherPage).toEqual({ notifications: newestFirst(theirs) });
      expect(page).not.toHaveProperty('cursor');
      for (const record of page.notifications) {
        expect(record).not.toHaveProperty('userId');
        expect(record).not.toHaveProperty('timestamp');
        expect(await context.store.getNotification(record)).toEqual(record);
      }
      expect(page.notifications[0].display).toEqual({
        title: 'Titre mine 2',
        excerpt: '抜粋 2 ✅',
      });
    },
    TIME_LIMIT_MS,
  );

  it(
    'gives two records with the identical creation time the same order in two reads',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const created = [];
      for (const sourceEventId of ['evt-same-a', 'evt-same-b']) {
        const { notification } = await context.store.createNotification({
          recipientKey,
          sourceEventId,
          eventType: 'intent.completed',
        });
        created.push(notification);
      }
      expect(created[0].createdAt).toBe(created[1].createdAt);

      const first = await context.store.listNotifications({ recipientKey, pageSize: 5 });
      const second = await context.store.listNotifications({ recipientKey, pageSize: 5 });
      const paged = await walk(context.store, recipientKey, 1);

      expect(idsOf(first.notifications).toSorted()).toEqual(idsOf(created).toSorted());
      expect(second).toEqual(first);
      expect(paged.flatMap((page) => idsOf(page.notifications))).toEqual(
        idsOf(first.notifications),
      );
    },
    TIME_LIMIT_MS,
  );

  it(
    'returns an empty page without a cursor for a recipient with no record',
    async () => {
      const context = await setup(sharedTable);

      const page = await context.store.listNotifications({
        recipientKey: recipient(),
        pageSize: 10,
      });

      expect(page).toEqual({ notifications: [] });
      expect(page).not.toHaveProperty('cursor');
    },
    TIME_LIMIT_MS,
  );

  it(
    'walks seven records in pages of three: 3, 3 and 1, each record exactly once',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const records = await seed(context, recipientKey, 7);

      const pages = await walk(context.store, recipientKey, 3);

      expect(pages.map((page) => page.notifications.length)).toEqual([3, 3, 1]);
      expect(pages.map((page) => typeof page.cursor)).toEqual(['string', 'string', 'undefined']);
      expect(pages[2]).not.toHaveProperty('cursor');
      expect(pages.flatMap((page) => page.notifications)).toEqual(newestFirst(records));
      for (const { cursor } of pages.slice(0, 2)) {
        expect(cursor).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'walks with a page size of one',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const records = await seed(context, recipientKey, 3);

      const pages = await walk(context.store, recipientKey, 1);

      expect(pages.map((page) => page.notifications)).toEqual(
        newestFirst(records).map((record) => [record]),
      );
      expect(pages.at(-1)).not.toHaveProperty('cursor');
    },
    TIME_LIMIT_MS,
  );

  it(
    'walks 230 records in pages of 100 and returns each exactly once',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const records = await seed(context, recipientKey, 230);

      const pages = await walk(context.store, recipientKey, 100);

      expect(pages.map((page) => page.notifications.length)).toEqual([100, 100, 30]);
      expect(pages.flatMap((page) => idsOf(page.notifications))).toEqual(
        idsOf(newestFirst(records)),
      );
    },
    TIME_LIMIT_MS,
  );

  it(
    'passes over five expired newest records and returns the two unexpired ones behind them',
    async () => {
      const context = await setup();
      const recipientKey = recipient();
      const older = await seed(context, recipientKey, 2, { prefix: 'older' });
      // Created under a period of 7 days: their stored expiry comes first.
      await context.retention.writeRetentionDays(7);
      const newer = await seed(context, recipientKey, 5, { start: T0 + DAY, prefix: 'newer' });
      await context.retention.writeRetentionDays(30);
      context.time.now = T0 + 9 * DAY;
      const before = await partitionItems(context.tableName, recipientKey);

      const page = await context.store.listNotifications({ recipientKey, pageSize: 2 });
      const pages = await walk(context.store, recipientKey, 1);

      expect(page).toEqual({ notifications: newestFirst(older) });
      expect(page).not.toHaveProperty('cursor');
      expect(pages.map((each) => each.notifications)).toEqual([[older[1]], [older[0]]]);
      for (const record of newer) {
        expect(await context.store.getNotification(record)).toBeNull();
      }
      // The expired records are still stored, unchanged.
      expect(before).toHaveLength(7);
      expect(await partitionItems(context.tableName, recipientKey)).toEqual(before);
    },
    TIME_LIMIT_MS,
  );

  it(
    'passes over one unsupported item between two valid records and leaves it unchanged',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [oldest] = await seed(context, recipientKey, 1, { start: T0, prefix: 'oldest' });
      const [newest] = await seed(context, recipientKey, 1, { start: T0 + 2, prefix: 'newest' });
      const [low, high] = await partitionItems(context.tableName, recipientKey);
      // Between the two sort values, and without a supported record version.
      const unsupported = {
        ...low,
        timestamp: (T0 + 1) * 1000,
        createdAt: T0 + 1,
        recordVersion: 2,
        notificationId: 'unsupported-item',
      };
      expect(unsupported.timestamp).toBeGreaterThan(low.timestamp);
      expect(unsupported.timestamp).toBeLessThan(high.timestamp);
      await putRawItem(context.tableName, unsupported);

      const page = await context.store.listNotifications({ recipientKey, pageSize: 10 });
      const pages = await walk(context.store, recipientKey, 1);

      expect(page).toEqual({ notifications: [newest, oldest] });
      expect(pages.map((each) => each.notifications)).toEqual([[newest], [oldest]]);
      const stored = await partitionItems(context.tableName, recipientKey);
      expect(stored).toHaveLength(3);
      expect(stored).toContainEqual(unsupported);
    },
    TIME_LIMIT_MS,
  );

  it(
    'includes a record one millisecond before its expiry and omits it at its expiry',
    async () => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      const [record] = await seed(context, recipientKey, 1);

      context.time.now = record.expiresAt - 1;
      const lastMoment = await context.store.listNotifications({ recipientKey, pageSize: 5 });
      context.time.now = record.expiresAt;
      const expired = await context.store.listNotifications({ recipientKey, pageSize: 5 });

      expect(lastMoment).toEqual({ notifications: [record] });
      expect(expired).toEqual({ notifications: [] });
      expect(await partitionItems(context.tableName, recipientKey)).toHaveLength(1);
    },
    TIME_LIMIT_MS,
  );

  it(
    'hides a 10-day-old record from the next listing when the period is shortened to 7 days',
    async () => {
      const context = await setup();
      const recipientKey = recipient();
      const [tenDaysOld] = await seed(context, recipientKey, 1, { prefix: 'ten' });
      const [fiveDaysOld] = await seed(context, recipientKey, 1, {
        start: T0 + 5 * DAY,
        prefix: 'five',
      });
      context.time.now = T0 + 10 * DAY;
      const before = await partitionItems(context.tableName, recipientKey);
      const list = () => context.store.listNotifications({ recipientKey, pageSize: 5 });

      expect(await list()).toEqual({ notifications: [fiveDaysOld, tenDaysOld] });
      await context.retention.writeRetentionDays(7);
      expect(await list()).toEqual({ notifications: [fiveDaysOld] });
      await context.retention.writeRetentionDays(30);
      expect(await list()).toEqual({ notifications: [fiveDaysOld, tenDaysOld] });

      expect(await partitionItems(context.tableName, recipientKey)).toEqual(before);
    },
    TIME_LIMIT_MS,
  );

  it(
    'stops reading at the retention horizon whatever number of hidden records is stored behind it',
    async () => {
      const context = await setup();
      const recipientKey = recipient();
      await context.retention.writeRetentionDays(90);
      await seed(context, recipientKey, 150, { prefix: 'hidden' });
      await context.retention.writeRetentionDays(30);
      const fresh = await seed(context, recipientKey, 2, {
        start: T0 + 40 * DAY,
        prefix: 'fresh',
      });
      context.time.now = T0 + 40 * DAY + 10;

      const page = await context.store.listNotifications({ recipientKey, pageSize: 5 });

      expect(page).toEqual({ notifications: newestFirst(fresh) });
      expect(page).not.toHaveProperty('cursor');
      // The retention read and one storage read of the query.
      expect(context.client.requests).toEqual(['GetCommand', 'QueryCommand']);
    },
    TIME_LIMIT_MS,
  );
});

describe('notification store: listing input', () => {
  it.each([
    ['0', 0, 'out_of_range'],
    ['a negative number', -3, 'out_of_range'],
    ['2.5', 2.5, 'not_integer'],
    ['101', 101, 'out_of_range'],
  ])(
    'refuses a page size of %s without a storage request',
    async (_label, pageSize, reason) => {
      const context = await setup(sharedTable);
      const recipientKey = recipient();
      await seed(context, recipientKey, 2);

      const error = await rejectionOf(context.store.listNotifications({ recipientKey, pageSize }));

      expect(error).toBeInstanceOf(NotificationStoreError);
      expect(error).toMatchObject({
        code: NOTIFICATION_STORE_VALIDATION_ERROR,
        field: 'pageSize',
        reason,
      });
      expect(context.client.requests).toEqual([]);
    },
    TIME_LIMIT_MS,
  );

  it(
    'refuses a cursor the store did not issue and the cursor of another recipient',
    async () => {
      const context = await setup(sharedTable);
      const [first, second] = [recipient(), recipient()];
      await seed(context, first, 3, { prefix: 'mine' });
      const theirs = await seed(context, second, 3, { prefix: 'theirs' });
      const { cursor } = await context.store.listNotifications({
        recipientKey: first,
        pageSize: 1,
      });
      context.client.reset();

      const notIssued = await rejectionOf(
        context.store.listNotifications({
          recipientKey: first,
          pageSize: 1,
          cursor: 'bm90LWEtY3Vyc29y',
        }),
      );
      const ofAnother = await rejectionOf(
        context.store.listNotifications({ recipientKey: second, pageSize: 1, cursor }),
      );

      for (const error of [notIssued, ofAnother]) {
        expect(error).toBeInstanceOf(NotificationStoreError);
        expect(error).toMatchObject({
          code: NOTIFICATION_STORE_VALIDATION_ERROR,
          field: 'cursor',
          reason: 'not_issued',
        });
      }
      expect(context.client.requests).toEqual([]);
      // The other recipient still lists its own records from the top.
      expect(await context.store.listNotifications({ recipientKey: second, pageSize: 5 })).toEqual({
        notifications: newestFirst(theirs),
      });
    },
    TIME_LIMIT_MS,
  );
});

describe('notification store: listing requests', () => {
  it(
    'writes nothing and sends one retention read and queries only',
    async () => {
      const context = await setup();
      const recipientKey = recipient();
      await seed(context, recipientKey, 7);
      const before = byKey(await allItems(context.tableName));

      await walk(context.store, recipientKey, 3);

      expect(context.client.requests).toEqual([
        'GetCommand',
        'QueryCommand',
        'GetCommand',
        'QueryCommand',
        'GetCommand',
        'QueryCommand',
      ]);
      expect(byKey(await allItems(context.tableName))).toEqual(before);
    },
    TIME_LIMIT_MS,
  );

  // Runs last in this file: every store above recorded the kind of each request.
  it('never sent a scan, and nothing but key reads, queries and the atomic write of create', () => {
    expect(requestKinds.has('ScanCommand')).toBe(false);
    expect(
      [...requestKinds].filter(
        (kind) => !['GetCommand', 'QueryCommand', 'TransactWriteCommand'].includes(kind),
      ),
    ).toEqual([]);
  });
});
