import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresCodeFiles } from '../postgres/code-files.js';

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
  await platform.knowledge.createProject({ projectId: scope.projectId, name: 'File provenance' });
  await platform.knowledge.ensureIntent({ ...scope, title: 'Recorded code' });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
  });
  await platform.execution.putUnitPlan({
    executionId: scope.intentId,
    units: [
      { slug: 'api', dependsOn: [] },
      { slug: 'web', dependsOn: ['api'] },
    ],
    batches: [['api'], ['web']],
  });
  return scope;
};
const leg = async (scope, unitSlug = 'api', callback = 'attempt-1') => {
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: `code-${unitSlug}`,
    stageCallbackId: callback,
  };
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
    stageCallbackId: callback,
    unitSlug,
    sectionIndex: 0,
    state: 'RUNNING',
  });
  return ownership;
};
const batch = (commit = 'a', files = [{ filePath: 'src/app.ts' }]) => ({
  repository: 'org/repo',
  commitRef: commit.repeat(40),
  files,
});
const requirements = (title = 'Preserve access') =>
  `\`\`\`yaml\nrequirements:\n  - id: access\n    title: ${title}\n\`\`\`\n`;
const source = (scope) =>
  platform.knowledge.createArtifact(scope, {
    id: 'requirements',
    artifactType: 'requirements',
    title: 'Requirements',
    content: requirements(),
    provenance: { executionId: scope.intentId, stageInstanceId: 'requirements' },
  });
const project = (scope, artifact) =>
  platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: artifact.logicalKey,
    sourceHash: artifact.contentHash,
  });
const history = async (scope) =>
  (
    await pool.query(
      'SELECT data FROM code_file_versions WHERE project_id=$1 AND intent_id=$2 ORDER BY code_file_id,revision',
      [scope.projectId, scope.intentId],
    )
  ).rows.map((row) => row.data);

it('supports long canonical UTF-8 paths without oversized database index keys', async () => {
  const scope = await setup(),
    ownership = await leg(scope);
  const filePath =
    Array.from({ length: 12 }, (_entry, directory) =>
      Array.from({ length: 80 }, (_character, letter) =>
        String.fromCodePoint(0x4e00 + directory * 80 + letter),
      ).join(''),
    ).join('/') + '.ts';
  expect(filePath.length).toBeLessThanOrEqual(1024);
  expect(Buffer.byteLength(filePath)).toBeGreaterThan(2704);
  await platform.knowledge.ingestCodeFiles(scope, batch('a', [{ filePath }]), { ownership });
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.find(
      (node) => node.type === 'CodeFile',
    ).file_path,
  ).toBe(filePath);
});

it('captures typed evidence from the canonical source even before projection, without guessing unresolved references', async () => {
  const scope = await setup(),
    ownership = await leg(scope),
    artifact = await source(scope);
  const files = [
    {
      filePath: 'src/app.ts',
      evidenceIds: ['access', 'unknown'],
      traceabilitySource: 'aidlc-traceability',
    },
  ];
  expect(await platform.knowledge.ingestCodeFiles(scope, batch('a', files), { ownership })).toEqual(
    {
      codeFiles: 1,
      evidenceEdges: 1,
      unresolvedEvidenceIds: ['unknown'],
    },
  );
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'DERIVATION_REQUIRED',
  });
  await project(scope, artifact);
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  const code = graph.nodes.find((node) => node.type === 'CodeFile');
  const item = graph.nodes.find((node) => node.type === 'Requirement');
  expect(code).toMatchObject({
    file_path: 'src/app.ts',
    commit_ref: 'a'.repeat(40),
    unit_slug: 'api',
    graphLayer: 'implementation',
    recordedOnly: true,
    unresolvedEvidenceCount: 1,
  });
  expect(graph.edges).toContainEqual({ source: item.id, target: code.id, label: 'IMPLEMENTED_BY' });
  expect(graph.edges).toContainEqual({
    source: `unit:${scope.intentId}:api`,
    target: code.id,
    label: 'IMPLEMENTED_BY',
  });
  expect(graph.warnings).toContain('unresolved-code-evidence');
  expect(graph.unavailableDomains).not.toContain('code-files');
  expect(JSON.stringify(graph)).not.toContain(ownership.stageCallbackId);
  expect(await platform.knowledge.ingestCodeFiles(scope, batch('a', files), { ownership })).toEqual(
    {
      codeFiles: 1,
      evidenceEdges: 0,
      unresolvedEvidenceIds: ['unknown'],
    },
  );
  expect(await history(scope)).toHaveLength(1);
});

it('does not silently attach old commits to changed artifact revisions', async () => {
  const scope = await setup(),
    ownership = await leg(scope),
    artifact = await source(scope);
  const files = [{ filePath: 'src/app.ts', evidenceIds: ['access'] }];
  await platform.knowledge.ingestCodeFiles(scope, batch('a', files), { ownership });
  await project(scope, artifact);
  const updated = await platform.knowledge.updateArtifact(scope, {
    artifactId: artifact.logicalKey,
    expectedRevision: artifact.revision,
    expectedHash: artifact.contentHash,
    content: requirements('Revised access contract'),
    editedBy: 'fixture-editor',
  });
  await project(scope, updated);
  const stale = await platform.knowledge.getKnowledgeGraph(scope);
  const requirement = stale.nodes.find((node) => node.type === 'Requirement');
  expect(
    stale.edges.some((edge) => edge.source === requirement.id && edge.label === 'IMPLEMENTED_BY'),
  ).toBe(false);
  expect(stale.warnings).toContain('stale-code-evidence');
  await platform.knowledge.ingestCodeFiles(scope, batch('b', files), { ownership });
  const refreshed = await platform.knowledge.getKnowledgeGraph(scope);
  const code = refreshed.nodes.find((node) => node.type === 'CodeFile');
  expect(code.commit_ref).toBe('b'.repeat(40));
  expect(refreshed.edges).toContainEqual({
    source: requirement.id,
    target: code.id,
    label: 'IMPLEMENTED_BY',
  });
  expect(refreshed.warnings ?? []).not.toContain('stale-code-evidence');
  expect(
    (await history(scope)).filter((row) => row.metadata.commit_ref === 'a'.repeat(40)),
  ).toHaveLength(2);
});

it('keeps identical committed files in parallel lanes separate', async () => {
  const scope = await setup();
  const api = await leg(scope, 'api'),
    web = await leg(scope, 'web');
  await Promise.all([
    platform.knowledge.ingestCodeFiles(scope, batch(), { ownership: api }),
    platform.knowledge.ingestCodeFiles(scope, batch(), { ownership: web }),
  ]);
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  const files = graph.nodes.filter((node) => node.type === 'CodeFile');
  expect(files).toHaveLength(2);
  expect(new Set(files.map((node) => node.id)).size).toBe(2);
  expect(new Set(files.map((node) => node.unit_slug))).toEqual(new Set(['api', 'web']));
  for (const file of files)
    expect(graph.edges).toContainEqual({
      source: `unit:${scope.intentId}:${file.unit_slug}`,
      target: file.id,
      label: 'IMPLEMENTED_BY',
    });
  await expect(
    platform.knowledge.ingestCodeFiles(scope, { ...batch(), unitSlug: 'web' }, { ownership: api }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
});

it('retains immutable history on rewind and never revives a superseded result through a delayed duplicate', async () => {
  const scope = await setup(),
    ownership = await leg(scope);
  await platform.knowledge.ingestCodeFiles(scope, batch('a'), { ownership });
  await platform.knowledge.ingestCodeFiles(scope, batch('b'), { ownership });
  await platform.knowledge.ingestCodeFiles(scope, batch('a'), { ownership });
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.find(
      (node) => node.type === 'CodeFile',
    ).commit_ref,
  ).toBe('b'.repeat(40));
  await platform.knowledge.supersedeArtifacts(scope, {
    stageInstanceIds: [ownership.stageInstanceId],
    restartId: 'rewind-code',
    reason: 'Replace stage output',
    actor: 'operator',
  });
  await platform.knowledge.ingestCodeFiles(scope, batch('b'), { ownership });
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.some(
      (node) => node.type === 'CodeFile',
    ),
  ).toBe(false);
  await platform.execution.updateStageState({
    executionId: scope.intentId,
    stageInstanceId: ownership.stageInstanceId,
    ownership,
    state: 'SUCCEEDED',
  });
  const next = await leg(scope, 'api', 'attempt-2');
  await expect(
    platform.knowledge.ingestCodeFiles(scope, batch('c'), { ownership }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await platform.knowledge.ingestCodeFiles(scope, batch('b'), { ownership: next });
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.find(
      (node) => node.type === 'CodeFile',
    ).commit_ref,
  ).toBe('b'.repeat(40));
  expect(
    (await history(scope))
      .filter((row) => row.metadata.commit_ref === 'b'.repeat(40))
      .map((row) => row.revision),
  ).toEqual([1, 2, 3]);
});

it('rolls back the entire observation when refresh-hint persistence fails', async () => {
  const scope = await setup(),
    ownership = await leg(scope);
  await platform.knowledge.ingestCodeFiles(scope, batch('a'), { ownership });
  const before = await history(scope);
  const faulty = createPostgresCodeFiles(
    {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql, params) =>
            sql.startsWith('INSERT INTO application_events')
              ? Promise.reject(new Error('Injected file hint failure'))
              : client.query(sql, params),
          release: (discard) => client.release(discard),
        };
      },
    },
    { binding: platform.binding },
  );
  await expect(faulty.ingestCodeFiles(scope, batch('b'), { ownership })).rejects.toThrow(
    'Injected file hint failure',
  );
  expect(await history(scope)).toEqual(before);
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.find(
      (node) => node.type === 'CodeFile',
    ).commit_ref,
  ).toBe('a'.repeat(40));
});

it('rejects invalid paths, oversized batches, foreign scope and retired owners before changing files', async () => {
  const scope = await setup(),
    ownership = await leg(scope);
  for (const filePath of ['/tmp/file.ts', '../file.ts', './src/file.ts', 'C:/file.ts'])
    await expect(
      platform.knowledge.ingestCodeFiles(scope, batch('a', [{ filePath }]), { ownership }),
    ).rejects.toMatchObject({ code: 'INVALID_CODE_FILES' });
  await expect(
    platform.knowledge.ingestCodeFiles(
      scope,
      batch('a', [{ filePath: 'same.ts' }, { filePath: 'same.ts' }]),
      { ownership },
    ),
  ).rejects.toMatchObject({ code: 'DUPLICATE_FILE_PATH' });
  await expect(
    platform.knowledge.ingestCodeFiles(
      scope,
      batch(
        'a',
        Array.from({ length: 9 }, (_, index) => ({
          filePath: `src/${index}.ts`,
          summary: 'x'.repeat(500000),
        })),
      ),
      { ownership },
    ),
  ).rejects.toMatchObject({ code: 'CODE_GRAPH_LIMIT' });
  await expect(
    platform.knowledge.ingestCodeFiles({ ...scope, projectId: randomUUID() }, batch(), {
      ownership,
    }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    orchestratorRunId: 'run-2',
  });
  await expect(
    platform.knowledge.ingestCodeFiles(scope, batch(), { ownership }),
  ).rejects.toMatchObject({ code: 'CONDITION_FAILED' });
  expect(await history(scope)).toEqual([]);
});
