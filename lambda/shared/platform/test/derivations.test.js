import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { createDatabase } from '../postgres/database.js';
import { createPostgresPlatform } from '../postgres/index.js';
import { createPostgresArtifactRepository } from '../postgres/artifacts.js';
import { artifactProjection } from '../postgres/derivations.js';
import { sha256 } from '../../artifact-extractors.js';
import { planItemEdges } from '../../artifact-item-graph.js';
import { rebuildArtifactProjections } from '../postgres/rebuild-projections.js';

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
const setup = async () => {
  const scope = { projectId: randomUUID(), intentId: randomUUID() };
  await platform.knowledge.createProject({
    projectId: scope.projectId,
    name: 'Projection contracts',
  });
  await platform.knowledge.ensureIntent({
    ...scope,
    title: 'Canonical document',
  });
  await platform.execution.createExecution({
    ...scope,
    executionId: scope.intentId,
    status: 'SUCCEEDED',
  });
  return scope;
};
const content = (ids = ['req-login', 'req-logout']) =>
  `## Requirements\n\n[[plan]]\n\n\`\`\`yaml\nrequirements:\n${ids
    .map((id) => `  - id: ${id}\n    title: ${id}\n    priority: must-have`)
    .join('\n')}\n\`\`\`\n`;
const create = (scope, stage = 'requirements', text = content()) =>
  platform.knowledge.createArtifact(scope, {
    id: 'requirements-doc',
    artifactType: 'requirements',
    title: 'Requirements',
    content: text,
    provenance: { executionId: scope.intentId, stageInstanceId: stage },
  });
const project = async (scope, artifactType, id, content) => {
  const artifact = await platform.knowledge.createArtifact(scope, {
    id,
    artifactType,
    title: id,
    content,
    provenance: { executionId: scope.intentId, stageInstanceId: id },
  });
  await platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: artifact.logicalKey,
    sourceHash: artifact.contentHash,
  });
  return artifact;
};

it('rebuilds from the fenced canonical source and retains immutable superseded projection history', async () => {
  const scope = await setup();
  const source = await create(scope);
  await expect(platform.knowledge.getItems(scope)).rejects.toMatchObject({
    code: 'DERIVATION_REQUIRED',
  });
  await expect(
    platform.knowledge.mirrorArtifactDerivations(scope, {
      artifactId: source.id,
      sourceHash: '0'.repeat(64),
    }),
  ).rejects.toMatchObject({ code: 'artifact_changed' });
  const input = {
    artifactId: source.id,
    logicalKey: source.logicalKey,
    sourceHash: source.contentHash,
  };
  const result = await platform.knowledge.mirrorArtifactDerivations(scope, input);
  expect(result).toMatchObject({
    artifactId: source.logicalKey,
    sections: 1,
    items: 2,
    citations: 1,
    superseded: 0,
  });
  expect(await platform.knowledge.mirrorArtifactDerivations(scope, input)).toEqual(result);
  expect(
    await platform.knowledge.getCitationTypes(scope, {
      artifactId: source.logicalKey,
    }),
  ).toEqual(['plan']);
  const items = await platform.knowledge.getItems(scope, {
    itemType: 'Requirement',
  });
  expect(items.map((item) => item.id)).toEqual([
    `requirement:${scope.intentId}:req-login`,
    `requirement:${scope.intentId}:req-logout`,
  ]);
  expect(items[0]).toMatchObject({
    artifact_id: source.id,
    artifact_logical_key: source.logicalKey,
    source_revision: 1,
    created_by_stage_instance_id: 'requirements',
    priority: 'must-have',
  });
  const sections = await platform.knowledge.getSections(scope, {
    artifactId: source.logicalKey,
  });
  expect(sections[0]).not.toHaveProperty('content');
  expect(sections[0].contentLength).toBeGreaterThan(0);
  expect(
    (
      await platform.knowledge.getSection(scope, {
        artifactId: source.logicalKey,
        slug: 'requirements',
      })
    ).content,
  ).toContain('req-logout');
  const changed = await platform.knowledge.updateArtifact(scope, {
    artifactId: source.logicalKey,
    expectedRevision: source.revision,
    expectedHash: source.contentHash,
    content: content(['req-login']),
    editedBy: 'trusted-editor',
  });
  await expect(platform.knowledge.getItems(scope)).rejects.toMatchObject({
    code: 'DERIVATION_REQUIRED',
  });
  await expect(
    platform.knowledge.getCitationTypes(scope, {
      artifactId: source.logicalKey,
    }),
  ).rejects.toMatchObject({ code: 'DERIVATION_REQUIRED' });
  expect(
    await platform.knowledge.mirrorArtifactDerivations(scope, {
      artifactId: source.logicalKey,
      sourceHash: changed.contentHash,
    }),
  ).toMatchObject({ sections: 1, items: 1, superseded: 1 });
  expect((await platform.knowledge.getItems(scope)).map((item) => item.slug)).toEqual([
    'req-login',
  ]);
  expect(
    (
      await pool.query(
        'SELECT count(*) FROM artifact_derived_nodes WHERE artifact_id=$1 AND source_revision=1',
        [source.storageId],
      )
    ).rows[0].count,
  ).toBe('3');
  await platform.knowledge.supersedeArtifacts(scope, {
    stageInstanceIds: ['requirements'],
    restartId: 'rewind',
    reason: 'Replaced output',
    actor: 'operator',
  });
  expect(await platform.knowledge.getItems(scope)).toEqual([]);
  expect(
    await platform.knowledge.getSections(scope, {
      artifactId: source.logicalKey,
    }),
  ).toEqual([]);
});

it('keeps repeated artifact IDs scoped and refuses ambiguous intent-wide typed identities', async () => {
  const scope = await setup();
  const first = await create(scope, 'lane-a', content(['shared']));
  const second = await create(scope, 'lane-b', content(['shared']));
  for (const source of [first, second])
    await platform.knowledge.mirrorArtifactDerivations(scope, {
      artifactId: source.id,
      logicalKey: source.logicalKey,
      sourceHash: source.contentHash,
    });
  await expect(
    platform.knowledge.getSections(scope, { artifactId: first.id }),
  ).rejects.toMatchObject({ code: 'ambiguous_artifact' });
  expect(
    (
      await platform.knowledge.getSections(scope, {
        artifactId: first.logicalKey,
      })
    )[0].artifact_logical_key,
  ).toBe(first.logicalKey);
  await expect(platform.knowledge.getItems(scope)).rejects.toMatchObject({
    code: 'AMBIGUOUS_DERIVED_ITEM',
  });
  await expect(
    platform.knowledge.getSection(
      { ...scope, intentId: randomUUID() },
      { artifactId: first.logicalKey },
    ),
  ).resolves.toBeNull();
});

it('rolls back incomplete projections and rejects stale worker attempts', async () => {
  const scope = await setup();
  const source = await create(scope);
  const brokenPool = {
    query: (...args) => pool.query(...args),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql, params) =>
          sql.startsWith('INSERT INTO artifact_derived_nodes')
            ? Promise.reject(
                Object.assign(new Error('Injected projection failure'), {
                  code: '23514',
                }),
              )
            : client.query(sql, params),
        release: (discard) => client.release(discard),
      };
    },
  };
  const broken = createPostgresArtifactRepository(brokenPool, {
    binding: platform.binding,
  });
  await expect(
    broken.mirrorArtifactDerivations(scope, {
      artifactId: source.id,
      sourceHash: source.contentHash,
    }),
  ).rejects.toThrow('Injected projection failure');
  expect(
    (
      await pool.query('SELECT count(*) FROM artifact_derivations WHERE artifact_id=$1', [
        source.storageId,
      ])
    ).rows[0].count,
  ).toBe('0');
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    status: 'RUNNING',
    orchestratorRunId: 'run-1',
  });
  const ownership = {
    orchestratorRunId: 'run-1',
    stageInstanceId: 'requirements',
    stageCallbackId: 'attempt-1',
  };
  await platform.execution.claimStageAttempt({
    executionId: scope.intentId,
    ownership,
  });
  await platform.execution.updateExecution({
    executionId: scope.intentId,
    orchestratorRunId: 'run-2',
  });
  await expect(
    platform.knowledge.mirrorArtifactDerivations(scope, {
      artifactId: source.id,
      sourceHash: source.contentHash,
      ownership,
    }),
  ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
  await expect(
    platform.knowledge.resolveDerivedItemEdges(scope, { ownership }),
  ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
});

it('bounds extraction at the exact node limit and rejects colliding normalized item IDs', () => {
  const scope = { projectId: 'p', intentId: 'i' };
  const text = Array.from({ length: 10000 }, (_, index) => `## Heading ${index}\n`).join('');
  const project = (content) =>
    artifactProjection(
      scope,
      {
        id: 'source',
        logicalKey: 'logical-source',
        artifactType: 'plan',
        revision: 1,
        content,
        contentHash: sha256(content),
      },
      '2026-12-16T00:00:00.000Z',
    );
  expect(project(text).nodes).toHaveLength(10000);
  expect(() => project(`${text}## Too many\n`)).toThrow(/10000 nodes/);
  expect(() => project(`## ${'h'.repeat(2049)}\n`)).toThrow(/2048 UTF-8 bytes/);
  expect(() => project(`[[${'a'.repeat(513)}]]`)).toThrow(/512 UTF-8 bytes/);
  const duplicate = content(['same', 'same']);
  expect(() =>
    artifactProjection(
      scope,
      {
        id: 'source',
        logicalKey: 'logical-source',
        artifactType: 'requirements',
        revision: 1,
        content: duplicate,
        contentHash: sha256(duplicate),
      },
      '2026-12-16T00:00:00.000Z',
    ),
  ).toThrow(/distinct normalized IDs/);
});

it('bounds resolved relationships without charging the bound for duplicate or dangling refs', () => {
  const requirement = { id: 'requirement:r1', slug: 'r1', label: 'Requirement' };
  const story = {
    id: 'story:s1',
    slug: 's1',
    label: 'Story',
    covers: ['r1', 'r1', 'missing'],
    depends_on: ['s1'],
  };
  expect(planItemEdges([requirement, story], [], 1)[0].links).toHaveLength(1);
  expect(() =>
    planItemEdges(
      [
        requirement,
        { ...requirement, id: 'requirement:r2', slug: 'r2' },
        { ...story, covers: ['r1', 'r2'] },
      ],
      [],
      1,
    ),
  ).toThrow(/relationships exceed/);
});

it('resolves citations and typed relationships against current sources and promoted units', async () => {
  const scope = await setup();
  const requirements = await project(scope, 'requirements', 'reqs', content());
  const storyText = [
    '## Stories',
    '[[requirements]]',
    '```yaml',
    'stories:',
    '  - id: s-login',
    '    title: Login',
    '    covers: [req-login, req-missing]',
    '  - id: s-unmapped',
    '    title: Unmapped',
    '```',
  ].join('\n');
  const stories = await project(scope, 'stories', 'stories', storyText);
  await project(
    scope,
    'unit-of-work-story-map',
    'mapping',
    [
      '```yaml',
      'mappings:',
      '  - id: map-auth',
      '    unit: auth',
      '    stories: [s-login, s-missing]',
      '```',
    ].join('\n'),
  );
  const contracts = await project(
    scope,
    'unit-of-work-dependency',
    'contracts',
    [
      '```yaml',
      'contracts:',
      '  - id: c-auth',
      '    title: Auth API',
      '    provider: auth',
      '    consumers: [client]',
      '    kind: api',
      '```',
    ].join('\n'),
  );
  expect(await platform.knowledge.resolveDerivedItemEdges(scope)).toEqual({ edges: 2 });
  await platform.execution.putUnitPlan({
    executionId: scope.intentId,
    units: [
      { slug: 'auth', dependsOn: [] },
      { slug: 'client', dependsOn: ['auth'] },
    ],
    batches: [['auth'], ['client']],
    sourceArtifactId: contracts.logicalKey,
  });
  expect(await platform.knowledge.resolveDerivedItemEdges(scope)).toEqual({ edges: 5 });
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  expect(graph.scope).toBe('stored-knowledge');
  expect(graph.edges).toEqual(
    expect.arrayContaining([
      { source: stories.logicalKey, target: requirements.logicalKey, label: 'CITES' },
      {
        source: `story:${scope.intentId}:s-login`,
        target: `requirement:${scope.intentId}:req-login`,
        label: 'COVERS',
      },
      {
        source: `storymapentry:${scope.intentId}:map-auth`,
        target: `unit:${scope.intentId}:auth`,
        label: 'IMPLEMENTS',
      },
      {
        source: `unit:${scope.intentId}:auth`,
        target: `contract:${scope.intentId}:c-auth`,
        label: 'EXPOSES',
      },
      {
        source: `unit:${scope.intentId}:client`,
        target: `contract:${scope.intentId}:c-auth`,
        label: 'CONSUMES_CONTRACT',
      },
      {
        source: `unit:${scope.intentId}:client`,
        target: `unit:${scope.intentId}:auth`,
        label: 'DEPENDS_ON',
      },
    ]),
  );
  const coverage = await platform.knowledge.getCoverage(scope, { unitSlug: 'auth' });
  expect(coverage).toMatchObject({
    counts: { requirements: 2, stories: 2, mappings: 1, contracts: 1 },
    uncoveredMustHave: [{ slug: 'req-logout', title: 'req-logout' }],
    unmappedStories: [{ slug: 's-unmapped', title: 'Unmapped' }],
    unit: { storyIds: ['s-login', 's-missing'], contracts: [{ slug: 'c-auth', role: 'provides' }] },
  });
  expect(coverage.unknownReferences).toHaveLength(2);
  const changed = await platform.knowledge.updateArtifact(scope, {
    artifactId: stories.logicalKey,
    expectedRevision: stories.revision,
    expectedHash: stories.contentHash,
    content: storyText.replace('[[requirements]]', '').replace('[req-login, req-missing]', '[]'),
    editedBy: 'trusted-editor',
  });
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'DERIVATION_REQUIRED',
  });
  await platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: stories.logicalKey,
    sourceHash: changed.contentHash,
  });
  const refreshed = await platform.knowledge.getKnowledgeGraph(scope);
  expect(refreshed.edges.some((edge) => ['CITES', 'COVERS'].includes(edge.label))).toBe(false);
  expect(await platform.knowledge.getKnowledgeGraph(scope)).toEqual(refreshed);
  await platform.knowledge.supersedeArtifacts(scope, {
    stageInstanceIds: ['reqs'],
    restartId: 'rewind',
    reason: 'Replace requirements',
    actor: 'operator',
  });
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.some(
      (node) => node.type === 'Requirement' || node.id === requirements.logicalKey,
    ),
  ).toBe(false);
});

it('uses logical artifact identities in graph joins and does not truncate coverage at the item page size', async () => {
  const scope = await setup();
  const first = await create(scope, 'lane-a', content(['lane-a']));
  const second = await create(
    scope,
    'lane-b',
    content(Array.from({ length: 600 }, (_, index) => `req-${index}`)),
  );
  for (const artifact of [first, second])
    await platform.knowledge.mirrorArtifactDerivations(scope, {
      artifactId: artifact.logicalKey,
      sourceHash: artifact.contentHash,
    });
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  expect(
    graph.nodes
      .filter((node) => node.type === 'Artifact')
      .map((node) => node.id)
      .toSorted(),
  ).toEqual([first.logicalKey, second.logicalKey].toSorted());
  expect(graph.nodes.find((node) => node.slug === 'req-599').artifactId).toBe(second.logicalKey);
  expect(await platform.knowledge.getItems(scope)).toHaveLength(100);
  const coverage = await platform.knowledge.getCoverage(scope);
  expect(coverage.counts.requirements).toBe(601);
  expect(coverage.uncoveredMustHave).toHaveLength(601);
  expect(coverage.uncoveredMustHave).toContainEqual({ slug: 'req-599', title: 'req-599' });
});

it('rolls back an offline rebuild without changing source history, and refuses active or corrupted sources', async () => {
  const scope = await setup();
  const artifact = await create(scope);
  const broken = {
    query: (...args) => pool.query(...args),
    connect: async () => {
      const db = await pool.connect();
      return {
        query: (sql, args) =>
          sql.startsWith('INSERT INTO artifact_derived_nodes')
            ? Promise.reject(
                Object.assign(new Error('Injected index write failure'), { code: '23514' }),
              )
            : db.query(sql, args),
        release: (discard) => db.release(discard),
      };
    },
  };
  await expect(rebuildArtifactProjections(broken, scope, { apply: true })).rejects.toThrow(
    'Injected index write failure',
  );
  expect(
    (
      await pool.query('SELECT count(*) FROM artifact_derivations WHERE artifact_id=$1', [
        artifact.storageId,
      ])
    ).rows[0].count,
  ).toBe('0');
  expect(
    await platform.knowledge.getArtifactContent(scope, { artifactId: artifact.logicalKey }),
  ).toMatchObject({
    content: artifact.content,
    revision: artifact.revision,
  });
  const concurrent = await Promise.all([
    rebuildArtifactProjections(pool, scope, { apply: true }),
    rebuildArtifactProjections(pool, scope, { apply: true }),
  ]);
  expect(concurrent.map((result) => result.rebuilt).toSorted()).toEqual([0, 1]);
  await platform.execution.updateExecution({ executionId: scope.intentId, status: 'RUNNING' });
  await expect(rebuildArtifactProjections(pool, scope, { apply: true })).rejects.toMatchObject({
    code: 'EXECUTION_NOT_QUIESCENT',
  });
  await platform.execution.updateExecution({ executionId: scope.intentId, status: 'SUCCEEDED' });
  await expect(
    rebuildArtifactProjections(pool, { ...scope, projectId: randomUUID() }),
  ).rejects.toMatchObject({ code: 'INTENT_NOT_FOUND' });
  await pool.query(
    "UPDATE artifact_heads SET data=jsonb_set(data,'{content}',to_jsonb($2::text)) WHERE artifact_id=$1",
    [artifact.storageId, 'Corrupt text'],
  );
  await expect(rebuildArtifactProjections(pool, scope, { apply: true })).rejects.toMatchObject({
    code: 'ARTIFACT_INTEGRITY_FAILED',
  });
});

it('projects real discussion anchors without guessing ambiguous, archived or unported topics', async () => {
  const scope = await setup();
  const userId = await platform.identities.resolve({
    issuer: 'https://discussion-graph.example.invalid',
    subject: randomUUID(),
  });
  await platform.membership.change({
    spaceId: scope.projectId,
    userId,
    actorId: userId,
    role: 'owner',
    action: 'space-created',
  });
  const actor = { userId };
  const first = await create(scope, 'lane-a', content(['first']));
  await platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: first.logicalKey,
    sourceHash: first.contentHash,
  });
  const legacy = await platform.discussions.getOrCreate(scope, actor, {
    entityType: 'artifact',
    entityId: first.id,
  });
  const second = await create(scope, 'lane-b', content(['second']));
  await platform.knowledge.mirrorArtifactDerivations(scope, {
    artifactId: second.logicalKey,
    sourceHash: second.contentHash,
  });
  const precise = await platform.discussions.getOrCreate(scope, actor, {
    entityType: 'artifact',
    entityId: second.logicalKey,
  });
  const root = await platform.discussions.getOrCreate(scope, actor, { entityType: 'intent' });
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  expect(graph.nodes.find((node) => node.id === legacy.id)).toMatchObject({
    type: 'Discussion',
    entityType: 'artifact',
    anchorUnavailableReason: 'ambiguous-artifact',
  });
  expect(graph.edges.some((edge) => edge.source === legacy.id && edge.label === 'DISCUSSES')).toBe(
    false,
  );
  expect(graph.edges).toContainEqual({
    source: precise.id,
    target: second.logicalKey,
    label: 'DISCUSSES',
  });
  expect(graph.edges).toContainEqual({
    source: root.id,
    target: scope.intentId,
    label: 'DISCUSSES',
  });
  expect(graph.nodes.filter((node) => node.type === 'Discussion')).toHaveLength(3);
  await platform.knowledge.supersedeArtifacts(scope, {
    stageInstanceIds: ['lane-b'],
    restartId: 'replace-lane',
    reason: 'Replaced work',
    actor: 'operator',
  });
  const archived = await platform.knowledge.getKnowledgeGraph(scope);
  expect(archived.nodes.find((node) => node.id === precise.id)).toMatchObject({
    anchorUnavailableReason: 'artifact-not-current',
  });
  expect(archived.edges).toContainEqual({
    source: scope.intentId,
    target: precise.id,
    label: 'HAS_DISCUSSION',
  });
  expect(archived.edges.some((edge) => edge.target === second.logicalKey)).toBe(false);

  for (const format of ['json', 'array']) {
    const questions = [{ text: 'Which database?' }, { text: 'Which region?' }];
    await platform.execution.createHumanTask({
      executionId: scope.intentId,
      humanTaskId: `questions-${format}`,
      kind: 'question',
      questions: format === 'json' ? JSON.stringify(questions) : questions,
    });
    const threads = [];
    for (const questionIndex of [0, 1])
      threads.push(
        await platform.discussions.getOrCreate(scope, actor, {
          entityType: 'question',
          entityId: `questions-${format}`,
          questionIndex,
        }),
      );
    expect(threads.map((thread) => thread.entityTitle)).toEqual(
      questions.map((question) => question.text),
    );
    expect(threads[0].id).not.toBe(threads[1].id);
    await expect(
      platform.discussions.getOrCreate(scope, actor, {
        entityType: 'question',
        entityId: `questions-${format}`,
        questionIndex: 2,
        entityTitle: 'Caller cannot invent a question',
      }),
    ).rejects.toMatchObject({ code: 'QUESTION_NOT_FOUND', statusCode: 404 });
    const current = await platform.knowledge.getKnowledgeGraph(scope);
    for (const [questionIndex, thread] of threads.entries()) {
      expect(current.nodes.find((node) => node.id === thread.id)).toMatchObject({
        questionIndex,
        label: questions[questionIndex].text,
      });
      expect(current.nodes.find((node) => node.id === thread.id)).not.toHaveProperty(
        'anchorUnavailableReason',
      );
      expect(current.edges).toContainEqual({
        source: thread.id,
        target: JSON.stringify(['question', scope.intentId, `questions-${format}`]),
        label: 'DISCUSSES',
      });
    }
    expect(current.nodes.some((node) => node.type === 'Question')).toBe(true);
  }
  const other = await setup();
  await platform.membership.change({
    spaceId: other.projectId,
    userId,
    actorId: userId,
    role: 'owner',
    action: 'space-created',
  });
  const foreign = await platform.discussions.getOrCreate(other, actor, { entityType: 'intent' });
  expect(
    (await platform.knowledge.getKnowledgeGraph(scope)).nodes.some(
      (node) => node.id === foreign.id,
    ),
  ).toBe(false);
});

it('refuses oversized stored discussion metadata instead of returning partial topology', async () => {
  const scope = await setup();
  await pool.query(
    `INSERT INTO discussions(discussion_id,project_id,intent_id,entity_type,entity_id,data)
     SELECT $2||n::text,$1,$2,'artifact',n::text,
       jsonb_build_object('entityTitle','Thread '||n,'status','open')
     FROM generate_series(1,5000) n`,
    [scope.projectId, scope.intentId],
  );
  const graph = await platform.knowledge.getKnowledgeGraph(scope);
  expect(graph.nodes.filter((node) => node.type === 'Discussion')).toHaveLength(5000);
  await pool.query(
    `UPDATE discussions SET data=data || jsonb_build_object('entityTitle',repeat('x',4194305))
     WHERE discussion_id=$1`,
    [`${scope.intentId}1`],
  );
  await expect(platform.knowledge.getKnowledgeGraph(scope)).rejects.toMatchObject({
    code: 'DISCUSSION_GRAPH_LIMIT',
  });
});
