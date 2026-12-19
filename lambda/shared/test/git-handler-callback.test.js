import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, PutParameterCommand } from '@aws-sdk/client-ssm';
import { createGitHandler } from '../git-handler.js';
import {
  OAUTH_ACCOUNT_MISMATCH_ERROR,
  OAUTH_STATE_USED_ERROR,
  createSignedState,
} from '../git-oauth.js';
import { getProvider } from '../git-providers.js';
import { keepOAuthStateRecords } from './helpers/oauth-state-records.js';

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
  // The state of the authorize URL the platform hands to a signed-in account.
  const stateFor = async (userId) => {
    const result = await handler({
      httpMethod: 'GET',
      path: `/api/${id}/auth`,
      resource: `/api/${id}/auth`,
      ...session(userId),
    });
    expect(result.statusCode).toBe(200);
    return new URL(JSON.parse(result.body).url).searchParams.get('state');
  };
  const storedConnections = () =>
    ddb.commandCalls(PutCommand).filter((call) => call.args[0].input.Item.provider);
  const expectNothingStored = () => {
    expect(exchangeCode).not.toHaveBeenCalled();
    expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(0);
    expect(storedConnections()).toHaveLength(0);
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
    vi.stubEnv(provider.oauth.redirectUriEnvName, `https://collab.example/${id}/callback`);
    secrets.on(GetSecretValueCommand).resolves({
      SecretString: JSON.stringify({
        client_id: 'example-client',
        client_secret: CLIENT_SECRET,
        // Read by Azure Repos only, whose authorize URL is the tenant's.
        tenant: '00000000-0000-0000-0000-000000000001',
      }),
    });
    ssm.on(PutParameterCommand).resolves({});
    keepOAuthStateRecords(ddb);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe.each(Object.keys(transports))('sent as a %s', (transport) => {
    const callback = (params, sub) => handler(transports[transport](params, sub));

    it('stores the grant for the signed-in account that started the authorization', async () => {
      const result = await callback(
        { code: 'approver-code', state: await stateFor(INITIATOR) },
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
        { code: 'approver-code', state: await stateFor(INITIATOR) },
        APPROVER,
      );
      expect(result.statusCode).toBe(403);
      expect(JSON.parse(result.body)).toEqual({ error: OAUTH_ACCOUNT_MISMATCH_ERROR });
      expectNothingStored();
    });

    it('redeems one code with a state, also for the account that started it', async () => {
      const state = await stateFor(INITIATOR);
      const first = await callback({ code: 'first-code', state }, INITIATOR);
      expect(first.statusCode).toBe(200);

      const second = await callback({ code: 'second-code', state }, INITIATOR);
      expect(second.statusCode).toBe(400);
      expect(JSON.parse(second.body)).toEqual({ error: OAUTH_STATE_USED_ERROR });
      expect(exchangeCode).toHaveBeenCalledTimes(1);
      expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(1);
      expect(storedConnections()).toHaveLength(1);
    });

    // The one use is the first presentation, whoever makes it and whatever
    // the answer: the same callback address does not work a second time.
    it('counts a presentation it refused as the one use of the state', async () => {
      const state = await stateFor(INITIATOR);
      const refused = await callback({ code: 'approver-code', state }, APPROVER);
      expect(refused.statusCode).toBe(403);

      const result = await callback({ code: 'approver-code', state }, INITIATOR);
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toEqual({ error: OAUTH_STATE_USED_ERROR });
      expectNothingStored();
    });

    it('gives every authorize URL a state of its own', async () => {
      const [one, other] = [await stateFor(INITIATOR), await stateFor(INITIATOR)];
      expect(one).not.toBe(other);
      expect((await callback({ code: 'first-code', state: one }, INITIATOR)).statusCode).toBe(200);
      expect((await callback({ code: 'other-code', state: other }, INITIATOR)).statusCode).toBe(
        200,
      );
    });

    // A state signed before states were single-use has no record to use up:
    // an authorization that was under way during the update starts again.
    it('refuses a signed state that was not issued for one use', async () => {
      const state = createSignedState({ userId: INITIATOR, ts: Date.now() }, CLIENT_SECRET);
      const result = await callback({ code: 'approver-code', state }, INITIATOR);
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toEqual({ error: OAUTH_STATE_USED_ERROR });
      expectNothingStored();
    });

    // A state that is not one the platform issued is the caller's mistake.
    it.each([
      ['a signature that is too short', (state) => state.slice(0, -2)],
      ['a signature that is too long', (state) => `${state}00`],
      ['a signature that is not hexadecimal', (state) => `${state.split('.')[0]}.not-a-signature`],
      [
        'a signature of the right length that is not hexadecimal',
        (state) => `${state.split('.')[0]}.${'z'.repeat(64)}`,
      ],
      [
        'a signature that belongs to another state',
        (state) => `${state.split('.')[0]}.${'0'.repeat(64)}`,
      ],
      ['a stray percent sign', (state) => `%${state}`],
      ['no signature', (state) => state.split('.')[0]],
    ])('answers 400 for a state with %s', async (_case, damage) => {
      const result = await callback(
        { code: 'approver-code', state: damage(await stateFor(INITIATOR)) },
        INITIATOR,
      );
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body)).toEqual({ error: 'Invalid or tampered state parameter' });
      expectNothingStored();
    });

    it('refuses a caller without a session before reading the app secret', async () => {
      const state = await stateFor(INITIATOR);
      secrets.resetHistory();
      const result = await callback({ code: 'approver-code', state });
      expect(result.statusCode).toBe(401);
      expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
      expectNothingStored();
    });
  });
});
