import { describe, expect, it, vi } from 'vitest';
import { __durableHandler } from '../index.js';

// A native intent (`engine: "native"`) is not run by the stage engine: its own
// loop takes it (native.js; native-loop.test.js drives that loop). This covers
// the fork in the orchestrator: which executions take which way, and that the
// way of a platform execution starts as it always did.
const setup = (metaOverrides = {}) => {
  const meta = {
    executionId: 'intent',
    intentId: 'intent',
    projectId: 'project',
    status: 'CREATED',
    engine: 'native',
    workflowId: null,
    workflowVersion: null,
    scope: null,
    repos: ['owner/repo'],
    primaryRepo: 'owner/repo',
    branch: 'aidlc/native',
    startedAt: '2026-11-26T00:00:00.000Z',
    ...metaOverrides,
  };
  const store = {
    getExecution: vi.fn(async () => ({ ...meta })),
    updateExecution: vi.fn(async (input) => ({ ...meta, ...input })),
    appendEvent: vi.fn(async () => {}),
    putStage: vi.fn(async () => {}),
    getStage: vi.fn(async () => null),
  };
  const deps = {
    store,
    loadPlan: vi.fn(async () => ({ valid: true, plan: { stages: [] } })),
    invokeRuntime: vi.fn(async () => ({ ok: true })),
    stopSession: vi.fn(async () => ({ stopped: true })),
    broadcast: vi.fn(async () => {}),
    openPr: vi.fn(async () => null),
    comparePrBranches: vi.fn(async () => ({ status: 'ahead' })),
  };
  const steps = [];
  const ctx = {
    step: async (name, fn) => {
      steps.push(name);
      return fn();
    },
    createCallback: vi.fn(async (name) => [Promise.resolve(JSON.stringify({ ok: true })), name]),
    logger: { info() {}, error() {} },
  };
  return {
    deps,
    steps,
    ctx,
    run: (event = {}) =>
      __durableHandler(
        { action: 'start', intentId: 'intent', executionId: 'intent', ...event },
        ctx,
        deps,
      ),
  };
};

describe('a native execution that reaches the orchestrator', () => {
  it.each(['DRAFT', 'RUNNING', 'WAITING', 'FAILED'])(
    'writes nothing for a %s execution that Start did not hand over',
    async (status) => {
      const world = setup({ status });

      await expect(world.run()).resolves.toEqual({
        ok: false,
        reason: 'native_execution_not_started',
      });

      // The read of the execution is the only durable step: the run is never
      // claimed, the workspace is never prepared and no plan is resolved. A
      // stray invocation cannot turn a draft into a failed intent.
      expect(world.steps).toEqual(['load-meta']);
      expect(world.deps.loadPlan).not.toHaveBeenCalled();
      expect(world.deps.invokeRuntime).not.toHaveBeenCalled();
      expect(world.ctx.createCallback).not.toHaveBeenCalled();
      expect(world.deps.store.updateExecution).not.toHaveBeenCalled();
      expect(world.deps.store.appendEvent).not.toHaveBeenCalled();
      expect(world.deps.store.putStage).not.toHaveBeenCalled();
      expect(world.deps.broadcast).not.toHaveBeenCalled();
      expect(world.deps.openPr).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a start', {}],
    // A native intent has no stage to start at: the field is not read.
    ['a start that names a stage', { startAtStageId: 'requirements-analysis' }],
  ])('runs %s on its own loop and never on the stage engine', async (_name, event) => {
    const world = setup();
    world.deps.invokeRuntime.mockResolvedValue({
      ok: false,
      reason: 'native_storage_unavailable',
    });

    await expect(world.run(event)).resolves.toEqual({
      ok: false,
      reason: 'native_storage_unavailable',
      detail: null,
    });

    // After the read of the execution every step is the native loop's: no run
    // is claimed by the stage engine, no workspace initialized, no plan loaded.
    expect(world.steps).toEqual([
      'load-meta',
      'native-claim',
      'native-prepare-event',
      'native-prepare-dispatch',
      'native-fail',
      'native-fail-event',
    ]);
    expect(world.deps.loadPlan).not.toHaveBeenCalled();
    expect(world.deps.store.putStage).not.toHaveBeenCalled();
    expect(world.deps.openPr).not.toHaveBeenCalled();
    expect(world.deps.invokeRuntime.mock.calls.map(([payload]) => payload.command)).toEqual([
      'native-prepare-start',
    ]);
  });

  it('leaves a platform execution on the stage engine', async () => {
    // The same harness without `engine` reaches the plan: the guard keys on the
    // stored engine only, and the step sequence starts as it always did.
    const world = setup({ engine: undefined, workflowId: 'workflow', workflowVersion: 1 });
    world.deps.loadPlan.mockResolvedValue({ valid: false, errors: [{ code: 'broken' }] });

    await expect(world.run()).resolves.toMatchObject({ ok: false, reason: 'plan_invalid' });

    expect(world.steps.slice(0, 2)).toEqual(['load-meta', 'mint-run-id']);
    expect(world.steps).toContain('load-plan');
    expect(world.deps.loadPlan).toHaveBeenCalledOnce();
  });
});
