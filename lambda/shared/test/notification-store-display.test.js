// The display replacement of the notification store against DynamoDB Local:
// the conditional update is the real one. Time is an injected clock; no test
// waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  NOTIFICATION_DAY_MS,
  NOTIFICATION_DISPLAY_MAX_BYTES,
  NOTIFICATION_STORE_VALIDATION_ERROR,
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

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable();
});
afterAll(cleanup);

const setup = () => {
  const client = countingClient();
  const time = { now: T0 };
  return {
    client,
    time,
    store: createNotificationStore({ ddb: client, tableName, clock: () => time.now }),
  };
};

// A mention of one message and the reply record of its thread, for a new
// recipient.
const message = (messageId = 'dm-1') => {
  const recipientKey = `user#${randomUUID()}`;
  const content = {
    recipientKey,
    projectId: 'space-1',
    target: { discussionId: 'disc-1', messageId },
    display: { authorName: 'Ada', excerpt: 'the original text' },
  };
  return {
    recipientKey,
    mention: {
      ...content,
      sourceEventId: `discussion.mention:disc-${randomUUID()}:${messageId}`,
      eventType: 'discussion.mention',
    },
    reply: {
      ...content,
      sourceEventId: `discussion.reply:disc-${randomUUID()}`,
      eventType: 'discussion.reply',
      occurredAt: T0,
      occurrenceId: messageId,
    },
  };
};

describe('replace display', () => {
  it('replaces the display content of a stored record with one write, and keeps the rest of it', async () => {
    const { store, client, time } = setup();
    const { mention } = message();
    const { notification } = await store.createNotification(mention);
    await store.markNotificationRead(notification);
    await store.recordNotificationDelivery({
      ...notification,
      channel: 'mail',
      outcome: { status: 'sent' },
    });
    const before = await store.getNotification(notification);
    time.now += 60_000;
    client.reset();

    expect(
      await store.replaceNotificationDisplay({
        recipientKey: mention.recipientKey,
        sourceEventId: mention.sourceEventId,
        display: { authorName: 'Ada' },
      }),
    ).toBe(true);

    expect(client.requests).toEqual(['UpdateCommand']);
    const replaced = { ...before, display: { authorName: 'Ada' }, displayReplacedAt: T0 + 60_000 };
    expect(await store.getNotification(notification)).toEqual(replaced);

    // A repeated call leaves the record as it is, the time of the first one
    // included.
    time.now += 60_000;
    expect(
      await store.replaceNotificationDisplay({
        recipientKey: mention.recipientKey,
        sourceEventId: mention.sourceEventId,
        display: { authorName: 'Ada' },
      }),
    ).toBe(true);
    expect(await store.getNotification(notification)).toEqual(replaced);
  });

  it('leaves a record without display content when the replacement has none', async () => {
    const { store } = setup();
    const { mention } = message();
    const { notification } = await store.createNotification(mention);
    const { recipientKey, sourceEventId } = mention;

    expect(await store.replaceNotificationDisplay({ recipientKey, sourceEventId })).toBe(true);
    expect(await getRawItem(tableName, notification)).not.toHaveProperty('display');
    // A record without display content is replaced like any other.
    expect(
      await store.replaceNotificationDisplay({ recipientKey, sourceEventId, display: {} }),
    ).toBe(true);
  });

  it('changes a record of the latest occurrence only while it shows the occurrence that is named', async () => {
    const { store, time } = setup();
    const { reply } = message('dm-1');
    const { notification } = await store.putLatestNotification(reply);
    const replacement = {
      recipientKey: reply.recipientKey,
      sourceEventId: reply.sourceEventId,
      display: { authorName: 'Ada' },
    };

    expect(await store.replaceNotificationDisplay({ ...replacement, occurrenceId: 'dm-0' })).toBe(
      false,
    );
    expect((await store.getNotification(notification)).display).toEqual(reply.display);

    expect(await store.replaceNotificationDisplay({ ...replacement, occurrenceId: 'dm-1' })).toBe(
      true,
    );
    expect((await store.getNotification(notification)).display).toEqual({ authorName: 'Ada' });

    // A newer occurrence replaces the whole record, the time of the
    // replacement included.
    time.now += 60_000;
    const newer = await store.putLatestNotification({
      ...reply,
      occurredAt: time.now,
      occurrenceId: 'dm-2',
    });
    expect(newer.notification).not.toHaveProperty('displayReplacedAt');
  });

  it('replaces the display content of an expired record that is not deleted yet', async () => {
    const { store, time } = setup();
    const { mention } = message();
    const { notification } = await store.createNotification(mention);
    time.now = T0 + 31 * NOTIFICATION_DAY_MS;
    expect(await store.getNotification(notification)).toBeNull();

    expect(
      await store.replaceNotificationDisplay({
        recipientKey: mention.recipientKey,
        sourceEventId: mention.sourceEventId,
        display: { authorName: 'Ada' },
      }),
    ).toBe(true);
    expect((await getRawItem(tableName, notification)).display).toEqual({ authorName: 'Ada' });
  });

  it('creates no record where none is stored', async () => {
    const { store } = setup();
    const { mention, reply } = message();
    const stored = (await allItems(tableName)).length;

    for (const { recipientKey, sourceEventId, occurrenceId } of [mention, reply]) {
      expect(
        await store.replaceNotificationDisplay({
          recipientKey,
          sourceEventId,
          occurrenceId,
          display: { authorName: 'Ada' },
        }),
      ).toBe(false);
    }
    expect(await allItems(tableName)).toHaveLength(stored);
  });

  it.each([
    ['no source event', { sourceEventId: undefined }, 'sourceEventId', 'required'],
    [
      'a field the store does not know',
      { eventType: 'discussion.mention' },
      'request',
      'unknown_field',
    ],
    [
      'display content beyond the limit',
      { display: { excerpt: 'x'.repeat(NOTIFICATION_DISPLAY_MAX_BYTES) } },
      'display',
      'too_long',
    ],
    ['an occurrence that is not text', { occurrenceId: 7 }, 'occurrenceId', 'invalid_type'],
  ])('refuses %s before any request is sent', async (_, change, field, reason) => {
    const { store, client } = setup();

    await expect(
      store.replaceNotificationDisplay({
        recipientKey: `user#${randomUUID()}`,
        sourceEventId: 'discussion.mention:disc-1:dm-1',
        ...change,
      }),
    ).rejects.toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
    expect(client.requests).toEqual([]);
  });
});
