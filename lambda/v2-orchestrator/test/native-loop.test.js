// The loop of a native intent (native.js), driven turn by turn with scripted
// results of every kind. The process store is the production one on DynamoDB
// Local (fixtures/native-world.js); the runtime and the member are scripted.
// Replay on the real durable runner is in native-loop-replay.test.js.

import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __durableHandler } from '../index.js';
import { NATIVE_CONTINUE_LIMIT } from '../native.js';
import { stopSession as stopRuntimeSession } from '../../shared/runtime-session.js';
import {
  PREPARED,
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
  waiting,
} from './fixtures/native-world.js';

const start = (world, ctx = directCtx(world)) => ({
  ctx,
  result: __durableHandler(
    { action: 'start', intentId: world.executionId, executionId: world.executionId },
    ctx,
    world.deps,
  ),
});

const questionsOf = (gate) => JSON.parse(gate.questions);

// A job that is accepted and reports nothing by itself: the test decides what
// its callback gets, and when.
const accepted = (payload) => ({ ok: true, accepted: true, callbackId: payload.callbackId });

describe.skipIf(!process.env.DYNAMODB_LOCAL_ENDPOINT)('the loop of a native intent', () => {
  let store;
  let destroy;

  beforeAll(async () => {
    ({ store, destroy } = await createNativeStore());
  }, 60_000);

  afterAll(async () => {
    await destroy?.();
  });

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
      expect(ctx.names).toEqual([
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
            'Q2. [Product] Which extras does it get?\nBest score, Start screen\nand a mute key',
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

    it('takes the running mark it wrote before as its own, and goes on', async () => {
      const world = await nativeWorld(store, { jobs: [PREPARED, done()] });
      const { result } = start(world, runningTwice(world, 'native-mark-running'));
      await expect(result).resolves.toEqual({ ok: true, intentId: world.executionId, turns: 1 });
      expect(world.turns()).toEqual([{ kind: 'start' }]);
      expect(await world.row()).toMatchObject({ status: 'SUCCEEDED' });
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
          'Choose Continue once an administrator has switched it on.',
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

  it('names no methodology: no file, state, command or message format of one', async () => {
    const source = await readFile(new URL('../native.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/aidlc|ai-dlc/i);
  });
});
