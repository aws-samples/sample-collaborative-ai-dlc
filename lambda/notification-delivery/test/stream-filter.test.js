// The filter of the event source mapping of the delivery function
// (terraform/modules/api/lambda/notification-delivery-stream-filters.json)
// against the records the notification store writes on DynamoDB Local. A
// stream record the filter drops never reaches the function, so the filter
// must keep every new notification and may drop only a record the function
// would leave out. Each test writes with the real store, reads the item back
// as the stream would show it, and asks both the filter and the function.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { marshall } from '@aws-sdk/util-dynamodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IN_APP_CHANNEL, notificationChannels } from '../../shared/notification-registry.js';
import { createNotificationStore } from '../../shared/notification-store.js';
import {
  cleanup,
  createNotificationTable,
  ddb,
  getRawItem,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';
import { createNotificationDeliveryHandler } from '../index.js';

const filters = JSON.parse(
  readFileSync(
    new URL(
      '../../../terraform/modules/api/lambda/notification-delivery-stream-filters.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

// The part of the Lambda filter syntax the file uses: a list of values, or
// `{ "exists": false }` on a leaf. Any other rule fails the test, so that a
// change of the file cannot pass unchecked.
const matchesRule = (rule, value) => {
  if (typeof rule !== 'object') return rule === value;
  if (rule?.exists === false) return value === undefined;
  throw new Error(`rule not supported by this test: ${JSON.stringify(rule)}`);
};
const matches = (pattern, value) =>
  Object.entries(pattern).every(([key, rule]) =>
    Array.isArray(rule)
      ? rule.some((one) => matchesRule(one, value?.[key]))
      : matches(rule, value?.[key]),
  );
const reachesFunction = (streamRecord) => filters.some((pattern) => matches(pattern, streamRecord));

let tableName;
let store;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable();
  store = createNotificationStore({ ddb, tableName });
});
afterAll(cleanup);

// The stream record of the item as it is stored now.
const streamRecordOf = async (eventName, record) => ({
  eventName,
  dynamodb: {
    SequenceNumber: '1',
    NewImage: marshall(await getRawItem(tableName, record)),
  },
});

// Whether the function sends the stream record on the in-app channel.
const isSent = async (streamRecord) => {
  const send = vi.fn(async () => {});
  const handle = createNotificationDeliveryHandler({
    channelsOf: async () => [IN_APP_CHANNEL],
    storedOf: (key) => store.getNotification(key),
    senders: { [IN_APP_CHANNEL]: send },
    recordSent: async () => {},
    logger: { error: vi.fn(), warn: vi.fn() },
  });
  await handle({ Records: [streamRecord] });
  return send.mock.calls.length > 0;
};

const recipientKey = () => `user#${randomUUID()}`;

const mention = async () => {
  const { notification } = await store.createNotification({
    recipientKey: recipientKey(),
    sourceEventId: `discussion.mention:d-1:${randomUUID()}`,
    eventType: 'discussion.mention',
    projectId: 'space-1',
    display: { authorName: 'Ada', excerpt: 'a message' },
  });
  return notification;
};

const reply = (key, sourceEventId, messageId, occurredAt) =>
  store.putLatestNotification({
    recipientKey: key,
    sourceEventId,
    eventType: 'discussion.reply',
    projectId: 'space-1',
    display: { authorName: 'Ada', excerpt: `text of ${messageId}` },
    occurredAt,
    occurrenceId: messageId,
  });

describe('the stream filter of the delivery function', () => {
  it('keeps a notification that was created', async () => {
    const created = await streamRecordOf('INSERT', await mention());

    expect(reachesFunction(created)).toBe(true);
    expect(await isSent(created)).toBe(true);
  });

  it('keeps a newer occurrence that replaces a notification that was sent and read', async () => {
    const key = recipientKey();
    const sourceEventId = `discussion.reply:d-${randomUUID()}`;
    const now = Date.now();
    const { notification: first } = await reply(key, sourceEventId, 'msg-1', now - 60_000);
    await store.recordNotificationDelivery({
      ...first,
      channel: IN_APP_CHANNEL,
      outcome: { status: 'sent' },
    });
    await store.markNotificationRead(first);
    await reply(key, sourceEventId, 'msg-2', now);

    const replaced = await streamRecordOf('MODIFY', first);

    expect(reachesFunction(replaced)).toBe(true);
    expect(await isSent(replaced)).toBe(true);
  });

  it('keeps a newer occurrence that replaces a notification whose display was replaced', async () => {
    const key = recipientKey();
    const sourceEventId = `discussion.reply:d-${randomUUID()}`;
    const now = Date.now();
    const { notification: first } = await reply(key, sourceEventId, 'msg-1', now - 60_000);
    await store.replaceNotificationDisplay({
      recipientKey: key,
      sourceEventId,
      display: { authorName: 'Ada' },
    });
    await reply(key, sourceEventId, 'msg-2', now);

    const replaced = await streamRecordOf('MODIFY', first);

    expect(reachesFunction(replaced)).toBe(true);
    expect(await isSent(replaced)).toBe(true);
  });

  it.each(notificationChannels.list.map(({ id }) => id))(
    'drops the delivery entry of the %s channel',
    async (channel) => {
      const notification = await mention();
      await store.recordNotificationDelivery({
        ...notification,
        channel,
        outcome: { status: 'sent' },
        expectedOccurrence: notification,
      });

      const recorded = await streamRecordOf('MODIFY', notification);

      expect(reachesFunction(recorded)).toBe(false);
      expect(await isSent(recorded)).toBe(false);
    },
  );

  it.each(['slack', 'teams'])('drops the claim %s writes before it posts', async (channel) => {
    const notification = await mention();
    await store.claimNotificationDelivery({
      ...notification,
      channel,
      expectedOccurrence: notification,
    });

    const claimed = await streamRecordOf('MODIFY', notification);

    expect(reachesFunction(claimed)).toBe(false);
    expect(await isSent(claimed)).toBe(false);
  });

  it('drops a read', async () => {
    const notification = await mention();
    await store.markNotificationRead(notification);

    const read = await streamRecordOf('MODIFY', notification);

    expect(reachesFunction(read)).toBe(false);
    expect(await isSent(read)).toBe(false);
  });

  it('drops the replaced display of a redacted message', async () => {
    const notification = await mention();
    await store.replaceNotificationDisplay({
      recipientKey: notification.recipientKey,
      sourceEventId: notification.sourceEventId,
      display: { authorName: 'Ada' },
    });

    const redacted = await streamRecordOf('MODIFY', notification);

    expect(reachesFunction(redacted)).toBe(false);
    expect(await isSent(redacted)).toBe(false);
  });

  it('drops the removal of an expired record', () => {
    const removed = { eventName: 'REMOVE', dynamodb: { SequenceNumber: '1' } };

    expect(reachesFunction(removed)).toBe(false);
  });
});
