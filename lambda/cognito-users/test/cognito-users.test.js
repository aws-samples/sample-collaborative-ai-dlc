// Cognito user directory + platform-admin role management
// (GET /users, GET /admin/users, PUT /admin/users/{username}/platform-admin).

import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
  AdminGetUserCommand,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  AdminDeleteUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';

import { handler } from '../index.js';
import { membershipStore } from '../../shared/space-membership.js';
import * as deletionClients from '../../shared/user-deletion-clients.js';

const cognitoMock = mockClient(CognitoIdentityProviderClient);

const POOL_ID = 'eu-central-1_testpool';

const cognitoUser = (username, sub, email, extra = {}) => ({
  Username: username,
  Enabled: true,
  UserStatus: 'CONFIRMED',
  Attributes: [
    { Name: 'sub', Value: sub },
    { Name: 'email', Value: email },
  ],
  ...extra,
});

const federatedUser = (providerName, providerType, username, sub, email, claimValues) =>
  cognitoUser(username, sub, email, {
    UserStatus: 'EXTERNAL_PROVIDER',
    Attributes: [
      ...cognitoUser(username, sub, email).Attributes,
      {
        Name: 'identities',
        Value: JSON.stringify([{ providerName, providerType, userId: sub }]),
      },
      { Name: 'custom:sso_roles', Value: claimValues },
    ],
  });

const makeEvent = (
  httpMethod,
  path,
  { admin = false, username, body = null, claims = {}, queryStringParameters = null } = {},
) => ({
  httpMethod,
  path,
  headers: { origin: 'https://app.example.com' },
  pathParameters: username ? { username } : null,
  queryStringParameters,
  requestContext: {
    authorizer: {
      claims: {
        sub: 'caller-sub',
        'cognito:username': 'caller',
        ...(admin ? { 'cognito:groups': 'platform-admin' } : {}),
        ...claims,
      },
    },
  },
  body,
});

beforeEach(() => {
  cognitoMock.reset();
  vi.stubEnv('COGNITO_USER_POOL_ID', POOL_ID);
  vi.stubEnv('CORS_ALLOWED_ORIGINS', 'https://app.example.com');
  vi.stubEnv('SSO_ROLE_CONFIG', '{}');
  vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', 'notification-settings-test');
  cognitoMock.on(ListUsersCommand).resolves({
    Users: [cognitoUser('alice', 'sub-alice', 'alice@x'), cognitoUser('bob', 'sub-bob', 'bob@x')],
  });
  cognitoMock.on(ListUsersInGroupCommand).resolves({
    Users: [cognitoUser('alice', 'sub-alice', 'alice@x')],
  });
  cognitoMock.on(AdminGetUserCommand).resolves({
    Username: 'bob',
    UserAttributes: cognitoUser('bob', 'sub-bob', 'bob@x').Attributes,
  });
  cognitoMock.on(AdminAddUserToGroupCommand).resolves({});
  cognitoMock.on(AdminRemoveUserFromGroupCommand).resolves({});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('admin user deletion API', () => {
  it('requires platform administration before opening any backing connection', async () => {
    const graph = vi.spyOn(deletionClients, 'openUserDeletionGraph');
    const res = await handler(
      makeEvent('DELETE', '/admin/users/bob', {
        username: 'bob',
        body: JSON.stringify({ userId: 'sub-bob' }),
      }),
    );
    expect(res.statusCode).toBe(403);
    expect(graph).not.toHaveBeenCalled();
    expect(cognitoMock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
  });

  it('rejects self deletion and invalid input before accessing the graph', async () => {
    const graph = vi.spyOn(deletionClients, 'openUserDeletionGraph');
    const request = (body) =>
      handler(
        makeEvent('DELETE', '/admin/users/caller', {
          admin: true,
          username: 'caller',
          body,
        }),
      );
    expect((await request(JSON.stringify({ userId: 'caller-sub' }))).statusCode).toBe(409);
    expect((await request('{}')).statusCode).toBe(400);
    expect((await request('{')).statusCode).toBe(400);
    expect(graph).not.toHaveBeenCalled();
  });

  it('deletes with admin authority and closes the graph connection', async () => {
    const close = vi.fn().mockResolvedValue();
    vi.spyOn(deletionClients, 'openUserDeletionGraph').mockResolvedValue({ g: {}, close });
    vi.spyOn(membershipStore, 'scanUserAccess').mockResolvedValue([]);
    vi.spyOn(membershipStore, 'beginUserDeletion').mockResolvedValue(true);
    vi.spyOn(membershipStore, 'activateUserDeletion').mockResolvedValue();
    vi.spyOn(membershipStore, 'recordUserDeletion').mockResolvedValue();
    // What the notification settings table holds for the person: what they
    // chose, and a device of browser push.
    const stored = [
      { pk: 'user#sub-bob', sk: 'settings' },
      { pk: 'user#sub-bob', sk: 'device#one' },
    ];
    const tableRequest = vi
      .spyOn(deletionClients.deletionDdb, 'send')
      .mockImplementation(async (command) =>
        command.input.KeyConditionExpression ? { Items: stored } : {},
      );
    cognitoMock.on(AdminDeleteUserCommand).resolves({});
    const res = await handler(
      makeEvent('DELETE', '/admin/users/bob', {
        admin: true,
        username: 'bob',
        body: JSON.stringify({ userId: 'sub-bob' }),
      }),
    );
    expect(res.statusCode).toBe(204);
    // Everything of the person in that table goes with the account, and
    // nothing of anybody else is asked for.
    const [query, ...deletes] = tableRequest.mock.calls.map(([command]) => command.input);
    expect(query).toMatchObject({
      TableName: 'notification-settings-test',
      KeyConditionExpression: '#pk = :pk',
      ExpressionAttributeValues: { ':pk': 'user#sub-bob' },
    });
    expect(deletes).toEqual(
      stored.map((Key) => ({ TableName: 'notification-settings-test', Key })),
    );
    expect(cognitoMock.commandCalls(AdminDeleteUserCommand)).toHaveLength(1);
    expect(membershipStore.recordUserDeletion).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'caller-sub', userId: 'sub-bob' }),
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns 409 before changing access when a missing username targets an existing userId', async () => {
    const close = vi.fn().mockResolvedValue();
    vi.spyOn(deletionClients, 'openUserDeletionGraph').mockResolvedValue({ g: {}, close });
    const begin = vi.spyOn(membershipStore, 'beginUserDeletion');
    cognitoMock
      .on(AdminGetUserCommand)
      .rejects(Object.assign(new Error('Gone'), { name: 'UserNotFoundException' }));
    cognitoMock
      .on(ListUsersCommand, { UserPoolId: POOL_ID, Filter: 'sub = "sub-alice"' })
      .resolves({ Users: [cognitoUser('alice', 'sub-alice', 'alice@x')] });

    const res = await handler(
      makeEvent('DELETE', '/admin/users/typo', {
        admin: true,
        username: 'typo',
        body: JSON.stringify({ userId: 'sub-alice' }),
      }),
    );

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'USER_IDENTITY_CHANGED' });
    expect(begin).not.toHaveBeenCalled();
    expect(cognitoMock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns blocking spaces in the response and closes the connection on failure', async () => {
    const close = vi.fn().mockResolvedValue();
    const traversal = {
      has: () => traversal,
      values: () => traversal,
      toList: async () => ['Payments'],
    };
    vi.spyOn(deletionClients, 'openUserDeletionGraph').mockResolvedValue({
      g: { V: () => traversal },
      close,
    });
    vi.spyOn(membershipStore, 'scanUserAccess').mockResolvedValue([
      { pk: 'SPACE#a', sk: 'MEMBER#sub-bob', userId: 'sub-bob', membershipRole: 'owner' },
    ]);
    vi.spyOn(membershipStore, 'findOtherOwner').mockResolvedValue(null);
    const res = await handler(
      makeEvent('DELETE', '/admin/users/bob', {
        admin: true,
        username: 'bob',
        body: JSON.stringify({ userId: 'sub-bob' }),
      }),
    );
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'LAST_SPACE_OWNER',
      spaces: [{ id: 'a', name: 'Payments' }],
    });
    expect(cognitoMock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('GET /admin/users/{username}/spaces', () => {
  const request = (options = {}) =>
    handler(
      makeEvent('GET', '/admin/users/bob/spaces', {
        admin: true,
        username: 'bob',
        queryStringParameters: { userId: 'sub-bob' },
        ...options,
      }),
    );
  let close;
  let scan;
  let names;
  beforeEach(() => {
    close = vi.fn().mockResolvedValue();
    names = vi.fn().mockResolvedValue(['Payments']);
    const traversal = {
      has: () => traversal,
      values: () => traversal,
      toList: names,
    };
    vi.spyOn(deletionClients, 'openUserDeletionGraph').mockResolvedValue({
      g: { V: () => traversal },
      close,
    });
    scan = vi
      .spyOn(membershipStore, 'scanUserAccess')
      .mockResolvedValue([
        { pk: 'SPACE#a', sk: 'MEMBER#sub-bob', userId: 'sub-bob', membershipRole: 'member' },
      ]);
  });

  it('requires platform administration before reading memberships', async () => {
    expect((await request({ admin: false })).statusCode).toBe(403);
    expect(deletionClients.openUserDeletionGraph).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(cognitoMock.calls()).toHaveLength(0);
  });

  it.each([
    { username: undefined },
    { queryStringParameters: null },
    { queryStringParameters: { userId: '' } },
  ])('rejects missing target identity %j before opening the graph', async (options) => {
    expect((await request(options)).statusCode).toBe(400);
    expect(deletionClients.openUserDeletionGraph).not.toHaveBeenCalled();
  });

  it('returns the target’s spaces without requiring caller membership or changing access', async () => {
    const begin = vi.spyOn(membershipStore, 'beginUserDeletion');
    const res = await request();
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([{ id: 'a', name: 'Payments' }]);
    expect(scan).toHaveBeenCalledWith('sub-bob');
    expect(begin).not.toHaveBeenCalled();
    expect(cognitoMock.commandCalls(AdminDeleteUserCommand)).toHaveLength(0);
    expect(close).toHaveBeenCalledOnce();
  });

  it('rejects an account replaced since the directory was loaded', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({
      Username: 'bob',
      UserAttributes: [{ Name: 'sub', Value: 'replacement' }],
    });
    const res = await request();
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('USER_IDENTITY_CHANGED');
    expect(scan).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns a failure instead of an empty or partial list when a name lookup fails', async () => {
    scan.mockResolvedValue([
      { pk: 'SPACE#a', userId: 'sub-bob' },
      { pk: 'SPACE#b', userId: 'sub-bob' },
    ]);
    names.mockResolvedValueOnce(['Payments']).mockRejectedValueOnce(new Error('Graph unavailable'));
    const res = await request();
    expect(res.statusCode).toBe(500);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('directory request guards', () => {
  it('short-circuits OPTIONS without authentication or a configured pool', async () => {
    vi.stubEnv('COGNITO_USER_POOL_ID', undefined);

    const res = await handler({ httpMethod: 'OPTIONS' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({});
    expect(cognitoMock.calls()).toHaveLength(0);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])(
    'rejects authenticated %s directory requests',
    async (method) => {
      const res = await handler(makeEvent(method, '/users'));

      expect(res.statusCode).toBe(405);
      expect(JSON.parse(res.body)).toEqual({ error: 'Method not allowed' });
      expect(cognitoMock.calls()).toHaveLength(0);
    },
  );

  it.each([
    undefined,
    {},
    { authorizer: {} },
    { authorizer: { claims: {} } },
    { authorizer: { claims: { sub: '' } } },
  ])('rejects missing identity in requestContext %j', async (requestContext) => {
    const res = await handler({ httpMethod: 'GET', path: '/users', requestContext });

    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
    expect(cognitoMock.calls()).toHaveLength(0);
  });

  it.each([undefined, ''])('rejects an unconfigured user pool (%j)', async (poolId) => {
    vi.stubEnv('COGNITO_USER_POOL_ID', poolId);

    const res = await handler(makeEvent('GET', '/users'));

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: 'User pool not configured' });
    expect(cognitoMock.calls()).toHaveLength(0);
  });
});

describe('GET /users (directory)', () => {
  it('lists assignable users without exposing Cognito usernames', async () => {
    const res = await handler(makeEvent('GET', '/users'));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual([
      {
        userId: 'sub-alice',
        email: 'alice@x',
        displayName: '',
        enabled: true,
        status: 'CONFIRMED',
        identitySource: 'cognito',
        identityProvider: null,
      },
      {
        userId: 'sub-bob',
        email: 'bob@x',
        displayName: '',
        enabled: true,
        status: 'CONFIRMED',
        identitySource: 'cognito',
        identityProvider: null,
      },
    ]);
  });

  it('maps named attributes and defaults absent email and display name', async () => {
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        cognitoUser('alice', 'sub-alice', 'alice@x', {
          Attributes: [
            { Name: 'custom:display_name', Value: 'Alice Example' },
            { Name: 'email', Value: 'alice@example.com' },
            { Name: 'sub', Value: 'sub-alice' },
            { Name: 'custom:private', Value: 'not exposed' },
          ],
        }),
        cognitoUser('bob', 'sub-bob', undefined, {
          Attributes: [{ Name: 'sub', Value: 'sub-bob' }],
        }),
      ],
    });

    const res = await handler(makeEvent('GET', '/users'));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([
      {
        userId: 'sub-alice',
        email: 'alice@example.com',
        displayName: 'Alice Example',
        enabled: true,
        status: 'CONFIRMED',
        identitySource: 'cognito',
        identityProvider: null,
      },
      {
        userId: 'sub-bob',
        email: '',
        displayName: '',
        enabled: true,
        status: 'CONFIRMED',
        identitySource: 'cognito',
        identityProvider: null,
      },
    ]);
  });

  it('follows Cognito pagination', async () => {
    cognitoMock
      .on(ListUsersCommand)
      .resolvesOnce({
        Users: [cognitoUser('alice', 'sub-alice', 'alice@x')],
        PaginationToken: 'next',
      })
      .resolvesOnce({ PaginationToken: 'last' })
      .resolvesOnce({ Users: [cognitoUser('bob', 'sub-bob', 'bob@x')] });
    const res = await handler(makeEvent('GET', '/users'));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).map((user) => user.userId)).toEqual(['sub-alice', 'sub-bob']);
    expect(cognitoMock.calls()).toHaveLength(3);
    expect(cognitoMock.commandCalls(ListUsersCommand).map(({ args }) => args[0].input)).toEqual([
      { UserPoolId: POOL_ID, Limit: 60, PaginationToken: undefined },
      { UserPoolId: POOL_ID, Limit: 60, PaginationToken: 'next' },
      { UserPoolId: POOL_ID, Limit: 60, PaginationToken: 'last' },
    ]);
  });

  it.each([{}, { Users: [] }])(
    'returns an empty directory for Cognito response %j',
    async (page) => {
      cognitoMock.on(ListUsersCommand).resolves(page);

      const res = await handler(makeEvent('GET', '/users'));

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual([]);
      expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(1);
    },
  );

  it.each([false, true])(
    'returns a safe error when listing fails (later page: %s)',
    async (laterPage) => {
      const error = new Error('private Cognito failure details');
      const errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      const listing = cognitoMock.on(ListUsersCommand);
      if (laterPage) {
        listing.resolvesOnce({
          Users: [cognitoUser('alice', 'sub-alice', 'alice@x')],
          PaginationToken: 'next',
        });
      }
      listing.rejects(error);

      const res = await handler(makeEvent('GET', '/users'));

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ error: 'Internal server error' });
      expect(cognitoMock.commandCalls(ListUsersCommand)).toHaveLength(laterPage ? 2 : 1);
      expect(errorLog).toHaveBeenCalledWith('Error handling users request', error);
    },
  );

  it.each(['OIDC', 'SAML'])(
    'includes admitted %s identities without relying on CONFIRMED status',
    async (providerType) => {
      const providerName = `Test${providerType}`;
      vi.stubEnv(
        'SSO_ROLE_CONFIG',
        JSON.stringify({
          providers: {
            [providerName]: {
              roleMappings: { 'platform-admin': ['aidlc-admin'] },
              requiredClaimValues: ['aidlc-user'],
            },
          },
        }),
      );
      cognitoMock.on(ListUsersCommand).resolves({
        Users: [
          cognitoUser('local', 'sub-local', 'local@x'),
          federatedUser(
            providerName,
            providerType,
            `${providerName}_member`,
            'sub-member',
            'member@x',
            '[aidlc-user]',
          ),
          federatedUser(
            providerName,
            providerType,
            `${providerName}_denied`,
            'sub-denied',
            'denied@x',
            '[other-group]',
          ),
        ],
      });

      const res = await handler(makeEvent('GET', '/users'));

      expect(JSON.parse(res.body)).toEqual([
        expect.objectContaining({
          userId: 'sub-local',
          identitySource: 'cognito',
          status: 'CONFIRMED',
        }),
        expect.objectContaining({
          userId: 'sub-member',
          identitySource: 'sso',
          identityProvider: providerName,
          status: 'EXTERNAL_PROVIDER',
        }),
      ]);
    },
  );

  it('excludes disabled and unconfirmed local users', async () => {
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        cognitoUser('confirmed', 'sub-confirmed', 'confirmed@x'),
        cognitoUser('unconfirmed', 'sub-unconfirmed', 'unconfirmed@x', {
          UserStatus: 'UNCONFIRMED',
        }),
        cognitoUser('disabled', 'sub-disabled', 'disabled@x', { Enabled: false }),
      ],
    });

    const res = await handler(makeEvent('GET', '/users'));

    expect(JSON.parse(res.body).map((user) => user.userId)).toEqual(['sub-confirmed']);
  });

  it('excludes federated identities whose provider is no longer configured', async () => {
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify({ providers: {} }));
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        federatedUser(
          'RemovedProvider',
          'OIDC',
          'RemovedProvider_user',
          'sub-removed',
          'removed@x',
          '[aidlc-user]',
        ),
      ],
    });

    const res = await handler(makeEvent('GET', '/users'));

    expect(JSON.parse(res.body)).toEqual([]);
  });
});

describe('GET /admin/users', () => {
  it('rejects non-platform-admins with 403', async () => {
    const res = await handler(makeEvent('GET', '/admin/users'));
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
  });

  it('lists users with username + platformAdmin flags for admins', async () => {
    const res = await handler(makeEvent('GET', '/admin/users', { admin: true }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual([
      expect.objectContaining({
        username: 'alice',
        userId: 'sub-alice',
        platformAdmin: true,
        identitySource: 'cognito',
        roleManagedExternally: false,
      }),
      expect.objectContaining({
        username: 'bob',
        userId: 'sub-bob',
        platformAdmin: false,
        identitySource: 'cognito',
        roleManagedExternally: false,
      }),
    ]);
  });

  it('reports federated roles from the authoritative IdP mapping', async () => {
    vi.stubEnv(
      'SSO_ROLE_CONFIG',
      JSON.stringify({
        providers: {
          TestOIDC: {
            roleMappings: { 'platform-admin': ['aidlc-admin'] },
            requiredClaimValues: [],
          },
        },
      }),
    );
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        cognitoUser('TestOIDC_alice', 'sub-sso', 'alice@x', {
          Attributes: [
            ...cognitoUser('TestOIDC_alice', 'sub-sso', 'alice@x').Attributes,
            {
              Name: 'identities',
              Value: JSON.stringify([{ providerName: 'TestOIDC', providerType: 'OIDC' }]),
            },
            { Name: 'custom:sso_roles', Value: '[aidlc-admin]' },
          ],
        }),
      ],
    });
    const res = await handler(makeEvent('GET', '/admin/users', { admin: true }));
    expect(JSON.parse(res.body)[0]).toMatchObject({
      identitySource: 'sso',
      identityProvider: 'TestOIDC',
      mappedRoles: ['platform-admin'],
      roleManagedExternally: true,
      accessGranted: true,
      platformAdmin: true,
    });
  });

  it('retains denied identities for administrators without granting mapped roles', async () => {
    vi.stubEnv(
      'SSO_ROLE_CONFIG',
      JSON.stringify({
        providers: {
          TestOIDC: {
            roleMappings: { 'platform-admin': ['aidlc-admin'] },
            requiredClaimValues: ['aidlc-user'],
          },
        },
      }),
    );
    cognitoMock.on(ListUsersCommand).resolves({
      Users: [
        federatedUser(
          'TestOIDC',
          'OIDC',
          'TestOIDC_denied',
          'sub-denied',
          'denied@x',
          '[aidlc-admin]',
        ),
      ],
    });

    const res = await handler(makeEvent('GET', '/admin/users', { admin: true }));

    expect(JSON.parse(res.body)[0]).toMatchObject({
      identitySource: 'sso',
      accessGranted: false,
      mappedRoles: ['platform-admin'],
      platformAdmin: false,
    });
  });
});

describe('PUT /admin/users/{username}/platform-admin', () => {
  const put = (username, body, opts = {}) =>
    handler(
      makeEvent('PUT', `/admin/users/${username}/platform-admin`, {
        admin: true,
        username,
        body: JSON.stringify(body),
        ...opts,
      }),
    );

  it('rejects non-platform-admins with 403', async () => {
    const res = await handler(
      makeEvent('PUT', '/admin/users/bob/platform-admin', {
        username: 'bob',
        body: JSON.stringify({ isAdmin: true }),
      }),
    );
    expect(res.statusCode).toBe(403);
    expect(cognitoMock.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
  });

  it('grants the role via AdminAddUserToGroup', async () => {
    const res = await put('bob', { isAdmin: true });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ username: 'bob', platformAdmin: true });
    const calls = cognitoMock.commandCalls(AdminAddUserToGroupCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input).toEqual({
      UserPoolId: POOL_ID,
      Username: 'bob',
      GroupName: 'platform-admin',
    });
  });

  it('revokes the role via AdminRemoveUserFromGroup', async () => {
    const res = await put('bob', { isAdmin: false });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ username: 'bob', platformAdmin: false });
    const calls = cognitoMock.commandCalls(AdminRemoveUserFromGroupCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.Username).toBe('bob');
  });

  it('rejects self-demotion with 409 (lock-out guard)', async () => {
    const res = await put('caller', { isAdmin: false });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('SELF_DEMOTION_FORBIDDEN');
    expect(cognitoMock.commandCalls(AdminRemoveUserFromGroupCommand)).toHaveLength(0);
  });

  it('allows granting to yourself (harmless no-op)', async () => {
    const res = await put('caller', { isAdmin: true });
    expect(res.statusCode).toBe(200);
  });

  it('returns 404 for an unknown user', async () => {
    const err = new Error('User does not exist.');
    err.name = 'UserNotFoundException';
    cognitoMock.on(AdminGetUserCommand).rejects(err);
    const res = await put('ghost', { isAdmin: true });
    expect(res.statusCode).toBe(404);
  });

  it('rejects role changes for federated users', async () => {
    cognitoMock.on(AdminGetUserCommand).resolves({
      Username: 'TestOIDC_bob',
      UserAttributes: [
        ...cognitoUser('TestOIDC_bob', 'sub-sso', 'bob@x').Attributes,
        {
          Name: 'identities',
          Value: JSON.stringify([{ providerName: 'TestOIDC', providerType: 'OIDC' }]),
        },
      ],
    });
    const res = await put('TestOIDC_bob', { isAdmin: true });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('EXTERNALLY_MANAGED_ROLE');
    expect(cognitoMock.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
  });

  it('validates the body', async () => {
    expect((await put('bob', {})).statusCode).toBe(400);
    const malformed = await handler(
      makeEvent('PUT', '/admin/users/bob/platform-admin', {
        admin: true,
        username: 'bob',
        body: '{not json',
      }),
    );
    expect(malformed.statusCode).toBe(400);
  });

  it('URL-decodes the username path parameter', async () => {
    const res = await put(encodeURIComponent('user@example.com'), { isAdmin: true });
    expect(res.statusCode).toBe(200);
    const calls = cognitoMock.commandCalls(AdminAddUserToGroupCommand);
    expect(calls[0].args[0].input.Username).toBe('user@example.com');
  });
});

describe('/admin/sso-mappings (business-role mappings)', () => {
  const CONFIG = JSON.stringify({
    providers: {
      Entra: {
        roleMappings: { 'platform-admin': ['aidlc-admin'] },
        requiredClaimValues: [],
        roleClaim: 'groups',
        displayName: 'Entra ID',
      },
      Legacy: {
        roleMappings: {},
        requiredClaimValues: [],
        roleClaim: '',
        displayName: 'Legacy SAML',
      },
    },
  });

  const mappingEvent = (httpMethod, { admin = true, providerId, body } = {}) => ({
    httpMethod,
    path: providerId ? `/admin/sso-mappings/${providerId}` : '/admin/sso-mappings',
    headers: { origin: 'https://app.example.com' },
    pathParameters: providerId ? { providerId } : null,
    requestContext: {
      authorizer: {
        claims: {
          sub: 'admin-sub',
          'cognito:username': 'admin',
          ...(admin ? { 'cognito:groups': 'platform-admin' } : {}),
        },
      },
    },
    body: body ? JSON.stringify(body) : null,
  });

  beforeEach(() => {
    vi.stubEnv('SSO_ROLE_CONFIG', CONFIG);
  });

  it('denies non-admins both routes', async () => {
    for (const event of [
      mappingEvent('GET', { admin: false }),
      mappingEvent('PUT', { admin: false, providerId: 'Entra', body: { roleMappings: {} } }),
    ]) {
      const res = await handler(event);
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
    }
  });

  it('saves a mapping, audits it, and returns it on the next read without a deployment', async () => {
    const saved = await handler(
      mappingEvent('PUT', {
        providerId: 'Entra',
        body: { roleMappings: { developer: ['Engineering', 'Contractors'] } },
      }),
    );
    expect(saved.statusCode).toBe(200);
    const savedBody = JSON.parse(saved.body);
    expect(savedBody).toEqual({
      providerId: 'Entra',
      roleMappings: { developer: ['Contractors', 'Engineering'] },
      terraformRoleMappings: {},
      effectiveRoleMappings: { developer: ['Contractors', 'Engineering'] },
      revision: expect.any(String),
    });

    const listed = JSON.parse((await handler(mappingEvent('GET'))).body);
    expect(listed.businessRoles).toHaveLength(9);
    expect(listed.providers).toEqual([
      {
        providerId: 'Entra',
        displayName: 'Entra ID',
        sourceAttribute: 'groups',
        roleMappings: { developer: ['Contractors', 'Engineering'] },
        terraformRoleMappings: {},
        effectiveRoleMappings: { developer: ['Contractors', 'Engineering'] },
        revision: savedBody.revision,
      },
      {
        providerId: 'Legacy',
        displayName: 'Legacy SAML',
        sourceAttribute: '',
        roleMappings: {},
        terraformRoleMappings: {},
        effectiveRoleMappings: {},
        revision: null,
      },
    ]);

    // A save against a stale revision (here: a missing one) is rejected and
    // leaves the newer mapping in place.
    const stale = await handler(
      mappingEvent('PUT', { providerId: 'Entra', body: { roleMappings: { architect: ['Old'] } } }),
    );
    expect(stale.statusCode).toBe(409);
    const fresh = await handler(
      mappingEvent('PUT', {
        providerId: 'Entra',
        body: { roleMappings: { architect: ['New'] }, expectedRevision: savedBody.revision },
      }),
    );
    expect(fresh.statusCode).toBe(200);
    expect(JSON.parse(fresh.body).roleMappings).toEqual({ architect: ['New'] });
  });

  it('rejects unknown providers, incomplete SSO setup, and invalid mappings', async () => {
    expect(
      (await handler(mappingEvent('PUT', { providerId: 'Nope', body: { roleMappings: {} } })))
        .statusCode,
    ).toBe(404);
    const incomplete = await handler(
      mappingEvent('PUT', { providerId: 'Legacy', body: { roleMappings: {} } }),
    );
    expect(incomplete.statusCode).toBe(409);
    expect(JSON.parse(incomplete.body).code).toBe('SOURCE_ATTRIBUTE_MISSING');
    for (const roleMappings of [
      { 'platform-admin': ['x'] },
      { 'made-up': ['x'] },
      { developer: [''] },
      'nope',
    ]) {
      expect(
        (await handler(mappingEvent('PUT', { providerId: 'Entra', body: { roleMappings } })))
          .statusCode,
      ).toBe(400);
    }
    expect(
      (await handler(mappingEvent('PUT', { providerId: 'Entra', body: null }))).statusCode,
    ).toBe(400);
    expect((await handler(mappingEvent('DELETE'))).statusCode).toBe(405);
  });

  it('preserves saved additions and revisions across baseline changes, and cannot suppress Terraform values', async () => {
    const original = await membershipStore.getRoleMappingRecord('Entra');
    const config = JSON.parse(CONFIG);
    config.providers.Entra.roleMappings.developer = ['Engineering'];
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    const save = async (roleMappings, expectedRevision) => {
      const result = await handler(
        mappingEvent('PUT', {
          providerId: 'Entra',
          body: { roleMappings, expectedRevision },
        }),
      );
      expect(result.statusCode).toBe(200);
      return JSON.parse(result.body);
    };
    const saved = await save({ developer: ['Engineering', 'Contractors'] }, original.revision);
    expect(saved.terraformRoleMappings).toEqual({ developer: ['Engineering'] });
    expect(saved.effectiveRoleMappings).toEqual({ developer: ['Contractors', 'Engineering'] });
    expect(saved.effectiveRoleMappings).not.toHaveProperty('platform-admin');

    // A deployment changes only the baseline. Existing additions and revision survive.
    config.providers.Entra.roleMappings.developer = ['NewBaseline'];
    vi.stubEnv('SSO_ROLE_CONFIG', JSON.stringify(config));
    const listed = JSON.parse((await handler(mappingEvent('GET'))).body).providers[0];
    expect(listed.revision).toBe(saved.revision);
    expect(listed.roleMappings).toEqual(saved.roleMappings);
    expect(listed.effectiveRoleMappings).toEqual({
      developer: ['Contractors', 'Engineering', 'NewBaseline'],
    });
    const cleared = await save({}, saved.revision);
    expect(cleared.roleMappings).toEqual({});
    expect(cleared.effectiveRoleMappings).toEqual({ developer: ['NewBaseline'] });
    expect(await membershipStore.getRoleMappings('Entra')).toEqual({});
    const stale = await handler(
      mappingEvent('PUT', {
        providerId: 'Entra',
        body: { roleMappings: saved.roleMappings, expectedRevision: saved.revision },
      }),
    );
    expect(stale.statusCode).toBe(409);
  });
});
