// The read update and the delivery update of the notification store against
// DynamoDB Local: the conditional writes are the real ones. Time is an injected
// clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NOTIFICATION_STORE_VALIDATION_ERROR } from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  allItems,
  cleanup,
  countingClient,
  createNotificationTable,
  getRawItem,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const T0 = 1_800_000_000_123;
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

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable();
});
afterAll(cleanup);

const setup = (now = T0) => {
  const client = countingClient();
  const time = { now };
  return {
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now }),
  };
};

// One unread notification of a new recipient, created at T0.
const seed = async (recipientKey = recipient()) => {
  const { notification } = await setup().store.createNotification({
    recipientKey,
    sourceEventId: `gate.pending#${randomUUID()}`,
    eventType: 'gate.pending',
    display: { title: 'A question is waiting for you' },
  });
  return notification;
};

const deliver = (store, record, channel, outcome) =>
  store.recordNotificationDelivery({
    recipientKey: record.recipientKey,
    notificationId: record.notificationId,
    channel,
    outcome,
  });

// What a call that names no record of the recipient must leave behind: the
// record of the other recipient as it was, and no new item.
const expectUntouched = async (record) => {
  expect(await getRawItem(tableName, record)).toEqual({ ...record, unreadCreatedAt: T0 });
  const items = await allItems(tableName);
  expect(items.filter((item) => item.notificationId === record.notificationId)).toHaveLength(1);
  expect(items.every((item) => item.sourceEventId !== undefined)).toBe(true);
};

const NAMES_NO_RECORD = [
  ['an ID that was never issued', (record) => ({ ...record, notificationId: 'never-issued' })],
  ['the ID of another recipient', (record) => ({ ...record, recipientKey: recipient() })],
  ['no recipient key', (record) => ({ ...record, recipientKey: undefined })],
  ['an ID that is not an ID', (record) => ({ ...record, notificationId: 'not an id' })],
];

describe('notification store: read update', () => {
  it('records the time of the call as the read time, takes the record out of the unread index and changes nothing else', async () => {
    const record = await seed();
    const { store } = setup(T0 + 77);

    const read = await store.markNotificationRead(record);

    expect(read).toEqual({ ...record, readAt: T0 + 77 });
    expect(await getRawItem(tableName, record)).toEqual(read);
    expect(await store.getNotification(record)).toEqual(read);
  });

  it('keeps the first read time when it is repeated, also for calls made at the same time', async () => {
    const record = await seed();

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        setup(T0 + 100 + index).store.markNotificationRead(record),
      ),
    );
    const later = await setup(T0 + 5000).store.markNotificationRead(record);

    const { readAt } = await getRawItem(tableName, record);
    expect(readAt).toBeGreaterThanOrEqual(T0 + 100);
    expect(readAt).toBeLessThan(T0 + 110);
    for (const result of [...results, later]) expect(result).toEqual({ ...record, readAt });
  });

  it.each(NAMES_NO_RECORD)(
    'gives not-found for %s, creates nothing and leaves every record unread',
    async (_, target) => {
      const record = await seed();

      expect(await setup(T0 + 77).store.markNotificationRead(target(record))).toBeNull();
      expect(await setup().store.markNotificationRead(undefined)).toBeNull();
      await expectUntouched(record);
    },
  );
});

describe('notification store: delivery update', () => {
  it('records the status and the time of the call for one channel and changes nothing else', async () => {
    const record = await seed();
    const { store } = setup(T0 + 200);

    const delivered = await deliver(store, record, 'mail', SENT);

    expect(delivered).toEqual({
      ...record,
      delivery: { mail: { status: 'sent', updatedAt: T0 + 200 } },
    });
    expect(await getRawItem(tableName, record)).toEqual({ ...delivered, unreadCreatedAt: T0 });
  });

  it('keeps the outcomes of channels apart, and the last outcome of one channel', async () => {
    const record = await seed();
    const { store, time } = setup(T0 + 100);

    await deliver(store, record, 'mail', FAILED);
    time.now = T0 + 200;
    await deliver(store, record, 'browser-push', FAILED);
    time.now = T0 + 300;
    const delivered = await deliver(store, record, 'mail', SENT);

    expect(delivered.delivery).toEqual({
      mail: { status: 'sent', updatedAt: T0 + 300 },
      'browser-push': { status: 'failed', updatedAt: T0 + 200 },
    });
  });

  it('keeps the read state and the outcomes of updates made at the same time', async () => {
    const record = await seed();
    const { store } = setup(T0 + 400);

    await Promise.all([
      store.markNotificationRead(record),
      deliver(store, record, 'mail', SENT),
      deliver(store, record, 'slack', FAILED),
      deliver(store, record, 'teams', SENT),
    ]);

    expect(await store.getNotification(record)).toEqual({
      ...record,
      readAt: T0 + 400,
      delivery: {
        mail: { status: 'sent', updatedAt: T0 + 400 },
        slack: { status: 'failed', updatedAt: T0 + 400 },
        teams: { status: 'sent', updatedAt: T0 + 400 },
      },
    });
  });

  it('leaves a notification whose delivery failed stored, retrievable, listed and unread', async () => {
    const record = await seed();
    const { store } = setup(T0 + 500);

    const failed = await deliver(store, record, 'mail', FAILED);

    expect(failed.readAt).toBeUndefined();
    expect(await store.getNotification(record)).toEqual(failed);
    expect(await store.listNotifications({ ...record, pageSize: 10 })).toEqual({
      notifications: [failed],
    });
    expect(await store.countUnreadNotifications(record)).toBe(1);
  });

  it.each(NAMES_NO_RECORD)(
    'gives not-found for %s, creates nothing and leaves every record as it is',
    async (_, target) => {
      const record = await seed();

      expect(await deliver(setup(T0 + 77).store, target(record), 'mail', SENT)).toBeNull();
      await expectUntouched(record);
    },
  );

  it.each(['in-app', 'web_push', 'sms2', 'a', `c${'9'.repeat(63)}`])(
    'accepts the channel %s',
    async (channel) => {
      const record = await seed();

      const delivered = await deliver(setup().store, record, channel, SENT);

      expect(delivered.delivery).toEqual({ [channel]: { status: 'sent', updatedAt: T0 } });
    },
  );

  it.each([
    ['no channel', undefined, SENT, 'channel', 'required'],
    ['a channel that is not text', 7, SENT, 'channel', 'invalid_type'],
    ['a channel of 65 characters', 'c'.repeat(65), SENT, 'channel', 'too_long'],
    ['a channel with an upper-case letter', 'Mail', SENT, 'channel', 'not_allowed'],
    ['a channel that is a document path', 'mail.status', SENT, 'channel', 'not_allowed'],
    ['a channel that starts with #', '#readAt', SENT, 'channel', 'not_allowed'],
    ['no outcome', 'mail', undefined, 'outcome', 'required'],
    ['an outcome that is not a map', 'mail', 'sent', 'outcome', 'invalid_type'],
    [
      'an outcome with a detail',
      'mail',
      { status: 'failed', error: 'x' },
      'outcome',
      'unknown_field',
    ],
    ['an outcome without a status', 'mail', {}, 'status', 'required'],
    ['a status that is not known', 'mail', { status: 'pending' }, 'status', 'not_allowed'],
  ])(
    'refuses %s before any request is sent, also for a notification that does not exist',
    async (_, channel, outcome, field, reason) => {
      const record = await seed();
      const { store, client } = setup();

      for (const target of [record, { ...record, notificationId: 'never-issued' }, {}]) {
        const error = await rejectionOf(deliver(store, target, channel, outcome));
        expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
      }
      expect(client.requests).toEqual([]);
    },
  );
});
