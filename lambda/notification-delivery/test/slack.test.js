import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PutCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import { createNotificationStore } from '../../shared/notification-store.js';
import { createNotificationIngest } from '../../shared/notification-ingest.js';
import { buildNotificationMessages } from '../../shared/notification-message.js';
import { notificationTypes } from '../../shared/notification-registry.js';
import {
  personalRecipientKey,
  spaceRecipientKey,
  deriveNotificationId,
} from '../../shared/notification-store-record.js';
import { createSlackStore } from '../../shared/slack/store.js';
import { createSlackClient, changed } from '../../shared/slack/client.js';
import { createSlackMessages } from '../../shared/slack/messages.js';
import { gateSourceEventId } from '../../shared/gate-source-event.js';
import { createSlackSender } from '../slack.js';
import { createSlackSettler } from '../slack-settled.js';
import { createNotificationDeliveryHandler } from '../index.js';
import {
  cleanup,
  createNotificationTable,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';

const NOW = 1_800_000_000_000;
const clock = () => NOW;
let tableName, settingsTableName, world;
beforeAll(async () => {
  requireDynamoDbLocal();
  [tableName, settingsTableName] = await Promise.all([
    createNotificationTable(),
    createNotificationSettingsTable(),
  ]);
});
afterAll(cleanup);
const put = (Item) => ddb.send(new PutCommand({ TableName: settingsTableName, Item }));
beforeEach(async () => {
  const userId = randomUUID(),
    projectId = randomUUID();
  const slack = {
    state: 'configured',
    revision: 2,
    app: { clientId: '123.456', secretVersion: 'app' },
    connection: {
      secretVersion: 'token',
      appId: 'A123',
      botUserId: 'U123',
      workspace: { id: 'T123', name: 'Team' },
    },
  };
  const account = { userId: 'U456', workspaceId: 'T123', appId: 'A123' };
  const platform = {
    pk: 'platform',
    sk: 'settings',
    recordVersion: 1,
    channels: { slack },
  };
  const user = {
    pk: `user#${userId}`,
    sk: 'settings',
    recordVersion: 1,
    slackAccount: account,
  };
  const space = {
    pk: `space#${projectId}`,
    sk: 'settings',
    recordVersion: 1,
    'channel#slack': 'C123',
    types: {
      'gate.pending': { enabled: true, channels: ['slack'] },
      'question.pending': { enabled: true, channels: ['slack'] },
      'space.member.added': { enabled: true, channels: ['slack'] },
    },
  };
  await Promise.all([put(platform), put(user), put(space)]);
  const settings = createNotificationSettings({
    ddb,
    tableName: settingsTableName,
    clock,
  });
  const notifications = createNotificationStore({ ddb, tableName, clock });
  const memberships = {
    get: vi.fn(async () => ({ membershipRole: 'member' })),
    membersAmong: vi.fn(async (_id, ids) => ids),
  };
  const secrets = new Map([
    ['app', { clientId: '123.456', clientSecret: 'private-app-secret' }],
    ['token', { accessToken: 'private-access-token' }],
  ]);
  const store = createSlackStore({
    ddb,
    tableName: settingsTableName,
    appSecretId: 'app',
    tokenSecretId: 'token',
    clock,
    secrets: {
      send: async ({ input }) => {
        if (input.SecretString) {
          secrets.set(input.ClientRequestToken, JSON.parse(input.SecretString));
          return {};
        }
        return { SecretString: JSON.stringify(secrets.get(input.VersionId)) };
      },
    },
  });
  const fetchImpl = vi.fn(
    async () =>
      new Response(JSON.stringify({ ok: true, channel: 'C123', ts: '1.2' }), {
        status: 200,
      }),
  );
  const logger = { warn: vi.fn(), error: vi.fn() };
  const pause = vi.fn(async () => {});
  const messages = createSlackMessages({ ddb, tableName: settingsTableName, clock });
  const slackDeps = {
    store,
    client: createSlackClient({ fetchImpl }),
    notifications,
    messages,
    platformUrl: 'https://platform.example.com',
    logger,
    clock,
    pause,
  };
  const sender = createSlackSender({
    ...slackDeps,
    ddb,
    settingsTableName,
    settings,
    memberships,
  });
  const settle = createSlackSettler(slackDeps);
  const deliver = createNotificationDeliveryHandler({
    channelsOf: settings.getDeliveryChannels,
    spaceChannelsOf: async (input) =>
      (await settings.getSpaceDeliveryDestinations(input)).map(({ channel }) => channel),
    storedOf: notifications.getNotification,
    senders: { slack: sender },
    logger,
    clock,
  });
  const ingest = createNotificationIngest({
    ddb,
    storeTableName: tableName,
    settingsTableName,
    memberships,
    clock,
  });
  const record = async (
    eventType = 'discussion.mention',
    shared = false,
    sourceEventId = randomUUID(),
    recipientId = userId,
  ) => {
    const content = {
      eventType,
      projectId,
      intentId: 'intent1',
      sourceEventId,
      target: { humanTaskId: 'gate1', discussionId: 'thread1' },
      display: {
        authorName: 'Ada',
        memberName: 'Bob',
        intentTitle: 'Project',
        excerpt: '<!channel> do not ping <@U123>',
      },
      ...(eventType === 'discussion.reply' ? { occurredAt: NOW, occurrenceId: 'reply1' } : {}),
    };
    const request = shared
      ? { ...content, audience: 'space' }
      : { ...content, recipients: [recipientId] };
    const [message] = buildNotificationMessages(request, {
      types: notificationTypes,
    });
    await ingest.ingest(message, { publishedAt: NOW });
    const recipientKey = shared ? spaceRecipientKey(projectId) : personalRecipientKey(recipientId);
    return notifications.getNotification({
      recipientKey,
      notificationId: deriveNotificationId({ recipientKey, sourceEventId }),
    });
  };
  const dispatch = (item) =>
    deliver({
      Records: [
        {
          eventName: 'INSERT',
          dynamodb: { SequenceNumber: '1', NewImage: marshall(item) },
        },
      ],
    });
  world = {
    userId,
    projectId,
    slack,
    platform,
    user,
    space,
    settings,
    notifications,
    memberships,
    secrets,
    store,
    fetchImpl,
    logger,
    sender,
    messages,
    settle,
    record,
    dispatch,
    pause,
    ingest,
  };
});
const posted = () =>
  world.fetchImpl.mock.calls.map(([, request]) => new URLSearchParams(request.body));
const dispatchWithPush = (items, push) =>
  createNotificationDeliveryHandler({
    channelsOf: async () => ['web-push', 'slack'],
    storedOf: world.notifications.getNotification,
    senders: { 'web-push': push, slack: world.sender },
    recordSent: ({ record, channel }) =>
      world.notifications.recordNotificationDelivery({
        recipientKey: record.recipientKey,
        notificationId: record.notificationId,
        channel,
        outcome: { status: 'sent' },
        expectedOccurrence: record,
      }),
    logger: world.logger,
    clock,
  })({
    Records: items.map((item, i) => ({
      eventName: 'INSERT',
      dynamodb: { SequenceNumber: String(i + 1), NewImage: marshall(item) },
    })),
  });

describe('Slack delivery through the notification pipeline', () => {
  it.each(['discussion.mention', 'discussion.reply', 'gate.question', 'gate.approval'])(
    'sends %s to the verified user, without mentions or unfurls, once',
    async (type) => {
      const item = await world.record(type);
      expect(await world.dispatch(item)).toEqual({ batchItemFailures: [] });
      await world.dispatch(item);
      expect(posted()).toHaveLength(1);
      const message = posted()[0];
      expect(message.get('channel')).toBe('U456');
      expect(message.get('parse')).toBe('none');
      expect(message.get('mrkdwn')).toBe('false');
      expect(message.get('unfurl_links')).toBe('false');
      expect(JSON.parse(message.get('blocks'))).toContainEqual({
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [{ type: 'text', text: '<!channel> do not ping <@U123>' }],
          },
        ],
      });
      expect(message.get('text')).toContain('https://platform.example.com/space/');
      expect((await world.notifications.getNotification(item)).delivery.slack.status).toBe('sent');
    },
  );

  it.each(['gate.pending', 'question.pending', 'space.member.added'])(
    'sends one %s post to the space, independently of personal preferences',
    async (type) => {
      await put({
        ...world.user,
        types: {
          'gate.question': { enabled: false },
          'gate.approval': { enabled: false },
        },
      });
      const item = await world.record(type, true, 'shared-event');
      const again = await world.record(type, true, 'shared-event');
      expect(item.notificationId).toBe(again.notificationId);
      await Promise.all([world.dispatch(item), world.dispatch(again)]);
      expect(posted()).toHaveLength(1);
      expect(posted()[0].get('channel')).toBe('C123');
    },
  );

  it.each(['unlinked', 'other-workspace', 'other-app', 'opt-out', 'removed', 'disconnected'])(
    'does not send a queued personal notification after %s',
    async (reason) => {
      const item = await world.record();
      if (reason === 'unlinked') {
        const { slackAccount: _account, ...unlinked } = world.user;
        await put(unlinked);
      }
      if (reason === 'other-workspace')
        await put({
          ...world.user,
          slackAccount: { ...world.user.slackAccount, workspaceId: 'T999' },
        });
      if (reason === 'other-app')
        await put({
          ...world.user,
          slackAccount: { ...world.user.slackAccount, appId: 'A999' },
        });
      if (reason === 'opt-out')
        await world.settings.putUserSettings(world.userId, {
          types: {
            'discussion.mention': { enabled: true, channels: ['in-app'] },
          },
        });
      if (reason === 'removed') world.memberships.get.mockResolvedValue(null);
      if (reason === 'disconnected')
        await put({
          ...world.platform,
          channels: { slack: { ...world.slack, state: 'not_configured' } },
        });
      await world.dispatch(item);
      expect(posted()).toHaveLength(0);
    },
  );

  it.each([
    ['member', true, ['Reply', 'Open in AI-DLC']],
    ['viewer', true, ['Open in AI-DLC']],
    ['member', false, undefined],
  ])(
    'gives a %s the buttons they can use (signing secret stored: %s)',
    async (membershipRole, hasSigningSecret, labels) => {
      world.memberships.get.mockResolvedValue({ membershipRole });
      const slack = { ...world.slack, app: { ...world.slack.app, hasSigningSecret } };
      await put({ ...world.platform, channels: { slack } });
      await world.dispatch(await world.record('discussion.reply'));
      const buttons = JSON.parse(posted()[0].get('blocks')).find(({ type }) => type === 'actions');
      expect(buttons?.elements.map(({ text }) => text.text)).toEqual(labels);
    },
  );

  it('does not create space records when the space has not opted in', async () => {
    await put({ ...world.space, types: {} });
    expect(await world.record('gate.pending', true)).toBeNull();
  });

  it('does not send after the space is deleted or opts out', async () => {
    const item = await world.record('gate.pending', true);
    await ddb.send(
      new DeleteCommand({
        TableName: settingsTableName,
        Key: { pk: world.space.pk, sk: 'settings' },
      }),
    );
    await world.dispatch(item);
    expect(posted()).toHaveLength(0);
  });

  it('uses the new destination saved before delivery', async () => {
    const item = await world.record('question.pending', true);
    await put({ ...world.space, 'channel#slack': 'G999' });
    await world.dispatch(item);
    expect(posted()[0].get('channel')).toBe('G999');
  });

  it('does not restore a redacted excerpt from a stream image', async () => {
    const item = await world.record();
    await world.notifications.replaceNotificationDisplay({
      recipientKey: item.recipientKey,
      sourceEventId: item.sourceEventId,
      display: { authorName: 'Ada' },
    });
    await world.dispatch(item);
    expect(posted()[0].get('text')).not.toContain('do not ping');
  });

  it('uses a redaction committed between loading the record and reserving the post', async () => {
    const item = await world.record();
    const claim = world.notifications.claimNotificationDelivery;
    vi.spyOn(world.notifications, 'claimNotificationDelivery').mockImplementationOnce(
      async (delivery) => {
        const record = delivery.expectedOccurrence;
        await world.notifications.replaceNotificationDisplay({
          recipientKey: record.recipientKey,
          sourceEventId: record.sourceEventId,
          display: { authorName: 'Ada' },
        });
        return claim(delivery);
      },
    );
    await world.dispatch(item);
    expect(posted()[0].get('text')).not.toContain('do not ping');
  });

  it('does not post with a token read just before the installation changed', async () => {
    const item = await world.record();
    vi.spyOn(world.store, 'readSecret').mockImplementationOnce(async () => {
      await put({
        ...world.platform,
        channels: { slack: { ...world.slack, revision: world.slack.revision + 1 } },
      });
      return { accessToken: 'previous-installation-token' };
    });
    await world.dispatch(item);
    expect(posted()).toHaveLength(0);
    expect((await world.notifications.getNotification(item)).delivery).toEqual({});
  });

  it('waits for Retry-After on a definite refusal, then records success', async () => {
    world.fetchImpl.mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'retry-after': '1' } }),
    );
    const item = await world.record();
    await world.dispatch(item);
    expect(world.pause).toHaveBeenCalledWith(1000);
    expect(posted()).toHaveLength(2);
    expect((await world.notifications.getNotification(item)).delivery.slack.status).toBe('sent');
  });

  it('spaces out a burst of posts to the same conversation', async () => {
    const timeline = [];
    world.fetchImpl.mockImplementation(async () => {
      timeline.push('post');
      return new Response(JSON.stringify({ ok: true, channel: 'C123', ts: '1.2' }));
    });
    world.pause.mockImplementation(async (ms) => timeline.push(`wait:${ms}`));
    const items = await Promise.all(
      ['gate.pending', 'question.pending', 'space.member.added'].map((type) =>
        world.record(type, true),
      ),
    );
    await Promise.all(items.map(world.dispatch));
    expect(timeline).toEqual(['post', 'wait:1000', 'post', 'wait:1000', 'post', 'wait:1000']);
  });

  it('rechecks personal preferences after waiting for another post', async () => {
    let release;
    const waiting = new Promise((resolve) => (release = resolve));
    world.pause.mockImplementationOnce(() => waiting);
    const first = world.dispatch(await world.record());
    await vi.waitFor(() => expect(posted()).toHaveLength(1));
    const second = world.dispatch(await world.record('gate.question'));
    await world.settings.putUserSettings(world.userId, {
      types: { 'gate.question': { enabled: false } },
    });
    release();
    await Promise.all([first, second]);
    expect(posted()).toHaveLength(1);
  });

  it('finishes a delivery without waiting for its cooldown', async () => {
    let release;
    const cooldown = new Promise((resolve) => (release = resolve));
    world.pause.mockImplementationOnce(() => cooldown);
    try {
      expect(await world.dispatch(await world.record())).toEqual({ batchItemFailures: [] });
      expect(posted()).toHaveLength(1);
    } finally {
      release();
    }
  });

  it.each(['timeout', 'long-rate-limit', 'missing-channel', 'revoked'])(
    'does not replay an unsuccessful %s attempt or log message content',
    async (reason) => {
      if (reason === 'timeout')
        world.fetchImpl.mockRejectedValue(new Error('private-access-token'));
      if (reason === 'long-rate-limit')
        world.fetchImpl.mockResolvedValue(
          new Response('', { status: 429, headers: { 'retry-after': '30' } }),
        );
      if (reason === 'missing-channel')
        world.fetchImpl.mockResolvedValue(
          new Response(JSON.stringify({ ok: false, error: 'not_in_channel' })),
        );
      if (reason === 'revoked')
        world.fetchImpl.mockResolvedValue(
          new Response(JSON.stringify({ ok: false, error: 'token_revoked' })),
        );
      const item = await world.record();
      await world.dispatch(item);
      await world.dispatch(item);
      expect(posted()).toHaveLength(1);
      expect((await world.notifications.getNotification(item)).delivery.slack.status).toBe(
        'failed',
      );
      expect(JSON.stringify(world.logger.warn.mock.calls)).not.toMatch(
        /private-access|do not ping/,
      );
      expect((await world.store.read()).state).toBe(reason === 'revoked' ? 'error' : 'configured');
    },
  );

  it('refreshes an expiring bot token before sending using the same connection state as admin', async () => {
    world.secrets.set('token', {
      accessToken: 'expired',
      refreshToken: 'refresh',
      expiresAt: NOW,
    });
    world.fetchImpl.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          token_type: 'bot',
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 43200,
          scope: 'chat:write',
        }),
      ),
    );
    await world.dispatch(await world.record());
    expect(world.fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://slack.com/api/oauth.v2.access',
      'https://slack.com/api/chat.postMessage',
    ]);
    expect(world.fetchImpl.mock.calls[1][1].headers.Authorization).toBe('Bearer new-access');
    expect((await world.store.read()).connection.secretVersion).not.toBe('token');
  });

  it('marks the connection as needing reconnection when an expired token cannot be refreshed', async () => {
    world.secrets.set('token', { accessToken: 'expired', expiresAt: NOW });
    await world.dispatch(await world.record());
    expect(posted()).toHaveLength(0);
    expect(await world.store.read()).toMatchObject({
      state: 'error',
      issue: { code: 'SLACK_RECONNECT_REQUIRED' },
    });
  });

  it('shares a rotating-token refresh across destinations without replaying browser push', async () => {
    const otherUser = randomUUID();
    await put({
      ...world.user,
      pk: `user#${otherUser}`,
      slackAccount: { ...world.user.slackAccount, userId: 'U789' },
    });
    world.secrets.set('token', { accessToken: 'expired', refreshToken: 'refresh', expiresAt: NOW });
    world.fetchImpl.mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            url.endsWith('oauth.v2.access')
              ? {
                  ok: true,
                  token_type: 'bot',
                  access_token: 'new-access',
                  refresh_token: 'new-refresh',
                  expires_in: 43200,
                  scope: 'chat:write',
                }
              : { ok: true, channel: 'D123', ts: '1.2' },
          ),
        ),
    );
    const push = vi.fn();
    const items = await Promise.all([
      world.record(),
      world.record('discussion.mention', false, randomUUID(), otherUser),
    ]);
    expect(await dispatchWithPush(items, push)).toEqual({ batchItemFailures: [] });
    expect(push).toHaveBeenCalledTimes(2);
    // The browser push entry sits next to the Slack claim on the stored record.
    const stored = await world.notifications.getNotification(items[0]);
    expect(stored.delivery).toMatchObject({
      'web-push': { status: 'sent' },
      slack: { status: 'sent' },
    });
    expect(world.logger.warn).not.toHaveBeenCalledWith(
      'Notification delivery not recorded',
      expect.anything(),
    );
    expect(
      world.fetchImpl.mock.calls.filter(([url]) => url.endsWith('oauth.v2.access')),
    ).toHaveLength(1);
    expect(
      world.fetchImpl.mock.calls.filter(([url]) => url.endsWith('chat.postMessage')),
    ).toHaveLength(2);
  });

  it('waits for another worker to refresh without failing the record on its other channels', async () => {
    world.secrets.set('token', { accessToken: 'expired', refreshToken: 'refresh', expiresAt: NOW });
    vi.spyOn(world.store, 'save').mockRejectedValueOnce(changed());
    world.pause.mockImplementationOnce(async () => {
      world.secrets.set('token', { accessToken: 'refreshed-elsewhere' });
    });
    const push = vi.fn();
    expect(await dispatchWithPush([await world.record()], push)).toEqual({
      batchItemFailures: [],
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(posted()).toHaveLength(1);
    expect(world.fetchImpl.mock.calls[0][1].headers.Authorization).toBe(
      'Bearer refreshed-elsewhere',
    );
  });

  it('gives up a busy refresh without replaying browser push or logging an error', async () => {
    world.secrets.set('token', { accessToken: 'expired', refreshToken: 'refresh', expiresAt: NOW });
    vi.spyOn(world.store, 'save').mockRejectedValue(changed());
    const push = vi.fn();
    expect(await dispatchWithPush([await world.record()], push)).toEqual({
      batchItemFailures: [],
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(posted()).toHaveLength(0);
    expect(world.logger.error).not.toHaveBeenCalled();
    expect(world.logger.warn).toHaveBeenCalledWith(
      'Slack connection could not deliver a notification',
      expect.objectContaining({ code: 'SLACK_SETTINGS_CHANGED' }),
    );
  });

  it('fences outcomes and claims against a newer reply occurrence', async () => {
    const first = await world.record('discussion.reply');
    const delivery = { ...first, channel: 'slack', expectedOccurrence: first };
    expect(await world.notifications.claimNotificationDelivery(delivery)).not.toBeNull();
    const second = await world.notifications.putLatestNotification({
      recipientKey: first.recipientKey,
      sourceEventId: first.sourceEventId,
      eventType: first.eventType,
      projectId: first.projectId,
      intentId: first.intentId,
      target: first.target,
      occurredAt: NOW + 1,
      occurrenceId: 'reply2',
    });
    expect(
      await world.notifications.recordNotificationDelivery({
        ...delivery,
        outcome: { status: 'sent' },
      }),
    ).toBeNull();
    expect(await world.notifications.claimNotificationDelivery(delivery)).toBeNull();
    const current = await world.notifications.getNotification(first);
    expect(current.occurrenceId).toBe('reply2');
    expect(
      await world.notifications.claimNotificationDelivery({
        ...delivery,
        expectedOccurrence: current,
      }),
    ).not.toBeNull();
    expect(second).toBeTruthy();
  });
});

// Answers as Slack does: every message has a time of its own, and a message in
// a thread names it.
const answerLikeSlack = () => {
  let time = 0;
  world.fetchImpl.mockImplementation(async (_url, { body }) => {
    const fields = new URLSearchParams(body);
    time += 1;
    const threadTs = fields.get('thread_ts');
    return new Response(
      JSON.stringify({
        ok: true,
        channel: 'D1',
        ts: `${time}.1`,
        message: threadTs ? { thread_ts: threadTs } : {},
      }),
    );
  });
};
const calls = (method) =>
  world.fetchImpl.mock.calls
    .filter(([url]) => url.endsWith(method))
    .map(([, { body }]) => new URLSearchParams(body));

describe('the Slack thread of a discussion', () => {
  beforeEach(answerLikeSlack);

  it('groups what one person gets about a discussion below the first message', async () => {
    for (const type of ['discussion.mention', 'discussion.reply', 'discussion.mention'])
      await world.dispatch(await world.record(type));
    expect(posted().map((message) => [message.get('channel'), message.get('thread_ts')])).toEqual([
      ['U456', null],
      ['D1', '1.1'],
      ['D1', '1.1'],
    ]);
    // A typed reply finds the discussion by the thread.
    expect(
      await world.messages.discussionOfThread({ channelId: 'D1', messageTs: '1.1' }),
    ).toMatchObject({
      userId: world.userId,
      projectId: world.projectId,
      intentId: 'intent1',
      discussionId: 'thread1',
    });
  });

  it('starts again for another Slack account, and when the first message is gone', async () => {
    await world.dispatch(await world.record());
    await put({ ...world.user, slackAccount: { ...world.user.slackAccount, userId: 'U789' } });
    await world.dispatch(await world.record());
    expect(posted()[1].get('thread_ts')).toBeNull();
    // Slack posts a reply to a message that is gone as a new message.
    world.fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, channel: 'D1', ts: '9.1', message: {} })),
    );
    await world.dispatch(await world.record());
    await world.dispatch(await world.record());
    expect(posted()[3].get('thread_ts')).toBe('9.1');
  });

  it('does not count a sent message as failed when its thread cannot be stored', async () => {
    vi.spyOn(world.messages, 'saveThread').mockRejectedValue(new Error('private'));
    const item = await world.record();
    expect(await world.dispatch(item)).toEqual({ batchItemFailures: [] });
    expect((await world.notifications.getNotification(item)).delivery.slack.status).toBe('sent');
    expect(world.logger.warn).toHaveBeenCalledWith(
      'Slack message not remembered',
      expect.objectContaining({ event: 'NotificationSlackNotRemembered' }),
    );
  });
});

describe('a gate that ended', () => {
  const settled = (executionId, fields = {}) => ({
    executionId,
    humanTaskId: 'gate1',
    outcome: 'answered',
    by: 'Grace <!here>',
    ...fields,
  });
  const gateRecord = (executionId, type = 'gate.question', shared = false) =>
    world.record(type, shared, gateSourceEventId(executionId, 'gate1'));
  beforeEach(answerLikeSlack);

  it('changes the personal and the shared message, and leaves nothing to act on', async () => {
    const executionId = randomUUID();
    await world.dispatch(await gateRecord(executionId));
    await world.dispatch(await gateRecord(executionId, 'question.pending', true));
    await world.settle(settled(executionId));
    const updates = calls('chat.update');
    expect(updates.map((update) => update.get('ts')).toSorted()).toEqual(['1.1', '2.1']);
    for (const update of updates) {
      expect(update.get('blocks')).toContain('Answered by Grace <!here>');
      expect(update.get('blocks')).toContain('Open in AI-DLC');
      expect(update.get('blocks')).not.toContain('Waiting for');
    }
  });

  it('sends nothing for a gate that ended before its message was sent', async () => {
    const executionId = randomUUID();
    const item = await gateRecord(executionId);
    await world.settle(settled(executionId));
    await world.dispatch(item);
    expect(posted()).toHaveLength(0);
  });

  it('changes a message that was on its way when the gate ended', async () => {
    const executionId = randomUUID();
    const item = await gateRecord(executionId);
    const save = world.messages.saveGateMessage;
    vi.spyOn(world.messages, 'saveGateMessage').mockImplementationOnce(async (...args) => {
      await world.settle(settled(executionId, { outcome: 'superseded' }));
      return save(...args);
    });
    await world.dispatch(item);
    const [update, ...others] = calls('chat.update');
    expect(others).toEqual([]);
    expect(update.get('blocks')).toContain('No longer needed');
  });

  it('keeps the text of a removed member out, and other installations alone', async () => {
    const executionId = randomUUID();
    const item = await gateRecord(executionId);
    await world.dispatch(item);
    vi.spyOn(world.notifications, 'getNotification').mockResolvedValue(null);
    await world.settle(settled(executionId));
    expect(calls('chat.update')[0].get('blocks')).not.toContain('do not ping');

    const connection = { ...world.slack.connection, appId: 'A999' };
    await put({ ...world.platform, channels: { slack: { ...world.slack, connection } } });
    await world.settle(settled(executionId));
    expect(calls('chat.update')).toHaveLength(1);
  });

  it('changes the other messages when Slack refuses one, and logs no text', async () => {
    const executionId = randomUUID();
    await world.dispatch(await gateRecord(executionId));
    await world.dispatch(await gateRecord(executionId, 'question.pending', true));
    world.fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'message_not_found' })),
    );
    await world.settle(settled(executionId));
    expect(calls('chat.update')).toHaveLength(2);
    expect(JSON.stringify(world.logger.warn.mock.calls)).not.toMatch(/Grace|do not ping/);
  });
});
