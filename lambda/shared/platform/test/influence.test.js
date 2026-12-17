import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { createDatabase, migrateDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresArtifactRepository } from '../postgres/artifacts.js';
import { buildSteeringRow } from '../../v2-process-keys.js';

let admin, pool, platform;
const databaseName = `influence_${randomUUID().replaceAll('-', '')}`;
beforeAll(async () => {
  admin = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.PLATFORM_TEST_DATABASE);
  url.pathname = `/${databaseName}`;
  pool = createDatabase({ provider: 'local', connectionString: url.toString() });
  await migrateDatabase(pool);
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
  await admin?.query(`DROP DATABASE "${databaseName}"`);
  await admin?.end();
});
const setup = async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  const ownership = {
    stageInstanceId: 'design',
    stageCallbackId: randomUUID(),
    orchestratorRunId: 'run-1',
  };
  await platform.knowledge.createProject({
    projectId: scope.projectId,
    name: 'Recorded input provenance',
  });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Input history' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'RUNNING',
    orchestratorRunId: ownership.orchestratorRunId,
  });
  await platform.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership,
    stageId: 'design',
  });
  return { scope, ownership };
};
const question = async (scope, id, stageInstanceId = 'design', answered = true) => {
  await platform.execution.createHumanTask({
    executionId: scope.intentId,
    humanTaskId: id,
    stageInstanceId,
    kind: 'question',
    questions: JSON.stringify([{ text: `Question ${id}?` }]),
  });
  if (answered)
    await platform.execution.answerHumanTask({
      executionId: scope.intentId,
      humanTaskId: id,
      status: 'answered',
      answer: { answers: [{ freeText: 'Use the approved design', selectedOptions: [] }] },
      answeredBy: 'reviewer',
      answeredByName: 'Reviewer',
    });
};
const artifactInput = (ownership) => ({
  id: 'plan',
  title: 'Plan',
  artifactType: 'plan',
  content: '# Plan\n',
  provenance: { stageInstanceId: 'caller-cannot-spoof-this' },
  ownership,
});
const project = (scope, artifact) =>
  platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: artifact.logicalKey,
    sourceHash: artifact.contentHash,
  });
const links = async (scope) =>
  (
    await pool.query(
      'SELECT * FROM artifact_influences WHERE project_id=$1 AND intent_id=$2 ORDER BY source_key,target_revision',
      [scope.projectId, scope.intentId],
    )
  ).rows;
const steering = async (scope, id = 'steer') => {
  const row = buildSteeringRow({
    executionId: scope.intentId,
    steerId: id,
    kind: 'gate-steer',
    message: 'Preserve the reviewed boundary',
    createdBy: 'reviewer',
    now: '2026-12-16T21:00:00.000Z',
  });
  await pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    scope.intentId,
    row.sk,
    row,
  ]);
  return row;
};

it('captures same-stage answered input only on a new owned artifact observation, not on a delayed retry', async () => {
  const { scope, ownership } = await setup();
  await question(scope, 'answered');
  await question(scope, 'pending', 'design', false);
  await question(scope, 'other-stage', 'implementation');
  const first = await platform.knowledge.createArtifact(scope, artifactInput(ownership));
  expect((await links(scope)).map((row) => row.source_key)).toEqual(['HUMAN#answered']);
  await platform.execution.answerHumanTask({
    executionId: scope.intentId,
    humanTaskId: 'pending',
    status: 'answered',
    answer: 'Later input',
  });
  expect(await platform.knowledge.createArtifact(scope, artifactInput(ownership))).toEqual(first);
  expect(await links(scope)).toHaveLength(1);
  const next = { ...ownership, stageCallbackId: randomUUID() };
  await platform.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership: next,
    stageId: 'design',
  });
  const refreshed = await platform.knowledge.createArtifact(scope, artifactInput(next));
  expect(refreshed.revision).toBe(first.revision + 1);
  expect(await links(scope)).toHaveLength(3);
  await project(scope, refreshed);
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  expect(graph.edges.filter((edge) => edge.label === 'INFLUENCES')).toEqual(
    expect.arrayContaining([
      {
        source: JSON.stringify(['question', scope.intentId, 'answered']),
        target: refreshed.logicalKey,
        label: 'INFLUENCES',
      },
      {
        source: JSON.stringify(['question', scope.intentId, 'pending']),
        target: refreshed.logicalKey,
        label: 'INFLUENCES',
      },
    ]),
  );
  expect(
    graph.edges.some(
      (edge) =>
        edge.source === JSON.stringify(['question', scope.intentId, 'other-stage']) &&
        edge.label === 'INFLUENCES',
    ),
  ).toBe(false);
  expect(graph.warnings ?? []).not.toContain('stale-influence-evidence');
  expect(JSON.stringify(graph)).not.toContain(ownership.stageCallbackId);
  expect(JSON.stringify(graph)).not.toContain(next.stageCallbackId);
  expect(graph.unavailableDomains).toEqual([]);
});

it('keeps historical influence but never attaches it to an unowned later artifact revision', async () => {
  const { scope, ownership } = await setup();
  await question(scope, 'answered');
  const original = await platform.knowledge.createArtifact(scope, artifactInput(ownership));
  const changed = await platform.knowledge.updateArtifact(scope, {
    artifactId: original.logicalKey,
    expectedRevision: original.revision,
    expectedHash: original.contentHash,
    content: '# Independently revised\n',
    editedBy: 'editor',
  });
  await project(scope, changed);
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  expect(graph.edges.some((edge) => edge.label === 'INFLUENCES')).toBe(false);
  expect(graph.warnings).toContain('stale-influence-evidence');
  expect((await links(scope))[0].target_revision).toBe(original.revision);
});

it('records explicit consumed steering under the active stage fence and preserves it idempotently', async () => {
  const { scope, ownership } = await setup();
  const source = await steering(scope);
  const artifact = await platform.knowledge.createArtifact(scope, artifactInput(ownership));
  await expect(
    platform.knowledge.linkSteeringInfluences(scope, { steerIds: [source.steerId] }, { ownership }),
  ).rejects.toMatchObject({ code: 'INFLUENCE_SOURCE_NOT_READY' });
  expect(
    (await platform.execution.listPendingSteering(scope.intentId)).map((row) => row.steerId),
  ).toEqual(['steer']);
  const consumed = await platform.execution.markSteeringConsumed({
    executionId: scope.intentId,
    steerId: source.steerId,
    createdAt: source.createdAt,
    ownership,
  });
  expect(consumed.consumedByStageInstanceId).toBe(ownership.stageInstanceId);
  expect(
    await platform.execution.markSteeringConsumed({
      executionId: scope.intentId,
      steerId: source.steerId,
      createdAt: source.createdAt,
      ownership,
    }),
  ).toBeNull();
  for (let attempt = 0; attempt < 2; attempt++)
    expect(
      await platform.knowledge.linkSteeringInfluences(
        scope,
        {
          steerIds: [source.steerId],
          stageInstanceId: ownership.stageInstanceId,
        },
        { ownership },
      ),
    ).toEqual({ linked: 1 });
  expect(await links(scope)).toHaveLength(1);
  await project(scope, artifact);
  expect((await platform.knowledge.getKnowledgeGraph(scope)).edges).toContainEqual({
    source: JSON.stringify(['steering', scope.intentId, source.steerId]),
    target: artifact.logicalKey,
    label: 'INFLUENCES',
  });
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    orchestratorRunId: 'run-2',
  });
  await expect(
    platform.knowledge.linkSteeringInfluences(scope, { steerIds: [source.steerId] }, { ownership }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await links(scope)).toHaveLength(1);
});

it('refuses stale steering consumers and does not consume a pending correction after its run changes', async () => {
  const { scope, ownership } = await setup();
  const source = await steering(scope);
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    orchestratorRunId: 'new-run',
  });
  await expect(
    platform.execution.markSteeringConsumed({
      executionId: scope.intentId,
      steerId: source.steerId,
      createdAt: source.createdAt,
      ownership,
    }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(
    (await platform.execution.listPendingSteering(scope.intentId)).map((row) => row.steerId),
  ).toEqual(['steer']);
});

it('rolls back canonical content if its input provenance cannot commit', async () => {
  const { scope, ownership } = await setup();
  await question(scope, 'answered');
  const faulty = createPostgresArtifactRepository(
    {
      connect: async () => {
        const db = await pool.connect();
        return {
          query: (sql, params) =>
            sql.startsWith('INSERT INTO artifact_influences')
              ? Promise.reject(new Error('Injected influence write failure'))
              : db.query(sql, params),
          release: (discard) => db.release(discard),
        };
      },
    },
    { binding: platform.binding },
  );
  await expect(faulty.createArtifact(scope, artifactInput(ownership))).rejects.toThrow(
    'Injected influence write failure',
  );
  expect(
    (await pool.query('SELECT count(*) FROM artifact_heads WHERE intent_id=$1', [scope.intentId]))
      .rows[0].count,
  ).toBe('0');
  expect(
    (
      await pool.query('SELECT count(*) FROM influence_sources WHERE intent_id=$1', [
        scope.intentId,
      ])
    ).rows[0].count,
  ).toBe('0');
  expect(await links(scope)).toEqual([]);
});
