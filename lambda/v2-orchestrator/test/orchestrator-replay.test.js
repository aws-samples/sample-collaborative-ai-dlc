import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from '@aws/durable-execution-sdk-js-testing';
import { __durableHandler } from './fixtures/completion-handler.js';
import { awaitEngineGate } from '../section.js';
import { awaitEngineGate as previousEngineGate } from './fixtures/engine-gate-before-recovery.js';
import { loadMetaBeforeDelivery } from './fixtures/load-meta-before-delivery.js';
import {
  loadMetaBeforeCompletion,
  finishSucceededBeforeCompletion,
} from './fixtures/load-meta-before-completion.js';

// ---------------------------------------------------------------------------
// REAL replay coverage for the orchestrator's async stage flow (WP1).
//
// orchestrator.test.js drives the control flow with a fake ctx that never
// replays. This suite runs the ACTUAL handler on the local durable test runner
// (real checkpointing, suspend, replay) with the runtime/container faked at
// the deps seam:
//
//   - `run-stage-start` dispatches are ACCEPT-only; the stage verdict is
//     delivered OUT-OF-BAND by the test completing the stage callback —
//     exactly how the container's background job resumes the orchestrator in
//     production (SendDurableExecutionCallbackSuccess with a JSON body);
//   - human gates are answered out-of-band against the `await-<gate>` callback
//     with the same JSON shape lambda/intents sends;
//   - every suspend → resume is a genuine handler re-invocation (replay).
//
// Traceability assertions: exactly-once side effects across all replays
// (init-ws, dispatches, terminal write), the gate's durable callbackId stamped
// on the HUMAN# row matches the callback the test resumed, and each stage
// attempt dispatched exactly once with its own stage callback id.
// ---------------------------------------------------------------------------

beforeAll(async () => {
  await LocalDurableTestRunner.setupTestEnvironment();
});

// The runner the current test drives. The fake container needs it to complete
// the workspace-init callback out-of-band, as the real init-ws-start job does.
let currentRunner = null;
const trackedRunner = (options) => {
  currentRunner = new LocalDurableTestRunner(options);
  return currentRunner;
};

// The container side of init-ws-start: the side-effect-free capability probe
// (no callbackId) is refused with missing_callback_id; a dispatch is accepted
// and its background job completes the `init-ws-cb` callback with `verdict`.
const acceptInitWs = (payload, verdict = { ok: true }) => {
  if (!payload.callbackId) return { ok: false, reason: 'missing_callback_id' };
  const runner = currentRunner;
  (async () => {
    const op = await runner.getOperation('init-ws-cb').waitForData(WaitingOperationStatus.STARTED);
    await op.sendCallbackSuccess(JSON.stringify(verdict));
  })();
  return { ok: true, accepted: true, callbackId: payload.callbackId };
};

afterAll(async () => {
  await LocalDurableTestRunner.teardownTestEnvironment();
});

it('resumes deployed engine-gate checkpoints with the recovery implementation', async () => {
  let gate;
  let opens = 0;
  let binds = 0;
  const meta = { orchestratorRunId: 'run1', status: 'RUNNING' };
  const store = {
    getExecution: async () => ({ ...meta }),
    getHumanTask: async () => gate && { ...gate },
    createHumanTask: async (input) => {
      opens++;
      gate = { ...input, status: 'pending' };
    },
    setGateCallbackId: async (input) => {
      binds++;
      Object.assign(gate, input);
      return { ...gate };
    },
    updateExecution: async (input) => Object.assign(meta, input),
  };
  const toolkit = {
    store,
    runId: 'run1',
    ids: { executionId: 'e1', intentId: 'i1', projectId: 'p1' },
  };
  const args = { name: 'legacy', prompt: 'Continue?' };
  const oldHandler = withDurableExecution((_event, ctx) => previousEngineGate(ctx, toolkit, args));
  const newHandler = withDurableExecution((_event, ctx) => awaitEngineGate(ctx, toolkit, args));
  let upgraded = false;
  let suspended;
  const suspension = new Promise((resolve) => {
    suspended = resolve;
  });
  const runner = trackedRunner({
    handlerFunction: async (...input) => {
      const result = await (upgraded ? newHandler : oldHandler)(...input);
      if (result.Status === 'PENDING') {
        upgraded = true;
        suspended();
      }
      return result;
    },
  });
  const completion = runner.run({ payload: {} });
  await suspension;
  gate.status = 'approved';
  gate.answer = { decision: 'approve' };
  await runner
    .getOperation('await-eg-legacy-run1')
    .sendCallbackSuccess(JSON.stringify(gate.answer));
  const execution = await completion;
  expect(execution.getResult()).toMatchObject({ gate: { status: 'approved' } });
  expect(execution.getInvocations().length).toBeGreaterThan(1);
  expect({ opens, binds }).toEqual({ opens: 1, binds: 1 });
  expect(meta.status).toBe('RUNNING');
});

it('completes an engine gate on a racing saved answer without a callback delivery', async () => {
  let gate = null;
  let binds = 0;
  let opened = 0;
  let resumed = 0;
  const store = {
    getExecution: async () => ({ orchestratorRunId: 'run1' }),
    getHumanTask: async () => gate,
    createHumanTask: async (input) => {
      opened++;
      gate = { ...input, status: 'pending' };
    },
    setGateCallbackId: async () => {
      binds++;
      return null; // the human answered before the pending-only bind
    },
    updateExecution: async (input) => {
      if (input.status === 'RUNNING') resumed++;
      return {};
    },
  };
  const handler = withDurableExecution((_event, ctx) =>
    awaitEngineGate(
      ctx,
      {
        store,
        runId: 'run1',
        ids: { executionId: 'e1', intentId: 'i1', projectId: 'p1' },
        broadcast: async () => {
          gate = { ...gate, status: 'answered', answer: { decision: 'retry' } };
        },
      },
      { name: 'halt-s1-r1', prompt: 'Retry?' },
    ),
  );
  const runner = trackedRunner({ handlerFunction: handler });
  const execution = await runner.run({ payload: {} });
  expect(execution.getResult()).toMatchObject({
    gate: { status: 'answered', answer: { decision: 'retry' } },
  });
  expect({ opened, binds, resumed }).toEqual({ opened: 1, binds: 1, resumed: 1 });
});

it('replays an unpark whose META write committed but whose step result was lost', async () => {
  let gate;
  let attempts = 0;
  let committed = 0;
  let interrupted = false;
  const meta = { orchestratorRunId: 'run1', status: 'RUNNING', pendingHumanTaskId: null };
  const store = {
    getExecution: async () => ({ ...meta }),
    getHumanTask: async () => gate && { ...gate },
    // Like the store: the gate and its owned META wait commit together.
    createHumanTask: async (input) => {
      gate = { ...input, status: 'pending' };
      Object.assign(meta, { status: 'WAITING', pendingHumanTaskId: input.humanTaskId });
    },
    setGateCallbackId: async () => null,
    updateExecution: async (input) => {
      if (input.status === 'RUNNING') {
        attempts++;
        if (
          meta.status !== input.fromStatus ||
          meta.pendingHumanTaskId !== input.ifPendingHumanTaskId
        ) {
          throw Object.assign(new Error('CAS'), { name: 'ConditionalCheckFailedException' });
        }
        committed++;
      }
      Object.assign(meta, { status: input.status, pendingHumanTaskId: input.pendingHumanTaskId });
    },
  };
  const handler = withDurableExecution((_event, ctx) =>
    awaitEngineGate(
      {
        createCallback: (...args) => ctx.createCallback(...args),
        step: (name, fn) =>
          ctx.step(
            name,
            async () => {
              const value = await fn();
              if (name === 'gate-unpark-replay' && !interrupted) {
                interrupted = true;
                throw new Error('worker lost before checkpointing the committed unpark');
              }
              return value;
            },
            { retryStrategy: (_error, n) => ({ shouldRetry: n < 2, delay: { seconds: 0 } }) },
          ),
      },
      {
        store,
        runId: 'run1',
        ids: { executionId: 'e1' },
        broadcast: async () => {
          gate.status = 'answered';
          gate.answer = 'approve';
        },
      },
      { name: 'replay', prompt: 'Continue?' },
    ),
  );
  const runner = trackedRunner({ handlerFunction: handler });
  expect((await runner.run({ payload: {} })).getResult()).toMatchObject({
    gate: { status: 'answered' },
  });
  expect({ attempts, committed, interrupted }).toEqual({
    attempts: 2,
    committed: 1,
    interrupted: true,
  });
  expect(meta).toMatchObject({
    status: 'RUNNING',
    pendingHumanTaskId: null,
    orchestratorRunId: 'run1',
  });
});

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
  // No release timer in the replay suite — the park/release race has dedicated
  // unit coverage; here we only exercise suspend/replay mechanics.
  parkReleaseSeconds: null,
};

// A mutable "container + store" world shared between the handler (via deps)
// and the test (which mutates it before completing callbacks). All handler
// reads happen inside durable steps, so replays see memoized values — the
// world only needs to be right at first-execution time.
const makeWorld = ({ stages = [{ stageId: 'a' }, { stageId: 'b' }] } = {}) => {
  const world = {
    pendingHumanTaskId: null,
    gateStatus: 'answered',
    gateCallbackBindings: [],
    invokes: [],
    events: [],
    statusWrites: [],
    failedStageAttempts: [],
  };
  world.deps = {
    store: {
      getExecution: async () => ({ ...META, pendingHumanTaskId: world.pendingHumanTaskId }),
      updateExecution: async (input) => {
        if (input.status) world.statusWrites.push(input.status);
        return { orchestratorRunId: input.orchestratorRunId ?? null };
      },
      listUnits: async () => [],
      setGateCallbackId: async (input) => {
        world.gateCallbackBindings.push(input);
        return {};
      },
      getHumanTask: async () => ({ status: world.gateStatus }),
      appendEvent: async (e) => {
        world.events.push(e.type);
        return {};
      },
      failRunningStageAttempt: async (input) => {
        world.failedStageAttempts.push(input);
        return null;
      },
    },
    loadPlan: async () => ({ valid: true, plan: { stages } }),
    invokeRuntime: async (payload) => {
      world.invokes.push(payload);
      if (payload.command === 'init-ws-start') return acceptInitWs(payload);
      // ACCEPT only — the verdict arrives via the stage callback, later.
      return { ok: true, accepted: true, stageId: payload.stageId };
    },
    resolveToken: async () => 'tok',
    stopSession: async () => ({ stopped: true }),
    broadcast: async () => {},
    applicationUrl: 'https://aidlc.example.test/',
  };
  return world;
};

// Complete a durable callback the way production does: a JSON body.
const completeStage = async (runner, opName, result) => {
  const op = await runner.getOperation(opName).waitForData(WaitingOperationStatus.STARTED);
  await op.sendCallbackSuccess(JSON.stringify(result));
  return op;
};

describe('orchestrator on the real durable runner (replay semantics)', () => {
  it.each([
    [loadMetaBeforeCompletion, 0],
    [loadMetaBeforeDelivery, 1],
  ])(
    'resumes a frozen pre-delivery load-meta checkpoint (%s) without upgrading publication',
    async (loadFrozenMeta, completionVersion) => {
      const world = makeWorld({ stages: [{ stageId: 'a' }] });
      let upgraded = false;
      const loadedVersions = [];
      let deliveryCalls = 0;
      world.deps.publishDelivery = async () => {
        deliveryCalls++;
        return [];
      };
      let firstLoadCalls = 0;
      let markSuspended;
      const suspended = new Promise((resolve) => {
        markSuspended = resolve;
      });
      const handler = withDurableExecution((event, ctx) => {
        const wrapped = new Proxy(ctx, {
          get: (target, key) =>
            key === 'step'
              ? async (name, fn, options) => {
                  const result = await target.step(
                    name,
                    !upgraded && name === 'load-meta'
                      ? async () => {
                          firstLoadCalls++;
                          return loadFrozenMeta(world.deps.store, event.executionId);
                        }
                      : fn,
                    options,
                  );
                  if (name === 'load-meta')
                    loadedVersions.push(result.completionPolicyVersion ?? 0);
                  return result;
                }
              : typeof target[key] === 'function'
                ? target[key].bind(target)
                : target[key],
        });
        return __durableHandler(event, wrapped, world.deps);
      });
      const runner = trackedRunner({
        handlerFunction: async (...input) => {
          const result = await handler(...input);
          if (result.Status === 'PENDING') {
            upgraded = true;
            markSuspended();
          }
          return result;
        },
      });
      const completion = runner.run({
        payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
      });
      await suspended;
      await completeStage(runner, 'stage-cb-a', { ok: true, state: 'SUCCEEDED' });
      const execution = await completion;
      expect(execution.getResult()).toMatchObject({ ok: true });
      expect(execution.getInvocations().length).toBeGreaterThan(1);
      expect(firstLoadCalls).toBe(1);
      expect(new Set(loadedVersions)).toEqual(new Set([completionVersion]));
      // New delivery code would call this collaborator; frozen histories never do.
      expect(deliveryCalls).toBe(0);
      expect(world.invokes.filter((payload) => payload.command === 'run-stage-start')).toHaveLength(
        1,
      );
    },
  );

  it.each(['before', 'after'])(
    'replays a frozen marker-absent checkpoint %s terminal success',
    async (boundary) => {
      const world = makeWorld({ stages: [{ stageId: 'a' }] });
      let upgraded = false;
      let finishCalls = 0;
      const names = [];
      const handler = withDurableExecution((event, ctx) => {
        let loadedMeta;
        let runId;
        const wrapped = new Proxy(ctx, {
          get: (target, key) =>
            key === 'step'
              ? async (name, fn, options) => {
                  names.push(name);
                  if (name === 'open-pr' && boundary === 'after') {
                    const [pause] = await target.createCallback('test-after-legacy-success');
                    await pause;
                  }
                  const result = await target.step(
                    name,
                    !upgraded && name === 'load-meta'
                      ? () => loadMetaBeforeCompletion(world.deps.store, event.executionId)
                      : !upgraded && name === 'finish-succeeded'
                        ? () => {
                            finishCalls++;
                            return finishSucceededBeforeCompletion({
                              store: world.deps.store,
                              executionId: event.executionId,
                              projectId: loadedMeta.projectId,
                              meta: loadedMeta,
                              runId,
                            });
                          }
                        : fn,
                    options,
                  );
                  if (name === 'load-meta') loadedMeta = result;
                  if (name === 'mint-run-id') runId = result.runId;
                  return result;
                }
              : typeof target[key] === 'function'
                ? target[key].bind(target)
                : target[key],
        });
        return __durableHandler(event, wrapped, world.deps);
      });
      const runner = trackedRunner({ handlerFunction: handler });
      const completion = runner.run({
        payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
      });
      const stage = await runner
        .getOperation('stage-cb-a')
        .waitForData(WaitingOperationStatus.STARTED);
      if (boundary === 'before') upgraded = true;
      await stage.sendCallbackSuccess(JSON.stringify({ ok: true, state: 'SUCCEEDED' }));
      if (boundary === 'after') {
        const pause = await runner
          .getOperation('test-after-legacy-success')
          .waitForData(WaitingOperationStatus.STARTED);
        upgraded = true;
        await pause.sendCallbackSuccess(JSON.stringify({ ok: true }));
      }
      const result = await completion;
      expect(result.getResult()).toMatchObject({ ok: true });
      expect(names).not.toContain('finish-completion-v1');
      expect(world.statusWrites.filter((status) => status === 'SUCCEEDED')).toHaveLength(1);
      expect(finishCalls).toBe(boundary === 'after' ? 1 : 0);
      expect(world.statusWrites).not.toContain('FAILED');
    },
  );
  it('resumes a frozen pre-fix load-meta checkpoint without silently upgrading completion policy', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a' }] });
    let upgraded = false;
    const loadedVersions = [];
    let firstLoadCalls = 0;
    let markSuspended;
    const suspended = new Promise((resolve) => {
      markSuspended = resolve;
    });
    const handler = withDurableExecution((event, ctx) => {
      const wrapped = new Proxy(ctx, {
        get: (target, key) =>
          key === 'step'
            ? async (name, fn, options) => {
                const result = await target.step(
                  name,
                  !upgraded && name === 'load-meta'
                    ? async () => {
                        firstLoadCalls++;
                        return loadMetaBeforeCompletion(world.deps.store, event.executionId);
                      }
                    : fn,
                  options,
                );
                if (name === 'load-meta') loadedVersions.push(result.completionPolicyVersion ?? 0);
                return result;
              }
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      return __durableHandler(event, wrapped, world.deps);
    });
    const runner = trackedRunner({
      handlerFunction: async (...input) => {
        const result = await handler(...input);
        if (result.Status === 'PENDING') {
          upgraded = true;
          markSuspended();
        }
        return result;
      },
    });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    await suspended;
    await completeStage(runner, 'stage-cb-a', { ok: true, state: 'SUCCEEDED' });
    const execution = await completion;
    expect(execution.getResult()).toMatchObject({ ok: true });
    expect(execution.getInvocations().length).toBeGreaterThan(1);
    expect(firstLoadCalls).toBe(1);
    expect(new Set(loadedVersions)).toEqual(new Set([0]));
    expect(world.invokes.filter((payload) => payload.command === 'run-stage-start')).toHaveLength(
      1,
    );
  });

  it('resumes a stage gate after its unpark committed without a checkpoint', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const meta = { ...META };
    let interrupted = false;
    let unparkAttempts = 0;
    world.deps.store.getExecution = async () => ({
      ...meta,
      pendingHumanTaskId: world.pendingHumanTaskId,
    });
    const update = world.deps.store.updateExecution;
    world.deps.store.updateExecution = async (input) => {
      if (input.ifPendingHumanTaskId) unparkAttempts++;
      if (input.fromStatus && meta.status !== input.fromStatus) {
        throw Object.assign(new Error('CAS'), { name: 'ConditionalCheckFailedException' });
      }
      Object.assign(meta, input);
      if (input.pendingHumanTaskId !== undefined)
        world.pendingHumanTaskId = input.pendingHumanTaskId;
      return update(input);
    };
    const handler = withDurableExecution((event, ctx) => {
      const step = (name, fn) =>
        ctx.step(
          name,
          async () => {
            const value = await fn();
            if (name === 'gate-unpark-h1' && !interrupted) {
              interrupted = true;
              throw new Error('lost checkpoint after stage-gate unpark');
            }
            return value;
          },
          { retryStrategy: (_error, n) => ({ shouldRetry: n < 2, delay: { seconds: 0 } }) },
        );
      const wrapped = new Proxy(ctx, {
        get: (target, key) =>
          key === 'step'
            ? step
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      return __durableHandler(event, wrapped, world.deps);
    });
    const runner = trackedRunner({ handlerFunction: handler });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    const stageOp = await runner
      .getOperation('stage-cb-a')
      .waitForData(WaitingOperationStatus.STARTED);
    meta.status = 'WAITING';
    world.pendingHumanTaskId = 'h1';
    world.gateStatus = 'pending';
    await stageOp.sendCallbackSuccess(
      JSON.stringify({ ok: true, state: 'WAITING_FOR_HUMAN', humanTaskId: 'h1' }),
    );
    const gateOp = await runner
      .getOperation('await-h1')
      .waitForData(WaitingOperationStatus.STARTED);
    world.gateStatus = 'answered';
    await gateOp.sendCallbackSuccess(JSON.stringify({ answer: 'approve' }));
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });
    expect((await completion).getResult()).toMatchObject({ ok: true });
    expect(unparkAttempts).toBe(2);
    expect(world.statusWrites).not.toContain('FAILED');
  });

  it('replays a deployed stage-gate history whose bind lost to the answer', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    world.deps.store.getHumanTask = async () => ({
      status: world.gateStatus,
      stageInstanceId: 'si-a',
      answer: { decision: 'approve' },
    });
    world.deps.store.setGateCallbackId = async (input) => {
      world.gateCallbackBindings.push(input);
      return null; // pending-only bind: the answer already won
    };
    // Deployed versions checkpointed the null setGateCallbackId result, then
    // recorded gate-after-bind-failure. Record that history, then replay it on
    // the unmodified handler after the upgrade.
    let upgraded = false;
    let suspended;
    const nextSuspension = () =>
      new Promise((resolve) => {
        suspended = resolve;
      });
    let suspension = nextSuspension();
    // A run that fails instead of suspending reports its result, not a timeout.
    const suspendedOrFinished = () =>
      Promise.race([
        suspension,
        completion.then((execution) => {
          throw new Error(`run finished early: ${JSON.stringify(execution.getResult())}`);
        }),
      ]);
    const legacy = withDurableExecution((event, ctx) => {
      const wrapped = new Proxy(ctx, {
        get: (target, key) =>
          key === 'step'
            ? (name, fn, opts) =>
                name.startsWith('bind-callback-')
                  ? target.step(
                      name,
                      async () => {
                        await fn();
                        return null;
                      },
                      opts,
                    )
                  : target.step(name, fn, opts)
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      return __durableHandler(event, wrapped, world.deps);
    });
    const current = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({
      handlerFunction: async (...input) => {
        const result = await (upgraded ? current : legacy)(...input);
        if (result.Status === 'PENDING') suspended();
        return result;
      },
    });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    await suspendedOrFinished();
    suspension = nextSuspension();
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
    });
    await suspendedOrFinished();
    upgraded = true;
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });
    const execution = await completion;
    expect(upgraded).toBe(true);
    expect(execution.getResult()).toMatchObject({ ok: true });
    const names = execution.getOperations().map((op) => op.getOperationData()?.Name);
    expect(names).toContain('gate-after-bind-failure-h1');
    expect(names).not.toContain('gate-answered-early-h1');
    expect(world.gateCallbackBindings).toHaveLength(1);
    expect(world.statusWrites).not.toContain('FAILED');
  });

  it('replays a run that checkpointed the synchronous init-ws step under the previous code', async () => {
    // In-flight executions at deploy time hold a memoized claim WITHOUT
    // initWsMode and a checkpointed `init-ws` step. Record that history, then
    // finish the run on the unmodified handler: the durable SDK must see the
    // same operations in the same order (no NonDeterministicExecutionError),
    // and init-ws must not run again.
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    let upgraded = false;
    let suspended;
    const suspension = new Promise((resolve) => {
      suspended = resolve;
    });
    const legacy = withDurableExecution((event, ctx) => {
      const wrapped = new Proxy(ctx, {
        get: (target, key) =>
          key === 'step'
            ? (name, fn, opts) =>
                name === 'mint-run-id'
                  ? target.step(
                      name,
                      async () => {
                        const { initWsMode: _absent, ...claim } = await fn();
                        return claim;
                      },
                      opts,
                    )
                  : target.step(name, fn, opts)
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      return __durableHandler(event, wrapped, world.deps);
    });
    const current = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({
      handlerFunction: async (...input) => {
        const result = await (upgraded ? current : legacy)(...input);
        if (result.Status === 'PENDING') suspended();
        return result;
      },
    });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    await suspension;
    upgraded = true;
    await completeStage(runner, 'stage-cb-a', { ok: true, state: 'SUCCEEDED' });
    const execution = await completion;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    const names = execution.getOperations().map((op) => op.getOperationData()?.Name);
    expect(names).toContain('init-ws');
    expect(names).not.toContain('init-ws-probe');
    expect(names).not.toContain('init-ws-cb');
    expect(world.invokes.map((p) => p.command)).toEqual([
      'init-ws',
      'create-workflow-checkpoint',
      'run-stage-start',
      'create-workflow-checkpoint',
    ]);
  });

  it('records the probe and the init callback as durable operations for a new run', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    await completeStage(runner, 'stage-cb-a', { ok: true, state: 'SUCCEEDED' });
    const execution = await completion;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    const names = execution.getOperations().map((op) => op.getOperationData()?.Name);
    const order = ['init-ws-start', 'init-ws-probe', 'init-ws-cb', 'init-ws-dispatch'].map((n) =>
      names.indexOf(n),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(names).not.toContain('init-ws');
    // The dispatch carried the REAL durable callback id the job completed.
    const dispatch = world.invokes.find((p) => p.command === 'init-ws-start' && p.callbackId);
    const initOp = runner.getOperation('init-ws-cb');
    expect(dispatch.callbackId).toBe(initOp.getCallbackDetails().callbackId);
    expect(dispatch.orchestratorRunId).toMatch(/^run-/);
  });

  // A world whose execution has no branch yet: the step that names it reads
  // and writes this row.
  const unnamedWorld = (options) => {
    const world = makeWorld(options);
    const { branch: _branch, ...unnamed } = META;
    world.row = { ...unnamed, title: 'Add login' };
    world.classified = 0;
    world.branchWrites = [];
    const { updateExecution } = world.deps.store;
    Object.assign(world.deps.store, {
      getExecution: async () => ({ ...world.row, pendingHumanTaskId: world.pendingHumanTaskId }),
      listProjectExecutions: async () => [],
      updateExecution: async (input) => {
        if (input.branch === undefined) return updateExecution(input);
        world.branchWrites.push(input.branch);
        world.row = { ...world.row, branch: input.branch, branchNaming: input.branchNaming };
        return {};
      },
    });
    world.deps.classifyBranchType = async () => {
      world.classified += 1;
      // A second answer would be another type: a replay must not ask again.
      return { ok: true, type: world.classified === 1 ? 'fix' : 'chore', inputCut: false };
    };
    world.deps.sourceControlOperation = async () => null;
    return world;
  };

  it('names the branch of a new execution once, and keeps the name over every replay', async () => {
    const world = unnamedWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    // The run parks on a gate and is resumed: the handler is invoked again.
    world.pendingHumanTaskId = 'h1';
    world.gateStatus = 'pending';
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
    });
    const gate = await runner.getOperation('await-h1').waitForData(WaitingOperationStatus.STARTED);
    world.gateStatus = 'answered';
    await gate.sendCallbackSuccess(JSON.stringify({ answer: 'approved' }));
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });
    const execution = await completion;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });

    const names = execution.getOperations().map((op) => op.getOperationData()?.Name);
    expect(names.filter((name) => name === 'resolve-branch')).toHaveLength(1);
    const order = ['init-ws-start', 'resolve-branch', 'init-ws-probe'].map((n) => names.indexOf(n));
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(world.classified).toBe(1);
    expect(world.branchWrites).toEqual(['fix/aidlc-add-login']);
    // Every job, before and after the replay, works on the recorded name.
    const jobs = world.invokes.filter((p) => p.callbackId || p.command === 'run-stage-start');
    expect(jobs.map((p) => p.command)).toEqual([
      'init-ws-start',
      'run-stage-start',
      'run-stage-start',
    ]);
    expect(jobs.map((p) => p.branch)).toEqual([
      'fix/aidlc-add-login',
      'fix/aidlc-add-login',
      'fix/aidlc-add-login',
    ]);
  });

  it('finishes a history from before the step without it', async () => {
    // A run in flight at deploy time: its first checkpoint has no marker, so
    // the handler must not add an operation the history does not hold. That is
    // so even for a checkpoint without a branch, which the marker alone tells
    // from a new run.
    const world = unnamedWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    let upgraded = false;
    let suspended;
    const suspension = new Promise((resolve) => {
      suspended = resolve;
    });
    const legacy = withDurableExecution((event, ctx) => {
      const wrapped = new Proxy(ctx, {
        get: (target, key) =>
          key === 'step'
            ? (name, fn, opts) =>
                name === 'load-meta'
                  ? target.step(
                      name,
                      async () => {
                        const { branchResolutionVersion: _absent, ...loaded } = await fn();
                        return loaded;
                      },
                      opts,
                    )
                  : target.step(name, fn, opts)
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      return __durableHandler(event, wrapped, world.deps);
    });
    const current = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({
      handlerFunction: async (...input) => {
        const result = await (upgraded ? current : legacy)(...input);
        if (result.Status === 'PENDING') suspended();
        return result;
      },
    });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    await suspension;
    upgraded = true;
    await completeStage(runner, 'stage-cb-a', { ok: true, state: 'SUCCEEDED' });
    const execution = await completion;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    const names = execution.getOperations().map((op) => op.getOperationData()?.Name);
    expect(names).not.toContain('resolve-branch');
    expect(world.classified).toBe(0);
    expect(world.branchWrites).toEqual([]);
  });

  it('fails the run with the init-ws reason delivered through the init callback', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    world.deps.invokeRuntime = async (payload) => {
      world.invokes.push(payload);
      return acceptInitWs(payload, {
        ok: false,
        reason: 'checkout_failed',
        detail: 'clone failed for owner/repo',
      });
    };
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    trackedRunner({ handlerFunction: handler });
    const execution = await currentRunner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'init_ws_failed' });
    expect(world.statusWrites.filter((s) => s === 'FAILED')).toHaveLength(1);
    expect(world.invokes.map((p) => p.command)).toEqual(['init-ws-start', 'init-ws-start']);
  });

  it('stops the intent session once when the init callback expires with the job still running', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const stops = [];
    world.deps.stopSession = async (sessionId) => {
      stops.push({ sessionId, statusWritesBefore: [...world.statusWrites] });
      return { stopped: true };
    };
    // The container accepts the job but never completes the callback; the
    // service then fails it (callback or heartbeat timeout).
    world.deps.invokeRuntime = async (payload, sessionId) => {
      world.invokes.push({ ...payload, sessionId });
      if (!payload.callbackId) return { ok: false, reason: 'missing_callback_id' };
      return { ok: true, accepted: true, callbackId: payload.callbackId };
    };
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    const op = await runner.getOperation('init-ws-cb').waitForData(WaitingOperationStatus.STARTED);
    await op.sendCallbackFailure({ ErrorType: 'TimeoutError', ErrorMessage: 'Callback timed out' });
    const execution = await completion;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'init_ws_failed' });
    const dispatch = world.invokes.find((p) => p.command === 'init-ws-start' && p.callbackId);
    expect(stops).toEqual([{ sessionId: dispatch.sessionId, statusWritesBefore: [] }]);
    expect(world.statusWrites.filter((s) => s === 'FAILED')).toHaveLength(1);
    const names = execution.getOperations().map((o) => o.getOperationData()?.Name);
    expect(names.indexOf('init-ws-stop')).toBeGreaterThan(names.indexOf('init-ws-dispatch'));
    expect(world.invokes.some((p) => p.command === 'run-stage-start')).toBe(false);
  });

  it('does not fail a replacement attempt when an old worker returns retired', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });
    const completion = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    await completeStage(runner, 'stage-cb-a', { ok: false, state: 'FAILED', reason: 'retired' });
    expect((await completion).getResult()).toMatchObject({ ok: false, reason: 'retired' });
    expect(world.statusWrites).not.toContain('FAILED');
    expect(world.statusWrites).not.toContain('SUCCEEDED');
  });

  it('runs init-ws → stage a (park → human answer → resume) → stage b to SUCCEEDED with exactly-once side effects', async () => {
    const world = makeWorld();
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });

    const executionPromise = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });

    // Stage a parks on a human gate: set the world so the park loop's re-read
    // finds the pending gate, then deliver the WAITING_FOR_HUMAN verdict.
    world.pendingHumanTaskId = 'h1';
    world.gateStatus = 'pending';
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
    });

    // The orchestrator suspends on the gate callback. Answer it like
    // lambda/intents does (JSON {answer}); after the answer the gate reads
    // answered so the park loop exits into the resume leg.
    const gateOp = await runner
      .getOperation('await-h1')
      .waitForData(WaitingOperationStatus.STARTED);
    world.gateStatus = 'answered';
    await gateOp.sendCallbackSuccess(JSON.stringify({ answer: 'approved' }));

    // Resume leg completes, then stage b.
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });
    await completeStage(runner, 'stage-cb-b', { ok: true, state: 'SUCCEEDED' });

    const execution = await executionPromise;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 2 });

    // NOTE: whether each callback completion arrives in-flight (same
    // invocation) or after a suspend (re-drive) is runner-internal timing; the
    // exactly-once assertions below must hold under BOTH regimes (replay
    // mechanics themselves are proven in test/poc/). Assert only that the
    // execution went through the real durable machinery.
    expect(execution.getInvocations().length).toBeGreaterThanOrEqual(1);

    // Exactly-once side effects across every replay:
    expect(world.invokes.map((p) => p.command)).toEqual([
      'init-ws-start', // capability probe
      'init-ws-start', // init dispatch (verdict via the init-ws-cb callback)
      'create-workflow-checkpoint', // initial boundary
      'run-stage-start', // a (fresh)
      'run-stage-start', // a (resume h1)
      'create-workflow-checkpoint', // accepted a
      'run-stage-start', // b
      'create-workflow-checkpoint', // accepted b
    ]);
    const starts = world.invokes.filter((p) => p.command === 'run-stage-start');
    expect(starts.map((p) => p.stageId)).toEqual(['a', 'a', 'b']);
    expect(starts.map((p) => p.resumeFrom)).toEqual([null, 'h1', null]);
    // Every attempt carries its own real durable callback id.
    const cbIds = starts.map((p) => p.stageCallbackId);
    expect(cbIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(cbIds).size).toBe(3);

    // The gate row was bound to the ACTUAL callback the test resumed.
    expect(world.gateCallbackBindings).toHaveLength(1);
    expect(world.gateCallbackBindings[0]).toMatchObject({ executionId: 'i1', humanTaskId: 'h1' });
    expect(world.gateCallbackBindings[0].callbackId).toBe(gateOp.getCallbackDetails().callbackId);

    // Terminal status written exactly once.
    expect(world.statusWrites.filter((s) => s === 'SUCCEEDED')).toHaveLength(1);
    expect(world.events).toContain('v2.execution.succeeded');
  });

  it('a stage verdict of FAILED delivered through the callback fails the run after replay', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });

    const executionPromise = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });

    await completeStage(runner, 'stage-cb-a', {
      ok: false,
      state: 'FAILED',
      reason: 'sensor_blocked',
      detail: 'lint failed',
    });

    const execution = await executionPromise;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'stage_failed' });
    expect(world.statusWrites).toContain('FAILED');
    expect(world.events).toContain('v2.execution.failed');
    // Only one dispatch — the failure verdict was not retried implicitly.
    expect(world.invokes.filter((p) => p.command === 'run-stage-start')).toHaveLength(1);
    // The callback-owned reconciliation is checkpointed exactly once across replay.
    expect(world.failedStageAttempts).toEqual([
      {
        executionId: 'i1',
        stageInstanceId: 'si-a',
        stageCallbackId: expect.any(String),
        runtimeError: 'sensor_blocked',
      },
    ]);
  });

  it('a cancel sentinel on the gate callback retires the run without terminal writes', async () => {
    const world = makeWorld({ stages: [{ stageId: 'a' }] });
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });

    const executionPromise = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });

    world.pendingHumanTaskId = 'h1';
    world.gateStatus = 'pending';
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
    });

    // Cancel/rewind path: supersede the gate, wake the callback with the
    // sentinel lambda/intents sends.
    const gateOp = await runner
      .getOperation('await-h1')
      .waitForData(WaitingOperationStatus.STARTED);
    world.gateStatus = 'superseded';
    await gateOp.sendCallbackSuccess(JSON.stringify({ cancelled: true, reason: 'cancel' }));

    const execution = await executionPromise;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'retired' });
    // No resume leg, no terminal status — the cancel/rewind path owns META.
    expect(
      world.invokes.filter((p) => p.command === 'run-stage-start' && p.resumeFrom),
    ).toHaveLength(0);
    expect(world.statusWrites).not.toContain('SUCCEEDED');
    expect(world.statusWrites).not.toContain('FAILED');
  });
});

// ── WP5: a parallel section under REAL replay ────────────────────────────────
// Proves the whole section lifecycle on the local durable runner (genuine
// checkpoint/suspend/replay): fan-out gate → skeleton lane SOLO (with a
// mid-lane stage park → answer → resume) → skeleton gate → autonomy ladder →
// remaining lane → per-lane init-lane/merge-lane dispatches — with
// exactly-once side effects (lane transitions, dispatches, events) and each
// engine gate suspending on its OWN durable callback.

describe('WP5 sections on the real durable runner', () => {
  // A world with PER-ID gate rows: engine gates (eg-*) are created by the
  // orchestrator itself; stage question gates (h*) are seeded by the test.
  const makeLaneWorld = () => {
    const world = makeWorld({
      stages: [
        { stageId: 'gen', outputArtifacts: [{ artifact: 'unit-of-work-dependency' }] },
        { stageId: 'cg', parallelSection: 1, execution: 'ALWAYS', phase: 'construction' },
        { stageId: 'bt' },
      ],
    });
    world.unitStates = [];
    world.gates = new Map(); // humanTaskId → row
    world.sessions = []; // sessionId per invoke, index-aligned with invokes
    world.deps.store.getUnitPlan = async () => ({
      units: [
        { slug: 'auth', dependsOn: [] },
        { slug: 'billing', dependsOn: ['auth'] },
      ],
      batches: [['auth'], ['billing']],
      skipMatrix: {},
      walkingSkeleton: 'auth',
    });
    world.deps.store.updateUnitState = async (args) => {
      world.unitStates.push(`${args.slug}:${args.state}`);
      return { slug: args.slug, state: args.state };
    };
    world.deps.store.updateUnitPlanDecisions = async () => ({});
    world.deps.store.putStage = async (args) => args;
    world.advances = [];
    world.deps.store.getStage = async () => ({ state: 'FAILED', attempt: 2 });
    world.deps.store.advanceStageAttempt = async (input) => {
      world.advances.push(input);
      return input.fromAttempt + 1;
    };
    world.deps.store.createHumanTask = async (args) => {
      if (!world.gates.has(args.humanTaskId)) {
        world.gates.set(args.humanTaskId, { ...args, status: 'pending' });
      }
      return world.gates.get(args.humanTaskId);
    };
    world.deps.store.getHumanTask = async (_e, id) => world.gates.get(id) ?? null;
    const invoke = world.deps.invokeRuntime;
    world.deps.invokeRuntime = async (payload, sessionId) => {
      world.sessions.push(sessionId);
      return invoke(payload, sessionId);
    };
    return world;
  };

  // Wait for the orchestrator to OPEN an engine gate (its id embeds the
  // non-deterministic runId), then answer it out-of-band exactly like the
  // intents lambda: flip the row, complete the `await-<id>` callback.
  const answerEngineGate = async (runner, world, prefix, patch = { status: 'answered' }) => {
    let id;
    for (let i = 0; i < 200 && !id; i++) {
      id = [...world.gates.keys()].find((k) => k.startsWith(prefix));
      if (!id) await new Promise((r) => setTimeout(r, 25));
    }
    expect(id, `engine gate ${prefix} was never opened`).toBeTruthy();
    const op = await runner.getOperation(`await-${id}`).waitForData(WaitingOperationStatus.STARTED);
    world.gates.set(id, { ...world.gates.get(id), ...patch });
    await op.sendCallbackSuccess(JSON.stringify({ answer: patch.answer ?? null }));
    return id;
  };

  it(
    'runs fan-out approval (units-stage gate) → skeleton solo (mid-lane park) → skeleton gate → ladder → remaining lane with exactly-once effects',
    { timeout: 30_000 },
    async () => {
      const world = makeLaneWorld();
      const handler = withDurableExecution((event, ctx) =>
        __durableHandler(event, ctx, world.deps),
      );
      const runner = trackedRunner({ handlerFunction: handler });

      const executionPromise = runner.run({
        payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
      });

      await completeStage(runner, 'stage-cb-gen', { ok: true, state: 'SUCCEEDED' });
      // 1. The unit-DAG stage's validation gate (which doubles as the fan-out
      // approval) suspends the run BEFORE any lane starts.
      await answerEngineGate(runner, world, 'eg-validation-gen-0');

      // 2. Skeleton lane (auth): its cg stage parks on a question mid-lane.
      world.gates.set('h7', { humanTaskId: 'h7', status: 'pending' });
      world.pendingHumanTaskId = 'h7';
      await completeStage(runner, 'stage-cb-cg-s1-u-auth', {
        ok: true,
        state: 'WAITING_FOR_HUMAN',
        humanTaskId: 'h7',
        unitSlug: 'auth',
      });
      const h7 = await runner.getOperation('await-h7').waitForData(WaitingOperationStatus.STARTED);
      world.gates.set('h7', { humanTaskId: 'h7', status: 'answered' });
      world.pendingHumanTaskId = null;
      await h7.sendCallbackSuccess(JSON.stringify({ answer: 'approved' }));
      await completeStage(runner, 'stage-cb-cg-s1-u-auth-resume-h7', {
        ok: true,
        state: 'SUCCEEDED',
      });

      // 3. Skeleton merged → Bolt-level gate; 4. autonomy ladder → autonomous.
      await answerEngineGate(runner, world, 'eg-skeleton-s1');
      await answerEngineGate(runner, world, 'eg-ladder-s1', {
        status: 'answered',
        answer: { mode: 'autonomous' },
      });

      // 5. Remaining lane (billing) + fan-in stage.
      await completeStage(runner, 'stage-cb-cg-s1-u-billing', {
        ok: true,
        state: 'SUCCEEDED',
      });
      await completeStage(runner, 'stage-cb-bt', { ok: true, state: 'SUCCEEDED' });

      const execution = await executionPromise;
      expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 3 });

      // Exactly-once dispatches: each lane got ONE init-lane, its stage legs,
      // and ONE merge-lane, in skeleton-then-remaining order.
      expect(world.invokes.map((p) => `${p.command}:${p.stageId ?? p.unitSlug ?? '-'}`)).toEqual([
        'init-ws-start:-', // capability probe
        'init-ws-start:-', // init dispatch
        'create-workflow-checkpoint:-',
        'run-stage-start:gen',
        'derive-artifacts:-',
        'promote-units:-',
        'create-workflow-checkpoint:-',
        'init-lane:auth',
        'run-stage-start:cg', // auth fresh (parks)
        'run-stage-start:cg', // auth resume h7
        'merge-lane:auth',
        'create-workflow-checkpoint:-', // approved walking skeleton
        'init-lane:billing',
        'run-stage-start:cg', // billing
        'merge-lane:billing',
        'create-workflow-checkpoint:-',
        'run-stage-start:bt',
        'create-workflow-checkpoint:-',
      ]);
      const starts = world.invokes.filter((p) => p.command === 'run-stage-start');
      expect(starts.map((p) => `${p.stageId}:${p.unitSlug ?? '-'}:${p.resumeFrom ?? '-'}`)).toEqual(
        ['gen:-:-', 'cg:auth:-', 'cg:auth:h7', 'cg:billing:-', 'bt:-:-'],
      );
      // Lane dispatches ran in per-lane sessions; merges in the intent session.
      const sessionOf = (predicate) => world.sessions[world.invokes.findIndex(predicate)];
      expect(sessionOf((p) => p.command === 'init-lane' && p.unitSlug === 'auth')).toBe(
        'aidlc-intent-i1-s1-auth'.padEnd(33, '0'),
      );
      expect(sessionOf((p) => p.command === 'run-stage-start' && p.unitSlug === 'billing')).toBe(
        'aidlc-intent-i1-s1-billing'.padEnd(33, '0'),
      );
      expect(sessionOf((p) => p.command === 'merge-lane' && p.unitSlug === 'auth')).toBe(
        'aidlc-intent-i1'.padEnd(33, '0'),
      );
      // Lane transitions exactly once each, despite the suspends/replays.
      expect(world.unitStates).toEqual([
        'auth:RUNNING',
        'auth:MERGING',
        'auth:MERGED',
        'billing:RUNNING',
        'billing:MERGING',
        'billing:MERGED',
      ]);
      // Three engine gates opened, each with its own row + callback binding.
      const engineGateIds = [...world.gates.keys()].filter((k) => k.startsWith('eg-'));
      expect(engineGateIds).toHaveLength(3);
      const boundIds = world.gateCallbackBindings.map((b) => b.humanTaskId);
      for (const id of engineGateIds) expect(boundIds).toContain(id);
      // Lifecycle events exactly once each; terminal write once.
      expect(world.events.filter((t) => t === 'v2.unit.started')).toHaveLength(2);
      expect(world.events.filter((t) => t === 'v2.unit.merged')).toHaveLength(2);
      expect(world.events.filter((t) => t === 'v2.units.fanout_approved')).toHaveLength(1);
      expect(world.events.filter((t) => t === 'v2.units.skeleton_approved')).toHaveLength(1);
      expect(world.events.filter((t) => t === 'v2.units.autonomy_set')).toHaveLength(1);
      expect(world.statusWrites.filter((s) => s === 'SUCCEEDED')).toHaveLength(1);
    },
  );

  it(
    'independent lanes run CONCURRENTLY and complete out of order (autonomous wavefront)',
    { timeout: 30_000 },
    async () => {
      const world = makeLaneWorld();
      // Three units: auth (skeleton) + two INDEPENDENT lanes b and c.
      world.deps.store.getUnitPlan = async () => ({
        units: [
          { slug: 'auth', dependsOn: [] },
          { slug: 'b', dependsOn: [] },
          { slug: 'c', dependsOn: [] },
        ],
        batches: [['auth', 'b', 'c']],
        skipMatrix: {},
        walkingSkeleton: 'auth',
      });
      const handler = withDurableExecution((event, ctx) =>
        __durableHandler(event, ctx, world.deps),
      );
      const runner = trackedRunner({ handlerFunction: handler });

      const executionPromise = runner.run({
        payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
      });

      await completeStage(runner, 'stage-cb-gen', { ok: true, state: 'SUCCEEDED' });
      await answerEngineGate(runner, world, 'eg-validation-gen-0');
      await completeStage(runner, 'stage-cb-cg-s1-u-auth', {
        ok: true,
        state: 'SUCCEEDED',
      });
      await answerEngineGate(runner, world, 'eg-skeleton-s1');
      await answerEngineGate(runner, world, 'eg-ladder-s1', {
        status: 'answered',
        answer: { mode: 'autonomous' },
      });

      // BOTH lane callbacks must be pending at once (true concurrency) before
      // either is completed — then finish them in REVERSE order.
      const cbC = await runner
        .getOperation('stage-cb-cg-s1-u-c')
        .waitForData(WaitingOperationStatus.STARTED);
      const cbB = await runner
        .getOperation('stage-cb-cg-s1-u-b')
        .waitForData(WaitingOperationStatus.STARTED);
      await cbC.sendCallbackSuccess(JSON.stringify({ ok: true, state: 'SUCCEEDED' }));
      await cbB.sendCallbackSuccess(JSON.stringify({ ok: true, state: 'SUCCEEDED' }));
      await completeStage(runner, 'stage-cb-bt', { ok: true, state: 'SUCCEEDED' });

      const execution = await executionPromise;
      expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 3 });
      // Both lanes were DISPATCHED before either completed (concurrent), each
      // in its own session, and every lane merged exactly once — the merge
      // lock serialized both merges after the skeleton's (the RELATIVE order
      // of two near-simultaneous completions is scheduler-dependent and
      // topologically irrelevant for independent units).
      const bIdx = world.invokes.findIndex(
        (p) => p.command === 'run-stage-start' && p.unitSlug === 'b',
      );
      const cIdx = world.invokes.findIndex(
        (p) => p.command === 'run-stage-start' && p.unitSlug === 'c',
      );
      const firstMergeIdx = world.invokes.findIndex(
        (p) => p.command === 'merge-lane' && p.unitSlug !== 'auth',
      );
      expect(bIdx).toBeGreaterThan(-1);
      expect(cIdx).toBeGreaterThan(-1);
      expect(firstMergeIdx).toBeGreaterThan(Math.max(bIdx, cIdx));
      const merges = world.invokes.filter((p) => p.command === 'merge-lane').map((p) => p.unitSlug);
      expect(merges.slice(0, 1)).toEqual(['auth']);
      expect(merges.slice(1).toSorted()).toEqual(['b', 'c']);
      expect(world.unitStates.filter((s) => s.endsWith(':MERGED'))).toHaveLength(3);
      expect(world.statusWrites.filter((s) => s === 'SUCCEEDED')).toHaveLength(1);
    },
  );

  it(
    'a lane failure preserves the merged skeleton and a halt-and-ask ABORT fails the run',
    { timeout: 30_000 },
    async () => {
      const world = makeLaneWorld();
      const handler = withDurableExecution((event, ctx) =>
        __durableHandler(event, ctx, world.deps),
      );
      const runner = trackedRunner({ handlerFunction: handler });

      const executionPromise = runner.run({
        payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
      });

      await completeStage(runner, 'stage-cb-gen', { ok: true, state: 'SUCCEEDED' });
      await answerEngineGate(runner, world, 'eg-validation-gen-0');
      await completeStage(runner, 'stage-cb-cg-s1-u-auth', {
        ok: true,
        state: 'SUCCEEDED',
      });
      await answerEngineGate(runner, world, 'eg-skeleton-s1');
      await answerEngineGate(runner, world, 'eg-ladder-s1', {
        status: 'answered',
        answer: { mode: 'autonomous' },
      });
      // billing's lane fails → its retry gate → left failed → halt-and-ask →
      // human aborts.
      await completeStage(runner, 'stage-cb-cg-s1-u-billing', {
        ok: false,
        state: 'FAILED',
        reason: 'sensor_blocked',
      });
      await answerEngineGate(runner, world, 'eg-lane-retry-s1-billing-cg-a0', {
        status: 'answered',
        answer: { decision: 'leave-failed' },
      });
      await answerEngineGate(runner, world, 'eg-halt-s1-r0', {
        status: 'answered',
        answer: { decision: 'abort' },
      });

      const execution = await executionPromise;
      expect(execution.getResult()).toMatchObject({ ok: false, reason: 'section_aborted' });
      // The skeleton's merge SURVIVED (work preserved); billing FAILED while
      // its retry gate was open, stayed FAILED when left failed, and ended.
      expect(world.unitStates).toEqual([
        'auth:RUNNING',
        'auth:MERGING',
        'auth:MERGED',
        'billing:RUNNING',
        'billing:FAILED',
        'billing:FAILED',
        'billing:FAILED',
      ]);
      expect(world.events.filter((t) => t === 'v2.unit.retry_declined')).toHaveLength(1);
      expect(world.events.filter((t) => t === 'v2.units.halt_decision')).toHaveLength(1);
      expect(world.statusWrites).toContain('FAILED');
      expect(world.statusWrites).not.toContain('SUCCEEDED');
    },
  );

  it(
    'a lane failure retried from its retry gate re-runs the stage and completes the run',
    { timeout: 30_000 },
    async () => {
      const world = makeLaneWorld();
      const handler = withDurableExecution((event, ctx) =>
        __durableHandler(event, ctx, world.deps),
      );
      const runner = trackedRunner({ handlerFunction: handler });

      const executionPromise = runner.run({
        payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
      });

      await completeStage(runner, 'stage-cb-gen', { ok: true, state: 'SUCCEEDED' });
      await answerEngineGate(runner, world, 'eg-validation-gen-0');
      await completeStage(runner, 'stage-cb-cg-s1-u-auth', {
        ok: true,
        state: 'SUCCEEDED',
      });
      await answerEngineGate(runner, world, 'eg-skeleton-s1');
      await answerEngineGate(runner, world, 'eg-ladder-s1', {
        status: 'answered',
        answer: { mode: 'autonomous' },
      });
      await completeStage(runner, 'stage-cb-cg-s1-u-billing', {
        ok: false,
        state: 'FAILED',
        reason: 'sensor_blocked',
      });
      await answerEngineGate(runner, world, 'eg-lane-retry-s1-billing-cg-a0', {
        status: 'answered',
        answer: { decision: 'retry' },
      });
      await completeStage(runner, 'stage-cb-cg-s1-u-billing-a1', {
        ok: true,
        state: 'SUCCEEDED',
      });
      await completeStage(runner, 'stage-cb-bt', { ok: true, state: 'SUCCEEDED' });

      const execution = await executionPromise;
      expect(execution.getResult()).toMatchObject({ ok: true, intentId: 'i1' });
      expect(world.unitStates.filter((s) => s.startsWith('billing:'))).toEqual([
        'billing:RUNNING',
        'billing:FAILED',
        'billing:RUNNING',
        'billing:MERGING',
        'billing:MERGED',
      ]);
      expect(world.events.filter((t) => t === 'v2.unit.retry')).toHaveLength(1);
      // The handler replays from the top on every later resume; the decided step
      // is checkpointed, so the attempt advanced once.
      expect(world.advances).toHaveLength(1);
      expect(world.advances[0]).toMatchObject({ executionId: 'i1', fromAttempt: 2 });
      expect(world.events).not.toContain('v2.units.halt_decision');
      expect(world.statusWrites).toContain('SUCCEEDED');
      // Durable identities of the retry gate, in order: the retry path's
      // session release lives inside lane-retry-wait, adding no operation.
      const names = execution
        .getOperations()
        .map((op) => op.getOperationData()?.Name)
        .filter((name) => /^lane-retry-.*billing/.test(name ?? ''));
      expect(names).toEqual([
        'lane-retry-wait-s1-billing-cg-a0',
        'lane-retry-decided-s1-billing-cg-a0',
        'lane-retry-event-s1-billing-cg-a0',
      ]);
    },
  );
});

// ── The answer/bind race ────────────────────────────────────────────────────
// The bind CAS requires the gate to still be `pending`. A human who answers in
// the window between the runtime parking the stage and the orchestrator binding
// its durable callback makes that CAS fail — the run must distinguish an
// already-answered gate from a conflicting callback owner.
// These tests pin the classification: answered-early resumes WITHOUT waiting,
// superseded retires, and a gate genuinely owned by another callback still fails.
describe('orchestrator gate bind CAS classification (answer-before-bind race)', () => {
  const bindFailingWorld = (gate) => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    world.gateReads = [];
    world.deps.store.setGateCallbackId = async (input) => {
      world.gateCallbackBindings.push(input);
      return null; // ConditionalCheckFailedException → the store returns null
    };
    world.deps.store.getHumanTask = async () => {
      world.gateReads.push(gate);
      return gate;
    };
    return world;
  };

  const runTo = async (world) => {
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });
    const executionPromise = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    world.pendingHumanTaskId = 'h1';
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
      stageInstanceId: 'si-a',
    });
    return { runner, executionPromise };
  };

  it('resumes an already-answered, unbound gate instead of failing the run', async () => {
    // The persisted gate is answered, unbound, and belongs to this stage instance.
    const world = bindFailingWorld({
      humanTaskId: 'h1',
      status: 'answered',
      callbackId: null,
      stageInstanceId: 'si-a',
      answeredAt: '2026-09-24T12:01:48.967Z',
      answer: { decision: 'approve' },
    });
    const { runner, executionPromise } = await runTo(world);

    // No `await-h1` wait happens at all — the resume leg is dispatched directly,
    // which is the whole point: the answer is already durable.
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });

    const execution = await executionPromise;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    const starts = world.invokes.filter((p) => p.command === 'run-stage-start');
    expect(starts.map((p) => p.resumeFrom)).toEqual([null, 'h1']);
    expect(world.statusWrites.filter((s) => s === 'SUCCEEDED')).toHaveLength(1);
    expect(world.statusWrites).not.toContain('FAILED');
    expect(world.events).toContain('v2.execution.succeeded');
  });

  it('resumes when the gate already carries OUR callback id', async () => {
    const world = bindFailingWorld({
      humanTaskId: 'h1',
      status: 'approved',
      stageInstanceId: 'si-a',
      answeredAt: '2026-09-24T12:01:48.967Z',
      answer: { decision: 'approve' },
    });
    // Echo back whatever callbackId the (failed) bind attempted — an idempotent
    // re-drive that already stamped us must not read as another lane's gate.
    world.deps.store.getHumanTask = async () => ({
      humanTaskId: 'h1',
      status: 'approved',
      stageInstanceId: 'si-a',
      answeredAt: '2026-09-24T12:01:48.967Z',
      answer: { decision: 'approve' },
      callbackId: world.gateCallbackBindings.at(-1)?.callbackId ?? null,
    });
    const { runner, executionPromise } = await runTo(world);
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });

    const execution = await executionPromise;
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    expect(world.statusWrites).not.toContain('FAILED');
  });

  it('retires without terminal writes when the gate was superseded while parking', async () => {
    const world = bindFailingWorld({
      humanTaskId: 'h1',
      status: 'superseded',
      callbackId: null,
      stageInstanceId: 'si-a',
    });
    const { executionPromise } = await runTo(world);

    const execution = await executionPromise;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'retired' });
    expect(world.statusWrites).not.toContain('SUCCEEDED');
    expect(world.statusWrites).not.toContain('FAILED');
    expect(world.invokes.filter((p) => p.command === 'run-stage-start' && p.resumeFrom)).toEqual(
      [],
    );
  });

  it('still fails when the gate is bound to a DIFFERENT non-null callback', async () => {
    const world = bindFailingWorld({
      humanTaskId: 'h1',
      status: 'answered',
      callbackId: 'cb-someone-else',
      stageInstanceId: 'si-a',
      answeredAt: '2026-09-24T12:01:48.967Z',
      answer: { decision: 'approve' },
    });
    const { executionPromise } = await runTo(world);

    const execution = await executionPromise;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'gate_callback_conflict' });
    expect(world.statusWrites).toContain('FAILED');
  });

  it('still fails when the status says answered but no answer was ever recorded', async () => {
    // Status without `answeredAt` is a label, not evidence: the CAS must have
    // failed on ownership, so this stays a conflict.
    const world = bindFailingWorld({
      humanTaskId: 'h1',
      status: 'answered',
      callbackId: null,
      stageInstanceId: 'si-a',
    });
    const { executionPromise } = await runTo(world);

    const execution = await executionPromise;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'gate_callback_conflict' });
    expect(world.statusWrites).toContain('FAILED');
  });

  it('still fails when the gate is STILL pending (the CAS failed on ownership)', async () => {
    const world = bindFailingWorld({
      humanTaskId: 'h1',
      status: 'pending',
      callbackId: null,
      stageInstanceId: 'si-a',
    });
    const { executionPromise } = await runTo(world);

    const execution = await executionPromise;
    expect(execution.getResult()).toMatchObject({ ok: false, reason: 'gate_callback_conflict' });
    expect(world.statusWrites).toContain('FAILED');
  });
});

// ── Missing proof for the answer/bind race: the dangling callback ────────────
// An answered-early gate leaves a durable callback (`await-<gate>`) that NOTHING
// will ever complete: the answer landed before the bind, so lambda/intents found
// no callbackId to resume. The run must reach SUCCEEDED on the real durable
// runner WITHOUT that callback being completed — if the handler awaited it on any
// replay, the execution could never finish.
describe('an answered-early gate never awaits its dangling callback', () => {
  const runAnsweredEarly = async ({ bindSucceeds }) => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    const answeredGate = {
      humanTaskId: 'h1',
      status: 'answered',
      callbackId: null,
      stageInstanceId: 'si-a',
      answeredAt: '2026-09-24T12:01:48.967Z',
      answer: { decision: 'approve' },
    };
    world.deps.store.setGateCallbackId = async (input) => {
      world.gateCallbackBindings.push(input);
      // null ⇔ the CAS on `pending` failed because the human already answered.
      return bindSucceeds ? {} : null;
    };
    world.deps.store.getHumanTask = async () => answeredGate;
    const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
    const runner = trackedRunner({ handlerFunction: handler });
    const executionPromise = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    world.pendingHumanTaskId = 'h1';
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
      stageInstanceId: 'si-a',
    });
    // Only the RESUME leg's stage callback is completed — never `await-h1`.
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });
    return { world, runner, execution: await executionPromise };
  };

  it.each([
    ['the bind CAS failed on the answered gate', false],
    ['the bind succeeded and the answer landed before the wait', true],
  ])('reaches SUCCEEDED when %s', async (_label, bindSucceeds) => {
    const { world, runner, execution } = await runAnsweredEarly({ bindSucceeds });

    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    expect(world.statusWrites.filter((s) => s === 'SUCCEEDED')).toHaveLength(1);
    expect(world.statusWrites).not.toContain('FAILED');
    // The callback was created (and bound, or its bind attempted) but never
    // completed: it is the dangling one, and the run finished regardless.
    expect(world.gateCallbackBindings).toHaveLength(1);
    const dangling = runner.getOperation('await-h1');
    expect(dangling.getCallbackDetails()?.callbackId).toBe(
      world.gateCallbackBindings[0].callbackId,
    );
    expect(dangling.getStatus()).toBe('STARTED');
    // Exactly one resume leg, dispatched straight from the answered gate.
    const starts = world.invokes.filter((p) => p.command === 'run-stage-start');
    expect(starts.map((p) => p.resumeFrom)).toEqual([null, 'h1']);
  });
});
// The durable runtime suspends an invocation whenever no operation is running
// and any callback is pending, so a dangling `await-<gate>` callback turns
// every later pause between operations into a possible suspension that nothing
// wakes. The orchestrator completes it inside the existing `gate-after-<gate>`
// step, and only when the answer route can't: the answered row doesn't carry
// this callback's id.
describe('an answered-early gate releases a callback nothing else completes', () => {
  const runReleased = async ({ answeredWithCallback }) => {
    const world = makeWorld({ stages: [{ stageId: 'a', stageInstanceId: 'si-a' }] });
    world.deps.store.setGateCallbackId = async (input) => {
      world.gateCallbackBindings.push(input);
      // The CAS on `pending` fails when the human answered before the bind;
      // it succeeds when the answer lands just after it.
      return answeredWithCallback ? {} : null;
    };
    world.deps.store.getHumanTask = async () => ({
      humanTaskId: 'h1',
      status: 'answered',
      callbackId: answeredWithCallback ? world.gateCallbackBindings[0]?.callbackId : null,
      stageInstanceId: 'si-a',
      answeredAt: '2026-09-24T12:01:48.967Z',
      answer: { decision: 'approve' },
    });
    const released = [];
    let runner;
    world.deps.releaseCallback = async (callbackId, result) => {
      released.push({ callbackId, result });
      const op = await runner.getOperation('await-h1').waitForData(WaitingOperationStatus.STARTED);
      await op.sendCallbackSuccess(JSON.stringify(result));
    };
    const names = [];
    const handler = withDurableExecution((event, ctx) => {
      const wrapped = new Proxy(ctx, {
        get: (target, key) =>
          key === 'step'
            ? (name, fn, options) => {
                names.push(name);
                return target.step(name, fn, options);
              }
            : typeof target[key] === 'function'
              ? target[key].bind(target)
              : target[key],
      });
      return __durableHandler(event, wrapped, world.deps);
    });
    runner = trackedRunner({ handlerFunction: handler });
    const executionPromise = runner.run({
      payload: { action: 'start', intentId: 'i1', executionId: 'i1' },
    });
    world.pendingHumanTaskId = 'h1';
    await completeStage(runner, 'stage-cb-a', {
      ok: true,
      state: 'WAITING_FOR_HUMAN',
      humanTaskId: 'h1',
      stageInstanceId: 'si-a',
    });
    await completeStage(runner, 'stage-cb-a-resume-h1', { ok: true, state: 'SUCCEEDED' });
    const execution = await executionPromise;
    return { world, runner, execution, released, names };
  };
  it('completes the callback once when the answer landed before the bind', async () => {
    const { world, runner, execution, released, names } = await runReleased({
      answeredWithCallback: false,
    });
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    expect(released).toEqual([
      {
        callbackId: world.gateCallbackBindings[0].callbackId,
        result: { released: 'gate_answered_early', humanTaskId: 'h1' },
      },
    ]);
    expect(runner.getOperation('await-h1').getStatus()).toBe('SUCCEEDED');
    // Released inside the existing step: no new operation names.
    expect(names.filter((name) => name.startsWith('release-'))).toEqual([]);
  });
  it('leaves the callback to the answer route when the answer captured it', async () => {
    const { execution, released } = await runReleased({ answeredWithCallback: true });
    expect(execution.getResult()).toEqual({ ok: true, intentId: 'i1', stages: 1 });
    expect(released).toEqual([]);
  });
});
