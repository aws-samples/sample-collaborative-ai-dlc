// The loop of a native intent (native.js), driven turn by turn with scripted
// results of every kind. The process store is the production one on DynamoDB
// Local (fixtures/native-world.js); the runtime and the member are scripted.
// Replay on the real durable runner is in native-loop-replay.test.js.

import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __durableHandler } from '../index.js';
import { NATIVE_CONTINUE_LIMIT } from '../native.js';
import { supportsGateAttachments } from '../../shared/intent-attachment-keys.js';
import { nativeStageInstanceId, shownNativeProgress } from '../../shared/native-progress.js';
import { stopSession as stopRuntimeSession } from '../../shared/runtime-session.js';
import {
  FOUND,
  FOUND_FOR_FILES,
  PREPARED,
  PREPARED_FOR_FILES,
  RESUMER,
  carryOn,
  chooseContinue,
  createNativeStore,
  directCtx,
  done,
  eventually,
  failedTurn,
  freeText,
  nativeWorld,
  needsAttention,
  noWords,
  reporting,
  waiting,
  withFiles,
} from './fixtures/native-world.js';

// One invocation of the handler, with the event Start sends for the launch the
// row names. Another `event` is the one of another launch, or one that names
// no launch.
const start = (world, ctx = directCtx(world), event = world.event()) => ({
  ctx,
  result: __durableHandler(event, ctx, world.deps),
});

const questionsOf = (gate) => JSON.parse(gate.questions);

// A job that is accepted and reports nothing by itself: the test decides what
// its callback gets, and when.
const accepted = (payload) => ({ ok: true, accepted: true, callbackId: payload.callbackId });

describe.skipIf(!process.env.DYNAMODB_LOCAL_ENDPOINT)('the loop of a native intent', () => {
  let store;
  let destroy;
  // The stage rows in the table itself, for a test that changes them as
  // nothing of the platform does.
  let stageTable;

  beforeAll(async () => {
    ({ store, destroy, stageTable } = await createNativeStore());
  }, 60_000);

  afterAll(async () => {
    await destroy?.();
  });

  // An intent whose first execution ran as scripted and ended as failed.
  const failedIntent = async ({ jobs, answers = [], meta } = {}) => {
    const world = await nativeWorld(store, { jobs, answers, meta });
    await expect(start(world).result).resolves.toMatchObject({ ok: false });
    expect(await world.row()).toMatchObject({ status: 'FAILED' });
    return world;
  };

  // An intent whose first execution ran as scripted up to a question and was
  // cancelled there: Cancel closed the gate, stopped the session and took the
  // run off the row.
  const cancelledIntent = async ({
    jobs = [PREPARED, waiting('Approve the plan?')],
    meta,
  } = {}) => {
    const world = await nativeWorld(store, {
      jobs,
      meta,
      answers: [async (_gate, w) => w.cancel()],
    });
    await expect(start(world).result).resolves.toMatchObject({ ok: false, reason: 'retired' });
    await eventually(async () => (await world.row()).status === 'CANCELLED');
    return world;
  };

  // What the watchdog does with an intent that is being started and whose
  // durable execution is gone (repairExpiredDurableExecution in the intents
  // Lambda): the row fails with the reason, under the run it names. Nothing
  // else on it changes: not the run, and not the mark of a start over.
  const failedByWatchdog = async (world) => {
    const row = await world.row();
    return store.updateExecution({
      executionId: world.executionId,
      projectId: 'p1',
      status: 'FAILED',
      fromStatus: row.status,
      startedAt: row.startedAt,
      completedAt: new Date().toISOString(),
      failureReason: 'durable_execution_not_found',
      pendingHumanTaskId: null,
      resumeRequired: null,
      ...(row.orchestratorRunId ? { ifOrchestratorRunId: row.orchestratorRunId } : {}),
    });
  };

  // The two names the job of prepare is asked under. Every image knows the
  // first. The second is for a launch that follows a run and finds no record
  // of its checkouts: only an image that empties the workspace knows it.
  const PREPARE = 'native-prepare-start';
  const PREPARE_ANEW = 'native-prepare-anew-start';
  // What a launch is to its loop. `marked`: the row holds the mark of a start
  // over, which the claim takes off. `prepare`: the name prepare is asked under.
  const PLAIN = { marked: false, prepare: PREPARE };
  const STARTING_OVER = { marked: true, prepare: PREPARE_ANEW };

  // The two launches of an intent: its first start, and the resume of one that
  // failed, whose row records its checkouts. `jobs` scripts the execution that
  // follows.
  const LAUNCHES = [
    ['a first start', (jobs) => nativeWorld(store, { jobs }), PLAIN],
    [
      'a resume',
      async (jobs) => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs });
        return world;
      },
      PLAIN,
    ],
  ];
  // An intent that was launched, that no loop claimed, and that a member
  // started again: the row names the later launch, and the execution of the
  // earlier one may still wake up.
  const RELAUNCHES = [
    [
      'a first start that was never picked up',
      async (jobs) => {
        const world = await nativeWorld(store);
        await world.resume({ jobs });
        return world;
      },
      PLAIN,
    ],
    [
      'a resume that was never picked up',
      async (jobs) => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume();
        await world.resume({ jobs });
        return world;
      },
      PLAIN,
    ],
    // A start over is launched once: its row is being started, and Start
    // takes such a row again only as a resume. The row keeps the mark of the
    // start over until a loop has claimed, so both launches are one.
    [
      'a start over of a failed intent that was never picked up',
      async (jobs) => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.startOver();
        await world.resume({ jobs });
        return world;
      },
      STARTING_OVER,
    ],
    [
      'a start over of a cancelled intent that was never picked up',
      async (jobs) => {
        const world = await cancelledIntent();
        await world.startOver();
        await world.resume({ jobs });
        return world;
      },
      STARTING_OVER,
    ],
  ];
  // What the attempt before a start over did: a turn of it reported that the
  // work had begun, so its row holds the mark.
  const BEGAN = [PREPARED, { ...carryOn(), begun: true }];
  // The launches that start an intent over: of one that failed, and of one
  // that was cancelled, whose row names no run. The runtime had left its
  // records on the row, and Start took them off and marked the row. `jobs` and
  // `answers` script the execution that follows, and `starter` is the member
  // who started over.
  const STARTS_OVER = [
    [
      'a start over of a failed intent',
      async (jobs, answers, starter) => {
        const world = await failedIntent({ jobs: [...BEGAN, failedTurn('cli_error')] });
        await world.leaveRecords();
        await world.startOver({ jobs, answers, starter });
        return world;
      },
      STARTING_OVER,
    ],
    [
      'a start over of a cancelled intent',
      async (jobs, answers, starter) => {
        const world = await cancelledIntent({ jobs: [...BEGAN, waiting('Approve the plan?')] });
        await world.leaveRecords();
        await world.startOver({ jobs, answers, starter });
        return world;
      },
      STARTING_OVER,
    ],
  ];
  // Every launch that Start invokes a loop for.
  const EVERY_LAUNCH = [...LAUNCHES, ...STARTS_OVER];

  // What the loop asked the store to write to claim the run, and what such a
  // write holds: for the launch of its event, or on the status alone for an
  // event that names none. The claim of a row that is marked for a start over
  // takes the mark off in the same write, and no other claim names the mark.
  const claimWrites = (world) => world.writes.filter((write) => 'orchestratorRunId' in write);
  const claimOf = (world, launch, { marked = false } = {}) => ({
    executionId: world.executionId,
    orchestratorRunId: expect.stringMatching(/^run-/),
    orchestratorStartedAt: expect.any(String),
    orchestratorExpiresAt: expect.any(String),
    fromStatus: 'CREATED',
    ...(launch ? { ifDurableExecutionName: launch } : {}),
    ...(marked ? { nativeStartOver: null } : {}),
  });
  // The mark of a start over on the row, and what the loop asked the store to
  // write of it.
  const MARK = 'nativeStartOver';
  const startOverWrites = (world) => world.writes.filter((write) => MARK in write);
  const retiredFrom = (world) => ({ ok: false, reason: 'retired', intentId: world.executionId });
  // The claim of the loop of `launch` reaches no table: it throws an error that
  // is no refusal. Every other write goes to the store. `undefined` is the
  // claim of a loop whose event names no launch.
  const claimThrows = (world, launch) => {
    const write = world.deps.store.updateExecution;
    world.deps.store.updateExecution = async (input) => {
      if (!('orchestratorRunId' in input) || input.ifDurableExecutionName !== launch) {
        return write(input);
      }
      world.writes.push(input);
      throw Object.assign(new Error('throttled'), {
        name: 'ProvisionedThroughputExceededException',
      });
    };
  };

  // The operations of a first start whose first turn asks and whose second
  // turn ends the intent, in order: `gateId` is the gate of the question.
  // Each turn has one for its stages (`native-turn-<n>-stages`), after its
  // own last one and before what follows the turn.
  const firstStartOperations = (gateId) => [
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
    `gate-pre-native-gate-0`,
    `gate-open-native-gate-0`,
    `await-${gateId}`,
    `bind-callback-${gateId}`,
    `gate-after-native-gate-0`,
    `gate-unpark-native-gate-0`,
    'native-begin-1',
    'native-turn-1-cb',
    'native-turn-1-dispatch',
    'native-turn-1-timer-0',
    'native-turn-1-wait-0',
    'native-turn-1-stages',
    'native-finish',
    'native-finish-event',
  ];
  // The same for a start over: the operations of a first start, with its own
  // after the claim and before the job of prepare.
  const startOverOperations = (gateId) => [
    'load-meta',
    'native-claim',
    'native-started-over-event',
    'native-prepare-event',
    'native-start-over-stop',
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
    `gate-pre-native-gate-0`,
    `gate-open-native-gate-0`,
    `await-${gateId}`,
    `bind-callback-${gateId}`,
    `gate-after-native-gate-0`,
    `gate-unpark-native-gate-0`,
    'native-begin-1',
    'native-turn-1-cb',
    'native-turn-1-dispatch',
    'native-turn-1-timer-0',
    'native-turn-1-wait-0',
    'native-turn-1-stages',
    'native-finish',
    'native-finish-event',
  ];

  describe('start, answer, finish', () => {
    it('prepares the workspace, asks what the first turn asked, and gives the answer to exactly one turn', async () => {
      const message = 'Which plan should this run?\n\nI propose the plan poc: five stages.';
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [
          async (payload, w) => {
            seen.whilePreparing = await w.row();
            setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(PREPARED)));
            return accepted(payload);
          },
          waiting(message),
          done(),
        ],
        answers: [
          async (gate, w) => {
            seen.whileWaiting = await w.row();
            await w.answer(gate.humanTaskId, freeText('  the small plan\n'));
          },
        ],
      });
      const { ctx, result } = start(world);

      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 2 });

      // The runtime: prepare, then one turn for the start and one for the answer.
      expect(world.commands()).toEqual([
        'native-prepare-start',
        'native-turn-start',
        'native-turn-start',
      ]);
      expect(world.invokes.every(({ sessionId }) => sessionId === world.sessionId)).toBe(true);
      // Prepare is handed ids, the run and its callback, and nothing of the
      // intent.
      const runId = seen.whilePreparing.orchestratorRunId;
      expect(world.invokes[0].payload).toEqual({
        command: 'native-prepare-start',
        projectId: 'p1',
        intentId: world.executionId,
        executionId: world.executionId,
        orchestratorRunId: runId,
        callbackId: 'cb-native-prepare-cb',
      });
      // Every job names the run that the row holds: the runtime starts none
      // whose run has gone.
      expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
        runId,
        runId,
        runId,
      ]);
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'the small plan' },
      ]);

      // The row on its way: claimed while the workspace is prepared, parked at
      // the gate, succeeded at the end.
      expect(seen.whilePreparing).toMatchObject({ status: 'CREATED' });
      expect(seen.whilePreparing.orchestratorRunId).toMatch(/^run-/);
      expect(seen.whilePreparing.orchestratorStartedAt).toEqual(expect.any(String));
      const [gateId] = world.gates;
      expect(seen.whileWaiting).toMatchObject({ status: 'WAITING', pendingHumanTaskId: gateId });
      const row = await world.row();
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        pendingHumanTaskId: null,
        orchestratorRunId: seen.whilePreparing.orchestratorRunId,
      });
      expect(row.completedAt).toEqual(expect.any(String));
      expect(row.failure ?? null).toBeNull();

      // The gate, as the page reads it: a question without a stage and without
      // a section, whose one entry holds the message, answered by the member.
      const gate = await world.gate(gateId);
      expect(gateId).toBe(`eg-native-gate-0-${row.orchestratorRunId}`);
      expect(gate).toMatchObject({
        kind: 'question',
        status: 'answered',
        stageInstanceId: null,
        sectionIndex: null,
        unitSlug: null,
        options: null,
        prompt: 'Which plan should this run?',
        orchestratorRunId: row.orchestratorRunId,
        answeredBy: 'u-member',
        answeredByName: 'Mia Member',
      });
      expect(questionsOf(gate)).toEqual([{ text: message, type: 'single', options: [] }]);
      // The turn reported no questions of its own, so the message is the question.
      expect(gate).not.toHaveProperty('message');

      // The timeline.
      expect(await world.events()).toEqual([
        {
          type: 'v2.workspace.initializing',
          summary: 'Preparing the workspace (1 repository)…',
          actor: 'orchestrator',
        },
        { type: 'v2.workspace.initialized', summary: 'Workspace prepared', actor: 'orchestrator' },
        {
          type: 'v2.native.installed',
          summary: 'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
          actor: 'orchestrator',
        },
        {
          type: 'v2.question.asked',
          summary: 'Agent asked 1 question',
          actor: 'orchestrator',
        },
        {
          type: 'v2.execution.succeeded',
          summary: 'Completed after 2 runs of the agent',
          actor: 'orchestrator',
        },
      ]);

      // What a page is told while it is open, in this order.
      const live = world.broadcasts.map((payload) =>
        [payload.action, payload.state ?? payload.status ?? payload.noteType]
          .filter(Boolean)
          .join(' '),
      );
      expect(live).toEqual([
        'agent.workspace INITIALIZING',
        'agent.execution RUNNING',
        'agent.workspace INITIALIZED',
        'agent.note v2.native.installed',
        'agent.execution RUNNING',
        'agent.question',
        'agent.execution WAITING',
        'agent.execution RUNNING',
        'agent.execution SUCCEEDED',
      ]);
      const asked = world.broadcasts.find((payload) => payload.action === 'agent.question');
      expect(asked).toMatchObject({
        intentId: world.executionId,
        projectId: 'p1',
        humanTaskId: gateId,
        kind: 'question',
        stageInstanceId: null,
      });
      expect(JSON.parse(asked.questions)).toEqual(questionsOf(gate));
      expect(asked).not.toHaveProperty('message');

      // Every operation is its own durable identity, and the stage engine ran
      // none of its own beyond reading the row.
      expect(new Set(ctx.names).size).toBe(ctx.names.length);
      expect(ctx.names[0]).toBe('load-meta');
      expect(ctx.names.slice(1).every((name) => name.includes('native-'))).toBe(true);
      expect(ctx.names).toEqual(firstStartOperations(gateId));
    });

    it('gives a job the time of its kind, and expects its heartbeat', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, done()] });
      const { ctx, result } = start(world);
      await result;
      expect(ctx.callbacks.get('cb-native-prepare-cb').options).toEqual({
        timeout: { hours: 2 },
        heartbeatTimeout: { minutes: 15 },
      });
      expect(ctx.callbacks.get('cb-native-turn-0-cb').options).toEqual({
        timeout: { hours: 8 },
        heartbeatTimeout: { minutes: 15 },
      });
    });

    it('says in the timeline when a workspace and its install were already there', async () => {
      const world = await nativeWorld(store, {
        meta: { repos: ['owner/repo', 'owner/other'] },
        jobs: [
          {
            ...PREPARED,
            reused: true,
            methodology: {
              ...PREPARED.methodology,
              reused: true,
              sources: [
                ...PREPARED.methodology.sources,
                {
                  repository: 'https://example.com/plugins/a.git',
                  ref: null,
                  commit: 'b'.repeat(40),
                },
                {
                  repository: 'https://example.com/plugins/b.git',
                  ref: null,
                  commit: 'c'.repeat(40),
                },
              ],
            },
          },
          done(),
        ],
      });
      await start(world).result;
      expect((await world.events()).map((event) => event.summary)).toEqual([
        'Preparing the workspace (2 repositories)…',
        'Workspace ready',
        'AI-DLC 2.11.5 is installed from awslabs/aidlc-workflows at 30d674ed, with 2 further sources',
        'Completed after 1 run of the agent',
      ]);
    });

    it('names a methodology it has no name for by its id, and says nothing of an install that is not reported', async () => {
      const other = await nativeWorld(store, {
        jobs: [{ ...PREPARED, methodology: { id: 'other', reused: false } }, done()],
      });
      await start(other).result;
      expect((await other.events()).map((event) => event.summary)).toContain('other installed');

      const none = await nativeWorld(store, { jobs: [{ ok: true, reused: false }, done()] });
      await start(none).result;
      expect((await none.events()).map((event) => event.type)).toEqual([
        'v2.workspace.initializing',
        'v2.workspace.initialized',
        'v2.execution.succeeded',
      ]);
    });

    it('starts one turn for one answer, also when the answer is sent twice', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve the plan?'), done()],
        answers: [
          async (gate, w) => {
            await w.answer(gate.humanTaskId, freeText('yes'));
            // The second submit finds a gate that is no longer pending.
            await expect(w.answer(gate.humanTaskId, freeText('no'))).resolves.toBeNull();
          },
        ],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'yes' }]);
      expect(await world.gate(world.gates[0])).toMatchObject({ answer: freeText('yes') });
    });

    it('takes an answer that arrived before the gate was bound to its callback', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, waiting('Approve?'), done()] });
      const inner = world.deps.store.createHumanTask;
      // The member answers the instant the gate exists, before the loop binds.
      world.deps.store.createHumanTask = async (input) => {
        const created = await inner(input);
        await world.answer(input.humanTaskId, freeText('approved'));
        return created;
      };
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
      expect(world.turns()[1]).toEqual({ kind: 'answer', reply: 'approved' });
      // The callback nobody will complete is released.
      expect(world.released).toHaveLength(1);
    });

    it('asks again when a gate was answered in a way that is no reply', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve the plan?'), done()],
        answers: [{ decision: 'approve' }, freeText('approved')],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
      expect(world.gates).toHaveLength(2);
      // The same question, with the reason it is asked again above it.
      const again = await world.gate(world.gates[1]);
      expect(questionsOf(again)).toEqual(questionsOf(await world.gate(world.gates[0])));
      expect(again.message).toBe('The answer could not be read. Answer again.');
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'approved' }]);
    });

    it('asks with a text of its own when a turn waits without a message', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting(''), done()],
        answers: [freeText('go on')],
      });
      await start(world).result;
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)[0].text).toBe('The agent waits for an answer.');
    });
  });

  describe('a turn that reports its questions', () => {
    const SCENE = {
      text: 'Q1. [Product] What should the scene look like?',
      type: 'single',
      options: [
        { label: 'A', description: 'Daytime skyline' },
        { label: 'B', description: 'Night skyline' },
        { label: 'Other (please specify)' },
      ],
    };
    const EXTRAS = {
      text: 'Q2. [Product] Which extras does it get?\n\nPick every one that applies.',
      type: 'multi',
      options: [{ label: 'Best score' }, { label: 'Pause' }, { label: 'Start screen' }],
    };
    const NAME = { text: 'Q3. [Developer] What is the game called?', type: 'single', options: [] };
    const SAID = 'I wrote 3 questions for the requirements.\n\n| Topic | Questions |\n|---|---|';
    // A turn says everything in its message, the questions included as text,
    // and reports the questions and what it said beside them in its wait.
    const WHOLE = `${SAID}\n\n**Which scene should it be?**\n1. Day\n2. Night`;
    const asks = (questions, beside = SAID) =>
      waiting(WHOLE, {
        wait: {
          kind: 'question',
          subject: 'requirements-analysis',
          questions,
          ...(beside === null ? {} : { message: beside }),
        },
      });

    it('asks each of them with its choices, below what the turn said, and gives the picks to the next turn', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, asks([SCENE, EXTRAS, NAME]), done()],
        answers: [
          {
            answers: [
              { selectedOptions: [1] },
              { selectedOptions: [0, 2], freeText: 'and a mute key' },
              { selectedOptions: [], freeText: 'Skyline Flap' },
            ],
          },
        ],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });

      // The gate: the questions as the question editor takes them, and what
      // the turn said apart from them.
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)).toEqual([SCENE, EXTRAS, NAME]);
      expect(gate).toMatchObject({
        kind: 'question',
        status: 'answered',
        message: SAID,
        prompt: 'Q1. [Product] What should the scene look like?',
        options: null,
        stageInstanceId: null,
      });

      // An open page is told the same, so it shows the gate without a reload.
      const asked = world.broadcasts.find((payload) => payload.action === 'agent.question');
      expect(JSON.parse(asked.questions)).toEqual([SCENE, EXTRAS, NAME]);
      expect(asked).toMatchObject({ humanTaskId: world.gates[0], message: SAID });

      // The timeline counts them.
      expect(await world.events()).toContainEqual({
        type: 'v2.question.asked',
        summary: 'Agent asked 3 questions',
        actor: 'orchestrator',
      });

      // The next turn is given each answer below the first line of its
      // question: the choices in words, then what the member wrote.
      expect(world.turns()).toEqual([
        { kind: 'start' },
        {
          kind: 'answer',
          reply: [
            'Q1. [Product] What should the scene look like?\nB — Night skyline',
            'Q2. [Product] Which extras does it get?\nBest score\nStart screen\nand a mute key',
            'Q3. [Developer] What is the game called?\nSkyline Flap',
          ].join('\n\n'),
        },
      ]);
    });

    it('asks one question with its choices, as an approval is, and gives the pick with its words', async () => {
      const approval = {
        text: 'Requirements Analysis complete. How would you like to proceed?',
        type: 'single',
        options: [
          { label: 'Approve', description: 'Continue to Code Generation' },
          { label: 'Request Changes', description: 'Provide revision feedback' },
        ],
      };
      const world = await nativeWorld(store, {
        jobs: [PREPARED, asks([approval], '# Requirements Analysis Complete'), done()],
        answers: [{ answers: [{ selectedOptions: [1], freeText: 'Name the storage file.' }] }],
      });
      await start(world).result;
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)).toEqual([approval]);
      expect(gate.message).toBe('# Requirements Analysis Complete');
      expect(await world.events()).toContainEqual({
        type: 'v2.question.asked',
        summary: 'Agent asked 1 question',
        actor: 'orchestrator',
      });
      expect(world.turns()[1]).toEqual({
        kind: 'answer',
        reply: 'Request Changes — Provide revision feedback\nName the storage file.',
      });
    });

    it.each([
      ['nothing', null],
      ['a blank', '  \n'],
    ])('writes no message for a turn that said %s beside its questions', async (_name, beside) => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, asks([NAME], beside), done()],
        answers: [freeText('Skyline Flap')],
      });
      await start(world).result;
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)).toEqual([NAME]);
      expect(gate).not.toHaveProperty('message');
      const asked = world.broadcasts.find((payload) => payload.action === 'agent.question');
      expect(asked).not.toHaveProperty('message');
      expect(world.turns()[1]).toEqual({ kind: 'answer', reply: 'Skyline Flap' });
    });

    it.each([
      ['a question without a type', [{ text: 'Why?', options: [] }]],
      ['more questions than a gate holds', Array.from({ length: 33 }, () => NAME)],
      ['a choice without a label', [{ ...SCENE, options: [{ description: 'Daytime skyline' }] }]],
      [
        'questions that are too large in sum',
        Array.from({ length: 9 }, () => ({ ...NAME, text: 'x'.repeat(3900) })),
      ],
      ['questions that are no list', 'Which scene?'],
      [
        'questions in the shape of an earlier runtime',
        [{ question: 'Which scene?', options: [{ label: 'Day' }], multiple: false }],
      ],
    ])('asks the whole message of the turn, in free text, for %s', async (_name, questions) => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, asks(questions), done()],
        answers: [freeText('night')],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
      const gate = await world.gate(world.gates[0]);
      // The message holds the questions as text, so none of them is lost.
      expect(questionsOf(gate)).toEqual([{ text: WHOLE, type: 'single', options: [] }]);
      expect(gate).not.toHaveProperty('message');
      expect(gate.prompt).toBe('I wrote 3 questions for the requirements.');
      expect(world.turns()[1]).toEqual({ kind: 'answer', reply: 'night' });
    });

    it('asks the same questions again when their gate was answered in a way that cannot be read', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, asks([SCENE, NAME]), done()],
        answers: [
          // One entry for two questions: the answer route refuses it, a row
          // written another way can still hold it.
          { answers: [{ selectedOptions: [0] }] },
          { answers: [{ selectedOptions: [0] }, { freeText: 'Skyline Flap' }] },
        ],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
      expect(world.gates).toHaveLength(2);
      const again = await world.gate(world.gates[1]);
      expect(questionsOf(again)).toEqual([SCENE, NAME]);
      expect(again.message).toBe(`The answer could not be read. Answer again.\n\n${SAID}`);
      expect(world.turns()[1]).toEqual({
        kind: 'answer',
        reply:
          'Q1. [Product] What should the scene look like?\nA — Daytime skyline\n\nQ3. [Developer] What is the game called?\nSkyline Flap',
      });
    });

    it('keeps its own gates as they were: one question with Continue beside a reply', async () => {
      // A stop of the loop is no question of a turn, whatever the turn reported.
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          { ...needsAttention('the state could not be read'), wait: { questions: [SCENE] } },
          done(),
        ],
        answers: [chooseContinue],
      });
      await start(world).result;
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)).toHaveLength(1);
      expect(questionsOf(gate)[0].options.map(({ label }) => label)).toEqual(['Continue']);
      expect(gate).not.toHaveProperty('message');
      expect(world.turns()[1]).toEqual({ kind: 'continue' });
    });
  });

  describe('a turn that ends with work left', () => {
    it('starts exactly one next turn, without a gate', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, carryOn(), carryOn(), done()] });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 3 });
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'continue' },
        { kind: 'continue' },
      ]);
      expect(world.gates).toEqual([]);
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
    });

    it('stops at the limit of turns in a row and leaves the intent to a member', async () => {
      expect(NATIVE_CONTINUE_LIMIT).toBe(5);
      const seen = {};
      const world = await nativeWorld(store, {
        // The start and five turns that went on by themselves; the sixth
        // result with work left is where the loop asks.
        jobs: [PREPARED, ...Array.from({ length: 6 }, () => carryOn('Still building.')), done()],
        answers: [
          async (gate, w) => {
            seen.row = await w.row();
            seen.turns = w.turns().length;
            await w.answer(gate.humanTaskId, chooseContinue);
          },
        ],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 7 });

      expect(seen.turns).toBe(6);
      expect(seen.row).toMatchObject({ status: 'WAITING', pendingHumanTaskId: world.gates[0] });
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)).toEqual([
        {
          text:
            'The agent went on 5 times in a row without asking anything.\n\n' +
            'Its last message:\n\nStill building.\n\n' +
            'Choose Continue to let the agent carry on from where it stopped, or reply with what it should do.',
          type: 'single',
          options: [
            {
              label: 'Continue',
              description:
                'The agent carries on from where it stopped. Nothing is approved on your behalf.',
            },
          ],
        },
      ]);
      expect(await world.events()).toContainEqual({
        type: 'v2.native.attention',
        summary: 'The run needs a member: the agent went on 5 times in a row without a question',
        actor: 'orchestrator',
      });
      // Continue is the platform's word, not the member's: the turn carries on unattended.
      expect(world.turns()).toEqual([
        { kind: 'start' },
        ...Array.from({ length: 5 }, () => ({ kind: 'continue' })),
        { kind: 'continue' },
      ]);
    });

    it('counts from zero again after a member let it continue at the limit', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, ...Array.from({ length: 12 }, () => carryOn()), done()],
        answers: [chooseContinue, chooseContinue],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 13 });
      // Six results with work left reach the first gate, six more the second.
      expect(world.gates).toHaveLength(2);
    });

    it('counts from zero again after a member has answered', async () => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          ...Array.from({ length: 5 }, () => carryOn()),
          waiting('Which database?'),
          ...Array.from({ length: 5 }, () => carryOn()),
          done(),
        ],
        answers: [freeText('Postgres')],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 12 });
      // One gate, for the question: neither run of five reached the limit.
      expect(world.gates).toHaveLength(1);
    });
  });

  describe('a turn the adapter could not read', () => {
    const found = 'no workflow is in work and nothing was asked';

    it('never ends the intent as succeeded: it waits, and shows what was found', async () => {
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [PREPARED, needsAttention(found, 'I finished the survey.'), done()],
        answers: [
          async (gate, w) => {
            seen.row = await w.row();
            await w.answer(gate.humanTaskId, chooseContinue);
          },
        ],
      });
      await start(world).result;

      expect(seen.row).toMatchObject({ status: 'WAITING', pendingHumanTaskId: world.gates[0] });
      expect(seen.row.completedAt ?? null).toBeNull();
      const gate = await world.gate(world.gates[0]);
      expect(gate.prompt).toBe(
        'The agent stopped, and it is not clear whether it waits for an answer, has work left or is done.',
      );
      expect(questionsOf(gate)[0]).toMatchObject({
        text:
          'The agent stopped, and it is not clear whether it waits for an answer, has work left or is done.\n\n' +
          `What was found: ${found}\n\n` +
          'Its last message:\n\nI finished the survey.\n\n' +
          'Choose Continue to let the agent carry on from where it stopped, or reply with what it should do.',
        options: [expect.objectContaining({ label: 'Continue' })],
      });
      expect(await world.events()).toContainEqual({
        type: 'v2.native.attention',
        summary: 'The run needs a member: it is not clear how the last run of the agent ended',
        actor: 'orchestrator',
      });
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'continue' }]);
    });

    it('gives a reply in free text to the next turn as the words of the member', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, needsAttention(found), done()],
        answers: [freeText('Run the build stage next.')],
      });
      await start(world).result;
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'Run the build stage next.' },
      ]);
    });

    it('takes what was written over what was chosen', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, needsAttention(found), done()],
        answers: [{ answers: [{ selectedOptions: [0], freeText: 'Skip the tests.' }] }],
      });
      await start(world).result;
      expect(world.turns()[1]).toEqual({ kind: 'answer', reply: 'Skip the tests.' });
    });

    it('stops the same way for a result it does not know', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, { ok: true, result: 'paused', message: 'Paused.' }, done()],
        answers: [chooseContinue],
      });
      await start(world).result;
      expect(questionsOf(await world.gate(world.gates[0]))[0].text).toMatch(
        /^The agent stopped in a way the platform does not know\./,
      );
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'continue' }]);
    });
  });

  describe('a job that fails', () => {
    const detail = 'error: lockfile had changes\nerror: install failed';

    it('ends the intent as failed with the reason and the detail of a failed prepare, and runs no turn', async () => {
      const world = await nativeWorld(store, {
        jobs: [{ ok: false, reason: 'native_methodology_install_failed', detail }],
      });
      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'native_methodology_install_failed',
        detail,
      });
      const row = await world.row();
      expect(row).toMatchObject({
        status: 'FAILED',
        failureReason: `native_methodology_install_failed: ${detail}`,
        failure: { code: 'native_methodology_install_failed', message: detail },
        pendingHumanTaskId: null,
      });
      expect(row.completedAt).toEqual(expect.any(String));
      expect(world.commands()).toEqual(['native-prepare-start']);
      // The detail is in the timeline, where a member reads why.
      expect(await world.events()).toEqual([
        expect.objectContaining({ type: 'v2.workspace.initializing' }),
        {
          type: 'v2.execution.failed',
          summary: `native_methodology_install_failed: ${detail}`,
          actor: 'orchestrator',
        },
      ]);
      expect(world.broadcasts.at(-1)).toMatchObject({
        action: 'agent.execution',
        status: 'FAILED',
      });
    });

    it('ends the intent as failed with the reason of a failed turn', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, failedTurn('native_turn_timeout')],
      });
      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'native_turn_timeout',
        detail: null,
      });
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failureReason: 'native_turn_timeout',
        failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
      });
      expect(world.turns()).toEqual([{ kind: 'start' }]);
    });

    // A start does not ask whether the runtime has the workspace storage. The
    // job that prepares the workspace finds out, and reports it.
    it('fails the intent with the reason of the runtime when it has no workspace storage', async () => {
      const world = await nativeWorld(store, {
        jobs: [{ ok: false, reason: 'native_storage_unavailable' }],
      });
      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'native_storage_unavailable',
        detail: null,
      });
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failureReason: 'native_storage_unavailable',
        failure: { code: 'native_storage_unavailable', message: 'native_storage_unavailable' },
      });
      expect(world.commands()).toEqual(['native-prepare-start']);
      // The intent never ran: the pages hear of the failure and of nothing before.
      expect(world.broadcasts.map((sent) => sent.status).filter(Boolean)).toEqual(['FAILED']);
    });

    it.each([
      [
        'a dispatch the runtime refuses',
        (payload) => ({
          ok: false,
          reason: 'native_workspace_busy',
          detail: `${payload.executionId} is held`,
        }),
        'native_workspace_busy',
        /is held$/,
      ],
      ['a refusal without a reason', () => ({ ok: false }), 'native_turn_dispatch_failed', null],
      [
        'an error of the runtime before the command ran',
        () => ({ error: 'Sandbox execution context does not match this invocation' }),
        'native_turn_dispatch_failed',
        /^Sandbox execution context/,
      ],
      ['no answer at all', () => null, 'native_turn_dispatch_failed', null],
      [
        'an image that does not know the command',
        () => {
          throw Object.assign(new Error('Received error (400) from runtime'), {
            name: 'RuntimeClientError',
          });
        },
        'native_runtime_unsupported',
        /does not know this command/,
      ],
    ])('fails the intent on %s', async (_name, dispatch, reason, detailPattern) => {
      const world = await nativeWorld(store, { jobs: [PREPARED, dispatch] });
      const outcome = await start(world).result;
      expect(outcome).toMatchObject({ ok: false, reason });
      if (detailPattern) expect(outcome.detail).toMatch(detailPattern);
      else expect(outcome.detail).toBeNull();
      expect(await world.row()).toMatchObject({ status: 'FAILED', failure: { code: reason } });
      // The runtime answered and started nothing, so there is no session to stop.
      expect(world.stops).toEqual([]);
    });

    // The runtime starts a job before it answers its dispatch. A dispatch that
    // brought no answer may have left one running, with nobody waiting for it.
    const noAnswer = () => {
      throw new Error('socket hang up');
    };

    it.each([
      ['the workspace', [noAnswer], 'native_prepare', 'native-prepare-unanswered', 'CREATED'],
      ['a turn', [PREPARED, noAnswer], 'native_turn', 'native-turn-0-unanswered', 'RUNNING'],
    ])(
      'stops the session before it fails the intent when the dispatch of %s brought no answer',
      async (_name, jobs, failure, operation, statusBefore) => {
        const world = await nativeWorld(store, { jobs });
        const statusAtStop = [];
        world.deps.stopSession = async (sessionId) => {
          statusAtStop.push((await world.row()).status);
          world.stops.push(sessionId);
          return { stopped: true };
        };
        const { ctx, result } = start(world);

        await expect(result).resolves.toEqual({
          ok: false,
          reason: `${failure}_dispatch_failed`,
          detail: 'socket hang up',
        });
        expect(world.stops).toEqual([world.sessionId]);
        expect(statusAtStop).toEqual([statusBefore]);
        expect(ctx.names).toContain(operation);
        expect(await world.row()).toMatchObject({
          status: 'FAILED',
          failure: { code: `${failure}_dispatch_failed`, message: 'socket hang up' },
        });
      },
    );

    it('stops a job that the runtime accepted when every answer to its dispatch was lost', async () => {
      // The runtime as it takes a dispatch: the job starts before the answer
      // leaves, and a repeat of the same dispatch joins the job that runs.
      const running = new Set();
      const lost = (payload) => {
        running.add(payload.callbackId);
        throw new Error('socket hang up');
      };
      const world = await nativeWorld(store, { jobs: [PREPARED, lost, lost, lost] });
      world.deps.stopSession = async (sessionId) => {
        running.clear();
        world.stops.push(sessionId);
        return { stopped: true };
      };
      // A step that is tried three times before it fails, as the service
      // tries one.
      const ctx = directCtx(world);
      const once = ctx.step;
      ctx.step = async (name, fn, options) => {
        if (!name.endsWith('-dispatch')) return once(name, fn, options);
        let failed;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            return await once(name, fn);
          } catch (error) {
            failed = error;
          }
        }
        throw failed;
      };

      await expect(start(world, ctx).result).resolves.toMatchObject({
        ok: false,
        reason: 'native_turn_dispatch_failed',
      });
      const sent = world.turns().map((payload) => payload.callbackId);
      expect(sent).toHaveLength(3);
      expect(new Set(sent).size).toBe(1);
      expect(running.size).toBe(0);
      expect(world.stops).toEqual([world.sessionId]);
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'native_turn_dispatch_failed' },
      });
    });

    it('leaves the session to the cancel when the run was cancelled before the dispatch brought no answer', async () => {
      let cancelled;
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          async (_payload, self) => {
            cancelled = await self.cancel();
            throw new Error('socket hang up');
          },
        ],
      });

      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'retired',
        intentId: world.executionId,
      });
      // The stop of the cancel, and none of the loop.
      expect(world.stops).toEqual([world.sessionId]);
      expect(await world.row()).toEqual(cancelled);
      expect((await world.events()).map((event) => event.type)).not.toContain(
        'v2.execution.failed',
      );
    });

    it('fails the turn when its callback fails, and stops the session of the job', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      const { ctx, result } = start(world);
      const callback = await eventually(() => ctx.callbacks.get('cb-native-turn-0-cb'));
      await eventually(() => world.turns().length === 1);
      callback.reject(new Error('Callback timed out on heartbeat'));

      await expect(result).resolves.toEqual({
        ok: false,
        reason: 'native_turn_callback_failed',
        detail: 'Callback timed out on heartbeat',
      });
      expect(world.stops).toEqual([world.sessionId]);
      expect(ctx.names).toContain('native-turn-0-stop');
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: {
          code: 'native_turn_callback_failed',
          message: 'Callback timed out on heartbeat',
        },
      });
    });

    // A job that fails in one of the two ways that leave its session to the
    // loop: the runtime had started it, and nobody waits for it any more.
    // `running` holds the jobs the runtime has started and nothing has ended.
    const UNATTENDED = [
      [
        'a dispatch that brought no answer',
        {
          operation: 'native-turn-0-unanswered',
          reason: 'native_turn_dispatch_failed',
          detail: 'socket hang up',
          job: (running) => (payload) => {
            running.add(payload.callbackId);
            throw new Error('socket hang up');
          },
        },
      ],
      [
        'a callback that failed',
        {
          operation: 'native-turn-0-stop',
          reason: 'native_turn_callback_failed',
          detail: 'Callback timed out on heartbeat',
          job: (running) => (payload, world) => {
            running.add(payload.callbackId);
            setImmediate(() =>
              world.failCallback(payload.callbackId, 'Callback timed out on heartbeat'),
            );
            return accepted(payload);
          },
        },
      ],
    ];
    const unattended = async ({ job }) => {
      const running = new Set();
      const world = await nativeWorld(store, { jobs: [PREPARED, job(running)] });
      return { world, running };
    };

    // The stop of a session as production does it: the shared helper, which
    // answers `{ stopped: false }` for a stop that failed and never throws,
    // against a client that answers attempt by attempt as `answer` says.
    const stopsThrough = (world, answer) => {
      const sent = [];
      world.deps.stopSession = (sessionId, target) =>
        stopRuntimeSession({
          client: {
            send: async (command) => {
              sent.push(command.input.runtimeSessionId);
              return answer(sent.length);
            },
          },
          target,
          sessionId,
        });
      return sent;
    };
    const throttled = () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    };
    const NOT_STOPPED =
      'the session of the agent could not be stopped, so a job may still be running in its workspace';
    // How often a stop is tried before the loop gives it up.
    const STOP_ATTEMPTS = 8;

    it.each(UNATTENDED)(
      'tries the stop of the session again after %s until it lands, and only then fails the intent',
      async (_name, failing) => {
        const { world, running } = await unattended(failing);
        const statusAtStop = [];
        const sent = stopsThrough(world, async (attempt) => {
          statusAtStop.push((await world.row()).status);
          if (attempt < 3) throttled();
          running.clear();
          return {};
        });
        const { ctx, result } = start(world);

        await expect(result).resolves.toEqual({
          ok: false,
          reason: failing.reason,
          detail: failing.detail,
        });
        // Two stops that failed and the one that landed, all of them while the
        // intent was still running, in one operation of the execution.
        expect(sent).toEqual([world.sessionId, world.sessionId, world.sessionId]);
        expect(statusAtStop).toEqual(['RUNNING', 'RUNNING', 'RUNNING']);
        expect(ctx.names.filter((name) => name === failing.operation)).toHaveLength(1);
        expect(running.size).toBe(0);
        expect(await world.row()).toMatchObject({
          status: 'FAILED',
          failure: { code: failing.reason, message: failing.detail },
        });
      },
    );

    it.each(UNATTENDED)(
      'says in the failure after %s that a job may still be running when no stop landed',
      async (_name, failing) => {
        const { world, running } = await unattended(failing);
        const sent = stopsThrough(world, throttled);

        const said = `${failing.detail} (${NOT_STOPPED})`;
        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: failing.reason,
          detail: said,
        });
        expect(sent).toHaveLength(STOP_ATTEMPTS);
        expect(running.size).toBe(1);
        expect(await world.row()).toMatchObject({
          status: 'FAILED',
          failureReason: `${failing.reason}: ${said}`,
          failure: { code: failing.reason, message: said },
        });
        expect((await world.events()).at(-1)).toMatchObject({
          type: 'v2.execution.failed',
          summary: `${failing.reason}: ${said}`,
        });
      },
    );

    it.each(UNATTENDED)(
      'stops trying after %s once the run is no longer its own',
      async (_name, failing) => {
        const { world } = await unattended(failing);
        let cancelled;
        const sent = stopsThrough(world, async () => {
          cancelled = await world.cancel();
          throttled();
        });

        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'retired',
          intentId: world.executionId,
        });
        // One stop of the loop, which failed, and then the one of the cancel.
        expect(sent).toEqual([world.sessionId]);
        expect(world.stops).toEqual([world.sessionId]);
        expect(await world.row()).toEqual(cancelled);
        expect((await world.events()).map((event) => event.type)).not.toContain(
          'v2.execution.failed',
        );
      },
    );

    it.each([
      ['that is not there', { stopped: false, notFound: true, error: 'no such session' }],
      ['of an intent that has no runtime', { stopped: false, skipped: true }],
    ])('takes a session %s as stopped', async (_name, outcome) => {
      const { world } = await unattended(UNATTENDED[0][1]);
      let stops = 0;
      world.deps.stopSession = async () => {
        stops += 1;
        return outcome;
      };

      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'native_turn_dispatch_failed',
        detail: 'socket hang up',
      });
      expect(stops).toBe(1);
    });

    it.each([
      ['answers that it failed', async () => ({ stopped: false, notFound: false, error: 'no' })],
      ['answers nothing', async () => undefined],
      [
        'throws',
        async () => {
          throw new Error('no');
        },
      ],
    ])('takes a stop that %s as one that did not land', async (_name, stop) => {
      const { world } = await unattended(UNATTENDED[0][1]);
      let stops = 0;
      world.deps.stopSession = async () => {
        stops += 1;
        return stop();
      };

      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'native_turn_dispatch_failed',
        detail: `socket hang up (${NOT_STOPPED})`,
      });
      expect(stops).toBe(STOP_ATTEMPTS);
    });

    it('says only that the session still stands when the failure of the job has no detail', async () => {
      const world = await nativeWorld(store, {
        jobs: [
          () => {
            throw Object.assign(new Error(''), { name: 'TimeoutError' });
          },
        ],
      });
      stopsThrough(world, throttled);

      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'native_prepare_dispatch_failed',
        detail: NOT_STOPPED,
      });
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'native_prepare_dispatch_failed', message: NOT_STOPPED },
      });
    });

    it.each([
      ['no JSON', 'not json'],
      ['a list', '[]'],
      ['nothing', 'null'],
      // The service lets a callback be completed without a body.
      ['an empty body', ''],
      ['no body', undefined],
    ])('fails the turn whose callback brings %s', async (_name, body) => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          (payload, w) => {
            setImmediate(() => w.deliver(payload.callbackId, body));
            return accepted(payload);
          },
        ],
      });
      const { ctx, result } = start(world);
      await expect(result).resolves.toMatchObject({
        ok: false,
        reason: 'native_turn_result_invalid',
      });
      // Taken as the callback and not as the timer: the loop waited once.
      expect(ctx.names.filter((name) => name.startsWith('native-turn-0-wait-'))).toEqual([
        'native-turn-0-wait-0',
      ]);
      expect(ctx.names.some((name) => name.includes('-alive-'))).toBe(false);
    });

    it('fails with a reason of its own when a job fails without one', async () => {
      const prepare = await nativeWorld(store, { jobs: [{ ok: false }] });
      await expect(start(prepare).result).resolves.toMatchObject({
        reason: 'native_prepare_failed',
      });
      const turn = await nativeWorld(store, { jobs: [PREPARED, { ok: false }] });
      await expect(start(turn).result).resolves.toMatchObject({ reason: 'native_turn_failed' });
    });

    it('records an error nobody expected instead of ending without a word', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, waiting('Approve?')] });
      world.deps.store.createHumanTask = async () => {
        throw new Error('the table is gone');
      };
      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'orchestrator_error',
        detail: 'the table is gone',
      });
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'orchestrator_error', message: 'the table is gone' },
      });
    });
  });

  describe('a step that runs twice', () => {
    // The result of a step is recorded after its write. When the invocation
    // ends in between, the step runs again, and the condition of its write no
    // longer holds because its own first attempt made it untrue.
    const runningTwice = (world, step) => {
      const ctx = directCtx(world);
      const once = ctx.step;
      ctx.step = async (name, fn) => {
        if (name === step) await fn();
        return once(name, fn);
      };
      return ctx;
    };

    // The claim is the one write that no earlier claim of the same launch
    // stands against: its second attempt claims again, with a run id of its
    // own, and that is the run the loop goes on under.
    it.each(EVERY_LAUNCH)(
      'claims again when the claim of %s runs twice, and carries on under the run of the second attempt',
      async (_name, arrange, launch) => {
        const world = await arrange([PREPARED, done()]);
        const { ctx, result } = start(world, runningTwice(world, 'native-claim'));
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });

        // Both attempts reached the table, each for the launch of the event.
        // The second asks for what the first asked for: the loop reads what
        // its launch follows from the row it was given, not from the row its
        // first attempt left, which holds no mark of a start over any more.
        const [first, second, ...more] = claimWrites(world);
        expect(more).toEqual([]);
        expect(first).toStrictEqual(claimOf(world, world.launch, launch));
        expect(second).toStrictEqual(claimOf(world, world.launch, launch));
        expect(second.orchestratorRunId).not.toBe(first.orchestratorRunId);
        expect(startOverWrites(world)).toEqual(launch.marked ? [first, second] : []);
        // Everything after the claim is done under the run of the second one.
        const runId = second.orchestratorRunId;
        expect(world.commands()).toEqual([launch.prepare, 'native-turn-start']);
        expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
          runId,
          runId,
        ]);
        const owned = world.writes.filter((write) => 'ifOrchestratorRunId' in write);
        expect(owned.length).toBeGreaterThan(0);
        expect(owned.map((write) => write.ifOrchestratorRunId)).toEqual(owned.map(() => runId));
        const row = await world.row();
        expect(row).toMatchObject({
          status: 'SUCCEEDED',
          orchestratorRunId: runId,
          durableExecutionName: world.launch,
        });
        expect(row).not.toHaveProperty(MARK);
        // What follows the claim happened once.
        expect(new Set(ctx.names).size).toBe(ctx.names.length);
        const types = (await world.newEvents()).map((event) => event.type);
        expect(types.filter((type) => type === 'v2.workspace.initializing')).toHaveLength(1);
        expect(types.filter((type) => type === 'v2.execution.succeeded')).toHaveLength(1);
        expect(types).not.toContain('v2.execution.failed');
      },
    );

    it.each(EVERY_LAUNCH)(
      'goes on when the same claim of %s is applied twice',
      async (_name, arrange, launch) => {
        const world = await arrange([PREPARED, done()]);
        const write = world.deps.store.updateExecution;
        // The request reached the table, its answer was lost, and the same
        // request was sent again.
        world.deps.store.updateExecution = async (input) => {
          if ('orchestratorRunId' in input) await store.updateExecution(input);
          return write(input);
        };
        await expect(start(world).result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 1,
        });
        const [claim, ...more] = claimWrites(world);
        expect(more).toEqual([]);
        expect(claim).toStrictEqual(claimOf(world, world.launch, launch));
        expect(world.commands()).toEqual([launch.prepare, 'native-turn-start']);
        const row = await world.row();
        expect(row).toMatchObject({
          status: 'SUCCEEDED',
          orchestratorRunId: claim.orchestratorRunId,
        });
        expect(row).not.toHaveProperty(MARK);
      },
    );

    it('stops the session of a resume once and says once who resumed it, when its claim runs twice', async () => {
      const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
      await world.resume({ jobs: [FOUND, done()] });
      const { ctx, result } = start(world, runningTwice(world, 'native-claim'));
      await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });
      expect(world.stops).toEqual([world.sessionId]);
      expect(world.reached).toEqual(['stop', 'native-prepare-start', 'native-turn-start']);
      expect(
        (await world.newEvents()).filter((event) => event.type === 'v2.native.resumed'),
      ).toHaveLength(1);
      expect(ctx.names.slice(0, 5)).toEqual([
        'load-meta',
        'native-claim',
        'native-resumed-event',
        'native-prepare-event',
        'native-resume-stop',
      ]);
    });

    it.each(STARTS_OVER)(
      'stops the session once and says once that the run was started over, when the claim of %s runs twice',
      async (_name, arrange) => {
        const world = await arrange([PREPARED, done()]);
        const { ctx, result } = start(world, runningTwice(world, 'native-claim'));
        await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });
        expect(world.stops).toEqual([world.sessionId]);
        expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
        expect(
          (await world.newEvents()).filter((event) => event.type === 'v2.native.startedOver'),
        ).toHaveLength(1);
        expect((await world.newEvents()).map((event) => event.type)).not.toContain(
          'v2.native.resumed',
        );
        expect(ctx.names.slice(0, 5)).toEqual([
          'load-meta',
          'native-claim',
          'native-started-over-event',
          'native-prepare-event',
          'native-start-over-stop',
        ]);
      },
    );

    it('takes the running mark it wrote before as its own, and goes on', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, done()] });
      const { result } = start(world, runningTwice(world, 'native-mark-running'));
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
      expect(world.turns()).toEqual([{ kind: 'start' }]);
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
    });

    it.each([
      ['that it takes files with an answer', PREPARED_FOR_FILES, true],
      ['that it takes none', PREPARED, false],
    ])('has recorded %s when the running mark runs twice', async (_name, prepared, takesFiles) => {
      const world = await nativeWorld(store, { jobs: [prepared, done()] });
      const { result } = start(world, runningTwice(world, 'native-mark-running'));
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
      const row = await world.row();
      const said = takesFiles ? row.orchestratorRunId : null;
      // Both attempts asked for the same mark, and the first one landed.
      const marks = world.writes.filter((write) => write.status === 'RUNNING');
      expect(marks).toHaveLength(2);
      expect(marks[1]).toStrictEqual(marks[0]);
      expect(marks[0]).toMatchObject({
        fromStatus: 'CREATED',
        ifOrchestratorRunId: row.orchestratorRunId,
        gateAttachmentsRunId: said,
      });
      expect(row.gateAttachmentsRunId).toBe(said);
      expect(supportsGateAttachments(row)).toBe(takesFiles);
    });

    it('takes the end it wrote before as its own, and says it on the timeline once', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, done()] });
      const { result } = start(world, runningTwice(world, 'native-finish'));
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
      expect(
        (await world.events()).filter((event) => event.type === 'v2.execution.succeeded'),
      ).toHaveLength(1);
      expect(world.broadcasts.at(-1)).toMatchObject({
        action: 'agent.execution',
        status: 'SUCCEEDED',
      });
    });

    it('records a failure it wrote before once, with its reason', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, failedTurn('cli_nonzero_exit', 'exit code 1')],
      });
      const { result } = start(world, runningTwice(world, 'native-fail'));
      await expect(result).resolves.toEqual({
        ok: false,
        reason: 'cli_nonzero_exit',
        detail: 'exit code 1',
      });
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'cli_nonzero_exit', message: 'exit code 1' },
      });
      expect(
        (await world.events()).filter((event) => event.type === 'v2.execution.failed'),
      ).toHaveLength(1);
    });

    it('does not take a row for its own that another run moved to the same status', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED] });
      const ctx = directCtx(world);
      const once = ctx.step;
      // Between prepare and the mark, the row is running under another run.
      ctx.step = async (name, fn) => {
        if (name === 'native-mark-running') {
          await store.updateExecution({
            executionId: world.executionId,
            status: 'RUNNING',
            orchestratorRunId: 'run-other',
          });
        }
        return once(name, fn);
      };
      await expect(start(world, ctx).result).resolves.toMatchObject({ reason: 'retired' });
      expect(world.turns()).toEqual([]);
      expect(await world.row()).toMatchObject({
        status: 'RUNNING',
        orchestratorRunId: 'run-other',
      });
      // It says nothing more on a timeline that is no longer its own.
      expect((await world.events()).map((event) => event.type)).toEqual([
        'v2.workspace.initializing',
      ]);
      expect(ctx.names).not.toContain('native-begin-0');
    });
  });

  describe('native execution switched off', () => {
    it('starts no turn, keeps the one that is due behind a gate, and runs it once it is switched on', async () => {
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [PREPARED, done()],
        answers: [
          async (gate, w) => {
            seen.turns = w.turns().length;
            seen.row = await w.row();
            w.flag = 'enabled';
            await w.answer(gate.humanTaskId, chooseContinue);
          },
        ],
      });
      world.flag = 'disabled';
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

      expect(seen.turns).toBe(0);
      expect(seen.row).toMatchObject({ status: 'WAITING' });
      const gate = await world.gate(world.gates[0]);
      expect(questionsOf(gate)[0]).toMatchObject({
        text:
          'Native execution is switched off for this platform, so the agent was not started again.\n\n' +
          'Choose Continue once an administrator has switched it on.\n\n' +
          'A reply or a file that is sent here is not passed on to the agent.',
        options: [expect.objectContaining({ label: 'Continue' })],
      });
      expect(await world.events()).toContainEqual({
        type: 'v2.native.attention',
        summary: 'The run needs a member: native execution is switched off',
        actor: 'orchestrator',
      });
      expect(world.turns()).toEqual([{ kind: 'start' }]);
    });

    it('keeps the answer of a member that was due, and asks again while it is still off', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Which database?'), done()],
        answers: [
          async (gate, w) => {
            // Switched off between the answer and the turn it starts.
            w.flag = 'disabled';
            await w.answer(gate.humanTaskId, freeText('Postgres'));
          },
          // Still off: whatever is answered, no turn starts.
          freeText('please go on'),
          async (gate, w) => {
            w.flag = 'enabled';
            await w.answer(gate.humanTaskId, chooseContinue);
          },
        ],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
      expect(world.gates).toHaveLength(3);
      // The member's words reach the turn once, and no other turn ran meanwhile.
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'Postgres' }]);
    });

    it('counts a flag that cannot be read as switched off', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED],
        answers: [async (_gate, w) => w.cancel()],
      });
      delete world.deps.readNativeExecution;
      await expect(start(world).result).resolves.toMatchObject({ reason: 'retired' });
      await eventually(async () => (await world.row()).status === 'CANCELLED');
      expect(world.turns()).toEqual([]);
    });
  });

  describe('cancel', () => {
    it('ends the loop without a write when the intent is cancelled at a gate', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve?')],
        answers: [async (_gate, w) => w.cancel()],
      });
      await expect(start(world).result).resolves.toEqual({
        ok: false,
        reason: 'retired',
        intentId: world.executionId,
      });
      // The cancel wakes the loop before it writes the row, as the route does.
      await eventually(async () => (await world.row()).status === 'CANCELLED');
      expect(await world.row()).toMatchObject({ status: 'CANCELLED', pendingHumanTaskId: null });
      expect(await world.gate(world.gates[0])).toMatchObject({ status: 'superseded' });
      expect(world.turns()).toEqual([{ kind: 'start' }]);
      expect((await world.events()).map((event) => event.type)).not.toContain(
        'v2.execution.failed',
      );
    });

    it('notices a cancel during a turn at its next mark, and leaves the cancelled row alone', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      const { ctx, result } = start(world);
      await eventually(() => ctx.timers.get('native-turn-0-timer-0'));
      const cancelled = await world.cancel();

      ctx.timers.get('native-turn-0-timer-0').fire();
      await expect(result).resolves.toEqual({
        ok: false,
        reason: 'retired',
        intentId: world.executionId,
      });
      expect(ctx.names).toContain('native-turn-0-alive-0');
      // Nothing was written after the cancel: not a failure, not even a mark.
      expect(await world.row()).toEqual(cancelled);
      // The loop stops no session: the cancel did.
      expect(ctx.names).not.toContain('native-turn-0-stop');
    });

    it('opens no gate and starts no turn for a result that arrives after the cancel', async () => {
      for (const late of [waiting('Approve?'), carryOn(), needsAttention('nothing'), done()]) {
        const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
        const { ctx, result } = start(world);
        const callback = await eventually(() => ctx.callbacks.get('cb-native-turn-0-cb'));
        await eventually(() => world.turns().length === 1);
        const cancelled = await world.cancel();
        callback.resolve(JSON.stringify(late));

        await expect(result).resolves.toMatchObject({ ok: false, reason: 'retired' });
        expect(await world.row()).toEqual(cancelled);
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        expect(world.gates).toEqual([]);
        const records = await store.getExecutionRecords(world.executionId, {
          includeOutputs: false,
        });
        expect(records.humanTasks.filter((task) => task.status === 'pending')).toEqual([]);
      }
    });

    // What the cancel in dev showed on 2026-12-07: stopping the session takes
    // seconds, and the turn that dies with it reports before it is gone.
    it.each([
      ['its CLI was ended', failedTurn('cli_error', 'the CLI ended without an exit code')],
      ['its workspace is gone', failedTurn('native_storage_unavailable')],
      // What the runtime answers a turn that arrives after the cancel.
      ['its run is no longer the one on the row', failedTurn('retired')],
    ])(
      'writes no failure for a turn that reports after the cancel that %s',
      async (_name, late) => {
        const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
        const { ctx, result } = start(world);
        const callback = await eventually(() => ctx.callbacks.get('cb-native-turn-0-cb'));
        await eventually(() => world.turns().length === 1);
        const cancelled = await world.cancel();
        const sent = world.broadcasts.length;
        callback.resolve(JSON.stringify(late));

        await expect(result).resolves.toEqual({
          ok: false,
          reason: 'retired',
          intentId: world.executionId,
        });
        expect(await world.row()).toEqual(cancelled);
        expect((await world.events()).map((event) => event.type)).not.toContain(
          'v2.execution.failed',
        );
        expect(world.broadcasts.slice(sent)).toEqual([]);
      },
    );

    it.each([
      // What is left of the job fails: the session is gone.
      ['fails', { ok: false, reason: 'checkout_failed' }],
      // Or it had finished in the moment of the cancel.
      ['reports the workspace as prepared', PREPARED],
    ])(
      'leaves a row alone that was cancelled while the workspace was prepared, when the job %s',
      async (_name, late) => {
        const world = await nativeWorld(store, { jobs: [accepted] });
        const { ctx, result } = start(world);
        const callback = await eventually(() => ctx.callbacks.get('cb-native-prepare-cb'));
        await eventually(() => world.commands().length === 1);
        const cancelled = await world.cancel();
        callback.resolve(JSON.stringify(late));

        await expect(result).resolves.toMatchObject({ ok: false, reason: 'retired' });
        expect(await world.row()).toEqual(cancelled);
        expect(world.turns()).toEqual([]);
        // Nothing is said on the timeline of a run that was cancelled.
        expect((await world.events()).map((event) => event.type)).toEqual([
          'v2.workspace.initializing',
        ]);
      },
    );
  });

  describe('a long job', () => {
    it('marks the execution as alive while a turn runs, and still takes its result', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      const { ctx, result } = start(world);
      const first = await eventually(() => ctx.timers.get('native-turn-0-timer-0'));
      expect(first.duration).toEqual({ seconds: 300 });
      const before = await world.row();

      await new Promise((resolve) => setTimeout(resolve, 5));
      first.fire();
      const second = await eventually(() => ctx.timers.get('native-turn-0-timer-1'));
      const marked = await world.row();
      expect(Date.parse(marked.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
      // The mark changes nothing else.
      expect({ ...marked, updatedAt: before.updatedAt }).toEqual(before);

      second.fire();
      await eventually(() => ctx.timers.get('native-turn-0-timer-2'));
      ctx.callbacks.get('cb-native-turn-0-cb').resolve(JSON.stringify(done()));
      await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });
      expect(ctx.names.filter((name) => name.startsWith('native-turn-0-alive-'))).toEqual([
        'native-turn-0-alive-0',
        'native-turn-0-alive-1',
      ]);
    });

    it('marks it while the workspace is prepared as well', async () => {
      const world = await nativeWorld(store, { jobs: [accepted, done()] });
      const { ctx, result } = start(world);
      const timer = await eventually(() => ctx.timers.get('native-prepare-timer-0'));
      timer.fire();
      await eventually(() => ctx.timers.get('native-prepare-timer-1'));
      expect(await world.row()).toMatchObject({ status: 'CREATED' });
      ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
      await expect(result).resolves.toMatchObject({ ok: true });
    });
  });

  describe('an invocation that is not a start', () => {
    it.each(['DRAFT', 'RUNNING', 'WAITING', 'FAILED', 'SUCCEEDED', 'CANCELLED'])(
      'writes nothing and runs nothing for a native execution that is %s',
      async (status) => {
        const world = await nativeWorld(store, { meta: { status } });
        const before = await world.row();
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({
          ok: false,
          reason: 'native_execution_not_started',
        });
        expect(ctx.names).toEqual(['load-meta']);
        expect(world.invokes).toEqual([]);
        expect(world.broadcasts).toEqual([]);
        expect(await world.row()).toEqual(before);
        expect(await world.events()).toEqual([]);
      },
    );

    it('does not take a run that another invocation has claimed and moved on', async () => {
      const world = await nativeWorld(store);
      // The row was read as CREATED; by the claim it is running under another run.
      const inner = world.deps.store.getExecution;
      world.deps.store.getExecution = async (...args) => {
        const row = await inner(...args);
        await store.updateExecution({
          executionId: world.executionId,
          status: 'RUNNING',
          orchestratorRunId: 'run-other',
        });
        return row;
      };
      await expect(start(world).result).resolves.toMatchObject({ ok: false, reason: 'retired' });
      expect(await world.row()).toMatchObject({
        status: 'RUNNING',
        orchestratorRunId: 'run-other',
      });
      expect(world.invokes).toEqual([]);
    });
  });

  describe('grants', () => {
    const withGrants = (world, { retire = async () => {} } = {}) => {
      const issued = [];
      const retiredGrants = [];
      world.deps.engineData = true;
      world.deps.issueGatewayGrant = async (scope, options = {}) => {
        const jti = options.randomId ? options.randomId() : 'unpinned';
        issued.push({ scope, jti });
        return `grant:${jti}`;
      };
      world.deps.retireGatewayGrant = async (grant) => {
        await retire(grant);
        retiredGrants.push(grant);
      };
      return { issued, retiredGrants };
    };

    it('signs an execution grant for each job and retires it when the job has reported', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve?'), failedTurn('cli_nonzero_exit', 'exit 1')],
        answers: [freeText('yes')],
      });
      const { issued, retiredGrants } = withGrants(world);
      await start(world).result;

      expect(issued.map(({ scope }) => scope)).toEqual(
        Array.from({ length: 3 }, () => ({
          mode: 'execution',
          projectId: 'p1',
          intentId: world.executionId,
          executionId: world.executionId,
        })),
      );
      // Each dispatch carries the grant whose jti the loop memoized for it.
      const jtis = issued.map(({ jti }) => jti);
      expect(new Set(jtis).size).toBe(3);
      expect(world.invokes.map(({ payload }) => payload.gatewayGrant)).toEqual(
        jtis.map((jti) => `grant:${jti}`),
      );
      expect(retiredGrants).toEqual([
        { grantId: jtis[0], executionId: world.executionId, outcome: 'returned' },
        { grantId: jtis[1], executionId: world.executionId, outcome: 'returned' },
        { grantId: jtis[2], executionId: world.executionId, outcome: 'error' },
      ]);
    });

    it('fails the intent when a grant cannot be retired, and starts no further job', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED] });
      withGrants(world, {
        retire: async () => {
          throw new Error('retirement table unavailable');
        },
      });
      const { ctx, result } = start(world);
      // The retirement is retried by the durable step in production; here it throws at once.
      ctx.step = async (name, fn) => {
        ctx.names.push(name);
        return fn();
      };
      await expect(result).resolves.toMatchObject({
        ok: false,
        reason: 'gateway_grant_retirement_failed',
      });
      expect(world.commands()).toEqual(['native-prepare-start']);
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'gateway_grant_retirement_failed' },
      });
    });

    it('stops the session of a dispatch that brought no answer before it retires the grant, which may fail', async () => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          () => {
            throw new Error('socket hang up');
          },
        ],
      });
      const order = [];
      world.deps.stopSession = async () => {
        order.push('stop');
        return { stopped: true };
      };
      withGrants(world, {
        retire: async (grant) => {
          order.push(`retire:${grant.outcome}`);
          if (grant.outcome === 'error') throw new Error('retirement table unavailable');
        },
      });

      await expect(start(world).result).resolves.toMatchObject({
        ok: false,
        reason: 'gateway_grant_retirement_failed',
      });
      // The grant of prepare, then the stop, and only then the grant of the
      // turn: a retirement that fails ends the loop, and the job is stopped.
      expect(order.slice(0, 3)).toEqual(['retire:returned', 'stop', 'retire:error']);
      expect(order.filter((entry) => entry === 'stop')).toHaveLength(1);
    });

    it('signs no grant without engine data, as for every command of an execution', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, done()] });
      const { issued } = withGrants(world);
      world.deps.engineData = false;
      await start(world).result;
      expect(issued).toEqual([]);
      expect(world.invokes.every(({ payload }) => payload.gatewayGrant === undefined)).toBe(true);
    });

    it('gives a turn the agent credential grant of the execution, and prepare none', async () => {
      const credentialBinding = { provider: 'bedrock', source: 'platform' };
      const world = await nativeWorld(store, {
        meta: { credentialBinding },
        jobs: [PREPARED, done()],
      });
      const claims = [];
      world.deps.issueAgentCredentialGrant = async (claim) => {
        claims.push(claim);
        return 'agent-credential-grant';
      };
      await start(world).result;
      expect(world.invokes.map(({ payload }) => payload.agentCredentialGrant)).toEqual([
        undefined,
        'agent-credential-grant',
      ]);
      expect(claims).toEqual([
        expect.objectContaining({
          purpose: 'execution',
          projectId: 'p1',
          executionId: world.executionId,
        }),
      ]);
    });
  });

  // The names of the operations that only the execution of a resume has.
  const RESUME_OPERATIONS = ['native-resumed-event', 'native-resume-stop', 'native-resume-grants'];
  // And those that only the execution of a start over has.
  const START_OVER_OPERATIONS = [
    'native-started-over-event',
    'native-start-over-stop',
    'native-start-over-grants',
  ];
  // The records of the workspace of a native intent on its row, which the
  // launch of a start over takes off it.
  const NATIVE_RECORDS = ['nativeWorkspace', 'nativeInstall', 'nativeConversation', 'nativeBegun'];

  // What the loop asked the store to write only to say that the run is still
  // its own: the check before a turn and the mark of a long job. Nothing but
  // the run it is conditional on, and the mark that the work has begun.
  const livenessWrites = (world) =>
    world.writes.filter((write) => !('status' in write) && !('orchestratorRunId' in write));
  const markWrites = (world) => world.writes.filter((write) => 'nativeBegun' in write);

  // A deployment that retires grants, and the clock a resumed run waits for.
  const retiringGrants = (world, { wait = async () => ({ waitedMs: 0 }) } = {}) => {
    const waited = [];
    world.deps.issueGatewayGrant = async () => 'grant';
    world.deps.retireGatewayGrant = async () => {};
    world.deps.awaitGrantIssuance = async (executionId) => {
      waited.push(executionId);
      return wait(executionId);
    };
    return waited;
  };

  // One launch is one durable execution: Start names a new one on the row with
  // every launch, and hands that name to the loop it invokes. What keeps a
  // second loop out is that name. An intent that no loop claimed can be
  // launched again, and then the execution of the earlier launch may still
  // wake up; it finds a row that names another launch.
  describe('one loop for one launch', () => {
    it.each(EVERY_LAUNCH)(
      'claims %s on the condition that the row names its launch, and on nothing else of a claim',
      async (_name, arrange, launch) => {
        const world = await arrange([PREPARED, done()]);
        await expect(start(world).result).resolves.toMatchObject({ ok: true });
        const row = await world.row();
        expect(row.durableExecutionName).toBe(world.launch);
        // The first write, and the one claim of the execution. The claim of a
        // start over takes the mark off the row, and no other claim names it.
        expect(world.writes[0]).toStrictEqual({
          executionId: world.executionId,
          orchestratorRunId: row.orchestratorRunId,
          orchestratorStartedAt: row.orchestratorStartedAt,
          orchestratorExpiresAt: row.orchestratorExpiresAt,
          fromStatus: 'CREATED',
          ifDurableExecutionName: world.launch,
          ...(launch.marked ? { nativeStartOver: null } : {}),
        });
        expect(Object.hasOwn(world.writes[0], MARK)).toBe(launch.marked);
        expect(claimWrites(world)).toEqual([world.writes[0]]);
      },
    );

    describe.each(RELAUNCHES)('after %s was launched again', (_name, arrange, launch) => {
      it.each([
        ['before the loop of the launch that the row names', true],
        ['while the loop of the launch that the row names prepares the workspace', false],
      ])(
        'retires the loop of the earlier launch when it arrives %s, and lets it write nothing',
        async (_order, lateComesFirst) => {
          const world = await arrange([accepted, done()]);
          const stale = world.launches.at(-2);
          expect(stale).not.toBe(world.launch);
          expect(await world.row()).toMatchObject({
            status: 'CREATED',
            durableExecutionName: world.launch,
            orchestratorStartedAt: null,
          });
          let own;
          const ownClaims = async () => {
            own = start(world);
            await eventually(() => world.commands().length === 1);
          };
          if (!lateComesFirst) await ownClaims();
          const before = {
            row: await world.row(),
            events: await world.events(),
            broadcasts: world.broadcasts.length,
            stops: world.stops.length,
            writes: world.writes.length,
            reached: [...world.reached],
          };

          // The execution of the earlier launch wakes up.
          const deliver = world.deliver;
          const late = start(world, directCtx(world), world.event({ launch: stale }));
          world.deliver = deliver;
          await expect(late.result).resolves.toEqual(retiredFrom(world));

          // It read the row and asked for the claim of its own launch, which
          // the store refused. Where it read a row that is marked for a start
          // over, its claim asked for the mark as well, and the mark stays
          // with the rest: the row is as it was.
          expect(late.ctx.names).toEqual(['load-meta', 'native-claim']);
          expect(before.row[MARK]).toBe(launch.marked && lateComesFirst ? true : undefined);
          expect(world.writes.slice(before.writes)).toStrictEqual([
            claimOf(world, stale, { marked: launch.marked && lateComesFirst }),
          ]);
          // No claim, no status, no event, no hint, no stop and no dispatch.
          expect(await world.row()).toEqual(before.row);
          expect(await world.events()).toEqual(before.events);
          expect(world.broadcasts).toHaveLength(before.broadcasts);
          expect(world.stops).toHaveLength(before.stops);
          expect(world.reached).toEqual(before.reached);
          expect(world.gates).toEqual([]);

          // The loop of the launch that the row names claims it and runs.
          if (lateComesFirst) await ownClaims();
          const claimed = await world.row();
          expect(claimed).toMatchObject({ status: 'CREATED', durableExecutionName: world.launch });
          expect(claimed.orchestratorRunId).toMatch(/^run-/);
          expect(claimed.orchestratorStartedAt).toEqual(expect.any(String));
          expect(claimed).not.toHaveProperty(MARK);
          own.ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
          await expect(own.result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          expect(world.commands()).toEqual([launch.prepare, 'native-turn-start']);
          expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
            claimed.orchestratorRunId,
            claimed.orchestratorRunId,
          ]);
          expect(await world.row()).toMatchObject({
            status: 'SUCCEEDED',
            orchestratorRunId: claimed.orchestratorRunId,
            durableExecutionName: world.launch,
          });
          // Each loop asked for its own launch, once.
          expect(claimWrites(world).map((write) => write.ifDurableExecutionName)).toEqual(
            lateComesFirst ? [stale, world.launch] : [world.launch, stale],
          );
        },
      );

      it.each([
        ['the loop of the earlier launch is invoked first', [0, 1]],
        ['the loop of the launch that the row names is invoked first', [1, 0]],
      ])(
        'runs the launch that the row names when the loops of both arrive together: %s',
        async (_order, order) => {
          // The status stays as Start set it while the workspace is prepared,
          // so both loops read a row that is being started.
          const world = await arrange([accepted, done()]);
          const stale = world.launches.at(-2);
          const loops = [
            { launch: stale, ctx: directCtx(world) },
            { launch: world.launch, ctx: directCtx(world) },
          ];
          // The callbacks are those of the loop that runs.
          const [late, own] = loops;
          for (const index of order) {
            const loop = loops[index];
            loop.result = start(world, loop.ctx, world.event({ launch: loop.launch })).result;
          }

          // Which of them runs is decided by the name on the row, not by
          // which of them asks first.
          await expect(late.result).resolves.toEqual(retiredFrom(world));
          expect(late.ctx.names).toEqual(['load-meta', 'native-claim']);
          await eventually(() => world.commands().length === 1);
          own.ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
          await expect(own.result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });

          expect(world.commands()).toEqual([launch.prepare, 'native-turn-start']);
          expect(
            claimWrites(world)
              .map((write) => write.ifDurableExecutionName)
              .toSorted(),
          ).toEqual([stale, world.launch].toSorted());
          const row = await world.row();
          expect(row).toMatchObject({ status: 'SUCCEEDED', durableExecutionName: world.launch });
          expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
            row.orchestratorRunId,
            row.orchestratorRunId,
          ]);
          // One timeline: prepared once, and ended once.
          const types = (await world.newEvents()).map((event) => event.type);
          expect(types.filter((type) => type === 'v2.workspace.initializing')).toHaveLength(1);
          expect(types.filter((type) => type === 'v2.execution.succeeded')).toHaveLength(1);
          expect(types).not.toContain('v2.execution.failed');
        },
      );
    });

    // A loop that Start invoked before it named the launch in the event: an
    // execution from before this was deployed, or an older intents Lambda.
    describe('an event that names no launch', () => {
      it.each(LAUNCHES)(
        'claims %s on the status alone, as before, and runs it',
        async (_name, arrange) => {
          const world = await arrange([PREPARED, done()]);
          const { ctx, result } = start(world, directCtx(world), world.event({ launch: null }));
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          const row = await world.row();
          expect(world.writes[0]).toStrictEqual({
            executionId: world.executionId,
            orchestratorRunId: row.orchestratorRunId,
            orchestratorStartedAt: row.orchestratorStartedAt,
            orchestratorExpiresAt: row.orchestratorExpiresAt,
            fromStatus: 'CREATED',
          });
          expect(claimWrites(world)).toEqual([world.writes[0]]);
          expect(ctx.names.slice(0, 2)).toEqual(['load-meta', 'native-claim']);
          expect(world.commands()).toEqual([PREPARE, 'native-turn-start']);
          expect(row).toMatchObject({ status: 'SUCCEEDED' });
        },
      );

      it.each([
        ['nothing', () => null],
        ['a number', () => 7],
        ['true', () => true],
        ['an object', (launch) => ({ name: launch })],
        ['a list', (launch) => [launch]],
        ['an empty name', () => ''],
      ])('reads %s in the place of the name as no launch', async (_name, value) => {
        const world = await nativeWorld(store, { jobs: [PREPARED, done()] });
        const event = {
          ...world.event({ launch: null }),
          durableExecutionName: value(world.launch),
        };
        await expect(start(world, directCtx(world), event).result).resolves.toMatchObject({
          ok: true,
        });
        expect(claimWrites(world)).toStrictEqual([claimOf(world, null)]);
      });

      it('fails the intent on the status alone when its claim throws, as before', async () => {
        const world = await nativeWorld(store);
        claimThrows(world, undefined);
        const { result } = start(world, directCtx(world), world.event({ launch: null }));
        await expect(result).resolves.toEqual({
          ok: false,
          reason: 'orchestrator_error',
          detail: 'throttled',
        });
        const failure = world.writes.at(-1);
        expect(failure).toMatchObject({ status: 'FAILED', fromStatus: 'CREATED' });
        expect(failure).not.toHaveProperty('ifDurableExecutionName');
        expect(await world.row()).toMatchObject({
          status: 'FAILED',
          failure: { code: 'orchestrator_error', message: 'throttled' },
        });
      });
    });

    // The claim is a write to the table, and it can fail for a reason that is
    // no refusal: the loop then has no run, and records the failure on a row
    // that is still as Start left it for this launch.
    describe('a claim that throws', () => {
      it.each(EVERY_LAUNCH)(
        'fails %s with the error, as before, while the row names its launch',
        async (_name, arrange, launch) => {
          const world = await arrange([PREPARED, done()]);
          const launched = await world.row();
          expect(launched[MARK]).toBe(launch.marked ? true : undefined);
          claimThrows(world, world.launch);
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual({
            ok: false,
            reason: 'orchestrator_error',
            detail: 'throttled',
          });

          expect(ctx.names).toEqual([
            'load-meta',
            'native-claim',
            'native-fail',
            'native-fail-event',
          ]);
          // The failure is conditional on the status and on the launch.
          const failure = world.writes.at(-1);
          expect(failure).toMatchObject({
            executionId: world.executionId,
            status: 'FAILED',
            fromStatus: 'CREATED',
            ifDurableExecutionName: world.launch,
            failureReason: 'orchestrator_error: throttled',
            failure: { code: 'orchestrator_error', message: 'throttled' },
          });
          expect(failure).not.toHaveProperty('ifOrchestratorRunId');
          const row = await world.row();
          expect(row).toMatchObject({
            status: 'FAILED',
            failureReason: 'orchestrator_error: throttled',
            failure: { code: 'orchestrator_error', message: 'throttled' },
            durableExecutionName: world.launch,
          });
          expect(row.completedAt).toEqual(expect.any(String));
          // No run was claimed: the row names the run it named before, or none,
          // and the mark of a start over is where the launch left it. The
          // failure asks for nothing of the mark.
          expect(row.orchestratorRunId ?? null).toBe(launched.orchestratorRunId ?? null);
          expect(row[MARK]).toBe(launched[MARK]);
          expect(startOverWrites(world)).toStrictEqual(
            launch.marked ? [claimOf(world, world.launch, launch)] : [],
          );
          expect((await world.newEvents()).map((event) => event.type)).toEqual([
            'v2.execution.failed',
          ]);
          expect(world.broadcasts.at(-1)).toMatchObject({
            action: 'agent.execution',
            status: 'FAILED',
          });
          expect(world.reached).toEqual([]);
        },
      );

      describe.each(RELAUNCHES)('after %s was launched again', (_name, arrange, launch) => {
        it.each([
          ['whose loop has claimed it and prepares the workspace', true],
          ['that no loop has claimed yet', false],
        ])('writes nothing on a row that names another launch, %s', async (_state, claimed) => {
          const world = await arrange([accepted, done()]);
          const stale = world.launches.at(-2);
          let own;
          const ownClaims = async () => {
            own = start(world);
            await eventually(() => world.commands().length === 1);
          };
          if (claimed) await ownClaims();
          const before = {
            row: await world.row(),
            events: await world.events(),
            broadcasts: world.broadcasts.length,
            stops: world.stops.length,
            writes: world.writes.length,
            reached: [...world.reached],
          };

          // The claim of the loop of the earlier launch throws.
          claimThrows(world, stale);
          const deliver = world.deliver;
          const late = start(world, directCtx(world), world.event({ launch: stale }));
          world.deliver = deliver;
          await expect(late.result).resolves.toEqual(retiredFrom(world));

          // It asked for the failure of its own launch, which the store
          // refused, and said nothing of it.
          expect(late.ctx.names).toEqual(['load-meta', 'native-claim', 'native-fail']);
          const asked = world.writes.slice(before.writes);
          expect(asked).toHaveLength(2);
          // The claim of a row that the loop read as marked for a start over.
          expect(before.row[MARK]).toBe(launch.marked && !claimed ? true : undefined);
          expect(asked[0]).toStrictEqual(
            claimOf(world, stale, { marked: launch.marked && !claimed }),
          );
          expect(asked[1]).toMatchObject({
            status: 'FAILED',
            fromStatus: 'CREATED',
            ifDurableExecutionName: stale,
          });
          expect(await world.row()).toEqual(before.row);
          expect(await world.events()).toEqual(before.events);
          expect(world.broadcasts).toHaveLength(before.broadcasts);
          expect(world.stops).toHaveLength(before.stops);
          expect(world.reached).toEqual(before.reached);

          // The run of the launch that the row names goes on, or begins.
          if (!claimed) await ownClaims();
          own.ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
          await expect(own.result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          const row = await world.row();
          expect(row).toMatchObject({ status: 'SUCCEEDED', durableExecutionName: world.launch });
          expect(row.failure ?? null).toBeNull();
          expect((await world.newEvents()).map((event) => event.type)).not.toContain(
            'v2.execution.failed',
          );
        });
      });
    });
  });

  describe('the first start of an intent', () => {
    it('runs none of the operations of a resume or of a start over, and stops no session', async () => {
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [
          async (payload, w) => {
            seen.stopsAtPrepare = [...w.stops];
            setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(PREPARED)));
            return accepted(payload);
          },
          waiting('Which plan should this run?'),
          done(),
        ],
        answers: [freeText('the small plan')],
      });
      // Also where grants are retired: the clock of the grants is a resume's.
      const waited = retiringGrants(world);
      const { ctx, result } = start(world);
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 2 });

      for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);
      for (const name of START_OVER_OPERATIONS) expect(ctx.names).not.toContain(name);
      expect(seen.stopsAtPrepare).toEqual([]);
      expect(world.stops).toEqual([]);
      expect(world.reached).toEqual([
        'native-prepare-start',
        'native-turn-start',
        'native-turn-start',
      ]);
      expect(waited).toEqual([]);
      expect(world.turns()[0]).toEqual({ kind: 'start' });
      const types = (await world.events()).map((event) => event.type);
      expect(types).not.toContain('v2.native.resumed');
      expect(types).not.toContain('v2.native.startedOver');
      expect((await world.events()).at(-1).summary).toBe('Completed after 2 runs of the agent');
      expect(markWrites(world)).toEqual([]);
    });
  });

  describe('the mark that the work of the intent has begun', () => {
    it('marks the row in the check before the next turn, once, under its run', async () => {
      const seen = {};
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          waiting('Approve the requirements?', { begun: true }),
          async (payload, w) => {
            seen.atNextTurn = await w.row();
            setImmediate(() =>
              w.deliver(payload.callbackId, JSON.stringify({ ...carryOn(), begun: true })),
            );
            return accepted(payload);
          },
          { ...carryOn(), begun: true },
          done(),
        ],
        answers: [
          async (gate, w) => {
            seen.atGate = await w.row();
            await w.answer(gate.humanTaskId, freeText('approved'));
          },
        ],
      });
      const { ctx, result } = start(world);
      await expect(result).resolves.toMatchObject({ ok: true, turns: 4 });

      // The turn that reported it has ended; the mark comes with the check
      // before the turn that follows.
      expect(seen.atGate).toMatchObject({ status: 'WAITING' });
      expect(seen.atGate).not.toHaveProperty('nativeBegun');
      expect(seen.atNextTurn).toMatchObject({ status: 'RUNNING', nativeBegun: true });
      const runId = seen.atNextTurn.orchestratorRunId;
      // One check per turn, and the second one alone carries the mark.
      const own = { executionId: world.executionId, ifOrchestratorRunId: runId };
      expect(livenessWrites(world)).toEqual([own, { ...own, nativeBegun: true }, own, own]);
      expect(ctx.names.filter((name) => name.startsWith('native-begin-'))).toEqual([
        'native-begin-0',
        'native-begin-1',
        'native-begin-2',
        'native-begin-3',
      ]);
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED', nativeBegun: true });
      // Its first turn was the start all the same: the mark is for a resume.
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'approved' },
        { kind: 'continue' },
        { kind: 'continue' },
      ]);
    });

    it('marks it also when a later turn is the first to report it', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, carryOn(), carryOn(), { ...carryOn(), begun: true }, carryOn(), done()],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 5 });
      expect(livenessWrites(world).map((write) => write.nativeBegun)).toEqual([
        undefined,
        undefined,
        undefined,
        true,
        undefined,
      ]);
      expect(await world.row()).toMatchObject({ nativeBegun: true });
    });

    it.each([
      ['nothing of it', {}],
      ['that no work has begun', { begun: false }],
      ['it as a word', { begun: 'true' }],
      ['it as a number', { begun: 1 }],
      ['it as nothing', { begun: null }],
      ['it as an object', { begun: { begun: true } }],
    ])('writes no mark for turns that report %s', async (_name, reported) => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          { ...carryOn(), ...reported },
          waiting('Go on?', reported),
          { ...needsAttention('nothing was asked'), ...reported },
          done(),
        ],
        answers: [freeText('yes'), chooseContinue],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 4 });
      expect(markWrites(world)).toEqual([]);
      expect(livenessWrites(world)).toHaveLength(4);
      expect(await world.row()).not.toHaveProperty('nativeBegun');
    });

    it('writes no mark for a run that was cancelled before the check', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
      const { ctx, result } = start(world);
      const callback = await eventually(() => ctx.callbacks.get('cb-native-turn-0-cb'));
      await eventually(() => world.turns().length === 1);
      const runId = (await world.row()).orchestratorRunId;
      // The cancel takes the run id off the row, and then the turn reports.
      const cancelled = await world.cancel();
      callback.resolve(JSON.stringify({ ...carryOn(), begun: true }));

      await expect(result).resolves.toEqual({
        ok: false,
        reason: 'retired',
        intentId: world.executionId,
      });
      // The mark was asked for under the run, and the store refused it.
      expect(markWrites(world)).toEqual([
        { executionId: world.executionId, ifOrchestratorRunId: runId, nativeBegun: true },
      ]);
      expect(await world.row()).toEqual(cancelled);
      expect(cancelled).not.toHaveProperty('nativeBegun');
      expect(world.turns()).toEqual([{ kind: 'start' }]);
    });

    it('leaves no mark when the run ends with the turn that reported it', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve the requirements?', { begun: true })],
        answers: [async (_gate, w) => w.cancel()],
      });
      await expect(start(world).result).resolves.toMatchObject({ reason: 'retired' });
      await eventually(async () => (await world.row()).status === 'CANCELLED');
      expect(markWrites(world)).toEqual([]);
      expect(await world.row()).not.toHaveProperty('nativeBegun');
    });

    it('takes the mark it wrote before as written when the check runs twice', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, { ...carryOn(), begun: true }, carryOn(), done()],
      });
      const ctx = directCtx(world);
      const once = ctx.step;
      // The result of the step was not recorded, so the step runs again.
      ctx.step = async (name, fn) => {
        if (name === 'native-begin-1') await fn();
        return once(name, fn);
      };
      await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 3 });
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'continue' },
        { kind: 'continue' },
      ]);
      // Both attempts of that check carry the mark, and no later check does.
      expect(livenessWrites(world).map((write) => write.nativeBegun)).toEqual([
        undefined,
        true,
        true,
        undefined,
      ]);
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED', nativeBegun: true });
    });
  });

  describe('resume: a failed intent that a member starts again', () => {
    const live = (world) =>
      world.broadcasts.map((payload) =>
        [payload.action, payload.state ?? payload.status ?? payload.noteType]
          .filter(Boolean)
          .join(' '),
      );

    it('says who resumed it, stops the session of the run that ended, prepares again and runs the first turn again', async () => {
      const world = await failedIntent({
        jobs: [PREPARED, failedTurn('cli_nonzero_exit', 'exit code 1')],
      });
      // The first start: its first turn failed, and no work had begun.
      const failed = await world.row();
      expect(failed).toMatchObject({
        status: 'FAILED',
        failureReason: 'cli_nonzero_exit: exit code 1',
        failure: { code: 'cli_nonzero_exit', message: 'exit code 1' },
      });
      expect(failed).not.toHaveProperty('nativeBegun');
      expect(world.turns()).toEqual([{ kind: 'start' }]);
      expect(world.stops).toEqual([]);

      const seen = {};
      const launched = await world.resume({
        jobs: [
          async (payload, w) => {
            seen.whilePreparing = await w.row();
            seen.stopsAtPrepare = [...w.stops];
            seen.eventsAtPrepare = await w.newEvents();
            setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(FOUND)));
            return accepted(payload);
          },
          done(),
        ],
      });
      // The row as Start hands it over: the run that failed is still named.
      expect(launched).toMatchObject({
        status: 'CREATED',
        orchestratorRunId: failed.orchestratorRunId,
        orchestratorStartedAt: null,
        failureReason: null,
        failure: null,
        startedBy: RESUMER.sub,
        starterName: RESUMER.name,
      });

      const { ctx, result } = start(world);
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });

      // A run of its own, which its jobs name: the runtime starts none for the
      // run that failed.
      const runId = seen.whilePreparing.orchestratorRunId;
      expect(runId).toMatch(/^run-/);
      expect(runId).not.toBe(failed.orchestratorRunId);
      expect(seen.whilePreparing).toMatchObject({ status: 'CREATED' });
      expect(seen.whilePreparing.orchestratorStartedAt).toEqual(expect.any(String));
      expect(world.invokes[0].payload).toEqual({
        command: 'native-prepare-start',
        projectId: 'p1',
        intentId: world.executionId,
        executionId: world.executionId,
        orchestratorRunId: runId,
        callbackId: 'cb-native-prepare-cb',
      });
      expect(world.invokes[1].payload).toEqual({
        command: 'native-turn-start',
        projectId: 'p1',
        intentId: world.executionId,
        executionId: world.executionId,
        orchestratorRunId: runId,
        turn: { kind: 'start' },
        callbackId: 'cb-native-turn-0-cb',
      });
      expect(world.invokes.every(({ sessionId }) => sessionId === world.sessionId)).toBe(true);

      // The session of the intent is stopped once, before prepare is sent.
      expect(seen.stopsAtPrepare).toEqual([world.sessionId]);
      expect(world.stops).toEqual([world.sessionId]);
      expect(world.reached).toEqual(['stop', 'native-prepare-start', 'native-turn-start']);

      // The timeline of the resumed run. It counts its own turns.
      expect(seen.eventsAtPrepare.map((event) => event.type)).toEqual([
        'v2.native.resumed',
        'v2.workspace.initializing',
      ]);
      expect(await world.newEvents()).toEqual([
        {
          type: 'v2.native.resumed',
          summary: 'Run resumed by Rhea Resumer',
          actor: 'orchestrator',
        },
        {
          type: 'v2.workspace.initializing',
          summary: 'Preparing the workspace (1 repository)…',
          actor: 'orchestrator',
        },
        { type: 'v2.workspace.initialized', summary: 'Workspace ready', actor: 'orchestrator' },
        {
          type: 'v2.native.installed',
          summary: 'AI-DLC 2.11.5 is installed from awslabs/aidlc-workflows at 30d674ed',
          actor: 'orchestrator',
        },
        {
          type: 'v2.execution.succeeded',
          summary: 'Completed after 1 run of the agent since it was resumed',
          actor: 'orchestrator',
        },
      ]);
      // What an open page is told, in this order.
      expect(live(world)).toEqual([
        'agent.note v2.native.resumed',
        'agent.workspace INITIALIZING',
        'agent.execution RUNNING',
        'agent.workspace INITIALIZED',
        'agent.note v2.native.installed',
        'agent.execution RUNNING',
        'agent.execution SUCCEEDED',
      ]);
      expect(world.broadcasts[0]).toEqual({
        intentId: world.executionId,
        projectId: 'p1',
        action: 'agent.note',
        noteType: 'v2.native.resumed',
        summary: 'Run resumed by Rhea Resumer',
      });

      // The operations of a resume, each its own durable identity, in order.
      expect(new Set(ctx.names).size).toBe(ctx.names.length);
      expect(ctx.names).toEqual([
        'load-meta',
        'native-claim',
        'native-resumed-event',
        'native-prepare-event',
        'native-resume-stop',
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
        'native-finish',
        'native-finish-event',
      ]);

      const row = await world.row();
      expect(row).toMatchObject({ status: 'SUCCEEDED', orchestratorRunId: runId });
      expect(row.failure ?? null).toBeNull();
      expect(row.failureReason ?? null).toBeNull();
    });

    it.each([
      ['no name', null],
      ['an empty name', ''],
    ])('says that the run was resumed when the row holds %s of who did', async (_name, name) => {
      const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
      await world.resume({ jobs: [FOUND, done()], starter: { ...RESUMER, name } });
      await start(world).result;
      expect((await world.newEvents())[0]).toEqual({
        type: 'v2.native.resumed',
        summary: 'Run resumed',
        actor: 'orchestrator',
      });
      expect(world.broadcasts[0]).toMatchObject({ summary: 'Run resumed' });
    });

    it('runs the first turn again when the run failed after the question which plan to run', async () => {
      // The first turn asks, and reports no work: no workflow holds the request yet.
      const world = await failedIntent({
        jobs: [
          PREPARED,
          waiting('Which plan should this run?'),
          failedTurn('cli_error', 'the CLI ended without an exit code'),
        ],
        answers: [freeText('the small plan')],
      });
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'the small plan' },
      ]);
      expect(await world.row()).toMatchObject({
        status: 'FAILED',
        failure: { code: 'cli_error', message: 'the CLI ended without an exit code' },
      });
      expect(await world.row()).not.toHaveProperty('nativeBegun');
      expect(markWrites(world)).toEqual([]);

      await world.resume({
        jobs: [FOUND, waiting('Which plan should this run?'), done()],
        answers: [freeText('the small plan, again')],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });

      expect(world.commands()).toEqual([
        'native-prepare-start',
        'native-turn-start',
        'native-turn-start',
      ]);
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'the small plan, again' },
      ]);
      expect(world.gates).toHaveLength(1);
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
    });

    it('carries on with a resume turn once the work had begun, and goes on from there as ever', async () => {
      const seen = {};
      const world = await failedIntent({
        jobs: [
          PREPARED,
          waiting('Approve the requirements?', { begun: true }),
          failedTurn('native_turn_timeout'),
        ],
        answers: [freeText('approved')],
      });
      const failed = await world.row();
      expect(failed).toMatchObject({
        status: 'FAILED',
        nativeBegun: true,
        failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
      });
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'approved' }]);

      await world.resume({
        jobs: [FOUND, waiting('Approve the design?'), carryOn(), done()],
        answers: [
          async (gate, w) => {
            seen.row = await w.row();
            seen.turns = w.turns();
            await w.answer(gate.humanTaskId, freeText('  yes, go on\n'));
          },
        ],
      });
      await expect(start(world).result).resolves.toEqual({
        ok: true,
        intentId: world.executionId,
        turns: 3,
      });

      // The resume turn carries on, and what it asks is a gate as any other.
      expect(seen.turns).toEqual([{ kind: 'resume' }]);
      const [gateId] = world.gates;
      expect(world.gates).toHaveLength(1);
      expect(seen.row).toMatchObject({ status: 'WAITING', pendingHumanTaskId: gateId });
      const row = await world.row();
      expect(gateId).toBe(`eg-native-gate-0-${row.orchestratorRunId}`);
      expect(row.orchestratorRunId).not.toBe(failed.orchestratorRunId);
      const gate = await world.gate(gateId);
      expect(gate).toMatchObject({
        kind: 'question',
        status: 'answered',
        prompt: 'Approve the design?',
        orchestratorRunId: row.orchestratorRunId,
      });
      expect(questionsOf(gate)).toEqual([
        { text: 'Approve the design?', type: 'single', options: [] },
      ]);
      expect(world.turns()).toEqual([
        { kind: 'resume' },
        { kind: 'answer', reply: 'yes, go on' },
        { kind: 'continue' },
      ]);

      // The intent ends as succeeded, and the mark is not written again.
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        pendingHumanTaskId: null,
        nativeBegun: true,
      });
      expect(markWrites(world)).toEqual([]);
      expect((await world.newEvents()).map((event) => event.summary)).toEqual([
        'Run resumed by Rhea Resumer',
        'Preparing the workspace (1 repository)…',
        'Workspace ready',
        'AI-DLC 2.11.5 is installed from awslabs/aidlc-workflows at 30d674ed',
        'Agent asked 1 question',
        'Completed after 3 runs of the agent since it was resumed',
      ]);
    });

    // A prepare that failed has cloned, or it has not: it records the
    // checkouts once they are made, and installs after that. The resume asks
    // for the job under the name that fits what the row records.
    it.each([
      {
        when: 'before a checkout was recorded: under the name of a prepare that empties',
        attempt: {
          ok: false,
          reason: 'checkout_failed',
          detail: 'owner/repo: the remote end hung up',
        },
        failure: { code: 'checkout_failed', message: 'owner/repo: the remote end hung up' },
        recorded: false,
        command: PREPARE_ANEW,
        prepared: PREPARED,
        workspace: 'Workspace prepared',
      },
      {
        when: 'in the install, after its checkouts were recorded: under the name every image knows',
        // The job as the runtime runs it: the record of the checkouts, and
        // then the failure of the install.
        attempt: async (payload, w) => {
          await store.recordNativeWorkspace({ executionId: w.executionId, repos: PREPARED.repos });
          const failed = {
            ok: false,
            reason: 'native_methodology_install_failed',
            detail: 'install failed',
          };
          setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(failed)));
          return accepted(payload);
        },
        failure: { code: 'native_methodology_install_failed', message: 'install failed' },
        recorded: true,
        command: PREPARE,
        prepared: { ...PREPARED, reused: true },
        workspace: 'Workspace ready',
      },
    ])(
      'prepares the workspace again when the first start failed while it was prepared, $when',
      async ({ attempt, failure, recorded, command, prepared, workspace }) => {
        const world = await failedIntent({ jobs: [attempt] });
        expect(world.commands()).toEqual([PREPARE]);
        const failed = await world.row();
        expect(failed).toMatchObject({ status: 'FAILED', failure });
        expect(failed).not.toHaveProperty('nativeBegun');
        expect(Boolean(failed.nativeWorkspace)).toBe(recorded);
        expect(failed).not.toHaveProperty('nativeInstall');

        await world.resume({ jobs: [prepared, done()] });
        await expect(start(world).result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 1,
        });

        expect(world.reached).toEqual(['stop', command, 'native-turn-start']);
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        const row = await world.row();
        expect(row).toMatchObject({ status: 'SUCCEEDED' });
        expect(row.orchestratorRunId).not.toBe(failed.orchestratorRunId);
        expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
          row.orchestratorRunId,
          row.orchestratorRunId,
        ]);
        expect((await world.newEvents()).map((event) => event.summary)).toEqual([
          'Run resumed by Rhea Resumer',
          'Preparing the workspace (1 repository)…',
          workspace,
          'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
          'Completed after 1 run of the agent since it was resumed',
        ]);
      },
    );

    it.each([
      ['reported that the work has begun', { begun: true }, { kind: 'resume' }],
      ['reported no work', {}, { kind: 'start' }],
    ])(
      'fails again with the new reason and is resumed again, when its turn %s',
      async (_name, reported, due) => {
        const world = await failedIntent({
          jobs: [PREPARED, failedTurn('cli_nonzero_exit', 'exit code 1')],
        });
        const first = await world.row();

        // The second execution: a turn goes well, and the one after it fails.
        await world.resume({
          jobs: [FOUND, { ...carryOn(), ...reported }, failedTurn('native_turn_timeout')],
        });
        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'native_turn_timeout',
          detail: null,
        });
        const second = await world.row();
        expect(second).toMatchObject({
          status: 'FAILED',
          failureReason: 'native_turn_timeout',
          failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
        });
        expect(second.completedAt).toEqual(expect.any(String));
        expect(second.orchestratorRunId).not.toBe(first.orchestratorRunId);
        expect(second.nativeBegun).toBe(reported.begun);
        expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'continue' }]);
        // The mark of a resumed run is written under the run of the resume.
        expect(markWrites(world)).toEqual(
          reported.begun
            ? [
                {
                  executionId: world.executionId,
                  ifOrchestratorRunId: second.orchestratorRunId,
                  nativeBegun: true,
                },
              ]
            : [],
        );
        expect((await world.newEvents()).map((event) => event.type)).toEqual([
          'v2.native.resumed',
          'v2.workspace.initializing',
          'v2.workspace.initialized',
          'v2.native.installed',
          'v2.execution.failed',
        ]);
        expect((await world.newEvents()).at(-1).summary).toBe('native_turn_timeout');

        // The third execution, by another member.
        await world.resume({
          jobs: [FOUND, done()],
          starter: { sub: 'u-other', name: 'Otto Other', email: 'otto@example.com' },
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
        expect(world.turns()).toEqual([due]);
        expect(ctx.names.slice(0, 5)).toEqual([
          'load-meta',
          'native-claim',
          'native-resumed-event',
          'native-prepare-event',
          'native-resume-stop',
        ]);
        const third = await world.row();
        expect(third).toMatchObject({ status: 'SUCCEEDED' });
        expect(third.orchestratorRunId).not.toBe(second.orchestratorRunId);
        expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
          third.orchestratorRunId,
          third.orchestratorRunId,
        ]);
        expect(
          (await world.events())
            .filter((event) => event.type === 'v2.native.resumed')
            .map((event) => event.summary),
        ).toEqual(['Run resumed by Rhea Resumer', 'Run resumed by Otto Other']);
      },
    );

    it('counts the turns in a row of the resumed run on their own', async () => {
      // Four turns went on by themselves before the run failed.
      const world = await failedIntent({
        jobs: [
          PREPARED,
          { ...carryOn(), begun: true },
          ...Array.from({ length: 4 }, () => carryOn()),
          failedTurn('cli_error'),
        ],
      });
      expect(world.turns()).toHaveLength(6);
      expect(world.gates).toEqual([]);

      const seen = {};
      await world.resume({
        // The resume turn and five that went on by themselves; the sixth
        // result with work left is where the loop asks.
        jobs: [FOUND, ...Array.from({ length: 6 }, () => carryOn('Still building.')), done()],
        answers: [
          async (gate, w) => {
            seen.turns = w.turns().length;
            await w.answer(gate.humanTaskId, chooseContinue);
          },
        ],
      });
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 7 });

      expect(seen.turns).toBe(6);
      expect(world.gates).toHaveLength(1);
      expect(questionsOf(await world.gate(world.gates[0]))[0].text).toMatch(
        /^The agent went on 5 times in a row without asking anything\./,
      );
      expect(world.turns()).toEqual([
        { kind: 'resume' },
        ...Array.from({ length: 6 }, () => ({ kind: 'continue' })),
      ]);
      expect((await world.newEvents()).at(-1).summary).toBe(
        'Completed after 7 runs of the agent since it was resumed',
      );
    });

    it.each([
      ['a resume turn, for work that had begun', { begun: true }, { kind: 'resume' }],
      ['the first turn again, where no work had begun', {}, { kind: 'start' }],
    ])(
      'waits behind the gate of native execution switched off, and then runs %s',
      async (_name, reported, due) => {
        const world = await failedIntent({
          jobs: [PREPARED, { ...carryOn(), ...reported }, failedTurn('cli_error')],
        });
        const seen = {};
        await world.resume({
          jobs: [FOUND, done()],
          answers: [
            async (gate, w) => {
              seen.reached = [...w.reached];
              seen.row = await w.row();
              w.flag = 'enabled';
              await w.answer(gate.humanTaskId, chooseContinue);
            },
          ],
        });
        world.flag = 'disabled';
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // The workspace is prepared, and no turn has started.
        expect(seen.reached).toEqual(['stop', 'native-prepare-start']);
        expect(seen.row).toMatchObject({ status: 'WAITING', pendingHumanTaskId: world.gates[0] });
        expect(questionsOf(await world.gate(world.gates[0]))[0]).toMatchObject({
          text:
            'Native execution is switched off for this platform, so the agent was not started again.\n\n' +
            'Choose Continue once an administrator has switched it on.\n\n' +
            'A reply or a file that is sent here is not passed on to the agent.',
          options: [expect.objectContaining({ label: 'Continue' })],
        });
        expect(await world.newEvents()).toContainEqual({
          type: 'v2.native.attention',
          summary: 'The run needs a member: native execution is switched off',
          actor: 'orchestrator',
        });
        // The turn that was due is the one that runs.
        expect(world.turns()).toEqual([due]);
      },
    );

    // The stop of a resume is the stop of a job that failed (stopSessionOf): it
    // has to be seen to land, and one that is not confirmed is tried again.
    describe('a stop of the session that does not land', () => {
      // How often a stop is tried before the loop gives it up.
      const STOP_ATTEMPTS = 8;
      // What the stop of a session answers when the service refuses it.
      const REFUSED = { stopped: false, notFound: false, error: 'ThrottlingException' };

      it('tries the stop again until it lands, as one operation, and prepares only then', async () => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const asked = [];
        const sentByThen = [];
        world.deps.stopSession = async (sessionId) => {
          asked.push(sessionId);
          sentByThen.push(world.invokes.length);
          return asked.length < 3 ? REFUSED : { stopped: true };
        };
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 1,
        });

        // Two stops that failed and the one that landed, and nothing was sent
        // to the runtime before the last of them.
        expect(asked).toEqual([world.sessionId, world.sessionId, world.sessionId]);
        expect(sentByThen).toEqual([0, 0, 0]);
        expect(ctx.names.filter((name) => name === 'native-resume-stop')).toHaveLength(1);
        expect(world.commands()).toEqual(['native-prepare-start', 'native-turn-start']);
        expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
      });

      it.each([
        ['answers that it failed', async () => REFUSED],
        ['answers nothing', async () => undefined],
        [
          'throws',
          async () => {
            throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
          },
        ],
      ])('goes on when every stop %s: the run is not failed for it', async (_name, stop) => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const asked = [];
        world.deps.stopSession = async (sessionId) => {
          asked.push(sessionId);
          return stop();
        };
        // The clock of the grants is waited for all the same.
        const waited = retiringGrants(world);
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 1,
        });

        // Tried as often as the stop of a job, in its own step, and then
        // prepare and the turn as ever.
        expect(asked).toEqual(Array.from({ length: STOP_ATTEMPTS }, () => world.sessionId));
        expect(waited).toEqual([world.executionId]);
        expect(ctx.names.slice(0, 7)).toEqual([
          'load-meta',
          'native-claim',
          'native-resumed-event',
          'native-prepare-event',
          'native-resume-stop',
          'native-resume-grants',
          'native-prepare-cb',
        ]);
        expect(world.commands()).toEqual(['native-prepare-start', 'native-turn-start']);
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        const row = await world.row();
        expect(row).toMatchObject({ status: 'SUCCEEDED' });
        expect(row.failure ?? null).toBeNull();
        expect(row.failureReason ?? null).toBeNull();
        expect((await world.newEvents()).map((event) => event.type)).toEqual([
          'v2.native.resumed',
          'v2.workspace.initializing',
          'v2.workspace.initialized',
          'v2.native.installed',
          'v2.execution.succeeded',
        ]);
      });

      it('stops trying once the run is no longer its own, and goes no further', async () => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const waited = retiringGrants(world);
        const asked = [];
        let cancelled;
        world.deps.stopSession = async (sessionId) => {
          asked.push(sessionId);
          cancelled = await world.cancel();
          return REFUSED;
        };
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual(retiredFrom(world));

        // One stop of the loop, which failed, and then the one of the cancel.
        // The clock of the grants is not waited for, and nothing is sent to
        // the runtime.
        expect(asked).toEqual([world.sessionId]);
        expect(world.stops).toEqual([world.sessionId]);
        expect(waited).toEqual([]);
        expect(world.invokes).toEqual([]);
        expect(ctx.names.at(-1)).toBe('native-resume-stop');
        expect(await world.row()).toEqual(cancelled);
      });
    });

    // The session is the intent's, not the run's: a loop that is no longer
    // the owner would stop the session of whoever is. So the stop asks for
    // the run first, with the write the loop asks with before every turn.
    describe('the owner of the session', () => {
      it('asks whether the run is still its own, and then stops the session', async () => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const seen = {};
        const stop = world.deps.stopSession;
        world.deps.stopSession = async (sessionId) => {
          seen.writes = [...world.writes];
          seen.row = await world.row();
          return stop(sessionId);
        };
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // By the stop the loop has written the claim and asked for the run:
        // a write of nothing, conditional on the run it claimed.
        const runId = seen.row.orchestratorRunId;
        expect(runId).toMatch(/^run-/);
        expect(seen.writes).toStrictEqual([
          claimOf(world, world.launch),
          { executionId: world.executionId, ifOrchestratorRunId: runId },
        ]);
        expect(seen.writes[0].orchestratorRunId).toBe(runId);
        expect(world.stops).toEqual([world.sessionId]);
        expect(world.reached).toEqual(['stop', 'native-prepare-start', 'native-turn-start']);
      });

      it.each([
        ['a cancel took the run off the row', (world) => world.cancel()],
        [
          // The hand-off of the resume threw although the loop began: Start
          // puts the row back as it was, with the run that failed.
          'the rollback of its launch put the run that failed back',
          (world, failed) =>
            store.updateExecution({
              executionId: world.executionId,
              projectId: 'p1',
              status: 'FAILED',
              fromStatus: 'CREATED',
              startedAt: failed.startedAt,
              startedBy: failed.startedBy ?? null,
              starterName: failed.starterName ?? null,
              starterEmail: failed.starterEmail ?? null,
              failureReason: failed.failureReason ?? null,
              failure: failed.failure ?? null,
              orchestratorRunId: failed.orchestratorRunId ?? null,
              durableExecutionName: failed.durableExecutionName ?? null,
              durableExecutionArn: failed.durableExecutionArn ?? null,
              orchestratorStartedAt: failed.orchestratorStartedAt ?? null,
              orchestratorExpiresAt: failed.orchestratorExpiresAt ?? null,
            }),
        ],
        [
          'another run has taken the row',
          (world) =>
            store.updateExecution({
              executionId: world.executionId,
              orchestratorRunId: 'run-other',
            }),
        ],
      ])(
        'stops no session and goes no further when %s between the claim and the stop',
        async (_name, retire) => {
          const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
          const failed = await world.row();
          await world.resume({ jobs: [FOUND, done()] });
          const waited = retiringGrants(world);
          const asked = [];
          world.deps.stopSession = async (sessionId) => {
            asked.push(sessionId);
          };
          const ctx = directCtx(world);
          const step = ctx.step;
          const seen = {};
          ctx.step = async (name, fn) => {
            if (name === 'native-resume-stop') {
              seen.left = await retire(world, failed);
              seen.events = await world.events();
              seen.broadcasts = world.broadcasts.length;
              seen.writes = world.writes.length;
            }
            return step(name, fn);
          };

          await expect(start(world, ctx).result).resolves.toEqual(retiredFrom(world));

          // The session is not stopped, the clock of the grants is not waited
          // for, and nothing is sent to the runtime.
          expect(asked).toEqual([]);
          expect(waited).toEqual([]);
          expect(world.invokes).toEqual([]);
          expect(world.reached).toEqual([]);
          expect(ctx.names).toEqual([
            'load-meta',
            'native-claim',
            'native-resumed-event',
            'native-prepare-event',
            'native-resume-stop',
          ]);
          // It asked for the run, which the store refused, and wrote and said
          // nothing more.
          const [claim] = claimWrites(world);
          expect(world.writes.slice(seen.writes)).toStrictEqual([
            { executionId: world.executionId, ifOrchestratorRunId: claim.orchestratorRunId },
          ]);
          expect(seen.left.orchestratorRunId ?? null).not.toBe(claim.orchestratorRunId);
          expect(await world.row()).toEqual(seen.left);
          expect(await world.events()).toEqual(seen.events);
          expect(world.broadcasts).toHaveLength(seen.broadcasts);
          expect(world.gates).toEqual([]);
        },
      );
    });

    // A run can end while it waits at a gate: its durable execution expired,
    // and the watchdog failed the intent. Start closes that gate when a member
    // resumes the intent, as Cancel closes one.
    it('finds the gate of the run that ended closed: it takes no answer, and the resumed run asks with a gate of its own', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve the plan?')],
      });
      const first = start(world);
      await eventually(() => world.gates.length === 1);
      const [left] = world.gates;
      const parked = await world.row();
      expect(parked).toMatchObject({ status: 'WAITING', pendingHumanTaskId: left });
      await store.updateExecution({
        executionId: world.executionId,
        projectId: 'p1',
        status: 'FAILED',
        fromStatus: 'WAITING',
        startedAt: parked.startedAt,
        completedAt: '2026-12-04T11:00:00.000Z',
        failureReason: 'durable_callback_expired',
        pendingHumanTaskId: null,
        ifOrchestratorRunId: parked.orchestratorRunId,
      });
      expect(await world.gate(left)).toMatchObject({ status: 'pending' });

      await world.resume({
        jobs: [FOUND, waiting('Approve the plan?'), done()],
        answers: [freeText('yes')],
      });

      expect(await world.gate(left)).toMatchObject({
        status: 'superseded',
        supersededBy: 'resumed by Rhea Resumer',
        answer: null,
      });
      // A loop that still waited at it is told, and ends without a write.
      await expect(first.result).resolves.toEqual(retiredFrom(world));
      expect(world.writes).toEqual([]);
      // An answer that comes for it now is refused.
      await expect(world.answer(left, freeText('too late'))).resolves.toBeNull();
      expect(await world.gate(left)).toMatchObject({ status: 'superseded', answer: null });

      await expect(start(world).result).resolves.toEqual({
        ok: true,
        intentId: world.executionId,
        turns: 2,
      });
      const row = await world.row();
      expect(world.gates).toEqual([`eg-native-gate-0-${row.orchestratorRunId}`]);
      expect(world.gates[0]).not.toBe(left);
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'yes' }]);
      const { humanTasks } = await store.getExecutionRecords(world.executionId, {
        includeOutputs: false,
        consistentRead: true,
      });
      expect(
        humanTasks
          .map(({ humanTaskId, status }) => ({ humanTaskId, status }))
          .toSorted((a, b) => a.status.localeCompare(b.status)),
      ).toEqual([
        { humanTaskId: world.gates[0], status: 'answered' },
        { humanTaskId: left, status: 'superseded' },
      ]);
    });

    describe('where grants are retired', () => {
      it('waits for the clock of the grants once, after the stop and before prepare', async () => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const seen = {};
        const waited = retiringGrants(world, {
          wait: async () => {
            seen.reached = [...world.reached];
            return { retiredAt: 1, waitedMs: 12, bounded: false };
          },
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });

        expect(waited).toEqual([world.executionId]);
        expect(seen.reached).toEqual(['stop']);
        expect(world.reached).toEqual(['stop', 'native-prepare-start', 'native-turn-start']);
        expect(ctx.names.slice(0, 7)).toEqual([
          'load-meta',
          'native-claim',
          'native-resumed-event',
          'native-prepare-event',
          'native-resume-stop',
          'native-resume-grants',
          'native-prepare-cb',
        ]);
        expect(new Set(ctx.names).size).toBe(ctx.names.length);
      });

      it('goes on when the clock of the grants cannot be read', async () => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const waited = retiringGrants(world, {
          wait: async () => {
            throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
          },
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 1,
        });
        expect(waited).toEqual([world.executionId]);
        expect(ctx.names).toContain('native-resume-grants');
        expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
        expect((await world.newEvents()).map((event) => event.type)).not.toContain(
          'v2.execution.failed',
        );
      });

      it.each([
        [
          'the deployment retires no grants',
          (world) => {
            const waited = [];
            world.deps.awaitGrantIssuance = async (executionId) => {
              waited.push(executionId);
              return { waitedMs: 0 };
            };
            return waited;
          },
        ],
        [
          'the deployment has no clock to wait for',
          (world) => {
            const waited = retiringGrants(world);
            delete world.deps.awaitGrantIssuance;
            return waited;
          },
        ],
      ])('does not wait when %s', async (_name, arrange) => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        const waited = arrange(world);
        const { ctx, result } = start(world);
        await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });
        expect(waited).toEqual([]);
        expect(ctx.names).toContain('native-resume-stop');
        expect(ctx.names).not.toContain('native-resume-grants');
      });
    });
  });

  // A member starts over an intent that failed or was cancelled. Start has
  // taken the records of the workspace off the row, so the runtime sets it up
  // anew, and has marked the row for a start over: a cancelled intent has no
  // run on its row to tell it from a first start. The loop takes the mark off
  // with its claim.
  describe('start over: an intent that failed or was cancelled, and that a member starts over', () => {
    const live = (world) =>
      world.broadcasts.map((payload) =>
        [payload.action, payload.state ?? payload.status ?? payload.noteType]
          .filter(Boolean)
          .join(' '),
      );
    // A job of prepare that looks at what has happened by the time it is sent.
    const preparing = (seen) => async (payload, w) => {
      seen.whilePreparing = await w.row();
      seen.stopsAtPrepare = [...w.stops];
      seen.eventsAtPrepare = await w.newEvents();
      setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(PREPARED)));
      return accepted(payload);
    };
    const OTHER = { sub: 'u-other', name: 'Otto Other', email: 'otto@example.com' };
    // The first operations of a resume, up to the job of prepare.
    const RESUME_BEGINS = [
      'load-meta',
      'native-claim',
      'native-resumed-event',
      'native-prepare-event',
      'native-resume-stop',
      'native-prepare-cb',
    ];
    // And the first ones of a start over.
    const START_OVER_BEGINS = [
      'load-meta',
      'native-claim',
      'native-started-over-event',
      'native-prepare-event',
      'native-start-over-stop',
      'native-prepare-cb',
    ];
    // The operations of a start over whose first turn ends the intent, where
    // the deployment retires grants: each job signs one and retires it.
    const START_OVER_WITH_GRANTS = [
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
      'native-finish',
      'native-finish-event',
    ];
    const SWITCHED_OFF =
      'Native execution is switched off for this platform, so the agent was not started again.\n\n' +
      'Choose Continue once an administrator has switched it on.\n\n' +
      'A reply or a file that is sent here is not passed on to the agent.';

    it('says who started it over, stops the session of the attempt before, prepares anew and runs the first turn with the request', async () => {
      // The attempt before: a turn reported that the work had begun, and the
      // one after it found a checkout gone.
      const world = await failedIntent({
        jobs: [...BEGAN, failedTurn('native_checkout_missing', 'owner/repo')],
      });
      const failed = await world.leaveRecords();
      expect(failed).toMatchObject({
        status: 'FAILED',
        failure: { code: 'native_checkout_missing', message: 'owner/repo' },
        nativeBegun: true,
        nativeWorkspace: { repos: PREPARED.repos },
        nativeInstall: { id: 'aidlc' },
        nativeConversation: { cli: 'claude' },
      });
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'continue' }]);
      expect(world.stops).toEqual([]);

      const seen = {};
      const launched = await world.startOver({
        jobs: [preparing(seen), waiting('Which plan should this run?'), done()],
        answers: [freeText('the small plan')],
      });
      // The row as Start hands it over: under a new launch, with the run that
      // failed still named, without the records of its workspace or the mark
      // that the work had begun, and marked for a start over.
      expect(launched).toMatchObject({
        status: 'CREATED',
        durableExecutionName: world.launch,
        orchestratorRunId: failed.orchestratorRunId,
        orchestratorStartedAt: null,
        failureReason: null,
        failure: null,
        startedBy: RESUMER.sub,
        starterName: RESUMER.name,
        nativeStartOver: true,
      });
      expect(failed).not.toHaveProperty(MARK);
      expect(world.launch).not.toBe(failed.durableExecutionName);
      for (const record of NATIVE_RECORDS) expect(launched).not.toHaveProperty(record);
      // And the event: the one of a launch, under the action of a start over.
      // It says nothing else of it: the loop reads the row.
      expect(world.event()).toEqual({
        action: 'start-over',
        intentId: world.executionId,
        executionId: world.executionId,
        durableExecutionName: world.launch,
      });

      const { ctx, result } = start(world);
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 2 });

      // A run of its own, which its jobs name. The claim took the mark off
      // the row. Prepare is handed what it is always handed, under the name of
      // a prepare that empties: the row without its records is what tells the
      // runtime to set the workspace up anew.
      const runId = seen.whilePreparing.orchestratorRunId;
      expect(runId).toMatch(/^run-/);
      expect(runId).not.toBe(failed.orchestratorRunId);
      expect(seen.whilePreparing).toMatchObject({
        status: 'CREATED',
        durableExecutionName: world.launch,
      });
      expect(seen.whilePreparing).not.toHaveProperty(MARK);
      expect(seen.whilePreparing.orchestratorStartedAt).toEqual(expect.any(String));
      expect(world.invokes[0].payload).toEqual({
        command: PREPARE_ANEW,
        projectId: 'p1',
        intentId: world.executionId,
        executionId: world.executionId,
        orchestratorRunId: runId,
        callbackId: 'cb-native-prepare-cb',
      });
      // The first turn is the start, with the request of the intent: the mark
      // of the attempt before is gone.
      expect(world.invokes[1].payload).toEqual({
        command: 'native-turn-start',
        projectId: 'p1',
        intentId: world.executionId,
        executionId: world.executionId,
        orchestratorRunId: runId,
        turn: { kind: 'start' },
        callbackId: 'cb-native-turn-0-cb',
      });
      expect(world.turns()).toEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'the small plan' },
      ]);
      expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
        runId,
        runId,
        runId,
      ]);
      expect(world.invokes.every(({ sessionId }) => sessionId === world.sessionId)).toBe(true);

      // The session of the intent is stopped once, before prepare is sent: no
      // process of the attempt before is alive when the workspace is emptied.
      expect(seen.stopsAtPrepare).toEqual([world.sessionId]);
      expect(world.stops).toEqual([world.sessionId]);
      expect(world.reached).toEqual([
        'stop',
        PREPARE_ANEW,
        'native-turn-start',
        'native-turn-start',
      ]);

      // The timeline of the run that started over. Prepare did fresh work, and
      // the run counts its own turns.
      expect(seen.eventsAtPrepare.map((event) => event.type)).toEqual([
        'v2.native.startedOver',
        'v2.workspace.initializing',
      ]);
      expect(await world.newEvents()).toEqual([
        {
          type: 'v2.native.startedOver',
          summary: 'Run started over by Rhea Resumer',
          actor: 'orchestrator',
        },
        {
          type: 'v2.workspace.initializing',
          summary: 'Preparing the workspace (1 repository)…',
          actor: 'orchestrator',
        },
        { type: 'v2.workspace.initialized', summary: 'Workspace prepared', actor: 'orchestrator' },
        {
          type: 'v2.native.installed',
          summary: 'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
          actor: 'orchestrator',
        },
        { type: 'v2.question.asked', summary: 'Agent asked 1 question', actor: 'orchestrator' },
        {
          type: 'v2.execution.succeeded',
          summary: 'Completed after 2 runs of the agent since it was started over',
          actor: 'orchestrator',
        },
      ]);
      expect((await world.events()).map((event) => event.type)).not.toContain('v2.native.resumed');
      // What an open page is told, in this order.
      expect(live(world)).toEqual([
        'agent.note v2.native.startedOver',
        'agent.workspace INITIALIZING',
        'agent.execution RUNNING',
        'agent.workspace INITIALIZED',
        'agent.note v2.native.installed',
        'agent.execution RUNNING',
        'agent.question',
        'agent.execution WAITING',
        'agent.execution RUNNING',
        'agent.execution SUCCEEDED',
      ]);
      expect(world.broadcasts[0]).toEqual({
        intentId: world.executionId,
        projectId: 'p1',
        action: 'agent.note',
        noteType: 'v2.native.startedOver',
        summary: 'Run started over by Rhea Resumer',
      });

      // The operations of a start over, each its own durable identity, in
      // order: those of a first start, with its own where they belong, and
      // none of a resume.
      const [gateId] = world.gates;
      expect(new Set(ctx.names).size).toBe(ctx.names.length);
      expect(ctx.names).toEqual(startOverOperations(gateId));
      expect(ctx.names.filter((name) => START_OVER_OPERATIONS.includes(name))).toEqual([
        'native-started-over-event',
        'native-start-over-stop',
      ]);
      expect(ctx.names.filter((name) => !START_OVER_OPERATIONS.includes(name))).toEqual(
        firstStartOperations(gateId),
      );
      for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);

      // No turn of this attempt reported work, so the row holds no mark that
      // the work has begun; and none of a start over, since the claim.
      const row = await world.row();
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        orchestratorRunId: runId,
        durableExecutionName: world.launch,
      });
      expect(row.failure ?? null).toBeNull();
      expect(row.failureReason ?? null).toBeNull();
      expect(markWrites(world)).toEqual([]);
      expect(row).not.toHaveProperty('nativeBegun');
      expect(row).not.toHaveProperty(MARK);
      expect(startOverWrites(world)).toStrictEqual([claimOf(world, world.launch, STARTING_OVER)]);
    });

    // Cancel takes the run off the row, so the row of a cancelled intent that
    // is started over looks like the one of a draft that starts, but for the
    // mark of the start over.
    describe('a cancelled intent, whose row names no run', () => {
      const cancelledAndStartedOver = async (seen) => {
        const world = await cancelledIntent({ jobs: [...BEGAN, waiting('Approve the plan?')] });
        const cancelled = await world.leaveRecords();
        expect(cancelled).toMatchObject({ status: 'CANCELLED', nativeBegun: true });
        expect(cancelled.orchestratorRunId ?? null).toBeNull();
        expect(cancelled).not.toHaveProperty(MARK);
        for (const record of NATIVE_RECORDS) expect(cancelled).toHaveProperty(record);
        const launched = await world.startOver({
          jobs: [preparing(seen), waiting('Which plan should this run?'), done()],
          answers: [freeText('the small plan')],
        });
        expect(launched).toMatchObject({
          status: 'CREATED',
          durableExecutionName: world.launch,
          orchestratorStartedAt: null,
          starterName: RESUMER.name,
          nativeStartOver: true,
        });
        expect(launched.orchestratorRunId ?? null).toBeNull();
        expect(world.launch).not.toBe(cancelled.durableExecutionName);
        for (const record of NATIVE_RECORDS) expect(launched).not.toHaveProperty(record);
        return world;
      };

      it('is started over by the mark on its row: the loop says so, and stops the session before it prepares', async () => {
        const seen = {};
        const world = await cancelledAndStartedOver(seen);
        expect(world.event()).toEqual({
          action: 'start-over',
          intentId: world.executionId,
          executionId: world.executionId,
          durableExecutionName: world.launch,
        });

        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 2 });

        const [gateId] = world.gates;
        expect(new Set(ctx.names).size).toBe(ctx.names.length);
        expect(ctx.names).toEqual(startOverOperations(gateId));
        for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);

        // The stop of the loop, after the one of the cancel, and before the
        // job that empties the workspace is sent.
        expect(seen.stopsAtPrepare).toEqual([world.sessionId]);
        expect(world.stops).toEqual([world.sessionId]);
        expect(world.reached).toEqual([
          'stop',
          PREPARE_ANEW,
          'native-turn-start',
          'native-turn-start',
        ]);
        expect(world.invokes[0].payload).toEqual({
          command: PREPARE_ANEW,
          projectId: 'p1',
          intentId: world.executionId,
          executionId: world.executionId,
          orchestratorRunId: seen.whilePreparing.orchestratorRunId,
          callbackId: 'cb-native-prepare-cb',
        });
        expect(seen.eventsAtPrepare.map((event) => event.type)).toEqual([
          'v2.native.startedOver',
          'v2.workspace.initializing',
        ]);
        expect((await world.newEvents()).map((event) => event.summary)).toEqual([
          'Run started over by Rhea Resumer',
          'Preparing the workspace (1 repository)…',
          'Workspace prepared',
          'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
          'Agent asked 1 question',
          'Completed after 2 runs of the agent since it was started over',
        ]);
        expect(live(world)[0]).toBe('agent.note v2.native.startedOver');
        expect((await world.events()).map((event) => event.type)).not.toContain(
          'v2.native.resumed',
        );
        expect(world.turns()).toEqual([
          { kind: 'start' },
          { kind: 'answer', reply: 'the small plan' },
        ]);
        // The claim took the mark off the row, as the one write that names it.
        expect(seen.whilePreparing).not.toHaveProperty(MARK);
        expect(startOverWrites(world)).toStrictEqual([claimOf(world, world.launch, STARTING_OVER)]);
        const row = await world.row();
        expect(row).toMatchObject({ status: 'SUCCEEDED', durableExecutionName: world.launch });
        expect(row.orchestratorRunId).toBe(seen.whilePreparing.orchestratorRunId);
        expect(row).not.toHaveProperty('nativeBegun');
        expect(row).not.toHaveProperty(MARK);
      });
    });

    // Start hands a marked launch over under an action of its own, which an
    // orchestrator from before does not know (index.js). The loop does not
    // read the action: what a launch follows is on the row.
    describe('the action of the event', () => {
      it.each(STARTS_OVER)(
        'runs %s as one when the event has the action of a plain start',
        async (_name, arrange) => {
          const world = await arrange(
            [PREPARED, waiting('Which plan should this run?'), done()],
            [freeText('the small plan')],
          );
          const event = world.event({ action: 'start' });
          expect(event).toEqual({ ...world.event(), action: 'start' });
          expect(world.event().action).toBe('start-over');

          const { ctx, result } = start(world, directCtx(world), event);
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 2,
          });
          expect(ctx.names).toEqual(startOverOperations(world.gates[0]));
          expect(world.reached).toEqual([
            'stop',
            PREPARE_ANEW,
            'native-turn-start',
            'native-turn-start',
          ]);
          expect((await world.newEvents())[0].summary).toBe('Run started over by Rhea Resumer');
          expect(await world.row()).not.toHaveProperty(MARK);
        },
      );

      it('runs a first start as one when the event has the action of a start over', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, waiting('Which plan should this run?'), done()],
          answers: [freeText('the small plan')],
        });
        expect(world.event().action).toBe('start');
        const event = world.event({ action: 'start-over' });
        const { ctx, result } = start(world, directCtx(world), event);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 2 });
        expect(ctx.names).toEqual(firstStartOperations(world.gates[0]));
        expect(world.stops).toEqual([]);
        expect(world.reached).toEqual([PREPARE, 'native-turn-start', 'native-turn-start']);
        expect(claimWrites(world)).toStrictEqual([claimOf(world, world.launch)]);
        expect((await world.events()).at(-1).summary).toBe('Completed after 2 runs of the agent');
      });

      it('runs a resume as one when the event has the action of a start over', async () => {
        const world = await failedIntent({ jobs: [PREPARED, failedTurn('cli_error')] });
        await world.resume({ jobs: [FOUND, done()] });
        expect(world.event().action).toBe('start');
        const event = world.event({ action: 'start-over' });
        const { ctx, result } = start(world, directCtx(world), event);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
        expect(ctx.names.slice(0, 6)).toEqual(RESUME_BEGINS);
        for (const name of START_OVER_OPERATIONS) expect(ctx.names).not.toContain(name);
        expect(world.reached).toEqual(['stop', PREPARE, 'native-turn-start']);
        expect(claimWrites(world)).toStrictEqual([claimOf(world, world.launch)]);
        expect((await world.newEvents()).map(({ summary }) => summary)).toEqual([
          'Run resumed by Rhea Resumer',
          'Preparing the workspace (1 repository)…',
          'Workspace ready',
          'AI-DLC 2.11.5 is installed from awslabs/aidlc-workflows at 30d674ed',
          'Completed after 1 run of the agent since it was resumed',
        ]);
      });
    });

    describe.each(STARTS_OVER)('%s', (_launch, arrange) => {
      it.each([
        ['no name', null],
        ['an empty name', ''],
      ])(
        'says that the run was started over when the row holds %s of who did',
        async (_name, name) => {
          const world = await arrange([PREPARED, done()], [], { ...RESUMER, name });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });
          const events = await world.newEvents();
          expect(events[0]).toEqual({
            type: 'v2.native.startedOver',
            summary: 'Run started over',
            actor: 'orchestrator',
          });
          expect(world.broadcasts[0]).toMatchObject({
            noteType: 'v2.native.startedOver',
            summary: 'Run started over',
          });
          expect(events.at(-1).summary).toBe(
            'Completed after 1 run of the agent since it was started over',
          );
        },
      );

      it('marks again that the work has begun once a turn of the new attempt reports it, and a resume after that carries on', async () => {
        const world = await arrange(
          [
            PREPARED,
            waiting('Approve the requirements?', { begun: true }),
            failedTurn('native_turn_timeout'),
          ],
          [freeText('approved')],
        );
        // The attempt before had the mark, and the launch took it off the row.
        expect(world.earlier.at(-1).row).toMatchObject({ nativeBegun: true });
        expect(await world.row()).not.toHaveProperty('nativeBegun');

        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'native_turn_timeout',
          detail: null,
        });
        // Its first turn was the start, and the check before its second turn
        // wrote the mark, under the run that started over.
        expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'approved' }]);
        const second = await world.row();
        expect(second).toMatchObject({
          status: 'FAILED',
          nativeBegun: true,
          failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
        });
        expect(second.orchestratorRunId).toMatch(/^run-/);
        expect(markWrites(world)).toEqual([
          {
            executionId: world.executionId,
            ifOrchestratorRunId: second.orchestratorRunId,
            nativeBegun: true,
          },
        ]);
        expect((await world.newEvents()).map((event) => event.type)).toEqual([
          'v2.native.startedOver',
          'v2.workspace.initializing',
          'v2.workspace.initialized',
          'v2.native.installed',
          'v2.question.asked',
          'v2.execution.failed',
        ]);
        // The start over was begun: its mark went with the claim, and prepare
        // recorded the checkouts it made.
        expect(second).not.toHaveProperty(MARK);
        expect(second).toHaveProperty('nativeWorkspace');

        // Resumed by another member: the row names the run that started over,
        // and holds the mark that the work has begun. It is a resume, handed
        // over as one, and prepare is asked under the name every image knows.
        await world.resume({ jobs: [FOUND, done()], starter: OTHER });
        expect(world.event().action).toBe('start');
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
        expect(world.turns()).toEqual([{ kind: 'resume' }]);
        expect(ctx.names.slice(0, 6)).toEqual(RESUME_BEGINS);
        for (const name of START_OVER_OPERATIONS) expect(ctx.names).not.toContain(name);
        expect(world.reached).toEqual(['stop', PREPARE, 'native-turn-start']);
        expect(claimWrites(world)).toStrictEqual([claimOf(world, world.launch)]);
        expect(await world.row()).not.toHaveProperty(MARK);
        expect((await world.newEvents()).map(({ summary }) => summary)).toEqual([
          'Run resumed by Otto Other',
          'Preparing the workspace (1 repository)…',
          'Workspace ready',
          'AI-DLC 2.11.5 is installed from awslabs/aidlc-workflows at 30d674ed',
          'Completed after 1 run of the agent since it was resumed',
        ]);
        expect(markWrites(world)).toEqual([]);
        expect(
          (await world.events())
            .filter(({ type }) => type === 'v2.native.startedOver' || type === 'v2.native.resumed')
            .map(({ summary }) => summary),
        ).toEqual(['Run started over by Rhea Resumer', 'Run resumed by Otto Other']);
      });

      it.each([
        [
          'the workspace could not be emptied',
          'native_workspace_not_emptied',
          'EACCES: permission denied, rmdir',
        ],
        ['a clone failed', 'checkout_failed', 'owner/repo: the remote end hung up'],
      ])(
        'fails with the reason of prepare when %s, and a resume after that prepares and runs the first turn again',
        async (_name, reason, detail) => {
          const world = await arrange([{ ok: false, reason, detail }]);
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual({ ok: false, reason, detail });

          expect(ctx.names).toEqual([
            'load-meta',
            'native-claim',
            'native-started-over-event',
            'native-prepare-event',
            'native-start-over-stop',
            'native-prepare-cb',
            'native-prepare-dispatch',
            'native-prepare-timer-0',
            'native-prepare-wait-0',
            'native-fail',
            'native-fail-event',
          ]);
          expect(world.reached).toEqual(['stop', PREPARE_ANEW]);
          const failed = await world.row();
          expect(failed).toMatchObject({
            status: 'FAILED',
            failureReason: `${reason}: ${detail}`,
            failure: { code: reason, message: detail },
            durableExecutionName: world.launch,
          });
          // Nothing of a workspace is on the row, and no mark that the work
          // has begun. The start over was begun, so its mark is gone as well.
          for (const record of NATIVE_RECORDS) expect(failed).not.toHaveProperty(record);
          expect(failed).not.toHaveProperty(MARK);
          expect(await world.newEvents()).toEqual([
            {
              type: 'v2.native.startedOver',
              summary: 'Run started over by Rhea Resumer',
              actor: 'orchestrator',
            },
            {
              type: 'v2.workspace.initializing',
              summary: 'Preparing the workspace (1 repository)…',
              actor: 'orchestrator',
            },
            {
              type: 'v2.execution.failed',
              summary: `${reason}: ${detail}`,
              actor: 'orchestrator',
            },
          ]);

          // A resume of it, handed over as one: prepare again, which does the
          // work that is due, and the first turn. The row records no checkout,
          // so prepare is asked under the name of one that empties.
          await world.resume({ jobs: [PREPARED, done()], starter: OTHER });
          expect(world.event().action).toBe('start');
          const resumed = start(world);
          await expect(resumed.result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          expect(resumed.ctx.names.slice(0, 6)).toEqual(RESUME_BEGINS);
          for (const name of START_OVER_OPERATIONS) {
            expect(resumed.ctx.names).not.toContain(name);
          }
          expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
          expect(claimWrites(world)).toStrictEqual([claimOf(world, world.launch)]);
          expect(world.turns()).toEqual([{ kind: 'start' }]);
          expect((await world.newEvents()).map(({ summary }) => summary)).toEqual([
            'Run resumed by Otto Other',
            'Preparing the workspace (1 repository)…',
            'Workspace prepared',
            'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
            'Completed after 1 run of the agent since it was resumed',
          ]);
          const row = await world.row();
          expect(row).toMatchObject({ status: 'SUCCEEDED' });
          expect(row.orchestratorRunId).not.toBe(failed.orchestratorRunId);
        },
      );

      // Once a loop has claimed the launch, the start over is begun: the row
      // names its run and holds no mark, and what follows is a resume.
      it('is resumed as any run that failed once its loop has begun it: after a first turn that failed, that turn runs again', async () => {
        const world = await arrange([PREPARED, failedTurn('cli_nonzero_exit', 'exit code 1')]);
        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'cli_nonzero_exit',
          detail: 'exit code 1',
        });
        const failed = await world.row();
        expect(failed).toMatchObject({ status: 'FAILED', failure: { code: 'cli_nonzero_exit' } });
        expect(failed).not.toHaveProperty(MARK);
        expect(failed).not.toHaveProperty('nativeBegun');
        expect(failed).toHaveProperty('nativeWorkspace');

        const launched = await world.resume({ jobs: [FOUND, done()], starter: OTHER });
        expect(launched).toMatchObject({
          status: 'CREATED',
          orchestratorRunId: failed.orchestratorRunId,
        });
        expect(launched).not.toHaveProperty(MARK);
        expect(world.event().action).toBe('start');
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });

        expect(ctx.names.slice(0, 6)).toEqual(RESUME_BEGINS);
        for (const name of START_OVER_OPERATIONS) expect(ctx.names).not.toContain(name);
        // The checkouts of the start over are recorded: the name every image knows.
        expect(world.reached).toEqual(['stop', PREPARE, 'native-turn-start']);
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        expect(claimWrites(world)).toStrictEqual([claimOf(world, world.launch)]);
        expect((await world.newEvents()).map(({ summary }) => summary)).toEqual([
          'Run resumed by Otto Other',
          'Preparing the workspace (1 repository)…',
          'Workspace ready',
          'AI-DLC 2.11.5 is installed from awslabs/aidlc-workflows at 30d674ed',
          'Completed after 1 run of the agent since it was resumed',
        ]);
        expect(await world.row()).not.toHaveProperty(MARK);
      });

      it('is started over once more after a cancel of the run that started over: Start marks the row again', async () => {
        const world = await arrange(
          [PREPARED, waiting('Approve the plan?')],
          [async (_gate, w) => w.cancel()],
        );
        await expect(start(world).result).resolves.toEqual(retiredFrom(world));
        await eventually(async () => (await world.row()).status === 'CANCELLED');
        const cancelled = await world.row();
        expect(cancelled.orchestratorRunId ?? null).toBeNull();
        expect(cancelled).not.toHaveProperty(MARK);
        expect(cancelled).toHaveProperty('nativeWorkspace');

        const seen = {};
        const launched = await world.startOver({ jobs: [preparing(seen), done()], starter: OTHER });
        expect(launched).toMatchObject({ status: 'CREATED', nativeStartOver: true });
        for (const record of NATIVE_RECORDS) expect(launched).not.toHaveProperty(record);
        expect(world.event().action).toBe('start-over');
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });

        expect(ctx.names.slice(0, 6)).toEqual(START_OVER_BEGINS);
        for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);
        expect(seen.stopsAtPrepare).toEqual([world.sessionId]);
        expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        expect(startOverWrites(world)).toStrictEqual([claimOf(world, world.launch, STARTING_OVER)]);
        expect(seen.whilePreparing).not.toHaveProperty(MARK);
        expect(
          (await world.events())
            .filter(({ type }) => type === 'v2.native.startedOver' || type === 'v2.native.resumed')
            .map(({ summary }) => summary),
        ).toEqual(['Run started over by Rhea Resumer', 'Run started over by Otto Other']);
        expect((await world.newEvents()).at(-1).summary).toBe(
          'Completed after 1 run of the agent since it was started over',
        );
        expect(await world.row()).not.toHaveProperty(MARK);
      });

      // A claim that throws has claimed nothing: no loop has begun the start
      // over, and the intent is one to start over still.
      it('is still to be begun when its claim throws: the failed row keeps the mark, and a resume of it starts over', async () => {
        const world = await arrange([PREPARED, done()]);
        const attempt = world.earlier.at(-1).row;
        claimThrows(world, world.launch);
        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'orchestrator_error',
          detail: 'throttled',
        });
        const failed = await world.row();
        expect(failed).toMatchObject({
          status: 'FAILED',
          failure: { code: 'orchestrator_error', message: 'throttled' },
          nativeStartOver: true,
        });
        expect(failed.orchestratorRunId ?? null).toBe(attempt.orchestratorRunId ?? null);
        for (const record of NATIVE_RECORDS) expect(failed).not.toHaveProperty(record);
        // Nothing of a start over was said or done.
        expect((await world.newEvents()).map((event) => event.type)).toEqual([
          'v2.execution.failed',
        ]);
        expect(world.stops).toEqual([]);
        expect(world.reached).toEqual([]);

        const seen = {};
        const launched = await world.resume({ jobs: [preparing(seen), done()], starter: OTHER });
        expect(launched).toMatchObject({ status: 'CREATED', nativeStartOver: true });
        expect(world.event().action).toBe('start-over');
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });

        expect(ctx.names).toEqual(START_OVER_WITH_GRANTS.filter((name) => !name.includes('grant')));
        for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);
        expect(seen.stopsAtPrepare).toEqual([world.sessionId]);
        expect(seen.eventsAtPrepare.map((event) => event.type)).toEqual([
          'v2.native.startedOver',
          'v2.workspace.initializing',
        ]);
        expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        expect((await world.newEvents()).map(({ summary }) => summary)).toEqual([
          'Run started over by Otto Other',
          'Preparing the workspace (1 repository)…',
          'Workspace prepared',
          'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
          'Completed after 1 run of the agent since it was started over',
        ]);
        expect(startOverWrites(world)).toStrictEqual([claimOf(world, world.launch, STARTING_OVER)]);
        const row = await world.row();
        expect(row).toMatchObject({ status: 'SUCCEEDED' });
        expect(row).not.toHaveProperty(MARK);
      });

      it('waits behind the gate of native execution switched off before its first turn, and then runs that turn', async () => {
        const seen = {};
        const world = await arrange(
          [PREPARED, done()],
          [
            async (gate, w) => {
              seen.reached = [...w.reached];
              seen.row = await w.row();
              w.flag = 'enabled';
              await w.answer(gate.humanTaskId, chooseContinue);
            },
          ],
        );
        world.flag = 'disabled';
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // The session is stopped and the workspace is prepared, and no turn
        // has started.
        expect(seen.reached).toEqual(['stop', PREPARE_ANEW]);
        expect(seen.row).toMatchObject({ status: 'WAITING', pendingHumanTaskId: world.gates[0] });
        expect(world.gates).toHaveLength(1);
        expect(questionsOf(await world.gate(world.gates[0]))[0]).toMatchObject({
          text: SWITCHED_OFF,
          options: [expect.objectContaining({ label: 'Continue' })],
        });
        expect(await world.newEvents()).toContainEqual({
          type: 'v2.native.attention',
          summary: 'The run needs a member: native execution is switched off',
          actor: 'orchestrator',
        });
        // The turn that was due is the first one, with the request.
        expect(world.turns()).toEqual([{ kind: 'start' }]);
        expect((await world.newEvents()).at(-1).summary).toBe(
          'Completed after 1 run of the agent since it was started over',
        );
      });

      // The stop of a start over is the stop of a job that failed
      // (stopSessionOf), as the one of a resume: it has to be seen to land.
      describe('a stop of the session that does not land', () => {
        const STOP_ATTEMPTS = 8;
        const REFUSED = { stopped: false, notFound: false, error: 'ThrottlingException' };

        it('tries the stop again until it lands, as one operation, and prepares only then', async () => {
          const world = await arrange([PREPARED, done()]);
          const asked = [];
          const sentByThen = [];
          world.deps.stopSession = async (sessionId) => {
            asked.push(sessionId);
            sentByThen.push(world.invokes.length);
            return asked.length < 3 ? REFUSED : { stopped: true };
          };
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });

          // Two stops that failed and the one that landed, and nothing was
          // sent to the runtime before the last of them.
          expect(asked).toEqual([world.sessionId, world.sessionId, world.sessionId]);
          expect(sentByThen).toEqual([0, 0, 0]);
          expect(ctx.names.filter((name) => name === 'native-start-over-stop')).toHaveLength(1);
          expect(ctx.results.get('native-start-over-stop')).toEqual({ stopped: true });
          expect(world.commands()).toEqual([PREPARE_ANEW, 'native-turn-start']);
          expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
        });

        it('goes on when no stop lands: the run is not failed for it', async () => {
          const world = await arrange([PREPARED, done()]);
          const asked = [];
          world.deps.stopSession = async (sessionId) => {
            asked.push(sessionId);
            return REFUSED;
          };
          // The clock of the grants is waited for all the same.
          const waited = retiringGrants(world);
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });

          expect(asked).toEqual(Array.from({ length: STOP_ATTEMPTS }, () => world.sessionId));
          expect(waited).toEqual([world.executionId]);
          expect(ctx.names.slice(0, 7)).toEqual([
            'load-meta',
            'native-claim',
            'native-started-over-event',
            'native-prepare-event',
            'native-start-over-stop',
            'native-start-over-grants',
            'native-prepare-cb',
          ]);
          expect(world.commands()).toEqual([PREPARE_ANEW, 'native-turn-start']);
          expect(world.turns()).toEqual([{ kind: 'start' }]);
          const row = await world.row();
          expect(row).toMatchObject({ status: 'SUCCEEDED' });
          expect(row.failure ?? null).toBeNull();
          expect((await world.newEvents()).map((event) => event.type)).toEqual([
            'v2.native.startedOver',
            'v2.workspace.initializing',
            'v2.workspace.initialized',
            'v2.native.installed',
            'v2.execution.succeeded',
          ]);
        });

        it('stops trying once the run is no longer its own, and prepares nothing', async () => {
          const world = await arrange([PREPARED, done()]);
          const waited = retiringGrants(world);
          const asked = [];
          let cancelled;
          world.deps.stopSession = async (sessionId) => {
            asked.push(sessionId);
            cancelled = await world.cancel();
            return REFUSED;
          };
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual(retiredFrom(world));

          // One stop of the loop, which failed, and then the one of the
          // cancel. The clock of the grants is not waited for, and nothing is
          // sent to the runtime.
          expect(asked).toEqual([world.sessionId]);
          expect(world.stops).toEqual([world.sessionId]);
          expect(waited).toEqual([]);
          expect(world.invokes).toEqual([]);
          expect(ctx.names.at(-1)).toBe('native-start-over-stop');
          expect(await world.row()).toEqual(cancelled);
        });
      });

      // The session is the intent's, not the run's: a loop that is no longer
      // the owner would stop the session of whoever is, and have the
      // workspace emptied under them.
      describe('the owner of the session', () => {
        it('asks whether the run is still its own, and then stops the session', async () => {
          const world = await arrange([PREPARED, done()]);
          const seen = {};
          const stop = world.deps.stopSession;
          world.deps.stopSession = async (sessionId) => {
            seen.writes = [...world.writes];
            seen.row = await world.row();
            return stop(sessionId);
          };
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

          // By the stop the loop has written the claim, which took the mark of
          // the start over off the row, and asked for the run: a write of
          // nothing, conditional on the run it claimed.
          const runId = seen.row.orchestratorRunId;
          expect(runId).toMatch(/^run-/);
          expect(seen.writes).toStrictEqual([
            claimOf(world, world.launch, STARTING_OVER),
            { executionId: world.executionId, ifOrchestratorRunId: runId },
          ]);
          expect(seen.writes[0].orchestratorRunId).toBe(runId);
          expect(seen.row).not.toHaveProperty(MARK);
          expect(world.stops).toEqual([world.sessionId]);
          expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
        });

        it.each([
          ['a cancel took the run off the row', (world) => world.cancel()],
          [
            'a cancel took the run off the row and a member started the intent over once more',
            async (world) => {
              await world.cancel();
              return world.startOver();
            },
          ],
          [
            'another run has taken the row',
            (world) =>
              store.updateExecution({
                executionId: world.executionId,
                orchestratorRunId: 'run-other',
              }),
          ],
        ])(
          'stops no session and prepares nothing when %s between the claim and the stop',
          async (_name, retire) => {
            const world = await arrange([PREPARED, done()]);
            const waited = retiringGrants(world);
            const asked = [];
            world.deps.stopSession = async (sessionId) => {
              asked.push(sessionId);
            };
            const ctx = directCtx(world);
            const step = ctx.step;
            const seen = {};
            ctx.step = async (name, fn) => {
              if (name === 'native-start-over-stop') {
                [seen.claim] = claimWrites(world);
                seen.left = await retire(world);
                seen.events = await world.events();
                seen.broadcasts = world.broadcasts.length;
                seen.writes = world.writes.length;
              }
              return step(name, fn);
            };

            await expect(start(world, ctx).result).resolves.toEqual(retiredFrom(world));

            // The session is not stopped, the clock of the grants is not
            // waited for, and nothing is sent to the runtime.
            expect(asked).toEqual([]);
            expect(waited).toEqual([]);
            expect(world.invokes).toEqual([]);
            expect(world.reached).toEqual([]);
            expect(ctx.names).toEqual([
              'load-meta',
              'native-claim',
              'native-started-over-event',
              'native-prepare-event',
              'native-start-over-stop',
            ]);
            // It asked for the run, which the store refused, and wrote and
            // said nothing more.
            expect(seen.claim.orchestratorRunId).toMatch(/^run-/);
            expect(world.writes.slice(seen.writes)).toStrictEqual([
              { executionId: world.executionId, ifOrchestratorRunId: seen.claim.orchestratorRunId },
            ]);
            expect(seen.left.orchestratorRunId ?? null).not.toBe(seen.claim.orchestratorRunId);
            expect(await world.row()).toEqual(seen.left);
            expect(await world.events()).toEqual(seen.events);
            expect(world.broadcasts).toHaveLength(seen.broadcasts);
            expect(world.gates).toEqual([]);
          },
        );
      });

      describe('where grants are retired', () => {
        it('waits for the clock of the grants once, after the stop and before prepare', async () => {
          const world = await arrange([PREPARED, done()]);
          const seen = {};
          const waited = retiringGrants(world, {
            wait: async () => {
              seen.reached = [...world.reached];
              return { retiredAt: 1, waitedMs: 12, bounded: false };
            },
          });
          const { ctx, result } = start(world);
          await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });

          expect(waited).toEqual([world.executionId]);
          expect(seen.reached).toEqual(['stop']);
          expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
          expect(ctx.results.get('native-start-over-grants')).toEqual({ waitedMs: 12 });
          // Every operation of a start over where grants are retired, in order.
          expect(new Set(ctx.names).size).toBe(ctx.names.length);
          expect(ctx.names).toEqual(START_OVER_WITH_GRANTS);
          for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);
        });

        it('goes on when the clock of the grants cannot be read', async () => {
          const world = await arrange([PREPARED, done()]);
          const waited = retiringGrants(world, {
            wait: async () => {
              throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
            },
          });
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          expect(waited).toEqual([world.executionId]);
          expect(ctx.results.get('native-start-over-grants')).toEqual({ waitedMs: 0 });
          expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
          expect((await world.newEvents()).map((event) => event.type)).not.toContain(
            'v2.execution.failed',
          );
        });

        it.each([
          [
            'the deployment retires no grants',
            (world) => {
              const waited = [];
              world.deps.awaitGrantIssuance = async (executionId) => {
                waited.push(executionId);
                return { waitedMs: 0 };
              };
              return waited;
            },
          ],
          [
            'the deployment has no clock to wait for',
            (world) => {
              const waited = retiringGrants(world);
              delete world.deps.awaitGrantIssuance;
              return waited;
            },
          ],
        ])('does not wait when %s', async (_name, without) => {
          const world = await arrange([PREPARED, done()]);
          const waited = without(world);
          const { ctx, result } = start(world);
          await expect(result).resolves.toMatchObject({ ok: true, turns: 1 });
          expect(waited).toEqual([]);
          expect(ctx.names).toContain('native-start-over-stop');
          expect(ctx.names).not.toContain('native-start-over-grants');
        });
      });
    });

    // The mark is on the row from the launch of a start over until the claim
    // of the loop that begins it. The claim is the one write that takes it
    // off, together with the run: there is no moment in which the row names
    // the run of the start over and still asks for one.
    describe('the mark of a start over on the row', () => {
      // Every write the loop asks the store for, with the operation it is in.
      const writesByOperation = (world, ctx) => {
        const asked = [];
        const write = world.deps.store.updateExecution;
        world.deps.store.updateExecution = async (input) => {
          asked.push({ operation: ctx.names.at(-1), input });
          return write(input);
        };
        return asked;
      };

      it.each(STARTS_OVER)(
        'is taken off by the claim of %s, in the write that names its run',
        async (_name, arrange) => {
          const seen = {};
          const world = await arrange([preparing(seen), done()]);
          expect(await world.row()).toMatchObject({ status: 'CREATED', nativeStartOver: true });
          const ctx = directCtx(world);
          const asked = writesByOperation(world, ctx);
          await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 1 });

          // The first write of the loop, in the step of the claim, and the
          // only one that names the mark.
          expect(asked[0]).toStrictEqual({
            operation: 'native-claim',
            input: claimOf(world, world.launch, STARTING_OVER),
          });
          expect(asked.filter(({ input }) => MARK in input)).toEqual([asked[0]]);
          // The row once that write has landed: the run of this loop, and no
          // mark.
          expect(seen.whilePreparing).toMatchObject({
            status: 'CREATED',
            orchestratorRunId: asked[0].input.orchestratorRunId,
            durableExecutionName: world.launch,
          });
          expect(seen.whilePreparing).not.toHaveProperty(MARK);
          expect(await world.row()).not.toHaveProperty(MARK);
        },
      );

      it.each(LAUNCHES)('is named by no write of %s', async (_name, arrange) => {
        const world = await arrange([PREPARED, done()]);
        expect(await world.row()).not.toHaveProperty(MARK);
        const ctx = directCtx(world);
        const asked = writesByOperation(world, ctx);
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // The claim is the write of every launch, to the key: nothing of a
        // start over is in it, and in no write after it.
        expect(asked[0]).toStrictEqual({
          operation: 'native-claim',
          input: claimOf(world, world.launch),
        });
        expect(Object.keys(asked[0].input)).not.toContain(MARK);
        expect(asked.filter(({ input }) => MARK in input)).toEqual([]);
        expect(await world.row()).not.toHaveProperty(MARK);
      });
    });

    // A start over that no loop claimed stays one. Its intent reads as never
    // picked up, and a member starts it again, which is a resume to Start; or
    // the watchdog finds its durable execution gone and fails the intent, and
    // a member resumes that. The row holds the mark through both, so the loop
    // that comes does what a start over needs: it says so, stops the session
    // and waits for the clock of the grants before prepare empties the
    // workspace. Without the mark the failed intent would run as a resume, and
    // the cancelled one, whose row names no run, as a first start.
    describe('a start over that no loop claimed, and that a member starts again', () => {
      const AGAIN = [
        ['as an intent that was never picked up', async () => {}],
        ['after the watchdog failed it', failedByWatchdog],
      ];

      describe.each(STARTS_OVER)('%s', (_launch, arrange) => {
        // The start over by one member, which no loop claims, and what
        // happens to the row before another member starts the intent again.
        const unclaimed = async (between) => {
          const world = await arrange();
          const marked = await world.row();
          expect(marked).toMatchObject({
            status: 'CREATED',
            orchestratorStartedAt: null,
            starterName: RESUMER.name,
            nativeStartOver: true,
          });
          await between(world);
          return { world, marked, left: await world.row() };
        };

        it.each(AGAIN)('runs the later launch as a start over, %s', async (_how, between) => {
          const { world, marked, left } = await unclaimed(between);
          // Whatever came between changed neither the run on the row nor the
          // mark, and put no record back.
          expect(left[MARK]).toBe(true);
          expect(left.orchestratorRunId ?? null).toBe(marked.orchestratorRunId ?? null);
          for (const record of NATIVE_RECORDS) expect(left).not.toHaveProperty(record);

          const seen = {};
          const launched = await world.resume({
            jobs: [preparing(seen), waiting('Which plan should this run?'), done()],
            answers: [freeText('the small plan')],
            starter: OTHER,
          });
          // The row as Start hands it over after a resume: a new launch, the
          // failure cleared, and the mark as it was.
          expect(launched).toMatchObject({
            status: 'CREATED',
            durableExecutionName: world.launch,
            orchestratorStartedAt: null,
            failureReason: null,
            starterName: OTHER.name,
            nativeStartOver: true,
          });
          expect(world.launch).not.toBe(marked.durableExecutionName);
          expect(launched.orchestratorRunId ?? null).toBe(marked.orchestratorRunId ?? null);
          // Start hands a marked row over as a start over.
          expect(world.event()).toEqual({
            action: 'start-over',
            intentId: world.executionId,
            executionId: world.executionId,
            durableExecutionName: world.launch,
          });
          const waited = retiringGrants(world, {
            wait: async () => {
              seen.reachedAtClock = [...world.reached];
              return { waitedMs: 0 };
            },
          });

          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 2,
          });

          // Every operation of a start over, in order, and none of a resume.
          const [gateId] = world.gates;
          const withoutGrants = ctx.names.filter((name) => !name.includes('grant'));
          expect(withoutGrants).toEqual(startOverOperations(gateId));
          expect(ctx.names.slice(0, 7)).toEqual(START_OVER_WITH_GRANTS.slice(0, 7));
          for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);
          // The stop and the clock of the grants, before the prepare that
          // empties the workspace.
          expect(seen.stopsAtPrepare).toEqual([world.sessionId]);
          expect(world.stops).toEqual([world.sessionId]);
          expect(waited).toEqual([world.executionId]);
          expect(seen.reachedAtClock).toEqual(['stop']);
          expect(world.reached).toEqual([
            'stop',
            PREPARE_ANEW,
            'native-turn-start',
            'native-turn-start',
          ]);
          const runId = seen.whilePreparing.orchestratorRunId;
          expect(world.invokes[0].payload).toEqual({
            command: PREPARE_ANEW,
            projectId: 'p1',
            intentId: world.executionId,
            executionId: world.executionId,
            orchestratorRunId: runId,
            callbackId: 'cb-native-prepare-cb',
          });
          // The first turn is the start, with the request of the intent.
          expect(world.turns()).toEqual([
            { kind: 'start' },
            { kind: 'answer', reply: 'the small plan' },
          ]);
          // The timeline names the member who started it again.
          expect(seen.eventsAtPrepare.map((event) => event.type)).toEqual([
            'v2.native.startedOver',
            'v2.workspace.initializing',
          ]);
          expect(await world.newEvents()).toEqual([
            {
              type: 'v2.native.startedOver',
              summary: 'Run started over by Otto Other',
              actor: 'orchestrator',
            },
            {
              type: 'v2.workspace.initializing',
              summary: 'Preparing the workspace (1 repository)…',
              actor: 'orchestrator',
            },
            {
              type: 'v2.workspace.initialized',
              summary: 'Workspace prepared',
              actor: 'orchestrator',
            },
            {
              type: 'v2.native.installed',
              summary: 'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed',
              actor: 'orchestrator',
            },
            { type: 'v2.question.asked', summary: 'Agent asked 1 question', actor: 'orchestrator' },
            {
              type: 'v2.execution.succeeded',
              summary: 'Completed after 2 runs of the agent since it was started over',
              actor: 'orchestrator',
            },
          ]);
          expect(live(world)[0]).toBe('agent.note v2.native.startedOver');
          // The launch that nobody claimed said nothing, and nothing says
          // that the intent was resumed.
          const said = (await world.events()).map((event) => event.type);
          expect(said.filter((type) => type === 'v2.native.startedOver')).toHaveLength(1);
          expect(said).not.toContain('v2.native.resumed');
          // The claim of this loop is what took the mark off the row.
          expect(startOverWrites(world)).toStrictEqual([
            claimOf(world, world.launch, STARTING_OVER),
          ]);
          expect(seen.whilePreparing).not.toHaveProperty(MARK);
          const row = await world.row();
          expect(row).toMatchObject({ status: 'SUCCEEDED', orchestratorRunId: runId });
          expect(row.orchestratorRunId).not.toBe(marked.orchestratorRunId ?? null);
          expect(row).not.toHaveProperty(MARK);
          expect(row).not.toHaveProperty('nativeBegun');
        });

        it.each(AGAIN)(
          'lets the loop of the launch that started over write nothing when it wakes up late, %s',
          async (_how, between) => {
            const { world, marked } = await unclaimed(between);
            const stale = marked.durableExecutionName;
            await world.resume({ jobs: [PREPARED, done()], starter: OTHER });
            const before = { row: await world.row(), events: await world.events() };
            expect(before.row).toMatchObject({ status: 'CREATED', nativeStartOver: true });

            // The execution of the launch that started over wakes up. Start
            // handed it over as a start over as well.
            const event = world.event({ launch: stale });
            expect(event).toMatchObject({ action: 'start-over', durableExecutionName: stale });
            const late = start(world, directCtx(world), event);
            await expect(late.result).resolves.toEqual(retiredFrom(world));

            // It asked for the claim of its own launch, mark and all, and the
            // store refused the whole write: the mark stays for the loop of
            // the launch that the row names.
            expect(late.ctx.names).toEqual(['load-meta', 'native-claim']);
            expect(world.writes).toStrictEqual([claimOf(world, stale, STARTING_OVER)]);
            expect(await world.row()).toEqual(before.row);
            expect(await world.events()).toEqual(before.events);
            expect(world.broadcasts).toEqual([]);
            expect(world.stops).toEqual([]);
            expect(world.reached).toEqual([]);

            const own = start(world);
            await expect(own.result).resolves.toEqual({
              ok: true,
              intentId: world.executionId,
              turns: 1,
            });
            expect(own.ctx.names.slice(0, 6)).toEqual(START_OVER_BEGINS);
            expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
            expect((await world.newEvents())[0].summary).toBe('Run started over by Otto Other');
            expect(await world.row()).not.toHaveProperty(MARK);
          },
        );
      });
    });

    // An image from before this change knows the job of prepare under one
    // name, and removes the checkouts alone before it clones. Asked under the
    // other name it answers that it does not know the command, which AgentCore
    // raises as an error: nothing is removed and nothing is cloned there.
    describe('a runtime whose image knows the job of prepare under the first name alone', () => {
      const UNSUPPORTED = {
        ok: false,
        reason: 'native_runtime_unsupported',
        detail: 'the image of the runtime does not know this command',
      };
      // That image: it starts the job it knows and reports, and refuses the
      // name it does not know as AgentCore hands the refusal on.
      const fromBefore = (result) => (payload, w) => {
        if (payload.command !== PREPARE) {
          throw Object.assign(new Error('Received error (400) from runtime'), {
            name: 'RuntimeClientError',
          });
        }
        setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(result)));
        return accepted(payload);
      };
      // An intent that failed while its workspace was prepared, and is resumed.
      const RESUME_WITHOUT_RECORD = [
        'a resume of an intent whose row records no checkouts',
        async (jobs) => {
          const world = await failedIntent({
            jobs: [{ ok: false, reason: 'checkout_failed', detail: 'owner/repo' }],
          });
          await world.resume({ jobs });
          return world;
        },
      ];

      it.each([...STARTS_OVER, RESUME_WITHOUT_RECORD])(
        'fails %s as unsupported, and its resume asks under the same name again',
        async (_name, arrange) => {
          const world = await arrange([fromBefore(PREPARED), done()]);
          const { ctx, result } = start(world);
          await expect(result).resolves.toEqual(UNSUPPORTED);

          // Asked once, under the name of a prepare that empties, and failed
          // at once: no retry makes an image know a command.
          expect(world.commands()).toEqual([PREPARE_ANEW]);
          expect(ctx.names.slice(-4)).toEqual([
            'native-prepare-cb',
            'native-prepare-dispatch',
            'native-fail',
            'native-fail-event',
          ]);
          expect(ctx.results.get('native-prepare-dispatch')).toEqual(UNSUPPORTED);
          // The runtime started nothing, so no session is stopped for it: the
          // one stop is the one before prepare.
          expect(world.reached).toEqual(['stop', PREPARE_ANEW]);
          const failed = await world.row();
          expect(failed).toMatchObject({
            status: 'FAILED',
            failureReason: `${UNSUPPORTED.reason}: ${UNSUPPORTED.detail}`,
            failure: { code: UNSUPPORTED.reason, message: UNSUPPORTED.detail },
          });
          expect((await world.newEvents()).at(-1)).toEqual({
            type: 'v2.execution.failed',
            summary: `${UNSUPPORTED.reason}: ${UNSUPPORTED.detail}`,
            actor: 'orchestrator',
          });
          // Nothing was prepared: the row records no checkouts, as before.
          expect(failed).not.toHaveProperty('nativeWorkspace');
          expect(failed).not.toHaveProperty(MARK);

          // A resume of it is a resume of a row without that record: the
          // same name, and the same answer from the same image.
          await world.resume({ jobs: [fromBefore(PREPARED), done()], starter: OTHER });
          const again = start(world);
          await expect(again.result).resolves.toEqual(UNSUPPORTED);
          expect(again.ctx.names.slice(0, 6)).toEqual(RESUME_BEGINS);
          expect(world.commands()).toEqual([PREPARE_ANEW]);
          expect(await world.row()).toMatchObject({
            status: 'FAILED',
            failure: { code: UNSUPPORTED.reason },
          });

          // And once the runtime knows the name, the resume prepares and runs.
          await world.resume({ jobs: [PREPARED, done()], starter: OTHER });
          await expect(start(world).result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          expect(world.commands()).toEqual([PREPARE_ANEW, 'native-turn-start']);
          expect(world.turns()).toEqual([{ kind: 'start' }]);
        },
      );

      it.each(LAUNCHES)('runs %s on that image as before', async (_name, arrange) => {
        const world = await arrange([fromBefore(PREPARED), done()]);
        await expect(start(world).result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 1,
        });
        expect(world.commands()).toEqual([PREPARE, 'native-turn-start']);
        expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
      });
    });

    // A run can end while it waits at a gate: its durable execution expired,
    // and the watchdog failed the intent. Start closes that gate when a member
    // starts the intent over, as it does for a resume.
    it('finds the gate of the run that ended closed: its loop writes nothing, and the run that started over asks with a gate of its own', async () => {
      const world = await nativeWorld(store, {
        jobs: [PREPARED, waiting('Approve the plan?')],
      });
      const first = start(world);
      await eventually(() => world.gates.length === 1);
      const [left] = world.gates;
      const parked = await world.row();
      expect(parked).toMatchObject({ status: 'WAITING', pendingHumanTaskId: left });
      await store.updateExecution({
        executionId: world.executionId,
        projectId: 'p1',
        status: 'FAILED',
        fromStatus: 'WAITING',
        startedAt: parked.startedAt,
        completedAt: '2026-12-04T11:00:00.000Z',
        failureReason: 'durable_callback_expired',
        pendingHumanTaskId: null,
        ifOrchestratorRunId: parked.orchestratorRunId,
      });
      expect(await world.gate(left)).toMatchObject({ status: 'pending' });

      await world.startOver({
        jobs: [PREPARED, waiting('Approve the plan?'), done()],
        answers: [freeText('yes')],
      });

      expect(await world.gate(left)).toMatchObject({
        status: 'superseded',
        supersededBy: 'started over by Rhea Resumer',
        answer: null,
      });
      // A loop that still waited at it is told, and ends without a write.
      await expect(first.result).resolves.toEqual(retiredFrom(world));
      expect(world.writes).toEqual([]);
      expect(world.reached).toEqual([]);
      // An answer that comes for it now is refused.
      await expect(world.answer(left, freeText('too late'))).resolves.toBeNull();
      expect(await world.gate(left)).toMatchObject({ status: 'superseded', answer: null });

      await expect(start(world).result).resolves.toEqual({
        ok: true,
        intentId: world.executionId,
        turns: 2,
      });
      const row = await world.row();
      expect(row.orchestratorRunId).not.toBe(parked.orchestratorRunId);
      expect(world.gates).toEqual([`eg-native-gate-0-${row.orchestratorRunId}`]);
      expect(world.gates[0]).not.toBe(left);
      expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'yes' }]);
    });

    // Cancel ends the run on the row, and not the execution of its loop: that
    // one notices at its next mark, or when its turn reports as the session
    // dies. A member can have started the intent over by then.
    describe('the loop of the run that was cancelled, which wakes up after the intent was started over', () => {
      const reports = (result) => (loop) =>
        loop.ctx.callbacks.get('cb-native-turn-0-cb').resolve(JSON.stringify(result));
      const WAKES = [
        ['its next mark is due', (loop) => loop.ctx.timers.get('native-turn-0-timer-0').fire()],
        ['its turn reports a question', reports(waiting('Approve?'))],
        ['its turn reports work left', reports(carryOn())],
        ['its turn reports that the work has begun', reports({ ...carryOn(), begun: true })],
        ['its turn reports something unclear', reports(needsAttention('nothing was asked'))],
        ['its turn reports the end', reports(done())],
        [
          'its turn reports that its CLI was ended',
          reports(failedTurn('cli_error', 'the CLI ended without an exit code')),
        ],
      ];

      describe.each([
        ['before the loop of the start over has claimed the row', false],
        ['while the loop of the start over prepares the workspace', true],
      ])('%s', (_when, claimed) => {
        it.each(WAKES)('writes nothing and reaches no runtime when %s', async (_name, wake) => {
          const world = await nativeWorld(store, { jobs: [PREPARED, accepted] });
          const before = start(world);
          await eventually(() => before.ctx.timers.get('native-turn-0-timer-0'));
          const ended = (await world.row()).orchestratorRunId;
          await world.cancel();
          await world.leaveRecords();
          await world.startOver({ jobs: [accepted, done()] });
          let own;
          const ownClaims = async () => {
            own = start(world);
            await eventually(() => world.commands().length === 1);
          };
          if (claimed) await ownClaims();
          const left = {
            row: await world.row(),
            events: await world.events(),
            broadcasts: world.broadcasts.length,
            stops: world.stops.length,
            writes: world.writes.length,
            reached: [...world.reached],
          };

          wake(before);
          await expect(before.result).resolves.toEqual(retiredFrom(world));

          // Whatever it asked the store for was under the run that the cancel
          // ended, and the store refused it. The mark of the start over is as
          // it was: on the row until the loop of the start over has claimed.
          const asked = world.writes.slice(left.writes);
          expect(asked.map((write) => write.ifOrchestratorRunId)).toEqual(asked.map(() => ended));
          expect(asked.filter((write) => MARK in write)).toEqual([]);
          expect(left.row[MARK]).toBe(claimed ? undefined : true);
          expect(await world.row()).toEqual(left.row);
          expect(await world.events()).toEqual(left.events);
          expect(world.broadcasts).toHaveLength(left.broadcasts);
          expect(world.stops).toHaveLength(left.stops);
          expect(world.reached).toEqual(left.reached);
          expect(world.gates).toEqual([]);
          const { humanTasks } = await store.getExecutionRecords(world.executionId, {
            includeOutputs: false,
            consistentRead: true,
          });
          expect(humanTasks).toEqual([]);

          // The loop of the start over goes on, or begins, and runs to the end.
          if (!claimed) await ownClaims();
          const row = await world.row();
          expect(row.orchestratorRunId).toMatch(/^run-/);
          expect(row.orchestratorRunId).not.toBe(ended);
          own.ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
          await expect(own.result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          expect(world.reached).toEqual(['stop', PREPARE_ANEW, 'native-turn-start']);
          expect(world.invokes.map(({ payload }) => payload.orchestratorRunId)).toEqual([
            row.orchestratorRunId,
            row.orchestratorRunId,
          ]);
          expect(world.turns()).toEqual([{ kind: 'start' }]);
          expect(await world.row()).toMatchObject({
            status: 'SUCCEEDED',
            orchestratorRunId: row.orchestratorRunId,
            durableExecutionName: world.launch,
          });
          expect((await world.newEvents()).map((event) => event.type)).toEqual([
            'v2.native.startedOver',
            'v2.workspace.initializing',
            'v2.workspace.initialized',
            'v2.native.installed',
            'v2.execution.succeeded',
          ]);
        });
      });
    });

    // The hand-off to the orchestrator can fail although the loop was invoked.
    // Start then puts the row back as it was, with its records and without the
    // mark of a start over that it had not held, on the condition that the row
    // still names the launch of that request and that no loop has claimed it
    // (launchIntent and startOverLaunch in the intents Lambda, whose rollback
    // this write is). The rows here hold no files of answers, so the rollback
    // writes nothing of them.
    describe('a start over whose hand-off failed', () => {
      const takeBack = (world, before) =>
        store.updateExecution({
          executionId: world.executionId,
          projectId: 'p1',
          status: before.status,
          fromStatus: 'CREATED',
          startedAt: before.startedAt,
          startedBy: before.startedBy ?? null,
          starterName: before.starterName ?? null,
          starterEmail: before.starterEmail ?? null,
          failureReason: before.failureReason ?? null,
          failure: before.failure ?? null,
          orchestratorRunId: before.orchestratorRunId ?? null,
          durableExecutionName: before.durableExecutionName ?? null,
          durableExecutionArn: before.durableExecutionArn ?? null,
          orchestratorStartedAt: before.orchestratorStartedAt ?? null,
          orchestratorExpiresAt: before.orchestratorExpiresAt ?? null,
          nativeRecords: Object.fromEntries(
            [...NATIVE_RECORDS, MARK].map((record) => [record, before[record] ?? null]),
          ),
          ifDurableExecutionName: world.launch,
          ifOrchestratorUnclaimed: true,
        });

      describe.each(STARTS_OVER)('%s', (_launch, arrange) => {
        it.each([
          [
            'before the loop reads the row',
            'load-meta',
            { ok: false, reason: 'native_execution_not_started' },
          ],
          ['between its read of the row and its claim', 'native-claim', null],
        ])(
          'claims nothing and writes nothing when the launch was taken back %s',
          async (_when, at, answer) => {
            const world = await arrange([PREPARED, done()]);
            const before = world.earlier.at(-1).row;
            expect(before.answerAttachments ?? []).toEqual([]);
            const ctx = directCtx(world);
            const step = ctx.step;
            const seen = {};
            ctx.step = async (name, fn) => {
              if (name === at) {
                seen.left = await takeBack(world, before);
                seen.events = await world.events();
              }
              return step(name, fn);
            };
            await expect(start(world, ctx).result).resolves.toEqual(answer ?? retiredFrom(world));

            // The row is as the member left it: ended, under the launch and
            // the run of the attempt before, with the records of its workspace
            // and without the mark of a start over.
            expect(seen.left).toMatchObject({
              status: before.status,
              durableExecutionName: before.durableExecutionName,
            });
            expect(seen.left.orchestratorRunId ?? null).toBe(before.orchestratorRunId ?? null);
            for (const record of NATIVE_RECORDS) {
              expect(seen.left[record]).toEqual(before[record]);
            }
            expect(seen.left).not.toHaveProperty(MARK);
            expect(ctx.names.at(-1)).toBe(at);
            // The loop that had read the marked row asked for its claim, with
            // the mark, and the store refused all of it.
            expect(world.writes).toStrictEqual(
              at === 'native-claim' ? [claimOf(world, world.launch, STARTING_OVER)] : [],
            );
            expect(await world.row()).toEqual(seen.left);
            expect(await world.events()).toEqual(seen.events);
            expect(world.broadcasts).toEqual([]);
            expect(world.stops).toEqual([]);
            expect(world.reached).toEqual([]);
          },
        );

        it('goes on when the launch is taken back after its claim: the store refuses that, and the records stay off the row', async () => {
          const world = await arrange([accepted, done()]);
          const before = world.earlier.at(-1).row;
          const { ctx, result } = start(world);
          await eventually(() => world.commands().length === 1);
          const claimed = await world.row();

          await expect(takeBack(world, before)).rejects.toMatchObject({
            name: 'ConditionalCheckFailedException',
          });
          expect(await world.row()).toEqual(claimed);
          for (const record of NATIVE_RECORDS) expect(claimed).not.toHaveProperty(record);
          expect(claimed).not.toHaveProperty(MARK);

          ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
          await expect(result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
          expect(world.turns()).toEqual([{ kind: 'start' }]);
          expect(await world.row()).toMatchObject({
            status: 'SUCCEEDED',
            orchestratorRunId: claimed.orchestratorRunId,
            durableExecutionName: world.launch,
          });
        });
      });
    });
  });

  // The job of prepare is registered under two names for one handler
  // (shared/agent-command-registry.js). A launch that follows a run can find a
  // workspace that runs of the coding CLI have written in; where the row then
  // records no checkouts, prepare has to empty that workspace before it
  // clones, and the loop asks for the job under the name that only an image
  // knows that does so. A first start finds a workspace no run has written in,
  // and a workspace whose checkouts are recorded is left as it is: both are
  // asked for under the name every image knows.
  describe('the name the job of prepare is asked under', () => {
    const [[, startOverOfFailed], [, startOverOfCancelled]] = STARTS_OVER;
    const lostAnswer = () => {
      throw new Error('socket hang up');
    };
    // An intent whose first execution ran as scripted and failed, resumed.
    const resumedAfter = (attempt) => async (jobs) => {
      const world = await failedIntent({ jobs: attempt });
      await world.resume({ jobs });
      return world;
    };
    // A start over that no loop claimed, and that a member started again
    // after what came `between`.
    const unclaimedThen = (startOver, between) => async (jobs) => {
      const world = await startOver();
      await between(world);
      await world.resume({ jobs });
      return world;
    };
    // A start over whose loop ran as scripted and failed, resumed.
    const resumedAfterStartOver = (attempt) => async (jobs) => {
      const world = await startOverOfFailed(attempt);
      await expect(start(world).result).resolves.toMatchObject({ ok: false });
      expect(await world.row()).toMatchObject({ status: 'FAILED' });
      await world.resume({ jobs });
      return world;
    };
    const never = async () => {};

    // The name, the launch, and whether its row records the checkouts.
    it.each([
      [PREPARE, 'a first start', (jobs) => nativeWorld(store, { jobs }), false],
      [
        PREPARE,
        'a first start that was never picked up and is started again',
        RELAUNCHES[0][1],
        false,
      ],
      [
        // The row names no run: no loop got as far as a job.
        PREPARE,
        'a resume of an intent whose first claim threw',
        async (jobs) => {
          const world = await nativeWorld(store);
          claimThrows(world, world.launch);
          await expect(start(world).result).resolves.toMatchObject({ ok: false });
          await world.resume({ jobs });
          return world;
        },
        false,
      ],
      [
        PREPARE,
        'a resume of a row that records its checkouts',
        resumedAfter([PREPARED, failedTurn('cli_error')]),
        true,
      ],
      [
        PREPARE,
        'a resume that was never picked up, of a row that records its checkouts',
        RELAUNCHES[1][1],
        true,
      ],
      [
        // Prepare records the checkouts before it installs.
        PREPARE,
        'a resume of a row that records its checkouts and no install',
        resumedAfter([
          async (payload, w) => {
            await store.recordNativeWorkspace({
              executionId: w.executionId,
              repos: PREPARED.repos,
            });
            setImmediate(() =>
              w.deliver(
                payload.callbackId,
                JSON.stringify({ ok: false, reason: 'native_methodology_install_failed' }),
              ),
            );
            return accepted(payload);
          },
        ]),
        true,
      ],
      [
        PREPARE_ANEW,
        'a resume of a row without that record, whose prepare failed',
        resumedAfter([{ ok: false, reason: 'checkout_failed', detail: 'owner/repo' }]),
        false,
      ],
      [
        PREPARE_ANEW,
        'a resume of a row without that record, whose prepare brought no answer',
        resumedAfter([lostAnswer]),
        false,
      ],
      [PREPARE_ANEW, 'a start over of a failed intent', startOverOfFailed, false],
      [PREPARE_ANEW, 'a start over of a cancelled intent', startOverOfCancelled, false],
      [
        PREPARE_ANEW,
        'a start over of a failed intent that no loop claimed, started again',
        unclaimedThen(startOverOfFailed, never),
        false,
      ],
      [
        PREPARE_ANEW,
        'a start over of a cancelled intent that no loop claimed, started again',
        unclaimedThen(startOverOfCancelled, never),
        false,
      ],
      [
        PREPARE_ANEW,
        'a start over of a failed intent that the watchdog failed, resumed',
        unclaimedThen(startOverOfFailed, failedByWatchdog),
        false,
      ],
      [
        PREPARE_ANEW,
        'a start over of a cancelled intent that the watchdog failed, resumed',
        unclaimedThen(startOverOfCancelled, failedByWatchdog),
        false,
      ],
      [
        PREPARE_ANEW,
        'a resume after a start over that failed while it prepared',
        resumedAfterStartOver([{ ok: false, reason: 'checkout_failed', detail: 'owner/repo' }]),
        false,
      ],
      [
        PREPARE,
        'a resume after a start over that had prepared',
        resumedAfterStartOver([PREPARED, failedTurn('cli_error')]),
        true,
      ],
    ])('is %s for %s', async (command, _name, arrange, recorded) => {
      const world = await arrange([PREPARED, done()]);
      expect(Boolean((await world.row()).nativeWorkspace)).toBe(recorded);
      await expect(start(world).result).resolves.toEqual({
        ok: true,
        intentId: world.executionId,
        turns: 1,
      });

      // One job of prepare, under that name, and what it is always handed.
      const row = await world.row();
      expect(world.commands()).toEqual([command, 'native-turn-start']);
      expect(world.invokes[0].payload).toEqual({
        command,
        projectId: 'p1',
        intentId: world.executionId,
        executionId: world.executionId,
        orchestratorRunId: row.orchestratorRunId,
        callbackId: 'cb-native-prepare-cb',
      });
      expect(world.invokes[0].sessionId).toBe(world.sessionId);
    });
  });

  // Files can come with the answer of a member (shared/intent-attachment-keys.js):
  // the row says for which run they are offered and taken, the gate keeps the
  // ones of its answer, and the turn of that answer is told which gate it was.
  describe('files with an answer', () => {
    // A job of the runtime that reads the row before it reports.
    const seeing = (seen, key, result) => async (payload, w) => {
      seen[key] = await w.row();
      setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(result)));
      return accepted(payload);
    };
    // What the loop asked the store to write of the run that takes files, and
    // the one write that says it: the running mark, under the run.
    const supportWrites = (world) =>
      world.writes.filter((write) => 'gateAttachmentsRunId' in write);
    const runningMark = (row, gateAttachmentsRunId) => ({
      executionId: row.executionId,
      projectId: 'p1',
      status: 'RUNNING',
      fromStatus: 'CREATED',
      ifOrchestratorRunId: row.orchestratorRunId,
      startedAt: row.startedAt,
      gateAttachmentsRunId,
    });
    // The runs an intent can have had before it is resumed.
    const RUNS_BEFORE = [
      ['took files', PREPARED_FOR_FILES],
      ['took none', PREPARED],
    ];
    // What a runtime can say of the files beside saying that it places them.
    const NOT_SAID = [
      ['nothing of it', {}],
      ['that it places none', { gateAttachments: false }],
      ['it as a word', { gateAttachments: 'true' }],
      ['it as a number', { gateAttachments: 1 }],
      ['it as nothing', { gateAttachments: null }],
      ['it as an object', { gateAttachments: { gateAttachments: true } }],
    ];

    const SCENE = {
      text: 'Q1. [Product] What should the scene look like?',
      type: 'single',
      options: [
        { label: 'A', description: 'Daytime skyline' },
        { label: 'B', description: 'Night skyline' },
      ],
    };
    const EXTRAS = {
      text: 'Q2. [Product] Which extras does it get?\n\nPick every one that applies.',
      type: 'multi',
      options: [{ label: 'Best score' }, { label: 'Pause' }, { label: 'Start screen' }],
    };
    const NAME = { text: 'Q3. [Developer] What is the game called?', type: 'single', options: [] };
    const asks = (questions) =>
      waiting('I wrote the questions for the requirements.', {
        wait: { kind: 'question', questions, message: 'These decide the design.' },
      });
    // What a gate and the row keep of the files of an answer.
    const kept = (files) =>
      files.map(({ filename, questionIndex, humanTaskId }) => ({
        filename,
        questionIndex,
        humanTaskId,
      }));

    describe('the run that takes them', () => {
      it('records with the running mark that its run takes them, once prepare has said that the runtime places them', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            seeing(seen, 'whilePreparing', PREPARED_FOR_FILES),
            seeing(seen, 'atFirstTurn', done()),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // The run is claimed, and nothing is said yet: no file is offered
        // while the workspace is prepared.
        const runId = seen.whilePreparing.orchestratorRunId;
        expect(runId).toMatch(/^run-/);
        expect(seen.whilePreparing).toMatchObject({ status: 'CREATED' });
        expect(seen.whilePreparing).not.toHaveProperty('gateAttachmentsRunId');
        expect(supportsGateAttachments(seen.whilePreparing)).toBe(false);
        // Running, the row names exactly its run as the one that takes files.
        expect(seen.atFirstTurn).toMatchObject({
          status: 'RUNNING',
          orchestratorRunId: runId,
          gateAttachmentsRunId: runId,
        });
        expect(supportsGateAttachments(seen.atFirstTurn)).toBe(true);
        // One write says both, on the condition that the run is still its own.
        expect(supportWrites(world)).toStrictEqual([runningMark(seen.atFirstTurn, runId)]);
        const row = await world.row();
        expect(row).toMatchObject({ status: 'SUCCEEDED', gateAttachmentsRunId: runId });
        expect(supportsGateAttachments(row)).toBe(true);
      });

      it.each(NOT_SAID)(
        'records that its run takes none when prepare reports %s',
        async (_name, reported) => {
          const seen = {};
          const world = await nativeWorld(store, {
            jobs: [{ ...PREPARED, ...reported }, seeing(seen, 'atFirstTurn', done())],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

          expect(seen.atFirstTurn).toMatchObject({ status: 'RUNNING', gateAttachmentsRunId: null });
          expect(supportsGateAttachments(seen.atFirstTurn)).toBe(false);
          expect(supportWrites(world)).toStrictEqual([runningMark(seen.atFirstTurn, null)]);
          const row = await world.row();
          expect(row.gateAttachmentsRunId).toBeNull();
          expect(supportsGateAttachments(row)).toBe(false);
        },
      );

      it('records nothing on a row that was cancelled while its workspace was prepared', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            async (payload, w) => {
              seen.claimed = await w.row();
              seen.cancelled = await w.cancel();
              setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(PREPARED_FOR_FILES)));
              return accepted(payload);
            },
          ],
        });
        await expect(start(world).result).resolves.toEqual(retiredFrom(world));
        const row = await world.row();
        expect(row).toEqual(seen.cancelled);
        expect(row).not.toHaveProperty('gateAttachmentsRunId');
        expect(supportsGateAttachments(row)).toBe(false);
        // The mark was asked for under the run, and the store refused all of it.
        expect(supportWrites(world)).toStrictEqual([
          runningMark(seen.claimed, seen.claimed.orchestratorRunId),
        ]);
      });

      describe.each(RUNS_BEFORE)('resumed after a run that %s', (_name, before) => {
        it('takes them from its own running mark on, and not before', async () => {
          const world = await failedIntent({ jobs: [before, failedTurn('cli_error')] });
          const failed = await world.row();
          const seen = {};
          await world.resume({
            jobs: [
              seeing(seen, 'whilePreparing', FOUND_FOR_FILES),
              seeing(seen, 'atFirstTurn', done()),
            ],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

          // The run of the resume has claimed the row. What the run before
          // recorded is still there, and says nothing for this one.
          const runId = seen.whilePreparing.orchestratorRunId;
          expect(runId).toMatch(/^run-/);
          expect(runId).not.toBe(failed.orchestratorRunId);
          expect(seen.whilePreparing).toMatchObject({
            status: 'CREATED',
            gateAttachmentsRunId: failed.gateAttachmentsRunId,
          });
          expect(supportsGateAttachments(seen.whilePreparing)).toBe(false);
          // Its own mark names it.
          expect(seen.atFirstTurn).toMatchObject({
            status: 'RUNNING',
            orchestratorRunId: runId,
            gateAttachmentsRunId: runId,
          });
          expect(supportsGateAttachments(seen.atFirstTurn)).toBe(true);
          expect(supportWrites(world)).toStrictEqual([runningMark(seen.atFirstTurn, runId)]);
          expect(supportsGateAttachments(await world.row())).toBe(true);
        });

        it('ends without them when its runtime says nothing', async () => {
          const world = await failedIntent({ jobs: [before, failedTurn('cli_error')] });
          const seen = {};
          await world.resume({ jobs: [FOUND, seeing(seen, 'atFirstTurn', done())] });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

          expect(seen.atFirstTurn).toMatchObject({ status: 'RUNNING', gateAttachmentsRunId: null });
          expect(supportsGateAttachments(seen.atFirstTurn)).toBe(false);
          expect(supportWrites(world)).toStrictEqual([runningMark(seen.atFirstTurn, null)]);
          const row = await world.row();
          expect(row).toMatchObject({ status: 'SUCCEEDED' });
          expect(row.gateAttachmentsRunId).toBeNull();
          expect(supportsGateAttachments(row)).toBe(false);
        });
      });
    });

    describe('an answer that brings them', () => {
      it('names the gate of the answer to the turn, and each file below the words of the member', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, waiting('Which plan should this run?'), done()],
          answers: [
            withFiles(freeText('the small plan'), [
              { filename: 'plan.md', questionIndex: 0 },
              { filename: 'budget 2026.xlsx', questionIndex: 0 },
            ]),
          ],
        });
        await expect(start(world).result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 2,
        });

        const row = await world.row();
        const [gateId] = world.gates;
        expect(gateId).toBe(`eg-native-gate-0-${row.orchestratorRunId}`);
        // The job of the answer: what a turn is always sent, and in the turn
        // the gate beside the reply.
        expect(world.commands()).toEqual([
          'native-prepare-start',
          'native-turn-start',
          'native-turn-start',
        ]);
        expect(world.invokes[2].payload).toEqual({
          command: 'native-turn-start',
          projectId: 'p1',
          intentId: world.executionId,
          executionId: world.executionId,
          orchestratorRunId: row.orchestratorRunId,
          turn: {
            kind: 'answer',
            reply: 'the small plan\nAttached file: plan.md\nAttached file: budget 2026.xlsx',
            gate: gateId,
          },
          callbackId: 'cb-native-turn-1-cb',
        });
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          {
            kind: 'answer',
            reply: 'the small plan\nAttached file: plan.md\nAttached file: budget 2026.xlsx',
            gate: gateId,
          },
        ]);
        // What the runtime finds under that gate: the files the gate keeps
        // are on the row, among the files of the answers.
        const gate = await world.gate(gateId);
        expect(gate).toMatchObject({ status: 'answered', answer: freeText('the small plan') });
        expect(kept(gate.attachments)).toEqual([
          { filename: 'plan.md', questionIndex: 0, humanTaskId: gateId },
          { filename: 'budget 2026.xlsx', questionIndex: 0, humanTaskId: gateId },
        ]);
        expect(row.answerAttachments).toEqual(gate.attachments);
        expect(row.pendingGateAttachments).toEqual([]);
      });

      // The row of a gate holds more than the loop reads: the message of the
      // turn, the draft of an answer, and where each file is stored. The
      // result of a durable step is bounded, so the step holds what is read.
      it('keeps of the answered gate what it reads, in the step that reads it back', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, asks([SCENE, EXTRAS, NAME]), done()],
          answers: [
            withFiles(
              {
                answers: [
                  { selectedOptions: [1] },
                  { selectedOptions: [0] },
                  { selectedOptions: [], freeText: 'Skyline Flap' },
                ],
              },
              [{ filename: 'extras.md', questionIndex: 1 }, { filename: 'brief.md' }],
            ),
          ],
        });
        const run = start(world);
        await expect(run.result).resolves.toMatchObject({ ok: true, turns: 2 });
        const row = await world.gate(world.gates[0]);
        // The row keeps the file with where it is stored, and the message.
        expect(row.attachments[0]).toMatchObject({
          filename: 'extras.md',
          s3Key: expect.any(String),
        });
        expect(row.message).toEqual(expect.any(String));
        expect(run.ctx.results.get('gate-after-native-gate-0')).toStrictEqual({
          status: 'answered',
          humanTaskId: world.gates[0],
          questions: row.questions,
          answer: row.answer,
          attachments: [
            { filename: 'extras.md', questionIndex: 1 },
            { filename: 'brief.md', questionIndex: null },
          ],
        });
      });

      it('keeps no list of files of an answered gate that holds none', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, asks([NAME]), done()],
          answers: [{ answers: [{ selectedOptions: [], freeText: 'Skyline Flap' }] }],
        });
        const run = start(world);
        await expect(run.result).resolves.toMatchObject({ ok: true, turns: 2 });
        const row = await world.gate(world.gates[0]);
        expect(run.ctx.results.get('gate-after-native-gate-0')).toStrictEqual({
          status: 'answered',
          humanTaskId: world.gates[0],
          questions: row.questions,
          answer: row.answer,
        });
      });

      it('names a file below the answer to the question it came for, among several questions', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, asks([SCENE, EXTRAS, NAME]), done()],
          answers: [
            withFiles(
              {
                answers: [
                  { selectedOptions: [1] },
                  { selectedOptions: [0, 2], freeText: 'and a mute key' },
                  { selectedOptions: [], freeText: 'Skyline Flap' },
                ],
              },
              [{ filename: 'extras.md', questionIndex: 1 }],
            ),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.turns()[1]).toStrictEqual({
          kind: 'answer',
          reply: [
            'Q1. [Product] What should the scene look like?\nB — Night skyline',
            'Q2. [Product] Which extras does it get?\nBest score\nStart screen\nand a mute key\nAttached file: extras.md',
            'Q3. [Developer] What is the game called?\nSkyline Flap',
          ].join('\n\n'),
          gate: world.gates[0],
        });
      });

      it('takes a file alone as the answer to one of several questions', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, asks([SCENE, NAME]), done()],
          answers: [
            withFiles({ answers: [{ selectedOptions: [0] }, { selectedOptions: [] }] }, [
              { filename: 'name.txt', questionIndex: 1 },
            ]),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        // One gate: the answer was read at once.
        expect(world.gates).toHaveLength(1);
        expect(world.turns()[1]).toStrictEqual({
          kind: 'answer',
          reply:
            'Q1. [Product] What should the scene look like?\nA — Daytime skyline\n\n' +
            'Q3. [Developer] What is the game called?\nAttached file: name.txt',
          gate: world.gates[0],
        });
      });

      it('takes a file alone as the answer to the one question of a gate', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, waiting('What should the scene look like?'), done()],
          answers: [withFiles(noWords, [{ filename: 'sketch.png', questionIndex: 0 }])],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.gates).toHaveLength(1);
        expect(world.turns()[1]).toStrictEqual({
          kind: 'answer',
          reply: 'Attached file: sketch.png',
          gate: world.gates[0],
        });
      });

      it('says that files are attached where they came for the answer as a whole and nothing else was said', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, waiting('What should the scene look like?'), done()],
          answers: [withFiles(noWords, [{ filename: 'sketch.png' }, { filename: 'notes.md' }])],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.gates).toHaveLength(1);
        expect(kept(await world.gate(world.gates[0]).then((gate) => gate.attachments))).toEqual([
          { filename: 'sketch.png', questionIndex: null, humanTaskId: world.gates[0] },
          { filename: 'notes.md', questionIndex: null, humanTaskId: world.gates[0] },
        ]);
        expect(world.turns()[1]).toStrictEqual({
          kind: 'answer',
          reply: '(see the attached files)',
          gate: world.gates[0],
        });
      });

      it.each([
        [
          'the one question of a gate',
          waiting('What should the scene look like?'),
          freeText('Take the sketch.'),
          'Take the sketch.',
        ],
        [
          'several questions',
          asks([SCENE, NAME]),
          {
            answers: [{ selectedOptions: [1] }, { selectedOptions: [], freeText: 'Skyline Flap' }],
          },
          'Q1. [Product] What should the scene look like?\nB — Night skyline\n\n' +
            'Q3. [Developer] What is the game called?\nSkyline Flap',
        ],
      ])(
        'leaves the words to %s as they are when the files came for the answer as a whole, and names the gate',
        async (_name, asked, answer, reply) => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED_FOR_FILES, asked, done()],
            answers: [withFiles(answer, [{ filename: 'sketch.png' }])],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
          expect(world.turns()[1]).toStrictEqual({ kind: 'answer', reply, gate: world.gates[0] });
        },
      );

      it('names the gate whose answer it read, when the answer before it could not be read', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, asks([SCENE, NAME]), done()],
          answers: [
            // One entry for two questions: the answer route refuses it, a row
            // written another way can still hold it, and its file with it.
            withFiles({ answers: [{ selectedOptions: [0] }] }, [
              { filename: 'first.md', questionIndex: 0 },
            ]),
            withFiles({ answers: [{ selectedOptions: [0] }, { selectedOptions: [] }] }, [
              { filename: 'name.txt', questionIndex: 1 },
            ]),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.gates).toHaveLength(2);
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          {
            kind: 'answer',
            reply:
              'Q1. [Product] What should the scene look like?\nA — Daytime skyline\n\n' +
              'Q3. [Developer] What is the game called?\nAttached file: name.txt',
            gate: world.gates[1],
          },
        ]);
      });

      it('names the gate of the resumed run for an answer with files after a resume', async () => {
        const world = await failedIntent({
          jobs: [PREPARED_FOR_FILES, waiting('Which plan?'), failedTurn('cli_error')],
          answers: [
            withFiles(freeText('the small plan'), [{ filename: 'plan.md', questionIndex: 0 }]),
          ],
        });
        const [left] = world.gates;
        expect(world.turns()[1]).toStrictEqual({
          kind: 'answer',
          reply: 'the small plan\nAttached file: plan.md',
          gate: left,
        });

        await world.resume({
          jobs: [FOUND_FOR_FILES, waiting('Which plan?'), done()],
          answers: [withFiles(noWords, [{ filename: 'plan-2.md', questionIndex: 0 }])],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        const row = await world.row();
        expect(world.gates).toEqual([`eg-native-gate-0-${row.orchestratorRunId}`]);
        expect(world.gates[0]).not.toBe(left);
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          { kind: 'answer', reply: 'Attached file: plan-2.md', gate: world.gates[0] },
        ]);
      });
    });

    // Start takes the files of the answers so far out of the inputs of an
    // intent that is started over; they stay with their answered gates.
    it('names the gate of the run that started over for an answer with files, and none of the attempt before', async () => {
      const world = await failedIntent({
        jobs: [PREPARED_FOR_FILES, waiting('Which plan?'), failedTurn('cli_error')],
        answers: [
          withFiles(freeText('the small plan'), [{ filename: 'plan.md', questionIndex: 0 }]),
        ],
      });
      const [left] = world.gates;
      expect((await world.row()).answerAttachments.map(({ filename }) => filename)).toEqual([
        'plan.md',
      ]);

      const launched = await world.startOver({
        jobs: [PREPARED_FOR_FILES, waiting('Which plan?'), done()],
        answers: [withFiles(noWords, [{ filename: 'plan-2.md', questionIndex: 0 }])],
      });
      expect(launched.answerAttachments).toEqual([]);
      await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });

      const row = await world.row();
      expect(world.gates).toEqual([`eg-native-gate-0-${row.orchestratorRunId}`]);
      expect(world.gates[0]).not.toBe(left);
      expect(world.turns()).toStrictEqual([
        { kind: 'start' },
        { kind: 'answer', reply: 'Attached file: plan-2.md', gate: world.gates[0] },
      ]);
      // The files of the run are those of its own answer, and the file of the
      // attempt before is still the one of its gate.
      expect(supportsGateAttachments(row)).toBe(true);
      expect(row.answerAttachments.map(({ filename }) => filename)).toEqual(['plan-2.md']);
      expect((await world.gate(left)).attachments.map(({ filename }) => filename)).toEqual([
        'plan.md',
      ]);
    });

    describe('an answer that brings none', () => {
      it.each([
        ['takes files', PREPARED_FOR_FILES],
        ['takes none', PREPARED],
      ])(
        'is given to the turn as before, with no gate named, by a run that %s',
        async (_name, prepared) => {
          const world = await nativeWorld(store, {
            jobs: [prepared, waiting('Which plan should this run?'), carryOn(), done()],
            answers: [freeText('the small plan')],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 3 });
          const row = await world.row();
          expect(world.invokes[2].payload).toEqual({
            command: 'native-turn-start',
            projectId: 'p1',
            intentId: world.executionId,
            executionId: world.executionId,
            orchestratorRunId: row.orchestratorRunId,
            turn: { kind: 'answer', reply: 'the small plan' },
            callbackId: 'cb-native-turn-1-cb',
          });
          // No key for a gate, not even an empty one.
          expect(world.turns()).toStrictEqual([
            { kind: 'start' },
            { kind: 'answer', reply: 'the small plan' },
            { kind: 'continue' },
          ]);
          expect(await world.gate(world.gates[0])).not.toHaveProperty('attachments');
        },
      );

      // A row that was written another way: the answer route keeps a list on
      // the gate only when the answer brought a file.
      it.each([
        ['an empty list of files', []],
        ['files that are no list', 'plan.md'],
      ])('names no gate for an answered gate that holds %s', async (_name, attachments) => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, waiting('Which plan should this run?'), done()],
          answers: [freeText('the small plan')],
        });
        const read = world.deps.store.getHumanTask;
        world.deps.store.getHumanTask = async (...args) => {
          const gate = await read(...args);
          return gate?.status === 'answered' ? { ...gate, attachments } : gate;
        };
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          { kind: 'answer', reply: 'the small plan' },
        ]);
      });

      it('names no gate for the answer that follows one with files', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, waiting('Which plan?'), waiting('Which database?'), done()],
          answers: [
            withFiles(freeText('the small plan'), [{ filename: 'plan.md', questionIndex: 0 }]),
            freeText('Postgres'),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 3 });
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          { kind: 'answer', reply: 'the small plan\nAttached file: plan.md', gate: world.gates[0] },
          { kind: 'answer', reply: 'Postgres' },
        ]);
      });
    });

    // Needs-attention, or the limit of turns in a row: one question with
    // Continue beside a reply. Continue is the platform's word, and never part
    // of what a turn is given.
    describe('at the gate where the loop stopped by itself', () => {
      const found = 'no workflow is in work and nothing was asked';
      const FOR_THE_QUESTION = [{ filename: 'trace.log', questionIndex: 0 }];
      const FOR_THE_ANSWER = [{ filename: 'trace.log' }];
      const continueWith = (text) => ({ answers: [{ selectedOptions: [0], freeText: text }] });

      it.each([
        ['a file and no word', noWords, FOR_THE_QUESTION, 'Attached file: trace.log'],
        ['a file beside Continue', chooseContinue, FOR_THE_QUESTION, 'Attached file: trace.log'],
        [
          'a file for the whole answer and no word',
          noWords,
          FOR_THE_ANSWER,
          '(see the attached files)',
        ],
        [
          'a file for the whole answer beside Continue',
          chooseContinue,
          FOR_THE_ANSWER,
          '(see the attached files)',
        ],
        [
          'words and a file',
          freeText('Read the trace.'),
          FOR_THE_QUESTION,
          'Read the trace.\nAttached file: trace.log',
        ],
        [
          'words and a file beside Continue',
          continueWith('Read the trace.'),
          FOR_THE_QUESTION,
          'Read the trace.\nAttached file: trace.log',
        ],
        [
          'words and a file for the whole answer',
          freeText('Read the trace.'),
          FOR_THE_ANSWER,
          'Read the trace.',
        ],
      ])(
        'gives an answer of %s to the next turn, with its gate',
        async (_name, answer, files, reply) => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED_FOR_FILES, needsAttention(found), done()],
            answers: [withFiles(answer, files)],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
          expect(world.gates).toHaveLength(1);
          expect(world.turns()).toStrictEqual([
            { kind: 'start' },
            { kind: 'answer', reply, gate: world.gates[0] },
          ]);
        },
      );

      it('gives files that came without a word at the limit of turns in a row to the next turn, and counts from zero again', async () => {
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED_FOR_FILES,
            ...Array.from({ length: 6 }, () => carryOn()),
            ...Array.from({ length: 5 }, () => carryOn()),
            done(),
          ],
          answers: [withFiles(chooseContinue, FOR_THE_QUESTION)],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 12 });
        // One gate: the five turns after the answer did not reach the limit.
        expect(world.gates).toHaveLength(1);
        expect(world.turns()).toStrictEqual([
          { kind: 'start' },
          ...Array.from({ length: 5 }, () => ({ kind: 'continue' })),
          { kind: 'answer', reply: 'Attached file: trace.log', gate: world.gates[0] },
          ...Array.from({ length: 5 }, () => ({ kind: 'continue' })),
        ]);
      });

      it.each([
        ['Continue alone', chooseContinue, { kind: 'continue' }],
        [
          'words alone',
          freeText('Run the build stage next.'),
          { kind: 'answer', reply: 'Run the build stage next.' },
        ],
        [
          'words beside Continue',
          continueWith('Skip the tests.'),
          { kind: 'answer', reply: 'Skip the tests.' },
        ],
      ])(
        'answers %s without files as before, on a run that takes files',
        async (_name, answer, turn) => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED_FOR_FILES, needsAttention(found), done()],
            answers: [answer],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
          expect(world.turns()).toStrictEqual([{ kind: 'start' }, turn]);
        },
      );
    });

    // Whatever the answer says, the turn that was due is the one that runs.
    describe('at the gate of the switched-off flag', () => {
      const FILES = [{ filename: 'plan.md', questionIndex: 0 }, { filename: 'notes.md' }];

      it.each([
        ['Continue', chooseContinue],
        ['no word', noWords],
        ['words', freeText('Here is the plan.')],
      ])('runs the turn that was due unchanged when files came with %s', async (_name, answer) => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, done()],
          answers: [
            async (gate, w) => {
              w.flag = 'enabled';
              await w.answer(gate.humanTaskId, answer, { files: FILES });
            },
          ],
        });
        world.flag = 'disabled';
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });
        expect(world.gates).toHaveLength(1);
        expect(world.turns()).toStrictEqual([{ kind: 'start' }]);
        // The answer was taken with its files; no turn was told of them.
        expect(kept((await world.gate(world.gates[0])).attachments)).toEqual([
          { filename: 'plan.md', questionIndex: 0, humanTaskId: world.gates[0] },
          { filename: 'notes.md', questionIndex: null, humanTaskId: world.gates[0] },
        ]);
      });

      it.each([
        [
          'an answer with files, under the gate of that answer',
          [{ filename: 'schema.sql', questionIndex: 0 }],
          (gates) => ({
            kind: 'answer',
            reply: 'Postgres\nAttached file: schema.sql',
            gate: gates[0],
          }),
        ],
        [
          'an answer without files, with no gate named',
          [],
          () => ({ kind: 'answer', reply: 'Postgres' }),
        ],
      ])(
        'keeps %s, when the turn it was due for waited behind the flag',
        async (_name, files, due) => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED_FOR_FILES, waiting('Which database?'), done()],
            answers: [
              async (gate, w) => {
                // Switched off between the answer and the turn it starts.
                w.flag = 'disabled';
                await w.answer(gate.humanTaskId, freeText('Postgres'), { files });
              },
              async (gate, w) => {
                w.flag = 'enabled';
                await w.answer(gate.humanTaskId, freeText('use this one instead'), {
                  files: FILES,
                });
              },
            ],
          });
          await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
          expect(world.gates).toHaveLength(2);
          expect(world.turns()).toStrictEqual([{ kind: 'start' }, due(world.gates)]);
        },
      );
    });

    describe('the operations of the loop', () => {
      const answers = [
        withFiles(freeText('the small plan'), [{ filename: 'plan.md', questionIndex: 0 }]),
      ];

      it('are those of a first start as before, in the same order', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED_FOR_FILES, waiting('Which plan should this run?'), done()],
          answers,
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.turns()[1]).toHaveProperty('gate', world.gates[0]);
        expect(ctx.names).toEqual(firstStartOperations(world.gates[0]));
        for (const name of RESUME_OPERATIONS) expect(ctx.names).not.toContain(name);
      });

      it('are those of a resume as before: the ones of a first start, and its own', async () => {
        const world = await failedIntent({
          jobs: [PREPARED_FOR_FILES, failedTurn('cli_error')],
        });
        await world.resume({
          jobs: [FOUND_FOR_FILES, waiting('Which plan should this run?'), done()],
          answers,
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.turns()[1]).toHaveProperty('gate', world.gates[0]);
        expect(ctx.names.filter((name) => RESUME_OPERATIONS.includes(name))).toEqual([
          'native-resumed-event',
          'native-resume-stop',
        ]);
        expect(ctx.names.filter((name) => !RESUME_OPERATIONS.includes(name))).toEqual(
          firstStartOperations(world.gates[0]),
        );
      });
    });
  });

  // A turn can report how far its methodology is: its phases and their stages,
  // each in a state. The loop writes that as the stage rows of the intent and
  // as the plan on its row, in an operation of its own after the turn and
  // before it acts on how the turn ended, and says of a stage in progress what
  // only it knows: it runs while a turn runs, waits for a member while the run
  // waits at a gate, and failed when the turn failed. The rows are for the
  // pages alone: the loop decides nothing from them. It deletes none of them:
  // the plan says which rows are the stages of the intent, and a page is
  // given the rows of the stages that the plan runs and no other.
  describe('the stages a turn reports', () => {
    // The phases of a methodology with their stages, in their order.
    const PHASES = [
      ['design', 'Design', ['survey', 'legacy', 'review', 'shape']],
      ['delivery', 'Delivery', ['build', 'check', 'release']],
    ];
    // What a turn reports of them when a test says nothing else: one stage in
    // progress, and one that the run leaves out.
    const REPORTED = {
      survey: 'done',
      legacy: 'excluded',
      shape: 'running',
      build: 'pending',
      check: 'skipped',
    };
    // The report of a turn. `states` gives a stage another state, `excluded`
    // for one that the run leaves out, and nothing for one the report does not
    // name.
    const tree = (states = {}) => {
      const all = { ...REPORTED, ...states };
      return {
        scope: 'small',
        phases: PHASES.map(([id, name, stages]) => ({
          id,
          name,
          stages: stages
            .filter((stage) => all[stage])
            .map((stage) =>
              all[stage] === 'excluded'
                ? { id: stage, excluded: true }
                : { id: stage, state: all[stage] },
            ),
        })),
      };
    };
    // What `tree()` comes to: its plan, the rows of its stages while a turn
    // runs, and the stage the intent is at.
    const PLAN = {
      scope: 'small',
      phases: [
        {
          id: 'design',
          name: 'Design',
          stages: [{ id: 'survey' }, { id: 'legacy', excluded: true }, { id: 'shape' }],
        },
        { id: 'delivery', name: 'Delivery', stages: [{ id: 'build' }, { id: 'check' }] },
      ],
    };
    const ROWS = { survey: 'SUCCEEDED', shape: 'RUNNING', build: 'PENDING', check: 'SKIPPED' };
    const PLACE = { currentPhase: 'design', currentStage: 'shape' };
    const NOWHERE = { currentPhase: null, currentStage: null };
    // A later report: the stage that ran is done, and the next one runs.
    const LATER = tree({ shape: 'done', build: 'running' });
    const LATER_ROWS = {
      survey: 'SUCCEEDED',
      shape: 'SUCCEEDED',
      build: 'RUNNING',
      check: 'SKIPPED',
    };
    // A report with a stage in each of the five states. The host adds its
    // knowledge to the one that runs, and writes the others as reported.
    const EVERY_STATE = tree({ review: 'waiting' });
    const AS_REPORTED = {
      survey: 'SUCCEEDED',
      review: 'WAITING_FOR_HUMAN',
      build: 'PENDING',
      check: 'SKIPPED',
    };

    const UNREAD = {
      type: 'v2.native.progressUnread',
      summary: 'The progress of the run could not be read, so its stages are not shown',
      actor: 'orchestrator',
    };
    const unreadEvents = async (world) =>
      (await world.events()).filter(({ type }) => type === UNREAD.type);
    const stageEvents = (ctx) => ctx.names.filter((name) => name.endsWith('-stages-event'));

    const statesOf = (rows) => Object.fromEntries(rows.map((row) => [row.stageId, row.state]));
    // The intent as the table holds it: its row, its stage rows, and the
    // state of each stage. And as a page is given it (`shown`): the plan, and
    // of those rows the ones of the stages that the plan runs; `page` is the
    // state of each of them.
    const lookAt = async (world) => {
      const row = await world.row();
      const rows = await world.stageRows();
      const shown = shownNativeProgress(row, rows);
      return { row, rows, stages: statesOf(rows), shown, page: statesOf(shown.stages) };
    };
    // What a page is given of an intent without a plan.
    const NOTHING_SHOWN = { plan: null, stages: [] };
    const rowOfStage = (rows, stageId) => rows.find((row) => row.stageId === stageId);
    // A context that looks at the intent before each of the named operations
    // runs.
    const looking = (world, ...operations) => {
      const ctx = directCtx(world);
      const seen = {};
      const step = ctx.step;
      ctx.step = async (name, fn, options) => {
        if (operations.includes(name)) seen[name] = await lookAt(world);
        return step(name, fn, options);
      };
      return { ctx, seen };
    };
    // A job that looks at the intent when it is dispatched, and then reports.
    const lookingJob = (seen, key, result) => async (payload, w) => {
      seen[key] = await lookAt(w);
      setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(result)));
      return accepted(payload);
    };
    // A member who looks at the intent while it waits at a gate, and answers.
    const lookingAnswer = (seen, key, answer) => async (gate, w) => {
      seen[key] = await lookAt(w);
      await w.answer(gate.humanTaskId, answer);
    };
    // Every write of stages the loop asks the store for, with the operation
    // it is in.
    const stageWritesByOperation = (world, ctx) => {
      const asked = [];
      const write = world.deps.store.writeNativeStages;
      world.deps.store.writeNativeStages = async (input) => {
        asked.push({ operation: ctx.names.at(-1), input });
        return write(input);
      };
      return asked;
    };
    // Every read of the row of the intent that the loop makes while it brings
    // the stages up to date, with the operation it is in and how it reads.
    const rowReadsForStages = (world, ctx) => {
      const asked = [];
      const read = world.deps.store.getExecution;
      world.deps.store.getExecution = async (id, options) => {
        const operation = ctx.names.at(-1);
        if (/^native-(turn-\d+-stages|begin-\d+)$/.test(operation)) {
          asked.push([operation, options]);
        }
        return read(id, options);
      };
      return asked;
    };
    const statesIn = (write) => write.stages.map(({ stageId, state }) => [stageId, state]);
    const idOf = (world, stageId) => nativeStageInstanceId(world.executionId, stageId);
    const byStage = (a, b) => a.stageId.localeCompare(b.stageId);
    const live = (world) =>
      world.broadcasts.map((payload) =>
        [payload.action, payload.state ?? payload.status ?? payload.noteType]
          .filter(Boolean)
          .join(' '),
      );

    // What an intent came to, apart from its stages: how its loop ended, the
    // turns it started, its operations, its timeline, its gates and its row.
    // The run is taken out of the names of the operations of a gate.
    const told = async (world, { ctx, result }) => {
      const outcome = { ...(await result), intentId: null };
      const row = await world.row();
      return {
        outcome,
        turns: world.turns(),
        operations: ctx.names
          .filter((name) => !name.endsWith('-stages-event'))
          .map((name) => name.replace(row.orchestratorRunId, 'run')),
        events: (await world.events()).filter(({ type }) => type !== UNREAD.type),
        gates: await Promise.all(
          world.gates.map(async (id) => {
            const { status, prompt, questions, message = null, answer } = await world.gate(id);
            return { status, prompt, questions, message, answer };
          }),
        ),
        row: {
          status: row.status,
          failure: row.failure ?? null,
          failureReason: row.failureReason ?? null,
          pendingHumanTaskId: row.pendingHumanTaskId ?? null,
        },
        stops: world.stops.length,
      };
    };

    describe('after a turn', () => {
      it('writes a row for each stage that the run does not leave out, without a time of a start, and the plan and the place on the row of the intent', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(carryOn(), tree()), lookingJob(seen, 'next', done())],
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 2 });

        const runId = seen.next.row.orchestratorRunId;
        expect(runId).toMatch(/^run-/);
        const rowOf = (stageId, phase, state) =>
          expect.objectContaining({
            stageInstanceId: idOf(world, stageId),
            stageId,
            phase,
            state,
            startedAt: null,
          });
        // No row for the stage that the run leaves out.
        expect(seen.next.rows.toSorted(byStage)).toEqual([
          rowOf('build', 'delivery', 'PENDING'),
          rowOf('check', 'delivery', 'SKIPPED'),
          rowOf('shape', 'design', 'RUNNING'),
          rowOf('survey', 'design', 'SUCCEEDED'),
        ]);
        // The plan is the tree without its states, with the stage left out in
        // it; the place is the stage that runs.
        expect(seen.next.row.nativePlan).toEqual(PLAN);
        expect(seen.next.row).toMatchObject({ status: 'RUNNING', ...PLACE });
        // Written in the operation of the stages of that turn.
        expect(ctx.results.get('native-turn-0-stages')).toEqual({ written: true });
        expect(ctx.names.indexOf('native-turn-0-stages')).toBe(
          ctx.names.indexOf('native-turn-0-wait-0') + 1,
        );
      });

      it.each([
        [
          'the first stage that waits for a member, also behind one that runs',
          reporting(carryOn(), tree({ build: 'waiting' })),
          { currentPhase: 'delivery', currentStage: 'build' },
        ],
        [
          'the first stage that runs, where none waits',
          reporting(carryOn(), tree({ build: 'running' })),
          PLACE,
        ],
        [
          'the stage that failed with the turn, where none waits or runs',
          reporting(failedTurn('cli_error'), tree()),
          PLACE,
        ],
        [
          'no stage, where none is in progress',
          reporting(carryOn(), tree({ shape: 'done' })),
          NOWHERE,
        ],
      ])('names %s as the stage the intent is at', async (_name, reported, place) => {
        const world = await nativeWorld(store, { jobs: [PREPARED, reported, done()] });
        await start(world).result;
        expect(await world.row()).toMatchObject(place);
      });

      // The state of the stage in progress follows how the turn ended. The
      // others are written as they were reported, at every end.
      it('shows the stage in progress as running when the next turn follows without a member', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(carryOn(), EVERY_STATE), done()],
        });
        const { ctx, seen } = looking(world, 'native-begin-1');
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(seen['native-begin-1'].stages).toEqual({ ...AS_REPORTED, shape: 'RUNNING' });
      });

      it('shows it as waiting for a member before the gate of a turn that asked opens', async () => {
        const answered = {};
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(waiting('Approve the shape?'), EVERY_STATE), done()],
          answers: [lookingAnswer(answered, 'atGate', freeText('yes'))],
        });
        const { ctx, seen } = looking(world, 'gate-open-native-gate-0');
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });

        const before = seen['gate-open-native-gate-0'];
        expect(before.row).toMatchObject({ status: 'RUNNING' });
        expect(before.stages).toEqual({ ...AS_REPORTED, shape: 'WAITING_FOR_HUMAN' });
        // And while the run waits there.
        expect(answered.atGate.row).toMatchObject({
          status: 'WAITING',
          pendingHumanTaskId: world.gates[0],
        });
        expect(answered.atGate.stages).toEqual(before.stages);
      });

      it.each([
        ['could not be read', reporting(needsAttention('nothing was asked'), EVERY_STATE)],
        [
          'ended in a way the loop does not know',
          reporting({ ok: true, result: 'paused', message: 'Paused.' }, EVERY_STATE),
        ],
      ])(
        'shows it as waiting for a member before the gate of a turn that %s opens',
        async (_name, reported) => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED, reported, done()],
            answers: [chooseContinue],
          });
          const { ctx, seen } = looking(world, 'gate-open-native-gate-0');
          await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });
          expect(seen['gate-open-native-gate-0'].stages).toEqual({
            ...AS_REPORTED,
            shape: 'WAITING_FOR_HUMAN',
          });
          expect((await world.events()).map(({ type }) => type)).toContain('v2.native.attention');
        },
      );

      it('shows it as running for the turns that go on, and as waiting for a member at the turn where the loop asks before it goes on', async () => {
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            ...Array.from({ length: NATIVE_CONTINUE_LIMIT + 1 }, () =>
              reporting(carryOn('Still building.'), EVERY_STATE),
            ),
            done(),
          ],
          answers: [chooseContinue],
        });
        // After each of the five turns that went on, and after the sixth.
        const checks = Array.from(
          { length: NATIVE_CONTINUE_LIMIT },
          (_unused, index) => `native-begin-${index + 1}`,
        );
        const { ctx, seen } = looking(world, ...checks, 'gate-open-native-gate-0');
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 7 });

        for (const check of checks) {
          expect(seen[check].stages, check).toEqual({ ...AS_REPORTED, shape: 'RUNNING' });
        }
        expect(seen['gate-open-native-gate-0'].stages).toEqual({
          ...AS_REPORTED,
          shape: 'WAITING_FOR_HUMAN',
        });
        expect(world.gates).toHaveLength(1);
      });

      it('shows it as failed before the failure of the turn is written on the intent', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(failedTurn('cli_nonzero_exit', 'exit code 1'), EVERY_STATE)],
        });
        const { ctx, seen } = looking(world, 'native-fail');
        await expect(start(world, ctx).result).resolves.toEqual({
          ok: false,
          reason: 'cli_nonzero_exit',
          detail: 'exit code 1',
        });
        expect(seen['native-fail'].row).toMatchObject({ status: 'RUNNING' });
        expect(seen['native-fail'].stages).toEqual({ ...AS_REPORTED, shape: 'FAILED' });
        expect(await world.stageStates()).toEqual(seen['native-fail'].stages);
        expect(await world.row()).toMatchObject({
          status: 'FAILED',
          failure: { code: 'cli_nonzero_exit', message: 'exit code 1' },
        });
      });

      it('shows it as the turn reported it when the turn ended the work, before the end is written on the intent', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(carryOn(), tree()), reporting(done(), EVERY_STATE)],
        });
        const { ctx, seen } = looking(world, 'native-finish');
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });
        // The rows of the last report, and not those of the one before it.
        expect(seen['native-finish'].row).toMatchObject({ status: 'RUNNING' });
        expect(seen['native-finish'].stages).toEqual({ ...AS_REPORTED, shape: 'RUNNING' });
        expect(await world.stageStates()).toEqual(seen['native-finish'].stages);
        expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
      });

      it('tells an open page that the stages changed once they are written, before it says what follows the turn, and nothing for a turn that changed none', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(waiting('Approve the shape?'), tree()), carryOn(), done()],
          answers: [freeText('yes')],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 3 });
        // One hint, for the turn that reported: before the question is
        // announced. The two turns after it reported nothing and changed no
        // row, and the check before a turn says that the run goes on.
        expect(live(world)).toEqual([
          'agent.workspace INITIALIZING',
          'agent.execution RUNNING',
          'agent.workspace INITIALIZED',
          'agent.note v2.native.installed',
          'agent.execution RUNNING',
          'agent.stage',
          'agent.question',
          'agent.execution WAITING',
          'agent.execution RUNNING',
          'agent.execution RUNNING',
          'agent.execution SUCCEEDED',
        ]);
        expect(world.broadcasts.find(({ action }) => action === 'agent.stage')).toEqual({
          intentId: world.executionId,
          projectId: 'p1',
          action: 'agent.stage',
        });
      });
    });

    describe('a second report', () => {
      it('writes what differs and nothing else: a changed stage and a new one. The row of a stage that the report leaves out or no longer names stays as it was, and a page is not given it', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(carryOn(), tree({ release: 'pending' })),
            lookingJob(
              seen,
              'first',
              reporting(
                carryOn(),
                // `review` is new, `shape` and `build` have moved on, `check`
                // is left out now, and `release` is not named any more.
                tree({ review: 'pending', shape: 'done', build: 'running', check: 'excluded' }),
              ),
            ),
            done(),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 3 });

        expect(seen.first.stages).toEqual({ ...ROWS, release: 'PENDING' });
        // While the plan ran them, a page was given all five.
        expect(seen.first.page).toEqual(seen.first.stages);
        // One write per report: no turn and no check before one wrote more.
        const [, second, ...more] = world.stageWrites;
        expect(more).toEqual([]);
        // The write of the second report holds the rows that differ, and none
        // for the two stages that left the plan.
        expect(statesIn(second)).toEqual([
          ['review', 'PENDING'],
          ['shape', 'SUCCEEDED'],
          ['build', 'RUNNING'],
        ]);
        // The loop asks the store to delete nothing, in neither write.
        for (const write of world.stageWrites) expect(write).not.toHaveProperty('removed');

        // The table still holds the rows of those two, each as it was before
        // the report, to the time of its write.
        const { row, rows, stages, shown, page } = await lookAt(world);
        expect(stages).toEqual({
          survey: 'SUCCEEDED',
          review: 'PENDING',
          shape: 'SUCCEEDED',
          build: 'RUNNING',
          check: 'SKIPPED',
          release: 'PENDING',
        });
        for (const left of ['check', 'release']) {
          expect(rowOfStage(rows, left), left).toEqual(rowOfStage(seen.first.rows, left));
        }
        // A page is given the rows of the stages that the plan runs now, and
        // neither of the two.
        expect(page).toEqual({
          survey: 'SUCCEEDED',
          review: 'PENDING',
          shape: 'SUCCEEDED',
          build: 'RUNNING',
        });
        expect(shown.stages).toEqual(rows.filter(({ stageId }) => stageId in page));
        // The stage that did not change kept its row as it was written first.
        expect(rowOfStage(rows, 'survey')).toEqual(rowOfStage(seen.first.rows, 'survey'));
        // The stage that is left out now stays in the plan as left out, and
        // the one that is not named any more is not in it.
        expect(row.nativePlan).toEqual({
          scope: 'small',
          phases: [
            {
              id: 'design',
              name: 'Design',
              stages: [
                { id: 'survey' },
                { id: 'legacy', excluded: true },
                { id: 'review' },
                { id: 'shape' },
              ],
            },
            {
              id: 'delivery',
              name: 'Delivery',
              stages: [{ id: 'build' }, { id: 'check', excluded: true }],
            },
          ],
        });
        expect(row).toMatchObject({ currentPhase: 'delivery', currentStage: 'build' });
      });

      it('writes no row for a report that says what the last one said', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(carryOn(), tree()),
            lookingJob(seen, 'first', reporting(carryOn(), tree())),
            done(),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 3 });

        const [, second, ...more] = world.stageWrites;
        expect(more).toEqual([]);
        expect(second.stages).toEqual([]);
        expect(second).not.toHaveProperty('removed');
        // Every row is as the first report wrote it, to the time of its write.
        expect(await world.stageRows()).toEqual(seen.first.rows);
        expect((await world.row()).nativePlan).toEqual(PLAN);
        expect(await world.row()).toMatchObject(PLACE);
      });
    });

    describe('before a turn', () => {
      it('shows the stage that waited as running again when the turn of the answer is dispatched, and leaves the place', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(waiting('Approve the shape?'), tree()),
            lookingJob(seen, 'atTurn', done()),
          ],
          answers: [lookingAnswer(seen, 'atGate', freeText('yes'))],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });

        expect(seen.atGate.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
        expect(seen.atGate.row).toMatchObject({ status: 'WAITING', ...PLACE });
        expect(seen.atTurn.stages).toEqual(ROWS);
        expect(seen.atTurn.row).toMatchObject({ status: 'RUNNING', ...PLACE });
        expect(seen.atTurn.row.nativePlan).toEqual(PLAN);
        expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'yes' }]);
      });

      it('leaves the row of a stage that the plan no longer runs as it is, whatever the turns after it do', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(waiting('Approve the shape?'), tree()),
            // The run leaves out the stage that was in progress, and goes on
            // with the next one.
            reporting(waiting('And the build?'), tree({ shape: 'excluded', build: 'running' })),
            // A turn that reports nothing, and waits again.
            lookingJob(seen, 'atThird', waiting('Anything else?')),
            lookingJob(seen, 'atFourth', done()),
          ],
          answers: [
            freeText('yes'),
            lookingAnswer(seen, 'atSecondGate', freeText('yes')),
            lookingAnswer(seen, 'atThirdGate', freeText('no')),
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 4 });

        // The row of the stage that left the plan stays as the turn that began
        // after the first answer wrote it, to the time of that write.
        const left = rowOfStage(seen.atSecondGate.rows, 'shape');
        expect(left.state).toBe('RUNNING');
        expect(seen.atSecondGate.page).toEqual({
          survey: 'SUCCEEDED',
          build: 'WAITING_FOR_HUMAN',
          check: 'SKIPPED',
        });
        // A turn begins, a turn ends without a report and waits, a turn begins
        // again: the stage of the plan follows each, and that row follows none.
        expect(seen.atThird.page.build).toBe('RUNNING');
        expect(seen.atThirdGate.page.build).toBe('WAITING_FOR_HUMAN');
        expect(seen.atFourth.page.build).toBe('RUNNING');
        for (const when of ['atThird', 'atThirdGate', 'atFourth']) {
          expect(rowOfStage(seen[when].rows, 'shape'), when).toEqual(left);
          expect(seen[when].page, when).not.toHaveProperty('shape');
        }
        // No write after the report that left it out holds a row for it.
        const after = world.stageWrites.slice(2);
        expect(after.length).toBeGreaterThan(0);
        expect(after.flatMap((write) => write.stages).map((row) => row.stageId)).not.toContain(
          'shape',
        );
      });

      it('shows the stage that failed as failed while a resume prepares the workspace, and as running again when its first turn is dispatched', async () => {
        const world = await failedIntent({
          jobs: [PREPARED, reporting(carryOn(), tree()), failedTurn('cli_error')],
        });
        const failed = await lookAt(world);
        expect(failed.stages).toEqual({ ...ROWS, shape: 'FAILED' });

        const seen = {};
        await world.resume({
          jobs: [lookingJob(seen, 'atPrepare', FOUND), lookingJob(seen, 'atTurn', done())],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // A resume keeps the plan, the place and the rows of the run that
        // failed.
        const runId = seen.atPrepare.row.orchestratorRunId;
        expect(runId).not.toBe(failed.row.orchestratorRunId);
        expect(seen.atPrepare.rows).toEqual(failed.rows);
        expect(seen.atPrepare.row.nativePlan).toEqual(PLAN);
        expect(seen.atPrepare.row).toMatchObject({ status: 'CREATED', ...PLACE });
        // The check before its first turn: the stage is worked on again.
        expect(seen.atTurn.stages).toEqual(ROWS);
        expect(seen.atTurn.row.nativePlan).toEqual(PLAN);
        expect(seen.atTurn.row).toMatchObject({ status: 'RUNNING', ...PLACE });
        // That one row was written, under the run of the resume.
        expect(world.stageWrites).toHaveLength(1);
        expect(world.stageWrites[0].ifOrchestratorRunId).toBe(runId);
        expect(statesIn(world.stageWrites[0])).toEqual([['shape', 'RUNNING']]);
      });

      it('shows the stage that failed as waiting for a member when a resume meets a switched-off execution, and as running again when its first turn is dispatched', async () => {
        const world = await failedIntent({
          jobs: [PREPARED, reporting(carryOn(), tree()), failedTurn('cli_error')],
        });
        expect((await lookAt(world)).stages).toEqual({ ...ROWS, shape: 'FAILED' });

        const seen = {};
        await world.resume({
          jobs: [
            // Switched off while the resume prepares the workspace.
            async (payload, w) => {
              w.flag = 'disabled';
              setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(FOUND)));
              return accepted(payload);
            },
            lookingJob(seen, 'atTurn', done()),
          ],
          answers: [
            async (gate, w) => {
              seen.whileOff = await lookAt(w);
              w.flag = 'enabled';
              await w.answer(gate.humanTaskId, chooseContinue);
            },
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 1 });

        // No turn of the resume began: the run waits at the gate that says
        // so, and the stage that failed with the run before waits with it.
        const [gateId] = world.gates.slice(-1);
        expect(questionsOf(await world.gate(gateId))[0]).toMatchObject({
          text: expect.stringMatching(/^Native execution is switched off for this platform/),
        });
        expect(seen.whileOff.row).toMatchObject({
          status: 'WAITING',
          pendingHumanTaskId: gateId,
          ...PLACE,
        });
        expect(seen.whileOff.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
        expect(seen.whileOff.page).toEqual(seen.whileOff.stages);
        // Switched on and Continue: the first turn of the resume runs, and
        // the stage with it.
        expect(seen.atTurn.stages).toEqual(ROWS);
        expect(seen.atTurn.row).toMatchObject({ status: 'RUNNING', ...PLACE });
        expect(world.stageWrites.map(statesIn)).toEqual([
          [['shape', 'WAITING_FOR_HUMAN']],
          [['shape', 'RUNNING']],
        ]);
      });

      it('changes no row while native execution is switched off after a turn that asked, whose stage waits already, and opens its gate as before', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(waiting('Approve the shape?'), tree()),
            lookingJob(seen, 'atTurn', done()),
          ],
          answers: [
            async (gate, w) => {
              seen.atQuestion = await lookAt(w);
              // Switched off between the answer and the turn it starts.
              w.flag = 'disabled';
              await w.answer(gate.humanTaskId, freeText('yes'));
            },
            async (gate, w) => {
              seen.whileOff = await lookAt(w);
              seen.writesWhileOff = w.stageWrites.length;
              w.flag = 'enabled';
              await w.answer(gate.humanTaskId, chooseContinue);
            },
          ],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });

        // No turn is about to run: the stage still waits, and nothing was
        // asked of the store beyond the write of the report.
        expect(seen.whileOff.rows).toEqual(seen.atQuestion.rows);
        expect(seen.whileOff.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
        expect(seen.writesWhileOff).toBe(1);
        expect(world.gates).toHaveLength(2);
        expect(questionsOf(await world.gate(world.gates[1]))[0]).toMatchObject({
          text:
            'Native execution is switched off for this platform, so the agent was not started again.\n\n' +
            'Choose Continue once an administrator has switched it on.\n\n' +
            'A reply or a file that is sent here is not passed on to the agent.',
          options: [expect.objectContaining({ label: 'Continue' })],
        });
        // Switched on, the turn that was due runs, and the stage with it.
        expect(seen.atTurn.stages).toEqual(ROWS);
        expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'yes' }]);
      });

      it('shows the stage that ran as waiting for a member at the gate of a switched-off execution when the turn before went on, and as running again when the turn that was due is dispatched', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            // Switched off while the first turn runs. The turn then ends with
            // work left and no question, and reports a stage in progress.
            async (payload, w) => {
              w.flag = 'disabled';
              const result = reporting(carryOn(), tree());
              setImmediate(() => w.deliver(payload.callbackId, JSON.stringify(result)));
              return accepted(payload);
            },
            lookingJob(seen, 'atTurn', done()),
          ],
          answers: [
            async (gate, w) => {
              seen.whileOff = await lookAt(w);
              w.flag = 'enabled';
              await w.answer(gate.humanTaskId, chooseContinue);
            },
          ],
        });
        const { ctx, seen: before } = looking(world, 'native-begin-1');
        const asked = stageWritesByOperation(world, ctx);
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });

        // The turn went on, so its stage ran until the check before the next
        // turn found native execution switched off.
        expect(before['native-begin-1'].stages).toEqual(ROWS);
        // No turn starts: the run waits at the gate that says so, and the
        // stage it had in progress waits with it, for a page as in the table.
        const [gateId] = world.gates;
        expect(world.gates).toHaveLength(1);
        expect(questionsOf(await world.gate(gateId))[0]).toMatchObject({
          text: expect.stringMatching(/^Native execution is switched off for this platform/),
          options: [expect.objectContaining({ label: 'Continue' })],
        });
        expect(seen.whileOff.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
        expect(seen.whileOff.page).toEqual(seen.whileOff.stages);
        // The place still names the stage, and the plan is the one reported.
        expect(seen.whileOff.row).toMatchObject({
          status: 'WAITING',
          pendingHumanTaskId: gateId,
          ...PLACE,
        });
        expect(seen.whileOff.row.nativePlan).toEqual(PLAN);
        // Switched on and Continue: the turn that was due runs, and the stage
        // with it.
        expect(seen.atTurn.stages).toEqual(ROWS);
        expect(seen.atTurn.page).toEqual(ROWS);
        expect(seen.atTurn.row).toMatchObject({ status: 'RUNNING', ...PLACE });
        expect(seen.atTurn.row.nativePlan).toEqual(PLAN);
        expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'continue' }]);

        // The one row was written in the check before a turn, each time: the
        // check that found the flag off, and the one that found it on again.
        expect(asked.map(({ operation, input }) => [operation, statesIn(input)])).toEqual([
          ['native-turn-0-stages', Object.entries(ROWS)],
          ['native-begin-1', [['shape', 'WAITING_FOR_HUMAN']]],
          ['native-begin-2', [['shape', 'RUNNING']]],
        ]);
        // No operation was added for it: after the stages of the turn come
        // the check, the gate, the check again and the turn that was due.
        expect(ctx.names.slice(ctx.names.indexOf('native-turn-0-stages') + 1)).toEqual([
          'native-begin-1',
          'gate-pre-native-gate-0',
          'gate-open-native-gate-0',
          `await-${gateId}`,
          `bind-callback-${gateId}`,
          'gate-after-native-gate-0',
          'gate-unpark-native-gate-0',
          'native-begin-2',
          'native-turn-1-cb',
          'native-turn-1-dispatch',
          'native-turn-1-timer-0',
          'native-turn-1-wait-0',
          'native-turn-1-stages',
          'native-finish',
          'native-finish-event',
        ]);
      });

      it('asks the store for no write of stages on a first start, whose intent has no rows', async () => {
        const world = await nativeWorld(store, { jobs: [PREPARED, carryOn(), done()] });
        const { ctx, result } = start(world);
        await expect(result).resolves.toMatchObject({ ok: true, turns: 2 });
        expect(world.stageWrites).toEqual([]);
        expect(await world.stageRows()).toEqual([]);
        expect(await world.row()).not.toHaveProperty('nativePlan');
        expect(ctx.results.get('native-turn-0-stages')).toEqual({ written: false });
        expect(live(world)).not.toContain('agent.stage');
      });
    });

    // A runtime from before turns reported any says nothing of the progress,
    // and so does a turn that left no workflow of the intent.
    describe('a turn that reports none', () => {
      it('leaves the plan, the place and the rows of the last report, and says of the stage in progress what the host knows', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(carryOn(), tree()),
            waiting('Which database?'),
            lookingJob(seen, 'atTurn', failedTurn('cli_error', 'exit code 1')),
          ],
          answers: [lookingAnswer(seen, 'atGate', freeText('Postgres'))],
        });
        const ctx = directCtx(world);
        const asked = stageWritesByOperation(world, ctx);
        const reads = rowReadsForStages(world, ctx);
        await expect(start(world, ctx).result).resolves.toEqual({
          ok: false,
          reason: 'cli_error',
          detail: 'exit code 1',
        });

        // The run waits at the gate of a turn that reported nothing; the turn
        // of the answer runs; and that turn failed.
        expect(seen.atGate.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
        expect(seen.atTurn.stages).toEqual(ROWS);
        const failed = await lookAt(world);
        expect(failed.stages).toEqual({ ...ROWS, shape: 'FAILED' });
        for (const { row } of [seen.atGate, seen.atTurn, failed]) {
          expect(row.nativePlan).toEqual(PLAN);
          expect(row).toMatchObject(PLACE);
        }
        // Each of those writes held the one row, and nothing of the plan or
        // of the place.
        expect(asked.map(({ operation, input }) => [operation, statesIn(input)])).toEqual([
          ['native-turn-0-stages', Object.entries(ROWS)],
          ['native-turn-1-stages', [['shape', 'WAITING_FOR_HUMAN']]],
          ['native-begin-2', [['shape', 'RUNNING']]],
          ['native-turn-2-stages', [['shape', 'FAILED']]],
        ]);
        for (const { input } of asked.slice(1)) {
          expect(Object.keys(input).toSorted()).toEqual([
            'executionId',
            'ifOrchestratorRunId',
            'stages',
          ]);
        }
        // Without a report the plan on the row says which rows the write is
        // for, so the loop reads the row as it is and not as a replica may
        // still hold it: once in the check before each turn and once after
        // each turn that reported nothing. The write of a report reads none.
        expect(reads).toEqual([
          ['native-begin-0', { consistentRead: true }],
          ['native-begin-1', { consistentRead: true }],
          ['native-turn-1-stages', { consistentRead: true }],
          ['native-begin-2', { consistentRead: true }],
          ['native-turn-2-stages', { consistentRead: true }],
        ]);
        // Nothing is said of it on the timeline.
        expect(await unreadEvents(world)).toEqual([]);
        expect(stageEvents(ctx)).toEqual([]);
      });

      it('leaves an intent without rows and without a plan when its first turn asks before any workflow is there', async () => {
        const seen = {};
        const world = await nativeWorld(store, {
          jobs: [PREPARED, waiting('Which plan should this run?'), done()],
          answers: [lookingAnswer(seen, 'atGate', freeText('the small plan'))],
        });
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });
        for (const { row, rows } of [seen.atGate, await lookAt(world)]) {
          expect(rows).toEqual([]);
          expect(row).not.toHaveProperty('nativePlan');
          expect(row).toMatchObject(NOWHERE);
        }
        expect(world.stageWrites).toEqual([]);
        expect(await unreadEvents(world)).toEqual([]);
      });
    });

    // `progress: null` is a state the runtime found and could not tell the
    // stages of. The pages then show the intent without its stages, and not
    // the stages of an earlier turn as if they were the newest: the plan goes
    // off the row, and without a plan a page is given no stage. The rows stay
    // in the table as they were.
    describe('a turn whose progress cannot be shown', () => {
      // What was looked at: no plan and no place on the row, the rows in the
      // table that `held` names, each as it was, and none of them for a page.
      const nothingShownIn = ({ row, rows, shown }, held, when = '') => {
        expect(row, when).not.toHaveProperty('nativePlan');
        expect(row, when).toMatchObject(NOWHERE);
        expect(rows, when).toEqual(held);
        expect(shown, when).toEqual(NOTHING_SHOWN);
      };

      it('takes the plan and the place away, leaves the rows in the table and gives a page none of them, and says so on the timeline once, until a turn can be shown again', async () => {
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(carryOn(), tree()),
            reporting(carryOn(), null),
            reporting(carryOn(), null),
            reporting(carryOn(), LATER),
            reporting(carryOn(), null),
            done(),
          ],
        });
        const { ctx, seen } = looking(
          world,
          'native-begin-1',
          'native-begin-2',
          'native-begin-3',
          'native-begin-4',
          'native-begin-5',
        );
        await expect(start(world, ctx).result).resolves.toEqual({
          ok: true,
          intentId: world.executionId,
          turns: 6,
        });

        // After the first turn: its report, in the table and for a page.
        const first = seen['native-begin-1'];
        expect(first.stages).toEqual(ROWS);
        expect(first.row.nativePlan).toEqual(PLAN);
        expect(first.shown.stages).toEqual(first.rows);
        // After the two that could not be shown: no plan and no place, the
        // rows of the first report still in the table, and none for a page.
        for (const check of ['native-begin-2', 'native-begin-3']) {
          nothingShownIn(seen[check], first.rows, check);
        }
        // After one that can be shown again: the rows of its report, which a
        // page is given again.
        const again = seen['native-begin-4'];
        expect(again.stages).toEqual(LATER_ROWS);
        expect(again.row.nativePlan).toEqual(PLAN);
        expect(again.row).toMatchObject({ currentPhase: 'delivery', currentStage: 'build' });
        expect(again.shown.plan).not.toBeNull();
        expect(again.shown.stages).toEqual(again.rows);
        expect(again.page).toEqual(LATER_ROWS);
        // And after another that cannot, to the end: as after the first two,
        // with the rows of the report before it.
        nothingShownIn(seen['native-begin-5'], again.rows, 'native-begin-5');
        nothingShownIn(await lookAt(world), again.rows, 'at the end');
        // What the loop asked of the store for a report that cannot be shown:
        // the plan off the row, and no row written or deleted.
        const unshown = world.stageWrites.filter((write) => write.nativePlan === null);
        expect(unshown.length).toBeGreaterThan(0);
        for (const write of unshown) {
          expect(write.stages).toEqual([]);
          expect(write).not.toHaveProperty('removed');
        }

        // Said once for the two turns in a row, and again for the later one:
        // each in an operation of its own after the stages of its turn, with
        // a hint for an open page.
        expect(await unreadEvents(world)).toEqual([UNREAD, UNREAD]);
        expect(stageEvents(ctx)).toEqual([
          'native-turn-1-stages-event',
          'native-turn-4-stages-event',
        ]);
        for (const turn of [1, 4]) {
          expect(ctx.names.indexOf(`native-turn-${turn}-stages-event`)).toBe(
            ctx.names.indexOf(`native-turn-${turn}-stages`) + 1,
          );
        }
        expect(world.broadcasts.filter(({ noteType }) => noteType === UNREAD.type)).toEqual(
          [1, 4].map(() => ({
            intentId: world.executionId,
            projectId: 'p1',
            action: 'agent.note',
            noteType: UNREAD.type,
            summary: UNREAD.summary,
          })),
        );
        expect(new Set(ctx.names).size).toBe(ctx.names.length);
      });

      it('says it once when a turn between two that cannot be shown reports nothing', async () => {
        const world = await nativeWorld(store, {
          jobs: [
            PREPARED,
            reporting(carryOn(), null),
            carryOn(),
            reporting(carryOn(), null),
            done(),
          ],
        });
        const { ctx, result } = start(world);
        await expect(result).resolves.toMatchObject({ ok: true, turns: 4 });
        expect(await unreadEvents(world)).toEqual([UNREAD]);
        expect(stageEvents(ctx)).toEqual(['native-turn-0-stages-event']);
        // No turn of the intent could be shown: there is no row at all.
        nothingShownIn(await lookAt(world), []);
      });

      // The loop reads the tree itself: a runtime of another version may
      // have sent it.
      it.each([
        ['a state it does not know', tree({ shape: 'blocked' })],
        [
          'a stage that is named twice',
          {
            phases: [
              { id: 'design', name: 'Design', stages: [{ id: 'shape', state: 'running' }] },
              { id: 'delivery', name: 'Delivery', stages: [{ id: 'shape', state: 'pending' }] },
            ],
          },
        ],
        [
          'more stages than a report holds',
          {
            phases: [
              {
                id: 'design',
                name: 'Design',
                stages: Array.from({ length: 97 }, (_unused, index) => ({
                  id: `stage-${index}`,
                  state: 'pending',
                })),
              },
            ],
          },
        ],
        ['no tree at all', 'half way'],
      ])('takes a report with %s as one that cannot be shown', async (_name, progress) => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(carryOn(), tree()), reporting(carryOn(), progress), done()],
        });
        const { ctx, seen } = looking(world, 'native-begin-1');
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 3 });
        expect(seen['native-begin-1'].stages).toEqual(ROWS);
        expect(seen['native-begin-1'].page).toEqual(ROWS);
        // The rows of the report before it stay, and a page is given none.
        nothingShownIn(await lookAt(world), seen['native-begin-1'].rows);
        expect(await unreadEvents(world)).toEqual([UNREAD]);
        expect(stageEvents(ctx)).toEqual(['native-turn-1-stages-event']);
      });
    });

    // Whatever a turn says of the progress, the loop acts on how the turn
    // ended as it does without: it opens the same gates, starts the same
    // turns and ends the same way.
    describe('what a turn says of the progress and how the loop goes on', () => {
      const REPORTS = [
        ['a report on every turn', (result) => reporting(result, tree())],
        ['a progress that cannot be shown on every turn', (result) => reporting(result, null)],
        [
          'a tree the host cannot read on every turn',
          (result) => reporting(result, tree({ shape: 'blocked' })),
        ],
      ];
      const SCRIPTS = [
        [
          'a question, a turn that goes on, one that is unclear and the end',
          (report) => ({
            jobs: [
              PREPARED,
              report(waiting('Which database?')),
              report(carryOn()),
              report(needsAttention('nothing was asked')),
              report(done()),
            ],
            answers: [freeText('Postgres'), chooseContinue],
          }),
          { ok: true, turns: 4 },
        ],
        [
          'a turn that goes on and one that fails',
          (report) => ({
            jobs: [PREPARED, report(carryOn()), report(failedTurn('cli_error', 'exit code 1'))],
          }),
          { ok: false, reason: 'cli_error', detail: 'exit code 1' },
        ],
      ];
      const run = async (script) => {
        const world = await nativeWorld(store, script);
        return told(world, start(world));
      };

      describe.each(SCRIPTS)('%s', (_script, script, outcome) => {
        it.each(REPORTS)('goes the same way with %s as with none', async (_name, report) => {
          const without = await run(script((result) => result));
          const withReports = await run(script(report));
          expect(without.outcome).toMatchObject(outcome);
          expect(withReports).toEqual(without);
        });
      });
    });

    describe('a turn that fails', () => {
      const FAILURES = [
        [
          'with a result',
          failedTurn('cli_nonzero_exit', 'exit code 1'),
          { reason: 'cli_nonzero_exit', detail: 'exit code 1' },
        ],
        [
          'because its callback failed or timed out',
          (payload, w) => {
            setImmediate(() =>
              w.failCallback(payload.callbackId, 'Callback timed out on heartbeat'),
            );
            return accepted(payload);
          },
          { reason: 'native_turn_callback_failed', detail: 'Callback timed out on heartbeat' },
        ],
        [
          'because the runtime refused its dispatch',
          () => ({ ok: false, reason: 'native_workspace_busy' }),
          { reason: 'native_workspace_busy', detail: null },
        ],
        [
          'because its dispatch brought no answer',
          () => {
            throw new Error('socket hang up');
          },
          { reason: 'native_turn_dispatch_failed', detail: 'socket hang up' },
        ],
      ];

      it.each(FAILURES)(
        'shows the stage that ran as failed and leaves the others, and fails the intent as before, %s',
        async (_name, failing, failure) => {
          const world = await nativeWorld(store, {
            jobs: [PREPARED, reporting(carryOn(), tree()), failing],
          });
          const { ctx, seen } = looking(world, 'native-turn-1-stages', 'native-fail');
          await expect(start(world, ctx).result).resolves.toEqual({ ok: false, ...failure });

          expect(seen['native-turn-1-stages'].stages).toEqual(ROWS);
          // Before the failure is written on the intent.
          expect(seen['native-fail'].row).toMatchObject({ status: 'RUNNING' });
          expect(seen['native-fail'].stages).toEqual({ ...ROWS, shape: 'FAILED' });
          const { row, rows, stages } = await lookAt(world);
          expect(stages).toEqual({ ...ROWS, shape: 'FAILED' });
          // The rows of the other stages are as the report wrote them.
          const others = (list) => list.filter(({ stageId }) => stageId !== 'shape');
          expect(others(rows)).toEqual(others(seen['native-turn-1-stages'].rows));
          expect(row).toMatchObject({
            status: 'FAILED',
            failure: { code: failure.reason, message: failure.detail ?? failure.reason },
            ...PLACE,
          });
          expect(row.nativePlan).toEqual(PLAN);
        },
      );

      it('writes no stage row when a resume fails while the workspace is prepared', async () => {
        const world = await failedIntent({
          jobs: [PREPARED, reporting(carryOn(), tree()), failedTurn('cli_error')],
        });
        const failed = await lookAt(world);
        expect(failed.stages).toEqual({ ...ROWS, shape: 'FAILED' });

        await world.resume({
          jobs: [{ ok: false, reason: 'checkout_failed', detail: 'the remote end hung up' }],
        });
        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'checkout_failed',
          detail: 'the remote end hung up',
        });
        expect(world.stageWrites).toEqual([]);
        expect(await world.stageRows()).toEqual(failed.rows);
        expect((await world.row()).nativePlan).toEqual(PLAN);
      });

      it('writes no stage row for an error nobody expected, which fails the intent at the end of the loop', async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(waiting('Approve the shape?'), tree())],
        });
        world.deps.store.createHumanTask = async () => {
          throw new Error('the table is gone');
        };
        const { ctx, seen } = looking(world, 'gate-open-native-gate-0');
        await expect(start(world, ctx).result).resolves.toEqual({
          ok: false,
          reason: 'orchestrator_error',
          detail: 'the table is gone',
        });
        expect(await world.row()).toMatchObject({
          status: 'FAILED',
          failure: { code: 'orchestrator_error' },
        });
        // The rows are as the turn left them, in the one write of its stages.
        expect(world.stageWrites).toHaveLength(1);
        expect(await world.stageRows()).toEqual(seen['gate-open-native-gate-0'].rows);
      });
    });

    // Every write of the stages is conditional on the run that owns the
    // intent, in the store.
    describe('a run that is no longer the owner', () => {
      const LATE = [
        ['another report', reporting(carryOn(), LATER)],
        ['a question with another report', reporting(waiting('Approve the build?'), LATER)],
        ['the end with another report', reporting(done(), LATER)],
        ['a failure without a report', failedTurn('cli_error', 'the CLI ended')],
        ['a failure with another report', reporting(failedTurn('cli_error'), LATER)],
      ];
      // And one whose progress cannot be shown, which would take the plan
      // away and be said on the timeline.
      const UNSHOWN = ['a progress that cannot be shown', reporting(carryOn(), null)];

      // An intent whose first turn reported, and whose second turn runs.
      const inSecondTurn = async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, reporting(carryOn(), tree()), accepted],
        });
        const loop = start(world);
        await eventually(() => loop.ctx.callbacks.get('cb-native-turn-1-cb'));
        await eventually(() => world.turns().length === 2);
        const reports = (result) =>
          loop.ctx.callbacks.get('cb-native-turn-1-cb').resolve(JSON.stringify(result));
        return { world, loop, reports, runId: (await world.row()).orchestratorRunId };
      };
      // What nobody but the owner may change.
      const left = async (world) => ({
        ...(await lookAt(world)),
        events: await world.events(),
        broadcasts: world.broadcasts.length,
      });
      const unchangedSince = async (world, before) => {
        expect(await world.stageRows()).toEqual(before.rows);
        expect(await world.row()).toEqual(before.row);
        expect(await world.events()).toEqual(before.events);
        expect(world.broadcasts).toHaveLength(before.broadcasts);
      };

      it.each([...LATE, UNSHOWN])(
        'writes no row and no plan, and says nothing, for a turn that reports %s after a cancel',
        async (_name, late) => {
          const { world, loop, reports, runId } = await inSecondTurn();
          await world.cancel();
          const before = await left(world);
          expect(before.stages).toEqual(ROWS);
          const asked = world.stageWrites.length;
          reports(late);

          await expect(loop.result).resolves.toEqual(retiredFrom(world));
          // It asked for the write under the run that the cancel took off the
          // row, and the store refused it.
          const refused = world.stageWrites.slice(asked);
          expect(refused).toHaveLength(1);
          expect(refused[0].ifOrchestratorRunId).toBe(runId);
          await unchangedSince(world, before);
          expect(before.row.nativePlan).toEqual(PLAN);
        },
      );

      // Cancel ends the run on the row and not the execution of its loop. A
      // member can have started the intent over by the time its turn reports.
      describe.each([
        ['before the loop of the start over has claimed the row', false],
        ['while the loop of the start over prepares the workspace', true],
      ])('the loop of a cancelled run that wakes up %s', (_when, claimed) => {
        it.each([...LATE, UNSHOWN])(
          'writes no row and no plan, and says nothing, when its turn reports %s',
          async (_name, late) => {
            const { world, loop, reports, runId } = await inSecondTurn();
            await world.cancel();
            await world.leaveRecords();
            await world.startOver({ jobs: [accepted, done()] });
            let own;
            const ownClaims = async () => {
              own = start(world);
              await eventually(() => world.commands().length === 1);
            };
            if (claimed) await ownClaims();
            const before = await left(world);
            expect(before.stages).toEqual(ROWS);
            reports(late);

            await expect(loop.result).resolves.toEqual(retiredFrom(world));
            // With a report it asked for the write under its run, which the
            // store refused. Without one it had no row to work on: the row of
            // the intent holds no plan that a page is given any more, so the
            // rows of the attempt before are left as they are.
            const asked = 'progress' in late ? [runId] : [];
            expect(world.stageWrites.map((write) => write.ifOrchestratorRunId)).toEqual(asked);
            await unchangedSince(world, before);

            // The loop of the start over goes on, or begins, and ends.
            if (!claimed) await ownClaims();
            own.ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(PREPARED));
            await expect(own.result).resolves.toEqual({
              ok: true,
              intentId: world.executionId,
              turns: 1,
            });
          },
        );
      });

      // An intent can fail while the execution of its loop is suspended: the
      // watchdog failed it. A member resumes it, and the earlier execution
      // wakes up once the loop of the resume has claimed the row.
      it.each([...LATE, UNSHOWN])(
        'writes no row and no plan, and says nothing, when the loop of a run that a resume has replaced reports %s',
        async (_name, late) => {
          const { world, loop, reports, runId } = await inSecondTurn();
          await failedByWatchdog(world);
          await world.resume({ jobs: [accepted, done()] });
          const own = start(world);
          await eventually(() => world.commands().length === 1);
          const before = await left(world);
          expect(before.row.orchestratorRunId).not.toBe(runId);
          // A resume keeps the rows and the plan of the run before it.
          expect(before.stages).toEqual(ROWS);
          expect(before.row.nativePlan).toEqual(PLAN);
          reports(late);

          await expect(loop.result).resolves.toEqual(retiredFrom(world));
          expect(world.stageWrites).toHaveLength(1);
          expect(world.stageWrites[0].ifOrchestratorRunId).toBe(runId);
          await unchangedSince(world, before);

          own.ctx.callbacks.get('cb-native-prepare-cb').resolve(JSON.stringify(FOUND));
          await expect(own.result).resolves.toEqual({
            ok: true,
            intentId: world.executionId,
            turns: 1,
          });
        },
      );
    });

    // The result of a step is recorded after its write. When the invocation
    // ends in between, the step runs again.
    describe('a step of the stages that runs twice', () => {
      // A context that runs `step` twice, and looks at the rows in between.
      const twice = (world, step, seen) => {
        const ctx = directCtx(world);
        const once = ctx.step;
        ctx.step = async (name, fn) => {
          if (name === step) {
            await fn();
            seen.between = await lookAt(world);
          }
          return once(name, fn);
        };
        return ctx;
      };
      const script = (seen) => ({
        jobs: [PREPARED, reporting(waiting('Approve the shape?'), tree()), done()],
        answers: [
          async (gate, w) => {
            seen.atGate = await lookAt(w);
            await w.answer(gate.humanTaskId, freeText('yes'));
          },
        ],
      });

      it('writes the rows of a report once: the second attempt of the operation after the turn writes no row and leaves them', async () => {
        const seen = {};
        const world = await nativeWorld(store, script(seen));
        const ctx = twice(world, 'native-turn-0-stages', seen);
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });

        // The two attempts, and then the check before the turn of the answer.
        const [first, second, flip, ...more] = world.stageWrites;
        expect(more).toEqual([]);
        expect(statesIn(first)).toEqual(Object.entries({ ...ROWS, shape: 'WAITING_FOR_HUMAN' }));
        expect(second.stages).toEqual([]);
        expect(second).not.toHaveProperty('removed');
        expect(statesIn(flip)).toEqual([['shape', 'RUNNING']]);
        expect(seen.between.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
        expect(seen.atGate.rows).toEqual(seen.between.rows);
        expect(seen.atGate.row.nativePlan).toEqual(PLAN);
        expect(ctx.names.filter((name) => name === 'native-turn-0-stages')).toHaveLength(1);
      });

      it('writes the row of the stage that is worked on again once: the second attempt of the check before the turn asks for no write', async () => {
        const seen = {};
        const world = await nativeWorld(store, script(seen));
        const ctx = twice(world, 'native-begin-1', seen);
        await expect(start(world, ctx).result).resolves.toMatchObject({ ok: true, turns: 2 });

        // The write of the report, and the one of the first attempt.
        const [, flip, ...more] = world.stageWrites;
        expect(more).toEqual([]);
        expect(statesIn(flip)).toEqual([['shape', 'RUNNING']]);
        expect(seen.between.stages).toEqual(ROWS);
        // The turn that follows reported nothing and ended the work: the rows
        // are those the first attempt left.
        expect(await world.stageRows()).toEqual(seen.between.rows);
        expect(world.turns()).toEqual([{ kind: 'start' }, { kind: 'answer', reply: 'yes' }]);
      });
    });

    // The rows are for the pages alone: a write of them that fails ends
    // nothing, and the next report brings them up to date.
    describe('a store that fails while the stages are read or written', () => {
      const without = async () => {
        const world = await nativeWorld(store, {
          jobs: [PREPARED, waiting('Approve the shape?'), carryOn(), done()],
          answers: [freeText('yes')],
        });
        return told(world, start(world));
      };

      it.each(['listStages', 'writeNativeStages'])(
        'acts on the end of the turn as without when %s throws after it, and has the rows from the next report',
        async (method) => {
          const seen = {};
          const world = await nativeWorld(store, {
            jobs: [
              PREPARED,
              reporting(waiting('Approve the shape?'), tree()),
              reporting(carryOn(), LATER),
              done(),
            ],
            answers: [lookingAnswer(seen, 'atGate', freeText('yes'))],
          });
          const ctx = directCtx(world);
          world.failStore(method, { when: () => ctx.names.at(-1) === 'native-turn-0-stages' });
          const loop = start(world, ctx);
          const came = await told(world, loop);

          // The same gate, the same turns and the same end as an intent whose
          // turns reported nothing; and no failure on the row.
          expect(came).toEqual(await without());
          expect(came.outcome).toEqual({ ok: true, intentId: null, turns: 3 });
          expect(came.row).toMatchObject({ status: 'SUCCEEDED', failure: null });
          // Nothing of that report was written, and no page was told.
          expect(ctx.results.get('native-turn-0-stages')).toEqual({ written: false });
          expect(seen.atGate.rows).toEqual([]);
          expect(seen.atGate.row).not.toHaveProperty('nativePlan');
          // The next report made the rows and the plan anew.
          expect(ctx.results.get('native-turn-1-stages')).toEqual({ written: true });
          expect(await world.stageStates()).toEqual(LATER_ROWS);
          expect((await world.row()).nativePlan).toEqual(PLAN);
          expect(live(world).filter((hint) => hint === 'agent.stage')).toHaveLength(1);
        },
      );

      it.each(['listStages', 'writeNativeStages'])(
        'starts the turn that is due all the same when %s throws in the check before it, and has the rows from the next report',
        async (method) => {
          const seen = {};
          const world = await nativeWorld(store, {
            jobs: [
              PREPARED,
              reporting(waiting('Approve the shape?'), tree()),
              lookingJob(seen, 'atTurn', reporting(carryOn(), LATER)),
              done(),
            ],
            answers: [freeText('yes')],
          });
          const ctx = directCtx(world);
          world.failStore(method, { when: () => ctx.names.at(-1) === 'native-begin-1' });
          const came = await told(world, start(world, ctx));

          expect(came).toEqual(await without());
          expect(ctx.results.get('native-begin-1')).toEqual({ enabled: true });
          // The stage still reads as waiting while its turn runs.
          expect(seen.atTurn.stages).toEqual({ ...ROWS, shape: 'WAITING_FOR_HUMAN' });
          expect(seen.atTurn.row).toMatchObject({ status: 'RUNNING' });
          expect(await world.stageStates()).toEqual(LATER_ROWS);
        },
      );
    });

    // The loop decides by how a turn ended and by nothing a stage row holds.
    describe('stage rows that something else changed between two turns', () => {
      const script = (seen, change) => ({
        jobs: [
          PREPARED,
          reporting(waiting('Approve the shape?'), tree()),
          carryOn(),
          reporting(needsAttention('nothing was asked'), LATER),
          reporting(done(), tree({ shape: 'done', build: 'done' })),
        ],
        answers: [
          async (gate, w) => {
            await change(w);
            seen.changed = await w.stageStates();
            await w.answer(gate.humanTaskId, freeText('yes'));
          },
          lookingAnswer(seen, 'restored', chooseContinue),
        ],
      });

      it.each([
        ['were all deleted', (w) => stageTable.remove(w.executionId), {}],
        [
          'were all set to failed',
          (w) => stageTable.setState(w.executionId, 'FAILED'),
          { survey: 'FAILED', shape: 'FAILED', build: 'FAILED', check: 'FAILED' },
        ],
      ])(
        'starts the same turns and ends the same way when the rows %s, and has them from the next report',
        async (_name, change, changed) => {
          const untouched = {};
          const plain = await nativeWorld(
            store,
            script(untouched, async () => {}),
          );
          const expected = await told(plain, start(plain));

          const seen = {};
          const world = await nativeWorld(store, script(seen, change));
          const came = await told(world, start(world));

          expect(seen.changed).toEqual(changed);
          expect(came).toEqual(expected);
          expect(came.outcome).toEqual({ ok: true, intentId: null, turns: 4 });
          expect(came.turns).toEqual([
            { kind: 'start' },
            { kind: 'answer', reply: 'yes' },
            { kind: 'continue' },
            { kind: 'continue' },
          ]);
          // The report of the third turn restored the rows, and the last one
          // brought them to the end, as for the intent nobody touched.
          expect(seen.restored.stages).toEqual({ ...LATER_ROWS, build: 'WAITING_FOR_HUMAN' });
          expect(seen.restored.stages).toEqual(untouched.restored.stages);
          expect(await world.stageStates()).toEqual({
            survey: 'SUCCEEDED',
            shape: 'SUCCEEDED',
            build: 'SUCCEEDED',
            check: 'SKIPPED',
          });
          expect(await world.stageStates()).toEqual(await plain.stageStates());
        },
      );
    });

    // The rows of the attempt before a start over stay in the table: nothing
    // deletes them. A page is given none of them from the launch of the start
    // over on: none for a row that is marked for a start over, and none for
    // one without a plan, and the claim of the new loop takes the plan of the
    // attempt before off the row, with the stage the intent was at (the
    // store). The first report of the new attempt writes its plan and the
    // rows that differ, and a page is given the rows of the stages that this
    // plan runs.
    describe('an intent with stages that a member starts over', () => {
      const startedOver = async (next) => {
        const world = await failedIntent({
          jobs: [
            PREPARED,
            reporting({ ...carryOn(), begun: true }, tree()),
            failedTurn('cli_error'),
          ],
        });
        await world.leaveRecords();
        const attempt = await lookAt(world);
        expect(attempt.stages).toEqual({ ...ROWS, shape: 'FAILED' });
        expect(attempt.shown.stages).toEqual(attempt.rows);
        await world.startOver(next);
        return { world, attempt };
      };

      it('gives a page no stage from the launch of the start over until the first report of the new attempt, and from then on the stages that its plan runs alone, while the rows of the attempt before stay in the table', async () => {
        const seen = {};
        const { world, attempt } = await startedOver({
          jobs: [
            lookingJob(seen, 'atPrepare', PREPARED),
            // The new attempt names another set of stages: `check` is not
            // among them, and `review` is.
            lookingJob(
              seen,
              'atTurn',
              reporting(
                waiting('Which plan should this run?'),
                tree({ survey: 'running', review: 'pending', shape: 'pending', check: null }),
              ),
            ),
            done(),
          ],
          answers: [lookingAnswer(seen, 'atGate', freeText('the small plan'))],
        });
        // Marked for a start over, and no loop has claimed: the row and the
        // rows are as the attempt left them, plan and all, and a page is
        // given none of it.
        const marked = await lookAt(world);
        expect(marked.row).toMatchObject({ status: 'CREATED', nativeStartOver: true, ...PLACE });
        expect(marked.row.nativePlan).toEqual(PLAN);
        expect(marked.rows).toEqual(attempt.rows);
        expect(marked.shown).toEqual(NOTHING_SHOWN);
        await expect(start(world).result).resolves.toMatchObject({ ok: true, turns: 2 });

        // Claimed: no mark, no plan and no place on the row. The rows of the
        // attempt before are still in the table, each as it was, and a page
        // is given none of them: not while the workspace is prepared, and not
        // when the first turn is dispatched.
        const runId = seen.atPrepare.row.orchestratorRunId;
        expect(runId).not.toBe(attempt.row.orchestratorRunId);
        expect(seen.atPrepare.row).not.toHaveProperty('nativeStartOver');
        expect(seen.atPrepare.rows).toEqual(attempt.rows);
        for (const [when, { row, rows, shown }] of Object.entries({
          atPrepare: seen.atPrepare,
          atTurn: seen.atTurn,
        })) {
          expect(row, when).not.toHaveProperty('nativePlan');
          expect(row, when).toMatchObject(NOWHERE);
          expect(rows.map(({ stageId }) => stageId).toSorted(), when).toEqual(
            Object.keys(ROWS).toSorted(),
          );
          // Each as the attempt before left it: the check before the first
          // turn works on the rows of the plan's stages, and there is no plan.
          expect(rows, when).toEqual(attempt.rows);
          expect(shown, when).toEqual(NOTHING_SHOWN);
        }

        // The first report: its plan on the row, and a page is given the rows
        // of the stages that this plan runs. The row of the stage that the
        // new attempt does not name is still in the table, as the attempt
        // before left it, and a page is not given it.
        const NEW_ROWS = {
          survey: 'WAITING_FOR_HUMAN',
          review: 'PENDING',
          shape: 'PENDING',
          build: 'PENDING',
        };
        expect(seen.atGate.row.nativePlan).toEqual({
          scope: 'small',
          phases: [
            {
              id: 'design',
              name: 'Design',
              stages: [
                { id: 'survey' },
                { id: 'legacy', excluded: true },
                { id: 'review' },
                { id: 'shape' },
              ],
            },
            { id: 'delivery', name: 'Delivery', stages: [{ id: 'build' }] },
          ],
        });
        expect(seen.atGate.row).toMatchObject({ currentPhase: 'design', currentStage: 'survey' });
        expect(seen.atGate.stages).toEqual({ ...NEW_ROWS, check: 'SKIPPED' });
        expect(rowOfStage(seen.atGate.rows, 'check')).toEqual(rowOfStage(attempt.rows, 'check'));
        expect(seen.atGate.shown.plan).not.toBeNull();
        expect(seen.atGate.page).toEqual(NEW_ROWS);
        expect(seen.atGate.shown.stages).toEqual(
          seen.atGate.rows.filter(({ stageId }) => stageId in NEW_ROWS),
        );
        // And so to the end, with the stage that waited worked on again.
        const ended = await lookAt(world);
        expect(ended.page).toEqual({ ...NEW_ROWS, survey: 'RUNNING' });
        expect(ended.stages).toEqual({ ...ended.page, check: 'SKIPPED' });

        // Every write of the new attempt is under its run, and none of them
        // deletes a row or holds one for the stage that it does not name.
        expect(world.stageWrites.length).toBeGreaterThan(0);
        expect(world.stageWrites.map((write) => write.ifOrchestratorRunId)).toEqual(
          world.stageWrites.map(() => runId),
        );
        for (const write of world.stageWrites) {
          expect(write).not.toHaveProperty('removed');
          expect(statesIn(write).map(([stageId]) => stageId)).not.toContain('check');
        }
      });

      it('leaves an intent without a plan when the start over fails while the workspace is prepared', async () => {
        const { world, attempt } = await startedOver({
          jobs: [{ ok: false, reason: 'native_workspace_not_emptied', detail: 'EACCES' }],
        });
        await expect(start(world).result).resolves.toEqual({
          ok: false,
          reason: 'native_workspace_not_emptied',
          detail: 'EACCES',
        });
        const { row, rows } = await lookAt(world);
        expect(row).toMatchObject({ status: 'FAILED', ...NOWHERE });
        expect(row).not.toHaveProperty('nativePlan');
        expect(shownNativeProgress(row, rows)).toEqual({ plan: null, stages: [] });
        // No stage row was written: those of the attempt before are as they
        // were.
        expect(world.stageWrites).toEqual([]);
        expect(rows).toEqual(attempt.rows);
      });
    });

    // The name and the order of an operation are what an execution in
    // progress replays. A turn has one more, and its event one more where it
    // is said; none of before was renamed or moved.
    it('are written in one operation more per turn: the others of a first start are those of before, in the same order', async () => {
      const world = await nativeWorld(store, {
        jobs: [
          PREPARED,
          reporting(waiting('Which plan should this run?'), tree()),
          reporting(done(), LATER),
        ],
        answers: [freeText('the small plan')],
      });
      const { ctx, result } = start(world);
      await expect(result).resolves.toMatchObject({ ok: true, turns: 2 });

      const [gateId] = world.gates;
      expect(ctx.names).toEqual(firstStartOperations(gateId));
      expect(new Set(ctx.names).size).toBe(ctx.names.length);
      const added = ctx.names.filter((name) => /^native-turn-\d+-stages/.test(name));
      expect(added).toEqual(['native-turn-0-stages', 'native-turn-1-stages']);
      // The operations of a first start from before a turn reported its
      // stages.
      expect(ctx.names.filter((name) => !added.includes(name))).toEqual([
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
        `gate-pre-native-gate-0`,
        `gate-open-native-gate-0`,
        `await-${gateId}`,
        `bind-callback-${gateId}`,
        `gate-after-native-gate-0`,
        `gate-unpark-native-gate-0`,
        'native-begin-1',
        'native-turn-1-cb',
        'native-turn-1-dispatch',
        'native-turn-1-timer-0',
        'native-turn-1-wait-0',
        'native-finish',
        'native-finish-event',
      ]);
    });
  });

  it('names no methodology: no file, state, command or message format of one', async () => {
    const source = await readFile(new URL('../native.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/aidlc|ai-dlc/i);
    // Nor the file a methodology keeps its progress in: a turn reports it.
    expect(source).not.toMatch(/state\.md/i);
  });
});
