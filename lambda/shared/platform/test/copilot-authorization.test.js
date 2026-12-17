import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { createDatabase } from '../postgres/database.js';
import { createIdentityRepository } from '../postgres/membership.js';
import { createCopilotAuthorizationRepository } from '../postgres/copilot-authorizations.js';
import { createCopilotAuthorization } from '../copilot-authorization.js';
import { createCopilotBrokerApi } from '../../../azure-broker/http.js';

let pool;
let users;
let repository;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  users = createIdentityRepository(pool);
  repository = createCopilotAuthorizationRepository(pool);
});
afterAll(async () => {
  await pool?.end();
});
const newUser = () =>
  users.resolve({ issuer: 'https://consent-test.invalid', subject: randomUUID() });
const fixture = () => {
  const values = new Map([['oauth-client:version', 'client-test-value']]);
  let secretVersion = 0;
  const secrets = {
    discard: vi.fn(async ({ name, version }) => {
      values.delete(`${name}:${version}`);
    }),
    put: vi.fn(async (name, value) => {
      const version = (++secretVersion).toString(16).padStart(32, '0');
      values.set(`${name}:${version}`, value);
      return { name, version };
    }),
    get: vi.fn(async ({ name, version }) => {
      const value = values.get(`${name}:${version}`);
      if (!value) throw new Error('Secret not found');
      return value;
    }),
  };

  const fetcher = vi.fn(async (url) => {
    if (url === 'https://github.com/login/oauth/access_token')
      return new Response(
        JSON.stringify({ access_token: 'gho_fixtureOnly', token_type: 'bearer', expires_in: 3600 }),
      );
    if (url === 'https://api.github.com/user')
      return new Response(JSON.stringify({ id: 123, type: 'User' }));
    throw new Error('Unexpected request');
  });
  const authorizeInvocation = vi.fn();
  const authorization = createCopilotAuthorization({
    clientId: 'application-owned-client',
    clientSecretReference: { name: 'oauth-client', version: 'version' },
    redirectUri: 'https://app.example.invalid/auth/copilot/callback',
    repository,
    secrets,
    fetcher,
    authorizeInvocation,
  });
  return { authorization, fetcher, secrets, authorizeInvocation };
};

it('rotates credentials for the same captured identity but never resurrects a revoked binding', async () => {
  const f = fixture();
  const userId = await newUser();
  const consent = async () => {
    const start = await f.authorization.begin(userId);
    return f.authorization.complete(userId, {
      state: new URL(start.authorizationUrl).searchParams.get('state'),
      code: 'single-use-fixture',
    });
  };
  const initial = await consent();
  f.fetcher.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        access_token: 'gho_rotatedFixture',
        token_type: 'bearer',
        expires_in: 3600,
      }),
    ),
  );
  const rotated = await consent();
  expect(rotated).toEqual(initial);
  f.authorizeInvocation.mockResolvedValue({
    binding: initial,
    userId,
    expiresAt: Date.now() + 120_000,
  });
  expect((await f.authorization.lease('grant')).material.value).toBe('gho_rotatedFixture');
  await f.authorization.revoke(userId, (await f.authorization.status(userId)).revision);
  const reconnected = await consent();
  expect(reconnected.connectionId).not.toBe(initial.connectionId);
  expect(reconnected.revision).toBeGreaterThan(initial.revision);
  await expect(f.authorization.lease('grant')).rejects.toMatchObject({
    code: 'COPILOT_RECONNECT_REQUIRED',
  });
});

it('exposes only self-scoped consent routes and never a browser credential-redemption route', async () => {
  const f = fixture();
  const userId = await newUser();
  const handler = createCopilotBrokerApi({
    identity: { validateAccessToken: async () => ({ userId }) },
    authorization: f.authorization,
    origin: 'https://app.example.invalid',
  });
  const call = async (operation, method = 'GET', body, extraHeaders = {}) => {
    const response = await handler(
      new Request(`https://broker.example.invalid/api/agent-auth/copilot/${operation}`, {
        method,
        headers: {
          Authorization: 'Bearer fixture-user-token',
          'Content-Type': 'application/json',
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: response.body ? JSON.parse(response.body) : null };
  };
  expect(await call('status')).toMatchObject({
    status: 200,
    body: { status: 'not-connected', revision: 0 },
  });
  expect((await call('authorize', 'POST', { userId: 'another-user' })).status).toBe(400);
  expect(
    (await call('authorize', 'POST', {}, { Origin: 'https://untrusted.invalid' })).status,
  ).toBe(403);
  const started = await call('authorize', 'POST', {});
  const state = new URL(started.body.authorizationUrl).searchParams.get('state');
  const completed = await call('callback', 'POST', { code: 'fixture-code', state });
  expect(completed).toMatchObject({
    status: 200,
    body: { status: 'connected', githubUserId: '123' },
  });
  expect(JSON.stringify(completed)).not.toContain('gho_');
  expect(await call('connection', 'DELETE', { revision: completed.body.revision })).toMatchObject({
    status: 200,
    body: { status: 'revoked' },
  });
  expect((await call('lease', 'POST', {})).status).toBe(404);
  expect((await call('authorize', 'POST', { padding: 'x'.repeat(32768) })).status).toBe(413);
  expect((await call('status', 'GET', undefined, { Authorization: '' })).status).toBe(401);
});

it('requires explicit per-user consent with single-use, same-user state and PKCE', async () => {
  const { authorization, fetcher, secrets, authorizeInvocation } = fixture();
  const userId = await newUser();
  const other = await newUser();
  const start = await authorization.begin(userId);
  const url = new URL(start.authorizationUrl);
  const state = url.searchParams.get('state');
  expect(url.origin).toBe('https://github.com');
  expect(url.searchParams.get('scope')).toBe('read:user');
  await expect(authorization.complete(other, { code: 'test-code', state })).rejects.toMatchObject({
    code: 'COPILOT_CONSENT_EXPIRED',
  });
  expect(fetcher).not.toHaveBeenCalled();
  const binding = await authorization.complete(userId, { code: 'test-code', state });
  expect(binding).toMatchObject({
    source: 'user',
    provider: 'copilot',
    userId,
    githubUserId: '123',
  });
  expect(JSON.stringify(binding)).not.toContain('gho_');
  const exchange = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(createHash('sha256').update(exchange.code_verifier).digest('base64url')).toBe(
    url.searchParams.get('code_challenge'),
  );
  await expect(authorization.complete(userId, { code: 'test-code', state })).rejects.toMatchObject({
    code: 'COPILOT_CONSENT_EXPIRED',
  });
  authorizeInvocation.mockResolvedValue({ binding, userId, expiresAt: Date.now() + 120_000 });
  const lease = await authorization.lease('verified-invocation-grant');
  expect(lease.material.type).toBe('github-user-token');
  expect(lease.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
  expect(authorizeInvocation).toHaveBeenCalledWith('verified-invocation-grant');
  await authorization.revoke(userId, binding.revision);
  const reads = secrets.get.mock.calls.length;
  await expect(authorization.lease('verified-invocation-grant')).rejects.toMatchObject({
    code: 'COPILOT_RECONNECT_REQUIRED',
  });
  expect(secrets.get).toHaveBeenCalledTimes(reads);
});

it('cannot revive a cancelled consent or borrow another user binding', async () => {
  const f = fixture();
  const userId = await newUser();
  const start = await f.authorization.begin(userId);
  await f.authorization.revoke(userId, 0);
  await expect(
    f.authorization.complete(userId, {
      state: new URL(start.authorizationUrl).searchParams.get('state'),
      code: 'one-use',
    }),
  ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
  const other = await newUser();
  const next = await f.authorization.begin(other);
  const binding = await f.authorization.complete(other, {
    state: new URL(next.authorizationUrl).searchParams.get('state'),
    code: 'other-code',
  });
  f.authorizeInvocation.mockResolvedValue({ binding, userId, expiresAt: Date.now() + 60_000 });
  await expect(f.authorization.lease('grant')).rejects.toMatchObject({
    code: 'COPILOT_RECONNECT_REQUIRED',
  });
});

it('does not store unsupported installation credentials or automatically retry an ambiguous exchange', async () => {
  const f = fixture();
  const userId = await newUser();
  let start = await f.authorization.begin(userId);
  f.fetcher.mockResolvedValueOnce(
    new Response(JSON.stringify({ access_token: 'ghs_fixtureOnly', token_type: 'bearer' })),
  );
  await expect(
    f.authorization.complete(userId, {
      state: new URL(start.authorizationUrl).searchParams.get('state'),
      code: 'bad-kind',
    }),
  ).rejects.toMatchObject({ code: 'COPILOT_AUTH_REFUSED' });
  expect(await repository.get(userId)).toBeNull();
  start = await f.authorization.begin(userId);
  f.fetcher.mockRejectedValueOnce(new Error('network failure'));
  const input = {
    state: new URL(start.authorizationUrl).searchParams.get('state'),
    code: 'uncertain',
  };
  await expect(f.authorization.complete(userId, input)).rejects.toMatchObject({
    code: 'COPILOT_AUTH_UNAVAILABLE',
  });
  await expect(f.authorization.complete(userId, input)).rejects.toMatchObject({
    code: 'COPILOT_CONSENT_EXPIRED',
  });
});
