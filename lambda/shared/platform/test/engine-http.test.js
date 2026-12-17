import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import http from 'node:http';
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { createDatabase } from '../postgres/database.js';
import { createPlatform } from '../index.js';
import { createEngineDataHttp } from '../engine-store-http.js';
import { createHttpEngineDataInvoke } from '../../../agentcore/engine-data-http.js';
import {
  createRemoteProcessStore,
  createRemoteGraphAccess,
} from '../../../agentcore/engine-data-client.js';
import { issueGatewayGrant } from '../../gateway-grant.js';
import { stageInstanceId } from '../../v2-execution-plan.js';
import { ENGINE_DATA_STORE_METHODS } from '../../engine-data-ops.js';
import { buildSteeringRow } from '../../v2-process-keys.js';
import { artifactSnapshotHash } from '../../artifact-identity.js';
import { createPostgresDiscussionRepository } from '../postgres/discussions.js';
import {
  DISCUSSION_MAX_MESSAGE_CONTENT,
  DISCUSSION_MAX_ANCHOR_CONTENT,
} from '../../engine-data/discussion-context.js';

let pool, platform, server, origin;
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const keyId = 'local-http-contract-key';
const audit = vi.fn();
const writeFiles = vi.fn();
const writeSteering = vi.fn();
const writeArchives = vi.fn();
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'none',
    },
  });
  const handler = createEngineDataHttp({
    execution: platform.execution,
    knowledge: {
      ...platform.knowledge,
      ingestCodeFiles: (...args) => writeFiles(...args),
      linkSteeringInfluences: (...args) => writeSteering(...args),
      supersedeArtifacts: (...args) => writeArchives(...args),
    },
    discussions: platform.discussions,
    publicKeyFor: async (id) => (id === keyId ? keys.publicKey : null),
    isRetired: platform.grants.isRetired,
    audit,
  });
  server = http.createServer(async (req, res) => {
    const response = await handler(
      new Request(`${origin}/engine-data`, {
        method: req.method,
        headers: req.headers,
        ...(req.method === 'POST' ? { body: req, duplex: 'half' } : {}),
      }),
    );
    res.writeHead(response.status, response.headers);
    res.end(response.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => {
  audit.mockClear();
  writeFiles
    .mockReset()
    .mockImplementation((...args) => platform.knowledge.ingestCodeFiles(...args));
  writeSteering
    .mockReset()
    .mockImplementation((...args) => platform.knowledge.linkSteeringInfluences(...args));
  writeArchives
    .mockReset()
    .mockImplementation((...args) => platform.knowledge.supersedeArtifacts(...args));
});
afterAll(async () => {
  server?.closeAllConnections();
  if (server)
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  await pool?.end();
});

const issue = (scope, grantId = randomUUID()) =>
  issueGatewayGrant(scope, {
    keyId,
    sign: async (bytes) => sign('sha256', bytes, keys.privateKey),
    randomId: () => grantId,
    ttlSeconds: 60,
  });
const invokeGraph = (event) =>
  createHttpEngineDataInvoke({
    endpoint: `${origin}/engine-data`,
    allowLoopbackHttp: true,
  })(event);
const openGraph = (token, scope = {}) =>
  createRemoteGraphAccess({ invoke: invokeGraph, grant: () => token })(scope);
const graphFixture = async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  const ownership = {
    orchestratorRunId: 'run-a',
    stageCallbackId: 'cb-a',
    stageInstanceId: stageInstanceId('workflow@1', 'code', 'api', 0),
  };
  await platform.knowledge.createProject({
    projectId: scope.projectId,
    name: 'Signed graph',
    settings: { agentCli: 'kiro', cliModels: { kiro: 'contract-model' } },
  });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Scoped worker graph' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    workflowId: 'workflow',
    workflowVersion: 1,
    status: 'RUNNING',
    orchestratorRunId: 'run-a',
  });
  await platform.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership,
    stageId: 'code',
  });
  await platform.execution.putStage({
    executionId: scope.intentId,
    ownership,
    stageInstanceId: ownership.stageInstanceId,
    stageId: 'code',
    stageCallbackId: 'cb-a',
    sectionIndex: 0,
    unitSlug: 'api',
    state: 'RUNNING',
  });
  const grantId = randomUUID();
  const token = await issue(
    {
      ...scope,
      executionId: scope.intentId,
      mode: 'stage',
      stageId: 'code',
      unitSlug: 'api',
      sectionIndex: 0,
      orchestratorRunId: 'run-a',
      stageCallbackId: 'cb-a',
    },
    grantId,
  );
  return { scope, ownership, token, grantId, graph: await openGraph(token) };
};
const fileBatch = {
  repository: 'fixture/repository',
  commitRef: 'a'.repeat(40),
  files: [{ filePath: 'src/app.js', summary: 'Recorded implementation' }],
};

const discussionFixture = async () => {
  const f = await graphFixture();
  const userId = await platform.identities.resolve({
    issuer: 'https://discussion-contract.invalid',
    subject: randomUUID(),
  });
  await platform.membership.change({
    spaceId: f.scope.projectId,
    userId,
    actorId: userId,
    role: 'owner',
    action: 'space-created',
  });
  const grantId = randomUUID();
  const token = await issue({ ...f.scope, mode: 'discussion' }, grantId);
  const timestamp = new Date().toISOString();
  return {
    ...f,
    stageToken: f.token,
    token,
    grantId,
    author: { userId, displayName: 'Collaborator' },
    writer: createPostgresDiscussionRepository(pool, { clock: () => timestamp }),
    graph: await openGraph(token),
  };
};

const loopBackFixture = async () => {
  const f = await graphFixture();
  const reviewOwner = {
    ...f.ownership,
    stageInstanceId: stageInstanceId('workflow@1', 'review', 'api', 0),
    stageCallbackId: 'review-callback',
  };
  await platform.execution.claimStageAttempt({
    executionId: f.scope.intentId,
    ownership: reviewOwner,
    stageId: 'review',
  });
  await platform.execution.putStage({
    executionId: f.scope.intentId,
    ownership: reviewOwner,
    stageInstanceId: reviewOwner.stageInstanceId,
    stageId: 'review',
    stageCallbackId: reviewOwner.stageCallbackId,
    unitSlug: 'api',
    sectionIndex: 0,
    state: 'WAITING',
  });
  await platform.execution.putStage({
    executionId: f.scope.intentId,
    stageInstanceId: 'sibling-stage',
    stageId: 'sibling',
    state: 'SUCCEEDED',
  });
  const artifacts = {};
  for (const [id, instance] of [
    ['code', f.ownership.stageInstanceId],
    ['review', reviewOwner.stageInstanceId],
    ['sibling', 'sibling-stage'],
  ]) {
    artifacts[id] = await platform.knowledge.createArtifact(f.scope, {
      id,
      artifactType: 'plan',
      content: `# ${id}\n`,
      provenance: { executionId: f.scope.intentId, stageInstanceId: instance },
    });
  }
  await platform.knowledge.linkArtifacts(f.scope, {
    sourceId: artifacts.review.logicalKey,
    targetId: artifacts.code.logicalKey,
    relation: 'CONSUMES',
    provenance: { fixture: true },
  });
  const gateId = 'loopback-choice';
  await platform.execution.createHumanTask({
    executionId: f.scope.intentId,
    humanTaskId: gateId,
    ownership: reviewOwner,
    stageInstanceId: reviewOwner.stageInstanceId,
    kind: 'approval',
    loopBackTarget: 'code',
  });
  await f.graph.ingestCodeFiles(fileBatch);
  return {
    ...f,
    artifacts,
    gateId,
    input: {
      stageInstanceIds: [f.ownership.stageInstanceId, reviewOwner.stageInstanceId],
      restartId: `loopback-${gateId}`,
      reason: 'Reviewed loop-back',
      actor: 'engine',
    },
    answer: () =>
      platform.execution.answerHumanTask({
        executionId: f.scope.intentId,
        humanTaskId: gateId,
        status: 'rejected',
        answer: { decision: 'loop-back' },
        ifOrchestratorRunId: 'run-a',
        ifStageCallbackId: reviewOwner.stageCallbackId,
      }),
  };
};

it('uses the unchanged remote process-store facade over HTTP with actual SQL writes and grant retirement', async () => {
  const executionId = randomUUID();
  const instanceId = stageInstanceId('workflow@1', 'stage');
  const ownership = {
    orchestratorRunId: 'run-a',
    stageCallbackId: 'cb-a',
    stageInstanceId: instanceId,
  };
  await platform.execution.createExecution({
    executionId,
    intentId: executionId,
    projectId: 'p',
    workflowId: 'workflow',
    workflowVersion: 1,
    status: 'RUNNING',
    orchestratorRunId: 'run-a',
  });
  await platform.execution.claimStageAttempt({ executionId, ownership, stageId: 'stage' });
  await platform.execution.putStage({
    executionId,
    ownership,
    stageInstanceId: instanceId,
    stageId: 'stage',
    stageCallbackId: 'cb-a',
    state: 'RUNNING',
  });
  const grantId = randomUUID();
  const token = await issueGatewayGrant(
    {
      mode: 'stage',
      projectId: 'p',
      intentId: executionId,
      executionId,
      stageId: 'stage',
      orchestratorRunId: 'run-a',
      stageCallbackId: 'cb-a',
    },
    {
      keyId,
      sign: async (bytes) => sign('sha256', bytes, keys.privateKey),
      randomId: () => grantId,
      ttlSeconds: 60,
    },
  );
  const remote = createRemoteProcessStore({
    invoke: createHttpEngineDataInvoke({
      endpoint: `${origin}/engine-data`,
      allowLoopbackHttp: true,
    }),
    grant: () => token,
    methods: ENGINE_DATA_STORE_METHODS.filter(
      (method) => typeof platform.execution[method] === 'function',
    ),
  });
  expect(remote.getQuorumEdit).toBeUndefined();
  expect((await remote.getExecution(executionId)).executionId).toBe(executionId);
  await remote.appendOutput({
    executionId,
    stageInstanceId: instanceId,
    content: 'persisted over HTTP',
  });
  expect((await platform.execution.getOutputs(executionId))[0].content).toBe('persisted over HTTP');
  const steer = buildSteeringRow({
    executionId,
    steerId: 'http-steering',
    kind: 'gate-steer',
    message: 'Preserve the approved boundary',
    now: new Date().toISOString(),
  });
  await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    executionId,
    steer.sk,
    steer,
  ]);
  expect((await remote.listPendingSteering(executionId)).map((row) => row.steerId)).toEqual([
    steer.steerId,
  ]);
  const consumed = await remote.markSteeringConsumed({
    executionId,
    steerId: steer.steerId,
    createdAt: steer.createdAt,
    stageInstanceId: instanceId,
  });
  expect(consumed).toMatchObject({ status: 'consumed', consumedByStageInstanceId: instanceId });
  expect(consumed).not.toHaveProperty('stageCallbackId');
  expect(await remote.listPendingSteering(executionId)).toEqual([]);
  await platform.grants.retireGrant({ grantId, executionId });
  await expect(remote.getExecution(executionId)).rejects.toMatchObject({
    name: 'EngineDataAccessDenied',
    code: 'grant_retired',
  });
});

it('never retries an ambiguous mutation and rejects credential-bearing or redirected endpoints', async () => {
  const fetcher = vi.fn(async () => {
    throw new Error('connection reset after dispatch');
  });
  const invoke = createHttpEngineDataInvoke({
    endpoint: 'https://engine.example.invalid/engine-data',
    fetcher,
  });
  await expect(
    invoke({ op: 'store.appendOutput', args: [], grant: 'fixture' }),
  ).rejects.toMatchObject({ code: 'ENGINE_DATA_OUTCOME_UNKNOWN' });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][1].redirect).toBe('error');
  expect(() =>
    createHttpEngineDataInvoke({ endpoint: 'https://user:password@example.invalid/engine-data' }),
  ).toThrow();
  expect(() =>
    createHttpEngineDataInvoke({
      endpoint: 'http://example.invalid/engine-data',
      allowLoopbackHttp: true,
    }),
  ).toThrow();
});

it('serves canonical artifacts, projections, corpus and read-only hashes through the existing graph facade', async () => {
  const f = await graphFixture();
  const content =
    '# Requirements\n\n## Inputs\n\nR\u00e9sum\u00e9\n\n```yaml\nrequirements:\n  - id: access\n    title: Preserve access\n```\n';
  const artifact = await platform.knowledge.createArtifact(f.scope, {
    id: 'requirements',
    artifactType: 'requirements',
    content,
    title: 'Requirements',
    provenance: {
      executionId: f.scope.intentId,
      stageInstanceId: f.ownership.stageInstanceId,
    },
  });
  await platform.knowledge.mirrorArtifactDerivations(f.scope, {
    artifactId: artifact.logicalKey,
    sourceHash: artifact.contentHash,
  });
  await platform.knowledge.recordTeamKnowledge(
    f.scope,
    { id: 'shared-note', content: 'Shared context', agentRef: 'shared' },
    { ifOrchestratorRunId: 'run-a' },
  );
  await platform.knowledge.recordTeamKnowledge(
    f.scope,
    { id: 'other-agent-note', content: 'Not selected', agentRef: 'other-agent' },
    { ifOrchestratorRunId: 'run-a' },
  );
  await platform.knowledge.recordLearningRule(
    f.scope,
    { id: 'rule', content: 'Preserve access', layer: 'project-learnings' },
    { ifOrchestratorRunId: 'run-a' },
  );
  const compact = await f.graph.getIntentGraph();
  expect(compact).toHaveLength(1);
  expect(compact[0]).toMatchObject({
    id: 'requirements',
    artifact_type: 'requirements',
    artifact_logical_key: artifact.logicalKey,
    contentLength: Buffer.byteLength(content),
  });
  expect(compact[0]).not.toHaveProperty('content');
  expect(compact[0]).not.toHaveProperty('vertexId');
  expect(compact[0]).not.toHaveProperty('storageId');
  expect(await f.graph.lookupArtifacts({ artifactType: 'requirements' })).toEqual(compact);
  expect(await f.graph.lookupArtifacts({ artifactType: 'plan' })).toEqual([]);
  const full = await f.graph.getArtifactContent({ artifactId: 'requirements' });
  expect(full.content).toBe(content);
  const inspected = await f.graph.inspect({
    artifactType: 'requirements',
    artifactId: 'requirements',
  });
  expect(inspected).toMatchObject({
    ok: true,
    intentId: f.scope.intentId,
    artifactCount: 1,
    ofType: [expect.objectContaining({ id: 'requirements', content })],
    artifact: expect.objectContaining({ id: 'requirements', content }),
  });
  expect(inspected.artifacts[0]).not.toHaveProperty('content');
  expect(inspected.artifact).not.toHaveProperty('vertexId');
  expect(await f.graph.getArtifactForEdit({ artifactId: artifact.logicalKey })).toEqual(full);
  expect(await f.graph.getArtifactForEdit({ artifactId: 'missing' })).toBeNull();
  expect(await f.graph.getArtifactToc({ id: artifact.logicalKey })).toContainEqual(
    expect.objectContaining({ heading: 'Inputs' }),
  );
  expect(await f.graph.getItems({ itemType: 'Requirement' })).toContainEqual(
    expect.objectContaining({ label: 'Requirement', slug: 'access' }),
  );
  expect(await f.graph.getCoverage()).toEqual(await platform.knowledge.getCoverage(f.scope));
  expect(
    (await f.graph.getTeamKnowledge({ agentRef: 'selected-agent' })).map((row) => row.id),
  ).toEqual(['shared-note']);
  expect(await f.graph.getLearningRules()).toContainEqual(
    expect.objectContaining({ id: 'rule', layer: 'project-learnings', content: 'Preserve access' }),
  );
  expect(await f.graph.readProjectCliConfig()).toEqual({
    agentCli: 'kiro',
    cliModels: { kiro: 'contract-model' },
    tierModels: null,
  });
  expect(await f.graph.readCurrentArtifactHeadHashes()).toEqual([
    {
      artifactId: 'requirements',
      artifactType: 'requirements',
      logicalKey: artifact.logicalKey,
      snapshotHash: artifactSnapshotHash(full),
      stageInstanceId: f.ownership.stageInstanceId,
      sectionIndex: null,
      unitSlug: null,
    },
  ]);
  expect(
    (
      await pool.query('SELECT count(*) FROM artifact_checkpoints WHERE intent_id=$1', [
        f.scope.intentId,
      ])
    ).rows[0].count,
  ).toBe('0');
});

it('preserves logical-head disambiguation, superseded reads and scoped downstream relationships', async () => {
  const f = await graphFixture();
  const create = (stage) =>
    platform.knowledge.createArtifact(f.scope, {
      id: 'design',
      artifactType: 'plan',
      content: `# ${stage}`,
      provenance: { executionId: f.scope.intentId, stageInstanceId: stage },
    });
  const first = await create('first');
  const second = await create('second');
  await expect(f.graph.getArtifactContent({ artifactId: 'design' })).rejects.toMatchObject({
    code: 'artifact_ambiguous',
  });
  expect(
    await f.graph.getArtifactContent({
      artifactId: 'design',
      logicalKey: first.logicalKey,
    }),
  ).toMatchObject({ content: '# first' });
  await expect(
    f.graph.getArtifactContent({
      artifactId: 'different-id',
      logicalKey: first.logicalKey,
    }),
  ).rejects.toMatchObject({ code: 'not_found' });
  await platform.knowledge.linkArtifacts(f.scope, {
    sourceId: second.logicalKey,
    targetId: first.logicalKey,
    relation: 'CONSUMES',
    provenance: { fixture: true },
  });
  expect(await f.graph.fetchDownstreamClosure({ artifactId: first.logicalKey })).toContainEqual(
    expect.objectContaining({ id: second.logicalKey, artifactType: 'plan', depth: 1 }),
  );
  await platform.knowledge.supersedeArtifacts(f.scope, {
    stageInstanceIds: ['second'],
    restartId: 'fixture-rewind',
    reason: 'Rewind',
    actor: 'fixture',
  });
  expect(await f.graph.getIntentGraph()).toHaveLength(1);
  expect(await f.graph.getIntentGraph({ includeSuperseded: true })).toHaveLength(2);
  expect(await f.graph.getArtifactForEdit({ artifactId: second.logicalKey })).toBeNull();
  await expect(
    f.graph.getArtifactContent({
      artifactId: 'design',
      logicalKey: second.logicalKey,
    }),
  ).rejects.toMatchObject({ code: 'not_found' });
  expect(await f.graph.fetchDownstreamClosure({ artifactId: first.logicalKey })).toEqual([]);
});

it('enforces graph response byte limits without loading bodies for compact listings', async () => {
  const f = await graphFixture();
  const content = 'x'.repeat(3 * 1024 * 1024);
  for (const stage of ['first', 'second']) {
    await platform.knowledge.createArtifact(f.scope, {
      id: stage,
      artifactType: 'plan',
      content,
      provenance: { stageInstanceId: stage },
    });
  }
  expect((await f.graph.getIntentGraph()).map((row) => row.contentLength)).toEqual([
    Buffer.byteLength(content),
    Buffer.byteLength(content),
  ]);
  await expect(f.graph.getIntentGraph({ includeContent: true })).rejects.toMatchObject({
    code: 'response_too_large',
  });
});

it('stamps signed file-writer ownership, preserves idempotency and denies forged scopes or retired grants', async () => {
  const f = await graphFixture();
  expect(await f.graph.ingestCodeFiles(fileBatch)).toEqual({ codeFiles: 1, evidenceEdges: 0 });
  expect(await f.graph.ingestCodeFiles(fileBatch)).toEqual({ codeFiles: 1, evidenceEdges: 0 });
  const files = (
    await pool.query('SELECT data FROM code_file_versions WHERE intent_id=$1', [f.scope.intentId])
  ).rows;
  expect(files).toHaveLength(1);
  expect(files[0].data.metadata).toMatchObject({
    project_id: f.scope.projectId,
    intent_id: f.scope.intentId,
    stage_instance_id: f.ownership.stageInstanceId,
    source_run_id: 'run-a',
    unit_slug: 'api',
    section_index: 0,
  });
  const foreign = await graphFixture();
  const foreignGraph = await openGraph(f.token, foreign.scope);
  await expect(foreignGraph.getTeamKnowledge()).rejects.toMatchObject({ code: 'scope_mismatch' });
  await expect(
    f.graph.ingestCodeFiles({
      ...fileBatch,
      unitSlug: 'web',
    }),
  ).rejects.toMatchObject({ code: 'scope_mismatch' });
  await expect(
    f.graph.ingestCodeFiles({
      ...fileBatch,
      stageInstanceId: 'other-stage',
    }),
  ).rejects.toMatchObject({ code: 'scope_mismatch' });
  const forged = await invokeGraph({
    op: 'graph.ingestCodeFiles',
    grant: f.token,
    args: [{}, { ...fileBatch, ownership: { orchestratorRunId: 'forged' } }],
  });
  expect(forged.error).toMatchObject({ code: 'invalid_arguments' });
  expect(writeFiles).toHaveBeenCalledTimes(2);
  await platform.grants.retireGrant({ grantId: f.grantId, executionId: f.scope.intentId });
  await expect(f.graph.getIntentGraph()).rejects.toMatchObject({ code: 'grant_retired' });
  expect(JSON.stringify(audit.mock.calls)).not.toContain(f.token);
  expect(JSON.stringify(audit.mock.calls)).not.toContain('Recorded implementation');
});

it.each(['cancel', 'run', 'attempt'])(
  'rejects file writes when %s changes after grant authorization but before the SQL mutation',
  async (replacement) => {
    const f = await graphFixture();
    let replaced = false;
    writeFiles.mockImplementationOnce(async (...args) => {
      if (replacement === 'attempt') {
        await platform.execution.updateStageState({
          executionId: f.scope.intentId,
          stageInstanceId: f.ownership.stageInstanceId,
          ownership: f.ownership,
          state: 'FAILED',
        });
        await platform.execution.claimStageAttempt({
          executionId: f.scope.intentId,
          stageId: 'code',
          ownership: { ...f.ownership, stageCallbackId: 'cb-b' },
        });
      } else {
        await platform.execution.updateExecution({
          executionId: f.scope.intentId,
          ifOrchestratorRunId: 'run-a',
          ...(replacement === 'run' ? { orchestratorRunId: 'run-b' } : { status: 'CANCELLED' }),
        });
      }
      replaced = true;
      return platform.knowledge.ingestCodeFiles(...args);
    });
    await expect(f.graph.ingestCodeFiles(fileBatch)).rejects.toMatchObject({
      code: 'CONDITION_FAILED',
      name: 'ConditionalCheckFailedException',
    });
    expect(replaced).toBe(true);
    expect(writeFiles).toHaveBeenCalledTimes(1);
    expect(
      (
        await pool.query('SELECT count(*) FROM code_file_versions WHERE intent_id=$1', [
          f.scope.intentId,
        ])
      ).rows[0].count,
    ).toBe('0');
  },
);

it('records only consumed same-stage steering and fences late attempts without changing immutable influence', async () => {
  const f = await graphFixture();
  const input = {
    id: 'owned',
    artifactType: 'plan',
    content: '# Owned result\n',
    provenance: {
      executionId: f.scope.intentId,
      stageInstanceId: f.ownership.stageInstanceId,
    },
    ownership: f.ownership,
  };
  const artifact = await platform.knowledge.createArtifact(f.scope, input);
  await platform.knowledge.createArtifact(f.scope, {
    id: 'sibling',
    artifactType: 'plan',
    content: '# Other stage\n',
    provenance: { stageInstanceId: 'sibling-stage' },
  });
  const source = buildSteeringRow({
    executionId: f.scope.intentId,
    steerId: 'signed-steering',
    kind: 'gate-steer',
    message: 'Retain the agreed boundary',
    now: new Date().toISOString(),
  });
  await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    f.scope.intentId,
    source.sk,
    source,
  ]);
  const selected = { steerIds: [source.steerId] };
  await expect(f.graph.linkSteeringInfluences(selected)).rejects.toMatchObject({
    code: 'INFLUENCE_SOURCE_NOT_READY',
  });
  const store = createRemoteProcessStore({
    invoke: invokeGraph,
    grant: () => f.token,
    methods: ['markSteeringConsumed'],
  });
  await store.markSteeringConsumed({
    executionId: f.scope.intentId,
    stageInstanceId: f.ownership.stageInstanceId,
    steerId: source.steerId,
    createdAt: source.createdAt,
  });
  await expect(
    f.graph.linkSteeringInfluences({
      ...selected,
      stageInstanceId: 'sibling-stage',
    }),
  ).rejects.toMatchObject({ code: 'scope_mismatch' });
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await f.graph.linkSteeringInfluences(selected)).toEqual({ linked: 1 });
  const rows = async () =>
    (
      await pool.query(
        'SELECT source_key,target_id,target_revision,target_hash FROM artifact_influences WHERE project_id=$1 AND intent_id=$2',
        [f.scope.projectId, f.scope.intentId],
      )
    ).rows;
  const expected = [
    {
      source_key: source.sk,
      target_id: artifact.storageId,
      target_revision: artifact.revision,
      target_hash: artifact.contentHash,
    },
  ];
  expect(await rows()).toEqual(expected);
  await platform.knowledge.createArtifact(f.scope, { ...input, content: '# Changed result\n' });
  writeSteering.mockImplementationOnce(async (...args) => {
    await platform.execution.updateStageState({
      executionId: f.scope.intentId,
      stageInstanceId: f.ownership.stageInstanceId,
      ownership: f.ownership,
      state: 'FAILED',
    });
    await platform.execution.claimStageAttempt({
      executionId: f.scope.intentId,
      stageId: 'code',
      ownership: { ...f.ownership, stageCallbackId: 'cb-b' },
    });
    expect(
      (await platform.execution.getStage(f.scope.intentId, f.ownership.stageInstanceId))
        .stageCallbackId,
    ).toBe('cb-b');
    return platform.knowledge.linkSteeringInfluences(...args);
  });
  await expect(f.graph.linkSteeringInfluences(selected)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
    name: 'ConditionalCheckFailedException',
  });
  expect(await rows()).toEqual(expected);
});

it('archives only the approved loop-back pair and preserves checkpoint relationships and sibling outputs', async () => {
  const f = await loopBackFixture();
  await expect(f.graph.archiveArtifactsForStages(f.input)).rejects.toMatchObject({
    code: 'scope_mismatch',
  });
  expect(await f.answer()).toMatchObject({ status: 'rejected' });
  await expect(
    f.graph.archiveArtifactsForStages({
      ...f.input,
      stageInstanceIds: [...f.input.stageInstanceIds, 'sibling-stage'],
    }),
  ).rejects.toMatchObject({ code: 'scope_mismatch' });
  const archived = await f.graph.archiveArtifactsForStages(f.input);
  expect(archived.toSorted((a, b) => a.artifactId.localeCompare(b.artifactId))).toEqual([
    {
      artifactId: 'code',
      logicalKey: f.artifacts.code.logicalKey,
      versionId: 'code:v1',
      generation: 1,
    },
    {
      artifactId: 'review',
      logicalKey: f.artifacts.review.logicalKey,
      versionId: 'review:v1',
      generation: 1,
    },
  ]);
  expect((await f.graph.getIntentGraph()).map((row) => row.id)).toEqual(['sibling']);
  const snapshots = async () =>
    (
      await pool.query(
        'SELECT version_id,data FROM artifact_checkpoints WHERE intent_id=$1 ORDER BY version_id',
        [f.scope.intentId],
      )
    ).rows;
  const saved = await snapshots();
  expect(saved).toHaveLength(2);
  expect(saved[0]).toMatchObject({
    version_id: 'code:v1',
    data: {
      content: '# code\n',
      restartId: f.input.restartId,
      archivedBy: 'engine',
      relationships: [
        {
          direction: 'in',
          edge: 'CONSUMES',
          artifactId: 'review',
          logicalKey: f.artifacts.review.logicalKey,
        },
      ],
    },
  });
  expect(saved[1].data.relationships).toEqual([
    {
      direction: 'out',
      edge: 'CONSUMES',
      artifactId: 'code',
      logicalKey: f.artifacts.code.logicalKey,
    },
  ]);
  const history = await platform.knowledge.getArtifactHistory(
    f.scope,
    f.artifacts.code.logicalKey,
    {
      versionId: archived.find((row) => row.artifactId === 'code').versionId,
    },
  );
  expect(history.versions).toHaveLength(1);
  expect(history.versions[0].row).toMatchObject({ id: 'code:v1', content: '# code\n' });
  expect(
    (await pool.query('SELECT data FROM code_file_heads WHERE intent_id=$1', [f.scope.intentId]))
      .rows[0].data.supersededAt,
  ).toEqual(expect.any(String));
  const store = createRemoteProcessStore({
    invoke: invokeGraph,
    grant: () => f.token,
    methods: ['markLoopBackArchived', 'getStage'],
  });
  await store.markLoopBackArchived({
    executionId: f.scope.intentId,
    stageInstanceId: f.ownership.stageInstanceId,
    loopBackId: f.gateId,
  });
  expect(await store.getStage(f.scope.intentId, f.ownership.stageInstanceId)).toMatchObject({
    loopBackArchiveId: f.gateId,
  });
  expect(await f.graph.archiveArtifactsForStages(f.input)).toEqual([]);
  expect(await snapshots()).toEqual(saved);
});

it('rejects an archive when the reviewed gate changes after authorization, before any artifact or file write', async () => {
  const f = await loopBackFixture();
  expect(await f.answer()).toMatchObject({ status: 'rejected' });
  writeArchives.mockImplementationOnce(async (...args) => {
    const changed = await pool.query(
      `UPDATE process_records SET data=jsonb_set(data,'{status}','"superseded"'::jsonb)
       WHERE execution_id=$1 AND record_key=$2`,
      [f.scope.intentId, `HUMAN#${f.gateId}`],
    );
    expect(changed.rowCount).toBe(1);
    return platform.knowledge.supersedeArtifacts(...args);
  });
  await expect(f.graph.archiveArtifactsForStages(f.input)).rejects.toMatchObject({
    code: 'CONDITION_FAILED',
    name: 'ConditionalCheckFailedException',
  });
  expect(writeArchives).toHaveBeenCalledTimes(1);
  expect(await f.graph.getIntentGraph()).toHaveLength(3);
  expect(
    (
      await pool.query('SELECT count(*) FROM artifact_checkpoints WHERE intent_id=$1', [
        f.scope.intentId,
      ])
    ).rows[0].count,
  ).toBe('0');
  expect(
    (await pool.query('SELECT data FROM code_file_heads WHERE intent_id=$1', [f.scope.intentId]))
      .rows[0].data.supersededAt,
  ).toBeNull();
});

it('does not use an answered gate from another lane to archive that lane or the current one', async () => {
  const f = await loopBackFixture();
  const foreign = {
    orchestratorRunId: 'run-a',
    stageCallbackId: 'web-review',
    stageInstanceId: stageInstanceId('workflow@1', 'review', 'web', 0),
  };
  await platform.execution.claimStageAttempt({
    executionId: f.scope.intentId,
    ownership: foreign,
    stageId: 'review',
  });
  await platform.execution.putStage({
    executionId: f.scope.intentId,
    ownership: foreign,
    stageInstanceId: foreign.stageInstanceId,
    stageId: 'review',
    stageCallbackId: foreign.stageCallbackId,
    unitSlug: 'web',
    sectionIndex: 0,
    state: 'WAITING',
  });
  await platform.knowledge.createArtifact(f.scope, {
    id: 'web-review',
    artifactType: 'plan',
    content: '# Web review\n',
    provenance: { stageInstanceId: foreign.stageInstanceId, unitSlug: 'web', sectionIndex: 0 },
    ownership: foreign,
  });
  await platform.execution.createHumanTask({
    executionId: f.scope.intentId,
    humanTaskId: 'web-choice',
    ownership: foreign,
    stageInstanceId: foreign.stageInstanceId,
    kind: 'approval',
    loopBackTarget: 'code',
  });
  expect(
    await platform.execution.answerHumanTask({
      executionId: f.scope.intentId,
      humanTaskId: 'web-choice',
      status: 'rejected',
      answer: { decision: 'loop-back' },
      ifOrchestratorRunId: 'run-a',
      ifStageCallbackId: foreign.stageCallbackId,
    }),
  ).toMatchObject({ status: 'rejected' });
  await expect(
    f.graph.archiveArtifactsForStages({
      ...f.input,
      stageInstanceIds: [f.ownership.stageInstanceId, foreign.stageInstanceId],
      restartId: 'loopback-web-choice',
    }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await f.graph.getIntentGraph()).toHaveLength(4);
  expect(
    (
      await pool.query('SELECT count(*) FROM artifact_checkpoints WHERE intent_id=$1', [
        f.scope.intentId,
      ])
    ).rows[0].count,
  ).toBe('0');
});

it('selects explicit discussion messages and the latest remaining messages in canonical order, with scope and retirement checks', async () => {
  const f = await discussionFixture();
  const discussion = await f.writer.getOrCreate(f.scope, f.author, { entityType: 'intent' });
  const id = (number) => `dm-message-${String(number).padStart(8, '0')}`;
  for (let index = 44; index >= 0; index--)
    await f.writer.post(f.scope, f.author, discussion.id, {
      id: id(index),
      content: `Message ${index}`,
    });
  const messageId = 'dm-request-00000001';
  await f.writer.post(f.scope, f.author, discussion.id, { id: messageId, content: 'Summarize' });
  const input = {
    discussionId: discussion.id,
    messageId,
    selectedMessageIds: [id(1), id(0)],
  };
  const context = await f.graph.readDiscussionContext(input);
  expect(context.discussion).toMatchObject({
    entity_type: 'intent',
    entity_id: f.scope.intentId,
    intent_id: f.scope.intentId,
  });
  expect(context.selected.map((message) => message.id)).toEqual([id(0), id(1)]);
  expect(context.recent.map((message) => message.id)).toEqual(
    Array.from({ length: 40 }, (_, index) => id(index + 5)),
  );
  expect(context.anchor).toMatchObject({ id: f.scope.intentId, entityType: 'intent' });
  expect(JSON.stringify(context)).not.toContain(messageId);
  const foreign = await discussionFixture();
  const other = await foreign.writer.getOrCreate(foreign.scope, foreign.author, {
    entityType: 'intent',
  });
  await foreign.writer.post(foreign.scope, foreign.author, other.id, {
    id: 'dm-foreign-00000001',
    content: 'Foreign conversation',
  });
  await expect(
    f.graph.readDiscussionContext({
      ...input,
      selectedMessageIds: ['dm-foreign-00000001'],
    }),
  ).rejects.toMatchObject({ code: 'message_not_in_thread' });
  await expect(
    f.graph.readDiscussionContext({
      discussionId: other.id,
      messageId: 'dm-foreign-00000001',
    }),
  ).rejects.toMatchObject({ code: 'not_found' });
  await expect((await openGraph(f.stageToken)).readDiscussionContext(input)).rejects.toMatchObject({
    code: 'op_not_allowed',
  });
  await platform.grants.retireGrant({ grantId: f.grantId });
  await expect(f.graph.readDiscussionContext(input)).rejects.toMatchObject({
    code: 'grant_retired',
  });
});

it('keeps shared artifact versions pinned and bounded while excluding redacted references and reading the current anchor', async () => {
  const f = await discussionFixture();
  const content = `# Shared version\n${'x'.repeat(DISCUSSION_MAX_ANCHOR_CONTENT)}`;
  const artifact = await platform.knowledge.createArtifact(f.scope, {
    id: 'shared-plan',
    artifactType: 'plan',
    content,
    provenance: { stageInstanceId: f.ownership.stageInstanceId },
  });
  const pinned = await platform.knowledge.pinArtifactReference(f.scope, {
    artifactId: artifact.logicalKey,
    versionId: 'current',
  });
  const reference = {
    kind: 'artifact',
    artifactId: pinned.artifactId,
    logicalKey: pinned.logicalKey,
    versionId: pinned.versionId,
  };
  const discussion = await f.writer.getOrCreate(f.scope, f.author, {
    entityType: 'artifact',
    entityId: artifact.logicalKey,
  });
  for (const id of ['dm-selected-00000001', 'dm-recent-00000001', 'dm-redacted-00000001'])
    await f.writer.post(f.scope, f.author, discussion.id, {
      id,
      content: 'a'.repeat(DISCUSSION_MAX_MESSAGE_CONTENT + 10),
      attachments: [reference],
    });
  await f.writer.redact(f.scope, f.author, discussion.id, 'dm-redacted-00000001');
  const messageId = 'dm-request-00000002';
  await f.writer.post(f.scope, f.author, discussion.id, {
    id: messageId,
    content: 'Compare versions',
  });
  await platform.knowledge.updateArtifact(f.scope, {
    artifactId: artifact.logicalKey,
    expectedRevision: artifact.revision,
    expectedHash: artifact.contentHash,
    content: '# Current version\n',
    editedBy: f.author.userId,
  });
  const context = await f.graph.readDiscussionContext({
    discussionId: discussion.id,
    messageId,
    selectedMessageIds: ['dm-selected-00000001', 'dm-redacted-00000001'],
  });
  expect(context.anchor.content).toBe('# Current version\n');
  expect(
    context.selected.find((message) => message.id === 'dm-selected-00000001').content,
  ).toHaveLength(DISCUSSION_MAX_MESSAGE_CONTENT);
  expect(context.selected.find((message) => message.id === 'dm-redacted-00000001')).toMatchObject({
    redacted: true,
    attachments: [],
    content: '[redacted by Collaborator]',
  });
  expect(context.sharedArtifacts).toHaveLength(1);
  expect(context.sharedArtifacts[0]).toMatchObject({
    artifactId: pinned.artifactId,
    versionId: pinned.versionId,
    content: content.slice(0, DISCUSSION_MAX_ANCHOR_CONTENT),
    truncated: true,
    hasNewerVersion: true,
    messageIds: ['dm-selected-00000001', 'dm-recent-00000001'],
  });
});

it('projects the exact committed question answer without leaking callback or run authority into discussion context', async () => {
  const f = await discussionFixture();
  await platform.execution.createHumanTask({
    executionId: f.scope.intentId,
    ownership: f.ownership,
    stageInstanceId: f.ownership.stageInstanceId,
    humanTaskId: 'context-questions',
    kind: 'question',
    questions: [{ text: 'First?' }, { text: 'Second?' }],
  });
  await platform.execution.answerHumanTask({
    executionId: f.scope.intentId,
    humanTaskId: 'context-questions',
    status: 'answered',
    answer: { answers: [{ freeText: 'First answer' }, { freeText: 'Second answer' }] },
    answeredBy: f.author.userId,
    answeredByName: f.author.displayName,
  });
  const discussion = await f.writer.getOrCreate(f.scope, f.author, {
    entityType: 'question',
    entityId: 'context-questions',
    questionIndex: 1,
  });
  const messageId = 'dm-question-00000001';
  await f.writer.post(f.scope, f.author, discussion.id, {
    id: messageId,
    content: 'Explain this answer',
  });
  const context = await f.graph.readDiscussionContext({ discussionId: discussion.id, messageId });
  expect(context.anchor).toMatchObject({
    id: 'context-questions',
    questionIndex: 1,
    question: { text: 'Second?' },
    answer: { freeText: 'Second answer' },
    answeredByName: 'Collaborator',
  });
  expect(context.intentMap.questions).toContainEqual(
    expect.objectContaining({
      id: 'context-questions',
      status: 'answered',
    }),
  );
  expect(JSON.stringify(context)).not.toContain('stageCallbackId');
  expect(JSON.stringify(context)).not.toContain(f.ownership.stageCallbackId);
  expect(JSON.stringify(context)).not.toContain('orchestratorRunId');
});

it('bounds stored discussion and question payloads before returning context, including oversized historical data', async () => {
  const f = await discussionFixture();
  const discussion = await f.writer.getOrCreate(f.scope, f.author, { entityType: 'intent' });
  const selectedId = 'dm-bounded-00000001',
    messageId = 'dm-request-00000003';
  for (const id of [selectedId, messageId])
    await f.writer.post(f.scope, f.author, discussion.id, { id, content: 'Bounded input' });
  const input = { discussionId: discussion.id, messageId, selectedMessageIds: [selectedId] };
  const replaceContent = (content) =>
    pool.query(
      `UPDATE discussion_messages SET data=jsonb_set(data,'{content}',to_jsonb($3::text))
     WHERE discussion_id=$1 AND message_id=$2`,
      [discussion.id, selectedId, content],
    );
  await replaceContent('x'.repeat(16 * 1024 * 1024));
  await expect(f.graph.readDiscussionContext(input)).rejects.toMatchObject({
    code: 'DISCUSSION_CONTEXT_LIMIT',
  });
  await replaceContent('x'.repeat(15 * 1024 * 1024));
  expect((await f.graph.readDiscussionContext(input)).selected[0].content).toHaveLength(
    DISCUSSION_MAX_MESSAGE_CONTENT,
  );
  await replaceContent('Bounded input');
  await platform.execution.createHumanTask({
    executionId: f.scope.intentId,
    humanTaskId: 'large-context-question',
    kind: 'question',
    questions: [{ text: 'Current question?' }],
    prompt: 'x'.repeat(4 * 1024 * 1024),
  });
  await expect(f.graph.readDiscussionContext(input)).rejects.toMatchObject({
    code: 'DISCUSSION_CONTEXT_LIMIT',
  });
  await pool.query(
    `UPDATE process_records SET data=jsonb_set(data,'{prompt}',to_jsonb($3::text))
     WHERE execution_id=$1 AND record_key=$2`,
    [f.scope.intentId, 'HUMAN#large-context-question', 'x'.repeat(3 * 1024 * 1024)],
  );
  const context = await f.graph.readDiscussionContext(input);
  expect(context.intentMap.questions).toContainEqual(
    expect.objectContaining({
      id: 'large-context-question',
    }),
  );
  expect(context.intentMap.questions[0]).not.toHaveProperty('prompt');
});

it('requires stage ownership for writes and fails closed for unavailable graph operations and namespaces', async () => {
  const f = await graphFixture();
  const token = await issue({ ...f.scope, executionId: f.scope.intentId, mode: 'execution' });
  const graph = await openGraph(token);
  await expect(graph.ingestCodeFiles(fileBatch)).rejects.toMatchObject({
    code: 'stage_ownership_required',
  });
  await expect(graph.linkSteeringInfluences({ steerIds: [] })).rejects.toMatchObject({
    code: 'stage_ownership_required',
  });
  await expect(
    graph.archiveArtifactsForStages({
      stageInstanceIds: [],
      restartId: 'rewind',
      reason: 'Not a stage loop-back',
      actor: 'engine',
    }),
  ).rejects.toMatchObject({ code: 'stage_ownership_required' });
  await expect(graph.ensureIntent({ title: 'Must not replace the title' })).rejects.toMatchObject({
    code: 'operation_unavailable',
  });
  await expect(
    graph.applyArtifactEdit({ artifactId: 'artifact', editId: 'edit', content: 'Not authorized' }),
  ).rejects.toMatchObject({ code: 'operation_unavailable' });
  expect((await platform.knowledge.getIntent(f.scope)).title).toBe('Scoped worker graph');
  const unavailable = await invokeGraph({ op: 'catalog.loadLibrary', args: [], grant: token });
  expect(unavailable.error).toMatchObject({ code: 'op_not_allowed' });
  const invalid = await invokeGraph({
    op: 'graph.getIntentGraph',
    args: [{}],
    grant: 'not-a-grant',
  });
  expect(invalid.error).toMatchObject({ code: 'grant_invalid' });
  expect(writeFiles).not.toHaveBeenCalled();
});
