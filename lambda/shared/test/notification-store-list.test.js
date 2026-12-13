// The listing and the unread count of the notification store against DynamoDB
// Local: the two queries on the local secondary indexes are the real ones.
// Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NOTIFICATION_STORE_VALIDATION_ERROR } from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  cleanup,
  countingClient,
  createNotificationTable,
  deleteRawItem,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_123;

const recipient = () => `user#${randomUUID()}`;
const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable();
});
afterAll(cleanup);

const setup = (options = {}) => {
  const client = countingClient();
  const time = { now: T0 };
  return {
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now, ...options }),
  };
};

// `count` notifications of one recipient, `step` milliseconds apart, returned
// newest first: the order of the listing.
const seed = async ({ store, time }, recipientKey, count, step = 1000) => {
  const records = [];
  for (let index = 0; index < count; index += 1) {
    const { notification } = await store.createNotification({
      recipientKey,
      sourceEventId: `event-${randomUUID()}`,
      eventType: 'discussion.mention',
    });
    records.unshift(notification);
    time.now += step;
  }
  return records;
};

// Every page of a listing, from the newest record on.
const walk = async (store, recipientKey, pageSize) => {
  const pages = [];
  let cursor;
  do {
    const page = await store.listNotifications({ recipientKey, pageSize, cursor });
    pages.push(page.notifications);
    ({ cursor } = page);
  } while (cursor);
  return pages;
};

describe('notification store: listing', () => {
  it('returns the records of the recipient of the call only, newest first, as get returns them', async () => {
    const context = setup();
    const [mine, other] = [recipient(), recipient()];
    const records = await seed(context, mine, 3);
    await seed(context, other, 2);

    const page = await context.store.listNotifications({ recipientKey: mine, pageSize: 10 });

    expect(page).toEqual({ notifications: records });
    expect(await context.store.getNotification(records[0])).toEqual(page.notifications[0]);
    expect(
      await context.store.listNotifications({ recipientKey: recipient(), pageSize: 10 }),
    ).toEqual({ notifications: [] });
  });

  it('walks seven records in pages of three, and gives no cursor with the last record', async () => {
    const context = setup();
    const recipientKey = recipient();
    const records = await seed(context, recipientKey, 7);

    expect(await walk(context.store, recipientKey, 3)).toEqual([
      records.slice(0, 3),
      records.slice(3, 6),
      records.slice(6),
    ]);
    // A page that ends exactly with the last record has no cursor either.
    expect(await walk(context.store, recipientKey, 7)).toEqual([records]);
  });

  it('walks records of one creation time in the same order every time, each exactly once', async () => {
    const context = setup();
    const recipientKey = recipient();
    const records = await seed(context, recipientKey, 5, 0);

    const pages = await walk(context.store, recipientKey, 2);

    expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
    const ids = pages.flat().map((record) => record.notificationId);
    expect(ids.toSorted()).toEqual(records.map((record) => record.notificationId).toSorted());
    expect((await walk(context.store, recipientKey, 5))[0].map((r) => r.notificationId)).toEqual(
      ids,
    );
  });

  it('returns a full page of 100 and the rest on the next page', async () => {
    const context = setup();
    const recipientKey = recipient();
    await seed(context, recipientKey, 103);

    const pages = await walk(context.store, recipientKey, 100);

    expect(pages.map((page) => page.length)).toEqual([100, 3]);
    expect(await context.store.countUnreadNotifications({ recipientKey })).toBe(103);
  });

  it('gives the same page for the same cursor, and continues below it when records come and go', async () => {
    const context = setup();
    const recipientKey = recipient();
    const records = await seed(context, recipientKey, 5);
    const first = await context.store.listNotifications({ recipientKey, pageSize: 2 });
    const next = { recipientKey, pageSize: 2, cursor: first.cursor };
    expect(first.cursor).toBe(`${records[1].createdAt}.${records[1].notificationId}`);
    expect(await context.store.listNotifications(next)).toEqual(
      await context.store.listNotifications(next),
    );

    // A record created during the walk is above the cursor, and the record the
    // cursor names is deleted, as time to live does: the page is the same.
    await seed(context, recipientKey, 1);
    await deleteRawItem(tableName, records[1]);

    expect(await context.store.listNotifications(next)).toEqual({
      notifications: records.slice(2, 4),
      cursor: `${records[3].createdAt}.${records[3].notificationId}`,
    });
  });

  it('passes over expired records that are still stored and fills the page from the records behind them', async () => {
    const period = { days: 90 };
    const context = setup({ retentionDays: () => period.days });
    const recipientKey = recipient();
    const kept = await seed(context, recipientKey, 3);
    period.days = 7;
    await seed(context, recipientKey, 5);

    // The five newest records have expired, the three older ones have not.
    context.time.now = T0 + 8 * DAY;
    context.client.reset();

    expect(await walk(context.store, recipientKey, 2)).toEqual([kept.slice(0, 2), kept.slice(2)]);
    expect(context.client.requests.every((name) => name === 'QueryCommand')).toBe(true);
    expect(await context.store.countUnreadNotifications({ recipientKey })).toBe(3);
  });

  // Expired records are the oldest: they wait for time to live at the end of
  // the listing, behind a page that is already full.
  it('passes over a backlog of expired records behind a full page with a few queries, not one per record', async () => {
    const context = setup({ retentionDays: 7 });
    const recipientKey = recipient();
    await seed(context, recipientKey, 20);
    context.time.now = T0 + 6 * DAY;
    const kept = await seed(context, recipientKey, 10);

    // The twenty older records have expired, the ten newer ones have not.
    context.time.now = T0 + 8 * DAY;
    context.client.reset();

    expect(await context.store.listNotifications({ recipientKey, pageSize: 10 })).toEqual({
      notifications: kept,
    });
    // One query for the page, and one for every eleven expired records.
    expect(context.client.requests.length).toBeLessThanOrEqual(3);
  });

  it('reads the records of the recipient of the call only, whatever the cursor holds', async () => {
    const context = setup();
    const [mine, other] = [recipient(), recipient()];
    const records = await seed(context, mine, 2);
    await seed(context, other, 4);
    const foreign = await context.store.listNotifications({ recipientKey: other, pageSize: 1 });

    // The cursor of the other recipient is above both records of this one.
    expect(
      await context.store.listNotifications({
        recipientKey: mine,
        pageSize: 10,
        cursor: foreign.cursor,
      }),
    ).toEqual({ notifications: records });
  });
});

describe('notification store: listing input', () => {
  it.each([
    ['no page size', { pageSize: undefined }, 'pageSize', 'required'],
    ['a page size that is not a number', { pageSize: '10' }, 'pageSize', 'invalid_type'],
    ['a page size that is not whole', { pageSize: 2.5 }, 'pageSize', 'not_integer'],
    ['a page size of 0', { pageSize: 0 }, 'pageSize', 'out_of_range'],
    ['a page size of 101', { pageSize: 101 }, 'pageSize', 'out_of_range'],
    ['a cursor that is not text', { cursor: 17 }, 'cursor', 'invalid_type'],
    ['an empty cursor', { cursor: '' }, 'cursor', 'invalid'],
    ['a cursor without an ID', { cursor: '1800000000123' }, 'cursor', 'invalid'],
    ['a cursor with a time that is not a number', { cursor: 'abc.def' }, 'cursor', 'invalid'],
    [
      'a cursor with a time beyond exact numbers',
      { cursor: `${'9'.repeat(16)}.a` },
      'cursor',
      'invalid',
    ],
  ])('refuses %s before any request is sent', async (_, change, field, reason) => {
    const { store, client } = setup();

    const error = await rejectionOf(
      store.listNotifications({ recipientKey: recipient(), pageSize: 10, ...change }),
    );

    expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
    expect(client.requests).toEqual([]);
  });

  it('treats a cursor of null as no cursor, and gives an empty page for a call that names no recipient', async () => {
    const context = setup();
    const recipientKey = recipient();
    const records = await seed(context, recipientKey, 2);

    expect(
      await context.store.listNotifications({ recipientKey, pageSize: 10, cursor: null }),
    ).toEqual({ notifications: records });

    context.client.reset();
    for (const key of [undefined, '', 42, `user#${'u'.repeat(508)}`]) {
      expect(await context.store.listNotifications({ recipientKey: key, pageSize: 10 })).toEqual({
        notifications: [],
      });
      expect(await context.store.countUnreadNotifications({ recipientKey: key })).toBe(0);
    }
    expect(context.client.requests).toEqual([]);
  });
});

describe('notification store: unread count', () => {
  it('counts the unread records of the recipient of the call, and follows the read updates only', async () => {
    const context = setup();
    const { store } = context;
    const [mine, other] = [recipient(), recipient()];
    const records = await seed(context, mine, 5);
    await seed(context, other, 2);
    expect(await store.countUnreadNotifications({ recipientKey: mine })).toBe(5);
    expect(await store.countUnreadNotifications({ recipientKey: recipient() })).toBe(0);

    await store.markNotificationRead(records[0]);
    await store.markNotificationRead(records[3]);
    await store.markNotificationRead(records[3]);
    // Neither a delivery outcome nor a replay makes a record unread or read.
    await store.recordNotificationDelivery({
      ...records[1],
      channel: 'mail',
      outcome: { status: 'failed' },
    });
    const { recipientKey, sourceEventId, eventType } = records[0];
    expect(
      await store.createNotification({ recipientKey, sourceEventId, eventType }),
    ).toMatchObject({ created: false });

    expect(await store.countUnreadNotifications({ recipientKey: mine })).toBe(3);
    expect(await store.countUnreadNotifications({ recipientKey: other })).toBe(2);
    const { notifications } = await store.listNotifications({ recipientKey: mine, pageSize: 10 });
    expect(notifications.filter((record) => record.readAt === undefined)).toHaveLength(3);
  });
});
