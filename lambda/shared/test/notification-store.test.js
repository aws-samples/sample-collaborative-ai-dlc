// The notification store against DynamoDB Local, with the key of the deployed
// `notifications` table: the conditional writes, the replay path and the reads
// are the real ones. Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  deriveNotificationId,
  notificationHomeSlot,
  notificationLookupKey,
  notificationRecordKey,
  notificationRetentionKey,
} from '../notification-store-record.js';
import { createNotificationRetention } from '../notification-store-retention.js';
import { createNotificationStore } from '../notification-store.js';
import {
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

// A store with its own clock on `tableName`. Without a table name the store
// gets a table of its own, for the tests that change the retention period.
const setup = async (tableName) => {
  const table = tableName ?? (await createNotificationTable());
  const client = countingClient();
  const time = { now: T0 };
  return {
    tableName: table,
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName: table, clock: () => time.now }),
    retention: createNotificationRetention({ ddb, tableName: table }),
  };
};

const recordKeyOf = (recipientKey, sourceEventId, createdAt = T0) =>
  notificationRecordKey(
    recipientKey,
    createdAt * 1000 + notificationHomeSlot(deriveNotificationId({ recipientKey, sourceEventId })),
  );

let sharedTable;

beforeAll(async () => {
  requireDynamoDbLocal();
  // Shared by the tests that keep the default retention period of 30 days.
  sharedTable = await createNotificationTable();
});
afterAll(cleanup);

describe('notification store: create', () => {
  it('writes one record and one lookup entry for a new notification', async () => {
    const { store, tableName } = await setup(sharedTable);
    const recipientKey = recipient();
    const request = {
      recipientKey,
      sourceEventId: 'evt-create-1',
      eventType: 'intent.completed',
      projectId: 'project-1',
      intentId: 'intent-1',
      targetId: 'target-1',
      display: { title: 'Intent terminé', body: '完了しました ✅' },
    };

    const result = await store.createNotification(request);

    const notificationId = deriveNotificationId(request);
    const expiresAt = T0 + 30 * DAY;
    const record = {
      recordVersion: 1,
      notificationId,
      sourceEventId: 'evt-create-1',
      recipientKey,
      eventType: 'intent.completed',
      projectId: 'project-1',
      intentId: 'intent-1',
      targetId: 'target-1',
      createdAt: T0,
      expiresAt,
      ttl: Math.ceil(expiresAt / 1000),
      delivery: {},
      display: { title: 'Intent terminé', body: '完了しました ✅' },
    };
    expect(result).toEqual({ created: true, notification: record });
    // Unread, and not delivered on any channel.
    expect(result.notification).not.toHaveProperty('readAt');
    expect(result.notification.ttl * 1000).toBeGreaterThan(expiresAt);

    const timestamp = T0 * 1000 + notificationHomeSlot(notificationId);
    expect(await partitionItems(tableName, recipientKey)).toEqual([
      { userId: recipientKey, timestamp, ...record },
    ]);
    expect(
      await getRawItem(tableName, notificationLookupKey({ notificationId, recipientKey })),
    ).toEqual({
      userId: `notification-store#lookup#${notificationId}#${recipientKey}`,
      timestamp: 0,
      recordVersion: 1,
      notificationId,
      recipientKey,
      recordTimestamp: timestamp,
      createdAt: T0,
      expiresAt,
      ttl: record.ttl,
    });
  });

  it('stores no optional attribute that was not supplied', async () => {
    const { store, tableName } = await setup(sharedTable);
    const recipientKey = recipient();

    const { created, notification } = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-minimal',
      eventType: 'intent.failed',
      projectId: null,
      display: {},
    });

    expect(created).toBe(true);
    const [item] = await partitionItems(tableName, recipientKey);
    for (const stored of [notification, item]) {
      for (const absent of ['projectId', 'intentId', 'targetId', 'display', 'readAt']) {
        expect(stored).not.toHaveProperty(absent);
      }
      expect(stored.delivery).toEqual({});
    }
  });

  it('returns the stored record unchanged when the same event is created again', async () => {
    const { store, tableName, time } = await setup(sharedTable);
    const recipientKey = recipient();
    const first = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-replay',
      eventType: 'intent.completed',
      projectId: 'project-1',
      display: { title: 'first' },
    });
    const stored = await partitionItems(tableName, recipientKey);

    time.now = T0 + 5 * DAY;
    const replay = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-replay',
      eventType: 'intent.failed',
      projectId: 'project-2',
      targetId: 'target-9',
      display: { title: 'second' },
    });

    expect(replay).toEqual({ created: false, notification: first.notification });
    expect(replay.notification.notificationId).toBe(first.notification.notificationId);
    expect(await partitionItems(tableName, recipientKey)).toEqual(stored);
  });

  it('answers a replay of an expired record that is still stored with no notification', async () => {
    const { store, tableName, time } = await setup(sharedTable);
    const recipientKey = recipient();
    const request = { recipientKey, sourceEventId: 'evt-expired', eventType: 'intent.completed' };
    await store.createNotification(request);
    const stored = await partitionItems(tableName, recipientKey);

    time.now = T0 + 30 * DAY;
    const replay = await store.createNotification(request);

    expect(replay).toEqual({ created: false, notification: null });
    // Nothing new and nothing changed: the event is not delivered twice.
    expect(await partitionItems(tableName, recipientKey)).toEqual(stored);
  });

  it('answers a replay whose record is missing with no notification', async () => {
    const { store, tableName } = await setup(sharedTable);
    const recipientKey = recipient();
    const request = { recipientKey, sourceEventId: 'evt-missing', eventType: 'intent.completed' };
    const { notification } = await store.createNotification(request);
    const lookupKey = notificationLookupKey(notification);
    const lookup = await getRawItem(tableName, lookupKey);
    await deleteRawItem(tableName, recordKeyOf(recipientKey, 'evt-missing'));

    const replay = await store.createNotification(request);

    expect(replay).toEqual({ created: false, notification: null });
    expect(await partitionItems(tableName, recipientKey)).toEqual([]);
    expect(await getRawItem(tableName, lookupKey)).toEqual(lookup);
  });

  it('answers a replay whose record is not supported with no notification', async () => {
    const { store, tableName } = await setup(sharedTable);
    const recipientKey = recipient();
    const request = {
      recipientKey,
      sourceEventId: 'evt-unsupported',
      eventType: 'intent.completed',
    };
    await store.createNotification(request);
    const [item] = await partitionItems(tableName, recipientKey);
    const unsupported = { ...item, recordVersion: 2 };
    await putRawItem(tableName, unsupported);

    const replay = await store.createNotification(request);

    expect(replay).toEqual({ created: false, notification: null });
    expect(await partitionItems(tableName, recipientKey)).toEqual([unsupported]);
  });

  it('keeps two different events of one recipient at one creation time apart', async () => {
    const { store, tableName } = await setup(sharedTable);
    const recipientKey = recipient();

    const first = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-same-time-1',
      eventType: 'intent.completed',
    });
    const second = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-same-time-2',
      eventType: 'intent.completed',
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    expect(first.notification.createdAt).toBe(second.notification.createdAt);
    expect(first.notification.notificationId).not.toBe(second.notification.notificationId);
    const items = await partitionItems(tableName, recipientKey);
    expect(items.map((item) => item.sourceEventId).toSorted()).toEqual([
      'evt-same-time-1',
      'evt-same-time-2',
    ]);
    for (const { notification } of [first, second]) {
      expect(await store.getNotification(notification)).toEqual(notification);
    }
  });

  it('takes the next slot when the record place is taken and leaves the occupying item', async () => {
    const { store, tableName, client } = await setup(sharedTable);
    const recipientKey = recipient();
    // An event whose home slot leaves two more places inside the millisecond.
    const sourceEventId = Array.from({ length: 50 }, (_unused, index) => `evt-slot-${index}`).find(
      (candidate) => recordKeyOf(recipientKey, candidate).timestamp % 1000 < 998,
    );
    const request = { recipientKey, sourceEventId, eventType: 'intent.completed' };
    const home = recordKeyOf(recipientKey, sourceEventId);
    // Two places in a row are taken by items the store did not write.
    const occupying = [
      { ...home, note: 'written by something else' },
      { userId: recipientKey, timestamp: home.timestamp + 1, recordVersion: 7 },
    ];
    for (const item of occupying) await putRawItem(tableName, item);
    client.reset();

    const result = await store.createNotification(request);

    expect(result.created).toBe(true);
    expect(client.requests).toEqual([
      'GetCommand',
      'TransactWriteCommand',
      'TransactWriteCommand',
      'TransactWriteCommand',
    ]);
    const items = await partitionItems(tableName, recipientKey);
    expect(items).toEqual([
      ...occupying,
      { userId: recipientKey, timestamp: home.timestamp + 2, ...result.notification },
    ]);
    expect(
      (await getRawItem(tableName, notificationLookupKey(result.notification))).recordTimestamp,
    ).toBe(home.timestamp + 2);
    expect(await store.getNotification(result.notification)).toEqual(result.notification);
    // A replay finds the record in the slot it was written to.
    expect(await store.createNotification(request)).toEqual({
      created: false,
      notification: result.notification,
    });
  });
});

describe('notification store: get', () => {
  it('returns the record without the key attributes and with its display content unchanged', async () => {
    const { store } = await setup(sharedTable);
    const recipientKey = recipient();
    const display = { title: 'Déploiement terminé — ✓', body: '通知の本文 🎉', empty: '' };
    const { notification } = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-get',
      eventType: 'intent.completed',
      display,
    });

    const found = await store.getNotification({
      recipientKey,
      notificationId: notification.notificationId,
    });

    expect(found).toEqual(notification);
    expect(found.display).toEqual(display);
    expect(found).not.toHaveProperty('userId');
    expect(found).not.toHaveProperty('timestamp');
  });

  it('returns null for an ID that was never issued', async () => {
    const { store } = await setup(sharedTable);
    const recipientKey = recipient();
    await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-known',
      eventType: 'intent.completed',
    });

    expect(
      await store.getNotification({
        recipientKey,
        notificationId: deriveNotificationId({ recipientKey, sourceEventId: 'evt-never' }),
      }),
    ).toBeNull();
  });

  it('returns null when the ID belongs to another recipient', async () => {
    const { store } = await setup(sharedTable);
    const owner = recipient();
    const other = recipient();
    const { notification } = await store.createNotification({
      recipientKey: owner,
      sourceEventId: 'evt-owned',
      eventType: 'intent.completed',
    });
    // The other recipient has a notification of the same source event.
    await store.createNotification({
      recipientKey: other,
      sourceEventId: 'evt-owned',
      eventType: 'intent.completed',
    });

    expect(
      await store.getNotification({
        recipientKey: other,
        notificationId: notification.notificationId,
      }),
    ).toBeNull();
    expect(
      await store.getNotification({
        recipientKey: owner,
        notificationId: notification.notificationId,
      }),
    ).toEqual(notification);
  });

  it('works with a recipient key that is not a user ID', async () => {
    const { store } = await setup(sharedTable);
    const recipientKey = `team#platform/ops ${randomUUID()}`;

    const { created, notification } = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-team',
      eventType: 'intent.completed',
    });

    expect(created).toBe(true);
    expect(notification.recipientKey).toBe(recipientKey);
    expect(
      await store.getNotification({ recipientKey, notificationId: notification.notificationId }),
    ).toEqual(notification);
  });

  it('returns null for an item without a supported record version and leaves it unchanged', async () => {
    const { store, tableName, client } = await setup(sharedTable);
    const recipientKey = recipient();
    const { notification } = await store.createNotification({
      recipientKey,
      sourceEventId: 'evt-legacy',
      eventType: 'intent.completed',
    });
    const [item] = await partitionItems(tableName, recipientKey);

    for (const change of [{ recordVersion: 2 }, { recordVersion: undefined }]) {
      const unsupported = { ...item, ...change };
      if (unsupported.recordVersion === undefined) delete unsupported.recordVersion;
      await putRawItem(tableName, unsupported);
      client.reset();

      expect(await store.getNotification(notification)).toBeNull();

      // Reads only: the item is ignored, not repaired and not removed.
      expect(new Set(client.requests)).toEqual(new Set(['GetCommand']));
      expect(await partitionItems(tableName, recipientKey)).toEqual([unsupported]);
    }
  });
});

describe('notification store: expiry', () => {
  it.each([30, 7, 90])(
    'returns a record until its expiry instant with a period of %i days',
    async (days) => {
      const { store, time, retention } = await setup();
      if (days !== 30) await retention.writeRetentionDays(days);
      const recipientKey = recipient();
      const { notification } = await store.createNotification({
        recipientKey,
        sourceEventId: 'evt-expiry',
        eventType: 'intent.completed',
      });
      expect(notification.expiresAt).toBe(T0 + days * DAY);
      expect(notification.ttl).toBe(Math.ceil((T0 + days * DAY) / 1000));

      time.now = T0 + days * DAY - 1;
      expect(await store.getNotification(notification)).toEqual(notification);

      time.now = T0 + days * DAY;
      expect(await store.getNotification(notification)).toBeNull();
    },
  );
});

describe('notification store: retention changes', () => {
  const created = async (store, sourceEventId = 'evt-retention') => {
    const recipientKey = recipient();
    const { notification } = await store.createNotification({
      recipientKey,
      sourceEventId,
      eventType: 'intent.completed',
    });
    return notification;
  };

  it('hides a 10-day-old record from the next get when the period is shortened to 7 days', async () => {
    const { store, time, retention } = await setup();
    const notification = await created(store);
    time.now = T0 + 10 * DAY;
    expect(await store.getNotification(notification)).toEqual(notification);

    await retention.writeRetentionDays(7);

    expect(await store.getNotification(notification)).toBeNull();
  });

  it('keeps a 5-day-old record until day 7 after the period is shortened to 7 days', async () => {
    const { store, time, retention } = await setup();
    const notification = await created(store);
    time.now = T0 + 5 * DAY;
    await retention.writeRetentionDays(7);

    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 7 * DAY - 1;
    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 7 * DAY;
    expect(await store.getNotification(notification)).toBeNull();
  });

  it('does not extend an existing record when the period is lengthened', async () => {
    const { store, time, retention } = await setup();
    const notification = await created(store);
    await retention.writeRetentionDays(90);

    time.now = T0 + 30 * DAY - 1;
    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 30 * DAY;
    expect(await store.getNotification(notification)).toBeNull();
  });

  it('gives a record created after a change the expiry of the new period', async () => {
    const { store, retention } = await setup();

    await retention.writeRetentionDays(7);
    const short = await created(store, 'evt-after-7');
    await retention.writeRetentionDays(90);
    const long = await created(store, 'evt-after-90');

    expect(short.expiresAt).toBe(T0 + 7 * DAY);
    expect(short.ttl).toBe(Math.ceil((T0 + 7 * DAY) / 1000));
    expect(long.expiresAt).toBe(T0 + 90 * DAY);
    expect(long.ttl).toBe(Math.ceil((T0 + 90 * DAY) / 1000));
  });

  it('leaves the stored expiry and time-to-live value unchanged through both changes', async () => {
    const { store, tableName, time, retention } = await setup();
    const notification = await created(store);
    const lookupKey = notificationLookupKey(notification);
    const before = [
      ...(await partitionItems(tableName, notification.recipientKey)),
      await getRawItem(tableName, lookupKey),
    ];

    await retention.writeRetentionDays(7);
    time.now = T0 + 10 * DAY;
    await store.getNotification(notification);
    await retention.writeRetentionDays(90);
    await store.getNotification(notification);

    expect([
      ...(await partitionItems(tableName, notification.recipientKey)),
      await getRawItem(tableName, lookupKey),
    ]).toEqual(before);
    expect(before[0]).toMatchObject({ expiresAt: T0 + 30 * DAY, ttl: notification.ttl });
    expect(before[1]).toMatchObject({ expiresAt: T0 + 30 * DAY, ttl: notification.ttl });
  });

  it('makes a hidden record readable again until its stored expiry when the period is lengthened', async () => {
    const { store, time, retention } = await setup();
    const notification = await created(store);
    time.now = T0 + 10 * DAY;
    await retention.writeRetentionDays(7);
    expect(await store.getNotification(notification)).toBeNull();

    await retention.writeRetentionDays(90);

    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 30 * DAY - 1;
    expect(await store.getNotification(notification)).toEqual(notification);
    time.now = T0 + 30 * DAY;
    expect(await store.getNotification(notification)).toBeNull();
  });
});

describe('notification retention setting on the table', () => {
  it('reads 30 by default, keeps a written value and refuses a value out of range', async () => {
    const { tableName, retention } = await setup();
    expect(await retention.readRetentionDays()).toBe(30);
    expect(await getRawItem(tableName, notificationRetentionKey())).toBeUndefined();

    for (const days of [7, 90, 45]) {
      expect(await retention.writeRetentionDays(days)).toBe(days);
      expect(await retention.readRetentionDays()).toBe(days);
    }

    for (const refused of [6, 91, 30.5]) {
      const error = await rejectionOf(retention.writeRetentionDays(refused));
      expect(error).toMatchObject({
        code: NOTIFICATION_STORE_VALIDATION_ERROR,
        field: 'retentionDays',
      });
    }
    expect(await retention.readRetentionDays()).toBe(45);
    // One item in the reserved key space, with no time-to-live value.
    expect(await getRawItem(tableName, notificationRetentionKey())).toEqual({
      ...notificationRetentionKey(),
      recordVersion: 1,
      retentionDays: 45,
    });
  });

  it('reads 30 for a stored value that cannot be used and leaves the item unchanged', async () => {
    const { tableName, retention, store } = await setup();
    const unusable = { ...notificationRetentionKey(), recordVersion: 1, retentionDays: 400 };
    await putRawItem(tableName, unusable);

    expect(await retention.readRetentionDays()).toBe(30);
    const { notification } = await store.createNotification({
      recipientKey: recipient(),
      sourceEventId: 'evt-unusable-setting',
      eventType: 'intent.completed',
    });

    expect(notification.expiresAt).toBe(T0 + 30 * DAY);
    expect(await getRawItem(tableName, notificationRetentionKey())).toEqual(unusable);
  });
});

describe('notification store: request counting', () => {
  it('sends the same requests for a recipient with 1 record and with 200, and never scans', async () => {
    const seen = new Set();
    for (const existing of [1, 200]) {
      const { store, client, time, tableName } = await setup(sharedTable);
      const recipientKey = recipient();
      const requestOf = (index) => ({
        recipientKey,
        sourceEventId: `evt-count-${index}`,
        eventType: 'intent.completed',
      });
      // One creation time per record, so no record place is taken twice.
      for (let index = 0; index < existing; index += 20) {
        await Promise.all(
          Array.from({ length: Math.min(20, existing - index) }, (_unused, offset) =>
            createNotificationStore({
              ddb: client,
              tableName,
              clock: () => T0 + index + offset,
            }).createNotification(requestOf(index + offset)),
          ),
        );
      }
      expect(await partitionItems(tableName, recipientKey)).toHaveLength(existing);
      for (const name of client.requests) seen.add(name);
      time.now = T0 + 1000;

      // A new notification: one retention read and one atomic write.
      client.reset();
      const { created, notification } = await store.createNotification(requestOf('new'));
      expect(created).toBe(true);
      expect(client.requests).toEqual(['GetCommand', 'TransactWriteCommand']);

      // A replay: the refused write, then the lookup entry and the record.
      client.reset();
      expect((await store.createNotification(requestOf('new'))).created).toBe(false);
      expect(client.requests).toEqual([
        'GetCommand',
        'TransactWriteCommand',
        'GetCommand',
        'GetCommand',
      ]);

      // A get: the retention setting, the lookup entry and the record.
      client.reset();
      expect(await store.getNotification(notification)).toEqual(notification);
      expect(client.requests).toEqual(['GetCommand', 'GetCommand', 'GetCommand']);

      // A get of an ID that was never issued stops at the lookup entry.
      client.reset();
      expect(
        await store.getNotification({
          recipientKey,
          notificationId: deriveNotificationId(requestOf('never')),
        }),
      ).toBeNull();
      expect(client.requests).toEqual(['GetCommand', 'GetCommand']);
    }
    // Key reads and atomic writes only: no Scan and no Query.
    expect(seen).toEqual(new Set(['GetCommand', 'TransactWriteCommand']));
  }, 120_000);
});
