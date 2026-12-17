import { createHash, randomUUID } from 'node:crypto';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createSlackClient } from '../../shared/slack/client.js';
import { createSlackAccountStore } from '../slack-account-store.js';
import { createSlackAccountSettings } from '../slack-account.js';
import { createSlackStore } from '../../shared/slack/store.js';
import { createNotificationSettingsService } from '../index.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import {
  cleanup,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';

const NOW = 1_800_000_000_000;
const REDIRECT = 'https://platform.example.com/slack/account/callback';
const PLATFORM = { pk: 'platform', sk: 'settings' };
const userKey = (id) => ({ pk: `user#${id}`, sk: 'settings' });
const platform = () => ({
  ...PLATFORM,
  recordVersion: 1,
  channels: {
    slack: {
      state: 'configured',
      revision: 2,
      app: { clientId: '123.456', secretVersion: 'app-version' },
      connection: {
        appId: 'A123',
        botUserId: 'UBOT',
        secretVersion: 'bot-version',
        workspace: { id: 'T123', name: 'Test workspace' },
      },
    },
  },
});
let tableName, privateKey, identityKeys;
beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  identityKeys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'test' }],
  });
});
afterAll(cleanup);
beforeEach(async () => {
  await ddb.send(new PutCommand({ TableName: tableName, Item: platform() }));
});
const raw = async (Key) =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key, ConsistentRead: true }))).Item;
const jwt = (claims, key = privateKey, algorithm = 'RS256') =>
  new SignJWT({
    iss: 'https://slack.com',
    aud: '123.456',
    sub: 'UMEMBER',
    iat: NOW / 1000,
    exp: NOW / 1000 + 300,
    'https://slack.com/team_id': 'T123',
    'https://slack.com/user_id': 'UMEMBER',
    name: 'Alice',
    ...claims,
  })
    .setProtectedHeader({ alg: algorithm, kid: 'test' })
    .sign(key);

function setup() {
  const userId = randomUUID();
  const time = { now: NOW };
  const tokens = new Map();
  const fetchImpl = vi.fn(
    async (_url, request) =>
      new Response(
        JSON.stringify({
          ok: true,
          id_token: tokens.get(new URLSearchParams(request.body).get('code')),
          access_token: 'unused-user-token',
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
  );
  const client = createSlackClient({ fetchImpl, identityKeys, clock: () => time.now });
  const store = createSlackAccountStore({ ddb, tableName, clock: () => time.now });
  const secrets = {
    send: vi.fn(async () => ({
      SecretString: JSON.stringify({ clientId: '123.456', clientSecret: 'test-client-secret' }),
    })),
  };
  const platformStore = createSlackStore({ ddb, tableName, secrets, appSecretId: 'app-secret' });
  const accounts = createSlackAccountSettings({
    store,
    platformStore,
    client,
    redirectUri: REDIRECT,
    clock: () => time.now,
  });
  const settings = createNotificationSettings({ ddb, tableName });
  const logger = { info: vi.fn(), error: vi.fn() };
  const service = createNotificationSettingsService({ settings, slackAccount: accounts, logger });
  const call = (method, action = '', body = {}, caller = userId) =>
    service(
      {
        httpMethod: method,
        path: `/users/me/notification-settings/slack${action ? `/${action}` : ''}`,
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
    const attempt = (await raw(userKey(caller))).slackAuthorization;
    const code = randomUUID();
    tokens.set(code, await jwt({ nonce: attempt.nonce, ...claims }));
    return { code, state: url.searchParams.get('state'), url, attempt };
  };
  const link = async () => {
    const { code, state } = await start();
    return call('POST', 'callback', { code, state });
  };
  return {
    userId,
    call,
    start,
    link,
    accounts,
    store,
    settings,
    fetchImpl,
    client,
    tokens,
    secrets,
    logger,
    time,
  };
}

describe('verified personal Slack account', () => {
  it('links an ordinary member through Slack, exposes the checkbox, and retains only identity metadata', async () => {
    const s = setup();
    expect((await s.settings.getUserSettings(s.userId)).channels).toContainEqual(
      expect.objectContaining({ id: 'slack', state: 'not_configured' }),
    );
    const { code, state, url, attempt } = await s.start();
    expect(url.origin + url.pathname).toBe('https://slack.com/openid/connect/authorize');
    expect(url.searchParams.get('scope')).toBe('openid profile');
    expect(url.searchParams.get('team')).toBe('T123');
    expect(url.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(attempt.codeVerifier).digest('base64url'),
    );
    expect(url.searchParams.has('code_verifier')).toBe(false);
    const result = await s.call('POST', 'callback', { code, state });
    expect(result).toEqual({
      status: 200,
      body: {
        available: true,
        connected: true,
        workspace: { id: 'T123', name: 'Test workspace' },
        account: { userId: 'UMEMBER', displayName: 'Alice', workspaceId: 'T123' },
      },
    });
    const item = await raw(userKey(s.userId));
    expect(item.slackAuthorization).toBeUndefined();
    expect(item.slackAccount).toEqual({
      userId: 'UMEMBER',
      workspaceId: 'T123',
      displayName: 'Alice',
      appId: 'A123',
      linkedAt: NOW,
    });
    expect(JSON.stringify([item, result, s.logger.info.mock.calls])).not.toMatch(
      /unused-user-token|test-client-secret|codeVerifier|id_token/,
    );
    const request = s.fetchImpl.mock.calls[0][1];
    expect(s.fetchImpl.mock.calls[0][0]).toBe('https://slack.com/api/openid.connect.token');
    expect(new URLSearchParams(request.body).get('code_verifier')).toBe(attempt.codeVerifier);
    expect(request.redirect).toBe('error');
    expect(
      await s.settings.getDeliveryChannels({
        userId: s.userId,
        eventType: 'discussion.mention',
      }),
    ).toEqual(['in-app', 'slack']);
    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 409 });
    expect(s.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects another platform user, forged identity fields and unauthenticated calls', async () => {
    const s = setup();
    const { code, state } = await s.start();
    expect(await s.call('POST', 'callback', { code, state }, 'another-person')).toMatchObject({
      status: 409,
    });
    expect(await s.call('POST', 'callback', { code, state, userId: 'UVICTIM' })).toMatchObject({
      status: 400,
    });
    expect(await s.call('POST', 'authorize', { username: 'victim' })).toMatchObject({
      status: 400,
    });
    expect(await s.call('GET', '', {}, null)).toMatchObject({ status: 401 });
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 200 });
    expect((await s.call('GET', '', {}, 'another-person')).body.account).toBeNull();
    expect(await s.call('PUT')).toMatchObject({ status: 405 });
  });

  it.each([
    ['wrong nonce', { nonce: 'other' }],
    ['wrong issuer', { iss: 'https://attacker.example.com' }],
    ['wrong audience', { aud: 'other-app' }],
    ['ambiguous audience', { aud: ['123.456', 'other-app'] }],
    ['expired token', { exp: NOW / 1000 - 10 }],
    ['future token', { iat: NOW / 1000 + 60 }],
    ['missing identity', { 'https://slack.com/user_id': null }],
    ['wrong workspace', { 'https://slack.com/team_id': 'TOTHER' }],
  ])('refuses %s without linking an account', async (_label, claims) => {
    const s = setup();
    const { code, state } = await s.start(claims);
    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 400 });
    expect((await raw(userKey(s.userId))).slackAccount).toBeUndefined();
    expect(s.logger.error).not.toHaveBeenCalled();
  });

  it('checks the signature rather than decoding a token supplied by Slack', async () => {
    const s = setup();
    const { code, state, attempt } = await s.start();
    const other = await generateKeyPair('RS256');
    s.tokens.set(code, await jwt({ nonce: attempt.nonce }, other.privateKey));
    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 400 });
  });

  it('expires attempts after ten minutes and starting again invalidates the earlier attempt', async () => {
    const s = setup();
    const first = await s.start();
    const second = await s.start();
    expect(
      await s.call('POST', 'callback', { code: first.code, state: first.state }),
    ).toMatchObject({ status: 409 });
    s.time.now += 600_000;
    expect(
      await s.call('POST', 'callback', { code: second.code, state: second.state }),
    ).toMatchObject({ status: 409 });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['unlink', 'delete', 'authorize'])(
    'cannot restore a link after %s during the exchange',
    async (action) => {
      const s = setup();
      const { code, state } = await s.start();
      const identity = s.client.identity;
      s.client.identity = async (...args) => {
        const result = await identity(...args);
        if (action === 'unlink') await s.call('DELETE');
        if (action === 'delete') await s.settings.deleteUserSettings(s.userId);
        if (action === 'authorize') await s.start();
        return result;
      };
      expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 409 });
      expect((await raw(userKey(s.userId)))?.slackAccount).toBeUndefined();
    },
  );

  it('preserves notification choices and the identity across independent saves and reconnects', async () => {
    const s = setup();
    expect((await s.link()).status).toBe(200);
    await s.settings.putUserSettings(s.userId, {
      types: {
        'discussion.mention': { enabled: true, channels: ['slack'] },
        'discussion.reply': { enabled: false, channels: ['slack'] },
      },
    });
    const before = await s.settings.getUserSettings(s.userId);
    const disconnected = platform();
    disconnected.channels.slack.state = 'not_configured';
    await ddb.send(new PutCommand({ TableName: tableName, Item: disconnected }));
    expect((await s.call('GET')).body).toMatchObject({
      connected: false,
      account: { userId: 'UMEMBER' },
    });
    expect(
      await s.settings.getDeliveryChannels({ userId: s.userId, eventType: 'discussion.mention' }),
    ).toEqual([]);
    await s.settings.putUserSettings(s.userId, {
      types: {
        'discussion.mention': { enabled: true, channels: [] },
        'discussion.reply': { enabled: false, channels: [] },
      },
    });
    expect((await raw(userKey(s.userId))).types['discussion.mention'].channels).toEqual({
      'in-app': false,
      slack: true,
    });
    await ddb.send(new PutCommand({ TableName: tableName, Item: platform() }));
    expect(await s.settings.getUserSettings(s.userId)).toEqual(before);
    await s.call('DELETE');
    expect((await s.call('GET')).body).toMatchObject({ connected: false, account: null });
    expect(
      await s.settings.getDeliveryChannels({ userId: s.userId, eventType: 'discussion.mention' }),
    ).toEqual([]);
    expect((await s.link()).status).toBe(200);
    expect(await s.settings.getUserSettings(s.userId)).toEqual(before);
    await s.settings.deleteUserSettings(s.userId);
    expect(await raw(userKey(s.userId))).toBeUndefined();
  });

  it.each([
    ['unlink', true],
    ['unlink', false],
    ['disconnect', true],
    ['disconnect', false],
  ])(
    'keeps Slack opt-ins and opt-outs after %s with explicit channel choices: %s',
    async (action, explicitChannels) => {
      const s = setup();
      expect((await s.link()).status).toBe(200);
      await s.settings.putUserSettings(s.userId, {
        types: {
          'discussion.mention': { enabled: true, channels: ['slack'] },
          'discussion.reply': { enabled: true, channels: [] },
        },
      });
      if (action === 'unlink') await s.call('DELETE');
      else {
        const disconnected = platform();
        disconnected.channels.slack.state = 'not_configured';
        await ddb.send(new PutCommand({ TableName: tableName, Item: disconnected }));
      }
      // Slack is unavailable, but the person can still select in-app notifications.
      // Omitting channels also keeps Slack choices while other channels use defaults.
      const channelChoice = explicitChannels ? { channels: ['in-app'] } : {};
      await s.settings.putUserSettings(s.userId, {
        types: {
          'discussion.mention': { enabled: false, ...channelChoice },
          'discussion.reply': { enabled: true, ...channelChoice },
        },
      });
      if (action === 'unlink') expect((await s.link()).status).toBe(200);
      else await ddb.send(new PutCommand({ TableName: tableName, Item: platform() }));
      expect((await s.settings.getUserSettings(s.userId)).types).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'discussion.mention',
            enabled: false,
            channels: ['in-app', 'slack'],
          }),
          expect.objectContaining({ id: 'discussion.reply', enabled: true, channels: ['in-app'] }),
        ]),
      );
      expect(
        await s.settings.getDeliveryChannels({ userId: s.userId, eventType: 'discussion.reply' }),
      ).toEqual(['in-app']);
    },
  );

  it('refuses an unlinked Slack choice and a platform workspace change during linking', async () => {
    const s = setup();
    await expect(
      s.settings.putUserSettings(s.userId, {
        types: {
          'discussion.mention': { enabled: true, channels: ['slack'] },
        },
      }),
    ).rejects.toMatchObject({ reason: 'not_configured' });
    const { code, state } = await s.start();
    const identity = s.client.identity;
    s.client.identity = async (...args) => {
      const result = await identity(...args);
      const changed = platform();
      changed.channels.slack.connection.workspace.id = 'TOTHER';
      await ddb.send(new PutCommand({ TableName: tableName, Item: changed }));
      return result;
    };
    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 409 });
  });

  it('requires a connected platform, and keeps storage failures out of logs', async () => {
    const s = setup();
    await ddb.send(new DeleteCommand({ TableName: tableName, Key: PLATFORM }));
    expect((await s.call('GET')).body).toMatchObject({ available: false, connected: false });
    expect(await s.call('POST', 'authorize')).toMatchObject({ status: 400 });
    s.store.read = async () => {
      throw new Error('secret-value-from-provider');
    };
    expect(await s.call('GET')).toMatchObject({ status: 500 });
    expect(JSON.stringify(s.logger.error.mock.calls)).not.toContain('secret-value-from-provider');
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

  it('a callback does not replace preferences saved during Slack authorization', async () => {
    const s = setup();
    const { code, state } = await s.start();
    await s.settings.putUserSettings(s.userId, {
      types: { 'discussion.reply': { enabled: false } },
    });
    expect(await s.call('POST', 'callback', { code, state })).toMatchObject({ status: 200 });
    expect((await raw(userKey(s.userId))).types['discussion.reply']).toEqual({ enabled: false });
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: PLATFORM,
        UpdateExpression: 'SET channels.slack.#connection.appId = :app',
        ExpressionAttributeNames: { '#connection': 'connection' },
        ExpressionAttributeValues: { ':app': 'AOTHER' },
      }),
    );
    expect((await s.call('GET')).body.connected).toBe(false);
  });
});
