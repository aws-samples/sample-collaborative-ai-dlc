import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createSlackSettings } from '../slack.js';
import { createSlackStore } from '../../shared/slack/store.js';
import { createSlackClient, SlackSettingsError } from '../../shared/slack/client.js';
import { createNotificationSettingsService } from '../index.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import { createMembershipStore, membershipKey } from '../../shared/space-membership.js';
import {
  cleanup,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';

const KEY = { pk: 'platform', sk: 'settings' };
const REDIRECT = 'https://platform.example.com/slack/callback';
const actor = 'admin-1';
let tableName, accessTable;
beforeAll(async () => {
  requireDynamoDbLocal();
  [tableName, accessTable] = await Promise.all([
    createNotificationSettingsTable(),
    createNotificationSettingsTable(),
  ]);
});
afterAll(cleanup);
beforeEach(async () => {
  await ddb.send(new DeleteCommand({ TableName: tableName, Key: KEY }));
});
const raw = async () =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key: KEY, ConsistentRead: true }))).Item;

function setup() {
  const time = { now: 1_800_000_000_000 };
  const versions = new Map();
  const secrets = {
    send: vi.fn(async (command) => {
      const { SecretId, VersionId, ClientRequestToken, SecretString } = command.input;
      if (command.constructor.name === 'PutSecretValueCommand') {
        versions.set(`${SecretId}/${ClientRequestToken}`, SecretString);
        return { VersionId: ClientRequestToken };
      }
      const value = versions.get(`${SecretId}/${VersionId}`);
      if (!value) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
      return { SecretString: value };
    }),
  };
  const database = { send: vi.fn((command) => ddb.send(command)) };
  const store = createSlackStore({
    ddb: database,
    secrets,
    tableName,
    appSecretId: 'app-secret',
    tokenSecretId: 'token-secret',
    clock: () => time.now,
  });
  const client = {
    exchange: vi.fn(async () => ({
      accessToken: 'test-access',
      appId: 'A123',
      botUserId: 'U123',
      workspace: { id: 'T123', name: 'Test workspace' },
    })),
    check: vi.fn(async () => ({ workspaceId: 'T123', botUserId: 'U123' })),
    refresh: vi.fn(async () => ({
      accessToken: 'replacement-access',
      refreshToken: 'replacement-refresh',
      expiresIn: 43200,
    })),
  };
  const settings = createSlackSettings({
    store,
    client,
    redirectUri: REDIRECT,
    clock: () => time.now,
  });
  const saveApp = () =>
    settings.saveApp(
      { revision: 0, clientId: '123.456', clientSecret: 'test-client-secret' },
      actor,
    );
  const authorize = async () => {
    const { revision } = await settings.get();
    const { url } = await settings.authorize({ revision }, actor);
    return new URL(url).searchParams.get('state');
  };
  const install = async ({ rotating = false } = {}) => {
    await saveApp();
    if (rotating)
      client.exchange.mockResolvedValueOnce({
        accessToken: 'test-access',
        refreshToken: 'test-refresh',
        expiresIn: 43200,
        appId: 'A123',
        botUserId: 'U123',
        workspace: { id: 'T123', name: 'Test workspace' },
      });
    return settings.callback({ state: await authorize(), code: 'test-code' }, actor);
  };
  return {
    time,
    versions,
    secrets,
    database,
    store,
    client,
    settings,
    saveApp,
    authorize,
    install,
  };
}

describe('Slack platform connection', () => {
  it('keeps the signing secret of an app until another one is saved, and never shows it', async () => {
    const s = setup();
    const save = (revision, fields) =>
      s.settings.saveApp(
        { revision, clientId: '123.456', clientSecret: 'test-client-secret', ...fields },
        actor,
      );
    const stored = async () => {
      const { app } = await s.store.read();
      return s.store.readSecret('app', app.secretVersion);
    };
    expect((await save(0, {})).repliesEnabled).toBe(false);
    const enabled = await save(1, { signingSecret: 'test-signing-secret' });
    expect(enabled.repliesEnabled).toBe(true);
    expect(JSON.stringify([enabled, await raw()])).not.toContain('test-signing-secret');
    expect((await save(2, { clientSecret: 'rotated' })).repliesEnabled).toBe(true);
    expect(await stored()).toMatchObject({
      clientSecret: 'rotated',
      signingSecret: 'test-signing-secret',
    });
    // Another app signs with another secret.
    expect((await save(3, { clientId: '789.012' })).repliesEnabled).toBe(false);
    expect(await stored()).not.toHaveProperty('signingSecret');
  });

  it('makes Slack available to spaces after installation and restores their choices after reconnecting', async () => {
    const s = setup();
    const spaceId = randomUUID();
    const owner = 'space-owner';
    await ddb.send(
      new PutCommand({
        TableName: accessTable,
        Item: { ...membershipKey(spaceId, owner), userId: owner, membershipRole: 'owner' },
      }),
    );
    const settings = createNotificationSettings({ ddb, tableName, accessTable });
    const service = createNotificationSettingsService({
      settings,
      slack: s.settings,
      memberships: createMembershipStore({ ddb, accessTable }),
      logger: { info: vi.fn(), error: vi.fn() },
    });
    const call = (method, path, body, userId = actor) =>
      service(
        {
          httpMethod: method,
          path,
          body: JSON.stringify(body),
          requestContext: {
            authorizer: {
              claims: {
                sub: userId,
                'cognito:groups': userId === actor ? 'platform-admin' : '',
              },
            },
          },
        },
        (status, result) => ({ status, body: result }),
        userId,
      );
    const spacePath = `/projects/${spaceId}/notification-settings`;
    const slackPath = '/admin/notification-settings/slack';
    const readSpace = async () => (await call('GET', spacePath, undefined, owner)).body;
    const connect = async (revision) => {
      const auth = await call('POST', `${slackPath}/authorize`, { revision });
      expect(auth.status).toBe(200);
      const state = new URL(auth.body.url).searchParams.get('state');
      const installed = await call('POST', `${slackPath}/callback`, { state, code: 'test-code' });
      expect(installed.status).toBe(200);
      return installed.body;
    };
    expect((await readSpace()).channels).toEqual([]);
    expect(
      (
        await call('PUT', `${slackPath}/app`, {
          revision: 0,
          clientId: '123.456',
          clientSecret: 'test-client-secret',
        })
      ).status,
    ).toBe(200);
    expect((await readSpace()).channels).toEqual([]);
    const installed = await connect(1);
    expect((await readSpace()).channels).toEqual([
      expect.objectContaining({
        id: 'slack',
        state: 'configured',
        channelId: '',
      }),
    ]);
    const choices = {
      types: { 'gate.pending': { enabled: true, channels: ['slack'] } },
      channels: { slack: { channelId: 'C123' } },
    };
    // Admin access alone does not grant permission to save space settings.
    expect((await call('PUT', spacePath, choices)).status).toBe(403);
    expect((await call('PUT', spacePath, choices, owner)).status).toBe(200);
    const saved = await readSpace();
    expect(
      (await call('GET', '/users/me/notification-settings', undefined, owner)).body.channels.map(
        ({ id, state }) => ({ id, state }),
      ),
    ).toEqual([
      { id: 'in-app', state: 'configured' },
      { id: 'web-push', state: 'not_configured' },
      { id: 'slack', state: 'not_configured' },
      { id: 'teams', state: 'not_configured' },
    ]);
    const destinations = () =>
      settings.getSpaceDeliveryDestinations({
        spaceId,
        eventType: 'gate.pending',
      });
    expect(await destinations()).toEqual([{ channel: 'slack', channelId: 'C123' }]);

    s.client.check.mockRejectedValueOnce(
      new SlackSettingsError(400, 'token_revoked', 'Reconnect.', { permanent: true }),
    );
    const checked = await call('POST', `${slackPath}/check`, { revision: installed.revision });
    expect(checked.body.state).toBe('error');
    expect((await readSpace()).channels).toEqual([]);
    expect(await destinations()).toEqual([]);
    const disconnected = await call('DELETE', slackPath, { revision: installed.revision });
    expect(disconnected.status).toBe(200);
    expect((await readSpace()).types).toEqual(saved.types);
    expect((await call('PUT', spacePath, choices, owner)).status).toBe(400);
    await connect(disconnected.body.revision);
    expect(await readSpace()).toEqual(saved);
    expect(await destinations()).toEqual([{ channel: 'slack', channelId: 'C123' }]);
  });

  it('keeps app setup separate from installation and never returns credentials', async () => {
    const s = setup();
    expect(await s.settings.get()).toMatchObject({
      revision: 0,
      state: 'not_configured',
      appConfigured: false,
      redirectUri: REDIRECT,
    });
    const saved = await s.saveApp();
    expect(saved).toMatchObject({
      revision: 1,
      state: 'not_configured',
      appConfigured: true,
      workspace: null,
    });
    const state = await s.authorize();
    const connected = await s.settings.callback({ state, code: 'test-code' }, actor);
    expect(connected).toMatchObject({
      revision: 2,
      state: 'configured',
      workspace: { id: 'T123', name: 'Test workspace' },
    });
    expect(s.client.exchange).toHaveBeenCalledWith(
      { clientId: '123.456', clientSecret: 'test-client-secret' },
      'test-code',
      REDIRECT,
    );
    expect(JSON.stringify(await raw())).not.toContain('test-client-secret');
    expect(JSON.stringify(await raw())).not.toContain('test-access');
    expect(JSON.stringify(connected)).not.toMatch(/secretVersion|test-client-secret|test-access/);
    const mine = await createNotificationSettings({ ddb, tableName }).getUserSettings('person');
    expect(mine.channels.map(({ id }) => id)).toEqual(['in-app', 'web-push', 'slack', 'teams']);
    await expect(
      createNotificationSettings({ ddb, tableName }).putUserSettings('person', {
        types: { 'discussion.mention': { enabled: true, channels: ['slack'] } },
      }),
    ).rejects.toMatchObject({ reason: 'not_configured' });
  });

  it('uses only bot scopes and the server callback in the authorization URL', async () => {
    const s = setup();
    await s.saveApp();
    const { url } = await s.settings.authorize({ revision: 1 }, actor);
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(parsed.searchParams.get('scope')).toBe('chat:write');
    const { revision } = await s.settings.get();
    const typed = await s.settings.authorize({ revision, typedReplies: true }, actor);
    expect(new URL(typed.url).searchParams.get('scope')).toBe('chat:write,im:history');
    expect(parsed.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(parsed.searchParams.has('user_scope')).toBe(false);
    expect(parsed.searchParams.get('state')).toHaveLength(64);
    await expect(
      s.settings.authorize({ revision: 1, redirectUri: 'https://evil.example' }, actor),
    ).rejects.toMatchObject({ status: 400 });
  });

  it.each(['wrong admin', 'expired', 'replayed', 'app changed', 'disconnected'])(
    'rejects a %s OAuth attempt before contacting Slack',
    async (scenario) => {
      const s = setup();
      await s.saveApp();
      const state = await s.authorize();
      if (scenario === 'expired') s.time.now += 600_001;
      if (scenario === 'replayed') await s.settings.callback({ state, code: 'first' }, actor);
      if (scenario === 'app changed')
        await s.settings.saveApp(
          { revision: 1, clientId: '123.456', clientSecret: 'updated-client-secret' },
          actor,
        );
      if (scenario === 'disconnected') await s.settings.disconnect({ revision: 1 }, actor);
      s.client.exchange.mockClear();
      await expect(
        s.settings.callback(
          { state, code: 'test-code' },
          scenario === 'wrong admin' ? 'admin-2' : actor,
        ),
      ).rejects.toMatchObject({
        status: 409,
        ...(['wrong admin', 'expired', 'replayed'].includes(scenario)
          ? { message: expect.stringContaining('Start Add to Slack again') }
          : {}),
      });
      expect(s.client.exchange).not.toHaveBeenCalled();
    },
  );

  it('does not publish an installation if app credentials change during the exchange', async () => {
    const s = setup();
    await s.saveApp();
    const state = await s.authorize();
    s.client.check.mockImplementationOnce(async () => {
      await s.settings.saveApp(
        { revision: 1, clientId: '123.456', clientSecret: 'updated-client-secret' },
        actor,
      );
      return { workspaceId: 'T123', botUserId: 'U123' };
    });
    await expect(s.settings.callback({ state, code: 'test-code' }, actor)).rejects.toMatchObject({
      status: 409,
    });
    expect(await s.settings.get()).toMatchObject({ state: 'not_configured', workspace: null });
  });

  it('refuses a different workspace without replacing the working connection', async () => {
    const s = setup();
    await s.install();
    const state = await s.authorize();
    s.client.exchange.mockResolvedValueOnce({
      accessToken: 'other-access',
      appId: 'A123',
      botUserId: 'U999',
      workspace: { id: 'T999', name: 'Other' },
    });
    await expect(s.settings.callback({ state, code: 'test-code' }, actor)).rejects.toMatchObject({
      status: 400,
    });
    expect(await s.settings.get()).toMatchObject({
      state: 'configured',
      workspace: { id: 'T123' },
    });
  });

  it('preserves retention and other providers on save and disconnect', async () => {
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...KEY,
          recordVersion: 1,
          retentionDays: 45,
          channels: { push: { state: 'configured' } },
        },
      }),
    );
    const s = setup();
    await s.install();
    const disconnected = await s.settings.disconnect({ revision: 2 }, actor);
    expect(disconnected).toMatchObject({
      state: 'not_configured',
      appConfigured: true,
      workspace: null,
    });
    expect(await raw()).toMatchObject({
      retentionDays: 45,
      channels: { push: { state: 'configured' } },
    });
    expect(s.versions.size).toBe(2); // Disconnect changes platform use, not Slack authorization.
    await createNotificationSettings({ ddb, tableName }).putPlatformSettings(
      { retentionDays: 14 },
      { actorId: actor },
    );
    expect(await s.settings.get()).toEqual(disconnected);
  });

  it('refuses unknown platform record versions', async () => {
    await ddb.send(
      new PutCommand({ TableName: tableName, Item: { ...KEY, recordVersion: 99, future: true } }),
    );
    const s = setup();
    await expect(s.saveApp()).rejects.toMatchObject({ status: 409 });
    expect(s.secrets.send).not.toHaveBeenCalled();
    expect(await raw()).toEqual({ ...KEY, recordVersion: 99, future: true });
  });

  it('checks a saved token without making personal Slack available or changing the admin revision', async () => {
    const s = setup();
    await s.install();
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
      state: 'configured',
      revision: 2,
      issue: null,
    });
    s.client.check.mockRejectedValueOnce(
      new SlackSettingsError(503, 'SLACK_UNAVAILABLE', 'Try again.'),
    );
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
      state: 'configured',
      issue: { code: 'SLACK_UNAVAILABLE' },
    });
    s.client.check.mockRejectedValueOnce(
      new SlackSettingsError(400, 'token_revoked', 'Reconnect.', { permanent: true }),
    );
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
      state: 'error',
      issue: { code: 'token_revoked' },
    });
  });

  it('refreshes both tokens using current app credentials without changing the admin revision', async () => {
    const s = setup();
    await s.install({ rotating: true });
    await s.settings.saveApp(
      { revision: 2, clientId: '123.456', clientSecret: 'updated-client-secret' },
      actor,
    );
    s.time.now += 43200_000;
    expect(await s.settings.check({ revision: 3 }, actor)).toMatchObject({
      state: 'configured',
      revision: 3,
    });
    expect(s.client.refresh).toHaveBeenCalledExactlyOnceWith(
      { clientId: '123.456', clientSecret: 'updated-client-secret' },
      'test-refresh',
    );
    const saved = await s.store.read();
    expect(await s.store.readSecret('token', saved.connection.secretVersion)).toMatchObject({
      accessToken: 'replacement-access',
      refreshToken: 'replacement-refresh',
    });
  });

  it('prevents two workers from consuming the same refresh token', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    let finish;
    let entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    s.client.refresh.mockImplementationOnce(() => {
      entered();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const first = s.settings.check({ revision: 2 }, actor);
    await started;
    await expect(s.settings.check({ revision: 2 }, actor)).rejects.toMatchObject({
      code: 'SLACK_REFRESH_IN_PROGRESS',
    });
    finish({
      accessToken: 'replacement-access',
      refreshToken: 'replacement-refresh',
      expiresIn: 43200,
    });
    await first;
    expect(s.client.refresh).toHaveBeenCalledTimes(1);
  });

  it('allows retry after correcting an app secret without losing the installed workspace', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    s.client.refresh.mockRejectedValueOnce(
      new SlackSettingsError(400, 'bad_client_secret', 'Check the Slack app Client Secret.'),
    );
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
      state: 'configured',
      issue: { code: 'bad_client_secret' },
    });
    expect(await s.settings.get()).toMatchObject({
      state: 'configured',
      workspace: { id: 'T123' },
      revision: 2,
    });
    await s.settings.saveApp(
      { revision: 2, clientId: '123.456', clientSecret: 'corrected-client-secret' },
      actor,
    );
    expect(await s.settings.check({ revision: 3 }, actor)).toMatchObject({
      state: 'configured',
      issue: null,
    });
    expect(s.client.refresh).toHaveBeenLastCalledWith(
      { clientId: '123.456', clientSecret: 'corrected-client-secret' },
      'test-refresh',
    );
  });

  it('never replays a refresh whose result is uncertain', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    s.client.refresh.mockRejectedValueOnce(
      new SlackSettingsError(503, 'SLACK_UNAVAILABLE', 'Try again.', { uncertain: true }),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
        state: 'error',
        issue: { code: 'SLACK_RECONNECT_REQUIRED' },
      });
    }
    expect(s.client.refresh).toHaveBeenCalledTimes(1);
    expect(await s.settings.get()).toMatchObject({ state: 'error' });
  });

  it('retries an uncertain secret write with the same replacement and version', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    const send = s.secrets.send.getMockImplementation();
    s.secrets.send.mockImplementationOnce(send); // Read installed token.
    s.secrets.send.mockImplementationOnce(send); // Read app credentials.
    s.secrets.send.mockImplementationOnce(async (command) => {
      await send(command);
      throw new Error('response lost after secret was stored');
    });
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({ state: 'configured' });
    const writes = s.secrets.send.mock.calls
      .map(([command]) => command.input)
      .filter((input) => input.SecretId === 'token-secret' && input.SecretString);
    expect(writes).toHaveLength(3); // Installation, refresh write, same write retried.
    expect(writes[1]).toEqual(writes[2]);
    expect(s.client.refresh).toHaveBeenCalledTimes(1);
  });

  it('recovers a token version written before a crashed refresh without exchanging again', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    const initial = await s.store.read();
    const version = randomUUID();
    await s.store.save(
      initial,
      {
        ...initial,
        refresh: { owner: 'dead-worker', secretVersion: version, until: s.time.now - 1 },
      },
      actor,
      { bumpRevision: false },
    );
    await s.store.writeSecret(
      'token',
      {
        accessToken: 'recovered-access',
        refreshToken: 'recovered-refresh',
        expiresAt: s.time.now + 43200_000,
      },
      version,
    );
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
      state: 'configured',
      revision: 2,
    });
    expect(s.client.refresh).not.toHaveBeenCalled();
    expect(s.client.check).toHaveBeenLastCalledWith('recovered-access');
  });

  it('recovers after the real refresh path writes its secret but fails the final database write', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    const oldVersion = (await s.store.read()).connection.secretVersion;
    let failed = false;
    s.database.send.mockImplementation(async (command) => {
      const next = command.input.ExpressionAttributeValues?.[':next'];
      if (
        !failed &&
        next?.connection?.secretVersion !== oldVersion &&
        next?.connection &&
        !next.refresh
      ) {
        failed = true;
        throw new Error('database write unavailable');
      }
      return ddb.send(command);
    });
    await expect(s.settings.check({ revision: 2 }, actor)).rejects.toThrow(
      'database write unavailable',
    );
    expect((await s.store.read()).refresh).toBeDefined();
    s.time.now += 60_001;
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({ state: 'configured' });
    expect(s.client.refresh).toHaveBeenCalledTimes(1);
    expect(s.client.check).toHaveBeenLastCalledWith('replacement-access');
    expect((await s.store.read()).refresh).toBeUndefined();
  });

  it.each(['app', 'authorize', 'callback'])(
    'recovers an expired refresh claim before %s',
    async (operation) => {
      const s = setup();
      await s.install({ rotating: true });
      const state = await s.authorize();
      const initial = await s.store.read();
      await s.store.save(
        initial,
        {
          ...initial,
          refresh: { owner: 'dead-worker', secretVersion: randomUUID(), until: s.time.now - 1 },
        },
        actor,
        { bumpRevision: false },
      );
      if (operation === 'app') {
        await s.settings.saveApp(
          { revision: 2, clientId: '123.456', clientSecret: 'updated-client-secret' },
          actor,
        );
      } else if (operation === 'authorize') {
        expect(await s.settings.authorize({ revision: 2 }, actor)).toHaveProperty('url');
      } else {
        expect(await s.settings.callback({ state, code: 'new-code' }, actor)).toMatchObject({
          state: 'configured',
        });
      }
      expect((await s.store.read()).refresh).toBeUndefined();
      expect(s.client.refresh).not.toHaveBeenCalled();
    },
  );

  it('requires reconnect after an expired refresh claim with no durable replacement', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    const initial = await s.store.read();
    await s.store.save(
      initial,
      {
        ...initial,
        refresh: { owner: 'dead-worker', secretVersion: randomUUID(), until: s.time.now - 1 },
      },
      actor,
      { bumpRevision: false },
    );
    expect(await s.settings.check({ revision: 2 }, actor)).toMatchObject({
      state: 'error',
      issue: { code: 'SLACK_RECONNECT_REQUIRED' },
    });
    expect(s.client.refresh).not.toHaveBeenCalled();
    expect(await s.settings.get()).toMatchObject({ state: 'error' });
  });

  it('does not let a running refresh reconnect a disconnected workspace', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    s.client.refresh.mockImplementationOnce(async () => {
      await s.settings.disconnect({ revision: 2 }, actor);
      return { accessToken: 'late-access', refreshToken: 'late-refresh', expiresIn: 43200 };
    });
    await expect(s.settings.check({ revision: 2 }, actor)).rejects.toMatchObject({ status: 409 });
    expect(await s.settings.get()).toMatchObject({ state: 'not_configured', workspace: null });
  });

  it('preserves a new installation when a disconnected workspace has a refresh still running', async () => {
    const s = setup();
    await s.install({ rotating: true });
    s.time.now += 43200_000;
    s.client.refresh.mockImplementationOnce(async () => {
      await s.settings.disconnect({ revision: 2 }, actor);
      await s.settings.callback({ state: await s.authorize(), code: 'new-code' }, actor);
      return { accessToken: 'late-access', refreshToken: 'late-refresh', expiresIn: 43200 };
    });
    await expect(s.settings.check({ revision: 2 }, actor)).rejects.toMatchObject({ status: 409 });
    expect(await s.settings.get()).toMatchObject({ revision: 4, state: 'configured' });
    const state = await s.store.read();
    expect(await s.store.readSecret('token', state.connection.secretVersion)).toMatchObject({
      accessToken: 'test-access',
    });
  });
});

describe('Slack admin authorization and safe failures', () => {
  it('rejects a missing authenticated identity before accessing Slack settings', async () => {
    const slack = { get: vi.fn() };
    const service = createNotificationSettingsService({
      slack,
      logger: { info: vi.fn(), error: vi.fn() },
    });
    expect(
      await service(
        { httpMethod: 'GET', path: '/admin/notification-settings/slack' },
        (status, body) => ({ status, body }),
      ),
    ).toMatchObject({ status: 401 });
    expect(slack.get).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', ''],
    ['PUT', '/app'],
    ['POST', '/authorize'],
    ['POST', '/callback'],
    ['POST', '/check'],
    ['DELETE', ''],
  ])('rejects a non-admin on %s /slack%s before any service call', async (httpMethod, suffix) => {
    const slack = {
      get: vi.fn(),
      saveApp: vi.fn(),
      authorize: vi.fn(),
      callback: vi.fn(),
      check: vi.fn(),
      disconnect: vi.fn(),
    };
    const service = createNotificationSettingsService({
      slack,
      logger: { info: vi.fn(), error: vi.fn() },
    });
    const answer = await service(
      {
        httpMethod,
        path: `/admin/notification-settings/slack${suffix}`,
        body: '{}',
        requestContext: { authorizer: { claims: { sub: 'space-owner', 'cognito:groups': '' } } },
      },
      (status, body) => ({ status, body }),
      'space-owner',
    );
    expect(answer.status).toBe(403);
    for (const method of Object.values(slack)) expect(method).not.toHaveBeenCalled();
  });

  it('does not log a raw storage error or credential-bearing request', async () => {
    const logger = { info: vi.fn(), error: vi.fn() };
    const slack = { saveApp: vi.fn().mockRejectedValue(new Error('test-client-secret')) };
    const service = createNotificationSettingsService({ slack, logger });
    const answer = await service(
      {
        httpMethod: 'PUT',
        path: '/admin/notification-settings/slack/app',
        body: JSON.stringify({ clientSecret: 'test-client-secret' }),
        requestContext: { authorizer: { claims: { 'cognito:groups': '[platform-admin]' } } },
      },
      (status, body) => ({ status, body }),
      actor,
    );
    expect(answer.status).toBe(500);
    expect(JSON.stringify([answer, logger.error.mock.calls])).not.toContain('test-client-secret');
  });
});

describe('Slack API adapter', () => {
  const reply = (body, scopes = 'chat:write', status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'x-oauth-scopes': scopes },
    });
  it('uses form-encoded server authentication and never follows redirects', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      reply({
        ok: true,
        access_token: 'test-access',
        token_type: 'bot',
        scope: 'chat:write',
        app_id: 'A123',
        bot_user_id: 'U123',
        team: { id: 'T123', name: 'Test' },
      }),
    );
    const client = createSlackClient({ fetchImpl });
    await client.exchange(
      { clientId: '123.456', clientSecret: 'test-client-secret' },
      'a+b',
      REDIRECT,
    );
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://slack.com/api/oauth.v2.access');
    expect(options.redirect).toBe('error');
    expect(options.headers.Authorization).toMatch(/^Basic /);
    expect(new URLSearchParams(options.body).get('code')).toBe('a+b');
    expect(new URLSearchParams(options.body).get('redirect_uri')).toBe(REDIRECT);
    expect(options.body).not.toContain('test-client-secret');
  });
  it.each([
    ['a user token', { token_type: 'user' }],
    ['missing scope', { scope: 'channels:read' }],
    ['organization installation', { is_enterprise_install: true }],
    ['incomplete refresh', { expires_in: 43200 }],
  ])('rejects %s', async (_name, extra) => {
    const client = createSlackClient({
      fetchImpl: vi.fn().mockResolvedValue(
        reply({
          ok: true,
          access_token: 'test-access',
          token_type: 'bot',
          scope: 'chat:write',
          app_id: 'A123',
          bot_user_id: 'U123',
          team: { id: 'T123' },
          ...extra,
        }),
      ),
    });
    await expect(
      client.exchange({ clientId: '123.456', clientSecret: 'test-secret' }, 'code', REDIRECT),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('does not expose provider error text or transport errors', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(reply({ ok: false, error: 'test-secret-from-provider' }))
      .mockRejectedValueOnce(new Error('test-secret-from-transport'));
    const client = createSlackClient({ fetchImpl });
    for (let i = 0; i < 2; i++) {
      await expect(client.check('test-access')).rejects.toMatchObject({
        code: 'SLACK_UNAVAILABLE',
      });
    }
  });
  it('requires the bot identity and chat:write when checking authentication', async () => {
    const client = createSlackClient({
      fetchImpl: vi.fn().mockResolvedValue(
        reply(
          {
            ok: true,
            bot_id: 'B123',
            user_id: 'U123',
            team_id: 'T123',
          },
          'channels:read',
        ),
      ),
    });
    await expect(client.check('test-access')).rejects.toMatchObject({ code: 'missing_scope' });
  });

  it.each([{ expires_in: 43200 }, {}])(
    'requires reconnect when Slack consumes a refresh token but returns an unusable replacement %j',
    async (extra) => {
      const client = createSlackClient({
        fetchImpl: vi.fn().mockResolvedValue(
          reply({
            ok: true,
            token_type: 'bot',
            access_token: 'replacement-access',
            scope: 'chat:write',
            ...extra,
          }),
        ),
      });
      await expect(
        client.refresh({ clientId: '123.456', clientSecret: 'test-secret' }, 'test-refresh'),
      ).rejects.toMatchObject({ code: 'SLACK_RECONNECT_REQUIRED', permanent: true });
    },
  );
});
