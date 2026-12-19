import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import {
  SSMClient,
  PutParameterCommand,
  DeleteParameterCommand,
  GetParameterCommand,
} from '@aws-sdk/client-ssm';
import crypto from 'crypto';

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);

const CONNECTIONS_TABLE = 'test-git-connections';
const PROVIDER_CONNECTIONS_TABLE = 'test-git-provider-connections';
const OAUTH_SECRET_NAME = 'test/gitlab-oauth';
const REDIRECT_URI = 'https://app.example.com/gitlab/callback';
const SSM_PREFIX = 'test/git/tokens';
const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret';
const USER_ID = 'user-123';

const loadHandler = async () => {
  vi.resetModules();
  return (await import('../index.js')).handler;
};

const makeEvent = (httpMethod, path, overrides = {}) => ({
  httpMethod,
  path,
  headers: overrides.headers || { origin: 'https://app.example.com' },
  requestContext: {
    authorizer: overrides.authorizer ?? { claims: { sub: USER_ID } },
  },
  queryStringParameters: overrides.queryStringParameters || null,
  body: overrides.body || null,
});

const mockOAuthSecret = (clientId = CLIENT_ID, clientSecret = CLIENT_SECRET) => {
  secretsMock.on(GetSecretValueCommand).resolves({
    SecretString: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
  });
};

const mockGitConnection = (
  item = { userId: USER_ID, provider: 'gitlab', parameterName: `/${SSM_PREFIX}/${USER_ID}` },
) => {
  ddbMock.on(GetCommand).resolves({ Item: item });
};

const mockResolveGitToken = (token = 'glpat-test-token', refreshToken = 'refresh-123') => {
  ssmMock.on(GetParameterCommand).resolves({
    Parameter: { Value: JSON.stringify({ accessToken: token, refreshToken }) },
  });
};

const mockFetch = (responses = []) => {
  const mock = vi.fn();
  let callIndex = 0;
  mock.mockImplementation(() => {
    const res = responses[callIndex] || responses[0];
    callIndex++;
    return Promise.resolve({
      status: res.status || 200,
      ok: (res.status || 200) >= 200 && (res.status || 200) < 300,
      json: () => Promise.resolve(res.body),
    });
  });
  globalThis.fetch = mock;
  return mock;
};

// A state as the handler signs it. Its nonce has no record here: a delete on
// the mocked table always succeeds, so the state counts as unused. One-time
// use is covered in lambda/shared/test/git-handler-callback.test.js.
const createSignedState = (payload, secret) => {
  const data = Buffer.from(JSON.stringify({ nonce: 'test-nonce', ...payload })).toString('base64');
  const hmac = crypto.createHmac('sha256', secret).update(data).digest('hex');
  return `${data}.${hmac}`;
};

describe('gitlab handler', () => {
  beforeEach(() => {
    ddbMock.reset();
    secretsMock.reset();
    ssmMock.reset();
    mockOAuthSecret();
    vi.stubEnv('GIT_CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('GIT_PROVIDER_CONNECTIONS_TABLE', PROVIDER_CONNECTIONS_TABLE);
    vi.stubEnv('GITLAB_OAUTH_SECRET_NAME', OAUTH_SECRET_NAME);
    vi.stubEnv('GITLAB_REDIRECT_URI', REDIRECT_URI);
    vi.stubEnv('GIT_TOKEN_SSM_PREFIX', SSM_PREFIX);
    vi.stubEnv('CORS_ALLOWED_ORIGINS', 'https://app.example.com');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete globalThis.fetch;
  });

  describe('getOAuthCredentials', () => {
    it('throws OAuthNotConfiguredError on ResourceNotFoundException', async () => {
      const err = new Error('Not found');
      err.name = 'ResourceNotFoundException';
      secretsMock.on(GetSecretValueCommand).rejects(err);

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/auth'));

      expect(res.statusCode).toBe(503);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('OAUTH_NOT_CONFIGURED');
    });

    it('throws OAuthNotConfiguredError when SecretString is missing', async () => {
      secretsMock.on(GetSecretValueCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/auth'));

      expect(res.statusCode).toBe(503);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('OAUTH_NOT_CONFIGURED');
    });

    it('throws OAuthNotConfiguredError when SecretString is not valid JSON', async () => {
      secretsMock.on(GetSecretValueCommand).resolves({ SecretString: 'not-json{' });

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/auth'));

      expect(res.statusCode).toBe(503);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('OAUTH_NOT_CONFIGURED');
    });

    it('throws OAuthNotConfiguredError when client_id is missing', async () => {
      secretsMock.on(GetSecretValueCommand).resolves({
        SecretString: JSON.stringify({ client_secret: 'secret' }),
      });

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/auth'));

      expect(res.statusCode).toBe(503);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('OAUTH_NOT_CONFIGURED');
    });
  });

  describe('OPTIONS', () => {
    it('returns 200 with empty body', async () => {
      const handler = await loadHandler();
      const res = await handler(makeEvent('OPTIONS', '/gitlab/anything', { authorizer: {} }));

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({});
    });
  });

  describe('GET /auth', () => {
    it('requires an authenticated user before reading the OAuth secret', async () => {
      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/auth', { authorizer: {} }));

      expect(res.statusCode).toBe(401);
      expect(secretsMock.calls()).toHaveLength(0);
    });

    it('returns GitLab OAuth URL with signed state', async () => {
      mockOAuthSecret();

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/auth'));

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.url).toContain('https://gitlab.com/oauth/authorize');
      expect(body.url).toContain(`client_id=${CLIENT_ID}`);
      expect(body.url).toContain('state=');
      expect(body.url).toContain('response_type=code');
      expect(body.url).toContain(encodeURIComponent('api read_user'));
    });
  });

  describe('GET /status platform identity (#1210)', () => {
    it('reports a host that has a platform identity, without reading its secret', async () => {
      mockOAuthSecret();
      mockGitConnection({
        userId: USER_ID,
        provider: 'gitlab',
        scope: 'api read_user',
        parameterName: `/${SSM_PREFIX}/${USER_ID}`,
      });
      const handler = await loadHandler();
      let res = await handler(makeEvent('GET', '/gitlab/status'));
      expect(JSON.parse(res.body)).not.toHaveProperty('platformIdentity');

      vi.stubEnv(
        'GITLAB_PLATFORM_IDENTITY_SECRETS',
        JSON.stringify({ 'gitlab.com': 'gitlab-platform-token' }),
      );
      vi.stubEnv('GITLAB_DEFAULT_AUTH_TYPE', 'gitlab-platform');
      res = await handler(makeEvent('GET', '/gitlab/status'));
      expect(JSON.parse(res.body)).toMatchObject({
        connected: true,
        platformIdentity: { configured: true, defaultAuthType: 'gitlab-platform' },
      });
      expect(
        secretsMock
          .commandCalls(GetSecretValueCommand)
          .every((call) => call.args[0].input.SecretId !== 'gitlab-platform-token'),
      ).toBe(true);
    });
  });

  describe('self-managed instance', () => {
    const instance = 'git.example.com';
    beforeEach(() =>
      vi.stubEnv('GITLAB_INSTANCE_SECRETS', JSON.stringify({ [instance]: 'private-app' })),
    );

    it('uses the registered app through consent, callback, discovery and disconnect', async () => {
      secretsMock.on(GetSecretValueCommand, { SecretId: 'private-app' }).resolves({
        SecretString: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
      });
      const handler = await loadHandler();
      const request = (method, route, params) =>
        handler(makeEvent(method, `/gitlab/${route}`, { queryStringParameters: params }));
      const auth = await request('GET', 'auth', { instance });
      const consent = new URL(JSON.parse(auth.body).url);
      expect(consent.origin).toBe(`https://${instance}`);
      const fetch = mockFetch([
        { body: { access_token: 'access', refresh_token: 'refresh', scope: 'api read_user' } },
        { body: { id: 1, username: 'developer' } },
        { body: [{ id: 7, path_with_namespace: 'group/sub/repo' }] },
      ]);
      const callback = await request('GET', 'callback', {
        code: 'code',
        state: consent.searchParams.get('state'),
      });
      expect(JSON.parse(callback.body)).toEqual({ success: true, instance });
      // Besides the connection, the table gets the record of the state's nonce
      // at consent and loses it at the callback.
      const row = ddbMock.commandCalls(PutCommand, { Item: { userId: USER_ID } })[0].args[0].input
        .Item;
      expect(row).toMatchObject({
        userId: USER_ID,
        providerInstance: `gitlab#${instance}`,
        instance,
      });
      expect(row.parameterName).not.toBe(`/${SSM_PREFIX}/${USER_ID}/gitlab`);
      expect(ssmMock).toHaveReceivedCommandWith(PutParameterCommand, { Name: row.parameterName });
      ddbMock
        .on(GetCommand, {
          TableName: PROVIDER_CONNECTIONS_TABLE,
          Key: { userId: USER_ID, providerInstance: row.providerInstance },
        })
        .resolves({ Item: row });
      mockResolveGitToken();
      const repos = await request('GET', 'repos', { instance });
      expect(JSON.parse(repos.body)[0].fullName).toBe(`gitlab:${instance}/group/sub/repo`);
      expect(fetch.mock.calls.map(([url]) => new URL(url).host)).toEqual([
        instance,
        instance,
        instance,
      ]);
      const result = await request('DELETE', 'disconnect', { instance });
      expect(result.statusCode).toBe(200);
      expect(ssmMock).toHaveReceivedCommandWith(DeleteParameterCommand, {
        Name: row.parameterName,
      });
      expect(ddbMock.commandCalls(DeleteCommand, { Key: { userId: USER_ID } })).toHaveLength(1);
      expect(ddbMock).toHaveReceivedCommandWith(DeleteCommand, {
        Key: { userId: USER_ID, providerInstance: row.providerInstance },
      });
    });

    it('keeps same-name public and self-managed projects and tokens independent across disconnect', async () => {
      const userPrefix = `/${SSM_PREFIX}/${USER_ID}`;
      const rows = new Map(
        ['public', instance].map((host) => [
          `gitlab#${host}`,
          {
            userId: USER_ID,
            provider: 'gitlab',
            parameterName: `${userPrefix}/${host === 'public' ? 'gitlab' : 'gitlab-private'}`,
            ...(host === 'public' ? {} : { instance }),
          },
        ]),
      );
      ddbMock.on(GetCommand).callsFake(({ Key }) => ({ Item: rows.get(Key.providerInstance) }));
      ddbMock.on(DeleteCommand).callsFake(({ Key }) => {
        rows.delete(Key.providerInstance);
        return {};
      });
      ssmMock.on(GetParameterCommand).callsFake(({ Name }) => ({
        Parameter: {
          Value: JSON.stringify({
            accessToken: Name.endsWith('-private') ? 'private-token' : 'public-token',
          }),
        },
      }));
      const fetch = mockFetch([{ body: [{ id: 1, path_with_namespace: 'group/repo' }] }]);
      const handler = await loadHandler();
      const list = async (params) =>
        JSON.parse(
          (await handler(makeEvent('GET', '/gitlab/repos', { queryStringParameters: params })))
            .body,
        );
      expect((await list({ instance }))[0].fullName).toBe(`gitlab:${instance}/group/repo`);
      await handler(
        makeEvent('DELETE', '/gitlab/disconnect', { queryStringParameters: { instance } }),
      );
      expect(rows.has(`gitlab#${instance}`)).toBe(false);
      expect((await list({}))[0].fullName).toBe('group/repo');
      expect(
        fetch.mock.calls.map(([url, options]) => [
          new URL(url).host,
          options.headers.Authorization,
        ]),
      ).toEqual([
        [instance, 'Bearer private-token'],
        ['gitlab.com', 'Bearer public-token'],
      ]);
    });

    it('rejects unknown hosts before a secret read and tampered state before token exchange', async () => {
      const handler = await loadHandler();
      const fetch = mockFetch();
      const unregistered = await handler(
        makeEvent('GET', '/gitlab/auth', {
          queryStringParameters: { instance: 'unknown.example.com' },
        }),
      );
      expect(unregistered.statusCode).toBe(400);
      expect(secretsMock).toHaveReceivedCommandTimes(GetSecretValueCommand, 0);
      mockOAuthSecret();
      const state = createSignedState(
        { userId: USER_ID, ts: Date.now(), instance },
        'different-signing-key',
      );
      const callback = await handler(
        makeEvent('GET', '/gitlab/callback', { queryStringParameters: { code: 'code', state } }),
      );
      expect(callback.statusCode).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('routes encoded project queries to the private connection and host', async () => {
      mockGitConnection();
      mockResolveGitToken();
      const fetch = mockFetch([{ body: [{ name: 'main' }] }]);
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/branches', {
          queryStringParameters: {
            project: encodeURIComponent(`gitlab:${instance}/group/widgets`),
          },
        }),
      );
      expect(res.statusCode).toBe(200);
      expect(new URL(fetch.mock.calls[0][0]).host).toBe(instance);
      expect(ddbMock.commandCalls(GetCommand)[0].args[0].input.Key.providerInstance).toBe(
        `gitlab#${instance}`,
      );
    });

    it('does not fall back to the legacy token on a private connection miss', async () => {
      ddbMock.on(GetCommand).resolves({});
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/status', { queryStringParameters: { instance } }),
      );
      expect(JSON.parse(res.body)).toEqual({ connected: false, instances: [instance] });
      expect(ddbMock).toHaveReceivedCommandTimes(GetCommand, 1);
      expect(ddbMock).toHaveReceivedCommandWith(GetCommand, {
        TableName: PROVIDER_CONNECTIONS_TABLE,
        Key: { userId: USER_ID, providerInstance: `gitlab#${instance}` },
      });
    });
  });

  describe('GET /callback', () => {
    it('returns 400 when code is missing', async () => {
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { state: 'something' },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('Missing code parameter');
    });

    it('returns 400 when state is missing', async () => {
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { code: 'abc' },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('Missing state parameter');
    });

    it('rejects tampered state signature', async () => {
      mockOAuthSecret();
      const fetchMock = mockFetch([{ body: {} }]);

      const state = createSignedState({ userId: USER_ID, ts: Date.now() }, CLIENT_SECRET);
      const [data] = state.split('.');
      const tampered = `${data}.${'a'.repeat(64)}`;

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { code: 'abc', state: tampered },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('Invalid or tampered state parameter');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['a caller without a session', {}, 401],
      ['another account than the state names', { claims: { sub: 'user-456' } }, 403],
    ])('refuses %s and redeems no code', async (_case, authorizer, status) => {
      mockOAuthSecret();
      const fetchMock = mockFetch([{ body: { access_token: 'glpat-new', token_type: 'bearer' } }]);
      const state = createSignedState({ userId: USER_ID, ts: Date.now() }, CLIENT_SECRET);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          authorizer,
          queryStringParameters: { code: 'valid-code', state },
        }),
      );

      expect(res.statusCode).toBe(status);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    it('rejects state older than 10 minutes', async () => {
      mockOAuthSecret();
      const fetchMock = mockFetch([{ body: {} }]);

      const expiredState = createSignedState(
        { userId: USER_ID, ts: Date.now() - 11 * 60 * 1000 },
        CLIENT_SECRET,
      );

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { code: 'abc', state: expiredState },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('OAuth state expired, please try again');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('exchanges code for token and stores in SSM + DynamoDB', async () => {
      mockOAuthSecret();
      ssmMock.on(PutParameterCommand).resolves({});
      ddbMock.on(PutCommand).resolves({});

      const validState = createSignedState({ userId: USER_ID, ts: Date.now() }, CLIENT_SECRET);
      mockFetch([
        {
          body: {
            access_token: 'glpat-new',
            refresh_token: 'refresh-new',
            token_type: 'bearer',
            scope: 'api read_user',
          },
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { code: 'valid-code', state: validState },
        }),
      );

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ success: true });

      expect(ssmMock).toHaveReceivedCommandWith(PutParameterCommand, {
        Name: `/${SSM_PREFIX}/${USER_ID}/gitlab`,
        Value: JSON.stringify({
          accessToken: 'glpat-new',
          refreshToken: 'refresh-new',
          tokenType: 'bearer',
        }),
        Type: 'SecureString',
        Overwrite: true,
      });

      expect(ddbMock).toHaveReceivedCommandWith(PutCommand, {
        TableName: PROVIDER_CONNECTIONS_TABLE,
        Item: expect.objectContaining({
          userId: USER_ID,
          provider: 'gitlab',
          parameterName: `/${SSM_PREFIX}/${USER_ID}/gitlab`,
          scope: 'api read_user',
        }),
      });
    });

    it('persists expiresAt when the token response includes expires_in', async () => {
      mockOAuthSecret();
      const validState = createSignedState({ userId: USER_ID, ts: Date.now() }, CLIENT_SECRET);
      ssmMock.on(PutParameterCommand).resolves({});
      ddbMock.on(PutCommand).resolves({});
      mockFetch([
        {
          body: {
            access_token: 'glpat-new',
            refresh_token: 'refresh-new',
            token_type: 'bearer',
            scope: 'api read_user',
            expires_in: 7200,
          },
        },
      ]);

      const before = Date.now();
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { code: 'valid-code', state: validState },
        }),
      );

      expect(res.statusCode).toBe(200);
      const put = ssmMock.commandCalls(PutParameterCommand)[0].args[0].input;
      const persisted = JSON.parse(put.Value);
      expect(persisted).toMatchObject({
        accessToken: 'glpat-new',
        refreshToken: 'refresh-new',
        tokenType: 'bearer',
      });
      // expiresAt ~= now + 7200s, allowing for test execution time.
      expect(persisted.expiresAt).toBeGreaterThanOrEqual(before + 7200 * 1000 - 5000);
      expect(persisted.expiresAt).toBeLessThanOrEqual(Date.now() + 7200 * 1000 + 5000);
    });

    it('surfaces GitLab error_description on token exchange failure', async () => {
      mockOAuthSecret();
      const validState = createSignedState({ userId: USER_ID, ts: Date.now() }, CLIENT_SECRET);
      mockFetch([
        {
          body: {
            error: 'invalid_grant',
            error_description: 'The authorization code has expired.',
          },
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/callback', {
          queryStringParameters: { code: 'bad-code', state: validState },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('The authorization code has expired.');
    });
  });

  describe('GET /status', () => {
    it('returns 401 without userId', async () => {
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/status', {
          authorizer: { claims: {} },
        }),
      );

      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body).error).toBe('Unauthorized');
    });

    it('returns connected: true when DynamoDB item exists', async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { userId: USER_ID, provider: 'gitlab', scope: 'api read_user' },
      });

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/status'));

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual({ connected: true, provider: 'gitlab' });
    });

    it('requires reauthorization when the stored token lacks api scope', async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { userId: USER_ID, provider: 'gitlab', scope: 'read_user' },
      });

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/status'));

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        connected: false,
        provider: 'gitlab',
        reauthorizationRequired: true,
        missingScopes: ['api'],
      });
    });

    it('returns connected: false when no DynamoDB item', async () => {
      ddbMock.on(GetCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/status'));

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual({ connected: false });
    });

    it('returns connected: false when the only connection belongs to GitHub', async () => {
      // The user's only git connection is a legacy GitHub row (keyed by userId
      // alone). It must NOT make GitLab look connected — the store's new-table
      // read (keyed userId+gitlab) misses, and the legacy fallback rejects the
      // github row for a gitlab request.
      ddbMock
        .on(GetCommand, { TableName: PROVIDER_CONNECTIONS_TABLE })
        .resolves({ Item: undefined });
      ddbMock.on(GetCommand, { TableName: CONNECTIONS_TABLE }).resolves({
        Item: { userId: USER_ID, provider: 'github', parameterName: `/${SSM_PREFIX}/${USER_ID}` },
      });

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/status'));

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        connected: false,
      });
    });

    it('does not use a GitHub connection for GitLab repo listing', async () => {
      ddbMock
        .on(GetCommand, { TableName: PROVIDER_CONNECTIONS_TABLE })
        .resolves({ Item: undefined });
      ddbMock.on(GetCommand, { TableName: CONNECTIONS_TABLE }).resolves({
        Item: { userId: USER_ID, provider: 'github', parameterName: `/${SSM_PREFIX}/${USER_ID}` },
      });

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/repos'));

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('GitLab not connected');
    });

    it('does not delete a GitHub connection on GitLab disconnect', async () => {
      ddbMock
        .on(GetCommand, { TableName: PROVIDER_CONNECTIONS_TABLE })
        .resolves({ Item: undefined });
      ddbMock.on(GetCommand, { TableName: CONNECTIONS_TABLE }).resolves({
        Item: { userId: USER_ID, provider: 'github', parameterName: `/${SSM_PREFIX}/${USER_ID}` },
      });
      ssmMock.on(DeleteParameterCommand).resolves({});
      ddbMock.on(DeleteCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(makeEvent('DELETE', '/gitlab/disconnect'));

      expect(res.statusCode).toBe(200);
      expect(ssmMock).toHaveReceivedCommandTimes(DeleteParameterCommand, 0);
      expect(ddbMock).toHaveReceivedCommandTimes(DeleteCommand, 0);
    });
  });

  describe('GET /repos', () => {
    it('returns 401 without userId', async () => {
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/repos', {
          authorizer: { claims: {} },
        }),
      );

      expect(res.statusCode).toBe(401);
    });

    it('returns 400 when GitLab not connected', async () => {
      ddbMock.on(GetCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/repos'));

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('GitLab not connected');
    });

    it('returns mapped project list', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        {
          body: [
            {
              id: 101,
              name: 'project1',
              path_with_namespace: 'group/project1',
              visibility: 'private',
              default_branch: 'main',
            },
            {
              id: 102,
              name: 'project2',
              path_with_namespace: 'group/project2',
              visibility: 'public',
              default_branch: 'develop',
            },
          ],
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/repos'));

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual([
        {
          id: 101,
          name: 'project1',
          fullName: 'group/project1',
          private: true,
          defaultBranch: 'main',
        },
        {
          id: 102,
          name: 'project2',
          fullName: 'group/project2',
          private: false,
          defaultBranch: 'develop',
        },
      ]);
    });

    it('answers a page request with its list as a single page', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        {
          body: [
            {
              id: 101,
              name: 'project1',
              path_with_namespace: 'group/project1',
              visibility: 'private',
              default_branch: 'main',
            },
          ],
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/repos', { queryStringParameters: { page: '2' } }),
      );

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        repos: [
          {
            id: 101,
            name: 'project1',
            fullName: 'group/project1',
            private: true,
            defaultBranch: 'main',
          },
        ],
        nextPage: null,
      });
    });

    it('passes ?q= to GitLab as a namespace-aware project search', async () => {
      mockGitConnection();
      mockResolveGitToken();
      const fetchMock = mockFetch([{ body: [] }]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/repos', { queryStringParameters: { q: 'emu steering' } }),
      );

      expect(res.statusCode).toBe(200);
      const url = fetchMock.mock.calls[0][0];
      expect(url).toContain('membership=true&min_access_level=30');
      expect(url).toContain('&search=emu%20steering&search_namespaces=true');
    });

    describe('token expiry while parallel pages are in flight', () => {
      const BINDINGS_TABLE = 'test-source-control-bindings';
      const fullPage = (n) =>
        Array.from({ length: 100 }, (_, i) => ({
          id: n * 100 + i,
          name: `p${n}-${i}`,
          path_with_namespace: `g/p${n}-${i}`,
          visibility: 'private',
        }));

      // GitLab double: page 1 succeeds with the stored token, which then
      // expires; /oauth/token answers with `refreshResult`.
      const stubGitLab = (refreshResult) => {
        let valid = ['glpat-old'];
        let projectCalls = 0;
        const refreshBodies = [];
        globalThis.fetch = vi.fn(async (url, options) => {
          if (url === 'https://gitlab.com/oauth/token') {
            refreshBodies.push(JSON.parse(options.body));
            await new Promise((r) => setTimeout(r, 5));
            if (refreshResult.error) return { status: 400, json: async () => refreshResult };
            valid = [refreshResult.access_token];
            return { status: 200, json: async () => refreshResult };
          }
          projectCalls += 1;
          const page = Number(new URL(url).searchParams.get('page'));
          const token = options.headers.Authorization.replace('Bearer ', '');
          const accepted = valid.includes(token);
          if (projectCalls === 1) valid = [];
          if (!accepted) {
            return { status: 401, ok: false, json: async () => ({ message: '401 Unauthorized' }) };
          }
          return {
            status: 200,
            ok: true,
            json: async () => fullPage(page),
            headers: { get: (h) => (h === 'x-total-pages' ? '3' : null) },
          };
        });
        return { refreshBodies };
      };

      beforeEach(() => {
        vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', BINDINGS_TABLE);
        mockOAuthSecret();
        mockGitConnection();
        mockResolveGitToken('glpat-old', 'refresh-old');
        ssmMock.on(PutParameterCommand).resolves({});
        ddbMock.on(PutCommand).resolves({});
        ddbMock.on(QueryCommand).resolves({
          Items: [{ projectId: 'proj-1', bindingKey: 'repo#g/p', credentialRef: 'x' }],
        });
        ddbMock.on(UpdateCommand).resolves({});
      });

      it('refreshes once, retries both pages and leaves bindings valid', async () => {
        const { refreshBodies } = stubGitLab({
          access_token: 'glpat-new',
          refresh_token: 'refresh-new',
          token_type: 'bearer',
          scope: 'api read_user',
        });

        const handler = await loadHandler();
        const res = await handler(makeEvent('GET', '/gitlab/repos'));

        expect(res.statusCode).toBe(200);
        expect(JSON.parse(res.body).map((r) => r.id)).toEqual(
          Array.from({ length: 300 }, (_, i) => i + 100),
        );
        expect(refreshBodies).toHaveLength(1);
        expect(refreshBodies[0].refresh_token).toBe('refresh-old');
        expect(ssmMock).toHaveReceivedCommandTimes(PutParameterCommand, 1);
        expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 0);
      });

      it('keeps a genuine refresh rejection as one refresh and one invalidation', async () => {
        const { refreshBodies } = stubGitLab({
          error: 'invalid_grant',
          error_description: 'The provided authorization grant is invalid',
        });

        const handler = await loadHandler();
        const res = await handler(makeEvent('GET', '/gitlab/repos'));

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toBe('401 Unauthorized');
        expect(refreshBodies).toHaveLength(1);
        expect(ssmMock).toHaveReceivedCommandTimes(PutParameterCommand, 0);
        expect(ddbMock).toHaveReceivedCommandWith(UpdateCommand, {
          TableName: BINDINGS_TABLE,
          ExpressionAttributeValues: expect.objectContaining({
            ':reason': 'oauth_refresh_failed',
          }),
        });
        expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 1);
      });

      it('preserves bindings when Secrets Manager fails before refresh', async () => {
        const { refreshBodies } = stubGitLab({});
        secretsMock.on(GetSecretValueCommand).rejects(new Error('Secrets Manager unavailable'));

        const handler = await loadHandler();
        const res = await handler(makeEvent('GET', '/gitlab/repos'));

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toBe('401 Unauthorized');
        expect(secretsMock).toHaveReceivedCommand(GetSecretValueCommand);
        expect(globalThis.fetch).toHaveBeenCalled();
        expect(refreshBodies).toHaveLength(0);
        expect(ssmMock).toHaveReceivedCommandTimes(PutParameterCommand, 0);
        expect(ddbMock).toHaveReceivedCommandTimes(QueryCommand, 0);
        expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 0);
      });
    });

    it('returns 400 when GitLab API returns an error object instead of array', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([{ body: { message: '401 Unauthorized' } }]);

      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/repos'));

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('401 Unauthorized');
    });
  });

  describe('GET /projects/branches?project=', () => {
    it('returns branch names', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        {
          body: [{ name: 'main' }, { name: 'develop' }, { name: 'feature/x' }],
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/branches', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual({ branches: ['main', 'develop', 'feature/x'] });
    });

    it('returns empty list when GitLab returns 404', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([{ status: 404, body: { message: 'Not Found' } }]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/branches', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ branches: [] });
    });

    it('returns 400 when GitLab not connected', async () => {
      ddbMock.on(GetCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/branches', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('GitLab not connected');
    });

    it('includes the project default branch when available', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        { body: [{ name: 'main' }, { name: 'develop' }] },
        { body: { default_branch: 'develop' } },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/branches', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        branches: ['main', 'develop'],
        defaultBranch: 'develop',
      });
    });

    it('passes the URL-encoded namespaced project path through to the GitLab API', async () => {
      mockGitConnection();
      mockResolveGitToken();
      const fetchMock = mockFetch([{ body: [{ name: 'main' }] }]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/branches', {
          queryStringParameters: { project: encodeURIComponent('group/subgroup/widgets') },
        }),
      );

      expect(res.statusCode).toBe(200);
      // The Lambda must URL-encode the namespaced path into the GitLab API path.
      expect(fetchMock.mock.calls[0][0]).toContain(
        `/projects/${encodeURIComponent('group/subgroup/widgets')}/repository/branches`,
      );
    });
  });

  describe('GET /projects/tree?project=', () => {
    it('returns tree filtered to blobs only', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        {
          body: [
            { path: 'src/index.js', type: 'blob', id: 'abc' },
            { path: 'src', type: 'tree', id: 'def' },
            { path: 'README.md', type: 'blob', id: 'ghi' },
          ],
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/tree', {
          queryStringParameters: { project: encodeURIComponent('group/widgets'), branch: 'main' },
        }),
      );

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.tree).toEqual([
        { path: 'src/index.js', sha: 'abc', size: 0 },
        { path: 'README.md', sha: 'ghi', size: 0 },
      ]);
    });

    it('returns 400 when GitLab returns error message', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([{ body: { message: '404 Tree Not Found' } }]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/tree', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('404 Tree Not Found');
    });
  });

  describe('GET /projects/contents?project=', () => {
    it('returns base64-decoded file content', async () => {
      mockGitConnection();
      mockResolveGitToken();
      const fileContent = 'console.log("hello");';
      mockFetch([
        {
          body: {
            file_path: 'src/index.js',
            blob_id: 'abc123',
            size: fileContent.length,
            content: Buffer.from(fileContent).toString('base64'),
          },
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/contents', {
          queryStringParameters: {
            project: encodeURIComponent('group/widgets'),
            path: 'src/index.js',
            branch: 'main',
          },
        }),
      );

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toEqual({
        path: 'src/index.js',
        sha: 'abc123',
        size: fileContent.length,
        content: fileContent,
      });
    });

    it('returns 400 when path parameter is missing', async () => {
      mockGitConnection();
      mockResolveGitToken();

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/contents', {
          queryStringParameters: { project: encodeURIComponent('group/widgets'), branch: 'main' },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('Missing path parameter');
    });
  });

  describe('GET /projects/merge_requests/:iid/notes?project=', () => {
    it('merges notes and discussion comments sorted by createdAt', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        {
          body: [
            {
              id: 1,
              body: 'general comment',
              system: false,
              author: { username: 'alice', avatar_url: 'http://a' },
              created_at: '2024-01-02T00:00:00Z',
              updated_at: '2024-01-02T00:00:00Z',
            },
          ],
        },
        {
          body: [
            {
              notes: [
                {
                  id: 2,
                  body: 'inline comment',
                  author: { username: 'bob', avatar_url: 'http://b' },
                  position: { new_path: 'f.js', new_line: 10 },
                  created_at: '2024-01-01T00:00:00Z',
                  updated_at: '2024-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/merge_requests/42/notes', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.comments).toHaveLength(2);
      expect(body.comments[0].type).toBe('review');
      expect(body.comments[0].id).toBe(2);
      expect(body.comments[0].path).toBe('f.js');
      expect(body.comments[0].line).toBe(10);
      expect(body.comments[1].type).toBe('issue');
      expect(body.comments[1].id).toBe(1);
    });

    it('returns 400 when GitLab not connected', async () => {
      ddbMock.on(GetCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('GET', '/gitlab/projects/merge_requests/42/notes', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('GitLab not connected');
    });
  });

  describe('POST /projects/merge_requests/:iid/notes?project=', () => {
    it('creates a general MR note when path and line are not provided', async () => {
      mockGitConnection();
      mockResolveGitToken();
      mockFetch([
        {
          body: {
            id: 99,
            body: 'looks good',
            author: { username: 'alice', avatar_url: 'http://a' },
            created_at: '2024-01-01T00:00:00Z',
          },
        },
      ]);

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('POST', '/gitlab/projects/merge_requests/42/notes', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
          body: JSON.stringify({ body: 'looks good' }),
        }),
      );

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.id).toBe(99);
      expect(body.body).toBe('looks good');
    });

    it('returns 400 when comment body is missing', async () => {
      mockGitConnection();
      mockResolveGitToken();

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('POST', '/gitlab/projects/merge_requests/42/notes', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
          body: JSON.stringify({}),
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('Comment body is required');
    });

    it('returns 400 when GitLab not connected', async () => {
      ddbMock.on(GetCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(
        makeEvent('POST', '/gitlab/projects/merge_requests/42/notes', {
          queryStringParameters: { project: encodeURIComponent('group/widgets') },
          body: JSON.stringify({ body: 'hi' }),
        }),
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('GitLab not connected');
    });
  });

  describe('DELETE /disconnect', () => {
    it('deletes SSM parameter and DynamoDB row', async () => {
      ddbMock.on(GetCommand).resolves({
        Item: { userId: USER_ID, provider: 'gitlab', parameterName: `/${SSM_PREFIX}/${USER_ID}` },
      });
      ssmMock.on(DeleteParameterCommand).resolves({});
      ddbMock.on(DeleteCommand).resolves({});

      const handler = await loadHandler();
      const res = await handler(makeEvent('DELETE', '/gitlab/disconnect'));

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ success: true });
      expect(ssmMock).toHaveReceivedCommandWith(DeleteParameterCommand, {
        Name: `/${SSM_PREFIX}/${USER_ID}`,
      });
      expect(ddbMock).toHaveReceivedCommandWith(DeleteCommand, {
        TableName: CONNECTIONS_TABLE,
        Key: { userId: USER_ID },
      });
    });

    it('returns 401 without userId', async () => {
      const handler = await loadHandler();
      const res = await handler(
        makeEvent('DELETE', '/gitlab/disconnect', {
          authorizer: { claims: {} },
        }),
      );

      expect(res.statusCode).toBe(401);
    });
  });

  describe('unknown routes', () => {
    it('returns 404 for unknown paths', async () => {
      const handler = await loadHandler();
      const res = await handler(makeEvent('GET', '/gitlab/unknown'));

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body).error).toBe('Not found');
    });
  });

  describe('CORS headers', () => {
    it('includes correct CORS headers on responses', async () => {
      const handler = await loadHandler();
      const res = await handler(makeEvent('OPTIONS', '/gitlab/test'));

      expect(res.headers['Access-Control-Allow-Origin']).toBe('https://app.example.com');
      expect(res.headers['Access-Control-Allow-Methods']).toBe('GET,POST,DELETE,OPTIONS');
      expect(res.headers['Content-Type']).toBe('application/json');
      expect(res.headers['Access-Control-Allow-Headers']).toContain('Authorization');
    });
  });
});
