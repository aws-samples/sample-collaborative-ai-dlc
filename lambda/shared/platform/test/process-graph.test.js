import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { buildSteeringRow } from '../../v2-process-keys.js';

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
afterAll(async () => pool?.end());
const setup = async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({ projectId: scope.projectId, name: 'Stored decisions' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Historical work' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'SUCCEEDED',
  });
  return scope;
};
const put = (row) =>
  pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    row.executionId,
    row.sk,
    row,
  ]);
const records = async (scope) =>
  (
    await pool.query('SELECT data FROM process_records WHERE execution_id=$1 ORDER BY record_key', [
      scope.intentId,
    ])
  ).rows;

it('projects canonical answers and recorded revision links without exposing authority or inferring influence', async () => {
  const scope = await setup();
  await platform.execution.createHumanTask({
    executionId: scope.intentId,
    humanTaskId: 'decision',
    kind: 'question',
    questions: JSON.stringify([{ text: 'Which database?', options: [{ label: 'PostgreSQL' }] }]),
  });
  const answer = { answers: [{ selectedOptions: [0], freeText: 'Keep transactional ownership' }] };
  expect(
    await platform.execution.answerHumanTask({
      executionId: scope.intentId,
      humanTaskId: 'decision',
      status: 'answered',
      answer,
      answeredBy: 'author',
      answeredByName: 'Reviewer',
    }),
  ).toBeTruthy();
  await platform.execution.createHumanTask({
    executionId: scope.intentId,
    humanTaskId: 'retired',
    kind: 'question',
    status: 'superseded',
    questions: [{ text: 'Previous question' }],
  });
  await platform.execution.createHumanTask({
    executionId: scope.intentId,
    humanTaskId: 'approval',
    kind: 'approval',
    prompt: 'Approve?',
  });
  const correction = {
    ...buildSteeringRow({
      executionId: scope.intentId,
      steerId: 'correction',
      kind: 'revision',
      message: 'Retain the original data model',
      targetGateId: 'decision',
      createdBy: 'author',
      now: '2026-12-16T19:00:00.000Z',
    }),
    status: 'consumed',
    consumedAt: '2026-12-16T19:01:00.000Z',
    consumedByStageInstanceId: 'design',
  };
  await put(correction);
  const artifact = await platform.knowledge.createArtifact(scope, {
    id: 'design',
    artifactType: 'plan',
    title: 'Design',
    content: '# Design\n',
    provenance: { executionId: scope.intentId, stageInstanceId: 'design' },
  });
  await platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: artifact.logicalKey,
    sourceHash: artifact.contentHash,
  });
  const authority = randomUUID();
  await pool.query(
    `UPDATE process_records SET data=data || jsonb_build_object('callbackId',$2::text,'invocationGrant',$2::text)
     WHERE execution_id=$1`,
    [scope.intentId, authority],
  );
  const before = await records(scope);
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  const question = graph.nodes.find((node) => node.humanTaskId === 'decision');
  const steer = graph.nodes.find((node) => node.steerId === correction.steerId);
  expect(question).toMatchObject({
    type: 'Question',
    label: 'Which database?',
    status: 'answered',
    answeredByName: 'Reviewer',
  });
  expect(JSON.parse(question.answer)).toEqual(answer);
  expect(steer).toMatchObject({
    type: 'Steering',
    label: correction.message,
    status: 'consumed',
    targetGateId: 'decision',
  });
  expect(graph.edges).toContainEqual({ source: steer.id, target: question.id, label: 'REVISES' });
  expect(graph.edges).toContainEqual({
    source: scope.intentId,
    target: question.id,
    label: 'CONTAINS',
  });
  expect(graph.nodes.find((node) => node.humanTaskId === 'retired')).toMatchObject({
    status: 'superseded',
    answer: null,
  });
  expect(graph.nodes.some((node) => node.humanTaskId === 'approval')).toBe(false);
  expect(graph.edges.some((edge) => edge.label === 'INFLUENCES')).toBe(false);
  expect(graph.unavailableDomains).not.toContain('artifact-influence');
  expect(JSON.stringify(graph)).not.toContain(authority);
  expect(JSON.stringify(graph)).not.toContain('callbackId');
  expect(await records(scope)).toEqual(before);
});

it('keeps identical question IDs scoped and rejects corrupt source shapes instead of inventing graph nodes', async () => {
  const first = await setup(),
    second = await setup();
  for (const scope of [first, second])
    await platform.execution.createHumanTask({
      executionId: scope.intentId,
      humanTaskId: 'reused',
      kind: 'question',
      questions: [{ text: scope.intentId }],
    });
  const a = await platform.knowledge.getKnowledgeGraph(first);
  const b = await platform.knowledge.getKnowledgeGraph(second);
  expect(a.nodes.find((node) => node.type === 'Question').id).not.toBe(
    b.nodes.find((node) => node.type === 'Question').id,
  );
  expect(JSON.stringify(a)).not.toContain(second.intentId);
  await put(
    buildSteeringRow({
      executionId: first.intentId,
      steerId: 'foreign-target',
      kind: 'revision',
      message: 'No foreign edge',
      targetGateId: 'only-in-other-intent',
      now: '2026-12-16T20:00:00.000Z',
    }),
  );
  await platform.execution.createHumanTask({
    executionId: second.intentId,
    humanTaskId: 'only-in-other-intent',
    kind: 'question',
    questions: [{ text: 'Foreign' }],
  });
  expect(
    (await platform.knowledge.getKnowledgeGraph(first)).edges.some(
      (edge) => edge.label === 'REVISES',
    ),
  ).toBe(false);
  await pool.query(
    `UPDATE process_records SET data=data || '{"questions":"not-json"}'::jsonb
     WHERE execution_id=$1 AND record_key='HUMAN#reused'`,
    [first.intentId],
  );
  await expect(platform.knowledge.getKnowledgeGraph(first)).rejects.toMatchObject({
    code: 'PROCESS_GRAPH_INVALID',
  });
});

it('reads the complete bounded question set and refuses over-limit history', async () => {
  const scope = await setup();
  await pool.query(
    `INSERT INTO process_records(execution_id,record_key,data)
     SELECT $1,'HUMAN#q'||n,jsonb_build_object('executionId',$1::text,'humanTaskId','q'||n,
       'kind','question','status','pending','questions','[]')
     FROM generate_series(1,5000) n`,
    [scope.intentId],
  );
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.filter(
      (node) => node.type === 'Question',
    ),
  ).toHaveLength(5000);
  await platform.execution.createHumanTask({
    executionId: scope.intentId,
    humanTaskId: 'extra',
    kind: 'question',
    questions: [{ text: 'Must not return a partial set' }],
  });
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'PROCESS_GRAPH_LIMIT',
  });
});
