import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresProjectKnowledge } from '../postgres/project-knowledge.js';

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
const setup = async (projectId = randomUUID()) => {
  const scope = { projectId, intentId: randomUUID() };
  if (!(await platform.knowledge.getProject(projectId)))
    await platform.knowledge.createProject({ projectId, name: 'Corpus contracts' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Source intent' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
  });
  return scope;
};
const owner = { ifOrchestratorRunId: 'run-1' };
const versions = async (scope, kind = 'TeamKnowledge') =>
  (
    await pool.query(
      `SELECT data FROM project_knowledge_versions WHERE project_id=$1 AND kind=$2
     ORDER BY record_id,revision`,
      [scope.projectId, kind],
    )
  ).rows.map((row) => row.data);

it('keeps canonical project corpora separate by project/kind and includes shared agent knowledge across intents', async () => {
  const first = await setup();
  const second = await setup();
  const otherIntent = await setup(first.projectId);
  for (const scope of [first, second])
    await platform.knowledge.recordTeamKnowledge(
      scope,
      {
        id: 'shared',
        content: scope.projectId,
      },
      owner,
    );
  await platform.knowledge.recordTeamKnowledge(
    first,
    {
      id: 'backend',
      content: 'Use transactions',
      agentRef: 'backend',
    },
    owner,
  );
  await platform.knowledge.recordTeamKnowledge(
    first,
    {
      id: 'frontend',
      content: 'Preserve keyboard access',
      agentRef: 'frontend',
    },
    owner,
  );
  await platform.knowledge.recordLearningRule(
    first,
    {
      id: 'shared',
      content: 'Keep ownership checks atomic',
      layer: 'team-learnings',
    },
    owner,
  );
  const rows = await platform.knowledge.getTeamKnowledge(otherIntent, { agentRef: 'backend' });
  expect(rows.map((row) => row.id).toSorted()).toEqual(['backend', 'shared']);
  expect(rows.find((row) => row.id === 'shared').content).toBe(first.projectId);
  expect((await platform.knowledge.getLearningRules(otherIntent))[0]).toMatchObject({
    id: 'shared',
    layer: 'team-learnings',
    pairing: 'feedforward-only',
    created_by_intent_id: first.intentId,
    created_by_execution_id: first.intentId,
  });
  expect(await platform.knowledge.getLearningRules(second)).toEqual([]);
  const graph = await platform.knowledge.getKnowledgeGraph(otherIntent);
  const corpus = graph.nodes.filter((node) =>
    ['TeamKnowledge', 'LearningRule'].includes(node.type),
  );
  expect(corpus).toHaveLength(4);
  expect(new Set(corpus.map((node) => node.id)).size).toBe(4);
  for (const node of corpus) {
    expect(node.createdByIntentId).toBe(first.intentId);
    expect(graph.edges).toContainEqual({
      source: node.id,
      target: otherIntent.intentId,
      label: 'INFORMS',
    });
  }
});

it('stamps trusted provenance, deduplicates retries, and preserves every changed canonical revision', async () => {
  const scope = await setup();
  const input = {
    id: 'guidance',
    title: 'Original',
    content: 'Canonical first revision',
    props: {
      project_id: 'foreign-project',
      created_by_intent_id: 'foreign-intent',
      created_by_execution_id: 'foreign-run',
      created_at: 'spoofed',
      edited_by: 'forged-human',
      verified_by: 'forged-reviewer',
      custom: ['preserved', 'metadata'],
    },
  };
  const [first, retry] = await Promise.all([
    platform.knowledge.recordTeamKnowledge(scope, input, { ...owner, expectedRevision: 0 }),
    platform.knowledge.recordTeamKnowledge(scope, input, { ...owner, expectedRevision: 0 }),
  ]);
  expect(first).toEqual(retry);
  expect(first).not.toHaveProperty('content');
  const row = (await platform.knowledge.getTeamKnowledge(scope))[0];
  expect(row).toMatchObject({
    project_id: scope.projectId,
    created_by_intent_id: scope.intentId,
    created_by_execution_id: scope.intentId,
    revision: 1,
    custom: '["preserved","metadata"]',
  });
  expect(row).not.toHaveProperty('verified_by');
  expect(row).not.toHaveProperty('edited_by');
  expect(row.created_at).not.toBe('spoofed');
  expect(await versions(scope)).toHaveLength(1);
  await platform.knowledge.recordTeamKnowledge(
    scope,
    {
      id: input.id,
      title: 'Revised',
      content: 'Canonical second revision',
    },
    { ...owner, expectedRevision: 1 },
  );
  expect((await versions(scope)).map((version) => version.content)).toEqual([
    'Canonical first revision',
    'Canonical second revision',
  ]);
  expect((await platform.knowledge.getTeamKnowledge(scope))[0]).toMatchObject({
    revision: 2,
    custom: '["preserved","metadata"]',
  });
});

it('checks current run and stage attempts inside writes, including a rewind race', async () => {
  const scope = { ...(await setup()), stageInstanceId: 'stage' };
  const ownership = {
    stageInstanceId: 'stage',
    stageCallbackId: 'attempt-1',
    orchestratorRunId: 'run-1',
  };
  await platform.execution.claimStageAttempt({ executionId: scope.intentId, ownership });
  await platform.knowledge.recordTeamKnowledge(
    scope,
    { id: 'fenced', content: 'Current' },
    { ownership },
  );
  await platform.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership: { ...ownership, stageCallbackId: 'attempt-2' },
  });
  await expect(
    platform.knowledge.recordTeamKnowledge(
      scope,
      {
        id: 'fenced',
        content: 'Stale attempt',
      },
      { ownership },
    ),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const blocker = await pool.connect();
  let releaseAttempted;
  const attempted = new Promise((resolve) => {
    releaseAttempted = resolve;
  });
  const competingPool = {
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) => {
          if (sql.startsWith('SELECT data FROM executions')) releaseAttempted();
          return client.query(sql, params);
        },
        release: (discard) => client.release(discard),
      };
    },
  };
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM executions WHERE execution_id=$1 FOR UPDATE', [
      scope.intentId,
    ]);
    const repository = createPostgresProjectKnowledge(competingPool, { binding: platform.binding });
    const pending = expect(
      repository.recordTeamKnowledge(
        scope,
        {
          id: 'fenced',
          content: 'Stale run',
        },
        { ownership: { ...ownership, stageCallbackId: 'attempt-2' } },
      ),
    ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
    await attempted;
    await blocker.query(
      `UPDATE executions SET data=data || '{"orchestratorRunId":"run-2"}'::jsonb WHERE execution_id=$1`,
      [scope.intentId],
    );
    await blocker.query('COMMIT');
    await pending;
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  expect((await platform.knowledge.getTeamKnowledge(scope))[0].content).toBe('Current');
  expect(await versions(scope)).toHaveLength(1);
  await expect(
    platform.knowledge.recordLearningRule(scope, {
      id: 'rule',
      content: 'No unowned writes',
    }),
  ).rejects.toMatchObject({ code: 'INVALID_IDENTIFIER' });
});

it('rejects revision races and rolls back a head when its immutable history cannot commit', async () => {
  const scope = await setup();
  await platform.knowledge.recordTeamKnowledge(scope, { id: 'race', content: 'Original' }, owner);
  const results = await Promise.allSettled(
    ['first', 'second'].map((content) =>
      platform.knowledge.recordTeamKnowledge(
        scope,
        { id: 'race', content },
        {
          ...owner,
          expectedRevision: 1,
        },
      ),
    ),
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((result) => result.status === 'rejected').reason.code).toBe(
    'CONDITION_FAILED',
  );
  const before = await platform.knowledge.getTeamKnowledge(scope);
  const faulty = createPostgresProjectKnowledge(
    {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql, params) =>
            sql.includes('INSERT INTO project_knowledge_versions')
              ? Promise.reject(new Error('Injected history failure'))
              : client.query(sql, params),
          release: (discard) => client.release(discard),
        };
      },
    },
    { binding: platform.binding },
  );
  await expect(
    faulty.recordTeamKnowledge(
      scope,
      {
        id: 'race',
        content: 'Must not commit',
      },
      owner,
    ),
  ).rejects.toThrow('Injected history failure');
  expect(await platform.knowledge.getTeamKnowledge(scope)).toEqual(before);
  expect(await versions(scope)).toHaveLength(2);
});

it('refuses foreign ownership, platform mismatches, invalid layers and exact byte-limit overflow', async () => {
  const scope = await setup();
  const foreign = await setup();
  await expect(
    platform.knowledge.recordLearningRule(
      {
        ...scope,
        projectId: foreign.projectId,
      },
      { id: 'r', content: 'Foreign' },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  const changedPlatform = createPostgresProjectKnowledge(pool, {
    binding: { ...platform.binding, workflowVersion: 'different' },
  });
  await expect(
    changedPlatform.recordLearningRule(
      scope,
      {
        id: 'r',
        content: 'Wrong host',
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'EXECUTION_PLATFORM_MISMATCH' });
  await expect(
    platform.knowledge.recordLearningRule(
      scope,
      {
        id: 'r',
        content: 'Invalid',
        layer: 'organization',
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'INVALID_LEARNING_LAYER' });
  const content = '\u00e9'.repeat(32768);
  await platform.knowledge.recordLearningRule(scope, { id: 'limit', content }, owner);
  await expect(
    platform.knowledge.recordLearningRule(
      scope,
      {
        id: 'overflow',
        content: `${content}a`,
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'INVALID_KNOWLEDGE_TEXT' });
  expect((await platform.knowledge.getLearningRules(scope))[0].content).toBe(content);
  await platform.execution.updateExecution({ executionId: scope.intentId, status: 'CANCELLED' });
  await expect(
    platform.knowledge.recordLearningRule(
      scope,
      {
        id: 'cancelled',
        content: 'Late',
      },
      owner,
    ),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
});

it('refuses oversized stored corpora instead of returning a truncated successful graph', async () => {
  const scope = await setup();
  await pool.query(
    `INSERT INTO project_knowledge(project_id,kind,record_id,revision,digest,request_hash,data)
     SELECT $1,'TeamKnowledge',n::text,1,repeat('0',64),repeat('0',64),
       jsonb_build_object('id',n::text,'label','TeamKnowledge','content','fixture')
     FROM generate_series(1,5001) n`,
    [scope.projectId],
  );
  await expect(platform.knowledge.getTeamKnowledge(scope)).rejects.toMatchObject({
    code: 'KNOWLEDGE_RESULT_LIMIT',
  });
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'KNOWLEDGE_RESULT_LIMIT',
  });
});
