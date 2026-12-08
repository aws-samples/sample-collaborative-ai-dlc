// App-credentialed repo discovery for the create-space App path: any
// authenticated user can list App status and installation repositories
// without a personal OAuth connection.

import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { generateKeyPairSync } from 'node:crypto';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';

const secretsMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);

const CONFIG_PARAM = '/proj/test/github-app-config';
const KEY_SECRET = 'proj/test/github-app-private-key';

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const loadHandler = async () => {
  vi.resetModules();
  return (await import('../index.js')).handler;
};

const makeEvent = (path, { authenticated = true, instance, pagination } = {}) => ({
  httpMethod: 'GET',
  path,
  headers: { origin: 'https://app.example.com' },
  requestContext: {
    authorizer: { claims: authenticated ? { sub: 'member-user' } : {} },
  },
  queryStringParameters: instance || pagination ? { instance, pagination } : null,
  body: null,
});

const ghRepo = (id, fullName) => ({
  id,
  name: fullName.split('/')[1],
  full_name: fullName,
  private: true,
  default_branch: 'main',
});

const stubApp = ({ appId = '123' } = {}) => {
  ssmMock.on(GetParameterCommand, { Name: CONFIG_PARAM }).resolves({
    Parameter: { Value: JSON.stringify({ appId }) },
  });
  secretsMock
    .on(GetSecretValueCommand, { SecretId: KEY_SECRET })
    .resolves({ SecretString: TEST_PEM });
};

describe('GET /github/app/*', () => {
  beforeEach(() => {
    secretsMock.reset();
    ssmMock.reset();
    delete globalThis.fetch;
    vi.stubEnv('GITHUB_APP_CONFIG_PARAM', CONFIG_PARAM);
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY_SECRET_NAME', KEY_SECRET);
    vi.stubEnv('CORS_ALLOWED_ORIGINS', 'https://app.example.com');
    vi.stubEnv('GITHUB_INSTANCE_SECRETS', '{}');
    vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', '{}');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete globalThis.fetch;
  });

  it('requires authentication', async () => {
    const handler = await loadHandler();
    const res = await handler(makeEvent('/github/app/repos', { authenticated: false }));
    expect(res.statusCode).toBe(401);
  });

  it('reports app status without requiring a personal connection', async () => {
    stubApp({ appId: '123' });
    const handler = await loadHandler();
    const res = await handler(makeEvent('/github/app/status'));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ configured: true });
  });

  it('reports unconfigured when no App ID is stored', async () => {
    stubApp({ appId: null });
    const handler = await loadHandler();
    const res = await handler(makeEvent('/github/app/status'));
    expect(JSON.parse(res.body)).toEqual({ configured: false });
  });

  it('409s repo discovery when the App is not configured', async () => {
    stubApp({ appId: null });
    const handler = await loadHandler();
    const res = await handler(makeEvent('/github/app/repos'));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('APP_NOT_CONFIGURED');
  });

  it.each([undefined, 'git.example.org:8443'])(
    'opts into resumable App discovery on %s using only metadata-read tokens',
    async (instance) => {
      stubApp();
      const privateHost = 'git.example.org:8443';
      vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', JSON.stringify({ [privateHost]: 'ghes-key' }));
      secretsMock.on(GetSecretValueCommand, { SecretId: 'ghes-key' }).resolves({
        SecretString: JSON.stringify({ app_id: '123', private_key: TEST_PEM }),
      });
      globalThis.fetch = vi.fn(async (url, init = {}) => {
        expect(new URL(url).origin).toBe(
          instance ? `https://${instance}` : 'https://api.github.com',
        );
        if (instance) expect(new URL(url).pathname).toMatch(/^\/api\/v3\//);
        if (url.includes('/app/installations?'))
          return { ok: true, json: async () => [{ id: 11 }, { id: 22 }] };
        if (url.includes('/access_tokens')) {
          expect(JSON.parse(init.body)).toEqual({ permissions: { metadata: 'read' } });
          return { ok: true, json: async () => ({ token: 'metadata-only' }) };
        }
        return { ok: true, json: async () => ({ repositories: [ghRepo(1, 'org/repo')] }) };
      });
      const handler = await loadHandler();
      const event = {
        ...makeEvent('/github/app/repos'),
        queryStringParameters: { pagination: 'cursor', instance },
      };
      const first = await handler(event);
      expect(first.statusCode).toBe(200);
      expect(JSON.parse(first.body)).toMatchObject({
        repos: [{ fullName: instance ? `github:${instance}/org/repo` : 'org/repo' }],
        nextCursor: expect.any(String),
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      const second = await handler({
        ...event,
        queryStringParameters: {
          ...event.queryStringParameters,
          cursor: JSON.parse(first.body).nextCursor,
        },
      });
      expect(JSON.parse(second.body).nextCursor).toBeNull();
      const calls = globalThis.fetch.mock.calls.length;
      const wrongHost = await handler({
        ...event,
        queryStringParameters: {
          ...event.queryStringParameters,
          instance: instance ? undefined : privateHost,
          cursor: JSON.parse(first.body).nextCursor,
        },
      });
      expect(wrongHost.statusCode).toBe(400);
      expect(globalThis.fetch).toHaveBeenCalledTimes(calls);
      const invalid = await handler({
        ...event,
        queryStringParameters: { ...event.queryStringParameters, cursor: 'invalid' },
      });
      expect(invalid.statusCode).toBe(400);
    },
  );

  it('lists deduplicated repos across every installation via read tokens', async () => {
    stubApp({ appId: '123' });
    globalThis.fetch = vi.fn(async (url, init = {}) => {
      const href = String(url);
      if (href.endsWith('/app/installations?per_page=100&page=1')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: 11, account: { login: 'acme' } },
            { id: 22, account: { login: 'globex' } },
          ],
        };
      }
      if (href.includes('/access_tokens')) {
        // Discovery must mint metadata-read tokens only.
        expect(JSON.parse(init.body)).toEqual({ permissions: { metadata: 'read' } });
        const installationId = href.match(/installations\/(\d+)\//)[1];
        return {
          ok: true,
          status: 201,
          json: async () => ({ token: `read-token-${installationId}` }),
        };
      }
      if (href.includes('/installation/repositories')) {
        const token = init.headers.Authorization;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            repositories:
              token === 'Bearer read-token-11'
                ? [ghRepo(1, 'acme/api'), ghRepo(2, 'acme/web')]
                : [ghRepo(3, 'globex/api'), ghRepo(1, 'acme/api')],
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${href}`);
    });

    const handler = await loadHandler();
    const res = await handler(makeEvent('/github/app/repos'));
    expect(res.statusCode).toBe(200);
    const repos = JSON.parse(res.body);
    expect(repos.map((repo) => repo.fullName)).toEqual(['acme/api', 'acme/web', 'globex/api']);
  });

  it.each([undefined, 'cursor'])(
    'discovers App-only GHES without a public App or an OAuth connection (%s)',
    async (pagination) => {
      const instance = 'git.example.org:8443';
      vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', JSON.stringify({ [instance]: 'ghes-key' }));
      stubApp({ appId: null });
      secretsMock.on(GetSecretValueCommand, { SecretId: 'ghes-key' }).resolves({
        SecretString: JSON.stringify({ app_id: '123', private_key: TEST_PEM }),
      });
      globalThis.fetch = vi.fn(async (url, options) => {
        expect(url).toMatch(/^https:\/\/git\.example\.org:8443\/api\/v3\//);
        expect(options.redirect).toBe('manual');
        if (url.includes('/app/installations?')) {
          return { ok: true, json: async () => [{ id: 11, account: { login: 'acme' } }] };
        }
        if (url.endsWith('/access_tokens')) {
          expect(JSON.parse(options.body)).toEqual({ permissions: { metadata: 'read' } });
          return { ok: true, json: async () => ({ token: 'private-read' }) };
        }
        expect(options.headers.Authorization).toBe('Bearer private-read');
        return { ok: true, json: async () => ({ repositories: [ghRepo(1, 'acme/api')] }) };
      });
      const handler = await loadHandler();
      const status = await handler(makeEvent('/github/app/status'));
      expect(JSON.parse(status.body)).toEqual({
        configured: false,
        instances: { [instance]: true },
      });
      expect(status.body).not.toContain('private_key');
      expect(status.body).not.toContain('123');
      const personalStatus = await handler(makeEvent('/github/status', { instance }));
      expect(JSON.parse(personalStatus.body)).toMatchObject({
        configured: false,
        connected: false,
      });
      const repos = await handler(makeEvent('/github/app/repos', { instance, pagination }));
      expect(repos.statusCode).toBe(200);
      const data = JSON.parse(repos.body);
      expect((pagination ? data.repos : data).map(({ fullName }) => fullName)).toEqual([
        `github:${instance}/acme/api`,
      ]);
      expect((await handler(makeEvent('/github/app/repos'))).statusCode).toBe(409);
    },
  );

  it.each([undefined, 'cursor'])(
    'refuses unknown hosts and unauthenticated users before accessing App secrets (%s)',
    async (pagination) => {
      const instance = 'git.example.org';
      vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', JSON.stringify({ [instance]: 'ghes-key' }));
      const handler = await loadHandler();
      expect(
        (
          await handler(
            makeEvent('/github/app/repos', {
              instance,
              pagination,
              authenticated: false,
            }),
          )
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await handler(
            makeEvent('/github/app/repos', {
              instance: 'unknown.example.org',
              pagination,
            }),
          )
        ).statusCode,
      ).toBe(400);
      expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(0);
      expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
    },
  );

  it('does not fall back to the public App when a GHES key is missing or malformed', async () => {
    const instance = 'git.example.org';
    vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', JSON.stringify({ [instance]: 'ghes-key' }));
    stubApp();
    secretsMock
      .on(GetSecretValueCommand, { SecretId: 'ghes-key' })
      .resolves({ SecretString: '{"app_id":"123"}' });
    const handler = await loadHandler();
    const status = await handler(makeEvent('/github/app/status'));
    expect(JSON.parse(status.body)).toEqual({ configured: true, instances: { [instance]: false } });
    expect((await handler(makeEvent('/github/app/repos', { instance }))).statusCode).toBe(409);
    expect(
      secretsMock
        .commandCalls(GetSecretValueCommand)
        .some((call) => call.args[0].input.SecretId === KEY_SECRET),
    ).toBe(false);
  });

  it.each([undefined, 'git.example.org'])(
    'sanitizes malformed App secret JSON before logging or responding (%s)',
    async (instance) => {
      stubApp();
      vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', JSON.stringify({ 'git.example.org': 'ghes-key' }));
      const marker = 'synthetic-key-fragment';
      secretsMock
        .on(GetSecretValueCommand, { SecretId: instance ? 'ghes-key' : KEY_SECRET })
        .resolves({ SecretString: `{"private_key":"${marker}\n"}` });
      globalThis.fetch = vi.fn();
      const handler = await loadHandler();
      const { Logger } = await import('@aws-lambda-powertools/logger');
      const logged = vi.spyOn(Logger.prototype, 'error');
      try {
        const response = await handler(makeEvent('/github/app/repos', { instance }));
        expect(response.statusCode).toBe(409);
        expect(JSON.parse(response.body).code).toBe('APP_NOT_CONFIGURED');
        expect(response.body).not.toContain(marker);
        expect(logged).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    },
  );

  it.each([undefined, 'git.example.org'])(
    'explains an unreadable App key without sending it to GitHub or the browser (%s)',
    async (instance) => {
      stubApp();
      vi.stubEnv('GITHUB_INSTANCE_APP_SECRETS', JSON.stringify({ 'git.example.org': 'ghes-key' }));
      const invalidKey = TEST_PEM.replace(/-----END RSA PRIVATE KEY-----/, '');
      secretsMock
        .on(GetSecretValueCommand, { SecretId: instance ? 'ghes-key' : KEY_SECRET })
        .resolves({
          SecretString: instance
            ? JSON.stringify({ app_id: '123', private_key: invalidKey })
            : invalidKey,
        });
      globalThis.fetch = vi.fn();
      const handler = await loadHandler();
      const response = await handler(makeEvent('/github/app/repos', { instance }));
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(response.body)).toEqual({
        code: 'APP_PRIVATE_KEY_INVALID',
        error:
          'GitHub App private key is invalid. Configure the complete, unencrypted RSA PEM file downloaded from the App settings.',
      });
      expect(response.body).not.toContain(TEST_PEM.split('\n')[1]);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    },
  );
});
