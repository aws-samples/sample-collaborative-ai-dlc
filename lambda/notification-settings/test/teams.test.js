import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createTeamsSettings } from '../teams.js';
import { createTeamsStore } from '../../shared/teams/store.js';
import { createTeamsClient, TeamsSettingsError } from '../../shared/teams/client.js';
import { createNotificationSettingsService } from '../index.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import {
  cleanup,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';

const KEY = { pk: 'platform', sk: 'settings' };
const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SECRET = 'test-teams-client-secret';
const actor = 'admin-1';
let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
});
afterAll(cleanup);
beforeEach(async () => {
  await ddb.send(new DeleteCommand({ TableName: tableName, Key: KEY }));
});

const raw = async () =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key: KEY, ConsistentRead: true }))).Item;

const quietLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const rejectedSecret = () =>
  new TeamsSettingsError(400, 'TEAMS_CREDENTIALS_REJECTED', 'Check the client secret.', {
    permanent: true,
  });
const outage = () =>
  new TeamsSettingsError(503, 'TEAMS_UNAVAILABLE', 'Microsoft Entra ID could not be reached.');

// What the Entra ID adapter gives for a token request refused with invalid_scope.
const refusedRequest = () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: 'invalid_scope', error_codes: [70011] }), { status: 400 });
  return createTeamsClient({ fetchImpl })
    .check({ tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET })
    .catch((error) => error);
};

function setup() {
  const time = { now: 1_800_000_000_000 };
  const versions = new Map();
  const secrets = {
    send: vi.fn(async (command) => {
      const { VersionId, ClientRequestToken, SecretString } = command.input;
      if (command.constructor.name === 'PutSecretValueCommand') {
        versions.set(ClientRequestToken, SecretString);
        return { VersionId: ClientRequestToken };
      }
      return { SecretString: versions.get(VersionId) };
    }),
  };
  const store = createTeamsStore({
    ddb,
    secrets,
    tableName,
    appSecretId: 'teams-app-secret',
    clock: () => time.now,
  });
  const client = { check: vi.fn(async () => {}) };
  const settings = createTeamsSettings({ store, client, clock: () => time.now });
  const saveApp = (revision = 0) =>
    settings.saveApp({ revision, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET }, actor);
  return { time, versions, secrets, store, client, settings, saveApp };
}

describe('Microsoft Teams platform connection', () => {
  it('stores the bot credentials once Entra ID accepts them and never answers with the secret', async () => {
    const s = setup();

    const saved = await s.saveApp();

    expect(s.client.check).toHaveBeenCalledWith({
      tenantId: TENANT,
      clientId: CLIENT,
      clientSecret: SECRET,
    });
    expect(saved).toEqual({
      revision: 1,
      state: 'configured',
      appConfigured: true,
      tenantId: TENANT,
      clientId: CLIENT,
      checkedAt: s.time.now,
      issue: null,
      accountRedirectUri: null,
    });
    expect(JSON.stringify([saved, await raw()])).not.toContain(SECRET);
    expect([...s.versions.values()]).toEqual([JSON.stringify({ clientSecret: SECRET })]);
  });

  it('stores the IDs in lower case, as people link against them', async () => {
    const s = setup();

    const saved = await s.settings.saveApp(
      {
        revision: 0,
        tenantId: ` ${TENANT.toUpperCase()} `,
        clientId: CLIENT.toUpperCase(),
        clientSecret: SECRET,
      },
      actor,
    );

    expect(saved).toMatchObject({ tenantId: TENANT, clientId: CLIENT });
    expect((await raw()).channels.teams.app).toMatchObject({ tenantId: TENANT, clientId: CLIENT });
  });

  it('shows the bot as configured in the platform channels after a save', async () => {
    const s = setup();
    await s.saveApp();

    const platform = await createNotificationSettings({ ddb, tableName }).getPlatformSettings();

    expect(platform.channels).toContainEqual({
      id: 'teams',
      label: 'Microsoft Teams',
      description: 'Microsoft Teams bot used for notifications.',
      state: 'configured',
    });
  });

  it('stores nothing when Entra ID rejects the credentials', async () => {
    const s = setup();
    s.client.check.mockRejectedValueOnce(rejectedSecret());

    await expect(s.saveApp()).rejects.toMatchObject({
      status: 400,
      code: 'TEAMS_CREDENTIALS_REJECTED',
      message: 'Check the client secret.',
    });

    expect(s.secrets.send).not.toHaveBeenCalled();
    expect(await raw()).toBeUndefined();
  });

  it.each([
    ['a tenant ID that is not a GUID', { tenantId: 'contoso.onmicrosoft.com' }],
    ['an app ID that is not a GUID', { clientId: 'my-bot' }],
    ['an empty client secret', { clientSecret: '   ' }],
    ['a client secret above 1024 characters', { clientSecret: 'x'.repeat(1025) }],
    ['an unknown field', { botId: CLIENT }],
  ])('refuses %s before calling Microsoft', async (_, change) => {
    const s = setup();
    const input = { revision: 0, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET };

    await expect(s.settings.saveApp({ ...input, ...change }, actor)).rejects.toMatchObject({
      status: 400,
      code: 'TEAMS_SETTINGS_INVALID',
    });

    expect(s.client.check).not.toHaveBeenCalled();
    expect(await raw()).toBeUndefined();
  });

  it('refuses a save from a stale revision without calling Microsoft', async () => {
    const s = setup();
    await s.saveApp();

    await expect(s.saveApp(0)).rejects.toMatchObject({ status: 409 });

    expect(s.client.check).toHaveBeenCalledTimes(1);
    expect(s.versions.size).toBe(1);
  });

  it('records a rejected check as an error without changing the revision the admin holds', async () => {
    const s = setup();
    await s.saveApp();
    s.time.now += 60_000;
    s.client.check.mockRejectedValueOnce(rejectedSecret());

    const checked = await s.settings.check({ revision: 1 }, actor);

    expect(checked).toMatchObject({
      revision: 1,
      state: 'error',
      checkedAt: s.time.now,
      issue: { code: 'TEAMS_CREDENTIALS_REJECTED', message: 'Check the client secret.' },
    });
    await expect(s.saveApp(1)).resolves.toMatchObject({ state: 'configured', issue: null });
  });

  it('keeps the channel configured when Microsoft cannot be reached during a check', async () => {
    const s = setup();
    await s.saveApp();
    s.client.check.mockRejectedValueOnce(outage());

    const checked = await s.settings.check({ revision: 1 }, actor);

    expect(checked).toMatchObject({ state: 'configured', issue: { code: 'TEAMS_UNAVAILABLE' } });
  });

  it('answers a save that Entra ID refused with its error and stores nothing', async () => {
    const s = setup();
    s.client.check.mockRejectedValueOnce(await refusedRequest());

    await expect(s.saveApp()).rejects.toMatchObject({
      status: 502,
      code: 'TEAMS_TOKEN_REFUSED',
      message: 'Microsoft Entra ID refused the token request (invalid_scope).',
    });

    expect(s.secrets.send).not.toHaveBeenCalled();
    expect(await raw()).toBeUndefined();
  });

  it('keeps the channel configured when Entra ID refuses the token request of a check', async () => {
    const s = setup();
    await s.saveApp();
    s.client.check.mockRejectedValueOnce(await refusedRequest());

    const checked = await s.settings.check({ revision: 1 }, actor);

    expect(checked).toMatchObject({
      state: 'configured',
      issue: {
        code: 'TEAMS_TOKEN_REFUSED',
        message: 'Microsoft Entra ID refused the token request (invalid_scope).',
      },
    });
  });

  it('checks with the stored secret', async () => {
    const s = setup();
    await s.saveApp();

    await s.settings.check({ revision: 1 }, actor);

    expect(s.client.check).toHaveBeenLastCalledWith({
      tenantId: TENANT,
      clientId: CLIENT,
      clientSecret: SECRET,
    });
  });

  it('refuses a check before credentials were saved', async () => {
    const s = setup();

    await expect(s.settings.check({ revision: 0 }, actor)).rejects.toMatchObject({
      status: 400,
      code: 'TEAMS_SETTINGS_INVALID',
    });

    expect(s.client.check).not.toHaveBeenCalled();
  });

  it('keeps the credentials on disconnect, so that a check connects again', async () => {
    const s = setup();
    await s.saveApp();

    const disconnected = await s.settings.disconnect({ revision: 1 }, actor);
    const reconnected = await s.settings.check({ revision: 2 }, actor);

    expect(disconnected).toMatchObject({ state: 'not_configured', appConfigured: true });
    expect(reconnected).toMatchObject({ state: 'configured', revision: 2 });
    expect(s.versions.size).toBe(1);
  });

  it('leaves retention and the other channels as they are on save and disconnect', async () => {
    const slack = { revision: 3, state: 'configured' };
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { ...KEY, recordVersion: 1, retentionDays: 45, channels: { slack } },
      }),
    );
    const s = setup();

    await s.saveApp();
    await s.settings.disconnect({ revision: 1 }, actor);

    expect(await raw()).toMatchObject({ retentionDays: 45, channels: { slack } });
  });

  it('refuses a check whose result arrives after another admin disconnected', async () => {
    const s = setup();
    await s.saveApp();
    const other = setup();
    s.client.check.mockImplementationOnce(async () => {
      await other.settings.disconnect({ revision: 1 }, 'admin-2');
    });

    await expect(s.settings.check({ revision: 1 }, actor)).rejects.toMatchObject({ status: 409 });

    expect((await raw()).channels.teams).toMatchObject({ revision: 2, state: 'not_configured' });
  });

  it('keeps the first of two first saves that run at the same time', async () => {
    const s = setup();
    const other = setup();
    s.client.check.mockImplementationOnce(async () => {
      await other.settings.saveApp(
        { revision: 0, tenantId: TENANT, clientId: CLIENT, clientSecret: 'other-secret' },
        'admin-2',
      );
    });

    await expect(s.saveApp()).rejects.toMatchObject({ status: 409 });

    const stored = (await raw()).channels.teams;
    expect(stored).toMatchObject({ revision: 1, updatedBy: 'admin-2' });
    expect(other.versions.get(stored.app.secretVersion)).toContain('other-secret');
  });

  it('stores nothing in the settings when the secret cannot be written', async () => {
    const s = setup();
    s.secrets.send.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'AccessDenied' }),
    );

    await expect(s.saveApp()).rejects.toMatchObject({ name: 'AccessDenied' });

    expect(await raw()).toBeUndefined();
  });

  it('leaves the stored set-up as it was when the settings write fails after the secret', async () => {
    const s = setup();
    await s.saveApp();
    const before = (await raw()).channels.teams;
    vi.spyOn(s.store, 'save').mockRejectedValueOnce(new Error('throttled'));

    await expect(s.saveApp(1)).rejects.toThrow('throttled');

    expect((await raw()).channels.teams).toEqual(before);
    expect(s.versions.size).toBe(2);
  });

  it('asks to save the credentials again when their secret version is gone', async () => {
    const s = setup();
    await s.saveApp();
    s.secrets.send.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' }),
    );

    await expect(s.settings.check({ revision: 1 }, actor)).rejects.toMatchObject({
      status: 400,
      message: 'The stored Microsoft Teams credentials are gone. Save them again.',
    });

    expect(s.client.check).toHaveBeenCalledTimes(1);
  });

  it('asks to save the credentials again when their secret cannot be read as JSON', async () => {
    const s = setup();
    await s.saveApp();
    s.secrets.send.mockResolvedValueOnce({ SecretString: 'not json' });

    await expect(s.settings.check({ revision: 1 }, actor)).rejects.toMatchObject({
      status: 400,
      code: 'TEAMS_SETTINGS_INVALID',
    });
  });

  it('refuses a platform item of an unknown version and leaves it as it is', async () => {
    const future = { ...KEY, recordVersion: 99, future: true };
    await ddb.send(new PutCommand({ TableName: tableName, Item: future }));
    const s = setup();

    await expect(s.saveApp()).rejects.toMatchObject({ status: 409 });

    expect(s.secrets.send).not.toHaveBeenCalled();
    expect(await raw()).toEqual(future);
  });
});

describe('Microsoft Teams admin routes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const answerOf = (status, body) => ({ status, body });
  const admin = { authorizer: { claims: { 'cognito:groups': '[platform-admin]' } } };
  const teamsLibrary = () => ({
    get: vi.fn(),
    saveApp: vi.fn(),
    check: vi.fn(),
    disconnect: vi.fn(),
  });

  it.each([
    ['GET', ''],
    ['PUT', '/app'],
    ['POST', '/check'],
    ['DELETE', ''],
  ])('refuses a non-admin on %s /teams%s before any call', async (httpMethod, suffix) => {
    const teams = teamsLibrary();
    const service = createNotificationSettingsService({
      teams,
      logger: quietLogger(),
    });

    const answer = await service(
      {
        httpMethod,
        path: `/admin/notification-settings/teams${suffix}`,
        body: '{}',
        requestContext: { authorizer: { claims: { sub: 'space-owner', 'cognito:groups': '' } } },
      },
      answerOf,
      'space-owner',
    );

    expect(answer.status).toBe(403);
    expect(teams.get).not.toHaveBeenCalled();
    expect(teams.saveApp).not.toHaveBeenCalled();
    expect(teams.check).not.toHaveBeenCalled();
    expect(teams.disconnect).not.toHaveBeenCalled();
  });

  it('answers 405 for a method the route does not have', async () => {
    const teams = teamsLibrary();
    const service = createNotificationSettingsService({
      teams,
      logger: quietLogger(),
    });

    const answer = await service(
      { httpMethod: 'POST', path: '/admin/notification-settings/teams', requestContext: admin },
      answerOf,
      actor,
    );

    expect(answer.status).toBe(405);
  });

  it('passes the body to the library and answers with what it returns', async () => {
    const teams = teamsLibrary();
    teams.saveApp.mockResolvedValue({ state: 'configured' });
    const service = createNotificationSettingsService({
      teams,
      logger: quietLogger(),
    });
    const body = { revision: 0, tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET };

    const answer = await service(
      {
        httpMethod: 'PUT',
        path: '/admin/notification-settings/teams/app',
        body: JSON.stringify(body),
        requestContext: admin,
      },
      answerOf,
      actor,
    );

    expect(answer).toEqual({ status: 200, body: { state: 'configured' } });
    expect(teams.saveApp).toHaveBeenCalledWith(body, actor);
  });

  it('logs the code of a refused request, so that an outage differs from wrong credentials', async () => {
    const logger = quietLogger();
    const teams = teamsLibrary();
    teams.check.mockRejectedValue(outage());
    const service = createNotificationSettingsService({ teams, logger });

    await service(
      {
        httpMethod: 'POST',
        path: '/admin/notification-settings/teams/check',
        body: '{"revision":1}',
        requestContext: admin,
      },
      answerOf,
      actor,
    );

    expect(logger.warn).toHaveBeenCalledWith('Teams settings refused', {
      operation: 'check',
      actorId: actor,
      scope: 'platform',
      code: 'TEAMS_UNAVAILABLE',
    });
  });

  it('logs the OAuth error of a token request that Entra ID refused', async () => {
    const logger = quietLogger();
    const teams = teamsLibrary();
    teams.check.mockRejectedValue(await refusedRequest());
    const service = createNotificationSettingsService({ teams, logger });

    await service(
      {
        httpMethod: 'POST',
        path: '/admin/notification-settings/teams/check',
        body: '{"revision":1}',
        requestContext: admin,
      },
      answerOf,
      actor,
    );

    expect(logger.warn).toHaveBeenCalledWith('Teams settings refused', {
      operation: 'check',
      actorId: actor,
      scope: 'platform',
      code: 'TEAMS_TOKEN_REFUSED',
      providerCode: 'invalid_scope',
    });
  });

  it('answers with the fixed message of a Teams error', async () => {
    const teams = teamsLibrary();
    teams.check.mockRejectedValue(rejectedSecret());
    const service = createNotificationSettingsService({
      teams,
      logger: quietLogger(),
    });

    const answer = await service(
      {
        httpMethod: 'POST',
        path: '/admin/notification-settings/teams/check',
        body: '{"revision":1}',
        requestContext: admin,
      },
      answerOf,
      actor,
    );

    expect(answer).toEqual({
      status: 400,
      body: { error: 'Check the client secret.', code: 'TEAMS_CREDENTIALS_REJECTED' },
    });
  });

  it('answers 502 with the error of a token request that Entra ID refused', async () => {
    const teams = teamsLibrary();
    teams.saveApp.mockRejectedValue(await refusedRequest());
    const service = createNotificationSettingsService({ teams, logger: quietLogger() });

    const answer = await service(
      {
        httpMethod: 'PUT',
        path: '/admin/notification-settings/teams/app',
        body: '{"revision":0}',
        requestContext: admin,
      },
      answerOf,
      actor,
    );

    expect(answer).toEqual({
      status: 502,
      body: {
        error: 'Microsoft Entra ID refused the token request (invalid_scope).',
        code: 'TEAMS_TOKEN_REFUSED',
      },
    });
  });

  it('does not log or answer with the secret of a failed request', async () => {
    const logger = quietLogger();
    const teams = teamsLibrary();
    teams.saveApp.mockRejectedValue(new Error(SECRET));
    const service = createNotificationSettingsService({ teams, logger });

    const answer = await service(
      {
        httpMethod: 'PUT',
        path: '/admin/notification-settings/teams/app',
        body: JSON.stringify({ clientSecret: SECRET }),
        requestContext: admin,
      },
      answerOf,
      actor,
    );

    expect(answer.status).toBe(500);
    expect(
      JSON.stringify([
        answer,
        logger.error.mock.calls,
        logger.warn.mock.calls,
        logger.info.mock.calls,
      ]),
    ).not.toContain(SECRET);
  });

  it('answers 503 when the deployment has no Teams secret', async () => {
    vi.stubEnv('TEAMS_APP_SECRET_ARN', '');
    const service = createNotificationSettingsService({
      logger: quietLogger(),
    });

    const answer = await service(
      { httpMethod: 'GET', path: '/admin/notification-settings/teams', requestContext: admin },
      answerOf,
      actor,
    );

    expect(answer).toMatchObject({ status: 503, body: { code: 'TEAMS_NOT_PROVISIONED' } });
  });
});

describe('Microsoft Entra ID adapter', () => {
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const credentials = { tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET };

  it('asks the token endpoint of the tenant for a Bot Framework token, form-encoded, without redirects', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(reply({ token_type: 'Bearer', access_token: 'test-token' }));

    await createTeamsClient({ fetchImpl }).check(credentials);

    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(request).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(Object.fromEntries(new URLSearchParams(request.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: CLIENT,
      client_secret: SECRET,
      scope: 'https://api.botframework.com/.default',
    });
  });

  it('never sends a check for a tenant that is not a GUID', async () => {
    const fetchImpl = vi.fn();

    const failure = await createTeamsClient({ fetchImpl })
      .check({ ...credentials, tenantId: 'evil.example.com/x' })
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 400, code: 'TEAMS_SETTINGS_INVALID' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [90002, 'Check the tenant ID.'],
    [700016, 'Check the app (client) ID: no such app in this tenant.'],
    [7000215, 'Check the client secret.'],
    [7000222, 'The client secret expired. Create a new one and save it.'],
    [12345, 'Microsoft Entra ID rejected the credentials.'],
  ])('names what AADSTS%s means, without the text of Microsoft', async (code, message) => {
    const fetchImpl = vi.fn().mockResolvedValue(
      reply(
        {
          error: 'invalid_client',
          error_description: `AADSTS${code}: test-provider-text`,
          error_codes: [code],
        },
        401,
      ),
    );

    const failure = await createTeamsClient({ fetchImpl })
      .check(credentials)
      .catch((error) => error);

    expect(failure).toMatchObject({
      status: 400,
      code: 'TEAMS_CREDENTIALS_REJECTED',
      message,
      permanent: true,
    });
    expect(JSON.stringify(failure)).not.toContain('test-provider-text');
  });

  it('names a known AADSTS code as rejected credentials, whatever the OAuth error', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(reply({ error: 'invalid_request', error_codes: [90002] }, 400));

    const failure = await createTeamsClient({ fetchImpl })
      .check(credentials)
      .catch((error) => error);

    expect(failure).toMatchObject({
      status: 400,
      code: 'TEAMS_CREDENTIALS_REJECTED',
      message: 'Check the tenant ID.',
      permanent: true,
    });
  });

  it('names an app that is not allowed to ask for the token as rejected credentials', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(reply({ error: 'unauthorized_client', error_codes: [12345] }, 400));

    const failure = await createTeamsClient({ fetchImpl })
      .check(credentials)
      .catch((error) => error);

    expect(failure).toMatchObject({
      status: 400,
      code: 'TEAMS_CREDENTIALS_REJECTED',
      message: 'Microsoft Entra ID rejected the credentials.',
      permanent: true,
    });
  });

  it.each([
    'invalid_request',
    'invalid_scope',
    'invalid_grant',
    'unsupported_grant_type',
    'access_denied',
    'invalid_resource',
    'interaction_required',
  ])(
    'names a token request that Entra ID refused with %s, without rejecting the credentials',
    async (error) => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(
          reply({ error, error_description: 'test-provider-text', error_codes: [53003] }, 400),
        );

      const failure = await createTeamsClient({ fetchImpl })
        .check(credentials)
        .catch((caught) => caught);

      expect(failure).toMatchObject({
        status: 502,
        code: 'TEAMS_TOKEN_REFUSED',
        message: `Microsoft Entra ID refused the token request (${error}).`,
        permanent: false,
        providerCode: error,
      });
      expect(JSON.stringify(failure)).not.toContain('test-provider-text');
    },
  );

  it.each([
    ['a busy Entra ID', { error: 'temporarily_unavailable', error_codes: [12345] }],
    ['an error it does not know', { error: 'test-provider-text', error_codes: [12345] }],
    ['an answer without an error', {}],
  ])('reports %s as unavailable, not as rejected credentials', async (_, body) => {
    const fetchImpl = vi.fn().mockResolvedValue(reply(body, 400));

    const failure = await createTeamsClient({ fetchImpl })
      .check(credentials)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 503, code: 'TEAMS_UNAVAILABLE', permanent: false });
    expect(failure).not.toHaveProperty('providerCode');
    expect(failure.message).not.toContain('test-provider-text');
  });

  it('gives up on Microsoft within its time budget', async () => {
    const fetchImpl = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );

    const failure = await createTeamsClient({ fetchImpl, timeoutMs: 20 })
      .check(credentials)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 503, code: 'TEAMS_UNAVAILABLE' });
  });

  it.each([
    ['a rate limit', () => Promise.resolve(reply({ error: 'test-provider-text' }, 429))],
    ['a server error', () => Promise.resolve(reply({ error: 'test-provider-text' }, 503))],
    ['a transport error', () => Promise.reject(new Error('test-provider-text'))],
    ['a token that is not a bearer token', () => Promise.resolve(reply({ token_type: 'mac' }))],
  ])('reports %s as Microsoft being unavailable', async (_, answer) => {
    const fetchImpl = vi.fn(answer);

    const failure = await createTeamsClient({ fetchImpl })
      .check(credentials)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 503, code: 'TEAMS_UNAVAILABLE', permanent: false });
    expect(failure.message).not.toContain('test-provider-text');
  });
});
