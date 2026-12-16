// The connections of a space's methodology (methodology-connections.js): the
// two internal actions the projects service calls when the methodology setting
// of a space is saved. The first part runs the functions against a bindings
// table that keeps its rows, with a stand-in for the look at the provider. The
// second part goes through the handler, with the real verification for a
// CodeCommit repository, and holds that the routes for the repositories of a
// space leave such a connection alone. Its last part is the action the intents
// service calls before it starts a native intent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const graph = { role: 'owner', repos: [], connections: 0 };
vi.mock('../../shared/space-membership.js', () => ({
  fetchMembershipRole: async () => graph.role,
}));
const chain = (steps = []) =>
  new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'then') return undefined;
        if (prop === 'toList') return async () => graph.repos;
        return () => chain([...steps, prop]);
      },
    },
  );
vi.mock('gremlin', () => ({
  default: {
    process: {
      AnonymousTraversalSource: { traversal: () => ({ withRemote: () => chain() }) },
      statics: chain(),
    },
    driver: {
      DriverRemoteConnection: class {
        constructor() {
          graph.connections += 1;
        }
        async close() {}
      },
    },
  },
}));
vi.mock('@aws-sdk/credential-providers', () => ({
  fromNodeProviderChain: () => async () => ({}),
}));
vi.mock('gremlin-aws-sigv4/lib/utils.js', () => ({
  getUrlAndHeaders: () => ({ url: 'wss://neptune.invalid/gremlin', headers: {} }),
}));
vi.mock('../../shared/git-providers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProvider: (provider) =>
      provider === 'codecommit'
        ? {
            ...actual.getProvider(provider),
            getRepositoryAccess: async () => ({ canRead: true, canWrite: true }),
          }
        : actual.getProvider(provider),
  };
});

const { mockClient } = await import('aws-sdk-client-mock');
const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
const {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} = await import('@aws-sdk/lib-dynamodb');
const { SSMClient } = await import('@aws-sdk/client-ssm');
const { STSClient } = await import('@aws-sdk/client-sts');
const { Logger } = await import('@aws-lambda-powertools/logger');
const { installBindingsTable } = await import('../../shared/test/helpers/bindings-table.js');
const { METHODOLOGY, putMethodologyBindings, replaceProjectBindings } =
  await import('../../shared/source-control-bindings.js');
const { connectMethodologyRepositories, pruneMethodologyConnections } =
  await import('../methodology-connections.js');
const { handler } = await import('../index.js');

const ddbMock = mockClient(DynamoDBDocumentClient);
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));

const SPACE = 'space-1';
const FORK = { provider: 'github', repository: 'acme/aidlc-fork' };
const PLUGIN = { provider: 'github', repository: 'acme/plugin' };
const RULES = { provider: 'gitlab', repository: 'acme/rules' };

let table;
beforeEach(() => {
  ddbMock.reset();
  vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
  table = installBindingsTable(ddbMock, 'bindings');
  graph.role = 'owner';
  graph.repos = [];
  graph.connections = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const keys = (projectId = SPACE) =>
  table
    .rowsOf(projectId)
    .map((row) => row.bindingKey)
    .sort();

describe('the connections of a methodology', () => {
  // The look at the provider, answering as verifyBindingCredential does.
  const refused = new Map();
  const verify = vi.fn(
    async ({ provider, repo, authType, userId, confirmDelegation, actorName }) => {
      if (refused.has(repo)) throw refused.get(repo);
      if (authType.endsWith('-oauth')) {
        if (!confirmDelegation) {
          throw Object.assign(new Error('unconfirmed'), {
            code: 'DELEGATION_CONFIRMATION_REQUIRED',
          });
        }
        return {
          authType,
          credentialRef: `oauth#${provider}#${userId}`,
          connectionUserId: userId,
          connectionDisplayName: actorName,
          capabilities: { contents: 'read', repositoryWrite: false },
        };
      }
      return {
        authType,
        credentialRef: 'github-app#77',
        installationId: '77',
        capabilities: { contents: 'read', repositoryWrite: false },
      };
    },
  );
  const clients = { ddb, ssm: {}, secrets: {}, sts: {}, verify };
  const connect = (repositories, more = {}) =>
    connectMethodologyRepositories(
      { projectId: SPACE, userId: 'owner-a', actorName: 'Ada Owner', repositories, ...more },
      clients,
    );
  const verified = () => verify.mock.calls.map(([asked]) => asked);

  beforeEach(() => {
    refused.clear();
    verify.mockClear();
  });

  it('verifies each repository for reading, with the identity of the member who saves', async () => {
    const result = await connect(
      [
        { ...FORK, authType: 'github-oauth' },
        { ...PLUGIN, authType: 'github-app' },
      ],
      { confirmDelegation: true },
    );

    expect(result).toEqual({ ok: true, connected: 2 });
    expect(verified()).toEqual([
      expect.objectContaining({
        provider: 'github',
        repo: FORK.repository,
        authType: 'github-oauth',
        userId: 'owner-a',
        actorName: 'Ada Owner',
        confirmDelegation: true,
        access: 'read',
      }),
      expect.objectContaining({ repo: PLUGIN.repository, authType: 'github-app', access: 'read' }),
    ]);
    expect(table.rowsOf(SPACE)).toEqual([
      expect.objectContaining({
        bindingKey: 'methodology#github#acme/aidlc-fork',
        purpose: 'methodology',
        status: 'active',
        connectionUserId: 'owner-a',
        createdBy: 'owner-a',
      }),
      expect.objectContaining({ bindingKey: 'methodology#github#acme/plugin' }),
    ]);
  });

  it('takes the word for an identity only when it is exactly true', async () => {
    for (const confirmDelegation of [undefined, false, 'true', 1]) {
      const result = await connect([{ ...FORK, authType: 'github-oauth' }], { confirmDelegation });
      expect(result).toEqual({
        ok: false,
        failures: [{ ...FORK, code: 'DELEGATION_CONFIRMATION_REQUIRED' }],
      });
    }
    expect(keys()).toEqual([]);
  });

  it('stores no connection of a save when one repository gets none', async () => {
    refused.set(
      'acme/private',
      Object.assign(new Error('no'), { code: 'INSUFFICIENT_REPOSITORY_ACCESS' }),
    );
    // What a provider answers for a repository it does not show: no code.
    refused.set('acme/missing', new Error('Not Found: acme/missing'));

    const result = await connect([
      { ...FORK, authType: 'github-app' },
      { provider: 'github', repository: 'acme/private', authType: 'github-app' },
      { provider: 'github', repository: 'acme/missing', authType: 'github-app' },
    ]);

    expect(result).toEqual({
      ok: false,
      failures: [
        { provider: 'github', repository: 'acme/private', code: 'INSUFFICIENT_REPOSITORY_ACCESS' },
        { provider: 'github', repository: 'acme/missing', code: 'VERIFICATION_FAILED' },
      ],
    });
    expect(keys()).toEqual([]);
    expect(ddbMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it('reports a code only from the list of known ones', async () => {
    refused.set(
      FORK.repository,
      Object.assign(new Error('x'), { code: 'acme/aidlc-fork is gone' }),
    );

    expect(await connect([{ ...FORK, authType: 'github-app' }])).toEqual({
      ok: false,
      failures: [{ ...FORK, code: 'VERIFICATION_FAILED' }],
    });
  });

  it('keeps an active connection made the same way, also one another member delegated', async () => {
    await connect([{ ...FORK, authType: 'github-oauth' }], { confirmDelegation: true });
    const [before] = table.rowsOf(SPACE);
    const stored = { ...before };
    verify.mockClear();
    ddbMock.resetHistory();

    // Another Owner, who gives no word for their identity: none is needed.
    const result = await connect([{ ...FORK, authType: 'github-oauth' }, RULES], {
      userId: 'owner-b',
      actorName: 'Bo Owner',
      confirmDelegation: true,
    });

    expect(result).toEqual({ ok: true, connected: 1 });
    expect(verified()).toEqual([
      expect.objectContaining({
        repo: RULES.repository,
        authType: 'gitlab-oauth',
        userId: 'owner-b',
      }),
    ]);
    // Not written again: the row is the one it was.
    expect(table.rowsOf(SPACE)[0]).toEqual(stored);
    const [written] = ddbMock.commandCalls(TransactWriteCommand);
    expect(written.args[0].input.TransactItems.map(({ Put }) => Put.Item.bindingKey)).toEqual([
      'methodology#gitlab#acme/rules',
    ]);
  });

  it('keeps the way of a connection for a save that names none', async () => {
    await connect([{ ...FORK, authType: 'github-oauth' }], { confirmDelegation: true });
    verify.mockClear();

    expect(await connect([FORK])).toEqual({ ok: true, connected: 0 });
    expect(verified()).toEqual([]);
  });

  it('connects again when the way changes', async () => {
    await connect([{ ...FORK, authType: 'github-oauth' }], { confirmDelegation: true });
    const { createdAt } = table.rowsOf(SPACE)[0];
    verify.mockClear();

    expect(await connect([{ ...FORK, authType: 'github-app' }], { userId: 'owner-b' })).toEqual({
      ok: true,
      connected: 1,
    });

    expect(verified()).toEqual([expect.objectContaining({ authType: 'github-app' })]);
    const [row] = table.rowsOf(SPACE);
    expect(row).toMatchObject({ authType: 'github-app', createdAt, createdBy: 'owner-a' });
    // Nothing of the identity that stood behind it before.
    expect(row).not.toHaveProperty('connectionUserId');
  });

  it('connects again when the connection is no longer valid, in the way it had and with the member who saves now', async () => {
    await connect([{ ...FORK, authType: 'github-oauth' }], { confirmDelegation: true });
    Object.assign(table.rowsOf(SPACE)[0], {
      status: 'invalid',
      invalidReason: 'delegator_removed',
      invalidatedAt: '2026-12-03T10:00:00.000Z',
    });
    verify.mockClear();

    // Without the word of the member who saves, their identity is not taken.
    expect(await connect([FORK], { userId: 'owner-b' })).toEqual({
      ok: false,
      failures: [{ ...FORK, code: 'DELEGATION_CONFIRMATION_REQUIRED' }],
    });
    expect(table.rowsOf(SPACE)[0]).toMatchObject({
      status: 'invalid',
      connectionUserId: 'owner-a',
    });

    expect(await connect([FORK], { userId: 'owner-b', confirmDelegation: true })).toEqual({
      ok: true,
      connected: 1,
    });
    const [row] = table.rowsOf(SPACE);
    expect(row).toMatchObject({
      status: 'active',
      invalidReason: null,
      connectionUserId: 'owner-b',
      credentialRef: 'oauth#github#owner-b',
    });
    expect(row).not.toHaveProperty('invalidatedAt');
  });

  it('asks for the way of a GitHub repository, and takes the one way of another provider', async () => {
    expect(await connect([FORK, RULES], { confirmDelegation: true })).toEqual({
      ok: false,
      failures: [{ ...FORK, code: 'CONNECTION_WAY_REQUIRED' }],
    });
    expect(verified()).toEqual([expect.objectContaining({ authType: 'gitlab-oauth' })]);
    expect(keys()).toEqual([]);
  });

  it('connects a repository once, however often and however spelled it is asked for', async () => {
    const result = await connect([
      { ...FORK, authType: 'github-app' },
      {
        provider: 'github',
        repository: 'https://github.com/Acme/AIDLC-Fork.git',
        authType: 'github-app',
      },
    ]);

    expect(result).toEqual({ ok: true, connected: 1 });
    expect(keys()).toEqual(['methodology#github#acme/aidlc-fork']);
  });

  it('gives a repository whose id no key can be made of no connection', async () => {
    expect(await connect([{ provider: 'github', repository: 'not-a-repository' }])).toEqual({
      ok: false,
      failures: [
        { provider: 'github', repository: 'not-a-repository', code: 'VERIFICATION_FAILED' },
      ],
    });
    expect(verify).not.toHaveBeenCalled();
  });

  it('leaves the binding of the same repository of the space alone, and does not take it for a connection', async () => {
    await replaceProjectBindings(ddb, SPACE, [
      {
        provider: 'github',
        repo: FORK.repository,
        authType: 'github-oauth',
        credentialRef: 'oauth#github#owner-z',
        connectionUserId: 'owner-z',
        capabilities: { repositoryWrite: true },
      },
    ]);

    // The repository is bound for delivery, and still has no connection.
    expect(await connect([{ ...FORK, authType: 'github-oauth' }])).toEqual({
      ok: false,
      failures: [{ ...FORK, code: 'DELEGATION_CONFIRMATION_REQUIRED' }],
    });

    await connect([{ ...FORK, authType: 'github-app' }]);
    expect(keys()).toEqual(['github#acme/aidlc-fork', 'methodology#github#acme/aidlc-fork']);
    expect(table.rowsOf(SPACE).find((row) => !row.purpose)).toMatchObject({
      connectionUserId: 'owner-z',
      capabilities: { repositoryWrite: true },
    });
  });

  it('fails as a whole for a fault of the platform, which is no verdict on a repository', async () => {
    refused.set(
      FORK.repository,
      Object.assign(new Error('ssm'), { code: 'CODECOMMIT_CONNECTION_UNAVAILABLE' }),
    );

    await expect(connect([{ ...FORK, authType: 'github-app' }])).rejects.toMatchObject({
      code: 'CODECOMMIT_CONNECTION_UNAVAILABLE',
    });
    expect(keys()).toEqual([]);
  });

  it.each([
    ['no space', { projectId: '' }],
    ['no member', { userId: undefined }],
    ['repositories that are no list', { repositories: 'acme/aidlc-fork' }],
    ['more than 50 repositories', { repositories: Array.from({ length: 51 }, () => FORK) }],
    ['a repository without a provider', { repositories: [{ repository: 'acme/aidlc-fork' }] }],
    ['a repository that is no text', { repositories: [{ provider: 'github', repository: ['a'] }] }],
    ['a way of another provider', { repositories: [{ ...FORK, authType: 'gitlab-oauth' }] }],
    ['a way that is not known', { repositories: [{ ...FORK, authType: 'ssh-key' }] }],
  ])('refuses a request with %s before it looks at anything', async (_name, more) => {
    await expect(connect([FORK], more)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(verify).not.toHaveBeenCalled();
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('removes the connections of repositories that are no longer named, and only connections', async () => {
    await replaceProjectBindings(ddb, SPACE, [
      {
        provider: 'github',
        repo: PLUGIN.repository,
        authType: 'github-app',
        credentialRef: 'github-app#77',
      },
    ]);
    await connect(
      [{ ...FORK, authType: 'github-app' }, { ...PLUGIN, authType: 'github-app' }, { ...RULES }],
      { confirmDelegation: true },
    );
    await putMethodologyBindings(ddb, 'space-2', [
      {
        provider: 'github',
        repo: PLUGIN.repository,
        authType: 'github-app',
        credentialRef: 'github-app#77',
      },
    ]);

    const result = await pruneMethodologyConnections(
      { projectId: SPACE, repositories: [{ provider: 'github', repository: 'Acme/AIDLC-Fork' }] },
      clients,
    );

    expect(result).toEqual({ ok: true, removed: 2 });
    expect(keys()).toEqual(['github#acme/plugin', 'methodology#github#acme/aidlc-fork']);
    expect(keys('space-2')).toEqual(['methodology#github#acme/plugin']);

    expect(
      await pruneMethodologyConnections({ projectId: SPACE, repositories: [] }, clients),
    ).toEqual({ ok: true, removed: 1 });
    await expect(pruneMethodologyConnections({ projectId: SPACE }, clients)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });

  // DynamoDB can carry out a batch of removals in part and still answer
  // without an error. A connection that stayed would be kept by a later save
  // (D132), with the identity of the member who had removed it.
  it('removes a connection DynamoDB left at first, so a member who names the repository again connects it themselves', async () => {
    const own = { authType: 'github-oauth' };
    await connect(
      [
        { ...FORK, ...own },
        { ...PLUGIN, ...own },
      ],
      { confirmDelegation: true },
    );
    table.leaveUnprocessed((requests) =>
      requests.filter(({ DeleteRequest }) => DeleteRequest.Key.bindingKey.endsWith('acme/plugin')),
    );

    expect(
      await pruneMethodologyConnections({ projectId: SPACE, repositories: [] }, clients),
    ).toEqual({ ok: true, removed: 2 });

    expect(keys()).toEqual([]);
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(2);

    verify.mockClear();
    expect(
      await connect([{ ...PLUGIN, ...own }], {
        userId: 'owner-b',
        actorName: 'Bo Owner',
        confirmDelegation: true,
      }),
    ).toEqual({ ok: true, connected: 1 });
    expect(verified()).toEqual([
      expect.objectContaining({
        repo: PLUGIN.repository,
        authType: 'github-oauth',
        userId: 'owner-b',
        confirmDelegation: true,
      }),
    ]);
    expect(table.rowsOf(SPACE)).toEqual([
      expect.objectContaining({
        bindingKey: 'methodology#github#acme/plugin',
        connectionUserId: 'owner-b',
        connectionDisplayName: 'Bo Owner',
        createdBy: 'owner-b',
      }),
    ]);
  });

  it('reports no removal when a connection is still there after the retries', async () => {
    await connect([
      { ...FORK, authType: 'github-app' },
      { ...PLUGIN, authType: 'github-app' },
    ]);
    table.leaveUnprocessed(
      ...Array.from(
        { length: 6 },
        () => (requests) =>
          requests.filter(({ DeleteRequest }) =>
            DeleteRequest.Key.bindingKey.endsWith('acme/plugin'),
          ),
      ),
    );
    vi.useFakeTimers();

    const failed = expect(
      pruneMethodologyConnections({ projectId: SPACE, repositories: [] }, clients),
    ).rejects.toMatchObject({ code: 'BINDING_REMOVAL_INCOMPLETE' });
    await vi.runAllTimersAsync();
    await failed;

    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(6);
    expect(keys()).toEqual(['methodology#github#acme/plugin']);
  });
});

describe('the handler, for the connections of a methodology', () => {
  const ROLE = 'arn:aws:iam::123456789012:role/aidlc-codecommit-access';
  const EXTERNAL_ID = 'aidlc:0f8fad5b-d9cb-469f-a165-70867728950e';
  const TOOLS = 'arn:aws:codecommit:eu-west-1:123456789012:tools';
  const ELSEWHERE = 'arn:aws:codecommit:us-west-2:123456789012:tools';
  const CONNECTION_KEY = `methodology#codecommit#${TOOLS}`;
  const FUNCTION = 'arn:aws:lambda:eu-west-1:123456789012:function:aidlc-source-control-dev';
  // The entry point of the projects service, and the one of everybody else.
  const ALIAS = { invokedFunctionArn: `${FUNCTION}:methodology` };
  const UNQUALIFIED = { invokedFunctionArn: FUNCTION };
  let stsCalls;
  let logged;

  const connectEvent = (repository = TOOLS) => ({
    action: 'connect-methodology',
    projectId: SPACE,
    userId: 'owner-a',
    actorName: 'Ada Owner',
    repositories: [{ provider: 'codecommit', repository }],
  });
  const apiEvent = (httpMethod, body) => ({
    httpMethod,
    path: `/projects/${SPACE}/source-control`,
    pathParameters: { projectId: SPACE },
    requestContext: { authorizer: { claims: { sub: 'owner-a', name: 'Ada Owner' } } },
    headers: {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const sids = (call) => JSON.parse(call.input.Policy).Statement.map((statement) => statement.Sid);

  beforeEach(() => {
    vi.stubEnv('CODECOMMIT_CONNECTION_PARAM', '/aidlc/dev/codecommit-connection');
    vi.stubEnv('CODECOMMIT_EXTERNAL_ID', EXTERNAL_ID);
    stsCalls = [];
    logged = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((...args) => logged.push(args));
    vi.spyOn(SSMClient.prototype, 'send').mockImplementation(async () => ({
      Parameter: { Value: JSON.stringify({ roleArn: ROLE, region: 'eu-west-1' }) },
    }));
    vi.spyOn(STSClient.prototype, 'send').mockImplementation(async (command) => {
      stsCalls.push(command);
      return {
        Credentials: {
          AccessKeyId: 'ASIA',
          SecretAccessKey: 's',
          SessionToken: 't',
          Expiration: new Date(Date.now() + 3600_000),
        },
        AssumedRoleUser: { Arn: 'arn:aws:sts::123456789012:assumed-role/x/y' },
      };
    });
  });

  it('connects a repository with a session that can only read, and opens no graph for it', async () => {
    const result = await handler(connectEvent(), ALIAS);

    expect(result).toEqual({ ok: true, connected: 1 });
    expect(stsCalls).toHaveLength(1);
    expect(sids(stsCalls[0])).toEqual(['GitRead', 'ApiRead']);
    expect(table.rowsOf(SPACE)).toEqual([
      expect.objectContaining({
        bindingKey: CONNECTION_KEY,
        purpose: METHODOLOGY,
        authType: 'codecommit-role',
        status: 'active',
        roleArn: ROLE,
        capabilities: expect.objectContaining({ contents: 'read', repositoryWrite: false }),
        createdBy: 'owner-a',
      }),
    ]);
    expect(graph.connections).toBe(0);
  });

  it('answers a repository that gets no connection with its code, and logs the code alone', async () => {
    const result = await handler(connectEvent(ELSEWHERE), ALIAS);

    expect(result).toEqual({
      ok: false,
      failures: [
        { provider: 'codecommit', repository: ELSEWHERE, code: 'CODECOMMIT_REGION_MISMATCH' },
      ],
    });
    expect(stsCalls).toHaveLength(0);
    expect(keys()).toEqual([]);
    expect(logged).toEqual([
      [
        'methodology connection refused',
        { projectId: SPACE, reasonCodes: 'CODECOMMIT_REGION_MISMATCH' },
      ],
    ]);
  });

  it('answers a request it cannot read with a code and no result', async () => {
    expect(await handler({ ...connectEvent(), userId: undefined }, ALIAS)).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    expect(await handler({ action: 'prune-methodology', projectId: SPACE }, ALIAS)).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    expect(logged).toEqual([
      ['methodology operation failed', { code: 'INVALID_REQUEST' }],
      ['methodology operation failed', { code: 'INVALID_REQUEST' }],
    ]);
  });

  // A connection is made with the identity of the member the caller names, so
  // only the one caller that IAM lets through the alias may ask for it.
  it.each([
    ['the unqualified function', UNQUALIFIED],
    ['no context', undefined],
    ['another alias', { invokedFunctionArn: `${FUNCTION}:live` }],
    ['a version', { invokedFunctionArn: `${FUNCTION}:7` }],
    ['an alias that only starts like it', { invokedFunctionArn: `${FUNCTION}:methodology-2` }],
  ])('does not connect or remove through %s', async (_name, context) => {
    await handler(connectEvent(), ALIAS);
    stsCalls.length = 0;
    const other = 'arn:aws:codecommit:eu-west-1:123456789012:other';

    expect(await handler(connectEvent(other), context)).toEqual({
      ok: false,
      code: 'OPERATION_NOT_ALLOWED',
    });
    expect(
      await handler({ action: 'prune-methodology', projectId: SPACE, repositories: [] }, context),
    ).toEqual({ ok: false, code: 'OPERATION_NOT_ALLOWED' });

    expect(stsCalls).toHaveLength(0);
    expect(keys()).toEqual([CONNECTION_KEY]);
  });

  it('does not connect or remove through the alias of the runtime', async () => {
    await handler(connectEvent(), ALIAS);
    stsCalls.length = 0;
    const runtime = { invokedFunctionArn: `${FUNCTION}:runtime` };

    for (const event of [
      connectEvent('arn:aws:codecommit:eu-west-1:123456789012:other'),
      { action: 'prune-methodology', projectId: SPACE, repositories: [] },
    ]) {
      expect(await handler(event, runtime)).toMatchObject({ ok: false });
    }

    expect(stsCalls).toHaveLength(0);
    expect(keys()).toEqual([CONNECTION_KEY]);
  });

  it('serves nothing else through the alias', async () => {
    graph.repos = [{ repo: TOOLS, provider: 'codecommit' }];

    for (const event of [
      { action: 'validate-project', projectId: SPACE },
      { action: 'operate', projectId: SPACE, provider: 'codecommit', repo: TOOLS },
      { action: 'connect', projectId: SPACE },
      apiEvent('GET'),
      apiEvent('DELETE'),
      {},
      undefined,
    ]) {
      expect(await handler(event, ALIAS)).toEqual({ ok: false, code: 'OPERATION_NOT_ALLOWED' });
    }

    expect(graph.connections).toBe(0);
    expect(ddbMock.calls()).toHaveLength(0);
  });

  it('removes a connection the setting no longer names', async () => {
    await handler(connectEvent(), ALIAS);

    expect(
      await handler({ action: 'prune-methodology', projectId: SPACE, repositories: [] }, ALIAS),
    ).toEqual({ ok: true, removed: 1 });
    expect(keys()).toEqual([]);
  });

  it('answers a removal that DynamoDB does not carry out with its code, and the next one removes', async () => {
    const prune = { action: 'prune-methodology', projectId: SPACE, repositories: [] };
    await handler(connectEvent(), ALIAS);
    table.leaveUnprocessed(...Array.from({ length: 6 }, () => (requests) => requests));
    vi.useFakeTimers();

    const answered = handler(prune, ALIAS);
    await vi.runAllTimersAsync();

    expect(await answered).toEqual({ ok: false, code: 'BINDING_REMOVAL_INCOMPLETE' });
    expect(logged).toEqual([
      ['methodology operation failed', { code: 'BINDING_REMOVAL_INCOMPLETE' }],
    ]);
    expect(keys()).toEqual([CONNECTION_KEY]);

    expect(await handler(prune, ALIAS)).toEqual({ ok: true, removed: 1 });
    expect(keys()).toEqual([]);
  });

  describe('beside the repositories of the space', () => {
    const bind = () =>
      handler(apiEvent('PUT', { providers: { codecommit: { authType: 'codecommit-role' } } }), {});
    const status = async () => JSON.parse((await handler(apiEvent('GET'), {})).body);

    beforeEach(async () => {
      await handler(connectEvent(), ALIAS);
    });

    it('does not make the repository ready for delivery', async () => {
      graph.repos = [{ repo: TOOLS, provider: 'codecommit' }];

      // The same repository, now attached to the space: it has no binding.
      expect(await status()).toEqual({
        ready: false,
        repositories: [expect.objectContaining({ repo: TOOLS, status: 'unbound', authType: null })],
      });
      expect(await handler({ action: 'validate-project', projectId: SPACE }, {})).toMatchObject({
        ready: false,
        repositories: [expect.objectContaining({ ready: false, code: 'UNBOUND' })],
      });
    });

    it('is kept by a bind, which gives the repository a binding of its own', async () => {
      graph.repos = [{ repo: TOOLS, provider: 'codecommit' }];

      expect((await bind()).statusCode).toBe(200);

      expect(keys()).toEqual([`codecommit#${TOOLS}`, CONNECTION_KEY]);
      const [binding, connection] = table
        .rowsOf(SPACE)
        .toSorted((a, b) => a.bindingKey.localeCompare(b.bindingKey));
      expect(binding.capabilities.repositoryWrite).toBe(true);
      expect(connection.capabilities.repositoryWrite).toBe(false);
      expect((await status()).ready).toBe(true);
    });

    it('is kept when the repository leaves the space and when every binding is removed', async () => {
      graph.repos = [{ repo: TOOLS, provider: 'codecommit' }];
      await bind();

      // The repository is detached, and the remaining repositories are bound.
      graph.repos = [];
      expect((await bind()).statusCode).toBe(200);
      expect(keys()).toEqual([CONNECTION_KEY]);

      graph.repos = [{ repo: TOOLS, provider: 'codecommit' }];
      await bind();
      expect((await handler(apiEvent('DELETE'), {})).statusCode).toBe(204);
      expect(keys()).toEqual([CONNECTION_KEY]);
    });

    // "Remove bindings" uses the same removal: a binding that stayed would
    // keep its credential usable while the space reads as unbound.
    it('does not report the bindings of the space as removed while one is still there', async () => {
      graph.repos = [{ repo: TOOLS, provider: 'codecommit' }];
      await bind();
      table.leaveUnprocessed(...Array.from({ length: 6 }, () => (requests) => requests));
      vi.useFakeTimers();

      const answered = handler(apiEvent('DELETE'), {});
      await vi.runAllTimersAsync();
      const res = await answered;

      expect(res.statusCode).toBe(502);
      expect(JSON.parse(res.body)).toEqual({
        error: 'Source-control provider operation failed',
        code: 'BINDING_REMOVAL_INCOMPLETE',
      });
      expect(keys()).toEqual([`codecommit#${TOOLS}`, CONNECTION_KEY]);

      // Left once, and carried out when it is sent again.
      table.leaveUnprocessed((requests) => requests);
      const again = handler(apiEvent('DELETE'), {});
      await vi.runAllTimersAsync();
      expect((await again).statusCode).toBe(204);
      expect(keys()).toEqual([CONNECTION_KEY]);
    });
  });

  // What the intents service asks before it starts a native intent: which
  // connections the space holds for the repositories of a captured setting.
  describe('the stored connections of a setting', () => {
    const PUBLIC = { repository: 'https://example.com/acme/public', ref: '' };
    const SETTING = {
      id: 'aidlc',
      settings: {
        ...FORK,
        ref: 'v3',
        plugins: [
          PUBLIC,
          { ...PLUGIN, ref: '' },
          { ...RULES, ref: '' },
          { provider: 'codecommit', repository: TOOLS, ref: '' },
        ],
      },
    };
    const statusEvent = (setting = SETTING, more = {}) => ({
      action: 'methodology-status',
      projectId: SPACE,
      setting,
      ...more,
    });
    // What the space holds: the fork with an Owner's identity, the plugin
    // through the App, the rules with an identity that left, and nothing for
    // the CodeCommit repository.
    const seed = async () => {
      await putMethodologyBindings(
        ddb,
        SPACE,
        [
          {
            provider: 'github',
            repo: FORK.repository,
            authType: 'github-oauth',
            credentialRef: 'oauth#github#owner-a',
            connectionUserId: 'owner-a',
            connectionDisplayName: 'Ada Owner',
          },
          {
            provider: 'github',
            repo: PLUGIN.repository,
            authType: 'github-app',
            credentialRef: 'github-app#77',
            installationId: '77',
            installationAccount: 'acme-installation',
          },
          {
            provider: 'gitlab',
            repo: RULES.repository,
            authType: 'gitlab-oauth',
            credentialRef: 'oauth#gitlab#owner-b',
            connectionUserId: 'owner-b',
            connectionDisplayName: 'Bo Owner',
            status: 'invalid',
            invalidReason: 'delegator_removed',
          },
        ],
        { actor: 'owner-a', now: '2026-12-03T10:00:00.000Z' },
      );
      ddbMock.resetHistory();
    };

    it('reports each repository of a provider with the connection the space holds: valid, not valid, none', async () => {
      await seed();

      const result = await handler(statusEvent(), UNQUALIFIED);

      expect(result).toStrictEqual({
        ok: true,
        connections: [
          {
            ...FORK,
            authType: 'github-oauth',
            status: 'active',
            invalidReason: null,
            verifiedAt: '2026-12-03T10:00:00.000Z',
          },
          {
            ...PLUGIN,
            authType: 'github-app',
            status: 'active',
            invalidReason: null,
            verifiedAt: '2026-12-03T10:00:00.000Z',
          },
          {
            ...RULES,
            authType: 'gitlab-oauth',
            status: 'invalid',
            invalidReason: 'delegator_removed',
            verifiedAt: '2026-12-03T10:00:00.000Z',
          },
          {
            provider: 'codecommit',
            repository: TOOLS,
            authType: null,
            status: 'unbound',
            invalidReason: 'binding_required',
            verifiedAt: null,
          },
        ],
      });
      // Stored state only: one consistent read, no provider, no graph, no write.
      const reads = ddbMock.commandCalls(QueryCommand);
      expect(reads).toHaveLength(1);
      expect(reads[0].args[0].input.ConsistentRead).toBe(true);
      expect(ddbMock.calls()).toHaveLength(1);
      expect(stsCalls).toHaveLength(0);
      expect(SSMClient.prototype.send).not.toHaveBeenCalled();
      expect(graph.connections).toBe(0);
      expect(logged).toEqual([]);
    });

    it('reports nothing that only an Owner sees', async () => {
      await seed();
      await handler(connectEvent(), ALIAS);

      const result = await handler(statusEvent(), UNQUALIFIED);

      expect(result.connections.map((connection) => connection.status)).toEqual([
        'active',
        'active',
        'invalid',
        'active',
      ]);
      for (const connection of result.connections) {
        expect(Object.keys(connection).toSorted()).toEqual([
          'authType',
          'invalidReason',
          'provider',
          'repository',
          'status',
          'verifiedAt',
        ]);
      }
      // Without the time of a check, which is of the moment of the test and
      // can hold any two digits.
      const answer = JSON.stringify(result, (key, value) =>
        key === 'verifiedAt' ? undefined : value,
      );
      for (const hidden of ['Ada Owner', 'Bo Owner', 'owner-a', 'acme-installation', ROLE, '77']) {
        expect(answer).not.toContain(hidden);
      }
    });

    it('does not take the binding of the same repository of the space for a connection', async () => {
      await replaceProjectBindings(ddb, SPACE, [
        {
          provider: 'github',
          repo: FORK.repository,
          authType: 'github-app',
          credentialRef: 'github-app#77',
          capabilities: { repositoryWrite: true },
        },
      ]);

      const result = await handler(statusEvent({ id: 'aidlc', settings: FORK }), UNQUALIFIED);

      expect(result).toEqual({
        ok: true,
        connections: [expect.objectContaining({ ...FORK, status: 'unbound', authType: null })],
      });
    });

    it.each([
      ['public URLs only', { id: 'aidlc', settings: { ...PUBLIC, plugins: [PUBLIC] } }],
      ['the default of the methodology', { id: 'aidlc', settings: null }],
    ])('reports no connection for a setting of %s, and reads nothing', async (_label, setting) => {
      await seed();

      expect(await handler(statusEvent(setting), UNQUALIFIED)).toStrictEqual({
        ok: true,
        connections: [],
      });
      expect(ddbMock.calls()).toHaveLength(0);
    });

    // It names no member and delegates no identity, so it needs no alias.
    it.each([
      ['the unqualified function', UNQUALIFIED],
      ['no context', undefined],
      ['a version', { invokedFunctionArn: `${FUNCTION}:7` }],
    ])('is served through %s', async (_label, context) => {
      await seed();

      const result = await handler(statusEvent(), context);

      expect(result.ok).toBe(true);
      expect(result.connections).toHaveLength(4);
    });

    it('is not served through the alias of the projects service or of the runtime', async () => {
      await seed();

      expect(await handler(statusEvent(), ALIAS)).toEqual({
        ok: false,
        code: 'OPERATION_NOT_ALLOWED',
      });
      const runtime = await handler(statusEvent(), { invokedFunctionArn: `${FUNCTION}:runtime` });
      expect(runtime).toMatchObject({ ok: false });
      expect(runtime).not.toHaveProperty('connections');
      expect(ddbMock.calls()).toHaveLength(0);
    });

    it('leaves connecting and removing refused without the alias', async () => {
      await handler(connectEvent(), ALIAS);
      stsCalls.length = 0;

      expect((await handler(statusEvent(), UNQUALIFIED)).ok).toBe(true);
      expect(
        await handler(connectEvent('arn:aws:codecommit:eu-west-1:123456789012:other'), UNQUALIFIED),
      ).toEqual({ ok: false, code: 'OPERATION_NOT_ALLOWED' });
      expect(
        await handler(
          { action: 'prune-methodology', projectId: SPACE, repositories: [] },
          UNQUALIFIED,
        ),
      ).toEqual({ ok: false, code: 'OPERATION_NOT_ALLOWED' });

      expect(stsCalls).toHaveLength(0);
      expect(keys()).toEqual([CONNECTION_KEY]);
    });

    it.each([
      ['no space', statusEvent(SETTING, { projectId: undefined })],
      ['an empty space id', statusEvent(SETTING, { projectId: '' })],
      ['no setting', statusEvent(null)],
      ['a setting that names no methodology', statusEvent({ settings: SETTING.settings })],
      ['a setting of a methodology it does not know', statusEvent({ id: 'other', settings: null })],
      [
        'a setting that does not pass the rules',
        statusEvent({ id: 'aidlc', settings: { repository: 'http://example.com/acme/fork' } }),
      ],
      [
        'a setting with a key of a save',
        statusEvent({ ...SETTING, connections: [{ ...FORK, authType: 'github-app' }] }),
      ],
    ])('answers %s with a code, and reads nothing', async (_label, event) => {
      await seed();

      expect(await handler(event, UNQUALIFIED)).toEqual({ ok: false, code: 'INVALID_REQUEST' });
      expect(ddbMock.calls()).toHaveLength(0);
      expect(logged).toEqual([['methodology status failed', { code: 'INVALID_REQUEST' }]]);
    });

    it('answers a read that fails with a code, and logs the code alone', async () => {
      await seed();
      ddbMock.on(QueryCommand).rejects(new Error(`cannot read ${FORK.repository}`));

      expect(await handler(statusEvent(), UNQUALIFIED)).toEqual({
        ok: false,
        code: 'SOURCE_CONTROL_OPERATION_FAILED',
      });
      expect(logged).toEqual([
        ['methodology status failed', { code: 'SOURCE_CONTROL_OPERATION_FAILED' }],
      ]);
    });

    it('changes no connection', async () => {
      await seed();
      const before = structuredClone(table.rowsOf(SPACE));

      await handler(statusEvent(), UNQUALIFIED);

      expect(table.rowsOf(SPACE)).toEqual(before);
      for (const write of [TransactWriteCommand, BatchWriteCommand, UpdateCommand]) {
        expect(ddbMock.commandCalls(write)).toHaveLength(0);
      }
    });
  });
});
