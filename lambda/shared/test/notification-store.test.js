// The notification store against DynamoDB Local, on a table with the key and
// the indexes of the deployed one: the conditional writes and the reads are the
// real ones. Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
  deriveNotificationId,
} from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  allItems,
  cleanup,
  countingClient,
  createNotificationTable,
  ddb,
  getRawItem,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const DAY = 86_400_000;
// 2027-01-15T08:00:00.123Z: not a whole second, so the time-to-live value is
// rounded up.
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
afterEach(() => {
  vi.unstubAllEnvs();
});

// A store with its own clock and a client that records its requests.
const setup = (options = {}, clientOptions = {}) => {
  const client = countingClient(clientOptions);
  const time = { now: T0 };
  return {
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now, ...options }),
  };
};

const mention = (recipientKey, messageId = 'm-1') => ({
  recipientKey,
  sourceEventId: `discussion.mention#${messageId}`,
  eventType: 'discussion.mention',
  projectId: 'space-1',
  intentId: 'intent-1',
  target: { discussionId: 'd-9', messageId },
  display: { title: 'Ada mentioned you', excerpt: 'Können wir das heute prüfen?' },
});

describe('notification store: create', () => {
  it('stores one item for a new notification and returns it as the record', async () => {
    const { store } = setup();
    const recipientKey = recipient();
    const request = mention(recipientKey);

    const { created, notification } = await store.createNotification(request);

    expect(created).toBe(true);
    expect(notification).toEqual({
      ...request,
      notificationId: deriveNotificationId(request),
      recordVersion: 1,
      createdAt: T0,
      expiresAt: T0 + 30 * DAY,
      ttl: Math.ceil((T0 + 30 * DAY) / 1000),
      delivery: {},
    });
    // The stored item is the record plus its place in the unread index.
    expect(await getRawItem(tableName, notification)).toEqual({
      ...notification,
      unreadCreatedAt: T0,
    });
  });

  it('takes the time of the event as its creation time and starts its retention period there', async () => {
    const { store } = setup();
    const request = mention(recipient());

    const { created, notification } = await store.createNotification(request, {
      occurredAt: T0 - 3 * DAY,
    });

    expect(created).toBe(true);
    expect(notification).toMatchObject({ createdAt: T0 - 3 * DAY, expiresAt: T0 + 27 * DAY });
    expect(await getRawItem(tableName, notification)).toMatchObject({
      unreadCreatedAt: T0 - 3 * DAY,
    });
  });

  it('does not write an event whose retention period is already over', async () => {
    const { store, client } = setup();
    const request = mention(recipient());

    const result = await store.createNotification(request, { occurredAt: T0 - 30 * DAY });

    expect(result).toEqual({ created: false, expired: true, notification: null });
    expect(client.requests).toEqual(['GetCommand']);
    expect(
      await getRawItem(tableName, { ...request, notificationId: deriveNotificationId(request) }),
    ).toBeUndefined();
  });

  it.each([
    ['a time that is not a number', 'yesterday'],
    ['a time that is no time', 0],
    ['a time that is not whole', T0 + 0.5],
  ])('refuses %s as the time of the event before any request is sent', async (_, occurredAt) => {
    const { store, client } = setup();

    const error = await rejectionOf(store.createNotification(mention(recipient()), { occurredAt }));

    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_VALIDATION_ERROR,
      field: 'occurredAt',
      reason: 'invalid_type',
    });
    expect(client.requests).toEqual([]);
  });

  it('stores no optional attribute that was not supplied', async () => {
    const { store } = setup();
    const { notification } = await store.createNotification({
      recipientKey: recipient(),
      sourceEventId: 'space.member.added#space-1',
      eventType: 'space.member.added',
      target: {},
      display: null,
    });

    expect(Object.keys(await getRawItem(tableName, notification)).toSorted()).toEqual([
      'createdAt',
      'delivery',
      'eventType',
      'expiresAt',
      'notificationId',
      'recipientKey',
      'recordVersion',
      'sourceEventId',
      'ttl',
      'unreadCreatedAt',
    ]);
  });

  it('answers a replay with the stored record and changes nothing, read state and delivery included', async () => {
    const { store, time } = setup();
    const request = mention(recipient());
    const { notification: first } = await store.createNotification(request);
    time.now = T0 + 5000;
    await store.markNotificationRead(first);
    await store.recordNotificationDelivery({
      ...first,
      channel: 'mail',
      outcome: { status: 'sent' },
    });
    const stored = await getRawItem(tableName, first);

    time.now = T0 + 9000;
    const replay = await store.createNotification({
      ...request,
      eventType: 'changed',
      display: { title: 'changed' },
    });

    expect(replay).toEqual({
      created: false,
      notification: {
        ...first,
        readAt: T0 + 5000,
        delivery: { mail: { status: 'sent', updatedAt: T0 + 5000 } },
      },
    });
    expect(await getRawItem(tableName, first)).toEqual(stored);
  });

  it('creates one notification when one event is created 20 times at once', async () => {
    const recipientKey = recipient();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        setup({ clock: () => T0 + index }).store.createNotification(mention(recipientKey)),
      ),
    );

    expect(results.filter(({ created }) => created)).toHaveLength(1);
    const [{ notification }] = results;
    for (const result of results) expect(result.notification).toEqual(notification);
    const stored = (await allItems(tableName)).filter((item) => item.recipientKey === recipientKey);
    expect(stored).toHaveLength(1);
  });

  it('keeps two events of one recipient and one event of two recipients apart, at one creation time', async () => {
    const { store } = setup();
    const [first, second] = [recipient(), recipient()];

    const created = await Promise.all([
      store.createNotification(mention(first, 'm-1')),
      store.createNotification(mention(first, 'm-2')),
      store.createNotification(mention(second, 'm-1')),
    ]);

    expect(created.map((result) => result.created)).toEqual([true, true, true]);
    const ids = created.map((result) => result.notification.notificationId);
    expect(new Set(ids).size).toBe(3);
    for (const { notification } of created) {
      expect(await store.getNotification(notification)).toEqual(notification);
    }
  });

  it('answers a replay of an expired record that is still stored with no notification', async () => {
    const { store, time } = setup();
    const request = mention(recipient());
    const { notification } = await store.createNotification(request);
    const stored = await getRawItem(tableName, notification);

    time.now = T0 + 30 * DAY;
    expect(await store.createNotification(request)).toEqual({ created: false, notification: null });
    expect(await getRawItem(tableName, notification)).toEqual(stored);
  });

  it.each([
    ['no request', undefined, 'request', 'invalid_type'],
    ['no recipient key', { recipientKey: undefined }, 'recipientKey', 'required'],
    ['an empty source event ID', { sourceEventId: '' }, 'sourceEventId', 'required'],
    ['an event type that is not text', { eventType: 7 }, 'eventType', 'invalid_type'],
    ['a project ID that is too long', { projectId: 'p'.repeat(257) }, 'projectId', 'too_long'],
    ['a target that is not flat', { target: { ids: ['d-9'] } }, 'target', 'invalid_type'],
    [
      'display content that is too long',
      { display: { body: 'x'.repeat(4096) } },
      'display',
      'too_long',
    ],
    ['an unknown field', { targetId: 'd-9' }, 'request', 'unknown_field'],
  ])('refuses %s before any request is sent', async (_, change, field, reason) => {
    const { store, client } = setup();
    const request = change && { ...mention(recipient()), ...change };

    const error = await rejectionOf(store.createNotification(request));

    expect(error).toBeInstanceOf(NotificationStoreError);
    expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
    expect(client.requests).toEqual([]);
  });
});

describe('notification store: get', () => {
  it('returns the record of a recipient key that is not a personal key', async () => {
    const { store } = setup();
    const { notification } = await store.createNotification(
      mention(`team#platform-${randomUUID()}`),
    );

    expect(await store.getNotification(notification)).toEqual(notification);
  });

  it('returns null for an ID that was never issued, for the ID of another recipient and for a call that names no record', async () => {
    const { store, client } = setup();
    const { notification } = await store.createNotification(mention(recipient()));
    client.reset();

    expect(
      await store.getNotification({ recipientKey: notification.recipientKey, notificationId: 'x' }),
    ).toBeNull();
    expect(
      await store.getNotification({
        recipientKey: recipient(),
        notificationId: notification.notificationId,
      }),
    ).toBeNull();
    expect(client.requests).toEqual(['GetCommand', 'GetCommand']);

    client.reset();
    for (const query of [
      undefined,
      {},
      { recipientKey: '', notificationId: notification.notificationId },
      { recipientKey: notification.recipientKey, notificationId: 'not an id' },
    ]) {
      expect(await store.getNotification(query)).toBeNull();
    }
    expect(client.requests).toEqual([]);
  });
});

describe('notification store: expiry', () => {
  it('serves a record until its expiry and hides it from every operation from then on, while the item is still stored', async () => {
    const { store, time } = setup();
    const { notification } = await store.createNotification(mention(recipient()));
    const { recipientKey } = notification;
    const stored = await getRawItem(tableName, notification);

    time.now = T0 + 30 * DAY - 1;
    expect(await store.getNotification(notification)).toEqual(notification);
    expect(await store.listNotifications({ recipientKey, pageSize: 10 })).toEqual({
      notifications: [notification],
    });
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(1);

    time.now = T0 + 30 * DAY;
    expect(await store.getNotification(notification)).toBeNull();
    expect(await store.listNotifications({ recipientKey, pageSize: 10 })).toEqual({
      notifications: [],
    });
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(0);
    expect(await store.markNotificationRead(notification)).toBeNull();
    expect(
      await store.recordNotificationDelivery({
        ...notification,
        channel: 'mail',
        outcome: { status: 'sent' },
      }),
    ).toBeNull();
    expect(await getRawItem(tableName, notification)).toEqual(stored);
  });
});

describe('notification store: retention period', () => {
  it.each([7, 30, 90])('gives a new record the expiry of a period of %i days', async (days) => {
    const { store } = setup({ retentionDays: days });
    const { notification } = await store.createNotification(mention(recipient()));

    expect(notification.expiresAt).toBe(T0 + days * DAY);
    expect(notification.ttl).toBe(Math.ceil((T0 + days * DAY) / 1000));
  });

  it('asks a reader for the period once per create and at no other time, and a change applies to the records created after it', async () => {
    const period = { days: 30 };
    const retentionDays = vi.fn(async () => period.days);
    const { store, time } = setup({ retentionDays });
    const recipientKey = recipient();

    const { notification: before } = await store.createNotification(mention(recipientKey, 'm-1'));
    period.days = 7;
    time.now = T0 + 1000;
    const { notification: after } = await store.createNotification(mention(recipientKey, 'm-2'));
    expect(retentionDays).toHaveBeenCalledTimes(2);
    expect(before.expiresAt).toBe(T0 + 30 * DAY);
    expect(after.expiresAt).toBe(T0 + 1000 + 7 * DAY);

    // The record of the longer period outlives the newer one, and no read
    // asked for the period.
    time.now = T0 + 8 * DAY;
    expect(await store.listNotifications({ recipientKey, pageSize: 10 })).toEqual({
      notifications: [before],
    });
    expect(await store.getNotification(after)).toBeNull();
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(1);
    await store.markNotificationRead(before);
    expect(retentionDays).toHaveBeenCalledTimes(2);
  });

  it.each([6, 91, 30.5, '30', null])('refuses a store with a period of %j', (retentionDays) => {
    expect(() => createNotificationStore({ ddb, tableName, retentionDays })).toThrow(
      expect.objectContaining({
        code: NOTIFICATION_STORE_VALIDATION_ERROR,
        field: 'retentionDays',
        reason: 'out_of_range',
      }),
    );
  });

  it.each([
    ['returns a period that cannot be used', async () => 0],
    [
      'fails',
      async () => {
        throw new Error('setting is unavailable');
      },
    ],
  ])('fails the create and writes nothing when the reader %s', async (_, retentionDays) => {
    const { store, client } = setup({ retentionDays });

    const error = await rejectionOf(store.createNotification(mention(recipient())));

    expect(error).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'readRetention',
    });
    expect(client.requests).toEqual([]);
  });
});

describe('notification store: table and failures', () => {
  it('needs a client and a table name, and takes the name from NOTIFICATION_STORE_TABLE', async () => {
    vi.stubEnv('NOTIFICATION_STORE_TABLE', '');
    expect(() => createNotificationStore({ tableName })).toThrow(
      expect.objectContaining({ field: 'ddb', reason: 'required' }),
    );
    expect(() => createNotificationStore({ ddb })).toThrow(
      expect.objectContaining({ field: 'tableName', reason: 'required' }),
    );

    vi.stubEnv('NOTIFICATION_STORE_TABLE', tableName);
    const store = createNotificationStore({ ddb });
    const { notification } = await store.createNotification(mention(recipient()));
    expect(await getRawItem(tableName, notification)).toBeDefined();
  });

  it.each([
    ['create', 'PutCommand', (store) => store.createNotification(mention(recipient()))],
    [
      'create',
      'GetCommand',
      (store, record) => store.createNotification(mention(record.recipientKey)),
    ],
    ['get', 'GetCommand', (store, record) => store.getNotification(record)],
    [
      'list',
      'QueryCommand',
      (store, record) => store.listNotifications({ ...record, pageSize: 5 }),
    ],
    ['countUnread', 'QueryCommand', (store, record) => store.countUnreadNotifications(record)],
    ['markRead', 'UpdateCommand', (store, record) => store.markNotificationRead(record)],
    [
      'recordDelivery',
      'UpdateCommand',
      (store, record) =>
        store.recordNotificationDelivery({
          ...record,
          channel: 'mail',
          outcome: { status: 'sent' },
        }),
    ],
  ])(
    'reports a failed request of %s (%s) as a storage failure that holds no caller value and changes nothing',
    async (operation, failing, call) => {
      const { notification } = await setup().store.createNotification(mention(recipient()));
      const stored = await getRawItem(tableName, notification);
      const { store } = setup({}, { failing: [failing] });

      const error = await rejectionOf(call(store, notification));

      expect(error).toBeInstanceOf(NotificationStoreError);
      expect(error).toMatchObject({ code: NOTIFICATION_STORE_STORAGE_FAILURE, operation });
      expect(error.message).toBe(`Notification store storage failure during ${operation}`);
      expect(error.cause.message).toBe('storage is unavailable');
      expect(await getRawItem(tableName, notification)).toEqual(stored);
    },
  );

  it('fails a read update when the read after a refused write fails', async () => {
    const { store: working } = setup();
    const { notification } = await working.createNotification(mention(recipient()));
    await working.markNotificationRead(notification);
    const { store } = setup({}, { failing: ['GetCommand'] });

    expect(await rejectionOf(store.markNotificationRead(notification))).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'markRead',
    });
  });

  it('sends one request per call, and a second one only to answer a refused write', async () => {
    const { store, client } = setup();
    const request = mention(recipient());
    const requestsOf = async (call) => {
      client.reset();
      await call();
      return [...client.requests];
    };

    expect(await requestsOf(() => store.createNotification(request))).toEqual(['PutCommand']);
    const { notification } = await store.createNotification(request);
    expect(await requestsOf(() => store.createNotification(request))).toEqual([
      'PutCommand',
      'GetCommand',
    ]);
    expect(await requestsOf(() => store.getNotification(notification))).toEqual(['GetCommand']);
    expect(
      await requestsOf(() => store.listNotifications({ ...notification, pageSize: 10 })),
    ).toEqual(['QueryCommand']);
    expect(await requestsOf(() => store.countUnreadNotifications(notification))).toEqual([
      'QueryCommand',
    ]);
    expect(await requestsOf(() => store.markNotificationRead(notification))).toEqual([
      'UpdateCommand',
    ]);
    expect(await requestsOf(() => store.markNotificationRead(notification))).toEqual([
      'UpdateCommand',
      'GetCommand',
    ]);
    expect(
      await requestsOf(() =>
        store.recordNotificationDelivery({
          ...notification,
          channel: 'mail',
          outcome: { status: 'sent' },
        }),
      ),
    ).toEqual(['UpdateCommand']);
  });
});
