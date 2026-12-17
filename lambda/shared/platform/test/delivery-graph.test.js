import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { buildUnitPrRow, buildTrackerSyncRow, deliveryKey } from '../../v2-process-keys.js';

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
const setup = async ({ legacy = false } = {}) => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({ projectId: scope.projectId, name: 'Recorded delivery' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Historical publication' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'SUCCEEDED',
    orchestratorRunId: 'run-1',
    repos: ['org/repo', 'org/unchanged'],
    branch: 'intent/work',
    gitProvider: 'github',
    deliveryPolicyVersion: 1,
  });
  if (legacy)
    await pool.query(
      "UPDATE executions SET data=data-'deliveryPolicyVersion' WHERE execution_id=$1",
      [scope.intentId],
    );
  return scope;
};
const put = (row) =>
  pool.query('INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)', [
    row.executionId,
    row.sk,
    row,
  ]);
const pr = (number = 7) => ({
  repoId: 'org/repo',
  provider: 'github',
  branch: 'intent/work',
  baseBranch: 'main',
  prUrl: `https://example.invalid/org/repo/pull/${number}`,
  prNumber: number,
});
const delivery = (scope, runId = 'run-1') => ({
  ...deliveryKey(scope.intentId, runId),
  executionId: scope.intentId,
  orchestratorRunId: runId,
  status: 'succeeded',
  repositories: [
    {
      repoId: 'org/repo',
      provider: 'github',
      branch: 'intent/work',
      baseBranch: 'main',
      status: 'succeeded',
      pr: pr(),
    },
    { repoId: 'org/unchanged', provider: 'github', branch: 'intent/work', status: 'no_change' },
  ],
});

it('uses captured delivery and unit PR records without exposing private fields or checking providers', async () => {
  const scope = await setup();
  const authority = randomUUID();
  await put({ ...delivery(scope), callbackId: authority, invocationGrant: authority });
  await put({
    ...buildTrackerSyncRow({
      executionId: scope.intentId,
      ...scope,
      pullRequests: [pr()],
      now: '2026-12-16T19:00:00.000Z',
    }),
    state: 'PR_MERGED',
  });
  await put({
    ...buildUnitPrRow({
      executionId: scope.intentId,
      sectionIndex: 0,
      slug: 'api',
      repository: 'org/repo',
      provider: 'github',
      number: 12,
      url: pr(12).prUrl,
      sourceBranch: 'unit/api',
      targetBranch: 'intent/work',
      state: 'MERGED',
      now: '2026-12-16T18:00:00.000Z',
    }),
    callbackId: authority,
  });
  const before = (
    await pool.query('SELECT data FROM process_records WHERE execution_id=$1 ORDER BY record_key', [
      scope.intentId,
    ])
  ).rows;
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  const final = graph.nodes.find((node) => node.type === 'PullRequest');
  const unit = graph.nodes.find((node) => node.type === 'UnitPullRequest');
  expect(final).toMatchObject({
    pr_url: pr().prUrl,
    pr_number: '7',
    repository: 'org/repo',
    branch: 'intent/work',
    state: 'merged',
    recordedOnly: true,
  });
  expect(unit).toMatchObject({
    pr_number: '12',
    section_index: 0,
    unit_slug: 'api',
    state: 'MERGED',
    recordedOnly: true,
  });
  expect(graph.edges).toContainEqual({ source: scope.intentId, target: final.id, label: 'HAS_PR' });
  expect(graph.edges).toContainEqual({
    source: scope.intentId,
    target: unit.id,
    label: 'HAS_UNIT_PR',
  });
  expect(graph.nodes.some((node) => node.repository === 'org/unchanged')).toBe(false);
  expect(graph.unavailableDomains).not.toContain('pull-requests');
  expect(JSON.stringify(graph)).not.toContain(authority);
  expect(
    (
      await pool.query(
        'SELECT data FROM process_records WHERE execution_id=$1 ORDER BY record_key',
        [scope.intentId],
      )
    ).rows,
  ).toEqual(before);
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    orchestratorRunId: 'run-2',
    status: 'FAILED',
  });
  const rewound = await platform.knowledge.getKnowledgeGraph(scope);
  expect(rewound.nodes.some((node) => node.type === 'PullRequest')).toBe(false);
  expect(rewound.nodes.find((node) => node.type === 'UnitPullRequest')).toEqual(unit);
});

it('preserves supported legacy delivery evidence and exposes ambiguous references without choosing one', async () => {
  const scope = await setup({ legacy: true });
  const tracker = buildTrackerSyncRow({
    executionId: scope.intentId,
    ...scope,
    pullRequests: [pr()],
    now: '2026-12-16T19:00:00.000Z',
  });
  await put(tracker);
  const recorded = await platform.knowledge.getKnowledgeGraph(scope);
  expect(recorded.nodes.find((node) => node.type === 'PullRequest').pr_number).toBe('7');
  await pool.query('UPDATE process_records SET data=$2 WHERE execution_id=$1 AND record_key=$3', [
    scope.intentId,
    { ...tracker, pullRequests: [pr(), pr(8)] },
    tracker.sk,
  ]);
  const ambiguous = await platform.knowledge.getKnowledgeGraph(scope);
  expect(ambiguous.nodes.some((node) => node.type === 'PullRequest')).toBe(false);
  expect(ambiguous.warnings).toEqual(['ambiguous-delivery']);
  await pool.query('UPDATE process_records SET data=$2 WHERE execution_id=$1 AND record_key=$3', [
    scope.intentId,
    tracker,
    tracker.sk,
  ]);
  await pool.query(
    `UPDATE executions SET data=data || '{"rewindFromStageId":"design"}'::jsonb WHERE execution_id=$1`,
    [scope.intentId],
  );
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.some(
      (node) => node.type === 'PullRequest',
    ),
  ).toBe(false);
});

it('rejects unsafe recorded links and mismatched source identities, never substituting a generated URL', async () => {
  const scope = await setup();
  const row = delivery(scope);
  row.repositories[0].pr.prUrl = 'javascript:invalid';
  await put(row);
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'DELIVERY_GRAPH_INVALID',
  });
  row.repositories[0].pr.prUrl = 'https://identity@example.invalid/pull/7';
  await pool.query('UPDATE process_records SET data=$2 WHERE execution_id=$1 AND record_key=$3', [
    scope.intentId,
    row,
    row.sk,
  ]);
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'DELIVERY_GRAPH_INVALID',
  });
  row.repositories[0].pr = pr();
  row.executionId = randomUUID();
  await pool.query('UPDATE process_records SET data=$2 WHERE execution_id=$1 AND record_key=$3', [
    scope.intentId,
    row,
    row.sk,
  ]);
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'DELIVERY_GRAPH_INVALID',
  });
});
