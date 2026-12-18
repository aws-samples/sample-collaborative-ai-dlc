import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createTeamsClient } from '../../shared/teams/client.js';
import { createTeamsStore } from '../../shared/teams/store.js';
import { createTeamsAccountStore } from '../teams-account-store.js';
import { createTeamsAccountSettings, teamsAccountCallbackUrl } from '../teams-account.js';
import { createTeamsSettings } from '../teams.js';
import { createNotificationSettingsService } from '../index.js';
import {
  createNotificationSettings,
  linkedTeamsAccount,
} from '../../shared/notification-settings.js';
import {
  cleanup,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';

const NOW = 1_800_000_000_000;
const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER = '99999999-8888-7777-6666-555555555555';
const OID = '0f0f0f0f-1111-2222-3333-444444444444';
const SECRET = 'test-teams-client-secret';
const REDIRECT = 'https://platform.example.com/teams/account/callback';
const PLATFORM_CHANGED =
  'Microsoft Teams changed on this platform. Connect Microsoft Teams again from Account settings.';
const PLATFORM = { pk: 'platform', sk: 'settings' };
const userKey = (id) => ({ pk: `user#${id}`, sk: 'settings' });
const teamsChannel = (app = {}) => ({
  state: 'configured',
  revision: 1,
  app: { tenantId: TENANT, clientId: CLIENT, secretVersion: 'secret-v1', ...app },
});
const putPlatform = (teams = teamsChannel()) =>
  ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: { ...PLATFORM, recordVersion: 1, channels: { teams } },
    }),
  );

let tableName, privateKey, publicKeys, identityKeys;
beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicKeys = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'test', alg: 'RS256' }] };
  identityKeys = createLocalJWKSet(publicKeys);
});
afterAll(cleanup);
beforeEach(() => putPlatform());

const raw = async (Key) =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key, ConsistentRead: true }))).Item;

const claimsOf = (claims) => ({
  iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
  aud: CLIENT,
  tid: TENANT,
  oid: OID,
  sub: 'pairwise-subject',
  name: 'Alice Example',
  preferred_username: 'alice@example.com',
  email: 'alice@example.com',
  iat: NOW / 1000,
  exp: NOW / 1000 + 3600,
  ...claims,
});
const idToken = (claims, key = privateKey) =>
  new SignJWT(claimsOf(claims)).setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(key);

const tokenReply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function setup() {
  const userId = randomUUID();
  const time = { now: NOW };
  const tokens = new Map();
  const fetchImpl = vi.fn(async (_url, request) =>
    tokenReply({
      token_type: 'Bearer',
      access_token: 'test-graph-access-token',
      id_token: tokens.get(new URLSearchParams(request.body).get('code')),
    }),
  );
  const client = createTeamsClient({
    fetchImpl,
    identityKeys: () => identityKeys,
    clock: () => time.now,
  });
  const secrets = {
    send: vi.fn(async () => ({ SecretString: JSON.stringify({ clientSecret: SECRET }) })),
  };
  const platformStore = createTeamsStore({
    ddb,
    secrets,
    tableName,
    appSecretId: 'teams-app-secret',
  });
  const store = createTeamsAccountStore({ ddb, tableName, clock: () => time.now });
  const accounts = createTeamsAccountSettings({
    store,
    platformStore,
    client,
    redirectUri: REDIRECT,
    clock: () => time.now,
  });
  const settings = createNotificationSettings({ ddb, tableName });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = createNotificationSettingsService({ settings, teamsAccount: accounts, logger });
  const call = (method, action = '', body = {}, caller = userId) =>
    service(
      {
        httpMethod: method,
        path: `/users/me/notification-settings/teams${action ? `/${action}` : ''}`,
        body: JSON.stringify(body),
        requestContext: { authorizer: { claims: { sub: caller } } },
      },
      (status, data) => ({ status, body: data }),
      caller,
    );
  const start = async (claims = {}, caller = userId) => {
    const result = await call('POST', 'authorize', {}, caller);
    expect(result.status).toBe(200);
    const url = new URL(result.body.url);
    const attempt = (await raw(userKey(caller))).teamsAuthorization;
    const code = randomUUID();
    tokens.set(code, await idToken({ nonce: attempt.nonce, ...claims }));
    return { code, state: url.searchParams.get('state'), url, attempt };
  };
  const link = async () => {
    const { code, state } = await start();
    return call('POST', 'callback', { code, state });
  };
  return {
    userId,
    time,
    tokens,
    fetchImpl,
    secrets,
    store,
    platformStore,
    client,
    accounts,
    settings,
    logger,
    call,
    start,
    link,
  };
}

describe('connecting a Microsoft account', () => {
  it('sends the person to the tenant of the bot with PKCE and keeps the attempt for ten minutes', async () => {
    const s = setup();

    const { url, attempt } = await s.start();

    expect(url.origin + url.pathname).toBe(
      `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      response_mode: 'query',
      prompt: 'select_account',
      scope: 'openid profile',
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      state: expect.stringMatching(/^[a-f0-9]{64}$/),
      nonce: attempt.nonce,
      code_challenge: createHash('sha256').update(attempt.codeVerifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    expect(attempt).toMatchObject({
      tenantId: TENANT,
      clientId: CLIENT,
      secretVersion: 'secret-v1',
      redirectUri: REDIRECT,
      expiresAt: NOW + 600_000,
    });
    expect(attempt.stateHash).toBe(
      createHash('sha256').update(url.searchParams.get('state')).digest('hex'),
    );
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('links the verified account and keeps only who signed in', async () => {
    const s = setup();
    const { code, state, attempt } = await s.start();

    const result = await s.call('POST', 'callback', { code, state });

    expect(result).toEqual({
      status: 200,
      body: { available: true, connected: true, account: { displayName: 'Alice Example' } },
    });
    const item = await raw(userKey(s.userId));
    expect(item.teamsAuthorization).toBeUndefined();
    expect(item.teamsAccount).toEqual({
      objectId: OID,
      tenantId: TENANT,
      clientId: CLIENT,
      displayName: 'Alice Example',
      linkedAt: NOW,
    });
    const [url, request] = s.fetchImpl.mock.calls[0];
    expect(url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(request).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(Object.fromEntries(new URLSearchParams(request.body))).toEqual({
      grant_type: 'authorization_code',
      client_id: CLIENT,
      client_secret: SECRET,
      code,
      redirect_uri: REDIRECT,
      code_verifier: attempt.codeVerifier,
      scope: 'openid profile',
    });
    expect(JSON.stringify([item, result, s.logger.info.mock.calls])).not.toMatch(
      /alice@example\.com|test-graph-access-token|test-teams-client-secret|pairwise-subject|codeVerifier|eyJ/,
    );
  });

  it('records the link in the log without the identity', async () => {
    const s = setup();

    await s.link();

    expect(s.logger.info).toHaveBeenCalledWith('Teams settings changed', {
      operation: 'callback',
      actorId: s.userId,
      scope: 'personal',
      connected: true,
      available: true,
    });
  });

  it('records an unlink and a refused sign-in in the log with the personal scope', async () => {
    const s = setup();

    await s.call('DELETE');
    await s.call('POST', 'callback', { code: 'c', state: 'a'.repeat(64) });

    expect(s.logger.info).toHaveBeenCalledWith('Teams settings changed', {
      operation: 'disconnect',
      actorId: s.userId,
      scope: 'personal',
      connected: false,
      available: true,
    });
    expect(s.logger.warn).toHaveBeenCalledWith('Teams settings refused', {
      operation: 'callback',
      actorId: s.userId,
      scope: 'personal',
      code: 'TEAMS_ACCOUNT_AUTHORIZATION_INVALID',
    });
  });

  it('stores the object ID in lower case, as the tenant and app IDs are', async () => {
    const s = setup();
    const { code, state } = await s.start({ oid: OID.toUpperCase() });

    await s.call('POST', 'callback', { code, state });

    expect((await raw(userKey(s.userId))).teamsAccount.objectId).toBe(OID);
  });

  it('bounds the display name and names an account without one', async () => {
    const s = setup();
    const long = await s.start({ name: `  ${'x'.repeat(500)}  ` });
    await s.call('POST', 'callback', { code: long.code, state: long.state });
    expect((await raw(userKey(s.userId))).teamsAccount.displayName).toBe('x'.repeat(200));

    const unnamed = await s.start({ name: undefined });
    await s.call('POST', 'callback', { code: unnamed.code, state: unnamed.state });
    expect((await raw(userKey(s.userId))).teamsAccount.displayName).toBe('Microsoft account');
  });

  it('uses a sign-in once', async () => {
    const s = setup();
    const { code, state } = await s.start();
    expect((await s.call('POST', 'callback', { code, state })).status).toBe(200);

    const again = await s.call('POST', 'callback', { code, state });

    expect(again).toMatchObject({
      status: 409,
      body: { code: 'TEAMS_ACCOUNT_AUTHORIZATION_INVALID' },
    });
    expect(s.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a sign-in after ten minutes without calling Microsoft', async () => {
    const s = setup();
    const { code, state } = await s.start();
    s.time.now += 600_000;

    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 409 });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses the sign-in of another person and a newer sign-in replaces an older one', async () => {
    const s = setup();
    const first = await s.start();
    const second = await s.start();

    const foreign = await s.call(
      'POST',
      'callback',
      { code: second.code, state: second.state },
      'another-person',
    );
    const older = await s.call('POST', 'callback', { code: first.code, state: first.state });

    expect(foreign).toMatchObject({ status: 409 });
    expect(older).toMatchObject({ status: 409 });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['the app', { clientId: OTHER }],
    ['the tenant', { tenantId: OTHER }],
    ['the client secret', { secretVersion: 'secret-v2' }],
  ])(
    'refuses a sign-in started before an administrator replaced %s, without calling Microsoft',
    async (_label, app) => {
      const s = setup();
      const { code, state } = await s.start();
      await putPlatform(teamsChannel(app));

      const result = await s.call('POST', 'callback', { code, state });

      expect(result).toEqual({
        status: 409,
        body: { code: 'TEAMS_SETTINGS_CHANGED', error: PLATFORM_CHANGED },
      });
      expect(s.fetchImpl).not.toHaveBeenCalled();
      expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
    },
  );

  it('asks the person to connect again when the stored credentials of the bot are gone', async () => {
    const s = setup();
    const { code, state } = await s.start();
    const gone = Object.assign(new Error('test-provider-text'), {
      name: 'ResourceNotFoundException',
    });
    s.secrets.send.mockRejectedValueOnce(gone);

    const result = await s.call('POST', 'callback', { code, state });

    expect(result).toEqual({
      status: 400,
      body: { code: 'TEAMS_SETTINGS_INVALID', error: PLATFORM_CHANGED },
    });
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
  });

  it('asks the person to connect again when the platform settings changed version', async () => {
    const s = setup();
    await ddb.send(
      new PutCommand({ TableName: tableName, Item: { ...PLATFORM, recordVersion: 2 } }),
    );

    expect(await s.call('POST', 'authorize')).toEqual({
      status: 409,
      body: { code: 'TEAMS_SETTINGS_CHANGED', error: PLATFORM_CHANGED },
    });
  });

  it('refuses a sign-in started before the application URL changed, without calling Microsoft', async () => {
    const s = setup();
    const { code, state } = await s.start();
    const moved = createTeamsAccountSettings({
      store: s.store,
      platformStore: s.platformStore,
      client: s.client,
      redirectUri: 'https://moved.example.com/teams/account/callback',
    });

    await expect(moved.callback({ code, state }, s.userId)).rejects.toMatchObject({
      status: 409,
      code: 'TEAMS_SETTINGS_CHANGED',
      message: PLATFORM_CHANGED,
    });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a sign-in started before an administrator disconnected the bot', async () => {
    const s = setup();
    const { code, state } = await s.start();
    await putPlatform({ ...teamsChannel(), state: 'not_configured' });

    const result = await s.call('POST', 'callback', { code, state });

    expect(result).toMatchObject({ status: 400, body: { code: 'TEAMS_NOT_CONFIGURED' } });
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
  });

  it('accepts a code of the longest allowed length', async () => {
    const s = setup();
    const { state, attempt } = await s.start();
    const code = 'c'.repeat(4096);
    s.tokens.set(code, await idToken({ nonce: attempt.nonce }));

    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 200 });
  });

  it('does not link when an administrator replaced the bot while Microsoft answered', async () => {
    const s = setup();
    const { code, state } = await s.start();
    const identity = s.client.identity;
    s.client.identity = async (...args) => {
      const verified = await identity(...args);
      await putPlatform(teamsChannel({ clientId: OTHER }));
      return verified;
    };

    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 409 });
    expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
  });

  it.each(['unlink', 'authorize'])(
    'cannot restore a link after %s during the exchange',
    async (action) => {
      const s = setup();
      const { code, state } = await s.start();
      const identity = s.client.identity;
      s.client.identity = async (...args) => {
        const verified = await identity(...args);
        if (action === 'unlink') await s.call('DELETE');
        if (action === 'authorize') await s.call('POST', 'authorize');
        return verified;
      };

      expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 409 });
      expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
    },
  );

  it('refuses to start before an administrator connected Microsoft Teams', async () => {
    const s = setup();
    await ddb.send(new DeleteCommand({ TableName: tableName, Key: PLATFORM }));

    expect((await s.call('GET')).body).toEqual({
      available: false,
      connected: false,
      account: null,
    });
    expect(await s.call('POST', 'authorize')).toMatchObject({
      status: 400,
      body: { code: 'TEAMS_NOT_CONFIGURED' },
    });
  });

  it.each([
    ['not HTTPS', 'http://platform.example.com/teams/account/callback'],
    ['another path', 'https://platform.example.com/slack/account/callback'],
    ['a query', `${REDIRECT}?next=elsewhere`],
    ['missing', undefined],
  ])('refuses to start when the callback URL is %s', async (_label, redirectUri) => {
    const s = setup();
    const accounts = createTeamsAccountSettings({
      store: createTeamsAccountStore({ ddb, tableName }),
      platformStore: createTeamsStore({ ddb, secrets: {}, tableName }),
      client: s.client,
      redirectUri,
    });

    await expect(accounts.authorize({}, s.userId)).rejects.toMatchObject({
      status: 503,
      code: 'TEAMS_CALLBACK_NOT_CONFIGURED',
    });
  });

  it.each([
    ['an unknown field', { code: 'c', state: 'a'.repeat(64), objectId: OID }],
    ['a malformed state', { code: 'c', state: 'not-a-state' }],
    ['an empty code', { code: '', state: 'a'.repeat(64) }],
    ['an oversized code', { code: 'c'.repeat(4097), state: 'a'.repeat(64) }],
  ])('refuses a callback with %s before any lookup', async (_label, body) => {
    const s = setup();

    expect(await s.call('POST', 'callback', body)).toMatchObject({
      status: 400,
      body: { code: 'TEAMS_SETTINGS_INVALID' },
    });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('verifying the Microsoft ID token', () => {
  it.each([
    ['another tenant', { tid: OTHER }],
    ['another audience', { aud: OTHER }],
    ['two audiences', { aud: [CLIENT, OTHER] }],
    ['another issuer', { iss: `https://login.microsoftonline.com/${OTHER}/v2.0` }],
    ['the v1 issuer', { iss: `https://sts.windows.net/${TENANT}/` }],
    ['another nonce', { nonce: 'other-nonce' }],
    ['an expired token', { exp: NOW / 1000 - 10 }],
    ['a token issued in the future', { iat: NOW / 1000 + 60 }],
    ['an old token', { iat: NOW / 1000 - 3600, exp: NOW / 1000 + 60 }],
    ['no object ID', { oid: undefined }],
    ['an object ID that is not a GUID', { oid: 'live.com#alice@example.com' }],
  ])('refuses %s without linking', async (_label, claims) => {
    const s = setup();
    const { code, state } = await s.start(claims);

    const result = await s.call('POST', 'callback', { code, state });

    expect(result).toMatchObject({ status: 400, body: { code: 'TEAMS_IDENTITY_INVALID' } });
    expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
    expect(s.logger.error).not.toHaveBeenCalled();
  });

  it('refuses a token signed with another key', async () => {
    const s = setup();
    const { code, state, attempt } = await s.start();
    const other = await generateKeyPair('RS256');
    s.tokens.set(code, await idToken({ nonce: attempt.nonce }, other.privateKey));

    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 400 });
  });

  it('refuses an unsigned token', async () => {
    const s = setup();
    const { code, state, attempt } = await s.start();
    s.tokens.set(code, new UnsecuredJWT(claimsOf({ nonce: attempt.nonce })).encode());

    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({
      status: 400,
      body: { code: 'TEAMS_IDENTITY_INVALID' },
    });
  });

  it('refuses an answer without an ID token', async () => {
    const s = setup();
    const { code, state } = await s.start();
    s.tokens.delete(code);

    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 400 });
  });
});

describe('reading the signing keys of the tenant', () => {
  const KEYS_URL = `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`;
  const credentials = { tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET };
  const attempt = { redirectUri: REDIRECT, codeVerifier: 'v', nonce: 'n' };
  // Microsoft as the client sees it: the token endpoint answers with an ID
  // token, and the keys endpoint as the test says.
  const microsoft = (keysAnswer, token = idToken({ nonce: 'n' })) =>
    vi.fn(async (url, request) => {
      if (url === KEYS_URL) return keysAnswer(request);
      return tokenReply({ token_type: 'Bearer', access_token: 'a', id_token: await token });
    });
  const clientWith = (fetchImpl, timeoutMs) =>
    createTeamsClient({ fetchImpl, timeoutMs, clock: () => NOW });

  it('verifies the ID token against the keys of the tenant of the bot', async () => {
    const fetchImpl = microsoft(async () => tokenReply(publicKeys));

    const identity = await clientWith(fetchImpl).identity(credentials, 'code', attempt);

    expect(identity).toEqual({ objectId: OID, tenantId: TENANT, displayName: 'Alice Example' });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
      KEYS_URL,
    ]);
  });

  it('gives up on keys that never arrive within the time limit', async () => {
    const fetchImpl = microsoft(
      ({ signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    const started = Date.now();

    const failure = await clientWith(fetchImpl, 50)
      .identity(credentials, 'code', attempt)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 503, code: 'TEAMS_UNAVAILABLE' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('test-provider-text'))],
    ['a server error', async () => new Response('test-provider-text', { status: 503 })],
    ['an answer that is not JSON', async () => new Response('test-provider-text')],
  ])('answers keys that cannot be read because of %s as an outage', async (_label, answer) => {
    const failure = await clientWith(microsoft(answer))
      .identity(credentials, 'code', attempt)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 503, code: 'TEAMS_UNAVAILABLE' });
    expect(JSON.stringify(failure)).not.toContain('test-provider-text');
  });

  it('still refuses a token signed with another key as an invalid identity', async () => {
    const other = await generateKeyPair('RS256');
    const forged = idToken({ nonce: 'n' }, other.privateKey);
    const fetchImpl = microsoft(async () => tokenReply(publicKeys), forged);

    const failure = await clientWith(fetchImpl)
      .identity(credentials, 'code', attempt)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 400, code: 'TEAMS_IDENTITY_INVALID' });
  });

  it('refuses a token that names a key the tenant does not have', async () => {
    const unknownKey = new SignJWT(claimsOf({ nonce: 'n' }))
      .setProtectedHeader({ alg: 'RS256', kid: 'unknown' })
      .sign(privateKey);
    const fetchImpl = microsoft(async () => tokenReply(publicKeys), unknownKey);

    const failure = await clientWith(fetchImpl)
      .identity(credentials, 'code', attempt)
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 400, code: 'TEAMS_IDENTITY_INVALID' });
  });
});

describe('when Microsoft refuses or fails the code exchange', () => {
  const failWith = (s, answer) => s.fetchImpl.mockImplementationOnce(answer);
  const providerError = (error, status) => () =>
    Promise.resolve(
      tokenReply(
        {
          error,
          error_description: 'AADSTS54005: test-provider-text',
          error_codes: [54005],
          trace_id: 'test-provider-trace',
        },
        status,
      ),
    );

  it.each([
    [
      'a used or expired code',
      providerError('invalid_grant', 400),
      409,
      'TEAMS_ACCOUNT_AUTHORIZATION_INVALID',
    ],
    [
      'wrong credentials of the bot',
      providerError('invalid_client', 401),
      400,
      'TEAMS_IDENTITY_REJECTED',
    ],
    ['a rate limit', providerError('temporarily_unavailable', 429), 503, 'TEAMS_UNAVAILABLE'],
    ['a server error', providerError('server_error', 503), 503, 'TEAMS_UNAVAILABLE'],
    [
      'a transport error',
      () => Promise.reject(new Error('test-provider-text')),
      503,
      'TEAMS_UNAVAILABLE',
    ],
    [
      'an answer that is not JSON',
      () => Promise.resolve(new Response('test-provider-text')),
      503,
      'TEAMS_UNAVAILABLE',
    ],
  ])(
    'answers %s with a fixed message and keeps the text of Microsoft out',
    async (_label, answer, status, code) => {
      const s = setup();
      const { code: authCode, state } = await s.start();
      failWith(s, answer);

      const result = await s.call('POST', 'callback', { code: authCode, state });

      expect(result).toMatchObject({ status, body: { code } });
      const logged = [s.logger.info, s.logger.warn, s.logger.error].map((fn) => fn.mock.calls);
      expect(JSON.stringify([result, logged])).not.toMatch(/test-provider|AADSTS/);
      expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
    },
  );

  it('answers a code Microsoft no longer accepts like a sign-in the platform no longer accepts', async () => {
    const s = setup();
    const { code, state } = await s.start();
    failWith(s, providerError('invalid_grant', 400));
    const byMicrosoft = await s.call('POST', 'callback', { code, state });

    const byPlatform = await s.call('POST', 'callback', { code, state });

    expect(byMicrosoft).toEqual(byPlatform);
    expect(byPlatform).toMatchObject({
      status: 409,
      body: { code: 'TEAMS_ACCOUNT_AUTHORIZATION_INVALID' },
    });
  });

  it('gives up on Microsoft within its time budget', async () => {
    const fetchImpl = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    const client = createTeamsClient({ fetchImpl, timeoutMs: 20 });
    const credentials = { tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET };

    const failure = await client
      .identity(credentials, 'code', { redirectUri: REDIRECT, codeVerifier: 'v', nonce: 'n' })
      .catch((error) => error);

    expect(failure).toMatchObject({ status: 503, code: 'TEAMS_UNAVAILABLE' });
  });

  it('never sends a request for a tenant that is not a GUID', async () => {
    const fetchImpl = vi.fn();
    const client = createTeamsClient({ fetchImpl });
    const credentials = { tenantId: 'evil.example.com/x', clientId: CLIENT, clientSecret: SECRET };

    const failure = await client.identity(credentials, 'code', {}).catch((error) => error);

    expect(failure).toMatchObject({ status: 400, code: 'TEAMS_SETTINGS_INVALID' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('a linked Microsoft account', () => {
  it('stops counting when an administrator replaces the app or the tenant, or disconnects', async () => {
    const s = setup();
    expect((await s.link()).status).toBe(200);

    await putPlatform(teamsChannel({ clientId: OTHER }));
    const otherApp = (await s.call('GET')).body;
    await putPlatform(teamsChannel({ tenantId: OTHER }));
    const otherTenant = (await s.call('GET')).body;
    await putPlatform({ ...teamsChannel(), state: 'not_configured' });
    const disconnected = (await s.call('GET')).body;
    await putPlatform(teamsChannel({ secretVersion: 'secret-v2' }));
    const newSecret = (await s.call('GET')).body;

    const kept = { displayName: 'Alice Example' };
    expect(otherApp).toEqual({ available: true, connected: false, account: kept });
    expect(otherTenant).toEqual({ available: true, connected: false, account: kept });
    expect(disconnected).toEqual({ available: false, connected: false, account: kept });
    expect(newSecret).toEqual({ available: true, connected: true, account: kept });
  });

  it('is removed on disconnect and can be linked again', async () => {
    const s = setup();
    expect((await s.link()).status).toBe(200);

    const unlinked = await s.call('DELETE');

    expect(unlinked).toEqual({
      status: 200,
      body: { available: true, connected: false, account: null },
    });
    expect((await raw(userKey(s.userId))).teamsAccount).toBeUndefined();
    expect((await s.link()).body.connected).toBe(true);
  });

  it('keeps the preferences of the person and the Slack account on link and unlink', async () => {
    const s = setup();
    await s.settings.putUserSettings(s.userId, {
      types: { 'discussion.reply': { enabled: false } },
    });
    const { code, state } = await s.start();
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...(await raw(userKey(s.userId))),
          slackAccount: { userId: 'UMEMBER', workspaceId: 'T123', appId: 'A123' },
        },
      }),
    );

    await s.call('POST', 'callback', { code, state });
    await s.call('DELETE');

    const item = await raw(userKey(s.userId));
    expect(item.types['discussion.reply']).toEqual({ enabled: false });
    expect(item.slackAccount).toEqual({ userId: 'UMEMBER', workspaceId: 'T123', appId: 'A123' });
  });

  it('becomes a personal delivery channel once linked, and stops being one once unlinked', async () => {
    const s = setup();
    expect((await s.link()).body.connected).toBe(true);
    const mentionsOnTeams = {
      types: { 'discussion.mention': { enabled: true, channels: ['teams'] } },
    };
    const delivered = () =>
      s.settings.getDeliveryChannels({ userId: s.userId, eventType: 'discussion.mention' });

    const mine = await s.settings.getUserSettings(s.userId);
    await s.settings.putUserSettings(s.userId, mentionsOnTeams);

    expect(mine.channels.find(({ id }) => id === 'teams')).toMatchObject({ state: 'configured' });
    expect(await delivered()).toContain('teams');

    await s.call('DELETE');

    expect(await delivered()).not.toContain('teams');
  });

  // What makes Teams unavailable to the person, and what makes it available
  // again with the same link.
  const outages = {
    unlink: { start: (s) => s.call('DELETE'), end: (s) => s.link() },
    'replace the bot': {
      start: () => putPlatform(teamsChannel({ clientId: OTHER })),
      end: () => putPlatform(),
    },
    disconnect: {
      start: () => putPlatform({ ...teamsChannel(), state: 'not_configured' }),
      end: () => putPlatform(),
    },
  };
  it.each([
    ['unlink', true],
    ['unlink', false],
    ['replace the bot', true],
    ['replace the bot', false],
    ['disconnect', true],
    ['disconnect', false],
  ])(
    'keeps Teams opt-ins and opt-outs after %s with explicit channel choices: %s',
    async (outage, explicitChannels) => {
      const s = setup();
      expect((await s.link()).status).toBe(200);
      await s.settings.putUserSettings(s.userId, {
        types: {
          'discussion.mention': { enabled: true, channels: ['teams'] },
          'discussion.reply': { enabled: true, channels: [] },
        },
      });
      await outages[outage].start(s);
      // Teams is unavailable, but the person can still choose in-app
      // notifications, or leave the channels of a type to their defaults.
      const channelChoice = explicitChannels ? { channels: ['in-app'] } : {};
      await s.settings.putUserSettings(s.userId, {
        types: {
          'discussion.mention': { enabled: false, ...channelChoice },
          'discussion.reply': { enabled: true, ...channelChoice },
        },
      });
      await outages[outage].end(s);

      expect((await s.settings.getUserSettings(s.userId)).types).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'discussion.mention',
            enabled: false,
            channels: ['in-app', 'teams'],
          }),
          expect.objectContaining({ id: 'discussion.reply', enabled: true, channels: ['in-app'] }),
        ]),
      );
      expect(
        await s.settings.getDeliveryChannels({ userId: s.userId, eventType: 'discussion.reply' }),
      ).toEqual(['in-app']);
    },
  );

  it('is removed with the settings of the person', async () => {
    const s = setup();
    await s.link();

    await s.settings.deleteUserSettings(s.userId);

    expect(await raw(userKey(s.userId))).toBeUndefined();
  });

  const account = { objectId: OID, tenantId: TENANT, clientId: CLIENT };
  it.each([
    [
      'an empty account and no app on the platform',
      { recordVersion: 1, teamsAccount: {} },
      { state: 'configured' },
    ],
    ['another record version', { recordVersion: 2, teamsAccount: account }, teamsChannel()],
    [
      'an object ID that is not a GUID',
      { recordVersion: 1, teamsAccount: { ...account, objectId: 'x' } },
      teamsChannel(),
    ],
  ])('is not linked with %s', (_label, user, teams) => {
    expect(linkedTeamsAccount(user, teams)).toBeUndefined();
  });

  it('is linked with the app and the tenant of the platform', () => {
    const user = { recordVersion: 1, teamsAccount: account };

    expect(linkedTeamsAccount(user, teamsChannel())).toBe(account);
  });
});

describe('Microsoft Teams account routes', () => {
  it('answers any signed-in person, never an anonymous caller', async () => {
    const s = setup();

    expect((await s.call('GET')).status).toBe(200);
    expect(await s.call('GET', '', {}, null)).toMatchObject({ status: 401 });
  });

  it.each([
    ['PUT', ''],
    ['GET', 'authorize'],
    ['DELETE', 'callback'],
  ])('answers 405 for %s %s', async (method, action) => {
    const s = setup();

    expect(await s.call(method, action)).toMatchObject({ status: 405 });
  });

  it('refuses a body on authorize and disconnect that names anything', async () => {
    const s = setup();

    expect(await s.call('POST', 'authorize', { userId: 'victim' })).toMatchObject({ status: 400 });
    expect(await s.call('DELETE', '', { userId: 'victim' })).toMatchObject({ status: 400 });
  });

  it('does not overwrite settings of an unknown record version', async () => {
    const s = setup();
    await ddb.send(
      new PutCommand({ TableName: tableName, Item: { ...userKey(s.userId), recordVersion: 99 } }),
    );

    expect(await s.call('GET')).toMatchObject({ status: 409 });
    expect(await s.call('POST', 'authorize')).toMatchObject({ status: 409 });
    expect(await s.call('DELETE')).toMatchObject({ status: 409 });
  });

  it('keeps a storage failure out of the answer and the log', async () => {
    const s = setup();
    s.accounts.get = async () => {
      throw new Error('test-storage-detail');
    };

    expect(await s.call('GET')).toMatchObject({ status: 500 });
    expect(s.logger.error).toHaveBeenCalledWith('Teams settings request failed', {
      operation: 'get',
      scope: 'personal',
      cause: 'Error',
    });
    expect(JSON.stringify(s.logger.error.mock.calls)).not.toContain('test-storage-detail');
  });
});

describe('the account redirect URI on the admin card', () => {
  const settingsWith = (accountRedirectUri) =>
    createTeamsSettings({
      store: { read: async () => teamsChannel() },
      client: {},
      accountRedirectUri,
    });

  it('shows the URI the administrator registers in the app of the bot', async () => {
    expect((await settingsWith(REDIRECT).get()).accountRedirectUri).toBe(REDIRECT);
  });

  it('shows no URI while it is not a valid callback URL', async () => {
    expect((await settingsWith('http://platform.example.com/x').get()).accountRedirectUri).toBe(
      null,
    );
    expect(teamsAccountCallbackUrl(undefined)).toBeNull();
  });
});
