// Settings and membership transactions use DynamoDB Local. Conflict tests inject
// AWS cancellation reasons because Local does not reproduce production contention.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import {
  createNotificationSettings,
  spaceNotificationSettingsDelete,
} from '../../shared/notification-settings.js';
import { createMembershipStore, membershipKey } from '../../shared/space-membership.js';
import {
  cleanup,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';
import { createNotificationSettingsService } from '../index.js';
import {
  createNotificationChannelRegistry,
  notificationChannels,
} from '../../shared/notification-registry.js';

let tableName, accessTable, auditTable;
const platformKey = { pk: 'platform', sk: 'settings' };
const spaceKey = (id) => ({ pk: `space#${id}`, sk: 'settings' });
const choices = (enabled = true, channelId = 'C0123456789') => ({
  types: { 'gate.pending': { enabled } },
  channels: { slack: { channelId } },
});
const raw = async (TableName, Key) =>
  (await ddb.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item;
const setChannels = (states) =>
  ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: {
        ...platformKey,
        recordVersion: 1,
        channels: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { state }])),
      },
    }),
  );
const setSlack = (state) => setChannels({ slack: state });
const TEAMS_ID = '19:561fbdbbfca848a484f0a6f00ce9dbbd@thread.tacv2';
const teamsChannel = (channelId = TEAMS_ID) => ({ channels: { teams: { channelId } } });

beforeAll(async () => {
  requireDynamoDbLocal();
  [tableName, accessTable, auditTable] = await Promise.all([
    createNotificationSettingsTable(),
    createNotificationSettingsTable(),
    createNotificationSettingsTable(),
  ]);
});
beforeEach(() => ddb.send(new DeleteCommand({ TableName: tableName, Key: platformKey })));
afterAll(cleanup);

const setup = async (role = 'owner', client = ddb, channels = notificationChannels) => {
  const spaceId = randomUUID();
  const userId = randomUUID();
  if (role) {
    await ddb.send(
      new PutCommand({
        TableName: accessTable,
        Item: { ...membershipKey(spaceId, userId), userId, membershipRole: role, revision: 'seed' },
      }),
    );
  }
  const memberships = createMembershipStore({ ddb: client, accessTable, auditTable });
  const settings = createNotificationSettings({
    ddb: client,
    tableName,
    accessTable,
    channels,
  });
  const logger = { info: vi.fn(), error: vi.fn() };
  const service = createNotificationSettingsService({ settings, memberships, logger });
  const call = async (method, body, { id = spaceId, admin = false } = {}) => {
    const answer = await service(
      {
        httpMethod: method,
        path: `/projects/${id}/notification-settings`,
        body: JSON.stringify(body),
        requestContext: {
          authorizer: { claims: { sub: userId, 'cognito:groups': admin ? 'platform-admin' : '' } },
        },
      },
      (status, result) => ({ status, body: result }),
      userId,
    );
    return answer;
  };
  return { spaceId, userId, settings, memberships, logger, call };
};

describe('space notification settings', () => {
  it('defaults to all three kinds off and Slack unavailable without writing an item', async () => {
    const { call, spaceId } = await setup();
    const answer = await call('GET');
    expect(answer.status).toBe(200);
    expect(answer.body.types.map(({ id, enabled }) => [id, enabled])).toEqual([
      ['gate.pending', false],
      ['question.pending', false],
      ['space.member.added', false],
    ]);
    expect(answer.body.channels).toEqual([]);
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
  });

  it.each(['owner', 'member', 'viewer'])('lets a %s read', async (role) => {
    const { call } = await setup(role);
    expect((await call('GET')).status).toBe(200);
  });

  it.each(['member', 'viewer', null])(
    'refuses writes by %s, including a Platform Admin',
    async (role) => {
      const { call, spaceId } = await setup(role);
      await setSlack('configured');
      expect((await call('PUT', choices(), { admin: true })).status).toBe(403);
      expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
      if (!role) expect((await call('GET', undefined, { admin: true })).status).toBe(403);
    },
  );

  it('does not read or write another space using membership of the first', async () => {
    const { call } = await setup();
    const id = randomUUID();
    expect((await call('GET', undefined, { id })).status).toBe(403);
    expect((await call('PUT', choices(), { id })).status).toBe(403);
  });

  it.each(['not_configured', 'error'])('refuses changes while Slack is %s', async (state) => {
    const { call, spaceId } = await setup();
    await setSlack(state);
    expect(await call('PUT', choices())).toMatchObject({
      status: 400,
      body: { field: 'channels', reason: 'not_configured' },
    });
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
  });

  it('persists each kind and destination independently of personal settings and other spaces', async () => {
    const { call, settings, userId, spaceId } = await setup();
    const other = await setup();
    await setSlack('configured');
    await settings.putUserSettings(userId, { types: { 'discussion.mention': { enabled: false } } });
    const body = {
      types: {
        'gate.pending': { enabled: true },
        'question.pending': { enabled: false },
        'space.member.added': { enabled: true },
      },
      channels: { slack: { channelId: 'G0123456789' } },
    };
    const saved = await call('PUT', body);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ saved: true });
    expect((await call('GET')).body.types[0]).toMatchObject({
      enabled: true,
      channels: ['slack'],
    });
    expect(await raw(tableName, spaceKey(spaceId))).toMatchObject({
      types: body.types,
      'channel#slack': 'G0123456789',
      updatedBy: userId,
    });
    expect((await settings.getUserSettings(userId)).types[0].enabled).toBe(false);
    expect((await other.call('GET')).body.types.every(({ enabled }) => !enabled)).toBe(true);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' }),
    ).toEqual([{ channel: 'slack', channelId: 'G0123456789' }]);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'question.pending' }),
    ).toEqual([]);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'discussion.mention' }),
    ).toEqual([]);
    await setSlack('error');
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' }),
    ).toEqual([]);
    // A disconnected provider keeps the saved choices for when it is restored.
    expect((await call('GET')).body.types[0].enabled).toBe(true);
  });

  it.each([
    ['empty settings', {}, 'settings'],
    ['a DM', choices(true, 'D0123456789'), 'channelId'],
    ['a name', choices(true, '#team'), 'channelId'],
    ['a URL', choices(true, 'https://example.test'), 'channelId'],
    ['invalid switch', { ...choices(), types: { 'gate.pending': { enabled: 'yes' } } }, 'enabled'],
    ['unknown kind', { ...choices(), types: { 'discussion.mention': { enabled: true } } }, 'types'],
    [
      'extra destination',
      { ...choices(), channels: { slack: { channelId: 'C123' }, 'web-push': {} } },
      'channels',
    ],
    [
      'a state override',
      { ...choices(), channels: { slack: { channelId: 'C123', state: 'configured' } } },
      'slack',
    ],
    ['an identity override', { ...choices(), spaceId: 'another-space' }, 'settings'],
    [
      'unknown delivery channel',
      { types: { 'gate.pending': { enabled: true, channels: ['web-push'] } } },
      'channels',
    ],
    [
      'invalid delivery choices',
      { types: { 'gate.pending': { enabled: true, channels: 'slack' } } },
      'channels',
    ],
  ])('rejects %s without storing a change', async (_name, body, field) => {
    const { call, spaceId } = await setup();
    await setSlack('configured');
    expect(await call('PUT', body)).toMatchObject({ status: 400, body: { field } });
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
  });

  it('saves the destination separately and stops delivery when it is cleared', async () => {
    const { call, spaceId, settings } = await setup();
    await setSlack('configured');
    await call('PUT', choices());
    expect((await call('PUT', { channels: { slack: { channelId: '' } } })).status).toBe(200);
    expect((await call('GET')).body.types[0].enabled).toBe(true);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' }),
    ).toEqual([]);
  });

  it('saves per-kind channel choices independently and retains them while a kind is off', async () => {
    const { call, spaceId, settings } = await setup();
    await setSlack('configured');
    await call('PUT', { channels: { slack: { channelId: 'C123' } } });
    const types = {
      'gate.pending': { enabled: true, channels: [] },
      'question.pending': { enabled: true, channels: ['slack'] },
      'space.member.added': { enabled: false, channels: ['slack'] },
    };
    expect((await call('PUT', { types })).status).toBe(200);
    expect((await call('GET')).body.channels[0].channelId).toBe('C123');
    for (const eventType of ['gate.pending', 'space.member.added']) {
      expect(await settings.getSpaceDeliveryDestinations({ spaceId, eventType })).toEqual([]);
    }
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'question.pending' }),
    ).toEqual([{ channel: 'slack', channelId: 'C123' }]);
    await call('PUT', { channels: { slack: { channelId: 'C456' } } });
    expect((await raw(tableName, spaceKey(spaceId))).types).toEqual(types);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'question.pending' }),
    ).toEqual([{ channel: 'slack', channelId: 'C456' }]);
  });

  it('does not overwrite another Owner’s destination when saving notification kinds', async () => {
    let changeDestination;
    const client = {
      send: async (command) => {
        if (command instanceof TransactWriteCommand && changeDestination) {
          const change = changeDestination;
          changeDestination = undefined;
          await change();
        }
        return ddb.send(command);
      },
    };
    const { call, spaceId, userId } = await setup('owner', client);
    await setSlack('configured');
    await call('PUT', choices());
    const otherOwner = createNotificationSettings({ ddb, tableName, accessTable });
    changeDestination = () =>
      otherOwner.putSpaceSettings(
        spaceId,
        { channels: { slack: { channelId: 'C999' } } },
        { actorId: userId },
      );
    expect(
      (await call('PUT', { types: { 'question.pending': { enabled: true, channels: ['slack'] } } }))
        .status,
    ).toBe(200);
    expect((await call('GET')).body.channels[0].channelId).toBe('C999');
    expect((await call('GET')).body.types[1].enabled).toBe(true);
  });

  it('shows configured providers dynamically and saves each destination without changing the others', async () => {
    // A second provider stands in for a future integration. Its ID format is
    // a test rule, not the rule of a registered provider.
    const channels = createNotificationChannelRegistry([
      ...notificationChannels.list,
      { id: 'email', label: 'Email', description: 'Personal delivery only.' },
      {
        id: 'chat',
        label: 'Chat',
        description: 'Test provider.',
        spaceDestination: {
          label: 'Chat channel ID',
          description: 'Test destination.',
          placeholder: 'test-chat-1',
          pattern: '^test-chat-[0-9]+$',
        },
      },
    ]);
    const { call, spaceId, settings } = await setup('owner', ddb, channels);
    expect((await call('GET')).body.channels).toEqual([]);
    await setSlack('configured');
    expect((await call('GET')).body.channels.map(({ id }) => id)).toEqual(['slack']);
    expect((await call('PUT', { channels: { chat: { channelId: 'test-chat-1' } } })).status).toBe(
      400,
    );
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...platformKey,
          recordVersion: 1,
          channels: {
            slack: { state: 'configured' },
            chat: { state: 'configured' },
            unknown: { state: 'configured' },
            email: { state: 'configured' },
          },
        },
      }),
    );
    expect((await call('GET')).body.channels.map(({ id }) => id)).toEqual(['slack', 'chat']);
    expect((await call('PUT', { channels: { email: { channelId: 'C123' } } })).status).toBe(400);
    expect(
      (
        await call('PUT', {
          types: { 'gate.pending': { enabled: true, channels: ['email'] } },
        })
      ).status,
    ).toBe(400);
    expect((await call('PUT', { channels: { slack: { channelId: 'C123' } } })).status).toBe(200);
    expect((await call('PUT', { channels: { chat: { channelId: 'test-chat-1' } } })).status).toBe(
      200,
    );
    expect((await call('GET')).body.channels.map(({ channelId }) => channelId)).toEqual([
      'C123',
      'test-chat-1',
    ]);
    const types = { 'question.pending': { enabled: true, channels: ['slack', 'chat'] } };
    expect((await call('PUT', { types })).status).toBe(200);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'question.pending' }),
    ).toEqual([
      { channel: 'slack', channelId: 'C123' },
      { channel: 'chat', channelId: 'test-chat-1' },
    ]);
    // Removing the admin configuration hides the provider but keeps choices.
    await setSlack('configured');
    expect((await call('GET')).body.channels.map(({ id }) => id)).toEqual(['slack']);
    expect((await call('GET')).body.types[1].channels).toEqual(['slack', 'chat']);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'question.pending' }),
    ).toEqual([{ channel: 'slack', channelId: 'C123' }]);
  });

  it('reads unknown record versions as defaults and refuses to overwrite them', async () => {
    const { call, spaceId } = await setup();
    const future = { ...spaceKey(spaceId), recordVersion: 2, secretFutureField: 'keep' };
    await ddb.send(new PutCommand({ TableName: tableName, Item: future }));
    await setSlack('configured');
    expect((await call('GET')).body.types.every(({ enabled }) => !enabled)).toBe(true);
    expect((await call('PUT', choices())).status).toBe(409);
    expect(await raw(tableName, spaceKey(spaceId))).toEqual(future);
  });

  it('rejects a save if Owner access is removed after the API permission check', async () => {
    let revoke;
    const client = {
      send: async (command) => {
        if (command instanceof TransactWriteCommand) await revoke();
        return ddb.send(command);
      },
    };
    const { call, spaceId, userId } = await setup('owner', client);
    revoke = () =>
      ddb.send(new DeleteCommand({ TableName: accessTable, Key: membershipKey(spaceId, userId) }));
    await setSlack('configured');
    expect((await call('PUT', choices())).status).toBe(403);
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
  });

  it('keeps choices saved during a disconnect but prevents delivery until reconnection', async () => {
    const client = {
      send: async (command) => {
        if (command instanceof TransactWriteCommand) await setSlack('error');
        return ddb.send(command);
      },
    };
    const { call, spaceId, settings } = await setup('owner', client);
    await setSlack('configured');
    expect((await call('PUT', choices())).status).toBe(200);
    expect((await call('GET')).body.types[0].enabled).toBe(true);
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' }),
    ).toEqual([]);
    await setSlack('configured');
    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' }),
    ).toEqual([{ channel: 'slack', channelId: 'C0123456789' }]);
  });

  it.each([0, 1])(
    'returns a retryable 409 without logging when transaction item %s conflicts',
    async (index) => {
      let conflict = true;
      const client = {
        send: async (command) => {
          if (command instanceof TransactWriteCommand && conflict) {
            conflict = false;
            throw Object.assign(new Error('Transaction cancelled'), {
              name: 'TransactionCanceledException',
              CancellationReasons: command.input.TransactItems.map((_, itemIndex) => ({
                Code: itemIndex === index ? 'TransactionConflict' : 'None',
              })),
            });
          }
          return ddb.send(command);
        },
      };
      const { call, spaceId, logger } = await setup('owner', client);
      await setSlack('configured');
      expect(await call('PUT', choices())).toEqual({
        status: 409,
        body: {
          error: 'Notification settings changed. Try again.',
          code: 'NOTIFICATION_SETTINGS_WRITE_CONFLICT',
        },
      });
      expect(logger.error).not.toHaveBeenCalled();
      expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
      expect((await call('PUT', choices())).status).toBe(200);
      expect((await call('GET')).body.types[0].enabled).toBe(true);
    },
  );

  it('keeps the final Owner on cleanup failure, then deletes settings and blocks late saves on retry', async () => {
    const { spaceId, userId, settings, memberships, call } = await setup();
    await setSlack('configured');
    await call('PUT', choices());
    await expect(
      memberships.deleteSpaceMembers(spaceId, userId, {
        finalWrites: [spaceNotificationSettingsDelete(spaceId, 'missing-settings-table')],
      }),
    ).rejects.toThrow();
    expect(await memberships.get(spaceId, userId)).toMatchObject({ membershipRole: 'owner' });
    expect(await raw(tableName, spaceKey(spaceId))).toBeDefined();

    await memberships.deleteSpaceMembers(spaceId, userId, {
      finalWrites: [spaceNotificationSettingsDelete(spaceId, tableName)],
    });
    expect(await memberships.get(spaceId, userId)).toBeNull();
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
    await expect(
      settings.putSpaceSettings(spaceId, choices(), { actorId: userId }),
    ).rejects.toMatchObject({ code: 'NOTIFICATION_SETTINGS_FORBIDDEN' });
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
  });
});

describe('the Microsoft Teams channel of a space', () => {
  const gatesOnTeams = { types: { 'gate.pending': { enabled: true, channels: ['teams'] } } };

  it('is offered once a Platform Admin connected the bot, with its own ID rule', async () => {
    const { call } = await setup();
    await setChannels({ teams: 'configured' });

    const { body } = await call('GET');

    expect(body.channels).toEqual([
      expect.objectContaining({
        id: 'teams',
        label: 'Microsoft Teams',
        channelId: '',
        destination: expect.objectContaining({ placeholder: '19:abc123@thread.tacv2' }),
      }),
    ]);
  });

  it('lets a Space Owner save, change and clear the channel, and is delivered to while set', async () => {
    const { call, spaceId, settings } = await setup();
    await setChannels({ teams: 'configured' });
    const destinations = () =>
      settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' });

    expect((await call('PUT', { ...gatesOnTeams, ...teamsChannel() })).status).toBe(200);
    expect(await destinations()).toEqual([{ channel: 'teams', channelId: TEAMS_ID }]);

    const older = '19:56eb04e133944cf69e603c5dac2d292e@thread.skype';
    expect((await call('PUT', teamsChannel(older))).status).toBe(200);
    expect((await call('GET')).body.channels[0].channelId).toBe(older);

    expect((await call('PUT', teamsChannel(''))).status).toBe(200);
    expect(await raw(tableName, spaceKey(spaceId))).toMatchObject({ 'channel#teams': '' });
    expect(await destinations()).toEqual([]);
  });

  it('keeps the Slack channel when the Teams channel is saved', async () => {
    const { call, spaceId, settings } = await setup();
    await setChannels({ slack: 'configured', teams: 'configured' });
    await call('PUT', { channels: { slack: { channelId: 'C123' } } });

    await call('PUT', teamsChannel());
    await call('PUT', {
      types: { 'gate.pending': { enabled: true, channels: ['slack', 'teams'] } },
    });

    expect(
      await settings.getSpaceDeliveryDestinations({ spaceId, eventType: 'gate.pending' }),
    ).toEqual([
      { channel: 'slack', channelId: 'C123' },
      { channel: 'teams', channelId: TEAMS_ID },
    ]);
  });

  it.each(['member', 'viewer', null])(
    'refuses a channel saved by %s, including a Platform Admin',
    async (role) => {
      const { call, spaceId } = await setup(role);
      await setChannels({ teams: 'configured' });

      const answer = await call('PUT', teamsChannel(), { admin: true });

      expect(answer.status).toBe(403);
      expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
    },
  );

  it.each(['not_configured', 'error'])(
    'is not offered and cannot be saved while the bot is %s',
    async (state) => {
      const { call, spaceId } = await setup();
      await setChannels({ slack: 'configured', teams: state });

      const offered = (await call('GET')).body.channels.map(({ id }) => id);
      const answer = await call('PUT', teamsChannel());

      expect(offered).toEqual(['slack']);
      expect(answer).toMatchObject({
        status: 400,
        body: { field: 'channels', reason: 'not_configured' },
      });
      expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
    },
  );

  it.each([
    ['the channel link', 'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General'],
    ['an encoded ID', '19%3Aabc%40thread.tacv2'],
    ['a channel name', 'General'],
    ['a Slack channel ID', 'C0123456789'],
  ])('refuses %s as the channel', async (_name, channelId) => {
    const { call, spaceId } = await setup();
    await setChannels({ teams: 'configured' });

    const answer = await call('PUT', teamsChannel(channelId));

    expect(answer).toMatchObject({
      status: 400,
      body: { field: 'channelId', reason: 'invalid_channel_id' },
    });
    expect(await raw(tableName, spaceKey(spaceId))).toBeUndefined();
  });
});
