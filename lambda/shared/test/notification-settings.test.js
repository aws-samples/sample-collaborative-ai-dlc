// The notification settings library against DynamoDB Local, on a table with
// the key of the deployed one. Time is an injected clock; no test waits. No
// real delivery is involved: the tests register two channels of their own, and set
// the state of a channel the way a channel will: on the platform item.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  createNotificationChannelRegistry,
  createNotificationTypeRegistry,
} from '../notification-registry.js';
import {
  NOTIFICATION_PLATFORM_CACHE_MS,
  NOTIFICATION_SETTINGS_STORAGE_FAILURE,
  NOTIFICATION_SETTINGS_VALIDATION_ERROR,
  NOTIFICATION_SETTINGS_VERSION_CONFLICT,
  createNotificationSettings,
} from '../notification-settings.js';
import {
  cleanup,
  countingClient,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const T0 = 1_800_000_000_123;
const PLATFORM_KEY = { pk: 'platform', sk: 'settings' };
const userKey = (userId) => ({ pk: `user#${userId}`, sk: 'settings' });

const types = createNotificationTypeRegistry(
  [
    { id: 'test.loud', label: 'Loud', description: 'On unless a person switches it off.' },
    {
      id: 'test.quiet',
      label: 'Quiet',
      description: 'Off unless a person switches it on.',
      defaultEnabled: false,
    },
  ].map((type) => ({ ...type, text: () => type.label, link: () => undefined })),
);
const channels = createNotificationChannelRegistry([
  {
    id: 'push',
    label: 'Browser push',
    description: 'In the browser.',
    defaultSelected: true,
    showsSettings: true,
  },
  { id: 'email', label: 'Email', description: 'An email.' },
]);

const LIMITS = { minDays: 7, maxDays: 90, defaultDays: 30 };
const channelView = (id, state) => {
  const { label, description } = channels.get(id);
  return { id, label, description, state };
};
const typeView = (id, enabled, chosen) => {
  const { label, description } = types.get(id);
  return { id, label, description, enabled, channels: chosen };
};

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
});
afterAll(cleanup);
// One platform item for the table: every test starts without it.
beforeEach(async () => {
  await ddb.send(new DeleteCommand({ TableName: tableName, Key: PLATFORM_KEY }));
});

const person = () => `sub-${randomUUID()}`;
const rawItem = async (Key) =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key, ConsistentRead: true }))).Item;

// What a channel stores about itself once the platform has set it up.
const setChannelStates = (states) =>
  ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: PLATFORM_KEY,
      UpdateExpression: 'SET #channels = :channels, #recordVersion = :recordVersion',
      ExpressionAttributeNames: { '#channels': 'channels', '#recordVersion': 'recordVersion' },
      ExpressionAttributeValues: {
        ':channels': Object.fromEntries(
          Object.entries(states).map(([id, state]) => [id, { state }]),
        ),
        ':recordVersion': 1,
      },
    }),
  );

const setup = (clientOptions = {}) => {
  const client = countingClient(clientOptions);
  const time = { now: T0 };
  const settings = createNotificationSettings({
    ddb: client,
    tableName,
    types,
    channels,
    clock: () => time.now,
  });
  return { client, time, settings };
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('notification settings: nothing stored', () => {
  it('gives the default retention period and every channel as not configured', async () => {
    const { settings, client } = setup();

    expect(await settings.getPlatformSettings()).toEqual({
      retentionDays: 30,
      retentionLimits: LIMITS,
      channels: [channelView('push', 'not_configured'), channelView('email', 'not_configured')],
    });
    expect(client.requests).toEqual(['GetCommand']);
  });

  it('gives a person every type as its definition says, on no channel', async () => {
    const { settings, client } = setup();

    expect(await settings.getUserSettings(person())).toEqual({
      types: [typeView('test.loud', true, []), typeView('test.quiet', false, [])],
      channels: [channelView('push', 'not_configured'), channelView('email', 'not_configured')],
    });
    expect(client.requests).toEqual(['GetCommand', 'GetCommand']);
  });
});

describe('notification settings: platform', () => {
  it('stores the retention period with who set it and when, in one write', async () => {
    const { settings, client } = setup();

    const saved = await settings.putPlatformSettings({ retentionDays: 14 }, { actorId: 'admin-1' });

    expect(saved.retentionDays).toBe(14);
    expect(client.requests).toEqual(['UpdateCommand']);
    expect(await rawItem(PLATFORM_KEY)).toEqual({
      ...PLATFORM_KEY,
      recordVersion: 1,
      retentionDays: 14,
      updatedAt: T0,
      updatedBy: 'admin-1',
    });
    expect((await setup().settings.getPlatformSettings()).retentionDays).toBe(14);
  });

  it('keeps what the platform item holds about the channels', async () => {
    await setChannelStates({ push: 'configured', email: 'error' });
    const { settings } = setup();

    const saved = await settings.putPlatformSettings({ retentionDays: 90 }, { actorId: 'admin-1' });

    expect(saved.channels).toEqual([
      channelView('push', 'configured'),
      channelView('email', 'error'),
    ]);
    expect((await rawItem(PLATFORM_KEY)).channels).toEqual({
      push: { state: 'configured' },
      email: { state: 'error' },
    });
  });

  it('reads a channel with a state it does not know as not configured', async () => {
    await setChannelStates({ push: 'checking' });

    expect((await setup().settings.getPlatformSettings()).channels[0].state).toBe('not_configured');
  });

  it.each([
    ['below the minimum', { retentionDays: 6 }, 'retentionDays', 'out_of_range'],
    ['above the maximum', { retentionDays: 91 }, 'retentionDays', 'out_of_range'],
    ['not a whole number', { retentionDays: 14.5 }, 'retentionDays', 'not_integer'],
    ['text', { retentionDays: '14' }, 'retentionDays', 'not_integer'],
    ['missing', {}, 'retentionDays', 'required'],
    ['sent with another field', { retentionDays: 14, channels: {} }, 'settings', 'unknown_field'],
    ['not sent as a map', [14], 'settings', 'invalid_type'],
  ])(
    'rejects a retention period that is %s and stores nothing',
    async (_case, input, field, reason) => {
      const { settings, client } = setup();

      const error = await rejectionOf(settings.putPlatformSettings(input, { actorId: 'admin-1' }));

      expect(error).toMatchObject({ code: NOTIFICATION_SETTINGS_VALIDATION_ERROR, field, reason });
      expect(client.requests).toEqual([]);
      expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
    },
  );
});

describe('notification settings: a person', () => {
  it('stores what the person chose, and a later instance reads it', async () => {
    await setChannelStates({ push: 'configured', email: 'configured' });
    const me = person();
    const { settings, client } = setup();

    const saved = await settings.putUserSettings(me, {
      types: {
        'test.loud': { enabled: false },
        'test.quiet': { enabled: true, channels: ['email', 'email'] },
      },
    });

    const expected = {
      // No channel was named for the first type: the default one stays in force.
      types: [typeView('test.loud', false, ['push']), typeView('test.quiet', true, ['email'])],
      channels: [channelView('push', 'configured'), channelView('email', 'configured')],
    };
    expect(saved).toEqual(expected);
    expect(client.requests).toEqual(['GetCommand', 'GetCommand', 'UpdateCommand']);
    expect(await rawItem(userKey(me))).toEqual({
      ...userKey(me),
      recordVersion: 1,
      // A choice about each channel that was configured, selected or not.
      types: {
        'test.loud': { enabled: false },
        'test.quiet': { enabled: true, channels: { push: false, email: true } },
      },
      updatedAt: T0,
    });
    expect(await setup().settings.getUserSettings(me)).toEqual(expected);
  });

  it('replaces the earlier choice: a type that is not named is back at its default', async () => {
    const me = person();
    const { settings } = setup();
    await settings.putUserSettings(me, { types: { 'test.loud': { enabled: false } } });

    const saved = await settings.putUserSettings(me, {
      types: { 'test.quiet': { enabled: true } },
    });

    expect(saved.types.map(({ id, enabled }) => [id, enabled])).toEqual([
      ['test.loud', true],
      ['test.quiet', true],
    ]);
  });

  it('keeps the settings of two people apart', async () => {
    const [me, other] = [person(), person()];
    const { settings } = setup();

    await settings.putUserSettings(me, { types: { 'test.loud': { enabled: false } } });

    expect((await settings.getUserSettings(other)).types[0].enabled).toBe(true);
    expect(await rawItem(userKey(other))).toBeUndefined();
  });

  it.each([
    [
      'a type that is not registered',
      { types: { 'test.other': { enabled: true } } },
      'types',
      'unknown_type',
    ],
    [
      'a channel that is not registered',
      { types: { 'test.loud': { enabled: true, channels: ['mail'] } } },
      'channels',
      'unknown_channel',
    ],
    [
      'a channel the platform has not configured',
      { types: { 'test.loud': { enabled: true, channels: ['email'] } } },
      'channels',
      'not_configured',
    ],
    [
      'a channel in the error state',
      { types: { 'test.loud': { enabled: true, channels: ['push'] } } },
      'channels',
      'not_configured',
    ],
    ['no enabled value', { types: { 'test.loud': {} } }, 'enabled', 'required'],
    [
      'an enabled value that is not true or false',
      { types: { 'test.loud': { enabled: 'yes' } } },
      'enabled',
      'invalid_type',
    ],
    [
      'channels that are not a list',
      { types: { 'test.loud': { enabled: true, channels: 'push' } } },
      'channels',
      'invalid_type',
    ],
    [
      'a field of a type that is not known',
      { types: { 'test.loud': { enabled: true, mute: true } } },
      'types',
      'unknown_field',
    ],
    [
      'a field that is not known',
      { types: {}, userId: 'someone-else' },
      'settings',
      'unknown_field',
    ],
    ['no types', {}, 'types', 'required'],
  ])('rejects %s and stores nothing', async (_case, input, field, reason) => {
    await setChannelStates({ push: 'error' });
    const me = person();
    const { settings } = setup();

    const error = await rejectionOf(settings.putUserSettings(me, input));

    expect(error).toMatchObject({ code: NOTIFICATION_SETTINGS_VALIDATION_ERROR, field, reason });
    expect(await rawItem(userKey(me))).toBeUndefined();
  });

  it('removes what is stored for a person, and for nobody else', async () => {
    const [me, other] = [person(), person()];
    const { settings, client } = setup();
    await settings.putUserSettings(me, { types: { 'test.loud': { enabled: false } } });
    await settings.putUserSettings(other, { types: { 'test.loud': { enabled: false } } });
    client.reset();

    await settings.deleteUserSettings(me);
    await settings.deleteUserSettings(me);

    // The partition of the person is read and each item of it removed; the
    // second time there is none.
    expect(client.requests).toEqual(['QueryCommand', 'DeleteCommand', 'QueryCommand']);
    expect(await rawItem(userKey(me))).toBeUndefined();
    expect((await settings.getUserSettings(me)).types[0].enabled).toBe(true);
    expect((await settings.getUserSettings(other)).types[0].enabled).toBe(false);
  });
});

describe('notification settings: what the platform stored for a channel', () => {
  const PUSH = { state: 'configured', publicKey: 'key-1', contact: 'mailto:a@example.com' };

  it('gives an empty map where nothing is stored', async () => {
    const { settings, client } = setup();

    expect(await settings.getChannelSettings('push')).toEqual({});
    expect(client.requests).toEqual(['GetCommand']);
  });

  it('shows an administrator no record of a channel that does not show its settings', async () => {
    const { settings } = setup();

    // What the Slack set-up keeps on the item of the platform: internal
    // references that only its own routes may answer with.
    await settings.putChannelSettings(
      'email',
      { state: 'configured', revision: 3, connection: { secret: 'version-1' } },
      { actorId: 'admin-1' },
    );

    const platform = await settings.getPlatformSettings();
    expect(platform.channels).toEqual([
      channelView('push', 'not_configured'),
      channelView('email', 'configured'),
    ]);
    expect(JSON.stringify(platform)).not.toContain('version-1');
  });

  it('stores the state and the settings of a channel on an item that did not exist, with who set it and when', async () => {
    const { settings, client } = setup();

    const saved = await settings.putChannelSettings('push', PUSH, { actorId: 'admin-1' });

    expect(client.requests).toEqual(['UpdateCommand', 'UpdateCommand']);
    expect(await rawItem(PLATFORM_KEY)).toEqual({
      ...PLATFORM_KEY,
      recordVersion: 1,
      channels: { push: PUSH },
      updatedAt: T0,
      updatedBy: 'admin-1',
    });
    // An administrator sees the settings of the channel; a person its state.
    const { state: _, ...shown } = PUSH;
    expect(saved).toEqual({
      retentionDays: 30,
      retentionLimits: LIMITS,
      channels: [
        { ...channelView('push', 'configured'), settings: shown },
        channelView('email', 'not_configured'),
      ],
    });
    expect((await settings.getUserSettings(person())).channels).toEqual([
      channelView('push', 'configured'),
      channelView('email', 'not_configured'),
    ]);
    expect(await settings.getChannelSettings('push')).toEqual(PUSH);
  });

  it('replaces one channel and leaves the other channels and the retention period', async () => {
    const { settings } = setup();
    await settings.putPlatformSettings({ retentionDays: 14 }, { actorId: 'admin-1' });
    await settings.putChannelSettings('email', { state: 'error' }, { actorId: 'admin-1' });
    await settings.putChannelSettings('push', PUSH, { actorId: 'admin-1' });

    const saved = await settings.putChannelSettings(
      'push',
      { state: 'configured', publicKey: 'key-2' },
      { actorId: 'admin-2' },
    );

    expect(saved.retentionDays).toBe(14);
    expect((await rawItem(PLATFORM_KEY)).channels).toEqual({
      push: { state: 'configured', publicKey: 'key-2' },
      email: { state: 'error' },
    });
  });

  it('changes single fields of a channel and leaves the others', async () => {
    const { settings, client } = setup();
    await settings.putChannelSettings('push', PUSH, { actorId: 'admin-1' });
    client.reset();

    const saved = await settings.updateChannelSettings(
      'push',
      { contact: 'https://example.com/contact' },
      { actorId: 'admin-2' },
    );

    expect(client.requests).toEqual(['UpdateCommand']);
    expect(saved.channels[0].settings).toEqual({
      publicKey: 'key-1',
      contact: 'https://example.com/contact',
    });
    expect(await rawItem(PLATFORM_KEY)).toMatchObject({
      channels: { push: { ...PUSH, contact: 'https://example.com/contact' } },
      updatedBy: 'admin-2',
    });
  });

  it('changes nothing for a channel that has nothing stored', async () => {
    const { settings } = setup();
    await settings.putChannelSettings('email', { state: 'error' }, { actorId: 'admin-1' });

    expect(
      await settings.updateChannelSettings('push', { contact: 'x' }, { actorId: 'admin-1' }),
    ).toBeUndefined();
    expect(
      await setup().settings.updateChannelSettings('push', { contact: 'x' }, { actorId: 'a' }),
    ).toBeUndefined();
    expect((await rawItem(PLATFORM_KEY)).channels).toEqual({ email: { state: 'error' } });
  });

  it('gives a caller that asks with every notification the item read last, until it asks for a fresh one', async () => {
    const { settings, client, time } = setup();
    await settings.putChannelSettings('push', PUSH, { actorId: 'admin-1' });
    client.reset();

    expect(await settings.getChannelSettings('push', { fresh: false })).toEqual(PUSH);
    // Another instance of the platform changes the channel.
    await setup().settings.putChannelSettings(
      'push',
      { ...PUSH, publicKey: 'key-2' },
      { actorId: 'admin-1' },
    );
    expect((await settings.getChannelSettings('push', { fresh: false })).publicKey).toBe('key-1');
    expect(client.requests).toEqual(['GetCommand']);

    expect((await settings.getChannelSettings('push', { fresh: true })).publicKey).toBe('key-2');
    time.now += NOTIFICATION_PLATFORM_CACHE_MS;
    expect((await settings.getChannelSettings('push', { fresh: false })).publicKey).toBe('key-2');
    expect(client.requests).toEqual(['GetCommand', 'GetCommand', 'GetCommand']);
  });

  it('rejects a channel that is not registered and stores nothing', async () => {
    const { settings, client } = setup();

    for (const call of [
      () => settings.getChannelSettings('teams'),
      () => settings.putChannelSettings('teams', PUSH, { actorId: 'admin-1' }),
      () => settings.updateChannelSettings('teams', { contact: 'x' }, { actorId: 'admin-1' }),
    ]) {
      expect(await rejectionOf(call())).toMatchObject({
        code: NOTIFICATION_SETTINGS_VALIDATION_ERROR,
        field: 'channel',
        reason: 'unknown_channel',
      });
    }
    expect(client.requests).toEqual([]);
  });

  it('never overwrites an item of a record version it does not know', async () => {
    const { settings } = setup();
    await ddb.send(
      new PutCommand({ TableName: tableName, Item: { ...PLATFORM_KEY, recordVersion: 2 } }),
    );

    expect(
      await rejectionOf(settings.putChannelSettings('push', PUSH, { actorId: 'admin-1' })),
    ).toMatchObject({ code: NOTIFICATION_SETTINGS_VERSION_CONFLICT });
    expect(await rawItem(PLATFORM_KEY)).toEqual({ ...PLATFORM_KEY, recordVersion: 2 });
  });
});

describe('notification settings: a channel that needs no set-up', () => {
  // The registered channels: the in-app channel says it is configured by default.
  const withRegisteredChannels = () =>
    createNotificationSettings({ ddb, tableName, types, clock: () => T0 });

  it('is configured where the platform stored nothing, and reaches a person who never chose', async () => {
    const me = person();
    const settings = withRegisteredChannels();

    expect((await settings.getPlatformSettings()).channels).toEqual([
      expect.objectContaining({ id: 'in-app', state: 'configured' }),
      // Browser push needs a key pair, which nobody generated here.
      expect.objectContaining({ id: 'web-push', state: 'not_configured' }),
      expect.objectContaining({ id: 'slack', state: 'not_configured' }),
      expect.objectContaining({ id: 'teams', state: 'not_configured' }),
    ]);
    expect((await settings.getUserSettings(me)).types.map((type) => type.channels)).toEqual([
      ['in-app'],
      ['in-app'],
    ]);
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'in-app',
    ]);
    // A type that is off reaches nobody, on no channel.
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.quiet' })).toEqual([]);
  });

  it('can be chosen and left out by a person without a set-up by the platform', async () => {
    const me = person();
    const settings = withRegisteredChannels();

    await settings.putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: [] } },
    });
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([]);

    await settings.putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: ['in-app'] } },
    });
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'in-app',
    ]);
  });

  it('follows a state the platform stored for it', async () => {
    await setChannelStates({ 'in-app': 'not_configured' });
    const me = person();
    const settings = withRegisteredChannels();

    expect((await settings.getPlatformSettings()).channels[0].state).toBe('not_configured');
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([]);
  });
});

describe('notification settings: Microsoft Teams for a person', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111';
  const CLIENT = '22222222-2222-4222-8222-222222222222';
  const OTHER = '99999999-9999-4999-8999-999999999999';
  const OBJECT = '33333333-3333-4333-8333-333333333333';
  const bot = { state: 'configured', app: { tenantId: TENANT, clientId: CLIENT } };
  const account = { tenantId: TENANT, clientId: CLIENT, objectId: OBJECT };
  // The bot of the platform and the account a person linked through it.
  const withTeams = async (teams, teamsAccount) => {
    const me = person();
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { ...PLATFORM_KEY, recordVersion: 1, channels: { teams } },
      }),
    );
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { ...userKey(me), recordVersion: 1, teamsAccount },
      }),
    );
    return { me, settings: createNotificationSettings({ ddb, tableName, types, clock: () => T0 }) };
  };
  const teamsOf = async (settings, me) =>
    (await settings.getUserSettings(me)).channels.find(({ id }) => id === 'teams');
  const choosingTeams = { types: { 'test.loud': { enabled: true, channels: ['teams'] } } };

  it('is available to a person with a current link, who chooses it to get notifications on it', async () => {
    const { me, settings } = await withTeams(bot, account);

    expect(await teamsOf(settings, me)).toMatchObject({ state: 'configured' });
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'in-app',
    ]);

    await settings.putUserSettings(me, choosingTeams);

    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'teams',
    ]);
  });

  it.each([
    ['without a link', bot, undefined],
    ['with a link in another tenant', bot, { ...account, tenantId: OTHER }],
    ['with a link through another app', bot, { ...account, clientId: OTHER }],
    [
      'once the bot was replaced by another app',
      { ...bot, app: { tenantId: TENANT, clientId: OTHER } },
      account,
    ],
    ['while the bot is disconnected', { ...bot, state: 'not_configured' }, account],
  ])('is not available %s, and cannot be chosen', async (_, teams, teamsAccount) => {
    const { me, settings } = await withTeams(teams, teamsAccount);

    expect(await teamsOf(settings, me)).toMatchObject({ state: 'not_configured' });
    expect(await rejectionOf(settings.putUserSettings(me, choosingTeams))).toMatchObject({
      field: 'channels',
      reason: 'not_configured',
    });
  });

  it('is not delivered on any more once the link no longer matches the bot', async () => {
    const { me, settings } = await withTeams(bot, account);
    await settings.putUserSettings(me, choosingTeams);

    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...PLATFORM_KEY,
          recordVersion: 1,
          channels: { teams: { ...bot, app: { tenantId: TENANT, clientId: OTHER } } },
        },
      }),
    );

    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([]);
  });

  it('is among the channels of a space, with no channel ID until a Space Owner saves one', async () => {
    await setChannelStates({ teams: 'configured' });
    const settings = createNotificationSettings({ ddb, tableName, types, clock: () => T0 });

    const space = await settings.getSpaceSettings(randomUUID());

    expect(space.channels).toEqual([
      expect.objectContaining({
        id: 'teams',
        state: 'configured',
        channelId: '',
        destination: expect.objectContaining({ label: 'Microsoft Teams channel ID' }),
      }),
    ]);
  });
});

describe('notification settings: the channels a notification is delivered on', () => {
  it('reaches a person who never chose on the configured channels that are selected by default', async () => {
    await setChannelStates({ push: 'configured', email: 'configured' });
    const me = person();
    const { settings } = setup();

    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'push',
    ]);
    // The type is off by default.
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.quiet' })).toEqual([]);
  });

  it('follows a saved choice, as the settings the person sees do', async () => {
    await setChannelStates({ push: 'configured', email: 'configured' });
    const me = person();
    const { settings } = setup();

    const saved = await settings.putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: ['email'] } },
    });

    expect(saved.types[0].channels).toEqual(['email']);
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'email',
    ]);
  });

  it('delivers nothing for a type the person disabled, and keeps the chosen channels for later', async () => {
    await setChannelStates({ push: 'configured', email: 'configured' });
    const me = person();
    const { settings } = setup();

    const saved = await settings.putUserSettings(me, {
      types: { 'test.loud': { enabled: false, channels: ['email'] } },
    });

    expect(saved.types[0]).toMatchObject({ enabled: false, channels: ['email'] });
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([]);
  });

  it('does not deliver on a channel that is no longer configured, though an older choice names it', async () => {
    await setChannelStates({ push: 'configured', email: 'configured' });
    const me = person();
    await setup().settings.putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: ['push', 'email'] } },
    });
    await setChannelStates({ push: 'configured', email: 'error' });
    const { settings } = setup();

    expect((await settings.getUserSettings(me)).types[0].channels).toEqual(['push']);
    expect(await settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' })).toEqual([
      'push',
    ]);
  });

  it('stops delivering on a channel as soon as it is no longer configured, on a reader in use', async () => {
    await setChannelStates({ push: 'configured', email: 'configured' });
    const me = person();
    const { settings, client } = setup();
    const decide = () => settings.getDeliveryChannels({ userId: me, eventType: 'test.loud' });
    await settings.putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: ['push', 'email'] } },
    });
    // The reader now keeps the platform item for the retention period.
    await settings.retentionDays();
    expect(await decide()).toEqual(['push', 'email']);

    await setChannelStates({ push: 'configured', email: 'error' });
    client.reset();

    expect(await decide()).toEqual(['push']);
    expect(client.requests).toEqual(['GetCommand', 'GetCommand']);
    expect((await settings.getUserSettings(me)).types[0].channels).toEqual(['push']);
    // The retention period still comes from the item that was kept.
    client.reset();
    expect(await settings.retentionDays()).toBe(30);
    expect(client.requests).toEqual([]);
  });

  it('delivers nothing for a type that is not registered, without a request', async () => {
    const { settings, client } = setup();

    expect(
      await settings.getDeliveryChannels({ userId: person(), eventType: 'test.other' }),
    ).toEqual([]);
    expect(client.requests).toEqual([]);
  });
});

describe('notification settings: a channel that is configured after a person saved', () => {
  // The registered channels: in-app needs no set-up, browser push needs a key
  // pair. Each call reads the platform item anew, as another function would.
  const registered = () => createNotificationSettings({ ddb, tableName, types, clock: () => T0 });
  const deliveryChannels = (userId) =>
    registered().getDeliveryChannels({ userId, eventType: 'test.loud' });

  it('reaches a person on it by default: a save from before was no choice about it', async () => {
    const me = person();
    // The card sends the choice among the channels it offered: in-app alone.
    await registered().putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: ['in-app'] } },
    });
    expect((await rawItem(userKey(me))).types['test.loud'].channels).toEqual({ 'in-app': true });
    expect(await deliveryChannels(me)).toEqual(['in-app']);

    await setChannelStates({ 'web-push': 'configured' });

    expect(await deliveryChannels(me)).toEqual(['in-app', 'web-push']);
    expect((await registered().getUserSettings(me)).types[0].channels).toEqual([
      'in-app',
      'web-push',
    ]);
  });

  it('keeps a channel off that the person took off before, and stays off once they take the new one off', async () => {
    const me = person();
    await registered().putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: [] } },
    });
    await setChannelStates({ 'web-push': 'configured' });
    expect(await deliveryChannels(me)).toEqual(['web-push']);

    // Now both were offered, and the person chose neither.
    await registered().putUserSettings(me, {
      types: { 'test.loud': { enabled: true, channels: [] } },
    });

    expect((await rawItem(userKey(me))).types['test.loud'].channels).toEqual({
      'in-app': false,
      'web-push': false,
    });
    expect(await deliveryChannels(me)).toEqual([]);
  });

  it.each([
    ['names in-app', ['in-app'], ['in-app', 'web-push']],
    ['names no channel', [], ['web-push']],
    ['names both', ['in-app', 'web-push'], ['in-app', 'web-push']],
  ])(
    'reads an item from before, which holds a list that %s, as no choice about a channel that needs a set-up',
    async (_case, list, delivered) => {
      const me = person();
      await ddb.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            ...userKey(me),
            recordVersion: 1,
            types: { 'test.loud': { enabled: true, channels: list } },
            updatedAt: T0,
          },
        }),
      );
      // While browser push is not configured, the list is all there is.
      expect(await deliveryChannels(me)).toEqual(list.filter((channel) => channel === 'in-app'));

      await setChannelStates({ 'web-push': 'configured' });

      expect(await deliveryChannels(me)).toEqual(delivered);
    },
  );
});

describe('notification settings: the people who get a notification of a type', () => {
  it('keeps everybody for a type that is on by default, and nobody for one that is off, until somebody chooses', async () => {
    const { settings } = setup();
    const [ada, grace] = [person(), person()];

    expect(
      await settings.enabledRecipients({ userIds: [ada, grace], eventType: 'test.loud' }),
    ).toEqual([ada, grace]);
    expect(
      await settings.enabledRecipients({ userIds: [ada, grace], eventType: 'test.quiet' }),
    ).toEqual([]);
  });

  it('leaves out a person who switched the type off, and keeps one who switched it on', async () => {
    const { settings } = setup();
    const [ada, grace, edsger] = [person(), person(), person()];
    await settings.putUserSettings(ada, {
      types: { 'test.loud': { enabled: false }, 'test.quiet': { enabled: true } },
    });
    await settings.putUserSettings(grace, { types: { 'test.loud': { enabled: true } } });

    const userIds = [ada, grace, edsger, ada];
    expect(await settings.enabledRecipients({ userIds, eventType: 'test.loud' })).toEqual([
      grace,
      edsger,
    ]);
    expect(await settings.enabledRecipients({ userIds, eventType: 'test.quiet' })).toEqual([ada]);
  });

  it('reads 250 people in three requests', async () => {
    const { settings, client } = setup();
    const userIds = Array.from({ length: 250 }, person);
    await settings.putUserSettings(userIds[120], { types: { 'test.loud': { enabled: false } } });
    client.reset();

    const enabled = await settings.enabledRecipients({ userIds, eventType: 'test.loud' });

    expect(enabled).toHaveLength(249);
    expect(enabled).not.toContain(userIds[120]);
    expect(client.requests).toEqual(['BatchGetCommand', 'BatchGetCommand', 'BatchGetCommand']);
  });

  it('gives nobody for a type that is not registered, without a request', async () => {
    const { settings, client } = setup();

    expect(
      await settings.enabledRecipients({ userIds: [person()], eventType: 'test.gone' }),
    ).toEqual([]);
    expect(client.requests).toEqual([]);
  });

  it('fails when the settings cannot be read', async () => {
    const { settings } = setup({ failing: ['BatchGetCommand'] });

    expect(
      await rejectionOf(
        settings.enabledRecipients({ userIds: [person()], eventType: 'test.loud' }),
      ),
    ).toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'enabledRecipients',
    });
  });
});

describe('notification settings: the retention period for the notification store', () => {
  it('reads the period once and works with it until it is five minutes old', async () => {
    const { settings, client, time } = setup();
    await setup().settings.putPlatformSettings({ retentionDays: 14 }, { actorId: 'admin-1' });

    expect(await Promise.all([settings.retentionDays(), settings.retentionDays()])).toEqual([
      14, 14,
    ]);
    await setup().settings.putPlatformSettings({ retentionDays: 60 }, { actorId: 'admin-1' });
    time.now = T0 + NOTIFICATION_PLATFORM_CACHE_MS - 1;
    expect(await settings.retentionDays()).toBe(14);
    expect(client.requests).toEqual(['GetCommand']);

    time.now = T0 + NOTIFICATION_PLATFORM_CACHE_MS;
    expect(await settings.retentionDays()).toBe(60);
    expect(client.requests).toEqual(['GetCommand', 'GetCommand']);
  });

  it('gives the default period while none is stored, and the new one at once where it was set', async () => {
    const { settings } = setup();

    expect(await settings.retentionDays()).toBe(30);
    await settings.putPlatformSettings({ retentionDays: 7 }, { actorId: 'admin-1' });
    expect(await settings.retentionDays()).toBe(7);
  });

  it('does not keep a read that failed', async () => {
    const client = countingClient();
    let failing = true;
    const settings = createNotificationSettings({
      ddb: {
        send: (command) =>
          failing ? Promise.reject(new Error('storage is unavailable')) : client.send(command),
      },
      tableName,
      types,
      channels,
      clock: () => T0,
    });

    expect(await rejectionOf(settings.retentionDays())).toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'readRetention',
    });
    failing = false;
    expect(await settings.retentionDays()).toBe(30);
  });
});

describe('notification settings: an item of an unknown record version', () => {
  const futurePlatform = { ...PLATFORM_KEY, recordVersion: 2, retention: { days: 3 } };

  it('counts as not stored and is not overwritten on the platform level', async () => {
    await ddb.send(new PutCommand({ TableName: tableName, Item: futurePlatform }));
    const { settings } = setup();

    expect((await settings.getPlatformSettings()).retentionDays).toBe(30);
    expect(await settings.retentionDays()).toBe(30);
    expect(
      await rejectionOf(
        settings.putPlatformSettings({ retentionDays: 14 }, { actorId: 'admin-1' }),
      ),
    ).toMatchObject({ code: NOTIFICATION_SETTINGS_VERSION_CONFLICT, operation: 'putPlatform' });
    expect(await rawItem(PLATFORM_KEY)).toEqual(futurePlatform);
  });

  it('counts as not stored and is not overwritten for a person', async () => {
    const me = person();
    const future = {
      ...userKey(me),
      recordVersion: 2,
      choices: [{ type: 'test.loud', on: false }],
    };
    await ddb.send(new PutCommand({ TableName: tableName, Item: future }));
    const { settings } = setup();

    expect((await settings.getUserSettings(me)).types[0].enabled).toBe(true);
    expect(await settings.enabledRecipients({ userIds: [me], eventType: 'test.loud' })).toEqual([
      me,
    ]);
    expect(
      await rejectionOf(
        settings.putUserSettings(me, { types: { 'test.loud': { enabled: false } } }),
      ),
    ).toMatchObject({ code: NOTIFICATION_SETTINGS_VERSION_CONFLICT, operation: 'putUser' });
    expect(await rawItem(userKey(me))).toEqual(future);
  });
});

describe('notification settings: construction and failures', () => {
  it('needs a client and a table', () => {
    expect(() => createNotificationSettings({ tableName })).toThrow(/ddb required/);
    expect(() => createNotificationSettings({ ddb, tableName: '' })).toThrow(/tableName required/);
  });

  it('names the operation of a request that failed, and nothing of the request', async () => {
    const me = person();
    const { settings } = setup({ failing: ['GetCommand'] });

    const error = await rejectionOf(settings.getUserSettings(me));

    expect(error).toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'getUser',
    });
    expect(error.message).not.toContain(me);
  });
});
