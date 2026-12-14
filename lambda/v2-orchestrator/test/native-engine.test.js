import { describe, expect, it, vi } from 'vitest';
import { intentSessionIdFor } from '../../shared/runtime-session-ids.js';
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
    // What the loop of a native intent reads and writes of its stages, around
    // a turn. No execution here gets as far as a turn.
    listStages: vi.fn(async () => []),
    writeNativeStages: vi.fn(async () => []),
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
      expect(world.deps.store.writeNativeStages).not.toHaveBeenCalled();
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
    expect(world.deps.store.writeNativeStages).not.toHaveBeenCalled();
    expect(world.deps.openPr).not.toHaveBeenCalled();
    expect(world.deps.invokeRuntime.mock.calls.map(([payload]) => payload.command)).toEqual([
      'native-prepare-start',
    ]);
  });

  // Start resumes a failed native intent by handing it over again: the row
  // still names the run that failed.
  it('runs a resume on its own loop, and stops the session in the runtime the intent is pinned to', async () => {
    const environment = {
      runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/native',
      runtimeEndpoint: 'revision_r_3',
    };
    const world = setup({
      orchestratorRunId: 'run-failed',
      starterName: 'Rhea Resumer',
      environment,
      // The run that failed had prepared the workspace.
      nativeWorkspace: { repos: [{ repo: 'owner/repo', startCommit: 'a'.repeat(40) }] },
    });
    world.deps.invokeRuntime.mockResolvedValue({
      ok: false,
      reason: 'native_storage_unavailable',
    });

    await expect(world.run({ durableExecutionName: 'intent-intent-launch-2' })).resolves.toEqual({
      ok: false,
      reason: 'native_storage_unavailable',
      detail: null,
    });

    // The steps of a first start, with the two of a resume where they belong.
    expect(world.steps).toEqual([
      'load-meta',
      'native-claim',
      'native-resumed-event',
      'native-prepare-event',
      'native-resume-stop',
      'native-prepare-dispatch',
      'native-fail',
      'native-fail-event',
    ]);
    // The claim is for the launch that the event names, and the session is
    // stopped by the run that owns the intent: the loop asks for it first.
    const [[claim], [owner]] = world.deps.store.updateExecution.mock.calls;
    expect(claim).toMatchObject({
      fromStatus: 'CREATED',
      ifDurableExecutionName: 'intent-intent-launch-2',
    });
    expect(claim).not.toHaveProperty('ifOrchestratorUnclaimed');
    expect(Object.keys(claim)).not.toContain('nativeStartOver');
    expect(claim.orchestratorRunId).toMatch(/^run-/);
    expect(owner).toEqual({ executionId: 'intent', ifOrchestratorRunId: claim.orchestratorRunId });
    expect(world.deps.store.updateExecution.mock.invocationCallOrder[1]).toBeLessThan(
      world.deps.stopSession.mock.invocationCallOrder[0],
    );
    // The session of the intent, in the runtime of its environment, before
    // prepare is sent there.
    expect(world.deps.stopSession.mock.calls).toEqual([
      [
        intentSessionIdFor('intent'),
        {
          agentRuntimeArn: environment.runtimeArn,
          qualifier: environment.runtimeEndpoint,
          capacityProviderArn: null,
        },
      ],
    ]);
    expect(world.deps.stopSession.mock.invocationCallOrder[0]).toBeLessThan(
      world.deps.invokeRuntime.mock.invocationCallOrder[0],
    );
    expect(world.deps.store.appendEvent.mock.calls[0][0]).toMatchObject({
      type: 'v2.native.resumed',
      summary: 'Run resumed by Rhea Resumer',
    });
    // Its checkouts are recorded, so prepare is asked under the name every
    // image knows.
    expect(world.deps.invokeRuntime.mock.calls.map(([payload]) => payload.command)).toEqual([
      'native-prepare-start',
    ]);
    expect(world.deps.loadPlan).not.toHaveBeenCalled();
    expect(world.deps.store.putStage).not.toHaveBeenCalled();
    expect(world.deps.store.writeNativeStages).not.toHaveBeenCalled();
    expect(world.deps.openPr).not.toHaveBeenCalled();
  });

  it('asks a resume of a row that records no checkouts for a prepare that empties the workspace', async () => {
    const world = setup({ orchestratorRunId: 'run-failed' });
    world.deps.invokeRuntime.mockResolvedValue({
      ok: false,
      reason: 'native_storage_unavailable',
    });
    await world.run({ durableExecutionName: 'intent-intent-launch-2' });
    expect(world.steps).toContain('native-resume-stop');
    expect(world.deps.invokeRuntime.mock.calls.map(([payload]) => payload.command)).toEqual([
      'native-prepare-anew-start',
    ]);
  });

  // Start marks the row of a launch that starts the intent over, and the loop
  // reads the mark there (native.js). The handler hands the loop the launch
  // and nothing else of the event. A row can say it for every intent: the one
  // of a failed intent names the run that failed, as for a resume, and the one
  // of a cancelled intent names no run, as for a first start.
  const ENDED = [
    ['a failed intent, whose row names the run that failed', { orchestratorRunId: 'run-failed' }],
    ['a cancelled intent, whose row names no run', { orchestratorRunId: null }],
  ];
  const STORAGE_UNAVAILABLE = { ok: false, reason: 'native_storage_unavailable' };
  // The steps of a native execution whose prepare is refused at once: those
  // of a first start, with the two of a resume or of a start over where they
  // belong.
  const FIRST_START_STEPS = [
    'load-meta',
    'native-claim',
    'native-prepare-event',
    'native-prepare-dispatch',
    'native-fail',
    'native-fail-event',
  ];
  const RESUME_STEPS = [
    'load-meta',
    'native-claim',
    'native-resumed-event',
    'native-prepare-event',
    'native-resume-stop',
    'native-prepare-dispatch',
    'native-fail',
    'native-fail-event',
  ];
  const START_OVER_STEPS = [
    'load-meta',
    'native-claim',
    'native-started-over-event',
    'native-prepare-event',
    'native-start-over-stop',
    'native-prepare-dispatch',
    'native-fail',
    'native-fail-event',
  ];
  const commandsOf = (world) =>
    world.deps.invokeRuntime.mock.calls.map(([payload]) => payload.command);
  const eventTypesOf = (world) =>
    world.deps.store.appendEvent.mock.calls.map(([event]) => event.type);

  // Start hands a launch over under `start`, and under `start-over` where the
  // row is marked for a start over, so that an orchestrator from before leaves
  // such a launch alone. The handler takes both as a start, and what the loop
  // does follows the row under either.
  describe.each(['start-over', 'start'])('an invocation under the action "%s"', (action) => {
    it.each(ENDED)(
      'runs a row that is marked for a start over as one, for %s: it says so, and stops the session before prepare',
      async (_name, row) => {
        const environment = {
          runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/native',
          runtimeEndpoint: 'revision_r_3',
        };
        const world = setup({
          ...row,
          nativeStartOver: true,
          starterName: 'Rhea Resumer',
          environment,
        });
        world.deps.invokeRuntime.mockResolvedValue({
          ok: false,
          reason: 'native_workspace_not_emptied',
          detail: 'a directory could not be removed',
        });

        await expect(
          world.run({ action, durableExecutionName: 'intent-intent-launch-2' }),
        ).resolves.toEqual({
          ok: false,
          reason: 'native_workspace_not_emptied',
          detail: 'a directory could not be removed',
        });

        // The steps of a first start, with the two of a start over where they
        // belong, and none of a resume.
        expect(world.steps).toEqual(START_OVER_STEPS);
        // The claim is for the launch that the event names, and takes the
        // mark off the row in the same write. The session is stopped by the
        // run that owns the intent: the loop asks for it first.
        const [[claim], [owner]] = world.deps.store.updateExecution.mock.calls;
        expect(claim).toStrictEqual({
          executionId: 'intent',
          orchestratorRunId: expect.stringMatching(/^run-/),
          orchestratorStartedAt: expect.any(String),
          orchestratorExpiresAt: expect.any(String),
          fromStatus: 'CREATED',
          ifDurableExecutionName: 'intent-intent-launch-2',
          nativeStartOver: null,
        });
        expect(owner).toEqual({
          executionId: 'intent',
          ifOrchestratorRunId: claim.orchestratorRunId,
        });
        expect(world.deps.store.updateExecution.mock.invocationCallOrder[1]).toBeLessThan(
          world.deps.stopSession.mock.invocationCallOrder[0],
        );
        // The session of the intent, in the runtime of its environment, before
        // the job that empties the workspace is sent there.
        expect(world.deps.stopSession.mock.calls).toEqual([
          [
            intentSessionIdFor('intent'),
            {
              agentRuntimeArn: environment.runtimeArn,
              qualifier: environment.runtimeEndpoint,
              capacityProviderArn: null,
            },
          ],
        ]);
        expect(world.deps.stopSession.mock.invocationCallOrder[0]).toBeLessThan(
          world.deps.invokeRuntime.mock.invocationCallOrder[0],
        );
        // Prepare is asked under the name of one that empties the workspace,
        // and handed nothing else of the start over: the row says it.
        const [[prepare]] = world.deps.invokeRuntime.mock.calls;
        expect(prepare).toEqual({
          command: 'native-prepare-anew-start',
          projectId: 'project',
          intentId: 'intent',
          executionId: 'intent',
          orchestratorRunId: claim.orchestratorRunId,
          callbackId: 'native-prepare-cb',
        });
        expect(eventTypesOf(world)).toEqual([
          'v2.native.startedOver',
          'v2.workspace.initializing',
          'v2.execution.failed',
        ]);
        expect(world.deps.store.appendEvent.mock.calls[0][0]).toMatchObject({
          type: 'v2.native.startedOver',
          summary: 'Run started over by Rhea Resumer',
        });
        expect(world.deps.loadPlan).not.toHaveBeenCalled();
        expect(world.deps.store.putStage).not.toHaveBeenCalled();
        expect(world.deps.store.writeNativeStages).not.toHaveBeenCalled();
        expect(world.deps.openPr).not.toHaveBeenCalled();
      },
    );

    const run = async (row) => {
      const world = setup({ ...row, starterName: 'Rhea Resumer' });
      world.deps.invokeRuntime.mockResolvedValue(STORAGE_UNAVAILABLE);
      await expect(
        world.run({ action, durableExecutionName: 'intent-intent-launch-2' }),
      ).resolves.toEqual({ ...STORAGE_UNAVAILABLE, detail: null });
      return world;
    };
    const claimOf = (world) => world.deps.store.updateExecution.mock.calls[0][0];

    it('runs a row without the mark that names a run as a resume', async () => {
      const world = await run({ orchestratorRunId: 'run-failed' });
      expect(world.steps).toEqual(RESUME_STEPS);
      expect(world.deps.store.appendEvent.mock.calls[0][0]).toMatchObject({
        type: 'v2.native.resumed',
        summary: 'Run resumed by Rhea Resumer',
      });
      expect(Object.keys(claimOf(world))).not.toContain('nativeStartOver');
    });

    it('runs a row without the mark that names no run as a first start, and stops no session', async () => {
      const world = await run({ orchestratorRunId: null });
      expect(world.steps).toEqual(FIRST_START_STEPS);
      expect(world.deps.stopSession).not.toHaveBeenCalled();
      expect(eventTypesOf(world)).toEqual(['v2.workspace.initializing', 'v2.execution.failed']);
      expect(commandsOf(world)).toEqual(['native-prepare-start']);
      expect(Object.keys(claimOf(world))).not.toContain('nativeStartOver');
    });
  });

  // The mark is `true`, which is all the store writes in that place. A row
  // that held anything else there would be left to what the rest of it says.
  // The store here stands in for the real one, so it can hand over such a row.
  describe.each([
    ['false', false],
    ['the word as text', 'true'],
    ['a number', 1],
    ['an object', { nativeStartOver: true }],
    ['nothing', null],
  ])('a row that holds %s in the place of the mark of a start over', (_name, mark) => {
    const run = async (row) => {
      const world = setup({ ...row, nativeStartOver: mark, starterName: 'Rhea Resumer' });
      world.deps.invokeRuntime.mockResolvedValue(STORAGE_UNAVAILABLE);
      await expect(
        world.run({ action: 'start-over', durableExecutionName: 'intent-intent-launch-2' }),
      ).resolves.toEqual({ ...STORAGE_UNAVAILABLE, detail: null });
      return world;
    };

    it('is run as a resume when it names a run', async () => {
      const world = await run({ orchestratorRunId: 'run-failed' });
      expect(world.steps).toEqual(RESUME_STEPS);
      const [[claim]] = world.deps.store.updateExecution.mock.calls;
      expect(Object.keys(claim)).not.toContain('nativeStartOver');
    });

    it('is run as a first start when it names no run', async () => {
      const world = await run({ orchestratorRunId: null });
      expect(world.steps).toEqual(FIRST_START_STEPS);
      expect(world.deps.stopSession).not.toHaveBeenCalled();
      const [[claim]] = world.deps.store.updateExecution.mock.calls;
      expect(Object.keys(claim)).not.toContain('nativeStartOver');
    });
  });

  // The event says nothing of a start over beside its action. A word in it
  // that says so is not read: the handler hands the loop the launch alone.
  it.each([
    ['names a run, which is a resume', { orchestratorRunId: 'run-failed' }, RESUME_STEPS],
    ['names no run, which is a first start', { orchestratorRunId: null }, FIRST_START_STEPS],
  ])(
    'changes nothing for an event that says `startOver: true` when the row holds no mark and %s',
    async (_name, row, steps) => {
      const run = async (event) => {
        const world = setup({ ...row, starterName: 'Rhea Resumer' });
        world.deps.invokeRuntime.mockResolvedValue(STORAGE_UNAVAILABLE);
        const result = await world.run({
          durableExecutionName: 'intent-intent-launch-2',
          ...event,
        });
        return { world, result };
      };
      const without = await run({});
      const withWord = await run({ startOver: true });

      expect(withWord.result).toEqual({ ...STORAGE_UNAVAILABLE, detail: null });
      expect(withWord.result).toEqual(without.result);
      expect(withWord.world.steps).toEqual(steps);
      expect(withWord.world.steps).toEqual(without.world.steps);
      const did = (world) => ({
        writes: world.deps.store.updateExecution.mock.calls.map(([input]) =>
          Object.keys(input).toSorted(),
        ),
        events: eventTypesOf(world),
        commands: commandsOf(world),
        stops: world.deps.stopSession.mock.calls.length,
      });
      expect(did(withWord.world)).toEqual(did(without.world));
      expect(did(withWord.world).events).not.toContain('v2.native.startedOver');
      expect(did(withWord.world).writes.flat()).not.toContain('nativeStartOver');
    },
  );

  // An action the handler does not know is no start: what an orchestrator from
  // before this change does with `start-over`, which is why Start hands a
  // marked launch over under that action. Nothing is read, written or sent,
  // and the intent stays as Start left it, to be started again.
  it.each([
    ['another word', 'restart'],
    ['a start over in other letters', 'START-OVER'],
    ['a start over with a space', 'start over'],
    ['no action', undefined],
    ['nothing', null],
  ])('ignores an invocation whose action is %s, also for a marked row', async (_name, action) => {
    const world = setup({ orchestratorRunId: 'run-failed', nativeStartOver: true });

    await expect(
      world.run({ action, durableExecutionName: 'intent-intent-launch-2' }),
    ).resolves.toEqual({ ok: false, reason: 'not_a_start' });

    expect(world.steps).toEqual([]);
    expect(world.deps.store.getExecution).not.toHaveBeenCalled();
    expect(world.deps.store.updateExecution).not.toHaveBeenCalled();
    expect(world.deps.store.appendEvent).not.toHaveBeenCalled();
    expect(world.deps.broadcast).not.toHaveBeenCalled();
    expect(world.deps.stopSession).not.toHaveBeenCalled();
    expect(world.deps.invokeRuntime).not.toHaveBeenCalled();
    expect(world.ctx.createCallback).not.toHaveBeenCalled();
    expect(world.deps.loadPlan).not.toHaveBeenCalled();
  });

  // Start names the durable execution of a launch in the event, and the loop
  // claims that launch alone. An event from before Start did so names none.
  it.each([
    ['the name of the event', 'intent-intent-0123456789abcdef', 'intent-intent-0123456789abcdef'],
    [
      'another name of another event',
      'intent-intent-fedcba9876543210',
      'intent-intent-fedcba9876543210',
    ],
    ['no launch for an event without one', undefined, null],
    ['no launch for a name that is nothing', null, null],
    ['no launch for a name that is no string', { name: 'intent-intent-0123456789abcdef' }, null],
  ])('hands the loop %s as its launch', async (_name, durableExecutionName, launch) => {
    const world = setup();
    world.deps.invokeRuntime.mockResolvedValue({
      ok: false,
      reason: 'native_storage_unavailable',
    });

    await world.run(durableExecutionName === undefined ? {} : { durableExecutionName });

    const [[claim]] = world.deps.store.updateExecution.mock.calls;
    expect(claim).toMatchObject({ executionId: 'intent', fromStatus: 'CREATED' });
    expect(claim.orchestratorRunId).toMatch(/^run-/);
    expect(claim.ifDurableExecutionName ?? null).toBe(launch);
    expect(Object.hasOwn(claim, 'ifDurableExecutionName')).toBe(launch !== null);
  });

  it('writes and runs nothing for a launch that the store does not let the loop claim', async () => {
    const world = setup({ orchestratorRunId: 'run-failed' });
    world.deps.store.updateExecution.mockRejectedValue(
      Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      }),
    );

    await expect(world.run({ durableExecutionName: 'intent-intent-launch-1' })).resolves.toEqual({
      ok: false,
      reason: 'retired',
      intentId: 'intent',
    });

    expect(world.steps).toEqual(['load-meta', 'native-claim']);
    expect(world.deps.store.updateExecution).toHaveBeenCalledOnce();
    expect(world.deps.store.appendEvent).not.toHaveBeenCalled();
    expect(world.deps.broadcast).not.toHaveBeenCalled();
    expect(world.deps.stopSession).not.toHaveBeenCalled();
    expect(world.deps.invokeRuntime).not.toHaveBeenCalled();
    expect(world.ctx.createCallback).not.toHaveBeenCalled();
  });

  it('stops no session for a first start', async () => {
    const world = setup();
    world.deps.invokeRuntime.mockResolvedValue({
      ok: false,
      reason: 'native_storage_unavailable',
    });
    await world.run();
    expect(world.deps.stopSession).not.toHaveBeenCalled();
    const types = world.deps.store.appendEvent.mock.calls.map(([event]) => event.type);
    expect(types).not.toContain('v2.native.resumed');
    expect(types).not.toContain('v2.native.startedOver');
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

  // Nothing of a start over is read for a platform execution: not a word in
  // the event, and not the action, which Start sends for a native intent
  // alone. The handler takes `start-over` as a start whatever the engine, so
  // the stage engine runs such an execution as it does under `start`.
  describe.each([
    ['says `startOver: true`', { startOver: true }],
    ['has the action of a start over', { action: 'start-over' }],
  ])('a platform execution whose event %s', (_name, word) => {
    it.each([
      ['one that failed before', { orchestratorRunId: 'run-failed' }],
      ['one that names no run', {}],
      // A field of a native intent on a row that is none.
      ['one whose row holds the mark of a start over', { nativeStartOver: true }],
    ])('runs on the stage engine as before: %s', async (_row, row) => {
      const platform = { ...row, engine: undefined, workflowId: 'workflow', workflowVersion: 1 };
      const run = async (event) => {
        const world = setup(platform);
        world.deps.loadPlan.mockResolvedValue({ valid: false, errors: [{ code: 'broken' }] });
        return { world, result: await world.run(event) };
      };
      const without = await run({});
      const withWord = await run(word);

      expect(withWord.result).toMatchObject({ ok: false, reason: 'plan_invalid' });
      expect(withWord.result).toEqual(without.result);
      // The same steps in the same order, and none of the native loop.
      expect(withWord.world.steps).toEqual(without.world.steps);
      expect(withWord.world.steps.slice(0, 2)).toEqual(['load-meta', 'mint-run-id']);
      expect(withWord.world.steps).toContain('load-plan');
      expect(withWord.world.steps.filter((name) => name.startsWith('native-'))).toEqual([]);
      expect(withWord.world.deps.loadPlan).toHaveBeenCalledOnce();
      // What it wrote, said, sent to the runtime and stopped is what it does
      // without the word.
      const did = ({ deps }) => ({
        writes: deps.store.updateExecution.mock.calls.map(([input]) =>
          Object.keys(input).toSorted(),
        ),
        events: deps.store.appendEvent.mock.calls.map(([event]) => event.type),
        commands: deps.invokeRuntime.mock.calls.map(([payload]) => payload.command),
        stops: deps.stopSession.mock.calls.length,
      });
      expect(did(withWord.world)).toEqual(did(without.world));
      expect(did(withWord.world).events).not.toContain('v2.native.startedOver');
      expect(did(withWord.world).writes.flat()).not.toContain('nativeStartOver');
      expect(
        did(withWord.world).commands.filter((command) => command.startsWith('native-')),
      ).toEqual([]);
    });
  });
});
