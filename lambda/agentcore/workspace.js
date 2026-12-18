// Workspace git operations for init-ws. Clones the intent's repos into the
// session-persistent filesystem (AgentCore keeps the same microVM for a session,
// so this checkout survives across stage invocations).
//
// Safety: argv-based spawn (shell:false). Credentials are supplied through a
// temporary credential-helper environment, never argv or the remote URL.
// Multi-repo lays out under <workspaceDir>/<owner>/<repo>; single-repo clones
// into <workspaceDir> directly.

import { Logger } from '@aws-lambda-powertools/logger';
import {
  mkdir,
  stat,
  readdir,
  rm,
  symlink,
  lstat,
  readFile,
  readlink,
  writeFile,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCloneUrl } from '../shared/git-providers.js';
import { withGitCredential as defaultWithGitCredential } from './git-auth.js';
import { validateSparseDirectories, validateSparseCheckout } from '../shared/sparse-checkout.js';
import { runGitCommand, withGitHooksDisabled } from './git-runner.js';
import { lastLines } from './last-lines.js';
import { isValidRepoPath } from '../shared/repo-validation.js';
import { repoTargetDirs } from './repo-paths.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'workspace' } });

// Provider-aware clone-URL builder — the single source of truth for the per-
// provider auth scheme (GitHub `x-access-token:`, GitLab `oauth2:`) and host.
// Reusing it keeps the checkout on the shared registry rather than
// re-deriving the GitHub-only scheme here. Defaults to github for legacy/blank.
const cloneUrl = (repo, gitProvider) => buildCloneUrl(gitProvider, repo, '');

// Entries created by the filesystem itself on a freshly formatted volume.
// Block-device workspace mounts (the Instances compute type attaches an EBS
// volume at /mnt/workspace) are never empty: mkfs.ext4 creates `lost+found`
// at the root, and `git clone` refuses a non-empty destination. Removing only
// these well-known entries keeps any real (unexpected) residue loud.
const FRESH_FILESYSTEM_ENTRIES = new Set(['lost+found']);

const clearFreshFilesystemResidue = async (dir) => {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return; // directory absent — git clone will create it
  }
  for (const entry of entries) {
    if (FRESH_FILESYSTEM_ENTRIES.has(entry)) {
      await rm(path.join(dir, entry), { recursive: true, force: true }).catch(() => {});
    }
  }
};

// Managed-session storage can restore a checkout with an owner that differs
// from the runtime node user. Trust only the exact repository root selected by
// the validated project configuration; never opt out globally with '*'.
export const trustGitDirectory = async ({ targetDir, runner: injectedRunner = runGitCommand }) => {
  const runner = withGitHooksDisabled(injectedRunner);
  const existing = await runner(
    'git',
    ['config', '--global', '--fixed-value', '--get-all', 'safe.directory', targetDir],
    {},
  );
  if (existing.code === 0) return true;
  const added = await runner(
    'git',
    ['config', '--global', '--add', 'safe.directory', targetDir],
    {},
  );
  return added.code === 0;
};

export const SHALLOW_CLONE_ARGS = Object.freeze(['clone', '--depth', '1', '--no-single-branch']);

// Git reports a full filesystem or quota (ENOSPC / EDQUOT) through the OS
// error text in its own messages, e.g. "fatal: write error: No space left on
// device" or "error: unable to write file ...: Disk quota exceeded".
const STORAGE_EXHAUSTED = /no space left on device|disk quota exceeded/i;
export const isStorageExhausted = (result) => STORAGE_EXHAUSTED.test(result?.stderr ?? '');

// How much of what Git printed for a failed clone is kept. Its last line
// alone can name no cause: "fetch-pack: invalid index-pack output" follows a
// connection that was cut as it follows a write that failed, and only the
// lines before it say which.
const CLONE_DETAIL = Object.freeze({ lines: 6, characters: 1000 });

// The sparse (cone) part of a checkout, for a validated selection. An empty
// selection is a full checkout: no extra arguments, and both steps succeed
// without running Git.
const sparseSetup = ({ directories, runner, targetDir }) => {
  if (!directories.length) {
    return {
      cloneArgs: [],
      startPoint: [],
      select: async () => true,
      populateHead: async () => true,
    };
  }
  const git = (args) => runner('git', args, { cwd: targetDir });
  return {
    // Do not materialize a full working tree even temporarily: the selection
    // is set before the first checkout, on every clone attempt.
    cloneArgs: ['--no-checkout'],
    // Start point for `checkout -b <branch>`, which then populates the tree.
    startPoint: ['HEAD'],
    select: async () =>
      (await git(['sparse-checkout', 'set', '--cone', '--', ...directories])).code === 0,
    // Without a requested branch nothing else checks out the --no-checkout
    // clone, so populate HEAD (an empty repository has none to populate).
    populateHead: async () => {
      const head = await git(['rev-parse', '--verify', 'HEAD']);
      return head.code !== 0 || (await git(['checkout', 'HEAD'])).code === 0;
    },
  };
};

// Clone one repo and check out (creating if needed) the working branch off the
// base branch. `runner`/`ensureDir`
// injectable for tests. The origin remote is left TOKEN-FREE in both outcomes.
//
// IDEMPOTENT for a warm session: a rewind/retry relaunch reuses the intent's
// runtimeSessionId, so the managed mount still holds the previous checkout.
// `git clone` refuses a non-empty directory, which used to make init-ws report
// checkout_failed for a healthy warm-session tree.
// An existing checkout is REUSED: remote re-scrubbed, branch ensured, no
// network. The engine pushed after every prior stage, so the tree is the
// intent branch's durable state — exactly what a rewound run must resume from.
// A `.git` left by a clone that did not finish is not a checkout: it is
// removed and cloned again.
export const checkoutRepo = async ({
  repo,
  branch,
  // null (the common case) = branch off whatever HEAD the clone lands on —
  // the repo's ACTUAL default branch. Never assume 'main': a repo whose
  // default is 'master'/'develop'/… must still get a correct base.
  baseBranch = null,
  sparseDirectories = null,
  gitProvider,
  projectId,
  executionId,
  targetDir,
  runner: injectedRunner = runGitCommand,
  withGitCredential = defaultWithGitCredential,
  ensureDir = (d) => mkdir(d, { recursive: true }),
  statFn = stat,
  removeDir = (d) => rm(d, { recursive: true, force: true }),
  readGitConfig = (d) => readFile(path.join(d, '.git', 'config'), 'utf8'),
  trustDirectory = trustGitDirectory,
}) => {
  if (!isValidRepoPath(repo)) throw new Error('Invalid repository path');
  const runner = withGitHooksDisabled(injectedRunner);
  const selection = validateSparseDirectories(sparseDirectories);
  if (selection.error) {
    return { repo, targetDir, cloned: false, branchOk: false, error: selection.error };
  }
  const sparse = sparseSetup({ directories: selection.value, runner, targetDir });
  await ensureDir(targetDir);
  if (!(await trustDirectory({ targetDir, runner }))) {
    return {
      repo,
      targetDir,
      cloned: false,
      branchOk: false,
      error: 'safe_directory_config_failed',
    };
  }
  const cleanUrl = cloneUrl(repo, gitProvider);
  const scrubRemote = async () => {
    const setUrl = await runner('git', ['remote', 'set-url', 'origin', cleanUrl], {
      cwd: targetDir,
    });
    if (setUrl.code !== 0) {
      await runner('git', ['remote', 'add', 'origin', cleanUrl], { cwd: targetDir });
    }
    // A stale pushurl (from a pre-migration tokenized checkout) overrides the
    // scrubbed fetch URL. Remove it if present.
    try {
      const config = await readGitConfig(targetDir);
      if (/^\s*pushurl\s*=/im.test(config)) {
        await runner('git', ['config', '--unset-all', 'remote.origin.pushurl'], {
          cwd: targetDir,
        });
      }
    } catch {
      // Test doubles and partially initialized paths may not expose a config.
      // Clone failures are handled below and never become reusable checkouts.
    }
  };
  // Ensure the working branch exists and is checked out. Rungs:
  //   1. `git checkout <branch> --`                 — already exists, locally or only on
  //       the remote (warm session). The `--` takes the name as a branch only:
  //       a tracked path of that name would otherwise be restored, exit 0 and
  //       leave the checkout on the current branch, skipping every rung below.
  //   2a. `git checkout -b <branch>`                 — no base requested: branch off
  //       the clone's current HEAD (the repo's real default).
  //   2b. `git checkout -b <branch> origin/<base>`   — an explicit base: MUST resolve
  //       via the remote-tracking ref. After a normal `git clone`, only the
  //       DEFAULT branch gets a local ref — every other branch exists solely as
  //       `refs/remotes/origin/<name>`. Plain `<base>` as the start-point does NOT
  //       get git's "single remote match" DWIM (that shorthand only applies to the
  //       bare `git checkout <branch>` form, not the `-b <new> <start-point>`
  //       form) — so a non-default base silently failed here and fell through to
  //       the orphan rung, landing every stage's commits on a HISTORY-LESS branch
  //       that quietly diverged from the intended base (field bug).
  //   2c. `git checkout -b <branch> <base>`          — plain-name fallback for a
  //       caller that already holds a LOCAL ref for <base> (e.g. a unit lane
  //       branching off the intent branch that a prior checkout already created
  //       locally in this same workspace — no `origin/` prefix needed there).
  //   3. `git checkout --orphan <branch>`            — ONLY for a genuinely EMPTY
  //       repo (unborn HEAD, verified via `rev-parse --verify HEAD`): gives the
  //       run a real branch so the first stage's commit lands on the intent
  //       branch (field incident: greenfield repo with zero commits silently kept
  //       the run on the default unborn branch). Gated on the empty-repo check so
  //       a typo'd/deleted base branch fails LOUDLY (branch_setup_failed) instead
  //       of silently orphaning a repo that actually has history.
  // Returns true when one rung landed on <branch>; false is a REAL failure the
  // caller must surface (the run would otherwise commit to the wrong branch).
  // `--end-of-options` keeps a stored ref that looks like an option (an
  // intent created before branch names were validated) from being parsed as
  // one: git then fails to find it instead of reporting success on another
  // HEAD. The trailing `--` keeps a name that is also a tracked path from
  // being read as a path.
  const ensureBranch = async () => {
    if (!branch) return true;
    const checkout = await runner('git', ['checkout', '--end-of-options', branch, '--'], {
      cwd: targetDir,
    });
    if (checkout.code === 0) return true;

    if (!baseBranch) {
      const createFromHead = await runner('git', ['checkout', '-b', branch, ...sparse.startPoint], {
        cwd: targetDir,
      });
      if (createFromHead.code === 0) return true;
    } else {
      const createFromOrigin = await runner(
        'git',
        ['checkout', '-b', branch, `origin/${baseBranch}`],
        { cwd: targetDir },
      );
      if (createFromOrigin.code === 0) return true;
      const createFromLocal = await runner(
        'git',
        ['checkout', '-b', branch, '--end-of-options', baseBranch],
        { cwd: targetDir },
      );
      if (createFromLocal.code === 0) return true;
    }

    const headCheck = await runner('git', ['rev-parse', '--verify', 'HEAD'], { cwd: targetDir });
    if (headCheck.code !== 0) {
      const orphan = await runner('git', ['checkout', '--orphan', branch], { cwd: targetDir });
      return orphan.code === 0;
    }
    return false;
  };

  if (await hasCheckout(targetDir, statFn)) {
    if (await hasResolvableHead(targetDir, runner)) {
      await scrubRemote();
      if (!(await sparse.select())) {
        return { repo, targetDir, cloned: true, branchOk: false, error: 'sparse_checkout_failed' };
      }
      const branchOk = await ensureBranch();
      return { repo, targetDir, cloned: true, reused: true, branchOk };
    }
    // A clone that did not finish. Reusing it would put the intent branch on
    // an unborn or invalid HEAD, so remove it and clone again below.
    logger.warn('incomplete checkout found; removing it and cloning again', {
      provider: gitProvider,
      repo,
    });
    await removeDir(targetDir).catch(() => {});
    await ensureDir(targetDir);
  }

  // Workspace mounts backed by a block device (the Instances compute type
  // mounts an EBS volume at /mnt/workspace) come formatted, so the directory
  // is never empty: ext4 creates `lost+found` at the filesystem root, and
  // `git clone` refuses any non-empty destination. Clear residue only when
  // there is no git checkout to protect (guarded by hasCheckout above).
  await clearFreshFilesystemResidue(targetDir);

  let clone;
  try {
    clone = await withGitCredential(
      {
        executionId,
        projectId,
        provider: gitProvider,
        repository: repo,
        requiredAccess: 'read',
      },
      async ({ env }) => {
        // A full clone keeps the tags and ancestry that build and version
        // tooling may need. stderr is captured to recognise a full workspace.
        const full = await runner('git', ['clone', ...sparse.cloneArgs, cleanUrl, targetDir], {
          env,
          captureOutput: true,
        });
        if (full.code === 0 || !isStorageExhausted(full)) return full;
        // The history did not fit in the workspace (one repository: 1.5 GB of
        // .git, 302 MB shallow). Retry with the tip of every branch only:
        // lanes fork and merge through origin/<branch> refs, so every branch
        // is fetched (--no-single-branch), and the engine deepens on demand
        // where it needs history (git-engine.js deepenUntil).
        logger.warn('full clone exhausted workspace storage; retrying shallow', {
          provider: gitProvider,
        });
        await removeDir(targetDir).catch(() => {});
        await ensureDir(targetDir);
        return runner('git', [...SHALLOW_CLONE_ARGS, ...sparse.cloneArgs, cleanUrl, targetDir], {
          env,
        });
      },
    );
  } catch (error) {
    clone = { code: null, error: error.code || 'credential_unavailable' };
  }
  const cloned = clone.code === 0;
  if (!cloned) {
    // The full clone's stderr is captured rather than streamed; keep its last
    // lines (the remote URL is credential-free; a helper supplies the secret).
    const detail = lastLines(clone.stderr, CLONE_DETAIL);
    logger.error('clone failed', {
      provider: gitProvider,
      reason: clone.error || 'clone_failed',
      detail: detail || undefined,
    });
    // Empty remote repositories clone successfully. Any clone failure is a
    // real authentication/authorization/repository error; remove partial git
    // state so it can never be mistaken for a reusable checkout.
    await removeDir(targetDir).catch(() => {});
    return {
      repo,
      targetDir,
      cloned: false,
      branchOk: false,
      error: clone.error || 'clone_failed',
      // What Git said, for a caller that reports the failure to a member.
      ...(detail ? { detail } : {}),
    };
  }
  // Defense in depth: origin was cloned from this same clean URL, but re-stamp
  // it before the agent can inspect the checkout.
  await scrubRemote();
  // The selection is set on the --no-checkout clone before ensureBranch
  // populates the selected base; without a requested branch, HEAD is populated.
  if (!(await sparse.select()) || !(branch || (await sparse.populateHead()))) {
    await removeDir(targetDir).catch(() => {});
    return { repo, targetDir, cloned: false, branchOk: false, error: 'sparse_checkout_failed' };
  }
  const branchOk = await ensureBranch();
  return { repo, targetDir, cloned, branchOk };
};

// Per-repo base-branch override wins; the legacy single string is the
// project-wide fallback; a repo absent from both resolves to null, which
// checkoutRepo treats as "branch off this repo's own default HEAD" — never a
// hardcoded 'main'.
const resolveBaseBranch = (url, baseBranch, baseBranches) =>
  baseBranches?.[url] ?? baseBranch ?? null;

// Check out every repo for the intent into the session workspace.
export const checkoutRepos = async ({
  repos = [],
  branch,
  baseBranch,
  baseBranches,
  gitProvider,
  repoProviders = null,
  sparseCheckout = null,
  projectId,
  executionId,
  workspaceDir,
  // Every repository below the workspace, also a single one (repo-paths.js).
  nested,
  runner = runGitCommand,
  withGitCredential,
  ensureDir,
  trustDirectory = trustGitDirectory,
}) => {
  const selection = validateSparseCheckout(sparseCheckout, repos);
  if (selection.error) throw new Error(selection.error);
  const out = [];
  // Validate the entire batch (paths and collisions) before creating
  // directories or cloning anything.
  const targets = repoTargetDirs({ repos, workspaceDir, nested });
  for (const { repo, url, targetDir } of targets) {
    const provider =
      (typeof repo === 'object' && repo?.provider) ||
      repoProviders?.[url] ||
      gitProvider ||
      'github';
    out.push(
      await checkoutRepo({
        repo: url,
        branch,
        baseBranch: resolveBaseBranch(url, baseBranch, baseBranches),
        sparseDirectories: selection.value?.[url],
        gitProvider: provider,
        projectId,
        executionId,
        targetDir,
        runner,
        withGitCredential,
        ensureDir,
        trustDirectory,
      }),
    );
  }
  return out;
};

// A repo's checkout is present when its target dir has a `.git` (clone) — an
// checkout. Absent dir / no `.git` means the mount was wiped.
const hasCheckout = async (targetDir, statFn) => {
  try {
    const s = await statFn(path.join(targetDir, '.git'));
    return s.isDirectory() || s.isFile(); // .git is a dir normally; a file for worktrees/submodules
  } catch {
    return false;
  }
};

// A `.git` alone is not a finished checkout. A clone killed during its fetch
// (a lost container) leaves exactly that: the remote configured, a temporary
// pack and no ref. Its HEAD is either unborn (older Git) or points at
// `refs/heads/.invalid` (Git 2.44+), and `rev-parse --verify HEAD` fails.
//
// A finished clone of a repository with history has a HEAD that resolves to a
// commit, so existing warm-session checkouts keep being reused. A finished
// clone of an EMPTY repository has no commit yet; it is used by the init that
// cloned it, and a later init re-clones it — there is no work to lose.
//
// `code: null` means Git did not start (the runner contract). That is not
// evidence of an interrupted clone, so leave the checkout alone rather than
// delete a healthy tree on a transient launch failure.
const hasResolvableHead = async (targetDir, runner) => {
  const head = await runner('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: targetDir,
    captureOutput: true,
  });
  if (head.code === null) return true;
  return head.code === 0;
};

// ── node_modules off-mount redirect (2026-07 ENOSPC incident #2) ─────────────
// The 1 GiB session mount's REAL constraint is its write/backup pipeline, not
// used bytes: a single `npm install` (~30-60k files) makes writes fail with
// "Write failed: waiting to be backed up." / ENOSPC while `df` still reports
// 0% used — so a statfs preflight cannot see it coming, and redirecting only
// the package-manager CACHES (the first fix) was not enough. The cure is to
// keep `node_modules` off the mount entirely: before every CLI run the engine
// pre-creates `node_modules` SYMLINKS (one per package.json directory)
// pointing at container-local /tmp. Installs then write through the link onto
// ephemeral disk; the durable working tree stays on the mount.
//
// Properties:
//   - IDEMPOTENT: an existing symlink is kept (its target re-mkdir'd, which
//     also HEALS a dangling link after a container swap — /tmp is per-microVM;
//     npm simply reinstalls into the fresh empty target when needed).
//   - a REAL node_modules directory (pre-fix session, or an agent that
//     deleted the link and reinstalled) is REPLACED by a link — a re-install
//     costs minutes; a choked mount loses work.
//   - the symlink itself is kept out of the user's history via the engine's
//     repo-local runtime excludes (git-engine.js RUNTIME_EXCLUDES).
//   - best-effort per directory: one failed link never blocks the stage (the
//     engine's ENOSPC commit self-heal remains the backstop).
//
// pnpm install roots are the exception. pnpm refuses a symlinked node_modules
// ("ENOTDIR: not a directory, mkdir …/node_modules") and no pnpm setting changes
// that, so such a root keeps a REAL node_modules directory and the engine
// redirects one level down instead: node_modules/.pnpm — pnpm's virtual store,
// where the package files actually land — is an engine-owned symlink to the
// off-mount directory, leaving only the top-level symlinks and .bin shims
// (~KBs) on the mount (verified with pnpm 10.34.9, including a second install,
// --force and a workspace with members). The virtual store stays at pnpm's
// DEFAULT location on purpose rather than being moved via environment
// configuration: env is process-wide, so a `pnpm dlx` temp project would treat
// the shared path as its own virtual store and prune the root's packages
// (verified). The default is per install root by construction, works for any
// number of pnpm roots, and .modules.yaml records only the relative ".pnpm",
// so a fresh microVM (empty /tmp) heals with a plain silent reinstall.
// An installation whose .modules.yaml no longer matches the engine's store
// (or that was populated by another tool) is purged up front: pnpm would stop
// at an interactive confirmation no agent session can answer
// (ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY, not settable via env), and
// node_modules is never committed, so it safely reinstalls from the lockfile.
// Only the install root is exempt: a pnpm workspace member without a marker of
// its own keeps the whole-directory link, which pnpm accepts there (verified).
const HEAVY_DIR = 'node_modules';
const WALK_SKIP = new Set([
  '.git',
  'node_modules',
  '.aidlc',
  '.kiro',
  '.claude',
  '.kiro-data',
  '.opencode-data',
  'dist',
  'build',
  'coverage',
  '.next',
]);

const PNPM_MARKER_FILES = new Set(['pnpm-lock.yaml', 'pnpm-workspace.yaml']);
const REDIRECT_FS_OPS = {
  mkdir,
  readdir,
  rm,
  symlink,
  lstat,
  readlink,
  readFile,
  writeFile,
  stat,
  realpath,
};

// npm refuses a symlinked node_modules: before writing a package it lstat()s
// the directory and replaces a link with a real directory on the mount
// ("Removing non-directory"). So the engine puts `npm` and `npx` shims first on
// the CLI's PATH, which start the image's own npm with
// npm-node-modules-guard.cjs loaded. Inside npm the guard makes an engine-owned
// link read as the directory it points at, and writes the relative symlinks of
// workspace and `file:` packages as absolute paths. NODE_OPTIONS can't carry
// it: the child environment drops that variable on purpose
// (cli/environment.js).
const NPM_GUARD = fileURLToPath(new URL('./npm-node-modules-guard.cjs', import.meta.url));
const NPM_ENTRIES = { npm: 'npm-cli.js', npx: 'npx-cli.js' };
const shQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

// The bin directory of the npm this host runs: beside Node's own prefix (the
// image installs npm there with `npm install -g`), else wherever the `npm` on
// PATH leads (a separately installed npm). Null when neither has npm-cli.js.
const findNpmBinDir = async ({ execPath, searchPath, ops }) => {
  const candidates = [path.join(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin')];
  for (const dir of String(searchPath ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      candidates.push(path.dirname(await ops.realpath(path.join(dir, 'npm'))));
    } catch {
      /* no npm here */
    }
  }
  for (const dir of candidates) {
    try {
      await ops.stat(path.join(dir, NPM_ENTRIES.npm));
      return dir;
    } catch {
      /* not npm's bin directory */
    }
  }
  return null;
};

// Writes the shims to <offMountRoot>/.npm-guard and returns that directory, or
// null when npm or the guard can't be found. The PATH is then left alone and
// npm runs unguarded, as before: a shim that names a missing guard would make
// every npm and npx call fail.
export const writeNpmShims = async ({
  offMountRoot,
  execPath = process.execPath,
  searchPath = process.env.PATH,
  guard = NPM_GUARD,
  ops = REDIRECT_FS_OPS,
}) => {
  const shimDir = path.join(offMountRoot, '.npm-guard');
  const npmBinDir = await findNpmBinDir({
    execPath,
    // The engine's own shims are never npm itself.
    searchPath: String(searchPath ?? '')
      .split(path.delimiter)
      .filter((dir) => path.resolve(dir || '.') !== shimDir)
      .join(path.delimiter),
    ops,
  });
  if (!npmBinDir) return null;
  try {
    await ops.stat(guard);
  } catch {
    return null;
  }
  await ops.mkdir(shimDir, { recursive: true });
  for (const [name, entry] of Object.entries(NPM_ENTRIES)) {
    await ops.writeFile(
      path.join(shimDir, name),
      [
        '#!/bin/sh',
        '# Written by the AI-DLC engine: npm with node_modules kept off the session mount.',
        `AIDLC_NODE_MODULES_ROOT=${shQuote(offMountRoot)} exec ${shQuote(execPath)} --require ${shQuote(guard)} ${shQuote(path.join(npmBinDir, entry))} "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
  return shimDir;
};

// A directory pnpm installs into: it has a pnpm lockfile or workspace file, or
// its package.json pins pnpm as the package manager.
const isPnpmRoot = async (dir, entries, ops) => {
  if (entries.some((e) => e.isFile() && PNPM_MARKER_FILES.has(e.name))) return true;
  try {
    const { packageManager } = JSON.parse(
      await ops.readFile(path.join(dir, 'package.json'), 'utf8'),
    );
    return typeof packageManager === 'string' && packageManager.startsWith('pnpm@');
  } catch {
    return false; // unreadable or malformed package.json: treated as npm/yarn
  }
};

const isInside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// Whether an existing real node_modules of a pnpm root must be purged so the
// next install runs through without an interactive prompt. True when pnpm's
// .modules.yaml records a different content store or a non-default virtual
// store, when it is unreadable, or when the directory holds foreign content
// (e.g. an npm install) without a .modules.yaml. A directory the engine just
// prepared (only the .pnpm link, no install yet) is kept.
const pnpmModulesNeedPurge = async (modulesDir, entries, pnpmStoreDir, ops) => {
  if (entries.some((e) => e.name === '.modules.yaml')) {
    try {
      const yaml = await ops.readFile(path.join(modulesDir, '.modules.yaml'), 'utf8');
      const field = (name) => yaml.match(new RegExp(`"?${name}"?\\s*:\\s*"?([^",\\n]+)`))?.[1];
      const storeDir = field('storeDir');
      const virtualStoreDir = field('virtualStoreDir');
      return (
        virtualStoreDir !== '.pnpm' ||
        !storeDir ||
        (storeDir !== pnpmStoreDir && !isInside(pnpmStoreDir, storeDir))
      );
    } catch {
      return true;
    }
  }
  return entries.some((e) => e.name !== '.pnpm');
};

export const redirectHeavyDirs = async ({
  workspaceDir,
  offMountRoot = '/tmp/aidlc-node-modules',
  // pnpm's content-addressable store, beside the other package-manager caches
  // (persona-dispatch.js OFF_MOUNT_CACHE_ENV).
  pnpmStoreDir = '/tmp/aidlc-cache/pnpm-store',
  maxDepth = 5,
  maxPackages = 50,
  fsOps = {},
  npmShims = writeNpmShims,
  basePath = process.env.PATH ?? '',
  log = (...a) => logger.error(...a), // TODO: remove this (only used in tests)
}) => {
  const ops = { ...REDIRECT_FS_OPS, ...fsOps };
  // Find every directory holding a package.json (each is an install root).
  const pkgDirs = [];
  const walk = async (dir, depth) => {
    if (depth > maxDepth || pkgDirs.length >= maxPackages) return;
    let entries;
    try {
      entries = await ops.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === 'package.json'))
      pkgDirs.push({ dir, pnpm: await isPnpmRoot(dir, entries, ops) });
    for (const e of entries) {
      if (!e.isDirectory() || WALK_SKIP.has(e.name)) continue;
      await walk(path.join(dir, e.name), depth + 1);
    }
  };
  await walk(workspaceDir, 0);

  const links = [];
  let hasPnpmRoot = false;
  for (const { dir, pnpm } of pkgDirs) {
    const linkPath = path.join(dir, HEAVY_DIR);
    const rel = path.relative(workspaceDir, dir);
    const offMountDir = path.join(
      offMountRoot,
      rel === '' ? 'root' : rel.split(path.sep).join('__'),
    );
    const target = path.join(offMountDir, HEAVY_DIR);
    if (pnpm) {
      hasPnpmRoot = true;
      const vstoreLink = path.join(linkPath, '.pnpm');
      const vstoreTarget = path.join(offMountDir, '.pnpm');
      try {
        let existing = null;
        try {
          existing = await ops.lstat(linkPath);
        } catch {
          /* absent */
        }
        if (existing?.isSymbolicLink()) {
          // A user-created link pointing elsewhere is left alone (pnpm refuses
          // it exactly as it would outside the platform); the engine's own
          // whole-directory link is removed — the link only, never its target.
          if (!isInside(offMountRoot, path.resolve(dir, await ops.readlink(linkPath)))) {
            links.push({ dir, action: 'skipped' });
            continue;
          }
          await ops.rm(linkPath, { force: true });
          existing = null;
        }
        let action = 'linked';
        if (existing && !existing.isDirectory()) {
          await ops.rm(linkPath, { force: true });
          existing = null;
          action = 'purged';
        }
        if (existing) {
          const entries = await ops.readdir(linkPath, { withFileTypes: true });
          if (await pnpmModulesNeedPurge(linkPath, entries, pnpmStoreDir, ops)) {
            await ops.rm(linkPath, { recursive: true, force: true });
            existing = null;
            action = 'purged';
          } else {
            action = 'kept';
          }
        }
        // Always ensure the target exists — also the fresh-microVM heal.
        await ops.mkdir(vstoreTarget, { recursive: true });
        if (!existing) await ops.mkdir(linkPath, { recursive: true });
        let vstore = null;
        try {
          vstore = await ops.lstat(vstoreLink);
        } catch {
          /* absent */
        }
        if (vstore?.isSymbolicLink()) {
          if (path.resolve(linkPath, await ops.readlink(vstoreLink)) !== vstoreTarget) {
            await ops.rm(vstoreLink, { force: true });
            vstore = null;
          }
        } else if (vstore) {
          // A real .pnpm (an install from before the redirect): replace it with
          // the link; pnpm reinstalls the missing packages from the lockfile
          // without a prompt, since the recorded virtualStoreDir stays ".pnpm".
          await ops.rm(vstoreLink, { recursive: true, force: true });
          vstore = null;
        }
        if (!vstore) await ops.symlink(vstoreTarget, vstoreLink, 'dir');
        links.push({ dir, target: vstoreTarget, action });
      } catch (e) {
        log(`node_modules redirect failed for ${dir}: ${e?.message}`);
        links.push({ dir, action: 'failed', detail: e?.message });
      }
      continue;
    }
    try {
      // Always ensure the target exists — this is also the dangling-link heal.
      await ops.mkdir(target, { recursive: true });
      let existing = null;
      try {
        existing = await ops.lstat(linkPath);
      } catch {
        /* absent */
      }
      if (existing?.isSymbolicLink()) {
        links.push({ dir, target, action: 'kept' });
        continue;
      }
      if (existing) await ops.rm(linkPath, { recursive: true, force: true });
      await ops.symlink(target, linkPath, 'dir');
      links.push({ dir, target, action: existing ? 'replaced' : 'created' });
    } catch (e) {
      log(`node_modules redirect failed for ${dir}: ${e?.message}`);
      links.push({ dir, target, action: 'failed', detail: e?.message });
    }
  }

  // pnpm reads the content-addressable store location from the plain
  // environment; it is content-addressed and safe to share between projects and
  // `pnpm dlx`. The virtual store is NOT set through the environment — see the
  // comment above: the engine owns it as the node_modules/.pnpm link instead.
  const env = {};
  if (hasPnpmRoot) env.npm_config_store_dir = pnpmStoreDir;
  // npm installs through the whole-directory links only when it runs guarded.
  const npmLinked = links.some(
    (l) => l.target?.endsWith(`${path.sep}${HEAVY_DIR}`) && l.action !== 'failed',
  );
  if (npmLinked) {
    try {
      const shimDir = await npmShims({ offMountRoot, searchPath: basePath, ops });
      if (shimDir) env.PATH = basePath ? `${shimDir}${path.delimiter}${basePath}` : shimDir;
    } catch (e) {
      log(`npm guard shims not written: ${e?.message}`);
    }
  }
  return { links, env };
};

// Self-heal the source checkout. AgentCore managed session storage (/mnt/workspace)
// EXPIRES after 14 idle days, and a NEW session (fresh runtimeSessionId, or one
// whose storage expired) starts with an empty mount — a stage that runs on a
// fresh mount would otherwise spawn its CLI against an EMPTY tree and run blind
// (the reverse-engineering "source not present" incident). NOTE (field-proven):
// an image redeploy does NOT wipe the mount of a LIVE session — the session
// keeps its microVM (old image + mount) until stopped or idle-reaped; the mount
// is re-attached by session id across StopRuntimeSession. Called before every
// run-stage (fresh AND resume): re-clone any repo whose checkout is missing
// or half-written (a `.git` with no commit).
//
// `repos: []` (a repo-less project) is a legitimate no-op — nothing to restore.
// Returns { restored, repos, failed }: `restored` is true iff at least one repo
// was re-cloned (so the caller can emit an event and detect that the CLI's own
// conversation store, co-located on the same wiped mount, is also gone); `failed`
// lists repos whose re-clone did not succeed (unreachable/auth) so the caller can
// fail the stage rather than run against an empty tree.
export const ensureWorkspaceSource = async ({
  repos = [],
  branch,
  baseBranch,
  baseBranches,
  gitProvider,
  repoProviders = null,
  sparseCheckout = null,
  projectId,
  executionId,
  workspaceDir,
  runner: injectedRunner = runGitCommand,
  withGitCredential,
  ensureDir,
  statFn = stat,
  removeDir,
  trustDirectory = trustGitDirectory,
}) => {
  const selection = validateSparseCheckout(sparseCheckout, repos);
  if (selection.error) throw new Error(selection.error);
  const runner = withGitHooksDisabled(injectedRunner);
  const restoredRepos = [];
  const failed = [];
  const targets = repoTargetDirs({ repos, workspaceDir });
  for (const { repo, url, targetDir } of targets) {
    const provider =
      (typeof repo === 'object' && repo?.provider) ||
      repoProviders?.[url] ||
      gitProvider ||
      'github';
    if (await hasCheckout(targetDir, statFn)) {
      if (!(await trustDirectory({ targetDir, runner }))) {
        failed.push(url);
        continue;
      }
      if (await hasResolvableHead(targetDir, runner)) continue;
      // A clone that did not finish (`.git` but no commit). Fall through to
      // checkoutRepo, which removes it and clones again.
      logger.warn('incomplete checkout found; re-cloning it', { repo: url });
    }
    // Missing or half-written: re-clone this one. A failure leaves no
    // reusable `.git` state.
    const res = await checkoutRepo({
      repo: url,
      branch,
      baseBranch: resolveBaseBranch(url, baseBranch, baseBranches),
      sparseDirectories: selection.value?.[url],
      gitProvider: provider,
      projectId,
      executionId,
      targetDir,
      runner,
      withGitCredential,
      ensureDir,
      statFn,
      removeDir,
      trustDirectory,
    });
    restoredRepos.push(url);
    if (!res.cloned || res.branchOk === false) failed.push(url);
  }
  return { restored: restoredRepos.length > 0, repos: restoredRepos, failed };
};
