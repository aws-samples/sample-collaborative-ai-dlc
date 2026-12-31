// Construction NFR documents are written once per unit of work: their items
// must stay with the unit and document that define them, from the derive the
// unit lane dispatches to every reader of the typed graph. Runs against a REAL
// gremlin server (same harness as graph-writer.test.js).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { createGraphWriter } from '../mcp/graph-writer.js';
import { deriveArtifacts } from '../commands/derive-artifacts.js';
import { repairStructure } from '../commands/repair-structure.js';
import { compileContextPack } from '../context-compiler.js';
import { buildStagePrompt } from '../stage-materializer.js';
import { archiveArtifactsForStages } from '../../shared/artifact-versioning.js';

const PARTITION = 'agentcore-nfr-derivation';
const SCOPE = { projectId: 'proj-nfr', intentId: 'intent-nfr', executionId: 'exec-nfr' };
const UNITS = ['auth', 'billing'];

let conn;
let g;
let tick;

const clock = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
const writerFor = (scope = {}) => createGraphWriter({ g, scope: { ...SCOPE, ...scope }, clock });
const laneStage = (unit) => `si-nfr-${unit}`;
const lane = (unit) =>
  writerFor({ unitSlug: unit, sectionIndex: 1, stageInstanceId: laneStage(unit) });

const document = (...yamlLines) =>
  ['## Targets', 'Text.', '', '## Sources', 'Text.', '', '```yaml', ...yamlLines, '```'].join('\n');

const requirementDoc = ({ id, title, category = 'non-functional' }) =>
  document(
    'requirements:',
    `  - id: ${id}`,
    `    title: ${title}`,
    `    category: ${category}`,
    '    priority: must-have',
  );

// The payload a unit lane dispatches after its stage (v2-orchestrator/section.js).
const deriveLane = (unit, artifactTypes = ['performance-requirements']) =>
  deriveArtifacts(
    {
      ...SCOPE,
      stageInstanceId: laneStage(unit),
      artifactTypes,
      unitSlug: unit,
      sectionIndex: 1,
    },
    { openGraph: async () => g },
  );

const deriveIntent = () => deriveArtifacts({ ...SCOPE }, { openGraph: async () => g });

const items = async (itemType = 'Requirement') =>
  (await writerFor().getItems({ itemType, limit: 500 })).toSorted((a, b) =>
    `${a.unit_slug}/${a.artifact_type}`.localeCompare(`${b.unit_slug}/${b.artifact_type}`),
  );

// What the graph edges say an item was derived from.
const sourceUnits = async (itemId) =>
  g.V().has('id', itemId).out('DERIVED_FROM').values('unit_slug').toList();

// Every lane reuses one artifact id and one item id.
const seedLanes = async (
  content = (unit) => ({ id: 'nfr-response-time', title: unit }),
  units = UNITS,
) => {
  for (const unit of units) {
    await lane(unit).createArtifact({
      artifactType: 'performance-requirements',
      id: 'performance-requirements',
      content: requirementDoc(content(unit)),
    });
  }
};

beforeAll(async () => {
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
  await conn?.close();
});

beforeEach(async () => {
  tick = 0;
  await g.V().drop().next();
  await g
    .addV('Intent')
    .property('id', SCOPE.intentId)
    .property('project_id', SCOPE.projectId)
    .next();
});

describe('construction NFR derivation', () => {
  it('the stage prompt carries one contract per produced document', () => {
    const produces = [
      'performance-requirements',
      'security-requirements',
      'scalability-requirements',
      'reliability-requirements',
      'tech-stack-decisions',
    ];
    const prompt = buildStagePrompt({
      stage: { stageId: 'nfr-requirements', outputArtifacts: produces },
    });

    for (const artifactType of produces) expect(prompt).toContain(`\`${artifactType}\``);
    expect(prompt).toContain('id: nfr-perf-response-time');
    expect(prompt).toContain('id: dec-stack-session-store');
  });

  it('keeps each unit lane item apart, with its source document and unit', async () => {
    await seedLanes();

    for (const unit of UNITS) await deriveLane(unit);

    const derived = await items();
    expect(derived).toMatchObject(
      UNITS.map((unit) => ({
        slug: 'nfr-response-time',
        title: unit,
        unit_slug: unit,
        artifact_type: 'performance-requirements',
        artifact_id: 'performance-requirements',
        created_by_stage_instance_id: laneStage(unit),
        category: 'non-functional',
      })),
    );
    for (const item of derived) expect(await sourceUnits(item.id)).toEqual([item.unit_slug]);
  });

  it('keeps unit attribution on a whole-intent re-derive', async () => {
    await seedLanes();

    await deriveIntent();
    await deriveIntent();

    expect((await items()).map((i) => [i.title, i.unit_slug])).toEqual([
      ['auth', 'auth'],
      ['billing', 'billing'],
    ]);
  });

  it('keeps the same item id in two documents of one unit', async () => {
    for (const artifactType of ['performance-requirements', 'security-requirements']) {
      await lane('auth').createArtifact({
        artifactType,
        id: artifactType,
        content: requirementDoc({ id: 'nfr-1', title: artifactType }),
      });
    }

    await deriveLane('auth', ['performance-requirements', 'security-requirements']);

    expect((await items()).map((i) => i.title)).toEqual([
      'performance-requirements',
      'security-requirements',
    ]);
  });

  it('supersedes only the items of the document that dropped them', async () => {
    await seedLanes();
    for (const unit of UNITS) await deriveLane(unit);

    await lane('billing').updateArtifact({
      id: 'performance-requirements',
      props: { content: requirementDoc({ id: 'nfr-throughput', title: 'billing' }) },
    });
    await deriveLane('billing');

    expect((await items()).map((i) => [i.unit_slug, i.slug])).toEqual([
      ['auth', 'nfr-response-time'],
      ['billing', 'nfr-throughput'],
    ]);
  });

  it('keeps the other unit items when one unit document is rewound', async () => {
    await seedLanes();
    for (const unit of UNITS) await deriveLane(unit);

    await archiveArtifactsForStages({
      g,
      intentId: SCOPE.intentId,
      stageInstanceIds: [laneStage('billing')],
      restartId: 'restart-1',
      reason: 'Retry the billing lane',
      actor: 'Ada',
      clock,
    });
    // The rewound lane has produced nothing yet; the derive only sweeps.
    await deriveLane('billing');

    expect((await items()).map((i) => i.unit_slug)).toEqual(['auth']);
  });

  it('leaves an inception requirement with the same id as it was, and gates only on it', async () => {
    const inception = writerFor({ stageInstanceId: 'si-req' });
    await inception.createArtifact({
      artifactType: 'requirements',
      id: 'requirements',
      content: requirementDoc({ id: 'req-1', title: 'Inception', category: 'functional' }),
    });
    await writerFor({ stageInstanceId: 'si-stories' }).createArtifact({
      artifactType: 'stories',
      id: 'stories',
      content: document('stories:', '  - id: story-1', '    title: S1', '    covers: [req-1]'),
    });
    await writerFor({ stageInstanceId: 'si-map' }).createArtifact({
      artifactType: 'unit-of-work-story-map',
      id: 'story-map',
      content: document(
        'mappings:',
        '  - id: map-auth',
        '    unit: auth',
        '    stories: [story-1]',
      ),
    });
    await deriveIntent();
    const before = (await items()).find((i) => i.artifact_type === 'requirements');

    // `web` sorts after `req-1`, so id order alone would let its item win.
    // Graph traversal order is arbitrary, hence the many lanes.
    const units = [...UNITS, 'web', ...Array.from({ length: 12 }, (_, n) => `unit-${n}`)];
    await seedLanes((unit) => ({ id: 'req-1', title: unit }), units);
    for (const unit of units) await deriveLane(unit);

    const after = (await items()).find((i) => i.artifact_type === 'requirements');
    expect(after).toEqual(before);
    expect(after).toMatchObject({ title: 'Inception', category: 'functional' });
    const covered = await g.V().hasLabel('Story').out('COVERS').values('artifact_type').toList();
    expect(covered).toEqual(['requirements']);
    const pack = await compileContextPack({
      graph: writerFor(),
      unit: { slug: 'auth' },
    });
    expect(pack.markdown).toContain(
      'Requirements satisfied by this unit (via story COVERS):\n- req-1 — Inception',
    );
    const coverage = await writerFor().getCoverage();
    expect(coverage.uncoveredMustHave).toEqual([]);
  });

  it('reports an uncovered per-unit must-have without gating on it', async () => {
    await seedLanes();
    for (const unit of UNITS) await deriveLane(unit);

    const coverage = await writerFor().getCoverage();

    expect(coverage.uncoveredRequirements).toHaveLength(2);
    expect(coverage.uncoveredMustHave).toEqual([]);
  });

  it('resolves a logical component dependency inside its own unit', async () => {
    for (const unit of UNITS) {
      await lane(unit).createArtifact({
        artifactType: 'logical-components',
        id: 'logical-components',
        content: document(
          'components:',
          '  - id: api',
          '    name: Api',
          '    depends_on: [cache]',
          '  - id: cache',
          '    name: Cache',
        ),
      });
    }

    for (const unit of UNITS) await deriveLane(unit, ['logical-components']);

    for (const unit of UNITS) {
      const targets = await g
        .V()
        .hasLabel('Component')
        .has('slug', 'api')
        .has('unit_slug', unit)
        .out('DEPENDS_ON')
        .values('unit_slug')
        .toList();
      expect(targets).toEqual([unit]);
    }
  });

  it('links unit code evidence to that unit item only', async () => {
    await seedLanes();
    for (const unit of UNITS) await deriveLane(unit);

    await lane('auth').ingestCodeFiles({
      repository: 'org/repo',
      commitRef: 'abc123',
      files: [{ path: 'src/auth.js', evidenceIds: ['nfr-response-time'] }],
    });

    const linked = await g
      .V()
      .hasLabel('Requirement')
      .where(gremlin.process.statics.out('IMPLEMENTED_BY'))
      .values('unit_slug')
      .toList();
    expect(linked).toEqual(['auth']);
  });

  it('repairs prose-only unit documents in place, then derives their items', async () => {
    for (const unit of UNITS) {
      await lane(unit).createArtifact({
        artifactType: 'performance-requirements',
        id: 'performance-requirements',
        content: `## Targets\nThe ${unit} unit answers fast.`,
      });
    }
    await deriveIntent();
    expect(await items()).toEqual([]);

    const oneShot = async ({ prompt }) => {
      const unit = UNITS.find((u) => prompt.includes(`The ${u} unit`));
      return {
        ok: true,
        text: `\`\`\`yaml\nrequirements:\n  - id: nfr-response-time\n    title: ${unit}\n\`\`\``,
      };
    };
    const out = await repairStructure(
      { ...SCOPE },
      {
        openGraph: async () => g,
        oneShot,
        deriveArtifacts: (payload) => deriveArtifacts(payload, { openGraph: async () => g }),
      },
    );

    expect(out).toMatchObject({ ok: true, failures: [] });
    expect(out.repaired).toHaveLength(2);
    expect((await items()).map((i) => [i.title, i.unit_slug])).toEqual([
      ['auth', 'auth'],
      ['billing', 'billing'],
    ]);
    const bodies = await writerFor().getIntentGraph({ includeContent: true });
    for (const row of bodies) {
      expect(row.content).toContain(`The ${row.unit_slug} unit`);
      expect(row.content).toContain(`title: ${row.unit_slug}`);
    }
  });
});
