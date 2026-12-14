// The deletion of the records a recipient has of one project, against DynamoDB
// Local: the query and the conditional deletes are the real ones. Time is an
// injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_DAY_MS,
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
} from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  allItems,
  cleanup,
  countingClient,
  createNotificationTable,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const T0 = 1_800_000_000_123;

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable();
});
afterAll(cleanup);

const setup = (options) => {
  const client = countingClient(options);
  const time = { now: T0 };
  return {
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now }),
  };
};

// A mention of one message for the recipient, in the project.
const mention = (recipientKey, projectId, messageId = randomUUID()) => ({
  recipientKey,
  ...(projectId ? { projectId } : {}),
  sourceEventId: `discussion.mention:disc-${projectId}:${messageId}`,
  eventType: 'discussion.mention',
  display: { authorName: 'Ada', excerpt: 'the original text' },
});

const itemsOf = async (recipientKey) =>
  (await allItems(tableName)).filter((item) => item.recipientKey === recipientKey);

describe('delete the records of a project', () => {
  it('deletes the records a recipient has of the project, read, replaced or expired, and no other record', async () => {
    const { store, client, time } = setup();
    const recipientKey = `user#${randomUUID()}`;
    const other = `user#${randomUUID()}`;
    const read = await store.createNotification(mention(recipientKey, 'space-1'));
    await store.markNotificationRead(read.notification);
    await store.putLatestNotification({
      ...mention(recipientKey, 'space-1'),
      sourceEventId: 'discussion.reply:disc-1',
      eventType: 'discussion.reply',
      occurredAt: T0,
      occurrenceId: 'dm-1',
    });
    await store.createNotification(mention(recipientKey, 'space-1'));
    const kept = [
      await store.createNotification(mention(recipientKey, 'space-2')),
      await store.createNotification(mention(recipientKey, undefined)),
      await store.createNotification(mention(other, 'space-1')),
    ].map(({ notification }) => notification);
    // An expired record still holds its text until time to live deletes it.
    time.now = T0 + 31 * NOTIFICATION_DAY_MS;
    client.reset();

    expect(await store.deleteProjectNotifications({ recipientKey, projectId: 'space-1' })).toBe(3);

    expect(client.requests.toSorted()).toEqual([
      'DeleteCommand',
      'DeleteCommand',
      'DeleteCommand',
      'QueryCommand',
    ]);
    time.now = T0;
    for (const notification of kept) {
      expect(await store.getNotification(notification)).toEqual(notification);
    }
    expect(await itemsOf(recipientKey)).toHaveLength(2);
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(2);

    // A repeated call finds nothing to delete.
    expect(await store.deleteProjectNotifications({ recipientKey, projectId: 'space-1' })).toBe(0);
    expect(await itemsOf(recipientKey)).toHaveLength(2);
  });

  it('deletes every record of the project when the recipient has more records than one query reads', async () => {
    const { store, client } = setup();
    const recipientKey = `user#${randomUUID()}`;
    for (let index = 0; index < 120; index += 1) {
      await store.createNotification(mention(recipientKey, index % 2 ? 'space-1' : 'space-2'));
    }
    client.reset();

    expect(await store.deleteProjectNotifications({ recipientKey, projectId: 'space-1' })).toBe(60);

    expect(client.requests.filter((name) => name === 'QueryCommand')).toHaveLength(2);
    const left = await itemsOf(recipientKey);
    expect(left).toHaveLength(60);
    expect(left.every((item) => item.projectId === 'space-2')).toBe(true);
  });

  it('reports a failed delete and leaves the rest to a repeated call', async () => {
    const recipientKey = `user#${randomUUID()}`;
    const { store } = setup();
    await store.createNotification(mention(recipientKey, 'space-1'));
    const failing = setup({ failing: ['DeleteCommand'] });

    await expect(
      failing.store.deleteProjectNotifications({ recipientKey, projectId: 'space-1' }),
    ).rejects.toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'deleteProject',
    });
    expect(await itemsOf(recipientKey)).toHaveLength(1);

    expect(await store.deleteProjectNotifications({ recipientKey, projectId: 'space-1' })).toBe(1);
    expect(await itemsOf(recipientKey)).toEqual([]);
  });

  it.each([
    ['no recipient', { recipientKey: undefined }, 'recipientKey', 'required'],
    ['no project', { projectId: '' }, 'projectId', 'required'],
    ['a project that is not text', { projectId: 7 }, 'projectId', 'invalid_type'],
    ['a field the store does not know', { intentId: 'intent-1' }, 'request', 'unknown_field'],
  ])('refuses %s before any request is sent', async (_, change, field, reason) => {
    const { store, client } = setup();

    await expect(
      store.deleteProjectNotifications({
        recipientKey: `user#${randomUUID()}`,
        projectId: 'space-1',
        ...change,
      }),
    ).rejects.toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
    expect(client.requests).toEqual([]);
  });
});
