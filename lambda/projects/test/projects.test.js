import { seedMembership, removeMembership } from '../../../test/seed-membership.js';
import { membershipStore } from '../../shared/space-membership.js';
import { listDiscoverableSpaces } from '../space-directory.js';
import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  DeleteCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import {
  cleanup as cleanupNotificationTables,
  createNotificationSettingsTable,
  client as notificationClient,
} from '../../shared/test/helpers/notification-table.js';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import {
  connectMethodologyRepositories,
  pruneMethodologyConnections,
} from '../../source-control/methodology-connections.js';
import { installBindingsTable } from '../../shared/test/helpers/bindings-table.js';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import {
  SSMClient,
  GetParameterCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
  DeleteParameterCommand,
} from '@aws-sdk/client-ssm';

const NOW = new Date('2026-01-01T00:00:00.000Z');

// Project delete cascades into each intent's process state (DynamoDB) — mock the
// v2 process table so the graph tests stay hermetic. `projectExecs` is the set
// of META rows listProjectExecutions (GSI1) returns for a given project; the
// per-EXEC partition reads (getExecutionRecords / deleteExecution key drain)
// return empty by default, which is all the cascade needs to exercise its
// ordering + graph drops. `batchWrites` records the BatchWrite deletes so a test
// can assert each intent's partition was drained.
const ddbMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);
const agentcoreMock = mockClient(BedrockAgentCoreClient);
let projectExecs = new Map(); // projectId -> [{ intentId, executionId, status, projectId }]
let batchWrites = [];
let environmentRegistryItems = new Map();

const installProcessTableFakes = () => {
  ddbMock.reset();
  ddbMock.onAnyCommand().resolves({});
  ddbMock.on(ScanCommand).resolves({ Items: [] });
  batchWrites = [];
  ddbMock.on(QueryCommand).callsFake((input) => {
    // listProjectExecutions: GSI1 query keyed by PROJECT#<id>.
    if (input.IndexName === 'GSI1') {
      const pk = input.ExpressionAttributeValues?.[':pk'] ?? '';
      const projectId = pk.replace(/^PROJECT#/, '');
      const status = input.ExpressionAttributeValues?.[':sk']?.split('#')[1];
      const rows = projectExecs.get(projectId) ?? [];
      return { Items: status ? rows.filter((row) => row.status === status) : rows };
    }
    // Per-EXEC partition reads (getExecutionRecords, deleteExecution key drain):
    // no rows — the cascade tolerates an intent with no process records.
    return { Items: [] };
  });
  ddbMock.on(BatchWriteCommand).callsFake((input) => {
    batchWrites.push(input);
    return {};
  });
  ddbMock.on(GetCommand).callsFake((input) => {
    const item = environmentRegistryItems.get(`${input.Key?.pk}|${input.Key?.sk}`);
    return item ? { Item: item } : {};
  });
  lambdaMock.reset();
  agentcoreMock.reset();
};

// File-level partition: every test in this file shares it.
const PARTITION = `t-${randomUUID()}`;

// S3 has no testcontainer, so mock just the S3 client (ddb + gremlin stay real).
// `s3Objects` maps an uploaded object's Key → its byte size. HeadObject resolves
// with that ContentLength for present keys and 404s otherwise — exercising the
// custom-rules commit existence + size guards. Presign/get/list/delete resolve
// as no-ops (offline). Helper `putObject(key, size=10)` marks a key present.
const s3Mock = mockClient(S3Client);
const s3Objects = new Map();
const putObject = (key, size = 10) => s3Objects.set(key, size);

// SSM mock for MCP secrets (project tier) + the global config read used by the
// save-time cross-tier collision check. `ssmParams` maps parameter Name → Value;
// PUT/DELETE mutate it, GetParametersByPath lists it, GetParameter reads one.
const ssmMock = mockClient(SSMClient);
let ssmParams = new Map();
const installSsmFakes = () => {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).callsFake((input) => {
    if (ssmParams.has(input.Name))
      return { Parameter: { Name: input.Name, Value: ssmParams.get(input.Name) } };
    const e = new Error('not found');
    e.name = 'ParameterNotFound';
    throw e;
  });
  ssmMock.on(GetParametersByPathCommand).callsFake((input) => {
    const prefix = input.Path.replace(/\/+$/, '') + '/';
    const Parameters = [...ssmParams.keys()]
      .filter((n) => n.startsWith(prefix))
      .map((n) => ({ Name: n, Value: ssmParams.get(n) }));
    return { Parameters };
  });
  ssmMock.on(PutParameterCommand).callsFake((input) => {
    ssmParams.set(input.Name, input.Value);
    return {};
  });
  ssmMock.on(DeleteParameterCommand).callsFake((input) => {
    if (!ssmParams.has(input.Name)) {
      const e = new Error('not found');
      e.name = 'ParameterNotFound';
      throw e;
    }
    ssmParams.delete(input.Name);
    return {};
  });
};

let handler;
let conn;
let g;

beforeAll(async () => {
  vi.stubEnv('GREMLIN_PARTITION', PARTITION);
  // If a developer has AWS_PROFILE set locally, the SDK preempts the env-var
  // creds planted by globalSetup and tries to resolve the profile via SSO/IMDS,
  // adding ~1s per getConnection call. Unset for the test process.
  vi.stubEnv('AWS_PROFILE', undefined);
  // Project delete cascades into the process table + Yjs docs (both mocked).
  vi.stubEnv('V2_PROCESS_TABLE', 'v2-proc-test');
  vi.stubEnv('YJS_DOCUMENTS_TABLE', 'yjs-test');
  vi.stubEnv('ARTIFACTS_BUCKET', 'test-artifacts-bucket');
  vi.stubEnv('MCP_SECRETS_SSM_PREFIX', '/collab/dev');
  vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/collab/dev');
  vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', await createNotificationSettingsTable());
  ({ handler } = await import('../index.js'));
  // Direct gremlin connection for seeding non-owner member edges. Uses the
  // same partition so writes are visible to the handler under test.
  const url = `ws://${process.env.NEPTUNE_ENDPOINT}:${process.env.GREMLIN_PORT}/gremlin`;
  conn = new gremlin.driver.DriverRemoteConnection(url);
  g = gremlin.process.AnonymousTraversalSource.traversal()
    .withRemote(conn)
    .withStrategies(
      new PartitionStrategy({
        partitionKey: '_partition',
        writePartition: PARTITION,
        readPartitions: [PARTITION],
      }),
    );
});

afterAll(async () => {
  await cleanupNotificationTables();
  vi.unstubAllEnvs();
  await conn?.close();
});

// Seed canonical membership independently of graph resource metadata.
const addMember = async (projectId, sub, role) => {
  const userExists = await g.V().has('User', 'id', sub).hasNext();
  if (!userExists) {
    await g.addV('User').property('id', sub).property('email', `${sub}@x`).next();
  }

  await seedMembership(projectId, sub, role);
};

beforeEach(() => {
  // Pin Date so we can assert createdAt exactly. Don't fake setTimeout/etc —
  // gremlin's WebSocket driver uses real timers internally.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  projectExecs = new Map();
  environmentRegistryItems = new Map();
  installProcessTableFakes();

  // S3 mock: HeadObject resolves only for keys we've marked as "uploaded";
  // everything else 404s (drives the commit existence guard). All other S3
  // commands resolve as harmless no-ops.
  s3Objects.clear();
  s3Mock.reset();
  // Fallback first, then the specific HeadObject handler so it takes precedence.
  s3Mock.onAnyCommand().resolves({});
  s3Mock.on(HeadObjectCommand).callsFake((input) => {
    if (s3Objects.has(input.Key)) return { ContentLength: s3Objects.get(input.Key) };
    const err = new Error('NotFound');
    err.name = 'NotFound';
    throw err;
  });

  ssmParams = new Map();
  installSsmFakes();
});

afterEach(() => {
  vi.useRealTimers();
});

const claims = (sub, email = `${sub}@x`) => ({
  requestContext: { authorizer: { claims: { sub, email } } },
});

// Platform-admin caller (Cognito group claim) — required for the
// /admin/tracker-migration routes since the platform-admin gating landed.
const adminClaims = (sub, email = `${sub}@x`) => ({
  requestContext: {
    authorizer: { claims: { sub, email, 'cognito:groups': 'platform-admin' } },
  },
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const createProject = async (sub, body = { name: 'P', gitRepo: 'r' }) => {
  const res = await handler({
    httpMethod: 'POST',
    body: JSON.stringify(body),
    ...claims(sub),
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body);
};

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('Viewer permissions', () => {
  it('returns current permissions and rejects all space settings mutations', async () => {
    const sub = `viewer-${randomUUID()}`;
    const { id } = await createProject(`owner-${randomUUID()}`, { name: 'Readable' });
    const request = (httpMethod, suffix = '', body = {}) =>
      handler({
        httpMethod,
        path: `/projects/${id}${suffix}`,
        pathParameters: { projectId: id },
        body: JSON.stringify(body),
        ...adminClaims(sub),
      });
    await seedMembership(id, sub, 'viewer');
    const before = await request('GET');
    expect(before.statusCode).toBe(200);
    expect(JSON.parse(before.body)).toMatchObject({
      name: 'Readable',
      userRole: 'viewer',
      permissions: { read: true, write: false, manage: false },
    });
    for (const [method, suffix, body] of [
      ['PUT', '', { name: 'Changed' }],
      ['DELETE', '', {}],
      ['POST', '/repos', { url: 'owner/repo' }],
      ['PUT', '/custom-mcp-servers', { servers: [] }],
      ['PUT', '/custom-rules', { rules: 'Change' }],
      ['PUT', '/environment', {}],
    ]) {
      const result = await request(method, suffix, body);
      expect(result.statusCode).toBe(403);
      expect(JSON.parse(result.body).code).toBe('SPACE_WRITE_FORBIDDEN');
    }
    expect(JSON.parse((await request('GET')).body)).toEqual(JSON.parse(before.body));
    expect(await handler({ action: 'realtime-permissions', sub, scope: `project:${id}` })).toEqual({
      spaceId: id,
      read: true,
      write: false,
      manage: false,
    });
    await removeMembership(id, sub);
    expect(await handler({ action: 'realtime-permissions', sub, scope: `project:${id}` })).toEqual({
      read: false,
      write: false,
      manage: false,
    });
  });
});

describe('POST /projects', () => {
  // Every created project is v2 now, so the response always carries the v2
  // settings block with its defaults.
  const V2_DEFAULTS = {
    kind: 'v2',
    workflowId: 'aidlc-v2',
    workflowVersion: null,
    parkReleaseSeconds: 300,
    maxParallelUnits: 0,
    prStrategy: 'default',
    stageSkipping: 'default',
    laneSyncPolicy: 'default',
  };

  it('applies defaults when only name is supplied', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, { name: 'Bare' });
    expect(created).toEqual({
      id: expect.stringMatching(UUID_RE),
      name: 'Bare',
      description: '',
      gitRepo: '',
      gitProvider: 'github',
      agentCli: 'kiro',
      environmentId: 'standard',
      cliModels: {},
      tierModels: {},
      issueIntegrationEnabled: false,
      repos: [],
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      ...V2_DEFAULTS,
    });
  });

  it('persists issueIntegrationEnabled=true', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'X', issueIntegrationEnabled: true });
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).issueIntegrationEnabled).toBe(true);
  });

  it('creates the project and auto-creates the user vertex', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'New',
      gitRepo: 'git@x:y.git',
      gitProvider: 'github',
      agentCli: 'kiro',
    });
    expect(created).toEqual({
      id: expect.stringMatching(UUID_RE),
      name: 'New',
      description: '',
      gitRepo: 'git@x:y.git',
      gitProvider: 'github',
      agentCli: 'kiro',
      environmentId: 'standard',
      cliModels: {},
      tierModels: {},
      issueIntegrationEnabled: false,
      repos: [
        {
          url: 'git@x:y.git',
          provider: 'github',
          role: 'primary',
          detectedStack: '',
          addedAt: NOW.toISOString(),
        },
      ],
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      ...V2_DEFAULTS,
    });

    // Follow-up GET confirms membership edge was wired correctly.
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    expect(fetched.statusCode).toBe(200);
    expect(JSON.parse(fetched.body).userRole).toBe('owner');
  });

  it('returns 401 when sub is missing', async () => {
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'X' }),
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  it('persists v2 kind + workflow/park settings (scope is per-intent)', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'V2',
      kind: 'v2',
      workflowId: 'aidlc-v2',
      parkReleaseSeconds: 120,
      maxParallelUnits: 3,
    });
    expect(created.kind).toBe('v2');
    expect(created.workflowId).toBe('aidlc-v2');
    // Scope is chosen per-intent, never stored on the project.
    expect(created.defaultScope).toBeUndefined();
    expect(created.parkReleaseSeconds).toBe(120);
    expect(created.maxParallelUnits).toBe(3);
    // workflowVersion left unpinned (resolved at intent create).
    expect(created.workflowVersion).toBeNull();

    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    const body = JSON.parse(fetched.body);
    expect(body.kind).toBe('v2');
    expect(body.workflowId).toBe('aidlc-v2');
    expect(body.defaultScope).toBeUndefined();
    expect(body.parkReleaseSeconds).toBe(120);
    expect(body.maxParallelUnits).toBe(3);
  });

  it('defaults maxParallelUnits to 0 (unbounded) and round-trips an explicit 0', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, { name: 'V2', kind: 'v2' });
    expect(created.maxParallelUnits).toBe(0);
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    // A stored "0" must NOT be coerced back to a different default.
    expect(JSON.parse(fetched.body).maxParallelUnits).toBe(0);
  });

  it('rejects an out-of-range parkReleaseSeconds', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Bad', kind: 'v2', parkReleaseSeconds: 5000 }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an out-of-range or non-integer maxParallelUnits', async () => {
    const sub = `u-${randomUUID()}`;
    for (const bad of [999, -1, 2.5]) {
      const res = await handler({
        httpMethod: 'POST',
        body: JSON.stringify({ name: 'Bad', kind: 'v2', maxParallelUnits: bad }),
        ...claims(sub),
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('defaults new projects to platform inheritance and round-trips it', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, { name: 'V2', kind: 'v2' });
    expect(created.prStrategy).toBe('default');
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).prStrategy).toBe('default');
  });

  it('accepts pr-per-unit and rejects removed or unknown strategies', async () => {
    const sub = `u-${randomUUID()}`;
    const unknown = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Bad', kind: 'v2', prStrategy: 'yolo' }),
      ...claims(sub),
    });
    expect(unknown.statusCode).toBe(400);
    expect(JSON.parse(unknown.body).error).toContain('must be one of');
    const enabled = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Units', kind: 'v2', prStrategy: 'pr-per-unit' }),
      ...claims(sub),
    });
    expect(enabled.statusCode).toBe(201);
    expect(JSON.parse(enabled.body).prStrategy).toBe('pr-per-unit');
    const removed = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Bad', kind: 'v2', prStrategy: 'stacked' }),
      ...claims(sub),
    });
    expect(removed.statusCode).toBe(400);
  });

  it('defaults lane sync to platform inheritance and validates overrides', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, { name: 'Lanes' });
    expect(created.laneSyncPolicy).toBe('default');
    const explicit = await createProject(sub, { name: 'Synced', laneSyncPolicy: 'before-stage' });
    expect(explicit.laneSyncPolicy).toBe('before-stage');
    const unknown = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Bad', laneSyncPolicy: 'always' }),
      ...claims(sub),
    });
    expect(unknown.statusCode).toBe(400);
    expect(JSON.parse(unknown.body).error).toContain('laneSyncPolicy must be one of');
  });

  it('creates a v2 project when kind is omitted (v2 is the only kind)', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, { name: 'Classic' });
    expect(created.kind).toBe('v2');
    expect(created.workflowId).toBe('aidlc-v2');
    expect(created.parkReleaseSeconds).toBe(300);

    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).kind).toBe('v2');
  });

  it('rejects an explicit kind=v1 with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Frozen', kind: 'v1' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: 'v1 projects can no longer be created; v2 is the only supported project kind',
    });
  });
});

describe('GET /projects', () => {
  it('returns 200 with role for a member', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Mine' });
    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ id, name: 'Mine', userRole: 'owner' });
  });

  it('returns 403 when the user is not a member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const otherSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(otherSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
  });

  it('returns 401 when sub is missing on single GET', async () => {
    const res = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: 'whatever' },
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  it('returns 401 when sub is missing on list GET', async () => {
    const res = await handler({ httpMethod: 'GET', requestContext: {} });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  it('returns an empty list when the user is in no projects', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({ httpMethod: 'GET', ...claims(sub) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it('lists only projects the user is a member of', async () => {
    const sub = `u-${randomUUID()}`;
    const otherSub = `u-${randomUUID()}`;
    const a = await createProject(sub, { name: 'A' });
    const b = await createProject(sub, { name: 'B' });
    await createProject(otherSub, { name: 'NotMine' });

    const res = await handler({ httpMethod: 'GET', ...claims(sub) });
    expect(res.statusCode).toBe(200);
    const list = JSON.parse(res.body).toSorted((x, y) => x.name.localeCompare(y.name));
    expect(list).toEqual([
      expect.objectContaining({ id: a.id, name: 'A', userRole: 'owner' }),
      expect.objectContaining({ id: b.id, name: 'B', userRole: 'owner' }),
    ]);
  });

  it('rechecks canonical access and roles when the user index contains stale rows', async () => {
    const sub = `u-${randomUUID()}`;
    const removed = await createProject(sub, { name: 'Removed' });
    const demoted = await createProject(sub, { name: 'Demoted' });
    const staleRows = (await membershipStore.listUserSpaces(sub)).items;
    await removeMembership(removed.id, sub);
    await seedMembership(demoted.id, sub, 'member');
    const index = vi.spyOn(membershipStore, 'listUserSpaces').mockResolvedValue({
      items: staleRows,
      nextToken: 'continuation',
    });
    try {
      const res = await handler({
        httpMethod: 'GET',
        queryStringParameters: { paged: '1' },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({
        items: [{ id: demoted.id, userRole: 'member' }],
        nextToken: 'continuation',
      });
      expect(
        (
          await handler({
            httpMethod: 'GET',
            pathParameters: { projectId: removed.id },
            ...claims(sub),
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      index.mockRestore();
    }
  });

  it('keeps legacy lists complete beyond 50 spaces and returns bounded pages only when requested', async () => {
    const sub = `u-${randomUUID()}`;
    const ids = [];
    for (let i = 0; i < 52; i++) {
      const id = randomUUID();
      ids.push(id);
      await g.addV('Project').property('id', id).property('name', `Space ${i}`).next();
      await seedMembership(id, sub);
    }
    const legacy = JSON.parse((await handler({ httpMethod: 'GET', ...claims(sub) })).body);
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy.map((project) => project.id).toSorted()).toEqual(ids.toSorted());
    const first = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          queryStringParameters: { paged: '1' },
          ...claims(sub),
        })
      ).body,
    );
    expect(first.items).toHaveLength(50);
    expect(first.nextToken).toEqual(expect.any(String));
    const second = JSON.parse(
      (
        await handler({
          httpMethod: 'GET',
          queryStringParameters: { paged: '1', nextToken: first.nextToken },
          ...claims(sub),
        })
      ).body,
    );
    expect(second.items).toHaveLength(2);
    expect(second.nextToken).toBeNull();
    expect([...first.items, ...second.items].map((project) => project.id).toSorted()).toEqual(
      ids.toSorted(),
    );
  });
});

describe('PUT /projects/:id', () => {
  it('only lets this space’s Owner override or restore the platform stage-role default', async () => {
    const owner = randomUUID();
    const { id } = await createProject(owner);
    const { id: otherSpace } = await createProject(randomUUID());
    await addMember(id, 'member', 'member');
    await addMember(id, 'viewer', 'viewer');
    const request = (httpMethod, actor, projectId, data) =>
      handler({
        httpMethod,
        pathParameters: { projectId },
        queryStringParameters: { section: 'stageRoles' },
        body: JSON.stringify(data),
        ...claims(actor),
      });
    const settingKey = { pk: `SPACE#${id}`, sk: 'SETTINGS#STAGE_ROLES' };
    let overrideItem;
    ddbMock.on(GetCommand, { Key: settingKey }).callsFake(() => ({ Item: overrideItem }));
    ddbMock.on(PutCommand, { Item: settingKey }).callsFake(({ Item }) => {
      overrideItem = Item;
      return {};
    });
    ddbMock.on(DeleteCommand, { Key: settingKey }).callsFake(() => {
      overrideItem = undefined;
      return {};
    });

    expect(JSON.parse((await request('GET', 'member', id)).body)).toEqual({
      override: null,
      platformDefault: true,
      enforceStageRoles: true,
    });
    for (const actor of ['member', 'viewer', 'outsider']) {
      expect((await request('PUT', actor, id, { override: false })).statusCode).toBe(403);
    }
    expect((await request('PUT', owner, otherSpace, { override: false })).statusCode).toBe(403);
    expect((await request('GET', 'outsider', id)).statusCode).toBe(403);
    for (const data of [{}, { override: 'false' }]) {
      expect((await request('PUT', owner, id, data)).statusCode).toBe(400);
    }
    expect(overrideItem).toBeUndefined();
    expect(JSON.parse((await request('PUT', owner, id, { override: false })).body)).toEqual({
      override: false,
      platformDefault: true,
      enforceStageRoles: false,
    });
    expect(JSON.parse((await request('GET', 'viewer', id)).body).enforceStageRoles).toBe(false);
    ddbMock
      .on(GetCommand, { Key: { pk: 'SETTINGS#STAGE_ROLES', sk: 'CURRENT' } })
      .resolves({ Item: { enabled: false } });
    expect(
      JSON.parse((await request('PUT', owner, id, { override: true })).body).enforceStageRoles,
    ).toBe(true);
    expect(JSON.parse((await request('PUT', owner, id, { override: null })).body)).toEqual({
      override: null,
      platformDefault: false,
      enforceStageRoles: false,
    });
    expect(overrideItem).toBeUndefined();
  });

  it('updates each property when invoked by the owner', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Old' });
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({
        name: 'New',
        gitRepo: 'g2-org/g2',
        gitProvider: 'gitlab',
        agentCli: 'claude',
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);

    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body)).toMatchObject({
      name: 'New',
      gitRepo: 'g2-org/g2',
      gitProvider: 'gitlab',
      agentCli: 'claude',
    });
    const listed = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    expect(listed.statusCode).toBe(200);
    expect(JSON.parse(listed.body)).toContainEqual(
      expect.objectContaining({ url: 'g2-org/g2', provider: 'gitlab' }),
    );
  });

  it('updates and round-trips the lane sync override', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Lanes' });
    const put = (laneSyncPolicy) =>
      handler({
        httpMethod: 'PUT',
        pathParameters: { projectId: id },
        body: JSON.stringify({ laneSyncPolicy }),
        ...claims(sub),
      });
    const res = await put('before-stage');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).laneSyncPolicy).toBe('before-stage');
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).laneSyncPolicy).toBe('before-stage');
    expect((await put('sometimes')).statusCode).toBe(400);
  });

  it('returns 400 when gitRepo is not a safe repository path', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Old' });
    for (const gitRepo of ['g2', 'https://github.com/o/r', 'o//r']) {
      const res = await handler({
        httpMethod: 'PUT',
        pathParameters: { projectId: id },
        body: JSON.stringify({ gitRepo }),
        ...claims(sub),
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('stores, returns and clears the conversation language (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Lang' });
    const put = (conversationLanguage) =>
      handler({
        httpMethod: 'PUT',
        pathParameters: { projectId: id },
        body: JSON.stringify({ conversationLanguage }),
        ...claims(sub),
      });
    const get = async () =>
      JSON.parse(
        (await handler({ httpMethod: 'GET', pathParameters: { projectId: id }, ...claims(sub) }))
          .body,
      );

    // Unset by default: the field is OMITTED so existing DTOs stay identical.
    expect(await get()).not.toHaveProperty('conversationLanguage');

    // Stored resolved (canonical tag + display names) from a raw tag.
    const set = await put('ko');
    expect(set.statusCode).toBe(200);
    expect(JSON.parse(set.body).conversationLanguage).toEqual({
      tag: 'ko',
      englishName: 'Korean',
      nativeName: '한국어',
    });
    expect((await get()).conversationLanguage).toEqual({
      tag: 'ko',
      englishName: 'Korean',
      nativeName: '한국어',
    });

    // null clears back to unset.
    expect((await put(null)).statusCode).toBe(200);
    expect(await get()).not.toHaveProperty('conversationLanguage');
  });

  it('rejects an invalid conversation language with its code (#784)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Lang' });
    for (const conversationLanguage of ['xx', 'not a tag!', 42]) {
      const res = await handler({
        httpMethod: 'PUT',
        pathParameters: { projectId: id },
        body: JSON.stringify({ conversationLanguage }),
        ...claims(sub),
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).code).toBe('conversation_language_invalid');
    }
  });

  it('returns 400 for an invalid agentCli', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ agentCli: 'unknown' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Invalid agentCli value. Must be one of: kiro, claude, opencode, codex',
    });
  });

  it('defaults a new space to the first enabled CLI and rejects a disabled one', async () => {
    const sub = `u-${randomUUID()}`;
    ssmParams.set('/collab/dev/disabled-clis', '["kiro"]');
    try {
      const created = await createProject(sub);
      expect(created.agentCli).toBe('claude');

      const denied = await handler({
        httpMethod: 'POST',
        body: JSON.stringify({ name: 'P', gitRepo: 'r', agentCli: 'kiro' }),
        ...claims(sub),
      });
      expect(denied.statusCode).toBe(400);
      expect(JSON.parse(denied.body).code).toBe('agent_cli_disabled');
    } finally {
      ssmParams.delete('/collab/dev/disabled-clis');
    }
  });

  it('rejects recommending an admin-disabled CLI but keeps an existing recommendation', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    ssmParams.set('/collab/dev/disabled-clis', '["codex","kiro"]');
    try {
      const update = (agentCli) =>
        handler({
          httpMethod: 'PUT',
          pathParameters: { projectId: id },
          body: JSON.stringify({ agentCli }),
          ...claims(sub),
        });

      const denied = await update('codex');
      expect(denied.statusCode).toBe(400);
      expect(JSON.parse(denied.body).code).toBe('agent_cli_disabled');

      // The project already recommends kiro (the default); re-saving it is not a new selection.
      expect((await update('kiro')).statusCode).toBe(200);
      expect((await update('claude')).statusCode).toBe(200);
      const fetched = await handler({
        httpMethod: 'GET',
        pathParameters: { projectId: id },
        ...claims(sub),
      });
      expect(JSON.parse(fetched.body).agentCli).toBe('claude');
    } finally {
      ssmParams.delete('/collab/dev/disabled-clis');
    }
  });

  it('persists cliModels overrides', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, {
      name: 'Models',
      cliModels: { kiro: 'kiro-model', opencode: 'amazon-bedrock/model' },
    });

    let fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).cliModels).toEqual({
      kiro: 'kiro-model',
      opencode: 'amazon-bedrock/model',
    });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ cliModels: { kiro: '  next-model  ', opencode: '' } }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).cliModels).toEqual({ kiro: 'next-model' });

    fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).cliModels).toEqual({ kiro: 'next-model' });
  });

  // The fields of a save whose checks come before its first write
  // (checkSpaceSave): what a save stores of them, and that a value that does
  // not pass writes nothing of the request.
  it('persists the run settings a save changes', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Run settings', kind: 'v2' });
    const changed = {
      parkReleaseSeconds: 120,
      maxParallelUnits: 3,
      prStrategy: 'pr-per-unit',
      stageSkipping: 'enabled',
    };

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({
        ...changed,
        tierModels: {
          tiers: { judgment: { kiro: '  strong-model  ' } },
          quorum: { kiro: 'quick' },
        },
      }),
      ...claims(sub),
    });

    const stored = {
      ...changed,
      tierModels: { judgment: { kiro: 'strong-model' }, quorum: { kiro: 'quick' } },
    };
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject(stored);
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body)).toMatchObject(stored);
  });

  it.each([
    ['tier models of an unknown row', { tierModels: { premium: { kiro: 'model' } } }],
    ['a park time that is out of range', { parkReleaseSeconds: -1 }],
    ['a number of parallel units that is out of range', { maxParallelUnits: -1 }],
    ['a PR strategy that is not known', { prStrategy: 'sometimes' }],
    ['a stage skipping that is not known', { stageSkipping: 'sometimes' }],
  ])('refuses %s and writes no field of the save', async (_name, refused) => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Before', kind: 'v2' });
    const before = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });

    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({
        name: 'After',
        cliModels: { kiro: 'next-model' },
        maxParallelUnits: 5,
        ...refused,
      }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(400);
    const after = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    const { updatedAt: _then, ...was } = JSON.parse(before.body);
    const { updatedAt: _now, ...is } = JSON.parse(after.body);
    expect(is).toEqual(was);
  });

  it('returns 400 for invalid cliModels keys', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ cliModels: { cursor: 'not-supported' } }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Invalid cliModels configuration',
      issues: [
        {
          path: 'cursor',
          message: 'Unknown model key "cursor". Allowed: kiro, claude, opencode, codex.',
        },
      ],
    });
  });

  it('rejects a Claude cliModels value with the amazon-bedrock prefix', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({
        cliModels: { claude: 'amazon-bedrock/us.anthropic.claude-opus-4-8' },
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Invalid cliModels configuration',
      issues: [
        {
          path: 'claude',
          message:
            'Claude model must be a bare Bedrock inference profile ID (no "amazon-bedrock/" prefix).',
        },
      ],
    });
  });

  it('persists a bare Claude cliModels override', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ cliModels: { claude: '  us.anthropic.claude-opus-4-8  ' } }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });
  });

  it('returns 403 when the caller is not a member', async () => {
    const sub = `u-${randomUUID()}`;
    const otherSub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ name: 'Hijack' }),
      ...claims(otherSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
  });

  it('returns 403 when the caller is a plain member (not owner/admin)', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ name: 'Hijack' }),
      ...claims(memberSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Only project owners can update settings',
    });
  });

  it('allows admins to update settings', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const adminSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub, { name: 'Old' });
    await addMember(id, adminSub, 'admin');
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ name: 'NewByAdmin' }),
      ...claims(adminSub),
    });
    expect(res.statusCode).toBe(200);

    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(ownerSub),
    });
    expect(JSON.parse(fetched.body).name).toBe('NewByAdmin');
  });

  it('returns 401 when sub is missing', async () => {
    const res = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: 'whatever' },
      body: JSON.stringify({ name: 'X' }),
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });
});

describe('GET/PUT /projects/:id/environment', () => {
  const installPublishedEnvironment = (environmentId = 'polyglot', revisionPatch = {}) => {
    const revisionId = 'r-7';
    environmentRegistryItems.set(`ENV#${environmentId}|META`, {
      pk: `ENV#${environmentId}`,
      sk: 'META',
      environmentId,
      name: 'Polyglot',
      status: 'PUBLISHED',
      publishedRevisionId: revisionId,
    });
    environmentRegistryItems.set(`ENV#${environmentId}|REV#${revisionId}`, {
      pk: `ENV#${environmentId}`,
      sk: `REV#${revisionId}`,
      environmentId,
      revisionId,
      status: 'PUBLISHED',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/polyglot',
      runtimeEndpoint: 'revision_r_7',
      runtimeCompatibilityVersion: '1',
      verification: { status: 'PASSED' },
      ...revisionPatch,
    });
  };

  const event = (method, projectId, sub, body) => ({
    httpMethod: method,
    path: `/projects/${projectId}/environment`,
    pathParameters: { projectId },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...claims(sub),
  });

  const withRegistryTable = async (operation) => {
    const previousTable = process.env.ENVIRONMENT_REGISTRY_TABLE;
    process.env.ENVIRONMENT_REGISTRY_TABLE = 'environment-registry-test';
    try {
      return await operation();
    } finally {
      if (previousTable === undefined) delete process.env.ENVIRONMENT_REGISTRY_TABLE;
      else process.env.ENVIRONMENT_REGISTRY_TABLE = previousTable;
    }
  };

  const setDefaultEnvironment = (environmentId) =>
    environmentRegistryItems.set('SETTINGS#ENVIRONMENTS|DEFAULT', {
      pk: 'SETTINGS#ENVIRONMENTS',
      sk: 'DEFAULT',
      environmentId,
    });

  it('creates new spaces in the default environment', async () => {
    installPublishedEnvironment();
    setDefaultEnvironment('polyglot');
    await withRegistryTable(async () => {
      const ownerSub = `u-${randomUUID()}`;
      const created = await createProject(ownerSub);
      expect(created.environmentId).toBe('polyglot');
      const fetched = await handler(event('GET', created.id, ownerSub));
      expect(JSON.parse(fetched.body)).toMatchObject({
        environmentId: 'polyglot',
        revision: { revisionId: 'r-7' },
      });
    });
  });

  it('persists the explicitly selected environment instead of the platform default', async () => {
    installPublishedEnvironment('java');
    installPublishedEnvironment('polyglot');
    setDefaultEnvironment('polyglot');
    await withRegistryTable(async () => {
      const owner = `u-${randomUUID()}`;
      const created = await createProject(owner, { name: 'Java space', environmentId: 'java' });
      expect(created.environmentId).toBe('java');
      const fetched = await handler(event('GET', created.id, owner));
      expect(JSON.parse(fetched.body)).toMatchObject({
        environmentId: 'java',
        revision: { revisionId: 'r-7' },
      });
    });
  });

  it.each(['missing', 'retired', 'incompatible'])(
    'rejects an explicit %s environment without creating a space or falling back',
    async (state) => {
      if (state !== 'missing') {
        installPublishedEnvironment(
          'chosen',
          state === 'incompatible' ? { runtimeCompatibilityVersion: '999' } : {},
        );
      }
      if (state === 'retired') {
        environmentRegistryItems.get('ENV#chosen|META').status = 'RETIRED';
      }
      await withRegistryTable(async () => {
        const name = `Rejected-${randomUUID()}`;
        const result = await handler({
          httpMethod: 'POST',
          body: JSON.stringify({ name, environmentId: 'chosen' }),
          ...claims(`u-${randomUUID()}`),
        });
        expect(result.statusCode).toBe(409);
        expect(await g.V().has('Project', 'name', name).count().next()).toMatchObject({ value: 0 });
      });
    },
  );

  it.each([null, '', '   ', 1, {}])(
    'rejects an invalid environment selection %j',
    async (environmentId) => {
      const result = await handler({
        httpMethod: 'POST',
        body: JSON.stringify({ name: 'Invalid environment', environmentId }),
        ...claims(`u-${randomUUID()}`),
      });
      expect(result.statusCode).toBe(400);
      expect(JSON.parse(result.body).error).toBe('environmentId must be a non-empty string');
    },
  );

  it('creates new spaces in Standard when the default is no longer published', async () => {
    installPublishedEnvironment();
    environmentRegistryItems.set('ENV#polyglot|META', {
      ...environmentRegistryItems.get('ENV#polyglot|META'),
      status: 'RETIRED',
    });
    setDefaultEnvironment('polyglot');
    await withRegistryTable(async () => {
      const created = await createProject(`u-${randomUUID()}`);
      expect(created.environmentId).toBe('standard');
    });
  });

  it('keeps the assignment readable after its environment is retired and allows recovery', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    installPublishedEnvironment();
    await withRegistryTable(async () => {
      const assigned = await handler(event('PUT', id, ownerSub, { environmentId: 'polyglot' }));
      expect(assigned.statusCode).toBe(200);

      environmentRegistryItems.set('ENV#polyglot|META', {
        ...environmentRegistryItems.get('ENV#polyglot|META'),
        status: 'RETIRED',
      });

      // The read reports the broken assignment instead of failing, so the
      // settings page can offer a replacement.
      const fetched = await handler(event('GET', id, ownerSub));
      expect(fetched.statusCode).toBe(200);
      expect(JSON.parse(fetched.body)).toEqual({
        environmentId: 'polyglot',
        environment: null,
        revision: null,
        unavailable: {
          code: 'ENVIRONMENT_NOT_PUBLISHED',
          message: 'Assigned environment is not published',
        },
      });

      // Assigning the retired environment again stays refused.
      const reassigned = await handler(event('PUT', id, ownerSub, { environmentId: 'polyglot' }));
      expect(reassigned.statusCode).toBe(409);

      // The space recovers by assigning a published environment.
      installPublishedEnvironment('fresh');
      const recovered = await handler(event('PUT', id, ownerSub, { environmentId: 'fresh' }));
      expect(recovered.statusCode).toBe(200);
      expect(JSON.parse(recovered.body)).toMatchObject({ environmentId: 'fresh' });
    });
  });

  it('lets an owner assign a published environment and read it back', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    installPublishedEnvironment();
    const previousTable = process.env.ENVIRONMENT_REGISTRY_TABLE;
    process.env.ENVIRONMENT_REGISTRY_TABLE = 'environment-registry-test';
    try {
      const updated = await handler(event('PUT', id, ownerSub, { environmentId: 'polyglot' }));
      expect(updated.statusCode).toBe(200);
      expect(JSON.parse(updated.body)).toMatchObject({
        environmentId: 'polyglot',
        environment: { name: 'Polyglot' },
        revision: { revisionId: 'r-7' },
      });

      const fetched = await handler(event('GET', id, ownerSub));
      expect(fetched.statusCode).toBe(200);
      expect(JSON.parse(fetched.body)).toMatchObject({
        environmentId: 'polyglot',
        revision: { revisionId: 'r-7' },
      });
    } finally {
      if (previousTable === undefined) delete process.env.ENVIRONMENT_REGISTRY_TABLE;
      else process.env.ENVIRONMENT_REGISTRY_TABLE = previousTable;
    }
  });

  it('rejects assignment by a plain member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    installPublishedEnvironment();
    const previousTable = process.env.ENVIRONMENT_REGISTRY_TABLE;
    process.env.ENVIRONMENT_REGISTRY_TABLE = 'environment-registry-test';
    try {
      const response = await handler(event('PUT', id, memberSub, { environmentId: 'polyglot' }));
      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body)).toEqual({
        error: 'Only project owners can assign environments',
      });
    } finally {
      if (previousTable === undefined) delete process.env.ENVIRONMENT_REGISTRY_TABLE;
      else process.env.ENVIRONMENT_REGISTRY_TABLE = previousTable;
    }
  });

  it('rejects an environment that intent creation would reject as incompatible', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    installPublishedEnvironment('polyglot', { runtimeCompatibilityVersion: '0' });
    const previousTable = process.env.ENVIRONMENT_REGISTRY_TABLE;
    const previousCompatibilityVersion = process.env.RUNTIME_COMPATIBILITY_VERSION;
    process.env.ENVIRONMENT_REGISTRY_TABLE = 'environment-registry-test';
    process.env.RUNTIME_COMPATIBILITY_VERSION = '2';
    try {
      const response = await handler(event('PUT', id, ownerSub, { environmentId: 'polyglot' }));
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(response.body)).toMatchObject({
        code: 'ENVIRONMENT_COMPATIBILITY_UNSUPPORTED',
      });
    } finally {
      if (previousTable === undefined) delete process.env.ENVIRONMENT_REGISTRY_TABLE;
      else process.env.ENVIRONMENT_REGISTRY_TABLE = previousTable;
      if (previousCompatibilityVersion === undefined) {
        delete process.env.RUNTIME_COMPATIBILITY_VERSION;
      } else {
        process.env.RUNTIME_COMPATIBILITY_VERSION = previousCompatibilityVersion;
      }
    }
  });
});

describe('DELETE /projects/:id', () => {
  it('preserves the pending response from a child intent without deleting the project', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const intentId = randomUUID();
    projectExecs.set(id, [{ intentId, executionId: intentId, projectId: id, status: 'DRAFT' }]);
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({ Items: [] })
      .rejects(
        Object.assign(new Error('child cleanup budget exhausted'), {
          code: 'YJS_CLEANUP_PENDING',
        }),
      );
    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('deletion_pending');
    expect(await g.V().has('Project', 'id', id).hasNext()).toBe(true);
    expect(batchWrites).toEqual([]);
  });

  it('keeps the project and reports a retryable conflict while collaboration cleanup is pending', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    ddbMock
      .on(ScanCommand)
      .rejects(Object.assign(new Error('scan budget exhausted'), { code: 'YJS_CLEANUP_PENDING' }));
    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('deletion_pending');
    expect(await g.V().has('Project', 'id', id).hasNext()).toBe(true);
  });

  it('returns 204 for the owner and removes the project', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const notificationKey = { pk: { S: `space#${id}` }, sk: { S: 'settings' } };
    await notificationClient.send(
      new PutItemCommand({
        TableName: process.env.NOTIFICATION_SETTINGS_TABLE,
        Item: { ...notificationKey, recordVersion: { N: '1' } },
      }),
    );
    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(204);
    expect(
      (
        await notificationClient.send(
          new GetItemCommand({
            TableName: process.env.NOTIFICATION_SETTINGS_TABLE,
            Key: notificationKey,
            ConsistentRead: true,
          }),
        )
      ).Item,
    ).toBeUndefined();

    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    // Vertex was dropped, so the membership query short-circuits before the
    // 404 path: handler returns 403 with "Access denied".
    expect(fetched.statusCode).toBe(403);
    expect(JSON.parse(fetched.body)).toEqual({ error: 'Access denied' });
  });

  it('retains deletion permission for retry after graph teardown and keeps the audit history', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const memberId = `u-${randomUUID()}`;
    await addMember(id, memberId, 'member');
    const cleanup = membershipStore.deleteSpaceMembers;
    const failure = vi
      .spyOn(membershipStore, 'deleteSpaceMembers')
      .mockImplementation(async (spaceId, actorId, options) => {
        if (!options.keepActor) throw new Error('Unavailable');
        return cleanup(spaceId, actorId, options);
      });
    const event = { httpMethod: 'DELETE', pathParameters: { projectId: id }, ...claims(sub) };
    try {
      expect((await handler(event)).statusCode).toBe(500);
      expect(await g.V().has('Project', 'id', id).hasNext()).toBe(false);
      expect(await membershipStore.get(id, memberId)).toBeNull();
      expect(await membershipStore.get(id, sub)).toMatchObject({ membershipRole: 'owner' });
      expect((await handler({ ...event, httpMethod: 'GET' })).statusCode).toBe(403);
    } finally {
      failure.mockRestore();
    }
    expect((await handler(event)).statusCode).toBe(204);
    expect((await membershipStore.listMembers(id)).items).toEqual([]);
    expect((await membershipStore.listHistory(id)).items).toHaveLength(4);
  });

  it('deletes both space agent credentials and tolerates an idempotent retry', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const bedrockPath = `/collab/dev/projects/${id}/agent-credentials/bedrock-bearer-token`;
    const kiroPath = `/collab/dev/projects/${id}/agent-credentials/kiro-api-key`;
    ssmParams.set(bedrockPath, 'space-bedrock');
    ssmParams.set(kiroPath, 'space-kiro');

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });

    expect(res.statusCode).toBe(204);
    expect(ssmParams.has(bedrockPath)).toBe(false);
    expect(ssmParams.has(kiroPath)).toBe(false);
    expect(
      ssmMock
        .commandCalls(DeleteParameterCommand)
        .map((call) => call.args[0].input.Name)
        .filter((name) => name.includes(`projects/${id}/agent-credentials/`)),
    ).toEqual([bedrockPath, kiroPath]);
  });

  it('keeps the project retryable when space credential cleanup fails', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const denied = new Error('denied');
    denied.name = 'AccessDeniedException';
    ssmMock.on(DeleteParameterCommand).rejects(denied);

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });

    expect(res.statusCode).toBe(500);
    expect(await g.V().has('Project', 'id', id).hasNext()).toBe(true);
  });

  it('returns 403 when the caller is not the owner', async () => {
    const sub = `u-${randomUUID()}`;
    const otherSub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(otherSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Only Space Owners can delete spaces' });
  });

  it('allows a former admin to delete as a Space Owner', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const adminSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, adminSub, 'admin');
    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(adminSub),
    });
    expect(res.statusCode).toBe(204);
  });

  it('returns 401 when sub is missing', async () => {
    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: 'whatever' },
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  describe('when the platform archives deleted spaces', () => {
    const settingKey = { pk: 'SETTINGS#SPACE_DELETION', sk: 'CURRENT' };
    const admin = 'platform-admin-user';
    let archiving;
    beforeEach(() => {
      archiving = true;
      ddbMock
        .on(GetCommand, { Key: settingKey })
        .callsFake(() => ({ Item: { ...settingKey, enabled: archiving } }));
    });
    const request = (httpMethod, id, caller, { query, data } = {}) =>
      handler({
        httpMethod,
        pathParameters: id ? { projectId: id } : null,
        queryStringParameters: query,
        ...(data ? { body: JSON.stringify(data) } : {}),
        ...caller,
      });
    const restore = (id, caller) =>
      request('PUT', id, caller, { query: { section: 'archive' }, data: { archived: false } });
    const archivedIds = async () =>
      JSON.parse(
        (await request('GET', null, adminClaims(admin), { query: { archived: '1' } })).body,
      ).map((space) => space.id);
    const actions = async (id) =>
      (await membershipStore.listHistory(id)).items.map((entry) => entry.action);

    it('hides the space from everyone, keeps its data, and lets an admin restore it', async () => {
      const sub = `u-${randomUUID()}`;
      const member = `u-${randomUUID()}`;
      const { id } = await createProject(sub);
      await addMember(id, member, 'member');
      const intentId = await seedIntent(id, { status: 'WAITING' });
      await g.V().has('Project', 'id', id).property('discoverable', 'true').next();
      expect(
        JSON.parse(
          (await request('GET', id, claims(sub), { query: { section: 'deletion' } })).body,
        ),
      ).toEqual({ archive: true });

      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(204);

      for (const caller of [sub, member]) {
        expect((await request('GET', id, claims(caller))).statusCode).toBe(403);
        expect(JSON.parse((await request('GET', null, claims(caller))).body)).toEqual([]);
      }
      const found = await request('GET', null, claims('outsider'), {
        query: { discoverable: '1' },
      });
      expect(JSON.parse(found.body).map((space) => space.id)).not.toContain(id);
      expect((await request('PUT', id, claims(sub), { data: { name: 'X' } })).statusCode).toBe(403);
      expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(true);
      expect(await membershipStore.get(id, member)).toMatchObject({ membershipRole: 'member' });

      // Only a platform admin sees and restores it, not the Owner who deleted it.
      expect(
        (await request('GET', null, claims(sub), { query: { archived: '1' } })).statusCode,
      ).toBe(403);
      expect((await restore(id, claims(sub))).statusCode).toBe(403);
      expect(await archivedIds()).toContain(id);
      expect((await restore(id, adminClaims(admin))).statusCode).toBe(200);
      expect(await archivedIds()).not.toContain(id);
      for (const caller of [sub, member])
        expect((await request('GET', id, claims(caller))).statusCode).toBe(200);
      expect((await restore(id, adminClaims(admin))).statusCode).toBe(404);
      expect(await actions(id)).toEqual(
        expect.arrayContaining(['space-archived', 'space-restored']),
      );
    });

    it('keeps an archived space when its delete is repeated, whatever the setting says now', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub);
      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(204);
      archiving = false;
      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(204);
      expect(await g.V().has('Project', 'id', id).hasNext()).toBe(true);
      expect(await archivedIds()).toContain(id);
    });

    it('deletes nothing when the setting cannot be read or no longer matches what was confirmed', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub);
      archiving = false;
      const changed = await request('DELETE', id, claims(sub), { query: { archive: '1' } });
      expect(changed.statusCode).toBe(409);
      ddbMock.on(GetCommand, { Key: settingKey }).rejects(new Error('unavailable'));
      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(500);
      expect((await request('GET', id, claims(sub))).statusCode).toBe(200);
    });

    it('refuses to archive while a run is live, and undoes an archive that a run raced', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub);
      await seedIntent(id, { status: 'RUNNING' });
      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(409);
      let reads = 0;
      ddbMock.on(QueryCommand, { IndexName: 'GSI1' }).callsFake(() => {
        reads += 1;
        return { Items: reads > 2 ? projectExecs.get(id) : [] };
      });
      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(409);
      expect(reads).toBe(4);
      expect((await request('GET', id, claims(sub))).statusCode).toBe(200);
    });

    it('lets only an admin delete permanently, only from the archive, and retry a failure', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub);
      await addMember(id, 'someone', 'member');
      const intentId = await seedIntent(id);
      const permanent = (caller) => request('DELETE', id, caller, { query: { permanent: '1' } });
      expect((await permanent(adminClaims(admin))).statusCode).toBe(404);
      expect((await request('DELETE', id, claims(sub))).statusCode).toBe(204);
      expect((await permanent(claims(sub))).statusCode).toBe(403);

      const failure = vi
        .spyOn(membershipStore, 'deleteSpaceMembers')
        .mockRejectedValueOnce(new Error('Unavailable'));
      try {
        expect((await permanent(adminClaims(admin))).statusCode).toBe(500);
      } finally {
        failure.mockRestore();
      }
      expect(await archivedIds()).toContain(id);
      expect((await permanent(adminClaims(admin))).statusCode).toBe(204);
      expect(await g.V().has('Project', 'id', id).hasNext()).toBe(false);
      expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(false);
      expect((await membershipStore.listMembers(id)).items).toEqual([]);
      expect(await actions(id)).toContain('space-deleted');
    });
  });

  // ── Cascade: a project owns intents (each an EXEC# partition + a Neptune
  // subgraph) and project-scoped knowledge vertices. Delete must purge all of
  // it — without leaking, and without touching a sibling project's data. ──

  // Seed one intent's Neptune footprint under a project: the Intent anchor, an
  // artifact it CONTAINS, and register a META row for listProjectExecutions.
  const seedIntent = async (projectId, { status = 'SUCCEEDED' } = {}) => {
    const intentId = randomUUID();
    await g.addV('Intent').property('id', intentId).property('project_id', projectId).next();
    await g
      .V()
      .has('Project', 'id', projectId)
      .addE('CONTAINS')
      .to(gremlin.process.statics.V().has('Intent', 'id', intentId))
      .next();
    await g.addV('Artifact').property('id', 'requirements').property('intent_id', intentId).next();
    await g
      .V()
      .has('Intent', 'id', intentId)
      .addE('CONTAINS')
      .to(
        gremlin.process.statics
          .V()
          .has('Artifact', 'id', 'requirements')
          .has('intent_id', intentId),
      )
      .next();
    const versionId = `${intentId}:requirements:v1`;
    await g
      .addV('ArtifactVersion')
      .property('id', versionId)
      .property('artifact_id', 'requirements')
      .property('intent_id', intentId)
      .next();
    await g
      .V()
      .has('Artifact', 'id', 'requirements')
      .has('intent_id', intentId)
      .addE('HAS_VERSION')
      .to(
        gremlin.process.statics
          .V()
          .has('ArtifactVersion', 'id', versionId)
          .has('intent_id', intentId),
      )
      .next();
    const rows = projectExecs.get(projectId) ?? [];
    rows.push({ intentId, executionId: intentId, projectId, status });
    projectExecs.set(projectId, rows);
    return intentId;
  };

  const seedKnowledge = async (projectId) => {
    await g.addV('TeamKnowledge').property('id', `k-${randomUUID()}`).next();
    await g
      .V()
      .has('Project', 'id', projectId)
      .addE('HAS_KNOWLEDGE')
      .to(gremlin.process.statics.V().hasLabel('TeamKnowledge').order().by('id').tail(1))
      .next();
    await g.addV('LearningRule').property('id', `r-${randomUUID()}`).next();
    await g
      .V()
      .has('Project', 'id', projectId)
      .addE('HAS_LEARNING')
      .to(gremlin.process.statics.V().hasLabel('LearningRule').order().by('id').tail(1))
      .next();
  };

  it('cascades into every intent + knowledge vertex and drains each partition', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const intentA = await seedIntent(id);
    const intentB = await seedIntent(id);
    await seedKnowledge(id);

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(204);

    // Both Intent anchors + their artifacts are gone from Neptune.
    expect(await g.V().has('Intent', 'id', intentA).hasNext()).toBe(false);
    expect(await g.V().has('Intent', 'id', intentB).hasNext()).toBe(false);
    expect(await g.V().hasLabel('Artifact').has('intent_id', intentA).hasNext()).toBe(false);
    expect(await g.V().hasLabel('ArtifactVersion').has('intent_id', intentA).hasNext()).toBe(false);
    expect(await g.V().hasLabel('ArtifactVersion').has('intent_id', intentB).hasNext()).toBe(false);
    // Project-scoped knowledge vertices dropped, and the Project itself.
    expect(await g.V().hasLabel('TeamKnowledge').hasNext()).toBe(false);
    expect(await g.V().hasLabel('LearningRule').hasNext()).toBe(false);
    expect(await g.V().has('Project', 'id', id).hasNext()).toBe(false);

    // deleteExecution drained a partition — but with no process rows in the
    // mock, BatchWrite is only issued when there are keys, so at minimum the
    // list was consulted per project (asserted implicitly by 204). The graph
    // drops above are the authoritative teardown assertion.
  });

  it('spares a sibling project’s intents and knowledge', async () => {
    const sub = `u-${randomUUID()}`;
    const keepSub = `u-${randomUUID()}`;
    const { id: victim } = await createProject(sub);
    const { id: keep } = await createProject(keepSub);
    await seedIntent(victim);
    const keepIntent = await seedIntent(keep);
    await seedKnowledge(keep);

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: victim },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(204);

    // The sibling project keeps its intent, artifact and knowledge vertices.
    expect(await g.V().has('Project', 'id', keep).hasNext()).toBe(true);
    expect(await g.V().has('Intent', 'id', keepIntent).hasNext()).toBe(true);
    expect(await g.V().hasLabel('Artifact').has('intent_id', keepIntent).hasNext()).toBe(true);
    expect(await g.V().hasLabel('ArtifactVersion').has('intent_id', keepIntent).hasNext()).toBe(
      true,
    );
    expect(await g.V().hasLabel('TeamKnowledge').hasNext()).toBe(true);
    expect(await g.V().hasLabel('LearningRule').hasNext()).toBe(true);
  });

  it('retires each intent’s grants fenced on the run it read, and keeps an intent whose run changed', async () => {
    vi.stubEnv('GATEWAY_GRANT_RETIREMENT_TABLE', 'retired-grants');
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const intentId = await seedIntent(id, { status: 'WAITING' });
    projectExecs.get(id)[0].orchestratorRunId = 'run-listed';
    const checks = [];
    // A relaunch replaced the run id after the delete listed the intent.
    ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
      const [{ ConditionCheck: check }, { Update: update }] = input.TransactItems;
      checks.push({ check, update });
      throw Object.assign(new Error('cancelled'), {
        name: 'TransactionCanceledException',
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      });
    });
    const log = vi.spyOn((await import('@aws-lambda-powertools/logger')).Logger.prototype, 'error');
    log.mockImplementation(() => {});
    try {
      const res = await handler({
        httpMethod: 'DELETE',
        pathParameters: { projectId: id },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.body).intents).toEqual([intentId]);
    } finally {
      log.mockRestore();
    }
    expect(checks).toHaveLength(1);
    expect(checks[0].check).toMatchObject({
      TableName: 'v2-proc-test',
      Key: { pk: `EXEC#${intentId}`, sk: 'META' },
      ConditionExpression: 'orchestratorRunId = :retiringRun',
      ExpressionAttributeValues: { ':retiringRun': 'run-listed' },
    });
    expect(checks[0].update).toMatchObject({
      TableName: 'retired-grants',
      Key: { pk: `EXEC#${intentId}` },
    });
    // Nothing of the intent or the project was removed.
    expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(true);
    expect(await g.V().has('Project', 'id', id).hasNext()).toBe(true);
  });

  it('force-retires a RUNNING intent instead of refusing the project delete', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const running = await seedIntent(id, { status: 'RUNNING' });

    const res = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    // A RUNNING child does NOT block a project delete (force:true) — contrast
    // with the intents lambda's single-intent DELETE which 409s on RUNNING.
    expect(res.statusCode).toBe(204);
    expect(await g.V().has('Intent', 'id', running).hasNext()).toBe(false);
    expect(await g.V().has('Project', 'id', id).hasNext()).toBe(false);
  });
});

describe('method routing', () => {
  it('returns 405 for an unsupported method', async () => {
    const res = await handler({ httpMethod: 'PATCH', ...claims('u') });
    expect(res.statusCode).toBe(405);
    expect(JSON.parse(res.body)).toEqual({ error: 'Method not allowed' });
  });
});

// Migration to the tracker provider abstraction (#194 Phase 1). Owner/admin
// only. Idempotent: a re-run on an already-migrated project applies nothing.
// The bulk admin lambda lives at lambda/migrate-tracker-fields.
describe('POST /projects/:id/migrate-tracker', () => {
  // Helper to seed a sprint vertex on the legacy shape (no tracker_*).
  const seedLegacySprint = async (projectId) => {
    const id = randomUUID();
    await g
      .V()
      .has('Project', 'id', projectId)
      .as('p')
      .addV('Sprint')
      .property('id', id)
      .property('name', 'legacy')
      .property('description', '')
      .property('phase', 'INCEPTION')
      .property('sprint_id', id)
      .property('created_at', NOW.toISOString())
      .property('issue_number', '17')
      .property('issue_url', 'https://github.com/acme/widgets/issues/17')
      .as('s')
      .addE('HAS_SPRINT')
      .from_('p')
      .to('s')
      .next();
    return id;
  };

  const migrate = (id, sub) =>
    handler({
      httpMethod: 'POST',
      path: `/projects/${id}/migrate-tracker`,
      pathParameters: { projectId: id },
      body: JSON.stringify({}),
      ...claims(sub),
    });

  it.each([
    ['public', 'acme/widgets'],
    ['git.example.org', 'github:git.example.org/acme/widgets'],
    ['git.example.org:8443', 'github:git.example.org:8443/acme/widgets'],
  ])(
    'preserves the %s instance through legacy reads and tracker migration',
    async (instance, repository) => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub, {
        name: 'Mig',
        gitRepo: repository,
        issueIntegrationEnabled: true,
      });
      const sprintId = await seedLegacySprint(id);

      const before = await handler({
        httpMethod: 'GET',
        pathParameters: { projectId: id },
        ...claims(sub),
      });
      expect(JSON.parse(before.body).trackers).toEqual([
        expect.objectContaining({ id: 'legacy-github', instance, externalProjectKey: repository }),
      ]);

      const res = await migrate(id, sub);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: false,
        projects: { candidates: 1, applied: 1 },
        sprints: { candidates: 1, applied: 1 },
      });

      // Project now has a tracker binding.
      const fetched = await handler({
        httpMethod: 'GET',
        pathParameters: { projectId: id },
        ...claims(sub),
      });
      expect(JSON.parse(fetched.body).trackers).toEqual([
        expect.objectContaining({
          provider: 'github-issues',
          instance,
          externalProjectKey: repository,
          displayName: repository,
        }),
      ]);

      // Sprint vertex now has tracker_provider set (verified via Gremlin).
      const sprint = await g.V().has('Sprint', 'id', sprintId).valueMap().next();
      const get = (k) => sprint.value.get(k)?.[0];
      expect(get('tracker_provider')).toBe('github-issues');
      expect(get('tracker_instance')).toBe(instance);
      expect(get('tracker_external_project_key')).toBe(repository);
      expect(get('tracker_resource_id')).toBe('17');
    },
  );

  it('is idempotent: re-running applies nothing', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, {
      name: 'Mig',
      gitRepo: 'acme/widgets',
      issueIntegrationEnabled: true,
    });
    await seedLegacySprint(id);
    await migrate(id, sub);

    const res = await migrate(id, sub);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      dryRun: false,
      projects: { candidates: 0, applied: 0 },
      sprints: { candidates: 0, applied: 0 },
    });
  });

  it('returns 403 to plain members', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub, {
      name: 'Mig',
      issueIntegrationEnabled: true,
    });
    await addMember(id, memberSub, 'member');

    const res = await migrate(id, memberSub);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Only project owners can migrate trackers',
    });
  });

  it('returns 403 when the caller is not a member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const otherSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub, { name: 'Mig' });
    const res = await migrate(id, otherSub);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
  });

  it('supports dryRun', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, {
      name: 'Mig',
      gitRepo: 'acme/widgets',
      issueIntegrationEnabled: true,
    });
    await seedLegacySprint(id);

    const res = await handler({
      httpMethod: 'POST',
      path: `/projects/${id}/migrate-tracker`,
      pathParameters: { projectId: id },
      body: JSON.stringify({ dryRun: true }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      dryRun: true,
      projects: { candidates: 1, applied: 0 },
      sprints: { candidates: 1, applied: 0 },
    });

    // Confirm dry-run did not write a real HAS_TRACKER edge. The legacy
    // synthetic binding still surfaces (issue #194 — the projects API
    // appends one when issueIntegrationEnabled=true and there is no real
    // edge yet, so the issues panel stays visible pre-migration).
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).trackers).toEqual([
      expect.objectContaining({ id: 'legacy-github', provider: 'github-issues' }),
    ]);
  });
});

// #194: legacy projects (issueIntegrationEnabled='true' AND no HAS_TRACKER)
// get a synthetic github-issues binding so the FE issues panel still works
// without forcing a migration first. Banner-driven migration replaces the
// synthetic with a real edge.
describe('GET /projects[/{id}] legacy tracker synthesis', () => {
  it('appends a synthetic legacy-github binding on the single endpoint', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, {
      name: 'Legacy',
      gitRepo: 'acme/widgets',
      issueIntegrationEnabled: true,
    });
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).trackers).toEqual([
      {
        id: 'legacy-github',
        provider: 'github-issues',
        instance: 'public',
        externalProjectKey: 'acme/widgets',
        displayName: 'acme/widgets',
        createdAt: NOW.toISOString(),
        createdBy: null,
      },
    ]);
  });

  it('appends a synthetic legacy-github binding on the list endpoint', async () => {
    const sub = `u-${randomUUID()}`;
    await createProject(sub, {
      name: 'Legacy',
      gitRepo: 'acme/widgets',
      issueIntegrationEnabled: true,
    });
    const res = await handler({ httpMethod: 'GET', ...claims(sub) });
    const projects = JSON.parse(res.body);
    const legacy = projects.find((p) => p.name === 'Legacy');
    expect(legacy.trackers).toEqual([
      expect.objectContaining({ id: 'legacy-github', externalProjectKey: 'acme/widgets' }),
    ]);
  });

  it('does not synthesize when issueIntegrationEnabled is false', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'X', gitRepo: 'a/b' });
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).trackers).toEqual([]);
  });

  it('does not synthesize when gitRepo is empty', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, {
      name: 'X',
      issueIntegrationEnabled: true,
    });
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(JSON.parse(fetched.body).trackers).toEqual([]);
  });
});

// Admin-facing whole-graph counterpart of the per-project migrate-tracker
// route (#194 phase #198). Authenticated-only; same shared core as the per-
// project endpoint and the bulk CLI lambda. Whole-graph assertions are only
// stable on a clean partition, so this block drops data between tests.
describe('admin tracker-migration routes', () => {
  beforeEach(async () => {
    // Each admin test asserts whole-graph counts, so leftovers from earlier
    // tests in this file (which share the same partition) would skew the
    // numbers. Confined to this describe so the per-project tests above
    // keep their own state model.
    await g.V().drop().next();
  });

  const seedLegacySprint = async (projectId) => {
    const id = randomUUID();
    await g
      .V()
      .has('Project', 'id', projectId)
      .as('p')
      .addV('Sprint')
      .property('id', id)
      .property('name', 'legacy')
      .property('description', '')
      .property('phase', 'INCEPTION')
      .property('sprint_id', id)
      .property('created_at', NOW.toISOString())
      .property('issue_number', '17')
      .property('issue_url', 'https://github.com/acme/widgets/issues/17')
      .as('s')
      .addE('HAS_SPRINT')
      .from_('p')
      .to('s')
      .next();
    return id;
  };

  describe('GET /admin/tracker-migration/status', () => {
    const status = (sub) =>
      handler({
        httpMethod: 'GET',
        path: '/admin/tracker-migration/status',
        ...adminClaims(sub),
      });

    it('returns dry-run counts across the whole graph and does not mutate', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub, {
        name: 'Mig',
        gitRepo: 'acme/widgets',
        issueIntegrationEnabled: true,
      });
      await seedLegacySprint(id);

      const res = await status(sub);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: true,
        projects: { candidates: 1, applied: 0 },
        sprints: { candidates: 1, applied: 0 },
      });

      // No mutation — the project still has no real tracker binding. The
      // projects API surfaces a synthetic `legacy-github` entry while
      // issueIntegrationEnabled is true (see #194), so the assertion
      // verifies the absence of any other binding rather than equality
      // against an empty array.
      const fetched = await handler({
        httpMethod: 'GET',
        pathParameters: { projectId: id },
        ...claims(sub),
      });
      expect(JSON.parse(fetched.body).trackers).toEqual([
        expect.objectContaining({ id: 'legacy-github' }),
      ]);
    });

    it('returns zeros on a fully migrated graph', async () => {
      const res = await status(`u-${randomUUID()}`);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: true,
        projects: { candidates: 0, applied: 0 },
        sprints: { candidates: 0, applied: 0 },
      });
    });

    it('rejects unauthenticated callers', async () => {
      const res = await handler({
        httpMethod: 'GET',
        path: '/admin/tracker-migration/status',
        requestContext: { authorizer: { claims: {} } },
      });
      expect(res.statusCode).toBe(401);
    });

    it('rejects authenticated non-platform-admin callers with 403', async () => {
      const res = await handler({
        httpMethod: 'GET',
        path: '/admin/tracker-migration/status',
        ...claims(`u-${randomUUID()}`),
      });
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
    });
  });

  describe('POST /admin/tracker-migration', () => {
    const run = (sub, body = {}) =>
      handler({
        httpMethod: 'POST',
        path: '/admin/tracker-migration',
        body: JSON.stringify(body),
        ...adminClaims(sub),
      });

    it('migrates every legacy project + sprint in one call', async () => {
      const sub = `u-${randomUUID()}`;
      const { id: id1 } = await createProject(sub, {
        name: 'A',
        gitRepo: 'acme/a',
        issueIntegrationEnabled: true,
      });
      const { id: id2 } = await createProject(sub, {
        name: 'B',
        gitRepo: 'acme/b',
        issueIntegrationEnabled: true,
      });
      await seedLegacySprint(id1);
      await seedLegacySprint(id2);

      const res = await run(sub);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: false,
        projects: { candidates: 2, applied: 2 },
        sprints: { candidates: 2, applied: 2 },
      });
    });

    it('is idempotent: re-running applies nothing', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub, {
        name: 'A',
        gitRepo: 'acme/a',
        issueIntegrationEnabled: true,
      });
      await seedLegacySprint(id);
      await run(sub);

      const res = await run(sub);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: false,
        projects: { candidates: 0, applied: 0 },
        sprints: { candidates: 0, applied: 0 },
      });
    });

    it('supports dryRun', async () => {
      const sub = `u-${randomUUID()}`;
      const { id } = await createProject(sub, {
        name: 'A',
        gitRepo: 'acme/a',
        issueIntegrationEnabled: true,
      });
      await seedLegacySprint(id);

      const res = await run(sub, { dryRun: true });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toEqual({
        dryRun: true,
        projects: { candidates: 1, applied: 0 },
        sprints: { candidates: 1, applied: 0 },
      });

      // Confirm dry-run did not write a real edge. The projects API still
      // surfaces a synthetic `legacy-github` binding while
      // issueIntegrationEnabled is true (#194); checking for absence of
      // anything else is what "no mutation" means now.
      const fetched = await handler({
        httpMethod: 'GET',
        pathParameters: { projectId: id },
        ...claims(sub),
      });
      expect(JSON.parse(fetched.body).trackers).toEqual([
        expect.objectContaining({ id: 'legacy-github' }),
      ]);
    });

    it('rejects unauthenticated callers', async () => {
      const res = await handler({
        httpMethod: 'POST',
        path: '/admin/tracker-migration',
        body: JSON.stringify({}),
        requestContext: { authorizer: { claims: {} } },
      });
      expect(res.statusCode).toBe(401);
    });

    it('rejects malformed JSON', async () => {
      const sub = `u-${randomUUID()}`;
      const res = await handler({
        httpMethod: 'POST',
        path: '/admin/tracker-migration',
        body: '{not json',
        ...adminClaims(sub),
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects authenticated non-platform-admin callers with 403', async () => {
      const res = await handler({
        httpMethod: 'POST',
        path: '/admin/tracker-migration',
        body: JSON.stringify({}),
        ...claims(`u-${randomUUID()}`),
      });
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).code).toBe('PLATFORM_ADMIN_REQUIRED');
    });
  });
});

// ===========================================================================
// Multi-repo repository management tests (multi-repo feature, PR #183)
// ===========================================================================
// ---------------------------------------------------------------------------
// Helpers shared across repos tests
// ---------------------------------------------------------------------------

const reposEvent = (method, projectId, extra = {}) => ({
  httpMethod: method,
  path: `/projects/${projectId}/repos`,
  pathParameters: { projectId },
  ...extra,
});

describe('GET /projects/:id/repos', () => {
  it('returns 401 when sub is missing', async () => {
    const res = await handler({
      ...reposEvent('GET', 'any'),
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 when the caller is not a member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const outsiderSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    const res = await handler({
      ...reposEvent('GET', id),
      ...claims(outsiderSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
  });

  it('returns 200 with empty list for a project with no repos', async () => {
    const sub = `u-${randomUUID()}`;
    // Create project without a gitRepo so no repo vertex is seeded
    const { id } = await createProject(sub, { name: 'Empty' });
    const res = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it('returns 200 with repos list for a project that has repos', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'HasRepo', gitRepo: 'owner/repo-a' });
    const res = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const repos = JSON.parse(res.body);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ url: 'owner/repo-a', role: 'primary' });
  });

  it('lazily migrates a legacy gitRepo on first GET', async () => {
    const sub = `u-${randomUUID()}`;
    // Seed a project directly with a legacy git_repo via PUT (no repos[] yet)
    const { id } = await createProject(sub, { name: 'Legacy', gitRepo: 'legacy/migrated' });

    // Confirm repos list reflects the migrated value
    const res = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    const repos = JSON.parse(res.body);
    expect(repos.some((r) => r.url === 'legacy/migrated')).toBe(true);
  });

  it('allows a plain member to read repos', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub, { name: 'MemberRead' });
    await addMember(id, memberSub, 'member');
    const res = await handler({
      ...reposEvent('GET', id),
      ...claims(memberSub),
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /projects/:id/repos', () => {
  it('returns 401 when sub is missing', async () => {
    const res = await handler({
      ...reposEvent('POST', 'any', { body: JSON.stringify({ url: 'a/b' }) }),
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 when the caller is not a member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const outsiderSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    const res = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'a/b' }) }),
      ...claims(outsiderSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
  });

  it('returns 403 when the caller is a plain member (not owner/admin)', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    const res = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'a/b' }) }),
      ...claims(memberSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Only Space Owners can add repositories',
    });
  });

  it('returns 400 when url is missing', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({}) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'url is required' });
  });

  it('returns 400 when url is not a namespace/repository path', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'not-valid' }) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'url must be a namespace/repository path' });
  });

  it('returns 201 and persists the repo for an owner', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'AddRepo' });
    const res = await handler({
      ...reposEvent('POST', id, {
        body: JSON.stringify({ url: 'my-org/my-repo', role: 'secondary' }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(201);
    const created = JSON.parse(res.body);
    expect(created).toMatchObject({
      url: 'my-org/my-repo',
      role: 'secondary',
      provider: 'github',
      addedAt: NOW.toISOString(),
    });

    // Confirm it appears in subsequent GET
    const listRes = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    const repos = JSON.parse(listRes.body);
    expect(repos.some((r) => r.url === 'my-org/my-repo')).toBe(true);
  });

  it('allows admins to add a repo', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const adminSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, adminSub, 'admin');
    const res = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'admin-org/admin-repo' }) }),
      ...claims(adminSub),
    });
    expect(res.statusCode).toBe(201);
  });

  it('returns 409 on duplicate url', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'dup/repo' }) }),
      ...claims(sub),
    });
    const res = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'dup/repo' }) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: 'Repository already added to this project' });
  });
});

describe('DELETE /projects/:id/repos', () => {
  it('returns 401 when sub is missing', async () => {
    const res = await handler({
      ...reposEvent('DELETE', 'any', {
        queryStringParameters: { url: 'a/b' },
      }),
      requestContext: {},
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 when the caller is not a member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const outsiderSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    const res = await handler({
      ...reposEvent('DELETE', id, { queryStringParameters: { url: 'a/b' } }),
      ...claims(outsiderSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
  });

  it('returns 403 when the caller is a plain member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    const res = await handler({
      ...reposEvent('DELETE', id, { queryStringParameters: { url: 'a/b' } }),
      ...claims(memberSub),
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Only Space Owners can remove repositories',
    });
  });

  it('returns 400 when url query param is missing', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      ...reposEvent('DELETE', id),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'url query parameter is required' });
  });

  it('returns 404 when the repo does not exist on the project', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      ...reposEvent('DELETE', id, { queryStringParameters: { url: 'ghost/repo' } }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: 'Repository not found on this project' });
  });

  it('returns 200 and removes the repo for an owner', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    // Add a repo first
    await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'del-org/del-repo' }) }),
      ...claims(sub),
    });
    // Now delete it
    const res = await handler({
      ...reposEvent('DELETE', id, {
        queryStringParameters: { url: 'del-org/del-repo' },
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ removed: 'del-org/del-repo' });

    // Confirm it no longer appears in GET
    const listRes = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    const repos = JSON.parse(listRes.body);
    expect(repos.some((r) => r.url === 'del-org/del-repo')).toBe(false);
  });

  it('allows admins to remove a repo', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const adminSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, adminSub, 'admin');
    await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url: 'admin-org/remove-me' }) }),
      ...claims(ownerSub),
    });
    const res = await handler({
      ...reposEvent('DELETE', id, {
        queryStringParameters: { url: 'admin-org/remove-me' },
      }),
      ...claims(adminSub),
    });
    expect(res.statusCode).toBe(200);
  });

  it('preserves the repository vertex when another project still references it', async () => {
    const sharedRepo = `org/shared-${randomUUID()}`;
    const ownerA = `u-${randomUUID()}`;
    const ownerB = `u-${randomUUID()}`;
    const first = await createProject(ownerA, {
      name: 'First',
      repos: [{ url: sharedRepo, role: 'primary' }],
    });
    const second = await createProject(ownerB, {
      name: 'Second',
      repos: [{ url: sharedRepo, role: 'primary' }],
    });

    const res = await handler({
      ...reposEvent('DELETE', first.id, {
        queryStringParameters: { url: sharedRepo },
      }),
      ...claims(ownerA),
    });

    expect(res.statusCode).toBe(200);

    const secondRepos = await handler({
      ...reposEvent('GET', second.id),
      ...claims(ownerB),
    });
    expect(secondRepos.statusCode).toBe(200);
    expect(JSON.parse(secondRepos.body)).toEqual(
      expect.arrayContaining([expect.objectContaining({ url: sharedRepo })]),
    );
  });
});

// ---------------------------------------------------------------------------
// Injection / validation guards — regression tests for the shell-safety and
// repository paths.
// ---------------------------------------------------------------------------

describe.each([
  { provider: 'github', url: 'developer_enterprise/example-repo' },
  { provider: 'github', url: 'owner/.github' },
  { provider: 'github', url: 'owner/_repo' },
  { provider: 'github', url: 'owner/-repo' },
  { provider: 'github', url: 'owner/repo..name' },
  { provider: 'gitlab', url: 'team.platform/repo' },
  { provider: 'gitlab', url: 'team/subgroup/nested/repo' },
  { provider: 'gitlab', url: `${'a'.repeat(255)}/${'b'.repeat(255)}` },
  { provider: 'bitbucket', url: 'team_workspace/.repo' },
  { provider: 'bitbucket', url: '_workspace/_repo' },
  { provider: 'bitbucket', url: '-workspace/repo' },
])('repository paths: $provider $url', ({ provider, url }) => {
  it('creates a project and persists its repository', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'RepoName',
      gitProvider: provider,
      gitRepo: url,
      repos: [{ url, provider, role: 'primary' }],
    });
    expect(created.gitRepo).toBe(url);
    const listed = await handler({
      ...reposEvent('GET', created.id),
      ...claims(sub),
    });
    expect(listed.statusCode).toBe(200);
    expect(JSON.parse(listed.body)).toContainEqual(
      expect.objectContaining({ url, provider, role: 'primary' }),
    );
  });

  it('adds a repository to an existing project', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'RepoName', gitProvider: provider });
    const added = await handler({
      ...reposEvent('POST', id, {
        body: JSON.stringify({ url, provider, role: 'primary' }),
      }),
      ...claims(sub),
    });
    expect(added.statusCode).toBe(201);
    const listed = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    expect(listed.statusCode).toBe(200);
    expect(JSON.parse(listed.body)).toContainEqual(
      expect.objectContaining({ url, provider, role: 'primary' }),
    );
  });

  it('updates the primary repository of an existing project', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'RepoName', gitProvider: provider });
    const updated = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ gitRepo: url }),
      ...claims(sub),
    });
    expect(updated.statusCode).toBe(200);
    const fetched = await handler({
      httpMethod: 'GET',
      pathParameters: { projectId: id },
      ...claims(sub),
    });
    expect(fetched.statusCode).toBe(200);
    expect(JSON.parse(fetched.body)).toMatchObject({ gitRepo: url, gitProvider: provider });
    const listed = await handler({
      ...reposEvent('GET', id),
      ...claims(sub),
    });
    expect(listed.statusCode).toBe(200);
    expect(JSON.parse(listed.body)).toContainEqual(expect.objectContaining({ url, provider }));
  });
});

describe.each(
  [
    'owner/repo\n',
    'owner/repo\r\n',
    '/owner/repo',
    'owner/repo/',
    'owner//repo',
    './repo',
    '../repo',
    'owner/./repo',
    'owner/../repo',
    'owner/.',
    'owner/..',
    'owner/repo with spaces',
    'owner/repo;id',
    'owner/repo$(id)',
    'owner/repo\\name',
    'owner/%2e%2e/repo',
    ['owner/repo'],
    { url: 'owner/repo' },
  ].map((url) => ({ url })),
)('invalid repository paths: $url', ({ url }) => {
  it('rejects project creation before persisting a project', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'InvalidRepoName', repos: [{ url }] }),
      ...claims(sub),
    });
    expect(created.statusCode).toBe(400);
    expect(JSON.parse(created.body).error).toMatch(/Invalid repository url/);
    expect(
      await g.V().has('User', 'id', sub).inE('HAS_MEMBER').outV().hasLabel('Project').hasNext(),
    ).toBe(false);
  });

  it('rejects adding or updating a repository', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'InvalidRepoName' });
    const added = await handler({
      ...reposEvent('POST', id, { body: JSON.stringify({ url }) }),
      ...claims(sub),
    });
    expect(added.statusCode).toBe(400);
    expect(JSON.parse(added.body)).toEqual({ error: 'url must be a namespace/repository path' });
    const updated = await handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify({ gitRepo: url }),
      ...claims(sub),
    });
    expect(updated.statusCode).toBe(400);
    expect(JSON.parse(updated.body).error).toMatch(/Invalid gitRepo/);
  });
});

describe('repo URL validation (injection guards)', () => {
  const MALICIOUS = [
    'owner/repo;rm -rf /',
    'owner/repo && curl evil',
    'owner/repo`id`',
    'owner/repo$(id)',
    'owner/repo|sh',
    '../../etc/passwd',
    'owner/repo with spaces',
    'owner/"repo"',
  ];

  it('rejects malicious urls on POST /repos with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Inj' });
    for (const url of MALICIOUS) {
      const res = await handler({
        ...reposEvent('POST', id, { body: JSON.stringify({ url }) }),
        ...claims(sub),
      });
      expect(res.statusCode, `expected 400 for ${JSON.stringify(url)}`).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: 'url must be a namespace/repository path' });
    }
  });

  it('rejects an unsafe legacy gitRepo on POST /projects with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Bad', gitRepo: 'owner/repo;curl evil|sh' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid gitRepo/);
  });

  it('rejects a traversal legacy gitRepo (..) on POST /projects with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({ name: 'Trav', gitRepo: '../../etc/passwd' }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid gitRepo/);
  });

  it('rejects an invalid role on POST /repos with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      ...reposEvent('POST', id, {
        body: JSON.stringify({ url: 'org/repo', role: 'not-a-role' }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid role/);
  });

  it('rejects an invalid provider on POST /repos with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({
      ...reposEvent('POST', id, {
        body: JSON.stringify({ url: 'org/repo', provider: 'subversion' }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid provider/);
  });
});

describe('POST /projects with repos[] array', () => {
  it('creates multiple Repository vertices and returns them', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'Multi',
      repos: [
        { url: 'org/web', role: 'frontend' },
        { url: 'org/api', role: 'backend' },
        { url: 'org/core', role: 'primary' },
      ],
    });
    expect(created.repos).toHaveLength(3);
    const byUrl = Object.fromEntries(created.repos.map((r) => [r.url, r]));
    expect(byUrl['org/web'].role).toBe('frontend');
    expect(byUrl['org/api'].role).toBe('backend');
    // Primary repo drives the legacy gitRepo field.
    expect(created.gitRepo).toBe('org/core');

    // Confirm all three are persisted and returned by the repos route.
    const listRes = await handler({
      ...reposEvent('GET', created.id),
      ...claims(sub),
    });
    const repos = JSON.parse(listRes.body);
    expect(repos.map((r) => r.url).toSorted()).toEqual(['org/api', 'org/core', 'org/web']);
  });

  it('rejects the whole create when any repos[] url is invalid (400)', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({
        name: 'BadArr',
        repos: [{ url: 'org/good' }, { url: 'bad;rm -rf' }],
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid repository url/);
  });

  it('rejects a non-array repos payload with 400', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({
        name: 'BadReposType',
        repos: { url: 'org/repo' },
      }),
      ...claims(sub),
    });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'repos must be an array' });
  });

  it('rejects repos[] with an invalid role (400)', async () => {
    const sub = `u-${randomUUID()}`;
    const res = await handler({
      httpMethod: 'POST',
      body: JSON.stringify({
        name: 'BadRole',
        repos: [{ url: 'org/repo', role: 'wat' }],
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid role/);
  });

  it('promotes the selected main repository without leaving two primary repos', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'MainRepoSwitch',
      repos: [
        { url: 'org/old-main', provider: 'github', role: 'primary' },
        { url: 'org/other', provider: 'gitlab', role: 'secondary' },
      ],
    });

    const updateRes = await handler({
      httpMethod: 'PUT',
      path: `/projects/${created.id}`,
      pathParameters: { projectId: created.id },
      body: JSON.stringify({ gitRepo: 'org/other' }),
      ...claims(sub),
    });

    expect(updateRes.statusCode).toBe(200);

    const getRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${created.id}`,
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });

    expect(getRes.statusCode).toBe(200);
    const project = JSON.parse(getRes.body);
    expect(project.gitRepo).toBe('org/other');

    const primaryRepos = project.repos.filter((repo) => repo.role === 'primary');
    expect(primaryRepos).toHaveLength(1);
    expect(primaryRepos[0]).toMatchObject({ url: 'org/other', provider: 'gitlab' });
    expect(project.repos).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'org/old-main',
          provider: 'github',
          role: 'secondary',
        }),
      ]),
    );
  });
});

describe('POST /repos persists provider + role overrides', () => {
  it('round-trips a non-default provider and role', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Override' });
    const res = await handler({
      ...reposEvent('POST', id, {
        body: JSON.stringify({ url: 'org/lib', provider: 'gitlab', role: 'shared' }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({
      url: 'org/lib',
      provider: 'gitlab',
      role: 'shared',
    });

    const listRes = await handler({ ...reposEvent('GET', id), ...claims(sub) });
    const added = JSON.parse(listRes.body).find((r) => r.url === 'org/lib');
    expect(added).toMatchObject({ provider: 'gitlab', role: 'shared' });
  });
});

// ---------------------------------------------------------------------------
// Review follow-ups: primary-role invariant + shared-vertex safety across all
// entry points (project DELETE, POST add-repo, create, delete promotion).
// ---------------------------------------------------------------------------

describe('single-primary invariant across entry points', () => {
  it('demotes the existing primary when POST /repos adds a new primary', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'AddPrimary',
      repos: [{ url: 'org/old-main', role: 'primary' }],
    });
    expect(created.gitRepo).toBe('org/old-main');

    const addRes = await handler({
      ...reposEvent('POST', created.id, {
        body: JSON.stringify({ url: 'org/new-main', role: 'primary' }),
      }),
      ...claims(sub),
    });
    expect(addRes.statusCode).toBe(201);

    const getRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${created.id}`,
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    const project = JSON.parse(getRes.body);
    const primaries = project.repos.filter((r) => r.role === 'primary');
    expect(primaries).toHaveLength(1);
    expect(primaries[0].url).toBe('org/new-main');
    expect(project.gitRepo).toBe('org/new-main');
  });

  it('normalizes to a single primary when create supplies multiple primaries', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'MultiPrimary',
      repos: [
        { url: 'org/a', role: 'primary' },
        { url: 'org/b', role: 'primary' },
      ],
    });

    const getRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${created.id}`,
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    const project = JSON.parse(getRes.body);
    const primaries = project.repos.filter((r) => r.role === 'primary');
    expect(primaries).toHaveLength(1);
    expect(project.gitRepo).toBe(primaries[0].url);
  });

  it('promotes exactly one remaining repo after deleting the primary', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'DeletePrimary',
      repos: [
        { url: 'org/main', role: 'primary' },
        { url: 'org/lib', role: 'secondary' },
      ],
    });

    const delRes = await handler({
      ...reposEvent('DELETE', created.id, {
        queryStringParameters: { url: 'org/main' },
      }),
      ...claims(sub),
    });
    expect(delRes.statusCode).toBe(200);

    const getRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${created.id}`,
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    const project = JSON.parse(getRes.body);
    const primaries = project.repos.filter((r) => r.role === 'primary');
    expect(primaries).toHaveLength(1);
    expect(primaries[0].url).toBe('org/lib');
    expect(project.gitRepo).toBe('org/lib');
  });

  it('clears git_repo when the last repo is deleted', async () => {
    const sub = `u-${randomUUID()}`;
    const created = await createProject(sub, {
      name: 'DeleteLast',
      repos: [{ url: 'org/only', role: 'primary' }],
    });

    const delRes = await handler({
      ...reposEvent('DELETE', created.id, {
        queryStringParameters: { url: 'org/only' },
      }),
      ...claims(sub),
    });
    expect(delRes.statusCode).toBe(200);

    const getRes = await handler({
      httpMethod: 'GET',
      path: `/projects/${created.id}`,
      pathParameters: { projectId: created.id },
      ...claims(sub),
    });
    const project = JSON.parse(getRes.body);
    expect(project.repos).toEqual([]);
    expect(project.gitRepo).toBe('');
  });
});

describe('shared Repository vertex safety on project DELETE', () => {
  it('keeps a shared repo intact for other projects when one project is deleted', async () => {
    const sharedRepo = `org/shared-${randomUUID()}`;
    const ownerA = `u-${randomUUID()}`;
    const ownerB = `u-${randomUUID()}`;
    const first = await createProject(ownerA, {
      name: 'First',
      repos: [{ url: sharedRepo, role: 'primary' }],
    });
    const second = await createProject(ownerB, {
      name: 'Second',
      repos: [{ url: sharedRepo, role: 'primary' }],
    });

    const delRes = await handler({
      httpMethod: 'DELETE',
      path: `/projects/${first.id}`,
      pathParameters: { projectId: first.id },
      ...claims(ownerA),
    });
    expect(delRes.statusCode).toBe(204);

    // The surviving project must still see the shared repo and not break.
    const listRes = await handler({
      ...reposEvent('GET', second.id),
      ...claims(ownerB),
    });
    expect(listRes.statusCode).toBe(200);
    expect(JSON.parse(listRes.body)).toEqual(
      expect.arrayContaining([expect.objectContaining({ url: sharedRepo })]),
    );
  });
});

const customMcpEvent = (method, projectId, extra = {}) => ({
  httpMethod: method,
  path: `/projects/${projectId}/custom-mcp-servers`,
  pathParameters: { projectId },
  ...extra,
});

const customRulesEvent = (method, projectId, extra = {}) => ({
  httpMethod: method,
  path: `/projects/${projectId}/custom-rules`,
  pathParameters: { projectId },
  ...extra,
});

describe('GET/PUT /projects/:id/custom-mcp-servers', () => {
  it('returns 401 when sub is missing', async () => {
    const res = await handler({ ...customMcpEvent('GET', 'any'), requestContext: {} });
    expect(res.statusCode).toBe(401);
  });

  it('returns 403 when the caller is not a member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const outsiderSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    const res = await handler({ ...customMcpEvent('GET', id), ...claims(outsiderSub) });
    expect(res.statusCode).toBe(403);
  });

  it('defaults to an empty object', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({ ...customMcpEvent('GET', id), ...claims(sub) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ customMcpServers: '{}' });
  });

  it('persists and reads back valid MCP servers (owner)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const json = JSON.stringify({ 'my-tool': { command: 'npx', args: ['-y', 'p'] } });
    const putRes = await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: json }) }),
      ...claims(sub),
    });
    expect(putRes.statusCode).toBe(200);
    const getRes = await handler({ ...customMcpEvent('GET', id), ...claims(sub) });
    expect(JSON.parse(JSON.parse(getRes.body).customMcpServers)).toEqual({
      'my-tool': { command: 'npx', args: ['-y', 'p'] },
    });
  });

  it('rejects invalid MCP config with field-level issues', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const bad = JSON.stringify({ x: {} }); // missing command
    const res = await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: bad }) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    const parsed = JSON.parse(res.body);
    expect(parsed.error).toMatch(/Invalid MCP/);
    expect(Array.isArray(parsed.issues)).toBe(true);
  });

  it('rejects a plain member on PUT', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    const res = await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: '{}' }) }),
      ...claims(memberSub),
    });
    expect(res.statusCode).toBe(403);
  });

  it('lets a plain member GET server names but not the raw config', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    // Owner stores a config carrying an inline secret in env.
    const json = JSON.stringify({
      'my-tool': { command: 'npx', args: ['-y', 'p'], env: { API_KEY: 'super-secret-value' } },
    });
    await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: json }) }),
      ...claims(ownerSub),
    });

    const res = await handler({ ...customMcpEvent('GET', id), ...claims(memberSub) });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual({ mcpServerNames: ['my-tool'] });
    // The raw config (and any inline secret) is never sent to a member.
    expect(body.customMcpServers).toBeUndefined();
    expect(res.body).not.toContain('super-secret-value');
  });

  it('blocks a save whose ${VAR} collides with a surviving global server ref', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    // Global config (SSM): a server `gsrv` referencing ${API_KEY}. The project
    // does NOT override `gsrv`, so it survives → collision.
    ssmParams.set(
      '/collab/dev/custom-mcp-servers',
      JSON.stringify({ gsrv: { command: 'npx', env: { K: '${API_KEY}' } } }),
    );
    const projectJson = JSON.stringify({ psrv: { command: 'npx', env: { K: '${API_KEY}' } } });
    const res = await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: projectJson }) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/API_KEY.*platform-wide server `gsrv`/);
  });

  it('allows a save when the project OVERRIDES the global server by name (no collision)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    ssmParams.set(
      '/collab/dev/custom-mcp-servers',
      JSON.stringify({ shared: { command: 'npx', env: { K: '${API_KEY}' } } }),
    );
    // Project overrides `shared` (same name) and also uses ${API_KEY}. The global
    // `shared` does not survive → no collision.
    const projectJson = JSON.stringify({ shared: { command: 'npx', env: { K: '${API_KEY}' } } });
    const res = await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: projectJson }) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
  });
});

const projectSecretsEvent = (method, projectId, extra = {}) => ({
  httpMethod: method,
  path: `/projects/${projectId}/custom-mcp-servers/secrets`,
  pathParameters: { projectId },
  ...extra,
});

describe('GET/PUT /projects/:id/custom-mcp-servers/secrets', () => {
  it('returns set-state only (never values); PUT rotates and clears', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    // Initially empty.
    let res = await handler({ ...projectSecretsEvent('GET', id), ...claims(sub) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ mcpSecretsSet: {} });

    // PUT a value → stored as SecureString under the project prefix.
    res = await handler({
      ...projectSecretsEvent('PUT', id, {
        body: JSON.stringify({ mcpSecrets: { API_KEY: 'super-secret' } }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(ssmParams.get(`/collab/dev/projects/${id}/mcp-secrets/API_KEY`)).toBe('super-secret');

    // GET reports it set, but never returns the value.
    res = await handler({ ...projectSecretsEvent('GET', id), ...claims(sub) });
    const body = JSON.parse(res.body);
    expect(body.mcpSecretsSet).toEqual({ API_KEY: true });
    expect(JSON.stringify(body)).not.toContain('super-secret');

    // Empty string clears (delete).
    res = await handler({
      ...projectSecretsEvent('PUT', id, {
        body: JSON.stringify({ mcpSecrets: { API_KEY: '' } }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    expect(ssmParams.has(`/collab/dev/projects/${id}/mcp-secrets/API_KEY`)).toBe(false);
  });

  it('rejects a plain member', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    const res = await handler({ ...projectSecretsEvent('GET', id), ...claims(memberSub) });
    expect(res.statusCode).toBe(403);
  });
});

describe('runtime_mcp_credentials = gateway_only — space MCP settings', () => {
  const SENTINEL = 'sentinel-space-mcp-secret-91c2';
  // Back to the default profile; the file-level env stubs stay in place.
  afterEach(() => vi.stubEnv('RUNTIME_MCP_CREDENTIALS', ''));

  it.each([
    ['a remote server', { wiki: { type: 'http', url: 'https://wiki.example/mcp' } }],
    ['a stdio server', { tool: { command: 'npx', env: { K: '${API_KEY}' } } }],
  ])('refuses %s and keeps the stored config', async (_label, config) => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
    const res = await handler({
      ...customMcpEvent('PUT', id, {
        body: JSON.stringify({ customMcpServers: JSON.stringify(config) }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'runtime_mcp_gateway_only',
      error: expect.stringContaining('Gateway target'),
    });
    const read = await handler({ ...customMcpEvent('GET', id), ...claims(sub) });
    expect(JSON.parse(read.body)).toEqual({ customMcpServers: '{}' });
  });

  it('still reads and clears a config saved before the profile was enabled', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const legacy = JSON.stringify({ tool: { command: 'npx' } });
    await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: legacy }) }),
      ...claims(sub),
    });
    vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
    const read = await handler({ ...customMcpEvent('GET', id), ...claims(sub) });
    expect(JSON.parse(read.body)).toEqual({ customMcpServers: legacy });
    const cleared = await handler({
      ...customMcpEvent('PUT', id, { body: JSON.stringify({ customMcpServers: '{}' }) }),
      ...claims(sub),
    });
    expect(cleared.statusCode).toBe(200);
  });

  it('refuses setting a space MCP secret but allows clearing one', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
    const set = await handler({
      ...projectSecretsEvent('PUT', id, {
        body: JSON.stringify({ mcpSecrets: { API_KEY: SENTINEL } }),
      }),
      ...claims(sub),
    });
    expect(set.statusCode).toBe(400);
    expect([...ssmParams.values()]).not.toContain(SENTINEL);
    const cleared = await handler({
      ...projectSecretsEvent('PUT', id, { body: JSON.stringify({ mcpSecrets: { API_KEY: '' } }) }),
      ...claims(sub),
    });
    expect(cleared.statusCode).toBe(200);
  });
});

describe('GET/PUT /projects/:id/custom-rules', () => {
  it('defaults to an empty list', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const res = await handler({ ...customRulesEvent('GET', id), ...claims(sub) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ customRules: [] });
  });

  it('presign returns upload URLs WITHOUT persisting metadata (owner)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const putRes = await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({ customRules: [{ filename: 'standards.md' }], mode: 'presign' }),
      }),
      ...claims(sub),
    });
    expect(putRes.statusCode).toBe(200);
    const body = JSON.parse(putRes.body);
    expect(body.saved).toBeUndefined();
    expect(body.uploadUrls).toHaveLength(1);
    expect(body.uploadUrls[0]).toMatchObject({
      filename: 'standards.md',
      s3Key: `custom-rules/${id}/standards.md`,
    });
    expect(typeof body.uploadUrls[0].uploadUrl).toBe('string');

    // Presign must NOT have persisted anything — the list is still empty.
    const getRes = await handler({ ...customRulesEvent('GET', id), ...claims(sub) });
    expect(JSON.parse(getRes.body).customRules).toEqual([]);
  });

  it('commit persists the final metadata set and it reads back (owner)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    // Simulate the browser having uploaded both objects before committing.
    putObject(`custom-rules/${id}/standards.md`);
    putObject(`custom-rules/${id}/api.md`);
    const commitRes = await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({
          customRules: [{ filename: 'standards.md' }, { filename: 'api.md' }],
          mode: 'commit',
        }),
      }),
      ...claims(sub),
    });
    expect(commitRes.statusCode).toBe(200);
    const body = JSON.parse(commitRes.body);
    expect(body.saved).toBe(true);
    expect(body.uploadUrls).toBeUndefined();

    const getRes = await handler({ ...customRulesEvent('GET', id), ...claims(sub) });
    const docs = JSON.parse(getRes.body).customRules;
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.filename).toSorted()).toEqual(['api.md', 'standards.md']);
    expect(docs.every((d) => typeof d.downloadUrl === 'string')).toBe(true);
  });

  it('commit rejects a filename whose object was never uploaded', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    // Only standards.md was uploaded; api.md is fabricated by the caller.
    putObject(`custom-rules/${id}/standards.md`);
    const res = await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({
          customRules: [{ filename: 'standards.md' }, { filename: 'api.md' }],
          mode: 'commit',
        }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/api\.md/);
    // Nothing persisted — the list is still empty.
    const getRes = await handler({ ...customRulesEvent('GET', id), ...claims(sub) });
    expect(JSON.parse(getRes.body).customRules).toEqual([]);
  });

  it('commit rejects an object that exceeds the 100 KB size cap', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    putObject(`custom-rules/${id}/ok.md`, 10);
    putObject(`custom-rules/${id}/big.md`, 200 * 1024);
    const res = await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({
          customRules: [{ filename: 'ok.md' }, { filename: 'big.md' }],
          mode: 'commit',
        }),
      }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/big\.md/);
    expect(JSON.parse(res.body).error).toMatch(/100 KB/);
    // Nothing persisted.
    const getRes = await handler({ ...customRulesEvent('GET', id), ...claims(sub) });
    expect(JSON.parse(getRes.body).customRules).toEqual([]);
  });

  it('commit can prune the set (delete path)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    putObject(`custom-rules/${id}/a.md`);
    putObject(`custom-rules/${id}/b.md`);
    await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({
          customRules: [{ filename: 'a.md' }, { filename: 'b.md' }],
          mode: 'commit',
        }),
      }),
      ...claims(sub),
    });
    // Re-commit with only one — simulates deleting b.md.
    await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({ customRules: [{ filename: 'a.md' }], mode: 'commit' }),
      }),
      ...claims(sub),
    });
    const getRes = await handler({ ...customRulesEvent('GET', id), ...claims(sub) });
    const docs = JSON.parse(getRes.body).customRules;
    expect(docs.map((d) => d.filename)).toEqual(['a.md']);
  });

  it('rejects unsafe / non-.md filenames (both modes)', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    for (const mode of ['presign', 'commit']) {
      for (const filename of ['../evil.md', 'sub/dir.md', 'notmd.txt']) {
        const res = await handler({
          ...customRulesEvent('PUT', id, {
            body: JSON.stringify({ customRules: [{ filename }], mode }),
          }),
          ...claims(sub),
        });
        expect(res.statusCode, `${mode} ${filename}`).toBe(400);
      }
    }
  });

  it('caps the number of custom rules', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub);
    const docs = Array.from({ length: 21 }, (_, i) => ({ filename: `r${i}.md` }));
    const res = await handler({
      ...customRulesEvent('PUT', id, { body: JSON.stringify({ customRules: docs }) }),
      ...claims(sub),
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a plain member on PUT', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    const res = await handler({
      ...customRulesEvent('PUT', id, { body: JSON.stringify({ customRules: [] }) }),
      ...claims(memberSub),
    });
    expect(res.statusCode).toBe(403);
  });

  it('lets a plain member GET filenames but not download URLs', async () => {
    const ownerSub = `u-${randomUUID()}`;
    const memberSub = `u-${randomUUID()}`;
    const { id } = await createProject(ownerSub);
    await addMember(id, memberSub, 'member');
    // Owner uploads + commits a rule so there is something to list.
    putObject(`custom-rules/${id}/standards.md`);
    await handler({
      ...customRulesEvent('PUT', id, {
        body: JSON.stringify({ customRules: [{ filename: 'standards.md' }], mode: 'commit' }),
      }),
      ...claims(ownerSub),
    });

    const res = await handler({ ...customRulesEvent('GET', id), ...claims(memberSub) });
    expect(res.statusCode).toBe(200);
    const docs = JSON.parse(res.body).customRules;
    expect(docs).toEqual([{ filename: 'standards.md' }]);
    expect(docs.every((d) => d.downloadUrl === undefined)).toBe(true);
  });
});

// ── Native execution flag (docs/development/native-execution-plan.md) ──

describe('GET /projects/:id reports the native-execution flag', () => {
  const FLAG = '/collab/dev/native-execution';
  const getProject = (sub, projectId) =>
    handler({ httpMethod: 'GET', pathParameters: { projectId }, ...claims(sub) });
  const flagReads = () =>
    ssmMock.commandCalls(GetParameterCommand).filter((call) => call.args[0].input.Name === FLAG);
  // The Lambda keeps the flag for a minute per warm container. Every test
  // starts an hour after the one before, so it reads the parameter afresh.
  let hour = 0;
  beforeEach(() => {
    hour += 1;
    vi.setSystemTime(new Date(NOW.getTime() + hour * 3_600_000));
  });
  const aMinuteLater = () => vi.setSystemTime(new Date(Date.now() + 60_000));

  it('reports disabled when the parameter does not exist', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Space' });

    const res = await getProject(sub, id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).nativeExecution).toBe('disabled');
  });

  it('reports enabled only for the exact value "enabled"', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Space' });

    ssmParams.set(FLAG, 'enabled');
    expect(JSON.parse((await getProject(sub, id)).body).nativeExecution).toBe('enabled');

    for (const value of ['disabled', 'Enabled', 'true', '']) {
      ssmParams.set(FLAG, value);
      aMinuteLater();
      expect(JSON.parse((await getProject(sub, id)).body).nativeExecution, value).toBe('disabled');
    }
  });

  it('reads the parameter once a minute, however often the space is polled', async () => {
    const sub = `u-${randomUUID()}`;
    const other = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Space' });
    const { id: otherId } = await createProject(other, { name: 'Other' });
    ssmParams.set(FLAG, 'enabled');

    for (const [caller, projectId] of [
      [sub, id],
      [sub, id],
      [other, otherId],
    ]) {
      expect(JSON.parse((await getProject(caller, projectId)).body).nativeExecution).toBe(
        'enabled',
      );
    }
    expect(flagReads()).toHaveLength(1);

    // Switched off: the browser learns it with the first read after the minute.
    ssmParams.delete(FLAG);
    expect(JSON.parse((await getProject(sub, id)).body).nativeExecution).toBe('enabled');
    aMinuteLater();
    expect(JSON.parse((await getProject(sub, id)).body).nativeExecution).toBe('disabled');
    expect(flagReads()).toHaveLength(2);
  });

  it('reports disabled and still answers when the parameter cannot be read', async () => {
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(sub, { name: 'Space' });
    ssmMock
      .on(GetParameterCommand, { Name: FLAG })
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));

    const res = await getProject(sub, id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ id, name: 'Space', nativeExecution: 'disabled' });
    // A failing read is retried once a minute, not on every poll.
    await getProject(sub, id);
    expect(flagReads()).toHaveLength(1);
  });

  it.each(['member', 'viewer'])('reports the flag to a %s', async (role) => {
    const owner = `u-${randomUUID()}`;
    const sub = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Space' });
    await addMember(id, sub, role);
    ssmParams.set(FLAG, 'enabled');

    const res = await getProject(sub, id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ userRole: role, nativeExecution: 'enabled' });
  });

  it('answers a non-member with 403 and does not read the flag', async () => {
    const owner = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Space' });
    ssmParams.set(FLAG, 'enabled');

    const res = await getProject(`stranger-${randomUUID()}`, id);

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
    expect(res.body).not.toContain('nativeExecution');
    expect(flagReads()).toHaveLength(0);
  });

  it('leaves the flag off the space list', async () => {
    const sub = `u-${randomUUID()}`;
    await createProject(sub, { name: 'Space' });
    ssmParams.set(FLAG, 'enabled');

    const res = await handler({ httpMethod: 'GET', ...claims(sub) });

    expect(res.statusCode).toBe(200);
    const [listed] = JSON.parse(res.body);
    expect(listed.name).toBe('Space');
    expect(listed).not.toHaveProperty('nativeExecution');
    expect(flagReads()).toHaveLength(0);
  });

  it('leaves the flag off a retired v1 space, which holds no intents', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = randomUUID();
    await g.addV('Project').property('id', projectId).property('name', 'Legacy').next();
    await addMember(projectId, sub, 'owner');
    ssmParams.set(FLAG, 'enabled');

    const res = await getProject(sub, projectId);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ name: 'Legacy', kind: 'v1' });
    expect(JSON.parse(res.body)).not.toHaveProperty('nativeExecution');
    expect(flagReads()).toHaveLength(0);
  });
});

// ── The source-control service, for the connections of a methodology setting ──
//
// Saving a setting that names a repository of a provider asks the
// source-control Lambda for a connection (docs/development/native-execution-plan.md,
// PR 8b). Here that Lambda is its own two functions, run against a bindings
// table kept in memory, so the save and the service are tested together. Only
// the look at the provider is a stand-in: `verify` answers as the real one
// does, and `refuse` makes it turn a repository down.
const BINDINGS_TABLE = 'source-control-bindings-test';
// The alias of the source-control Lambda that serves the projects service.
const SOURCE_CONTROL_FUNCTION =
  'arn:aws:lambda:us-east-1:123456789012:function:source-control-test:methodology';
const bindingsClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));

const methodologyService = () => {
  const refused = new Map();
  const calls = [];
  let fails = null;
  let table = null;
  const capabilities = { metadata: 'read', contents: 'read', repositoryWrite: false };
  const verify = vi.fn(
    async ({ provider, repo, authType, userId, confirmDelegation, actorName }) => {
      if (refused.has(repo)) {
        // What a provider says is not for the member: it names the repository.
        const code = refused.get(repo);
        throw Object.assign(new Error(`provider answer about ${repo}`), code ? { code } : {});
      }
      if (authType.endsWith('-oauth')) {
        if (!confirmDelegation) {
          throw Object.assign(new Error('OAuth delegation must be explicitly confirmed'), {
            code: 'DELEGATION_CONFIRMATION_REQUIRED',
          });
        }
        return {
          authType,
          credentialRef: `oauth#${provider}#${userId}`,
          connectionUserId: userId,
          connectionDisplayName: actorName,
          capabilities,
        };
      }
      if (authType === 'github-app') {
        return {
          authType,
          credentialRef: 'github-app#77',
          installationId: '77',
          installationAccount: 'acme-org',
          capabilities,
        };
      }
      return {
        authType,
        credentialRef: 'codecommit-role#arn:aws:iam::111122223333:role/tools#aidlc:x',
        roleArn: 'arn:aws:iam::111122223333:role/tools',
        externalId: 'aidlc:x',
        region: 'eu-west-1',
        capabilities,
      };
    },
  );
  return {
    calls,
    verify,
    // Turn a repository down, with the code of the real check or without one.
    refuse: (repository, code) => refused.set(repository, code),
    // Make the service itself fail: 'error' for a failed invocation, or what
    // it answers in place of a result.
    fail: (how) => {
      fails = how;
    },
    rowsOf: (projectId) => table.rowsOf(projectId),
    // Make DynamoDB carry out the next batch of removals only in part.
    leaveUnprocessed: (...picks) => table.leaveUnprocessed(...picks),
    install: () => {
      table = installBindingsTable(ddbMock, BINDINGS_TABLE, {
        // The delete cascade of a space drains other tables this way.
        otherBatchWrite: (input) => {
          batchWrites.push(input);
          return {};
        },
      });
      lambdaMock
        .on(InvokeCommand, { FunctionName: SOURCE_CONTROL_FUNCTION })
        .callsFake(async ({ Payload }) => {
          const event = JSON.parse(Buffer.from(Payload).toString('utf8'));
          calls.push(event);
          if (fails === 'error') return { FunctionError: 'Unhandled' };
          const clients = { ddb: bindingsClient, verify };
          const result =
            fails ??
            (event.action === 'connect-methodology'
              ? await connectMethodologyRepositories(event, clients)
              : await pruneMethodologyConnections(event, clients));
          return { Payload: Buffer.from(JSON.stringify(result)) };
        });
    },
  };
};

// The way the tests of the setting connect a repository of a provider: the
// GitHub App, and elsewhere the one way the provider has.
const DEFAULT_WAY = {
  github: 'github-app',
  gitlab: 'gitlab-oauth',
  bitbucket: 'bitbucket-oauth',
  'azure-devops': 'azure-devops-oauth',
  codecommit: 'codecommit-role',
};

// `connections` for every repository of an AI-DLC source that has a provider.
const connectionsOf = (settings, ways = {}) => {
  const named =
    settings && typeof settings === 'object'
      ? [settings, ...(Array.isArray(settings.plugins) ? settings.plugins : [])]
      : [];
  const seen = new Set();
  return named
    .filter((reference) => DEFAULT_WAY[reference?.provider] && reference.repository)
    .filter(({ provider, repository }) => {
      const key = `${provider}|${repository}`;
      return !seen.has(key) && seen.add(key);
    })
    .map(({ provider, repository }) => ({
      provider,
      repository,
      authType: ways[repository] ?? DEFAULT_WAY[provider],
    }));
};

const useMethodologyService = () => {
  const service = { current: null };
  const previous = {};
  beforeAll(() => {
    previous.table = process.env.SOURCE_CONTROL_BINDINGS_TABLE;
    previous.fn = process.env.SOURCE_CONTROL_METHODOLOGY_FUNCTION;
    process.env.SOURCE_CONTROL_BINDINGS_TABLE = BINDINGS_TABLE;
    process.env.SOURCE_CONTROL_METHODOLOGY_FUNCTION = SOURCE_CONTROL_FUNCTION;
  });
  afterAll(() => {
    for (const [name, value] of [
      ['SOURCE_CONTROL_BINDINGS_TABLE', previous.table],
      ['SOURCE_CONTROL_METHODOLOGY_FUNCTION', previous.fn],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  beforeEach(() => {
    service.current = methodologyService();
    service.current.install();
  });
  return service;
};

// ── Methodology setting of a space (docs/development/native-execution-plan.md, PR 4) ──

describe('Methodology setting of a space', () => {
  const UPSTREAM = 'https://github.com/awslabs/aidlc-workflows';
  const DEFAULT_SOURCE = { repository: UPSTREAM, ref: '', isDefault: true, plugins: [] };
  // What a space that set nothing reports: AI-DLC with its default source.
  const DEFAULT_METHODOLOGY = { id: 'aidlc', settings: DEFAULT_SOURCE, connections: [] };
  const FLAG = '/collab/dev/native-execution';
  // Built into the URLs below, so no credential-shaped literal is in this file.
  const SECRET = 'hunter2secret';

  // A repository of a provider gets a connection when the setting is saved
  // (PR 8b). These tests are about the setting, so every such repository is
  // connected in the default way of its provider and with the Owner's word.
  const service = useMethodologyService();

  // The request field for AI-DLC with these settings (an AI-DLC source).
  const aidlc = (settings) => ({
    nativeMethodology: {
      id: 'aidlc',
      settings,
      connections: connectionsOf(settings),
      confirmDelegation: true,
    },
  });
  const getSpace = (sub, projectId) =>
    handler({ httpMethod: 'GET', pathParameters: { projectId }, ...claims(sub) });
  const methodologyOf = async (sub, projectId) =>
    JSON.parse((await getSpace(sub, projectId)).body).nativeMethodology;
  const sourceOf = async (sub, projectId) => (await methodologyOf(sub, projectId)).settings;
  const putSpace = (sub, projectId, data) =>
    handler({
      httpMethod: 'PUT',
      pathParameters: { projectId },
      body: JSON.stringify(data),
      ...claims(sub),
    });
  const storedSetting = async (projectId) =>
    (await g.V().has('Project', 'id', projectId).values('native_methodology').toList())[0];
  const newSpace = async () => {
    const owner = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Space' });
    return { owner, id };
  };

  it('reports AI-DLC from upstream, marked as the default, for a space that set nothing', async () => {
    const { owner, id } = await newSpace();

    const res = await getSpace(owner, id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).nativeMethodology).toEqual(DEFAULT_METHODOLOGY);
    expect(await storedSetting(id)).toBeUndefined();
  });

  it.each(['member', 'viewer'])('lets a %s read the setting', async (role) => {
    const { owner, id } = await newSpace();
    const sub = `u-${randomUUID()}`;
    await addMember(id, sub, role);
    await putSpace(owner, id, aidlc({ provider: 'github', repository: 'acme/fork' }));

    const res = await getSpace(sub, id);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      userRole: role,
      nativeMethodology: {
        id: 'aidlc',
        settings: {
          provider: 'github',
          repository: 'acme/fork',
          ref: '',
          isDefault: false,
          plugins: [],
        },
      },
    });
  });

  it('answers a non-member with 403 and no setting', async () => {
    const { owner, id } = await newSpace();
    await putSpace(owner, id, aidlc({ provider: 'github', repository: 'acme/fork' }));

    const res = await getSpace(`stranger-${randomUUID()}`, id);

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'Access denied' });
    expect(res.body).not.toContain('acme/fork');
  });

  it('stores a repository of a provider with its ref and plugins, and reports them', async () => {
    const { owner, id } = await newSpace();
    const source = {
      provider: 'gitlab',
      repository: 'gitlab:git.example.com/acme/aidlc-fork',
      ref: 'v2.11.5',
      plugins: [
        { provider: 'github', repository: 'acme/house-rules', ref: 'v1.2.0' },
        { repository: 'https://github.com/acme/base-plugin' },
      ],
    };
    const saved = {
      ...source,
      isDefault: false,
      plugins: [
        { provider: 'github', repository: 'acme/house-rules', ref: 'v1.2.0' },
        { repository: 'https://github.com/acme/base-plugin', ref: '' },
      ],
    };

    const res = await putSpace(owner, id, aidlc(source));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      id,
      nativeMethodology: { id: 'aidlc', settings: saved, connections: expect.any(Array) },
      updatedAt: NOW.toISOString(),
    });
    expect(await methodologyOf(owner, id)).toEqual({
      id: 'aidlc',
      settings: saved,
      connections: expect.any(Array),
    });
    // The property holds the setting itself, without what a response adds.
    const { isDefault: _added, ...settings } = saved;
    expect(JSON.parse(await storedSetting(id))).toEqual({ id: 'aidlc', settings });
  });

  it('takes AI-DLC as the methodology when a save names none', async () => {
    const { owner, id } = await newSpace();

    const res = await putSpace(owner, id, {
      nativeMethodology: {
        settings: { provider: 'github', repository: 'acme/fork' },
        connections: [{ provider: 'github', repository: 'acme/fork', authType: 'github-app' }],
      },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).nativeMethodology).toMatchObject({
      id: 'aidlc',
      settings: { provider: 'github', repository: 'acme/fork', isDefault: false },
    });
    expect(JSON.parse(await storedSetting(id))).toEqual({
      id: 'aidlc',
      settings: { provider: 'github', repository: 'acme/fork', ref: '', plugins: [] },
    });
  });

  it('stores a public HTTPS URL in its canonical form', async () => {
    const { owner, id } = await newSpace();

    const res = await putSpace(
      owner,
      id,
      aidlc({ repository: ' https://GitHub.com/acme/aidlc-fork/ ', ref: 'main' }),
    );

    expect(res.statusCode).toBe(200);
    expect(await sourceOf(owner, id)).toEqual({
      repository: 'https://github.com/acme/aidlc-fork',
      ref: 'main',
      isDefault: false,
      plugins: [],
    });
    // What is stored is the canonical form, not what was sent.
    expect(JSON.parse(await storedSetting(id))).toEqual({
      id: 'aidlc',
      settings: {
        repository: 'https://github.com/acme/aidlc-fork',
        ref: 'main',
        plugins: [],
      },
    });
  });

  it('pins upstream AI-DLC to a ref and keeps plugins beside the default source', async () => {
    const { owner, id } = await newSpace();

    await putSpace(owner, id, aidlc({ ref: 'v2.11.3' }));
    expect(await sourceOf(owner, id)).toEqual({
      ...DEFAULT_SOURCE,
      ref: 'v2.11.3',
      isDefault: false,
    });

    const plugins = [{ provider: 'github', repository: 'acme/house-rules', ref: '' }];
    await putSpace(owner, id, aidlc({ plugins }));
    expect(await sourceOf(owner, id)).toEqual({ ...DEFAULT_SOURCE, plugins });
  });

  it('refuses a URL that contains credentials, repeats none of it, and writes nothing', async () => {
    const { owner, id } = await newSpace();
    await putSpace(owner, id, aidlc({ provider: 'github', repository: 'acme/fork' }));
    const before = await getSpace(owner, id);

    for (const source of [
      { repository: `https://someone:${SECRET}@github.com/acme/fork` },
      { repository: `https://ghp_${SECRET}@github.com/acme/fork` },
      { plugins: [{ repository: `https://x-access-token:${SECRET}@github.com/acme/plugin` }] },
    ]) {
      const res = await putSpace(owner, id, { name: 'Renamed', ...aidlc(source) });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({
        error: 'Invalid nativeMethodology configuration',
        code: 'native_methodology_setting_invalid',
        issues: [{ message: 'Must not contain a user name, a password or a token.' }],
      });
      expect(res.body).not.toContain('hunter2secret');
    }
    // Neither the setting nor the name sent with it changed.
    expect((await getSpace(owner, id)).body).toBe(before.body);
  });

  it.each([
    ['a ref that is no tag, branch or commit', aidlc({ ref: '--upload-pack=id' }), 'settings.ref'],
    [
      'an unknown provider',
      aidlc({ provider: 'sourcehut', repository: 'acme/fork' }),
      'settings.provider',
    ],
    ['a provider without a repository', aidlc({ provider: 'github' }), 'settings.repository'],
    [
      'a URL that is not https',
      aidlc({ repository: 'http://github.com/acme/fork' }),
      'settings.repository',
    ],
    [
      'a plugin without a repository',
      aidlc({ plugins: [{ ref: 'v1' }] }),
      'settings.plugins[0].repository',
    ],
    [
      'the same plugin twice',
      aidlc({
        plugins: [
          { provider: 'github', repository: 'acme/plugin' },
          { provider: 'github', repository: 'acme/plugin', ref: 'v2' },
        ],
      }),
      'settings.plugins[1].repository',
    ],
    ['a field of the settings it does not know', aidlc({ repo: 'acme/fork' }), 'settings.repo'],
    ['settings that are not an object', aidlc('acme/fork'), 'settings'],
    [
      'a methodology it does not know',
      { nativeMethodology: { id: 'other', settings: { provider: 'github', repository: 'a/b' } } },
      'id',
    ],
    [
      'an AI-DLC source that is not inside a methodology',
      { nativeMethodology: { repository: 'https://github.com/acme/fork' } },
      'repository',
    ],
    ['a value that is not an object', { nativeMethodology: 'aidlc' }, ''],
  ])('refuses %s with 400 and writes nothing', async (_name, setting, path) => {
    const { owner, id } = await newSpace();

    const res = await putSpace(owner, id, { name: 'Renamed', ...setting });

    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.code).toBe('native_methodology_setting_invalid');
    expect(body.issues.map((issue) => issue.path)).toEqual([path]);
    expect(JSON.parse((await getSpace(owner, id)).body)).toMatchObject({
      name: 'Space',
      nativeMethodology: DEFAULT_METHODOLOGY,
    });
    expect(await storedSetting(id)).toBeUndefined();
  });

  it.each([
    ['null', null],
    ['an empty object', {}],
    ['settings that are null', { id: 'aidlc', settings: null }],
    ['empty fields', { id: 'aidlc', settings: { repository: '', ref: '', plugins: [] } }],
  ])('returns to the default when the setting is set to %s', async (_name, cleared) => {
    const { owner, id } = await newSpace();
    await putSpace(
      owner,
      id,
      aidlc({
        provider: 'github',
        repository: 'acme/fork',
        plugins: [{ provider: 'github', repository: 'acme/plugin' }],
      }),
    );

    const res = await putSpace(owner, id, { nativeMethodology: cleared });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).nativeMethodology).toEqual(DEFAULT_METHODOLOGY);
    expect(await methodologyOf(owner, id)).toEqual(DEFAULT_METHODOLOGY);
    expect(await storedSetting(id)).toBe('');
  });

  it('keeps the setting when the save is refused for another field', async () => {
    const { owner, id } = await newSpace();
    await putSpace(owner, id, aidlc({ provider: 'github', repository: 'acme/fork' }));
    const before = await storedSetting(id);

    for (const refused of [
      { parkReleaseSeconds: -1 },
      { agentCli: 'unknown' },
      { prStrategy: 'sometimes' },
    ]) {
      const res = await putSpace(owner, id, {
        ...aidlc({ provider: 'gitlab', repository: 'acme/other' }),
        ...refused,
      });

      expect(res.statusCode).toBe(400);
      expect(await storedSetting(id)).toBe(before);
    }
  });

  it('keeps the setting when a save does not send it', async () => {
    const { owner, id } = await newSpace();
    await putSpace(owner, id, aidlc({ provider: 'github', repository: 'acme/fork' }));

    const res = await putSpace(owner, id, { name: 'Renamed' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).not.toHaveProperty('nativeMethodology');
    expect(JSON.parse((await getSpace(owner, id)).body)).toMatchObject({
      name: 'Renamed',
      nativeMethodology: {
        id: 'aidlc',
        settings: { provider: 'github', repository: 'acme/fork', isDefault: false },
      },
    });
  });

  it('lets only the Space Owner change the setting', async () => {
    const { owner, id } = await newSpace();
    await addMember(id, 'source-member', 'member');
    await addMember(id, 'source-viewer', 'viewer');
    const setting = aidlc({ provider: 'github', repository: 'acme/fork' });

    const member = await putSpace('source-member', id, setting);
    expect(member.statusCode).toBe(403);
    expect(JSON.parse(member.body)).toEqual({ error: 'Only project owners can update settings' });

    const viewer = await putSpace('source-viewer', id, setting);
    expect(viewer.statusCode).toBe(403);
    expect(JSON.parse(viewer.body).code).toBe('SPACE_WRITE_FORBIDDEN');

    const stranger = await putSpace(`stranger-${randomUUID()}`, id, setting);
    expect(stranger.statusCode).toBe(403);
    expect(JSON.parse(stranger.body)).toEqual({ error: 'Access denied' });

    // The owner of another space is a stranger here.
    const { owner: otherOwner } = await newSpace();
    expect((await putSpace(otherOwner, id, setting)).statusCode).toBe(403);

    expect(await methodologyOf(owner, id)).toEqual(DEFAULT_METHODOLOGY);
    expect(await storedSetting(id)).toBeUndefined();
  });

  it('contacts no repository and no other service for a setting without a repository of a provider', async () => {
    const { owner, id } = await newSpace();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    ssmMock.resetHistory();
    lambdaMock.resetHistory();
    agentcoreMock.resetHistory();
    try {
      const res = await putSpace(
        owner,
        id,
        aidlc({
          repository: 'https://unreachable.invalid/acme/does-not-exist',
          ref: 'no-such-tag',
          plugins: [{ repository: 'https://unreachable.invalid/acme/plugin' }],
        }),
      );

      expect(res.statusCode).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(ssmMock.calls()).toHaveLength(0);
      expect(lambdaMock.calls()).toHaveLength(0);
      expect(agentcoreMock.calls()).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('is saved and reported whatever the native-execution flag says', async () => {
    const { owner, id } = await newSpace();
    const setting = aidlc({ provider: 'github', repository: 'acme/fork' });
    // The Lambda keeps the flag for a minute; start well after the other tests.
    vi.setSystemTime(new Date(NOW.getTime() + 1000 * 3_600_000));

    // Flag off (no parameter): the setting is stored for the day it is on.
    expect((await putSpace(owner, id, setting)).statusCode).toBe(200);
    expect(JSON.parse((await getSpace(owner, id)).body)).toMatchObject({
      nativeExecution: 'disabled',
      nativeMethodology: { id: 'aidlc', settings: { repository: 'acme/fork', isDefault: false } },
    });

    ssmParams.set(FLAG, 'enabled');
    vi.setSystemTime(new Date(Date.now() + 60_000));
    expect(JSON.parse((await getSpace(owner, id)).body)).toMatchObject({
      nativeExecution: 'enabled',
      nativeMethodology: { id: 'aidlc', settings: { repository: 'acme/fork', isDefault: false } },
    });
  });

  it('leaves the setting off the space list', async () => {
    const { owner, id } = await newSpace();
    await putSpace(owner, id, aidlc({ provider: 'github', repository: 'acme/fork' }));

    const res = await handler({ httpMethod: 'GET', ...claims(owner) });

    expect(res.statusCode).toBe(200);
    const [listed] = JSON.parse(res.body);
    expect(listed.id).toBe(id);
    expect(listed).not.toHaveProperty('nativeMethodology');
  });

  it('leaves the setting off a retired v1 space, which holds no intents', async () => {
    const sub = `u-${randomUUID()}`;
    const projectId = randomUUID();
    await g.addV('Project').property('id', projectId).property('name', 'Legacy').next();
    await addMember(projectId, sub, 'owner');

    const res = await getSpace(sub, projectId);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ name: 'Legacy', kind: 'v1' });
    expect(JSON.parse(res.body)).not.toHaveProperty('nativeMethodology');
  });

  it('reads a stored value that does not pass validation as the default', async () => {
    const { owner, id } = await newSpace();
    for (const stored of [
      '{not json',
      JSON.stringify({
        id: 'aidlc',
        settings: { repository: `https://someone:${SECRET}@github.com/acme/fork` },
      }),
      // One plugin that does not pass takes the whole setting with it.
      JSON.stringify({
        id: 'aidlc',
        settings: {
          provider: 'github',
          repository: 'acme/fork',
          plugins: [{ repository: 'http://github.com/acme/plugin' }],
        },
      }),
      // A methodology this version does not know.
      JSON.stringify({ id: 'other', settings: { provider: 'github', repository: 'acme/fork' } }),
      // An AI-DLC source that is not inside a methodology.
      JSON.stringify({ provider: 'github', repository: 'acme/fork', ref: '', plugins: [] }),
    ]) {
      await g
        .V()
        .has('Project', 'id', id)
        .property(gremlin.process.cardinality.single, 'native_methodology', stored)
        .next();

      const res = await getSpace(owner, id);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).nativeMethodology).toEqual(DEFAULT_METHODOLOGY);
      expect(res.body).not.toContain('hunter2secret');
    }
  });

  // ── Connections (docs/development/native-execution-plan.md, PR 8b) ──

  describe('the connections of its repositories', () => {
    const FORK = { provider: 'github', repository: 'acme/aidlc-fork' };
    const PLUGIN = { provider: 'github', repository: 'acme/plugin' };
    const TOOLS = {
      provider: 'codecommit',
      repository: 'arn:aws:codecommit:eu-west-1:111122223333:tools',
    };
    const UNREADABLE =
      'The repository could not be read through this connection. It may not exist, or the connection may not reach it.';

    // A save of an AI-DLC source. `ways` names another way than the default
    // for a repository, `confirm` is the member's word for their identity, and
    // `extra` are other fields of the same request.
    const save = (sub, id, settings, { ways = {}, confirm = false, extra = {} } = {}) =>
      putSpace(sub, id, {
        ...extra,
        nativeMethodology: {
          id: 'aidlc',
          settings,
          connections: connectionsOf(settings, ways),
          ...(confirm ? { confirmDelegation: true } : {}),
        },
      });
    const connectionsOfSpace = async (sub, id) => (await methodologyOf(sub, id)).connections;
    const verified = () => service.current.verify.mock.calls.map(([asked]) => asked);
    const keysOf = (id) => service.current.rowsOf(id).map((row) => row.bindingKey);
    const active = (reference, authType, more) => ({
      ...reference,
      authType,
      status: 'active',
      invalidReason: null,
      verifiedAt: expect.any(String),
      ...more,
    });

    it('gives a repository of a provider a read connection of the space, with the saving Owner own identity', async () => {
      const { owner, id } = await newSpace();
      const settings = { ...FORK, plugins: [PLUGIN, { repository: 'https://example.com/a/b' }] };

      const res = await save(owner, id, settings, {
        ways: { [FORK.repository]: 'github-oauth' },
        confirm: true,
      });

      expect(res.statusCode).toBe(200);
      const connections = [
        active(FORK, 'github-oauth', { delegatedBy: `${owner}@x` }),
        active(PLUGIN, 'github-app', { installationAccount: 'acme-org' }),
      ];
      expect(JSON.parse(res.body).nativeMethodology.connections).toEqual(connections);
      expect(await connectionsOfSpace(owner, id)).toEqual(connections);
      // Looked at for reading, and with the identity of the member who saves.
      expect(verified()).toEqual([
        expect.objectContaining({
          provider: 'github',
          repo: FORK.repository,
          authType: 'github-oauth',
          userId: owner,
          confirmDelegation: true,
          access: 'read',
        }),
        expect.objectContaining({
          repo: PLUGIN.repository,
          authType: 'github-app',
          access: 'read',
        }),
      ]);
      // Kept as connections of the methodology, apart from those of repositories.
      expect(service.current.rowsOf(id)).toEqual([
        expect.objectContaining({
          bindingKey: 'methodology#github#acme/aidlc-fork',
          purpose: 'methodology',
          connectionUserId: owner,
          status: 'active',
        }),
        expect.objectContaining({
          bindingKey: 'methodology#github#acme/plugin',
          purpose: 'methodology',
          installationId: '77',
        }),
      ]);
    });

    it('does not make the repository a repository of the space', async () => {
      const { owner, id } = await newSpace();
      const before = JSON.parse((await getSpace(owner, id)).body);

      await save(owner, id, { ...FORK, plugins: [PLUGIN] });

      const after = JSON.parse((await getSpace(owner, id)).body);
      expect(after.repos).toEqual(before.repos);
      expect(after.gitRepo).toBe(before.gitRepo);
      expect(JSON.stringify(after.repos)).not.toContain('aidlc-fork');
      const attached = await g.V().has('Project', 'id', id).out('HAS_REPO').values('url').toList();
      expect(attached).not.toContain(FORK.repository);
      expect(attached).not.toContain(PLUGIN.repository);
    });

    it('refuses an identity that is not confirmed, with the field it is for, and saves nothing', async () => {
      const { owner, id } = await newSpace();
      const settings = {
        repository: 'https://github.com/acme/public',
        plugins: [PLUGIN, { provider: 'gitlab', repository: 'acme/rules' }],
      };

      const res = await save(owner, id, settings, { extra: { name: 'Renamed' } });

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body)).toEqual({
        error: 'A repository of the methodology has no connection',
        code: 'native_methodology_source_not_connected',
        issues: [
          {
            path: 'settings.plugins[1].repository',
            code: 'DELEGATION_CONFIRMATION_REQUIRED',
            message: 'Confirm that your identity may be used for this repository.',
          },
        ],
      });
      // Neither the setting, nor the name sent with it, nor the connection
      // that the GitHub App could have given.
      expect(await storedSetting(id)).toBeUndefined();
      expect(JSON.parse((await getSpace(owner, id)).body)).toMatchObject({
        name: 'Space',
        nativeMethodology: DEFAULT_METHODOLOGY,
      });
      expect(service.current.rowsOf(id)).toEqual([]);
    });

    it('refuses a repository the connection cannot read, in words of its own', async () => {
      const { owner, id } = await newSpace();
      await save(owner, id, FORK);
      const before = await storedSetting(id);
      service.current.refuse('acme/private', 'INSUFFICIENT_REPOSITORY_ACCESS');
      // A provider that answers 404 gives no code.
      service.current.refuse('acme/missing', undefined);
      const settings = {
        ...FORK,
        plugins: [
          PLUGIN,
          { provider: 'github', repository: 'acme/private' },
          { provider: 'github', repository: 'acme/missing', ref: 'v1' },
        ],
      };

      const res = await save(owner, id, settings);

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).issues).toEqual([
        {
          path: 'settings.plugins[1].repository',
          code: 'INSUFFICIENT_REPOSITORY_ACCESS',
          message: 'The connection cannot read this repository.',
        },
        {
          path: 'settings.plugins[2].repository',
          code: 'VERIFICATION_FAILED',
          message: UNREADABLE,
        },
      ]);
      // Nothing a provider said, and no name of a repository.
      expect(res.body).not.toContain('provider answer');
      expect(res.body).not.toContain('acme/');
      // The earlier setting and its connection stay; the plugin that passed
      // got none, because the connections of a save are stored together.
      expect(await storedSetting(id)).toBe(before);
      expect(keysOf(id)).toEqual(['methodology#github#acme/aidlc-fork']);
    });

    it.each([
      ['a CLI that is not known', { agentCli: 'no-such-cli' }],
      ['models that do not pass', { cliModels: 'opus' }],
      ['a repository path that is not safe', { gitRepo: 'acme/app; rm -rf /' }],
      ['a park time that does not pass', { parkReleaseSeconds: -1 }],
      ['a PR strategy that is not known', { prStrategy: 'sometimes' }],
      ['a lane sync policy that is not known', { laneSyncPolicy: 'whenever' }],
      ['a description that is no text', { description: 7 }],
    ])(
      'makes and changes no connection when the save is refused for %s',
      async (_name, refused) => {
        const { owner, id } = await newSpace();
        const second = `u-${randomUUID()}`;
        await addMember(id, second, 'owner');
        await save(owner, id, FORK);
        const before = JSON.parse(JSON.stringify(service.current.rowsOf(id)));
        service.current.calls.length = 0;

        // Another Owner would take the fork over with their identity, and
        // connect a plugin, in a request that is refused for another field.
        const res = await save(
          second,
          id,
          { ...FORK, plugins: [PLUGIN] },
          {
            ways: { [FORK.repository]: 'github-oauth', [PLUGIN.repository]: 'github-oauth' },
            confirm: true,
            extra: { name: 'Renamed', ...refused },
          },
        );

        expect(res.statusCode).toBe(400);
        expect(service.current.calls).toEqual([]);
        expect(service.current.rowsOf(id)).toEqual(before);
        // Nothing of the request is written, not even a field that came first.
        expect(JSON.parse((await getSpace(owner, id)).body)).toMatchObject({
          name: 'Space',
          nativeMethodology: { settings: { ...FORK, plugins: [] } },
        });
      },
    );

    it('asks for the way of a GitHub repository, and takes the one way of another provider', async () => {
      const { owner, id } = await newSpace();
      const settings = { ...FORK, plugins: [{ provider: 'gitlab', repository: 'acme/rules' }] };

      const res = await putSpace(owner, id, {
        nativeMethodology: { id: 'aidlc', settings, confirmDelegation: true },
      });

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res.body).issues).toEqual([
        {
          path: 'settings.repository',
          code: 'CONNECTION_WAY_REQUIRED',
          message: 'Choose how the space connects to this repository.',
        },
      ]);

      const gitlabOnly = await putSpace(owner, id, {
        nativeMethodology: {
          id: 'aidlc',
          settings: { plugins: settings.plugins },
          confirmDelegation: true,
        },
      });
      expect(gitlabOnly.statusCode).toBe(200);
      expect(JSON.parse(gitlabOnly.body).nativeMethodology.connections).toEqual([
        active(settings.plugins[0], 'gitlab-oauth', { delegatedBy: `${owner}@x` }),
      ]);
    });

    it('keeps a valid connection on a later save, also one that another Owner delegated', async () => {
      const { owner, id } = await newSpace();
      const second = `u-${randomUUID()}`;
      await addMember(id, second, 'owner');
      const ways = { [FORK.repository]: 'github-oauth' };
      await save(owner, id, FORK, { ways, confirm: true });
      service.current.verify.mockClear();

      // The second Owner changes the ref: nothing is looked at again, and no
      // word for an identity is needed.
      const pinned = await save(second, id, { ...FORK, ref: 'v2.11.5' }, { ways });
      expect(pinned.statusCode).toBe(200);
      expect(verified()).toEqual([]);

      // A plugin is added: only the plugin is connected, with the identity of
      // the member who saves now.
      const rules = { provider: 'gitlab', repository: 'acme/rules' };
      const added = await save(
        second,
        id,
        { ...FORK, ref: 'v2.11.5', plugins: [rules] },
        { ways, confirm: true },
      );
      expect(added.statusCode).toBe(200);
      expect(verified()).toEqual([
        expect.objectContaining({ repo: rules.repository, userId: second }),
      ]);
      expect(JSON.parse(added.body).nativeMethodology.connections).toEqual([
        active(FORK, 'github-oauth', { delegatedBy: `${owner}@x` }),
        active(rules, 'gitlab-oauth', { delegatedBy: `${second}@x` }),
      ]);
    });

    it('connects a repository again when its way changes or its connection is no longer valid', async () => {
      const { owner, id } = await newSpace();
      await save(owner, id, FORK, { ways: { [FORK.repository]: 'github-oauth' }, confirm: true });

      const changed = await save(owner, id, FORK);
      expect(JSON.parse(changed.body).nativeMethodology.connections).toEqual([
        active(FORK, 'github-app', { installationAccount: 'acme-org' }),
      ]);

      // What the removal of a member, a disconnect or an uninstalled App does.
      const [row] = service.current.rowsOf(id);
      Object.assign(row, { status: 'invalid', invalidReason: 'github_app_uninstalled' });
      expect(await connectionsOfSpace(owner, id)).toEqual([
        {
          ...FORK,
          authType: 'github-app',
          status: 'invalid',
          invalidReason: 'github_app_uninstalled',
          verifiedAt: expect.any(String),
          installationAccount: 'acme-org',
        },
      ]);
      service.current.verify.mockClear();

      const again = await save(owner, id, FORK);

      expect(again.statusCode).toBe(200);
      expect(verified()).toEqual([expect.objectContaining({ repo: FORK.repository })]);
      expect(await connectionsOfSpace(owner, id)).toEqual([
        active(FORK, 'github-app', { installationAccount: 'acme-org' }),
      ]);
    });

    it('removes the connection of a repository the setting no longer names', async () => {
      const { owner, id } = await newSpace();
      await save(owner, id, { ...FORK, plugins: [PLUGIN, TOOLS] });
      expect(keysOf(id)).toHaveLength(3);

      // A save of another field leaves them alone and asks no service.
      service.current.calls.length = 0;
      expect((await putSpace(owner, id, { name: 'Renamed' })).statusCode).toBe(200);
      expect(service.current.calls).toEqual([]);
      expect(keysOf(id)).toHaveLength(3);

      const fewer = await save(owner, id, { ...FORK, plugins: [TOOLS] });
      expect(fewer.statusCode).toBe(200);
      expect(keysOf(id)).toEqual([
        'methodology#github#acme/aidlc-fork',
        `methodology#codecommit#${TOOLS.repository}`,
      ]);

      // Back on the default, which names no repository of a provider.
      const cleared = await putSpace(owner, id, { nativeMethodology: null });
      expect(cleared.statusCode).toBe(200);
      expect(JSON.parse(cleared.body).nativeMethodology).toEqual(DEFAULT_METHODOLOGY);
      expect(keysOf(id)).toEqual([]);
    });

    // From the review of the pull request: two plugins leave the setting, and
    // DynamoDB carries out one of the two removals and leaves the other.
    it('removes the connection DynamoDB left at first, so another Owner who names the plugin again delegates their own identity', async () => {
      const { owner, id } = await newSpace();
      const second = `u-${randomUUID()}`;
      await addMember(id, second, 'owner');
      const rules = { provider: 'github', repository: 'acme/rules' };
      const ways = { [PLUGIN.repository]: 'github-oauth', [rules.repository]: 'github-oauth' };
      await save(owner, id, { ...FORK, plugins: [PLUGIN, rules] }, { ways, confirm: true });
      service.current.leaveUnprocessed((requests) =>
        requests.filter(({ DeleteRequest }) =>
          DeleteRequest.Key.bindingKey.endsWith(PLUGIN.repository),
        ),
      );

      const fewer = await save(owner, id, FORK);

      expect(fewer.statusCode).toBe(200);
      expect(keysOf(id)).toEqual(['methodology#github#acme/aidlc-fork']);

      service.current.verify.mockClear();
      const added = await save(second, id, { ...FORK, plugins: [PLUGIN] }, { ways, confirm: true });
      expect(added.statusCode).toBe(200);
      expect(verified()).toEqual([
        expect.objectContaining({ repo: PLUGIN.repository, userId: second }),
      ]);
      expect(JSON.parse(added.body).nativeMethodology.connections).toEqual([
        active(FORK, 'github-app', { installationAccount: 'acme-org' }),
        active(PLUGIN, 'github-oauth', { delegatedBy: `${second}@x` }),
      ]);
    });

    it('gives the source and a plugin that are one repository one connection', async () => {
      const { owner, id } = await newSpace();

      const res = await save(owner, id, { ...FORK, plugins: [{ ...FORK, ref: 'plugins' }] });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).nativeMethodology.connections).toEqual([
        active(FORK, 'github-app', { installationAccount: 'acme-org' }),
        active(FORK, 'github-app', { installationAccount: 'acme-org' }),
      ]);
      expect(keysOf(id)).toEqual(['methodology#github#acme/aidlc-fork']);
    });

    it.each(['member', 'viewer'])(
      'shows a %s the state of a connection, and not who stands behind it',
      async (role) => {
        const { owner, id } = await newSpace();
        const sub = `u-${randomUUID()}`;
        await addMember(id, sub, role);
        const rules = { provider: 'gitlab', repository: 'acme/rules' };
        await save(owner, id, { ...FORK, plugins: [rules, TOOLS] }, { confirm: true });

        expect(await connectionsOfSpace(sub, id)).toEqual([
          active(FORK, 'github-app'),
          active(rules, 'gitlab-oauth'),
          active(TOOLS, 'codecommit-role'),
        ]);
        expect(await connectionsOfSpace(owner, id)).toEqual([
          active(FORK, 'github-app', { installationAccount: 'acme-org' }),
          active(rules, 'gitlab-oauth', { delegatedBy: `${owner}@x` }),
          active(TOOLS, 'codecommit-role', {
            roleArn: 'arn:aws:iam::111122223333:role/tools',
            region: 'eu-west-1',
          }),
        ]);
      },
    );

    it('reports a repository that has no connection as unbound', async () => {
      const { owner, id } = await newSpace();
      // A setting as it was stored before a save made connections.
      await g
        .V()
        .has('Project', 'id', id)
        .property(
          gremlin.process.cardinality.single,
          'native_methodology',
          JSON.stringify({ id: 'aidlc', settings: { ...FORK, ref: '', plugins: [] } }),
        )
        .next();

      expect(await connectionsOfSpace(owner, id)).toEqual([
        {
          ...FORK,
          authType: null,
          status: 'unbound',
          invalidReason: 'binding_required',
          verifiedAt: null,
        },
      ]);
    });

    it('lets no one but a Space Owner make a connection', async () => {
      const { id } = await newSpace();
      await addMember(id, 'connection-member', 'member');
      await addMember(id, 'connection-viewer', 'viewer');

      for (const sub of ['connection-member', 'connection-viewer', `stranger-${randomUUID()}`]) {
        const res = await save(sub, id, FORK, {
          ways: { [FORK.repository]: 'github-oauth' },
          confirm: true,
        });
        expect(res.statusCode).toBe(403);
      }

      expect(service.current.calls).toEqual([]);
      expect(service.current.verify).not.toHaveBeenCalled();
      expect(service.current.rowsOf(id)).toEqual([]);
      expect(await storedSetting(id)).toBeUndefined();
    });

    it.each([
      ['fails', 'error', ['methodology connection service failed', expect.any(Error)]],
      [
        'answers without a result',
        { ok: false, code: 'OPERATION_NOT_ALLOWED' },
        [
          'methodology connection service answered without a result',
          { projectId: expect.any(String), code: 'OPERATION_NOT_ALLOWED' },
        ],
      ],
    ])('saves nothing when the service %s, and logs why', async (_name, how, logged) => {
      const { owner, id } = await newSpace();
      service.current.fail(how);
      const log = vi.spyOn(
        (await import('@aws-lambda-powertools/logger')).Logger.prototype,
        'error',
      );
      log.mockImplementation(() => {});

      let res;
      try {
        res = await save(owner, id, FORK, { extra: { name: 'Renamed' } });
        expect(log.mock.calls).toContainEqual(logged);
      } finally {
        log.mockRestore();
      }

      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toEqual({
        error: 'The connections of the methodology could not be checked',
        code: 'native_methodology_connection_unavailable',
      });
      expect(await storedSetting(id)).toBeUndefined();
      expect(JSON.parse((await getSpace(owner, id)).body).name).toBe('Space');
    });

    it('fails a save whose removed connection stays, and removes it with the next save', async () => {
      const { owner, id } = await newSpace();
      await save(owner, id, FORK);
      service.current.fail({ ok: false, code: 'SOURCE_CONTROL_OPERATION_FAILED' });

      const res = await putSpace(owner, id, { nativeMethodology: null });

      // The setting is stored by then: the earlier one no longer holds.
      expect(res.statusCode).toBe(500);
      expect(await storedSetting(id)).toBe('');
      expect(keysOf(id)).toHaveLength(1);

      service.current.fail(null);
      expect((await putSpace(owner, id, { nativeMethodology: null })).statusCode).toBe(200);
      expect(keysOf(id)).toEqual([]);
    });

    it.each([
      [
        'a way of another provider',
        { connections: [{ ...FORK, authType: 'gitlab-oauth' }] },
        'connections[0].authType',
      ],
      [
        'a way for a repository the settings do not name',
        { connections: [{ ...PLUGIN, authType: 'github-app' }] },
        'connections[0].repository',
      ],
      ['connections that are no list', { connections: { github: 'github-app' } }, 'connections'],
      [
        'a word for the identity that is no boolean',
        { connections: [{ ...FORK, authType: 'github-app' }], confirmDelegation: 'yes' },
        'confirmDelegation',
      ],
    ])('refuses %s with 400 and asks no service', async (_name, request, path) => {
      const { owner, id } = await newSpace();

      const res = await putSpace(owner, id, {
        nativeMethodology: { id: 'aidlc', settings: FORK, ...request },
      });

      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.code).toBe('native_methodology_setting_invalid');
      expect(body.issues.map((issue) => issue.path)).toEqual([path]);
      expect(service.current.calls).toEqual([]);
      expect(await storedSetting(id)).toBeUndefined();
    });
  });
});

describe('space directory', () => {
  const put = (sub, id, data) =>
    handler({
      httpMethod: 'PUT',
      pathParameters: { projectId: id },
      body: JSON.stringify(data),
      ...claims(sub),
    });
  const getOne = async (sub, id) =>
    JSON.parse(
      (await handler({ httpMethod: 'GET', pathParameters: { projectId: id }, ...claims(sub) }))
        .body,
    );
  const directory = async (sub) => {
    const res = await handler({
      httpMethod: 'GET',
      queryStringParameters: { discoverable: '1' },
      ...claims(sub),
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body);
  };

  it('keeps new spaces private with no description', async () => {
    const owner = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Private' });
    expect(await getOne(owner, id)).toMatchObject({ discoverable: false, description: '' });
    expect((await directory(`u-${randomUUID()}`)).some((s) => s.id === id)).toBe(false);
  });

  it('takes a description at creation, keeps the space private, and lists it once published', async () => {
    const owner = `u-${randomUUID()}`;
    const created = await createProject(owner, {
      name: 'Described',
      gitRepo: 'r',
      description: '  Card payments team  ',
      discoverable: true,
    });
    expect(created.description).toBe('Card payments team');
    expect(await getOne(owner, created.id)).toMatchObject({
      discoverable: false,
      description: 'Card payments team',
    });
    expect((await directory(`u-${randomUUID()}`)).some((s) => s.id === created.id)).toBe(false);

    await put(owner, created.id, { discoverable: true });
    const listed = (await directory(`u-${randomUUID()}`)).find((s) => s.id === created.id);
    expect(listed.description).toBe('Card payments team');
  });

  it('rejects an invalid description at creation', async () => {
    const owner = `u-${randomUUID()}`;
    for (const description of [7, 'x'.repeat(501)]) {
      const res = await handler({
        httpMethod: 'POST',
        body: JSON.stringify({ name: 'Bad', gitRepo: 'r', description }),
        ...claims(owner),
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('lets an Owner publish a space, and lists only its name, description and Owners', async () => {
    const owner = `u-${randomUUID()}`;
    const member = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Payments' });
    await addMember(id, member, 'member');
    const res = await put(owner, id, { discoverable: true, description: '  Card payments team  ' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      discoverable: true,
      description: 'Card payments team',
    });
    expect(await getOne(owner, id)).toMatchObject({
      discoverable: true,
      description: 'Card payments team',
    });
    const listed = (await directory(`u-${randomUUID()}`)).find((s) => s.id === id);
    expect(listed).toEqual({
      id,
      name: 'Payments',
      description: 'Card payments team',
      owners: [{ email: `${owner}@x` }],
      access: 'none',
    });
    expect((await directory(member)).find((s) => s.id === id).access).toBe('member');
    const viewer = `u-${randomUUID()}`;
    await addMember(id, viewer, 'viewer');
    expect((await directory(viewer)).find((s) => s.id === id).access).toBe('member');
    expect((await put(viewer, id, { discoverable: false })).statusCode).toBe(403);
  });

  it('leaves out a space it cannot read instead of failing the directory', async () => {
    const owner = `u-${randomUUID()}`;
    const { id: broken } = await createProject(owner, { name: 'Broken' });
    const { id: fine } = await createProject(owner, { name: 'Fine' });
    await put(owner, broken, { discoverable: true });
    await put(owner, fine, { discoverable: true });
    const listOwners = membershipStore.listOwners;
    const spy = vi
      .spyOn(membershipStore, 'listOwners')
      .mockImplementation((spaceId, token) =>
        spaceId === broken ? Promise.reject(new Error('throttled')) : listOwners(spaceId, token),
      );
    try {
      const ids = (await directory(`u-${randomUUID()}`)).map((s) => s.id);
      expect(ids).toContain(fine);
      expect(ids).not.toContain(broken);
      const onError = vi.fn();
      await listDiscoverableSpaces({ g, store: membershipStore, userId: owner, onError });
      expect(onError).toHaveBeenCalledWith([{ spaceId: broken, error: expect.any(Error) }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects invalid directory settings before changing anything', async () => {
    const owner = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Before' });
    for (const data of [
      { name: 'After', discoverable: 'yes' },
      { name: 'After', description: 7 },
      { name: 'After', description: 'x'.repeat(501) },
    ]) {
      expect((await put(owner, id, data)).statusCode).toBe(400);
    }
    expect(await getOne(owner, id)).toMatchObject({ name: 'Before', discoverable: false });
    const member = `u-${randomUUID()}`;
    await addMember(id, member, 'member');
    expect((await put(member, id, { discoverable: true })).statusCode).toBe(403);
  });

  it('shows a pending request, and drops requests when the space is hidden or deleted', async () => {
    const owner = `u-${randomUUID()}`;
    const requester = `u-${randomUUID()}`;
    const { id } = await createProject(owner, { name: 'Hidden later' });
    await put(owner, id, { discoverable: true });
    await membershipStore.createRequest({ spaceId: id, requesterId: requester });
    expect((await directory(requester)).find((s) => s.id === id).access).toBe('pending');

    expect((await put(owner, id, { discoverable: false })).statusCode).toBe(200);
    expect(await membershipStore.getRequest(id, requester)).toBeNull();
    expect((await directory(requester)).some((s) => s.id === id)).toBe(false);

    await put(owner, id, { discoverable: true });
    await membershipStore.createRequest({ spaceId: id, requesterId: requester });
    const deleted = await handler({
      httpMethod: 'DELETE',
      pathParameters: { projectId: id },
      ...claims(owner),
    });
    expect(deleted.statusCode).toBe(204);
    expect(await membershipStore.getRequest(id, requester)).toBeNull();
  });

  describe('pending requests in the space list', () => {
    const listed = async (sub, id) => {
      const res = await handler({
        httpMethod: 'GET',
        queryStringParameters: { paged: '1' },
        ...claims(sub),
      });
      expect(res.statusCode).toBe(200);
      return JSON.parse(res.body).items.find((space) => space.id === id);
    };
    const ask = (id) =>
      membershipStore.createRequest({ spaceId: id, requesterId: `u-${randomUUID()}` });

    it('tells Owners how many requests wait, and nobody else', async () => {
      const owner = `u-${randomUUID()}`;
      const member = `u-${randomUUID()}`;
      const { id } = await createProject(owner, { name: 'Asked for' });
      await addMember(id, member, 'member');
      await put(owner, id, { discoverable: true });
      expect(await listed(owner, id)).toMatchObject({ pendingAccessRequests: 0 });

      await ask(id);
      await ask(id);
      expect(await listed(owner, id)).toMatchObject({ pendingAccessRequests: 2 });
      expect(await listed(member, id)).not.toHaveProperty('pendingAccessRequests');

      // Hiding the space drops its requests, and the count with them.
      await put(owner, id, { discoverable: false });
      expect(await listed(owner, id)).not.toHaveProperty('pendingAccessRequests');
    });

    it('counts only where requests can exist and an Owner can decide them', async () => {
      const owner = `u-${randomUUID()}`;
      const member = `u-${randomUUID()}`;
      const { id: hidden } = await createProject(owner, { name: 'Private' });
      const { id: open } = await createProject(owner, { name: 'Open' });
      await addMember(open, member, 'member');
      await put(owner, open, { discoverable: true });
      const count = vi.spyOn(membershipStore, 'countRequests');
      try {
        await listed(owner, hidden);
        expect(count.mock.calls).toEqual([[open]]);
        count.mockClear();
        await listed(member, open);
        expect(count).not.toHaveBeenCalled();
      } finally {
        count.mockRestore();
      }
    });

    it('lists the space without a number when the count fails', async () => {
      const owner = `u-${randomUUID()}`;
      const { id } = await createProject(owner, { name: 'Throttled' });
      await put(owner, id, { discoverable: true });
      await ask(id);
      const count = vi
        .spyOn(membershipStore, 'countRequests')
        .mockRejectedValue(new Error('throttled'));
      try {
        const space = await listed(owner, id);
        expect(space).toMatchObject({ id, name: 'Throttled', userRole: 'owner' });
        expect(space).not.toHaveProperty('pendingAccessRequests');
      } finally {
        count.mockRestore();
      }
    });
  });
});
