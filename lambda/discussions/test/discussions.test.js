import { seedMembership } from '../../../test/seed-membership.js';
import { beforeAll, beforeEach, afterAll, afterEach, describe, it, expect, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SSMClient, GetParametersCommand } from '@aws-sdk/client-ssm';
import { S3Client, PutObjectTaggingCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import shared from '../../shared/realtime-token.js';
import { verifyAgentCredentialGrant } from '../../shared/agent-credential-grants.js';

const { verifyRealtimeToken } = shared;

const NOW = new Date('2026-01-01T00:00:00.000Z');
const SECRET = 'test-doc-secret';
const LOCKS_TABLE = 'discussion-locks-test';
const CONNECTIONS_TABLE = 'connections-test';
const READ_STATE_TABLE = 'discussion-read-state-test';
const PROCESS_TABLE = 'v2-process-test';

// File-level partition: every test in this file shares it.
const PARTITION = `t-${randomUUID()}`;

const ddbMock = mockClient(DynamoDBDocumentClient);
const apiMock = mockClient(ApiGatewayManagementApiClient);
const agentcoreMock = mockClient(BedrockAgentCoreClient);
const lambdaMock = mockClient(LambdaClient);
const ssmMock = mockClient(SSMClient);
const s3Mock = mockClient(S3Client);
let credentialMetadataHandler = null;

// ─── In-memory DynamoDB conditional-write fake for the locks table ───
//
// The guard protocol is all conditional writes. This fake
// implements exactly the condition expressions the handler uses, against an
// in-memory Map, so the concurrency state machine is testable without a
// DynamoDB container. Connections-table queries are mocked separately.
const lockStore = new Map();
const readStateStore = new Map();
const processStore = new Map();
let connectionItems = [];

const condFail = () => {
  const e = new Error('The conditional request failed');
  e.name = 'ConditionalCheckFailedException';
  return e;
};

const installDdbFake = () => {
  ddbMock.on(PutCommand).callsFake(async (input) => {
    if (input.TableName === READ_STATE_TABLE) {
      readStateStore.set(`${input.Item.userId}|${input.Item.discussionId}`, { ...input.Item });
      return {};
    }
    if (input.TableName !== LOCKS_TABLE) return {};
    const item = input.Item;
    const existing = lockStore.get(item.lockId);
    const cond = input.ConditionExpression || '';
    if (cond && existing) {
      const now = input.ExpressionAttributeValues?.[':now'];
      let ok = false;
      if (cond.includes('guardState = :pending')) {
        ok = existing.guardState === 'pending' && existing.expiresAt < now;
      } else if (cond.includes('expiresAt < :now')) {
        ok = existing.expiresAt < now;
      }
      if (!ok) throw condFail();
    }
    lockStore.set(item.lockId, { ...item });
    return {};
  });
  ddbMock.on(GetCommand).callsFake(async (input) => {
    if (input.TableName === PROCESS_TABLE) {
      const item = processStore.get(`${input.Key.pk}/${input.Key.sk}`);
      return item ? { Item: { ...item } } : {};
    }
    if (input.TableName !== LOCKS_TABLE) return {};
    const item = lockStore.get(input.Key.lockId);
    return item ? { Item: { ...item } } : {};
  });
  ddbMock.on(UpdateCommand).callsFake(async (input) => {
    if (input.TableName !== LOCKS_TABLE) return {};
    const item = lockStore.get(input.Key.lockId);
    if (input.ConditionExpression?.includes('ownerToken = :token')) {
      if (!item || item.ownerToken !== input.ExpressionAttributeValues[':token']) {
        throw condFail();
      }
    }
    item.guardState = input.ExpressionAttributeValues[':complete'];
    item.expiresAt = input.ExpressionAttributeValues[':exp'];
    return {};
  });
  ddbMock.on(DeleteCommand).callsFake(async (input) => {
    if (input.TableName === LOCKS_TABLE) lockStore.delete(input.Key.lockId);
    return {};
  });
  ddbMock.on(QueryCommand).callsFake(async (input) => {
    if (input.TableName === CONNECTIONS_TABLE) {
      if (input.IndexName === 'UserIdIndex') {
        const uid = input.ExpressionAttributeValues[':uid'];
        return { Items: connectionItems.filter((c) => c.userId === uid) };
      }
      return { Items: connectionItems };
    }
    if (input.TableName === READ_STATE_TABLE) {
      const uid = input.ExpressionAttributeValues[':uid'];
      const sid = input.ExpressionAttributeValues[':sid'];
      return {
        Items: [...readStateStore.values()].filter((r) => r.userId === uid && r.sprintId === sid),
      };
    }
    return { Items: [] };
  });
};

let handler;
let close;
let __setGatewayGrantIssuer;
let conn;
let g;

beforeAll(async () => {
  vi.stubEnv('GREMLIN_PARTITION', PARTITION);
  vi.stubEnv('AWS_PROFILE', undefined);
  ({ handler, close } = await import('../index.js'));
  ({ __setGatewayGrantIssuer } = await import('../handlers.js'));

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
  vi.unstubAllEnvs();
  await close?.();
  await conn?.close();
});

beforeEach(async () => {
  await g.V().drop().next();
  ddbMock.reset();
  apiMock.reset();
  agentcoreMock.reset();
  lambdaMock.reset();
  ssmMock.reset();
  s3Mock.reset();
  lockStore.clear();
  readStateStore.clear();
  processStore.clear();
  connectionItems = [];
  installDdbFake();
  apiMock.on(PostToConnectionCommand).resolves({});
  vi.stubEnv('REALTIME_DOC_SECRET', SECRET);
  vi.stubEnv('LOCKS_TABLE', LOCKS_TABLE);
  vi.stubEnv('READ_STATE_TABLE', READ_STATE_TABLE);
  vi.stubEnv('V2_PROCESS_TABLE', PROCESS_TABLE);
  vi.stubEnv('AGENTCORE_RUNTIME_ARN', 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/test');
  vi.stubEnv('AGENT_SETTINGS_SSM_PREFIX', '/app/dev');
  vi.stubEnv('AGENT_CREDENTIAL_METADATA_FUNCTION', 'credential-metadata-test');
  vi.stubEnv('AGENT_CREDENTIAL_GRANT_SECRET', 'g'.repeat(48));
  credentialMetadataHandler = null;
  lambdaMock.on(InvokeCommand).callsFake((input) => {
    const request = JSON.parse(Buffer.from(input.Payload).toString());
    const response = credentialMetadataHandler?.(request) ?? {
      ok: true,
      bindings: {
        bedrock: { provider: 'bedrock', source: 'platform' },
        kiro: { provider: 'kiro', source: 'platform' },
      },
    };
    return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(response)) };
  });
  // Pin Date so timestamps/expiries are assertable. Don't fake setTimeout —
  // the guard-poll loops and gremlin's WebSocket driver need real timers.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const nowSec = () => Math.floor(NOW.getTime() / 1000);

const MEMBER_SUB = 'member-user';
const ADMIN_SUB = 'admin-user';
const OUTSIDER_SUB = 'outsider-user';

// ─── Seed helpers ───

const seedProject = async ({ projectId, sprintId, members = [] }) => {
  await g.addV('Project').property('id', projectId).next();
  if (sprintId) {
    await g
      .V()
      .has('Project', 'id', projectId)
      .as('p')
      .addV('Sprint')
      .property('id', sprintId)
      .as('s')
      .addE('HAS_SPRINT')
      .from_('p')
      .to('s')
      .next();
  }
  for (const { sub, role } of members) {
    await g.addV('User').property('id', sub).property('email', `${sub}@example.com`).next();

    await seedMembership(projectId, sub, role);
  }
};

const seedDefaultProject = async () => {
  const projectId = randomUUID();
  const sprintId = randomUUID();
  await seedProject({
    projectId,
    sprintId,
    members: [
      { sub: MEMBER_SUB, role: 'member' },
      { sub: ADMIN_SUB, role: 'admin' },
    ],
  });
  return { projectId, sprintId };
};

const seedQuestion = async (sprintId, questionId, title = 'Which database?') =>
  g
    .V()
    .has('Sprint', 'id', sprintId)
    .as('s')
    .addV('Question')
    .property('id', questionId)
    .property('title', title)
    .property('sprint_id', sprintId)
    .as('q')
    .addE('CONTAINS')
    .from_('s')
    .to('q')
    .next();

const seedDiscussion = async (sprintId, discussionId, { entityType = 'sprint', createdAt } = {}) =>
  g
    .V()
    .has('Sprint', 'id', sprintId)
    .as('s')
    .addV('Discussion')
    .property('id', discussionId)
    .property('entity_type', entityType)
    .property('entity_id', sprintId)
    .property('entity_title', '')
    .property('sprint_id', sprintId)
    .property('status', 'open')
    .property('created_at', createdAt || NOW.toISOString())
    .property('created_by', MEMBER_SUB)
    .property('created_by_name', 'Member')
    .property('last_message_at', createdAt || NOW.toISOString())
    .as('d')
    .addE('HAS_DISCUSSION')
    .from_('s')
    .to('d')
    .select('s')
    .addE('DISCUSSES')
    .from_('d')
    .to('s')
    .next();

const seedMessage = async (
  discussionId,
  scopeId,
  { id, content, authorId = MEMBER_SUB, mentions = [], createdAt, updatedAt },
  scopeProperty = 'sprint_id',
) =>
  g
    .V()
    .has('Discussion', 'id', discussionId)
    .as('d')
    .addV('DiscussionMessage')
    .property('id', id)
    .property('content', content)
    .property('author_id', authorId)
    .property('author_name', 'Member')
    .property('author_type', 'user')
    .property('mentions', JSON.stringify(mentions))
    .property('created_at', createdAt)
    .property('updated_at', updatedAt || createdAt)
    .property('discussion_id', discussionId)
    .property(scopeProperty, scopeId)
    .as('m')
    .addE('HAS_MESSAGE')
    .from_('d')
    .to('m')
    .next();

const payloadHashOf = (content, mentions = []) =>
  createHash('sha256')
    .update(JSON.stringify({ content, mentions: [...new Set(mentions)].toSorted() }))
    .digest('hex');

// ─── Request helpers ───

const claimsFor = (sub) => ({ sub, email: `${sub}@example.com` });

const call = (method, resource, { pathParameters, body, sub = MEMBER_SUB, query } = {}) =>
  handler({
    httpMethod: method,
    resource,
    pathParameters,
    queryStringParameters: query,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(sub ? { requestContext: { authorizer: { claims: claimsFor(sub) } } } : {}),
  });

const listDiscussions = (sprintId, opts = {}) =>
  call('GET', '/api/sprints/{sprintId}/discussions', { pathParameters: { sprintId }, ...opts });

const createDiscussion = (sprintId, body, opts = {}) =>
  call('POST', '/api/sprints/{sprintId}/discussions', {
    pathParameters: { sprintId },
    body,
    ...opts,
  });

const listMessages = (sprintId, discussionId, query, opts = {}) =>
  call('GET', '/api/sprints/{sprintId}/discussions/{discussionId}/messages', {
    pathParameters: { sprintId, discussionId },
    query,
    ...opts,
  });

const postMessage = (sprintId, discussionId, body, opts = {}) =>
  call('POST', '/api/sprints/{sprintId}/discussions/{discussionId}/messages', {
    pathParameters: { sprintId, discussionId },
    body,
    ...opts,
  });

const postToken = ({ sprintId, projectId, sub = MEMBER_SUB }) =>
  call(
    'POST',
    sprintId
      ? '/api/sprints/{sprintId}/realtime-token'
      : '/api/projects/{projectId}/realtime-token',
    { pathParameters: sprintId ? { sprintId } : { projectId }, sub },
  );

const json = (res) => JSON.parse(res.body);

// =============================================================================
// Realtime token issuance
// =============================================================================

describe('OPTIONS', () => {
  it('short-circuits with 200', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' });
    expect(res.statusCode).toBe(200);
  });
});

describe('POST /sprints/{sprintId}/realtime-token', () => {
  it('issues a sprint+project scoped token for a project member', async () => {
    const { projectId, sprintId } = await seedDefaultProject();

    const res = await postToken({ sprintId });
    expect(res.statusCode).toBe(200);

    const body = json(res);
    expect(body.scopes).toEqual([`sprint:${sprintId}`, `project:${projectId}`]);
    expect(body.exp).toBe(nowSec() + 600);

    const verified = verifyRealtimeToken(body.token, SECRET, { now: NOW.getTime() });
    expect(verified.ok).toBe(true);
    expect(verified.payload.sub).toBe(MEMBER_SUB);
  });

  it('returns 403 for a signed-in non-member (token issuance is membership-gated)', async () => {
    const { sprintId } = await seedDefaultProject();
    expect((await postToken({ sprintId, sub: OUTSIDER_SUB })).statusCode).toBe(403);
  });

  it('returns 404 for an unknown sprint', async () => {
    expect((await postToken({ sprintId: randomUUID() })).statusCode).toBe(404);
  });

  it('returns 401 without authenticated claims', async () => {
    const res = await handler({
      httpMethod: 'POST',
      resource: '/api/sprints/{sprintId}/realtime-token',
      pathParameters: { sprintId: randomUUID() },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /projects/{projectId}/realtime-token', () => {
  it('issues a project-scoped token for a member', async () => {
    const { projectId } = await seedDefaultProject();

    const res = await postToken({ projectId });
    expect(res.statusCode).toBe(200);
    expect(json(res).scopes).toEqual([`project:${projectId}`]);
  });

  it('returns 403 for a non-member or unknown project', async () => {
    const { projectId } = await seedDefaultProject();
    expect((await postToken({ projectId, sub: OUTSIDER_SUB })).statusCode).toBe(403);
    expect((await postToken({ projectId: randomUUID() })).statusCode).toBe(403);
  });
});

// =============================================================================
// POST /discussions — atomic get-or-create (DynamoDB creation guard)
// =============================================================================

describe('POST /sprints/{sprintId}/discussions', () => {
  it('creates a sprint-anchored thread with DISCUSSES + HAS_DISCUSSION edges and a TimelineEvent', async () => {
    const { sprintId } = await seedDefaultProject();

    const res = await createDiscussion(sprintId, { entityType: 'sprint' });
    expect(res.statusCode).toBe(200);
    const d = json(res);
    expect(d.id).toMatch(/^disc-/);
    expect(d.entityType).toBe('sprint');
    expect(d.entityId).toBe(sprintId);
    expect(d.status).toBe('open');
    expect(d.createdBy).toBe(MEMBER_SUB);
    expect(d.messageCount).toBe(0);

    const edges = await g.V().has('Discussion', 'id', d.id).bothE().label().toList();
    expect(edges.toSorted()).toEqual(['DISCUSSES', 'HAS_DISCUSSION']);

    const events = await g
      .V()
      .has('TimelineEvent', 'type', 'discussion_started')
      .values('sprint_id')
      .toList();
    expect(events).toEqual([sprintId]);
  });

  it('creates a question-anchored thread with the anchor title denormalized', async () => {
    const { sprintId } = await seedDefaultProject();
    const questionId = randomUUID();
    await seedQuestion(sprintId, questionId, 'Which database?');

    const res = await createDiscussion(sprintId, { entityType: 'question', entityId: questionId });
    expect(res.statusCode).toBe(200);
    const d = json(res);
    expect(d.entityType).toBe('question');
    expect(d.entityId).toBe(questionId);
    expect(d.entityTitle).toBe('Which database?');
  });

  it('is get-or-create: a second call returns the SAME thread (fast path, no lock)', async () => {
    const { sprintId } = await seedDefaultProject();

    const first = json(await createDiscussion(sprintId, { entityType: 'sprint' }));
    const second = json(await createDiscussion(sprintId, { entityType: 'sprint' }));
    expect(second.id).toBe(first.id);

    const count = await g.V().hasLabel('Discussion').count().next();
    expect(Number(count.value)).toBe(1);
  });

  it('distinguishes sprint and inception threads on the same anchor vertex', async () => {
    const { sprintId } = await seedDefaultProject();

    const sprint = json(await createDiscussion(sprintId, { entityType: 'sprint' }));
    const inception = json(await createDiscussion(sprintId, { entityType: 'inception' }));
    expect(inception.id).not.toBe(sprint.id);
    expect(inception.entityType).toBe('inception');
  });

  it('rejects an invalid entityType and a missing/foreign anchor', async () => {
    const { sprintId } = await seedDefaultProject();

    expect(
      (await createDiscussion(sprintId, { entityType: 'banana', entityId: 'x' })).statusCode,
    ).toBe(400);
    expect(
      (await createDiscussion(sprintId, { entityType: 'question', entityId: randomUUID() }))
        .statusCode,
    ).toBe(404);

    // Anchor in ANOTHER sprint must not be reachable from this one.
    const other = await seedDefaultProject();
    const foreignQuestion = randomUUID();
    await seedQuestion(other.sprintId, foreignQuestion);
    expect(
      (await createDiscussion(sprintId, { entityType: 'question', entityId: foreignQuestion }))
        .statusCode,
    ).toBe(404);
  });

  it('returns 403 for non-members', async () => {
    const { sprintId } = await seedDefaultProject();
    expect(
      (await createDiscussion(sprintId, { entityType: 'sprint' }, { sub: OUTSIDER_SUB }))
        .statusCode,
    ).toBe(403);
  });

  it('concurrent creation produces exactly one vertex', async () => {
    const { sprintId } = await seedDefaultProject();

    const results = await Promise.all([
      createDiscussion(sprintId, { entityType: 'sprint' }),
      createDiscussion(sprintId, { entityType: 'sprint' }),
      createDiscussion(sprintId, { entityType: 'sprint' }),
    ]);

    const ids = new Set();
    for (const res of results) {
      // Every caller either gets the thread or a transparent-retry 409.
      expect([200, 409]).toContain(res.statusCode);
      if (res.statusCode === 200) ids.add(json(res).id);
      else expect(json(res).reason).toBe('creation_in_progress');
    }
    expect(ids.size).toBe(1);

    const count = await g.V().hasLabel('Discussion').count().next();
    expect(Number(count.value)).toBe(1);
  });

  it('slow-but-healthy winner: guard held past loser retries → 409 creation_in_progress {retryAfter}', async () => {
    const { sprintId } = await seedDefaultProject();
    // Simulate a winner mid-creation: guard held, no vertex yet.
    lockStore.set(`create:${sprintId}:sprint:${sprintId}`, {
      lockId: `create:${sprintId}:sprint:${sprintId}`,
      kind: 'creation',
      expiresAt: nowSec() + 25,
    });

    const res = await createDiscussion(sprintId, { entityType: 'sprint' });
    expect(res.statusCode).toBe(409);
    expect(json(res)).toEqual({ reason: 'creation_in_progress', retryAfter: 1 });

    const count = await g.V().hasLabel('Discussion').count().next();
    expect(Number(count.value)).toBe(0);
  });

  it('crashed winner: expired guard → next caller takes over and creates', async () => {
    const { sprintId } = await seedDefaultProject();
    lockStore.set(`create:${sprintId}:sprint:${sprintId}`, {
      lockId: `create:${sprintId}:sprint:${sprintId}`,
      kind: 'creation',
      expiresAt: nowSec() - 5,
    });

    const res = await createDiscussion(sprintId, { entityType: 'sprint' });
    expect(res.statusCode).toBe(200);
    expect(json(res).id).toMatch(/^disc-/);
  });
});

// =============================================================================
// GET /discussions — list
// =============================================================================

describe('GET /sprints/{sprintId}/discussions', () => {
  it('lists threads with computed messageCount, sorted by last_message_at desc', async () => {
    const { sprintId } = await seedDefaultProject();
    await seedDiscussion(sprintId, 'disc-old', { createdAt: '2025-12-01T00:00:00.000Z' });
    await seedDiscussion(sprintId, 'disc-new', {
      entityType: 'inception',
      createdAt: '2025-12-20T00:00:00.000Z',
    });
    await seedMessage('disc-old', sprintId, {
      id: 'dm-1-aaaaaaaa',
      content: 'hi',
      createdAt: '2025-12-02T00:00:00.000Z',
    });

    const res = await listDiscussions(sprintId);
    expect(res.statusCode).toBe(200);
    const list = json(res);
    expect(list.map((d) => d.id)).toEqual(['disc-new', 'disc-old']);
    expect(list.find((d) => d.id === 'disc-old').messageCount).toBe(1);
    expect(list.find((d) => d.id === 'disc-new').messageCount).toBe(0);
  });

  it('returns 403 for non-members and 404 for unknown sprints', async () => {
    const { sprintId } = await seedDefaultProject();
    expect((await listDiscussions(sprintId, { sub: OUTSIDER_SUB })).statusCode).toBe(403);
    expect((await listDiscussions(randomUUID())).statusCode).toBe(404);
  });
});

// =============================================================================
// POST /messages — stateful message guard (conditional writes)
// =============================================================================

describe('POST .../messages — append + guard state matrix', () => {
  let sprintId;
  const DISC = 'disc-under-test';
  const MSG_ID = 'dm-1700000000-abcd1234';
  const CONTENT = 'Hello **world**';

  beforeEach(async () => {
    ({ sprintId } = await seedDefaultProject());
    await seedDiscussion(sprintId, DISC);
  });

  const guardKey = () => `msg:${DISC}:${MSG_ID}`;

  it('persists the message, bumps last_message_at, marks the guard complete, returns 201', async () => {
    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(res.statusCode).toBe(201);
    const m = json(res);
    expect(m).toMatchObject({
      id: MSG_ID,
      content: CONTENT,
      authorId: MEMBER_SUB,
      authorType: 'user',
      discussionId: DISC,
      sprintId,
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    });

    const lastMessageAt = await g
      .V()
      .has('Discussion', 'id', DISC)
      .values('last_message_at')
      .next();
    expect(lastMessageAt.value).toBe(NOW.toISOString());

    const guard = lockStore.get(guardKey());
    expect(guard.guardState).toBe('complete');
    expect(guard.expiresAt).toBe(nowSec() + 3600);
  });

  it('idempotent retry (same id + author + payload) echoes 200 off the complete guard', async () => {
    await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(res.statusCode).toBe(200);
    expect(json(res).content).toBe(CONTENT);

    const count = await g.V().hasLabel('DiscussionMessage').count().next();
    expect(Number(count.value)).toBe(1);
  });

  it('same id + different content → 409 duplicate_message_id', async () => {
    await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: 'something else' });
    expect(res.statusCode).toBe(409);
    expect(json(res).reason).toBe('duplicate_message_id');
  });

  it('same id + same content + DIFFERENT mentions → 409, not an idempotent echo', async () => {
    await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT, mentions: [] });
    const res = await postMessage(sprintId, DISC, {
      id: MSG_ID,
      content: CONTENT,
      mentions: [ADMIN_SUB],
    });
    expect(res.statusCode).toBe(409);
    expect(json(res).reason).toBe('duplicate_message_id');
  });

  it('same id + different author → 409 duplicate_message_id', async () => {
    await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    const res = await postMessage(
      sprintId,
      DISC,
      { id: MSG_ID, content: CONTENT },
      { sub: ADMIN_SUB },
    );
    expect(res.statusCode).toBe(409);
    expect(json(res).reason).toBe('duplicate_message_id');
  });

  it('two concurrent same-id POSTs → one vertex; loser echoes', async () => {
    const [a, b] = await Promise.all([
      postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT }),
      postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT }),
    ]);

    const statuses = [a.statusCode, b.statusCode].toSorted();
    // One 201 (winner); the other 200 (echo) or 409 message_in_progress
    // (transparent client retry) depending on interleaving.
    expect(statuses[1]).toBeLessThanOrEqual(409);
    expect(statuses).toContain(201);

    const count = await g.V().hasLabel('DiscussionMessage').count().next();
    expect(Number(count.value)).toBe(1);
  });

  it('winner still in flight (pending, not expired, vertex not visible) → 409 message_in_progress {retryAfter}', async () => {
    lockStore.set(guardKey(), {
      lockId: guardKey(),
      kind: 'message',
      ownerToken: 'someone-else',
      guardState: 'pending',
      authorId: MEMBER_SUB,
      payloadHash: payloadHashOf(CONTENT),
      expiresAt: nowSec() + 100,
    });

    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(res.statusCode).toBe(409);
    expect(json(res)).toEqual({ reason: 'message_in_progress', retryAfter: 1 });
  });

  it('crashed winner BEFORE the Neptune write: pending + expired + no vertex → takeover persists', async () => {
    lockStore.set(guardKey(), {
      lockId: guardKey(),
      kind: 'message',
      ownerToken: 'dead-winner',
      guardState: 'pending',
      authorId: MEMBER_SUB,
      payloadHash: payloadHashOf(CONTENT),
      expiresAt: nowSec() - 10,
    });

    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(res.statusCode).toBe(201);

    const count = await g.V().hasLabel('DiscussionMessage').count().next();
    expect(Number(count.value)).toBe(1);
    expect(lockStore.get(guardKey()).guardState).toBe('complete');
  });

  it('crashed winner AFTER the Neptune write: takeover skips the write, marks complete, echoes', async () => {
    await seedMessage(DISC, sprintId, {
      id: MSG_ID,
      content: CONTENT,
      createdAt: NOW.toISOString(),
    });
    lockStore.set(guardKey(), {
      lockId: guardKey(),
      kind: 'message',
      ownerToken: 'dead-winner',
      guardState: 'pending',
      authorId: MEMBER_SUB,
      payloadHash: payloadHashOf(CONTENT),
      expiresAt: nowSec() - 10,
    });

    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(res.statusCode).toBe(200);
    expect(json(res).content).toBe(CONTENT);

    const count = await g.V().hasLabel('DiscussionMessage').count().next();
    expect(Number(count.value)).toBe(1);
    expect(lockStore.get(guardKey()).guardState).toBe('complete');
  });

  it('post-TTL retry (guard gone, vertex exists): scoped Neptune check → echo or 409', async () => {
    await seedMessage(DISC, sprintId, {
      id: MSG_ID,
      content: CONTENT,
      createdAt: NOW.toISOString(),
    });
    // No guard row at all — TTL cleaned it up ≥1 h ago.

    const echoRes = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(echoRes.statusCode).toBe(200);

    lockStore.clear();
    const conflictRes = await postMessage(sprintId, DISC, { id: MSG_ID, content: 'different' });
    expect(conflictRes.statusCode).toBe(409);
    expect(json(conflictRes).reason).toBe('duplicate_message_id');

    const count = await g.V().hasLabel('DiscussionMessage').count().next();
    expect(Number(count.value)).toBe(1);
  });

  it('ownerToken mismatch on the complete-transition is a no-op (message still returned)', async () => {
    // Simulate a takeover stealing the guard mid-write: every complete-
    // transition fails its ownerToken condition.
    ddbMock.on(UpdateCommand).callsFake(async () => {
      throw condFail();
    });

    const res = await postMessage(sprintId, DISC, { id: MSG_ID, content: CONTENT });
    expect(res.statusCode).toBe(201);

    const count = await g.V().hasLabel('DiscussionMessage').count().next();
    expect(Number(count.value)).toBe(1);
  });

  it('validates id format, content presence, and the 10k content cap', async () => {
    expect(
      (await postMessage(sprintId, DISC, { id: 'not-a-dm-id', content: 'x' })).statusCode,
    ).toBe(400);
    expect((await postMessage(sprintId, DISC, { id: MSG_ID, content: '   ' })).statusCode).toBe(
      400,
    );
    expect(
      (await postMessage(sprintId, DISC, { id: MSG_ID, content: 'x'.repeat(10_001) })).statusCode,
    ).toBe(400);
  });

  it('strips non-member mentions, keeps member mentions (canonical sorted/deduped)', async () => {
    const res = await postMessage(sprintId, DISC, {
      id: MSG_ID,
      content: CONTENT,
      mentions: [OUTSIDER_SUB, ADMIN_SUB, ADMIN_SUB, MEMBER_SUB],
    });
    expect(res.statusCode).toBe(201);
    expect(json(res).mentions).toEqual([ADMIN_SUB, MEMBER_SUB].toSorted());

    const stored = await g.V().has('DiscussionMessage', 'id', MSG_ID).values('mentions').next();
    expect(JSON.parse(stored.value)).toEqual([ADMIN_SUB, MEMBER_SUB].toSorted());
  });

  it('returns 404 for a discussion outside the sprint and 403 for non-members', async () => {
    expect(
      (await postMessage(sprintId, 'disc-nonexistent', { id: MSG_ID, content: 'x' })).statusCode,
    ).toBe(404);
    expect(
      (await postMessage(sprintId, DISC, { id: MSG_ID, content: 'x' }, { sub: OUTSIDER_SUB }))
        .statusCode,
    ).toBe(403);
  });
});

// =============================================================================
// Takeover-safety invariant — init assertion pin
// =============================================================================

describe('takeover-safety invariant', () => {
  it('module init fails fast when the lambda timeout reaches the pending window', async () => {
    vi.resetModules();
    vi.stubEnv('LAMBDA_TIMEOUT_SECONDS', '150');
    await expect(import('../index.js')).rejects.toThrow(/Takeover-safety invariant/);
    vi.stubEnv('LAMBDA_TIMEOUT_SECONDS', '');
    vi.resetModules();
  });
});

// =============================================================================
// GET /messages — keyset pagination + change delta
// =============================================================================

describe('GET .../messages — pagination and change delta', () => {
  let sprintId;
  const DISC = 'disc-paging';
  const t = (n) => `2025-12-0${n}T00:00:00.000Z`;

  beforeEach(async () => {
    ({ sprintId } = await seedDefaultProject());
    await seedDiscussion(sprintId, DISC);
    // Five messages, m3a/m3b share a timestamp (tie-break by id).
    await seedMessage(DISC, sprintId, { id: 'dm-1-aaaaaaaa', content: 'm1', createdAt: t(1) });
    await seedMessage(DISC, sprintId, { id: 'dm-2-aaaaaaaa', content: 'm2', createdAt: t(2) });
    await seedMessage(DISC, sprintId, { id: 'dm-3-aaaaaaaa', content: 'm3a', createdAt: t(3) });
    await seedMessage(DISC, sprintId, { id: 'dm-3-bbbbbbbb', content: 'm3b', createdAt: t(3) });
    await seedMessage(DISC, sprintId, { id: 'dm-4-aaaaaaaa', content: 'm4', createdAt: t(4) });
  });

  it('seeds the latest page in display order with hasMore', async () => {
    const res = await listMessages(sprintId, DISC, { limit: '3' });
    expect(res.statusCode).toBe(200);
    const { messages, hasMore } = json(res);
    expect(messages.map((m) => m.id)).toEqual(['dm-3-aaaaaaaa', 'dm-3-bbbbbbbb', 'dm-4-aaaaaaaa']);
    expect(hasMore).toBe(true);
  });

  it('?before pages older history with (createdAt, id) keyset incl. tie-breaks', async () => {
    const res = await listMessages(sprintId, DISC, { before: `${t(3)},dm-3-bbbbbbbb`, limit: '2' });
    const { messages, hasMore } = json(res);
    expect(messages.map((m) => m.id)).toEqual(['dm-2-aaaaaaaa', 'dm-3-aaaaaaaa']);
    expect(hasMore).toBe(true);

    const rest = json(await listMessages(sprintId, DISC, { before: `${t(2)},dm-2-aaaaaaaa` }));
    expect(rest.messages.map((m) => m.id)).toEqual(['dm-1-aaaaaaaa']);
    expect(rest.hasMore).toBe(false);
  });

  it('?after returns the change delta on (updatedAt, id) — including redactions of OLDER messages', async () => {
    // Simulate a redaction of m1: content replaced, updated_at bumped.
    await g
      .V()
      .has('DiscussionMessage', 'id', 'dm-1-aaaaaaaa')
      .property(gremlin.process.cardinality.single, 'content', '[redacted by Admin]')
      .property(gremlin.process.cardinality.single, 'redacted', 'true')
      .property(gremlin.process.cardinality.single, 'updated_at', t(5))
      .next();

    const res = await listMessages(sprintId, DISC, { after: `${t(4)},dm-4-aaaaaaaa` });
    const { messages, hasMore } = json(res);
    expect(messages.map((m) => m.id)).toEqual(['dm-1-aaaaaaaa']);
    expect(messages[0].redacted).toBe(true);
    expect(messages[0].content).toBe('[redacted by Admin]');
    expect(hasMore).toBe(false);
  });

  it('caps the limit at 200 and rejects malformed/conflicting cursors', async () => {
    expect((await listMessages(sprintId, DISC, { limit: '5000' })).statusCode).toBe(200);
    expect((await listMessages(sprintId, DISC, { before: 'garbage' })).statusCode).toBe(400);
    expect(
      (await listMessages(sprintId, DISC, { before: `${t(1)},x`, after: `${t(1)},x` })).statusCode,
    ).toBe(400);
  });

  it('enforces membership and sprint scoping', async () => {
    expect((await listMessages(sprintId, DISC, {}, { sub: OUTSIDER_SUB })).statusCode).toBe(403);

    const other = await seedDefaultProject();
    expect((await listMessages(other.sprintId, DISC, {})).statusCode).toBe(404);
  });
});

// =============================================================================
// Server-driven fanout
// =============================================================================

describe('discussion.message fanout', () => {
  it('broadcasts the FULL persisted message to live sprint connections, excluding expired tokens', async () => {
    vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
    const { sprintId } = await seedDefaultProject();
    await seedDiscussion(sprintId, 'disc-fanout');
    connectionItems = [
      { connectionId: 'conn-live', tokenExp: nowSec() + 300 },
      { connectionId: 'conn-expired', tokenExp: nowSec() - 10 },
      { connectionId: 'conn-legacy' },
    ];

    const res = await postMessage(sprintId, 'disc-fanout', {
      id: 'dm-1700000000-fanout01',
      content: 'broadcast me',
    });
    expect(res.statusCode).toBe(201);

    const recipients = apiMock
      .commandCalls(PostToConnectionCommand)
      .map((c) => c.args[0].input.ConnectionId)
      .toSorted();
    expect(recipients).toEqual(['conn-legacy', 'conn-live']);

    const payload = JSON.parse(apiMock.commandCalls(PostToConnectionCommand)[0].args[0].input.Data);
    expect(payload.action).toBe('discussion.message');
    expect(payload.discussionId).toBe('disc-fanout');
    expect(payload.message).toMatchObject({
      id: 'dm-1700000000-fanout01',
      content: 'broadcast me',
      authorId: MEMBER_SUB,
    });
  });
});

// =============================================================================
// PUT /discussions/{discussionId} — resolve / reopen
// =============================================================================

describe('PUT .../discussions/{discussionId} — resolve and reopen', () => {
  let sprintId;
  const DISC = 'disc-resolve';

  const putDiscussion = (body, opts = {}) =>
    call('PUT', '/api/sprints/{sprintId}/discussions/{discussionId}', {
      pathParameters: { sprintId, discussionId: DISC },
      body,
      ...opts,
    });

  beforeEach(async () => {
    ({ sprintId } = await seedDefaultProject());
    await seedDiscussion(sprintId, DISC);
    await seedMessage(DISC, sprintId, {
      id: 'dm-1-outcome01',
      content: 'the decision',
      createdAt: NOW.toISOString(),
    });
  });

  it('resolves with summary + outcome pointer + audit fields and emits discussion.updated + TimelineEvent', async () => {
    vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
    connectionItems = [{ connectionId: 'conn-1', tokenExp: nowSec() + 300 }];

    const res = await putDiscussion({
      status: 'resolved',
      resolutionSummary: 'We will use PostgreSQL',
      outcomeMessageId: 'dm-1-outcome01',
    });
    expect(res.statusCode).toBe(200);
    const d = json(res);
    expect(d).toMatchObject({
      status: 'resolved',
      resolutionSummary: 'We will use PostgreSQL',
      outcomeMessageId: 'dm-1-outcome01',
      resolvedBy: MEMBER_SUB,
      resolvedAt: NOW.toISOString(),
    });

    const events = await g
      .V()
      .has('TimelineEvent', 'type', 'discussion_resolved')
      .values('detail')
      .toList();
    expect(events).toEqual(['We will use PostgreSQL']);

    const payload = JSON.parse(apiMock.commandCalls(PostToConnectionCommand)[0].args[0].input.Data);
    expect(payload).toMatchObject({
      action: 'discussion.updated',
      discussionId: DISC,
      status: 'resolved',
      resolutionSummary: 'We will use PostgreSQL',
    });
  });

  it('any member may resolve (audited); reopen clears the resolution fields', async () => {
    await putDiscussion({ status: 'resolved', resolutionSummary: 'done' });

    const res = await putDiscussion({ status: 'open' }, { sub: ADMIN_SUB });
    expect(res.statusCode).toBe(200);
    const d = json(res);
    expect(d.status).toBe('open');
    expect(d.resolvedBy).toBeUndefined();
    expect(d.resolutionSummary).toBeUndefined();
  });

  it('rejects an outcomeMessageId from outside the thread and invalid statuses', async () => {
    expect(
      (await putDiscussion({ status: 'resolved', outcomeMessageId: 'dm-1-elsewhere' })).statusCode,
    ).toBe(400);
    expect((await putDiscussion({ status: 'closed' })).statusCode).toBe(400);
  });

  it('enforces membership and sprint scoping', async () => {
    expect((await putDiscussion({ status: 'resolved' }, { sub: OUTSIDER_SUB })).statusCode).toBe(
      403,
    );
    const other = await seedDefaultProject();
    const res = await call('PUT', '/api/sprints/{sprintId}/discussions/{discussionId}', {
      pathParameters: { sprintId: other.sprintId, discussionId: DISC },
      body: { status: 'resolved' },
    });
    expect(res.statusCode).toBe(404);
  });
});

// =============================================================================
// POST .../messages/{messageId}/redact — admin/owner moderation
// =============================================================================

describe('POST .../redact', () => {
  let sprintId;
  const DISC = 'disc-redact';
  const MSG = 'dm-1-redactme1';

  const redact = (opts = {}) =>
    call('POST', '/api/sprints/{sprintId}/discussions/{discussionId}/messages/{messageId}/redact', {
      ...opts,
      pathParameters: { sprintId, discussionId: DISC, messageId: MSG, ...opts.pathParameters },
    });

  beforeEach(async () => {
    ({ sprintId } = await seedDefaultProject());
    await seedDiscussion(sprintId, DISC);
    await seedMessage(DISC, sprintId, {
      id: MSG,
      content: 'the secret password is hunter2',
      createdAt: '2025-12-01T00:00:00.000Z',
    });
  });

  it('admin redact PURGES the content, preserves the audit, bumps updated_at, broadcasts', async () => {
    vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
    connectionItems = [{ connectionId: 'conn-1', tokenExp: nowSec() + 300 }];

    const res = await redact({ sub: ADMIN_SUB });
    expect(res.statusCode).toBe(200);
    const m = json(res);
    expect(m.content).toBe('[redacted by admin-user@example.com]');
    expect(m.redacted).toBe(true);
    expect(m.redactedBy).toBe(ADMIN_SUB);
    expect(m.updatedAt).toBe(NOW.toISOString());
    expect(m.createdAt).toBe('2025-12-01T00:00:00.000Z');

    // Original content is gone from Neptune.
    const stored = await g.V().has('DiscussionMessage', 'id', MSG).values('content').toList();
    expect(stored).toEqual(['[redacted by admin-user@example.com]']);

    const payload = JSON.parse(apiMock.commandCalls(PostToConnectionCommand)[0].args[0].input.Data);
    expect(payload).toMatchObject({
      action: 'discussion.message.redacted',
      discussionId: DISC,
      messageId: MSG,
      updatedAt: NOW.toISOString(),
    });

    const events = await g
      .V()
      .has('TimelineEvent', 'type', 'message_redacted')
      .values('user_id')
      .toList();
    expect(events).toEqual([ADMIN_SUB]);
  });

  it('members cannot redact (403); non-members 403; unknown message 404', async () => {
    expect((await redact({ sub: MEMBER_SUB })).statusCode).toBe(403);
    expect((await redact({ sub: OUTSIDER_SUB })).statusCode).toBe(403);
    expect(
      (await redact({ sub: ADMIN_SUB, pathParameters: { messageId: 'dm-1-missing01' } }))
        .statusCode,
    ).toBe(404);
  });

  it('the redaction appears in the ?after change delta (updated_at bump)', async () => {
    await redact({ sub: ADMIN_SUB });

    const res = await listMessages(sprintId, DISC, {
      after: `2025-12-01T00:00:00.000Z,${MSG}`,
    });
    const { messages } = json(res);
    expect(messages.map((m) => m.id)).toEqual([MSG]);
    expect(messages[0].redacted).toBe(true);
  });
});

// =============================================================================
// Read cursors + unread counts (composite cursor)
// =============================================================================

describe('read cursors and unread counts', () => {
  let sprintId;
  const DISC = 'disc-unread';
  const t = (n) => `2025-12-0${n}T00:00:00.000Z`;

  const putRead = (body, opts = {}) =>
    call('PUT', '/api/sprints/{sprintId}/discussions/{discussionId}/read', {
      pathParameters: { sprintId, discussionId: DISC },
      body,
      ...opts,
    });

  beforeEach(async () => {
    ({ sprintId } = await seedDefaultProject());
    await seedDiscussion(sprintId, DISC);
    await seedMessage(DISC, sprintId, { id: 'dm-1-aaaaaaaa', content: 'm1', createdAt: t(1) });
    await seedMessage(DISC, sprintId, { id: 'dm-2-aaaaaaaa', content: 'm2a', createdAt: t(2) });
    await seedMessage(DISC, sprintId, { id: 'dm-2-bbbbbbbb', content: 'm2b', createdAt: t(2) });
    await seedMessage(DISC, sprintId, { id: 'dm-3-aaaaaaaa', content: 'm3', createdAt: t(3) });
  });

  it('everything is unread without a cursor', async () => {
    const list = json(await listDiscussions(sprintId));
    expect(list.find((d) => d.id === DISC).unreadCount).toBe(4);
  });

  it('PUT /read upserts the composite cursor; tie-breaks on id at the same timestamp', async () => {
    // Cursor at (t2, dm-2-aaaaaaaa): dm-2-bbbbbbbb (same ts, higher id) and
    // dm-3 are unread.
    const res = await putRead({ lastReadAt: t(2), lastReadMessageId: 'dm-2-aaaaaaaa' });
    expect(res.statusCode).toBe(200);

    const list = json(await listDiscussions(sprintId));
    expect(list.find((d) => d.id === DISC).unreadCount).toBe(2);

    // Advance to the newest message → zero unread.
    await putRead({ lastReadAt: t(3), lastReadMessageId: 'dm-3-aaaaaaaa' });
    const updated = json(await listDiscussions(sprintId));
    expect(updated.find((d) => d.id === DISC).unreadCount).toBe(0);
  });

  it('cursors are per-user', async () => {
    await putRead({ lastReadAt: t(3), lastReadMessageId: 'dm-3-aaaaaaaa' });

    const admin = json(await listDiscussions(sprintId, { sub: ADMIN_SUB }));
    expect(admin.find((d) => d.id === DISC).unreadCount).toBe(4);
  });

  it('posting a message auto-advances the author cursor', async () => {
    await postMessage(sprintId, DISC, { id: 'dm-4-aaaaaaaa', content: 'm4' });

    const list = json(await listDiscussions(sprintId));
    // Cursor at the new message → older seeded messages stay unread? No:
    // the cursor is (createdAt of m4, m4) which is NEWER than everything.
    expect(list.find((d) => d.id === DISC).unreadCount).toBe(0);
  });

  it('validates body and enforces membership', async () => {
    expect((await putRead({ lastReadAt: t(1) })).statusCode).toBe(400);
    expect(
      (
        await putRead(
          { lastReadAt: t(1), lastReadMessageId: 'dm-1-aaaaaaaa' },
          { sub: OUTSIDER_SUB },
        )
      ).statusCode,
    ).toBe(403);
  });
});

// =============================================================================
// GET /discussions/search — bounded sprint-scoped search
// =============================================================================

describe('GET .../discussions/search', () => {
  let sprintId;

  const search = (query, opts = {}) =>
    call('GET', '/api/sprints/{sprintId}/discussions/search', {
      pathParameters: { sprintId },
      query,
      ...opts,
    });

  beforeEach(async () => {
    ({ sprintId } = await seedDefaultProject());
    await seedDiscussion(sprintId, 'disc-db', { entityType: 'sprint' });
    await g
      .V()
      .has('Discussion', 'id', 'disc-db')
      .property(gremlin.process.cardinality.single, 'entity_title', 'Database selection')
      .next();
    await seedMessage('disc-db', sprintId, {
      id: 'dm-1-aaaaaaaa',
      content: 'I vote for PostgreSQL',
      authorId: MEMBER_SUB,
      createdAt: '2025-12-01T00:00:00.000Z',
    });
    await seedMessage('disc-db', sprintId, {
      id: 'dm-2-aaaaaaaa',
      content: 'MySQL is fine too',
      authorId: ADMIN_SUB,
      createdAt: '2025-12-02T00:00:00.000Z',
    });
  });

  it('matches message content and returns the thread context', async () => {
    const res = await search({ q: 'PostgreSQL' });
    expect(res.statusCode).toBe(200);
    const { results } = json(res);
    expect(results).toHaveLength(1);
    expect(results[0].discussion.id).toBe('disc-db');
    expect(results[0].message.id).toBe('dm-1-aaaaaaaa');
  });

  it('matches the denormalized entity title (thread-level hit, no message)', async () => {
    const { results } = json(await search({ q: 'Database sel' }));
    expect(results).toHaveLength(1);
    expect(results[0].discussion.id).toBe('disc-db');
    expect(results[0].message).toBeUndefined();
  });

  it('applies author / status / entityType filters', async () => {
    expect(json(await search({ q: 'MySQL', author: ADMIN_SUB })).results).toHaveLength(1);
    expect(json(await search({ q: 'MySQL', author: MEMBER_SUB })).results).toHaveLength(0);
    expect(json(await search({ q: 'PostgreSQL', status: 'resolved' })).results).toHaveLength(0);
    expect(json(await search({ q: 'PostgreSQL', entityType: 'question' })).results).toHaveLength(0);
    expect(json(await search({ q: 'PostgreSQL', entityType: 'sprint' })).results).toHaveLength(1);
  });

  it('enforces bounds: q ≥ 3 chars, limit ≤ 25, valid filter values', async () => {
    expect((await search({ q: 'ab' })).statusCode).toBe(400);
    expect((await search({ q: 'PostgreSQL', limit: '999' })).statusCode).toBe(200);
    expect((await search({ q: 'PostgreSQL', status: 'weird' })).statusCode).toBe(400);
    expect((await search({ q: 'PostgreSQL', entityType: 'weird' })).statusCode).toBe(400);
  });

  it('is membership-gated', async () => {
    expect((await search({ q: 'PostgreSQL' }, { sub: OUTSIDER_SUB })).statusCode).toBe(403);
  });
});

// =============================================================================
// Mention notifications (online, in-app only)
// =============================================================================

describe('mention notifications', () => {
  it('notifies each mentioned user on their live connections, excluding self-mentions and expired tokens', async () => {
    vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
    vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
    const { sprintId } = await seedDefaultProject();
    await seedDiscussion(sprintId, 'disc-mention');
    connectionItems = [
      { connectionId: 'conn-admin-live', userId: ADMIN_SUB, tokenExp: nowSec() + 300 },
      { connectionId: 'conn-admin-expired', userId: ADMIN_SUB, tokenExp: nowSec() - 10 },
      { connectionId: 'conn-member', userId: MEMBER_SUB, tokenExp: nowSec() + 300 },
    ];

    const res = await postMessage(sprintId, 'disc-mention', {
      id: 'dm-1-mention01',
      content: 'ping @admin and @me',
      mentions: [ADMIN_SUB, MEMBER_SUB],
    });
    expect(res.statusCode).toBe(201);

    const notificationCalls = apiMock
      .commandCalls(PostToConnectionCommand)
      .map((c) => ({
        connectionId: c.args[0].input.ConnectionId,
        payload: JSON.parse(c.args[0].input.Data),
      }))
      .filter((c) => c.payload.type === 'discussion.mention');

    // Only the admin's LIVE connection — not the expired one, and no
    // self-mention notification for the author.
    expect(notificationCalls.map((c) => c.connectionId)).toEqual(['conn-admin-live']);
    // Exact shape: the existing fields keep their names and values, the thread
    // anchor is added, and a sprint thread names no intent or project.
    expect(notificationCalls[0].payload).toEqual({
      action: 'notification',
      type: 'discussion.mention',
      sprintId,
      discussionId: 'disc-mention',
      messageId: 'dm-1-mention01',
      byName: `${MEMBER_SUB}@example.com`,
      excerpt: 'ping @admin and @me',
      entityType: 'sprint',
      entityId: sprintId,
    });
    expect(notificationCalls[0].payload).not.toHaveProperty('intentId');
    expect(notificationCalls[0].payload).not.toHaveProperty('projectId');
  });
});

// =============================================================================
// V2 intent-scoped discussions (anchor on Intent + its artifacts)
// =============================================================================

describe('intent-scoped discussions', () => {
  // Seed a Project + member + an Intent vertex (carrying project_id, as init-ws
  // stamps it) + one produced Artifact (Intent --CONTAINS--> Artifact) + one
  // mirrored question gate (Intent --CONTAINS--> Question, as the graph-writer's
  // recordQuestion creates it — id is the gate's humanTaskId, no title prop).
  const seedIntent = async (
    questions = [{ text: 'Which database?' }, { text: 'Which region?' }],
  ) => {
    const projectId = randomUUID();
    const intentId = randomUUID();
    processStore.set(`EXEC#${intentId}/META`, {
      pk: `EXEC#${intentId}`,
      sk: 'META',
      projectId,
      status: 'DRAFT',
    });
    const artifactId = `art-${randomUUID()}`;
    const questionId = `ht-${randomUUID()}`;
    await seedProject({
      projectId,
      members: [
        { sub: MEMBER_SUB, role: 'member' },
        { sub: ADMIN_SUB, role: 'admin' },
      ],
    });
    await g
      .V()
      .has('Project', 'id', projectId)
      .addV('Intent')
      .property('id', intentId)
      .property('project_id', projectId)
      .property('title', 'Test intent')
      .next();
    await g
      .V()
      .has('Intent', 'id', intentId)
      .as('i')
      .addV('Artifact')
      .property('id', artifactId)
      .property('intent_id', intentId)
      .property('artifact_type', 'requirements')
      .property('title', 'Requirements')
      .as('a')
      .addE('CONTAINS')
      .from_('i')
      .to('a')
      .next();
    await g
      .V()
      .has('Intent', 'id', intentId)
      .as('i')
      .addV('Question')
      .property('id', questionId)
      .property('intent_id', intentId)
      .property('questions', JSON.stringify(questions))
      .property('structured_answer', '')
      .as('q')
      .addE('CONTAINS')
      .from_('i')
      .to('q')
      .next();
    // A DERIVED typed item mirrored from the artifact: Artifact --HAS_ITEM-->
    // Story (id encodes the intent; current rows carry superseded_at='').
    const itemId = `story:${intentId}:s-login`;
    await g
      .V()
      .has('Artifact', 'id', artifactId)
      .as('a')
      .addV('Story')
      .property('id', itemId)
      .property('intent_id', intentId)
      .property('artifact_id', artifactId)
      .property('slug', 's-login')
      .property('title', 'User logs in')
      .property('superseded_at', '')
      .as('it')
      .addE('HAS_ITEM')
      .from_('a')
      .to('it')
      .next();
    return { projectId, intentId, artifactId, questionId, itemId };
  };

  const intentPath = (suffix) => `/api/projects/{projectId}/intents/{intentId}${suffix}`;

  describe('business-only draft discussions', () => {
    const seedDraft = async () => {
      const { projectId } = await seedDefaultProject();
      const intentId = randomUUID();
      const meta = {
        pk: `EXEC#${intentId}`,
        sk: 'META',
        executionId: intentId,
        intentId,
        projectId,
        status: 'DRAFT',
        configurationPending: true,
        title: 'Discuss the intent before configuring it',
        prompt: 'Agree on what to build.',
        startedBy: MEMBER_SUB,
        startedAt: NOW.toISOString(),
      };
      processStore.set(`${meta.pk}/${meta.sk}`, meta);
      return { projectId, intentId, meta };
    };

    const open = (pathParameters, opts = {}) =>
      call('POST', intentPath('/discussions'), {
        pathParameters,
        body: { entityType: 'intent' },
        ...opts,
      });

    it('creates, reopens and messages the description thread without configuring the draft', async () => {
      const { projectId, intentId, meta } = await seedDraft();
      const pathParameters = { projectId, intentId };
      const originalMeta = { ...meta };
      expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(false);

      const created = await open(pathParameters);
      expect(created.statusCode).toBe(200);
      expect(json(created)).toMatchObject({
        entityType: 'intent',
        entityId: intentId,
        entityTitle: meta.title,
      });
      const discussionId = json(created).id;
      const posted = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: { ...pathParameters, discussionId },
        body: { id: 'dm-draft-description', content: 'Should this also cover SSO?' },
      });
      expect(posted.statusCode).toBe(201);
      expect(
        json(
          await call('GET', intentPath('/discussions/{discussionId}/messages'), {
            pathParameters: { ...pathParameters, discussionId },
          }),
        ).messages,
      ).toEqual([expect.objectContaining({ content: 'Should this also cover SSO?' })]);
      expect(json(await open(pathParameters)).id).toBe(discussionId);
      expect(json(await call('GET', intentPath('/discussions'), { pathParameters }))).toEqual([
        expect.objectContaining({ id: discussionId, messageCount: 1 }),
      ]);
      expect(await g.V().has('Intent', 'id', intentId).count().next()).toMatchObject({ value: 1 });
      expect(processStore.get(`${meta.pk}/${meta.sk}`)).toEqual(originalMeta);
      expect(
        ddbMock
          .commandCalls(GetCommand)
          .some(
            ({ args: [input] }) =>
              input.input.TableName === PROCESS_TABLE &&
              input.input.Key.pk === meta.pk &&
              input.input.ConsistentRead === true,
          ),
      ).toBe(true);
      expect(agentcoreMock.calls()).toHaveLength(0);
      expect(lambdaMock.calls()).toHaveLength(0);
      expect(lockStore.has(`create:${intentId}:intent:${intentId}`)).toBe(false);
    });

    it.each(['missing', 'different project', 'running', 'deleting'])(
      'does not create a graph anchor for a %s draft',
      async (reason) => {
        const { projectId, intentId, meta } = await seedDraft();
        if (reason === 'missing') processStore.delete(`${meta.pk}/${meta.sk}`);
        if (reason === 'different project') meta.projectId = randomUUID();
        if (reason === 'running') meta.status = 'RUNNING';
        if (reason === 'deleting') meta.discussionAttachmentsClosed = true;

        const response = await open({ projectId, intentId });
        expect(response.statusCode).toBe(404);
        expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(false);
        expect(await g.V().hasLabel('Discussion').hasNext()).toBe(false);
        expect(lockStore.size).toBe(0);
      },
    );

    it('requires project write access before creating the draft anchor', async () => {
      const { projectId, intentId } = await seedDraft();
      await seedMembership(projectId, MEMBER_SUB, 'viewer');
      for (const sub of [MEMBER_SUB, OUTSIDER_SUB]) {
        expect((await open({ projectId, intentId }, { sub })).statusCode).toBe(403);
      }
      expect(await g.V().has('Intent', 'id', intentId).hasNext()).toBe(false);
      expect(lockStore.size).toBe(0);
    });
  });

  it('keeps discussions readable after demotion but refuses posting, resolution and assistance', async () => {
    const { projectId, intentId } = await seedIntent();
    const created = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'intent' },
    });
    expect(created.statusCode).toBe(200);
    const discussionId = json(created).id;
    await seedMembership(projectId, MEMBER_SUB, 'viewer');
    const pathParameters = { projectId, intentId, discussionId, messageId: 'message' };
    const before = await call('GET', intentPath('/discussions'), { pathParameters });
    expect(before.statusCode).toBe(200);
    for (const [method, suffix, body] of [
      ['POST', '/discussions', { entityType: 'intent' }],
      ['POST', '/discussions', { entityType: 'question', entityId: 'gate', questionIndex: 1 }],
      ['POST', '/discussions/{discussionId}/messages', { content: 'change', clientMessageId: 'm' }],
      ['PUT', '/discussions/{discussionId}', { status: 'resolved' }],
      ['POST', '/discussions/{discussionId}/assist', { action: 'summarize' }],
      ['POST', '/discussions/{discussionId}/messages/{messageId}/redact', {}],
    ]) {
      const result = await call(method, intentPath(suffix), { pathParameters, body });
      expect(result.statusCode).toBe(403);
      expect(json(result).code).toBe('SPACE_WRITE_FORBIDDEN');
    }
    expect(json(await call('GET', intentPath('/discussions'), { pathParameters }))).toEqual(
      json(before),
    );
    expect((await call('POST', intentPath('/realtime-token'), { pathParameters })).statusCode).toBe(
      200,
    );
    expect(agentcoreMock.calls()).toHaveLength(0);
    expect(lockStore.size).toBe(0);
  });

  it('creates + lists an intent-level thread and a per-artifact thread', async () => {
    const { projectId, intentId, artifactId } = await seedIntent();

    const created = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'intent' },
    });
    expect(created.statusCode).toBe(200);
    expect(json(created).entityType).toBe('intent');
    expect(json(created).entityId).toBe(intentId);

    const artifactThread = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'artifact', entityId: artifactId },
    });
    expect(artifactThread.statusCode).toBe(200);
    expect(json(artifactThread).entityId).toBe(artifactId);

    const list = await call('GET', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
    });
    expect(list.statusCode).toBe(200);
    expect(json(list)).toHaveLength(2);
  });

  it('rejects an artifact not contained by the intent', async () => {
    const { projectId, intentId } = await seedIntent();
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'artifact', entityId: 'art-not-here' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('creates a question-anchored thread on a mirrored question gate', async () => {
    const { projectId, intentId, questionId } = await seedIntent();
    const created = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: {
        entityType: 'question',
        entityId: questionId,
        questionIndex: 0,
        entityTitle: 'Client fallback',
      },
    });
    expect(created.statusCode).toBe(200);
    expect(json(created).entityType).toBe('question');
    expect(json(created).entityId).toBe(questionId);
    expect(json(created).entityTitle).toBe('Which database?');

    // Idempotent get-or-create: same anchor returns the same thread.
    const again = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'question', entityId: questionId, questionIndex: 0 },
    });
    expect(again.statusCode).toBe(200);
    expect(json(again).id).toBe(json(created).id);
  });

  it('rejects a question not contained by the intent', async () => {
    const { projectId, intentId } = await seedIntent();
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'question', entityId: 'ht-not-here', questionIndex: 0 },
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects a missing, invalid or out-of-range index without starting a thread', async () => {
    const { projectId, intentId, questionId } = await seedIntent();
    const pathParameters = { projectId, intentId };
    for (const questionIndex of [undefined, null, -1, 0.5, '0', 2]) {
      const response = await call('POST', intentPath('/discussions'), {
        pathParameters,
        body: { entityType: 'question', entityId: questionId, questionIndex },
      });
      expect(response.statusCode).toBe(questionIndex === 2 ? 404 : 400);
    }
    expect(json(await call('GET', intentPath('/discussions'), { pathParameters }))).toEqual([]);
  });

  const seedLegacyQuestionDiscussion = async (intentId, questionId) => {
    await g
      .V()
      .has('Intent', 'id', intentId)
      .as('i')
      .out('CONTAINS')
      .has('Question', 'id', questionId)
      .as('q')
      .addV('Discussion')
      .property('id', 'legacy-set')
      .property('intent_id', intentId)
      .property('entity_type', 'question')
      .property('entity_id', questionId)
      .property('entity_title', 'Which database?')
      .property('status', 'resolved')
      .property('resolution_summary', 'Both choices agreed')
      .property('created_at', NOW.toISOString())
      .as('d')
      .addE('HAS_DISCUSSION')
      .from_('i')
      .to('d')
      .select('d')
      .addE('DISCUSSES')
      .to('q')
      .next();
    await seedMessage(
      'legacy-set',
      intentId,
      {
        id: 'dm-set-message',
        content: 'Both choices agreed',
        createdAt: NOW.toISOString(),
      },
      'intent_id',
    );
  };

  it('reopens the historical single-question thread with its original history and unread badge', async () => {
    const { projectId, intentId, questionId } = await seedIntent([{ text: 'Which database?' }]);
    await seedLegacyQuestionDiscussion(intentId, questionId);
    const pathParameters = { projectId, intentId };
    const expected = {
      id: 'legacy-set',
      questionIndex: 0,
      entityTitle: 'Which database?',
      status: 'resolved',
      messageCount: 1,
    };
    const list = async () =>
      json(await call('GET', intentPath('/discussions'), { pathParameters }));
    expect(await list()).toMatchObject([{ ...expected, unreadCount: 1 }]);
    for (const questionIndex of [0, undefined, 0]) {
      const result = await call('POST', intentPath('/discussions'), {
        pathParameters,
        body: { entityType: 'question', entityId: questionId, questionIndex },
      });
      expect(result.statusCode).toBe(200);
      expect(json(result)).toMatchObject(expected);
    }
    expect(await list()).toMatchObject([{ ...expected, unreadCount: 1 }]);
    const search = await call('GET', intentPath('/discussions/search'), {
      pathParameters,
      query: { q: 'Both choices agreed' },
    });
    expect(json(search).results).toMatchObject([
      { discussion: { id: 'legacy-set', questionIndex: 0 }, message: { id: 'dm-set-message' } },
    ]);
  });

  it('prefers an existing indexed thread when a single question already has both histories', async () => {
    const { projectId, intentId, questionId } = await seedIntent([{ text: 'Which database?' }]);
    const pathParameters = { projectId, intentId };
    const open = async () =>
      json(
        await call('POST', intentPath('/discussions'), {
          pathParameters,
          body: { entityType: 'question', entityId: questionId, questionIndex: 0 },
        }),
      );
    const indexed = await open();
    await seedLegacyQuestionDiscussion(intentId, questionId);
    expect(await open()).toMatchObject({ id: indexed.id, questionIndex: 0 });
    const list = json(await call('GET', intentPath('/discussions'), { pathParameters }));
    expect(list).toHaveLength(2);
    const legacy = list.find((d) => d.id === 'legacy-set');
    expect(legacy).toMatchObject({ entityTitle: 'Stage questions', unreadCount: 1 });
    expect(legacy).not.toHaveProperty('questionIndex');
    expect(list.find((d) => d.questionIndex === 0)).toMatchObject({
      id: indexed.id,
      unreadCount: 0,
    });
    // The status filter excludes the indexed thread from the search results.
    const search = await call('GET', intentPath('/discussions/search'), {
      pathParameters,
      query: { q: 'Both choices agreed', status: 'resolved' },
    });
    expect(json(search).results[0].discussion).not.toHaveProperty('questionIndex');
  });

  it('keeps the old set and its unread history separate from both individual questions', async () => {
    const { projectId, intentId, questionId } = await seedIntent();
    const stageInstanceId = 'si-legacy';
    processStore.set(`EXEC#${intentId}/HUMAN#${questionId}`, {
      humanTaskId: questionId,
      stageInstanceId,
    });
    processStore.set(`EXEC#${intentId}/STAGE#${stageInstanceId}`, {
      stageInstanceId,
      stageId: 'requirement',
    });
    const pathParameters = { projectId, intentId };
    const open = (questionIndex) =>
      call('POST', intentPath('/discussions'), {
        pathParameters,
        body: { entityType: 'question', entityId: questionId, questionIndex },
      });
    await seedLegacyQuestionDiscussion(intentId, questionId);
    const second = json(await open(1));
    const first = json(await open(0));
    expect(json(await open())).toMatchObject({
      id: 'legacy-set',
      status: 'resolved',
      entityTitle: "Requirement's questions",
    });
    expect(json(await open(1)).id).toBe(second.id);
    const secondMessage = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
      pathParameters: { ...pathParameters, discussionId: second.id },
      body: { id: 'dm-eu-region', content: 'Europe' },
      sub: ADMIN_SUB,
    });
    expect(secondMessage.statusCode).toBe(201);
    const list = json(await call('GET', intentPath('/discussions'), { pathParameters }));
    expect(list).toHaveLength(3);
    expect(list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'legacy-set',
          entityTitle: "Requirement's questions",
          resolutionSummary: 'Both choices agreed',
          unreadCount: 1,
        }),
        expect.objectContaining({
          id: first.id,
          entityTitle: 'Which database?',
          questionIndex: 0,
          unreadCount: 0,
        }),
        expect.objectContaining({
          id: second.id,
          entityTitle: 'Which region?',
          questionIndex: 1,
          unreadCount: 1,
        }),
      ]),
    );
    const history = await call('GET', intentPath('/discussions/{discussionId}/messages'), {
      pathParameters: { ...pathParameters, discussionId: 'legacy-set' },
    });
    expect(json(history).messages).toMatchObject([{ content: 'Both choices agreed' }]);
    for (const q of ["Requirement's questions", 'Both choices agreed']) {
      const search = await call('GET', intentPath('/discussions/search'), {
        pathParameters,
        query: { q, status: 'resolved', entityType: 'question' },
      });
      expect(json(search).results).toMatchObject([
        { discussion: { id: 'legacy-set', entityTitle: "Requirement's questions" } },
      ]);
    }
    const reopened = await call('PUT', intentPath('/discussions/{discussionId}'), {
      pathParameters: { ...pathParameters, discussionId: 'legacy-set' },
      body: { status: 'open' },
    });
    expect(json(reopened)).toMatchObject({
      status: 'open',
      entityTitle: "Requirement's questions",
    });
    processStore.delete(`EXEC#${intentId}/STAGE#${stageInstanceId}`);
    expect(json(await open()).entityTitle).toBe('Stage questions');
    const marked = await call('PUT', intentPath('/discussions/{discussionId}/read'), {
      pathParameters: { ...pathParameters, discussionId: second.id },
      body: { lastReadAt: json(secondMessage).createdAt, lastReadMessageId: 'dm-eu-region' },
    });
    expect(marked.statusCode).toBe(200);
    const afterRead = json(await call('GET', intentPath('/discussions'), { pathParameters }));
    expect(Object.fromEntries(afterRead.map((d) => [d.id, d.unreadCount]))).toEqual({
      'legacy-set': 1,
      [first.id]: 0,
      [second.id]: 0,
    });
  });

  it('creates a thread anchored on a derived item (Artifact --HAS_ITEM--> Story)', async () => {
    const { projectId, intentId, itemId } = await seedIntent();

    const created = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'item', entityId: itemId, entityTitle: 'User logs in' },
    });
    expect(created.statusCode).toBe(200);
    expect(json(created).entityType).toBe('item');
    expect(json(created).entityId).toBe(itemId);
    // The Story vertex carries a title prop → resolved server-side.
    expect(json(created).entityTitle).toBe('User logs in');

    // Idempotent get-or-create: same item returns the same thread.
    const again = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'item', entityId: itemId },
    });
    expect(again.statusCode).toBe(200);
    expect(json(again).id).toBe(json(created).id);

    // The item thread lists under the intent.
    const list = await call('GET', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
    });
    expect(json(list).filter((d) => d.entityType === 'item')).toHaveLength(1);
  });

  it('rejects an item that belongs to a DIFFERENT intent', async () => {
    const a = await seedIntent();
    const b = await seedIntent();
    // b.itemId is real, but it hangs off intent b — not reachable from intent a.
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId: a.projectId, intentId: a.intentId },
      body: { entityType: 'item', entityId: b.itemId },
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects a SUPERSEDED item (re-derive retired it)', async () => {
    const { projectId, intentId, itemId } = await seedIntent();
    await g.V().has('Story', 'id', itemId).property('superseded_at', '2026-01-02T00:00:00Z').next();
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'item', entityId: itemId },
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects an item whose PARENT ARTIFACT was rewind-superseded', async () => {
    // The item row itself stays current (superseded_at=''), but the knowledge
    // graph hides items under a superseded parent — the anchor must too.
    const { projectId, intentId, artifactId, itemId } = await seedIntent();
    await g
      .V()
      .has('Artifact', 'id', artifactId)
      .property('superseded_at', '2026-01-02T00:00:00Z')
      .next();
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'item', entityId: itemId },
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects an item id that resolves to a non-item vertex', async () => {
    const { projectId, intentId, artifactId } = await seedIntent();
    // The artifact id is a real vertex under the intent, but it is NOT reachable
    // via Artifact --HAS_ITEM--> so the item anchor traversal must miss it.
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'item', entityId: artifactId },
    });
    expect(res.statusCode).toBe(404);
  });

  it('creates separate review-scoped threads per human validation gate id', async () => {
    const { projectId, intentId } = await seedIntent();

    const first = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'review', entityId: 'ht-review-1', entityTitle: 'Review stage-a' },
    });
    expect(first.statusCode).toBe(200);
    expect(json(first)).toMatchObject({
      entityType: 'review',
      entityId: 'ht-review-1',
      entityTitle: 'Review stage-a',
    });

    const second = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'review', entityId: 'ht-review-2', entityTitle: 'Review stage-b' },
    });
    expect(second.statusCode).toBe(200);
    expect(json(second).id).not.toBe(json(first).id);

    const again = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'review', entityId: 'ht-review-1', entityTitle: 'Review stage-a' },
    });
    expect(again.statusCode).toBe(200);
    expect(json(again).id).toBe(json(first).id);

    const messageId = 'dm-review-aaaaaaaa';
    const posted = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
      pathParameters: { projectId, intentId, discussionId: json(first).id },
      body: { id: messageId, content: 'Review feedback checkpoint' },
    });
    expect(posted.statusCode).toBe(201);

    const messages = await call('GET', intentPath('/discussions/{discussionId}/messages'), {
      pathParameters: { projectId, intentId, discussionId: json(first).id },
    });
    expect(messages.statusCode).toBe(200);
    expect(json(messages).messages.map((m) => m.content)).toContain('Review feedback checkpoint');

    const list = await call('GET', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
    });
    expect(json(list).filter((d) => d.entityType === 'review')).toHaveLength(2);

    const search = await call('GET', intentPath('/discussions/search'), {
      pathParameters: { projectId, intentId },
      query: { q: 'checkpoint', entityType: 'review' },
    });
    expect(search.statusCode).toBe(200);
    expect(json(search).results[0].discussion.id).toBe(json(first).id);
  });

  it('rejects a sprint entityType under an intent scope', async () => {
    const { projectId, intentId } = await seedIntent();
    const res = await call('POST', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      body: { entityType: 'sprint' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('posts + reads messages on an intent thread', async () => {
    const { projectId, intentId } = await seedIntent();
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );
    const msgId = `dm-${Date.now()}-aaaa`;
    const posted = await call('POST', intentPath(`/discussions/{discussionId}/messages`), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { id: msgId, content: 'hello intent' },
    });
    expect(posted.statusCode).toBe(201);

    const msgs = await call('GET', intentPath(`/discussions/{discussionId}/messages`), {
      pathParameters: { projectId, intentId, discussionId: created.id },
    });
    expect(json(msgs).messages.map((m) => m.content)).toContain('hello intent');
  });

  it("labels notification events with the intent's own project, not the URL's", async () => {
    const { EventBridgeClient, PutEventsCommand } = await import('@aws-sdk/client-eventbridge');
    const ebMock = mockClient(EventBridgeClient);
    ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
    vi.stubEnv('NOTIFICATION_EVENT_BUS', 'bus-test');
    try {
      const { projectId, intentId } = await seedIntent();
      // A different project id in the path: authorisation follows the intent.
      const path = { projectId: randomUUID(), intentId };
      const created = json(
        await call('POST', intentPath('/discussions'), {
          pathParameters: path,
          body: { entityType: 'intent' },
        }),
      );
      const posted = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: { ...path, discussionId: created.id },
        body: { id: 'dm-attrib-aaaaaaaa', content: 'hello' },
      });
      expect(posted.statusCode).toBe(201);
      const resolved = await call('PUT', intentPath('/discussions/{discussionId}'), {
        pathParameters: { ...path, discussionId: created.id },
        body: { status: 'resolved', resolutionSummary: 'done' },
      });
      expect(resolved.statusCode).toBe(200);

      const events = ebMock
        .commandCalls(PutEventsCommand)
        .map((c) => c.args[0].input.Entries[0])
        .map((e) => ({ type: e.DetailType, projectId: JSON.parse(e.Detail).projectId }));
      expect(events).toEqual([
        { type: 'discussion.message', projectId },
        { type: 'discussion.resolved', projectId },
      ]);
    } finally {
      ebMock.restore();
    }
  });

  it('gives notification events ids unique across threads and resolves', async () => {
    const { EventBridgeClient, PutEventsCommand } = await import('@aws-sdk/client-eventbridge');
    const ebMock = mockClient(EventBridgeClient);
    ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0 });
    vi.stubEnv('NOTIFICATION_EVENT_BUS', 'bus-test');
    try {
      const { projectId, intentId } = await seedIntent();
      const path = { projectId, intentId };
      const thread = async (entityId) =>
        json(
          await call('POST', intentPath('/discussions'), {
            pathParameters: path,
            body: { entityType: 'review', entityId, entityTitle: entityId },
          }),
        ).id;
      const [a, b] = [await thread('ht-review-1'), await thread('ht-review-2')];
      expect(a).not.toBe(b);
      // The same client message id in two threads.
      for (const discussionId of [a, b]) {
        const posted = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
          pathParameters: { ...path, discussionId },
          body: { id: 'dm-shared-aaaaaaaa', content: 'hello' },
        });
        expect(posted.statusCode).toBe(201);
      }
      const setStatus = (status) =>
        call('PUT', intentPath('/discussions/{discussionId}'), {
          pathParameters: { ...path, discussionId: a },
          body: { status, resolutionSummary: 'done' },
        });
      // A repeated resolve is not a new occurrence; reopen + resolve is.
      for (const status of ['resolved', 'resolved', 'open', 'resolved']) {
        vi.advanceTimersByTime(1000);
        expect((await setStatus(status)).statusCode).toBe(200);
      }

      const events = ebMock
        .commandCalls(PutEventsCommand)
        .map((c) => c.args[0].input.Entries[0])
        .map((e) => ({ type: e.DetailType, eventId: JSON.parse(e.Detail).eventId }));
      expect(events.filter((e) => e.type === 'discussion.message')).toEqual([
        { type: 'discussion.message', eventId: `${a}:dm-shared-aaaaaaaa` },
        { type: 'discussion.message', eventId: `${b}:dm-shared-aaaaaaaa` },
      ]);
      const resolves = events.filter((e) => e.type === 'discussion.resolved');
      expect(resolves).toHaveLength(2);
      expect(new Set(resolves.map((e) => e.eventId)).size).toBe(2);
    } finally {
      ebMock.restore();
    }
  });

  describe('attachments in intent messages and Quorum', () => {
    it('reads only attachment identities, excluding text-only and redacted messages in the graph', async () => {
      const { fetchDiscussionAttachmentMessages } = await import('../data-access.js');
      await g
        .addV('Discussion')
        .property('id', 'attachment-projection')
        .property('intent_id', 'i1')
        .next();
      for (const [id, redacted] of [
        ['shared', undefined],
        ['hidden-string', 'true'],
        ['hidden-boolean', true],
        ['text-only', undefined],
      ]) {
        await seedMessage(
          'attachment-projection',
          'i1',
          { id, content: 'long body '.repeat(1000) },
          'intent_id',
        );
        let message = g.V().has('DiscussionMessage', 'id', id);
        if (id !== 'text-only')
          message = message.property(
            'attachments',
            JSON.stringify([{ kind: 'artifact', artifactId: 'a1', versionId: 'v1' }]),
          );
        if (redacted !== undefined) message = message.property('redacted', redacted);
        await message.next();
      }
      const rows = await fetchDiscussionAttachmentMessages(g, 'i1', 'attachment-projection');
      expect(rows).toHaveLength(1);
      expect([...rows[0].keys()].toSorted()).toEqual(['attachments', 'id']);
      expect(rows[0].get('id')).toEqual(['shared']);
      expect(
        await fetchDiscussionAttachmentMessages(g, 'another-intent', 'attachment-projection'),
      ).toEqual([]);
    });
    beforeEach(() => {
      vi.stubEnv('ARTIFACTS_BUCKET', 'discussion-files');
      s3Mock.on(PutObjectTaggingCommand).resolves({});
      s3Mock.on(ListObjectVersionsCommand).resolves({ Versions: [], DeleteMarkers: [] });
      // Persist transaction writes for the HTTP/graph path. The shared store suite
      // separately exercises conditional transactions with a compare-and-swap fake.
      ddbMock.on(TransactWriteCommand).callsFake(async ({ TransactItems }) => {
        for (const { Put } of TransactItems) {
          if (Put) processStore.set(`${Put.Item.pk}/${Put.Item.sk}`, structuredClone(Put.Item));
        }
        return {};
      });
      agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
        response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
      });
    });

    const openThread = async () => {
      const seeded = await seedIntent();
      const response = await call('POST', intentPath('/discussions'), {
        pathParameters: seeded,
        body: { entityType: 'intent' },
      });
      expect(response.statusCode).toBe(200);
      return { ...seeded, discussionId: json(response).id };
    };

    const prepareFile = async () => {
      const path = await openThread();
      const attachmentId = randomUUID();
      const file = {
        attachmentId,
        filename: 'notes.pdf',
        mimeType: 'application/pdf',
        extension: '.pdf',
        size: 10,
        status: 'ready',
        references: 0,
        uploadedBy: MEMBER_SUB,
        uploadedAt: NOW.toISOString(),
        abandonedAt: new Date('2100-01-01').getTime(),
        s3Key: `discussion-attachments/committed/${path.intentId}/${path.discussionId}/${attachmentId}.pdf`,
        s3VersionId: 'committed-v1',
      };
      const recordKey = `EXEC#${path.intentId}/DISCUSSION_ATTACHMENTS#${path.discussionId}`;
      processStore.set(recordKey, {
        pk: `EXEC#${path.intentId}`,
        sk: `DISCUSSION_ATTACHMENTS#${path.discussionId}`,
        projectId: path.projectId,
        intentId: path.intentId,
        discussionId: path.discussionId,
        revision: 1,
        files: [file],
      });
      const body = {
        id: 'dm-files-message',
        content: '',
        mentions: [ADMIN_SUB],
        attachments: [{ kind: 'file', attachmentId, versionId: 'committed-v1' }],
      };
      return { path, body, file, recordKey };
    };

    const shareFile = async () => {
      const { path, body, file, recordKey } = await prepareFile();
      const response = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: path,
        body,
      });
      expect(response.statusCode).toBe(201);
      return { path, body, file, recordKey, message: json(response) };
    };

    const ask = (path, requestId = 'assist-with-files') =>
      call('POST', intentPath('/discussions/{discussionId}/assist'), {
        pathParameters: path,
        body: { requestId, command: 'ask', agentCli: 'kiro' },
      });

    const lastPayload = () =>
      JSON.parse(
        Buffer.from(
          agentcoreMock.commandCalls(InvokeAgentRuntimeCommand).at(-1).args[0].input.payload,
        ).toString('utf8'),
      );

    it('persists file-only messages, retains once, and echoes retries without duplicate notifications', async () => {
      vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
      vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://ws.example.com');
      connectionItems = [
        { connectionId: 'admin-connection', userId: ADMIN_SUB, tokenExp: nowSec() + 3600 },
      ];
      const { path, body, file, recordKey, message } = await shareFile();
      expect(message).toMatchObject({
        content: '',
        attachments: [{ ...body.attachments[0], filename: 'notes.pdf' }],
      });
      expect(message.attachments[0]).not.toHaveProperty('s3Key');
      const claimKey = `EXEC#${path.intentId}/DISCUSSION_FILES#${path.discussionId}#${body.id}`;
      expect(processStore.get(claimKey).state).toBe('complete');
      expect(processStore.get(recordKey).files[0]).toMatchObject({
        references: 1,
        published: true,
      });
      expect(s3Mock.commandCalls(PutObjectTaggingCommand)[0].args[0].input).toMatchObject({
        Key: file.s3Key,
        VersionId: file.s3VersionId,
        Tagging: { TagSet: [{ Key: 'retention', Value: 'retained' }] },
      });
      const notifications = apiMock
        .commandCalls(PostToConnectionCommand)
        .map((entry) => JSON.parse(entry.args[0].input.Data.toString()));
      expect(notifications).toContainEqual(
        expect.objectContaining({
          type: 'discussion.mention',
          excerpt: 'notes.pdf',
        }),
      );
      const sends = notifications.length;
      for (const forgetGuard of [false, true]) {
        if (forgetGuard) lockStore.delete(`msg:${path.discussionId}:${body.id}`);
        const response = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
          pathParameters: path,
          body,
        });
        expect(response.statusCode).toBe(200);
        expect(json(response).attachments).toEqual(message.attachments);
      }
      expect(processStore.get(recordKey).files[0].references).toBe(1);
      expect(s3Mock.commandCalls(PutObjectTaggingCommand)).toHaveLength(1);
      expect(apiMock.commandCalls(PostToConnectionCommand)).toHaveLength(sends);
      const messages = json(
        await call('GET', intentPath('/discussions/{discussionId}/messages'), {
          pathParameters: path,
        }),
      ).messages;
      expect(messages).toHaveLength(1);
    });

    it('rejects a reused message ID with different attachments even after the guard expires', async () => {
      const { path, body, file, recordKey } = await shareFile();
      const otherAttachmentId = randomUUID();
      processStore.get(recordKey).files.push({
        ...file,
        attachmentId: otherAttachmentId,
        s3Key: file.s3Key.replace(file.attachmentId, otherAttachmentId),
      });
      for (const forgetGuard of [false, true]) {
        if (forgetGuard) lockStore.delete(`msg:${path.discussionId}:${body.id}`);
        const response = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
          pathParameters: path,
          body: {
            ...body,
            attachments: [{ ...body.attachments[0], attachmentId: otherAttachmentId }],
          },
        });
        expect(response.statusCode).toBe(409);
        expect(json(response).reason).toBe('duplicate_message_id');
      }
    });

    it('retries the same message after a failed file publication and expired send lock', async () => {
      const { path, body, file, recordKey } = await prepareFile();
      s3Mock.on(PutObjectTaggingCommand).rejectsOnce(new Error('S3 temporarily unavailable'));
      const failed = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: path,
        body,
      });
      expect(failed.statusCode).toBe(500);
      expect(processStore.get(recordKey).files[0]).toMatchObject({
        references: 1,
        status: 'ready',
      });
      s3Mock.on(PutObjectTaggingCommand).resolves({});
      lockStore.get(`msg:${path.discussionId}:${body.id}`).expiresAt = nowSec() - 1;
      const sent = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: path,
        body,
      });
      expect(sent.statusCode).toBe(201);
      expect(json(sent).attachments).toEqual([
        expect.objectContaining({ attachmentId: file.attachmentId }),
      ]);
    });

    it('dispatches retained files with their exact version and originating message', async () => {
      const { path, file, body } = await shareFile();
      expect((await ask(path)).statusCode).toBe(202);
      expect(lastPayload()).toMatchObject({
        command: 'discussion-assist-files-start',
        discussionFileContext: {
          files: [
            { attachmentId: file.attachmentId, s3VersionId: file.s3VersionId, messageId: body.id },
          ],
          omitted: [],
          hasArtifactReferences: false,
        },
      });
    });

    it('preserves every message association when a file is shared more than once', async () => {
      const { path, body, file } = await shareFile();
      const second = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: path,
        body: { ...body, id: 'dm-second-file-share' },
      });
      expect(second.statusCode).toBe(201);
      expect((await ask(path)).statusCode).toBe(202);
      const files = lastPayload().discussionFileContext.files;
      expect(files).toHaveLength(1);
      expect(files[0].attachmentId).toBe(file.attachmentId);
      expect(files[0].messageIds.sort()).toEqual([body.id, 'dm-second-file-share'].sort());
    });

    it('uses attachment-aware dispatch for missing files so Quorum can report the omission', async () => {
      const { path, recordKey } = await shareFile();
      processStore.delete(recordKey);
      expect((await ask(path)).statusCode).toBe(202);
      expect(lastPayload()).toMatchObject({
        command: 'discussion-assist-files-start',
        discussionFileContext: { files: [], omitted: ['notes.pdf'] },
      });
    });

    it('uses attachment-aware dispatch for artifact-only messages and preserves their pinned version', async () => {
      const path = await openThread();
      const pinnedResponse = await call(
        'POST',
        intentPath('/discussions/{discussionId}/artifact-references'),
        {
          pathParameters: path,
          body: { artifactId: path.artifactId, versionId: 'current' },
        },
      );
      expect(pinnedResponse.statusCode).toBe(200);
      const pinned = json(pinnedResponse);
      expect(pinned.versionId).not.toBe('current');
      const posted = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: path,
        body: { id: 'dm-artifact-message', attachments: [pinned] },
      });
      expect(posted.statusCode).toBe(201);
      expect(json(posted).attachments).toEqual([pinned]);
      expect((await ask(path)).statusCode).toBe(202);
      expect(lastPayload()).toMatchObject({
        command: 'discussion-assist-files-start',
        discussionFileContext: { files: [], omitted: [], hasArtifactReferences: true },
      });
    });

    it('ignores attachments on redacted messages', async () => {
      const { path, body } = await shareFile();
      const redacted = await call(
        'POST',
        intentPath('/discussions/{discussionId}/messages/{messageId}/redact'),
        {
          pathParameters: { ...path, messageId: body.id },
          sub: ADMIN_SUB,
        },
      );
      expect(redacted.statusCode).toBe(200);
      expect((await ask(path)).statusCode).toBe(202);
      expect(lastPayload()).toMatchObject({
        command: 'discussion-assist-start',
        discussionFileContext: { files: [], omitted: [], hasArtifactReferences: false },
      });
    });

    it('fails the persisted Quorum message without invoking a runtime when the intent is being deleted', async () => {
      const { path } = await shareFile();
      processStore.get(`EXEC#${path.intentId}/META`).discussionAttachmentsClosed = true;
      const response = await ask(path);
      expect(response.statusCode).toBe(202);
      expect(json(response).message.assistStatus).toBe('failed');
      expect(json(response).message.content).toContain('intent is being deleted');
      expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(0);
    });

    it.each(['response', 'exception'])(
      'explains unsupported runtimes (%s) and retries the same Quorum message',
      async (mode) => {
        const { path } = await shareFile();
        if (mode === 'exception') {
          agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(
            Object.assign(new Error('Received error (400) from runtime.'), {
              name: 'RuntimeClientError',
            }),
          );
        } else {
          agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
            response: {
              transformToString: async () =>
                JSON.stringify({ error: 'Unknown command: discussion-assist-files-start' }),
            },
          });
        }
        const failed = json(await ask(path)).message;
        expect(failed.assistStatus).toBe('failed');
        expect(failed.content).toContain('updated runtime environment');
        const stored = json(
          await call('GET', intentPath('/discussions/{discussionId}/messages'), {
            pathParameters: path,
          }),
        ).messages.find((message) => message.id === failed.id);
        expect(stored).toMatchObject({ assistStatus: 'failed', content: failed.content });
        agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
          response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
        });
        const retried = json(await ask(path)).message;
        expect(retried).toMatchObject({ id: failed.id, assistStatus: 'running' });
        expect(lastPayload().command).toBe('discussion-assist-files-start');
      },
    );

    it.each([{ ok: false, reason: 'runtime busy' }, { error: 'unavailable' }])(
      'marks rejected runtime responses failed (%j)',
      async (result) => {
        const { path } = await shareFile();
        agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
          response: { transformToString: async () => JSON.stringify(result) },
        });
        const response = await ask(path);
        expect(response.statusCode).toBe(202);
        expect(json(response).message.assistStatus).toBe('failed');
        if (result.reason) expect(json(response).message.content).toContain('Reason: runtime busy');
        expect(json(response).message.content).not.toContain('updated runtime environment');
      },
    );
  });

  it('starts Quorum assist on an intent thread and invokes AgentCore with the discussion session', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
    });
    const forbiddenCredentialValue = 'personal-kiro-secret';
    credentialMetadataHandler = () => ({
      ok: true,
      bindings: {
        bedrock: { provider: 'bedrock', source: 'platform' },
        kiro: {
          provider: 'kiro',
          source: 'user',
          userId: MEMBER_SUB,
          value: forbiddenCredentialValue,
        },
      },
    });
    const { projectId, intentId } = await seedIntent();
    processStore.set(`EXEC#${intentId}/META`, {
      pk: `EXEC#${intentId}`,
      sk: 'META',
      projectId,
      environment: {
        runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
        runtimeEndpoint: 'revision_r_1',
      },
    });
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );

    const res = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: {
        requestId: 'assist-request-1',
        command: 'summarize',
        instructions: 'Focus on decisions',
        agentCli: 'kiro',
      },
    });
    expect(res.statusCode).toBe(202);
    const body = json(res);
    expect(body.message).toMatchObject({
      requestId: 'assist-request-1',
      authorType: 'agent',
      authorName: 'Quorum',
      command: 'summarize',
      requestedBy: MEMBER_SUB,
      assistStatus: 'running',
      discussionId: created.id,
      sprintId: intentId,
    });

    const invoke = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
    expect(invoke).toMatchObject({
      agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
      qualifier: 'revision_r_1',
    });
    expect(invoke.runtimeSessionId.startsWith(`aidlc-discuss-${intentId}-${created.id}`)).toBe(
      true,
    );
    expect(invoke.runtimeSessionId.length).toBeGreaterThanOrEqual(33);
    const executionRead = ddbMock
      .commandCalls(GetCommand)
      .find(
        (entry) =>
          entry.args[0].input.TableName === PROCESS_TABLE && !entry.args[0].input.ConsistentRead,
      );
    expect(executionRead.args[0].input).not.toHaveProperty('ConsistentRead');
    const payload = JSON.parse(Buffer.from(invoke.payload).toString('utf8'));
    expect(payload).toMatchObject({
      command: 'discussion-assist-start',
      projectId,
      intentId,
      discussionId: created.id,
      requestId: 'assist-request-1',
      assistCommand: 'summarize',
      instructions: 'Focus on decisions',
      requestedCli: 'kiro',
      credentialBinding: {
        provider: 'kiro',
        source: 'user',
        userId: MEMBER_SUB,
      },
    });
    expect(typeof payload.agentCredentialGrant).toBe('string');
    expect(payload.agentSandbox).toMatchObject({ enabled: false });
    expect(payload).not.toHaveProperty('gatewayGrant');
    expect(JSON.stringify(payload)).not.toContain(forbiddenCredentialValue);

    const again = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { requestId: 'assist-request-1', command: 'summarize' },
    });
    expect(again.statusCode).toBe(202);
    expect(json(again).message.id).toBe(body.message.id);
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(1);
  });

  it('attaches a short-lived discussion gateway grant only when the Gateway is enabled', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
    });
    credentialMetadataHandler = () => ({
      ok: true,
      bindings: { kiro: { provider: 'kiro', source: 'user', userId: MEMBER_SUB } },
    });
    const { projectId, intentId } = await seedIntent();
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );
    const issuer = vi.fn(async () => 'gateway-grant-token');
    __setGatewayGrantIssuer(issuer);
    try {
      const res = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
        pathParameters: { projectId, intentId, discussionId: created.id },
        body: { requestId: 'assist-request-gateway', command: 'summarize', agentCli: 'kiro' },
      });
      expect(res.statusCode).toBe(202);
    } finally {
      __setGatewayGrantIssuer(null);
    }
    expect(issuer).toHaveBeenCalledWith(
      { mode: 'discussion', projectId, intentId, executionId: intentId },
      { ttlSeconds: 600 },
    );
    const calls = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand);
    const payload = JSON.parse(Buffer.from(calls.at(-1).args[0].input.payload).toString('utf8'));
    expect(payload.gatewayGrant).toBe('gateway-grant-token');
  });

  it('authorizes a started intent assist with the pinned binding, not the caller binding', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
    });
    const { projectId, intentId } = await seedIntent();
    processStore.set(`EXEC#${intentId}/META`, {
      projectId,
      status: 'RUNNING',
      agentCli: 'kiro',
      credentialBinding: {
        provider: 'kiro',
        source: 'user',
        userId: 'starter-user',
      },
    });
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );

    const res = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: {
        requestId: 'assist-request-pinned',
        command: 'summarize',
      },
    });

    expect(res.statusCode).toBe(202);
    const invoke = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
    const payload = JSON.parse(Buffer.from(invoke.payload).toString('utf8'));
    expect(payload.credentialBinding).toEqual({
      provider: 'kiro',
      source: 'user',
      userId: 'starter-user',
    });
    expect(
      verifyAgentCredentialGrant(payload.agentCredentialGrant, 'g'.repeat(48), {
        now: () => NOW.getTime(),
      }).bindings,
    ).toEqual([
      {
        provider: 'kiro',
        source: 'user',
        userId: 'starter-user',
      },
    ]);
    expect(ssmMock.commandCalls(GetParametersCommand)).toHaveLength(0);
  });

  it('requires an explicit CLI for a DRAFT assist before creating a Quorum message', async () => {
    const { projectId, intentId } = await seedIntent();
    processStore.set(`EXEC#${intentId}/META`, {
      projectId,
      status: 'DRAFT',
      agentCli: null,
      credentialBinding: null,
    });
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );

    const res = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: {
        requestId: 'assist-request-no-cli',
        command: 'summarize',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(json(res)).toMatchObject({
      error: 'Select an agent CLI before requesting Quorum assist',
      code: 'agent_cli_required',
    });
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(0);
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);

    const messages = await call('GET', intentPath('/discussions/{discussionId}/messages'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
    });
    expect(json(messages).messages).toEqual([]);
  });

  it('accepts ask as the free-form Quorum assist command', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
    });
    const { projectId, intentId } = await seedIntent();
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );

    const res = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: {
        requestId: 'assist-request-ask',
        command: 'ask',
        instructions: 'Check the risks',
        agentCli: 'kiro',
      },
    });
    expect(res.statusCode).toBe(202);
    expect(json(res).message).toMatchObject({
      command: 'ask',
      assistStatus: 'running',
      content: 'Quorum is thinking...',
    });

    const invoke = agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)[0].args[0].input;
    const payload = JSON.parse(Buffer.from(invoke.payload).toString('utf8'));
    expect(payload).toMatchObject({
      assistCommand: 'ask',
      instructions: 'Check the risks',
    });
  });

  it('marks the Quorum message failed when AgentCore invoke fails', async () => {
    agentcoreMock.on(InvokeAgentRuntimeCommand).rejects(new Error('runtime unavailable'));
    const { projectId, intentId } = await seedIntent();
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );

    const res = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { requestId: 'assist-request-failed', command: 'brainstorm', agentCli: 'kiro' },
    });
    expect(res.statusCode).toBe(202);
    expect(json(res).message.assistStatus).toBe('failed');

    const stored = json(
      await call('GET', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: { projectId, intentId, discussionId: created.id },
      }),
    ).messages[0];
    expect(stored.assistStatus).toBe('failed');
    expect(stored.content).toContain('Quorum could not brainstorm');

    agentcoreMock.reset();
    agentcoreMock.on(InvokeAgentRuntimeCommand).resolves({
      response: { transformToString: async () => JSON.stringify({ ok: true, accepted: true }) },
    });
    const retry = await call('POST', intentPath('/discussions/{discussionId}/assist'), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { requestId: 'assist-request-failed', command: 'brainstorm', agentCli: 'kiro' },
    });
    expect(retry.statusCode).toBe(202);
    expect(json(retry).message.id).toBe(stored.id);
    expect(json(retry).message.assistStatus).toBe('running');
    expect(agentcoreMock.commandCalls(InvokeAgentRuntimeCommand)).toHaveLength(1);
  });

  it('issues an intent + project scope realtime token for a member', async () => {
    const { projectId, intentId } = await seedIntent();
    const res = await call('POST', intentPath('/realtime-token'), {
      pathParameters: { projectId, intentId },
    });
    expect(res.statusCode).toBe(200);
    expect(json(res).scopes).toEqual(
      expect.arrayContaining([`intent:${intentId}`, `project:${projectId}`]),
    );
  });

  it('denies a non-member', async () => {
    const { projectId, intentId } = await seedIntent();
    const res = await call('GET', intentPath('/discussions'), {
      pathParameters: { projectId, intentId },
      sub: OUTSIDER_SUB,
    });
    expect(res.statusCode).toBe(403);
  });

  it('resolves + reopens an intent thread (scope-neutral status write)', async () => {
    const { projectId, intentId } = await seedIntent();
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );
    const resolved = await call('PUT', intentPath(`/discussions/{discussionId}`), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { status: 'resolved', resolutionSummary: 'done' },
    });
    expect(resolved.statusCode).toBe(200);
    expect(json(resolved).status).toBe('resolved');

    const reopened = await call('PUT', intentPath(`/discussions/{discussionId}`), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { status: 'open' },
    });
    expect(json(reopened).status).toBe('open');
  });

  it('redacts an intent-thread message (admin) targeting the intent scope', async () => {
    const { projectId, intentId } = await seedIntent();
    const created = json(
      await call('POST', intentPath('/discussions'), {
        pathParameters: { projectId, intentId },
        body: { entityType: 'intent' },
      }),
    );
    const msgId = `dm-${Date.now()}-redact`;
    await call('POST', intentPath(`/discussions/{discussionId}/messages`), {
      pathParameters: { projectId, intentId, discussionId: created.id },
      body: { id: msgId, content: 'secret' },
    });
    const redacted = await call(
      'POST',
      intentPath(`/discussions/{discussionId}/messages/{messageId}/redact`),
      {
        pathParameters: { projectId, intentId, discussionId: created.id, messageId: msgId },
        sub: ADMIN_SUB,
      },
    );
    expect(redacted.statusCode).toBe(200);
    expect(json(redacted).redacted).toBe(true);
    expect(json(redacted).content).not.toBe('secret');
  });

  describe('mention notifications', () => {
    const BYSTANDER_SUB = 'bystander-user';

    const mentionCalls = () =>
      apiMock
        .commandCalls(PostToConnectionCommand)
        .map((c) => ({
          connectionId: c.args[0].input.ConnectionId,
          payload: JSON.parse(c.args[0].input.Data),
        }))
        .filter((c) => c.payload.type === 'discussion.mention');

    const openThread = async ({ projectId, intentId }, body) =>
      json(
        await call('POST', intentPath('/discussions'), {
          pathParameters: { projectId, intentId },
          body,
        }),
      );

    beforeEach(() => {
      vi.stubEnv('CONNECTIONS_TABLE', CONNECTIONS_TABLE);
      vi.stubEnv('WEBSOCKET_ENDPOINT', 'https://fake.execute-api.eu-west-1.amazonaws.com/ws');
      connectionItems = [
        { connectionId: 'conn-admin', userId: ADMIN_SUB, tokenExp: nowSec() + 300 },
        { connectionId: 'conn-author', userId: MEMBER_SUB, tokenExp: nowSec() + 300 },
        { connectionId: 'conn-bystander', userId: BYSTANDER_SUB, tokenExp: nowSec() + 300 },
      ];
    });

    it('tells the mentioned user which project and intent the thread lives in', async () => {
      const seeded = await seedIntent();
      const { projectId, intentId } = seeded;
      // A third member who is not mentioned must not be notified.
      await g
        .addV('User')
        .property('id', BYSTANDER_SUB)
        .property('email', `${BYSTANDER_SUB}@example.com`)
        .next();
      await g
        .V()
        .has('Project', 'id', projectId)
        .as('p')
        .V()
        .has('User', 'id', BYSTANDER_SUB)
        .as('u')
        .addE('HAS_MEMBER')
        .property('role', 'member')
        .from_('p')
        .to('u')
        .next();
      const thread = await openThread(seeded, { entityType: 'intent' });

      const res = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: { projectId, intentId, discussionId: thread.id },
        body: {
          id: 'dm-1-intentmention',
          content: 'ping @admin and @me',
          mentions: [ADMIN_SUB, MEMBER_SUB],
        },
      });
      expect(res.statusCode).toBe(201);

      // Only the mentioned admin: not the author's self-mention, not the bystander.
      const calls = mentionCalls();
      expect(calls.map((c) => c.connectionId)).toEqual(['conn-admin']);
      // Exact shape: the seven existing fields plus exactly four location keys.
      expect(calls[0].payload).toEqual({
        action: 'notification',
        type: 'discussion.mention',
        sprintId: intentId,
        discussionId: thread.id,
        messageId: 'dm-1-intentmention',
        byName: `${MEMBER_SUB}@example.com`,
        excerpt: 'ping @admin and @me',
        projectId,
        intentId,
        entityType: 'intent',
        entityId: intentId,
      });
    });

    it('reports the anchor of an artifact thread', async () => {
      const seeded = await seedIntent();
      const { projectId, intentId, artifactId } = seeded;
      const thread = await openThread(seeded, { entityType: 'artifact', entityId: artifactId });

      const res = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: { projectId, intentId, discussionId: thread.id },
        body: { id: 'dm-1-artifactmention', content: 'see @admin', mentions: [ADMIN_SUB] },
      });
      expect(res.statusCode).toBe(201);

      const calls = mentionCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].payload).toMatchObject({
        projectId,
        intentId,
        entityType: 'artifact',
        entityId: artifactId,
      });
    });

    it('names the project the membership check resolved, not the one in the path', async () => {
      const seeded = await seedIntent();
      const { projectId, intentId } = seeded;
      const thread = await openThread(seeded, { entityType: 'intent' });

      const res = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: {
          projectId: 'some-other-project',
          intentId,
          discussionId: thread.id,
        },
        body: { id: 'dm-1-pathmention', content: 'hi @admin', mentions: [ADMIN_SUB] },
      });
      expect(res.statusCode).toBe(201);

      const calls = mentionCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].payload.projectId).toBe(projectId);
      expect(calls[0].payload.intentId).toBe(intentId);
    });

    it('sends no notification for a message without mentions', async () => {
      const seeded = await seedIntent();
      const { projectId, intentId } = seeded;
      const thread = await openThread(seeded, { entityType: 'intent' });

      const res = await call('POST', intentPath('/discussions/{discussionId}/messages'), {
        pathParameters: { projectId, intentId, discussionId: thread.id },
        body: { id: 'dm-1-nomention01', content: 'nobody in particular' },
      });
      expect(res.statusCode).toBe(201);
      expect(mentionCalls()).toEqual([]);
    });
  });
});
