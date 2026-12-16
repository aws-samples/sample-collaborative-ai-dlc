// native-prepare — the workspace of a native intent on the workspace storage
// (native-workspace.js): its directory, a checkout of every repository of the
// intent on the intent branch, the intent's attachments, and the methodology
// the intent was started with, installed (native-install.js). It runs no agent.
//
// What it works from is the execution row, read under the invocation's grant,
// and not the payload: the payload names the intent, the row says what belongs
// to it. The row has to be a native execution of that space and intent. Where
// the payload names the run of the loop that dispatched it, the row has to
// name the same one: a run that was cancelled meanwhile prepares nothing.
//
// The first run clones. It then records the commit each repository starts on,
// on the execution row (`nativeWorkspace`). That record is written once, and no
// process of the intent can change it. Later work counts the intent's commits
// from it, and it is the mark that the checkouts are complete:
//
//   - No record: no turn has run in this workspace. Whatever is there was left
//     by a run that did not finish, so it is removed and cloned again.
//   - A record: the workspace is the intent's. Nothing in it is touched, and no
//     Git command runs: the intent's processes have written its configuration.
//     A checkout that is gone is reported, not cloned again behind the member.
//
// The methodology comes last and has a record of its own (`nativeInstall`).
// Its code is from outside the platform, so none of it runs before the record
// of the checkouts is written: until then the workspace counts as one in which
// no process of the intent has run.
//
// Unlike init-ws, this pushes nothing and makes no commit: a native intent
// reaches its remote at delivery only.

import { lstat, rm } from 'node:fs/promises';
import path from 'node:path';
import { Logger } from '@aws-lambda-powertools/logger';
import { validateSandboxConfig } from '../../shared/sandbox-config.js';
import { DEFAULT_SANDBOX_CONFIG } from '../../shared/sandbox-settings.js';
import { isNativeExecution, nativeRunRetired } from '../../shared/v2-process-keys.js';
import { GIT_OBJECT_ID } from '../../shared/v2-process-store.js';
import {
  ATTACHMENTS_DIR,
  materializeAttachments as defaultMaterializeAttachments,
} from '../attachments.js';
import { runGitCommand, withUntouchedWorkspace } from '../git-runner.js';
import { installMethodology } from '../native-install.js';
import {
  ensureNativeWorkspace,
  NATIVE_SCOPE_REFUSALS as SCOPE_REFUSALS,
  NATIVE_WORKSPACE_ROOT,
  nativeCheckouts,
  nativeStorageAvailable,
  nativeWorkspaceDir,
} from '../native-workspace.js';
import { withSandbox } from '../sandbox/launcher.js';
import { withWorkspaceScope } from '../sandbox/workspace-scope.js';
import { createInitWsStart } from './init-ws-start.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'native-prepare' } });

// Git writes the files of a work tree one after the other, and the workspace
// storage answers each of them in several round trips. A repository of 2,458
// files took 37 seconds that way in dev, and 12 seconds with eight workers
// (T50 of the native execution plan). The workers wait for the storage, so
// their number does not follow the two processors of the runtime.
//
// The clone gets the setting on its command line. Each checkout then gets it
// in its configuration, for Git that runs there later, of the engine and of a
// turn.
const CHECKOUT_WORKERS = Object.freeze(['checkout.workers', '8']);
const PARALLEL_CHECKOUT_ARGS = Object.freeze(['-c', CHECKOUT_WORKERS.join('=')]);
const withParallelCheckout = (runner) => (command, args, options) =>
  runner(command, [...PARALLEL_CHECKOUT_ARGS, ...args], options);

const failure = (reason, detail) => ({ ok: false, reason, ...(detail ? { detail } : {}) });
const named = (rows) => rows.map((row) => row.repo).join(', ');

// Why repositories were not cloned, for the page of the intent. A clone that
// Git ended says what Git printed last: that names the cause, where a guess
// would name the wrong one. A clone that never ran, because the space has no
// credential for the repository, printed nothing.
const cloneFailures = (rows) => {
  const said = rows
    .filter((row) => row.detail)
    .map((row) => `clone failed for ${row.repo}:\n${row.detail}`);
  const silent = rows.filter((row) => !row.detail);
  if (silent.length > 0) {
    said.push(
      `clone failed for ${named(silent)}: the repository is unreachable or the space has no working connection to it`,
    );
  }
  return said.join('\n');
};

// Walk from the workspace down a path, never through a link: `true` when every
// level is a real directory, `false` when one is something else, `null` when a
// level is not there. The runtime sees the whole storage, and a turn can leave
// a link anywhere in its workspace; followed, it would lead the runtime into
// another workspace.
const realDirectory = async (workspace, relative) => {
  let directory = workspace;
  for (const name of relative.split(path.sep)) {
    directory = path.join(directory, name);
    const entry = await lstat(directory).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!entry) return null;
    if (!entry.isDirectory()) return false;
  }
  return true;
};

const existingCheckouts = async ({ record, workspace, targets }) => {
  const missing = [];
  for (const { url, targetDir } of targets) {
    const gitDirectory = path.join(path.relative(workspace, targetDir), '.git');
    if ((await realDirectory(workspace, gitDirectory)) !== true) missing.push(url);
  }
  if (missing.length > 0) {
    return failure(
      'native_checkout_missing',
      `the workspace has no checkout of ${missing.join(', ')}`,
    );
  }
  return { repos: record.repos };
};

const freshCheckouts = async ({
  meta,
  executionId,
  workspace,
  targets,
  store,
  checkoutRepos,
  git,
}) => {
  for (const { targetDir } of targets) await rm(targetDir, { recursive: true, force: true });
  let checkedOut;
  try {
    checkedOut = await checkoutRepos({
      repos: meta.repos,
      branch: meta.branch,
      baseBranch: meta.baseBranch,
      baseBranches: meta.baseBranches,
      gitProvider: meta.gitProvider,
      repoProviders: meta.repoProviders ?? null,
      projectId: meta.projectId,
      executionId,
      workspaceDir: workspace,
      nested: true,
      runner: withParallelCheckout(git),
      // The storage hands every file to the runtime's own user, so Git needs no
      // entry in the user's configuration to trust the checkout.
      trustDirectory: async () => true,
    });
  } catch (error) {
    logger.error('checkout failed', error);
    return failure('checkout_failed', error.message);
  }
  const notCloned = checkedOut.filter((row) => row.cloned === false);
  if (notCloned.length > 0) {
    return failure('checkout_failed', cloneFailures(notCloned));
  }
  const noBranch = checkedOut.filter((row) => row.branchOk === false);
  if (noBranch.length > 0) {
    return failure(
      'branch_setup_failed',
      `could not create the intent branch '${meta.branch}' in ${named(noBranch)}: its base branch may not exist`,
    );
  }

  const repos = [];
  for (const { repo, targetDir } of checkedOut) {
    const ask = (args) => git('git', args, { cwd: targetDir, captureOutput: true });
    // The checkout has to be on the intent branch. `git checkout <name>` also
    // succeeds for a name that is a path of the work tree and no branch, and
    // then leaves the checkout where the clone put it.
    const head = await ask(['symbolic-ref', '--quiet', 'HEAD']);
    if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${meta.branch}`) {
      return failure(
        'branch_setup_failed',
        `the checkout of ${repo} is not on the intent branch '${meta.branch}'`,
      );
    }
    // The tip of that branch. This form succeeds also when the branch has no
    // commit, and then prints nothing, so any other exit code is Git not
    // answering.
    const tip = await ask(['for-each-ref', '--format=%(objectname)', `refs/heads/${meta.branch}`]);
    const commit = tip.stdout.trim();
    if (tip.code !== 0 || (commit !== '' && !GIT_OBJECT_ID.test(commit))) {
      return failure('checkout_failed', `could not read the commit ${repo} starts on`);
    }
    // Before the record: a recorded workspace is not touched again, so one
    // without the setting would keep writing its files one after the other.
    const setting = await ask(['config', '--local', ...CHECKOUT_WORKERS]);
    if (setting.code !== 0) {
      return failure('checkout_failed', `could not write the Git configuration of ${repo}`);
    }
    repos.push({ repo, startCommit: commit || null });
  }
  try {
    await store.recordNativeWorkspace({ executionId, repos });
  } catch (error) {
    logger.error('the start commits were not recorded', error);
    return failure('native_record_failed', error.code ?? error.name);
  }
  return { repos };
};

// Every level down to the attachments has to be a real directory, or not there
// yet: these writes replace a directory, and must not replace one of another
// workspace.
//
// A check and then a write. That holds while no process of the intent runs
// beside prepare. A native process ends with its launch (the sandbox's process
// namespace), and prepare shares its reservation with a turn of the intent
// (NATIVE_PREPARE_JOB below), so neither runs beside the other in a session.
const refuseLinkedAttachmentsPath = async (workspace) => {
  if ((await realDirectory(workspace, path.normalize(ATTACHMENTS_DIR))) === false) {
    throw Object.assign(new Error('The place of the attachments is not a directory'), {
      code: 'native_workspace_invalid',
    });
  }
};

// The sandbox policy the execution captured when it started, which every agent
// command of the execution runs under (shared/sandbox-settings.js). The install
// of a methodology runs code from outside the platform, so it runs under that
// policy as well. It is read from the row and never from the payload. A row
// that captured none gets the default, and inside a workspace scope that is
// the sandbox with the starter settings (sandbox/launcher.js).
const capturedSandbox = (meta) => {
  const sandbox = structuredClone(meta.agentSandbox ?? DEFAULT_SANDBOX_CONFIG);
  if (sandbox.enabled) sandbox.settings = validateSandboxConfig(sandbox.settings);
  return sandbox;
};

// What the workspace scope refuses to enter is answered as a refusal of prepare.
const refused = (error, codes) => {
  if (!codes.has(error.code)) throw error;
  return failure(error.code, error.message);
};

// The methodology of the intent, installed into its primary repository: the
// one a native intent names when it has several, and its only one otherwise.
// The install runs in the scope of the intent, under the sandbox policy the
// execution captured. Answers what the install answers, or why it did not run.
const methodologyInstalled = async ({
  meta,
  projectId,
  intentId,
  executionId,
  workspace,
  primary,
  enterScope,
  install,
}) => {
  if (!primary) {
    return failure(
      'native_repository_required',
      'the primary repository of the intent is not one of its repositories',
    );
  }
  let sandbox;
  try {
    sandbox = capturedSandbox(meta);
  } catch (error) {
    return failure('native_sandbox_invalid', error.message);
  }
  try {
    return await withSandbox(sandbox, () =>
      enterScope({ projectId, intentId }, () =>
        install({ meta, projectId, executionId, workspace, project: primary.targetDir }),
      ),
    );
  } catch (error) {
    return refused(error, SCOPE_REFUSALS);
  }
};

export const nativePrepare = async (
  { projectId, intentId, executionId, orchestratorRunId },
  deps,
) => {
  const {
    store,
    checkoutRepos,
    materializeAttachments = defaultMaterializeAttachments,
    git = runGitCommand,
    // `root`, and the two that follow from it, are for tests.
    root = NATIVE_WORKSPACE_ROOT,
    storageAvailable = () => nativeStorageAvailable({ root }),
    enterScope = (ids, operation) => withWorkspaceScope(ids, operation, { root }),
    install = (context) => installMethodology(context, { store, git, root }),
  } = deps;

  let meta;
  try {
    // Before anything else: an unsafe id reaches neither the store nor a path.
    nativeWorkspaceDir({ projectId, intentId, root });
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
  // Before the workspace is touched: the run was cancelled meanwhile.
  if (nativeRunRetired(meta, orchestratorRunId)) return failure('retired');
  if (!Array.isArray(meta.repos) || meta.repos.length === 0) {
    return failure('native_repository_required');
  }
  if (!meta.branch) return failure('branch_setup_failed', 'the intent has no branch');
  if (!(await storageAvailable())) return failure('native_storage_unavailable');

  let workspace;
  try {
    workspace = await ensureNativeWorkspace({ projectId, intentId, root });
  } catch (error) {
    return refused(error, new Set(['native_workspace_invalid']));
  }
  let targets;
  let primary;
  try {
    ({ targets, primary } = nativeCheckouts({ meta, workspace }));
  } catch (error) {
    // An id that is no repository path, or two repositories in one directory.
    return failure('checkout_failed', error.message);
  }

  const record = meta.nativeWorkspace ?? null;
  let checkouts;
  try {
    checkouts = await enterScope({ projectId, intentId }, () =>
      record
        ? existingCheckouts({ record, workspace, targets })
        : // No record, so no process of the intent has run in this workspace.
          withUntouchedWorkspace(() =>
            freshCheckouts({ meta, executionId, workspace, targets, store, checkoutRepos, git }),
          ),
    );
  } catch (error) {
    return refused(error, SCOPE_REFUSALS);
  }
  if (checkouts.ok === false) return checkouts;

  const attachments = Array.isArray(meta.attachments) ? meta.attachments : [];
  if (attachments.length > 0) {
    try {
      await refuseLinkedAttachmentsPath(workspace);
    } catch (error) {
      return refused(error, new Set(['native_workspace_invalid']));
    }
    try {
      await materializeAttachments({ workspaceDir: workspace, attachments });
    } catch (error) {
      return failure('attachment_materialization_failed', error.message);
    }
  }

  const installed = await methodologyInstalled({
    meta,
    projectId,
    intentId,
    executionId,
    workspace,
    primary,
    enterScope,
    install,
  });
  if (installed.ok === false) return installed;

  return {
    ok: true,
    intentId,
    executionId,
    repos: checkouts.repos,
    reused: Boolean(record),
    methodology: { ...installed.install, reused: installed.reused },
  };
};

// native-prepare-start — the job of init-ws-start (accepted in milliseconds,
// run in the background, its verdict sent through the orchestrator's durable
// callback) with native-prepare inside, under names of its own. It shares its
// reservation with native-turn-start (commands/native-turn.js): prepare removes
// and clones, and never does so beside a turn of the same execution.
export const NATIVE_PREPARE_JOB = Object.freeze({
  name: 'native-prepare',
  reserves: 'native-workspace',
  alreadyRunning: 'native_prepare_already_running',
  busy: 'native_workspace_busy',
  heartbeatFailed: 'native_prepare_callback_heartbeat_failed',
  crashed: 'native_prepare_job_crashed',
  noResult: 'native_prepare_no_result',
});

export const createNativePrepareStart = ({ nativePrepare: prepare, log = logger, ...deps }) =>
  createInitWsStart({ ...deps, initWs: prepare, log, job: NATIVE_PREPARE_JOB });
