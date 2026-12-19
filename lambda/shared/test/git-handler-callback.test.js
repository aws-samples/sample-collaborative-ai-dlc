import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, PutParameterCommand } from '@aws-sdk/client-ssm';
import { createGitHandler } from '../git-handler.js';
import { OAUTH_ACCOUNT_MISMATCH_ERROR, createSignedState } from '../git-oauth.js';
import { getProvider } from '../git-providers.js';

const ddb = mockClient(DynamoDBDocumentClient);
const secrets = mockClient(SecretsManagerClient);
const ssm = mockClient(SSMClient);
const CLIENT_SECRET = 'example-secret';

// An authorize URL can be passed on: one account asks for it, and another
// person approves at the provider and comes back with their own code.
const INITIATOR = 'user-initiator';
const APPROVER = 'user-approver';

const session = (sub) => ({ requestContext: { authorizer: { claims: sub ? { sub } : {} } } });

describe.each(['github', 'gitlab', 'bitbucket', 'azure-devops'])('%s OAuth callback', (id) => {
  const provider = getProvider(id);
  const exchangeCode = vi.fn();
  const handler = createGitHandler(
    {
      ...provider,
      oauth: { ...provider.oauth, exchangeCode },
      getAuthenticatedUser: async () => ({ login: 'approver-login' }),
    },
    {},
  );

  // The callback page sends the code and state as a query string, or as a
  // form when the code is too long for one (Azure Repos).
  const transports = {
    query: (params, sub) => ({
      httpMethod: 'GET',
      path: `/api/${id}/callback`,
      resource: `/api/${id}/callback`,
      queryStringParameters: params,
      ...session(sub),
    }),
    form: (params, sub) => ({
      httpMethod: 'POST',
      path: `/api/${id}/callback`,
      resource: `/api/${id}/callback`,
      body: new URLSearchParams(params).toString(),
      ...session(sub),
    }),
  };
  const stateFor = (userId) => createSignedState({ userId, ts: Date.now() }, CLIENT_SECRET);
  const expectNothingStored = () => {
    expect(exchangeCode).not.toHaveBeenCalled();
    expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  };

  beforeEach(() => {
    ddb.reset();
    secrets.reset();
    ssm.reset();
    exchangeCode.mockReset();
    exchangeCode.mockResolvedValue({ accessToken: 'approver-token', tokenType: 'bearer' });
    vi.stubEnv('GIT_PROVIDER_CONNECTIONS_TABLE', 'test-provider-connections');
    vi.stubEnv('GIT_TOKEN_SSM_PREFIX', 'test/git/tokens');
    vi.stubEnv(provider.oauth.secretEnvName, 'test-oauth');
    secrets.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({ client_id: 'example-client', client_secret: CLIENT_SECRET }),
    });
    ssm.on(PutParameterCommand).resolves({});
    ddb.on(PutCommand).resolves({});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe.each(Object.keys(transports))('sent as a %s', (transport) => {
    const callback = (params, sub) => handler(transports[transport](params, sub));

    it('stores the grant for the signed-in account that started the authorization', async () => {
      const result = await callback(
        { code: 'approver-code', state: stateFor(INITIATOR) },
        INITIATOR,
      );
      expect(result.statusCode).toBe(200);
      expect(exchangeCode).toHaveBeenCalledWith(expect.objectContaining({ code: 'approver-code' }));
      expect(ssm).toHaveReceivedCommandWith(PutParameterCommand, {
        Name: `/test/git/tokens/${INITIATOR}/${id}`,
      });
      expect(ddb).toHaveReceivedCommandWith(PutCommand, {
        Item: expect.objectContaining({ userId: INITIATOR, provider: id }),
      });
    });

    it('refuses a state of another account before redeeming the code', async () => {
      const result = await callback(
        { code: 'approver-code', state: stateFor(INITIATOR) },
        APPROVER,
      );
      expect(result.statusCode).toBe(403);
      expect(JSON.parse(result.body)).toEqual({ error: OAUTH_ACCOUNT_MISMATCH_ERROR });
      expectNothingStored();
    });

    it('refuses a caller without a session before reading the app secret', async () => {
      const result = await callback({ code: 'approver-code', state: stateFor(INITIATOR) });
      expect(result.statusCode).toBe(401);
      expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
      expectNothingStored();
    });
  });
});
