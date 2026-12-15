// The loop of a native intent on the REAL durable runner: checkpoints,
// suspension and replay, with the production process store on DynamoDB Local.
//
// native-loop.test.js drives the control flow with a context that never
// replays. Here every job reports after the execution has suspended, and a
// member answers after it has suspended again, so each step forward is a new
// invocation of the handler that replays what came before. What must hold
// under replay: each job is dispatched once, one answer starts one turn, each
// event and each terminal write happens once, and the timer that marks a long
// turn as alive races the turn's callback as the loop expects.
//
// WHEN A CALLBACK IS COMPLETED HERE. Seen on this runner (SDK 2.2.0, testing
// 1.1.3) with a callback that is raced against a timer, for a success as for a
// failure: completed in the moment the invocation suspends, right after the
// timer started, it is not picked up, and nothing invokes the handler again
// before the timer fires. Completed before the wait begins, or once the
// execution has suspended, it is. So every completion in this file comes after
// a pause (`world.delayMs`, `suspended`), never in that moment. The loop
// itself looks again at every mark, so such a completion would be taken five
// minutes late and not be lost.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from '@aws/durable-execution-sdk-js-testing';
import { __durableHandler } from '../index.js';
import { supportsGateAttachments } from '../../shared/intent-attachment-keys.js';
import {
  FOUND,
  PREPARED,
  PREPARED_FOR_FILES,
  carryOn,
  createNativeStore,
  done,
  eventually,
  failedTurn,
  freeText,
  nativeWorld,
  reporting,
  waiting,
  withFiles,
} from './fixtures/native-world.js';

const accepted = (payload) => ({ ok: true, accepted: true, callbackId: payload.callbackId });

// Run the handler on the runner, and complete callbacks the way production
// does: by the durable operation, with a JSON body.
const PAUSE_MS = 300;
const pause = (ms = PAUSE_MS) => new Promise((resolve) => setTimeout(resolve, ms));

// The payload is the event Start sends for the launch the row names, or
// another one.
const startOnRunner = (world, payload = world.event()) => {
  // Long enough for the execution to suspend before a job reports and before
  // the member answers.
  world.delayMs = PAUSE_MS;
  const handler = withDurableExecution((event, ctx) => __durableHandler(event, ctx, world.deps));
  const runner = new LocalDurableTestRunner({ handlerFunction: handler });
  // The execution waits on the named timer and has suspended behind it.
  world.suspended = async (timer) => {
    await runner.getOperation(timer).waitForData(WaitingOperationStatus.STARTED);
    await pause();
  };
  const operation = async (callbackId) => {
    const name = await eventually(() => world.callbackNames.get(callbackId));
    return runner.getOperation(name).waitForData(WaitingOperationStatus.STARTED);
  };
  world.deliver = async (callbackId, body) =>
    (await operation(callbackId)).sendCallbackSuccess(body);
  world.failCallback = async (callbackId, message) =>
    (await operation(callbackId)).sendCallbackFailure({
      ErrorType: 'TimeoutError',
      ErrorMessage: message,
    });
  const execution = runner.run({ payload });
  return { runner, execution };
};

const operationNames = (execution) =>
  execution
    .getOperations()
    .map((operation) => operation.getOperationData()?.Name)
    .filter(Boolean);

describe.skipIf(!process.env.DYNAMODB_LOCAL_ENDPOINT)(
  'the loop of a native intent on the durable runner',
  () => {
    let store;
    let destroy;

    beforeAll(async () => {
      await LocalDurableTestRunner.setupTestEnvironment();
      ({ store, destroy } = await createNativeStore());
    }, 60_000);

    afterAll(async () => {
      await destroy?.();
      await LocalDurableTestRunner.teardownTestEnvironment();
    });

    // What the execution of a first start records among its operations when
    // its first turn asks, its second carries on and its third ends the intent.
    const FIRST_START_OPERATIONS = [
      'native-claim',
      'native-prepare-cb',
      'native-prepare-dispatch',
      'native-mark-running',
      'native-begin-0',
      'native-turn-0-cb',
      'native-turn-0-dispatch',
      'native-turn-0-stages',
      'gate-open-native-gate-0',
      'native-begin-1',
      'native-turn-1-dispatch',
      'native-turn-1-stages',
      'native-begin-2',
      'native-turn-2-dispatch',
      'native-turn-2-stages',
      'native-finish',
    ];

    it('runs from the start to the end across suspensions, with every side effect once', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Which plan should this run?'), carryOn(), done()],
        answers: [freeText('the small plan')],
      });
      const { execution } = startOnRunner(world);
      const finished = await execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 3 });
      // The handler was invoked again after each suspension, and replayed.
      expect(finished.getInvocations().length).toBeGreaterThan(1);

      // Each job once, and the answer in exactly one turn.
      expect(world.commands()).toEqual([
        'native-prepare-start',
        'native-turn-start',
        'native-turn-start',
        'native-turn-start',
      ]);
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'the small plan' },
        { kind: 'continue' },
      ]);
      // Each dispatch carried the real callback of its own durable operation.
      const callbackIds = world.invokes.map(({ payload }) => payload.callbackId);
      expect(new Set(callbackIds).size).toBe(4);

      // Each event once, in order.
      expect((await world.events()).map((event) => event.type)).toEqual([
        'v2.workspace.initializing',
        'v2.workspace.initialized',
        'v2.native.installed',
        'v2.question.asked',
        'v2.execution.succeeded',
      ]);
      expect(world.gates).toHaveLength(1);
      expect(await world.gate(world.gates[0])).toMatchObject({
        status: 'answered',
        answeredBy: 'u-member',
      });
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED', pendingHumanTaskId: null });

      // The operations the execution recorded are the loop's own.
      const names = operationNames(finished);
      expect(names[0]).toBe('load-meta');
      expect(names.slice(1).every((name) => name.includes('native-'))).toBe(true);
      expect(names).toEqual(expect.arrayContaining(FIRST_START_OPERATIONS));
      for (const once of ['native-claim', 'native-mark-running', 'native-finish']) {
        expect(names.filter((name) => name === once)).toHaveLength(1);
      }
    }, 60_000);

    it('asks the questions a turn reported once across suspensions, and gives the picks to one turn', async () => {
      const questions = [
        {
          text: 'Q1. Which scene?',
          type: 'single',
          options: [
            { label: 'A', description: 'Daytime skyline' },
            { label: 'B', description: 'Night skyline' },
          ],
        },
        { text: 'Q2. What is it called?', type: 'single', options: [] },
      ];
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          waiting('Two points decide the design.\n\n**Q1. Which scene?**\n1. A\n2. B', {
            wait: { kind: 'question', questions, message: 'Two points decide the design.' },
          }),
          done(),
        ],
        answers: [{ answers: [{ selectedOptions: [1] }, { freeText: 'Skyline Flap' }] }],
      });
      const { execution } = startOnRunner(world);
      const finished = await execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 2 });
      expect(finished.getInvocations().length).toBeGreaterThan(1);
      // One gate with the questions as they were reported, announced once.
      expect(world.gates).toHaveLength(1);
      const gate = await world.gate(world.gates[0]);
      expect(JSON.parse(gate.questions)).toEqual(questions);
      expect(gate).toMatchObject({ status: 'answered', message: 'Two points decide the design.' });
      const asked = world.broadcasts.filter((payload) => payload.action === 'agent.question');
      expect(asked).toHaveLength(1);
      expect(asked[0].message).toBe('Two points decide the design.');
      expect((await world.events()).filter(({ type }) => type === 'v2.question.asked')).toEqual([
        { type: 'v2.question.asked', summary: 'Agent asked 2 questions', actor: 'orchestrator' },
      ]);
      // The reply is made from the gate the step read back, in one turn.
      expect(world.turns()).toEqual([
        { kind: 'start' },
        {
          kind: 'answer',
          reply: 'Q1. Which scene?\nB — Night skyline\n\nQ2. What is it called?\nSkyline Flap',
        },
      ]);
    }, 60_000);

    it('marks a long turn as alive on a timer that races its callback, and still takes the result', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted, done()] });
      // One second in the place of five minutes.
      world.deps.nativeAliveSeconds = 1;
      const { execution } = startOnRunner(world);

      await eventually(() => world.turns().length === 1);
      const before = await world.row();
      // The turn outlives two marks, and reports while the third timer runs.
      await world.suspended('native-turn-0-timer-2');
      const marked = await world.row();
      expect(Date.parse(marked.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
      expect({ ...marked, updatedAt: before.updatedAt }).toEqual(before);

      await world.deliver(world.invokes[1].payload.callbackId, JSON.stringify(carryOn()));
      const finished = await execution;
      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 2 });
      // The turn that was waited for ran once, and its result started the next.
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'continue' }]);
      const alive = operationNames(finished).filter((name) =>
        name.startsWith('native-turn-0-alive-'),
      );
      expect(alive.length).toBeGreaterThanOrEqual(2);
      expect(new Set(alive).size).toBe(alive.length);
    }, 60_000);

    it('ends without a write when the intent is cancelled while a turn runs', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      world.deps.nativeAliveSeconds = 1;
      const { execution } = startOnRunner(world);

      await eventually(() => world.turns().length === 1);
      const cancelled = await world.cancel();
      const finished = await execution;

      expect(finished.getResult()).toEqual({
        ok: false,
        reason: 'retired',
        intentId: world.executionId,
      });
      expect(await world.row()).toEqual(cancelled);
      expect(world.turns()).toEqual([{ kind: 'start' }]);
    }, 60_000);

    it('fails the intent once when the callback of a turn times out, and stops the session once', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      const { execution } = startOnRunner(world);

      await eventually(() => world.turns().length === 1);
      await world.suspended('native-turn-0-timer-0');
      await world.failCallback(world.invokes[1].payload.callbackId, 'Callback timed out');
      const finished = await execution;

      expect(finished.getResult()).toMatchObject({
        ok: false,
        reason: 'native_turn_callback_failed',
      });
      expect(world.stops).toEqual([world.sessionId]);
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'native_turn_callback_failed' },
      });
      expect(
        (await world.events()).filter((event) => event.type === 'v2.execution.failed'),
      ).toHaveLength(1);
    }, 60_000);

    it('fails the turn whose callback is completed without a body, and does not go round', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      const { execution } = startOnRunner(world);

      await eventually(() => world.turns().length === 1);
      await world.suspended('native-turn-0-timer-0');
      await world.deliver(world.invokes[1].payload.callbackId);
      const finished = await execution;

      expect(finished.getResult()).toMatchObject({
        ok: false,
        reason: 'native_turn_result_invalid',
      });
      expect(
        operationNames(finished).filter((name) => name.startsWith('native-turn-0-alive-')),
      ).toEqual([]);
      expect(await world.row()).toMatchObject({ status: 'FAILED' });
    }, 60_000);

    const timesOf = (names, name) => names.filter((entry) => entry === name).length;

    // The operations that only the execution of a start over records, and the
    // records of a workspace that its launch takes off the row.
    const START_OVER_OPERATIONS = [
      'native-started-over-event',
      'native-start-over-stop',
      'native-start-over-grants',
    ];
    const RESUME_OPERATIONS = [
      'native-resumed-event',
      'native-resume-stop',
      'native-resume-grants',
    ];
    const NATIVE_RECORDS = [
      'nativeWorkspace',
      'nativeInstall',
      'nativeConversation',
      'nativeBegun',
    ];

    it('marks that the work has begun once across the replays of a first start', async () => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          waiting('Approve the requirements?', { begun: true }),
          { ...carryOn(), begun: true },
          { ...carryOn(), begun: true },
          done(),
        ],
        answers: [freeText('approved')],
      });
      const { execution } = startOnRunner(world);
      const finished = await execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 4 });
      // Every check before a turn after the first was replayed at least once.
      expect(finished.getInvocations().length).toBeGreaterThan(3);
      const row = await world.row();
      expect(row).toMatchObject({ status: 'SUCCEEDED', nativeBegun: true });
      // One write carried the mark, under the run: the check before the turn
      // that followed the first report. No replay and no later check wrote it.
      expect(world.writes.filter((write) => 'nativeBegun' in write)).toEqual([
        {
          executionId: world.executionId,
          ifOrchestratorRunId: row.orchestratorRunId,
          nativeBegun: true,
        },
      ]);
      const names = operationNames(finished);
      for (const check of [
        'native-begin-0',
        'native-begin-1',
        'native-begin-2',
        'native-begin-3',
      ]) {
        expect(timesOf(names, check)).toBe(1);
      }
      for (const resume of ['native-resumed-event', 'native-resume-stop', 'native-resume-grants']) {
        expect(names).not.toContain(resume);
      }
      for (const name of START_OVER_OPERATIONS) expect(names).not.toContain(name);
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'approved' },
        { kind: 'continue' },
        { kind: 'continue' },
      ]);
    }, 60_000);

    // A turn can report how far its methodology is, and the loop writes that
    // as the stage rows of the intent in an operation of its own after the
    // turn. `shape` and `build` are the states of the two stages that move.
    const progressAt = (shape, build) => ({
      scope: 'small',
      phases: [
        {
          id: 'design',
          name: 'Design',
          stages: [
            { id: 'survey', state: 'done' },
            { id: 'legacy', excluded: true },
            { id: 'shape', state: shape },
          ],
        },
        { id: 'delivery', name: 'Delivery', stages: [{ id: 'build', state: build }] },
      ],
    });
    const statesIn = (write) => write.stages.map(({ stageId, state }) => [stageId, state]);

    it('writes the stages of each turn once across suspensions and replays, and leaves the rows of its report after each', async () => {
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          reporting(waiting('Approve the shape?'), progressAt('running', 'pending')),
          // The turn of the answer: it looks at the rows when it is
          // dispatched, and reports once the execution has suspended.
          async (payload, w) => {
            seen.atSecondTurn = await w.stageStates();
            const result = reporting(done(), progressAt('done', 'running'));
            setTimeout(() => w.deliver(payload.callbackId, JSON.stringify(result)), PAUSE_MS);
            return accepted(payload);
          },
        ],
        answers: [
          async (gate, w) => {
            seen.atGate = await w.stageStates();
            await w.answer(gate.humanTaskId, freeText('yes'));
          },
        ],
      });
      const finished = await startOnRunner(world).execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 2 });
      // The handler was invoked again after the first report: for the answer
      // of its gate, and for the result of the second turn.
      expect(finished.getInvocations().length).toBeGreaterThan(2);

      // The rows after each turn are those of its report: the stage in
      // progress waits at the gate, runs with the turn of the answer, and is
      // as the last turn reported it at the end.
      expect(seen.atGate).toEqual({
        survey: 'SUCCEEDED',
        shape: 'WAITING_FOR_HUMAN',
        build: 'PENDING',
      });
      expect(seen.atSecondTurn).toEqual({
        survey: 'SUCCEEDED',
        shape: 'RUNNING',
        build: 'PENDING',
      });
      expect(await world.stageStates()).toEqual({
        survey: 'SUCCEEDED',
        shape: 'SUCCEEDED',
        build: 'RUNNING',
      });
      const row = await world.row();
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        currentPhase: 'delivery',
        currentStage: 'build',
      });
      expect(row.nativePlan.phases.map(({ id, stages }) => [id, stages])).toEqual([
        ['design', [{ id: 'survey' }, { id: 'legacy', excluded: true }, { id: 'shape' }]],
        ['delivery', [{ id: 'build' }]],
      ]);

      // Each operation of the stages once, and nothing written twice: the
      // report of the first turn, the stage that is worked on again before
      // the second, and what the report of the second changed. No replay
      // asked the store for any of them again.
      const names = operationNames(finished);
      for (const once of [
        'native-turn-0-stages',
        'native-begin-1',
        'native-turn-1-stages',
        'native-finish',
      ]) {
        expect(timesOf(names, once)).toBe(1);
      }
      expect(names.indexOf('native-turn-0-stages')).toBeLessThan(
        names.indexOf('gate-open-native-gate-0'),
      );
      expect(names.indexOf('native-turn-1-stages')).toBeLessThan(names.indexOf('native-finish'));
      expect(world.stageWrites.map(statesIn)).toEqual([
        [
          ['survey', 'SUCCEEDED'],
          ['shape', 'WAITING_FOR_HUMAN'],
          ['build', 'PENDING'],
        ],
        [['shape', 'RUNNING']],
        [
          ['shape', 'SUCCEEDED'],
          ['build', 'RUNNING'],
        ],
      ]);
      expect(world.stageWrites.map((write) => write.ifOrchestratorRunId)).toEqual(
        world.stageWrites.map(() => row.orchestratorRunId),
      );
      // An open page was told of each report once.
      expect(world.broadcasts.filter(({ action }) => action === 'agent.stage')).toHaveLength(2);
      expect(names.filter((name) => name.endsWith('-stages-event'))).toEqual([]);
    }, 60_000);

    it('says once across suspensions and replays that the progress of a run could not be read, and gives a page no stage while the rows stay in the table', async () => {
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          reporting(waiting('Approve the shape?'), progressAt('running', 'pending')),
          // Two turns in a row whose progress cannot be shown. The first one
          // looks at what a page is given when it is dispatched, and reports
          // once the execution has suspended.
          async (payload, w) => {
            seen.shownBefore = await w.shownStates();
            const result = reporting(carryOn(), null);
            setTimeout(() => w.deliver(payload.callbackId, JSON.stringify(result)), PAUSE_MS);
            return accepted(payload);
          },
          reporting(done(), null),
        ],
        answers: [freeText('yes')],
      });
      const finished = await startOnRunner(world).execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 3 });
      expect(finished.getInvocations().length).toBeGreaterThan(2);
      // While the report of the first turn stood, a page was given its rows.
      const reported = { survey: 'SUCCEEDED', shape: 'RUNNING', build: 'PENDING' };
      expect(seen.shownBefore).toEqual(reported);
      // The plan and the place are gone, and the timeline says so once. The
      // rows are still in the table, as the turn before left them: no replay
      // wrote one, and none is deleted. A page is given none of them.
      const row = await world.row();
      expect(row).not.toHaveProperty('nativePlan');
      expect(row).toMatchObject({ currentPhase: null, currentStage: null });
      expect(await world.stageStates()).toEqual(reported);
      expect(await world.shown()).toEqual({ plan: null, stages: [] });
      // What the loop asked of the store: the rows of the report, the stage
      // that is worked on again, and then no row for a report that cannot be
      // shown, with nothing to delete.
      const [first, flip, ...unshown] = world.stageWrites;
      expect(statesIn(first)).toEqual([
        ['survey', 'SUCCEEDED'],
        ['shape', 'WAITING_FOR_HUMAN'],
        ['build', 'PENDING'],
      ]);
      expect(statesIn(flip)).toEqual([['shape', 'RUNNING']]);
      expect(unshown.length).toBeGreaterThan(0);
      for (const write of unshown) {
        expect(write.nativePlan).toBeNull();
        expect(write.stages).toEqual([]);
      }
      for (const write of world.stageWrites) expect(write).not.toHaveProperty('removed');
      expect((await world.events()).map((event) => event.type)).toEqual([
        'v2.workspace.initializing',
        'v2.workspace.initialized',
        'v2.native.installed',
        'v2.question.asked',
        'v2.native.progressUnread',
        'v2.execution.succeeded',
      ]);
      expect(
        world.broadcasts.filter(({ noteType }) => noteType === 'v2.native.progressUnread'),
      ).toHaveLength(1);
      const names = operationNames(finished);
      expect(names.filter((name) => name.endsWith('-stages-event'))).toEqual([
        'native-turn-1-stages-event',
      ]);
      for (const once of ['native-turn-0-stages', 'native-turn-1-stages', 'native-turn-2-stages']) {
        expect(timesOf(names, once)).toBe(1);
      }
    }, 60_000);

    it('gives an answer with files to exactly one turn across suspensions, with the gate it came for', async () => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED_FOR_FILES,
          waiting('Which plan should this run?'),
          carryOn(),
          waiting('Which database?'),
          done(),
        ],
        answers: [
          withFiles(freeText('the small plan'), [
            { filename: 'plan.md', questionIndex: 0 },
            { filename: 'notes.md' },
          ]),
          freeText('Postgres'),
        ],
      });
      const { execution } = startOnRunner(world);
      const finished = await execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 4 });
      // After the answer the handler was invoked again, more than once, and
      // each time it read the answered gate from what the execution recorded.
      expect(finished.getInvocations().length).toBeGreaterThan(3);

      // Each job once. The turn of the answer names the gate and the file of
      // its question; no turn after it does.
      const [gateId] = world.gates;
      expect(world.commands()).toEqual([
        'native-prepare-start',
        'native-turn-start',
        'native-turn-start',
        'native-turn-start',
        'native-turn-start',
      ]);
      expect(world.turns()).toStrictEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'the small plan\nAttached file: plan.md', gate: gateId },
        { kind: 'continue' },
        { kind: 'answer', reply: 'Postgres' },
      ]);
      const names = operationNames(finished);
      for (const once of [
        'native-mark-running',
        'gate-open-native-gate-0',
        'gate-after-native-gate-0',
        'native-turn-0-dispatch',
        'native-turn-1-dispatch',
        'native-turn-2-dispatch',
        'native-turn-3-dispatch',
        'native-finish',
      ]) {
        expect(timesOf(names, once)).toBe(1);
      }

      // One write said that the run takes files, with its running mark: no
      // replay wrote it again.
      const row = await world.row();
      expect(row).toMatchObject({ status: 'SUCCEEDED', pendingHumanTaskId: null });
      expect(gateId).toBe(`eg-native-gate-0-${row.orchestratorRunId}`);
      expect(world.writes.filter((write) => 'gateAttachmentsRunId' in write)).toEqual([
        expect.objectContaining({
          status: 'RUNNING',
          ifOrchestratorRunId: row.orchestratorRunId,
          gateAttachmentsRunId: row.orchestratorRunId,
        }),
      ]);
      expect(supportsGateAttachments(row)).toBe(true);
      // The files are the gate's and the row's, once each.
      const gate = await world.gate(gateId);
      expect(gate.attachments.map(({ filename }) => filename)).toEqual(['plan.md', 'notes.md']);
      expect(row.answerAttachments).toEqual(gate.attachments);
    }, 60_000);

    // Operation names and their order are what an execution in progress is
    // replayed by: an answer with files adds, renames and moves none.
    it.each([
      ['without files', PREPARED, freeText('the small plan'), { reply: 'the small plan' }],
      [
        'with files',
        PREPARED_FOR_FILES,
        withFiles(freeText('the small plan'), [{ filename: 'plan.md', questionIndex: 0 }]),
        { reply: 'the small plan\nAttached file: plan.md', named: true },
      ],
    ])(
      'records the same operations in the same order for a first start whose one question was answered %s',
      async (_name, prepared, answer, { reply, named = false }) => {
        const world = await nativeWorld(store, {
          jobs: [prepared, waiting('Which plan should this run?'), carryOn(), done()],
          answers: [answer],
        });
        const finished = await startOnRunner(world).execution;

        expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 3 });
        expect(finished.getInvocations().length).toBeGreaterThan(1);
        const [gateId] = world.gates;
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          { kind: 'answer', reply, ...(named ? { gate: gateId } : {}) },
          { kind: 'continue' },
        ]);

        const names = operationNames(finished);
        expect(names).toEqual(expect.arrayContaining(FIRST_START_OPERATIONS));
        for (const name of FIRST_START_OPERATIONS) expect(timesOf(names, name)).toBe(1);
        for (const resume of [
          'native-resumed-event',
          'native-resume-stop',
          'native-resume-grants',
        ]) {
          expect(names).not.toContain(resume);
        }
        expect(names).toEqual([
          'load-meta',
          'native-claim',
          'native-prepare-event',
          'native-prepare-cb',
          'native-prepare-dispatch',
          'native-prepare-timer-0',
          'native-prepare-wait-0',
          'native-mark-running',
          'native-prepared-event',
          'native-installed-event',
          'native-begin-0',
          'native-turn-0-cb',
          'native-turn-0-dispatch',
          'native-turn-0-timer-0',
          'native-turn-0-wait-0',
          'native-turn-0-stages',
          'gate-pre-native-gate-0',
          'gate-open-native-gate-0',
          `await-${gateId}`,
          `bind-callback-${gateId}`,
          'gate-after-native-gate-0',
          'gate-unpark-native-gate-0',
          'native-begin-1',
          'native-turn-1-cb',
          'native-turn-1-dispatch',
          'native-turn-1-timer-0',
          'native-turn-1-wait-0',
          'native-turn-1-stages',
          'native-begin-2',
          'native-turn-2-cb',
          'native-turn-2-dispatch',
          'native-turn-2-timer-0',
          'native-turn-2-wait-0',
          'native-turn-2-stages',
          'native-finish',
          'native-finish-event',
        ]);
      },
      60_000,
    );

    it('resumes a failed intent across suspensions, with every side effect of the resume once', async () => {
      // The first execution: a turn reports that the work has begun, and the
      // turn of the answer fails.
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          waiting('Approve the requirements?', { begun: true }),
          failedTurn('native_turn_timeout'),
        ],
        answers: [freeText('approved')],
      });
      const first = await startOnRunner(world).execution;
      expect(first.getResult()).toEqual({ ok: false, reason: 'native_turn_timeout', detail: null });
      const failed = await world.row();
      expect(failed).toMatchObject({ status: 'FAILED', nativeBegun: true });

      // A member starts it again: a new durable execution, on a new runner.
      await world.resume({
        jobs: [FOUND, waiting('Approve the design?'), done()],
        answers: [freeText('yes, go on')],
      });
      // A deployment that retires grants, so the resume waits for their clock.
      const waited = [];
      world.deps.issueGatewayGrant = async () => 'grant';
      world.deps.retireGatewayGrant = async () => {};
      world.deps.awaitGrantIssuance = async (executionId) => {
        waited.push(executionId);
        return { waitedMs: 0 };
      };
      const finished = await startOnRunner(world).execution;

      expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 2 });
      expect(finished.getInvocations().length).toBeGreaterThan(1);

      // The launch of the event is claimed once, by one write, and the run is
      // asked for once before the session is stopped: no replay writes either
      // of them again.
      const claims = world.writes.filter((write) => 'orchestratorRunId' in write);
      expect(claims).toStrictEqual([
        {
          executionId: world.executionId,
          orchestratorRunId: expect.stringMatching(/^run-/),
          orchestratorStartedAt: expect.any(String),
          orchestratorExpiresAt: expect.any(String),
          fromStatus: 'CREATED',
          ifDurableExecutionName: world.launch,
        },
      ]);
      expect(world.writes.indexOf(claims[0])).toBe(0);
      expect(world.writes[1]).toStrictEqual({
        executionId: world.executionId,
        ifOrchestratorRunId: claims[0].orchestratorRunId,
      });
      expect(world.launch).not.toBe(failed.durableExecutionName);

      // The session is stopped once and the clock is waited for once, before
      // prepare; each job is dispatched once, under the run of the resume.
      expect(world.stops).toEqual([world.sessionId]);
      expect(waited).toEqual([world.executionId]);
      expect(world.reached).toEqual([
        'stop',
        'native-prepare-start',
        'native-turn-start',
        'native-turn-start',
      ]);
      const row = await world.row();
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        pendingHumanTaskId: null,
        nativeBegun: true,
      });
      expect(row.orchestratorRunId).not.toBe(failed.orchestratorRunId);
      expect(row.orchestratorRunId).toBe(claims[0].orchestratorRunId);
      expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual(
        Array.from({ length: 3 }, () => row.orchestratorRunId),
      );
      // Its first turn carries on, and the answer of its gate is one turn.
      expect(world.turns()).toEqual([{ kind: 'resume' }, { kind: 'answer', reply: 'yes, go on' }]);
      expect(world.gates).toHaveLength(1);

      // The resumed event once, first, and every other event once.
      expect(await world.newEvents()).toEqual([
        {
          type: 'v2.native.resumed',
          summary: 'Run resumed by Rhea Resumer',
          actor: 'orchestrator',
        },
        expect.objectContaining({ type: 'v2.workspace.initializing' }),
        expect.objectContaining({ type: 'v2.workspace.initialized', summary: 'Workspace ready' }),
        expect.objectContaining({ type: 'v2.native.installed' }),
        expect.objectContaining({ type: 'v2.question.asked' }),
        {
          type: 'v2.execution.succeeded',
          summary: 'Completed after 2 runs of the agent since it was resumed',
          actor: 'orchestrator',
        },
      ]);
      expect(
        world.broadcasts.filter((payload) => payload.noteType === 'v2.native.resumed'),
      ).toHaveLength(1);
      // The mark is on the row: the resumed run does not write it again.
      expect(world.writes.filter((write) => 'nativeBegun' in write)).toEqual([]);

      const names = operationNames(finished);
      for (const once of [
        'native-claim',
        'native-resumed-event',
        'native-resume-stop',
        'native-resume-grants',
        'native-prepare-dispatch',
        'native-mark-running',
        'native-turn-0-dispatch',
        'native-turn-1-dispatch',
        'native-finish',
      ]) {
        expect(timesOf(names, once)).toBe(1);
      }
      // The operations of the resume come before prepare, in this order.
      const order = [
        'native-claim',
        'native-resumed-event',
        'native-prepare-event',
        'native-resume-stop',
        'native-resume-grants',
        'native-prepare-cb',
        'native-prepare-dispatch',
      ];
      expect(names.filter((name) => order.includes(name))).toEqual(order);
      for (const name of START_OVER_OPERATIONS) expect(names).not.toContain(name);
    }, 60_000);

    // A member starts over an intent that failed or was cancelled: a new
    // durable execution, whose row Start has marked for a start over. The row
    // of a cancelled intent names no run, so only the mark tells the loop.
    //
    // The loop takes the mark off the row with its claim, in its first
    // invocation. Every later invocation replays from a row that holds no mark
    // and names the run of this loop, as the row of a resume names a run. What
    // the launch follows is therefore read once, from the row as the execution
    // recorded it (`load-meta`): an invocation that read the row again would
    // run the operations of a resume, under other names than the execution
    // recorded.
    it.each([
      [
        'a failed intent',
        async () => {
          const world = await nativeWorld(store, {
            jobs: [
              PREPARED,
              waiting('Approve the requirements?', { begun: true }),
              failedTurn('native_turn_timeout'),
            ],
            answers: [freeText('approved')],
          });
          const first = await startOnRunner(world).execution;
          expect(first.getResult()).toEqual({
            ok: false,
            reason: 'native_turn_timeout',
            detail: null,
          });
          expect(await world.row()).toMatchObject({ status: 'FAILED' });
          return world;
        },
      ],
      [
        'a cancelled intent',
        async () => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED, { ...carryOn(), begun: true }, waiting('Approve the plan?')],
            answers: [async (_gate, w) => w.cancel()],
          });
          const first = await startOnRunner(world).execution;
          expect(first.getResult()).toMatchObject({ ok: false, reason: 'retired' });
          await eventually(async () => (await world.row()).status === 'CANCELLED');
          return world;
        },
      ],
    ])(
      'starts %s over across suspensions, with every side effect of the start over once',
      async (_name, arrange) => {
        const world = await arrange();
        // The attempt before: the work had begun, and the runtime left its
        // records. Start takes them off the row with the launch, and marks it.
        const ended = await world.leaveRecords();
        expect(ended).toMatchObject({ nativeBegun: true });
        expect(ended).not.toHaveProperty('nativeStartOver');
        // What the row holds while the execution is suspended: behind the job
        // of prepare, and behind the gate of its question.
        const seen = {};
        const launched = await world.startOver({
          jobs: [
            async (payload, w) => {
              seen.whilePreparing = await w.row();
              setTimeout(() => w.deliver(payload.callbackId, JSON.stringify(PREPARED)), PAUSE_MS);
              return accepted(payload);
            },
            waiting('Which plan should this run?'),
            done(),
          ],
          answers: [
            async (gate, w) => {
              seen.whileWaiting = await w.row();
              await w.answer(gate.humanTaskId, freeText('the small plan'));
            },
          ],
        });
        expect(launched).toMatchObject({
          status: 'CREATED',
          durableExecutionName: world.launch,
          nativeStartOver: true,
        });
        expect(launched.orchestratorRunId ?? null).toBe(ended.orchestratorRunId ?? null);
        for (const record of NATIVE_RECORDS) expect(launched).not.toHaveProperty(record);
        // The event of the execution: handed over as a start over, and
        // nothing else of it. It is the same for every invocation.
        expect(world.event()).toEqual({
          action: 'start-over',
          intentId: world.executionId,
          executionId: world.executionId,
          durableExecutionName: world.launch,
        });
        // A deployment that retires grants, so the run waits for their clock.
        const waited = [];
        world.deps.issueGatewayGrant = async () => 'grant';
        world.deps.retireGatewayGrant = async () => {};
        world.deps.awaitGrantIssuance = async (executionId) => {
          waited.push(executionId);
          return { waitedMs: 0 };
        };
        const finished = await startOnRunner(world).execution;

        expect(finished.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 2 });
        // The handler was invoked again after the claim, more than once: for
        // the result of prepare, for the first turn, for the answer.
        expect(finished.getInvocations().length).toBeGreaterThan(3);

        // The launch of the event is claimed once, by one write, which takes
        // the mark of the start over off the row, and the run is asked for
        // once before the session is stopped: no replay writes either of them
        // again.
        const claims = world.writes.filter((write) => 'orchestratorRunId' in write);
        expect(claims).toStrictEqual([
          {
            executionId: world.executionId,
            orchestratorRunId: expect.stringMatching(/^run-/),
            orchestratorStartedAt: expect.any(String),
            orchestratorExpiresAt: expect.any(String),
            fromStatus: 'CREATED',
            ifDurableExecutionName: world.launch,
            nativeStartOver: null,
          },
        ]);
        expect(world.writes.indexOf(claims[0])).toBe(0);
        expect(world.writes.filter((write) => 'nativeStartOver' in write)).toEqual(claims);
        expect(world.writes[1]).toStrictEqual({
          executionId: world.executionId,
          ifOrchestratorRunId: claims[0].orchestratorRunId,
        });
        expect(world.launch).not.toBe(ended.durableExecutionName);
        // From its claim on, the row looked to every invocation as the row of
        // a resume does: no mark, and a run. The execution went on as the
        // start over it began as.
        for (const row of [seen.whilePreparing, seen.whileWaiting]) {
          expect(row).toMatchObject({ orchestratorRunId: claims[0].orchestratorRunId });
          expect(row).not.toHaveProperty('nativeStartOver');
        }
        expect(seen.whilePreparing).toMatchObject({ status: 'CREATED' });
        expect(seen.whileWaiting).toMatchObject({ status: 'WAITING' });

        // The session is stopped once and the clock is waited for once,
        // before prepare; each job is dispatched once, under the run that
        // started over, and prepare under the name of one that empties.
        expect(world.stops).toEqual([world.sessionId]);
        expect(waited).toEqual([world.executionId]);
        expect(world.reached).toEqual([
          'stop',
          'native-prepare-anew-start',
          'native-turn-start',
          'native-turn-start',
        ]);
        const callbackIds = world.invokes.map(({ payload }) => payload.callbackId);
        expect(new Set(callbackIds).size).toBe(3);
        const row = await world.row();
        expect(row).toMatchObject({ status: 'SUCCEEDED', pendingHumanTaskId: null });
        expect(row.orchestratorRunId).toBe(claims[0].orchestratorRunId);
        expect(row.orchestratorRunId).not.toBe(ended.orchestratorRunId ?? null);
        expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual(
          Array.from({ length: 3 }, () => row.orchestratorRunId),
        );
        // Its first turn is the start, with the request: the mark of the
        // attempt before is gone, and no turn of this one reported work.
        expect(world.turns()).toEqual([
          { kind: 'start' },
          { kind: 'answer', reply: 'the small plan' },
        ]);
        expect(world.gates).toHaveLength(1);
        expect(world.writes.filter((write) => 'nativeBegun' in write)).toEqual([]);
        expect(row).not.toHaveProperty('nativeBegun');
        expect(row).not.toHaveProperty('nativeStartOver');

        // The event of the start over once, first, and every other event once.
        expect(await world.newEvents()).toEqual([
          {
            type: 'v2.native.startedOver',
            summary: 'Run started over by Rhea Resumer',
            actor: 'orchestrator',
          },
          expect.objectContaining({ type: 'v2.workspace.initializing' }),
          expect.objectContaining({
            type: 'v2.workspace.initialized',
            summary: 'Workspace prepared',
          }),
          expect.objectContaining({ type: 'v2.native.installed' }),
          expect.objectContaining({ type: 'v2.question.asked' }),
          {
            type: 'v2.execution.succeeded',
            summary: 'Completed after 2 runs of the agent since it was started over',
            actor: 'orchestrator',
          },
        ]);
        expect(
          world.broadcasts.filter((payload) => payload.noteType === 'v2.native.startedOver'),
        ).toHaveLength(1);
        expect((await world.events()).map((event) => event.type)).not.toContain(
          'v2.native.resumed',
        );

        const names = operationNames(finished);
        for (const once of [
          'native-claim',
          'native-started-over-event',
          'native-start-over-stop',
          'native-start-over-grants',
          'native-prepare-dispatch',
          'native-mark-running',
          'native-turn-0-dispatch',
          'gate-open-native-gate-0',
          'native-turn-1-dispatch',
          'native-finish',
        ]) {
          expect(timesOf(names, once)).toBe(1);
        }
        // The operations of the start over come before prepare, in this
        // order, and none of a resume is among them.
        const order = [
          'native-claim',
          'native-started-over-event',
          'native-prepare-event',
          'native-start-over-stop',
          'native-start-over-grants',
          'native-prepare-cb',
          'native-prepare-dispatch',
        ];
        expect(names.filter((name) => order.includes(name))).toEqual(order);
        for (const name of RESUME_OPERATIONS) expect(names).not.toContain(name);
        // Everything the execution recorded, in order: what it is replayed by.
        const [gateId] = world.gates;
        expect(names).toEqual([
          'load-meta',
          'native-claim',
          'native-started-over-event',
          'native-prepare-event',
          'native-start-over-stop',
          'native-start-over-grants',
          'native-prepare-cb',
          'native-prepare-grant-id',
          'native-prepare-dispatch',
          'native-prepare-timer-0',
          'native-prepare-wait-0',
          'retire-grant-native-prepare',
          'native-mark-running',
          'native-prepared-event',
          'native-installed-event',
          'native-begin-0',
          'native-turn-0-cb',
          'native-turn-0-grant-id',
          'native-turn-0-dispatch',
          'native-turn-0-timer-0',
          'native-turn-0-wait-0',
          'retire-grant-native-turn-0',
          'native-turn-0-stages',
          'gate-pre-native-gate-0',
          'gate-open-native-gate-0',
          `await-${gateId}`,
          `bind-callback-${gateId}`,
          'gate-after-native-gate-0',
          'gate-unpark-native-gate-0',
          'native-begin-1',
          'native-turn-1-cb',
          'native-turn-1-grant-id',
          'native-turn-1-dispatch',
          'native-turn-1-timer-0',
          'native-turn-1-wait-0',
          'retire-grant-native-turn-1',
          'native-turn-1-stages',
          'native-finish',
          'native-finish-event',
        ]);
      },
      60_000,
    );

    // An intent that no loop claimed is launched again, and the execution of
    // the earlier launch wakes up after all: the row names another launch.
    // `own` is what the execution of the later launch does: the name it asks
    // prepare under, what prepare answers, and the operations that are its
    // own beside those of a first start.
    it.each([
      [
        'a first start',
        async () => nativeWorld(store),
        { marked: false, prepare: 'native-prepare-start', prepared: PREPARED, operations: [] },
      ],
      [
        'a resume',
        async () => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED, failedTurn('native_turn_timeout')],
          });
          const first = await startOnRunner(world).execution;
          expect(first.getResult()).toMatchObject({ ok: false, reason: 'native_turn_timeout' });
          await world.resume();
          return world;
        },
        {
          marked: false,
          prepare: 'native-prepare-start',
          prepared: FOUND,
          operations: ['native-resumed-event', 'native-resume-stop'],
        },
      ],
      [
        // Its row is marked for a start over, and stays so when it is
        // launched again: the later launch is the start over.
        'a start over',
        async () => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED, failedTurn('native_turn_timeout')],
          });
          const first = await startOnRunner(world).execution;
          expect(first.getResult()).toMatchObject({ ok: false, reason: 'native_turn_timeout' });
          await world.startOver();
          expect(world.event()).toMatchObject({ action: 'start-over' });
          return world;
        },
        {
          marked: true,
          prepare: 'native-prepare-anew-start',
          prepared: PREPARED,
          operations: ['native-started-over-event', 'native-start-over-stop'],
        },
      ],
    ])(
      'ends the execution of an earlier launch of %s as retired, with no operation after the claim',
      async (_name, arrange, launch) => {
        const world = await arrange();
        const stale = world.launch;
        await world.resume({ jobs: [launch.prepared, done()] });
        expect(world.launch).not.toBe(stale);
        const before = { row: await world.row(), events: await world.events() };
        expect(before.row.nativeStartOver).toBe(launch.marked ? true : undefined);

        const late = await startOnRunner(world, world.event({ launch: stale })).execution;

        expect(late.getResult()).toEqual({
          ok: false,
          reason: 'retired',
          intentId: world.executionId,
        });
        expect(operationNames(late)).toEqual(['load-meta', 'native-claim']);
        // The one write it asked for is the claim of its own launch, which the
        // store refused, with the mark of a start over where the row holds one.
        expect(world.writes).toStrictEqual([
          {
            executionId: world.executionId,
            orchestratorRunId: expect.stringMatching(/^run-/),
            orchestratorStartedAt: expect.any(String),
            orchestratorExpiresAt: expect.any(String),
            fromStatus: 'CREATED',
            ifDurableExecutionName: stale,
            ...(launch.marked ? { nativeStartOver: null } : {}),
          },
        ]);
        expect(await world.row()).toEqual(before.row);
        expect(await world.events()).toEqual(before.events);
        expect(world.broadcasts).toEqual([]);
        expect(world.stops).toEqual([]);
        expect(world.reached).toEqual([]);

        // The execution of the launch that the row names runs it to the end.
        const own = await startOnRunner(world).execution;
        expect(own.getResult()).toEqual({ ok: true, intentId: world.executionId, turns: 1 });
        const claims = world.writes.filter((write) => 'orchestratorRunId' in write);
        expect(claims.map((write) => write.ifDurableExecutionName)).toEqual([stale, world.launch]);
        expect(timesOf(operationNames(own), 'native-claim')).toBe(1);
        const row = await world.row();
        expect(row).toMatchObject({
          status: 'SUCCEEDED',
          orchestratorRunId: claims[1].orchestratorRunId,
          durableExecutionName: world.launch,
        });
        expect(row).not.toHaveProperty('nativeStartOver');
        expect(world.commands()).toEqual([launch.prepare, 'native-turn-start']);
        // It ran as what the row said the launch follows, across its replays.
        expect(own.getInvocations().length).toBeGreaterThan(1);
        expect(
          operationNames(own).filter((name) =>
            [...RESUME_OPERATIONS, ...START_OVER_OPERATIONS].includes(name),
          ),
        ).toEqual(launch.operations);
      },
      60_000,
    );

    it('ends without a write when the intent is cancelled at a gate', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve the plan?')],
        answers: [async (_gate, w) => w.cancel()],
      });
      const { execution } = startOnRunner(world);
      const finished = await execution;

      expect(finished.getResult()).toEqual({
        ok: false,
        reason: 'retired',
        intentId: world.executionId,
      });
      // The cancel wakes the loop before it writes the row, as the route does.
      await eventually(async () => (await world.row()).status === 'CANCELLED');
      expect(await world.row()).toMatchObject({ status: 'CANCELLED', pendingHumanTaskId: null });
      expect(await world.gate(world.gates[0])).toMatchObject({ status: 'superseded' });
    }, 60_000);
  },
);

// The stop of a session that did not land is a step that fails, which the
// service tries again after a wait. Time is skipped here, so that the waits
// between the attempts do not slow the suite; no test in this block waits on a
// timer of the loop, which would fire at once.
describe.skipIf(!process.env.DYNAMODB_LOCAL_ENDPOINT)(
  'the stop of a session on the durable runner',
  () => {
    let store;
    let destroy;

    beforeAll(async () => {
      await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true });
      ({ store, destroy } = await createNativeStore());
    }, 60_000);

    afterAll(async () => {
      await destroy?.();
      await LocalDurableTestRunner.teardownTestEnvironment();
    });

    // The runtime starts the job of prepare and loses every answer, as often
    // as the service tries the dispatch. `running` holds what it started.
    const unanswered = async () => {
      const running = new Set();
      const lost = (payload) => {
        running.add(payload.callbackId);
        throw new Error('socket hang up');
      };
      const world = await nativeWorld(store, { jobs: Array.from({ length: 12 }, () => lost) });
      return { world, running };
    };
    const stopsWith = (world, running, lands) => {
      const stops = [];
      world.deps.stopSession = async (sessionId) => {
        stops.push(sessionId);
        if (!lands(stops.length))
          return { stopped: false, notFound: false, error: 'Rate exceeded' };
        running.clear();
        return { stopped: true };
      };
      return stops;
    };

    it('tries a stop that did not land again as the same operation, and fails the intent once it has', async () => {
      const { world, running } = await unanswered();
      const stops = stopsWith(world, running, (attempt) => attempt === 3);
      const { execution } = startOnRunner(world);
      const finished = await execution;

      expect(finished.getResult()).toMatchObject({
        ok: false,
        reason: 'native_prepare_dispatch_failed',
        detail: 'socket hang up',
      });
      // One dispatch with one callback, however often it was tried.
      expect(new Set(world.invokes.map(({ payload }) => payload.callbackId)).size).toBe(1);
      expect(stops).toEqual([world.sessionId, world.sessionId, world.sessionId]);
      expect(running.size).toBe(0);
      expect(
        operationNames(finished).filter((name) => name === 'native-prepare-unanswered'),
      ).toHaveLength(1);
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'native_prepare_dispatch_failed', message: 'socket hang up' },
      });
      expect(
        (await world.events()).filter((event) => event.type === 'v2.execution.failed'),
      ).toHaveLength(1);
    }, 60_000);

    it('gives the stop up after its attempts, and says in the failure that a job may still be running', async () => {
      const { world, running } = await unanswered();
      const stops = stopsWith(world, running, () => false);
      const { execution } = startOnRunner(world);
      const finished = await execution;

      const detail =
        'socket hang up (the session of the agent could not be stopped, so a job may still be running in its workspace)';
      expect(finished.getResult()).toEqual({
        ok: false,
        reason: 'native_prepare_dispatch_failed',
        detail,
      });
      expect(stops).toHaveLength(8);
      expect(running.size).toBe(1);
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'native_prepare_dispatch_failed', message: detail },
      });
    }, 60_000);

    // The stop before the workspace of a start over is emptied is that step as
    // well. The rows are seeded as their runs left them: a failed one names
    // its run, a cancelled one names none.
    it.each([
      ['a failed intent', { status: 'FAILED' }, 'run-failed'],
      ['a cancelled intent', { status: 'CANCELLED' }, null],
    ])(
      'tries the stop of a start over of %s again as the same operation, and sends prepare only once it has landed',
      async (_name, meta, ended) => {
        const world = await nativeWorld(store, { meta });
        if (ended) {
          await store.updateExecution({ executionId: world.executionId, orchestratorRunId: ended });
        }
        const launched = await world.startOver({
          // Prepare is refused at once: this block waits on no timer of the loop.
          jobs: [() => ({ ok: false, reason: 'native_storage_unavailable' })],
        });
        expect(launched).toMatchObject({
          status: 'CREATED',
          durableExecutionName: world.launch,
          nativeStartOver: true,
        });
        expect(launched.orchestratorRunId ?? null).toBe(ended);
        const stops = [];
        const sentByThen = [];
        world.deps.stopSession = async (sessionId) => {
          stops.push(sessionId);
          sentByThen.push(world.invokes.length);
          return stops.length < 3
            ? { stopped: false, notFound: false, error: 'Rate exceeded' }
            : { stopped: true };
        };
        const finished = await startOnRunner(world).execution;

        expect(finished.getResult()).toEqual({
          ok: false,
          reason: 'native_storage_unavailable',
          detail: null,
        });
        // Two stops that the service refused and the one that landed, in one
        // operation, and nothing was sent to the runtime before the last.
        expect(stops).toEqual([world.sessionId, world.sessionId, world.sessionId]);
        expect(sentByThen).toEqual([0, 0, 0]);
        const names = operationNames(finished);
        expect(names.filter((name) => name === 'native-start-over-stop')).toHaveLength(1);
        expect(names.indexOf('native-start-over-stop')).toBeLessThan(
          names.indexOf('native-prepare-dispatch'),
        );
        expect(world.commands()).toEqual(['native-prepare-anew-start']);
        // Said once, however often the step of the stop ran.
        expect((await world.newEvents()).map((event) => event.type)).toEqual([
          'v2.native.startedOver',
          'v2.workspace.initializing',
          'v2.execution.failed',
        ]);
        const row = await world.row();
        expect(row).toMatchObject({
          status: 'FAILED',
          failure: { code: 'native_storage_unavailable' },
        });
        // The claim took the mark off once, however often the stop was tried.
        expect(row).not.toHaveProperty('nativeStartOver');
        expect(world.writes.filter((write) => 'nativeStartOver' in write)).toHaveLength(1);
      },
      60_000,
    );
  },
);
