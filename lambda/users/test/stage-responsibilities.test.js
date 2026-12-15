import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStageResponsibilities } from '../stage-responsibilities.js';
import {
  DEFAULT_STAGE_PERMISSIONS,
  generateStagePolicies,
} from '../../shared/stage-responsibilities.js';
import { stageInstanceId } from '../../shared/v2-execution-plan.js';
import { withStageResponsibilities } from '../../shared/stage-responsibility-defaults.js';

const loadPlan = vi.hoisted(() => vi.fn());
vi.mock('../../shared/intent-methodology.js', async (original) => ({
  ...(await original()),
  createIntentMethodologyLoader: () => ({ loadPlan }),
}));
const releaseWorkflow = vi.hoisted(() => ({ current: null }));
vi.mock('../../shared/v2-workflow-plan.js', async (original) => {
  const actual = await original();
  return {
    ...actual,
    loadWorkflowComposition: (options) =>
      options.methodologyRelease
        ? Promise.resolve(releaseWorkflow.current)
        : actual.loadWorkflowComposition(options),
  };
});

const placement = {
  sk: 'V#3#PLACEMENT#requirements-analysis',
  stageId: 'requirements-analysis',
  permissions: DEFAULT_STAGE_PERMISSIONS['requirements-analysis'],
  scopeMembership: { feature: 'EXECUTE' },
  order: 1,
};
const policies = generateStagePolicies([placement]);
const event = {
  pathParameters: { projectId: 'space' },
  queryStringParameters: { workflowId: 'flow', version: '3' },
};
// Every requested member has a User vertex; the ids arrive as one within(...) predicate.
const people = (ids) =>
  ids.value.map(
    (id) =>
      new Map([
        ['id', [id]],
        ['email', ['person@example.com']],
      ]),
  );
const g = {
  V: () => ({
    has: (_label, _key, ids) => ({
      valueMap: () => ({
        // The Project vertex carries no workflow here; members are listed by id.
        next: async () => ({ value: new Map() }),
        toList: async () => people(ids),
      }),
    }),
  }),
};
const ddb = { send: vi.fn() };
const store = { listMembers: vi.fn() };
const resolveRoles = { forUser: vi.fn() };
const load = (request = event) =>
  getStageResponsibilities({ event: request, g, ddb, store, resolveRoles });

beforeEach(() => {
  vi.stubEnv('BLOCKS_TABLE', 'blocks');
  vi.stubEnv('V2_EXECUTIONS_TABLE', 'executions');
  ddb.send.mockReset().mockResolvedValue({
    Items: [{ sk: 'V#3#META', cedarPolicies: policies }, placement],
  });
  store.listMembers.mockReset().mockResolvedValue({
    items: [{ userId: 'owner', membershipRole: 'owner' }],
    nextToken: null,
  });
  resolveRoles.forUser.mockReset().mockResolvedValue([]);
  loadPlan.mockReset();
  releaseWorkflow.current = null;
});

it('shows a section decision only to Owners and members who can decide for all its stages', async () => {
  const stages = ['product-owner', 'business-analyst'].map((role) => ({
    sk: `V#3#PLACEMENT#${role}`,
    stageId: role,
    parallelSection: 1,
    permissions: { decisionMakerRoles: [role], contributorRoles: [] },
  }));
  loadPlan.mockResolvedValue({ valid: true, plan: { stages } });
  ddb.send.mockImplementation(async ({ input }) => {
    if (input.Key)
      return {
        Item:
          input.Key.sk === 'META'
            ? { projectId: 'space', workflowId: 'flow', workflowVersion: 3 }
            : null,
      };
    if (input.ExpressionAttributeValues[':pk'].startsWith('WF#'))
      return {
        Items: [{ sk: 'V#3#META', cedarPolicies: generateStagePolicies(stages) }, ...stages],
      };
    return {
      Items:
        input.ExpressionAttributeValues[':prefix'] === 'HUMAN#'
          ? [{ humanTaskId: 'retry', sectionIndex: 1, stageInstanceId: null }]
          : [],
    };
  });
  store.listMembers.mockResolvedValue({
    items: [
      { userId: 'owner', membershipRole: 'owner' },
      { userId: 'product', membershipRole: 'member', localRoles: ['product-owner'] },
      {
        userId: 'both',
        membershipRole: 'member',
        localRoles: ['product-owner', 'business-analyst'],
      },
    ],
    nextToken: null,
  });
  const result = await load({
    ...event,
    queryStringParameters: { intentId: 'intent', actorAccess: 'true' },
    requestContext: { authorizer: { claims: { sub: 'product' } } },
  });
  expect(result.sectionGates.retry.access).toEqual({ edit: false, decide: false });
  expect(result.sectionGates.retry.decisionMakers.map((m) => m.userId)).toEqual(['owner', 'both']);
});

it.each([
  ['owner', true],
  ['member', true],
  ['viewer', false],
])('uses the %s space rights for an existing intent in advisory mode', async (actorRole, write) => {
  const request = {
    pathParameters: { projectId: 'space' },
    queryStringParameters: { intentId: 'intent', actorAccess: 'true' },
  };
  const meta = { projectId: 'space', workflowId: 'flow', workflowVersion: 1 };
  ddb.send.mockImplementation(async ({ input }) => ({
    Item: input.Key.sk === 'META' ? meta : { enabled: input.Key.pk !== 'SPACE#space' },
  }));
  const loadActor = () =>
    getStageResponsibilities({ event: request, g, ddb, store, resolveRoles, actorRole });
  expect(await loadActor()).toMatchObject({
    enforceStageRoles: false,
    unattributedAccess: { edit: write, decide: write },
  });
  expect(store.listMembers).not.toHaveBeenCalled();
  meta.projectId = 'another-space';
  await expect(loadActor()).rejects.toMatchObject({ statusCode: 404 });
});

it.each([undefined, 'true'])(
  'returns an empty preview for an unconfigured draft without loading a workflow (actorAccess: %s)',
  async (actorAccess) => {
    const meta = { projectId: 'space', status: 'DRAFT', configurationPending: true };
    ddb.send.mockImplementation(async ({ input }) => {
      if (input.TableName === 'executions') return { Item: meta };
      if (input.TableName === 'blocks') throw new Error('No workflow selected yet');
      return { Item: { enabled: true } };
    });
    const request = {
      ...event,
      queryStringParameters: { intentId: 'intent', actorAccess },
    };
    expect(await load(request)).toMatchObject({
      previewOnly: true,
      enforceStageRoles: true,
      stages: [],
    });
    expect(store.listMembers).not.toHaveBeenCalled();
    expect(loadPlan).not.toHaveBeenCalled();
    meta.projectId = 'another-space';
    await expect(load(request)).rejects.toMatchObject({ statusCode: 404 });
  },
);

describe('native intents', () => {
  // A native intent has no workflow: the row names none, at any status.
  const nativeMeta = {
    projectId: 'space',
    engine: 'native',
    status: 'WAITING',
    workflowId: null,
    workflowVersion: null,
  };
  const request = {
    pathParameters: { projectId: 'space' },
    queryStringParameters: { intentId: 'intent', actorAccess: 'true' },
    requestContext: { authorizer: { claims: { sub: 'someone' } } },
  };
  const loadAs = (actorRole, over = request) =>
    getStageResponsibilities({ event: over, g, ddb, store, resolveRoles, actorRole });
  // Stage roles are enforced: neither the platform nor the space switched them off.
  const enforced = (meta) =>
    ddb.send.mockImplementation(async ({ input }) => {
      if (!input.Key) return { Items: [] };
      return { Item: input.Key.sk === 'META' ? meta : undefined };
    });
  const workflowReads = () =>
    ddb.send.mock.calls.filter(([{ input }]) => input.TableName === 'blocks');

  it.each([
    ['owner', true],
    ['member', true],
    ['viewer', false],
  ])(
    'gives the %s the rights of the space while stage roles are enforced',
    async (actorRole, write) => {
      enforced(nativeMeta);
      expect(await loadAs(actorRole)).toEqual({
        workflowId: null,
        workflowVersion: null,
        previewOnly: true,
        enforceStageRoles: true,
        roles: expect.any(Array),
        stages: [],
        unattributedAccess: { edit: write, decide: write },
      });
      // No workflow is looked up, and no member is resolved.
      expect(workflowReads()).toEqual([]);
      expect(loadPlan).not.toHaveBeenCalled();
      expect(store.listMembers).not.toHaveBeenCalled();
    },
  );

  it('answers the same for a draft and for a finished intent', async () => {
    for (const status of ['DRAFT', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']) {
      enforced({ ...nativeMeta, status });
      expect(await loadAs('member')).toMatchObject({
        stages: [],
        unattributedAccess: { edit: true, decide: true },
      });
    }
  });

  it('lists no stage in the preview and reports no access there', async () => {
    enforced(nativeMeta);
    const preview = await loadAs('member', {
      ...request,
      queryStringParameters: { intentId: 'intent' },
    });
    expect(preview).toMatchObject({ previewOnly: true, stages: [] });
    expect(preview).not.toHaveProperty('unattributedAccess');
    expect(workflowReads()).toEqual([]);
  });

  it('still refuses a native intent of another space', async () => {
    enforced({ ...nativeMeta, projectId: 'another-space' });
    await expect(loadAs('owner')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps reading the workflow of a platform intent', async () => {
    enforced({ projectId: 'space', status: 'WAITING', workflowId: 'flow', workflowVersion: 3 });
    await expect(loadAs('member')).rejects.toThrow('Workflow version is unavailable');
    expect(workflowReads()).not.toEqual([]);
  });

  // Once a turn has reported its progress a native intent has a plan on its
  // row and a stage row for every stage that the plan runs. They are for its
  // pages: no stage of them carries roles.
  describe('with stage rows', () => {
    const STAGES = [
      ['si-0000000000000001', 'outline', 'SUCCEEDED'],
      ['si-0000000000000002', 'sketch', 'WAITING_FOR_HUMAN'],
      ['si-0000000000000003', 'build', 'PENDING'],
    ];
    const withRows = {
      ...nativeMeta,
      orchestratorRunId: 'run-7',
      pendingHumanTaskId: 'native-question',
      currentPhase: 'shaping',
      currentStage: 'sketch',
      nativePlan: {
        scope: 'poc',
        phases: [
          { id: 'shaping', name: 'Shaping', stages: [{ id: 'outline' }, { id: 'sketch' }] },
          { id: 'making', name: 'Making', stages: [{ id: 'build' }] },
        ],
      },
    };
    const rows = STAGES.map(([rowId, stageId, state]) => ({
      pk: 'EXEC#intent',
      sk: `STAGE#${rowId}`,
      type: 'Stage',
      executionId: 'intent',
      stageInstanceId: rowId,
      stageId,
      unitSlug: null,
      sectionIndex: null,
      phase: stageId === 'build' ? 'making' : 'shaping',
      state,
      attempt: 0,
      pendingHumanTaskId: null,
      startedAt: null,
      orchestratorRunId: 'run-7',
    }));
    // The question of a turn names no stage.
    const gate = {
      pk: 'EXEC#intent',
      sk: 'HUMAN#native-question',
      humanTaskId: 'native-question',
      stageInstanceId: null,
      kind: 'question',
      status: 'pending',
    };
    // The table as it is for such an intent. `settings` holds what the
    // platform and the space say of stage roles, by the partition of each.
    const seeded = (meta = withRows, settings = {}) =>
      ddb.send.mockImplementation(async ({ input }) => {
        if (input.Key) {
          if (input.Key.sk === 'META') return { Item: meta };
          return { Item: settings[input.Key.pk] };
        }
        const prefix = input.ExpressionAttributeValues?.[':prefix'];
        if (prefix === 'STAGE#') return { Items: rows };
        if (prefix === 'HUMAN#') return { Items: [gate] };
        return { Items: [] };
      });
    const ENFORCED = [
      ['the platform, which set nothing', {}],
      ['the platform, which says so', { 'SETTINGS#STAGE_ROLES': { enabled: true } }],
      [
        'the space alone',
        { 'SETTINGS#STAGE_ROLES': { enabled: false }, 'SPACE#space': { enabled: true } },
      ],
    ];

    it.each(
      ENFORCED.flatMap(([by, settings]) =>
        [
          ['owner', true],
          ['member', true],
          ['viewer', false],
        ].map(([actorRole, write]) => [actorRole, by, settings, write]),
      ),
    )(
      'still gives the %s the rights of the space and lists no stage, with stage roles enforced by %s',
      async (actorRole, _by, settings, write) => {
        seeded(withRows, settings);

        expect(await loadAs(actorRole)).toEqual({
          workflowId: null,
          workflowVersion: null,
          previewOnly: true,
          enforceStageRoles: true,
          roles: expect.any(Array),
          stages: [],
          unattributedAccess: { edit: write, decide: write },
        });
        // No workflow is looked up for the stages of its rows, no plan is
        // loaded, and no member is resolved.
        expect(workflowReads()).toEqual([]);
        expect(loadPlan).not.toHaveBeenCalled();
        expect(store.listMembers).not.toHaveBeenCalled();
      },
    );

    it.each(STAGES)(
      'answers the same for a page that asks about the stage row %s (%s, %s)',
      async (rowId) => {
        seeded();

        const one = await loadAs('member', {
          ...request,
          queryStringParameters: { ...request.queryStringParameters, stageInstanceId: rowId },
        });

        // A platform intent is asked whether it selects the stage; a native
        // intent has none to select.
        expect(one).toMatchObject({
          previewOnly: true,
          stages: [],
          unattributedAccess: { edit: true, decide: true },
        });
        expect(workflowReads()).toEqual([]);
      },
    );

    it('answers the same in every status of the intent', async () => {
      for (const status of ['CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED']) {
        seeded({ ...withRows, status });
        expect(await loadAs('viewer'), status).toMatchObject({
          stages: [],
          unattributedAccess: { edit: false, decide: false },
        });
        expect(await loadAs('member'), status).toMatchObject({
          stages: [],
          unattributedAccess: { edit: true, decide: true },
        });
      }
      expect(workflowReads()).toEqual([]);
      expect(loadPlan).not.toHaveBeenCalled();
    });

    it('lists no stage in the preview either, and reports no access there', async () => {
      seeded();

      const preview = await loadAs('member', {
        ...request,
        queryStringParameters: { intentId: 'intent' },
      });

      expect(preview).toMatchObject({ previewOnly: true, stages: [] });
      expect(preview).not.toHaveProperty('unattributedAccess');
      expect(workflowReads()).toEqual([]);
    });

    it('still refuses such an intent of another space', async () => {
      seeded({ ...withRows, projectId: 'another-space' });
      await expect(loadAs('owner')).rejects.toMatchObject({ statusCode: 404 });
    });

    // The same rows under a platform intent are joined with its workflow.
    it('keeps reading the workflow of a platform intent that has the same rows', async () => {
      seeded({ projectId: 'space', status: 'WAITING', workflowId: 'flow', workflowVersion: 3 });
      await expect(loadAs('member')).rejects.toThrow('Workflow version is unavailable');
      expect(workflowReads()).not.toEqual([]);
    });
  });
});

describe('release-pinned intents', () => {
  const upstreamWorkflow = {
    id: 'aidlc-v2',
    workflowVersion: 1,
    placements: [{ stageId: 'requirements-analysis', order: 1, scopeMembership: {} }],
  };
  const pinnedMeta = {
    projectId: 'space',
    workflowId: 'aidlc-v2',
    workflowVersion: 1,
    methodologyRelease: { releaseId: 'aidlc-v2.11.3', importerRevision: 5 },
  };
  const request = { ...event, queryStringParameters: { intentId: 'intent' } };
  const actorRequest = {
    ...request,
    queryStringParameters: { ...request.queryStringParameters, actorAccess: 'true' },
    requestContext: { authorizer: { claims: { sub: 'po' } } },
  };
  beforeEach(() => {
    vi.stubEnv('ARTIFACTS_BUCKET', 'artifacts');
    loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'requirements-analysis', stageInstanceId: 'si-req' }] },
    });
    ddb.send.mockImplementation(async (command) =>
      command.input.Key ? { Item: pinnedMeta } : { Items: [] },
    );
    store.listMembers.mockResolvedValue({
      items: [
        { userId: 'owner', membershipRole: 'owner' },
        { userId: 'po', membershipRole: 'member', localRoles: ['product-owner'] },
      ],
      nextToken: null,
    });
  });

  it('evaluates the responsibilities stored in the release closure', async () => {
    releaseWorkflow.current = withStageResponsibilities({
      workflow: upstreamWorkflow,
      blocks: {},
    }).workflow;
    const preview = await load(request);
    expect(preview.stages).toMatchObject([
      {
        stageInstanceId: 'si-req',
        reason: 'decision-makers',
        decisionMakers: [{ userId: 'po' }],
      },
    ]);
  });

  it('explains that a closure imported before responsibilities defines none', async () => {
    releaseWorkflow.current = upstreamWorkflow;
    await expect(load(request)).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('predates stage responsibilities'),
    });
    expect(store.listMembers).not.toHaveBeenCalled();
  });

  it('keeps member access on a draft pinned before responsibilities, without loading a plan', async () => {
    releaseWorkflow.current = upstreamWorkflow;
    ddb.send.mockResolvedValue({ Item: { ...pinnedMeta, status: 'DRAFT' } });
    const result = await load(actorRequest);
    const access = { edit: true, decide: true };
    expect(result).toMatchObject({
      stages: [{ stageInstanceId: null, access }],
      sectionGates: {},
      unattributedAccess: access,
    });
    expect(loadPlan).not.toHaveBeenCalled();
  });

  it('includes past instances and unselected placements only when looking up actor access', async () => {
    releaseWorkflow.current = withStageResponsibilities({
      workflow: {
        ...upstreamWorkflow,
        placements: [...upstreamWorkflow.placements, { stageId: 'extra', order: 2 }],
      },
      blocks: {},
    }).workflow;
    ddb.send.mockImplementation(async ({ input }) => {
      if (input.Key) return { Item: input.Key.sk === 'META' ? pinnedMeta : undefined };
      const rows = {
        'STAGE#': [{ sk: 'STAGE#past', stageId: 'requirements-analysis', unitSlug: 'old-unit' }],
        'HUMAN#': [{ humanTaskId: 'answered', stageInstanceId: 'past' }],
      };
      return { Items: rows[input.ExpressionAttributeValues[':prefix']] };
    });
    const preview = await load(request);
    expect(preview.stages.map((stage) => stage.stageInstanceId)).toEqual(['si-req']);
    expect(preview.stages[0]).not.toHaveProperty('access');
    expect(preview).not.toHaveProperty('sectionGates');
    const actor = await load(actorRequest);
    expect(actor.stages).toMatchObject([
      { stageInstanceId: 'si-req', access: { decide: true } },
      { stageInstanceId: 'past', gateIds: ['answered'], access: { decide: true } },
      { stageId: 'extra', stageInstanceId: null },
    ]);
    expect(actor).not.toHaveProperty('unattributedAccess');
  });
});

describe('responsibilities member reads', () => {
  it.each([3, null])(
    'uses the space configuration without browser workflow overrides (pin: %s)',
    async (pin) => {
      const version = pin ?? 8;
      const configuredGraph = {
        V: () => ({
          has: (_label, _key, ids) => ({
            valueMap: () => ({
              next: async () => ({
                value: new Map([
                  ['workflow_id', ['configured-flow']],
                  ['workflow_version', [pin]],
                ]),
              }),
              toList: async () => people(ids),
            }),
          }),
        }),
      };
      ddb.send.mockImplementation(async (command) =>
        command.input.Key
          ? { Item: { version: 8 } }
          : {
              Items: [
                { sk: `V#${version}#META`, cedarPolicies: policies },
                { ...placement, sk: `V#${version}#PLACEMENT#requirements-analysis` },
              ],
            },
      );
      const result = await getStageResponsibilities({
        event: { pathParameters: { projectId: 'space' } },
        g: configuredGraph,
        ddb,
        store,
        resolveRoles,
      });
      expect(result).toMatchObject({ workflowId: 'configured-flow', workflowVersion: version });
      expect(ddb.send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            ExpressionAttributeValues: {
              ':pk': 'WF#default#configured-flow',
              ':v': `V#${version}#`,
            },
          }),
        }),
      );
    },
  );

  it('omits unit instances the orchestrator skips because no output applies to the unit kind', async () => {
    const stage = {
      sk: 'V#3#PLACEMENT#functional-design',
      stageId: 'functional-design',
      permissions: DEFAULT_STAGE_PERMISSIONS['functional-design'],
      execution: 'ALWAYS',
      parallelSection: 2,
      outputArtifacts: [{ artifact: 'frontend-components' }],
      producesKinds: { 'frontend-components': ['ui'] },
    };
    loadPlan.mockResolvedValue({ valid: true, plan: { namespace: 'flow@3', stages: [stage] } });
    ddb.send.mockImplementation(async (command) => {
      if (command.input.Key)
        return {
          Item:
            command.input.Key.sk === 'UNITPLAN'
              ? {
                  units: [
                    { slug: 'backend', kind: 'service' },
                    { slug: 'web', kind: 'ui' },
                  ],
                }
              : { projectId: 'space', workflowId: 'flow', workflowVersion: 3 },
        };
      if (command.input.ExpressionAttributeValues[':pk'].startsWith('WF#'))
        return {
          Items: [{ sk: 'V#3#META', cedarPolicies: generateStagePolicies([stage]) }, stage],
        };
      return { Items: [] };
    });
    const preview = await load({ ...event, queryStringParameters: { intentId: 'intent' } });
    expect(preview.stages.map((row) => row.stageInstanceId)).toEqual([
      stageInstanceId('flow@3', stage.stageId, 'web', 2),
    ]);
  });

  it.each([
    { execution: 'CONDITIONAL', skipMatrix: { backend: ['functional-design'] }, skipped: true },
    { execution: 'ALWAYS', skipMatrix: { backend: ['functional-design'] }, skipped: false },
    { execution: 'CONDITIONAL', skipMatrix: undefined, skipped: false },
    { execution: 'CONDITIONAL', skipMatrix: { backend: ['code-generation'] }, skipped: false },
  ])(
    'honors per-unit skips only for CONDITIONAL stages ($execution, skipped: $skipped)',
    async ({ execution, skipMatrix, skipped }) => {
      const stage = {
        sk: 'V#3#PLACEMENT#functional-design',
        stageId: 'functional-design',
        permissions: DEFAULT_STAGE_PERMISSIONS['functional-design'],
        execution,
        parallelSection: 2,
      };
      const backendId = stageInstanceId('flow@3', stage.stageId, 'backend', 2);
      const frontendId = stageInstanceId('flow@3', stage.stageId, 'frontend', 2);
      loadPlan.mockResolvedValue({
        valid: true,
        plan: { namespace: 'flow@3', stages: [stage] },
      });
      ddb.send.mockImplementation(async (command) => {
        if (command.input.Key)
          return {
            Item:
              command.input.Key.sk === 'UNITPLAN'
                ? { units: [{ slug: 'backend' }, { slug: 'frontend' }], skipMatrix }
                : { projectId: 'space', workflowId: 'flow', workflowVersion: 3 },
          };
        const values = command.input.ExpressionAttributeValues;
        if (values[':pk'].startsWith('WF#'))
          return {
            Items: [{ sk: 'V#3#META', cedarPolicies: generateStagePolicies([stage]) }, stage],
          };
        if (values[':prefix'] === 'STAGE#')
          return {
            Items: [
              {
                sk: `STAGE#${backendId}`,
                stageId: stage.stageId,
                unitSlug: 'backend',
                sectionIndex: 2,
                state: skipped ? 'SKIPPED' : 'RUNNING',
              },
            ],
          };
        return { Items: [] };
      });
      const request = { ...event, queryStringParameters: { intentId: 'intent' } };
      const preview = await load(request);
      expect(preview.stages.map((row) => row.stageInstanceId)).toEqual(
        skipped ? [frontendId] : [backendId, frontendId],
      );
      expect(preview.stages.every((row) => row.decisionMakers.length > 0)).toBe(true);
      const selected = load({
        ...request,
        queryStringParameters: { intentId: 'intent', stageInstanceId: backendId },
      });
      if (skipped) await expect(selected).rejects.toMatchObject({ statusCode: 400 });
      else expect((await selected).stages[0].stageInstanceId).toBe(backendId);
    },
  );

  it.each([
    { startedCount: 0, legacy: false },
    { startedCount: 1, legacy: false },
    { startedCount: 2, legacy: false },
    { startedCount: 1, legacy: true },
  ])(
    'shows selected units with $startedCount started (legacy: $legacy)',
    async ({ startedCount, legacy }) => {
      const namespace = 'flow@3';
      const unitA = stageInstanceId(namespace, 'code-generation', 'backend', legacy ? null : 2);
      const unitB = stageInstanceId(namespace, 'code-generation', 'frontend', 2);
      const code = {
        sk: 'V#3#PLACEMENT#code-generation',
        stageId: 'code-generation',
        permissions: DEFAULT_STAGE_PERMISSIONS['code-generation'],
      };
      const pinnedMeta = {
        projectId: 'space',
        workflowId: 'flow',
        workflowVersion: 3,
        scope: 'feature',
      };
      let selectedUnitPlan = { units: [{ slug: 'backend' }, { slug: 'frontend' }] };
      loadPlan.mockResolvedValue({
        valid: true,
        plan: {
          namespace,
          stages: [
            { stageId: 'requirements-analysis', stageInstanceId: 'si-req' },
            {
              stageId: 'code-generation',
              stageInstanceId: 'si-code',
              forEach: 'unit-of-work',
              parallelSection: 2,
            },
          ],
        },
      });
      ddb.send.mockImplementation(async (command) => {
        if (command.input.Key)
          return {
            Item: command.input.Key.sk === 'UNITPLAN' ? selectedUnitPlan : pinnedMeta,
          };
        const values = command.input.ExpressionAttributeValues;
        if (values[':pk'].startsWith('WF#'))
          return {
            Items: [
              { sk: 'V#3#META', cedarPolicies: generateStagePolicies([placement, code]) },
              placement,
              code,
            ],
          };
        if (values[':prefix'] === 'STAGE#')
          return {
            Items: [
              { sk: 'STAGE#si-req', stageId: 'requirements-analysis' },
              ...[
                {
                  sk: `STAGE#${unitA}`,
                  stageId: 'code-generation',
                  unitSlug: 'backend',
                  sectionIndex: legacy ? null : 2,
                },
                {
                  sk: `STAGE#${unitB}`,
                  stageId: 'code-generation',
                  unitSlug: 'frontend',
                  sectionIndex: 2,
                },
              ].slice(0, startedCount),
            ],
          };
        return {
          Items: [
            { humanTaskId: 'gate-a', stageInstanceId: unitA },
            { humanTaskId: 'gate-b', stageInstanceId: unitB },
          ].slice(0, startedCount),
        };
      });
      store.listMembers.mockResolvedValue({
        items: [
          { userId: 'po', membershipRole: 'member', localRoles: ['product-owner'] },
          { userId: 'dev', membershipRole: 'member', localRoles: ['developer'] },
        ],
      });
      const preview = await load({
        ...event,
        queryStringParameters: {
          intentId: 'intent',
          workflowId: 'altered',
          version: '999',
        },
      });
      expect(loadPlan).toHaveBeenCalledWith(pinnedMeta);
      expect(preview).toMatchObject({ workflowId: 'flow', workflowVersion: 3 });
      expect(preview.stages).toMatchObject([
        { stageInstanceId: 'si-req', gateIds: [], decisionMakers: [{ userId: 'po' }] },
        {
          stageInstanceId: unitA,
          gateIds: startedCount > 0 ? ['gate-a'] : [],
          decisionMakers: [{ userId: 'dev' }],
        },
        {
          stageInstanceId: unitB,
          gateIds: startedCount > 1 ? ['gate-b'] : [],
          decisionMakers: [{ userId: 'dev' }],
        },
      ]);
      const selected = await load({
        ...event,
        queryStringParameters: {
          intentId: 'intent',
          stageInstanceId: unitB,
        },
      });
      expect(selected.stages).toHaveLength(1);
      expect(selected.stages[0].stageInstanceId).toBe(unitB);
      expect(selected.stages[0].gateIds).toEqual(startedCount > 1 ? ['gate-b'] : []);
      expect(ddb.send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            Key: { pk: 'EXEC#intent', sk: 'UNITPLAN' },
            ConsistentRead: true,
          }),
        }),
      );
      selectedUnitPlan = { units: [{ slug: 'frontend' }] };
      const afterUnitRemoval = await load({
        ...event,
        queryStringParameters: { intentId: 'intent' },
      });
      expect(afterUnitRemoval.stages.map((stage) => stage.stageInstanceId)).toEqual([
        'si-req',
        unitB,
      ]);
      await expect(
        load({
          ...event,
          queryStringParameters: { intentId: 'intent', stageInstanceId: unitA },
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      selectedUnitPlan = undefined;
      const beforePromotion = await load({
        ...event,
        queryStringParameters: { intentId: 'intent' },
      });
      expect(beforePromotion.stages.map((stage) => stage.stageInstanceId)).toEqual([
        'si-req',
        'si-code',
      ]);
    },
  );

  it('a Product Owner on a later page prevents fallback', async () => {
    store.listMembers
      .mockResolvedValueOnce({
        items: [{ userId: 'owner', membershipRole: 'owner' }],
        nextToken: 'page-2',
      })
      .mockResolvedValueOnce({ items: [], nextToken: 'page-3' })
      .mockResolvedValueOnce({
        items: [{ userId: 'po', membershipRole: 'member', localRoles: ['product-owner'] }],
        nextToken: null,
      });
    expect((await load()).stages[0]).toMatchObject({
      reason: 'decision-makers',
      decisionMakers: [{ userId: 'po' }],
    });
    expect(store.listMembers.mock.calls).toEqual([
      ['space', undefined],
      ['space', 'page-2'],
      ['space', 'page-3'],
    ]);
  });

  it('membership and SSO read failures cannot activate fallback', async () => {
    store.listMembers
      .mockResolvedValueOnce({
        items: [{ userId: 'owner', membershipRole: 'owner' }],
        nextToken: 'page-2',
      })
      .mockRejectedValueOnce(new Error('Failed membership page'));
    await expect(load()).rejects.toThrow('Failed membership page');
    resolveRoles.forUser.mockRejectedValue(new Error('Failed identity'));
    await expect(load()).rejects.toThrow('Failed identity');
  });

  it('reflects current role exclusions, Viewer changes, and member removal on every request', async () => {
    resolveRoles.forUser.mockResolvedValue(['product-owner']);
    const po = { userId: 'po', membershipRole: 'member', excludedRoles: [] };
    const owner = { userId: 'owner', membershipRole: 'owner', excludedRoles: ['product-owner'] };
    store.listMembers.mockResolvedValue({ items: [owner, po], nextToken: null });
    expect((await load()).stages[0].reason).toBe('decision-makers');
    po.excludedRoles = ['product-owner'];
    expect((await load()).stages[0].reason).toBe('owners');
    po.localRoles = ['product-owner'];
    expect((await load()).stages[0].reason).toBe('decision-makers');
    po.membershipRole = 'viewer';
    expect((await load()).stages[0].reason).toBe('owners');
    store.listMembers.mockResolvedValue({ items: [owner], nextToken: null });
    expect((await load()).stages[0].decisionMakers.map((p) => p.userId)).toEqual(['owner']);
  });

  it('lists stages in composer order: by phase, then by position within the phase', async () => {
    const at = (stageId, phasePath, order) => ({
      ...placement,
      sk: `V#3#PLACEMENT#${stageId}`,
      stageId,
      phasePath,
      order,
    });
    const placements = [
      at('code-generation', '03', 0),
      at('requirements-analysis', '02', 1),
      at('build-and-test', '03', 1),
      at('workspace-detection', '02', 0),
    ];
    ddb.send.mockResolvedValue({
      Items: [{ sk: 'V#3#META', cedarPolicies: generateStagePolicies(placements) }, ...placements],
    });
    expect((await load()).stages.map((stage) => stage.stageId)).toEqual([
      'workspace-detection',
      'requirements-analysis',
      'code-generation',
      'build-and-test',
    ]);
  });

  it('rejects another space intent, invalid version, unknown scope, and altered stage instance', async () => {
    ddb.send.mockResolvedValueOnce({ Item: { projectId: 'other' } });
    await expect(
      load({ ...event, queryStringParameters: { intentId: 'wrong' } }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      load({ ...event, queryStringParameters: { workflowId: 'flow', version: '-1' } }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      load({ ...event, queryStringParameters: { ...event.queryStringParameters, scope: 'bad' } }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      load({
        ...event,
        queryStringParameters: { ...event.queryStringParameters, stageInstanceId: 'wrong' },
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('reads names and emails in one graph query and matches them to the right member', async () => {
    const labels = [];
    const graph = {
      V: () => ({
        has: (label, _key, ids) => {
          labels.push(label);
          return {
            valueMap: () => ({
              next: async () => ({ value: new Map() }),
              // Neptune answers in its own order, and one member has no User vertex.
              toList: async () =>
                ids.value
                  .toReversed()
                  .filter((id) => id !== 'ghost')
                  .map(
                    (id) =>
                      new Map([
                        ['id', [id]],
                        ['name', [`Name ${id}`]],
                        ['email', [`${id}@example.com`]],
                      ]),
                  ),
            }),
          };
        },
      }),
    };
    store.listMembers.mockResolvedValue({
      items: ['first', 'ghost', 'second'].map((userId) => ({
        userId,
        membershipRole: 'member',
        localRoles: ['product-owner'],
      })),
      nextToken: null,
    });

    const result = await getStageResponsibilities({ event, g: graph, ddb, store, resolveRoles });

    expect(result.stages[0].decisionMakers).toEqual([
      { userId: 'first', name: 'Name first', email: 'first@example.com', roles: ['product-owner'] },
      { userId: 'ghost', name: '', email: '', roles: ['product-owner'] },
      {
        userId: 'second',
        name: 'Name second',
        email: 'second@example.com',
        roles: ['product-owner'],
      },
    ]);
    expect(labels.filter((label) => label === 'User')).toHaveLength(1);
  });
});
