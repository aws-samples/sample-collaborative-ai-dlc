// The delivery Lambda (index.js) on batches of the stream of the notification
// store. The stream images are real items of the store, marshalled as
// DynamoDB does. The notification settings are a stand-in here (they are
// covered on real tables in lambda/shared/test/notification-settings.test.js);
// the notification store reads the mocked table, which holds what a test
// stored, and the in-app channel runs against the mocked connections table
// and WebSocket API. So these tests cover which records are delivered, what
// the open application receives, what a notification that changed before it
// is sent does, what a failure does, and that a record that is handed over
// again is not sent twice on a channel.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { marshall } from '@aws-sdk/util-dynamodb';
import { IN_APP_CHANNEL } from '../../shared/notification-registry.js';
import {
  buildLatestNotificationItem,
  buildNotificationItem,
  personalRecipientKey,
} from '../../shared/notification-store-record.js';
import { sendToPersonalChannel } from '../../shared/ws-fanout.js';
import { createNotificationDeliveryHandler } from '../index.js';

const ddbMock = mockClient(DynamoDBDocumentClient);
const apiMock = mockClient(ApiGatewayManagementApiClient);

const NOW = Date.UTC(2026, 11, 13, 12);
const ADA = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const GRACE = '0f8fad5b-d9cb-469f-a165-70867728950e';
const SECRET_TEXT = 'the text nobody may log';

const content = {
  projectId: 'p-1',
  intentId: 'i-1',
  target: { discussionId: 'd-1', messageId: 'm-1' },
  display: { authorName: 'Linus', excerpt: SECRET_TEXT },
};

const mentionItem = (userId, overrides = {}) => ({
  ...buildNotificationItem({
    request: {
      ...content,
      recipientKey: personalRecipientKey(userId),
      eventType: 'discussion.mention',
      sourceEventId: 'discussion.mention:d-1:m-1',
    },
    createdAt: NOW - 1000,
    retentionDays: 30,
  }),
  ...overrides,
});

const replyItem = (userId, overrides = {}) => ({
  ...buildLatestNotificationItem({
    request: {
      ...content,
      recipientKey: personalRecipientKey(userId),
      eventType: 'discussion.reply',
      sourceEventId: 'discussion.reply:d-1',
    },
    occurredAt: NOW - 1000,
    occurrenceId: 'm-2',
    retentionDays: 30,
  }),
  ...overrides,
});

// The notification store as it is now, by key. A record of the stream shows an
// item that is stored at that time; a test stores another one, or deletes it,
// for a notification that changed before it is sent.
let stored;
const keyOf = ({ recipientKey, notificationId }) => `${recipientKey}|${notificationId}`;
const store = (item) => stored.set(keyOf(item), item);

// A delivery update as the store writes it: the outcome of one channel, on a
// record that still shows the occurrence that was sent.
const recordDelivery = async (input) => {
  const item = stored.get(keyOf(input.Key));
  const occurrenceId = input.ExpressionAttributeValues[':sent'];
  if (!item || (occurrenceId !== undefined && item.occurrenceId !== occurrenceId)) {
    throw Object.assign(new Error('refused'), { name: 'ConditionalCheckFailedException' });
  }
  const channel = input.ExpressionAttributeNames['#channel'];
  const entry = input.ExpressionAttributeValues[':entry'];
  const updated = { ...item, delivery: { ...item.delivery, [channel]: entry } };
  store(updated);
  return { Attributes: updated };
};

let sequence = 0;
const streamRecord = (eventName, item) => {
  sequence += 1;
  if (item) store(item);
  return {
    eventName,
    dynamodb: {
      SequenceNumber: String(sequence),
      ...(eventName === 'REMOVE' ? {} : { NewImage: marshall(item) }),
    },
  };
};

// The connections of the WebSocket API, by channel.
let connections;
const connect = (connectionId, documentId, tokenExp = Math.floor(NOW / 1000) + 600) => {
  connections.push({ connectionId, documentId, tokenExp });
};
const framesTo = (connectionId) =>
  apiMock
    .commandCalls(PostToConnectionCommand)
    .filter((call) => call.args[0].input.ConnectionId === connectionId)
    .map((call) => JSON.parse(call.args[0].input.Data));

const setup = ({ channelsOf = async () => [IN_APP_CHANNEL], senders } = {}) => {
  const logger = { error: vi.fn(), warn: vi.fn() };
  const asked = [];
  const handle = createNotificationDeliveryHandler({
    channelsOf: async (recipient) => {
      asked.push(recipient);
      return channelsOf(recipient);
    },
    ...(senders ? { senders } : {}),
    logger,
    clock: () => NOW,
  });
  return { handle, logger, asked };
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubEnv('NOTIFICATION_STORE_TABLE', 'notification-store-test');
  vi.stubEnv('CONNECTIONS_TABLE', 'connections-test');
  vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-central-1.amazonaws.com/ws');
  connections = [];
  stored = new Map();
  ddbMock.reset();
  apiMock.reset();
  ddbMock.on(GetCommand).callsFake(async (input) => ({ Item: stored.get(keyOf(input.Key)) }));
  ddbMock.on(UpdateCommand).callsFake(recordDelivery);
  ddbMock.on(QueryCommand).callsFake(async (input) => ({
    Items: connections.filter(
      (connection) => connection.documentId === input.ExpressionAttributeValues[':docId'],
    ),
  }));
  apiMock.on(PostToConnectionCommand).resolves({});
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  };
});

describe('a new notification', () => {
  it('is sent to the open applications of its recipient, as the entry the inbox shows', async () => {
    connect('ada-tab-1', `user:${ADA}`);
    connect('ada-tab-2', `user:${ADA}`);
    connect('grace-tab', `user:${GRACE}`);
    const { handle, asked, logger } = setup();
    const item = mentionItem(ADA);

    const answer = await handle({ Records: [streamRecord('INSERT', item)] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(asked).toEqual([{ userId: ADA, eventType: 'discussion.mention' }]);
    expect(ddbMock.commandCalls(GetCommand).map((call) => call.args[0].input)).toEqual([
      {
        TableName: 'notification-store-test',
        Key: { recipientKey: item.recipientKey, notificationId: item.notificationId },
        ConsistentRead: true,
      },
    ]);
    const frame = {
      action: 'notification',
      notification: {
        notificationId: item.notificationId,
        eventType: 'discussion.mention',
        projectId: 'p-1',
        createdAt: NOW - 1000,
        text: 'Linus mentioned you',
        excerpt: SECRET_TEXT,
        link: '/space/p-1/intent/i-1?discussion=d-1',
      },
    };
    expect(framesTo('ada-tab-1')).toEqual([frame]);
    expect(framesTo('ada-tab-2')).toEqual([frame]);
    expect(framesTo('grace-tab')).toEqual([]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('reaches only the personal channel: not an intent page the person has open', async () => {
    connect('ada-intent', 'intent:9b2f6d0e-6f1c-4f2a-9a57-3a8f0c1d2e3f');
    const { handle } = setup();

    await handle({ Records: [streamRecord('INSERT', mentionItem(ADA))] });

    expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
      TableName: 'connections-test',
      IndexName: 'DocumentIdIndex',
      ExpressionAttributeValues: { ':docId': `user:${ADA}` },
    });
    expect(apiMock.commandCalls(PostToConnectionCommand)).toHaveLength(0);
  });

  it('is not sent to a connection whose token has expired, and a connection that is gone does not fail it', async () => {
    connect('ada-expired', `user:${ADA}`, Math.floor(NOW / 1000) - 1);
    connect('ada-gone', `user:${ADA}`);
    connect('ada-live', `user:${ADA}`);
    apiMock
      .on(PostToConnectionCommand, { ConnectionId: 'ada-gone' })
      .rejects(Object.assign(new Error('gone'), { name: 'GoneException' }));
    const { handle, logger } = setup();

    const answer = await handle({ Records: [streamRecord('INSERT', mentionItem(ADA))] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-expired')).toEqual([]);
    expect(framesTo('ada-live')).toHaveLength(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('is not sent to a person whose settings name no channel for it', async () => {
    connect('ada-tab', `user:${ADA}`);
    connect('grace-tab', `user:${GRACE}`);
    const { handle } = setup({
      channelsOf: async ({ userId }) => (userId === ADA ? [] : [IN_APP_CHANNEL]),
    });

    await handle({
      Records: [
        streamRecord('INSERT', mentionItem(ADA)),
        streamRecord('INSERT', mentionItem(GRACE)),
      ],
    });

    expect(framesTo('ada-tab')).toEqual([]);
    expect(framesTo('grace-tab')).toHaveLength(1);
    // A notification that goes nowhere is not read.
    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
  });

  it('leaves out a channel this function does not deliver', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle } = setup({ channelsOf: async () => ['carrier-pigeon', IN_APP_CHANNEL] });

    const answer = await handle({ Records: [streamRecord('INSERT', mentionItem(ADA))] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab')).toHaveLength(1);
  });
});

describe('which records of the stream are a new notification', () => {
  it('delivers a reply that a newer reply replaced', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle } = setup();

    await handle({ Records: [streamRecord('MODIFY', replyItem(ADA, { occurrenceId: 'm-3' }))] });

    expect(framesTo('ada-tab')).toEqual([
      expect.objectContaining({
        notification: expect.objectContaining({ text: 'Linus replied' }),
      }),
    ]);
  });

  it('delivers nothing for a read update, a delivery update, a display replacement, an expiry, an expired record or a recipient that is not a person', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle, asked } = setup();
    const { unreadCreatedAt: _unread, ...read } = mentionItem(ADA, { readAt: NOW - 10 });

    const answer = await handle({
      Records: [
        streamRecord('MODIFY', read),
        streamRecord('MODIFY', mentionItem(ADA, { delivery: { push: { status: 'sent' } } })),
        // The text of a redacted message was taken out of an unread record.
        streamRecord(
          'MODIFY',
          mentionItem(ADA, { display: { authorName: 'Linus' }, displayReplacedAt: NOW - 10 }),
        ),
        streamRecord(
          'MODIFY',
          replyItem(ADA, { display: { authorName: 'Linus' }, displayReplacedAt: NOW - 10 }),
        ),
        streamRecord('REMOVE'),
        streamRecord('INSERT', mentionItem(ADA, { expiresAt: NOW })),
        streamRecord('INSERT', mentionItem(ADA, { recipientKey: 'audience#owners' })),
      ],
    });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(asked).toEqual([]);
    expect(apiMock.commandCalls(PostToConnectionCommand)).toHaveLength(0);
  });
});

// A record of the stream shows a notification as it was written. It can be
// handled later: after a failure the stream hands the same record over again,
// for up to five minutes.
describe('a notification that changed before it is sent', () => {
  // The first attempt cannot read the settings; the next one can.
  const settingsDownOnce = () => {
    let failed = false;
    return async () => {
      if (failed) return [IN_APP_CHANNEL];
      failed = true;
      throw new Error('unavailable');
    };
  };
  const failureOf = (record) => ({
    batchItemFailures: [{ itemIdentifier: record.dynamodb.SequenceNumber }],
  });

  it('is sent without the text of a message that was redacted in the meantime', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle } = setup({ channelsOf: settingsDownOnce() });
    const item = mentionItem(ADA);
    const delayed = streamRecord('INSERT', item);
    expect(await handle({ Records: [delayed] })).toEqual(failureOf(delayed));

    store({ ...item, display: { authorName: 'Linus' }, displayReplacedAt: NOW });
    const answer = await handle({ Records: [delayed] });

    expect(answer).toEqual({ batchItemFailures: [] });
    const frames = framesTo('ada-tab');
    expect(frames).toHaveLength(1);
    expect(frames[0].notification).toMatchObject({
      notificationId: item.notificationId,
      text: 'Linus mentioned you',
    });
    expect(frames[0].notification).not.toHaveProperty('excerpt');
    expect(JSON.stringify(frames)).not.toContain(SECRET_TEXT);
  });

  it('is not sent when it was deleted in the meantime, as for a member who was removed from the space', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle, logger } = setup({ channelsOf: settingsDownOnce() });
    const item = mentionItem(ADA);
    const delayed = streamRecord('INSERT', item);
    expect(await handle({ Records: [delayed] })).toEqual(failureOf(delayed));
    logger.error.mockClear();

    stored.delete(keyOf(item));
    const answer = await handle({ Records: [delayed] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(apiMock.commandCalls(PostToConnectionCommand)).toHaveLength(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('is not sent when it was read in the meantime', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle } = setup({ channelsOf: settingsDownOnce() });
    const item = mentionItem(ADA);
    const delayed = streamRecord('INSERT', item);
    expect(await handle({ Records: [delayed] })).toEqual(failureOf(delayed));

    store({ ...item, readAt: NOW });
    const answer = await handle({ Records: [delayed] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(apiMock.commandCalls(PostToConnectionCommand)).toHaveLength(0);
  });

  it('is not sent when a newer reply has replaced it: that reply is sent, once', async () => {
    connect('ada-tab', `user:${ADA}`);
    const { handle } = setup();
    const earlier = streamRecord('INSERT', replyItem(ADA));
    // A reply of the same time is ordered by its ID, a later one by its time.
    const sameTime = streamRecord('MODIFY', replyItem(ADA, { occurrenceId: 'm-3' }));
    const latest = streamRecord(
      'MODIFY',
      replyItem(ADA, {
        createdAt: NOW - 500,
        occurrenceId: 'm-4',
        display: { authorName: 'Grace', excerpt: 'the newest reply' },
      }),
    );

    const answer = await handle({ Records: [earlier, sameTime, latest] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab')).toEqual([
      {
        action: 'notification',
        notification: expect.objectContaining({
          occurrenceId: 'm-4',
          createdAt: NOW - 500,
          text: 'Grace replied',
          excerpt: 'the newest reply',
        }),
      },
    ]);
  });
});

describe('a notification that is handed over again', () => {
  // The first attempt cannot read the settings of Ada; the next one can.
  const adaDownOnce = () => {
    let failed = false;
    return async ({ userId }) => {
      if (userId === ADA && !failed) {
        failed = true;
        throw new Error('unavailable');
      }
      return [IN_APP_CHANNEL];
    };
  };

  it('is not sent again when it was delivered after a record of the batch that failed', async () => {
    connect('ada-tab', `user:${ADA}`);
    connect('grace-tab', `user:${GRACE}`);
    const { handle } = setup({ channelsOf: adaDownOnce() });
    const failed = streamRecord('INSERT', mentionItem(ADA));
    const delivered = streamRecord('INSERT', mentionItem(GRACE));
    await handle({ Records: [failed, delivered] });

    // The stream is read again from the record that failed.
    const answer = await handle({ Records: [failed, delivered] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab')).toHaveLength(1);
    expect(framesTo('grace-tab')).toHaveLength(1);
  });

  it('is sent again only on the channel that failed', async () => {
    connect('ada-tab', `user:${ADA}`);
    let pushAttempts = 0;
    const { handle } = setup({
      channelsOf: async () => [IN_APP_CHANNEL, 'push'],
      senders: {
        [IN_APP_CHANNEL]: ({ userId, record }) =>
          sendToPersonalChannel(userId, { action: 'notification', notification: record }),
        push: async () => {
          pushAttempts += 1;
          if (pushAttempts === 1) throw new Error('unavailable');
        },
      },
    });
    const record = streamRecord('INSERT', mentionItem(ADA));
    await handle({ Records: [record] });

    const answer = await handle({ Records: [record] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab')).toHaveLength(1);
    expect(pushAttempts).toBe(2);
  });

  it('records no channel this function does not deliver', async () => {
    connect('ada-tab', `user:${ADA}`);
    const item = mentionItem(ADA);
    const { handle } = setup({ channelsOf: async () => [IN_APP_CHANNEL, 'later'] });

    const answer = await handle({ Records: [streamRecord('INSERT', item)] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab')).toHaveLength(1);
    expect(Object.keys(stored.get(keyOf(item)).delivery)).toEqual([IN_APP_CHANNEL]);
  });

  it('is sent again on a channel whose last outcome is not sent', async () => {
    connect('ada-tab', `user:${ADA}`);
    const failed = { status: 'failed', updatedAt: NOW - 500 };
    const { handle } = setup();

    await handle({
      Records: [
        streamRecord('INSERT', mentionItem(ADA, { delivery: { [IN_APP_CHANNEL]: failed } })),
      ],
    });

    expect(framesTo('ada-tab')).toHaveLength(1);
  });

  it('delivers a newer reply that replaced the record while the earlier one was being sent', async () => {
    connect('ada-tab', `user:${ADA}`);
    const newer = replyItem(ADA, { createdAt: NOW - 500, occurrenceId: 'm-3' });
    let newerRecord;
    const { handle } = setup({
      senders: {
        [IN_APP_CHANNEL]: async ({ userId, record }) => {
          if (!newerRecord) newerRecord = streamRecord('MODIFY', newer);
          await sendToPersonalChannel(userId, { action: 'notification', notification: record });
        },
      },
    });
    await handle({ Records: [streamRecord('INSERT', replyItem(ADA))] });

    const answer = await handle({ Records: [newerRecord] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab').map((frame) => frame.notification.occurrenceId)).toEqual([
      'm-2',
      'm-3',
    ]);
  });

  // The role of the function may write these attributes and no other
  // (terraform/modules/api/lambda/notification-delivery.tf): a write that names
  // another one is denied, and the notification would be sent again.
  it('names only the attributes its role may write when it records a delivery', async () => {
    const { handle } = setup();

    await handle({ Records: [streamRecord('INSERT', replyItem(ADA))] });

    const [{ args }] = ddbMock.commandCalls(UpdateCommand);
    const { Key, ExpressionAttributeNames } = args[0].input;
    expect(Object.keys(Key).toSorted()).toEqual(['notificationId', 'recipientKey']);
    expect(ExpressionAttributeNames).toEqual({
      '#expiresAt': 'expiresAt',
      '#delivery': 'delivery',
      '#channel': IN_APP_CHANNEL,
      '#occurrenceId': 'occurrenceId',
    });
  });

  it('counts as delivered when the delivery cannot be recorded, and logs no text', async () => {
    connect('ada-tab', `user:${ADA}`);
    ddbMock.on(UpdateCommand).rejects(new Error(`cannot write ${SECRET_TEXT}`));
    const { handle, logger } = setup();
    const record = streamRecord('INSERT', mentionItem(ADA));

    const answer = await handle({ Records: [record] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(framesTo('ada-tab')).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith('Notification delivery not recorded', {
      event: 'NotificationDeliveryNotRecorded',
      sequenceNumber: record.dynamodb.SequenceNumber,
      channel: IN_APP_CHANNEL,
      errorName: 'NotificationStoreError',
      errorCode: 'NOTIFICATION_STORE_STORAGE_FAILURE',
      operation: 'recordDelivery',
      causeName: 'Error',
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(SECRET_TEXT);
  });
});

describe('a failure', () => {
  it('returns the record whose settings could not be read to the stream, and delivers the others', async () => {
    connect('grace-tab', `user:${GRACE}`);
    const failure = Object.assign(new Error(`cannot read ${SECRET_TEXT}`), {
      name: 'NotificationSettingsError',
      code: 'NOTIFICATION_SETTINGS_STORAGE_FAILURE',
      operation: 'getDeliveryChannels',
      cause: Object.assign(new Error(SECRET_TEXT), { name: 'ProvisionedThroughputExceeded' }),
    });
    const { handle, logger } = setup({
      channelsOf: async ({ userId }) => {
        if (userId === ADA) throw failure;
        return [IN_APP_CHANNEL];
      },
    });
    const failed = streamRecord('INSERT', mentionItem(ADA));

    const answer = await handle({
      Records: [failed, streamRecord('INSERT', mentionItem(GRACE))],
    });

    expect(answer).toEqual({
      batchItemFailures: [{ itemIdentifier: failed.dynamodb.SequenceNumber }],
    });
    expect(framesTo('grace-tab')).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith('Notification not delivered', {
      event: 'NotificationDeliveryFailed',
      sequenceNumber: failed.dynamodb.SequenceNumber,
      errorName: 'NotificationSettingsError',
      errorCode: 'NOTIFICATION_SETTINGS_STORAGE_FAILURE',
      operation: 'getDeliveryChannels',
      causeName: 'ProvisionedThroughputExceeded',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(SECRET_TEXT);
  });

  it('returns the record to the stream when the notification cannot be read, and sends nothing', async () => {
    connect('ada-tab', `user:${ADA}`);
    ddbMock.on(GetCommand).rejects(new Error(`cannot read ${SECRET_TEXT}`));
    const { handle, logger } = setup();
    const failed = streamRecord('INSERT', mentionItem(ADA));

    const answer = await handle({ Records: [failed] });

    expect(answer).toEqual({
      batchItemFailures: [{ itemIdentifier: failed.dynamodb.SequenceNumber }],
    });
    expect(apiMock.commandCalls(PostToConnectionCommand)).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Notification not delivered',
      expect.objectContaining({
        errorName: 'NotificationStoreError',
        errorCode: 'NOTIFICATION_STORE_STORAGE_FAILURE',
        operation: 'get',
      }),
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(SECRET_TEXT);
  });

  it('gives every channel of a notification its turn when one of them fails, and returns the record to the stream', async () => {
    let finished = false;
    const { handle } = setup({
      channelsOf: async () => ['failing', 'slow'],
      senders: {
        failing: async () => {
          throw new Error('unavailable');
        },
        slow: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          finished = true;
        },
      },
    });
    const failed = streamRecord('INSERT', mentionItem(ADA));

    const answer = await handle({ Records: [failed] });

    expect(finished).toBe(true);
    expect(answer).toEqual({
      batchItemFailures: [{ itemIdentifier: failed.dynamodb.SequenceNumber }],
    });
  });

  it('returns the record to the stream when the connections cannot be read', async () => {
    ddbMock.on(QueryCommand).rejects(new Error('unavailable'));
    const { handle } = setup();
    const failed = streamRecord('INSERT', mentionItem(ADA));

    const answer = await handle({ Records: [failed] });

    expect(answer).toEqual({
      batchItemFailures: [{ itemIdentifier: failed.dynamodb.SequenceNumber }],
    });
  });

  it('answers a batch without records with no failure', async () => {
    const { handle } = setup();
    expect(await handle({})).toEqual({ batchItemFailures: [] });
  });
});
