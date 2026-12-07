import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { createGitHandler } from '../git-handler.js';
import { getProvider } from '../git-providers.js';

const ddb = mockClient(DynamoDBDocumentClient);
const secrets = mockClient(SecretsManagerClient);
const ssm = mockClient(SSMClient);
const configuredSecret = {
  SecretString: JSON.stringify({ client_id: 'example-client', client_secret: 'example-secret' }),
};
const event = (provider, route, authenticated = true) => ({
  httpMethod: 'GET',
  path: `/${provider}/${route}`,
  headers: { origin: 'https://app.example.com' },
  requestContext: { authorizer: { claims: authenticated ? { sub: 'user-1' } : {} } },
});

describe.each(['github', 'gitlab', 'bitbucket', 'azure-devops'])(
  '%s platform configuration',
  (id) => {
    const provider = getProvider(id);
    const handler = createGitHandler(provider, {});

    beforeEach(() => {
      ddb.reset();
      secrets.reset();
      ssm.reset();
      vi.stubEnv('GIT_PROVIDER_CONNECTIONS_TABLE', 'test-provider-connections');
      vi.stubEnv(provider.oauth.secretEnvName, 'test-oauth');
      ddb.on(GetCommand).resolves({
        Item: {
          userId: 'user-1',
          provider: id,
          scope: provider.oauth.requiredConnectionScopes.join(' '),
          parameterName: `/test/dev/git-token/user-1/${id}`,
        },
      });
      secrets.on(GetSecretValueCommand).resolves(configuredSecret);
      vi.stubGlobal('fetch', vi.fn());
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it.each([
      ['no current secret value', null],
      ['empty secret', {}],
      ['invalid JSON', { SecretString: '{' }],
      ['missing client secret', { SecretString: '{"client_id":"example-client"}' }],
      ['missing client ID', { SecretString: '{"client_secret":"example-secret"}' }],
    ])('reports an old connection as unavailable with %s', async (_description, secret) => {
      if (secret === null) {
        secrets.on(GetSecretValueCommand).rejects(
          Object.assign(new Error('No AWSCURRENT version'), {
            name: 'ResourceNotFoundException',
          }),
        );
      } else {
        secrets.on(GetSecretValueCommand).resolves(secret);
      }
      const status = await handler(event(id, 'status'));
      expect(status.statusCode).toBe(200);
      expect(JSON.parse(status.body)).toMatchObject({
        connected: false,
        configured: false,
        provider: id,
      });
      const auth = await handler(event(id, 'auth'));
      expect(auth.statusCode).toBe(503);
      expect(JSON.parse(auth.body)).toMatchObject({
        code: 'OAUTH_NOT_CONFIGURED',
        error: expect.stringContaining('Platform Admin'),
      });
      expect(ssm.commandCalls(GetParameterCommand)).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
      expect(ddb.commandCalls(DeleteCommand)).toHaveLength(0);

      secrets.on(GetSecretValueCommand).resolves(configuredSecret);
      const recovered = await handler(event(id, 'status'));
      expect(JSON.parse(recovered.body)).toMatchObject({ connected: true, provider: id });
      expect(recovered.body).not.toContain('example-secret');
    });

    it('reports a missing OAuth secret reference as not configured', async () => {
      vi.stubEnv(provider.oauth.secretEnvName, '');
      const status = await handler(event(id, 'status'));
      expect(JSON.parse(status.body)).toMatchObject({ configured: false, connected: false });
      expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
    });

    it('keeps a Secrets Manager outage distinct from missing configuration', async () => {
      secrets.on(GetSecretValueCommand).rejects(new Error('Secrets Manager unavailable'));
      const status = await handler(event(id, 'status'));
      expect(status.statusCode).toBe(500);
      expect(JSON.parse(status.body)).not.toHaveProperty('configured');
    });

    it('lists repositories with a valid personal token without consulting the app secret', async () => {
      secrets.on(GetSecretValueCommand).rejects(new Error('Secrets Manager unavailable'));
      ssm.on(GetParameterCommand).resolves({
        Parameter: { Value: JSON.stringify({ accessToken: 'valid-access-token' }) },
      });
      const listRepos = vi.fn().mockResolvedValue([{ fullName: 'acme/widgets' }]);
      const personalHandler = createGitHandler({ ...provider, listRepos }, {});
      const result = await personalHandler(event(id, 'repos'));
      expect(result.statusCode).toBe(200);
      expect(JSON.parse(result.body)).toEqual([{ fullName: 'acme/widgets' }]);
      expect(listRepos).toHaveBeenCalledWith(
        expect.objectContaining({ token: 'valid-access-token' }),
        expect.any(Object),
      );
      expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
      expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
    });

    if (typeof provider.oauth.refreshAccessToken === 'function') {
      it('reads the app secret only when the provider requests a refresh', async () => {
        ssm.on(GetParameterCommand).resolves({
          Parameter: {
            Value: JSON.stringify({ accessToken: 'expired-token', refreshToken: 'refresh-token' }),
          },
        });
        ssm.on(PutParameterCommand).resolves({});
        ddb.on(PutCommand).resolves({});
        const refreshAccessToken = vi.fn().mockResolvedValue({
          accessToken: 'refreshed-token',
          refreshToken: 'next-refresh-token',
          tokenType: 'Bearer',
        });
        const personalHandler = createGitHandler(
          {
            ...provider,
            oauth: { ...provider.oauth, refreshAccessToken },
            listRepos: async (ctx) => {
              expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
              expect(await ctx.onRefresh()).toBe('refreshed-token');
              return [];
            },
          },
          {},
        );
        const result = await personalHandler(event(id, 'repos'));
        expect(result.statusCode).toBe(200);
        expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(1);
        expect(refreshAccessToken).toHaveBeenCalledWith(
          expect.objectContaining({
            clientId: 'example-client',
            clientSecret: 'example-secret',
            refreshToken: 'refresh-token',
          }),
        );
        expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(1);
      });

      it('reports missing app credentials when a personal token needs refreshing', async () => {
        secrets.on(GetSecretValueCommand).resolves({});
        ssm.on(GetParameterCommand).resolves({
          Parameter: {
            Value: JSON.stringify({ accessToken: 'expired-token', refreshToken: 'refresh-token' }),
          },
        });
        const personalHandler = createGitHandler(
          { ...provider, listRepos: async (ctx) => ctx.onRefresh() },
          {},
        );
        const result = await personalHandler(event(id, 'repos'));
        expect(result.statusCode).toBe(503);
        expect(JSON.parse(result.body)).toMatchObject({ code: 'OAUTH_NOT_CONFIGURED' });
        expect(ssm.commandCalls(PutParameterCommand)).toHaveLength(0);
        expect(fetch).not.toHaveBeenCalled();
      });
    }

    it.each(['status', 'repos'])(
      'requires authentication before inspecting %s credentials or connections',
      async (route) => {
        const status = await handler(event(id, route, false));
        expect(status.statusCode).toBe(401);
        expect(secrets.commandCalls(GetSecretValueCommand)).toHaveLength(0);
        expect(ddb.commandCalls(GetCommand)).toHaveLength(0);
      },
    );

    it('does not treat a configured app alone as a personal connection', async () => {
      ddb.on(GetCommand).resolves({});
      const status = await handler(event(id, 'status'));
      expect(JSON.parse(status.body)).toMatchObject({ connected: false });
    });
  },
);
