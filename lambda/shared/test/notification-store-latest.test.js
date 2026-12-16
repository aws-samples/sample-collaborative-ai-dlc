// The put-latest operation of the notification store against DynamoDB Local:
// the conditional replacement is the real one. Time is an injected clock; no
// test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_DAY_MS,
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  deriveNotificationId,
} from '../notification-store-record.js';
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
const MINUTE = 60_000;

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

const setup = (now = T0, options = {}) => {
  const client = countingClient(options);
  const time = { now };
  return {
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now }),
  };
};

// The reply record of one thread for a new recipient.
const thread = () => {
  const recipientKey = `user#${randomUUID()}`;
  const sourceEventId = `discussion.reply:disc-${randomUUID()}`;
  const reply = (messageId, occurredAt, text = `text of ${messageId}`) => ({
    recipientKey,
    sourceEventId,
    eventType: 'discussion.reply',
    projectId: 'space-1',
    intentId: 'intent-1',
    target: { discussionId: 'disc-1', messageId },
    display: { authorName: 'Ada', excerpt: text },
    occurredAt,
    occurrenceId: messageId,
  });
  return {
    recipientKey,
    sourceEventId,
    notificationId: deriveNotificationId({ recipientKey, sourceEventId }),
    reply,
  };
};

describe('put latest: the first occurrence', () => {
  it('stores an unread record that takes the time of the occurrence', async () => {
    const { store, client } = setup(T0 + 5 * MINUTE);
    const t = thread();

    const { stored, notification } = await store.putLatestNotification(t.reply('dm-first', T0));

    expect(stored).toBe(true);
    expect(notification).toMatchObject({
      recipientKey: t.recipientKey,
      notificationId: t.notificationId,
      eventType: 'discussion.reply',
      projectId: 'space-1',
      intentId: 'intent-1',
      target: { discussionId: 'disc-1', messageId: 'dm-first' },
      display: { authorName: 'Ada', excerpt: 'text of dm-first' },
      occurrenceId: 'dm-first',
      createdAt: T0,
      expiresAt: T0 + 30 * NOTIFICATION_DAY_MS,
      delivery: {},
    });
    expect(notification).not.toHaveProperty('readAt');
    expect(notification).not.toHaveProperty('occurredAt');
    expect(client.requests).toEqual(['PutCommand']);

    const raw = await getRawItem(tableName, notification);
    expect(raw.unreadCreatedAt).toBe(T0);
    expect(raw.ttl).toBe(Math.ceil(raw.expiresAt / 1000));
    expect(await store.getNotification(notification)).toEqual(notification);
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(1);
  });
});

describe('put latest: a newer occurrence', () => {
  it('replaces the record: same ID, new content, unread, no delivery outcome, new retention', async () => {
    const { store, time } = setup();
    const t = thread();
    const first = (await store.putLatestNotification(t.reply('dm-a', T0))).notification;
    await store.markNotificationRead(first);
    await store.recordNotificationDelivery({
      ...first,
      channel: 'email',
      outcome: { status: 'sent' },
    });

    time.now = T0 + 10 * MINUTE;
    const { stored, notification } = await store.putLatestNotification(
      t.reply('dm-b', T0 + 9 * MINUTE),
    );

    expect(stored).toBe(true);
    expect(notification.notificationId).toBe(first.notificationId);
    expect(notification.target.messageId).toBe('dm-b');
    expect(notification.display.excerpt).toBe('text of dm-b');
    expect(notification.createdAt).toBe(T0 + 9 * MINUTE);
    expect(notification.expiresAt).toBe(T0 + 9 * MINUTE + 30 * NOTIFICATION_DAY_MS);
    expect(notification.delivery).toEqual({});
    expect(notification).not.toHaveProperty('readAt');

    expect(await store.getNotification(first)).toEqual(notification);
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(1);
    const { notifications } = await store.listNotifications({
      recipientKey: t.recipientKey,
      pageSize: 10,
    });
    expect(notifications).toEqual([notification]);
    expect((await getRawItem(tableName, first)).unreadCreatedAt).toBe(T0 + 9 * MINUTE);
  });

  it('keeps one record per recipient and source event', async () => {
    const { store } = setup();
    const t = thread();
    for (let index = 0; index < 5; index += 1) {
      await store.putLatestNotification(t.reply(`dm-${index}`, T0 + index));
    }
    const items = (await allItems(tableName)).filter(
      (item) => item.recipientKey === t.recipientKey,
    );
    expect(items).toHaveLength(1);
    expect(items[0].target.messageId).toBe('dm-4');
  });
});

describe('mark read: the occurrence the caller saw', () => {
  // The caller shows reply A; reply B replaces the record before it reads again.
  const replaced = async () => {
    const { store, time } = setup();
    const t = thread();
    await store.putLatestNotification(t.reply('dm-a', T0));
    time.now = T0 + 10_000;
    const { notification } = await store.putLatestNotification(t.reply('dm-b', T0 + 10_000));
    time.now = T0 + 20_000;
    return { store, t, latest: notification };
  };

  it('leaves the record unread when a newer occurrence replaced the one that was seen', async () => {
    const { store, t, latest } = await replaced();

    const answer = await store.markNotificationRead({ ...t, occurrenceId: 'dm-a' });

    expect(answer).toEqual(latest);
    expect(answer).not.toHaveProperty('readAt');
    expect((await getRawItem(tableName, t)).unreadCreatedAt).toBe(T0 + 10_000);
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(1);

    const seen = await store.markNotificationRead({ ...t, occurrenceId: 'dm-b' });

    expect(seen).toEqual({ ...latest, readAt: T0 + 20_000 });
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(0);
  });

  it('marks what the record shows when no occurrence is named', async () => {
    const { store, t, latest } = await replaced();

    expect(await store.markNotificationRead(t)).toEqual({ ...latest, readAt: T0 + 20_000 });
  });

  it('leaves a record unread that holds no occurrence when one is named', async () => {
    const { store } = setup();
    const { reply, ...t } = thread();
    const { occurredAt: _, occurrenceId: __, ...mention } = reply('dm-a', T0);
    const { notification } = await store.createNotification(mention);

    expect(await store.markNotificationRead({ ...t, occurrenceId: 'dm-a' })).toEqual(notification);
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(1);
  });

  it.each([
    ['', 'required'],
    [7, 'invalid_type'],
    ['x'.repeat(257), 'too_long'],
  ])('rejects the occurrence %j before anything is sent', async (occurrenceId, reason) => {
    const { store, client } = setup();
    const error = await rejectionOf(store.markNotificationRead({ ...thread(), occurrenceId }));
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_VALIDATION_ERROR,
      field: 'occurrenceId',
      reason,
    });
    expect(client.requests).toEqual([]);
  });
});

describe('record delivery: the occurrence that was sent', () => {
  // Reply A is sent; reply B replaces the record before the outcome is written.
  const replaced = async () => {
    const { store, time } = setup();
    const t = thread();
    await store.putLatestNotification(t.reply('dm-a', T0));
    time.now = T0 + 10_000;
    const { notification } = await store.putLatestNotification(t.reply('dm-b', T0 + 10_000));
    time.now = T0 + 20_000;
    return { store, t, latest: notification };
  };
  const sentOn = (t, occurrenceId) => ({
    recipientKey: t.recipientKey,
    notificationId: t.notificationId,
    channel: 'in-app',
    outcome: { status: 'sent' },
    occurrenceId,
  });

  it('leaves the newer occurrence without an outcome when the earlier one was sent', async () => {
    const { store, t, latest } = await replaced();

    expect(await store.recordNotificationDelivery(sentOn(t, 'dm-a'))).toBeNull();

    expect(await store.getNotification(t)).toEqual(latest);
  });

  it('records the outcome on the occurrence the record shows', async () => {
    const { store, t, latest } = await replaced();

    const answer = await store.recordNotificationDelivery(sentOn(t, 'dm-b'));

    expect(answer).toEqual({
      ...latest,
      delivery: { 'in-app': { status: 'sent', updatedAt: T0 + 20_000 } },
    });
  });

  it('leaves a record that holds no occurrence when one is named', async () => {
    const { store } = setup();
    const { reply, ...t } = thread();
    const { occurredAt: _, occurrenceId: __, ...mention } = reply('dm-a', T0);
    const { notification } = await store.createNotification(mention);

    expect(await store.recordNotificationDelivery(sentOn(t, 'dm-a'))).toBeNull();
    expect(await store.getNotification(t)).toEqual(notification);
  });

  it('rejects an occurrence that is not text before anything is sent', async () => {
    const { store, client } = setup();
    const error = await rejectionOf(store.recordNotificationDelivery(sentOn(thread(), 7)));
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_VALIDATION_ERROR,
      field: 'occurrenceId',
      reason: 'invalid_type',
    });
    expect(client.requests).toEqual([]);
  });
});

describe('put latest: an older occurrence never replaces a newer one', () => {
  it('refuses the older occurrence that arrives second and changes nothing', async () => {
    const { store, client } = setup();
    const t = thread();
    const newer = (await store.putLatestNotification(t.reply('dm-new', T0 + MINUTE))).notification;
    const before = await getRawItem(tableName, newer);
    client.reset();

    const result = await store.putLatestNotification(t.reply('dm-old', T0));

    expect(result).toEqual({ stored: false, notification: newer });
    expect(await getRawItem(tableName, newer)).toEqual(before);
    expect(client.requests).toEqual(['PutCommand', 'GetCommand']);
  });

  it('gives the same record in both arrival orders', async () => {
    const { store } = setup();
    const forward = thread();
    await store.putLatestNotification(forward.reply('dm-old', T0));
    await store.putLatestNotification(forward.reply('dm-new', T0 + MINUTE));
    const backward = thread();
    await store.putLatestNotification(backward.reply('dm-new', T0 + MINUTE));
    await store.putLatestNotification(backward.reply('dm-old', T0));

    for (const t of [forward, backward]) {
      const record = await store.getNotification(t);
      expect(record.target.messageId).toBe('dm-new');
      expect(record.createdAt).toBe(T0 + MINUTE);
    }
  });

  it('orders two occurrences of the same time by their ID, in both arrival orders', async () => {
    const { store } = setup();
    for (const order of [
      ['dm-a', 'dm-b'],
      ['dm-b', 'dm-a'],
    ]) {
      const t = thread();
      for (const messageId of order) await store.putLatestNotification(t.reply(messageId, T0));
      expect((await store.getNotification(t)).target.messageId).toBe('dm-b');
    }
  });

  it('leaves one record when many occurrences are written at once', async () => {
    const { store } = setup();
    const t = thread();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.putLatestNotification(t.reply(`dm-${String(index).padStart(2, '0')}`, T0 + index)),
      ),
    );
    expect(results.filter(({ stored }) => stored).length).toBeGreaterThanOrEqual(1);
    const record = await store.getNotification(t);
    expect(record.target.messageId).toBe('dm-11');
    expect(record.createdAt).toBe(T0 + 11);
  });
});

describe('put latest: a replay of the occurrence the record shows', () => {
  it('keeps the content, the times, the delivery outcomes and the read state', async () => {
    const { store, time, client } = setup();
    const t = thread();
    const first = (await store.putLatestNotification(t.reply('dm-a', T0, 'the first text')))
      .notification;
    time.now = T0 + MINUTE;
    await store.markNotificationRead(first);
    await store.recordNotificationDelivery({
      ...first,
      channel: 'email',
      outcome: { status: 'sent' },
    });
    const before = await getRawItem(tableName, first);
    client.reset();

    time.now = T0 + 2 * MINUTE;
    const replay = await store.putLatestNotification(t.reply('dm-a', T0, 'a changed text'));

    expect(replay.stored).toBe(false);
    expect(replay.notification.readAt).toBe(T0 + MINUTE);
    expect(replay.notification.display.excerpt).toBe('the first text');
    expect(replay.notification.delivery).toEqual({
      email: { status: 'sent', updatedAt: T0 + MINUTE },
    });
    expect(await getRawItem(tableName, first)).toEqual(before);
    expect(client.requests).toEqual(['PutCommand', 'GetCommand']);
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(0);
  });
});

describe('put latest: expiry', () => {
  it('lets a new occurrence replace an expired record that is not deleted yet', async () => {
    const { store, time } = setup();
    const t = thread();
    const old = (await store.putLatestNotification(t.reply('dm-old', T0))).notification;
    await store.markNotificationRead(old);

    time.now = T0 + 31 * NOTIFICATION_DAY_MS;
    expect(await store.getNotification(old)).toBeNull();
    const { stored, notification } = await store.putLatestNotification(
      t.reply('dm-new', time.now - MINUTE),
    );

    expect(stored).toBe(true);
    expect(await store.getNotification(old)).toEqual(notification);
    expect(notification.target.messageId).toBe('dm-new');
    expect(notification).not.toHaveProperty('readAt');
    expect(await store.countUnreadNotifications({ recipientKey: t.recipientKey })).toBe(1);
  });

  it('replaces an expired record even when its occurrence is the later one', async () => {
    const short = createNotificationStore({
      ddb: countingClient(),
      tableName,
      retentionDays: 7,
      clock: () => T0,
    });
    const t = thread();
    await short.putLatestNotification(t.reply('dm-short', T0));

    const now = T0 + 8 * NOTIFICATION_DAY_MS;
    const { store } = setup(now);
    const { stored } = await store.putLatestNotification(
      t.reply('dm-long', T0 - NOTIFICATION_DAY_MS),
    );

    expect(stored).toBe(true);
    expect((await store.getNotification(t)).target.messageId).toBe('dm-long');
  });

  it('does not write an occurrence whose retention period is already over', async () => {
    const { store, client } = setup(T0 + 31 * NOTIFICATION_DAY_MS);
    const t = thread();

    const result = await store.putLatestNotification(t.reply('dm-late', T0));

    expect(result).toEqual({ stored: false, notification: null });
    expect(client.requests).toEqual(['GetCommand']);
    expect(await getRawItem(tableName, t)).toBeUndefined();
  });
});

describe('put latest: other records', () => {
  it('does not touch the record of another recipient or of another source event', async () => {
    const { store } = setup();
    const t = thread();
    const other = thread();
    const mention = (
      await store.createNotification({
        recipientKey: t.recipientKey,
        sourceEventId: 'discussion.mention:disc-1:dm-a',
        eventType: 'discussion.mention',
      })
    ).notification;
    const otherRecord = (await store.putLatestNotification(other.reply('dm-a', T0))).notification;

    await store.putLatestNotification(t.reply('dm-a', T0));
    await store.putLatestNotification(t.reply('dm-b', T0 + MINUTE));

    expect(await store.getNotification(mention)).toEqual(mention);
    expect(await store.getNotification(otherRecord)).toEqual(otherRecord);
    expect(mention.notificationId).not.toBe(t.notificationId);
  });
});

describe('put latest: validation and failures', () => {
  it.each([
    ['occurredAt', undefined, 'required'],
    ['occurredAt', '1800000000000', 'invalid_type'],
    ['occurredAt', 0, 'invalid_type'],
    ['occurredAt', 1.5, 'invalid_type'],
    ['occurredAt', Number.NaN, 'invalid_type'],
    ['occurrenceId', undefined, 'required'],
    ['occurrenceId', '', 'required'],
    ['occurrenceId', 7, 'invalid_type'],
    ['occurrenceId', 'bad \ud800 text', 'invalid_type'],
    ['occurrenceId', 'x'.repeat(257), 'too_long'],
    ['sourceEventId', '', 'required'],
  ])('rejects %s = %j before anything is sent', async (field, value, reason) => {
    const { store, client } = setup();
    const error = await rejectionOf(
      store.putLatestNotification({ ...thread().reply('dm-a', T0), [field]: value }),
    );
    expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
    expect(client.requests).toEqual([]);
  });

  it('rejects a field the store does not know', async () => {
    const { store } = setup();
    const error = await rejectionOf(
      store.putLatestNotification({ ...thread().reply('dm-a', T0), readAt: T0 }),
    );
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_VALIDATION_ERROR,
      field: 'request',
      reason: 'unknown_field',
    });
  });

  it('reports a failed write as a storage failure and stores nothing', async () => {
    const { store } = setup(T0, { failing: ['PutCommand'] });
    const t = thread();
    const error = await rejectionOf(store.putLatestNotification(t.reply('dm-a', T0)));
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'putLatest',
    });
    expect(error.message).not.toContain('text of dm-a');
    expect(await getRawItem(tableName, t)).toBeUndefined();
  });

  it('reports a failed read after a refused write as a storage failure', async () => {
    const t = thread();
    await setup().store.putLatestNotification(t.reply('dm-a', T0));
    const { store } = setup(T0, { failing: ['GetCommand'] });
    const error = await rejectionOf(store.putLatestNotification(t.reply('dm-a', T0)));
    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'putLatest',
    });
  });
});
