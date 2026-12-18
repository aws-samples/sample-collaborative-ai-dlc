import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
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
import { createTeamsStore } from '../../shared/teams/store.js';
import { createTeamsClient } from '../../shared/teams/client.js';
import { createTeamsSender, TEAMS_SEND_SPACING_MS } from '../teams.js';
import { createNotificationDeliveryHandler } from '../index.js';
import {
  cleanup,
  createNotificationTable,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';

const NOW = 1_800_000_000_000;
const TENANT = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';
const CHANNEL = '19:abc123@thread.tacv2';
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;
const CONNECTOR_URL = 'https://smba.trafficmanager.net/teams/v3/conversations';
const EXCERPT = '**approve** <at>Ada</at> [here](https://other.test) https://other.test';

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

const tokenReply = (accessToken = 'private-bot-token') =>
  new Response(
    JSON.stringify({ token_type: 'Bearer', access_token: accessToken, expires_in: 3599 }),
  );
const connectorReply = (status = 201, headers = {}) =>
  new Response(JSON.stringify({ id: 'private-provider-answer' }), { status, headers });
// A refusal of the Bot Connector, with the error code and text of Microsoft.
const connectorRefusal = (status, code) =>
  new Response(JSON.stringify({ error: { code, message: 'private-provider-answer' } }), { status });

beforeEach(async () => {
  let now = NOW;
  const clock = () => now;
  const projectId = randomUUID();
  const userId = randomUUID();
  const teams = {
    state: 'configured',
    revision: 2,
    app: { tenantId: TENANT, clientId: CLIENT, secretVersion: 'v1' },
  };
  const platform = { pk: 'platform', sk: 'settings', recordVersion: 1, channels: { teams } };
  // A space that only chose Teams: no Slack destination and no Slack choice.
  const space = {
    pk: `space#${projectId}`,
    sk: 'settings',
    recordVersion: 1,
    'channel#teams': CHANNEL,
    types: {
      'gate.pending': { enabled: true, channels: ['teams'] },
      'question.pending': { enabled: true, channels: ['teams'] },
      'space.member.added': { enabled: true, channels: ['teams'] },
    },
  };
  await Promise.all([put(platform), put(space)]);
  const settings = createNotificationSettings({ ddb, tableName: settingsTableName, clock });
  const notifications = createNotificationStore({ ddb, tableName, clock });
  const secrets = new Map([
    ['v1', { clientSecret: 'private-client-secret' }],
    ['v2', { clientSecret: 'private-new-secret' }],
  ]);
  const secretsSend = vi.fn(async ({ input }) => ({
    SecretString: JSON.stringify(secrets.get(input.VersionId)),
  }));
  const store = createTeamsStore({
    ddb,
    tableName: settingsTableName,
    appSecretId: 'teams-app',
    clock,
    secrets: { send: (command) => secretsSend(command) },
  });
  const connector = vi.fn(async () => connectorReply());
  const fetchImpl = vi.fn(async (url, request) =>
    url === TOKEN_URL ? tokenReply() : connector(url, request),
  );
  const logger = { warn: vi.fn(), error: vi.fn() };
  const pause = vi.fn(async () => {});
  const memberships = { membersAmong: vi.fn(async (_id, ids) => ids) };
  const senderOptions = {
    settings,
    store,
    client: createTeamsClient({ fetchImpl, clock }),
    notifications,
    platformUrl: 'https://platform.example.com',
    logger,
    clock,
    pause,
  };
  const sender = createTeamsSender(senderOptions);
  const handlerWith = (channelsOf) =>
    createNotificationDeliveryHandler({
      channelsOf,
      spaceChannelsOf: async (input) =>
        (await settings.getSpaceDeliveryDestinations(input)).map(({ channel }) => channel),
      storedOf: notifications.getNotification,
      senders: { teams: sender },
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
  const record = async ({ eventType = 'gate.pending', personal = false } = {}) => {
    const sourceEventId = randomUUID();
    const content = {
      eventType,
      projectId,
      intentId: 'intent1',
      sourceEventId,
      target: { humanTaskId: 'gate1', discussionId: 'thread1' },
      display: { authorName: 'Ada', intentTitle: 'Project', excerpt: EXCERPT },
    };
    const request = personal
      ? { ...content, recipients: [userId] }
      : { ...content, audience: 'space' };
    const [message] = buildNotificationMessages(request, { types: notificationTypes });
    await ingest.ingest(message, { publishedAt: now });
    const recipientKey = personal ? personalRecipientKey(userId) : spaceRecipientKey(projectId);
    return notifications.getNotification({
      recipientKey,
      notificationId: deriveNotificationId({ recipientKey, sourceEventId }),
    });
  };
  const dispatchWith = (handler, item) =>
    handler({
      Records: [
        { eventName: 'INSERT', dynamodb: { SequenceNumber: '1', NewImage: marshall(item) } },
      ],
    });
  const deliver = handlerWith(settings.getDeliveryChannels);
  world = {
    projectId,
    settings,
    teams,
    platform,
    space,
    secrets,
    secretsSend,
    store,
    notifications,
    fetchImpl,
    connector,
    logger,
    pause,
    sender,
    senderOptions,
    record,
    handlerWith,
    dispatch: (item) => dispatchWith(deliver, item),
    dispatchWith,
    advance: (ms) => (now += ms),
  };
});

const posts = () => world.connector.mock.calls.map(([, request]) => request);
const tokenRequests = () => world.fetchImpl.mock.calls.filter(([url]) => url === TOKEN_URL);
const deliveryOf = async (item) => (await world.notifications.getNotification(item)).delivery;
const putTeams = (teams) => put({ ...world.platform, channels: { teams } });

describe('Teams delivery to the channel of a space', () => {
  it('posts a notification of a space that only chose Teams once, to its channel in the tenant of the bot', async () => {
    const item = await world.record();
    expect(item).not.toBeNull();

    expect(await world.dispatch(item)).toEqual({ batchItemFailures: [] });

    expect(posts()).toHaveLength(1);
    expect(world.connector.mock.calls[0][0]).toBe(CONNECTOR_URL);
    const [request] = posts();
    expect(request.headers.Authorization).toBe('Bearer private-bot-token');
    const body = JSON.parse(request.body);
    expect(body).toMatchObject({
      isGroup: true,
      channelData: { channel: { id: CHANNEL }, tenant: { id: TENANT } },
      activity: { type: 'message' },
    });
    const card = body.activity.attachments[0].content;
    expect(card.actions[0].url).toMatch(
      new RegExp(`^https://platform\\.example\\.com/space/${world.projectId}/`),
    );
    expect((await deliveryOf(item)).teams.status).toBe('sent');
  });

  it('keeps Markdown, a mention and links of the excerpt as plain text in the card', async () => {
    await world.dispatch(await world.record());

    const card = JSON.parse(posts()[0].body).activity.attachments[0].content;
    expect(card.body[0].inlines).toEqual([{ type: 'TextRun', text: EXCERPT, isSubtle: true }]);
    expect(card.actions).toHaveLength(1);
  });

  it('does not post again when the same stream record is handled again', async () => {
    const item = await world.record();

    await world.dispatch(item);
    await world.dispatch(item);

    expect(posts()).toHaveLength(1);
  });

  it('never sends a personal notification to Teams, even when Teams is among its channels', async () => {
    const item = await world.record({ eventType: 'gate.approval', personal: true });
    const handler = world.handlerWith(async () => ['teams']);

    expect(await world.dispatchWith(handler, item)).toEqual({ batchItemFailures: [] });

    expect(world.fetchImpl).not.toHaveBeenCalled();
    expect(await deliveryOf(item)).toEqual({});
  });

  it.each([
    ['not configured', { revision: 0, state: 'not_configured' }],
    ['disconnected', { state: 'not_configured', revision: 3, app: { tenantId: TENANT } }],
    ['failing', { state: 'error', revision: 2, app: { tenantId: TENANT } }],
  ])('does not post while the bot is %s', async (_, teams) => {
    const item = await world.record();
    await putTeams(teams);

    await world.dispatch(item);

    expect(world.fetchImpl).not.toHaveBeenCalled();
    expect(await deliveryOf(item)).toEqual({});
  });

  it.each([
    ['set up again', (teams) => ({ ...teams, revision: teams.revision + 1 })],
    ['disconnected', (teams) => ({ ...teams, state: 'not_configured', revision: 3 })],
  ])('does not post when the bot is %s while its token is asked for', async (_, change) => {
    const item = await world.record();
    world.fetchImpl.mockImplementationOnce(async () => {
      await putTeams(change(world.teams));
      return tokenReply();
    });

    await world.dispatch(item);

    expect(posts()).toHaveLength(0);
    expect(await deliveryOf(item)).toEqual({});
  });

  it('keeps the connection and logs only a code when the app is not in the team of the channel', async () => {
    world.connector.mockResolvedValue(connectorReply(403));
    const item = await world.record();

    expect(await world.dispatch(item)).toEqual({ batchItemFailures: [] });
    await world.dispatch(item);

    expect(posts()).toHaveLength(1);
    expect((await deliveryOf(item)).teams.status).toBe('failed');
    expect(await world.store.read()).toEqual(world.teams);
    expect(world.logger.warn).toHaveBeenCalledWith('Teams notification was not confirmed', {
      event: 'NotificationTeamsFailed',
      destination: 'space',
      code: 'TEAMS_APP_NOT_IN_TEAM',
    });
  });

  it('logs a missing channel without changing the connection', async () => {
    world.connector.mockResolvedValue(connectorReply(404));

    await world.dispatch(await world.record());

    expect((await world.store.read()).state).toBe('configured');
    expect(world.logger.warn).toHaveBeenCalledWith('Teams notification was not confirmed', {
      event: 'NotificationTeamsFailed',
      destination: 'space',
      code: 'TEAMS_CHANNEL_NOT_FOUND',
    });
  });

  it('logs the code Microsoft gives for a refused post, without its text', async () => {
    world.connector.mockResolvedValue(connectorRefusal(403, 'BotDisabledByAdmin'));

    await world.dispatch(await world.record());

    expect(world.logger.warn).toHaveBeenCalledWith('Teams notification was not confirmed', {
      event: 'NotificationTeamsFailed',
      destination: 'space',
      code: 'TEAMS_APP_NOT_IN_TEAM',
      providerCode: 'BotDisabledByAdmin',
    });
  });

  it('marks the connection as failing when the tenant is in a government cloud', async () => {
    world.connector.mockResolvedValue(connectorRefusal(403, 'InvalidBotApiHost'));
    const item = await world.record();

    await world.dispatch(item);

    expect((await deliveryOf(item)).teams.status).toBe('failed');
    expect(await world.store.read()).toMatchObject({
      state: 'error',
      revision: world.teams.revision,
      issue: { code: 'TEAMS_CLOUD_NOT_SUPPORTED' },
    });
  });

  it('logs that the connection status could not be updated, and still records the attempt', async () => {
    world.connector.mockResolvedValue(connectorReply(401));
    vi.spyOn(world.store, 'save').mockRejectedValue(new Error('private-storage-error'));
    const item = await world.record();

    expect(await world.dispatch(item)).toEqual({ batchItemFailures: [] });

    expect((await deliveryOf(item)).teams.status).toBe('failed');
    expect(world.logger.warn).toHaveBeenCalledWith('Teams connection status could not be updated', {
      event: 'NotificationTeamsStatusFailed',
    });
    expect(JSON.stringify(world.logger.warn.mock.calls)).not.toContain('private-');
  });

  it.each([
    ['saved another channel', (space) => ({ ...space, 'channel#teams': '19:other@thread.tacv2' })],
    ['removed its channel', ({ 'channel#teams': _, ...space }) => space],
    [
      'stopped sending the kind to Teams',
      (space) => ({
        ...space,
        types: { ...space.types, 'gate.pending': { enabled: true, channels: [] } },
      }),
    ],
  ])('does not post when the space %s while the token is asked for', async (_, change) => {
    const item = await world.record();
    world.fetchImpl.mockImplementationOnce(async () => {
      await put(change(world.space));
      return tokenReply();
    });

    await world.dispatch(item);

    expect(posts()).toHaveLength(0);
    expect(await deliveryOf(item)).toEqual({});
  });

  it('throws before it claims the attempt when the platform URL is not valid', async () => {
    const sender = createTeamsSender({
      ...world.senderOptions,
      platformUrl: 'http://platform.example.com',
    });
    const item = await world.record();

    await expect(sender({ spaceId: world.projectId, record: item })).rejects.toThrow(TypeError);

    expect(posts()).toHaveLength(0);
    expect(await deliveryOf(item)).toEqual({});
  });

  it('marks the connection as failing when the Bot Connector refuses the bot', async () => {
    world.connector.mockResolvedValue(connectorReply(401));
    const item = await world.record();

    await world.dispatch(item);

    expect((await deliveryOf(item)).teams.status).toBe('failed');
    expect(await world.store.read()).toMatchObject({
      state: 'error',
      revision: world.teams.revision,
      issue: { code: 'TEAMS_BOT_UNAUTHORIZED' },
    });
  });

  it('asks for a new token after the Bot Connector refused the bot', async () => {
    world.connector.mockResolvedValueOnce(connectorReply(401));
    await world.dispatch(await world.record());
    await putTeams(world.teams);

    await world.dispatch(await world.record({ eventType: 'question.pending' }));

    expect(tokenRequests()).toHaveLength(2);
    expect(posts()).toHaveLength(2);
  });

  it('waits for a short Retry-After once, then records the post', async () => {
    world.connector.mockResolvedValueOnce(connectorReply(429, { 'retry-after': '1' }));
    const item = await world.record();

    await world.dispatch(item);

    expect(world.pause).toHaveBeenCalledWith(1000);
    expect(posts()).toHaveLength(2);
    expect((await deliveryOf(item)).teams.status).toBe('sent');
  });

  it('does not wait for a Retry-After beyond its budget', async () => {
    world.connector.mockResolvedValue(connectorReply(429, { 'retry-after': '30' }));
    const item = await world.record();

    await world.dispatch(item);
    world.advance(1000);
    await world.dispatch(item);

    expect(posts()).toHaveLength(1);
    expect(world.pause.mock.calls).toEqual([[TEAMS_SEND_SPACING_MS], [TEAMS_SEND_SPACING_MS]]);
    expect((await deliveryOf(item)).teams.status).toBe('failed');
  });

  it('gives up after a second rate limit', async () => {
    world.connector.mockResolvedValue(connectorReply(429, { 'retry-after': '1' }));
    const item = await world.record();

    await world.dispatch(item);
    await world.dispatch(item);

    expect(posts()).toHaveLength(2);
    expect((await deliveryOf(item)).teams.status).toBe('failed');
  });

  it.each([
    ['a lost answer', async () => Promise.reject(new Error('private-provider-answer'))],
    ['a gateway timeout', async () => connectorReply(504)],
  ])('does not post again after %s, which may have posted', async (_, answer) => {
    world.connector.mockImplementation(answer);
    const item = await world.record();

    expect(await world.dispatch(item)).toEqual({ batchItemFailures: [] });
    world.advance(1000);
    await world.dispatch(item);

    expect(posts()).toHaveLength(1);
    expect(world.pause.mock.calls).toEqual([[TEAMS_SEND_SPACING_MS], [TEAMS_SEND_SPACING_MS]]);
    expect((await deliveryOf(item)).teams.status).toBe('failed');
    expect(world.logger.warn).toHaveBeenCalledWith('Teams notification was not confirmed', {
      event: 'NotificationTeamsFailed',
      destination: 'space',
      code: 'TEAMS_UNAVAILABLE',
    });
  });

  it('marks the connection as failing when Entra ID rejects the credentials, without posting', async () => {
    world.fetchImpl.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ error: 'invalid_client', error_codes: [7000222] }), {
          status: 401,
        }),
    );
    const item = await world.record();

    await world.dispatch(item);

    expect(posts()).toHaveLength(0);
    expect(await deliveryOf(item)).toEqual({});
    expect(await world.store.read()).toMatchObject({
      state: 'error',
      issue: { code: 'TEAMS_CREDENTIALS_REJECTED' },
    });
    expect(world.logger.warn).toHaveBeenCalledWith(
      'Teams connection could not deliver a notification',
      {
        event: 'NotificationTeamsConnectionFailed',
        code: 'TEAMS_CREDENTIALS_REJECTED',
        destination: 'space',
      },
    );
  });

  it.each([
    [
      'gone',
      async () =>
        Promise.reject(Object.assign(new Error('x'), { name: 'ResourceNotFoundException' })),
    ],
    ['unreadable', async () => ({ SecretString: 'private-not-json' })],
  ])(
    'marks the connection as failing once when its stored credentials are %s',
    async (_, answer) => {
      const readSecret = vi.spyOn(world.store, 'readSecret');
      world.secretsSend.mockImplementation(answer);

      await world.dispatch(await world.record());
      await world.dispatch(await world.record({ eventType: 'question.pending' }));

      expect(posts()).toHaveLength(0);
      expect(await world.store.read()).toMatchObject({
        state: 'error',
        revision: world.teams.revision,
        issue: { code: 'TEAMS_SETTINGS_INVALID' },
      });
      expect(readSecret).toHaveBeenCalledTimes(1);
      expect(world.logger.warn).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the connection and logs the error when Entra ID refuses the token request', async () => {
    world.fetchImpl.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({ error: 'invalid_scope', error_description: 'private-provider-answer' }),
          { status: 400 },
        ),
    );

    await world.dispatch(await world.record());

    expect(posts()).toHaveLength(0);
    expect(await world.store.read()).toEqual(world.teams);
    expect(world.logger.warn).toHaveBeenCalledWith(
      'Teams connection could not deliver a notification',
      {
        event: 'NotificationTeamsConnectionFailed',
        code: 'TEAMS_TOKEN_REFUSED',
        providerCode: 'invalid_scope',
        destination: 'space',
      },
    );
  });

  it('keeps the connection when Entra ID cannot be reached', async () => {
    world.fetchImpl.mockImplementationOnce(async () => new Response('{}', { status: 503 }));

    await world.dispatch(await world.record());

    expect(posts()).toHaveLength(0);
    expect(await world.store.read()).toEqual(world.teams);
  });

  it('reuses the token of the same credentials until shortly before it expires', async () => {
    await world.dispatch(await world.record());
    world.advance(50 * 60 * 1000);
    await world.dispatch(await world.record({ eventType: 'question.pending' }));
    expect(tokenRequests()).toHaveLength(1);

    world.advance(5 * 60 * 1000);
    await world.dispatch(await world.record({ eventType: 'space.member.added' }));

    expect(tokenRequests()).toHaveLength(2);
    expect(posts()).toHaveLength(3);
  });

  it('asks for one token for sends that need it at the same time', async () => {
    const items = await Promise.all(Array.from({ length: 10 }, () => world.record()));
    let looked = 0;
    const lookup = world.settings.getSpaceDeliveryDestinations;
    vi.spyOn(world.settings, 'getSpaceDeliveryDestinations').mockImplementation(async (input) => {
      const destinations = await lookup(input);
      looked += 1;
      return destinations;
    });
    // The token answers only once every send looked up its channel, so all of
    // them need it while the first request is open.
    world.fetchImpl.mockImplementationOnce(async () => {
      await vi.waitFor(() => expect(looked).toBe(10));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return tokenReply();
    });

    await Promise.all(items.map((record) => world.sender({ spaceId: world.projectId, record })));

    expect(tokenRequests()).toHaveLength(1);
    expect(posts()).toHaveLength(10);
  });

  it('spaces out ten posts to one channel so that Teams accepts all of them', async () => {
    // Teams refuses an eighth operation in one second, or a ninth in two
    // seconds, in one conversation.
    const started = new Map();
    const strictConnector = async (_url, request) => {
      const id = JSON.parse(request.body).channelData.channel.id;
      const now = Date.now();
      const recent = (started.get(id) ?? []).filter((at) => at > now - 2000);
      started.set(id, [...recent, now]);
      const lastSecond = recent.filter((at) => at > now - 1000);
      const isRefused = recent.length >= 8 || lastSecond.length >= 7;
      return isRefused ? connectorReply(429, { 'retry-after': '30' }) : connectorReply();
    };
    const fetchImpl = async (url, request) =>
      url === TOKEN_URL ? tokenReply() : strictConnector(url, request);
    const sender = createTeamsSender({
      ...world.senderOptions,
      client: createTeamsClient({ fetchImpl }),
      clock: Date.now,
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    const items = await Promise.all(Array.from({ length: 10 }, () => world.record()));

    await Promise.all(items.map((record) => sender({ spaceId: world.projectId, record })));

    const delivered = await Promise.all(items.map(deliveryOf));
    expect(delivered.map(({ teams }) => teams.status)).toEqual(Array(10).fill('sent'));
  }, 30_000);

  it('posts to one channel one at a time, with a pause after each attempt', async () => {
    const timeline = [];
    world.connector.mockImplementation(async () => {
      timeline.push('post');
      return connectorReply();
    });
    world.pause.mockImplementation(async (ms) => timeline.push(`wait:${ms}`));
    const items = await Promise.all([world.record(), world.record(), world.record()]);

    await Promise.all(items.map(world.dispatch));

    expect(timeline).toEqual(['post', 'wait:550', 'post', 'wait:550', 'post', 'wait:550']);
  });

  it('pauses long enough after each post to stay within 60 posts in 30 seconds', () => {
    // The 61st post to one channel starts after 60 pauses at least.
    expect(60 * TEAMS_SEND_SPACING_MS).toBeGreaterThan(30_000);
  });

  it('sends nothing to a space whose channel changes while it waits for its turn', async () => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    world.connector.mockImplementationOnce(async () => {
      await held;
      return connectorReply();
    });
    const reads = vi.spyOn(world.settings, 'getSpaceDeliveryDestinations');
    const first = world.dispatch(await world.record());
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    const item = await world.record({ eventType: 'question.pending' });
    const readsBefore = reads.mock.calls.length;
    const second = world.dispatch(item);
    // The second notification found the channel and waits behind the first.
    await vi.waitFor(() => expect(reads.mock.calls.length).toBe(readsBefore + 2));
    await put({ ...world.space, 'channel#teams': '19:other@thread.tacv2' });

    release();
    await Promise.all([first, second]);

    expect(posts()).toHaveLength(1);
    expect(await deliveryOf(item)).toEqual({});
  });

  it('waits for a Retry-After within its turn, before the next post starts', async () => {
    const timeline = [];
    world.connector.mockImplementation(async () => {
      timeline.push('post');
      return connectorReply();
    });
    world.connector.mockImplementationOnce(async () => {
      timeline.push('refused');
      return connectorReply(429, { 'retry-after': '0' });
    });
    world.pause.mockImplementation(async (ms) => timeline.push(`wait:${ms}`));
    const items = await Promise.all([world.record(), world.record()]);

    await Promise.all(items.map(world.dispatch));

    expect(timeline).toEqual(['refused', 'wait:550', 'post', 'wait:550', 'post', 'wait:550']);
  });

  it('asks again for a token after a request for it failed', async () => {
    world.fetchImpl.mockImplementationOnce(async () => new Response('{}', { status: 503 }));
    await world.dispatch(await world.record());

    await world.dispatch(await world.record({ eventType: 'question.pending' }));

    expect(tokenRequests()).toHaveLength(2);
    expect(posts()).toHaveLength(1);
  });

  it('asks for a new token with the new secret once the credentials changed', async () => {
    await world.dispatch(await world.record());
    world.fetchImpl.mockImplementationOnce(async () => tokenReply('private-new-token'));
    await putTeams({
      ...world.teams,
      revision: 3,
      app: { ...world.teams.app, secretVersion: 'v2' },
    });

    await world.dispatch(await world.record({ eventType: 'question.pending' }));

    expect(tokenRequests()).toHaveLength(2);
    expect(new URLSearchParams(tokenRequests()[1][1].body).get('client_secret')).toBe(
      'private-new-secret',
    );
    expect(posts()[1].headers.Authorization).toBe('Bearer private-new-token');
  });

  it('logs no secret, token, channel or text', async () => {
    world.connector.mockResolvedValueOnce(connectorReply(403));
    world.connector.mockResolvedValueOnce(connectorReply(401));

    await world.dispatch(await world.record());
    await world.dispatch(await world.record({ eventType: 'question.pending' }));

    const logged = JSON.stringify([world.logger.warn.mock.calls, world.logger.error.mock.calls]);
    expect(world.logger.warn).toHaveBeenCalled();
    expect(logged).not.toMatch(/private-|approve|other\.test|19:abc123|Project/);
  });
});
