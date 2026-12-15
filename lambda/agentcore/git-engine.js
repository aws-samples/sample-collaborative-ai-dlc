// git-engine — the engine-owned deterministic git layer (docs/v2-parallel.md WP2).
//
// The agent CLI never commits, pushes, merges, or holds credentials (v1 lost
// code precisely where agents owned commits). Instead, THIS module:
//
//   - commits the whole working tree after every stage exit (success, park,
//     fail) with a deterministic message (commit-message.js),
//   - pushes with v1 pushBranchWithRetry semantics ported from the (since
//     removed) v1 pool worker: retry + linear backoff + remote-HEAD
//     verification, `'empty'` as a neutral no-commit sentinel,
//   - owns credentials: the checkout's remote URL is credential-free and each
//     network operation receives a temporary credential environment from the
//     AgentCore-only broker (git-auth.js). Its commands answer the remote's
//     host only and run in a Git directory the engine makes for them, so the
//     checkout's own configuration, which the agent can write, does not reach
//     them,
//   - skips the network entirely when there is nothing to push (no new commit
//     and the remote-tracking ref already matches HEAD), so artifact-only
//     stages on repository-free projects behave exactly as before.
//
// Safety: every git call is argv-based spawn with shell:false. Credentials
// never enter argv, logs, or repository configuration.
//
// All functions resolve (never reject): a git failure is a VALUE the caller
// records and acts on. The stage-failure policy lives in run-stage.js: a push
// failure fails the stage only when THIS stage created commits that did not
// reach the remote (new work at risk = the documented v2 loss mode).

import { Logger } from '@aws-lambda-powertools/logger';
import { mkdir, readFile, writeFile, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { buildCloneUrl } from '../shared/git-providers.js';
import { NO_HOOKS_PATH, runGitCommand } from './git-runner.js';
import { repoTargetDir } from './repo-paths.js';
import { repoCheckoutPath } from '../shared/repo-validation.js';
import { isInSparseCone, validateSparseDirectories } from '../shared/sparse-checkout.js';
import {
  knownChangedFileProvenance,
  mapKnownChangedFiles,
  mergeChangedFileProvenance,
  unknownChangedFileProvenance,
} from '../shared/changed-file-provenance.js';
import {
  resolveGitCommitter as defaultResolveGitCommitter,
  withGitCredential as defaultWithGitCredential,
} from './git-auth.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'git-engine' } });

// Neutral committer identity, passed per-command via `-c` so the repo config
// is never mutated (and the agent can't inherit it for its own commits).
const DEFAULT_COMMITTER = {
  name: 'AI-DLC Engine',
  email: 'aidlc-engine@noreply.local',
};

// "On behalf of" attribution: when the orchestrator supplies the starting
// starter's snapshotted identity ({ name, email }), engine commits and merges
// are AUTHORED by the starter while the COMMITTER is the delegated OAuth or
// GitHub App identity returned by the broker. Implemented via
// `-c author.name/author.email` (git >=2.22):
// unlike `--author` it works for `merge` too, and unlike GIT_AUTHOR_* env it
// survives the shared runner's environment sanitization (which strips ambient
// overrides so the agent can't spoof authorship).
//
// Fields are sanitized to a valid git ident (no newlines/angle brackets); an
// unusable identity falls back to the engine-only identity — attribution is
// cosmetic, a commit must never fail over it.
const sanitizeIdentField = (v) => (typeof v === 'string' ? v.replace(/[<>\n\r]/g, ' ').trim() : '');

export const gitIdentity = (author = null, committer = null) => {
  const committerName = sanitizeIdentField(committer?.name) || DEFAULT_COMMITTER.name;
  const committerEmail = sanitizeIdentField(committer?.email) || DEFAULT_COMMITTER.email;
  const identity = ['-c', `user.email=${committerEmail}`, '-c', `user.name=${committerName}`];
  // A GitLab platform identity authors its commits too (bindingCommitter in
  // shared/source-control-bindings.js): no person is named as the author.
  if (committer?.asAuthor === true && committer?.name && committer?.email) return identity;
  const authorName = sanitizeIdentField(author?.name);
  const authorEmail = sanitizeIdentField(author?.email);
  if (!authorName || !authorEmail) return identity;
  return [...identity, '-c', `author.name=${authorName}`, '-c', `author.email=${authorEmail}`];
};

// Runtime files that live INSIDE the workspace mount — which, for a
// single-repo project, IS the repo checkout — but are NEVER the user's work
// and must never be captured by `git add -A`:
//   .aidlc/       engine-materialized rules.md + mcp-config.json (infra env)
//   .kiro/        engine-materialized Kiro agent config (same env)
//   .claude/      Claude's conversation store (CLAUDE_CONFIG_DIR)
//   .kiro-data/   Kiro's durable SQLite store (V2_KIRO_STORE_DIR)
//   .opencode-data/ OpenCode's durable SQLite store
//   node_modules  the engine-owned off-mount SYMLINK (workspace.js
//                 redirectHeavyDirs) — no trailing slash so the pattern
//                 matches the symlink itself, not only a directory
// Enforced via `.git/info/exclude` — repo-LOCAL (never pushed, never touches
// the user's .gitignore) and honored by `git add -A` and status. Excludes do
// not untrack: a repo that ALREADY tracks such a path keeps it (the user's
// explicit choice wins over our hygiene default).
export const RUNTIME_EXCLUDES = [
  '.aidlc/',
  '.kiro/',
  '.claude/',
  '.kiro-data/',
  '.opencode-data/',
  'node_modules',
];
// Marker is VERSIONED: bumping it makes ensureRuntimeExcludes append the new
// block on warm sessions that already hold an older one (duplicate patterns
// are harmless to git; a stale block missing an entry is not).
const EXCLUDE_MARKER = '# aidlc-engine runtime excludes v3 (managed; do not edit this block)';

export const ensureRuntimeExcludes = async ({ dir }) => {
  try {
    const infoDir = path.join(dir, '.git', 'info');
    await mkdir(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, 'exclude');
    const existing = await readFile(excludePath, 'utf8').catch(() => '');
    if (existing.includes(EXCLUDE_MARKER)) return { ensured: true };
    const block = [EXCLUDE_MARKER, ...RUNTIME_EXCLUDES].join('\n');
    await writeFile(excludePath, `${existing.replace(/\n?$/, '\n')}${block}\n`, 'utf8');
    return { ensured: true };
  } catch (e) {
    // Never let hygiene bookkeeping break a commit — but a failure here means
    // runtime files could leak into the repo, so it must be visible.
    logger.error('runtime-exclude write failed', e);
    return { ensured: false, error: e?.message };
  }
};

// argv-based git runner: captures stdout/stderr, resolves { exitCode, stdout,
// stderr }, never rejects (spawn errors → exitCode null). Mirrors
// cli/spawn.js#captureChild but is git-scoped and dependency-free.
// Engine-owned git invocations must NEVER execute the cloned repository's hooks.
//
// Two reasons, both observed in production:
//
//  1. CORRECTNESS. A repo using husky + lint-staged installs hooks that shell
//     out to npm/npx. The runtime deliberately never installs the checkout's
//     dependencies (see the inode-budget notes in workspace.js), so the hook
//     exits non-zero and the commit fails — losing a stage's completed work for
//     a reason unrelated to that work. Seen as a `git_commit_failed` whose only
//     detail was npm's "Unknown project config" warnings.
//
//  2. SECURITY. Repo hooks are arbitrary, untrusted code. They would run inside
//     the agent runtime, and pushes carry a short-lived credential in the
//     environment — a `pre-push` hook could read it, abort the push, and surface
//     the value in the error detail. Running customer hooks is an attack
//     surface, not a safeguard.
//
// `--no-verify` is NOT sufficient: it covers `pre-commit` and `commit-msg` only,
// leaving `prepare-commit-msg` able to abort a commit and `pre-push` able to run
// on every push. Setting `core.hooksPath` to a directory with no hooks disables
// EVERY hook for the invocation, uniformly, and without mutating the
// repository's own configuration (unlike `git config core.hooksPath`).
//
// Applied by git-runner.js, the single production Git process choke point used
// by both the engine and workspace paths.
export { NO_HOOKS_PATH };

export const runGit = async (args, { cwd, env = {}, spawnFn } = {}) => {
  const { exitCode, stdout, stderr } = await runGitCommand('git', args, {
    cwd,
    env,
    spawnFn,
    captureOutput: true,
  });
  return { exitCode, stdout, stderr };
};

// Token-free remote URL — what `.git/config` holds at rest.
export const cleanRemoteUrl = (repo, gitProvider) => buildCloneUrl(gitProvider, repo, '');

// Set origin to the token-free URL (adding the remote if missing — the
// `git init` fallback for empty repos has none). `urls.clean` overrides the
// provider-derived URL (tests use file:// remotes).
export const scrubRemote = async ({ dir, repo, gitProvider, urls = {}, git = runGit }) => {
  const url = urls.clean ?? cleanRemoteUrl(repo, gitProvider);
  const set = await git(['remote', 'set-url', 'origin', url], { cwd: dir });
  if (set.exitCode === 0) return { scrubbed: true };
  const add = await git(['remote', 'add', 'origin', url], { cwd: dir });
  return { scrubbed: add.exitCode === 0 };
};

const withAuthenticatedRemote = async (
  {
    dir,
    repo,
    projectId,
    executionId,
    stageCallbackId = null,
    gitProvider,
    requiredAccess,
    urls = {},
    git = runGit,
    withGitCredential = defaultWithGitCredential,
  },
  operation,
) => {
  // Local integration tests switch to a file remote for the operation. This
  // URL is never a credential and production callers do not set it.
  const networkUrl = urls.network ?? urls.auth;
  if (networkUrl) {
    const set = await git(['remote', 'set-url', 'origin', networkUrl], { cwd: dir });
    if (set.exitCode !== 0) throw new Error('remote_set_url_failed');
    try {
      return await operation({});
    } finally {
      await scrubRemote({ dir, repo, gitProvider, urls, git });
    }
  }
  return withGitCredential(
    {
      executionId,
      projectId,
      provider: gitProvider,
      repository: repo,
      requiredAccess,
      // The commands run against this checkout's objects and refs, with
      // `origin` set to this URL; the credential is released to its host only.
      directory: dir,
      remoteUrl: urls.clean ?? cleanRemoteUrl(repo, gitProvider),
      ...(stageCallbackId ? { stageCallbackId } : {}),
    },
    ({ env }) => operation(env),
  );
};

const resolveCommitterFor = async ({
  projectId,
  executionId,
  stageCallbackId = null,
  gitProvider,
  repo,
  urls = {},
  resolveGitCommitter = defaultResolveGitCommitter,
}) => {
  if (urls.network ?? urls.auth) return null;
  return resolveGitCommitter({
    executionId,
    projectId,
    provider: gitProvider,
    repository: repo,
    ...(stageCallbackId ? { stageCallbackId } : {}),
  });
};

// Stage + commit everything in the tree. Returns:
//   { committed: true,  sha }             — a new commit was created
//   { committed: false, reason: 'clean' } — nothing to commit (normal for
//                                           stages that only write graph artifacts)
//   { committed: false, reason: 'add_failed' | 'commit_failed', detail, dirty }
//   { committed: false, reason: 'sparse_outside_selection' | 'sparse_check_failed',
//     detail, outsideSelection?, dirty: true }
//                                         — refused before committing (see
//                                           checkSparseSelection); not retried
//
// Durability hardening (the 2026-07 "no changes" incident: an ENOSPC'd mount
// made both engine commits fail, the stages still succeeded, and the intent
// finished with zero durable work):
//   - add/commit failures are RETRIED with backoff — the session mount's NFS
//     backup pipeline throttles writes transiently ("waiting to be backed up"),
//   - a persistent ENOSPC triggers the self-heal: delete git-ignored,
//     re-creatable directories (node_modules & friends) and retry once —
//     losing a commit is strictly worse than a dependency re-install,
//   - a terminal failure reports `dirty` (does the tree hold uncommitted
//     work?) so run-stage can fail the stage when real work is at risk.
// Parse NUL-delimited porcelain output without Git's path quoting. Under `-z`,
// rename/copy entries are encoded as `XY destination\0source\0`; preserve both
// endpoints so project-scoped sensors inspect the source and destination trees.
export const parsePorcelainZ = (stdout = '') => {
  const fields = String(stdout).split('\0');
  const files = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (file) files.push(file);
    if (status.includes('R') || status.includes('C')) {
      const source = fields[index + 1];
      if (source) files.push(source);
      index += 1;
    }
  }
  return files;
};

// Sparse checkouts leave tracked files outside the selection off disk. An
// agent that recreates, deletes or retypes one would commit a replacement of
// content it never saw, so the engine refuses such commits (the user's chosen
// policy). Genuinely new files outside the selection are allowed.
//
// The check compares the INDEX with HEAD (callers stage first), so it does not
// depend on skip-worktree bits, which Git clears when a hidden file reappears
// on disk. `baseline` lists index entries that were already staged before the
// agent ran (a merge's incoming changes); those must stay exactly as recorded.
// `allowed` lists paths the engine itself materialized for the agent (merge
// conflicts). Returns { state, paths, detail }:
//   full         — not a sparse checkout (core.sparseCheckout unset or false)
//   ok           — sparse, nothing outside the selection changed
//   violations   — `paths` outside the selection were changed
//   unverifiable — any Git query failed or returned something unexpected;
//                  callers must treat this as unsafe, never as "no changes".
const SPARSE_CHANGE_STATUSES = new Set(['M', 'D', 'T', 'U']);
export const SPARSE_REJECTIONS = new Set(['sparse_outside_selection', 'sparse_check_failed']);

// `git diff-index -z` raw output: ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0".
// Returns null for anything that does not parse.
const parseDiffIndexZ = (stdout) => {
  const fields = String(stdout ?? '').split('\0');
  if (fields.at(-1) === '') fields.pop();
  if (fields.length % 2 !== 0) return null;
  const entries = [];
  for (let index = 0; index < fields.length; index += 2) {
    const meta = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(fields[index]);
    const file = fields[index + 1];
    if (!meta || !file) return null;
    entries.push({ path: file, signature: `${meta[5]} ${meta[2]} ${meta[4]}` });
  }
  return entries;
};

const readStagedEntries = async ({ dir, git }) => {
  const diff = await git(['diff-index', '--cached', '-z', '--no-renames', 'HEAD'], { cwd: dir });
  if (diff.exitCode !== 0) return null;
  const entries = parseDiffIndexZ(diff.stdout);
  if (!entries) return null;
  // An unmerged path can appear more than once; keep every signature.
  const byPath = {};
  for (const { path: file, signature } of entries) {
    byPath[file] = byPath[file] ? `${byPath[file]}|${signature}` : signature;
  }
  return byPath;
};

// The pre-agent baseline of a conflicted merge: every staged entry (incoming
// changes and unmerged paths). null when it cannot be read.
export const captureStagedBaseline = ({ dir, git = runGit }) => readStagedEntries({ dir, git });

const unverifiable = (detail) => ({ state: 'unverifiable', paths: [], detail });

export const checkSparseSelection = async ({ dir, git = runGit, baseline, allowed = [] }) => {
  const flag = await git(['config', '--bool', 'core.sparseCheckout'], { cwd: dir });
  const flagValue = (flag.stdout ?? '').trim();
  if ((flag.exitCode === 1 && flagValue === '') || (flag.exitCode === 0 && flagValue === 'false')) {
    return { state: 'full', paths: [] };
  }
  if (flag.exitCode !== 0 || flagValue !== 'true') {
    return unverifiable(`core.sparseCheckout unreadable (exit ${flag.exitCode})`);
  }
  const cone = await git(['config', '--bool', 'core.sparseCheckoutCone'], { cwd: dir });
  if (cone.exitCode !== 0 || (cone.stdout ?? '').trim() !== 'true') {
    return unverifiable('sparse checkout is not in cone mode');
  }
  // Git quotes and escapes non-ASCII paths by default ("docs/caf\303\251"),
  // which is not the stored selection. Paths it still quotes (", \, control
  // characters) are never valid selections.
  const list = await git(['-c', 'core.quotePath=false', 'sparse-checkout', 'list'], { cwd: dir });
  if (list.exitCode !== 0) return unverifiable('git sparse-checkout list failed');
  const listed = validateSparseDirectories(
    String(list.stdout ?? '')
      .split('\n')
      .filter((line) => line !== ''),
  );
  if (listed.error || listed.value.length === 0) {
    return unverifiable('sparse checkout selection is empty or not a directory list');
  }
  const directories = listed.value;
  const head = await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: dir });
  // An unborn branch tracks nothing yet, so nothing can be overwritten.
  if (head.exitCode === 1 && (head.stdout ?? '').trim() === '') return { state: 'ok', paths: [] };
  if (head.exitCode !== 0) return unverifiable('HEAD could not be resolved');
  if (!baseline || typeof baseline !== 'object') {
    return unverifiable('no trusted baseline of staged changes');
  }
  const current = await readStagedEntries({ dir, git });
  if (!current) return unverifiable('staged changes could not be read');
  const permitted = new Set(allowed);
  const guarded = (file) => !permitted.has(file) && !isInSparseCone(file, directories);
  const paths = new Set();
  for (const [file, signature] of Object.entries(current)) {
    if (!guarded(file)) continue;
    if (Object.hasOwn(baseline, file)) {
      if (baseline[file] !== signature) paths.add(file);
    } else if (signature.split('|').some((entry) => SPARSE_CHANGE_STATUSES.has(entry[0]))) {
      paths.add(file);
    }
  }
  for (const file of Object.keys(baseline)) {
    if (guarded(file) && !Object.hasOwn(current, file)) paths.add(file);
  }
  return paths.size
    ? { state: 'violations', paths: [...paths].toSorted() }
    : { state: 'ok', paths: [] };
};

// Turns a blocking check result into commitAll / concludeConflictMerge's
// failure shape, or null when the commit may proceed.
const sparseRejection = (check) => {
  if (check.state === 'violations') {
    const shown = check.paths.slice(0, 20).join(', ');
    const more = check.paths.length > 20 ? ` (+${check.paths.length - 20} more)` : '';
    return {
      reason: 'sparse_outside_selection',
      detail: `tracked files outside the sparse checkout selection were changed: ${shown}${more}`,
      outsideSelection: check.paths,
    };
  }
  if (check.state === 'unverifiable') {
    return {
      reason: 'sparse_check_failed',
      detail: `could not verify the sparse checkout selection: ${check.detail}`,
    };
  }
  return null;
};

export const commitAll = async ({
  dir,
  message,
  author = null,
  committer = null,
  git = runGit,
  attempts = 3,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
  rmDir = (p) => rm(p, { recursive: true, force: true }),
}) => {
  // Runtime files (.aidlc/.claude/…) must never enter the user's history —
  // ensure the repo-local excludes before staging the tree.
  await ensureRuntimeExcludes({ dir });

  const attemptOnce = async () => {
    const before = await git(['status', '--porcelain', '-z'], { cwd: dir });
    const provenance =
      before.exitCode === 0
        ? knownChangedFileProvenance(parsePorcelainZ(before.stdout))
        : unknownChangedFileProvenance('git_status_failed', before.stderr?.trim());
    // Agents can create files outside a sparse selection. Stage those too,
    // while Git's skip-worktree entries preserve excluded tracked files.
    const add = await git(['add', '-A', '--sparse'], { cwd: dir });
    if (add.exitCode !== 0) {
      return {
        committed: false,
        reason: 'add_failed',
        detail: add.stderr.trim(),
        provenance,
      };
    }
    // Refuse BEFORE committing: nothing unsafe may enter history or be pushed.
    // The staged index and working tree stay as they are, as evidence.
    const rejected = sparseRejection(await checkSparseSelection({ dir, git, baseline: {} }));
    if (rejected) return { committed: false, ...rejected, provenance };
    const status = await git(['status', '--porcelain'], { cwd: dir });
    if (status.exitCode === 0 && status.stdout.trim() === '') {
      return {
        committed: false,
        reason: 'clean',
        provenance: knownChangedFileProvenance([]),
      };
    }
    const commit = await git([...gitIdentity(author, committer), 'commit', '-m', message], {
      cwd: dir,
    });
    if (commit.exitCode !== 0) {
      return {
        committed: false,
        reason: 'commit_failed',
        detail: commit.stderr.trim(),
        provenance,
      };
    }
    const head = await git(['rev-parse', 'HEAD'], { cwd: dir });
    // Pre-stage porcelain collapses wholly-untracked trees to directory names
    // (for example `src/`). Once committed, enumerate the exact paths recorded
    // by Git so downstream traceability receives files rather than directories.
    const committedDiff = await git(
      ['diff-tree', '--root', '--format=', '--name-only', '-r', '-z', 'HEAD'],
      { cwd: dir },
    );
    if (committedDiff.exitCode !== 0) {
      return {
        committed: true,
        sha: head.stdout.trim() || null,
        files: null,
        provenance: mergeChangedFileProvenance([
          { provenance },
          {
            provenance: unknownChangedFileProvenance(
              'git_committed_files_failed',
              committedDiff.stderr?.trim(),
            ),
          },
        ]),
      };
    }
    const committedFiles = committedDiff.stdout.split('\0').filter(Boolean);
    return {
      committed: true,
      sha: head.stdout.trim() || null,
      files: committedFiles.length ? committedFiles : (provenance.files ?? null),
      provenance:
        provenance.state === 'known' && committedFiles.length
          ? knownChangedFileProvenance(
              [
                ...new Set([
                  ...committedFiles,
                  ...provenance.files.filter((file) => !file.endsWith('/')),
                ]),
              ].toSorted(),
            )
          : provenance,
    };
  };

  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    last = await attemptOnce();
    if (last.committed || last.reason === 'clean') return last;
    // A refusal is deterministic: retrying or reclaiming space cannot change it.
    if (SPARSE_REJECTIONS.has(last.reason)) {
      return { committed: false, ...last, dirty: true };
    }
    log(
      `commit attempt ${attempt}/${attempts} failed for ${dir}: ${last.reason}${
        last.detail ? ` — ${last.detail}` : ''
      }`,
    );
    if (attempt < attempts) await sleep(attempt * 2000);
  }

  // ENOSPC self-heal: reclaim git-ignored re-creatable directories, then one
  // final attempt. Only ignored paths are ever deleted — the agent's actual
  // work is never ignored, so nothing the commit is trying to save is touched.
  if (isEnospc(last?.detail)) {
    const freed = await reclaimIgnoredDirs({ dir, git, rmDir, log });
    if (freed.length > 0) {
      log(`ENOSPC self-heal reclaimed ${freed.join(', ')} in ${dir}; retrying commit`);
      const healed = await attemptOnce();
      if (healed.committed || healed.reason === 'clean') return { ...healed, reclaimed: freed };
      last = { ...healed, reclaimed: freed };
    }
  }

  // Terminal durability failure — report whether user work sits uncommitted in
  // the tree. An unreadable status counts as dirty: unknown durability must
  // fail loud, not pass silent.
  const dirtyStatus = await git(['status', '--porcelain'], { cwd: dir });
  const dirty = dirtyStatus.exitCode === 0 ? dirtyStatus.stdout.trim() !== '' : true;
  return { committed: false, ...last, dirty };
};

// Bootstrap an EMPTY repo (unborn HEAD, zero commits) so the intent branch can
// be published. Roots an --allow-empty commit on the BASE branch (pushed first
// → becomes the remote default) and forks the intent branch off it, so an empty
// repo ends up shaped like a normal one. Seeding on the intent branch instead
// would wrongly make IT the default. No-op when HEAD exists (`not_empty`).
//   { seeded: true,  sha, baseBranch }      — base seeded + intent forked off it
//   { seeded: false, reason: 'not_empty' }  — HEAD exists; nothing to do
//   { seeded: false, reason: 'remote_not_empty' | 'remote_unknown', detail? }
//                                           — HEAD is unborn but the remote has
//                                             a branch (or could not be asked);
//                                             seeding would push unrelated history
//   { seeded: false, reason, detail }       — a git step failed
export const seedInitialCommit = async ({
  dir,
  branch, // the intent branch
  baseBranch, // resolved base name (selected → provider default → 'main')
  message = 'aidlc: initialize repository',
  author = null,
  committer = null,
  git = runGit,
  // Consulted only when HEAD does not resolve. An unborn local HEAD is a
  // genuinely empty repository only when the remote has no branch at all: a
  // clone killed during its fetch also leaves one, and seeding there would
  // push a history unrelated to the repository. Returns
  // `{ empty: true|false }`, or `{ empty: null, detail }` when it could not
  // ask. The default refuses: a caller that wants a first commit must prove
  // the remote has no branch.
  remoteIsEmpty = async () => ({ empty: null }),
}) => {
  const head = await git(['rev-parse', '--verify', 'HEAD'], { cwd: dir });
  if (head.exitCode === 0) return { seeded: false, reason: 'not_empty' };
  const remote = await remoteIsEmpty();
  if (remote?.empty !== true) {
    return {
      seeded: false,
      reason: remote?.empty === false ? 'remote_not_empty' : 'remote_unknown',
      ...(remote?.detail ? { detail: remote.detail } : {}),
    };
  }
  const base = baseBranch || 'main';
  // Root the history on the BASE branch so it — not the intent branch — becomes
  // the remote default. `checkout -B` (re)points the current unborn HEAD at the
  // base name without needing a start-point (there are no commits yet).
  const onBase = await git(['checkout', '-B', base], { cwd: dir });
  if (onBase.exitCode !== 0) {
    return { seeded: false, reason: 'base_checkout_failed', detail: onBase.stderr.trim() };
  }
  const commit = await git(
    [...gitIdentity(author, committer), 'commit', '--allow-empty', '-m', message],
    { cwd: dir },
  );
  if (commit.exitCode !== 0) {
    return { seeded: false, reason: 'commit_failed', detail: commit.stderr.trim() };
  }
  const sha = await git(['rev-parse', 'HEAD'], { cwd: dir });
  // Fork the intent branch off the freshly-rooted base so the working state
  // matches a normal repo (intent branch = base + zero lane commits).
  if (branch && branch !== base) {
    const onIntent = await git(['checkout', '-B', branch, '--end-of-options', base], {
      cwd: dir,
    });
    if (onIntent.exitCode !== 0) {
      return { seeded: false, reason: 'intent_checkout_failed', detail: onIntent.stderr.trim() };
    }
  }
  return { seeded: true, sha: sha.stdout.trim() || null, baseBranch: base };
};

// True when a git failure is caused by a full filesystem (the session mount is
// a fixed 1 GiB — AgentCore offers no larger size).
export const isEnospc = (detail) => /no space left on device|enospc/i.test(detail ?? '');

// Directory basenames that are safe to reclaim when the mount is full: they
// are git-ignored AND re-creatable by a dependency install or build.
export const RECLAIMABLE_DIR_NAMES = new Set([
  'node_modules',
  '.cache',
  '.npm',
  '.turbo',
  '.vite',
  '.parcel-cache',
  '.pnpm-store',
  '.gradle',
  'target',
  '.venv',
]);

// Enumerate git-ignored directories (collapsed `!! dir/` rows from
// `git status --ignored`) whose basename marks them re-creatable, and delete
// them. Only paths that resolve INSIDE the repo dir are ever touched.
export const reclaimIgnoredDirs = async ({
  dir,
  git = runGit,
  rmDir = (p) => rm(p, { recursive: true, force: true }),
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  const status = await git(['status', '--porcelain', '--ignored'], { cwd: dir });
  if (status.exitCode !== 0) return [];
  const freed = [];
  const root = path.resolve(dir);
  for (const line of status.stdout.split('\n')) {
    if (!line.startsWith('!! ')) continue;
    const rel = line.slice(3).trim();
    if (!rel.endsWith('/')) continue; // only whole ignored directories
    const relDir = rel.replace(/\/$/, '');
    const base = relDir.split('/').pop();
    if (!RECLAIMABLE_DIR_NAMES.has(base)) continue;
    const abs = path.resolve(root, relDir);
    if (abs !== root && !abs.startsWith(root + path.sep)) continue; // never escape the repo
    try {
      await rmDir(abs);
      freed.push(relDir);
    } catch (e) {
      log(`reclaim failed for ${relDir}:`, e?.message);
    }
  }
  return freed;
};

// Free bytes on the filesystem containing `dir` (null when unreadable). The
// disk preflight in run-stage uses this to warn BEFORE work is attempted on a
// nearly-full session mount.
export const freeDiskBytes = async ({ dir, statfsFn = statfs }) => {
  try {
    const s = await statfsFn(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
};

// Is there anything HEAD has that the remote-tracking ref does not? Used to
// skip the push (and its network/auth cost) when the tree is clean and the
// last push already landed. A missing remote-tracking ref (new branch, never
// pushed) counts as ahead. No HEAD at all (empty repo) is NOT ahead.
export const isAheadOfRemote = async ({ dir, branch, git = runGit }) => {
  const head = await git(['rev-parse', 'HEAD'], { cwd: dir });
  if (head.exitCode !== 0) return false;
  const remoteRef = `refs/remotes/origin/${branch}`;
  const remote = await git(['rev-parse', '--verify', remoteRef], { cwd: dir });
  if (remote.exitCode !== 0) return true;

  // Equality is insufficient when a cached tracking ref is stale or has
  // diverged: a remote-only commit must not be mistaken for local unpushed
  // work. Count only commits reachable from HEAD and not from the tracking ref.
  // On an unreadable graph, prefer attempting a non-force push over silently
  // declaring the checkout up to date; the push remains the durability guard.
  const localOnly = await git(['rev-list', '--count', `${remoteRef}..HEAD`], { cwd: dir });
  if (localOnly.exitCode !== 0) return true;
  const count = Number.parseInt(localOnly.stdout.trim(), 10);
  return Number.isSafeInteger(count) ? count > 0 : true;
};

// Parse `git diff --name-status -z` output without path quoting. Rename and
// copy rows contain two paths (`source`, then `destination`); every other row
// contains one. Flattening the endpoints is intentional: sensor applicability
// needs to inspect both trees, while provenance does not need the relationship.
export const parseNameStatusZ = (stdout = '') => {
  const fields = String(stdout).split('\0');
  const files = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    const source = fields[index++];
    if (source) files.push(source);
    if (status.startsWith('R') || status.startsWith('C')) {
      const destination = fields[index++];
      if (destination) files.push(destination);
    }
  }
  return files;
};

const verifiedRemoteRef = async ({ dir, ref, git }) => {
  if (!ref) return null;
  const resolved = await git(['rev-parse', '--verify', ref], { cwd: dir });
  return resolved.exitCode === 0 ? ref : null;
};

// Resolve a local ref that is known to predate the branch's unpushed work.
// Prefer the target branch's tracking ref. On a never-pushed branch, use the
// repository's recorded base branch; old payloads fall back to origin/HEAD.
// We deliberately do not guess main/master because a wrong base can suppress
// provenance. Returning null widens sensor checking through an unknown result.
const resolveUnpushedBaseRef = async ({ dir, branch, baseBranch, git }) => {
  const target = await verifiedRemoteRef({
    dir,
    ref: branch ? `refs/remotes/origin/${branch}` : null,
    git,
  });
  if (target) return target;

  const configuredBase = await verifiedRemoteRef({
    dir,
    ref: baseBranch ? `refs/remotes/origin/${baseBranch}` : null,
    git,
  });
  if (configuredBase) return configuredBase;

  const symbolicDefault = await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: dir,
  });
  if (symbolicDefault.exitCode !== 0) return null;
  const defaultRef = symbolicDefault.stdout.trim();
  if (!defaultRef.startsWith('refs/remotes/origin/')) return null;
  return verifiedRemoteRef({ dir, ref: defaultRef, git });
};

// Recover changed paths when a prior stage committed successfully but its push
// failed. The merge-base-to-HEAD range spans every unpushed commit, including
// when the target tracking ref is absent. Reducing stale/diverged refs to their
// merge base excludes remote-only history while retaining all local work.
// Rename/copy detection stays enabled and both endpoints are parsed explicitly.
// Paths remain repo-relative until commitAndPushAll returns its final result.
export const aheadFiles = async ({ dir, branch, baseBranch = null, git = runGit }) => {
  const baseRef = await resolveUnpushedBaseRef({ dir, branch, baseBranch, git });
  if (!baseRef) {
    return unknownChangedFileProvenance(
      'git_base_ref_missing',
      baseBranch ? `missing origin/${branch} and origin/${baseBranch}` : `missing origin/${branch}`,
    );
  }

  const mergeBase = await git(['merge-base', baseRef, 'HEAD'], { cwd: dir });
  if (mergeBase.exitCode !== 0 || !mergeBase.stdout.trim()) {
    return unknownChangedFileProvenance('git_merge_base_failed', mergeBase.stderr?.trim());
  }

  const diff = await git(
    [
      'diff',
      '--name-status',
      '-z',
      '--find-renames',
      '--find-copies',
      '--find-copies-harder',
      mergeBase.stdout.trim(),
      'HEAD',
    ],
    { cwd: dir },
  );
  if (diff.exitCode !== 0) {
    return unknownChangedFileProvenance('git_diff_failed', diff.stderr?.trim());
  }
  return knownChangedFileProvenance(parseNameStatusZ(diff.stdout));
};

// Push HEAD to the branch with v1 pushBranchWithRetry semantics. Returns:
//   { pushed: 'empty' }               — no commits at all (new/empty repo)
//   { pushed: true, sha, verified }   — on the remote (verified: ls-remote head
//                                       matched; a mismatch/unreadable ls-remote
//                                       still counts as pushed, like v1)
//   { pushed: false, reason, detail } — real failure after retries
// How much of a rejected push's stderr is kept for the retry's agent.
const PUSH_OUTPUT_MAX = 4000;

export const pushBranch = async ({
  dir,
  repo,
  branch,
  gitProvider,
  projectId,
  executionId,
  stageCallbackId = null,
  attempts = 3,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  if (!branch) return { pushed: false, reason: 'no_branch' };
  // An option-shaped name stored before branch names were validated would
  // publish a ref named like a git option; refuse it instead.
  if (String(branch).startsWith('-')) return { pushed: false, reason: 'invalid_branch' };

  // Empty-repo guard (v1: an expected no-op, not an error).
  const head = await git(['rev-parse', 'HEAD'], { cwd: dir });
  if (head.exitCode !== 0) return { pushed: 'empty' };
  const localHead = head.stdout.trim();

  try {
    return await withAuthenticatedRemote(
      {
        dir,
        repo,
        projectId,
        executionId,
        stageCallbackId,
        gitProvider,
        requiredAccess: 'write',
        urls,
        git,
        withGitCredential,
      },
      async (env) => {
        let lastDetail = '';
        let lastOutput = '';
        for (let attempt = 1; attempt <= attempts; attempt++) {
          // Push HEAD explicitly to the remote refspec so it works even if the
          // local branch name diverged (v1 semantics).
          const push = await git(['push', 'origin', `HEAD:refs/heads/${branch}`], {
            cwd: dir,
            env,
          });
          if (push.exitCode === 0) {
            // Remote-HEAD verification. A mismatch can be a legitimate race (the
            // remote advanced); an unreadable ls-remote falls back to trusting the
            // push exit code — both still count as pushed (v1 semantics).
            const remote = await git(['ls-remote', 'origin', branch], { cwd: dir, env });
            if (remote.exitCode === 0) {
              const remoteHead = remote.stdout.trim().split(/\s/)[0] ?? '';
              const verified = remoteHead === localHead;
              if (!verified) {
                log(`push verification mismatch for ${repo}#${branch}:`, {
                  localHead,
                  remoteHead,
                });
              }
              return { pushed: true, sha: localHead, verified };
            }
            log(`ls-remote failed for ${repo}#${branch}; trusting push exit code`);
            return { pushed: true, sha: localHead, verified: false };
          }
          lastOutput = (push.stderr || '').trim().slice(-PUSH_OUTPUT_MAX);
          lastDetail = lastOutput.slice(-500);
          log(`push attempt ${attempt}/${attempts} failed for ${repo}#${branch}`);
          if (attempt < attempts) await sleep(attempt * 2000);
        }
        // `output` keeps more of git's stderr than `detail`: a remote's
        // rejection names the offending files and lines before its trailer.
        return { pushed: false, reason: 'push_failed', detail: lastDetail, output: lastOutput };
      },
    );
  } catch (error) {
    const result = {
      pushed: false,
      reason:
        error.message === 'remote_set_url_failed'
          ? 'remote_set_url_failed'
          : 'credential_unavailable',
      detail: error.code || error.message,
    };
    log(`push failed for ${gitProvider}: ${result.reason}`);
    return result;
  }
};

export const toWorkspaceRelative = (files = [], { url, multi }) => {
  if (!multi) return [...files];
  const projectPrefix = `${repoCheckoutPath(url)}/`;
  // Both callers consume repository-relative Git output. A path can itself
  // start with the checkout prefix; its spelling does not change its origin.
  return files.map((file) => `${projectPrefix}${file}`);
};

// Keep lane operations on the same validated layout as checkout and recovery.
export { repoTargetDir };

// Authenticated fetch — lane branching and merge-back need current remote refs.
//   { fetched: true }                    — remote refs are current
//   { fetched: false, reason, detail }   — set-url or fetch failure
// Authenticated `ls-remote --heads` in the same broker credential scope as
// fetchOrigin. With `branch` it asks about that one branch; without it, about
// any branch at all. Returns:
//   { exists: true|false }               — definitive answer
//   { exists: null, reason, detail }     — could not determine (set-url / ls-remote failed)
// A null result lets the caller decide (init-ws treats "unknown" as "try the
// push" so a genuinely-missing branch is still established).
const queryRemoteHeads = async ({
  dir,
  repo,
  branch = null,
  gitProvider,
  projectId,
  executionId,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
}) => {
  try {
    return await withAuthenticatedRemote(
      {
        dir,
        repo,
        projectId,
        executionId,
        gitProvider,
        requiredAccess: 'read',
        urls,
        git,
        withGitCredential,
      },
      async (env) => {
        const args = ['ls-remote', '--heads', 'origin'];
        if (branch) args.push(branch);
        const ls = await git(args, { cwd: dir, env });
        if (ls.exitCode !== 0) {
          return {
            exists: null,
            reason: 'ls_remote_failed',
            detail: ls.stderr.trim().slice(-500),
          };
        }
        return { exists: ls.stdout.trim() !== '' };
      },
    );
  } catch (error) {
    return {
      exists: null,
      reason: 'credential_unavailable',
      detail: error.code || error.message,
    };
  }
};

// Does <branch> exist on the remote?
export const remoteBranchExists = async (options) => {
  if (!options.branch) return { exists: null, reason: 'no_branch' };
  return queryRemoteHeads(options);
};

// Does the remote have ANY branch? Used before seeding a first commit: an
// unborn local HEAD is only a genuinely empty repository when the remote has
// no branch at all.
export const remoteHasBranches = async (options) => queryRemoteHeads(options);

export const fetchOrigin = async ({
  dir,
  repo,
  gitProvider,
  projectId,
  executionId,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
}) => {
  try {
    return await withAuthenticatedRemote(
      {
        dir,
        repo,
        projectId,
        executionId,
        gitProvider,
        requiredAccess: 'read',
        urls,
        git,
        withGitCredential,
      },
      async (env) => {
        const fetch = await git(['fetch', 'origin', '--prune'], { cwd: dir, env });
        if (fetch.exitCode !== 0) {
          return {
            fetched: false,
            reason: 'fetch_failed',
            detail: fetch.stderr.trim().slice(-500),
          };
        }
        return { fetched: true };
      },
    );
  } catch (error) {
    return {
      fetched: false,
      reason: 'credential_unavailable',
      detail: error.code || error.message,
    };
  }
};

// ── Shallow-checkout history (workspace.js clones --depth 1) ────────────────
// A shallow clone carries no history below its boundary, and a plain fetch
// does not reliably fill it in: a branch forked deep in history arrives with
// only part of its ancestry. Operations that walk history (merge bases,
// ancestry checks, diffs of stored commits) therefore deepen ON DEMAND,
// inside the credential scope, until their condition holds. A full clone
// (`is-shallow-repository` false) never fetches anything here.
const DEEPEN_STEPS = Object.freeze([50, 500, 5000]);

export const isShallowRepository = async ({ dir, git = runGit }) => {
  const res = await git(['rev-parse', '--is-shallow-repository'], { cwd: dir });
  return res.exitCode === 0 && res.stdout.trim() === 'true';
};

// Deepen `dir` until `satisfied()` holds: --deepen in growing steps, then
// --unshallow. Never throws.
//   { ok: true, deepened }          — condition holds (deepened: fetches run)
//   { ok: true, deepened, exhausted: true } — full history, condition still
//                                     false: the caller's own check decides
//   { ok: false, reason, detail }   — a deepen fetch failed
export const deepenUntil = async ({
  dir,
  repo,
  projectId,
  executionId,
  gitProvider,
  urls = {},
  satisfied,
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  steps = DEEPEN_STEPS,
}) => {
  if (!(await isShallowRepository({ dir, git })) || (await satisfied())) {
    return { ok: true, deepened: 0 };
  }
  const fetchHistory = async (args) => {
    try {
      return await withAuthenticatedRemote(
        {
          dir,
          repo,
          projectId,
          executionId,
          gitProvider,
          requiredAccess: 'read',
          urls,
          git,
          withGitCredential,
        },
        (env) => git(['fetch', ...args, 'origin'], { cwd: dir, env }),
      );
    } catch (error) {
      return { credentialError: error.code || error.message };
    }
  };
  let deepened = 0;
  for (const n of steps) {
    const fetch = await fetchHistory([`--deepen=${n}`]);
    if (fetch.credentialError) {
      return { ok: false, reason: 'credential_unavailable', detail: fetch.credentialError };
    }
    // A server that serves shallow clones but not relative deepening (no
    // deepen-relative capability) refuses every --deepen: go straight to the
    // full history rather than failing the operation the old full clone ran.
    if (fetch.exitCode !== 0) break;
    deepened += 1;
    if (await satisfied()) return { ok: true, deepened };
    if (!(await isShallowRepository({ dir, git }))) return { ok: true, deepened, exhausted: true };
  }
  const unshallow = await fetchHistory(['--unshallow']);
  if (unshallow.credentialError) {
    return { ok: false, reason: 'credential_unavailable', detail: unshallow.credentialError };
  }
  if (unshallow.exitCode !== 0) {
    return { ok: false, reason: 'deepen_failed', detail: unshallow.stderr.trim().slice(-500) };
  }
  deepened += 1;
  if (await satisfied()) return { ok: true, deepened };
  return { ok: true, deepened, exhausted: true };
};

// Deepen until <a> and <b> share a merge base. `git merge-base` exits 1 only
// when both refs resolve and share no history, which is the one case more
// history can fix; a ref that doesn't resolve (128) is left to the caller's
// own missing-branch check rather than downloading the whole history. Two
// branches with truly no common history stay unrelated, and the caller's
// merge reports that itself.
const ensureMergeBase = (args, a, b) =>
  deepenUntil({
    ...args,
    satisfied: async () =>
      (await (args.git ?? runGit)(['merge-base', a, b], { cwd: args.dir })).exitCode !== 1,
  });

// Ensure the unit-lane branch exists locally AND remotely, branched from the
// intent branch's remote HEAD (docs/v2-parallel.md A3: lane start). An existing
// remote unit branch (lane retry / relaunch / re-init after a wiped mount) is
// checked out as-is. If the first push was rejected but the local branch still
// exists, retry publishes that local ref without resetting its committed work.
// Only a lane with neither a remote nor local unit ref is recreated from
// origin/<intentBranch>. Never throws.
//
// `restartFromIntent` is for a lane whose unit was already integrated (a
// revision of a merged unit). A squash or rebase merge leaves the unit
// branch's own commits off the intent branch, so resuming that branch would
// put the already-delivered work in the next PR again. Instead, a unit
// branch the intent branch does not contain, or one deleted on merge, is
// restarted from origin/<intentBranch>; an existing remote branch is replaced
// with --force-with-lease against the head just fetched. A unit branch the
// intent branch already contains (a merge-commit merge) is resumed as before.
//   { ready: true,  created, sha, restarted? } — checkout on the unit branch
//   { ready: false, reason, detail? }    — fetch / missing intent branch / git failure
export const ensureLaneBranch = async ({
  dir,
  repo,
  unitBranch,
  intentBranch,
  restartFromIntent = false,
  gitProvider,
  projectId,
  executionId,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  sleep,
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  if (!unitBranch || !intentBranch) return { ready: false, reason: 'missing_branch' };
  const fetch = await fetchOrigin({
    dir,
    repo,
    projectId,
    executionId,
    gitProvider,
    urls,
    git,
    withGitCredential,
  });
  if (!fetch.fetched) return { ready: false, ...fetch };

  const remoteUnitRef = `refs/remotes/origin/${unitBranch}`;
  const localUnitRef = `refs/heads/${unitBranch}`;
  const remoteUnit = await git(['rev-parse', '--verify', remoteUnitRef], {
    cwd: dir,
  });
  const localUnit = await git(['rev-parse', '--verify', localUnitRef], { cwd: dir });
  if (restartFromIntent) {
    const restarted = await restartLaneBranch({
      dir,
      repo,
      unitBranch,
      intentBranch,
      remoteUnitSha: remoteUnit.exitCode === 0 ? remoteUnit.stdout.trim() : null,
      gitProvider,
      projectId,
      executionId,
      urls,
      git,
      withGitCredential,
      sleep,
      log,
    });
    if (restarted) return restarted;
  }
  if (remoteUnit.exitCode === 0) {
    if (localUnit.exitCode === 0 && localUnit.stdout.trim() !== remoteUnit.stdout.trim()) {
      // A shallow boundary between the two would read as "not an ancestor"
      // and reset the local branch, discarding its unpublished commits.
      const history = await ensureMergeBase(
        { dir, repo, projectId, executionId, gitProvider, urls, git, withGitCredential },
        remoteUnitRef,
        localUnitRef,
      );
      if (!history.ok) return { ready: false, reason: history.reason, detail: history.detail };
      const remoteIsAncestor = await git(
        ['merge-base', '--is-ancestor', remoteUnitRef, localUnitRef],
        { cwd: dir },
      );
      if (remoteIsAncestor.exitCode === 0) {
        const checkout = await git(['checkout', '--end-of-options', unitBranch], { cwd: dir });
        if (checkout.exitCode !== 0) {
          return { ready: false, reason: 'checkout_failed', detail: checkout.stderr.trim() };
        }
        const push = await pushBranch({
          dir,
          repo,
          branch: unitBranch,
          gitProvider,
          projectId,
          executionId,
          urls,
          git,
          withGitCredential,
          sleep,
          log,
        });
        if (push.pushed !== true && push.pushed !== 'empty') {
          return { ready: false, reason: push.reason ?? 'push_failed', detail: push.detail };
        }
        return { ready: true, created: false, sha: localUnit.stdout.trim() };
      }
    }
    const checkout = await git(['checkout', '-B', unitBranch, remoteUnitRef], { cwd: dir });
    if (checkout.exitCode !== 0) {
      return { ready: false, reason: 'checkout_failed', detail: checkout.stderr.trim() };
    }
    return { ready: true, created: false, sha: remoteUnit.stdout.trim() };
  }

  if (localUnit.exitCode === 0) {
    const checkout = await git(['checkout', '--end-of-options', unitBranch], { cwd: dir });
    if (checkout.exitCode !== 0) {
      return { ready: false, reason: 'checkout_failed', detail: checkout.stderr.trim() };
    }
    const push = await pushBranch({
      dir,
      repo,
      branch: unitBranch,
      gitProvider,
      projectId,
      executionId,
      urls,
      git,
      withGitCredential,
      sleep,
      log,
    });
    if (push.pushed !== true && push.pushed !== 'empty') {
      return { ready: false, reason: push.reason ?? 'push_failed', detail: push.detail };
    }
    return { ready: true, created: true, sha: localUnit.stdout.trim() };
  }

  const remoteIntent = await git(['rev-parse', '--verify', `refs/remotes/origin/${intentBranch}`], {
    cwd: dir,
  });
  if (remoteIntent.exitCode !== 0) {
    // The intent branch must exist remotely before any lane can fork it (the
    // pre-section stages pushed it). Its absence is a hard, actionable error.
    return { ready: false, reason: 'intent_branch_missing', detail: intentBranch };
  }
  const create = await git(['checkout', '-B', unitBranch, `refs/remotes/origin/${intentBranch}`], {
    cwd: dir,
  });
  if (create.exitCode !== 0) {
    return { ready: false, reason: 'checkout_failed', detail: create.stderr.trim() };
  }
  // Register the branch remotely NOW: a later wiped-mount self-heal re-clones
  // and checks the branch out from the remote — it must already be there.
  const push = await pushBranch({
    dir,
    repo,
    branch: unitBranch,
    gitProvider,
    projectId,
    executionId,
    urls,
    git,
    withGitCredential,
    sleep,
    log,
  });
  if (push.pushed !== true && push.pushed !== 'empty') {
    return { ready: false, reason: push.reason ?? 'push_failed', detail: push.detail };
  }
  return { ready: true, created: true, sha: remoteIntent.stdout.trim() };
};

// ensureLaneBranch's restartFromIntent. Returns null to resume the existing
// remote unit branch (the intent branch already contains it), otherwise the
// ensureLaneBranch result of restarting it from origin/<intentBranch>.
const restartLaneBranch = async ({
  dir,
  repo,
  unitBranch,
  intentBranch,
  remoteUnitSha,
  gitProvider,
  projectId,
  executionId,
  urls,
  git,
  withGitCredential,
  sleep,
  log,
}) => {
  const intentRef = `refs/remotes/origin/${intentBranch}`;
  const remoteIntent = await git(['rev-parse', '--verify', intentRef], { cwd: dir });
  if (remoteIntent.exitCode !== 0) {
    return { ready: false, reason: 'intent_branch_missing', detail: intentBranch };
  }
  const intentSha = remoteIntent.stdout.trim();
  if (remoteUnitSha) {
    const history = await ensureMergeBase(
      { dir, repo, projectId, executionId, gitProvider, urls, git, withGitCredential },
      `refs/remotes/origin/${unitBranch}`,
      intentRef,
    );
    if (!history.ok) return { ready: false, reason: history.reason, detail: history.detail };
    const contained = await git(
      ['merge-base', '--is-ancestor', `refs/remotes/origin/${unitBranch}`, intentRef],
      { cwd: dir },
    );
    if (contained.exitCode === 0) return null;
  }
  const checkout = await git(['checkout', '-B', unitBranch, intentRef], { cwd: dir });
  if (checkout.exitCode !== 0) {
    return { ready: false, reason: 'checkout_failed', detail: checkout.stderr.trim() };
  }
  if (!remoteUnitSha) {
    const push = await pushBranch({
      dir,
      repo,
      branch: unitBranch,
      gitProvider,
      projectId,
      executionId,
      urls,
      git,
      withGitCredential,
      sleep,
      log,
    });
    if (push.pushed !== true && push.pushed !== 'empty') {
      return { ready: false, reason: push.reason ?? 'push_failed', detail: push.detail };
    }
    return { ready: true, created: true, sha: intentSha, restarted: true };
  }
  // Same refusal as pushBranch: never publish a ref named like a git option.
  if (unitBranch.startsWith('-')) return { ready: false, reason: 'invalid_branch' };
  try {
    return await withAuthenticatedRemote(
      {
        dir,
        repo,
        projectId,
        executionId,
        gitProvider,
        requiredAccess: 'write',
        urls,
        git,
        withGitCredential,
      },
      async (env) => {
        const push = await git(
          [
            'push',
            `--force-with-lease=refs/heads/${unitBranch}:${remoteUnitSha}`,
            'origin',
            `HEAD:refs/heads/${unitBranch}`,
          ],
          { cwd: dir, env },
        );
        if (push.exitCode !== 0) {
          return {
            ready: false,
            reason: 'push_failed',
            detail: (push.stderr || '').trim().slice(-500),
          };
        }
        return { ready: true, created: false, sha: intentSha, restarted: true };
      },
    );
  } catch (error) {
    return {
      ready: false,
      reason:
        error.message === 'remote_set_url_failed'
          ? 'remote_set_url_failed'
          : 'credential_unavailable',
      detail: error.code || error.message,
    };
  }
};

// Serialized fan-in merge (docs/v2-parallel.md A3: lane end): merge the unit
// branch into the intent branch with --no-ff and push. Runs in the INTENT
// session's workspace; the caller (orchestrator) serializes calls via its
// merge lock — this function additionally makes each call IDEMPOTENT so a
// re-dispatched merge step (durable retry) is safe:
//   - the local intent branch is reset to the remote (`checkout -B` onto
//     origin/<intentBranch>) so remote state is always the merge base,
//   - an already-merged unit branch short-circuits (`up_to_date`).
// A conflict aborts cleanly (tree left pristine) and reports the conflicted
// paths — the WP6 conflict-resolution stage consumes them; until then the
// lane fails halt-and-ask style. Never throws.
//   { merged: true,  sha, pushed }             — merge commit on the remote
//   { merged: 'up_to_date', sha }              — nothing to do (replay/retry)
//   { merged: false, reason, detail?, conflicts? }
export const mergeBranchNoFf = async ({
  dir,
  repo,
  intentBranch,
  unitBranch,
  message,
  author = null,
  committer,
  gitProvider,
  projectId,
  executionId,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  resolveGitCommitter = defaultResolveGitCommitter,
  sleep,
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  if (!unitBranch || !intentBranch) return { merged: false, reason: 'missing_branch' };
  const fetch = await fetchOrigin({
    dir,
    repo,
    projectId,
    executionId,
    gitProvider,
    urls,
    git,
    withGitCredential,
  });
  if (!fetch.fetched) return { merged: false, ...fetch };

  const remoteUnit = await git(['rev-parse', '--verify', `refs/remotes/origin/${unitBranch}`], {
    cwd: dir,
  });
  if (remoteUnit.exitCode !== 0) {
    return { merged: false, reason: 'unit_branch_missing', detail: unitBranch };
  }
  const remoteIntent = await git(['rev-parse', '--verify', `refs/remotes/origin/${intentBranch}`], {
    cwd: dir,
  });
  if (remoteIntent.exitCode !== 0) {
    return { merged: false, reason: 'intent_branch_missing', detail: intentBranch };
  }
  // Shallow checkout: the merge and the already-merged check below both need
  // the branches' shared history locally.
  const history = await ensureMergeBase(
    { dir, repo, projectId, executionId, gitProvider, urls, git, withGitCredential },
    `refs/remotes/origin/${intentBranch}`,
    `refs/remotes/origin/${unitBranch}`,
  );
  if (!history.ok) return { merged: false, reason: history.reason, detail: history.detail };

  // Remote is the merge base: reset the local intent branch onto it so a
  // stale local ref (parallel merges landed since this workspace last moved)
  // can never produce a divergent merge.
  const checkout = await git(
    ['checkout', '-B', intentBranch, `refs/remotes/origin/${intentBranch}`],
    { cwd: dir },
  );
  if (checkout.exitCode !== 0) {
    return { merged: false, reason: 'checkout_failed', detail: checkout.stderr.trim() };
  }

  // Idempotency: a re-dispatched merge step after the merge already landed.
  const ancestor = await git(
    ['merge-base', '--is-ancestor', `refs/remotes/origin/${unitBranch}`, 'HEAD'],
    { cwd: dir },
  );
  if (ancestor.exitCode === 0) {
    return { merged: 'up_to_date', sha: remoteIntent.stdout.trim() };
  }

  const effectiveCommitter =
    committer === undefined
      ? await resolveCommitterFor({
          projectId,
          executionId,
          gitProvider,
          repo,
          urls,
          resolveGitCommitter,
        }).catch(() => null)
      : committer;
  const merge = await git(
    [
      ...gitIdentity(author, effectiveCommitter),
      'merge',
      '--no-ff',
      '-m',
      message,
      `refs/remotes/origin/${unitBranch}`,
    ],
    { cwd: dir },
  );
  if (merge.exitCode !== 0) {
    // Conflict → collect the conflicted paths, then leave the tree PRISTINE.
    const conflicted = await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir });
    const conflicts = conflicted.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    await git(['merge', '--abort'], { cwd: dir }); // best-effort; no-op when the merge never started
    return {
      merged: false,
      reason: conflicts.length ? 'merge_conflict' : 'merge_failed',
      detail: merge.stderr.trim().slice(-500),
      conflicts,
    };
  }
  const head = await git(['rev-parse', 'HEAD'], { cwd: dir });
  const push = await pushBranch({
    dir,
    repo,
    branch: intentBranch,
    gitProvider,
    projectId,
    executionId,
    urls,
    git,
    withGitCredential,
    sleep,
    log,
  });
  if (push.pushed !== true) {
    // Merged locally but not on the remote — the retry path resets onto the
    // remote and redoes the merge, so report this as a plain failure value.
    return { merged: false, reason: push.reason ?? 'push_failed', detail: push.detail };
  }
  return { merged: true, sha: head.stdout.trim() || null, pushed: true };
};

// ── Conflict-resolution primitives (docs/v2-parallel.md WP6) ────────────────
// The conflict-resolution stage runs in the LANE session: the intent branch is
// merged INTO the unit branch (reverse direction), leaving real conflict
// markers for the agent to resolve; the ENGINE then validates + concludes the
// merge commit and pushes the unit branch. merge-lane's retry is then clean —
// the intent branch never holds an in-progress merge.

// Start the reverse merge and LEAVE the conflicts in the tree. Never throws.
//   { conflicted: true,  conflicts: [paths] }  — markers in the tree, MERGE_HEAD set
//   { conflicted: false, merged: true, sha }   — merged cleanly (nothing to resolve)
//   { conflicted: false, merged: 'up_to_date' }— intent already contained
//   { conflicted: false, error, detail }       — fetch/checkout/merge machinery failure
export const beginConflictMerge = async ({
  dir,
  repo,
  unitBranch,
  intentBranch,
  message,
  author = null,
  committer,
  gitProvider,
  projectId,
  executionId,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  resolveGitCommitter = defaultResolveGitCommitter,
}) => {
  if (!unitBranch || !intentBranch) return { conflicted: false, error: 'missing_branch' };
  const fetch = await fetchOrigin({
    dir,
    repo,
    projectId,
    executionId,
    gitProvider,
    urls,
    git,
    withGitCredential,
  });
  if (!fetch.fetched) return { conflicted: false, error: fetch.reason, detail: fetch.detail };

  const checkout = await git(['checkout', '-B', unitBranch, `refs/remotes/origin/${unitBranch}`], {
    cwd: dir,
  });
  if (checkout.exitCode !== 0) {
    return { conflicted: false, error: 'checkout_failed', detail: checkout.stderr.trim() };
  }
  const history = await ensureMergeBase(
    { dir, repo, projectId, executionId, gitProvider, urls, git, withGitCredential },
    `refs/remotes/origin/${intentBranch}`,
    'HEAD',
  );
  if (!history.ok) return { conflicted: false, error: history.reason, detail: history.detail };
  const ancestor = await git(
    ['merge-base', '--is-ancestor', `refs/remotes/origin/${intentBranch}`, 'HEAD'],
    { cwd: dir },
  );
  if (ancestor.exitCode === 0) return { conflicted: false, merged: 'up_to_date' };

  const effectiveCommitter =
    committer === undefined
      ? await resolveCommitterFor({
          projectId,
          executionId,
          gitProvider,
          repo,
          urls,
          resolveGitCommitter,
        }).catch(() => null)
      : committer;
  const merge = await git(
    [
      ...gitIdentity(author, effectiveCommitter),
      'merge',
      '--no-ff',
      '-m',
      message,
      `refs/remotes/origin/${intentBranch}`,
    ],
    { cwd: dir },
  );
  if (merge.exitCode === 0) {
    const head = await git(['rev-parse', 'HEAD'], { cwd: dir });
    return { conflicted: false, merged: true, sha: head.stdout.trim() || null };
  }
  const conflicted = await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir });
  const conflicts = conflicted.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  if (conflicts.length === 0) {
    // Merge failed for a NON-conflict reason — leave nothing half-done.
    await git(['merge', '--abort'], { cwd: dir });
    return { conflicted: false, error: 'merge_failed', detail: merge.stderr.trim().slice(-500) };
  }
  // Snapshot the staged merge state before the agent edits anything; conclude
  // checks sparse checkouts against it (null = unreadable, conclude refuses).
  const baseline = await captureStagedBaseline({ dir, git });
  return { conflicted: true, conflicts, baseline };
};

// Conflict-marker scan — the deterministic verification gate after the agent
// edited the conflicted files. `git diff --check` is unreliable post-`add`;
// scanning the named files for marker lines is exact and content-based.
const MARKER_RE = /^(<{7}(\s|$)|={7}$|>{7}(\s|$)|\|{7}(\s|$))/m;
export const findRemainingConflictMarkers = async ({ dir, files, readFileImpl }) => {
  const readFileFn = readFileImpl ?? readFile;
  const remaining = [];
  for (const file of files) {
    try {
      const text = await readFileFn(path.join(dir, file), 'utf8');
      if (MARKER_RE.test(text)) remaining.push(file);
    } catch {
      // A conflicted file the agent DELETED counts as resolved-by-deletion;
      // `git add -A` below records the deletion.
    }
  }
  return remaining;
};

// Conclude the resolved merge: verify no markers remain in the previously
// conflicted files, stage everything, commit (completing MERGE_HEAD with the
// engine identity), and push the unit branch. On validation failure the
// in-progress merge is ABORTED (pristine tree for the halt-and-ask retry).
//   { concluded: true, sha, pushed }
//   { concluded: false, reason: 'markers_remain', remaining } — aborted
//   { concluded: false, reason, detail }                      — aborted
//   { concluded: false, reason: 'sparse_outside_selection' | 'sparse_check_failed',
//     detail, outsideSelection? }                             — aborted
// `conflicts` and `baseline` must come from beginConflictMerge (captured
// BEFORE the agent ran): in a sparse checkout only those conflicted paths may
// change outside the selection, and the merge's other staged entries must stay
// exactly as Git staged them.
export const concludeConflictMerge = async ({
  dir,
  repo,
  unitBranch,
  conflicts = [],
  baseline = null,
  author = null,
  committer,
  gitProvider,
  projectId,
  executionId,
  urls = {},
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  resolveGitCommitter = defaultResolveGitCommitter,
  sleep,
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  const abort = async () => {
    await git(['merge', '--abort'], { cwd: dir });
  };
  const remaining = await findRemainingConflictMarkers({ dir, files: conflicts });
  if (remaining.length) {
    await abort();
    return { concluded: false, reason: 'markers_remain', remaining };
  }
  // A CLEAN reverse merge was auto-committed by beginConflictMerge (no
  // MERGE_HEAD) — nothing to stage or commit; only the push remains.
  const inProgress =
    (await git(['rev-parse', '--verify', 'MERGE_HEAD'], { cwd: dir })).exitCode === 0;
  const effectiveCommitter =
    committer === undefined
      ? await resolveCommitterFor({
          projectId,
          executionId,
          gitProvider,
          repo,
          urls,
          resolveGitCommitter,
        }).catch(() => null)
      : committer;
  if (inProgress) {
    await ensureRuntimeExcludes({ dir });
    // Merges materialize conflicted paths even outside the sparse selection.
    // Their resolutions must enter the index before checking for unmerged paths.
    const add = await git(['add', '-A', '--sparse'], { cwd: dir });
    if (add.exitCode !== 0) {
      await abort();
      return { concluded: false, reason: 'add_failed', detail: add.stderr.trim() };
    }
    // Anything still unmerged in the INDEX (a path the scan couldn't see, e.g.
    // a rename/rename conflict) blocks the commit — verify the index is clean.
    const unmerged = await git(['diff', '--name-only', '--diff-filter=U'], { cwd: dir });
    if (unmerged.stdout.trim() !== '') {
      await abort();
      return {
        concluded: false,
        reason: 'markers_remain',
        remaining: unmerged.stdout.trim().split('\n'),
      };
    }
    const rejected = sparseRejection(
      await checkSparseSelection({ dir, git, baseline, allowed: conflicts }),
    );
    if (rejected) {
      await abort();
      return { concluded: false, ...rejected };
    }
    // `git commit` with no -m completes the merge using MERGE_MSG (the message
    // beginConflictMerge supplied via -m).
    const commit = await git([...gitIdentity(author, effectiveCommitter), 'commit', '--no-edit'], {
      cwd: dir,
    });
    if (commit.exitCode !== 0) {
      await abort();
      return { concluded: false, reason: 'commit_failed', detail: commit.stderr.trim() };
    }
  }
  const head = await git(['rev-parse', 'HEAD'], { cwd: dir });
  const push = await pushBranch({
    dir,
    repo,
    branch: unitBranch,
    gitProvider,
    projectId,
    executionId,
    urls,
    git,
    withGitCredential,
    sleep,
    log,
  });
  if (push.pushed !== true) {
    // The resolution commit exists locally; the retry path re-begins from the
    // remote, so report a plain failure value (no state to unwind).
    return { concluded: false, reason: push.reason ?? 'push_failed', detail: push.detail };
  }
  return { concluded: true, sha: head.stdout.trim() || null, pushed: true };
};

// A refused sparse commit leaves the stage's work for that repository only in
// the session workspace, which a wiped mount loses. Make it durable without
// touching the intent branch: snapshot the staged index (commitAll staged
// everything before refusing) as a commit on top of HEAD and push it to
// `<prefix>/<sha>`. Naming the ref after its own commit means a later refusal
// (another leg, re-drive or attempt, possibly from a fresh clone that never
// saw this snapshot) cannot replace it, so the push is not forced. The index
// and the working tree stay exactly as they are. Never throws; returns
// { ref, sha } or { ref, error }.
const preserveRefusedState = async ({
  dir,
  repo,
  prefix,
  message,
  author,
  committer,
  gitProvider,
  projectId,
  executionId,
  stageCallbackId = null,
  urls,
  git,
  withGitCredential,
}) => {
  let ref = prefix;
  const failed = (step, result) => ({
    ref,
    error: `${step} failed${result?.stderr?.trim() ? `: ${result.stderr.trim().slice(-300)}` : ''}`,
  });
  const tree = await git(['write-tree'], { cwd: dir });
  if (tree.exitCode !== 0) return failed('write-tree', tree);
  const head = await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { cwd: dir });
  const parent = head.exitCode === 0 ? ['-p', head.stdout.trim()] : [];
  const commit = await git(
    [
      ...gitIdentity(author, committer),
      'commit-tree',
      tree.stdout.trim(),
      ...parent,
      '-m',
      message,
    ],
    { cwd: dir },
  );
  if (commit.exitCode !== 0) return failed('commit-tree', commit);
  const sha = commit.stdout.trim();
  ref = `${prefix}/${sha}`;
  const valid = await git(['check-ref-format', ref], { cwd: dir });
  if (valid.exitCode !== 0) return failed('check-ref-format', valid);
  try {
    const push = await withAuthenticatedRemote(
      {
        dir,
        repo,
        projectId,
        executionId,
        stageCallbackId,
        gitProvider,
        requiredAccess: 'write',
        urls,
        git,
        withGitCredential,
      },
      (env) => git(['push', 'origin', `${sha}:${ref}`], { cwd: dir, env }),
    );
    return push.exitCode === 0 ? { ref, sha } : failed('push', push);
  } catch (error) {
    return { ref, error: error.code || error.message };
  }
};

// The deterministic stage-exit hook: commit + (when needed) push every repo of
// the intent. One call after EVERY stage exit (success, park, fail). Never
// throws.
//
// Returns { ok, committed, results }:
//   ok        — no repo had a REAL push failure (clean trees, empty repos and
//               up-to-date remotes are neutral, mirroring v1's aggregation)
//   committed — at least one repo got a new commit from THIS call (the caller
//               uses this to decide whether a push failure risks new work)
// `refusedRefPrefix` is where a refused sparse commit is preserved, one ref per
// snapshot below it (preserveRefusedState); the result row then carries
// `preserved`.
export const commitAndPushAll = async ({
  repos = [],
  workspaceDir,
  branch,
  baseBranch = null,
  baseBranches = null,
  gitProvider,
  repoProviders = null,
  projectId,
  executionId,
  // The attempt pushing. A grant-less runtime declares it so the broker can
  // serve the park-exit push (docs/concepts/execution.md, Source control).
  stageCallbackId = null,
  message,
  messages = null, // { [repoUrl]: message } — overrides `message` for those repos
  author = null,
  refusedRefPrefix = null,
  urlsFor = null, // (repoUrl) => { clean, auth } — test seam for file:// remotes
  git = runGit,
  withGitCredential = defaultWithGitCredential,
  resolveGitCommitter = defaultResolveGitCommitter,
  sleep,
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  const results = [];
  const multi = repos.length > 1;
  for (const repo of repos) {
    const url = typeof repo === 'string' ? repo : repo.url;
    const provider =
      (typeof repo === 'object' && repo?.provider) ||
      repoProviders?.[url] ||
      gitProvider ||
      'github';
    const repoBaseBranch = baseBranches?.[url] ?? baseBranch;
    const dir = repoTargetDir({ url, workspaceDir, multi });
    const urls = urlsFor ? urlsFor(url) : {};
    try {
      const committer = await resolveCommitterFor({
        projectId,
        executionId,
        stageCallbackId,
        gitProvider: provider,
        repo: url,
        urls,
        resolveGitCommitter,
      }).catch(() => null);
      const commit = await commitAll({
        dir,
        message: messages?.[url] ?? message,
        author,
        committer,
        git,
        sleep,
        log,
      });
      const toWorkspaceProvenance = (provenance) =>
        mapKnownChangedFiles(provenance, (file) =>
          toWorkspaceRelative([file], { url, multi }).at(0),
        );
      if (
        commit.reason === 'add_failed' ||
        commit.reason === 'commit_failed' ||
        SPARSE_REJECTIONS.has(commit.reason)
      ) {
        const provenance = toWorkspaceProvenance(commit.provenance);
        const files = provenance.state === 'known' ? provenance.files : null;
        const preserved =
          refusedRefPrefix && SPARSE_REJECTIONS.has(commit.reason)
            ? await preserveRefusedState({
                dir,
                repo: url,
                prefix: refusedRefPrefix,
                message: messages?.[url] ?? message,
                author,
                committer,
                gitProvider: provider,
                projectId,
                executionId,
                stageCallbackId,
                urls,
                git,
                withGitCredential,
              })
            : null;
        results.push({
          repo: url,
          ...commit,
          provenance,
          files,
          pushed: false,
          ...(preserved ? { preserved } : {}),
        });
        continue;
      }
      // Skip the network when there is provably nothing to push: no new
      // commit AND the remote-tracking ref matches HEAD. A clean tree with an
      // ahead HEAD still pushes — it retries a previously failed push.
      const ahead = !commit.committed && (await isAheadOfRemote({ dir, branch, git }));
      if (!commit.committed && !ahead) {
        const provenance = toWorkspaceProvenance(commit.provenance);
        const files = provenance.state === 'known' ? provenance.files : null;
        results.push({ repo: url, ...commit, provenance, files, pushed: 'up_to_date' });
        continue;
      }
      const repoProvenance =
        !commit.committed && commit.provenance?.state === 'known'
          ? await aheadFiles({ dir, branch, baseBranch: repoBaseBranch, git })
          : commit.provenance;
      const provenance = toWorkspaceProvenance(repoProvenance);
      const files = provenance.state === 'known' ? provenance.files : null;
      const push = await pushBranch({
        dir,
        repo: url,
        branch,
        gitProvider: provider,
        projectId,
        executionId,
        stageCallbackId,
        urls,
        git,
        withGitCredential,
        sleep,
        log,
      });
      results.push({ repo: url, ...commit, provenance, files, ...push });
    } catch (err) {
      // Defensive: nothing in this module should throw, but a git layer bug
      // must never take down stage bookkeeping.
      log(`commitAndPushAll crashed for ${url}:`, err?.message);
      results.push({
        repo: url,
        committed: false,
        pushed: false,
        reason: 'engine_crashed',
        detail: err?.message,
        provenance: unknownChangedFileProvenance('engine_crashed', err?.message),
        files: null,
      });
    }
  }
  const ok = results.every(
    (r) => r.pushed === true || r.pushed === 'empty' || r.pushed === 'up_to_date',
  );
  const committed = results.some((r) => r.committed === true);
  return { ok, committed, results };
};

// Undo the branch's unpushed commits, keeping their changes in the working
// tree (`git reset --mixed` onto the fetched remote branch), so the next
// engine commit replaces them. Used before retrying a stage whose push was
// rejected for its content: committing on top would keep the rejected
// content in the history the push carries. Never throws. Per repository:
//   { discarded: true, shas }            — commits undone (oldest first)
//   { discarded: 'none' }                — nothing unpushed
//   { discarded: false, reason, detail } — fetch failed, or no remote branch
//                                          or a diverged one to reset onto
export const discardUnpushedCommits = async ({
  repos = [],
  workspaceDir,
  branch,
  gitProvider,
  repoProviders = null,
  projectId,
  executionId,
  urlsFor = null,
  git = runGit,
  withGitCredential = defaultWithGitCredential,
}) => {
  const results = [];
  const multi = repos.length > 1;
  for (const repo of repos) {
    const url = typeof repo === 'string' ? repo : repo.url;
    const provider =
      (typeof repo === 'object' && repo?.provider) ||
      repoProviders?.[url] ||
      gitProvider ||
      'github';
    const dir = repoTargetDir({ url, workspaceDir, multi });
    try {
      const fetch = await fetchOrigin({
        dir,
        repo: url,
        gitProvider: provider,
        projectId,
        executionId,
        urls: urlsFor ? urlsFor(url) : {},
        git,
        withGitCredential,
      });
      if (!fetch.fetched) {
        results.push({ repo: url, discarded: false, reason: fetch.reason, detail: fetch.detail });
        continue;
      }
      const remoteRef = `refs/remotes/origin/${branch}`;
      const remote = await git(['rev-parse', '--verify', remoteRef], { cwd: dir });
      if (remote.exitCode !== 0) {
        results.push({
          repo: url,
          discarded: false,
          reason: 'remote_branch_missing',
          detail: branch,
        });
        continue;
      }
      const ancestor = await git(['merge-base', '--is-ancestor', remoteRef, 'HEAD'], { cwd: dir });
      if (ancestor.exitCode !== 0) {
        results.push({ repo: url, discarded: false, reason: 'diverged', detail: branch });
        continue;
      }
      const list = await git(['rev-list', '--reverse', `${remoteRef}..HEAD`], { cwd: dir });
      if (list.exitCode !== 0) {
        results.push({
          repo: url,
          discarded: false,
          reason: 'rev_list_failed',
          detail: list.stderr.trim(),
        });
        continue;
      }
      const shas = list.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (shas.length === 0) {
        results.push({ repo: url, discarded: 'none' });
        continue;
      }
      const reset = await git(['reset', '--mixed', '--quiet', remoteRef], { cwd: dir });
      if (reset.exitCode !== 0) {
        results.push({
          repo: url,
          discarded: false,
          reason: 'reset_failed',
          detail: reset.stderr.trim(),
        });
        continue;
      }
      results.push({ repo: url, discarded: true, shas });
    } catch (err) {
      results.push({ repo: url, discarded: false, reason: 'engine_crashed', detail: err?.message });
    }
  }
  return { results };
};

// Rehydrate the complete file set for a stage that committed across one or
// more park/resume legs. Stage rows persist only compact repo+SHA references;
// Git remains the source of truth for the potentially large path list.
export const gitResultForCommitRefs = async ({
  commitRefs = [],
  repos = [],
  workspaceDir,
  // Credential context for deepening a shallow checkout that was re-cloned
  // after these commits were made. Without it a missing commit still throws.
  projectId = null,
  executionId = null,
  gitProvider = null,
  repoProviders = null,
  urlsFor = null,
  git = runGit,
  withGitCredential = defaultWithGitCredential,
}) => {
  const repoUrls = repos.map((repo) => (typeof repo === 'string' ? repo : repo.url));
  const allowedRepos = new Set(repoUrls);
  const multi = repoUrls.length > 1;
  const byRepo = new Map();

  for (const ref of commitRefs) {
    const repo = typeof ref?.repo === 'string' ? ref.repo : '';
    const sha = typeof ref?.sha === 'string' ? ref.sha : '';
    if (!allowedRepos.has(repo) || !/^[0-9a-f]{40,64}$/i.test(sha)) {
      throw new Error(`invalid parked-stage commit reference for ${repo || 'unknown repository'}`);
    }
    const dir = repoTargetDir({ url: repo, workspaceDir, multi });
    const hasCommit = async (rev) =>
      (await git(['cat-file', '-e', `${rev}^{commit}`], { cwd: dir })).exitCode === 0;
    // diff-tree needs the commit AND its parents. A commit at the shallow
    // boundary reads as a root, so `--root` would list its whole tree, even
    // when its parent object is present as another branch's tip. Git
    // traverses the raw object's parents only once the commit is past the
    // boundary; a genuine root commit has none on either side.
    const hasDiffContext = async () => {
      if (!(await hasCommit(sha))) return false;
      const raw = await git(['cat-file', 'commit', sha], { cwd: dir });
      if (raw.exitCode !== 0) return false;
      const header = raw.stdout.split('\n\n')[0];
      const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]);
      for (const parent of parents) {
        if (!(await hasCommit(parent))) return false;
      }
      const traversed = await git(['rev-list', '--parents', '-n', '1', sha], { cwd: dir });
      if (traversed.exitCode !== 0) return false;
      return traversed.stdout.trim().split(/\s+/).slice(1).join(' ') === parents.join(' ');
    };
    let ready = await hasDiffContext();
    let deepen = null;
    if (executionId && !ready) {
      const sourceRepo = repos.find((r) => (typeof r === 'string' ? r : r.url) === repo);
      deepen = await deepenUntil({
        dir,
        repo,
        projectId,
        executionId,
        gitProvider:
          (typeof sourceRepo === 'object' && sourceRepo?.provider) ||
          repoProviders?.[repo] ||
          gitProvider ||
          'github',
        urls: urlsFor ? urlsFor(repo) : {},
        satisfied: hasDiffContext,
        git,
        withGitCredential,
      });
      ready = await hasDiffContext();
    }
    // Without its parent context diff-tree still succeeds, listing the whole
    // tree; fail instead so the caller records the provenance as unknown.
    if (!ready) {
      throw new Error(
        `could not read parked-stage commit ${repo}@${sha.slice(0, 8)}: ${
          deepen?.ok === false ? deepen.reason : 'commit history not available'
        }`,
      );
    }
    const diff = await git(
      ['diff-tree', '--root', '--format=', '--name-only', '-r', '-z', sha, '--'],
      { cwd: dir },
    );
    if (diff.exitCode !== 0) {
      throw new Error(
        `could not read parked-stage commit ${repo}@${sha.slice(0, 8)}: ${
          diff.stderr.trim() || 'git diff-tree failed'
        }`,
      );
    }
    let entry = byRepo.get(repo);
    if (!entry) {
      entry = { repo, sha, files: new Set() };
      byRepo.set(repo, entry);
    }
    entry.sha = sha;
    for (const file of diff.stdout.split('\0').filter(Boolean)) entry.files.add(file);
  }

  const results = [...byRepo.values()].map(({ repo, sha, files }) => ({
    repo,
    committed: true,
    pushed: true,
    sha,
    files: [...files].toSorted(),
    provenance: knownChangedFileProvenance(
      toWorkspaceRelative([...files].toSorted(), { url: repo, multi }),
    ),
  }));
  return { ok: true, committed: results.length > 0, results };
};
