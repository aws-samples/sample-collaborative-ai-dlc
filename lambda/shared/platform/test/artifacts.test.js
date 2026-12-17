import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { envelopeBytes } from '../../artifact-content-page.js';
import { createPostgresArtifactRepository } from '../postgres/artifacts.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPostgresPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'no-inference',
    },
  });
});
afterAll(async () => {
  await pool?.end();
});
const scopeFor = async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({
    projectId: scope.projectId,
    name: 'Artifact contracts',
  });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Artifact identity' });
  return scope;
};
const artifact = (id, stage, content = '# Original\n') => ({
  id,
  artifactType: 'plan',
  title: id,
  content,
  provenance: { stageInstanceId: stage },
});
const humanScope = async () => {
  const scope = await scopeFor();
  const owner = await platform.identities.resolve({
    issuer: 'https://edit.example.invalid',
    subject: randomUUID(),
  });
  const viewer = await platform.identities.resolve({
    issuer: 'https://edit.example.invalid',
    subject: randomUUID(),
  });
  await platform.membership.change({
    spaceId: scope.projectId,
    userId: owner,
    actorId: owner,
    role: 'owner',
    action: 'space-created',
  });
  await platform.membership.change({
    spaceId: scope.projectId,
    userId: viewer,
    actorId: owner,
    role: 'viewer',
    action: 'member-added',
  });
  await platform.membership.setStageRoleOverride({
    spaceId: scope.projectId,
    actorId: owner,
    override: false,
  });
  await platform.execution.createExecution({
    executionId: scope.intentId,
    ...scope,
    status: 'WAITING',
  });
  const source = await platform.knowledge.createArtifact(scope, artifact('source', 'source-stage'));
  const consumer = await platform.knowledge.createArtifact(
    scope,
    artifact('consumer', 'consumer-stage'),
  );
  await platform.knowledge.linkArtifacts(scope, {
    sourceId: consumer.logicalKey,
    targetId: source.logicalKey,
    relation: 'CONSUMES',
    provenance: { fixture: true },
  });
  return {
    scope,
    actor: { userId: owner, displayName: 'Editor' },
    viewer: { userId: viewer },
    source,
    consumer,
  };
};

it('bounds aggregate archive snapshots before any write and accepts a bounded retry', async () => {
  const scope = await scopeFor();
  const content = 'x'.repeat(4 * 1024 * 1024);
  const sources = [];
  for (let index = 0; index < 8; index++)
    sources.push(
      await platform.knowledge.createArtifact(
        scope,
        artifact(`large-${index}`, `large-stage-${index}`, content),
      ),
    );
  const input = {
    stageInstanceIds: sources.map((source) => source.provenance.stageInstanceId),
    restartId: 'bounded-archive',
    reason: 'Reviewed archival',
    actor: 'fixture',
  };
  // The bodies alone fill 32 MiB; provenance/relationships must count as well.
  await expect(platform.knowledge.supersedeArtifacts(scope, input)).rejects.toMatchObject({
    code: 'ARTIFACT_RESULT_LIMIT',
  });
  expect(await platform.knowledge.readArtifactHeads(scope, { withContent: false })).toHaveLength(8);
  expect(
    (
      await pool.query('SELECT count(*) FROM artifact_checkpoints WHERE intent_id=$1', [
        scope.intentId,
      ])
    ).rows[0].count,
  ).toBe('0');
  await platform.knowledge.updateArtifact(scope, {
    artifactId: sources[0].logicalKey,
    expectedRevision: sources[0].revision,
    expectedHash: sources[0].contentHash,
    content: 'x'.repeat(3 * 1024 * 1024),
    editedBy: 'fixture',
  });
  expect(await platform.knowledge.supersedeArtifacts(scope, input)).toHaveLength(8);
  expect(await platform.knowledge.readArtifactHeads(scope, { withContent: false })).toEqual([]);
}, 60000);

it('separates repeated authored IDs across lanes and keeps intentional same-type siblings distinct', async () => {
  const scope = await scopeFor();
  const first = await platform.knowledge.createArtifact(
    scope,
    artifact('design', 'api-design', 'API contract'),
  );
  const second = await platform.knowledge.createArtifact(
    scope,
    artifact('design', 'ui-design', 'UI contract'),
  );
  expect(first.storageId).not.toBe(second.storageId);
  expect(first.logicalKey).not.toBe(second.logicalKey);
  await expect(
    platform.knowledge.getArtifactContent(scope, { artifactId: 'design' }),
  ).rejects.toMatchObject({ code: 'ambiguous_artifact' });
  const read = await platform.knowledge.getArtifactContent(scope, { artifactId: first.logicalKey });
  expect(read.content).toBe('API contract');
  expect(read.collaborationKey).toBe(first.logicalKey);
  expect(
    await platform.knowledge.getArtifactContent(
      { ...scope, projectId: randomUUID() },
      { artifactId: first.logicalKey },
    ),
  ).toBeNull();
  const sibling = await platform.knowledge.createArtifact(
    scope,
    artifact('supporting-design', 'api-design'),
  );
  expect(sibling.logicalKey).toBe(`${first.logicalKey}#supporting-design`);
  expect(await platform.knowledge.readArtifactHeads(scope)).toHaveLength(3);
});

it('retains immutable references and aliases across supersession, and deduplicates replayed writes', async () => {
  const scope = await scopeFor();
  const original = await platform.knowledge.createArtifact(
    scope,
    artifact('original-plan', 'plan'),
  );
  const pinned = await platform.knowledge.pinArtifactReference(scope, {
    artifactId: original.id,
    versionId: 'current',
  });
  await platform.knowledge.supersedeArtifacts(scope, {
    stageInstanceIds: ['plan'],
    restartId: 'restart',
    reason: 'Reviewed revision',
    actor: 'operator',
  });
  expect(await platform.knowledge.readArtifactHeads(scope)).toEqual([]);
  const input = artifact('revised-plan', 'plan', '# New generation\n');
  const revised = await platform.knowledge.createArtifact(scope, input);
  expect(revised).toMatchObject({
    id: original.id,
    storageId: original.storageId,
    logicalKey: original.logicalKey,
    aliases: ['revised-plan'],
    generation: 2,
  });
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: 'revised-plan' })).content,
  ).toBe(input.content);
  const historyLength = (
    await platform.knowledge.listArtifactVersions(scope, { artifactId: original.id })
  ).length;
  expect(await platform.knowledge.createArtifact(scope, input)).toEqual(revised);
  expect(
    await platform.knowledge.listArtifactVersions(scope, { artifactId: original.id }),
  ).toHaveLength(historyLength);
  expect(await platform.knowledge.readArtifactReference(scope, pinned)).toMatchObject({
    available: true,
    hasNewerVersion: true,
    sourceAvailable: true,
    content: original.content,
  });
});

it('fences worker writes in the same transaction as ownership checks and stamps trusted stage identity', async () => {
  const scope = await scopeFor();
  await platform.execution.createExecution({
    executionId: scope.intentId,
    ...scope,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
  });
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: 'actual-stage',
    stageCallbackId: 'attempt-1',
  };
  await platform.execution.claimStageAttempt({ executionId: scope.intentId, ownership });
  const first = await platform.knowledge.createArtifact(scope, {
    ...artifact('fenced', 'forged-stage'),
    ownership,
  });
  expect(first.provenance.stageInstanceId).toBe('actual-stage');
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    orchestratorRunId: 'run-2',
  });
  await expect(
    platform.knowledge.updateArtifact(scope, {
      artifactId: first.id,
      expectedRevision: first.revision,
      expectedHash: first.contentHash,
      content: 'Stale worker',
      editedBy: 'worker',
      ownership,
    }),
  ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: first.id })).content,
  ).toBe(first.content);
});

it('applies exact double-escaped byte budgets and rejects cross-intent page cursors', async () => {
  const scope = await scopeFor();
  const content = '"\\\n'.repeat(80);
  const a = await platform.knowledge.createArtifact(scope, artifact('a', 'a', content));
  await platform.knowledge.createArtifact(scope, artifact('b', 'b', content));
  const exact = envelopeBytes({ id: a.id, contentKey: a.logicalKey, content });
  const first = await platform.knowledge.readArtifactContentsPage(scope, {
    budget: exact,
    entryLimit: exact,
  });
  expect(first.artifacts).toEqual([{ id: a.id, contentKey: a.logicalKey, content }]);
  expect(first.nextCursor).toBeTruthy();
  const second = await platform.knowledge.readArtifactContentsPage(scope, {
    cursor: first.nextCursor,
    budget: exact,
    entryLimit: exact,
  });
  expect(second.artifacts[0].id).toBe('b');
  expect(second.nextCursor).toBeNull();
  const omitted = await platform.knowledge.readArtifactContentsPage(scope, {
    budget: 100,
    entryLimit: exact - 1,
  });
  expect(omitted.artifacts[0]).toMatchObject({ content: null, contentOmitted: 'too_large' });
  await expect(
    platform.knowledge.readArtifactContentsPage(
      { ...scope, intentId: randomUUID() },
      { cursor: first.nextCursor },
    ),
  ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
});

it('commits human edits, drift, history and parked-run steering together with epoch/revision fences', async () => {
  const { scope, actor, viewer, source, consumer } = await humanScope();
  const edit = {
    artifactId: source.logicalKey,
    actor,
    content: '# Human revision\n',
    ifEditRevision: null,
    collaborationEpoch: source.collaborationEpoch,
  };
  await expect(
    platform.knowledge.editArtifact(scope, { ...edit, actor: viewer }),
  ).rejects.toMatchObject({ statusCode: 403 });
  const result = await platform.knowledge.editArtifact(scope, edit);
  expect(result).toMatchObject({
    artifactId: source.logicalKey,
    staleMarked: [consumer.logicalKey],
    derived: false,
    steering: { kind: 'artifact-edit', status: 'pending', createdBy: actor.userId },
  });
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: source.logicalKey })).content,
  ).toBe(edit.content);
  expect(
    (
      await platform.knowledge.getArtifactContent(scope, {
        artifactId: source.logicalKey,
        revision: 1,
      })
    ).content,
  ).toBe(source.content);
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: consumer.logicalKey }))
      .staleSince,
  ).toBeTruthy();
  await expect(platform.knowledge.editArtifact(scope, edit)).rejects.toMatchObject({
    code: 'edit_conflict',
  });
  const records = await platform.execution.getExecutionRecords(scope.intentId);
  expect(records.steering).toHaveLength(1);
  expect(records.events).toHaveLength(1);
  await platform.execution.updateExecution({ executionId: scope.intentId, status: 'RUNNING' });
  await expect(platform.knowledge.editArtifact(scope, edit)).rejects.toMatchObject({
    code: 'execution_active',
  });
  await platform.knowledge.verifyArtifact(scope, {
    artifactId: consumer.logicalKey,
    actor,
    note: 'Checked against revised source',
  });
  const verified = await platform.knowledge.getArtifactContent(scope, {
    artifactId: consumer.logicalKey,
  });
  expect(verified).toMatchObject({ staleSince: null, verifiedBy: actor.userId });
  await platform.execution.updateExecution({ executionId: scope.intentId, status: 'WAITING' });
  const replacement = await platform.knowledge.createArtifact(
    scope,
    artifact('source', 'source-stage', '# Worker replacement\n'),
  );
  await expect(
    platform.knowledge.editArtifact(scope, { ...edit, ifEditRevision: null }),
  ).rejects.toMatchObject({ code: 'artifact_replaced' });
  expect(replacement.collaborationEpoch).not.toBe(source.collaborationEpoch);
});

it('rolls back the canonical document and all side effects if durable event recording fails', async () => {
  const { scope, actor, source, consumer } = await humanScope();
  const failingPool = {
    query: (...args) => pool.query(...args),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) =>
          sql.startsWith('INSERT INTO application_events')
            ? Promise.reject(Object.assign(new Error('Injected outbox failure'), { code: '23514' }))
            : client.query(sql, params),
        release: (discard) => client.release(discard),
      };
    },
  };
  const failing = createPostgresArtifactRepository(failingPool, { binding: platform.binding });
  await expect(
    failing.editArtifact(scope, {
      artifactId: source.logicalKey,
      actor,
      content: '# Must roll back\n',
      ifEditRevision: null,
      collaborationEpoch: source.collaborationEpoch,
    }),
  ).rejects.toThrow('Injected outbox failure');
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: source.logicalKey })).content,
  ).toBe(source.content);
  expect(
    (await platform.knowledge.getArtifactContent(scope, { artifactId: consumer.logicalKey }))
      .staleSince,
  ).toBeUndefined();
  expect((await platform.execution.getExecutionRecords(scope.intentId)).steering).toEqual([]);
  expect((await platform.execution.getExecutionRecords(scope.intentId)).events).toEqual([]);
});
