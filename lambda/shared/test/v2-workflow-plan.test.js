import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { BatchGetCommand, DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  __test,
  assembleWorkflow,
  loadExecutionPlan,
  loadWorkflowScopes,
} from '../v2-workflow-plan.js';

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = 'blocks-test';
const SOURCE_REF = 'a'.repeat(40);

// Minimal fixture: a workflow with two placed stages (a→b via produces/consumes)
// in scope "feature", plus the two STAGE blocks.
const wfItems = [
  { pk: 'WF#SYSTEM#aidlc-v2', sk: 'V#1#META', version: 1, sourceRef: SOURCE_REF },
  {
    pk: 'WF#SYSTEM#aidlc-v2',
    sk: 'V#1#PLACEMENT#stage-a',
    stageId: 'stage-a',
    stageTenant: 'SYSTEM',
    pinnedVersion: 1,
    order: 0,
    scopeMembership: { feature: 'EXECUTE' },
  },
  {
    pk: 'WF#SYSTEM#aidlc-v2',
    sk: 'V#1#PLACEMENT#stage-b',
    stageId: 'stage-b',
    stageTenant: 'SYSTEM',
    pinnedVersion: 1,
    order: 1,
    scopeMembership: { feature: 'EXECUTE' },
  },
  { pk: 'WF#SYSTEM#aidlc-v2', sk: 'V#1#SCOPEREF#feature', scopeId: 'feature' },
];

const stageBlocks = [
  {
    GSI1PK: 'TENANT#SYSTEM#STAGE',
    id: 'stage-a',
    blockId: 'stage-a',
    version: 1,
    phase: 'inception',
    leadAgent: 'agent-x',
    sourceRef: SOURCE_REF,
  },
  {
    GSI1PK: 'TENANT#SYSTEM#STAGE',
    id: 'stage-b',
    blockId: 'stage-b',
    version: 1,
    phase: 'construction',
    leadAgent: 'agent-x',
    reviewer: 'agent-x',
    sourceRef: SOURCE_REF,
  },
];

// The AGENT blocks the stages above reference. loadExecutionPlan must load these
// into agentsById or every agent-bearing stage fails `unresolved_agent`.
const agentBlocks = [
  {
    GSI1PK: 'TENANT#SYSTEM#AGENT',
    tenantId: 'SYSTEM',
    id: 'agent-x',
    blockId: 'agent-x',
    version: 4,
    sourceRef: SOURCE_REF,
  },
];

// Serve BatchGetItem from fixture blocks. Like DynamoDB, each returned row
// carries its own key and an absent row is simply left out.
const serveBlocks = (blocks) =>
  ddbMock.on(BatchGetCommand).callsFake((input) => ({
    Responses: {
      [TABLE]: input.RequestItems[TABLE].Keys.flatMap((key) => {
        const block = blocks.find(
          (candidate) =>
            key.pk === `${candidate.GSI1PK.replace('TENANT#', 'BLOCK#')}#${candidate.blockId}` &&
            key.sk === `V#${candidate.version}`,
        );
        return block ? [{ ...block, ...key }] : [];
      }),
    },
  }));

const requestedBlockKeys = () =>
  ddbMock
    .commandCalls(BatchGetCommand)
    .flatMap((call) => call.args[0].input.RequestItems[TABLE].Keys);

beforeEach(() => {
  ddbMock.reset();
  serveBlocks([...stageBlocks, ...agentBlocks]);
  ddbMock.on(QueryCommand).callsFake((input) => {
    const values = input.ExpressionAttributeValues || {};
    if (input.IndexName === 'GSI1') {
      const pk = values[':pk'];
      if (pk === 'TENANT#SYSTEM#STAGE') return { Items: stageBlocks };
      if (pk === 'TENANT#SYSTEM#AGENT') return { Items: agentBlocks };
      return { Items: [] }; // sensors/rules/artifacts empty
    }
    // Workflow partition query: default tenant empty, SYSTEM has the items.
    if (values[':pk'] === 'WF#SYSTEM#aidlc-v2') return { Items: wfItems };
    return { Items: [] };
  });
});

describe('loadExecutionPlan', () => {
  it('resolves legacy placements without ownership metadata through the merged catalog', async () => {
    const legacyStage = {
      GSI1PK: 'TENANT#default#STAGE',
      id: 'legacy-stage',
      blockId: 'legacy-stage',
      version: 3,
    };
    ddbMock.reset();
    ddbMock.on(QueryCommand).callsFake((input) => {
      const pk = input.ExpressionAttributeValues?.[':pk'];
      return { Items: pk === 'TENANT#default#STAGE' ? [legacyStage] : [] };
    });

    await expect(
      __test.loadPlacedStages(ddbMock, TABLE, [{ stageId: 'legacy-stage' }]),
    ).resolves.toEqual([legacyStage]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it('preserves missing ownership metadata when assembling a legacy workflow snapshot', () => {
    const workflow = assembleWorkflow(
      [
        { sk: 'V#1#META' },
        {
          sk: 'V#1#PLACEMENT#legacy-stage',
          stageId: 'legacy-stage',
          scopeMembership: { feature: 'EXECUTE' },
        },
      ],
      { workflowId: 'legacy', workflowVersion: 1 },
    );

    expect(workflow.placements[0]).toMatchObject({
      stageId: 'legacy-stage',
      stageTenant: null,
      pinnedVersion: null,
    });
  });

  it('returns the ordered in-scope stage list for a pinned workflow', async () => {
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });
    expect(result.valid).toBe(true);
    expect(result.plan.stages.map((s) => s.stageId)).toEqual(['stage-a', 'stage-b']);
  });

  it('resolves stage agents (lead + reviewer) so the plan does not fail unresolved_agent', async () => {
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });
    expect(result.valid).toBe(true);
    expect((result.errors ?? []).map((e) => e.code)).not.toContain('unresolved_agent');
    expect(result.methodologyPins.AGENT).toEqual({
      'agent-x': { tenantId: 'SYSTEM', version: 4 },
    });
    expect(result.methodologySourceRefs).toEqual([SOURCE_REF]);
  });

  it('reloads supporting methodology from exact create-time version pins', async () => {
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
      methodologyPins: {
        AGENT: { 'agent-x': { tenantId: 'SYSTEM', version: 4 } },
        SENSOR: {},
        RULE: {},
        ARTIFACT: {},
        KNOWLEDGE: {},
      },
    });
    expect(result.valid).toBe(true);
    expect(requestedBlockKeys()).toContainEqual({ pk: 'BLOCK#SYSTEM#AGENT#agent-x', sk: 'V#4' });
  });

  it('loads the immutable stage version pinned by the workflow snapshot', async () => {
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });
    expect(result.valid).toBe(true);
    const gets = requestedBlockKeys();
    expect(gets).toContainEqual({
      pk: 'BLOCK#SYSTEM#STAGE#stage-a',
      sk: 'V#1',
    });
    expect(gets).toContainEqual({
      pk: 'BLOCK#SYSTEM#STAGE#stage-b',
      sk: 'V#1',
    });
  });

  it('fails closed when the workflow version is not found', async () => {
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'missing',
      workflowVersion: 9,
      scope: 'feature',
    });
    expect(result.valid).toBe(false);
    expect(result.plan).toBeNull();
  });

  it('rejects a scope the workflow does not offer', async () => {
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'nonexistent',
    });
    expect(result.valid).toBe(false);
  });

  it('keeps the DynamoDB path byte-identical when no release is pinned', async () => {
    const baseline = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });

    // An explicitly null release (and no S3 client at all) must not change a
    // single field of the legacy resolution.
    const withNullRelease = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
      methodologyRelease: null,
      s3: null,
      bucket: null,
    });

    expect(withNullRelease).toEqual(baseline);
    expect(baseline.valid).toBe(true);
    expect(
      ddbMock
        .commandCalls(QueryCommand)
        .some((call) =>
          String(call.args[0].input.ExpressionAttributeValues?.[':pk'] ?? '').startsWith(
            'TENANT#SYSTEM#',
          ),
        ),
    ).toBe(true);
  });

  describe('loadWorkflowScopes', () => {
    it('lists the scopes a pinned workflow offers', async () => {
      const scopes = await loadWorkflowScopes({
        ddb: ddbMock,
        tableName: TABLE,
        workflowId: 'aidlc-v2',
        workflowVersion: 1,
      });
      expect(scopes).toEqual(['feature']);
    });

    it('returns [] when the workflow snapshot is missing', async () => {
      const scopes = await loadWorkflowScopes({
        ddb: ddbMock,
        tableName: TABLE,
        workflowId: 'missing',
        workflowVersion: 9,
      });
      expect(scopes).toEqual([]);
    });
  });

  it('a default-tenant workflow shadows the SYSTEM baseline of the same id', async () => {
    // The default (user fork) carries only stage-a in scope; SYSTEM carries a+b.
    // loadWorkflowItems reads default FIRST and must not fall through to SYSTEM.
    const defaultWfItems = [
      { pk: 'WF#default#aidlc-v2', sk: 'V#1#META', version: 1 },
      {
        pk: 'WF#default#aidlc-v2',
        sk: 'V#1#PLACEMENT#stage-a',
        stageId: 'stage-a',
        stageTenant: 'SYSTEM',
        pinnedVersion: 1,
        order: 0,
        scopeMembership: { feature: 'EXECUTE' },
      },
      { pk: 'WF#default#aidlc-v2', sk: 'V#1#SCOPEREF#feature', scopeId: 'feature' },
    ];
    ddbMock.reset();
    serveBlocks(stageBlocks);
    ddbMock.on(QueryCommand).callsFake((input) => {
      const values = input.ExpressionAttributeValues || {};
      if (input.IndexName === 'GSI1') {
        if (values[':pk'] === 'TENANT#SYSTEM#STAGE') return { Items: stageBlocks };
        if (values[':pk'] === 'TENANT#SYSTEM#AGENT') return { Items: agentBlocks };
        return { Items: [] };
      }
      if (values[':pk'] === 'WF#default#aidlc-v2') return { Items: defaultWfItems };
      if (values[':pk'] === 'WF#SYSTEM#aidlc-v2') return { Items: wfItems };
      return { Items: [] };
    });
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });
    expect(result.valid).toBe(true);
    // The fork (stage-a only) wins; SYSTEM's stage-b is NOT pulled in.
    expect(result.plan.stages.map((s) => s.stageId)).toEqual(['stage-a']);
  });

  it('drains paginated workflow + catalog queries (a truncated page would silently narrow the plan)', async () => {
    // Split BOTH the workflow snapshot rows and the STAGE catalog across two
    // 1MB pages: a dropped second page loses PLACEMENT#stage-b (stage silently
    // skipped) or its STAGE block (plan fails unresolved_stage).
    ddbMock.reset();
    serveBlocks(stageBlocks);
    ddbMock.on(QueryCommand).callsFake((input) => {
      const values = input.ExpressionAttributeValues || {};
      if (input.IndexName === 'GSI1') {
        if (values[':pk'] === 'TENANT#SYSTEM#STAGE') {
          return input.ExclusiveStartKey
            ? { Items: [stageBlocks[1]] }
            : { Items: [stageBlocks[0]], LastEvaluatedKey: { pk: 'x', sk: 'y' } };
        }
        if (values[':pk'] === 'TENANT#SYSTEM#AGENT') return { Items: agentBlocks };
        return { Items: [] };
      }
      if (values[':pk'] === 'WF#SYSTEM#aidlc-v2') {
        return input.ExclusiveStartKey
          ? { Items: wfItems.slice(2) }
          : { Items: wfItems.slice(0, 2), LastEvaluatedKey: { pk: 'x', sk: 'y' } };
      }
      return { Items: [] };
    });
    const result = await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });
    expect(result.valid).toBe(true);
    expect(result.plan.stages.map((s) => s.stageId)).toEqual(['stage-a', 'stage-b']);
  });
});

describe('loadExecutionPlan — unpinned catalog reads', () => {
  it('does not query SCOPE blocks, which only a release-pinned plan reads', async () => {
    await loadExecutionPlan({
      ddb: ddbMock,
      tableName: TABLE,
      workflowId: 'aidlc-v2',
      workflowVersion: 1,
      scope: 'feature',
    });
    const scopeQueries = ddbMock
      .commandCalls(QueryCommand)
      .filter((call) =>
        String(call.args[0].input.ExpressionAttributeValues?.[':pk'] ?? '').endsWith('#SCOPE'),
      );
    expect(scopeQueries).toEqual([]);
  });
});

describe('pinned block reads', () => {
  const artifact = (index) => ({
    GSI1PK: 'TENANT#SYSTEM#ARTIFACT',
    blockId: `artifact-${index}`,
    tenantId: 'SYSTEM',
    version: 1,
  });
  const pinsFor = (blocks) =>
    Object.fromEntries(blocks.map((block) => [block.blockId, { tenantId: 'SYSTEM', version: 1 }]));

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads many pinned blocks in a few batches and keeps the pin order', async () => {
    const blocks = Array.from({ length: 250 }, (_, index) => artifact(index));
    serveBlocks(blocks);

    const loaded = await __test.loadPinnedBlocks(ddbMock, TABLE, 'ARTIFACT', pinsFor(blocks));

    expect(loaded.map((block) => block.blockId)).toEqual(blocks.map((block) => block.blockId));
    const batches = ddbMock
      .commandCalls(BatchGetCommand)
      .map((call) => call.args[0].input.RequestItems[TABLE].Keys.length);
    expect(batches.toSorted((a, b) => a - b)).toEqual([50, 100, 100]);
  });

  it('sends no request when nothing is pinned', async () => {
    await expect(__test.loadPinnedBlocks(ddbMock, TABLE, 'RULE', {})).resolves.toEqual([]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  it('retries the keys DynamoDB left unprocessed', async () => {
    vi.useFakeTimers();
    const blocks = [artifact(1), artifact(2), artifact(3)];
    const row = (key) => ({
      ...blocks.find((block) => key.pk.endsWith(`#${block.blockId}`)),
      ...key,
    });
    ddbMock.on(BatchGetCommand).callsFake((input) => {
      const [first, ...rest] = input.RequestItems[TABLE].Keys;
      return {
        Responses: { [TABLE]: [row(first)] },
        ...(rest.length ? { UnprocessedKeys: { [TABLE]: { Keys: rest } } } : {}),
      };
    });

    const loading = __test.loadPinnedBlocks(ddbMock, TABLE, 'ARTIFACT', pinsFor(blocks));
    await vi.runAllTimersAsync();

    expect((await loading).map((block) => block.blockId)).toEqual([
      'artifact-1',
      'artifact-2',
      'artifact-3',
    ]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(3);
  });

  it('fails the read instead of reporting a block missing when keys stay unprocessed', async () => {
    vi.useFakeTimers();
    ddbMock.on(BatchGetCommand).callsFake((input) => ({
      Responses: { [TABLE]: [] },
      UnprocessedKeys: { [TABLE]: { Keys: input.RequestItems[TABLE].Keys } },
    }));

    const loading = __test.loadPinnedBlocks(ddbMock, TABLE, 'ARTIFACT', pinsFor([artifact(1)]));
    const outcome = expect(loading).rejects.toThrow('Block reads were not completed');
    await vi.runAllTimersAsync();

    await outcome;
  });

  it('names the pinned versions that no longer exist', async () => {
    serveBlocks([artifact(1)]);

    await expect(
      __test.loadPinnedBlocks(ddbMock, TABLE, 'ARTIFACT', pinsFor([artifact(1), artifact(2)])),
    ).rejects.toThrow('Pinned ARTIFACT block versions are unavailable: artifact-2');
  });

  it('asks once for a stage block that two placements share', async () => {
    const placement = { stageId: 'stage-a', stageTenant: 'SYSTEM', pinnedVersion: 1 };

    const stages = await __test.loadPlacedStages(ddbMock, TABLE, [placement, { ...placement }]);

    expect(stages.map((stage) => stage.blockId)).toEqual(['stage-a', 'stage-a']);
    expect(requestedBlockKeys()).toEqual([{ pk: 'BLOCK#SYSTEM#STAGE#stage-a', sk: 'V#1' }]);
  });

  it('reads the latest row of an owned stage the workflow did not pin', async () => {
    ddbMock.on(BatchGetCommand).callsFake((input) => ({
      Responses: {
        [TABLE]: input.RequestItems[TABLE].Keys.map((key) => ({ ...key, blockId: 'stage-a' })),
      },
    }));

    await __test.loadPlacedStages(ddbMock, TABLE, [{ stageId: 'stage-a', stageTenant: 'default' }]);

    expect(requestedBlockKeys()).toEqual([{ pk: 'BLOCK#default#STAGE#stage-a', sk: 'V#latest' }]);
  });
});
