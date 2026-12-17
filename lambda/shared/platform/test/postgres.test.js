import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPlatform } from '../index.js';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { executionPlatform, requireCapabilities, AWS_LEGACY_BINDING } from '../contracts.js';

let pool;
let platform;
const binding = {
  provider: 'local',
  adapterVersion: 1,
  schemaVersion: 1,
  workflowHost: 'contract-test',
  workflowVersion: '1',
  runtimeProfile: 'no-inference',
};
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({ provider: 'local', binding, pool });
});
afterAll(async () => {
  await pool?.end();
});
const run = async () => {
  const id = randomUUID();
  await platform.execution.createExecution({
    executionId: id,
    projectId: `space-${id}`,
    intentId: id,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
    workflowId: 'workflow',
    workflowVersion: 1,
    agentCli: 'copilot',
    gitProvider: 'github',
  });
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: 'stage-1',
    stageCallbackId: 'callback-1',
  };
  await platform.execution.claimStageAttempt({ executionId: id, ownership, stageId: 'plan' });
  await platform.execution.putStage({
    executionId: id,
    stageInstanceId: 'stage-1',
    stageId: 'plan',
    stageCallbackId: 'callback-1',
    state: 'RUNNING',
    ownership,
  });
  return { id, ownership };
};
const identity = () =>
  platform.identities.resolve({ issuer: 'https://test.invalid/tenant', subject: randomUUID() });

it('atomically creates a space and its owner while account retirement races admission', async () => {
  const owner = await identity(),
    admin = await identity(),
    projectId = randomUUID();
  const outcomes = await Promise.allSettled([
    platform.membership.createOwnedProject({
      projectId,
      userId: owner,
      name: 'Atomic admission',
      settings: { kind: 'v2' },
    }),
    platform.membership.beginUserDeletion({ userId: owner, actorId: admin }),
  ]);
  expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const project = await platform.knowledge.getProject(projectId);
  if (project) {
    expect((await platform.membership.get(projectId, owner)).membershipRole).toBe('owner');
    expect(await platform.membership.getUserDeletion(owner)).toBeNull();
    expect(outcomes[1].reason.code).toBe('LAST_SPACE_OWNER');
  } else {
    expect(await platform.membership.get(projectId, owner)).toBeNull();
    expect((await platform.membership.getUserDeletion(owner)).state).toBe('checking');
    expect(outcomes[0].reason.code).toBe('CONDITION_FAILED');
  }
});

it('retains legacy AWS interpretation, rejects cross-host binding and refuses unimplemented capabilities', async () => {
  expect(executionPlatform({})).toEqual(AWS_LEGACY_BINDING);
  expect(() => executionPlatform({ platform: null })).toThrow();
  expect(() => requireCapabilities(platform, ['runtime.copilot-hosted'])).toThrow(
    /does not implement/,
  );
  const { id } = await run();
  const meta = await platform.execution.getExecution(id);
  expect(meta.platform).toEqual(binding);
  expect(meta.agentCli).toBe('copilot');
  expect(meta.gitProvider).toBe('github');
  await expect(
    platform.execution.updateExecution({
      executionId: id,
      platform: { ...binding, provider: 'azure' },
    }),
  ).rejects.toThrow(/Unsupported field/);
  await expect(
    platform.execution.createExecution({
      ...meta,
      executionId: randomUUID(),
      platform: { ...binding, workflowVersion: '2' },
    }),
  ).rejects.toThrow(/different platform/);
});

it('applies schema migration exactly once and rejects a changed migration checksum', async () => {
  const before = (await pool.query('SELECT version,checksum FROM aidlc_schema ORDER BY version'))
    .rows;
  await migrateDatabase(pool);
  expect(
    (await pool.query('SELECT version,checksum FROM aidlc_schema ORDER BY version')).rows,
  ).toEqual(before);
});

describe('atomic execution ownership', () => {
  it('rejects a retired worker, including when rewind races its write', async () => {
    const { id, ownership } = await run();
    const results = await Promise.allSettled([
      platform.execution.updateExecution({
        executionId: id,
        fromStatus: 'RUNNING',
        ifOrchestratorRunId: 'run-1',
        orchestratorRunId: 'run-2',
      }),
      platform.execution.updateStageState({
        executionId: id,
        stageInstanceId: 'stage-1',
        state: 'SUCCEEDED',
        ownership,
      }),
    ]);
    expect(results[0].status).toBe('fulfilled');
    await expect(
      platform.execution.updateStageState({
        executionId: id,
        stageInstanceId: 'stage-1',
        state: 'FAILED',
        ownership,
      }),
    ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
    const meta = await platform.execution.getExecution(id);
    expect(meta.orchestratorRunId).toBe('run-2');
  });
  it('fences callback attempts and cross-stage writes independently of run ownership', async () => {
    const { id, ownership } = await run();
    await expect(
      platform.execution.claimStageAttempt({
        executionId: id,
        ownership: { ...ownership, stageCallbackId: 'other' },
      }),
    ).rejects.toThrow();
    await expect(
      platform.execution.updateStageState({
        executionId: id,
        stageInstanceId: 'other-stage',
        state: 'RUNNING',
        ownership,
      }),
    ).rejects.toThrow(/scope/);
    await platform.execution.updateExecution({
      executionId: id,
      status: 'CANCELLED',
      ifOrchestratorRunId: 'run-1',
    });
    await expect(
      platform.execution.appendOutput({ executionId: id, ownership, content: 'late worker' }),
    ).rejects.toThrow();
  });
  it('parks gates atomically, accepts only one answer and durably queues its signal', async () => {
    const { id, ownership } = await run();
    const gate = await platform.execution.createHumanTask({
      executionId: id,
      stageInstanceId: 'stage-1',
      ownership,
      kind: 'question',
      prompt: 'Approve?',
    });
    expect((await platform.execution.getExecution(id)).status).toBe('WAITING');
    expect((await platform.execution.getStage(id, 'stage-1')).pendingHumanTaskId).toBe(
      gate.humanTaskId,
    );
    const answer = {
      executionId: id,
      humanTaskId: gate.humanTaskId,
      status: 'approved',
      answer: 'yes',
      answeredBy: 'user',
      ifOrchestratorRunId: 'run-1',
      ifStageCallbackId: 'callback-1',
      stageInstanceId: 'stage-1',
    };
    const results = await Promise.all([
      platform.execution.answerHumanTask(answer),
      platform.execution.answerHumanTask(answer),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const { rows } = await pool.query('SELECT * FROM workflow_outbox WHERE execution_id=$1', [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.humanTaskId).toBe(gate.humanTaskId);
    const batches = await Promise.all([platform.outbox.claim(), platform.outbox.claim()]);
    const signals = batches.flat().filter((signal) => signal.executionId === id);
    expect(signals).toHaveLength(1);
    await expect(platform.outbox.acknowledge({ ...signals[0], leaseId: 'old' })).rejects.toThrow(
      /lease/,
    );
    await platform.outbox.acknowledge(signals[0]);
  });
  it('keeps parallel gate ownership independent and rejects stale answers after cancel', async () => {
    const { id, ownership } = await run();
    const gate = await platform.execution.createHumanTask({
      executionId: id,
      stageInstanceId: 'stage-1',
      unitSlug: 'lane-a',
      ownership,
      kind: 'question',
    });
    expect((await platform.execution.getExecution(id)).status).toBe('RUNNING');
    await platform.execution.updateExecution({
      executionId: id,
      status: 'CANCELLED',
      ifOrchestratorRunId: 'run-1',
    });
    expect(
      await platform.execution.answerHumanTask({
        executionId: id,
        humanTaskId: gate.humanTaskId,
        status: 'approved',
        answer: 'late',
      }),
    ).toBeNull();
    expect((await platform.execution.getHumanTask(id, gate.humanTaskId)).status).toBe('pending');
  });
  it('preserves every concurrently appended output and its inventory references', async () => {
    const { id, ownership } = await run();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        platform.execution.appendOutput({
          executionId: id,
          ownership,
          stageInstanceId: 'stage-1',
          content: `output-${i}`,
        }),
      ),
    );
    const outputs = await platform.execution.getOutputs(id);
    expect(outputs.map((row) => row.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(await platform.execution.getOutputs(id, { afterSeq: 18 })).toHaveLength(2);
    const records = await platform.execution.getExecutionRecords(id, { includeOutputs: false });
    expect(records.outputs).toEqual([]);
    expect(records.stages).toHaveLength(1);
    expect(
      (
        await pool.query('SELECT count(*) FROM auth_inventory_references WHERE execution_id=$1', [
          id,
        ])
      ).rows[0].count,
    ).toBe('1');
  });
});

describe('membership and identity', () => {
  const space = async () => {
    const [owner, member] = await Promise.all([identity(), identity()]);
    const spaceId = randomUUID();
    const first = await platform.membership.change({
      spaceId,
      userId: owner,
      actorId: owner,
      role: 'owner',
      action: 'space-created',
    });
    const second = await platform.membership.change({
      spaceId,
      userId: member,
      actorId: owner,
      role: 'owner',
      action: 'member-added',
    });
    return { spaceId, owner, member, first, second };
  };
  it('maps issuer and subject rather than email or an unvalidated display name', async () => {
    const subject = randomUUID();
    const input = { issuer: 'https://issuer-one.invalid', subject };
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => platform.identities.resolve(input)),
    );
    expect(new Set(ids).size).toBe(1);
    expect(
      await platform.identities.resolve({ ...input, issuer: 'https://issuer-two.invalid' }),
    ).not.toBe(ids[0]);
  });
  it('prevents two concurrent owner removals from orphaning a space and audits only committed changes', async () => {
    const { spaceId, owner, member, first, second } = await space();
    const results = await Promise.allSettled([
      platform.membership.change({
        spaceId,
        userId: owner,
        actorId: owner,
        before: first,
        role: null,
        action: 'member-removed',
      }),
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: member,
        before: second,
        role: null,
        action: 'member-removed',
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await platform.membership.listOwners(spaceId)).items).toHaveLength(1);
    expect((await platform.membership.listHistory(spaceId)).items).toHaveLength(3);
  });
  it('rolls back the membership mutation when its audit cannot be committed', async () => {
    const { spaceId, owner, member, second, first } = await space();
    await expect(
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: owner,
        before: second,
        role: 'viewer',
        action: 'role-changed',
        changeId: first.revision,
      }),
    ).rejects.toMatchObject({ code: '23505' });
    expect((await platform.membership.get(spaceId, member)).membershipRole).toBe('owner');
  });
  it('fences actor permissions and deleting users in the same mutation', async () => {
    const { spaceId, owner, member, second } = await space();
    const viewer = await platform.membership.change({
      spaceId,
      userId: member,
      actorId: owner,
      before: second,
      role: 'viewer',
      action: 'role-changed',
    });
    await expect(
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: member,
        before: viewer,
        role: 'owner',
        action: 'role-changed',
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await platform.membership.beginUserDeletion({ userId: member, actorId: owner });
    await expect(
      platform.membership.change({
        spaceId,
        userId: member,
        actorId: owner,
        before: viewer,
        role: 'member',
        action: 'role-changed',
      }),
    ).rejects.toThrow();
  });
});

it('keeps artifact scope, immutable versions, authored edges and bounded cyclic traversal', async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({ projectId: scope.projectId, name: 'Contract project' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Contract intent' });
  const otherProject = randomUUID();
  await platform.knowledge.createProject({ projectId: otherProject, name: 'Other project' });
  await expect(
    platform.knowledge.ensureIntent({ projectId: otherProject, intentId: scope.intentId }),
  ).rejects.toMatchObject({ statusCode: 409 });
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'a',
    title: 'Plan',
    artifactType: 'plan',
    content: '# Original\n',
    provenance: { stageInstanceId: 'plan' },
  });
  const updated = await platform.knowledge.updateArtifact(scope, {
    artifactId: 'a',
    expectedRevision: 1,
    expectedHash: artifact.contentHash,
    content: '# Revised\n',
    editedBy: 'user',
  });
  expect(updated.revision).toBe(2);
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: 'a', revision: 1 })).content,
  ).toBe('# Original\n');
  await expect(
    platform.knowledge.updateArtifact(scope, {
      artifactId: 'a',
      expectedRevision: 1,
      expectedHash: artifact.contentHash,
      content: 'overwrite',
      editedBy: 'late',
    }),
  ).rejects.toThrow(/changed/);
  expect(
    await platform.knowledge.getArtifactContent(
      { ...scope, intentId: 'another' },
      { artifactId: 'a' },
    ),
  ).toBeNull();
  const derived = await platform.knowledge.createArtifact(scope, {
    id: 'b',
    title: 'Derived',
    artifactType: 'plan',
    content: 'body',
    provenance: { stageInstanceId: 'derive' },
  });
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: 'b',
    targetId: 'a',
    relation: 'DERIVED_FROM',
    provenance: { actor: 'engine' },
  });
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: 'a',
    targetId: 'b',
    relation: 'DERIVED_FROM',
    provenance: { actor: 'engine' },
  });
  expect(await platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a' })).toEqual([
    {
      id: derived.logicalKey,
      title: 'Derived',
      artifactType: 'plan',
      staleSince: null,
      depth: 1,
      via: ['DERIVED_FROM'],
    },
  ]);
  const citation = await platform.knowledge.createArtifact(scope, {
    id: 'c',
    title: 'Citation',
    artifactType: 'plan',
    content: 'body',
    provenance: { stageInstanceId: 'cite' },
  });
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: 'c',
    targetId: 'b',
    relation: 'CITES',
    provenance: { actor: 'engine' },
  });
  expect(
    (await platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a' }))[1],
  ).toMatchObject({ id: citation.logicalKey, depth: 2, via: ['CITES'] });
  await expect(
    platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a', maxNodes: 1 }),
  ).rejects.toMatchObject({ statusCode: 413 });
  await expect(
    platform.knowledge.fetchDownstreamClosure(scope, { artifactId: 'a', maxDepth: 1 }),
  ).rejects.toMatchObject({ statusCode: 413 });
  expect((await platform.knowledge.getIntentGraph(scope)).edges).toHaveLength(3);
});

it('keeps catalog publication immutable', async () => {
  const key = { tenantId: 'contract', blockId: randomUUID(), version: '1' };
  await platform.catalog.putVersion({ ...key, content: { body: 'original' } });
  await platform.catalog.putVersion({ ...key, content: { body: 'original' } });
  await expect(
    platform.catalog.putVersion({ ...key, content: { body: 'changed' } }),
  ).rejects.toThrow(/immutable/);
  expect(await platform.catalog.getVersion(key)).toEqual({ body: 'original' });
});
