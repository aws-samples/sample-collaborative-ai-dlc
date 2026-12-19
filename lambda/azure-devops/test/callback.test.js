import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { createSignedState } from '../../shared/git-oauth.js';
import { handler } from '../index.js';

const secrets = mockClient(SecretsManagerClient);
const ssm = mockClient(SSMClient);
const ddb = mockClient(DynamoDBDocumentClient);
const path = '/api/azure-devops/callback';
// A state as the handler signs it. Its nonce has no record here: a delete on
// the mocked table always succeeds, so the state counts as unused. One-time
// use is covered in lambda/shared/test/git-handler-callback.test.js.
const signedState = (secret) =>
  createSignedState({ userId: 'test-user', ts: Date.now(), nonce: 'test-nonce' }, secret);
// What the handler did in DynamoDB apart from using the state up.
const connectionCalls = () =>
  ddb.calls().filter((call) => !String(call.args[0].input.Key?.userId).startsWith('oauth-state#'));
const postCallback = (code, state, sub = 'test-user') =>
  handler({
    httpMethod: 'POST',
    resource: path,
    path,
    body: new URLSearchParams({ code, state }).toString(),
    requestContext: { authorizer: { claims: sub ? { sub } : {} } },
  });

beforeEach(() => {
  vi.stubEnv('AZURE_DEVOPS_OAUTH_SECRET_NAME', 'test/azure-devops');
  vi.stubEnv('AZURE_DEVOPS_OAUTH_REDIRECT_URI', 'https://collab.example/azure-devops/callback');
  vi.stubEnv('GIT_TOKEN_SSM_PREFIX', 'test/git/tokens');
  vi.stubEnv('GIT_PROVIDER_CONNECTIONS_TABLE', 'test-connections');
  secrets.reset();
  ssm.reset();
  ddb.reset();
  secrets.on(GetSecretValueCommand).resolves({
    SecretString: JSON.stringify({
      client_id: 'test-client',
      client_secret: 'test-key',
      tenant: '00000000-0000-0000-0000-000000000001',
    }),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('exchanges the complete form-encoded code and stores the connection for the signed-in user of the signed state', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ access_token: 'test-token', token_type: 'Bearer' }))
    .mockResolvedValueOnce(Response.json({ id: 'test-profile' }));
  vi.stubGlobal('fetch', fetch);
  ssm.on(PutParameterCommand).resolves({});
  ddb.on(PutCommand).resolves({});
  const state = signedState('test-key');
  const code = `${'x'.repeat(2500)}+/=`;
  const result = await postCallback(code, state);
  expect(result.statusCode).toBe(200);
  expect(JSON.parse(result.body)).toEqual({ success: true });
  expect(fetch.mock.calls[0][1].body.get('code')).toBe(code);
  expect(ddb).toHaveReceivedCommandWith(PutCommand, {
    Item: expect.objectContaining({ provider: 'azure-devops', userId: 'test-user' }),
  });
});

it('rejects a form with a mismatched signature before contacting Entra or storing credentials', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const state = signedState('other-test-key');
  const result = await postCallback('test-code', state);
  expect(result.statusCode).toBe(400);
  expect(JSON.parse(result.body).error).toMatch(/state/);
  expect(fetch).not.toHaveBeenCalled();
  expect(ssm.calls()).toHaveLength(0);
  expect(ddb.calls()).toHaveLength(0);
});

it.each([
  ['without a session', null, 401],
  ['signed in as another account than the state names', 'other-user', 403],
])(
  'refuses a form %s before contacting Entra or storing credentials',
  async (_case, sub, status) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const state = signedState('test-key');
    const result = await postCallback('test-code', state, sub);
    expect(result.statusCode).toBe(status);
    expect(fetch).not.toHaveBeenCalled();
    expect(ssm.calls()).toHaveLength(0);
    expect(connectionCalls()).toHaveLength(0);
  },
);

it('requires authentication on a proxy route whose last path segment is callback', async () => {
  const result = await handler({
    httpMethod: 'POST',
    resource: '/api/azure-devops/{proxy+}',
    path: '/api/azure-devops/repos/callback',
  });
  expect(result.statusCode).toBe(401);
  expect(secrets.calls()).toHaveLength(0);
});

it.each([
  ['invalid_grant', 400, 400],
  ['interaction_required', 400, 400],
  ['consent_required', 400, 400],
  ['invalid_client', 401, 502],
  ['temporarily_unavailable', 503, 503],
])(
  'handles %s during a personal repository lookup',
  async (error, upstreamStatus, expectedStatus) => {
    vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
    const userId = 'test-user';
    const binding = { projectId: 'space', bindingKey: 'azure-devops#repo' };
    ddb.on(GetCommand).resolves({
      Item: {
        userId,
        provider: 'azure-devops',
        parameterName: '/test/dev/git-token/test-user/azure-devops',
      },
    });
    ddb.on(QueryCommand).resolves({ Items: [binding] });
    ddb.on(UpdateCommand).resolves({});
    ssm.on(GetParameterCommand).resolves({
      Parameter: {
        Value: JSON.stringify({ accessToken: 'test-access', refreshToken: 'test-refresh' }),
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({}, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ error }, { status: upstreamStatus })),
    );
    const result = await handler({
      httpMethod: 'GET',
      path: '/api/azure-devops/repos',
      requestContext: { authorizer: { claims: { sub: userId } } },
    });
    expect(result.statusCode).toBe(expectedStatus);
    if (expectedStatus === 400) {
      expect(JSON.parse(result.body).code).toBe('CREDENTIAL_REFRESH_FAILED');
      expect(ddb).toHaveReceivedCommandWith(QueryCommand, {
        ExpressionAttributeValues: { ':credentialRef': 'oauth#azure-devops#test-user' },
      });
      expect(ddb).toHaveReceivedCommandWith(UpdateCommand, {
        Key: binding,
        ExpressionAttributeValues: expect.objectContaining({ ':reason': 'oauth_refresh_failed' }),
      });
    } else {
      expect(ddb.commandCalls(QueryCommand)).toHaveLength(0);
      expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
    }
    expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(0);
  },
);

it('treats an invalid authorization code as a callback error without invalidating an existing grant', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 })),
  );
  const state = signedState('test-key');
  const result = await postCallback('used-code', state);
  expect(result.statusCode).toBe(400);
  expect(JSON.parse(result.body)).not.toHaveProperty('code');
  expect(connectionCalls()).toHaveLength(0);
});
