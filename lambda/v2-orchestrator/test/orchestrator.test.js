import { describe, it, expect, beforeEach, vi } from 'vitest';
import { StepError } from '@aws/durable-execution-sdk-js';
import { __durableHandler } from './fixtures/completion-handler.js';
import { promoteUnits } from '../../agentcore/commands/promote-units.js';
import dependentSkeletonPlan from './fixtures/dependent-skeleton-plan.json';
import { GATEWAY_GRANT_RETIREMENT_RETRY } from '../index.js';
import { isUnitBranchOf } from '../../shared/branch-naming.js';
import { deleteUnusedIntentBranches } from '../../shared/intent-branch-cleanup.js';

// Retirement steps carry a retry strategy; this fake ctx.step honours it
// (without the delays) the way the durable SDK does: re-run the body until it
// succeeds or the strategy stops, then throw.
const retryingStep = (ctxArg, attempts = []) => {
  const step = ctxArg.step;
  return async (name, fn, options) => {
    if (!options?.retryStrategy) return step(name, fn);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        const decision = options.retryStrategy(error, attempt);
        attempts.push({ name, attempt, decision });
        if (!decision.shouldRetry) throw error;
      }
    }
  };
};
const GATEWAY_GRANT_RETIREMENT_RETRY_ATTEMPTS = (() => {
  let attempt = 1;
  while (GATEWAY_GRANT_RETIREMENT_RETRY(new Error('x'), attempt).shouldRetry) attempt += 1;
  return attempt;
})();

// The orchestrator's control flow is driven through an injected `deps` bag and a
// fake DurableContext — no real AWS/Neptune. This isolates the sequencing logic
// (init-ws → stage loop → gate park/resume → terminal status) from I/O.
//
// ASYNC STAGE MODEL (docs/v2-parallel.md WP1): the orchestrator creates a
// durable callback per stage attempt (`stage-cb-<stageId>[-resume-<gate>]`),
// dispatches `run-stage-start` (a short accept), and suspends on the callback
// until the container's background job completes it with the stage verdict.
// The fake ctx mirrors that: stage callbacks are deferreds the fake runtime
// resolves (like the container's SendDurableExecutionCallbackSuccess); human
// gate callbacks (`await-<humanTaskId>`) resolve as if answered.
//
// True replay/suspend semantics are exercised separately in
// test/orchestrator-replay.test.js on the local durable test runner.

const makeCtx = (over = {}) => {
  // callbackId -> resolve, registered by createCallback, resolved by the fake
  // runtime when it "completes" the stage job.
  const stageCallbacks = new Map();
  const ctx = {
    logger: { info() {}, debug() {}, error() {} },
    step: async (_name, fn) => fn(),
    createCallback: async (name) => {
      // The workspace-init callback is completed by the fake init-ws-start job
      // through the same registry as stage callbacks.
      if (isJobCallback(name)) {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        const callbackId = `cb-${name}`;
        stageCallbacks.set(callbackId, resolve);
        return [promise, callbackId];
      }
      // Human gate callbacks: answered immediately unless a test overrides.
      return [Promise.resolve({ answer: null }), `cb-${name}`];
    },
    wait: async () => undefined,
    promise: {
      race: async (_name, promises) => Promise.race(promises),
      allSettled: async (_name, promises) => Promise.allSettled(promises),
    },
    // WP5 lanes: a child context shares the fake's behavior (steps run,
    // callbacks resolve through the same registry) — the real SDK gives each
    // lane its own checkpoint namespace, which the replay suite covers.
    runInChildContext: (_name, fn) => Promise.resolve().then(() => fn(ctx)),
    stageCallbackResolvers: stageCallbacks,
    ...over,
  };
  return ctx;
};

// Build the deps.invokeRuntime fake: `script(payload, n)` returns the verdict
// for the nth runtime call (init-ws result or the stage result the container
// would deliver through the callback). For run-stage-start the verdict is
// routed through the ctx's stage callback — exactly the production path.
// A current container answers the side-effect-free init-ws-start capability
// probe (no callbackId) with missing_callback_id.
const isInitProbe = (payload) => payload.command === 'init-ws-start' && !payload.callbackId;
const INIT_PROBE_ACK = { ok: false, reason: 'missing_callback_id' };
// Callbacks the harness completes itself (stage jobs + the workspace-init job);
// ctx overrides keep these on the base registry.
const isJobCallback = (name) => String(name).startsWith('stage-cb-') || name === 'init-ws-cb';

// Wrap an inline runtime fake so workspace initialization completes through
// the production probe → callback → dispatch path with `verdict`; `fn` sees
// every other command.
const withInitWs = (ctx, fn, verdict = { ok: true }) =>
  vi.fn(async (payload, ...rest) => {
    if (payload.command !== 'init-ws-start') return fn(payload, ...rest);
    if (!payload.callbackId) return INIT_PROBE_ACK;
    invokes.push(payload);
    ctx.stageCallbackResolvers.get(payload.callbackId)(JSON.stringify(verdict));
    return { ok: true, accepted: true, callbackId: payload.callbackId };
  });

const makeRuntime = (ctx, script) => {
  let n = 0;
  return vi.fn(async (payload, sessionId) => {
    if (payload.command === 'create-workflow-checkpoint') {
      checkpointInvokes.push(payload);
      return { ok: true, checkpointId: `cp-${checkpointInvokes.length}` };
    }
    if (isInitProbe(payload)) return INIT_PROBE_ACK;
    invokes.push(payload);
    sessions.push(sessionId);
    n += 1;
    const verdict = await script(payload, n);
    if (payload.command === 'init-ws-start') {
      const resolve = ctx.stageCallbackResolvers.get(payload.callbackId);
      if (!resolve) throw new Error(`no init callback registered: ${payload.callbackId}`);
      resolve(JSON.stringify(verdict));
      return { ok: true, accepted: true, callbackId: payload.callbackId };
    }
    if (payload.command === 'run-stage-start') {
      const resolve = ctx.stageCallbackResolvers.get(payload.stageCallbackId);
      if (!resolve) throw new Error(`no stage callback registered: ${payload.stageCallbackId}`);
      // Deliver the verdict via the callback (container background job) and
      // ACCEPT the dispatch.
      resolve(verdict);
      return { ok: true, accepted: true, stageId: payload.stageId };
    }
    return verdict;
  });
};

// Default script: init-ws ok, every stage SUCCEEDED.
const okScript = (payload) =>
  payload.command === 'init-ws-start' ? { ok: true } : { ok: true, state: 'SUCCEEDED' };

const MANAGED_RUNTIME_TARGET = {
  agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/managed',
  qualifier: 'revision_r_1',
  capacityProviderArn: null,
};

const META = {
  executionId: 'i1',
  intentId: 'i1',
  projectId: 'p1',
  status: 'CREATED',
  workflowId: 'aidlc-v2',
  workflowVersion: 1,
  scope: 'feature',
  startedAt: 'T',
  startedBy: 'u1',
  repos: ['owner/repo'],
  branch: 'aidlc/i1',
  baseBranch: 'main',
  gitProvider: 'github',
  agentCli: 'kiro',
  cliModels: { claude: 'us.anthropic.claude-opus-4-8' },
  parkReleaseSeconds: 300,
  environment: {
    runtimeArn: MANAGED_RUNTIME_TARGET.agentRuntimeArn,
    runtimeEndpoint: MANAGED_RUNTIME_TARGET.qualifier,
  },
};

let deps;
let invokes;
let checkpointInvokes;
let sessions;
let ctx;
beforeEach(() => {
  invokes = [];
  checkpointInvokes = [];
  sessions = [];
  ctx = makeCtx();
  deps = {
    store: {
      getExecution: vi.fn(async () => META),
      getApprovalGuidanceRecords: vi.fn(async () => ({ stages: [], humanTasks: [] })),
      updateExecution: vi.fn(async () => ({})),
      createHumanTask: vi.fn(async (args) => ({ ...args, status: 'pending' })),
      setGateCallbackId: vi.fn(async () => ({})),
      supersedeHumanTask: vi.fn(async () => ({})),
      // Default: gate is answered (not pending) by the time we re-read it.
      getHumanTask: vi.fn(async () => ({ status: 'answered' })),
      appendEvent: vi.fn(async () => ({})),
      putTrackerSync: vi.fn(async (args) => args),
      failRunningStageAttempt: vi.fn(async () => null),
      listUnits: vi.fn(async () => []),
      updateUnitPlanDecisions: vi.fn(async () => ({})),
      getUnit: vi.fn(async () => null),
    },
    loadPlan: vi.fn(async () => ({
      valid: true,
      plan: { stages: [{ stageId: 'a' }, { stageId: 'b' }] },
    })),
    invokeRuntime: null, // bound to ctx below
    issueAgentCredentialGrant: vi.fn(async () => 'test-agent-credential-grant'),
    stopSession: vi.fn(async () => ({ stopped: true })),
    broadcast: vi.fn(async () => {}),
    openPr: vi.fn(async () => ({ skipped: true, reason: 'no_changes' })),
    comparePrBranches: vi.fn(async () => ({ status: 'unknown' })),
    applicationUrl: 'https://aidlc.example.test/',
  };
  deps.invokeRuntime = makeRuntime(ctx, okScript);
});

const stageStarts = () => invokes.filter((p) => p.command === 'run-stage-start');

describe('orchestrator durable handler', () => {
  it.each([true, false, undefined])(
    'records gate attachment support from the initialized runtime (%s)',
    async (gateAttachments) => {
      deps.invokeRuntime = makeRuntime(ctx, (payload) =>
        payload.command === 'init-ws-start'
          ? { ok: true, ...(gateAttachments !== undefined ? { gateAttachments } : {}) }
          : { ok: true, state: 'SUCCEEDED' },
      );
      const steps = [];
      const step = ctx.step;
      ctx.step = async (name, fn, options) => {
        steps.push(name);
        return step(name, fn, options);
      };
      expect(
        (await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps))
          .ok,
      ).toBe(true);
      const claim = deps.store.updateExecution.mock.calls.find(
        ([value]) => value.orchestratorRunId,
      )[0];
      const running = deps.store.updateExecution.mock.calls.find(
        ([value]) => value.status === 'RUNNING',
      )[0];
      expect(running).toMatchObject({
        ifOrchestratorRunId: claim.orchestratorRunId,
        gateAttachmentsRunId: gateAttachments === true ? claim.orchestratorRunId : null,
      });
      expect(steps.filter((name) => name.includes('attachment'))).toEqual([]);
    },
  );
  it('dispatches approval guidance inside the existing run steps', async () => {
    deps.store.getApprovalGuidanceRecords = vi.fn(async () => ({
      stages: [{ stageInstanceId: 'prior', stageId: 'design', startedAt: '2026-12-01T10:00:00Z' }],
      humanTasks: [
        {
          humanTaskId: 'review',
          stageInstanceId: 'prior',
          kind: 'validation',
          status: 'approved',
          createdAt: '2026-12-01T11:00:00Z',
          answeredAt: '2026-12-01T12:00:00Z',
          answeredByName: 'Ada',
          answer: { feedback: 'Use the approved API' },
        },
      ],
    }));
    const steps = [];
    const runStep = ctx.step;
    ctx.step = async (name, fn, options) => {
      steps.push(name);
      return runStep(name, fn, options);
    };
    expect(
      (await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps))
        .ok,
    ).toBe(true);
    expect(stageStarts()).toHaveLength(2);
    for (const start of stageStarts())
      expect(start.approvalGuidance).toEqual([
        expect.objectContaining({ feedback: 'Use the approved API', approvedBy: 'Ada' }),
      ]);
    expect(steps.filter((name) => name.startsWith('run-'))).toEqual(['run-a', 'run-b']);
    expect(steps.some((name) => name.includes('guidance'))).toBe(false);
    expect(deps.store.getApprovalGuidanceRecords).toHaveBeenCalledWith('i1');
  });
  it('adds answer inputs to the resumed and subsequent stage dispatches without changing creation inputs', async () => {
    const original = { attachmentId: 'original', s3VersionId: 'v0' };
    const added = { attachmentId: 'answer', s3VersionId: 'v1', humanTaskId: 'h1' };
    const meta = { ...META, attachments: [original], pendingHumanTaskId: null };
    deps.store.getExecution.mockImplementation(async () => ({ ...meta }));
    deps.store.getApprovalGuidanceRecords.mockResolvedValue({
      stages: [{ stageInstanceId: 'a', startedAt: '2026-12-01T10:00:00Z' }],
      humanTasks: [{ humanTaskId: 'h1', stageInstanceId: 'a', createdAt: '2026-12-01T10:10:00Z' }],
    });
    deps.invokeRuntime = makeRuntime(ctx, (_payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) {
        meta.answerAttachments = [added];
        meta.pendingGateAttachments = [{ attachmentId: 'unsent' }];
        meta.pendingHumanTaskId = 'h1';
        return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      }
      return { ok: true, state: 'SUCCEEDED' };
    });
    const result = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(result.ok).toBe(true);
    const starts = stageStarts();
    expect(starts).toHaveLength(3);
    expect(starts[0].attachments).toEqual([original]);
    expect(starts[1]).toMatchObject({ resumeFrom: 'h1', attachments: [original, added] });
    expect(starts[2].attachments).toEqual([original, added]);
    expect(meta.attachments).toEqual([original]);
  });

  it.each([null, '2026-12-01T12:00:00Z'])(
    'does not dispatch old question or review files after resetting their stage (%s)',
    async (startedAt) => {
      const original = { attachmentId: 'original', s3VersionId: 'original-version' };
      const oldQuestion = { attachmentId: 'old-question', humanTaskId: 'question' };
      const oldReview = { attachmentId: 'old-review', humanTaskId: 'review' };
      const otherLane = { attachmentId: 'other-lane', humanTaskId: 'sibling-question' };
      deps.store.getExecution.mockResolvedValue({
        ...META,
        attachments: [original],
        answerAttachments: [oldQuestion, oldReview, otherLane],
      });
      deps.store.getApprovalGuidanceRecords.mockResolvedValue({
        stages: [
          { stageInstanceId: 'old', startedAt },
          { stageInstanceId: 'sibling', startedAt: '2026-12-01T10:00:00Z' },
        ],
        humanTasks: [
          { humanTaskId: 'question', stageInstanceId: 'old', createdAt: '2026-12-01T10:10:00Z' },
          { humanTaskId: 'review', stageInstanceId: 'old', createdAt: '2026-12-01T10:20:00Z' },
          {
            humanTaskId: 'sibling-question',
            stageInstanceId: 'sibling',
            createdAt: '2026-12-01T10:10:00Z',
          },
        ],
      });
      await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
      expect(stageStarts()).toHaveLength(2);
      for (const payload of stageStarts())
        expect(payload.attachments).toEqual([original, otherLane]);
    },
  );

  it('ignores non-start invocations', async () => {
    const res = await __durableHandler({ action: 'answer', intentId: 'i1' }, ctx, deps);
    expect(res).toEqual({ ok: false, reason: 'not_a_start' });
  });

  it('forwards immutable sparse selections to initialization and every stage', async () => {
    const sparseCheckout = { 'owner/repo': ['services/api'] };
    deps.store.getExecution.mockResolvedValue({ ...META, sparseCheckout });
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    expect(invokes.length).toBeGreaterThan(1);
    for (const payload of invokes) expect(payload.sparseCheckout).toEqual(sparseCheckout);
  });

  it('runs init-ws then every stage to SUCCEEDED', async () => {
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    expect(invokes.map((p) => p.command)).toEqual([
      'init-ws-start',
      'run-stage-start',
      'run-stage-start',
    ]);
    expect(checkpointInvokes).toHaveLength(3);
    expect(checkpointInvokes.map((p) => p.sourceStageInstanceId)).toEqual([null, null, null]);
    const checkpointRunIds = [...new Set(checkpointInvokes.map((p) => p.orchestratorRunId))];
    expect(checkpointRunIds).toHaveLength(1);
    expect(checkpointRunIds[0]).toMatch(/^run-/);
    // init-ws carries the provider so the runtime picks the right clone scheme,
    // plus the init callback and the run's ownership token.
    const initWs = invokes.find((p) => p.command === 'init-ws-start');
    expect(initWs).toMatchObject({
      projectId: 'p1',
      executionId: 'i1',
      gitProvider: 'github',
      repos: ['owner/repo'],
      callbackId: 'cb-init-ws-cb',
      orchestratorRunId: checkpointRunIds[0],
    });
    expect(initWs).not.toHaveProperty('gitToken');
    // Probe + init dispatch + 2 stage dispatches + 3 checkpoints, all on the
    // pinned runtime target.
    expect(deps.invokeRuntime.mock.calls.map(([, , target]) => target)).toEqual(
      Array.from({ length: 7 }, () => MANAGED_RUNTIME_TARGET),
    );
    const statuses = deps.store.updateExecution.mock.calls.map((c) => c[0].status);
    expect(statuses).toContain('RUNNING');
    expect(statuses).toContain('SUCCEEDED');
  });

  it('every stage dispatch carries a durable stage callback id', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBe(2);
    for (const s of starts) {
      expect(s.stageCallbackId).toMatch(/^cb-stage-cb-/);
      expect(s.agentCredentialGrant).toBe('test-agent-credential-grant');
    }
    // Distinct callback per stage attempt (attribution).
    expect(new Set(starts.map((s) => s.stageCallbackId)).size).toBe(2);
  });

  it('attaches a stage-scoped gateway grant only to MCP-launching commands', async () => {
    deps.engineData = true;
    deps.issueGatewayGrant = vi.fn(async (scope) => `gw:${scope.mode}:${scope.stageId}`);
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

    // init-ws reads/writes process data, so its dispatch carries an execution
    // grant (no stage); only run-stage-start carries a stage grant for the MCP.
    const initWs = invokes.find((p) => p.command === 'init-ws-start' && p.callbackId);
    expect(initWs).toBeDefined();
    expect(initWs.gatewayGrant).toBe('gw:execution:undefined');
    expect(stageStarts().map((s) => s.gatewayGrant)).toEqual(['gw:stage:a', 'gw:stage:b']);
    expect(deps.issueGatewayGrant).toHaveBeenCalledWith({
      mode: 'execution',
      projectId: 'p1',
      intentId: 'i1',
      executionId: 'i1',
    });
    expect(deps.issueGatewayGrant).toHaveBeenCalledWith({
      mode: 'stage',
      projectId: 'p1',
      intentId: 'i1',
      executionId: 'i1',
      stageId: 'a',
      unitSlug: null,
      sectionIndex: null,
      policyDigest: null,
      stageCallbackId: 'cb-stage-cb-a',
      orchestratorRunId: expect.stringMatching(/^run-/),
    });
  });

  it('signs the stage release policy digest into the gateway grant', async () => {
    const { gatewayPolicyDigest } = await import('../../shared/gateway-grant.js');
    const policy = { summaryConfirmation: 'required' };
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a', policy }] } });
    deps.issueGatewayGrant = vi.fn(async () => 'gw');
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    expect(deps.issueGatewayGrant).toHaveBeenCalledWith(
      expect.objectContaining({ stageId: 'a', policyDigest: gatewayPolicyDigest(policy) }),
    );
  });

  it('signs only stage grants when the Gateway is on without engine data', async () => {
    deps.issueGatewayGrant = vi.fn(async (scope) => `gw:${scope.mode}:${scope.stageId}`);
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const initWs = invokes.find((p) => p.command === 'init-ws-start' && p.callbackId);
    expect(initWs).toBeDefined();
    expect(initWs).not.toHaveProperty('gatewayGrant');
    expect(stageStarts().map((s) => s.gatewayGrant)).toEqual(['gw:stage:a', 'gw:stage:b']);
    for (const [scope] of deps.issueGatewayGrant.mock.calls) expect(scope.mode).toBe('stage');
  });

  it('sends no gateway grant when the deployment has not enabled the Gateway', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    for (const s of stageStarts()) expect(s).not.toHaveProperty('gatewayGrant');
  });

  it('uses the strongly read credential and sandbox pins before issuing grants', async () => {
    const pinnedBinding = { provider: 'kiro', source: 'user', userId: 'starter' };
    const staleDraft = { ...META, status: 'DRAFT', credentialBinding: null };
    const freshMeta = {
      ...META,
      credentialBinding: pinnedBinding,
      agentSandbox: { enabled: true, version: 1, settings: {} },
      environment: {
        ...META.environment,
        agentAuthProtocol: 2,
        agentAuthModes: ['keys'],
        sandboxEnforcement: true,
      },
    };
    deps.store.getExecution = vi.fn(async (_executionId, options) =>
      options?.consistentRead ? freshMeta : staleDraft,
    );

    const result = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(result.ok).toBe(true);
    expect(deps.store.getExecution).toHaveBeenCalledWith('i1', { consistentRead: true });
    expect(deps.issueAgentCredentialGrant).toHaveBeenCalledWith(
      expect.objectContaining({ bindings: [pinnedBinding] }),
    );
  });

  it('parks on WAITING_FOR_HUMAN, binds a callback, then resumes', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META) // load-meta
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' }); // park-loop gate lookup
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true }; // init-ws
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      expect(deps.store.updateExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          executionId: 'i1',
          status: 'RUNNING',
          pendingHumanTaskId: null,
        }),
      );
      return { ok: true, state: 'SUCCEEDED' };
    });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(true);
    expect(deps.store.setGateCallbackId).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: 'i1', humanTaskId: 'h1' }),
    );
    const starts = stageStarts();
    expect(starts).toHaveLength(2);
    expect(starts[1].resumeFrom).toBe('h1');
    // The resume leg is a fresh durable identity: new stage callback id.
    expect(starts[1].stageCallbackId).not.toBe(starts[0].stageCallbackId);
    // Gate answered before the release deadline → no StopRuntimeSession.
    expect(deps.stopSession).not.toHaveBeenCalled();
  });

  it('fails rather than overwriting a gate callback owned by another stage', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.store.setGateCallbackId.mockResolvedValueOnce(null);
    deps.store.getHumanTask.mockResolvedValue({ status: 'pending' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
    });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(res).toMatchObject({ ok: false, reason: 'gate_callback_conflict' });
    expect(stageStarts()).toHaveLength(1);
  });

  it('resumes when the human answers before the stage callback can bind', async () => {
    deps.store.setGateCallbackId.mockResolvedValue(null);
    deps.store.getHumanTask.mockResolvedValue({ status: 'answered', answeredAt: 'T' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (_payload, n) =>
      n === 1
        ? { ok: true }
        : n === 2
          ? { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' }
          : { ok: true, state: 'SUCCEEDED' },
    );
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(true);
    expect(stageStarts().filter((row) => row.resumeFrom === 'h1')).toHaveLength(1);
    expect(deps.stopSession).not.toHaveBeenCalled();
  });
  it.each(['answered', 'approved', 'rejected'])(
    'resumes when a %s decision wins before the gate callback can be bound',
    async (status) => {
      deps.store.getExecution
        .mockResolvedValueOnce(META)
        .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
      deps.store.setGateCallbackId.mockResolvedValueOnce(null);
      deps.store.getHumanTask.mockResolvedValue({
        status,
        answer: { choice: 'A' },
        stageInstanceId: 'si-a',
        unitSlug: null,
        sectionIndex: null,
      });
      deps.loadPlan.mockResolvedValue({
        valid: true,
        plan: { stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] },
      });
      deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
        if (n === 1) return { ok: true };
        if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
        return { ok: true, state: 'SUCCEEDED' };
      });

      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );

      expect(res.ok).toBe(true);
      expect(stageStarts()).toHaveLength(2);
      expect(stageStarts()[1].resumeFrom).toBe('h1');
      expect(deps.stopSession).not.toHaveBeenCalled();
      expect(deps.store.getHumanTask).toHaveBeenCalledWith('i1', 'h1', {
        consistentRead: true,
      });
    },
  );

  it.each([
    [
      'stage ownership mismatch',
      {
        status: 'answered',
        stageInstanceId: 'si-other',
        unitSlug: null,
        sectionIndex: null,
      },
    ],
    [
      'unit ownership mismatch',
      {
        status: 'answered',
        stageInstanceId: 'si-a',
        unitSlug: 'other-unit',
        sectionIndex: null,
      },
    ],
    [
      'callback ID mismatch',
      {
        status: 'answered',
        stageInstanceId: 'si-a',
        unitSlug: null,
        sectionIndex: null,
        callbackId: 'cb-other',
        callbackOwner: 'stage:si-a',
      },
    ],
    [
      'callback owner mismatch',
      {
        status: 'answered',
        stageInstanceId: 'si-a',
        unitSlug: null,
        sectionIndex: null,
        callbackOwner: 'stage:si-other',
      },
    ],
    [
      'unexpected terminal status',
      {
        status: 'banana',
        stageInstanceId: 'si-a',
        unitSlug: null,
        sectionIndex: null,
      },
    ],
  ])('keeps the callback conflict on bind failure with a %s', async (_case, gate) => {
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.store.setGateCallbackId.mockResolvedValueOnce(null);
    deps.store.getHumanTask.mockResolvedValue(gate);
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
    });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(res).toMatchObject({ ok: false, reason: 'gate_callback_conflict' });
    expect(stageStarts()).toHaveLength(1);
  });

  it('fails instead of binding a human gate callback when the soft deadline is past', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META) // load-meta
      .mockResolvedValue({
        ...META,
        pendingHumanTaskId: 'h1',
        orchestratorExpiresAt: '2000-01-01T00:00:00.000Z',
      });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
    });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(res).toMatchObject({ ok: false, reason: 'durable_deadline_expired' });
    expect(deps.store.supersedeHumanTask).toHaveBeenCalledWith({
      executionId: 'i1',
      humanTaskId: 'h1',
      supersededBy: 'durable_deadline_expired',
    });
    expect(deps.store.setGateCallbackId).not.toHaveBeenCalled();
    expect(
      deps.store.updateExecution.mock.calls.some(
        ([input]) =>
          input.status === 'FAILED' &&
          input.pendingHumanTaskId === null &&
          String(input.failureReason).includes('durable_deadline_expired'),
      ),
    ).toBe(true);
  });

  it('opens a validation gate after a required humanValidation stage', async () => {
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: {
        stages: [
          {
            stageId: 'a',
            stageInstanceId: 'si-a',
            humanValidation: 'required',
            outputArtifacts: [{ artifact: 'requirements-analysis' }],
          },
        ],
      },
    });
    deps.store.getHumanTask = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        humanTaskId: 'eg-validation-si-a-0',
        status: 'approved',
        answer: { decision: 'approve' },
      });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(res.ok).toBe(true);
    expect(deps.store.createHumanTask).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: 'i1',
        kind: 'validation',
        stageInstanceId: 'si-a',
        options: ['approve', 'request-changes'],
      }),
    );
    expect(invokes.map((p) => p.command)).toEqual([
      'init-ws-start',
      'run-stage-start',
      'derive-artifacts',
    ]);
  });

  it('request-changes validation feedback re-runs the stage through resumeFrom', async () => {
    const step = vi.fn(async (_name, fn) => fn());
    ctx.step = step;
    const attachment = {
      attachmentId: 'review-file',
      humanTaskId: 'eg-validation-si-a-0',
      filename: 'round_number_paper.pdf',
      s3VersionId: 'v1',
    };
    const meta = { ...META, attachments: [] };
    deps.store.getExecution.mockImplementation(async () => ({ ...meta }));
    deps.store.getApprovalGuidanceRecords.mockResolvedValue({
      stages: [{ stageInstanceId: 'si-a', startedAt: '2026-12-01T10:00:00Z' }],
      humanTasks: [
        {
          humanTaskId: 'eg-validation-si-a-0',
          stageInstanceId: 'si-a',
          createdAt: '2026-12-01T10:10:00Z',
        },
      ],
    });
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: {
        stages: [
          {
            stageId: 'a',
            stageInstanceId: 'si-a',
            humanValidation: 'required',
            outputArtifacts: [],
          },
        ],
      },
    });
    deps.store.getHumanTask = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        meta.answerAttachments = [attachment];
        return {
          humanTaskId: 'eg-validation-si-a-0',
          status: 'rejected',
          answer: { decision: 'request-changes', feedback: 'tighten scope' },
          attachments: [attachment],
        };
      })
      .mockResolvedValueOnce({
        humanTaskId: 'eg-validation-si-a-0',
        status: 'rejected',
        answer: { decision: 'request-changes', feedback: 'tighten scope' },
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        humanTaskId: 'eg-validation-si-a-1',
        status: 'approved',
        answer: { decision: 'approve' },
      });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(res.ok).toBe(true);
    const starts = stageStarts();
    expect(starts).toHaveLength(2);
    expect(starts[0].resumeFrom).toBeNull();
    expect(starts[0].attachments).toEqual([]);
    expect(starts[1].resumeFrom).toBe('eg-validation-si-a-0');
    expect(starts[1].attachments).toEqual([attachment]);
    expect(step).toHaveBeenCalledWith('stage-validation-revision-a-1', expect.any(Function));
  });

  // The revision's feedback lives on the validation gate, and a later leg of the
  // same revision resumes from whatever gate parked it. The container can only
  // read the real feedback if every leg is told which gate asked for the changes.
  it('names the validation gate on the revision dispatch, not just the gate it resumes', async () => {
    const policy = { sensorsEnabled: false, reviewClass: 'none', learnings: 'off' };
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: {
        stages: [
          {
            stageId: 'a',
            stageInstanceId: 'si-a',
            humanValidation: 'required',
            outputArtifacts: [],
            policy,
          },
        ],
      },
    });
    // A policy-bearing stage reads its own row for the findings channel.
    deps.store.getStage = vi.fn(async () => ({ stageInstanceId: 'si-a', attempt: 0 }));
    deps.store.listReceipts = vi.fn(async () => []);
    deps.store.listEvents = vi.fn(async () => []);
    deps.store.getHumanTask = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        humanTaskId: 'eg-validation-si-a-0',
        status: 'rejected',
        answer: { decision: 'request-changes', feedback: 'tighten scope' },
      })
      .mockResolvedValueOnce({
        humanTaskId: 'eg-validation-si-a-0',
        status: 'rejected',
        answer: { decision: 'request-changes', feedback: 'tighten scope' },
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValue({
        humanTaskId: 'eg-validation-si-a-1',
        status: 'approved',
        answer: { decision: 'approve' },
      });

    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

    const starts = stageStarts();
    expect(starts).toHaveLength(2);
    expect(starts[0].validationGateId).toBeUndefined();
    expect(starts[1]).toMatchObject({
      resumeFrom: 'eg-validation-si-a-0',
      validationRound: 1,
      validationGateId: 'eg-validation-si-a-0',
    });
  });

  it('forwards the project cliModels to run-stage-start', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const rs of starts) {
      expect(rs.cliModels).toEqual({ claude: 'us.anthropic.claude-opus-4-8' });
    }
  });

  it('forwards the intent AI-DLC ref and methodology pins to plan and stage execution', async () => {
    const methodologyPins = {
      AGENT: { 'aidlc-product-agent': { tenantId: 'SYSTEM', version: 2 } },
    };
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      aidlcRepoRef: 'a'.repeat(40),
      methodologyPins,
    }));

    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

    expect(deps.loadPlan).toHaveBeenCalledWith(expect.objectContaining({ methodologyPins }));
    for (const start of stageStarts()) {
      expect(start).toMatchObject({
        aidlcRepoRef: 'a'.repeat(40),
        methodologyPins,
      });
    }
  });

  it('forwards the pinned AI-DLC release to the plan load and every stage dispatch', async () => {
    const methodologyRelease = {
      releaseId: 'aidlc:abc',
      sourceSha: 'a'.repeat(40),
      importerRevision: 1,
      closureDigest: 'd'.repeat(64),
      catalogKey: `aidlc-releases/v1/${'a'.repeat(40)}/i1/catalog.json`,
      manifestKey: `aidlc-releases/v1/${'a'.repeat(40)}/i1/manifest.json`,
    };
    deps.store.getExecution = vi.fn(async () => ({ ...META, methodologyRelease }));

    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

    expect(deps.loadPlan).toHaveBeenCalledWith(expect.objectContaining({ methodologyRelease }));
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      expect(start.methodologyRelease).toEqual(methodologyRelease);
    }
  });

  it('omits methodologyRelease entirely for an unpinned intent', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

    for (const call of deps.loadPlan.mock.calls) {
      expect(call[0]).not.toHaveProperty('methodologyRelease');
    }
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      expect(start).not.toHaveProperty('methodologyRelease');
    }
  });

  it('forwards the clone inputs to run-stage-start so it can self-heal a wiped checkout', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const rs of starts) {
      expect(rs).toMatchObject({
        projectId: 'p1',
        executionId: 'i1',
        repos: ['owner/repo'],
        branch: 'aidlc/i1',
        baseBranch: 'main',
        gitProvider: 'github',
      });
      expect(rs).not.toHaveProperty('gitToken');
    }
  });

  it('forwards the project agentCli to run-stage-start as requestedCli', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const rs of starts) {
      expect(rs.requestedCli).toBe('kiro');
    }
  });

  it('omits requestedCli when the project has no selected CLI', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, agentCli: null }));
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const rs of starts) {
      expect(rs.requestedCli).toBeUndefined();
    }
  });

  it('forwards the snapshotted lane sync policy to run-stage-start', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, laneSyncPolicy: 'before-stage' }));
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const rs of starts) {
      expect(rs.laneSyncPolicy).toBe('before-stage');
    }
  });

  it.each([undefined, 'none'])('omits laneSyncPolicy when META has %j', async (laneSyncPolicy) => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, laneSyncPolicy }));
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const starts = stageStarts();
    expect(starts.length).toBeGreaterThan(0);
    for (const rs of starts) {
      expect(rs).not.toHaveProperty('laneSyncPolicy');
    }
  });

  it('releases the warm session (StopRuntimeSession) when the park deadline wins', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    // The gate is STILL pending when re-read after the race → the timer won.
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'pending' }));
    // ctx where the release timer wins the race: gate callbacks resolve after a
    // tick; stage callbacks keep the deferred harness.
    const base = makeCtx();
    const raceCtx = {
      ...base,
      createCallback: async (name) => {
        if (isJobCallback(name)) return base.createCallback(name);
        return [
          new Promise((resolve) => setTimeout(() => resolve({ answer: null }), 5)),
          `cb-${name}`,
        ];
      },
      promise: { race: async (_n, [, waitP]) => waitP },
    };
    deps.invokeRuntime = makeRuntime(raceCtx, (payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      raceCtx,
      deps,
    );
    expect(res.ok).toBe(true);
    expect(deps.stopSession).toHaveBeenCalledWith(
      expect.stringContaining('aidlc-intent-i1'),
      MANAGED_RUNTIME_TARGET,
    );
  });

  it('resumes IMMEDIATELY when the answer landed before the callback was bound (no release-timer stall)', async () => {
    // Field incident: the human answered ~100ms after the park, in the window
    // before bind-callback wrote the callbackId — the answer endpoint had no
    // callback to complete, and the run stalled for the FULL parkReleaseSeconds
    // until the release timer noticed the answered gate. The answered-early
    // re-read after binding must resume without touching timer or callback.
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'answered' }));
    const base = makeCtx();
    const strictCtx = {
      ...base,
      // Reaching the park race or the release wait = regression (the stall).
      wait: () => {
        throw new Error('release timer must not be armed for an already-answered gate');
      },
      promise: {
        race: () => {
          throw new Error('park race must not run for an already-answered gate');
        },
      },
      createCallback: async (name) => {
        if (isJobCallback(name)) return base.createCallback(name);
        // Gate callback: NEVER resolves — awaiting it would hang the test.
        return [new Promise(() => {}), `cb-${name}`];
      },
    };
    deps.invokeRuntime = makeRuntime(strictCtx, (payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      strictCtx,
      deps,
    );
    expect(res.ok).toBe(true);
    // The resume leg was dispatched (answer consumed) and no release happened.
    expect(invokes.filter((p) => p.resumeFrom === 'h1')).toHaveLength(1);
    expect(deps.stopSession).not.toHaveBeenCalled();
  });

  it('exits retired (no resume, no writes) when a rewind took ownership while parked', async () => {
    // Field incident: a retry/rewind relaunched under a new orchestratorRunId
    // while the old run was parked on an ANSWERED (not superseded) gate. The
    // old run woke and dispatched a resume against the freshly reset stage
    // rows (wiped CLI session → resume_no_session + a stale FAILED write).
    // The ownership check after the wake must exit retired instead.
    deps.store.getExecution
      .mockResolvedValueOnce(META) // load-meta at start
      .mockResolvedValue({ ...META, orchestratorRunId: 'run-of-the-NEW-relaunch' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'answered' }));
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res).toMatchObject({ ok: false, reason: 'retired' });
    // The retired run never dispatched the resume leg…
    expect(invokes.filter((p) => p.resumeFrom === 'h1')).toHaveLength(0);
    // …and wrote no terminal status over the new run's META.
    const statuses = deps.store.updateExecution.mock.calls.map((c) => c[0].status).filter(Boolean);
    expect(statuses).not.toContain('FAILED');
  });

  it('exits retired when cancel or rewind wins the unpark CAS', async () => {
    const cas = Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' });
    deps.store.updateExecution = vi.fn(async (input) => {
      if (input.fromStatus === 'WAITING') throw cas;
      return { orchestratorRunId: input.orchestratorRunId ?? null };
    });
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, status: 'WAITING' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'answered' }));
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });

    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );

    expect(res).toMatchObject({ ok: false, reason: 'retired', humanTaskId: 'h1' });
    expect(invokes.filter((p) => p.resumeFrom === 'h1')).toHaveLength(0);
    expect(deps.store.updateExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'RUNNING',
        fromStatus: 'WAITING',
        ifOrchestratorRunId: expect.stringMatching(/^run-/),
      }),
    );
  });

  it('skips release when parkReleaseSeconds is null', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce({ ...META, parkReleaseSeconds: null })
      .mockResolvedValue({ ...META, parkReleaseSeconds: null, pendingHumanTaskId: 'h1' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(true);
    expect(deps.stopSession).not.toHaveBeenCalled();
  });

  it('fails the execution when a stage fails (verdict via callback)', async () => {
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) =>
      n === 1
        ? { ok: true }
        : {
            ok: false,
            state: 'FAILED',
            reason: 'credential_unavailable',
            detail: 'The Space Kiro credential pinned to this run is no longer available.',
          },
    );
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('stage_failed');
    expect(deps.store.updateExecution.mock.calls.map((c) => c[0].status)).toContain('FAILED');
    const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
    expect(failCall[0].failureReason).toContain(
      'credential_unavailable: The Space Kiro credential pinned to this run is no longer available.',
    );
    expect(failCall[0].failure).toEqual({
      code: 'credential_unavailable',
      message: 'The Space Kiro credential pinned to this run is no longer available.',
    });
    expect(deps.store.failRunningStageAttempt).toHaveBeenCalledWith({
      executionId: 'i1',
      stageInstanceId: 'si-a',
      stageCallbackId: 'cb-stage-cb-a',
      runtimeError: 'credential_unavailable',
    });
  });

  it('fails the stage when the container REFUSES the dispatch (accept-time failure)', async () => {
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = withInitWs(ctx, async (payload) => {
      invokes.push(payload);
      // e.g. duplicate job / old container without run-stage-start.
      return { ok: false, reason: 'job_already_running' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('stage_failed');
    const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
    expect(failCall[0].failureReason).toContain('job_already_running');
  });

  it('fails (with reason + event) when init-ws returns ok:false instead of marching on', async () => {
    // init-ws reports a checkout failure through the init callback (the
    // background job returns its verdict, it does not throw).
    deps.invokeRuntime = withInitWs(
      ctx,
      async (payload) => {
        invokes.push(payload);
        return { ok: true, state: 'SUCCEEDED' };
      },
      { ok: false, reason: 'checkout_failed', detail: 'auth' },
    );
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('init_ws_failed');
    // Never advanced past init-ws into the stage loop.
    expect(invokes.map((p) => p.command)).toEqual(['init-ws-start']);
    // Status FAILED with a human-readable reason was persisted...
    const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
    expect(failCall).toBeTruthy();
    expect(failCall[0].failureReason).toContain('init_ws_failed');
    // ...and a failure event was emitted for the activity feed.
    const evTypes = deps.store.appendEvent.mock.calls.map((c) => c[0].type);
    expect(evTypes).toContain('v2.execution.failed');
  });

  it('records FAILED + reason when a durable step throws (no silent death)', async () => {
    // A run-stage-start transport error throws out of the dispatch step.
    deps.invokeRuntime = withInitWs(ctx, async (payload) => {
      invokes.push(payload);
      throw new Error('AgentCore 500');
    });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('orchestrator_error');
    const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
    expect(failCall[0].failureReason).toContain('AgentCore 500');
  });

  it('fails the stage (not the whole run silently) when the stage callback rejects', async () => {
    // Callback timeout / heartbeat expiry: the container died mid-stage.
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] },
    });
    const base = makeCtx();
    const dead = {
      ...base,
      createCallback: async (name) => {
        if (String(name).startsWith('stage-cb-')) {
          return [Promise.reject(new Error('callback timed out')), `cb-${name}`];
        }
        return base.createCallback(name);
      },
    };
    deps.invokeRuntime = withInitWs(dead, async (payload) => {
      invokes.push(payload);
      return { ok: true, accepted: true };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      dead,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('stage_failed');
    const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
    expect(failCall[0].failureReason).toContain('stage_callback_failed');
    expect(deps.store.failRunningStageAttempt).toHaveBeenCalledWith({
      executionId: 'i1',
      stageInstanceId: 'si-a',
      stageCallbackId: 'cb-stage-cb-a',
      runtimeError: 'stage_callback_failed',
    });
  });

  describe('asynchronous workspace initialization', () => {
    const stepNames = () => ctx.step.mock.calls.map(([name]) => name);
    const initSteps = () =>
      stepNames().filter((name) => ['init-ws', 'init-ws-probe', 'init-ws-dispatch'].includes(name));
    beforeEach(() => {
      ctx.step = vi.fn(async (_name, fn) => fn());
      ctx.createCallback = vi.fn(ctx.createCallback);
    });

    it('dispatches init-ws-start and waits on the init callback instead of holding the clone in a step', async () => {
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res.ok).toBe(true);
      expect(initSteps()).toEqual(['init-ws-probe', 'init-ws-dispatch']);
      expect(ctx.createCallback).toHaveBeenCalledWith('init-ws-cb', {
        timeout: { hours: 2 },
        heartbeatTimeout: { minutes: 15 },
      });
      // The probe is side-effect free: it carries no init inputs and no callback.
      const probe = deps.invokeRuntime.mock.calls.find(([p]) => isInitProbe(p))[0];
      expect(probe).toEqual({ command: 'init-ws-start', executionId: 'i1' });
    });

    it.each([
      [
        'AgentCore reports the 400',
        async () => {
          throw Object.assign(new Error('Received error (400) from runtime.'), {
            name: 'RuntimeClientError',
          });
        },
      ],
      ['the body names the unknown command', async () => ({ error: 'unknown command "x"' })],
    ])(
      'keeps the synchronous init-ws step on an older environment image (%s)',
      async (_label, probeAnswer) => {
        const inner = deps.invokeRuntime;
        deps.invokeRuntime = vi.fn(async (payload, ...rest) => {
          if (payload.command === 'init-ws-start') return probeAnswer();
          if (payload.command === 'init-ws') {
            invokes.push(payload);
            return { ok: true };
          }
          return inner(payload, ...rest);
        });
        const res = await __durableHandler(
          { action: 'start', intentId: 'i1', executionId: 'i1' },
          ctx,
          deps,
        );
        expect(res).toEqual({ ok: true, intentId: 'i1', stages: 2 });
        expect(initSteps()).toEqual(['init-ws-probe', 'init-ws']);
        expect(ctx.createCallback).not.toHaveBeenCalledWith('init-ws-cb', expect.anything());
        expect(invokes.map((p) => p.command)).toEqual([
          'init-ws',
          'run-stage-start',
          'run-stage-start',
        ]);
      },
    );

    it('does not mistake a probe transport failure for an older image', async () => {
      deps.invokeRuntime = vi.fn(async () => {
        throw Object.assign(new Error('Received error (503) from runtime.'), {
          name: 'RuntimeClientError',
        });
      });
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res).toMatchObject({ ok: false, reason: 'orchestrator_error' });
      expect(stepNames()).not.toContain('init-ws');
    });

    it('fails initialization when the container refuses the init job', async () => {
      deps.invokeRuntime = vi.fn(async (payload) => {
        if (isInitProbe(payload)) return INIT_PROBE_ACK;
        invokes.push(payload);
        return { ok: false, reason: 'init_job_already_running', detail: 'i1:init-ws' };
      });
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res).toMatchObject({ ok: false, reason: 'init_ws_failed' });
      const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
      expect(failCall[0].failureReason).toBe('init_ws_failed: init_job_already_running');
      expect(stageStarts()).toHaveLength(0);
    });

    // The init job may still be cloning when its callback expires: the session
    // must be stopped, inside a durable step, before the run is marked FAILED,
    // or the job keeps writing the workspace and refuses the retry's dispatch.
    it.each([
      ['heartbeat expiry (dead container)', 'Callback heartbeat timed out'],
      ['the overall callback timeout (clone still running)', 'Callback timed out'],
    ])('stops the intent session when the init callback fails on %s', async (_label, message) => {
      const base = ctx.createCallback;
      ctx.createCallback = vi.fn(async (name, options) =>
        name === 'init-ws-cb'
          ? [Promise.reject(new Error(message)), `cb-${name}`]
          : base(name, options),
      );
      const steps = [];
      let activeStep = null;
      ctx.step = async (name, fn) => {
        steps.push(name);
        activeStep = name;
        try {
          return await fn();
        } finally {
          activeStep = null;
        }
      };
      deps.stopSession = vi.fn(async () => {
        expect(activeStep).toBe('init-ws-stop');
        return { stopped: true };
      });
      deps.invokeRuntime = vi.fn(async (payload) => {
        if (isInitProbe(payload)) return INIT_PROBE_ACK;
        invokes.push(payload);
        return { ok: true, accepted: true };
      });
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res).toMatchObject({ ok: false, reason: 'init_ws_failed' });
      const failIndex = deps.store.updateExecution.mock.calls.findIndex(
        (c) => c[0].status === 'FAILED',
      );
      const failCall = deps.store.updateExecution.mock.calls[failIndex];
      expect(failCall[0].failureReason).toBe('init_ws_failed: init_ws_callback_failed');
      expect(deps.stopSession).toHaveBeenCalledTimes(1);
      expect(deps.stopSession).toHaveBeenCalledWith(
        expect.stringContaining('aidlc-intent-i1'),
        MANAGED_RUNTIME_TARGET,
      );
      // The session the init job was dispatched to is the one stopped.
      const dispatchSession = deps.invokeRuntime.mock.calls.find(
        ([payload]) => payload.command === 'init-ws-start' && payload.callbackId,
      )[1];
      expect(deps.stopSession.mock.calls[0][0]).toBe(dispatchSession);
      expect(deps.stopSession.mock.invocationCallOrder[0]).toBeLessThan(
        deps.store.updateExecution.mock.invocationCallOrder[failIndex],
      );
      expect(steps.indexOf('init-ws-stop')).toBeGreaterThan(steps.indexOf('init-ws-dispatch'));
      expect(stageStarts()).toHaveLength(0);
    });

    it('does not stop the session when the init dispatch is refused', async () => {
      deps.invokeRuntime = vi.fn(async (payload) => {
        if (isInitProbe(payload)) return INIT_PROBE_ACK;
        invokes.push(payload);
        return { ok: false, reason: 'init_job_already_running', detail: 'i1:init-ws' };
      });
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res).toMatchObject({ ok: false, reason: 'init_ws_failed' });
      expect(deps.stopSession).not.toHaveBeenCalled();
    });

    it('fails initialization on a malformed init callback body', async () => {
      deps.invokeRuntime = vi.fn(async (payload) => {
        if (isInitProbe(payload)) return INIT_PROBE_ACK;
        invokes.push(payload);
        ctx.stageCallbackResolvers.get(payload.callbackId)('not json');
        return { ok: true, accepted: true };
      });
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res).toMatchObject({ ok: false, reason: 'init_ws_failed' });
      const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
      expect(failCall[0].failureReason).toBe('init_ws_failed: init_ws_bad_callback_result');
    });

    it('replays the synchronous init-ws step for a run claimed before the mode existed', async () => {
      // A run checkpointed by the previous code memoized a claim without
      // initWsMode. Its replay must keep the `init-ws` operation at that
      // position, or the durable SDK rejects the history as non-deterministic.
      ctx.step = vi.fn(async (name, fn) => {
        const value = await fn();
        if (name !== 'mint-run-id') return value;
        const { initWsMode: _dropped, ...legacyClaim } = value;
        return legacyClaim;
      });
      const inner = deps.invokeRuntime;
      deps.invokeRuntime = vi.fn(async (payload, ...rest) => {
        if (payload.command === 'init-ws') {
          invokes.push(payload);
          return { ok: true };
        }
        return inner(payload, ...rest);
      });
      const res = await __durableHandler(
        { action: 'start', intentId: 'i1', executionId: 'i1' },
        ctx,
        deps,
      );
      expect(res.ok).toBe(true);
      expect(initSteps()).toEqual(['init-ws']);
      expect(deps.invokeRuntime.mock.calls.map(([p]) => p.command)).not.toContain('init-ws-start');
    });
  });

  it('emits workspace lifecycle events so init-ws is visible in the feed', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const evTypes = deps.store.appendEvent.mock.calls.map((c) => c[0].type);
    expect(evTypes).toContain('v2.workspace.initializing');
    expect(evTypes).toContain('v2.workspace.initialized');
    expect(evTypes).toContain('v2.execution.succeeded');
  });

  it('fans out live realtime payloads the UI routes on (workspace + execution)', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    // Every broadcast targets the intent channel and carries a UI routing action.
    for (const call of deps.broadcast.mock.calls) {
      expect(call[0]).toBe('i1'); // intentId (channel key)
      expect(call[1]).toMatchObject({ intentId: 'i1', projectId: 'p1' });
      expect(call[1].action).toMatch(/^agent\.(workspace|execution|note)$/);
    }
    const actions = deps.broadcast.mock.calls.map((c) => c[1].action);
    expect(actions).toContain('agent.workspace'); // init-ws lifecycle
    expect(actions).toContain('agent.execution'); // RUNNING + SUCCEEDED status flips
    // The RUNNING + SUCCEEDED execution transitions both went live.
    const execStatuses = deps.broadcast.mock.calls
      .filter((c) => c[1].action === 'agent.execution')
      .map((c) => c[1].status);
    expect(execStatuses).toContain('RUNNING');
    expect(execStatuses).toContain('SUCCEEDED');
  });

  it('broadcasts FAILED live so the UI flips without a manual refresh', async () => {
    deps.invokeRuntime = withInitWs(
      ctx,
      async (payload) => {
        invokes.push(payload);
        return { ok: true, accepted: true };
      },
      { ok: false, reason: 'checkout_failed' }, // init-ws fails
    );
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const failed = deps.broadcast.mock.calls.find(
      (c) => c[1].action === 'agent.execution' && c[1].status === 'FAILED',
    );
    expect(failed).toBeTruthy();
  });

  it('fails closed when the plan is invalid', async () => {
    deps.loadPlan.mockResolvedValue({ valid: false, errors: [{ code: 'x' }], plan: null });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('plan_invalid');
  });

  it('advances a 3-stage plan in order on ONE reused session id', async () => {
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'a' }, { stageId: 'b' }, { stageId: 'c' }] },
    });
    deps.invokeRuntime = makeRuntime(ctx, okScript);
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res).toEqual({ ok: true, intentId: 'i1', stages: 3 });
    // init-ws + 3 stage dispatches, in plan order.
    expect(stageStarts().map((p) => p.stageId)).toEqual(['a', 'b', 'c']);
    // The warm checkout is kept: every invoke shares the same session id.
    expect(new Set(sessions).size).toBe(1);
    expect(sessions[0]).toContain('aidlc-intent-i1');
  });

  it('re-parks across two gates on the same stage before succeeding (D3)', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META) // load-meta
      // park-loop re-reads: first park points at h1, second at h2.
      .mockResolvedValueOnce({ ...META, pendingHumanTaskId: 'h1' })
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h2' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true }; // init-ws
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      if (n === 3) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h2' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(true);
    // Both gates were bound to a durable callback, and each resumed the run.
    const boundGates = deps.store.setGateCallbackId.mock.calls.map((c) => c[0].humanTaskId);
    expect(boundGates).toEqual(['h1', 'h2']);
    const resumes = stageStarts().filter((p) => p.resumeFrom);
    expect(resumes.map((p) => p.resumeFrom)).toEqual(['h1', 'h2']);
  });

  it('replay discipline: no side effect runs outside a ctx.step (except createCallback/wait)', async () => {
    // A ctx that tracks whether we are currently inside a step. The injected
    // store/invoke fakes assert stepDepth>0 — a bare `await store.x()` or
    // `await invokeRuntime()` outside a step would re-execute on durable replay.
    let stepDepth = 0;
    const stageCallbacks = new Map();
    const strictCtx = {
      logger: { info() {}, debug() {} },
      step: async (_name, fn) => {
        stepDepth += 1;
        try {
          return await fn();
        } finally {
          stepDepth -= 1;
        }
      },
      // createCallback + wait are durable primitives, legitimately called outside
      // a step (they ARE the checkpoint), so they don't assert.
      createCallback: async (name) => {
        if (isJobCallback(name)) {
          let resolve;
          const promise = new Promise((r) => {
            resolve = r;
          });
          const callbackId = `cb-${name}`;
          stageCallbacks.set(callbackId, resolve);
          return [promise, callbackId];
        }
        return [Promise.resolve({ answer: null }), `cb-${name}`];
      },
      wait: async () => undefined,
      promise: { race: async (_n, promises) => Promise.race(promises) },
      stageCallbackResolvers: stageCallbacks,
    };
    const assertInStep = (label) => {
      if (stepDepth === 0) throw new Error(`side effect "${label}" ran OUTSIDE a ctx.step`);
    };
    deps.store = {
      getExecution: vi.fn(async () => {
        assertInStep('getExecution');
        return META;
      }),
      updateExecution: vi.fn(async () => {
        assertInStep('updateExecution');
        return {};
      }),
      setGateCallbackId: vi.fn(async () => {
        assertInStep('setGateCallbackId');
        return {};
      }),
      getHumanTask: vi.fn(async () => {
        assertInStep('getHumanTask');
        return { status: 'answered' };
      }),
    };
    deps.loadPlan = vi.fn(async () => {
      assertInStep('loadPlan');
      return { valid: true, plan: { stages: [{ stageId: 'a' }] } };
    });
    deps.invokeRuntime = vi.fn(async (payload) => {
      assertInStep(`invokeRuntime:${payload.command}`);
      if (isInitProbe(payload)) return INIT_PROBE_ACK;
      if (payload.command === 'init-ws-start') {
        stageCallbacks.get(payload.callbackId)(JSON.stringify({ ok: true }));
        return { ok: true, accepted: true };
      }
      // Deliver the verdict via the stage callback like the harness does.
      const resolve = stageCallbacks.get(payload.stageCallbackId);
      resolve({ ok: true, state: 'SUCCEEDED' });
      return { ok: true, accepted: true };
    });
    deps.stopSession = vi.fn(async () => {
      assertInStep('stopSession');
      return { stopped: true };
    });
    deps.broadcast = vi.fn(async () => {
      assertInStep('broadcast');
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      strictCtx,
      deps,
    );
    expect(res.ok).toBe(true); // completed without any assertInStep throw
  });
});

// ── Steering (docs/v2-steering.md) ──

describe('rewind relaunch (startAtStageId)', () => {
  it('slices the stage loop to start at the rewound stage when upstream is SUCCEEDED', async () => {
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: {
        stages: [
          { stageId: 'a', stageInstanceId: 'si-a' },
          { stageId: 'b', stageInstanceId: 'si-b' },
          { stageId: 'c', stageInstanceId: 'si-c' },
        ],
      },
    });
    deps.store.getStage = vi.fn(async () => ({ state: 'SUCCEEDED' }));
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1', startAtStageId: 'b' },
      ctx,
      deps,
    );
    expect(res).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    // init-ws still runs (idempotent workspace heal); the loop starts at 'b'.
    expect(invokes.map((p) => p.command)).toEqual([
      'init-ws-start',
      'run-stage-start',
      'run-stage-start',
    ]);
    expect(stageStarts().map((p) => p.stageId)).toEqual(['b', 'c']);
    // Only the upstream stage 'a' was verified.
    expect(deps.store.getStage).toHaveBeenCalledTimes(1);
    expect(deps.store.getStage).toHaveBeenCalledWith('i1', 'si-a');
  });

  it('fails rewind_stage_not_found for a stage outside the plan', async () => {
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1', startAtStageId: 'nope' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('rewind_stage_not_found');
  });

  it('fails rewind_upstream_incomplete when a stage before the rewind point never succeeded', async () => {
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: {
        stages: [
          { stageId: 'a', stageInstanceId: 'si-a' },
          { stageId: 'b', stageInstanceId: 'si-b' },
        ],
      },
    });
    deps.store.getStage = vi.fn(async () => null); // 'a' never ran
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1', startAtStageId: 'b' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('rewind_upstream_incomplete');
    expect(stageStarts()).toHaveLength(0);
  });
});

describe('retired-run ownership', () => {
  it('exits quietly (no META write) when the parked gate was superseded by cancel/rewind', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META) // load-meta
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    // After the callback resolves (cancel sentinel), the gate reads superseded.
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'superseded' }));
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true }; // init-ws
      return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res).toMatchObject({ ok: false, reason: 'retired', humanTaskId: 'h1' });
    // No resume was issued and NO terminal status was written — the cancel/
    // rewind path owns META from here.
    expect(invokes.filter((p) => p.resumeFrom)).toHaveLength(0);
    const statuses = deps.store.updateExecution.mock.calls.map((c) => c[0].status);
    expect(statuses).not.toContain('SUCCEEDED');
    expect(statuses).not.toContain('FAILED');
    expect(statuses).not.toContain('CANCELLED');
  });

  it('returns retired when a gate is superseded after callback bind and delivery never resolves', async () => {
    const meta = { ...META, parkReleaseSeconds: null };
    deps.store.getExecution.mockResolvedValue(meta);
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] },
    });
    let superseded = false;
    deps.store.setGateCallbackId = vi.fn(async () => {
      superseded = true;
      return {};
    });
    deps.store.getHumanTask = vi.fn(async () => (superseded ? { status: 'superseded' } : null));

    const unresolvedGateCtx = makeCtx();
    const createStageCallback = unresolvedGateCtx.createCallback;
    unresolvedGateCtx.createCallback = async (name) =>
      String(name).startsWith('await-')
        ? [new Promise(() => {}), `cb-${name}`]
        : createStageCallback(name);
    deps.invokeRuntime = makeRuntime(unresolvedGateCtx, (payload, n) => {
      if (n === 1) return { ok: true }; // init-ws
      return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
    });

    const result = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      unresolvedGateCtx,
      deps,
    );

    expect(result).toMatchObject({ ok: false, reason: 'retired', humanTaskId: 'h1' });
    expect(deps.store.setGateCallbackId).toHaveBeenCalledWith(
      expect.objectContaining({ executionId: 'i1', humanTaskId: 'h1' }),
    );
    expect(stageStarts()).toHaveLength(1);
    expect(stageStarts().some((start) => start.resumeFrom)).toBe(false);
  });

  it('claims the run with an ownership token and CASes terminal writes on it', async () => {
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const calls = deps.store.updateExecution.mock.calls.map((c) => c[0]);
    const claim = calls.find((c) => c.orchestratorRunId);
    expect(claim).toBeTruthy();
    const finish = calls.find((c) => c.status === 'SUCCEEDED');
    expect(finish.ifOrchestratorRunId).toBe(claim.orchestratorRunId);
  });

  it('a terminal write losing the ownership CAS returns retired without an event', async () => {
    const cas = Object.assign(new Error('cas'), { name: 'ConditionalCheckFailedException' });
    deps.store.updateExecution = vi.fn(async (input) => {
      if (input.ifOrchestratorRunId) throw cas; // a relaunch re-stamped the token
      return { orchestratorRunId: input.orchestratorRunId ?? null };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res).toMatchObject({ ok: false, reason: 'retired' });
    const evTypes = deps.store.appendEvent.mock.calls.map((c) => c[0].type);
    expect(evTypes).not.toContain('v2.execution.succeeded');
  });
});

describe('unused intent branch cleanup', () => {
  // The store's lease claim, over whatever getExecution returns: the same
  // run must own the execution, in the same space, in one of `statuses`.
  beforeEach(() => {
    deps.store.claimBranchCleanup = vi.fn(async ({ runId, projectId, statuses }) => {
      const current = await deps.store.getExecution('i1', { consistentRead: true });
      return current &&
        current.orchestratorRunId === runId &&
        current.projectId === projectId &&
        statuses.includes(current.status)
        ? { ...current, branchCleanupLeaseUntil: new Date(Date.now() + 600_000).toISOString() }
        : null;
    });
    deps.store.releaseBranchCleanup = vi.fn(async () => true);
  });
  // META as the store holds it: the claim's token and terminal status land
  // here, so the cleanup step's consistent re-read sees this run's outcome.
  const trackMeta = () => {
    const state = { ...META };
    deps.store.getExecution = vi.fn(async () => ({ ...state }));
    deps.store.updateExecution = vi.fn(async (input) => {
      if (input.orchestratorRunId) state.orchestratorRunId = input.orchestratorRunId;
      if (input.status) state.status = input.status;
      return { orchestratorRunId: state.orchestratorRunId };
    });
    return state;
  };
  const stepNames = () => {
    const names = [];
    const step = ctx.step;
    ctx.step = (name, fn, options) => {
      names.push(name);
      return step(name, fn, options);
    };
    return names;
  };
  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
  it('takes no cleanup step without a cleanup dependency (histories before it)', async () => {
    trackMeta();
    const names = stepNames();
    expect((await start()).ok).toBe(true);
    expect(names.filter((n) => n.startsWith('branch-cleanup'))).toEqual([]);
  });
  it('cleans up after a successful run and notes it on the timeline', async () => {
    const state = trackMeta();
    deps.deleteUnusedBranches = vi.fn(async () => [
      { repoId: 'owner/repo', deleted: ['aidlc/i1'], kept: [] },
    ]);
    const names = stepNames();
    expect((await start()).ok).toBe(true);
    expect(names.at(-1)).toBe('branch-cleanup-succeeded');
    expect(deps.deleteUnusedBranches).toHaveBeenCalledOnce();
    expect(deps.deleteUnusedBranches.mock.calls[0][0]).toMatchObject({
      executionId: 'i1',
      branch: 'aidlc/i1',
      repos: ['owner/repo'],
      status: 'SUCCEEDED',
      orchestratorRunId: state.orchestratorRunId,
    });
    expect(deps.store.appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'v2.branches.cleaned',
        summary: 'Deleted the unused intent branch from 1 unchanged repository: owner/repo',
      }),
    );
  });
  it('cleans up after a failed run', async () => {
    trackMeta();
    deps.deleteUnusedBranches = vi.fn(async () => []);
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = withInitWs(ctx, async () => {
      throw new Error('AgentCore 500');
    });
    const names = stepNames();
    expect((await start()).reason).toBe('orchestrator_error');
    expect(names.at(-1)).toBe('branch-cleanup-orchestrator_error');
    expect(deps.deleteUnusedBranches).toHaveBeenCalledOnce();
    expect(deps.deleteUnusedBranches.mock.calls[0][0].status).toBe('FAILED');
  });
  it('leaves the branches to a relaunch that took ownership', async () => {
    const state = trackMeta();
    deps.deleteUnusedBranches = vi.fn(async () => []);
    const update = deps.store.updateExecution;
    deps.store.updateExecution = vi.fn(async (input) => {
      const out = await update(input);
      if (input.status === 'SUCCEEDED') state.orchestratorRunId = 'run-relaunch';
      return out;
    });
    expect((await start()).ok).toBe(true);
    expect(deps.deleteUnusedBranches).not.toHaveBeenCalled();
  });
  it('cleans up a run the intents API cancelled, in its own invocation', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      status: 'CANCELLED',
      orchestratorRunId: 'run-1',
    }));
    deps.deleteUnusedBranches = vi.fn(async () => [
      { repoId: 'owner/repo', deleted: ['aidlc/i1'], kept: [] },
    ]);
    const names = stepNames();
    const res = await __durableHandler(
      {
        action: 'cleanup-branches',
        projectId: 'p1',
        intentId: 'i1',
        executionId: 'i1',
        runId: 'run-1',
      },
      ctx,
      deps,
    );
    expect(res).toEqual({ ok: true, repositories: 1 });
    expect(names).toEqual(['branches-clean']);
    expect(deps.store.claimBranchCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-1', statuses: ['CANCELLED', 'FAILED'] }),
    );
    expect(deps.store.releaseBranchCleanup).toHaveBeenCalledOnce();
    expect(deps.deleteUnusedBranches.mock.calls[0][0]).toMatchObject({
      executionId: 'i1',
      status: 'CANCELLED',
    });
    expect(deps.store.appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'v2.branches.cleaned' }),
    );
  });
  it.each([
    ['a relaunch owns the execution', { status: 'CANCELLED', orchestratorRunId: 'run-2' }],
    ['the run is active again', { status: 'RUNNING', orchestratorRunId: 'run-1' }],
    ['another space asked', { status: 'CANCELLED', orchestratorRunId: 'run-1', projectId: 'p2' }],
  ])('cleans nothing up when %s', async (_label, patch) => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, ...patch }));
    deps.deleteUnusedBranches = vi.fn(async () => []);
    const res = await __durableHandler(
      {
        action: 'cleanup-branches',
        projectId: 'p1',
        intentId: 'i1',
        executionId: 'i1',
        runId: 'run-1',
      },
      ctx,
      deps,
    );
    expect(res).toEqual({ ok: true, skipped: true });
    expect(deps.deleteUnusedBranches).not.toHaveBeenCalled();
  });
  it('ignores a cleanup request without a cleanup dependency', async () => {
    const res = await __durableHandler(
      {
        action: 'cleanup-branches',
        projectId: 'p1',
        intentId: 'i1',
        executionId: 'i1',
        runId: 'run-1',
      },
      ctx,
      deps,
    );
    expect(res).toEqual({ ok: false, reason: 'unavailable' });
  });
  it('never fails the run when the cleanup fails', async () => {
    trackMeta();
    deps.deleteUnusedBranches = vi.fn(async () => {
      throw new Error('provider down');
    });
    expect(await start()).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    expect(deps.deleteUnusedBranches).toHaveBeenCalledOnce();
  });

  // The request the source-control service receives, built by the sender the
  // deployed orchestrator uses, from the record the claim returned.
  describe('the naming rule sent with the cleanup request', () => {
    const sender = () => {
      const operation = vi.fn(async () => ({ deleted: [], kept: [] }));
      deps.deleteUnusedBranches = (meta, { until } = {}) =>
        deleteUnusedIntentBranches({ meta, operation, until });
      return operation;
    };
    const cleanupRequest = () =>
      __durableHandler(
        {
          action: 'cleanup-branches',
          projectId: 'p1',
          intentId: 'i1',
          executionId: 'i1',
          runId: 'run-1',
        },
        ctx,
        deps,
      );
    const RULE_2 = { branch: 'feat/aidlc-add-login', branchNaming: 2 };

    it('at the end of a run: the rule of an execution that has one', async () => {
      Object.assign(trackMeta(), RULE_2);
      const operation = sender();
      expect((await start()).ok).toBe(true);
      expect(operation).toHaveBeenCalledOnce();
      expect(operation.mock.calls[0][0]).toMatchObject({
        projectId: 'p1',
        repo: 'owner/repo',
        operation: 'delete-unused-branches',
      });
      expect(operation.mock.calls[0][0].args).toEqual({
        branch: 'feat/aidlc-add-login',
        baseBranch: 'main',
        deadline: expect.any(Number),
        branchNaming: 2,
      });
    });

    it('at the end of a run: no rule for an execution from before it', async () => {
      trackMeta();
      const operation = sender();
      expect((await start()).ok).toBe(true);
      expect(operation.mock.calls[0][0].args).toEqual({
        branch: 'aidlc/i1',
        baseBranch: 'main',
        deadline: expect.any(Number),
      });
    });

    it('for a cancelled run: the rule of an execution that has one', async () => {
      deps.store.getExecution = vi.fn(async () => ({
        ...META,
        ...RULE_2,
        status: 'CANCELLED',
        orchestratorRunId: 'run-1',
      }));
      const operation = sender();
      expect(await cleanupRequest()).toEqual({ ok: true, repositories: 1 });
      expect(operation.mock.calls[0][0].args).toEqual({
        branch: 'feat/aidlc-add-login',
        baseBranch: 'main',
        deadline: expect.any(Number),
        branchNaming: 2,
      });
    });

    it('for a cancelled run: no rule for an execution from before it', async () => {
      deps.store.getExecution = vi.fn(async () => ({
        ...META,
        status: 'CANCELLED',
        orchestratorRunId: 'run-1',
      }));
      const operation = sender();
      expect(await cleanupRequest()).toEqual({ ok: true, repositories: 1 });
      expect(operation.mock.calls[0][0].args).toEqual({
        branch: 'aidlc/i1',
        baseBranch: 'main',
        deadline: expect.any(Number),
      });
    });

    it('sends no request for a run that ended before its branch was named', async () => {
      deps.store.getExecution = vi.fn(async () => ({
        ...META,
        branch: null,
        status: 'FAILED',
        orchestratorRunId: 'run-1',
      }));
      const operation = sender();
      expect((await cleanupRequest()).ok).toBe(true);
      expect(operation).not.toHaveBeenCalled();
    });
  });
});
// ── WP3: unit DAG promotion (docs/v2-parallel.md) ──

describe('unit DAG promotion after the producing stage succeeds', () => {
  const PLAN_WITH_DAG_PRODUCER = {
    valid: true,
    plan: {
      stages: [
        {
          stageId: 'units-generation',
          stageInstanceId: 'si-units',
          outputArtifacts: [
            { artifact: 'unit-of-work', terminal: false },
            { artifact: 'unit-of-work-dependency', terminal: false },
          ],
        },
        {
          stageId: 'delivery-planning',
          stageInstanceId: 'si-dp',
          outputArtifacts: [{ artifact: 'bolt-plan', terminal: false }],
        },
      ],
    },
  };

  it('dispatches promote-units exactly once, after the producing stage, before the next stage', async () => {
    deps.loadPlan.mockResolvedValue(PLAN_WITH_DAG_PRODUCER);
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units')
        return { ok: true, unitCount: 3, batchCount: 2, walkingSkeleton: 'auth' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(true);
    const commands = invokes.map((p) => p.command);
    expect(commands).toEqual([
      'init-ws-start',
      'run-stage-start', // units-generation
      'derive-artifacts', // projection before downstream consumers run
      'promote-units', // right after the producer succeeded
      'run-stage-start', // delivery-planning
      'derive-artifacts',
    ]);
    const derive = invokes.find((p) => p.command === 'derive-artifacts');
    expect(derive).toMatchObject({
      projectId: 'p1',
      intentId: 'i1',
      executionId: 'i1',
      stageInstanceId: 'si-units',
      artifactTypes: ['unit-of-work', 'unit-of-work-dependency'],
      // Enrichment defaults off when META carries no Admin snapshot; the CLI
      // selection rides along so an 'llm' derive can spawn the one-shot call.
      enrichment: 'off',
      requestedCli: 'kiro',
      cliModels: { claude: 'us.anthropic.claude-opus-4-8' },
    });
    const promote = invokes.find((p) => p.command === 'promote-units');
    expect(promote).toMatchObject({
      projectId: 'p1',
      intentId: 'i1',
      executionId: 'i1',
      stageInstanceId: 'si-units',
    });
    // The plan-ready event landed for the activity feed.
    const evTypes = deps.store.appendEvent.mock.calls.map((c) => c[0].type);
    expect(evTypes).toContain('v2.units.plan_ready');
  });

  it('never dispatches promote-units when no stage produces the DAG artifact', async () => {
    // Default plan (stages a, b — no outputArtifacts).
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    expect(invokes.map((p) => p.command)).not.toContain('promote-units');
  });

  it('forwards the META enrichment snapshot to derive-artifacts (Admin toggle, no redeploy)', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, deriveEnrichment: 'llm' }));
    deps.loadPlan.mockResolvedValue(PLAN_WITH_DAG_PRODUCER);
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 1, batchCount: 1 };
      return { ok: true, state: 'SUCCEEDED' };
    });
    await __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
    const derives = invokes.filter((p) => p.command === 'derive-artifacts');
    expect(derives.length).toBeGreaterThan(0);
    for (const d of derives) expect(d.enrichment).toBe('llm');
  });

  it('fails the run (units_promotion_failed) when promotion is refused', async () => {
    deps.loadPlan.mockResolvedValue(PLAN_WITH_DAG_PRODUCER);
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units')
        return { ok: false, reason: 'dag_malformed', detail: 'duplicate: auth' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res).toMatchObject({ ok: false, reason: 'units_promotion_failed' });
    // The run stopped before the next stage.
    expect(invokes.filter((p) => p.command === 'run-stage-start')).toHaveLength(1);
    const failCall = deps.store.updateExecution.mock.calls.find((c) => c[0].status === 'FAILED');
    expect(failCall[0].failureReason).toContain('dag_malformed');
    expect(failCall[0].failureReason).toContain('duplicate: auth');
  });

  it('promotion runs after the park loop drains (gate answered first)', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.loadPlan.mockResolvedValue({
      valid: true,
      plan: { stages: [PLAN_WITH_DAG_PRODUCER.plan.stages[0]] },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units')
        return { ok: true, unitCount: 1, batchCount: 1, walkingSkeleton: 'auth' };
      // First stage leg parks (approval question), resume leg succeeds.
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1' },
      ctx,
      deps,
    );
    expect(res.ok).toBe(true);
    const commands = invokes.map((p) => p.command);
    // fresh leg → resume leg → THEN projection and promotion.
    expect(commands).toEqual([
      'init-ws-start',
      'run-stage-start',
      'run-stage-start',
      'derive-artifacts',
      'promote-units',
    ]);
  });
});

// ── WP4: plan fan-out — sequential unit lanes (docs/v2-parallel.md) ──────────

import { stageInstanceId as planStageInstanceId } from '../../shared/v2-execution-plan.js';

const SECTION_PLAN = () => ({
  valid: true,
  plan: {
    namespace: 'aidlc-v2@1',
    stages: [
      {
        stageId: 'units-gen',
        stageInstanceId: 'si-units-gen',
        parallelSection: null,
        outputArtifacts: [{ artifact: 'unit-of-work-dependency' }],
      },
      {
        stageId: 'fd',
        stageInstanceId: 'si-fd',
        parallelSection: 1,
        execution: 'CONDITIONAL',
        phase: 'construction',
        outputArtifacts: [],
      },
      {
        stageId: 'cg',
        stageInstanceId: 'si-cg',
        parallelSection: 1,
        execution: 'ALWAYS',
        phase: 'construction',
        outputArtifacts: [],
      },
      { stageId: 'bt', stageInstanceId: 'si-bt', parallelSection: null, outputArtifacts: [] },
    ],
  },
});

const UNIT_PLAN = (over = {}) => ({
  units: [
    { slug: 'auth', dependsOn: [] },
    { slug: 'billing', dependsOn: ['auth'] },
  ],
  batches: [['auth'], ['billing']],
  skipMatrix: {},
  ...over,
});

const sectionScript = (payload) => {
  if (payload.command === 'init-ws-start') return { ok: true };
  if (payload.command === 'promote-units')
    return { ok: true, unitCount: 2, batchCount: 2, walkingSkeleton: 'auth' };
  return { ok: true, state: 'SUCCEEDED' };
};

describe('WP5 — parallel sections: lanes, skeleton, ladder, halt-and-ask', () => {
  let unitStates;
  let stagePuts;
  beforeEach(() => {
    unitStates = [];
    stagePuts = [];
    deps.loadPlan = vi.fn(async () => SECTION_PLAN());
    deps.store.getUnitPlan = vi.fn(async () => UNIT_PLAN());
    deps.store.listUnits = vi.fn(async () => []);
    deps.store.getUnit = vi.fn(async () => null);
    deps.store.updateUnitState = vi.fn(async (args) => {
      unitStates.push(args);
      return { slug: args.slug, state: args.state };
    });
    deps.store.putStage = vi.fn(async (args) => {
      stagePuts.push(args);
      return args;
    });
    deps.store.getStage = vi.fn(async () => null);
    deps.invokeRuntime = makeRuntime(ctx, sectionScript);
  });

  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

  it('issues each dispatch the grant its registry scope declares', async () => {
    deps.engineData = true;
    deps.issueGatewayGrant = vi.fn(async (scope) => `gw:${scope.mode}`);
    const res = await start();
    expect(res.ok).toBe(true);
    const grants = Object.fromEntries(invokes.map((p) => [p.command, p.gatewayGrant ?? null]));
    expect(grants).toEqual({
      'init-ws-start': 'gw:execution',
      'run-stage-start': 'gw:stage',
      'derive-artifacts': 'gw:execution',
      'promote-units': 'gw:execution',
      'init-lane': 'gw:execution',
      'merge-lane': 'gw:execution',
    });
    expect(checkpointInvokes.every((p) => p.gatewayGrant === 'gw:execution')).toBe(true);
    for (const [scope] of deps.issueGatewayGrant.mock.calls) {
      expect(scope).toMatchObject({ projectId: 'p1', intentId: 'i1', executionId: 'i1' });
    }
  });

  it('retires every lane grant by jti — lane stages at settle, lane git after each command', async () => {
    deps.engineData = true;
    deps.issueGatewayGrant = vi.fn(
      async (scope, options) => `gw:${scope.mode}:${options?.randomId?.() ?? 'unpinned'}`,
    );
    deps.retireGatewayGrant = vi.fn(async () => ({ retired: true }));
    deps.store.addPendingGrantRetirements = vi.fn(async () => []);
    deps.store.failStageAttemptForGrantRetirement = vi.fn(async () => null);
    const res = await start();
    expect(res.ok).toBe(true);
    const signed = [...invokes, ...checkpointInvokes].map((p) => p.gatewayGrant.split(':')[2]);
    expect(signed).not.toContain('unpinned');
    const retired = deps.retireGatewayGrant.mock.calls.map(([r]) => r.grantId);
    expect(new Set(retired)).toEqual(new Set(signed));
    expect(retired).toHaveLength(new Set(signed).size);
    for (const command of ['init-lane', 'merge-lane']) {
      for (const payload of invokes.filter((p) => p.command === command)) {
        expect(retired).toContain(payload.gatewayGrant.split(':')[2]);
      }
    }
    expect(deps.store.addPendingGrantRetirements).not.toHaveBeenCalled();
  });

  it('runs the full section lifecycle: skeleton lane solo, then remaining lanes, each with init-lane → stages → merge-lane', async () => {
    const res = await start();
    expect(res.ok).toBe(true);
    // auth is the skeleton (first slug of the first wave): its whole lane
    // (init → fd → cg → merge) completes before billing's lane opens; bt runs
    // after fan-in.
    expect(invokes.map((p) => `${p.command}:${p.stageId ?? p.unitSlug ?? '-'}`)).toEqual([
      'init-ws-start:-',
      'run-stage-start:units-gen',
      'derive-artifacts:-',
      'promote-units:-',
      'init-lane:auth',
      'run-stage-start:fd',
      'run-stage-start:cg',
      'merge-lane:auth',
      'init-lane:billing',
      'run-stage-start:fd',
      'run-stage-start:cg',
      'merge-lane:billing',
      'run-stage-start:bt',
    ]);
    // Lane dispatches run in the LANE's own session; merge-lane in the intent
    // session (A2 rule 3 / A3 merge-back).
    const bySession = invokes.map((p, i) => `${p.command}:${p.unitSlug ?? '-'}:${sessions[i]}`);
    expect(bySession).toContain(`init-lane:auth:${'aidlc-intent-i1-s1-auth'.padEnd(33, '0')}`);
    expect(bySession).toContain(
      `run-stage-start:billing:${'aidlc-intent-i1-s1-billing'.padEnd(33, '0')}`,
    );
    const mergeIdx = invokes.findIndex((p) => p.command === 'merge-lane');
    expect(sessions[mergeIdx]).toBe('aidlc-intent-i1'.padEnd(33, '0'));
    // Lane clone inputs point at the unit branch, based on the intent branch.
    const laneStart = stageStarts().find((p) => p.stageId === 'fd' && p.unitSlug === 'auth');
    expect(laneStart.branch).toBe('aidlc/i1--s1-unit-auth');
    expect(laneStart.baseBranch).toBe('aidlc/i1');
    const init = invokes.find((p) => p.command === 'init-lane');
    expect(init).toMatchObject({
      unitSlug: 'auth',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/i1',
      sectionIndex: 1,
    });
    // The lane sessions were released after their merges.
    const stopped = deps.stopSession.mock.calls.map((c) => c[0]);
    expect(stopped).toContain('aidlc-intent-i1-s1-auth'.padEnd(33, '0'));
    expect(stopped).toContain('aidlc-intent-i1-s1-billing'.padEnd(33, '0'));
    // Non-lane dispatches carry unitSlug null explicitly (uniform contract).
    expect(stageStarts().find((p) => p.stageId === 'bt').unitSlug).toBeNull();
    // Initial + units-gen + approved skeleton + approved billing batch +
    // completed section + bt. Approval checkpoints are captured before the
    // next construction increment starts.
    expect(checkpointInvokes).toHaveLength(6);
  });

  describe('the unit branches of an execution with the naming rule on its record', () => {
    const NAMED = { ...META, branch: 'feat/aidlc-add-login', branchNaming: 2 };
    const laneBranches = () =>
      Object.fromEntries(
        invokes
          .filter((payload) => payload.command === 'init-lane')
          .map((payload) => [payload.unitSlug, payload.unitBranch]),
      );

    it('are named by that rule, in the lane, its stages and its record', async () => {
      deps.store.getExecution = vi.fn(async () => ({ ...NAMED }));
      expect((await start()).ok).toBe(true);
      expect(laneBranches()).toEqual({
        auth: 'feat/aidlc-add-login-s1-unit-auth',
        billing: 'feat/aidlc-add-login-s1-unit-billing',
      });
      const init = invokes.find((payload) => payload.command === 'init-lane');
      expect(init).toMatchObject({ intentBranch: 'feat/aidlc-add-login', sectionIndex: 1 });
      const laneStart = stageStarts().find((p) => p.stageId === 'fd' && p.unitSlug === 'auth');
      expect(laneStart.branch).toBe('feat/aidlc-add-login-s1-unit-auth');
      expect(laneStart.baseBranch).toBe('feat/aidlc-add-login');
      expect(unitStates[0].fields.branch).toBe('feat/aidlc-add-login-s1-unit-auth');
      for (const branch of Object.values(laneBranches())) {
        expect(branch).not.toContain('--');
        expect(isUnitBranchOf(NAMED, branch)).toBe(true);
      }
    });

    it('keep the rule in a later run, which has no step that names a branch', async () => {
      deps.store.getExecution = vi.fn(async () => ({ ...NAMED, status: 'RUNNING' }));
      deps.classifyBranchType = vi.fn();
      expect((await start()).ok).toBe(true);
      expect(deps.classifyBranchType).not.toHaveBeenCalled();
      expect(laneBranches()).toEqual({
        auth: 'feat/aidlc-add-login-s1-unit-auth',
        billing: 'feat/aidlc-add-login-s1-unit-billing',
      });
    });

    it('tell apart two units of a section whose names give the same slug', async () => {
      deps.store.getExecution = vi.fn(async () => ({ ...NAMED }));
      deps.store.getUnitPlan = vi.fn(async () =>
        UNIT_PLAN({
          units: [
            { slug: 'auth-api', dependsOn: [] },
            { slug: 'Auth_API', dependsOn: ['auth-api'] },
          ],
          batches: [['auth-api'], ['Auth_API']],
        }),
      );
      expect((await start()).ok).toBe(true);
      const branches = laneBranches();
      expect(branches['auth-api']).toBe('feat/aidlc-add-login-s1-unit-auth-api');
      expect(branches.Auth_API).toMatch(/^feat\/aidlc-add-login-s1-unit-auth-api-[0-9a-f]{6}$/);
      expect(new Set(Object.values(branches)).size).toBe(2);
    });

    it('give each lane a branch of its own when a hashed slug equals the name of another unit', async () => {
      deps.store.getExecution = vi.fn(async () => ({ ...NAMED }));
      deps.store.getUnitPlan = vi.fn(async () =>
        UNIT_PLAN({
          units: [
            { slug: 'api-c8e599', dependsOn: [] },
            { slug: 'api', dependsOn: ['api-c8e599'] },
            { slug: 'API', dependsOn: ['api-c8e599'] },
          ],
          batches: [['api-c8e599'], ['api', 'API']],
        }),
      );
      expect((await start()).ok).toBe(true);
      const branches = laneBranches();
      expect(branches['api-c8e599']).toBe('feat/aidlc-add-login-s1-unit-api-c8e599');
      expect(branches.api).toBe('feat/aidlc-add-login-s1-unit-api');
      expect(branches.API).toMatch(/^feat\/aidlc-add-login-s1-unit-api-[0-9a-f]{6}$/);
      expect(new Set(Object.values(branches)).size).toBe(3);
      // Every stage of a lane clones the branch of that lane.
      for (const laneStage of stageStarts().filter((p) => p.unitSlug)) {
        expect(laneStage.branch).toBe(branches[laneStage.unitSlug]);
      }
    });

    it('stay as they were for an execution from before the rule', async () => {
      expect((await start()).ok).toBe(true);
      expect(laneBranches()).toEqual({
        auth: 'aidlc/i1--s1-unit-auth',
        billing: 'aidlc/i1--s1-unit-billing',
      });
    });

    it('are not guessed for a naming rule this version does not know: no lane starts', async () => {
      deps.store.getExecution = vi.fn(async () => ({ ...NAMED, branchNaming: 3 }));
      const res = await start();
      expect(res.ok).toBe(false);
      expect(invokes.some((payload) => payload.command === 'init-lane')).toBe(false);
    });
  });

  it('resumes after repair from persisted merged units without replaying the skeleton or its gate', async () => {
    deps.store.getUnitPlan = vi.fn(async () => UNIT_PLAN({ autonomyMode: 'autonomous' }));
    deps.store.listUnits = vi.fn(async () => [
      { sectionIndex: 1, slug: 'auth', state: 'MERGED' },
      { sectionIndex: 1, slug: 'billing', state: 'PENDING' },
    ]);

    const res = await start();

    expect(res.ok).toBe(true);
    expect(
      invokes.some((payload) => payload.command === 'init-lane' && payload.unitSlug === 'auth'),
    ).toBe(false);
    expect(
      invokes.some((payload) => payload.command === 'init-lane' && payload.unitSlug === 'billing'),
    ).toBe(true);
    const openedGateIds = deps.store.createHumanTask.mock.calls.map(([gate]) => gate.humanTaskId);
    expect(openedGateIds.some((id) => id.startsWith('eg-skeleton-s1'))).toBe(false);
  });

  it('tracks lane states RUNNING → MERGING → MERGED per unit with lifecycle events + agent.unit broadcasts', async () => {
    await start();
    expect(unitStates.map((u) => `${u.slug}:${u.state}`)).toEqual([
      'auth:RUNNING',
      'auth:MERGING',
      'auth:MERGED',
      'billing:RUNNING',
      'billing:MERGING',
      'billing:MERGED',
    ]);
    // Lane start stamps the UNIT branch + LANE session; merge stamps mergedAt.
    expect(unitStates[0]).toMatchObject({
      fromStates: ['PENDING', 'READY'],
      fields: {
        branch: 'aidlc/i1--s1-unit-auth',
        sessionId: 'aidlc-intent-i1-s1-auth'.padEnd(33, '0'),
        startedAt: true,
      },
    });
    expect(unitStates[2].fields).toMatchObject({ mergedAt: true });
    // Durable events carry the lane.
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    const unitEvents = eventCalls.filter((e) => e.type?.startsWith('v2.unit.'));
    expect(unitEvents.map((e) => `${e.type}:${e.unitSlug}`)).toEqual([
      'v2.unit.started:auth',
      'v2.unit.merged:auth',
      'v2.unit.started:billing',
      'v2.unit.merged:billing',
    ]);
    // Section lifecycle is auditable: fan-out approval, skeleton approval,
    // autonomy decision (default GATED on an unparseable answer), batch
    // approval, fan-in.
    const types = eventCalls.map((e) => e.type);
    for (const t of [
      'v2.units.fanout_approved',
      'v2.units.skeleton_approved',
      'v2.units.autonomy_set',
      'v2.units.batch_approved',
      'v2.units.fan_in',
    ]) {
      expect(types).toContain(t);
    }
    // Live broadcasts route on their own action with lane attribution.
    const unitBroadcasts = deps.broadcast.mock.calls
      .map((c) => c[1])
      .filter((p) => p.action === 'agent.unit');
    expect(unitBroadcasts.map((p) => `${p.state}:${p.unitSlug}`)).toEqual([
      'RUNNING:auth',
      'MERGED:auth',
      'RUNNING:billing',
      'MERGED:billing',
    ]);
  });

  it('honors the frozen skip matrix for CONDITIONAL stages only (SKIPPED row, no dispatch)', async () => {
    deps.store.getUnitPlan = vi.fn(async () =>
      UNIT_PLAN({ skipMatrix: { billing: ['fd'], auth: ['cg'] } }),
    );
    const res = await start();
    expect(res.ok).toBe(true);
    const lanes = stageStarts().map((p) => `${p.stageId}:${p.unitSlug ?? '-'}`);
    // billing's fd skipped (CONDITIONAL); auth's cg NOT skipped (ALWAYS is not skippable).
    expect(lanes).toEqual(['units-gen:-', 'fd:auth', 'cg:auth', 'cg:billing', 'bt:-']);
    // The skipped instance exists as an auditable SKIPPED row under its
    // per-unit instance id.
    expect(stagePuts).toEqual([
      {
        executionId: 'i1',
        stageInstanceId: planStageInstanceId('aidlc-v2@1', 'fd', 'billing', 1),
        stageId: 'fd',
        unitSlug: 'billing',
        sectionIndex: 1,
        phase: 'construction',
        state: 'SKIPPED',
      },
    ]);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.stage.skipped' && e.unitSlug === 'billing')).toBe(
      true,
    );
  });

  it('a lane failure halts-and-asks; an unanswered/abort decision fails the run with work preserved', async () => {
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units')
        return { ok: true, unitCount: 2, batchCount: 2, walkingSkeleton: 'auth' };
      if (payload.stageId === 'cg' && payload.unitSlug === 'auth')
        return { ok: false, state: 'FAILED', reason: 'sensor_blocked' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    // Gates auto-answer with NO parseable choice. The lane retry gate re-asks,
    // then leaves the unit failed; the halt gate RE-ASKS a bounded number of
    // times (abort must be explicit), then the deterministic fallback is ABORT
    // (never silent continuation).
    expect(res).toMatchObject({ ok: false, reason: 'section_aborted' });
    expect(res.detail).toContain('auth');
    const eventCallsHalt = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCallsHalt.some((e) => e.type === 'v2.unit.retry_declined')).toBe(true);
    expect(eventCallsHalt.some((e) => e.type === 'v2.units.halt_reask')).toBe(true);
    // Lane bookkeeping: auth FAILED with the failing stage recorded (waiting on
    // its retry gate, left failed, ended).
    expect(unitStates.map((u) => `${u.slug}:${u.state}`)).toEqual([
      'auth:RUNNING',
      'auth:FAILED',
      'auth:FAILED',
      'auth:FAILED',
    ]);
    expect(unitStates[1].fields.failureReason).toContain('cg');
    // billing's lane never started (skeleton failed before fan-out widened).
    expect(stageStarts().some((p) => p.unitSlug === 'billing')).toBe(false);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.unit.failed' && e.unitSlug === 'auth')).toBe(true);
    expect(eventCalls.some((e) => e.type === 'v2.units.halt_decision')).toBe(true);
  });

  it('treats a lane stage failed for a missing checkpoint like any lane failure', async () => {
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units')
        return { ok: true, unitCount: 2, batchCount: 2, walkingSkeleton: 'auth' };
      if (payload.stageId === 'cg' && payload.unitSlug === 'auth')
        return {
          ok: false,
          state: 'FAILED',
          reason: 'plan_approval_missing',
          detail: 'The implementation plan was never approved',
        };
      return { ok: true, state: 'SUCCEEDED' };
    });

    const res = await start();

    expect(res).toMatchObject({ ok: false, reason: 'section_aborted' });
    expect(unitStates.map((u) => `${u.slug}:${u.state}`)).toEqual([
      'auth:RUNNING',
      'auth:FAILED',
      'auth:FAILED',
      'auth:FAILED',
    ]);
    expect(unitStates[1].fields.failureReason).toContain('plan_approval_missing');
    expect(stageStarts().some((p) => p.command === 'merge-lane' && p.unitSlug === 'auth')).toBe(
      false,
    );
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.unit.failed' && e.unitSlug === 'auth')).toBe(true);
  });

  it('fails deterministically (unit_plan_missing) when a section starts without a promoted plan', async () => {
    deps.store.getUnitPlan = vi.fn(async () => null);
    // Drop the promote hook trigger so the missing plan is what's under test.
    const plan = SECTION_PLAN();
    plan.plan.stages[0].outputArtifacts = [];
    deps.loadPlan = vi.fn(async () => plan);
    const res = await start();
    expect(res).toMatchObject({ ok: false, reason: 'unit_plan_missing' });
    expect(res.detail).toContain('section 1');
    // No lane was ever dispatched.
    expect(stageStarts().map((p) => p.stageId)).toEqual(['units-gen']);
  });

  it('a lane park suspends on a lane-scoped callback and resumes the SAME lane', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, pendingHumanTaskId: 'h9' }));
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'answered' }));
    let parked = false;
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.stageId === 'fd' && payload.unitSlug === 'auth' && !parked) {
        parked = true;
        return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h9', unitSlug: 'auth' };
      }
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    expect(res.ok).toBe(true);
    const fdAuth = stageStarts().filter((p) => p.stageId === 'fd' && p.unitSlug === 'auth');
    expect(fdAuth.map((p) => p.resumeFrom)).toEqual([null, 'h9']);
    // The resume leg's callback identity carries the unit dimension.
    expect(fdAuth.map((p) => p.stageCallbackId)).toEqual([
      'cb-stage-cb-fd-s1-u-auth',
      'cb-stage-cb-fd-s1-u-auth-resume-h9',
    ]);
  });

  it('resumes a lane gate while META remains RUNNING without applying the WAITING CAS', async () => {
    let runId = null;
    const cas = Object.assign(new Error('META is not WAITING'), {
      name: 'ConditionalCheckFailedException',
    });
    deps.store.updateExecution = vi.fn(async (input) => {
      if (input.orchestratorRunId) runId = input.orchestratorRunId;
      if (input.fromStatus === 'WAITING') throw cas;
      return input.orchestratorRunId ? { orchestratorRunId: input.orchestratorRunId } : {};
    });
    deps.store.getExecution = vi.fn(async (_executionId, options) =>
      options?.consistentRead
        ? META
        : {
            ...META,
            status: 'RUNNING',
            pendingHumanTaskId: null,
            orchestratorRunId: runId,
          },
    );
    deps.store.getHumanTask = vi.fn(async () => ({ status: 'answered' }));
    let parked = false;
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.stageId === 'fd' && payload.unitSlug === 'auth' && !parked) {
        parked = true;
        return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h-lane', unitSlug: 'auth' };
      }
      return { ok: true, state: 'SUCCEEDED' };
    });

    const res = await start();

    expect(res.ok).toBe(true);
    const fdAuth = stageStarts().filter(
      (payload) => payload.stageId === 'fd' && payload.unitSlug === 'auth',
    );
    expect(fdAuth.map((payload) => payload.resumeFrom)).toEqual([null, 'h-lane']);
    expect(
      deps.store.updateExecution.mock.calls.some(([input]) => input.fromStatus === 'WAITING'),
    ).toBe(false);
    expect(
      deps.store.updateExecution.mock.calls.some(
        ([input]) => input.status === 'RUNNING' && input.pendingHumanTaskId === null,
      ),
    ).toBe(false);
  });

  it('rewind past a section verifies every unit instance (SUCCEEDED or SKIPPED)', async () => {
    const doneRow = { state: 'SUCCEEDED' };
    const rows = {
      'si-units-gen': doneRow,
      [planStageInstanceId('aidlc-v2@1', 'fd', 'auth', 1)]: doneRow,
      [planStageInstanceId('aidlc-v2@1', 'fd', 'billing', 1)]: { state: 'SKIPPED' },
      [planStageInstanceId('aidlc-v2@1', 'cg', 'auth', 1)]: doneRow,
      // cg/billing missing → incomplete
    };
    deps.store.getStage = vi.fn(async (_e, id) => rows[id] ?? null);
    const res = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1', startAtStageId: 'bt' },
      ctx,
      deps,
    );
    expect(res).toMatchObject({ ok: false, reason: 'rewind_upstream_incomplete' });
    expect(res.detail).toBe('cg [unit billing]');

    // Complete the missing lane instance → rewind proceeds straight to bt.
    rows[planStageInstanceId('aidlc-v2@1', 'cg', 'billing', 1)] = doneRow;
    deps.store.listUnits = vi.fn(async () => [
      { sectionIndex: 1, slug: 'auth', state: 'MERGED' },
      { sectionIndex: 1, slug: 'billing', state: 'MERGED' },
    ]);
    invokes.length = 0;
    ctx = makeCtx();
    deps.invokeRuntime = makeRuntime(ctx, sectionScript);
    const res2 = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1', startAtStageId: 'bt' },
      ctx,
      deps,
    );
    expect(res2.ok).toBe(true);
    expect(stageStarts().map((p) => p.stageId)).toEqual(['bt']);
  });
});

describe('PR per unit delivery', () => {
  let unitStates;
  let unitPrStates;
  let unitPrRows;
  let metrics;

  const configure = ({ repos = ['owner/repo'], statusFor }) => {
    unitStates = [];
    unitPrStates = [];
    unitPrRows = new Map();
    metrics = [];
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      repos,
      prStrategy: 'pr-per-unit',
    }));
    deps.loadPlan = vi.fn(async () => SECTION_PLAN());
    deps.store.getUnitPlan = vi.fn(async () =>
      UNIT_PLAN({
        units: [{ slug: 'auth', dependsOn: [] }],
        batches: [['auth']],
      }),
    );
    deps.store.updateUnitState = vi.fn(async (args) => {
      unitStates.push(args);
      return { ...args, unitSlug: args.slug };
    });
    deps.store.putStage = vi.fn(async (args) => args);
    deps.store.getStage = vi.fn(async () => ({ state: 'SUCCEEDED' }));
    deps.store.getUnitPr = vi.fn(async (_executionId, _sectionIndex, _slug, repository) =>
      unitPrRows.get(repository),
    );
    deps.store.createUnitPr = vi.fn(async (args) => {
      const row = { ...args, unitSlug: args.slug };
      unitPrRows.set(args.repository, row);
      return row;
    });
    deps.store.updateUnitPr = vi.fn(async (args) => {
      unitPrStates.push(args);
      const row = {
        ...unitPrRows.get(args.repository),
        ...args,
        unitSlug: args.slug,
        ...args.fields,
      };
      unitPrRows.set(args.repository, row);
      return row;
    });
    deps.store.listFeedbackBatches = vi.fn(async () => []);
    deps.store.updateFeedbackBatch = vi.fn(async (args) => args);
    deps.store.bindUnitPrWait = vi.fn(async (args) => args);
    deps.store.recordMetric = vi.fn(async (args) => {
      metrics.push(args.metrics);
      return args;
    });
    deps.invokeRuntime = makeRuntime(ctx, sectionScript);

    let nextNumber = 7;
    deps.unitPrProvider = {
      compare: vi.fn(async () => ({ status: 'ahead' })),
      find: vi.fn(async () => null),
      createDraft: vi.fn(async ({ branch }) => {
        const number = nextNumber;
        nextNumber += 1;
        return {
          providerId: `provider-${number}`,
          prNumber: number,
          prUrl: `https://example.test/pr/${number}`,
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          sourceBranch: branch,
        };
      }),
      status: vi.fn(statusFor),
      setDraft: vi.fn(async ({ number, draft }) => ({
        providerId: `provider-${number}`,
        number,
        url: `https://example.test/pr/${number}`,
        sourceBranch: 'aidlc/i1--s1-unit-auth',
        targetBranch: 'aidlc/i1',
        headSha: `head-${number}`,
        targetSha: 'intent-before',
        state: 'open',
        draft,
        mergeable: true,
      })),
      reopen: vi.fn(async () => null),
      isAncestor: vi.fn(async () => true),
      listComments: vi.fn(async () => []),
      addComment: vi.fn(async () => ({})),
    };
  };

  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

  it('refuses pr-per-unit on a provider without drafts before any lane starts', async () => {
    const arn = 'arn:aws:codecommit:eu-west-1:123456789012:app';
    configure({ repos: [arn], statusFor: async () => null });
    const baseMeta = await deps.store.getExecution();
    deps.store.getExecution = vi.fn(async () => ({
      ...baseMeta,
      repoProviders: { [arn]: 'codecommit' },
    }));
    const result = await start();
    // The execution fails loudly with the reason, before any unit PR call.
    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining('PR per unit needs draft pull requests'),
    });
    expect(deps.unitPrProvider.createDraft).not.toHaveBeenCalled();
    expect(deps.unitPrProvider.setDraft).not.toHaveBeenCalled();
    expect(unitStates.map((row) => row.state)).not.toContain('PR_DRAFT');
  });

  it.each([
    ['the projection returns', { commandThrows: false, recordFails: false }],
    ['the projection command throws too', { commandThrows: true, recordFails: false }],
    ['the jti cannot even be recorded', { commandThrows: true, recordFails: true }],
  ])('fails the lane when the unit-PR grant cannot be retired (%s)', async (_label, mode) => {
    const { Logger } = await import('@aws-lambda-powertools/logger');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    configure({
      statusFor: async ({ number }) => ({
        providerId: `provider-${number}`,
        number,
        url: `https://example.test/pr/${number}`,
        sourceBranch: 'aidlc/i1--s1-unit-auth',
        targetBranch: 'aidlc/i1',
        headSha: `head-${number}`,
        targetSha: 'intent-before',
        state: 'open',
        draft: true,
        mergeable: true,
      }),
    });
    ctx.step = retryingStep(ctx);
    deps.engineData = true;
    deps.issueGatewayGrant = vi.fn(
      async (scope, options) => `gw:${scope.mode}:${options?.randomId?.() ?? 'unpinned'}`,
    );
    const runtime = deps.invokeRuntime;
    let projectionJti = null;
    deps.invokeRuntime = vi.fn(async (payload, ...rest) => {
      if (payload.command === 'record-unit-pr') {
        projectionJti = payload.gatewayGrant.split(':')[2];
        if (mode.commandThrows) throw new Error('graph unavailable');
      }
      return runtime(payload, ...rest);
    });
    deps.retireGatewayGrant = vi.fn(async ({ grantId }) => {
      if (grantId === projectionJti) throw new Error('AccessDeniedException');
      return { retired: true };
    });
    deps.store.addPendingGrantRetirements = vi.fn(async ({ grantIds }) => {
      if (mode.recordFails) throw new Error('ThrottlingException');
      return grantIds;
    });
    deps.store.failStageAttemptForGrantRetirement = vi.fn(async () => null);
    try {
      await start();
    } finally {
      log.mockRestore();
    }
    expect(projectionJti).toMatch(/^[0-9a-f-]{36}$/);
    expect(deps.store.addPendingGrantRetirements).toHaveBeenCalledWith({
      executionId: 'i1',
      grantIds: [projectionJti],
    });
    const failed = unitStates.find((row) => row.slug === 'auth' && row.state === 'FAILED');
    expect(failed?.fields?.failureReason).toContain('gateway_grant_retirement_failed');
    expect(unitStates.map((row) => row.state)).not.toContain('PR_DRAFT');
  });

  it('replaces a closed unit PR with a new creation attempt', async () => {
    const calls = new Map();
    configure({
      statusFor: async ({ number }) => {
        const call = (calls.get(number) ?? 0) + 1;
        calls.set(number, call);
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: 'aidlc/i1--s1-unit-auth',
          targetBranch: 'aidlc/i1',
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          // PR 5 was closed and cannot reopen (CodeCommit); the replacement
          // follows the normal draft -> merged lifecycle.
          state: number === 5 ? 'closed' : call >= 3 ? 'merged' : 'open',
          draft: number !== 5 && call < 3,
          mergeable: true,
        };
      },
    });
    unitPrRows.set('owner/repo', {
      executionId: 'i1',
      sectionIndex: 1,
      unitSlug: 'auth',
      repository: 'owner/repo',
      provider: 'github',
      number: 5,
      sourceBranch: 'aidlc/i1--s1-unit-auth',
      targetBranch: 'aidlc/i1',
      state: 'CLOSED',
    });

    const result = await start();
    expect(result.ok).toBe(true);
    expect(deps.unitPrProvider.createDraft).toHaveBeenCalledOnce();
    // The key names the PR being replaced, so the provider cannot hand back
    // the closed PR for a reused idempotency token.
    expect(deps.unitPrProvider.createDraft.mock.calls[0][0].attemptKey).toBe('i1:1:auth:5');
  });

  it('opens a draft, releases lane compute, reconciles, promotes, and verifies integration', async () => {
    const calls = new Map();
    configure({
      statusFor: async ({ number }) => {
        const call = (calls.get(number) ?? 0) + 1;
        calls.set(number, call);
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: 'aidlc/i1--s1-unit-auth',
          targetBranch: 'aidlc/i1',
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          state: call >= 3 ? 'merged' : 'open',
          draft: call < 3,
          mergeable: true,
        };
      },
    });

    const result = await start();
    expect(result.ok).toBe(true);
    expect(deps.unitPrProvider.createDraft).toHaveBeenCalledOnce();
    expect(deps.unitPrProvider.createDraft.mock.calls[0][0].body).toContain(
      '[AI-DLC](https://aidlc.example.test/space/p1/intent/i1) unit review for auth',
    );
    // First creation attempt for this unit: no PR being replaced.
    expect(deps.unitPrProvider.createDraft.mock.calls[0][0].attemptKey).toBe('i1:1:auth:initial');
    expect(deps.unitPrProvider.setDraft).toHaveBeenCalledWith(
      expect.objectContaining({ number: 7, draft: false }),
    );
    expect(deps.unitPrProvider.isAncestor).toHaveBeenCalledWith(
      expect.objectContaining({
        repoId: 'owner/repo',
        ancestorSha: 'head-7',
        descendantRef: 'aidlc/i1',
      }),
    );
    expect(invokes.map((payload) => payload.command)).toContain('reconcile-lane');
    expect(invokes.map((payload) => payload.command)).toContain('refresh-intent');
    expect(unitStates.find((row) => row.state === 'MERGED').fields).toMatchObject({
      integrationResults: [],
    });
    expect(invokes).toContainEqual(
      expect.objectContaining({
        command: 'record-unit-pr',
        unitPrs: [
          expect.objectContaining({
            sectionIndex: 1,
            unitSlug: 'auth',
            repoId: 'owner/repo',
            provider: 'github',
            prNumber: 7,
          }),
        ],
      }),
    );
    expect(unitStates.map((row) => row.state)).toEqual(
      expect.arrayContaining(['PR_DRAFT', 'RECONCILING', 'PR_READY', 'MERGED']),
    );
    expect(deps.stopSession).toHaveBeenCalledWith(
      'aidlc-intent-i1-s1-auth'.padEnd(33, '0'),
      MANAGED_RUNTIME_TARGET,
    );
    expect(deps.invokeRuntime.mock.calls.map(([, , target]) => target)).toEqual(
      expect.arrayContaining([MANAGED_RUNTIME_TARGET]),
    );
  });

  // A squash (or rebase) merge leaves a new commit on the intent branch; the
  // promoted head itself never becomes an ancestor of it.
  const squashMerged = ({ headSha = (number) => `head-${number}` } = {}) => {
    const calls = new Map();
    return async ({ number }) => {
      const call = (calls.get(number) ?? 0) + 1;
      calls.set(number, call);
      const merged = call >= 3;
      return {
        providerId: `provider-${number}`,
        number,
        url: `https://example.test/pr/${number}`,
        sourceBranch: 'aidlc/i1--s1-unit-auth',
        targetBranch: 'aidlc/i1',
        headSha: merged ? headSha(number) : `head-${number}`,
        targetSha: 'intent-before',
        state: merged ? 'merged' : 'open',
        draft: call < 3,
        mergeable: true,
        mergeResultSha: merged ? `squash-${number}` : null,
      };
    };
  };
  it('integrates a squash-merged unit PR whose merge result is on the intent branch', async () => {
    configure({ statusFor: squashMerged() });
    deps.unitPrProvider.isAncestor.mockImplementation(async ({ ancestorSha }) =>
      ancestorSha.startsWith('squash-'),
    );
    const result = await start();
    expect(result.ok).toBe(true);
    expect(deps.unitPrProvider.isAncestor.mock.calls.map(([args]) => args.ancestorSha)).toEqual([
      'head-7',
      'squash-7',
    ]);
    expect(unitStates.map((row) => row.state)).toContain('MERGED');
    expect(unitStates.map((row) => row.state)).not.toContain('FAILED');
    expect(unitPrStates).toContainEqual(
      expect.objectContaining({
        repository: 'owner/repo',
        state: 'MERGED',
        fields: expect.objectContaining({ repositoryOutcome: 'merged' }),
      }),
    );
  });
  it('fails a merged unit PR whose head moved after promotion, saying a retry will not help', async () => {
    configure({ statusFor: squashMerged({ headSha: (number) => `pushed-after-${number}` }) });
    deps.unitPrProvider.isAncestor.mockImplementation(async ({ ancestorSha }) =>
      ancestorSha.startsWith('squash-'),
    );
    await start();
    expect(deps.unitPrProvider.isAncestor.mock.calls.map(([args]) => args.ancestorSha)).toEqual([
      'head-7',
    ]);
    expect(unitPrStates).toContainEqual(
      expect.objectContaining({
        repository: 'owner/repo',
        state: 'FAILED',
        fields: expect.objectContaining({ repositoryOutcome: 'ready_head_not_on_intent' }),
      }),
    );
    const failed = unitStates.find((row) => row.slug === 'auth' && row.state === 'FAILED');
    expect(failed.fields.failureReason).toBe(
      "unit-pr: ready_head_not_on_intent (the merged pull request's changes are not on aidlc/i1; a retry will not change this)",
    );
  });

  it('records the evidence attribute for an unchanged unit PR integration', async () => {
    configure({ statusFor: async () => null });
    deps.unitPrProvider.compare.mockResolvedValue({ status: 'identical' });
    expect(await start()).toMatchObject({ ok: true });
    expect(unitStates.find((row) => row.state === 'MERGED').fields).toMatchObject({
      integrationResults: [],
    });
    expect(deps.unitPrProvider.createDraft).not.toHaveBeenCalled();
  });

  it('parks one callback for a long unchanged PR wait without growing durable operations', async () => {
    const originalCreateCallback = ctx.createCallback;
    let resolvePrWait;
    ctx.step = vi.fn(async (_name, fn) => fn());
    ctx.wait = vi.fn(async () => undefined);
    ctx.createCallback = async (name) => {
      if (!String(name).startsWith('unit-pr-wait-')) return originalCreateCallback(name);
      const promise = new Promise((resolve) => {
        resolvePrWait = resolve;
      });
      return [promise, `cb-${name}`];
    };
    let merged = false;
    configure({
      statusFor: async ({ number }) => ({
        providerId: `provider-${number}`,
        number,
        url: `https://example.test/pr/${number}`,
        sourceBranch: 'aidlc/i1--s1-unit-auth',
        targetBranch: 'aidlc/i1',
        headSha: `head-${number}`,
        targetSha: 'intent-before',
        state: merged ? 'merged' : 'open',
        draft: false,
        mergeable: true,
      }),
    });

    const running = start();
    await vi.waitFor(() => expect(deps.store.bindUnitPrWait).toHaveBeenCalledOnce());
    const operationCount = ctx.step.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(ctx.step).toHaveBeenCalledTimes(operationCount);
    expect(ctx.wait).not.toHaveBeenCalled();

    merged = true;
    resolvePrWait({ answer: { reason: 'merged' } });
    await expect(running).resolves.toMatchObject({ ok: true });
    expect(deps.store.bindUnitPrWait).toHaveBeenCalledOnce();
  });

  it('resumes an existing draft PR after repair without rerunning successful construction', async () => {
    let statusCalls = 0;
    configure({
      statusFor: async ({ number }) => {
        statusCalls += 1;
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: 'aidlc/i1--s1-unit-auth',
          targetBranch: 'aidlc/i1',
          headSha: 'head-12',
          targetSha: 'intent-before',
          state: statusCalls >= 2 ? 'merged' : 'open',
          draft: statusCalls < 2,
          mergeable: true,
        };
      },
    });
    const existing = {
      executionId: 'i1',
      sectionIndex: 1,
      unitSlug: 'auth',
      repository: 'owner/repo',
      provider: 'github',
      number: 12,
      sourceBranch: 'aidlc/i1--s1-unit-auth',
      targetBranch: 'aidlc/i1',
      headSha: 'head-12',
      state: 'DRAFT',
    };
    unitPrRows.set('owner/repo', existing);
    deps.store.listUnits = vi.fn(async () => [
      { executionId: 'i1', sectionIndex: 1, slug: 'auth', state: 'PR_DRAFT' },
    ]);
    deps.store.listUnitPrs = vi.fn(async () => [existing]);
    deps.store.getStage = vi.fn(async () => ({ state: 'SUCCEEDED' }));
    deps.store.getUnitPlan = vi.fn(async () =>
      UNIT_PLAN({
        units: [{ slug: 'auth', dependsOn: [] }],
        batches: [['auth']],
        autonomyMode: 'autonomous',
      }),
    );

    const result = await __durableHandler(
      { action: 'start', intentId: 'i1', executionId: 'i1', startAtStageId: 'cg' },
      ctx,
      deps,
    );

    expect(result.ok).toBe(true);
    expect(deps.unitPrProvider.createDraft).not.toHaveBeenCalled();
    expect(invokes.filter((payload) => payload.command === 'init-lane')).toHaveLength(0);
    expect(
      stageStarts().filter((payload) => payload.stageId === 'cg' && payload.unitSlug === 'auth'),
    ).toHaveLength(0);
    expect(unitPrStates).toContainEqual(
      expect.objectContaining({ repository: 'owner/repo', state: 'MERGED' }),
    );
  });

  it('claims selected feedback, revises the last successful stage, and posts one summary', async () => {
    const calls = new Map();
    configure({
      statusFor: async ({ number }) => {
        const call = (calls.get(number) ?? 0) + 1;
        calls.set(number, call);
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: 'aidlc/i1--s1-unit-auth',
          targetBranch: 'aidlc/i1',
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          state: call >= 5 ? 'merged' : 'open',
          draft: call < 5,
          mergeable: true,
        };
      },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.reviewFeedback) {
        return {
          ok: true,
          state: 'SUCCEEDED',
          changedFileProvenance: {
            state: 'unknown',
            reason: 'git_status_failed',
            detail: 'status unavailable',
          },
        };
      }
      return { ok: true, state: 'SUCCEEDED' };
    });
    const batch = {
      batchId: 'batch-1',
      state: 'QUEUED',
      comments: [
        {
          repository: 'owner/repo',
          prNumber: 7,
          id: '101',
          version: '2026-01-01T00:00:00Z',
          path: 'src/auth.js',
          line: 12,
          body: 'Handle the empty token',
          user: { login: 'reviewer' },
        },
      ],
    };
    deps.store.listFeedbackBatches = vi.fn(async (_executionId, { state }) =>
      batch.state === state ? [batch] : [],
    );
    deps.store.updateFeedbackBatch = vi.fn(async (args) => {
      batch.state = args.state;
      Object.assign(batch, args.fields ?? {});
      return { ...batch };
    });

    const result = await start();
    expect(result.ok).toBe(true);
    expect(deps.store.updateFeedbackBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId: 'batch-1',
        state: 'RUNNING',
        fromStates: ['QUEUED'],
      }),
    );
    expect(deps.store.updateFeedbackBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId: 'batch-1',
        state: 'SUCCEEDED',
        fromStates: ['RUNNING'],
        fields: expect.objectContaining({
          changedFileProvenance: {
            state: 'unknown',
            reason: 'git_status_failed',
            detail: 'status unavailable',
          },
          changedFiles: null,
        }),
      }),
    );
    const revision = stageStarts().find((payload) =>
      payload.stageCallbackId.includes('feedback-batch-1'),
    );
    expect(revision).toMatchObject({
      unitSlug: 'auth',
      sectionIndex: 1,
      reviewFeedback: {
        batchId: 'batch-1',
        prompt: expect.stringContaining('Handle the empty token'),
        targets: [
          expect.objectContaining({
            repoId: 'owner/repo',
            number: 7,
            headSha: 'head-7',
            targetSha: 'intent-before',
          }),
        ],
      },
    });
    expect(deps.unitPrProvider.addComment).toHaveBeenCalledOnce();
    expect(deps.unitPrProvider.addComment.mock.calls[0][0].body).toContain(
      'AI-DLC feedback batch: batch-1',
    );
    expect(deps.unitPrProvider.addComment.mock.calls[0][0].body).toContain(
      'Changed files: unknown (git_status_failed)',
    );
    expect(metrics).toContainEqual({ feedbackCycles: 1 });
  });

  it('leaves the feedback batch to the replacement run when the revision retires', async () => {
    configure({
      statusFor: async ({ number }) => ({
        providerId: `provider-${number}`,
        number,
        url: `https://example.test/pr/${number}`,
        sourceBranch: 'aidlc/i1--s1-unit-auth',
        targetBranch: 'aidlc/i1',
        headSha: `head-${number}`,
        targetSha: 'intent-before',
        state: 'open',
        draft: true,
        mergeable: true,
      }),
    });
    const batch = { batchId: 'batch-1', state: 'QUEUED', comments: [] };
    deps.store.listFeedbackBatches = vi.fn(async (_executionId, { state }) =>
      batch.state === state ? [batch] : [],
    );
    deps.store.updateFeedbackBatch = vi.fn(async (args) => {
      batch.state = args.state;
      return { ...batch };
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload) =>
      payload.reviewFeedback
        ? { ok: false, state: 'FAILED', reason: 'retired' }
        : sectionScript(payload),
    );

    const result = await start();
    expect(result).toMatchObject({ ok: false, reason: 'retired' });
    expect(deps.store.updateFeedbackBatch.mock.calls.map(([args]) => args.state)).toEqual([
      'RUNNING',
    ]);
    expect(
      deps.store.appendEvent.mock.calls.some(([event]) => event.type === 'v2.feedback.failed'),
    ).toBe(false);
    expect(deps.store.updateExecution.mock.calls.some(([args]) => args.status === 'FAILED')).toBe(
      false,
    );
  });

  it('preserves a partial multi-repository merge, records outcomes, and halts', async () => {
    const calls = new Map();
    configure({
      repos: ['owner/api', 'owner/web'],
      statusFor: async ({ number }) => {
        const call = (calls.get(number) ?? 0) + 1;
        calls.set(number, call);
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: 'aidlc/i1--s1-unit-auth',
          targetBranch: 'aidlc/i1',
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          state: call >= 3 ? (number === 7 ? 'merged' : 'closed') : 'open',
          draft: call < 3,
          mergeable: true,
        };
      },
    });

    const result = await start();
    expect(result).toMatchObject({ ok: false, reason: 'section_aborted' });
    expect(unitPrStates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repository: 'owner/api', state: 'PARTIALLY_MERGED' }),
        expect.objectContaining({ repository: 'owner/web', state: 'CLOSED' }),
      ]),
    );
    expect(unitStates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: 'auth',
          state: 'FAILED',
          fields: expect.objectContaining({
            failureReason: expect.stringContaining('partial_merge'),
          }),
        }),
      ]),
    );
    expect(metrics).toContainEqual({ partialMerges: 1 });
  });

  it('keeps an already integrated repository out of retry readiness and normalizes its outcome', async () => {
    const calls = new Map();
    configure({
      repos: ['owner/api', 'owner/web'],
      statusFor: async ({ number }) => {
        const call = (calls.get(number) ?? 0) + 1;
        calls.set(number, call);
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: 'aidlc/i1--s1-unit-auth',
          targetBranch: 'aidlc/i1',
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          state: number === 6 || call >= 3 ? 'merged' : 'open',
          draft: number !== 6 && call < 3,
          mergeable: true,
        };
      },
    });
    unitPrRows.set('owner/api', {
      executionId: 'i1',
      sectionIndex: 1,
      unitSlug: 'auth',
      repository: 'owner/api',
      provider: 'github',
      number: 6,
      sourceBranch: 'aidlc/i1--s1-unit-auth',
      targetBranch: 'aidlc/i1',
      headSha: 'head-6',
      state: 'PARTIALLY_MERGED',
      repositoryOutcome: 'merged',
    });
    deps.unitPrProvider.compare.mockImplementation(async ({ repoId }) => ({
      status: repoId === 'owner/api' ? 'identical' : 'ahead',
    }));

    const result = await start();
    expect(result.ok).toBe(true);
    expect(deps.unitPrProvider.createDraft).toHaveBeenCalledOnce();
    expect(deps.unitPrProvider.setDraft).not.toHaveBeenCalledWith(
      expect.objectContaining({ number: 6, draft: false }),
    );
    expect(unitPrStates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repository: 'owner/api',
          state: 'MERGED',
          fields: expect.objectContaining({ repositoryOutcome: 'merged' }),
        }),
      ]),
    );
    expect(
      unitPrStates.some((row) => row.repository === 'owner/api' && row.state === 'UNCHANGED'),
    ).toBe(false);
  });
  // Three independent units. auth is the walking skeleton and finishes first;
  // billing and cart then run together, and cart integrates after billing in
  // authored order, so it reads billing's unit row before integrating.
  const configureTwoUnits = ({ getUnit }) => {
    const calls = new Map();
    configure({
      statusFor: async ({ number }) => {
        const call = (calls.get(number) ?? 0) + 1;
        calls.set(number, call);
        return {
          providerId: `provider-${number}`,
          number,
          url: `https://example.test/pr/${number}`,
          sourceBranch: `aidlc/i1--s1-unit-${{ 7: 'auth', 8: 'billing', 9: 'cart' }[number]}`,
          targetBranch: 'aidlc/i1',
          headSha: `head-${number}`,
          targetSha: 'intent-before',
          state: call >= 3 ? 'merged' : 'open',
          draft: call < 3,
          mergeable: true,
        };
      },
    });
    deps.store.getUnitPlan = vi.fn(async () =>
      UNIT_PLAN({
        units: [
          { slug: 'auth', dependsOn: [] },
          { slug: 'billing', dependsOn: [] },
          { slug: 'cart', dependsOn: [] },
        ],
        batches: [['auth', 'billing', 'cart']],
      }),
    );
    // One PR row per unit and repository.
    const rows = new Map();
    const key = (slug, repository) => `${slug}:${repository}`;
    deps.store.getUnitPr = vi.fn(async (_executionId, _sectionIndex, slug, repository) =>
      rows.get(key(slug, repository)),
    );
    deps.store.createUnitPr = vi.fn(async (args) => {
      const row = { ...args, unitSlug: args.slug };
      rows.set(key(args.slug, args.repository), row);
      return row;
    });
    deps.store.updateUnitPr = vi.fn(async (args) => {
      unitPrStates.push(args);
      const row = {
        ...rows.get(key(args.slug, args.repository)),
        ...args,
        unitSlug: args.slug,
        ...args.fields,
      };
      rows.set(key(args.slug, args.repository), row);
      return row;
    });
    deps.store.listUnitPrs = vi.fn(async (_executionId, { slug } = {}) =>
      [...rows.values()].filter((row) => !slug || row.unitSlug === slug),
    );
    deps.store.getUnit = vi.fn(getUnit);
  };
  // `legacy` replays a load-meta checkpoint written before the lane-wait
  // marker existed.
  const recordSteps = ({ legacy = false } = {}) => {
    const active = new Set();
    const names = [];
    const step = ctx.step;
    ctx.step = async (name, fn) => {
      names.push(name);
      active.add(name);
      try {
        const result = await step(name, fn);
        if (legacy && name === 'load-meta' && result) {
          const { laneWaitPolicyVersion: _marker, ...before } = result;
          return before;
        }
        return result;
      } finally {
        active.delete(name);
      }
    };
    return { names, active };
  };
  it('reads the integration turn inside a durable step', async () => {
    const outsideStep = [];
    let steps;
    configureTwoUnits({
      getUnit: async (_executionId, _sectionIndex, slug) => {
        if (steps.active.size === 0) outsideStep.push(slug);
        return null;
      },
    });
    steps = recordSteps();
    const result = await start();
    expect(result.ok).toBe(true);
    expect(steps.names.filter((name) => name.startsWith('integration-turn-'))).toEqual([
      'integration-turn-s1-cart-billing',
    ]);
    expect(outsideStep).toEqual([]);
  });
  it('keeps the original integration-turn read for a run without the lane-wait marker', async () => {
    const reads = [];
    configureTwoUnits({
      getUnit: async (_executionId, _sectionIndex, slug) => {
        reads.push(slug);
        return null;
      },
    });
    const steps = recordSteps({ legacy: true });
    const result = await start();
    expect(result.ok).toBe(true);
    expect(reads).toContain('billing');
    expect(steps.names.some((name) => name.startsWith('integration-turn-'))).toBe(false);
  });
  it('treats a predecessor row that still fails to read as not queued', async () => {
    configureTwoUnits({
      getUnit: async () => {
        throw new Error('ProvisionedThroughputExceededException');
      },
    });
    // The fake ctx surfaces a failed step the way the SDK does once its
    // retries are spent.
    const step = ctx.step;
    ctx.step = async (name, fn) => {
      try {
        return await step(name, fn);
      } catch (error) {
        if (!name.startsWith('integration-turn-')) throw error;
        throw new StepError(error.message, error);
      }
    };
    const result = await start();
    expect(result.ok).toBe(true);
  });
});

// ── WP5: gate-driven decisions (retry / skip / overrides / autonomy) ─────────

describe('WP5 — engine-gate decisions', () => {
  let unitStates;
  // The UNITPLAN row is the scheduling truth: the fan-out approval patches it
  // (updateUnitPlanDecisions) and the section runner re-reads it — the mock
  // mirrors that persistence.
  let unitPlanRow;
  // Route engine-gate reads (eg-*) by prefix; everything else stays 'answered'
  // (stage question gates in the park loop). Rows carry their id — the
  // orchestrator threads gate.humanTaskId into revision resumes.
  const gateReads = (byPrefix) =>
    vi.fn(async (_e, id) => {
      for (const [prefix, val] of Object.entries(byPrefix)) {
        if (String(id).startsWith(prefix)) return { humanTaskId: id, status: 'answered', ...val };
      }
      return { humanTaskId: id, status: 'answered' };
    });

  beforeEach(() => {
    unitStates = [];
    unitPlanRow = UNIT_PLAN();
    deps.loadPlan = vi.fn(async () => SECTION_PLAN());
    deps.store.getUnitPlan = vi.fn(async () => unitPlanRow);
    deps.store.createHumanTask = vi.fn(async (args) => args);
    deps.store.updateUnitPlanDecisions = vi.fn(async (patch) => {
      unitPlanRow = { ...unitPlanRow, ...patch };
      return unitPlanRow;
    });
    deps.store.updateUnitState = vi.fn(async (args) => {
      unitStates.push(args);
      return { slug: args.slug, state: args.state };
    });
    deps.store.putStage = vi.fn(async (args) => args);
    deps.store.getStage = vi.fn(async () => null);
    deps.invokeRuntime = makeRuntime(ctx, sectionScript);
  });

  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

  it('rejects the observed dependent skeleton before building, shared checks or final PR creation', async () => {
    unitPlanRow = structuredClone(dependentSkeletonPlan);
    const result = await start();
    expect(result).toMatchObject({ ok: false, reason: 'invalid_walking_skeleton' });
    expect(stageStarts().filter((payload) => payload.unitSlug)).toEqual([]);
    expect(stageStarts().some((payload) => payload.stageId === 'bt')).toBe(false);
    expect(deps.openPr).not.toHaveBeenCalled();
    expect(
      deps.store.updateExecution.mock.calls.some(([input]) => input.status === 'SUCCEEDED'),
    ).toBe(false);
    expect(unitPlanRow.walkingSkeleton).toBe('notification-core');
  });

  it.each([
    ['renamed-unit', false],
    ['billing', false],
    ['billing', true],
  ])(
    'plain approval executes a regenerated DAG after old skeleton %s becomes invalid (ceremony off: %s)',
    async (oldSkeleton, ceremonyOff) => {
      unitPlanRow.walkingSkeleton = oldSkeleton;
      if (ceremonyOff) {
        const plan = SECTION_PLAN();
        plan.plan.stages
          .filter((stage) => stage.parallelSection === 1)
          .forEach((stage) => {
            stage.policy = { skeleton: 'off' };
          });
        deps.loadPlan.mockResolvedValue(plan);
      }
      const graph = {
        lookupArtifacts: async () => [
          {
            id: 'regenerated',
            content:
              '```yaml\nunits:\n  - name: auth\n    depends_on: []\n  - name: billing\n    depends_on: [auth]\n```',
          },
        ],
        mirrorUnitDag: async () => ({}),
      };
      deps.invokeRuntime = makeRuntime(ctx, async (payload) => {
        if (payload.command !== 'promote-units') return sectionScript(payload);
        return promoteUnits(payload, {
          store: {
            ...deps.store,
            putUnitPlan: async (plan) => {
              unitPlanRow = plan;
              return plan;
            },
            syncUnitRows: async () => ({ created: [], preserved: [], orphaned: [] }),
          },
          openGraph: async () => ({}),
          createWriter: () => graph,
        });
      });
      const result = await start();
      expect(result.ok).toBe(true);
      expect(unitPlanRow.walkingSkeleton).toBe('auth');
      if (ceremonyOff)
        expect(
          deps.store.getHumanTask.mock.calls.some(([, id]) => id.startsWith('eg-skeleton')),
        ).toBe(false);
      expect(
        invokes
          .filter((payload) => payload.command === 'merge-lane')
          .map((payload) => payload.unitSlug),
      ).toEqual(['auth', 'billing']);
      expect(
        deps.store.updateExecution.mock.calls.some(([input]) => input.status === 'SUCCEEDED'),
      ).toBe(true);
    },
  );

  it('does not execute a different default when an approved fan-out decision cannot be saved', async () => {
    deps.store.updateUnitPlanDecisions.mockRejectedValue(new Error('decision store unavailable'));
    const result = await start();
    expect(result.ok).toBe(false);
    expect(stageStarts().filter((payload) => payload.unitSlug)).toEqual([]);
    expect(deps.openPr).not.toHaveBeenCalled();
  });

  it('integrates all eleven units with the dependency-free control, preserving the recovered foundation', async () => {
    unitPlanRow = {
      ...structuredClone(dependentSkeletonPlan),
      walkingSkeleton: 'notifications-data-infra',
    };
    deps.store.listUnits.mockResolvedValue([
      { slug: 'notifications-data-infra', sectionIndex: 1, state: 'MERGED' },
      { slug: 'old-plan-unit', sectionIndex: 1, state: 'PENDING' },
    ]);
    const result = await start();
    expect(result.ok).toBe(true);
    const integrations = invokes.filter((payload) => payload.command === 'merge-lane');
    expect(integrations).toHaveLength(10);
    expect(integrations.some((payload) => payload.unitSlug === 'notifications-data-infra')).toBe(
      false,
    );
    expect(stageStarts().some((payload) => payload.stageId === 'bt')).toBe(true);
    expect(
      deps.store.appendEvent.mock.calls
        .map(([event]) => event)
        .find((event) => event.type === 'v2.units.fan_in').summary,
    ).toContain('11/11');
  });

  it.each([false, true])(
    'counts disjoint halt outcomes and prevents unresolved completion (failed prerequisite: %s)',
    async (failedPrerequisite) => {
      unitPlanRow = {
        units: [
          ...(failedPrerequisite ? [{ slug: 'prerequisite', dependsOn: [] }] : []),
          {
            slug: 'blocked',
            dependsOn: [failedPrerequisite ? 'prerequisite' : 'missing-prerequisite'],
          },
        ],
        batches: [failedPrerequisite ? ['prerequisite', 'blocked'] : ['blocked']],
        walkingSkeleton: 'blocked',
        autonomyMode: 'autonomous',
      };
      const plan = SECTION_PLAN();
      plan.plan.stages
        .filter((stage) => stage.parallelSection === 1)
        .forEach((stage) => {
          stage.policy = { skeleton: 'off' };
        });
      deps.loadPlan.mockResolvedValue(plan);
      const answered = gateReads({ 'eg-halt': { answer: { decision: 'abort' } } });
      deps.store.getHumanTask = vi.fn(async (executionId, id) => {
        if (
          id.startsWith('eg-halt') &&
          !deps.store.createHumanTask.mock.calls.some(([gate]) => gate.humanTaskId === id)
        )
          return null;
        return answered(executionId, id);
      });
      if (failedPrerequisite)
        deps.invokeRuntime = makeRuntime(ctx, (payload) =>
          payload.stageId === 'cg' && payload.unitSlug === 'prerequisite'
            ? { ok: false, state: 'FAILED', reason: 'sensor_blocked' }
            : sectionScript(payload),
        );
      const result = await start();
      expect(result).toMatchObject({ ok: false, reason: 'section_aborted' });
      expect(stageStarts().some((payload) => payload.stageId === 'bt')).toBe(false);
      expect(deps.openPr).not.toHaveBeenCalled();
      const halt = deps.store.createHumanTask.mock.calls
        .map(([gate]) => gate)
        .find((gate) => gate.humanTaskId.startsWith('eg-halt'));
      expect(halt.prompt).toContain(
        `${failedPrerequisite ? 1 : 0} failed, 1 blocked, 0 integrated`,
      );
    },
  );

  it('halt-and-ask RETRY re-runs the failed lane under fresh round identities and completes the run', async () => {
    let cgBillingAttempts = 0;
    deps.store.getHumanTask = gateReads({
      'eg-lane-retry': { answer: { decision: 'leave-failed' } },
      'eg-halt': { answer: { decision: 'retry' } },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.stageId === 'cg' && payload.unitSlug === 'billing') {
        cgBillingAttempts += 1;
        if (cgBillingAttempts === 1)
          return { ok: false, state: 'FAILED', reason: 'sensor_blocked' };
      }
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // billing's cg ran twice: the failed round-0 attempt and the round-1 retry
    // under a DISTINCT durable callback identity.
    const cgBilling = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing');
    expect(cgBilling.map((p) => p.stageCallbackId)).toEqual([
      'cb-stage-cb-cg-s1-u-billing',
      'cb-stage-cb-cg-s1-u-billing-r1',
    ]);
    const billingSessionId = 'aidlc-intent-i1-s1-billing'.padEnd(33, '0');
    const billingSessionStops = deps.stopSession.mock.calls.filter(
      ([sessionId]) => sessionId === billingSessionId,
    );
    // Stops: while the lane retry gate is open, before the halt-and-ask retry,
    // and after the merge.
    expect(billingSessionStops).toHaveLength(3);
    const retryReleaseOrder = deps.stopSession.mock.invocationCallOrder.filter(
      (_, index) => deps.stopSession.mock.calls[index][0] === billingSessionId,
    )[1];
    const retryStageOrder = deps.invokeRuntime.mock.invocationCallOrder.filter((_, index) => {
      const payload = deps.invokeRuntime.mock.calls[index][0];
      return payload.stageId === 'cg' && payload.unitSlug === 'billing';
    })[1];
    expect(retryReleaseOrder).toBeLessThan(retryStageOrder);
    // Lane states: billing FAILED (round 0: retry gate, left failed, ended) then
    // revived RUNNING → MERGED.
    const billing = unitStates.filter((u) => u.slug === 'billing').map((u) => u.state);
    expect(billing).toEqual([
      'RUNNING',
      'FAILED',
      'FAILED',
      'FAILED',
      'RUNNING',
      'MERGING',
      'MERGED',
    ]);
    // The retry-round revive CAS accepts FAILED/BLOCKED lanes.
    const revive = unitStates.filter((u) => u.slug === 'billing' && u.state === 'RUNNING')[1];
    expect(revive.fromStates).toContain('FAILED');
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.find((e) => e.type === 'v2.units.halt_decision')?.summary).toContain('retry');
  });

  describe('lane retry gate: retry a failed lane stage straight away', () => {
    // billing's cg fails `failures` times, then succeeds.
    const failingBilling = (failures) => {
      let attempts = 0;
      return makeRuntime(ctx, (payload) => {
        if (payload.command === 'init-ws-start') return { ok: true };
        if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
        if (payload.stageId === 'cg' && payload.unitSlug === 'billing') {
          attempts += 1;
          if (attempts <= failures) return { ok: false, state: 'FAILED', reason: 'sensor_blocked' };
        }
        return { ok: true, state: 'SUCCEEDED' };
      });
    };
    const gatesCreated = () =>
      deps.store.createHumanTask.mock.calls.map(([gate]) => gate.humanTaskId);
    // Engine gates open first (no row yet), then read back answered.
    const answers = (byPrefix) => {
      const answered = gateReads(byPrefix);
      return vi.fn(async (executionId, id) => {
        if (
          String(id).startsWith('eg-') &&
          !deps.store.createHumanTask.mock.calls.some(([gate]) => gate.humanTaskId === id)
        )
          return null;
        return answered(executionId, id);
      });
    };
    const events = () => deps.store.appendEvent.mock.calls.map(([event]) => event);

    // The failed stage's row, and what the store does when asked to move it on.
    const stageRow = (row) => {
      deps.store.getStage = vi.fn(async () => row);
      deps.store.advanceStageAttempt = vi.fn(async ({ fromAttempt }) => fromAttempt + 1);
    };

    it('moves the failed stage to a new attempt before retrying it', async () => {
      stageRow({ state: 'FAILED', attempt: 2 });
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res.ok).toBe(true);
      expect(deps.store.getStage).toHaveBeenCalledWith('i1', expect.any(String), {
        consistentRead: true,
      });
      expect(deps.store.advanceStageAttempt).toHaveBeenCalledTimes(1);
      expect(deps.store.advanceStageAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ executionId: 'i1', fromAttempt: 2 }),
      );
    });

    it('moves the failed stage to a new attempt on request-changes too', async () => {
      stageRow({ state: 'FAILED' });
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': {
          answer: { decision: 'request-changes', feedback: 'Use the fixture helper instead' },
        },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res.ok).toBe(true);
      expect(deps.store.advanceStageAttempt).toHaveBeenCalledTimes(1);
      expect(deps.store.advanceStageAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ fromAttempt: 0 }),
      );
    });

    it('does not move the stage when the retry is declined', async () => {
      stageRow({ state: 'FAILED', attempt: 2 });
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'leave-failed' } },
      });
      deps.invokeRuntime = failingBilling(1);
      await start();
      expect(deps.store.advanceStageAttempt).not.toHaveBeenCalled();
    });

    it('does not move a stage that is no longer FAILED', async () => {
      stageRow({ state: 'RUNNING', attempt: 2 });
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res.ok).toBe(true);
      expect(deps.store.advanceStageAttempt).not.toHaveBeenCalled();
    });

    it('asks on a gate owned by the unit and retries the stage without halt-and-ask', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res.ok).toBe(true);
      const cgBilling = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing');
      expect(cgBilling.map((p) => p.stageCallbackId)).toEqual([
        'cb-stage-cb-cg-s1-u-billing',
        'cb-stage-cb-cg-s1-u-billing-a1',
      ]);
      const gate = deps.store.createHumanTask.mock.calls
        .map(([g]) => g)
        .find((g) => g.humanTaskId.startsWith('eg-lane-retry'));
      expect(gate).toMatchObject({ unitSlug: 'billing', sectionIndex: 1, laneGate: true });
      // Sibling lanes need META RUNNING (credentials, pushes): the lane gate
      // never parks it or takes its pointer, opening or unparking.
      const metaWrites = deps.store.updateExecution.mock.calls.map(([input]) => input);
      const laneRetry = (id) => String(id).startsWith('eg-lane-retry');
      expect(
        metaWrites.some(
          (w) => laneRetry(w.pendingHumanTaskId) || laneRetry(w.ifPendingHumanTaskId),
        ),
      ).toBe(false);
      expect(gate.prompt).toContain('Unit billing failed at cg: sensor_blocked');
      expect(gate.options).toEqual(['retry', 'request-changes', 'leave-failed']);
      expect(gatesCreated().some((id) => id.startsWith('eg-halt'))).toBe(false);
      const billing = unitStates.filter((u) => u.slug === 'billing').map((u) => u.state);
      expect(billing).toEqual(['RUNNING', 'FAILED', 'RUNNING', 'MERGING', 'MERGED']);
      const waiting = unitStates.find((u) => u.slug === 'billing' && u.state === 'FAILED');
      expect(waiting.fields.blockedReason).toContain(
        'retry this stage, request changes, or leave it failed',
      );
      const revived = unitStates.filter((u) => u.slug === 'billing' && u.state === 'RUNNING')[1];
      expect(revived).toMatchObject({
        fromStates: ['FAILED'],
        fields: { failureReason: null, blockedReason: null },
      });
      expect(events().find((e) => e.type === 'v2.unit.retry')?.summary).toContain(
        'retrying cg (attempt 1)',
      );
      // The waiting lane gave up its runtime session before the retry ran.
      const billingSessionId = 'aidlc-intent-i1-s1-billing'.padEnd(33, '0');
      expect(deps.stopSession.mock.calls.some(([id]) => id === billingSessionId)).toBe(true);
    });

    it('asks again with a new identity when the retry fails too', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
        'eg-lane-retry-s1-billing-cg-a1': { answer: { decision: 'retry' } },
      });
      deps.invokeRuntime = failingBilling(2);
      const res = await start();
      expect(res.ok).toBe(true);
      const cgBilling = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing');
      expect(cgBilling.map((p) => p.stageCallbackId)).toEqual([
        'cb-stage-cb-cg-s1-u-billing',
        'cb-stage-cb-cg-s1-u-billing-a1',
        'cb-stage-cb-cg-s1-u-billing-a2',
      ]);
      const retryGates = gatesCreated().filter((id) => id.startsWith('eg-lane-retry'));
      expect(retryGates).toHaveLength(2);
      expect(
        deps.store.createHumanTask.mock.calls
          .map(([g]) => g)
          .find((g) => g.humanTaskId.startsWith('eg-lane-retry-s1-billing-cg-a1')).prompt,
      ).toContain('(retry 1)');
    });

    it('leave-failed ends the lane as before, so halt-and-ask still decides', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'leave-failed' } },
        'eg-halt': { answer: { decision: 'abort' } },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res).toMatchObject({ ok: false, reason: 'section_aborted' });
      expect(gatesCreated().some((id) => id.startsWith('eg-halt'))).toBe(true);
      expect(events().some((e) => e.type === 'v2.unit.retry_declined')).toBe(true);
      expect(events().some((e) => e.type === 'v2.unit.failed' && e.unitSlug === 'billing')).toBe(
        true,
      );
      const cgBilling = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing');
      expect(cgBilling).toHaveLength(1);
    });

    it('re-asks an answer that is neither option', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0-q1': { answer: { decision: 'retry' } },
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'maybe' } },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res.ok).toBe(true);
      const retryGates = gatesCreated().filter((id) => id.startsWith('eg-lane-retry'));
      expect(retryGates).toHaveLength(2);
      expect(
        deps.store.createHumanTask.mock.calls
          .map(([g]) => g)
          .find((g) => g.humanTaskId.startsWith('eg-lane-retry-s1-billing-cg-a0-q1')).prompt,
      ).toContain('was not retry, request-changes or leave-failed');
    });

    it('tells the retried stage why it failed, without guidance on a plain retry', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
      });
      deps.invokeRuntime = failingBilling(1);
      await start();
      const [first, second] = stageStarts().filter(
        (p) => p.stageId === 'cg' && p.unitSlug === 'billing',
      );
      expect(first.retry).toBeUndefined();
      expect(second.retry).toEqual({
        reason: 'sensor_blocked',
        detail: null,
        output: null,
        guidance: null,
        discardUnpushed: false,
      });
    });

    it('request-changes retries with the human guidance', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': {
          answer: { decision: 'request-changes', feedback: 'Use the fixture helper instead' },
        },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res.ok).toBe(true);
      const cgBilling = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing');
      expect(cgBilling).toHaveLength(2);
      expect(cgBilling[1].retry).toMatchObject({ guidance: 'Use the fixture helper instead' });
      expect(events().find((e) => e.type === 'v2.unit.retry')?.summary).toContain('with guidance');
    });

    it('a failed undo keeps the undo, and the rejection output, for the next retry', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
        'eg-lane-retry-s1-billing-cg-a1': { answer: { decision: 'retry' } },
      });
      const failures = [
        { reason: 'push_failed', detail: 'rejected', output: 'remote: secret in a.js:1' },
        { reason: 'discard_unpushed_failed', detail: 'acme/api: fetch_failed' },
      ];
      deps.invokeRuntime = makeRuntime(ctx, (payload) => {
        if (payload.command === 'init-ws-start') return { ok: true };
        if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
        if (payload.stageId === 'cg' && payload.unitSlug === 'billing' && failures.length) {
          return { ok: false, state: 'FAILED', ...failures.shift() };
        }
        return { ok: true, state: 'SUCCEEDED' };
      });
      const res = await start();
      expect(res.ok).toBe(true);
      const third = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing')[2];
      expect(third.retry).toMatchObject({
        reason: 'discard_unpushed_failed',
        output: 'remote: secret in a.js:1',
        discardUnpushed: true,
      });
      const secondGate = deps.store.createHumanTask.mock.calls
        .map(([g]) => g)
        .find((g) => g.humanTaskId.startsWith('eg-lane-retry-s1-billing-cg-a1'));
      expect(secondGate.prompt).toContain('undo the unpushed commits');
    });

    it('a rejected push retries with its output and its unpushed commits undone', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
      });
      let attempts = 0;
      deps.invokeRuntime = makeRuntime(ctx, (payload) => {
        if (payload.command === 'init-ws-start') return { ok: true };
        if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
        if (payload.stageId === 'cg' && payload.unitSlug === 'billing' && ++attempts === 1) {
          return {
            ok: false,
            state: 'FAILED',
            reason: 'push_failed',
            detail: 'repo: push_failed — rejected',
            output: 'remote: secret found in src/config.js:3',
          };
        }
        return { ok: true, state: 'SUCCEEDED' };
      });
      const res = await start();
      expect(res.ok).toBe(true);
      const gate = deps.store.createHumanTask.mock.calls
        .map(([g]) => g)
        .find((g) => g.humanTaskId.startsWith('eg-lane-retry'));
      expect(gate.prompt).toContain('undo the unpushed commits');
      const second = stageStarts().filter((p) => p.stageId === 'cg' && p.unitSlug === 'billing')[1];
      expect(second.retry).toMatchObject({
        reason: 'push_failed',
        output: 'remote: secret found in src/config.js:3',
        discardUnpushed: true,
      });
    });

    it('retires the run when the retry gate is superseded', async () => {
      deps.store.getHumanTask = answers({
        'eg-lane-retry-s1-billing-cg-a0': { status: 'superseded' },
      });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res).toMatchObject({ ok: false, reason: 'retired' });
      expect(gatesCreated().some((id) => id.startsWith('eg-halt'))).toBe(false);
    });

    it.each([
      [{ stopped: true }, true],
      [{ stopped: false, notFound: true }, true],
      [{ stopped: false, error: 'throttled' }, false],
    ])(
      'an immediate retry releases a dead lane attempt after stopping %o',
      async (stopResult, released) => {
        deps.store.getHumanTask = answers({
          'eg-lane-retry-s1-billing-cg-a0': { answer: { decision: 'retry' } },
          'eg-lane-retry-s1-billing-cg-a1': { answer: { decision: 'leave-failed' } },
          'eg-halt': { answer: { decision: 'abort' } },
        });
        // The failed attempt left billing's cg RUNNING under a callback the
        // lane no longer waits on (lane crash / refused duplicate start).
        let staleRow = true;
        const billingCg = planStageInstanceId('aidlc-v2@1', 'cg', 'billing', 1);
        deps.store.getStage = vi.fn(async (_e, stageInstanceId) =>
          staleRow && stageInstanceId === billingCg
            ? { state: 'RUNNING', stageCallbackId: 'cb-stale' }
            : null,
        );
        deps.store.failRunningStageAttempt = vi.fn(async (args) => {
          if (args.stageCallbackId === 'cb-stale') staleRow = false;
          return null;
        });
        deps.stopSession = vi.fn(async () => stopResult);
        let cgBillingAttempts = 0;
        deps.invokeRuntime = makeRuntime(ctx, (payload) => {
          if (payload.command === 'init-ws-start') return { ok: true };
          if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
          if (payload.stageId === 'cg' && payload.unitSlug === 'billing') {
            cgBillingAttempts += 1;
            // The worker cannot claim a row RUNNING under another callback.
            if (cgBillingAttempts === 1 || staleRow)
              return { ok: false, state: 'FAILED', reason: 'stage_attempt_conflict' };
          }
          return { ok: true, state: 'SUCCEEDED' };
        });
        const res = await start();
        const releases = deps.store.failRunningStageAttempt.mock.calls
          .map(([args]) => args)
          .filter((args) => args.stageCallbackId === 'cb-stale');
        if (released) {
          expect(releases).toEqual([
            expect.objectContaining({ stageInstanceId: billingCg, runtimeError: 'lane_released' }),
          ]);
          // The first retry claims the stage; halt-and-ask is never needed.
          expect(res.ok).toBe(true);
          expect(cgBillingAttempts).toBe(2);
          expect(gatesCreated().some((id) => id.startsWith('eg-halt'))).toBe(false);
        } else {
          // A session that may still run the old job is never released.
          expect(releases).toEqual([]);
          expect(cgBillingAttempts).toBe(2);
          expect(res).toMatchObject({ ok: false, reason: 'section_aborted' });
        }
      },
    );

    it('keeps halting for a run whose load-meta checkpoint predates the gate', async () => {
      // Replay a load-meta result recorded before laneFailurePolicy existed.
      const step = ctx.step;
      ctx.step = async (name, fn) => {
        const result = await step(name, fn);
        if (name !== 'load-meta' || !result) return result;
        const { laneFailurePolicy: _marker, ...before } = result;
        return before;
      };
      deps.store.getHumanTask = answers({ 'eg-halt': { answer: { decision: 'abort' } } });
      deps.invokeRuntime = failingBilling(1);
      const res = await start();
      expect(res).toMatchObject({ ok: false, reason: 'section_aborted' });
      expect(gatesCreated().some((id) => id.startsWith('eg-lane-retry'))).toBe(false);
    });
  });

  it.each([
    [{ stopped: true }, true],
    [{ stopped: false, notFound: true }, true],
    [{ stopped: false, error: 'throttled' }, false],
  ])(
    'halt-and-ask RETRY releases a dead lane attempt after stopping %o',
    async (stopResult, released) => {
      deps.store.getHumanTask = gateReads({ 'eg-halt': { answer: { decision: 'retry' } } });
      // Round 0 left billing's cg RUNNING under a callback the lane no longer
      // waits on (lane crash / refused duplicate start).
      let staleRow = true;
      const billingCg = planStageInstanceId('aidlc-v2@1', 'cg', 'billing', 1);
      deps.store.getStage = vi.fn(async (_e, stageInstanceId) =>
        staleRow && stageInstanceId === billingCg
          ? { state: 'RUNNING', stageCallbackId: 'cb-stale' }
          : null,
      );
      deps.store.failRunningStageAttempt = vi.fn(async (args) => {
        if (args.stageCallbackId === 'cb-stale') staleRow = false;
        return null;
      });
      deps.stopSession = vi.fn(async () => stopResult);
      let cgBillingAttempts = 0;
      deps.invokeRuntime = makeRuntime(ctx, (payload) => {
        if (payload.command === 'init-ws-start') return { ok: true };
        if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
        if (payload.stageId === 'cg' && payload.unitSlug === 'billing') {
          cgBillingAttempts += 1;
          // The worker cannot claim a row RUNNING under another callback.
          if (cgBillingAttempts === 1 || (staleRow && cgBillingAttempts === 2))
            return { ok: false, state: 'FAILED', reason: 'stage_attempt_conflict' };
        }
        return { ok: true, state: 'SUCCEEDED' };
      });
      await start();
      const releases = deps.store.failRunningStageAttempt.mock.calls
        .map(([args]) => args)
        .filter((args) => args.stageCallbackId === 'cb-stale');
      if (released) {
        expect(releases).toEqual([
          expect.objectContaining({ stageInstanceId: billingCg, runtimeError: 'lane_released' }),
        ]);
        expect(cgBillingAttempts).toBe(2);
      } else {
        // A session that may still run the old job is never released.
        expect(releases).toEqual([]);
        expect(cgBillingAttempts).toBe(3);
      }
    },
  );

  it('halt-and-ask SKIP preserves merged lanes and lets the run continue without the failed unit', async () => {
    deps.store.getHumanTask = gateReads({ 'eg-halt': { answer: { decision: 'skip' } } });
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.stageId === 'cg' && payload.unitSlug === 'billing')
        return { ok: false, state: 'FAILED', reason: 'sensor_blocked' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    // The run reaches SUCCEEDED: auth merged, billing failed-and-skipped, bt ran.
    expect(res.ok).toBe(true);
    expect(stageStarts().map((p) => `${p.stageId}:${p.unitSlug ?? '-'}`)).toContain('bt:-');
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.units.lanes_skipped')).toBe(true);
    expect(eventCalls.find((e) => e.type === 'v2.units.fan_in')?.summary).toContain('1/2');
    expect(
      unitStates.find((unit) => unit.slug === 'billing' && unit.fields?.completionSkip),
    ).toMatchObject({
      fields: {
        completionSkip: {
          humanTaskId: expect.stringMatching(/^eg-halt/),
          planIdentity: expect.any(String),
        },
      },
    });
    expect(eventCalls.find((e) => e.type === 'v2.units.fan_in')?.summary).toContain(
      'explicitly omitted',
    );
  });

  it('AUTONOMOUS wavefront: a failed lane BLOCKS its dependents while independents finish', async () => {
    // 3 units: auth (skeleton), b, c (depends on b). Ladder → autonomous.
    deps.store.getUnitPlan = vi.fn(async () => ({
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'b', dependsOn: [] },
        { slug: 'c', dependsOn: ['b'] },
      ],
      batches: [['auth', 'b'], ['c']],
      skipMatrix: {},
      walkingSkeleton: 'auth',
    }));
    deps.store.getHumanTask = gateReads({
      'eg-ladder': { answer: { mode: 'autonomous' } },
      'eg-halt': { answer: { decision: 'skip' } },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 3, batchCount: 2 };
      if (payload.stageId === 'cg' && payload.unitSlug === 'b')
        return { ok: false, state: 'FAILED', reason: 'sensor_blocked' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    expect(res.ok).toBe(true); // human skipped after the failure
    // c never dispatched a stage — it blocked on b.
    expect(stageStarts().some((p) => p.unitSlug === 'c')).toBe(false);
    const cStates = unitStates.filter((u) => u.slug === 'c').map((u) => u.state);
    expect([...new Set(cStates)]).toEqual(['BLOCKED']);
    expect(unitStates.find((u) => u.slug === 'c' && u.state === 'BLOCKED').fields).toMatchObject({
      blockedOn: 'b',
    });
    // In autonomous mode there is NO batch gate.
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.units.batch_approved')).toBe(false);
    expect(eventCalls.find((e) => e.type === 'v2.units.autonomy_set')?.summary).toContain(
      'autonomous',
    );
  });

  it('AUTONOMOUS wavefront dispatches independent sibling stages concurrently', async () => {
    unitPlanRow = {
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'asset', dependsOn: [] },
        { slug: 'charts', dependsOn: [] },
      ],
      batches: [['auth', 'asset', 'charts']],
      skipMatrix: {},
      walkingSkeleton: 'auth',
      autonomyMode: 'autonomous',
    };
    let releaseWhenChartsStarts;
    const chartsStarted = new Promise((resolve) => {
      releaseWhenChartsStarts = resolve;
    });
    let assetWaitedForCharts = false;
    deps.invokeRuntime = makeRuntime(ctx, async (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') {
        return { ok: true, unitCount: 3, batchCount: 1 };
      }
      if (payload.stageId === 'fd' && payload.unitSlug === 'asset') {
        await chartsStarted;
        assetWaitedForCharts = true;
      }
      if (payload.stageId === 'fd' && payload.unitSlug === 'charts') {
        releaseWhenChartsStarts();
      }
      return { ok: true, state: 'SUCCEEDED' };
    });

    const res = await start();

    expect(res.ok).toBe(true);
    expect(assetWaitedForCharts).toBe(true);
    expect(
      stageStarts().filter(
        (payload) => payload.stageId === 'fd' && ['asset', 'charts'].includes(payload.unitSlug),
      ),
    ).toHaveLength(2);
  });

  it('fan-out overrides on the unit-DAG stage gate re-pick the skeleton and extend the skip matrix (validated)', async () => {
    // Independent units: a dependency-free skeleton override is valid. The
    // overrides ride the units-gen stage's validation gate (the fan-out
    // approval) — there is no separate fan-out engine gate.
    unitPlanRow = {
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'billing', dependsOn: [] },
      ],
      batches: [['auth', 'billing']],
      skipMatrix: {},
    };
    deps.store.getHumanTask = gateReads({
      'eg-validation-si-units-gen': {
        answer: {
          decision: 'approve',
          walkingSkeleton: 'billing',
          // fd is CONDITIONAL (skippable); cg is ALWAYS (must be rejected);
          // 'ghost' is not a unit (must be rejected).
          skipMatrix: { auth: ['fd', 'cg'], ghost: ['fd'] },
        },
      },
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // billing ran FIRST (the overridden skeleton), solo.
    const laneOrder = invokes.filter((p) => p.command === 'init-lane').map((p) => p.unitSlug);
    expect(laneOrder).toEqual(['billing', 'auth']);
    // auth's fd was skipped (valid override), its cg still ran (ALWAYS).
    const authStages = stageStarts()
      .filter((p) => p.unitSlug === 'auth')
      .map((p) => p.stageId);
    expect(authStages).toEqual(['cg']);
    // The frozen decisions were persisted and invalid entries audited.
    expect(deps.store.updateUnitPlanDecisions).toHaveBeenCalledWith(
      expect.objectContaining({ walkingSkeleton: 'billing', skipMatrix: { auth: ['fd'] } }),
    );
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    const invalid = eventCalls.find((e) => e.type === 'v2.units.decisions_invalid');
    expect(invalid?.summary).toContain('cg');
    expect(invalid?.summary).toContain('ghost');
  });

  it('rejects a DEPENDENT unit as the skeleton override (it must run solo first)', async () => {
    // billing depends on auth (the default UNIT_PLAN) → override invalid,
    // the default (auth) stays the skeleton.
    deps.store.getHumanTask = gateReads({
      'eg-validation-si-units-gen': { answer: { decision: 'approve', walkingSkeleton: 'billing' } },
    });
    const res = await start();
    expect(res.ok).toBe(true);
    const laneOrder = invokes.filter((p) => p.command === 'init-lane').map((p) => p.unitSlug);
    expect(laneOrder).toEqual(['auth', 'billing']);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.find((e) => e.type === 'v2.units.decisions_invalid')?.summary).toContain(
      'dependency-free',
    );
  });

  it('the unit-DAG stage gate is REQUIRED (fan-out approval) even without humanValidation, and request-changes re-runs the stage', async () => {
    // units-gen carries no humanValidation flag, yet a section consumes its
    // DAG → the gate opens anyway (A2 rule 2). A rejected round-0 gate is a
    // request-changes: the stage re-runs with the feedback, re-promotes, and
    // the round-1 approval fans out — the run never fails on a reject.
    deps.store.getHumanTask = gateReads({
      'eg-validation-si-units-gen-0': {
        status: 'rejected',
        answer: { decision: 'request-changes', feedback: 'split the auth unit' },
      },
      'eg-validation-si-units-gen-1': { answer: { decision: 'approve' } },
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // The stage ran twice — the revision leg resumed from the answered gate.
    const genRuns = stageStarts().filter((p) => p.stageId === 'units-gen');
    expect(genRuns).toHaveLength(2);
    expect(genRuns[1].resumeFrom).toContain('eg-validation-si-units-gen-0');
    // Promotion re-ran for the re-produced DAG (once per round).
    expect(invokes.filter((p) => p.command === 'promote-units')).toHaveLength(2);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.stage.revision_requested')).toBe(true);
    expect(eventCalls.filter((e) => e.type === 'v2.units.fanout_approved')).toHaveLength(1);
    // Lanes only started after the approval.
    expect(invokes.some((p) => p.command === 'init-lane')).toBe(true);
  });

  it('request-changes on the skeleton gate re-runs the skeleton lane with feedback, then re-asks (never terminal)', async () => {
    deps.store.getHumanTask = gateReads({
      // Revision gate (v1) approves; the round-0 gate requests changes.
      'eg-skeleton-s1-v1': { answer: { decision: 'approve' } },
      'eg-skeleton-s1': {
        answer: { decision: 'request-changes', feedback: 'wire real auth, not a stub' },
      },
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // The skeleton lane ran twice: original + revision (re-init, re-merge).
    expect(invokes.filter((p) => p.command === 'init-lane' && p.unitSlug === 'auth')).toHaveLength(
      2,
    );
    expect(invokes.filter((p) => p.command === 'merge-lane' && p.unitSlug === 'auth')).toHaveLength(
      2,
    );
    // Only the revision restarts the integrated unit's branch from the intent
    // branch (a squash or rebase merge leaves its commits off it).
    expect(
      invokes
        .filter((p) => p.command === 'init-lane' && p.unitSlug === 'auth')
        .map((p) => p.restartFromIntent),
    ).toEqual([undefined, true]);
    // Revision stages resumed from the answered skeleton gate (feedback in).
    const revisionRuns = stageStarts().filter(
      (p) => p.unitSlug === 'auth' && String(p.resumeFrom ?? '').startsWith('eg-skeleton-s1'),
    );
    expect(revisionRuns.length).toBeGreaterThan(0);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.units.skeleton_revision_requested')).toBe(true);
    // Approved on the revision gate; the remaining lane then ran.
    expect(eventCalls.some((e) => e.type === 'v2.units.skeleton_approved')).toBe(true);
    expect(invokes.some((p) => p.command === 'init-lane' && p.unitSlug === 'billing')).toBe(true);
    expect(checkpointInvokes).toHaveLength(6);
  });

  it('request-changes on a batch gate re-runs the batch lanes with feedback, then re-asks (gated mode)', async () => {
    // Ladder answer unparseable → deterministic 'gated'. Wave 1 = billing:
    // round-0 batch gate requests changes; the v1 gate approves.
    deps.store.getHumanTask = gateReads({
      'eg-batch-s1-w1-v1': { answer: { decision: 'approve' } },
      'eg-batch-s1-w1': {
        answer: { decision: 'request-changes', feedback: 'billing misses the refund path' },
      },
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // billing's lane ran twice: original + revision (re-init, re-merge).
    expect(
      invokes.filter((p) => p.command === 'init-lane' && p.unitSlug === 'billing'),
    ).toHaveLength(2);
    expect(
      invokes.filter((p) => p.command === 'merge-lane' && p.unitSlug === 'billing'),
    ).toHaveLength(2);
    // The revision leg resumed from the answered batch gate (feedback in).
    const revisionRuns = stageStarts().filter(
      (p) => p.unitSlug === 'billing' && String(p.resumeFrom ?? '').startsWith('eg-batch-s1-w1'),
    );
    expect(revisionRuns.length).toBeGreaterThan(0);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.some((e) => e.type === 'v2.units.batch_revision_requested')).toBe(true);
    expect(eventCalls.some((e) => e.type === 'v2.units.batch_approved')).toBe(true);
    expect(checkpointInvokes).toHaveLength(6);
  });

  it('an uninterpretable halt-and-ask answer RE-ASKS; the follow-up choice is honored', async () => {
    deps.store.getHumanTask = gateReads({
      'eg-halt-s1-w1-r0-a1': { answer: { decision: 'skip' } },
      'eg-halt-s1-w1-r0': { answer: { decision: 'garbage' } },
    });
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.stageId === 'cg' && payload.unitSlug === 'billing')
        return { ok: false, state: 'FAILED', reason: 'sensor_blocked' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    // The re-asked gate's skip was honored — the run completed without billing.
    expect(res.ok).toBe(true);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(eventCalls.filter((e) => e.type === 'v2.units.halt_reask')).toHaveLength(1);
    expect(eventCalls.find((e) => e.type === 'v2.units.halt_decision')?.summary).toContain('skip');
    expect(eventCalls.some((e) => e.type === 'v2.units.lanes_skipped')).toBe(true);
  });

  it('a pre-set autonomyMode on the UNITPLAN skips the ladder prompt (deterministic resume)', async () => {
    deps.store.getUnitPlan = vi.fn(async () => UNIT_PLAN({ autonomyMode: 'autonomous' }));
    const opened = [];
    deps.store.createHumanTask = vi.fn(async (args) => {
      opened.push(args.humanTaskId);
      return args;
    });
    // Engine gates must actually open (pre-read finds nothing) to observe them.
    deps.store.getHumanTask = vi.fn(async (_e, id) => {
      if (String(id).startsWith('eg-') && !opened.some((o) => o === id)) return null;
      return { status: 'answered' };
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // The unit-DAG stage's validation gate (fan-out approval) + skeleton gate
    // opened; NO ladder gate, NO batch gates.
    expect(opened.some((id) => id.startsWith('eg-validation-si-units-gen'))).toBe(true);
    expect(opened.some((id) => id.startsWith('eg-skeleton'))).toBe(true);
    expect(opened.some((id) => id.startsWith('eg-ladder'))).toBe(false);
    expect(opened.some((id) => id.startsWith('eg-batch'))).toBe(false);
  });
});

// ── WP6: conflict-resolution stage wiring (docs/v2-parallel.md) ──────────────

describe('WP6 — merge conflict → resolution stage → retry → halt on repeat failure', () => {
  let unitStates;
  beforeEach(() => {
    unitStates = [];
    deps.loadPlan = vi.fn(async () => SECTION_PLAN());
    deps.store.getUnitPlan = vi.fn(async () => UNIT_PLAN());
    deps.store.createHumanTask = vi.fn(async (args) => args);
    deps.store.updateUnitPlanDecisions = vi.fn(async () => ({}));
    deps.store.updateUnitState = vi.fn(async (args) => {
      unitStates.push(`${args.slug}:${args.state}`);
      return { slug: args.slug, state: args.state };
    });
    deps.store.putStage = vi.fn(async (args) => args);
    deps.store.getStage = vi.fn(async () => null);
  });

  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

  it('one conflicted lane: resolve-conflict runs in the LANE session, the merge retry lands, lane MERGED', async () => {
    let authMerges = 0;
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.command === 'merge-lane' && payload.unitSlug === 'auth') {
        authMerges += 1;
        if (authMerges === 1)
          return {
            ok: false,
            reason: 'merge_conflict',
            conflicts: ['o/r:shared.txt'],
            detail: 'o/r: conflict',
          };
        return { ok: true };
      }
      if (payload.command === 'resolve-conflict')
        return { ok: true, unitSlug: payload.unitSlug, resolvedFiles: ['o/r:shared.txt'] };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    expect(res.ok).toBe(true);
    // Dispatch order for auth: merge (conflict) → resolve → merge retry.
    const authOps = invokes
      .map((p, i) => ({ p, s: sessions[i] }))
      .filter(
        ({ p }) => ['merge-lane', 'resolve-conflict'].includes(p.command) && p.unitSlug === 'auth',
      );
    expect(authOps.map(({ p }) => p.command)).toEqual([
      'merge-lane',
      'resolve-conflict',
      'merge-lane',
    ]);
    // The resolution runs in the LANE session; merges in the intent session.
    expect(authOps[1].s).toBe('aidlc-intent-i1-s1-auth'.padEnd(33, '0'));
    expect(authOps[0].s).toBe('aidlc-intent-i1'.padEnd(33, '0'));
    // The resolution payload carries everything the command needs.
    expect(authOps[1].p).toMatchObject({
      unitSlug: 'auth',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/i1',
      sectionIndex: 1,
      requestedCli: 'kiro',
    });
    // Lane still ended MERGED; the conflict is on the audit trail.
    expect(unitStates.filter((s) => s.startsWith('auth:'))).toEqual([
      'auth:RUNNING',
      'auth:MERGING',
      'auth:MERGED',
    ]);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(
      eventCalls.find((e) => e.type === 'v2.unit.conflict' && e.unitSlug === 'auth')?.summary,
    ).toContain('shared.txt');
  });

  it('a failed resolution does NOT retry the merge — it escalates to halt-and-ask (human gate on repeat failure)', async () => {
    deps.store.getHumanTask = vi.fn(async (_e, id) =>
      String(id).startsWith('eg-halt')
        ? { status: 'answered', answer: { decision: 'abort' } }
        : { status: 'answered' },
    );
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') return { ok: true };
      if (payload.command === 'promote-units') return { ok: true, unitCount: 2, batchCount: 2 };
      if (payload.command === 'merge-lane' && payload.unitSlug === 'auth')
        return { ok: false, reason: 'merge_conflict', conflicts: ['o/r:shared.txt'] };
      if (payload.command === 'resolve-conflict')
        return { ok: false, reason: 'markers_remain', remaining: ['shared.txt'] };
      return { ok: true, state: 'SUCCEEDED' };
    });
    const res = await start();
    expect(res).toMatchObject({ ok: false, reason: 'section_aborted' });
    // Exactly ONE merge attempt + ONE resolution attempt — no blind retries.
    const authCmds = invokes
      .filter(
        (p) => p.unitSlug === 'auth' && ['merge-lane', 'resolve-conflict'].includes(p.command),
      )
      .map((p) => p.command);
    expect(authCmds).toEqual(['merge-lane', 'resolve-conflict']);
    // The lane failure carries the RESOLUTION verdict (full traceability).
    expect(unitStates.filter((s) => s.startsWith('auth:'))).toEqual([
      'auth:RUNNING',
      'auth:MERGING',
      'auth:FAILED',
    ]);
    const eventCalls = deps.store.appendEvent.mock.calls.map((c) => c[0]);
    expect(
      eventCalls.find((e) => e.type === 'v2.unit.failed' && e.unitSlug === 'auth')?.summary,
    ).toContain('markers_remain');
    expect(eventCalls.some((e) => e.type === 'v2.units.halt_decision')).toBe(true);
  });
});

// ── WP6: PR at fan-in (intent-pr strategy) ───────────────────────────────────

describe('WP6 — PR opened on SUCCEEDED (intent-pr)', () => {
  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
  const events = () => deps.store.appendEvent.mock.calls.map((c) => c[0]);

  it('counts only current-plan units in the final PR summary, retaining older rows', async () => {
    const rows = [
      { slug: 'auth', state: 'MERGED' },
      { slug: 'billing', state: 'MERGED' },
      { slug: 'retired-plan-unit', state: 'PENDING' },
    ];
    deps.store.listUnits.mockResolvedValue(rows);
    deps.store.getUnitPlan = vi.fn(async () => UNIT_PLAN());
    expect((await start()).ok).toBe(true);
    const body = deps.openPr.mock.calls[0][0].body;
    expect(body).toContain('2 total, 2 integrated into the intent branch');
    expect(body).not.toContain('retired-plan-unit');
    expect(rows).toHaveLength(3);
  });

  it('opens one PR per repo from the intent branch with execution provenance in the body', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      title: 'Bookstore API',
      prStrategy: 'intent-pr',
      repos: ['o/r', 'o/web'],
    }));
    deps.store.listUnits = vi.fn(async () => [
      { slug: 'auth', state: 'MERGED' },
      { slug: 'billing', state: 'MERGED' },
    ]);
    deps.applicationUrl = 'https://aidlc.example.test/';
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    // One provider call per repo, with the intent branch + base + provenance.
    expect(deps.openPr).toHaveBeenCalledTimes(2);
    expect(deps.openPr.mock.calls[0][0]).toMatchObject({
      projectId: 'p1',
      gitProvider: 'github',
      repoId: 'o/r',
      branch: 'aidlc/i1',
      baseBranch: 'main',
      title: 'Bookstore API',
    });
    // One creation attempt per orchestrator run (the run's ownership token).
    const claim = deps.store.updateExecution.mock.calls
      .map((c) => c[0])
      .find((c) => c.orchestratorRunId);
    expect(deps.openPr.mock.calls[0][0].attemptKey).toBe(`i1:${claim.orchestratorRunId}`);
    expect(deps.openPr.mock.calls[0][0].body).toContain(
      'created by [AI-DLC](https://aidlc.example.test/space/p1/intent/i1)',
    );
    expect(deps.openPr.mock.calls[0][0].body).toContain('strategy: intent-pr');
    expect(deps.openPr.mock.calls[0][0].body).toContain('2 total, 2 integrated');
    const opened = events().filter((e) => e.type === 'v2.pr.opened');
    expect(opened).toHaveLength(2);
    expect(opened[0].summary).toContain('https://github.com/o/r/pull/7');
  });

  it.each([
    [true, '[ABC-12] Bookstore API'],
    [false, 'Bookstore API'],
  ])('with prTitleTrackerKey %s, titles the PR %s', async (prTitleTrackerKey, title) => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      title: 'Bookstore API',
      prStrategy: 'intent-pr',
      repos: ['o/r'],
      source: {
        bindingId: 'b1',
        provider: 'jira-cloud',
        resourceType: 'issue',
        resourceId: 'ABC-12',
      },
    }));
    deps.prTitleTrackerKey = prTitleTrackerKey;
    deps.openPr = vi.fn(async () => ({ prUrl: 'https://example.test/pr/1', prNumber: 1 }));
    await start();
    expect(deps.openPr.mock.calls[0][0].title).toBe(title);
  });
  it.each([
    [true, 'feat(api): add the export endpoint [ABC-12]'],
    [false, 'feat(api): add the export endpoint'],
  ])(
    'with a described commit and prTitleTrackerKey %s, titles the PR %s',
    async (prTitleTrackerKey, title) => {
      deps.store.getExecution = vi.fn(async () => ({
        ...META,
        title: 'Bookstore API',
        prStrategy: 'intent-pr',
        repos: ['o/r'],
        source: {
          bindingId: 'b1',
          provider: 'jira-cloud',
          resourceType: 'issue',
          resourceId: 'ABC-12',
        },
      }));
      deps.store.listStages = vi.fn(async () => [
        {
          sk: 'STAGE#si-code',
          commitDescription: {
            descriptionId: 'd1',
            type: 'feat',
            scope: 'api',
            summary: 'add the export endpoint',
            breaking: false,
            committedRepos: ['o/r'],
          },
        },
      ]);
      deps.prTitleTrackerKey = prTitleTrackerKey;
      deps.openPr = vi.fn(async () => ({ prUrl: 'https://example.test/pr/1', prNumber: 1 }));
      await start();
      expect(deps.openPr.mock.calls[0][0].title).toBe(title);
    },
  );

  it('a relaunch of the same intent is a new PR creation attempt', async () => {
    // Rewind/repair relaunch the SAME execution id under a new run id. The PR
    // a reviewer closed meanwhile must not be replayed by a reused
    // idempotency key (CodeCommit returns the original, closed PR for it).
    deps.openPr = vi.fn(async () => ({ prUrl: 'https://example.test/pr/1', prNumber: 1 }));
    await start();
    ctx = makeCtx();
    deps.invokeRuntime = makeRuntime(ctx, okScript);
    await start();
    const keys = deps.openPr.mock.calls.map((c) => c[0].attemptKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^i1:run-/);
    expect(keys[1]).toMatch(/^i1:run-/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('dispatches record-pr to the runtime with the structured PR data for each opened PR', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      repos: ['o/r', 'o/web'],
      baseBranch: 'main',
    }));
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    const recordCall = invokes.find((p) => p.command === 'record-pr');
    expect(recordCall).toBeTruthy();
    expect(recordCall).toMatchObject({ intentId: 'i1', executionId: 'i1', projectId: 'p1' });
    expect(recordCall.prs).toHaveLength(2);
    expect(recordCall.prs[0]).toMatchObject({
      repoId: 'o/r',
      provider: 'github',
      prUrl: 'https://github.com/o/r/pull/7',
      prNumber: 7,
      branch: 'aidlc/i1',
      baseBranch: 'main',
    });
  });

  it('publishes final PR delivery for tracker-originated intents', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      title: 'Bookstore API',
      source: {
        bindingId: 'tb1',
        provider: 'github-issues',
        instance: 'public',
        resourceId: '42',
        resourceUrl: 'https://github.com/o/r/issues/42',
      },
    }));
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));

    const res = await start();

    expect(res.ok).toBe(true);
    expect(deps.store.putTrackerSync).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: 'i1',
        projectId: 'p1',
        intentId: 'i1',
        intentTitle: 'Bookstore API',
        source: expect.objectContaining({ bindingId: 'tb1', resourceId: '42' }),
        pullRequests: [
          expect.objectContaining({
            provider: 'github',
            repoId: 'owner/repo',
            prNumber: 7,
          }),
        ],
      }),
    );
  });

  it('adds a native closing reference to final PRs from a repository issue', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      source: {
        bindingId: 'tb1',
        provider: 'github-issues',
        instance: 'public',
        resourceId: '42',
        resourceUrl: 'https://github.com/owner/repo/issues/42',
      },
    }));
    deps.openPr = vi.fn(async () => ({
      prUrl: 'https://github.com/owner/repo/pull/7',
      prNumber: 7,
    }));

    await start();

    expect(deps.openPr.mock.calls[0][0].body.trim().endsWith('Closes #42')).toBe(true);
  });

  it.each([
    ['git.example.org', 'Closes #42'],
    ['gitlab.com', 'Related issue: [#42](https://gitlab.com/group/web/-/issues/42)'],
  ])('references an issue on %s from a self-managed merge request', async (host, reference) => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      repos: ['gitlab:git.example.org/group/web'],
      gitProvider: 'gitlab',
      source: {
        provider: 'gitlab-issues',
        resourceId: '42',
        resourceUrl: `https://${host}/group/web/-/issues/42`,
      },
    }));
    await start();
    expect(deps.openPr.mock.calls[0][0].body.trim().endsWith(reference)).toBe(true);
  });

  it('links Jira tasks without claiming the PR will close them', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      source: {
        bindingId: 'tb-jira',
        provider: 'jira-cloud',
        instance: 'cloud-1',
        resourceId: 'PROJ-42',
        resourceUrl: 'https://acme.atlassian.net/browse/PROJ-42',
      },
    }));
    deps.openPr = vi.fn(async () => ({
      prUrl: 'https://github.com/owner/repo/pull/7',
      prNumber: 7,
    }));

    await start();

    const body = deps.openPr.mock.calls[0][0].body;
    expect(body).toContain('Related task: [PROJ-42](https://acme.atlassian.net/browse/PROJ-42)');
    expect(body).not.toContain('Closes PROJ-42');
  });

  it('emits v2.pr.recorded after a successful record-pr (so the UI refetches live)', async () => {
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    expect(events().some((e) => e.type === 'v2.pr.recorded')).toBe(true);
  });

  it('records the retargeted base when the provider retargets an invalid base', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, repos: ['o/r'], baseBranch: 'gone' }));
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
      // The requested base was invalid; the provider retargeted to the default.
      retargetedBase: 'main',
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    const recordCall = invokes.find((p) => p.command === 'record-pr');
    expect(recordCall.prs[0]).toMatchObject({ repoId: 'o/r', baseBranch: 'main' });
  });

  it('does NOT dispatch record-pr when no PR opened (skipped)', async () => {
    deps.comparePrBranches = vi.fn(async () => ({ status: 'identical', base: 'main' }));
    deps.openPr = vi.fn(async () => ({ skipped: true, reason: 'no_changes' }));
    const res = await start();
    expect(res.ok).toBe(true);
    expect(invokes.find((p) => p.command === 'record-pr')).toBeUndefined();
  });

  it('a failed record-pr dispatch never un-succeeds the run', async () => {
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));
    const realRuntime = deps.invokeRuntime;
    deps.invokeRuntime = vi.fn(async (payload, sessionId) => {
      if (payload.command === 'record-pr') throw new Error('runtime cold');
      return realRuntime(payload, sessionId);
    });
    const res = await start();
    expect(res.ok).toBe(true);
  });

  it('resolves each repo base branch from the per-repo baseBranches map, falling back to the legacy single baseBranch', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      repos: ['o/r', 'o/web'],
      baseBranch: 'main',
      baseBranches: { 'o/web': 'develop' },
    }));
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    expect(deps.openPr.mock.calls[0][0]).toMatchObject({ repoId: 'o/r', baseBranch: 'main' });
    expect(deps.openPr.mock.calls[1][0]).toMatchObject({ repoId: 'o/web', baseBranch: 'develop' });
  });

  it('names skipped/unmerged units in the PR body (honest partial delivery)', async () => {
    deps.store.listUnits = vi.fn(async () => [
      { slug: 'auth', state: 'MERGED' },
      { slug: 'billing', state: 'FAILED', failureReason: 'merge-lane: markers_remain' },
      { slug: 'checkout', state: 'BLOCKED' },
    ]);
    deps.openPr = vi.fn(async () => ({ prUrl: 'https://x/pr/1', prNumber: 1 }));
    await start();
    const body = deps.openPr.mock.calls[0][0].body;
    expect(body).toContain('3 total, 1 integrated');
    expect(body).toContain('unit `billing` NOT integrated (FAILED: merge-lane: markers_remain)');
    expect(body).toContain('unit `checkout` NOT integrated (BLOCKED)');
  });

  it('an identical branch records v2.pr.skipped without calling the provider create API', async () => {
    deps.comparePrBranches = vi.fn(async () => ({ status: 'identical', base: 'main' }));
    deps.openPr = vi.fn();
    const res = await start();
    expect(res.ok).toBe(true);
    expect(deps.openPr).not.toHaveBeenCalled();
    const skipped = events().find((e) => e.type === 'v2.pr.skipped');
    expect(skipped?.summary).toContain('no changes');
  });

  it('a provider failure / guard conflict never un-succeeds the run — loud events only', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, repos: ['o/r', 'o/web'] }));
    deps.openPr = vi
      .fn()
      .mockResolvedValueOnce({
        conflict: true,
        error: 'unmerged branches',
        unmergedBranches: ['x'],
      })
      .mockRejectedValueOnce(new Error('provider 500'));
    const res = await start();
    expect(res).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    const failed = events().filter((e) => e.type === 'v2.pr.failed');
    expect(failed).toHaveLength(2);
    expect(failed[0].summary).toContain('unmerged branches');
    expect(failed[1].summary).toContain('provider 500');
  });

  it('a no-changes result records v2.pr.skipped (v1 semantics preserved)', async () => {
    deps.openPr = vi.fn(async () => ({ skipped: true, reason: 'no_changes' }));
    const res = await start();
    expect(res.ok).toBe(true);
    expect(events().some((e) => e.type === 'v2.pr.skipped')).toBe(true);
  });

  // ── PR-time verification (the 2026-07 "no changes" lost-work incident) ─────

  it('a missing head branch is v2.pr.failed ("never pushed"), NOT a benign skip', async () => {
    deps.comparePrBranches = vi.fn(async () => ({ status: 'missing_head', base: 'main' }));
    deps.openPr = vi.fn();
    const res = await start();
    expect(res.ok).toBe(true); // PR problems never un-succeed the run
    expect(deps.openPr).not.toHaveBeenCalled();
    const failed = events().find((e) => e.type === 'v2.pr.failed');
    expect(failed?.summary).toContain('does not exist on the remote');
    expect(failed?.summary).toContain('never pushed');
    expect(events().some((e) => e.type === 'v2.pr.skipped')).toBe(false);
  });

  it('an identical branch WITH recorded engine push failures is v2.pr.failed (likely lost work)', async () => {
    deps.comparePrBranches = vi.fn(async () => ({ status: 'identical', base: 'main' }));
    deps.store.listEvents = vi.fn(async () => [
      {
        eventType: 'v2.git.push_failed',
        summary: 'Engine push failed for code-generation: owner/repo (commit_failed: ENOSPC)',
      },
    ]);
    deps.openPr = vi.fn();
    const res = await start();
    expect(res.ok).toBe(true);
    expect(deps.openPr).not.toHaveBeenCalled();
    const failed = events().find((e) => e.type === 'v2.pr.failed');
    expect(failed?.summary).toContain('no commits ahead of main');
    expect(failed?.summary).toContain('push FAILURES');
    expect(failed?.summary).toContain('likely lost work');
  });

  it('an identical branch with NO recorded repo work stays a benign v2.pr.skipped', async () => {
    deps.comparePrBranches = vi.fn(async () => ({ status: 'identical', base: 'main' }));
    deps.store.listEvents = vi.fn(async () => [
      { eventType: 'v2.stage.succeeded', summary: 'Stage a succeeded' },
    ]);
    deps.openPr = vi.fn();
    const res = await start();
    expect(res.ok).toBe(true);
    expect(deps.openPr).not.toHaveBeenCalled();
    const skipped = events().find((e) => e.type === 'v2.pr.skipped');
    expect(skipped?.summary).toContain('no changes');
    expect(events().some((e) => e.type === 'v2.pr.failed')).toBe(false);
  });

  it('an ahead branch passes the pre-check and opens the PR normally', async () => {
    deps.comparePrBranches = vi.fn(async () => ({ status: 'ahead', aheadBy: 3, base: 'main' }));
    deps.openPr = vi.fn(async () => ({ prUrl: 'https://x/pr/9', prNumber: 9 }));
    const res = await start();
    expect(res.ok).toBe(true);
    expect(deps.openPr).toHaveBeenCalledTimes(1);
    expect(events().some((e) => e.type === 'v2.pr.opened')).toBe(true);
  });

  it('an unavailable comparison (throw) falls through to the PR call — never a new block', async () => {
    deps.comparePrBranches = vi.fn(async () => {
      throw new Error('compare 500');
    });
    deps.openPr = vi.fn(async () => ({ prUrl: 'https://x/pr/9', prNumber: 9 }));
    const res = await start();
    expect(res.ok).toBe(true);
    expect(deps.openPr).toHaveBeenCalledTimes(1);
    expect(events().some((e) => e.type === 'v2.pr.opened')).toBe(true);
  });

  it("the provider's own no_changes skip is overridden to v2.pr.failed when the run recorded engine pushes", async () => {
    // Compare unavailable (unknown) so the provider verdict is the only signal.
    deps.comparePrBranches = vi.fn(async () => ({ status: 'unknown' }));
    deps.store.listEvents = vi.fn(async () => [
      {
        eventType: 'v2.git.pushed',
        summary: 'Engine committed + pushed work for code-generation (owner/repo@abc12345)',
      },
    ]);
    deps.openPr = vi.fn(async () => ({ skipped: true, reason: 'no_changes' }));
    const res = await start();
    expect(res.ok).toBe(true);
    const failed = events().find((e) => e.type === 'v2.pr.failed');
    expect(failed?.summary).toContain('likely lost work');
    expect(events().some((e) => e.type === 'v2.pr.skipped')).toBe(false);
  });

  it('a provider head_missing failure result records v2.pr.failed with the detail', async () => {
    deps.openPr = vi.fn(async () => ({
      failed: true,
      reason: 'head_missing',
      error:
        'Head branch "aidlc/i1" does not exist on the remote — the intent branch was never pushed',
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    const failed = events().find((e) => e.type === 'v2.pr.failed');
    expect(failed?.summary).toContain('head_missing');
    expect(failed?.summary).toContain('never pushed');
  });

  it('git activity attribution is PER REPO — a push failure in one repo does not poison the other', async () => {
    deps.store.getExecution = vi.fn(async () => ({ ...META, repos: ['o/r', 'o/web'] }));
    deps.comparePrBranches = vi.fn(async () => ({ status: 'identical', base: 'main' }));
    deps.store.listEvents = vi.fn(async () => [
      {
        eventType: 'v2.git.push_failed',
        summary: 'Engine push failed for code-generation: o/r (commit_failed)',
      },
    ]);
    deps.openPr = vi.fn();
    const res = await start();
    expect(res.ok).toBe(true);
    const failed = events().filter((e) => e.type === 'v2.pr.failed');
    const skipped = events().filter((e) => e.type === 'v2.pr.skipped');
    expect(failed).toHaveLength(1);
    expect(failed[0].summary).toContain('o/r');
    expect(skipped).toHaveLength(1);
    expect(skipped[0].summary).toContain('o/web');
  });
});

describe('credential-free runtime payloads', () => {
  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);

  it('never sends source-control credential fields to AgentCore', async () => {
    const result = await start();
    expect(result.ok).toBe(true);
    for (const payload of invokes) {
      expect(payload).not.toHaveProperty('gitToken');
      expect(payload).not.toHaveProperty('accessToken');
      expect(payload).not.toHaveProperty('refreshToken');
      expect(payload).not.toHaveProperty('credential');
    }
  });

  it('uses the snapshotted starter as git author on every git-backed dispatch', async () => {
    const author = { name: 'Jane Starter', email: 'jane@example.com' };
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      starterName: author.name,
      starterEmail: author.email,
    }));
    const result = await start();
    expect(result.ok).toBe(true);
    const gitPayloads = invokes.filter((payload) =>
      ['init-ws-start', 'run-stage-start'].includes(payload.command),
    );
    expect(gitPayloads.length).toBeGreaterThan(0);
    for (const payload of gitPayloads) expect(payload.gitAuthor).toEqual(author);
  });

  it('omits gitAuthor when no starter identity was snapshotted', async () => {
    const result = await start();
    expect(result.ok).toBe(true);
    for (const payload of invokes) expect(payload).not.toHaveProperty('gitAuthor');
  });
});

describe('gateway grant retirement by jti', () => {
  const start = () =>
    __durableHandler({ action: 'start', intentId: 'i1', executionId: 'i1' }, ctx, deps);
  const grantIdOf = (payload) => payload.gatewayGrant?.split(':')[2] ?? null;
  const allPayloads = () => [...invokes, ...checkpointInvokes];
  const claimedRunId = () =>
    deps.store.updateExecution.mock.calls.map(([c]) => c).find((c) => c.orchestratorRunId)
      ?.orchestratorRunId;
  let order;
  beforeEach(() => {
    order = [];
    // Engine commands get execution grants only when engine data is enabled.
    deps.engineData = true;
    deps.issueGatewayGrant = vi.fn(async (scope, options) => {
      const id = options?.randomId?.() ?? 'unpinned';
      order.push(`issue:${scope.mode}:${id}`);
      return `gw:${scope.mode}:${id}`;
    });
    deps.retireGatewayGrant = vi.fn(async ({ grantId }) => {
      order.push(`retire:${grantId}`);
      return { retired: true, alreadyRetired: false };
    });
    deps.awaitGrantIssuance = vi.fn(async () => {
      order.push('await-issuance');
      return { retiredAt: null, waitedMs: 0, bounded: false };
    });
    deps.store.addPendingGrantRetirements = vi.fn(async ({ grantIds }) => {
      order.push(`pending:${grantIds.join(',')}`);
      return grantIds;
    });
    deps.store.clearPendingGrantRetirements = vi.fn(async ({ grantIds }) => grantIds);
    deps.store.failStageAttemptForGrantRetirement = vi.fn(async () => ({ state: 'FAILED' }));
    const updateExecution = deps.store.updateExecution;
    deps.store.updateExecution = vi.fn(async (input) => {
      if (input.status) order.push(`status:${input.status}`);
      return updateExecution(input);
    });
  });
  const stageRetirements = () =>
    deps.retireGatewayGrant.mock.calls.map(([r]) => r).filter((r) => r.stageId);

  it('retires each stage grant when its callback arrives, before the next stage starts', async () => {
    const res = await start();
    expect(res.ok).toBe(true);
    const starts = stageStarts();
    const [a, b] = starts.map(grantIdOf);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(b).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
    expect(stageRetirements()).toEqual([
      {
        grantId: a,
        executionId: 'i1',
        stageId: 'a',
        stageCallbackId: starts[0].stageCallbackId,
        outcome: 'SUCCEEDED',
      },
      {
        grantId: b,
        executionId: 'i1',
        stageId: 'b',
        stageCallbackId: starts[1].stageCallbackId,
        outcome: 'SUCCEEDED',
      },
    ]);
    expect(order.indexOf(`retire:${a}`)).toBeLessThan(order.indexOf(`issue:stage:${b}`));
  });

  it('retires every synchronous command grant right after the command returns', async () => {
    deps.openPr = vi.fn(async ({ repoId }) => ({
      prUrl: `https://github.com/${repoId}/pull/7`,
      prNumber: 7,
    }));
    const res = await start();
    expect(res.ok).toBe(true);
    const sync = allPayloads().filter((p) => p.command !== 'run-stage-start' && p.gatewayGrant);
    expect(sync.map((p) => p.command)).toEqual(
      expect.arrayContaining(['init-ws-start', 'create-workflow-checkpoint', 'record-pr']),
    );
    for (const payload of sync) {
      const id = grantIdOf(payload);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      // Issued, then retired before anything else is signed.
      const issued = order.indexOf(`issue:execution:${id}`);
      expect(order[issued + 1]).toBe(`retire:${id}`);
    }
    expect(new Set(sync.map(grantIdOf)).size).toBe(sync.length);
    // The init-ws-start probe reads nothing, so it is sent without a grant.
    const probe = deps.invokeRuntime.mock.calls.map(([p]) => p).find(isInitProbe);
    expect(probe).toBeDefined();
    expect(probe).not.toHaveProperty('gatewayGrant');
    expect(deps.retireGatewayGrant).toHaveBeenCalledWith({
      grantId: grantIdOf(sync.find((p) => p.command === 'init-ws-start')),
      executionId: 'i1',
      outcome: 'returned',
    });
    // Every grant the run signed is retired by jti; nothing is left to an
    // execution-level write, and the run never writes one.
    const issuedIds = order.filter((e) => e.startsWith('issue:')).map((e) => e.split(':')[2]);
    const retiredIds = deps.retireGatewayGrant.mock.calls.map(([r]) => r.grantId);
    expect(new Set(retiredIds)).toEqual(new Set(issuedIds));
    expect(issuedIds).not.toContain('unpinned');
    expect(order.at(-1)).toMatch(/^retire:/);
  });

  it('retires a synchronous grant when its command throws, then fails the run', async () => {
    deps.invokeRuntime = makeRuntime(ctx, (payload) => {
      if (payload.command === 'init-ws-start') throw new Error('AgentCore 500');
      return okScript(payload);
    });
    const res = await start();
    expect(res).toMatchObject({ ok: false, reason: 'orchestrator_error' });
    const initWs = invokes.find((p) => p.command === 'init-ws-start');
    expect(deps.retireGatewayGrant).toHaveBeenCalledWith({
      grantId: grantIdOf(initWs),
      executionId: 'i1',
      outcome: 'error',
    });
    expect(order.indexOf(`retire:${grantIdOf(initWs)}`)).toBeLessThan(
      order.indexOf('status:FAILED'),
    );
  });

  it('re-signs the same jti when a synchronous step is re-driven, and retires it once', async () => {
    const step = ctx.step;
    ctx.step = async (name, fn, options) => {
      if (name === 'init-ws-dispatch') await fn();
      return step(name, fn, options);
    };
    await start();
    const ids = invokes.filter((p) => p.command === 'init-ws-start').map(grantIdOf);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect(deps.retireGatewayGrant.mock.calls.filter(([r]) => r.grantId === ids[0])).toHaveLength(
      1,
    );
  });

  it('retires the parked leg and gives the resume leg a fresh jti', async () => {
    deps.store.getExecution
      .mockResolvedValueOnce(META)
      .mockResolvedValue({ ...META, pendingHumanTaskId: 'h1' });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) => {
      if (n === 1) return { ok: true };
      if (n === 2) return { ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' };
      return { ok: true, state: 'SUCCEEDED' };
    });
    expect((await start()).ok).toBe(true);
    const [parked, resumed] = stageStarts();
    expect(resumed.resumeFrom).toBe('h1');
    expect(grantIdOf(resumed)).not.toBe(grantIdOf(parked));
    expect(stageRetirements().map((r) => [r.grantId, r.outcome])).toEqual([
      [grantIdOf(parked), 'WAITING_FOR_HUMAN'],
      [grantIdOf(resumed), 'SUCCEEDED'],
    ]);
    expect(order.indexOf(`retire:${grantIdOf(parked)}`)).toBeLessThan(
      order.indexOf(`issue:stage:${grantIdOf(resumed)}`),
    );
  });

  it('re-signs the same jti when the dispatch step is re-driven, and retires it once', async () => {
    const step = ctx.step;
    ctx.step = async (name, fn, options) => {
      if (name === 'run-a') await fn();
      return step(name, fn, options);
    };
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    deps.invokeRuntime = makeRuntime(ctx, (payload, n) =>
      n === 1 ? { ok: true } : { ok: true, state: 'SUCCEEDED' },
    );
    await start();
    const ids = stageStarts().map(grantIdOf);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect(stageRetirements()).toEqual([expect.objectContaining({ grantId: ids[0] })]);
  });

  it.each([
    ['a FAILED verdict', { ok: false, state: 'FAILED', reason: 'boom' }, 'FAILED'],
    ['a refused dispatch', null, 'FAILED'],
  ])('retires the grant on %s', async (_label, verdict, outcome) => {
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    const runtime = makeRuntime(ctx, (payload, n) => (n === 1 ? { ok: true } : verdict));
    deps.invokeRuntime = verdict
      ? runtime
      : vi.fn(async (payload, ...rest) =>
          payload.command === 'run-stage-start'
            ? (invokes.push(payload), { ok: false, reason: 'job_already_running' })
            : runtime(payload, ...rest),
        );
    await start();
    const [attempt] = stageStarts();
    expect(deps.retireGatewayGrant).toHaveBeenCalledWith(
      expect.objectContaining({ grantId: grantIdOf(attempt), outcome }),
    );
  });

  it('retires the stage grant when the dispatch itself throws', async () => {
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    const runtime = makeRuntime(ctx, okScript);
    deps.invokeRuntime = vi.fn(async (payload, ...rest) => {
      if (payload.command === 'run-stage-start') {
        invokes.push(payload);
        throw new Error('socket hang up');
      }
      return runtime(payload, ...rest);
    });
    const res = await start();
    expect(res).toMatchObject({ ok: false, reason: 'orchestrator_error' });
    const [attempt] = stageStarts();
    expect(stageRetirements()).toEqual([
      expect.objectContaining({ grantId: grantIdOf(attempt), outcome: 'FAILED' }),
    ]);
    expect(order.indexOf(`retire:${grantIdOf(attempt)}`)).toBeLessThan(
      order.indexOf('status:FAILED'),
    );
  });

  it('retries a failed jti retirement and settles the stage only once it lands', async () => {
    const attempts = [];
    ctx.step = retryingStep(ctx, attempts);
    let failures = 2;
    deps.retireGatewayGrant = vi.fn(async ({ grantId, stageId }) => {
      if (stageId && failures-- > 0) {
        throw Object.assign(new Error('throttled'), {
          name: 'ProvisionedThroughputExceededException',
        });
      }
      order.push(`retire:${grantId}`);
      return { retired: true, alreadyRetired: false };
    });
    deps.loadPlan.mockResolvedValue({ valid: true, plan: { stages: [{ stageId: 'a' }] } });
    expect(await start()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    expect(stageRetirements()).toHaveLength(3);
    expect(attempts.map((a) => [a.name, a.attempt, a.decision.shouldRetry])).toEqual([
      ['retire-grant-a', 1, true],
      ['retire-grant-a', 2, true],
    ]);
    // Bounded exponential backoff.
    expect(attempts[0].decision.delay.seconds).toBeGreaterThanOrEqual(2);
    expect(attempts[1].decision.delay.seconds).toBeGreaterThanOrEqual(5);
    expect(deps.store.addPendingGrantRetirements).not.toHaveBeenCalled();
  });

  it.each(['SUCCEEDED', 'WAITING_FOR_HUMAN'])(
    'fails a %s stage attempt, its row and the run when the jti retirement exhausts its retries',
    async (verdict) => {
      const { Logger } = await import('@aws-lambda-powertools/logger');
      const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      const attempts = [];
      ctx.step = retryingStep(ctx, attempts);
      deps.retireGatewayGrant = vi.fn(async ({ grantId, stageId }) => {
        if (stageId) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
        order.push(`retire:${grantId}`);
        return { retired: true };
      });
      deps.invokeRuntime = makeRuntime(ctx, (payload) =>
        payload.command === 'run-stage-start'
          ? { ok: true, state: verdict, ...(verdict === 'SUCCEEDED' ? {} : { humanTaskId: 'h1' }) }
          : okScript(payload),
      );
      try {
        const res = await start();
        expect(res).toMatchObject({ ok: false, reason: 'stage_failed' });
        expect(res.detail).toContain('gateway_grant_retirement_failed');
        expect(stageRetirements()).toHaveLength(GATEWAY_GRANT_RETIREMENT_RETRY_ATTEMPTS);
        expect(attempts.at(-1).decision.shouldRetry).toBe(false);
        // Stage b never started: the run did not advance past settle().
        expect(stageStarts().map((p) => p.stageId)).toEqual(['a']);
        const [attempt] = stageStarts();
        // The worker's own verdict on the row is overridden, fenced by this
        // attempt's callback id and run.
        expect(deps.store.failStageAttemptForGrantRetirement).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            executionId: 'i1',
            stageCallbackId: attempt.stageCallbackId,
            orchestratorRunId: claimedRunId(),
            runtimeError: 'gateway_grant_retirement_failed',
          }),
        );
        // The unretired jti is on META before the run is reported FAILED.
        expect(order.indexOf(`pending:${grantIdOf(attempt)}`)).toBeGreaterThan(-1);
        expect(order.indexOf(`pending:${grantIdOf(attempt)}`)).toBeLessThan(
          order.indexOf('status:FAILED'),
        );
        expect(log).toHaveBeenCalledWith(
          'gateway grant retirement failed after retries',
          expect.objectContaining({
            code: 'GATEWAY_GRANT_RETIREMENT_FAILED',
            metric: 'GatewayGrantRetirementFailed',
            value: 1,
            stageId: 'a',
            error: 'AccessDeniedException',
          }),
        );
        const failed = deps.store.updateExecution.mock.calls
          .map(([c]) => c)
          .find((c) => c.status === 'FAILED');
        expect(failed.failureReason).toContain('gateway_grant_retirement_failed');
      } finally {
        log.mockRestore();
      }
    },
  );

  it('records an unretired synchronous grant and fails the run before the next command', async () => {
    const { Logger } = await import('@aws-lambda-powertools/logger');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    ctx.step = retryingStep(ctx);
    deps.retireGatewayGrant = vi.fn(async () => {
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    });
    try {
      const res = await start();
      expect(res).toMatchObject({ ok: false, reason: 'gateway_grant_retirement_failed' });
      const initWs = invokes.find((p) => p.command === 'init-ws-start');
      expect(deps.store.addPendingGrantRetirements).toHaveBeenCalledExactlyOnceWith({
        executionId: 'i1',
        grantIds: [grantIdOf(initWs)],
      });
      expect(order.indexOf(`pending:${grantIdOf(initWs)}`)).toBeLessThan(
        order.indexOf('status:FAILED'),
      );
      expect(invokes.map((p) => p.command)).toEqual(['init-ws-start']);
    } finally {
      log.mockRestore();
    }
  });

  it('retires grants META still records as unretired before reporting success', async () => {
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      pendingGrantRetirements: new Set(['old-jti']),
    }));
    expect((await start()).ok).toBe(true);
    expect(deps.retireGatewayGrant).toHaveBeenCalledWith({
      grantId: 'old-jti',
      executionId: 'i1',
      outcome: 'pending_retry',
    });
    expect(deps.store.clearPendingGrantRetirements).toHaveBeenCalledWith({
      executionId: 'i1',
      grantIds: ['old-jti'],
    });
    expect(order.indexOf('retire:old-jti')).toBeLessThan(order.indexOf('status:SUCCEEDED'));
  });

  it('fails instead of succeeding while a recorded grant cannot be retired', async () => {
    const { Logger } = await import('@aws-lambda-powertools/logger');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    ctx.step = retryingStep(ctx);
    deps.store.getExecution = vi.fn(async () => ({
      ...META,
      pendingGrantRetirements: new Set(['old-jti']),
    }));
    deps.retireGatewayGrant = vi.fn(async ({ grantId }) => {
      if (grantId === 'old-jti') throw new Error('down');
      return { retired: true };
    });
    try {
      expect(await start()).toMatchObject({
        ok: false,
        reason: 'gateway_grant_retirement_failed',
      });
      expect(order).not.toContain('status:SUCCEEDED');
      expect(deps.store.clearPendingGrantRetirements).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('writes no execution-level retirement at the terminal outcome', async () => {
    deps.retireGatewayExecution = vi.fn();
    expect((await start()).ok).toBe(true);
    deps.invokeRuntime = makeRuntime(ctx, (payload) =>
      payload.command === 'init-ws-start'
        ? { ok: false, reason: 'clone_failed' }
        : okScript(payload),
    );
    expect(await start()).toMatchObject({ ok: false, reason: 'init_ws_failed' });
    expect(deps.retireGatewayExecution).not.toHaveBeenCalled();
  });

  it('waits past a prior retirement after claiming the run and before signing any grant', async () => {
    const steps = [];
    const step = ctx.step;
    ctx.step = async (name, fn, options) => {
      steps.push(name);
      return step(name, fn, options);
    };
    await start();
    expect(deps.awaitGrantIssuance).toHaveBeenCalledExactlyOnceWith('i1');
    expect(order[0]).toBe('await-issuance');
    expect(steps.indexOf('await-grant-retirement')).toBe(steps.indexOf('mint-run-id') + 1);
  });

  it('proceeds when the prior retirement cannot be read', async () => {
    deps.awaitGrantIssuance = vi.fn(async () => {
      throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
    });
    expect((await start()).ok).toBe(true);
    expect(deps.issueGatewayGrant).toHaveBeenCalled();
  });

  it('adds no durable step without a grant issuer or a retirement table', async () => {
    const names = [];
    const step = ctx.step;
    ctx.step = async (name, fn, options) => {
      names.push(name);
      return step(name, fn, options);
    };
    deps.retireGatewayGrant = null;
    deps.awaitGrantIssuance = null;
    await start();
    expect(stageStarts().map(grantIdOf)).toEqual(['unpinned', 'unpinned']);
    deps.issueGatewayGrant = null;
    deps.retireGatewayGrant = vi.fn();
    deps.awaitGrantIssuance = vi.fn();
    await start();
    expect(
      names.some((n) =>
        /^(await-grant-retirement|grant-id-|retire-grant-|pending-grant-|load-pending-grant)/.test(
          n,
        ),
      ),
    ).toBe(false);
    expect(deps.retireGatewayGrant).not.toHaveBeenCalled();
    expect(deps.awaitGrantIssuance).not.toHaveBeenCalled();
  });
});

// The step itself is tested on the production store (resolve-branch.test.js).
// Here: where the run takes the step, and what the run does with its result.
describe('the branch of a new execution', () => {
  const { branch: _branch, ...UNNAMED } = { ...META, title: 'Add login' };
  const START = { action: 'start', intentId: 'i1', executionId: 'i1' };
  const refusedWrite = () =>
    Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
    });
  let row;
  let steps;
  beforeEach(() => {
    row = { ...UNNAMED };
    steps = [];
    const step = ctx.step;
    ctx.step = async (name, fn, options) => {
      steps.push(name);
      return step(name, fn, options);
    };
    deps.store.getExecution = vi.fn(async () => ({ ...row }));
    deps.store.listProjectExecutions = vi.fn(async () => []);
    // The one write of the step is conditional, as the store makes it.
    deps.store.updateExecution = vi.fn(async (input) => {
      if (input.branch === undefined) return {};
      if (row.branch) throw refusedWrite();
      row = { ...row, branch: input.branch, branchNaming: input.branchNaming };
      return {};
    });
    deps.classifyBranchType = vi.fn(async () => ({ ok: true, type: 'fix', inputCut: false }));
    deps.sourceControlOperation = vi.fn(async () => null);
  });
  const branchWrites = () =>
    deps.store.updateExecution.mock.calls.map(([input]) => input).filter((input) => input.branch);

  it('is named in a step of its own, before the first call to the runtime', async () => {
    deps.classifyBranchType.mockImplementation(async () => {
      expect(deps.invokeRuntime).not.toHaveBeenCalled();
      return { ok: true, type: 'fix', inputCut: false };
    });
    const res = await __durableHandler(START, ctx, deps);
    expect(res).toEqual({ ok: true, intentId: 'i1', stages: 2 });
    expect(steps.filter((name) => name === 'resolve-branch')).toHaveLength(1);
    expect(steps.indexOf('resolve-branch')).toBeGreaterThan(steps.indexOf('init-ws-start'));
    expect(steps.indexOf('resolve-branch')).toBeLessThan(steps.indexOf('init-ws-probe'));
    expect(branchWrites()).toEqual([
      { executionId: 'i1', branch: 'fix/aidlc-add-login', branchNaming: 2, ifNoBranch: true },
    ]);
    expect(deps.classifyBranchType).toHaveBeenCalledTimes(1);
    expect(deps.sourceControlOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        provider: 'github',
        repo: 'owner/repo',
        operation: 'branch-head',
        args: { branch: 'fix/aidlc-add-login' },
      }),
    );
    // The workspace and every stage get the recorded name.
    expect(invokes.map((payload) => payload.command)).toEqual([
      'init-ws-start',
      'run-stage-start',
      'run-stage-start',
    ]);
    for (const payload of invokes) expect(payload.branch).toBe('fix/aidlc-add-login');
  });

  it('falls back to the type of the scope when no classifier is deployed', async () => {
    delete deps.classifyBranchType;
    row = { ...row, scope: 'bugfix' };
    expect((await __durableHandler(START, ctx, deps)).ok).toBe(true);
    expect(invokes[0].branch).toBe('fix/aidlc-add-login');
  });

  it.each([
    ['an execution that has a branch', () => ({ ...META })],
    [
      'an execution with a new name on the record',
      () => ({ ...row, branch: 'feat/aidlc-x', branchNaming: 2 }),
    ],
    ['a run that is not a new start', () => ({ ...row, branch: 'aidlc/i1', status: 'RUNNING' })],
  ])('is not named again for %s', async (_name, recorded) => {
    row = recorded();
    expect((await __durableHandler(START, ctx, deps)).ok).toBe(true);
    expect(steps).not.toContain('resolve-branch');
    expect(deps.classifyBranchType).not.toHaveBeenCalled();
    expect(deps.store.listProjectExecutions).not.toHaveBeenCalled();
    expect(branchWrites()).toEqual([]);
    expect(invokes[0].branch).toBe(row.branch);
  });

  it('takes no step in a history from before the step', async () => {
    // The first checkpoint of such a history has no marker.
    const step = ctx.step;
    ctx.step = async (name, fn, options) => {
      const result = await step(name, fn, options);
      if (name !== 'load-meta') return result;
      const { branchResolutionVersion: _marker, ...legacy } = result;
      return { ...legacy, branch: 'aidlc/i1' };
    };
    expect((await __durableHandler(START, ctx, deps)).ok).toBe(true);
    expect(steps).not.toContain('resolve-branch');
    expect(deps.classifyBranchType).not.toHaveBeenCalled();
    expect(invokes[0].branch).toBe('aidlc/i1');
  });

  it('uses the name another run of the execution recorded first', async () => {
    deps.classifyBranchType.mockImplementation(async () => {
      row = { ...row, branch: 'chore/aidlc-add-login', branchNaming: 2 };
      return { ok: true, type: 'fix', inputCut: false };
    });
    expect((await __durableHandler(START, ctx, deps)).ok).toBe(true);
    expect(row.branch).toBe('chore/aidlc-add-login');
    for (const payload of invokes) expect(payload.branch).toBe('chore/aidlc-add-login');
  });

  it('fails the run when the step fails, and a new start names the branch', async () => {
    deps.store.listProjectExecutions.mockRejectedValueOnce(new Error('listing unavailable'));
    const res = await __durableHandler(START, ctx, deps);
    expect(res).toMatchObject({ ok: false, reason: 'orchestrator_error' });
    expect(invokes).toEqual([]);
    expect(branchWrites()).toEqual([]);
    const failed = deps.store.updateExecution.mock.calls.find(
      ([input]) => input.status === 'FAILED',
    )[0];
    expect(failed.failureReason).toBe('orchestrator_error: listing unavailable');
    expect(deps.store.appendEvent.mock.calls.map(([event]) => event.type)).toContain(
      'v2.execution.failed',
    );

    // Start again: the intent is CREATED again and still has no branch.
    ctx = makeCtx();
    deps.invokeRuntime = makeRuntime(ctx, okScript);
    expect((await __durableHandler(START, ctx, deps)).ok).toBe(true);
    expect(row).toMatchObject({ branch: 'fix/aidlc-add-login', branchNaming: 2 });
    expect(invokes[0].branch).toBe('fix/aidlc-add-login');
  });
});
