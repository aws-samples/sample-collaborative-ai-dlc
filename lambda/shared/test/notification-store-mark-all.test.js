// The mark-all-read operation of the notification store against DynamoDB
// Local: the query on the unread index and the conditional writes are the real
// ones. Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_DAY_MS,
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NotificationStoreError,
} from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  cleanup,
  countingClient,
  createNotificationTable,
  getRawItem,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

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

// `pageLimit` makes every query of the store return at most that many items,
// so that a few records already need several pages. `afterFirstQuery` runs
// once, between the first page the store reads and its first write.
const setup = (now = T0, { failing, pageLimit, afterFirstQuery } = {}) => {
  const counting = countingClient({ failing });
  let pending = afterFirstQuery;
  const client = {
    send: async (command) => {
      const isQuery = command instanceof QueryCommand;
      const result = await counting.send(
        isQuery && pageLimit ? new QueryCommand({ ...command.input, Limit: pageLimit }) : command,
      );
      if (isQuery && pending) {
        const hook = pending;
        pending = undefined;
        await hook();
      }
      return result;
    },
  };
  const time = { now };
  return {
    client: counting,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now }),
  };
};

// One unread notification of the recipient, created at `createdAt`.
const seed = async (recipientKey, createdAt = T0) => {
  const { notification } = await setup(createdAt).store.createNotification({
    recipientKey,
    sourceEventId: `gate.pending#${randomUUID()}`,
    eventType: 'gate.pending',
    display: { title: 'A question is waiting for you' },
  });
  return notification;
};

const reply = (recipientKey, messageId, occurredAt) => ({
  recipientKey,
  sourceEventId: 'discussion.reply:disc-1',
  eventType: 'discussion.reply',
  target: { discussionId: 'disc-1', messageId },
  display: { authorName: 'Ada', excerpt: `text of ${messageId}` },
  occurredAt,
  occurrenceId: messageId,
});

describe('notification store: mark all read', () => {
  it('marks every unread record of the recipient over several pages and nothing else', async () => {
    const mine = recipient();
    const other = recipient();
    const records = [];
    for (let index = 0; index < 5; index += 1) records.push(await seed(mine, T0 + index));
    const foreign = await seed(other);
    const readBefore = await setup(T0 + 50).store.markNotificationRead(records[1]);
    await setup(T0 + 60).store.recordNotificationDelivery({
      ...records[2],
      channel: 'mail',
      outcome: { status: 'sent' },
    });
    const { store, client } = setup(T0 + 500, { pageLimit: 2 });

    const marked = await store.markAllNotificationsRead({ recipientKey: mine });

    expect(marked).toBe(4);
    expect(client.requests.filter((name) => name === 'QueryCommand').length).toBeGreaterThan(1);
    expect(client.requests.filter((name) => name === 'UpdateCommand')).toHaveLength(4);
    expect(await store.countUnreadNotifications({ recipientKey: mine })).toBe(0);
    expect(await getRawItem(tableName, records[0])).toEqual({ ...records[0], readAt: T0 + 500 });
    expect(await getRawItem(tableName, records[1])).toEqual(readBefore);
    expect(await getRawItem(tableName, records[2])).toEqual({
      ...records[2],
      readAt: T0 + 500,
      delivery: { mail: { status: 'sent', updatedAt: T0 + 60 } },
    });
    expect(await getRawItem(tableName, foreign)).toEqual({ ...foreign, unreadCreatedAt: T0 });
    expect(await store.countUnreadNotifications({ recipientKey: other })).toBe(1);
  });

  it('is safe to repeat: a second call marks nothing and keeps the first read time', async () => {
    const mine = recipient();
    const record = await seed(mine);

    expect(await setup(T0 + 100).store.markAllNotificationsRead({ recipientKey: mine })).toBe(1);
    const { store, client } = setup(T0 + 900);
    expect(await store.markAllNotificationsRead({ recipientKey: mine })).toBe(0);

    expect(client.requests).toEqual(['QueryCommand']);
    expect(await getRawItem(tableName, record)).toEqual({ ...record, readAt: T0 + 100 });
  });

  it('leaves a record that is created after the call unread', async () => {
    const mine = recipient();
    const before = await seed(mine, T0);
    const after = await seed(mine, T0 + 1000);
    const { store } = setup(T0 + 500);

    expect(await store.markAllNotificationsRead({ recipientKey: mine })).toBe(1);

    expect(await getRawItem(tableName, before)).toEqual({ ...before, readAt: T0 + 500 });
    expect(await getRawItem(tableName, after)).toEqual({ ...after, unreadCreatedAt: T0 + 1000 });
    expect(await store.countUnreadNotifications({ recipientKey: mine })).toBe(1);
  });

  it('leaves a reply record that a later reply replaced during the call unread', async () => {
    const mine = recipient();
    const first = (await setup(T0).store.putLatestNotification(reply(mine, 'dm-1', T0)))
      .notification;
    const single = await seed(mine);
    const { store } = setup(T0 + 500, {
      afterFirstQuery: () =>
        setup(T0 + 600).store.putLatestNotification(reply(mine, 'dm-2', T0 + 600)),
    });

    expect(await store.markAllNotificationsRead({ recipientKey: mine })).toBe(1);

    expect(await getRawItem(tableName, single)).toEqual({ ...single, readAt: T0 + 500 });
    const latest = await getRawItem(tableName, first);
    expect(latest).toMatchObject({ occurrenceId: 'dm-2', unreadCreatedAt: T0 + 600 });
    expect(latest).not.toHaveProperty('readAt');
    expect(await store.countUnreadNotifications({ recipientKey: mine })).toBe(1);
  });

  it('keeps the first read time of a record that was marked read during the call', async () => {
    const mine = recipient();
    const record = await seed(mine);
    const { store } = setup(T0 + 500, {
      afterFirstQuery: () => setup(T0 + 400).store.markNotificationRead(record),
    });

    expect(await store.markAllNotificationsRead({ recipientKey: mine })).toBe(0);

    expect(await getRawItem(tableName, record)).toEqual({ ...record, readAt: T0 + 400 });
  });

  it('marks no expired record', async () => {
    const mine = recipient();
    const record = await seed(mine);
    const { store, client } = setup(T0 + 30 * NOTIFICATION_DAY_MS);

    expect(await store.markAllNotificationsRead({ recipientKey: mine })).toBe(0);

    expect(client.requests).toEqual(['QueryCommand']);
    expect(await getRawItem(tableName, record)).toEqual({ ...record, unreadCreatedAt: T0 });
  });

  it.each([
    ['no argument', undefined],
    ['no recipient key', {}],
    ['an empty recipient key', { recipientKey: '' }],
    ['a recipient key that is not text', { recipientKey: 7 }],
  ])('marks nothing and sends no request for %s', async (_, marking) => {
    const record = await seed(recipient());
    const { store, client } = setup(T0 + 500);

    expect(await store.markAllNotificationsRead(marking)).toBe(0);

    expect(client.requests).toEqual([]);
    expect(await getRawItem(tableName, record)).toEqual({ ...record, unreadCreatedAt: T0 });
  });

  it.each([['QueryCommand'], ['UpdateCommand']])(
    'reports a failed %s as a storage failure that holds no caller value and marks nothing',
    async (failing) => {
      const mine = recipient();
      const record = await seed(mine);
      const { store } = setup(T0 + 500, { failing: [failing] });

      const error = await rejectionOf(store.markAllNotificationsRead({ recipientKey: mine }));

      expect(error).toBeInstanceOf(NotificationStoreError);
      expect(error).toMatchObject({
        code: NOTIFICATION_STORE_STORAGE_FAILURE,
        operation: 'markAllRead',
      });
      expect(error.message).toBe('Notification store storage failure during markAllRead');
      expect(error.message).not.toContain(mine);
      expect(await getRawItem(tableName, record)).toEqual({ ...record, unreadCreatedAt: T0 });
    },
  );
});
