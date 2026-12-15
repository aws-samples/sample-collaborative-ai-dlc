// The loop of a native intent: an execution with `engine: "native"`, which a
// methodology's own tooling runs in a coding CLI instead of the platform's
// stage engine (docs/development/native-execution-plan.md).
//
//   1. PREPARE — `native-prepare-start`: the workspace, the checkouts and the
//                install of the methodology. Accept-then-callback, as init-ws.
//   2. TURNS   — `native-turn-start`, one run of the coding CLI each. The loop
//                acts on how a turn ended and on nothing else:
//                  waiting          a gate with the turn's message and the
//                                   questions it reported; the answer of a
//                                   member starts the next turn
//                  continue         the next turn, up to a limit in a row
//                  done             the intent succeeded
//                  failed           the intent failed, with the reason
//                  needs-attention  a gate that says what was found
//
// RESUME — an intent that failed is started again by a member, in a new durable
// execution of this loop. Its workspace is there, so prepare finds it and a
// turn follows: a `resume`, which carries on from the records of the
// methodology, once a turn of the intent has ended with work in those records,
// and the first turn again until then, because the request of the member has
// then not reached a workflow yet. The row says which: the loop marks it when a
// turn reports that the work has begun.
//
// START OVER — an intent that failed or was cancelled is started over by a
// member, in a new durable execution of this loop as well. Start has taken the
// records of the workspace off the row, so prepare sets it up anew, and the
// first turn runs with the request of the intent. Start marks the row for it,
// since a cancelled intent has no run on its row to tell a start over from a
// first start. The loop takes the mark off with its claim; until then the
// intent is one to start over, also when it is launched again because no loop
// came.
//
// STAGES — a turn can report how far its methodology is: its phases and their
// stages, each in a state. The loop writes that as the stage rows of the
// intent and as the plan on its row, after the turn and before it acts on how
// the turn ended. They are for the pages alone: the loop decides nothing from
// them, and the next report makes them anew.
//
// This module knows no methodology: no file, state, command or message format
// of one. It works with what a turn reports (D83).
//
// REPLAY DISCIPLINE, as in index.js: every side effect lives inside
// ctx.step(...). The names of this module's own operations start with
// `native-`. The helpers it shares with the stage engine name theirs after the
// key they are given, which starts with `native-` as well: `retire-grant-native-…`
// (grant-retirement.js) and `gate-…-native-gate-<n>` (awaitEngineGate). Names
// carry the number of the turn or of the gate, so that each one is its own
// durable identity. The name and the order of an operation are part of what an
// execution in progress replays: change neither.
//
// OWNERSHIP: every write of the loop is conditional on the run id it claimed.
// Cancel may arrive while a turn runs; it removes the run id, so nothing the
// loop does afterwards lands, and the loop ends without a further write. A
// loop claims only the launch it was invoked for: Start names a new durable
// execution on the row with every launch, so the loop of an earlier launch
// that wakes up late writes nothing.

import { randomUUID } from 'node:crypto';
import { JitterStrategy, createRetryStrategy } from '@aws/durable-execution-sdk-js';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  answeredNativeGate,
  nativeGatePrompt,
  nativeGateQuestions,
  nativeGateReply,
  nativeTurnGate,
  readNativeGateAnswer,
} from '../shared/native-gate.js';
import { nativeMethodologyName } from '../shared/native-methodology.js';
import {
  NATIVE_TURN,
  nativeCurrentStage,
  nativePlanOf,
  nativeStageRows,
  nativeStageWrites,
  readNativeProgress,
  shownNativeProgress,
} from '../shared/native-progress.js';
import { intentSessionIdFor } from '../shared/runtime-session-ids.js';
import {
  GATEWAY_GRANT_RETIREMENT_FAILURE,
  GatewayGrantRetirementExhaustedError,
  retireGrantDurably,
} from './grant-retirement.js';
import { awaitEngineGate } from './section.js';

const logger = new Logger({ persistentKeys: { component: 'v2-orchestrator', module: 'native' } });

const nowIso = () => new Date().toISOString();

// How many turns may follow each other without a member: a turn that ended
// with work left and no question starts the next one, and after this many in a
// row the loop asks before it goes on. It guards against a run that says it is
// working although it asked something, and against a runaway.
export const NATIVE_CONTINUE_LIMIT = 5;

// The workspace is prepared within the bounds of init-ws: a clone is not
// known to be small. A turn has the time of a platform stage.
const PREPARE_CALLBACK_TIMEOUT = { hours: 2 };
const TURN_CALLBACK_TIMEOUT = { hours: 8 };
// The job of the runtime beats every minute, so a session that died shows
// here in minutes instead of hours.
const CALLBACK_HEARTBEAT_TIMEOUT = { minutes: 15 };
// While a job runs, the loop marks the execution as alive this often. A turn
// writes nothing on the intent's row until it ends, and the pages call an
// intent without activity for 30 minutes stalled. The mark is conditional on
// the run still being this loop's, so it is also where a cancel shows.
const ALIVE_SECONDS = 300;

// A stop of the session has to be seen to land (stopSessionOf). One that is
// not confirmed is tried again: 5s doubling to a 60s cap over 8 attempts, two
// to four minutes with half jitter, which outlasts an API that throttles.
const SESSION_STOP_RETRY = createRetryStrategy({
  maxAttempts: 8,
  initialDelay: { seconds: 5 },
  maxDelay: { seconds: 60 },
  backoffRate: 2,
  jitter: JitterStrategy.HALF,
});
// What the failure of a job says when its session could not be stopped.
const SESSION_NOT_STOPPED =
  'the session of the agent could not be stopped, so a job may still be running in its workspace';

const DURABLE_EXECUTION_TIMEOUT_SECONDS = () =>
  Number(process.env.DURABLE_EXECUTION_TIMEOUT_SECONDS || 31622400);

const RESULT_WAITING = 'waiting';
const RESULT_CONTINUE = 'continue';
const RESULT_DONE = 'done';
const RESULT_NEEDS_ATTENTION = 'needs-attention';

// The one choice a gate offers beside a reply in free text when the loop
// stopped by itself: the next turn carries on unattended, where the words of
// the platform count as nobody's answer.
const CONTINUE_OPTION = Object.freeze({
  label: 'Continue',
  description: 'The agent carries on from where it stopped. Nothing is approved on your behalf.',
});

const CONTINUE_OR_REPLY =
  'Choose Continue to let the agent carry on from where it stopped, or reply with what it should do.';

const isConditionFailure = (error) => error?.name === 'ConditionalCheckFailedException';

// An image without the command answers HTTP 400, which AgentCore raises as
// RuntimeClientError instead of returning the body (see initWorkspace).
const isUnknownCommandError = (error) =>
  error?.name === 'RuntimeClientError' && /\(400\)/.test(error?.message ?? '');

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

const lastMessage = (message) => (message ? `Its last message:\n\n${message}` : null);

const paragraphs = (...parts) => parts.filter(Boolean).join('\n\n');

// What prepare installed, in the words of the timeline. The host prints what
// the result names: the methodology by its name, its version, and where its
// first source came from.
const installSummary = (methodology) => {
  const name = nativeMethodologyName(methodology.id);
  const version = methodology.version ? ` ${methodology.version}` : '';
  const sources = Array.isArray(methodology.sources) ? methodology.sources : [];
  const [own] = sources;
  const commit = typeof own?.commit === 'string' ? own.commit.slice(0, 8) : '';
  const from = own?.repository ? ` from ${own.repository}${commit ? ` at ${commit}` : ''}` : '';
  const further =
    sources.length > 1
      ? `, with ${plural(sources.length - 1, 'further source', 'further sources')}`
      : '';
  return `${name}${version} ${methodology.reused ? 'is installed' : 'installed'}${from}${further}`;
};

const decodeCallback = (raw) => {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const RETIRED = Symbol('retired');

// A write that is conditional on the run: false when the condition failed,
// which means the run is no longer this loop's.
const owned = async (write) => {
  try {
    await write();
    return true;
  } catch (error) {
    if (isConditionFailure(error)) return false;
    throw error;
  }
};

// A write that moves the row to a status, conditional on the run. True when
// it landed: in this attempt, or in an earlier attempt of the same step whose
// result was not recorded. A step can run twice, and its second attempt then
// fails the condition that its first one made untrue; that is no retirement.
const landed = async (run, status, write) => {
  if (await owned(write)) return true;
  const row = await run.store.getExecution(run.executionId, { consistentRead: true });
  return row?.status === status && (row.orchestratorRunId ?? null) === run.runId;
};

const live = async (run, payload) => {
  try {
    await run.deps.broadcast?.(run.intentId, {
      intentId: run.intentId,
      projectId: run.projectId,
      ...payload,
    });
  } catch {
    /* live fan-out is best-effort; the stored state and the refetch are truth */
  }
};

const record = async (run, type, summary) => {
  try {
    await run.store.appendEvent?.({
      executionId: run.executionId,
      type,
      actor: 'orchestrator',
      summary,
    });
  } catch {
    /* events are best-effort telemetry */
  }
};

// A timeline event and its live hint, in one step: a replay appends nothing
// twice, and a replayed hint only makes a page read again.
const emit = (run, stepName, type, summary, payload) =>
  run.ctx.step(stepName, async () => {
    await record(run, type, summary);
    await live(run, { ...payload, summary });
  });

const note = (type) => ({ action: 'agent.note', noteType: type });

// What the loop answers when the run is no longer its own.
const retired = (run) => ({ ok: false, reason: 'retired', intentId: run.intentId });

// The condition that the row still names the launch of this loop. A loop
// that Start invoked before it named the launch has none, and claims as it did.
const ofLaunch = (run) => (run.launch ? { ifDurableExecutionName: run.launch } : {});

const fail = async (run, reason, detail = null) => {
  const message = detail ? `${reason}: ${detail}` : reason;
  const written = await run.ctx.step('native-fail', () =>
    landed(run, 'FAILED', () =>
      run.store.updateExecution({
        executionId: run.executionId,
        projectId: run.projectId,
        status: 'FAILED',
        startedAt: run.meta.startedAt,
        completedAt: nowIso(),
        failureReason: message,
        failure: { code: reason, message: detail ?? reason },
        pendingHumanTaskId: null,
        // Without a claim the row is as Start left it, or it is not ours.
        ...(run.runId
          ? { ifOrchestratorRunId: run.runId }
          : { fromStatus: 'CREATED', ...ofLaunch(run) }),
      }),
    ),
  );
  if (!written) {
    logger.info('a native run that is no longer the owner skipped its failure', { reason });
    return retired(run);
  }
  await emit(run, 'native-fail-event', 'v2.execution.failed', message, {
    action: 'agent.execution',
    status: 'FAILED',
  });
  return { ok: false, reason, detail };
};

// Mark the execution as alive: a write of nothing but what `marks` holds,
// conditional on the run.
const stillOwned = (run, marks = {}) =>
  owned(() =>
    run.store.updateExecution({
      executionId: run.executionId,
      ifOrchestratorRunId: run.runId,
      ...marks,
    }),
  );

// Wait for the callback of a job, and mark the execution as alive while it
// runs. Returns { raw }, { error } when the callback failed or timed out, or
// RETIRED when the run stopped being this loop's.
const awaitJob = async (run, key, done) => {
  const { ctx } = run;
  // The callback in a form the race can tell from its timer. The timer
  // resolves to nothing, and so does a callback that was completed without a
  // body, which the service allows: read as the timer, it would win every
  // further race at once and the loop would never suspend again.
  const reported = done.then((raw) => ({ raw: raw ?? null }));
  // A failed callback is taken from the race; nothing else waits for it.
  reported.catch(() => {});
  for (let tick = 0; ; tick += 1) {
    let winner;
    try {
      // Both come from durable promises, so the race is replay-safe.
      winner = await ctx.promise.race(`native-${key}-wait-${tick}`, [
        reported,
        ctx.wait(`native-${key}-timer-${tick}`, { seconds: run.aliveSeconds }),
      ]);
    } catch (error) {
      return { error };
    }
    if (winner) return winner;
    const alive = await ctx.step(`native-${key}-alive-${tick}`, () => stillOwned(run));
    if (!alive) return RETIRED;
  }
};

// Send a job to the runtime. Returns its accept or its refusal; throws when
// the dispatch could not be sent at all.
const dispatchJob = (run, key, payload, gatewayGrantId) =>
  run.ctx.step(`native-${key}-dispatch`, async () => {
    try {
      return await run.invokeRuntime(payload, run.sessionId, { gatewayGrantId });
    } catch (error) {
      // No retry makes an image know a command: answer at once.
      if (!isUnknownCommandError(error)) throw error;
      return {
        ok: false,
        reason: 'native_runtime_unsupported',
        detail: 'the image of the runtime does not know this command',
      };
    }
  });

// What a stop answers when no job can be left in the session: it was stopped,
// it was not there, or the intent has no runtime to stop one in
// (shared/runtime-session.js, which answers and never throws).
const sessionIsDown = (outcome) =>
  outcome?.stopped === true || outcome?.notFound === true || outcome?.skipped === true;

// Stop the session of the intent in the step `name`, and see the stop land.
// The job in it has no deadline of its own, and the intent is about to be
// given up as failed: a job that is left works on in its workspace, with
// nobody waiting for it. A stop that is not confirmed fails the step, so the
// service tries it again (SESSION_STOP_RETRY). Every attempt first asks that
// the run is still this loop's: a run that was retired leaves the session to
// whoever retired it, and the failure it reports next is not written. Returns
// true when the session is down, RETIRED when the run was no longer this
// loop's and the session was left alone, and false when the session could not
// be stopped in any attempt; the failure of a job then says so (unstopped).
const stopSessionOf = async (run, name) => {
  try {
    const { stopped } = await run.ctx.step(
      name,
      async () => {
        if (!(await stillOwned(run))) return { stopped: false };
        const outcome = await run.stopSession(run.sessionId);
        if (!sessionIsDown(outcome)) {
          throw new Error(outcome?.error ?? 'the stop of the session was not confirmed');
        }
        return { stopped: true };
      },
      { retryStrategy: SESSION_STOP_RETRY },
    );
    return stopped ? true : RETIRED;
  } catch (error) {
    logger.error('the session of a native job could not be stopped', {
      code: 'NATIVE_SESSION_STOP_FAILED',
      step: name,
      error: error?.cause?.name ?? error?.name ?? 'Error',
    });
    return false;
  }
};

// The detail of a job's failure, with the word that its session still stands.
const unstopped = (detail, stopped) => {
  if (stopped) return detail;
  return detail ? `${detail} (${SESSION_NOT_STOPPED})` : SESSION_NOT_STOPPED;
};

// What a job that was accepted comes to: its result, a failure in the job's
// own shape, or RETIRED.
const jobOutcome = async (run, { key, failure }, done) => {
  const waited = await awaitJob(run, key, done);
  if (waited === RETIRED) return RETIRED;
  if (waited.error) {
    // A timeout, a heartbeat that stopped, or an explicit failure of the
    // callback: what is left of the job must not run beside what comes next.
    const stopped = await stopSessionOf(run, `native-${key}-stop`);
    return {
      ok: false,
      reason: `${failure}_callback_failed`,
      detail: unstopped(waited.error?.message ?? String(waited.error), stopped),
    };
  }
  return decodeCallback(waited.raw) ?? { ok: false, reason: `${failure}_result_invalid` };
};

// One job of the runtime: dispatch, wait for its callback, retire its grant.
// Returns the result of the job, a failure in the job's own shape
// ({ ok: false, reason, detail }), or RETIRED.
const runJob = async (run, job) => {
  const { ctx, grantRetirement } = run;
  const { key, failure, timeout, payload } = job;
  const [done, callbackId] = await ctx.createCallback(`native-${key}-cb`, {
    timeout,
    heartbeatTimeout: CALLBACK_HEARTBEAT_TIMEOUT,
  });
  // The job uses the grant of its dispatch until it completes the callback:
  // the jti is memoized for the dispatch, so a re-driven dispatch signs the
  // same one, and retired once the callback is in (see initWorkspace).
  const gatewayGrantId = grantRetirement
    ? await ctx.step(`native-${key}-grant-id`, async () => randomUUID())
    : null;
  const retireGrant = async (outcome, cause) => {
    if (!gatewayGrantId) return;
    const retiredGrant = await retireGrantDurably(ctx, grantRetirement, {
      stepKey: `native-${key}`,
      grant: { grantId: gatewayGrantId, executionId: run.executionId, outcome },
    });
    if (!retiredGrant) {
      throw new GatewayGrantRetirementExhaustedError(gatewayGrantId, cause ? { cause } : {});
    }
  };
  let dispatch;
  try {
    dispatch = await dispatchJob(run, key, { ...payload, callbackId }, gatewayGrantId);
  } catch (error) {
    // The dispatch brought no answer. The runtime starts a job before it
    // answers, so one may be running all the same.
    const stopped = await stopSessionOf(run, `native-${key}-unanswered`);
    await retireGrant('error', error);
    return {
      ok: false,
      reason: `${failure}_dispatch_failed`,
      detail: unstopped(error?.message ?? null, stopped),
    };
  }
  // The accept only says that the job started. A refusal fails here: the
  // other job of the workspace is running, the heartbeat channel is not
  // there, or the runtime answered with an error of its own.
  const refused = !dispatch || dispatch.ok === false || dispatch.error;
  const result = refused
    ? {
        ok: false,
        reason: dispatch?.reason ?? `${failure}_dispatch_failed`,
        detail: dispatch?.detail ?? dispatch?.error ?? null,
      }
    : await jobOutcome(run, job, done);
  await retireGrant(result === RETIRED || result.ok === false ? 'error' : 'returned');
  return result;
};

// A gate the loop words itself: one question that holds the text, with the
// options beside a reply in free text.
const textGate = (text, options = []) => ({
  questions: nativeGateQuestions(text, options),
  message: null,
  prompt: nativeGatePrompt(text),
  count: 1,
});

// Open a gate and wait for its answer. Returns the answer: what it says (see
// readNativeGateAnswer) as `read`, and as `files` the gate itself when files
// came with it, which the turn of the answer names to the runtime. Null for
// an answer that does not fit the gate, or RETIRED when the gate was
// superseded: a cancel, or a run that is no longer this loop's.
const ask = async (run, { gate, eventType, eventSummary }) => {
  const index = run.gates;
  run.gates += 1;
  const outcome = await awaitEngineGate(
    run.ctx,
    {
      store: run.store,
      ids: { executionId: run.executionId, intentId: run.intentId, projectId: run.projectId },
      runId: run.runId,
      releaseCallback: run.deps.releaseCallback,
      // The gate is announced inside the step that opens it, once it is
      // there: the timeline says that the run waits, and the pages read the
      // new status. Before, a page that read at once would not find the gate.
      broadcast: async (_intentId, payload) => {
        await live(run, payload);
        if (payload?.action !== 'agent.question') return;
        await record(run, eventType, eventSummary);
        await live(run, { action: 'agent.execution', status: 'WAITING' });
      },
    },
    {
      name: `native-gate-${index}`,
      kind: 'question',
      prompt: gate.prompt,
      questions: gate.questions,
      message: gate.message,
      stageLabel: 'Question',
      // The loop reads the answer, the questions it answers and the names of
      // its files; the step that reads the gate back holds no more.
      keep: answeredNativeGate,
    },
  );
  if (outcome.superseded) return RETIRED;
  const read = readNativeGateAnswer(outcome.gate, outcome.gate.answer);
  if (!read) return null;
  const attached = Array.isArray(outcome.gate.attachments) && outcome.gate.attachments.length > 0;
  return { read, files: attached ? outcome.gate.humanTaskId : null };
};

// The turn of an answer: the words of the member, and the gate whose files
// came with them. The runtime finds those files on the row and tells the run
// which ones belong to this answer.
const answerTurn = (reply, { files }) => ({
  kind: 'answer',
  reply,
  ...(files ? { gate: files } : {}),
});

// Ask until an answer can be read. The answer route refuses one that does
// not fit, so a second round is for a row that was written another way.
const askUntilRead = async (run, asked) => {
  let answered = await ask(run, asked);
  while (answered === null) {
    answered = await ask(run, {
      ...asked,
      gate: {
        ...asked.gate,
        message: paragraphs('The answer could not be read. Answer again.', asked.gate.message),
      },
    });
  }
  return answered;
};

// The loop stopped by itself and leaves the intent to a member: a gate that
// says why, with Continue beside a reply in free text.
const askForAttention = (run, why, text) =>
  askUntilRead(run, {
    gate: textGate(text, [CONTINUE_OPTION]),
    eventType: 'v2.native.attention',
    eventSummary: `The run needs a member: ${why}`,
  });

// Claim the run before any other write. Start invokes the loop once for each
// launch, and the row names the durable execution of its last launch, so there
// is one loop per intent: the conditions keep an invocation from taking a run
// that has moved on, and from taking a launch that is not its own. A claim
// that runs twice claims again. Returns the run id, or null.
const claimRun = (run) =>
  run.ctx.step('native-claim', async () => {
    const token = `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const startedAt = nowIso();
    const expiresAt = new Date(
      Date.parse(startedAt) + DURABLE_EXECUTION_TIMEOUT_SECONDS() * 1000,
    ).toISOString();
    try {
      const updated = await run.store.updateExecution({
        executionId: run.executionId,
        orchestratorRunId: token,
        orchestratorStartedAt: startedAt,
        orchestratorExpiresAt: expiresAt,
        fromStatus: 'CREATED',
        ...ofLaunch(run),
        ...claimed(run),
      });
      return updated?.orchestratorRunId ?? token;
    } catch (error) {
      if (isConditionFailure(error)) return null;
      throw error;
    }
  });

// ── RESUME AND START OVER ────────────────────────────────────────────────────
// What a loop does first when an earlier run of the intent has ended. These
// operations exist only in the execution of a resume or of a start over, so
// the first start of an intent replays as it did.

// What the launch of this loop follows: nothing, for the first start of an
// intent; a run that failed and is resumed; or an attempt that a member gave
// up to start the intent over. Each names its operations after itself.
const RESUMED = Object.freeze({
  step: 'native-resumed-event',
  type: 'v2.native.resumed',
  summary: 'Run resumed',
  stop: 'native-resume-stop',
  grants: 'native-resume-grants',
  since: ' since it was resumed',
});
const STARTED_OVER = Object.freeze({
  step: 'native-started-over-event',
  type: 'v2.native.startedOver',
  summary: 'Run started over',
  stop: 'native-start-over-stop',
  grants: 'native-start-over-grants',
  since: ' since it was started over',
});
// Start marks the row of a start over. A run that failed left its id on the
// row, and a first start finds neither.
const launchFollows = (meta) => {
  if (meta.nativeStartOver === true) return STARTED_OVER;
  return meta.orchestratorRunId ? RESUMED : null;
};

// What the claim of a run writes beside the run: the mark of a start over
// goes off the row with the claim of the loop that begins it. From then on
// the row names a run, and a launch that follows is a resume.
// With the mark the store takes off the row what the attempt before left of
// its progress: its plan, and the stage it was at (shared/v2-process-store.js).
const claimed = (run) => (run.again === STARTED_OVER ? { nativeStartOver: null } : {});

// The command that prepares the workspace. A launch that follows a run can
// find a workspace in which runs of the coding CLI have written, without a
// record of its checkouts: prepare then has to empty it before it clones
// (commands/native-prepare.js in the runtime). The loop asks for that under a
// name that only a runtime that empties knows. An image from before answers
// that it does not know the command, and nothing is removed or cloned there:
// it would remove the checkouts alone, through whatever a run left in the
// place of their directories. A first start finds a workspace that no run has
// written in, and a workspace with its record is left as it is, so both keep
// the name every image knows.
const PREPARE = 'native-prepare-start';
const PREPARE_ANEW = 'native-prepare-anew-start';
const prepareCommand = (run) => (run.again && !run.meta.nativeWorkspace ? PREPARE_ANEW : PREPARE);

// Who started the intent again, on the timeline: the member Start recorded.
const announceAgain = (run) =>
  emit(
    run,
    run.again.step,
    run.again.type,
    run.meta.starterName ? `${run.again.summary} by ${run.meta.starterName}` : run.again.summary,
    note(run.again.type),
  );

// A session of its own for the run that starts again. The session of the run
// that ended can still hold a job of it: one whose dispatch was not answered,
// or one of a loop that died. Nothing waits for that job, and it holds the
// workspace. A session also keeps the image it started with, so a fix that was
// deployed since would not reach the run. The workspace and the conversation
// are on the storage and outlive the session. A start over needs the same:
// its prepare empties the workspace, and a job of the attempt before must not
// work in it meanwhile. What holds that is the runtime: prepare and a turn of
// one execution share a reservation, and a process of the intent ends with
// the job that launched it. So where no stop lands, a job that is left
// refuses the prepare of this run, and nothing is emptied beside it. Then the
// clock of the grants, as the stage engine waits for it after a relaunch: the
// run that ended may have had its grants retired up to this second, and a
// grant of this run must not be born retired. A read that fails only risks a
// refused grant.
const freshSession = async (run) => {
  // The stop is the one of a job that failed (stopSessionOf): only the run
  // that owns the intent stops its session, since a loop that a cancel or a
  // later launch has retired would stop the session of that one, and the stop
  // is tried again until it lands. A session that no attempt could stop does
  // not keep the intent failed: a job that is left in it refuses the one of
  // this run, which says so.
  if ((await stopSessionOf(run, run.again.stop)) === RETIRED) return RETIRED;
  if (!run.grantRetirement || typeof run.deps.awaitGrantIssuance !== 'function') return null;
  await run.ctx.step(run.again.grants, async () => {
    try {
      const { waitedMs } = await run.deps.awaitGrantIssuance(run.executionId);
      return { waitedMs };
    } catch (error) {
      logger.warn('gateway execution retirement could not be read', {
        code: 'GATEWAY_GRANT_RETIREMENT_UNAVAILABLE',
        error: error?.name ?? 'Error',
      });
      return { waitedMs: 0 };
    }
  });
  return null;
};

// ── THE STAGES ───────────────────────────────────────────────────────────────
// The stage rows of the intent and the plan on its row, from what a turn
// reported (shared/native-progress.js). The methodology says how far each of
// its stages is. The host adds what only it knows: a stage that is in
// progress runs while a turn runs, waits for a member while the run waits at
// a gate, and failed when the turn failed.

// What a turn says of the progress, as the host takes it: the tree, null for
// one that it cannot show, and nothing where the turn said none. A runtime
// from before this change says none.
const reportedProgress = (result) =>
  result.progress === undefined ? undefined : readNativeProgress(result.progress);

// The stage rows that a write of the stages works on. With a report, every
// row there is: the report says what is due, and the rows say which of that
// differs. Without one, the rows of the stages that the plan on the row runs,
// which are the rows a page is given: a row of any other stage is of a plan
// before, and is left as it is.
const stageRowsOf = async (run, reported) => {
  const rows = await run.store.listStages(run.executionId);
  if (reported) return rows;
  const meta = await run.store.getExecution(run.executionId, { consistentRead: true });
  return shownNativeProgress(meta, rows).stages;
};

// Bring the rows of the intent to what is due at this point of a turn, and
// the plan to the one of the report. Only what differs is written, so a step
// that runs twice writes once. No row is deleted: the plan says which rows
// are the stages of the intent, and a page is given no other. A report that
// cannot be shown so takes the plan away: the pages then show the intent
// without its stages, and not the stages of an earlier turn as if they were
// the newest. Returns whether anything was written; false as well for a run
// that is no longer this loop's, which the write that follows finds. The rows
// are for the pages alone, so a write that fails ends nothing: the intent
// goes on, and the next report brings the rows up to date.
const writeStages = async (run, turn, progress) => {
  const { executionId, store } = run;
  try {
    const reported = progress !== undefined;
    const rows = await stageRowsOf(run, reported);
    const due = progress === null ? [] : nativeStageRows({ executionId, progress, rows, turn });
    const stages = nativeStageWrites(rows, due);
    if (!reported && stages.length === 0) return false;
    return await owned(() =>
      store.writeNativeStages({
        executionId,
        ifOrchestratorRunId: run.runId,
        stages,
        // Without a report the plan and the place of the intent stay.
        ...(reported
          ? { nativePlan: progress && nativePlanOf(progress), ...nativeCurrentStage(due) }
          : {}),
      }),
    );
  } catch (error) {
    logger.error('the stage rows of a native intent could not be written', {
      code: 'NATIVE_STAGES_NOT_WRITTEN',
      turn,
      error: error?.name ?? 'Error',
    });
    return false;
  }
};

// Whether the next turn follows a turn without a member in between.
const goesOn = (result, state) =>
  result.result === RESULT_CONTINUE && state.continues < NATIVE_CONTINUE_LIMIT;

// What the host knows of a turn that ended.
const endOf = (result, state) => {
  if (result.ok !== true) return NATIVE_TURN.FAILED;
  if (result.result === RESULT_DONE) return NATIVE_TURN.DONE;
  return goesOn(result, state) ? NATIVE_TURN.GOES_ON : NATIVE_TURN.WAITS;
};

// After turn `index`: its report becomes the rows and the plan, in one step
// of its own, before the loop acts on how the turn ended. A report that
// cannot be shown is said on the timeline once, until one can be shown again,
// and only by the run that took the stages away for it: a run that is no
// longer the owner of the intent wrote nothing, and says nothing.
const stagesAfter = async (run, index, result, state) => {
  const progress = reportedProgress(result);
  const { written } = await run.ctx.step(`native-turn-${index}-stages`, async () => {
    const wrote = await writeStages(run, endOf(result, state), progress);
    if (wrote) await live(run, { action: 'agent.stage' });
    return { written: wrote };
  });
  if (progress === undefined) return;
  if (progress !== null) {
    state.unread = false;
    return;
  }
  if (!written || state.unread) return;
  state.unread = true;
  await emit(
    run,
    `native-turn-${index}-stages-event`,
    'v2.native.progressUnread',
    'The progress of the run could not be read, so its stages are not shown',
    note('v2.native.progressUnread'),
  );
};

// ── 1. PREPARE ───────────────────────────────────────────────────────────────
// Returns null when the workspace is prepared and the intent is running, and
// what the loop answers otherwise.
const prepare = async (run) => {
  const { ctx, executionId, intentId, projectId, meta } = run;
  const repositories = (meta.repos ?? []).length;
  await emit(
    run,
    'native-prepare-event',
    'v2.workspace.initializing',
    `Preparing the workspace (${plural(repositories, 'repository', 'repositories')})…`,
    { action: 'agent.workspace', state: 'INITIALIZING' },
  );
  if (run.again && (await freshSession(run)) === RETIRED) return retired(run);
  const prepared = await runJob(run, {
    key: 'prepare',
    failure: 'native_prepare',
    timeout: PREPARE_CALLBACK_TIMEOUT,
    payload: {
      command: prepareCommand(run),
      projectId,
      intentId,
      executionId,
      orchestratorRunId: run.runId,
    },
  });
  if (prepared === RETIRED) return retired(run);
  if (prepared.ok !== true) {
    return fail(run, prepared.reason ?? 'native_prepare_failed', prepared.detail ?? null);
  }
  const running = await ctx.step('native-mark-running', async () => {
    const marked = await landed(run, 'RUNNING', () =>
      run.store.updateExecution({
        executionId,
        projectId,
        status: 'RUNNING',
        fromStatus: 'CREATED',
        ifOrchestratorRunId: run.runId,
        startedAt: meta.startedAt,
        // Files with an answer are offered and taken for the run whose
        // runtime said that it puts them into the workspace, as for a
        // platform intent (shared/intent-attachment-keys.js). An image from
        // before that says nothing, and its run takes none.
        gateAttachmentsRunId: prepared.gateAttachments === true ? run.runId : null,
      }),
    );
    if (marked) await live(run, { action: 'agent.execution', status: 'RUNNING' });
    return marked;
  });
  // The run was cancelled while its workspace was prepared: nothing more is
  // said on its timeline.
  if (!running) return retired(run);
  await emit(
    run,
    'native-prepared-event',
    'v2.workspace.initialized',
    prepared.reused ? 'Workspace ready' : 'Workspace prepared',
    { action: 'agent.workspace', state: 'INITIALIZED' },
  );
  if (prepared.methodology?.id) {
    await emit(
      run,
      'native-installed-event',
      'v2.native.installed',
      installSummary(prepared.methodology),
      note('v2.native.installed'),
    );
  }
  return null;
};

// Before every turn: the run is still this loop's, and native execution is
// still switched on. Returns true when the turn may start, false when it has
// to wait until the next round, and RETIRED. The write that asks for the run
// also marks on the row that the work of the intent has begun, once a turn
// has reported it: a resume reads the mark. A run that ends between that turn
// and this write leaves no mark, and its resume runs the first turn again,
// which carries on work it finds.
const mayStartTurn = async (run, state) => {
  const check = run.checks;
  run.checks += 1;
  const mark = state.begun && !state.marked;
  const begin = await run.ctx.step(`native-begin-${check}`, async () => {
    if (!(await stillOwned(run, mark ? { nativeBegun: true } : {}))) return { retired: true };
    const enabled = (await run.deps.readNativeExecution?.()) === 'enabled';
    // A turn is about to run: the stage that waited for a member, or that
    // failed with the turn before, is worked on again. Or no turn starts, and
    // the run waits at a gate with the stage it had in progress.
    await writeStages(run, enabled ? NATIVE_TURN.BEGINS : NATIVE_TURN.WAITS);
    if (enabled) await live(run, { action: 'agent.execution', status: 'RUNNING' });
    return { enabled };
  });
  if (begin.retired) return RETIRED;
  if (mark) state.marked = true;
  if (begin.enabled) return true;
  // Switched off, no new turn starts. The one that is due waits behind a
  // gate, and nothing of the intent is lost: whatever the answer says, the
  // turn that was due is the one that runs.
  const answered = await askForAttention(
    run,
    'native execution is switched off',
    paragraphs(
      'Native execution is switched off for this platform, so the agent was not started again.',
      'Choose Continue once an administrator has switched it on.',
      // The turn that was due runs as it was: what is sent here does not
      // reach it, and a file would lie among the files of the intent unsaid.
      'A reply or a file that is sent here is not passed on to the agent.',
    ),
  );
  return answered === RETIRED ? RETIRED : false;
};

const finish = async (run, turns) => {
  const finished = await run.ctx.step('native-finish', () =>
    landed(run, 'SUCCEEDED', () =>
      run.store.updateExecution({
        executionId: run.executionId,
        projectId: run.projectId,
        status: 'SUCCEEDED',
        fromStatus: 'RUNNING',
        ifOrchestratorRunId: run.runId,
        startedAt: run.meta.startedAt,
        completedAt: nowIso(),
        pendingHumanTaskId: null,
      }),
    ),
  );
  if (!finished) return retired(run);
  await emit(
    run,
    'native-finish-event',
    'v2.execution.succeeded',
    // The loop of a resume and of a start over counts its own turns.
    `Completed after ${plural(turns, 'run', 'runs')} of the agent${run.again?.since ?? ''}`,
    { action: 'agent.execution', status: 'SUCCEEDED' },
  );
  return { ok: true, intentId: run.intentId, turns };
};

// Why the loop stops and leaves the intent to a member: the turn could not be
// read, the limit of turns in a row is reached, or the result is one this loop
// does not know. None of them ends the intent as succeeded.
const stopOf = (result) => {
  if (result.result === RESULT_CONTINUE) {
    return {
      why: `the agent went on ${NATIVE_CONTINUE_LIMIT} times in a row without a question`,
      found: `The agent went on ${NATIVE_CONTINUE_LIMIT} times in a row without asking anything.`,
    };
  }
  if (result.result === RESULT_NEEDS_ATTENTION) {
    return {
      why: 'it is not clear how the last run of the agent ended',
      found: paragraphs(
        'The agent stopped, and it is not clear whether it waits for an answer, has work left or is done.',
        result.found ? `What was found: ${result.found}` : null,
      ),
    };
  }
  return {
    why: 'the last run of the agent ended in a way the platform does not know',
    found: 'The agent stopped in a way the platform does not know.',
  };
};

// What follows a turn that ended without a failure and without completion:
// the next turn, or RETIRED. `state.continues` counts the turns in a row that
// no member started, and `state.begun` says that a turn has reported work.
const nextTurn = async (run, result, state) => {
  // The turn says that the work of the intent has begun: the write before the
  // next turn marks it on the row.
  if (result.begun === true) state.begun = true;
  if (result.result === RESULT_WAITING) {
    // The questions the turn reported, each with its choices, below what it
    // said; or its message alone, with a reply in free text.
    const gate = nativeTurnGate(result, 'The agent waits for an answer.');
    const answered = await askUntilRead(run, {
      gate,
      eventType: 'v2.question.asked',
      // The words the timeline reads the number of questions from.
      eventSummary: `Agent asked ${plural(gate.count, 'question', 'questions')}`,
    });
    if (answered === RETIRED) return RETIRED;
    state.continues = 0;
    return answerTurn(nativeGateReply(answered.read), answered);
  }
  if (goesOn(result, state)) {
    state.continues += 1;
    return { kind: 'continue' };
  }
  const { why, found } = stopOf(result);
  const answered = await askForAttention(
    run,
    why,
    paragraphs(found, lastMessage(result.message), CONTINUE_OR_REPLY),
  );
  if (answered === RETIRED) return RETIRED;
  state.continues = 0;
  // What a member wrote is theirs, and the next turn is given it; so are
  // files that came without a word. Continue alone is the platform's word:
  // the turn carries on unattended.
  const [said] = answered.read;
  return said.text || answered.files
    ? answerTurn(nativeGateReply([{ ...said, choices: [] }]), answered)
    : { kind: 'continue' };
};

// ── 2. TURNS ─────────────────────────────────────────────────────────────────
const runTurns = async (run) => {
  const { executionId, intentId, projectId } = run;
  // `begun`: a turn of the intent has ended with work in the records of the
  // methodology, in this run or, by the mark on the row, in an earlier one.
  const begun = run.meta.nativeBegun === true;
  // `unread`: the last report of the progress could not be shown.
  const state = { continues: 0, begun, marked: begun, unread: false };
  // The first turn of a resume carries on once the work has begun. Until
  // then no workflow may hold the request of the member, so the first turn is
  // run again; where a failed turn did leave work, that turn carries it on.
  let next = { kind: begun ? 'resume' : 'start' };
  for (let turn = 0; ;) {
    const may = await mayStartTurn(run, state);
    if (may === RETIRED) return retired(run);
    if (!may) continue;

    const result = await runJob(run, {
      key: `turn-${turn}`,
      failure: 'native_turn',
      timeout: TURN_CALLBACK_TIMEOUT,
      payload: {
        command: 'native-turn-start',
        projectId,
        intentId,
        executionId,
        orchestratorRunId: run.runId,
        turn: next,
      },
    });
    turn += 1;
    if (result === RETIRED) return retired(run);
    await stagesAfter(run, turn - 1, result, state);
    if (result.ok !== true) {
      return fail(run, result.reason ?? 'native_turn_failed', result.detail ?? null);
    }
    if (result.result === RESULT_DONE) return finish(run, turn);

    next = await nextTurn(run, result, state);
    if (next === RETIRED) return retired(run);
  }
};

export const runNativeExecution = async ({
  ctx,
  deps,
  meta,
  // The durable execution Start named for this launch, or null for a loop
  // that was invoked before Start said it.
  launch = null,
  // index.js's invokeIntentRuntime: the one place that issues the Gateway
  // grant and the agent credential grant of a command.
  invokeRuntime,
  stopSession,
  // { retireGatewayGrant, store, executionId }, or null where no grant is retired.
  grantRetirement,
}) => {
  // Start hands over a row it has just set to CREATED: a draft that starts, an
  // intent that failed and is resumed, or one that is started over. Anything
  // else is a stray invocation:
  // nothing is written, so it cannot turn a draft into a failed intent or run
  // beside the loop that owns a started one.
  if (meta.status !== 'CREATED') {
    logger.error('refusing to run a native execution that was not started', {
      status: meta.status,
    });
    return { ok: false, reason: 'native_execution_not_started' };
  }
  const intentId = meta.intentId ?? meta.executionId;
  const run = {
    ctx,
    deps,
    meta,
    store: deps.store,
    invokeRuntime,
    stopSession,
    grantRetirement,
    executionId: meta.executionId,
    projectId: meta.projectId,
    intentId,
    sessionId: intentSessionIdFor(intentId),
    aliveSeconds: deps.nativeAliveSeconds ?? ALIVE_SECONDS,
    launch,
    // What this launch follows, or null for the first start of the intent.
    again: launchFollows(meta),
    // Set by the claim; every later write is conditional on it.
    runId: null,
    // Numbers for the names of gates and of the checks before a turn.
    gates: 0,
    checks: 0,
  };
  try {
    run.runId = await claimRun(run);
    if (!run.runId) return retired(run);
    if (run.again) await announceAgain(run);
    return (await prepare(run)) ?? (await runTurns(run));
  } catch (error) {
    // Any unexpected throw: record it, so the intent shows as failed with the
    // message instead of ending without a word at the durable boundary.
    logger.error('the loop of a native intent failed', error);
    if (error instanceof GatewayGrantRetirementExhaustedError) {
      return await fail(run, GATEWAY_GRANT_RETIREMENT_FAILURE, error.message);
    }
    return await fail(run, 'orchestrator_error', error?.message ?? String(error));
  }
};
