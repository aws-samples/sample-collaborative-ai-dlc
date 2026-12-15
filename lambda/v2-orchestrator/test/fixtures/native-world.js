// A native execution for the tests of the loop: a row in the PRODUCTION
// process store on DynamoDB Local, the runtime and the member faked at the
// seam of the orchestrator's dependencies.
//
// The store is the real one on purpose. What the loop relies on is evaluated
// by DynamoDB: a write that is conditional on the run id, the gate that parks
// the execution in one transaction, the answer that only a pending gate
// takes. A fake that re-implemented those conditions could not show that a
// cancel fences the loop.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  attachmentCommittedKey,
  currentAnswerAttachments,
  supportsGateAttachments,
} from '../../../shared/intent-attachment-keys.js';
import { shownNativeProgress } from '../../../shared/native-progress.js';
import { createProcessStore } from '../../../shared/v2-process-store.js';
import { intentSessionIdFor } from '../../../shared/runtime-session-ids.js';

// The two names of the job that prepares the workspace: the one every image
// knows, and the one that only an image knows that empties a workspace before
// it sets it up from nothing. The loop says which one it asks under.
export const PREPARE_COMMANDS = Object.freeze([
  'native-prepare-start',
  'native-prepare-anew-start',
]);
export const NATIVE_COMMANDS = Object.freeze([...PREPARE_COMMANDS, 'native-turn-start']);

// The clock of the store: the time of the machine, and never the same
// millisecond twice. The store reads the events of an execution in the order
// of the time of their write and then of a random id, so two events that were
// written in one millisecond come back in either order, and a test that holds
// the order of a timeline would fail by chance.
const tickingClock = () => {
  let last = 0;
  return () => {
    last = Math.max(Date.now(), last + 1);
    return new Date(last).toISOString();
  };
};

// The process table and its store. Call `destroy` in afterAll. `stageTable`
// changes the stage rows of an execution in the table itself, as nothing of
// the platform does: for a test that holds that the loop reads none of them
// to decide what runs.
export const createNativeStore = async () => {
  const table = `v2-proc-native-${randomUUID()}`;
  const raw = new DynamoDBClient({
    endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
    region: process.env.AWS_REGION || 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  await raw.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
    }),
  );
  const ddb = DynamoDBDocumentClient.from(raw);
  const store = createProcessStore({ ddb, tableName: table, clock: tickingClock() });
  const keyOf = ({ pk, sk }) => ({ pk, sk });
  return {
    store,
    stageTable: {
      remove: async (executionId) => {
        for (const row of await store.listStages(executionId)) {
          await ddb.send(new DeleteCommand({ TableName: table, Key: keyOf(row) }));
        }
      },
      setState: async (executionId, state) => {
        for (const row of await store.listStages(executionId)) {
          await ddb.send(
            new UpdateCommand({
              TableName: table,
              Key: keyOf(row),
              UpdateExpression: 'SET #state = :state',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: { ':state': state },
            }),
          );
        }
      },
    },
    destroy: async () => {
      await raw.send(new DeleteTableCommand({ TableName: table })).catch(() => {});
      raw.destroy();
    },
  };
};

export const PREPARED = Object.freeze({
  ok: true,
  repos: [{ repo: 'owner/repo', startCommit: 'a'.repeat(40) }],
  reused: false,
  methodology: {
    id: 'aidlc',
    version: '2.11.5',
    sources: [
      {
        repository: 'awslabs/aidlc-workflows',
        ref: 'refs/tags/v2.11.5',
        commit: '30d674ed'.padEnd(40, '0'),
      },
    ],
    reused: false,
  },
});

// What prepare answers for a workspace and an install that are there already:
// the run before this one prepared them.
export const FOUND = Object.freeze({
  ...PREPARED,
  reused: true,
  methodology: { ...PREPARED.methodology, reused: true },
});

// What prepare answers on the runtime of today, which puts the files of an
// answer into the workspace and says so. PREPARED and FOUND are the answers of
// an image from before, which says nothing of it: its run takes no files.
export const PREPARED_FOR_FILES = Object.freeze({ ...PREPARED, gateAttachments: true });
export const FOUND_FOR_FILES = Object.freeze({ ...FOUND, gateAttachments: true });

// The member who starts a failed intent again.
export const RESUMER = Object.freeze({
  sub: 'u-resumer',
  name: 'Rhea Resumer',
  email: 'rhea@example.com',
});

export const waiting = (message, extra = {}) => ({
  ok: true,
  result: 'waiting',
  message,
  methodology: 'aidlc',
  wait: { kind: 'question' },
  ...extra,
});
export const carryOn = (message = 'Working on it.') => ({
  ok: true,
  result: 'continue',
  message,
  methodology: 'aidlc',
});
export const done = (message = 'All done.') => ({
  ok: true,
  result: 'done',
  message,
  methodology: 'aidlc',
});
export const needsAttention = (found, message = 'I stopped.') => ({
  ok: true,
  result: 'needs-attention',
  message,
  found,
  methodology: 'aidlc',
});
export const failedTurn = (reason, detail) => ({
  ok: false,
  result: 'failed',
  reason,
  ...(detail ? { detail } : {}),
});

// A result of a turn that also says how far its methodology is: `progress` is
// the tree of its phases and stages, or null for a state the runtime found
// and could not tell the stages of. A result without it is the one of a turn
// that left no workflow, and of a runtime from before turns reported any.
export const reporting = (result, progress) => ({ ...result, progress });

export const freeText = (text) => ({ answers: [{ selectedOptions: [], freeText: text }] });
export const chooseContinue = Object.freeze({ answers: [{ selectedOptions: [0] }] });
// The answer to one question that is its files and nothing else, as the gate
// keeps it: no choice and no text.
export const noWords = Object.freeze({ answers: [{ selectedOptions: [] }] });
// A member who answers with files, for `world.answers`. Each file is
// `{ filename, questionIndex }`: the question it was attached to, or none for
// a file that came with the answer as a whole.
export const withFiles = (answer, files) => (gate, world) =>
  world.answer(gate.humanTaskId, answer, { files });

// Seed a native execution as Start leaves it, and build the dependencies the
// handler is given.
//
//   world.jobs       the results of the runtime's jobs, in the order they are
//                    dispatched: an object is delivered through the job's
//                    callback, a function `(payload, world) => accept` answers
//                    the dispatch itself
//   world.answers    what the member answers, one entry per gate, in order: an
//                    answer object, or a function `(gate, world) => void`;
//                    `withFiles` makes one for an answer that brings files
//   world.answer     what the answer route does for a member, with the files
//                    of the answer when it is given any: `{ files }`
//   world.deliver    set by the driver of the durable context: completes a
//                    callback by its id; world.failCallback fails one
//   world.delayMs    how long a job takes before it reports, and a member
//                    before they answer; long enough, and the durable
//                    execution suspends in between
//   world.writes     what the loop asked the store to write on the row, in
//                    order: the input of every `updateExecution`. The write
//                    itself is the store's
//   world.stageWrites  what the loop asked the store to write of the stages
//                    of the intent, in order: the input of every
//                    `writeNativeStages`. The write itself is the store's
//   world.stageRows  the stage rows of the intent as the table holds them,
//                    and world.stageStates the state of each by its stage. The
//                    loop deletes none, so they include the rows of stages
//                    that the plan of the intent does not run any more
//   world.shown      what a page is given of the progress of the intent: its
//                    plan, and the rows of the stages that the plan runs. None
//                    of either for an intent without a plan, and for one that
//                    is marked for a start over. world.shownStates is the
//                    state of each of those rows by its stage
//   world.failStore  makes one call of the loop to the store throw: the next
//                    one of `method` for which `when(input)` holds, or the
//                    next one at all. The call does not reach the table
//   world.reached    what reached the runtime, in order: `stop` for a stop of
//                    the session, and the command of a job
//   world.resume     what Start does when a member starts again an intent
//                    that failed, or one that no loop has claimed; the world
//                    then scripts and records the next execution
//   world.startOver  what Start does when a member starts over an intent that
//                    failed or was cancelled: the row loses the records of its
//                    workspace and is marked for a start over
//   world.leaveRecords  what the jobs of the runtime leave on the row. A
//                    scripted prepare that reports a prepared workspace leaves
//                    its two by itself; this is for a prepare that a test
//                    answers itself, and for the conversation of a turn
//   world.launch     the durable execution the row names: the one of the last
//                    launch. `world.launches` holds every launch, oldest first
//   world.event      the event Start invokes the loop of a launch with: the
//                    last launch, the launch that is named, or none. Its
//                    action is `start-over` for a launch whose row was marked
//                    for a start over, and `start` for any other, or the one a
//                    test gives it. What a launch follows is on the row
export const nativeWorld = async (store, { meta = {}, jobs = [], answers = [] } = {}) => {
  const executionId = `i-${randomUUID()}`;
  // Start names a new durable execution on the row with every launch, and
  // hands that name to the loop it invokes for it. Counted here, so that a
  // test can tell the launches of an intent apart.
  const launches = [`intent-${executionId}-launch-1`];
  // What Start asked the orchestrator for with each launch.
  const actions = new Map([[launches[0], 'start']]);
  await store.createExecution({
    executionId,
    intentId: executionId,
    projectId: 'p1',
    status: 'CREATED',
    engine: 'native',
    title: 'Health endpoint',
    prompt: 'Add a health endpoint',
    workflowId: null,
    workflowVersion: null,
    scope: null,
    startedAt: '2026-12-04T10:00:00.000Z',
    startedBy: 'u-owner',
    repos: ['owner/repo'],
    primaryRepo: 'owner/repo',
    branch: `aidlc/${executionId}`,
    baseBranch: 'main',
    gitProvider: 'github',
    agentCli: 'claude',
    environment: { runtimeArn: 'arn:runtime', runtimeEndpoint: 'revision_r_1' },
    durableExecutionName: launches[0],
    ...meta,
  });

  const world = {
    executionId,
    launches,
    get launch() {
      return launches.at(-1);
    },
    sessionId: intentSessionIdFor(executionId),
    jobs: [...jobs],
    answers: [...answers],
    flag: 'enabled',
    invokes: [],
    broadcasts: [],
    stops: [],
    gates: [],
    released: [],
    writes: [],
    stageWrites: [],
    reached: [],
    // What each execution before the current one left, oldest first.
    earlier: [],
    delayMs: 0,
    // The durable name of each callback, by its id, for a driver that
    // addresses operations by name.
    callbackNames: new Map(),
    deliver: () => {
      throw new Error('no driver delivers callbacks in this test');
    },
  };

  // What Start sends to the orchestrator for a launch: the intent and the
  // durable execution of the launch, under the action `start`, or `start-over`
  // for a launch whose row is marked for a start over (relaunchAction in the
  // intents Lambda). The event says nothing else of what the launch follows.
  // `launch: null` is the event of a loop that Start invoked before it named
  // the launch, and `action` another one in the place of Start's.
  world.event = ({ launch = world.launch, action = actions.get(launch) ?? 'start' } = {}) => ({
    action,
    intentId: executionId,
    executionId,
    ...(launch === null ? {} : { durableExecutionName: launch }),
  });
  world.row = () => store.getExecution(executionId, { consistentRead: true });
  world.events = async () => {
    const records = await store.getExecutionRecords(executionId, { includeOutputs: false });
    return records.events.map((event) => ({
      type: event.eventType ?? event.type,
      summary: event.summary,
      actor: event.actor,
    }));
  };
  // The events of the current execution: those since the last resume.
  world.newEvents = async () => (await world.events()).slice(world.earlier.at(-1)?.events ?? 0);
  world.gate = (humanTaskId) =>
    store.getHumanTask(executionId, humanTaskId, { consistentRead: true });
  // The stage rows of the intent, read from the table and not through the
  // store the loop is given.
  world.stageRows = () => store.listStages(executionId);
  world.stageStates = async () =>
    Object.fromEntries((await world.stageRows()).map((row) => [row.stageId, row.state]));
  // What a page is given of them, read as the API of the intent reads it:
  // from the row and the stage rows, through the one function that says which
  // rows are the stages of the intent.
  world.shown = async () => shownNativeProgress(await world.row(), await world.stageRows());
  world.shownStates = async () =>
    Object.fromEntries((await world.shown()).stages.map((row) => [row.stageId, row.state]));
  world.commands = () => world.invokes.map(({ payload }) => payload.command);
  world.turns = () =>
    world.invokes
      .filter(({ payload }) => payload.command === 'native-turn-start')
      .map(({ payload }) => payload.turn);

  // What the upload routes leave on the row for files a member attached to a
  // pending gate: each one committed, under its gate and its question, among
  // the files that wait for the answer. The routes refuse a file for a gate
  // that is not pending, and for a run that takes none.
  const upload = async (gate, files) => {
    const row = await world.row();
    if (gate?.status !== 'pending' || !supportsGateAttachments(row)) {
      throw new Error(`no file can be attached to the gate ${gate?.humanTaskId}`);
    }
    const committed = files.map(({ filename, questionIndex = null }) => {
      const attachmentId = randomUUID();
      return {
        attachmentId,
        filename,
        mimeType: 'text/plain',
        size: 64,
        s3Key: attachmentCommittedKey(executionId, attachmentId, path.extname(filename)),
        s3VersionId: `version-${attachmentId}`,
        uploadedBy: 'u-member',
        uploadedByName: 'Mia Member',
        uploadedAt: new Date().toISOString(),
        humanTaskId: gate.humanTaskId,
        questionIndex,
      };
    });
    await store.updateExecution({
      executionId,
      ifOrchestratorRunId: gate.orchestratorRunId,
      ifAttachmentRevision: Number(row.attachmentRevision ?? 0),
      answerAttachments: row.answerAttachments ?? [],
      pendingGateAttachments: [...(row.pendingGateAttachments ?? []), ...committed],
    });
    return committed;
  };

  // What the answer route adds to an answer that names files of its gate
  // (handleGateAnswer in the intents Lambda): the gate keeps them, and in the
  // transaction of the answer they move on the row from the files that wait
  // for it to the files of the answers.
  const sentWith = async (humanTaskId, files) => {
    const row = await world.row();
    const before = row.answerAttachments?.length
      ? currentAnswerAttachments(row, await store.getApprovalGuidanceRecords(executionId))
      : [];
    return {
      attachments: files,
      attachmentUpdate: {
        ifAttachmentRevision: Number(row.attachmentRevision ?? 0),
        answerAttachments: [...before, ...files],
        pendingGateAttachments: (row.pendingGateAttachments ?? []).filter(
          (file) => file.humanTaskId !== humanTaskId,
        ),
        pendingAttachmentDeletions: row.pendingAttachmentDeletions ?? [],
      },
    };
  };

  // What the answer route does for a member: the conditional answer, then the
  // durable callback of the gate. `files` are the ones the member attached to
  // the gate and sends with the answer.
  world.answer = async (humanTaskId, answer, { answeredBy = 'u-member', files = [] } = {}) => {
    const gate = await world.gate(humanTaskId);
    const sent = files.length > 0 ? await upload(gate, files) : [];
    const answered = await store.answerHumanTask({
      executionId,
      humanTaskId,
      status: 'answered',
      answer,
      answeredBy,
      answeredByName: 'Mia Member',
      ...(sent.length > 0 ? await sentWith(humanTaskId, sent) : {}),
      ifOrchestratorRunId: gate?.orchestratorRunId ?? null,
      ifStageCallbackId: gate?.stageCallbackId ?? null,
      stageInstanceId: gate?.stageInstanceId ?? null,
    });
    if (answered?.callbackId) {
      await world.deliver(answered.callbackId, JSON.stringify({ answer: answered.answer ?? null }));
    }
    return answered;
  };

  // What the Cancel route does: every pending gate is superseded and its
  // callback woken, the session is stopped, and the row ends as cancelled
  // without its run id.
  world.cancel = async () => {
    const before = await world.row();
    const records = await store.getExecutionRecords(executionId, {
      includeOutputs: false,
      consistentRead: true,
    });
    for (const task of records.humanTasks.filter((entry) => entry.status === 'pending')) {
      const superseded = await store.supersedeHumanTask({
        executionId,
        humanTaskId: task.humanTaskId,
        supersededBy: 'cancel',
      });
      if (superseded?.callbackId) {
        await world.deliver(
          superseded.callbackId,
          JSON.stringify({ cancelled: true, reason: 'cancelled by Mia Member' }),
        );
      }
    }
    world.stops.push(world.sessionId);
    return store.updateExecution({
      executionId,
      projectId: 'p1',
      status: 'CANCELLED',
      fromStatus: before.status,
      startedAt: before.startedAt,
      orchestratorRunId: null,
      pendingHumanTaskId: null,
      resumeRequired: null,
      completedAt: new Date().toISOString(),
    });
  };

  // What the job of prepare leaves on the row before it reports a prepared
  // workspace (commands/native-prepare.js in the runtime): the checkouts, and
  // then the install. Each is written once, so a row that holds one keeps it.
  // The loop reads from the first whether a launch that follows a run finds
  // its checkouts recorded.
  const leavePrepared = async () => {
    const written = (write) =>
      write.catch((error) => {
        if (error?.name !== 'ConditionalCheckFailedException') throw error;
      });
    const { id, version, sources } = PREPARED.methodology;
    const row = await world.row();
    if (!row.nativeWorkspace) {
      await written(store.recordNativeWorkspace({ executionId, repos: PREPARED.repos }));
    }
    if (!row.nativeInstall) {
      await written(store.recordNativeInstall({ executionId, install: { id, version, sources } }));
    }
  };

  // What the jobs of the runtime leave on the row: prepare the checkouts and
  // the install, and a turn the conversation it had. A start over takes them
  // off the row. The scripted runtime leaves those of prepare by itself; a test
  // calls this where it answered the job of prepare itself, and for the
  // conversation.
  world.leaveRecords = async () => {
    await leavePrepared();
    await store.recordNativeConversation({
      executionId,
      conversation: {
        cli: 'claude',
        sessionId: `conversation-${launches.length}`,
        usageTotals: {},
      },
    });
    return world.row();
  };

  const later = (task) => {
    if (world.delayMs > 0) setTimeout(task, world.delayMs);
    else setImmediate(task);
  };

  let turnsDispatched = 0;

  // What Start does when a member starts again an intent that failed, or one
  // that was started and that no loop has claimed (startNativeIntentAgain in
  // the intents Lambda). First the gates that the run before left pending are
  // closed, as Cancel closes them, and their callbacks are told; a callback
  // whose execution is gone cannot be told, and the resume goes on. Then the
  // row: the status of a launch, the failure cleared, the member who resumed,
  // a new durable execution and no time of a claim. A run that failed stays
  // named on the row. An intent that is being started is launched again only
  // while no loop has claimed it. The next execution is scripted with `jobs`
  // and `answers`, and the world records it alone: what the executions before
  // it did is kept in `world.earlier`. `startOver` says that the member
  // started the intent over, and `captured` is what that launch writes beside
  // the rest. A resume writes nothing of the mark of a start over: a row that
  // holds it keeps it, and its launch is handed over as a start over as well.
  const startAgain = async ({
    startOver = false,
    nextJobs,
    nextAnswers,
    starter,
    captured = () => ({}),
  }) => {
    const how = startOver ? 'started over' : 'resumed';
    const before = await world.row();
    const events = (await world.events()).length;
    const records = await store.getExecutionRecords(executionId, {
      includeOutputs: false,
      consistentRead: true,
    });
    const reason = `${how} by ${starter.name || starter.sub}`;
    const durableExecutionName = `intent-${executionId}-launch-${launches.length + 1}`;
    for (const task of records.humanTasks.filter((entry) => entry.status === 'pending')) {
      const superseded = await store.supersedeHumanTask({
        executionId,
        humanTaskId: task.humanTaskId,
        supersededBy: reason,
      });
      if (superseded && task.callbackId) {
        await Promise.resolve()
          .then(() => world.deliver(task.callbackId, JSON.stringify({ cancelled: true, reason })))
          .catch(() => {});
      }
    }
    const launched = await store.updateExecution({
      executionId,
      projectId: 'p1',
      status: 'CREATED',
      fromStatus: before.status,
      startedAt: before.startedAt,
      durableExecutionName,
      durableExecutionArn: null,
      orchestratorStartedAt: null,
      orchestratorExpiresAt: null,
      failureReason: null,
      failure: null,
      startedBy: starter.sub,
      starterName: starter.name,
      starterEmail: starter.email,
      ...(before.status === 'CREATED' ? { ifOrchestratorUnclaimed: true } : {}),
      ...captured(before),
    });
    launches.push(durableExecutionName);
    actions.set(
      durableExecutionName,
      startOver || before.nativeStartOver === true ? 'start-over' : 'start',
    );
    world.earlier.push({
      row: before,
      events,
      invokes: world.invokes.splice(0),
      broadcasts: world.broadcasts.splice(0),
      stops: world.stops.splice(0),
      gates: world.gates.splice(0),
      released: world.released.splice(0),
      writes: world.writes.splice(0),
      stageWrites: world.stageWrites.splice(0),
      reached: world.reached.splice(0),
    });
    world.jobs = [...nextJobs];
    world.answers = [...nextAnswers];
    turnsDispatched = 0;
    return launched;
  };

  world.resume = ({ jobs: nextJobs = [], answers: nextAnswers = [], starter = RESUMER } = {}) =>
    startAgain({ nextJobs, nextAnswers, starter });

  // What Start does when a member starts over an intent that failed or was
  // cancelled (startNativeIntentAgain and startOverLaunch in the intents
  // Lambda). The launch is the one of a resume, and takes more off the row:
  // the records of the workspace, so that the runtime sets it up anew, and the
  // files of the answers so far, where there are any. The store takes the
  // records only from an intent that failed or was cancelled, and marks the
  // row in the same write: the mark is what tells the loop that this launch
  // starts the intent over, and it stays until a loop has claimed.
  world.startOver = ({ jobs: nextJobs = [], answers: nextAnswers = [], starter = RESUMER } = {}) =>
    startAgain({
      startOver: true,
      nextJobs,
      nextAnswers,
      starter,
      captured: (before) => ({
        nativeRecords: null,
        ...((before.answerAttachments ?? []).length > 0
          ? {
              answerAttachments: [],
              ifAttachmentRevision: Number(before.attachmentRevision ?? 0),
            }
          : {}),
      }),
    });

  const runtime = (payload) => {
    if (!NATIVE_COMMANDS.includes(payload.command)) {
      throw new Error(`the loop of a native intent sent ${payload.command}`);
    }
    const prepares = PREPARE_COMMANDS.includes(payload.command);
    if (prepares) {
      world.callbackNames.set(payload.callbackId, 'native-prepare-cb');
    } else {
      world.callbackNames.set(payload.callbackId, `native-turn-${turnsDispatched}-cb`);
      turnsDispatched += 1;
    }
    if (world.jobs.length === 0) throw new Error(`no result is scripted for ${payload.command}`);
    const next = world.jobs.shift();
    if (typeof next === 'function') return next(payload, world);
    // The job runs in the background and reports through its callback. A
    // prepare that reports a prepared workspace has recorded it by then.
    later(async () => {
      if (prepares && next?.ok === true) await leavePrepared();
      await world.deliver(payload.callbackId, JSON.stringify(next));
    });
    return { ok: true, accepted: true, callbackId: payload.callbackId };
  };

  // The calls of the loop to the store that a test lets fail, each once.
  const failures = [];
  world.failStore = (
    method,
    {
      when = () => true,
      error = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }),
    } = {},
  ) => {
    failures.push({ method, when, error });
  };
  const failing = (method, input) => {
    const index = failures.findIndex((entry) => entry.method === method && entry.when(input));
    if (index < 0) return;
    const [{ error }] = failures.splice(index, 1);
    throw error;
  };

  world.deps = {
    // A gate is answered once its callback is bound, as a member would after
    // the gate shows on the page.
    store: {
      ...store,
      updateExecution: async (input) => {
        world.writes.push(input);
        return store.updateExecution(input);
      },
      listStages: async (id) => {
        failing('listStages', id);
        return store.listStages(id);
      },
      writeNativeStages: async (input) => {
        world.stageWrites.push(input);
        failing('writeNativeStages', input);
        return store.writeNativeStages(input);
      },
      setGateCallbackId: async (input) => {
        const bound = await store.setGateCallbackId(input);
        if (bound) {
          world.gates.push(input.humanTaskId);
          world.callbackNames.set(input.callbackId, `await-${input.humanTaskId}`);
          const next = world.answers.shift();
          if (typeof next === 'function') later(() => next(bound, world));
          else if (next) later(() => world.answer(input.humanTaskId, next));
        }
        return bound;
      },
    },
    loadPlan: async () => {
      throw new Error('a native execution loads no stage plan');
    },
    invokeRuntime: async (payload, sessionId, target) => {
      world.invokes.push({ payload, sessionId, target });
      world.reached.push(payload.command);
      return runtime(payload);
    },
    // Answers as the shared stop does (runtime-session.js): it never throws.
    stopSession: async (sessionId) => {
      world.stops.push(sessionId);
      world.reached.push('stop');
      return { stopped: true };
    },
    broadcast: async (_intentId, payload) => {
      world.broadcasts.push(payload);
    },
    releaseCallback: async (callbackId, result) => {
      world.released.push({ callbackId, result });
    },
    readNativeExecution: async () => world.flag,
  };
  return world;
};

// A durable context that runs every operation once and never replays, for the
// tests of the control flow. Callbacks and timers are in the hands of the
// test. It records the name of every operation, so that a test can hold that
// each one is its own durable identity. A step that names a retry strategy is
// tried again as the strategy says, without the wait in between; a step that
// names none fails at its first throw.
export const directCtx = (world) => {
  const names = [];
  // What each step answered, by its name: what a durable execution would
  // keep as the result of that operation.
  const results = new Map();
  const callbacks = new Map();
  const timers = new Map();
  world.deliver = async (callbackId, body) => {
    const callback = callbacks.get(callbackId);
    if (!callback) throw new Error(`no callback ${callbackId}`);
    callback.resolve(body);
  };
  world.failCallback = async (callbackId, message) => {
    const callback = callbacks.get(callbackId);
    if (!callback) throw new Error(`no callback ${callbackId}`);
    callback.reject(new Error(message));
  };
  const ctx = {
    names,
    results,
    callbacks,
    timers,
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    step: async (name, fn, options) => {
      names.push(name);
      for (let attempt = 1; ; attempt += 1) {
        try {
          const result = await fn();
          results.set(name, result);
          return result;
        } catch (error) {
          if (!options?.retryStrategy?.(error, attempt).shouldRetry) throw error;
        }
      }
    },
    createCallback: async (name, options) => {
      names.push(name);
      const callbackId = `cb-${name}`;
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => {});
      callbacks.set(callbackId, { name, options, resolve, reject });
      return [promise, callbackId];
    },
    // A timer the test fires by name; one nobody fires never ends.
    wait: (name, duration) => {
      names.push(name);
      return new Promise((resolve) => {
        timers.set(name, { duration, fire: () => resolve() });
      });
    },
    promise: {
      race: async (name, promises) => {
        names.push(name);
        return Promise.race(promises);
      },
    },
  };
  return ctx;
};

// Wait until `read` returns something, for a state another task brings about.
export const eventually = async (read, { timeoutMs = 5000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('the awaited state did not come');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
