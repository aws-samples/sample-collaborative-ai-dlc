// native-turn — one turn of a native intent: its coding CLI, run in its
// workspace until the methodology waits for a member, is done, or stops
// (native-turn.js runs it; the adapter of the methodology reads how it ended).
//
// Like native-prepare it works from the execution row, read under the
// invocation's grant, and not from the payload. The payload names the intent
// and says what kind of turn this is: the first one, the answer of a member,
// a continuation without a member, or a resume after a turn that failed. The
// answer is the one thing a payload brings. Where the payload names the run of
// the loop that dispatched it, the row has to name the same one: a turn of a
// run that was cancelled meanwhile starts no CLI.
//
// A turn runs only in a workspace that prepare has finished: the row holds the
// record of the checkouts and the record of the install. Without them the
// workspace may still be changed by prepare, which removes and clones.

import path from 'node:path';
import { Logger } from '@aws-lambda-powertools/logger';
import { NATIVE_REPLY_CHARACTERS } from '../../shared/native-gate.js';
import { isNativeExecution, nativeRunRetired } from '../../shared/v2-process-keys.js';
import { attachmentReferences } from '../attachments.js';
import { runTurn, TURN_FAILED } from '../native-turn.js';
import {
  listWorkspaceDirectory,
  NATIVE_SCOPE_REFUSALS as SCOPE_REFUSALS,
  NATIVE_WORKSPACE_ROOT,
  nativeCheckouts,
  nativeStorageAvailable,
  nativeWorkspaceDir,
} from '../native-workspace.js';
import { withWorkspaceScope } from '../sandbox/workspace-scope.js';
import { createInitWsStart } from './init-ws-start.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'native-turn' } });

// What a turn is. `answer` brings the reply of a member, the others bring
// nothing: what the CLI is given for them is the adapter's. A reply is bounded
// by what the answer route takes for the gate it answers (shared/native-gate.js).
export const TURN_KINDS = Object.freeze(['start', 'answer', 'continue', 'resume']);

const failure = (reason, detail) => ({
  ok: false,
  result: TURN_FAILED,
  reason,
  ...(detail ? { detail } : {}),
});

// The turn a payload names, or null when it names none that can run.
const requestedTurn = (turn) => {
  if (turn === null || typeof turn !== 'object' || !TURN_KINDS.includes(turn.kind)) return null;
  if (turn.kind !== 'answer') return 'reply' in turn ? null : { kind: turn.kind };
  const { reply } = turn;
  if (typeof reply !== 'string' || reply.trim() === '' || reply.length > NATIVE_REPLY_CHARACTERS) {
    return null;
  }
  return { kind: 'answer', reply };
};

export const nativeTurn = async (
  { projectId, intentId, executionId, turn, orchestratorRunId },
  deps,
) => {
  const {
    store,
    // `root`, and the two that follow from it, are for tests.
    root = NATIVE_WORKSPACE_ROOT,
    storageAvailable = () => nativeStorageAvailable({ root }),
    enterScope = (ids, operation) => withWorkspaceScope(ids, operation, { root }),
    runTurn: turnRunner = runTurn,
    // Everything else is the turn's: the invocation's credentials and CLIs.
    ...turnDeps
  } = deps;

  let workspace;
  let meta;
  try {
    // Before anything else: an unsafe id reaches neither the store nor a path.
    workspace = nativeWorkspaceDir({ projectId, intentId, root });
    meta = await store.getExecution(executionId, { consistentRead: true });
  } catch (error) {
    if (error.code === 'native_identifier_invalid') return failure(error.code, error.message);
    // With engine data, this read is where a missing or foreign grant shows.
    return failure('execution_unavailable', error.code ?? error.name);
  }
  if (!meta || meta.projectId !== projectId || meta.intentId !== intentId) {
    return failure('execution_not_found');
  }
  if (!isNativeExecution(meta)) return failure('native_execution_required');
  // Before the CLI: a turn of a run that was cancelled starts nothing.
  if (nativeRunRetired(meta, orchestratorRunId)) return failure('retired');
  const requested = requestedTurn(turn);
  if (!requested) return failure('native_turn_invalid', 'the payload names no turn that can run');
  // Both records: prepare removes and clones until the first is written, and
  // installs until the second is.
  if (!meta.nativeWorkspace || !meta.nativeInstall) {
    return failure('native_workspace_not_prepared');
  }
  if (!Array.isArray(meta.repos) || meta.repos.length === 0) {
    return failure('native_repository_required');
  }
  if (!(await storageAvailable())) return failure('native_storage_unavailable');

  let primary;
  try {
    ({ primary } = nativeCheckouts({ meta, workspace }));
  } catch (error) {
    return failure('native_repository_required', error.message);
  }
  if (!primary) {
    return failure(
      'native_repository_required',
      'the primary repository of the intent is not one of its repositories',
    );
  }
  const project = path.relative(workspace, primary.targetDir);

  try {
    return await enterScope({ projectId, intentId }, async () => {
      // A checkout that is gone is reported, as prepare reports it; a turn
      // would otherwise start the CLI in a directory that is not there.
      if (!(await listWorkspaceDirectory(workspace, path.join(project, '.git')))) {
        return failure(
          'native_checkout_missing',
          `the workspace has no checkout of ${primary.url}`,
        );
      }
      return turnRunner(
        {
          meta,
          projectId,
          intentId,
          executionId,
          workspace,
          project,
          references: attachmentReferences(
            Array.isArray(meta.attachments) ? meta.attachments : [],
          ).map(({ path: file, filename, mimeType }) => ({ path: file, filename, mimeType })),
          turn: requested,
        },
        { store, ...turnDeps },
      );
    });
  } catch (error) {
    if (!SCOPE_REFUSALS.has(error.code)) throw error;
    return failure(error.code, error.message);
  }
};

// native-turn-start — the job of init-ws-start (accepted in milliseconds, run
// in the background, its answer sent through the orchestrator's durable
// callback) with a turn inside, under names of its own. It holds the
// reservation of native-prepare-start: prepare and a turn of one execution
// never run beside each other in a session.
export const NATIVE_TURN_JOB = Object.freeze({
  name: 'native-turn',
  reserves: 'native-workspace',
  alreadyRunning: 'native_turn_already_running',
  busy: 'native_workspace_busy',
  heartbeatFailed: 'native_turn_callback_heartbeat_failed',
  crashed: 'native_turn_job_crashed',
  noResult: 'native_turn_no_result',
});

export const createNativeTurnStart = ({ nativeTurn: turn, log = logger, ...deps }) =>
  createInitWsStart({
    ...deps,
    // Every answer of a turn says how it ended, also one that is no answer of
    // the command: the loop of the orchestrator reads `result`.
    initWs: async (payload) => {
      try {
        const answer = await turn(payload);
        if (answer && typeof answer === 'object' && typeof answer.ok === 'boolean') return answer;
        return failure(NATIVE_TURN_JOB.noResult, String(answer));
      } catch (error) {
        return failure(NATIVE_TURN_JOB.crashed, error?.message ?? String(error));
      }
    },
    log,
    job: NATIVE_TURN_JOB,
  });
