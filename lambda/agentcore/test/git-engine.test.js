import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createSensorRunner } from '../sensor-runner.js';
import { collectCodeTraceabilityBatches } from '../code-traceability.js';
import { repoCheckoutPath } from '../../shared/repo-validation.js';
import {
  runGit,
  cleanRemoteUrl,
  scrubRemote,
  commitAll,
  isAheadOfRemote,
  aheadFiles,
  pushBranch,
  remoteBranchExists,
  remoteHasBranches,
  commitAndPushAll,
  discardUnpushedCommits,
  gitResultForCommitRefs,
  seedInitialCommit,
  parsePorcelainZ,
  toWorkspaceRelative,
} from '../git-engine.js';

// Real git spawns (~10 per test) can be slow on busy CI machines.
vi.setConfig({ testTimeout: 30_000 });

// WP2 (docs/v2-parallel.md): the engine-owned git layer, exercised against
// REAL git in throwaway repos with a local bare "remote" (file:// URLs stand in
// for the tokenized/clean https URLs via the `urls` seam). This proves the
// actual porcelain/plumbing behavior — commit, push, retry, remote-HEAD
// verification, credential scrubbing — not just argv shapes.

let root; // scratch dir per test: <root>/remote.git (bare), <root>/work (clone)

// Fixture history does not need signatures from the developer's local GPG setup.
const git = (args, cwd) => runGit(['-c', 'commit.gpgsign=false', ...args], { cwd });

const initRemoteAndClone = async ({ withInitialCommit = true } = {}) => {
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  await git(['init', '--bare', '-b', 'main', remote], root);
  if (withInitialCommit) {
    const seed = path.join(root, 'seed');
    await git(['init', '-b', 'main', seed], root);
    await writeFile(path.join(seed, 'README.md'), 'seed\n');
    await git(['add', '-A'], seed);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'seed'], seed);
    await git(['push', remote, 'main'], seed);
  }
  await git(['clone', remote, work], root);
  if (!withInitialCommit) {
    // Clone of an empty bare repo leaves no branch; mirror workspace.js's
    // git-init fallback shape (a repo with origin but no commits).
    await git(['checkout', '-b', 'main'], work);
  }
  return { remote, work };
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'git-engine-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('cleanRemoteUrl', () => {
  it('builds a token-free https URL per provider', () => {
    expect(cleanRemoteUrl('owner/repo', 'github')).toBe('https://github.com/owner/repo.git');
    expect(cleanRemoteUrl('owner/repo', 'gitlab')).toBe('https://gitlab.com/owner/repo.git');
    // Legacy/blank provider defaults to github.
    expect(cleanRemoteUrl('owner/repo', undefined)).toBe('https://github.com/owner/repo.git');
  });
});

describe('scrubRemote', () => {
  it('resets an existing origin to the clean URL (token gone from .git/config)', async () => {
    const { work } = await initRemoteAndClone();
    // Built at runtime so secret scanners don't flag a basic-auth literal —
    // this is a FAKE token exercising the scrub.
    const fakeToken = ['NOT', 'A', 'REAL', 'SECRET'].join('');
    const tokenizedUrl = `https://x-access-token:${fakeToken}@github.com/o/r.git`;
    await git(['remote', 'set-url', 'origin', tokenizedUrl], work);
    const res = await scrubRemote({ dir: work, repo: 'o/r', gitProvider: 'github' });
    expect(res.scrubbed).toBe(true);
    const config = await readFile(path.join(work, '.git', 'config'), 'utf8');
    expect(config).not.toContain(fakeToken);
    expect(config).toContain('https://github.com/o/r.git');
  });

  it('adds origin when the repo has none (git-init fallback)', async () => {
    const bare = path.join(root, 'norigin');
    await git(['init', bare], root);
    const res = await scrubRemote({ dir: bare, repo: 'o/r', gitProvider: 'github' });
    expect(res.scrubbed).toBe(true);
    const { stdout } = await git(['remote', 'get-url', 'origin'], bare);
    expect(stdout.trim()).toBe('https://github.com/o/r.git');
  });
});

describe('parsePorcelainZ', () => {
  it('keeps spaces and non-ASCII paths unquoted', () => {
    expect(parsePorcelainZ(' M src/a b.ts\0?? src/café.ts\0')).toEqual([
      'src/a b.ts',
      'src/café.ts',
    ]);
  });

  it('preserves both destination and source fields for rename entries', () => {
    expect(parsePorcelainZ('R  new.ts\0old.ts\0 M other.ts\0')).toEqual([
      'new.ts',
      'old.ts',
      'other.ts',
    ]);
  });
});

describe('toWorkspaceRelative', () => {
  it('uses the CodeCommit checkout layout even when a repo-relative path repeats it', () => {
    const url = 'arn:aws:codecommit:eu-west-1:123456789012:app';
    const prefix = 'codecommit/aws/eu-west-1/123456789012/app';
    expect(toWorkspaceRelative(['src/a.ts', `${prefix}/src/b.ts`], { url, multi: true })).toEqual([
      `${prefix}/src/a.ts`,
      `${prefix}/${prefix}/src/b.ts`,
    ]);
  });

  it('prefixes repo-relative paths in a multi-repository workspace', () => {
    expect(toWorkspaceRelative(['src/index.ts'], { url: 'acme/shop', multi: true })).toEqual([
      'acme/shop/src/index.ts',
    ]);
  });

  it('leaves single-repository paths unchanged', () => {
    expect(toWorkspaceRelative(['src/index.ts'], { url: 'acme/shop', multi: false })).toEqual([
      'src/index.ts',
    ]);
  });

  it('converts repo-relative inputs deterministically without guessing their coordinate system', () => {
    const options = { url: 'acme/shop', multi: true };
    const input = [
      'src/new.ts',
      'acme/shop/src/existing.ts',
      'test/new.test.ts',
      'acme/shop/test/existing.test.ts',
    ];
    const expected = [
      'acme/shop/src/new.ts',
      'acme/shop/acme/shop/src/existing.ts',
      'acme/shop/test/new.test.ts',
      'acme/shop/acme/shop/test/existing.test.ts',
    ];

    const first = toWorkspaceRelative(input, options);
    const second = toWorkspaceRelative(input, options);

    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(input).toEqual([
      'src/new.ts',
      'acme/shop/src/existing.ts',
      'test/new.test.ts',
      'acme/shop/test/existing.test.ts',
    ]);
  });
});

describe('Git provenance reaches exact sensors and traceability', () => {
  const inspect = async (workspaceDir, provenance, matches) => {
    const inspectedFiles = [];
    const runner = createSensorRunner({
      workspaceDir,
      changedFileProvenance: provenance,
      loadBlockScript: async () => 'SENSOR_SCRIPT',
      spawnFn: (_command, args) => {
        inspectedFiles.push(args[args.indexOf('--file-path') + 1]);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.emit('close', 127));
        return child;
      },
    });
    const [verdict] = await runner.runStageSensors({
      stageId: 'code-generation',
      planes: ['write'],
      sensors: [
        {
          sensorId: 'linter',
          runtime: 'bun',
          command: 'bun lint.ts',
          severity: 'blocking',
          fireOn: 'write',
          scope: 'file',
          verdictMode: 'stdout-json',
          matches,
        },
      ],
    });
    return { inspectedFiles, verdict };
  };

  it.each([
    ['GitHub multi-repo', 'acme/api', true],
    ['CodeCommit multi-repo', 'arn:aws:codecommit:eu-west-1:123456789012:api', true],
    ['single repo', 'acme/api', false],
  ])(
    'preserves checkout-prefix collisions through both Git callers (%s)',
    async (_label, repo, multi) => {
      const { remote, work } = await initRemoteAndClone();
      const workspaceDir = multi ? path.join(root, 'workspace') : work;
      const prefix = repoCheckoutPath(repo);
      const repoDir = multi ? path.join(workspaceDir, prefix) : workspaceDir;
      const repos = multi ? [repo, 'acme/other'] : [repo];
      if (multi) {
        for (const url of repos) {
          const dir = path.join(workspaceDir, repoCheckoutPath(url));
          await mkdir(path.dirname(dir), { recursive: true });
          expect((await git(['clone', remote, dir], root)).exitCode).toBe(0);
        }
      }
      const repoFile = `${prefix}/nested.ts`;
      const workspaceFile = multi ? `${prefix}/${repoFile}` : repoFile;
      await mkdir(path.dirname(path.join(repoDir, repoFile)), { recursive: true });
      await writeFile(path.join(repoDir, repoFile), 'export const nested = true;\n');
      const committed = await commitAndPushAll({
        repos,
        workspaceDir,
        branch: 'main',
        message: 'nested source',
        urlsFor: () => ({ auth: remote, clean: remote }),
        resolveGitCommitter: async () => null,
      });
      expect(committed.ok).toBe(true);
      const recovered = await gitResultForCommitRefs({
        commitRefs: [{ repo, sha: committed.results[0].sha }],
        repos,
        workspaceDir,
      });
      for (const result of [committed, recovered]) {
        expect
          .soft(result.results[0].provenance)
          .toEqual({ state: 'known', files: [workspaceFile] });
        const { inspectedFiles, verdict } = await inspect(
          workspaceDir,
          result.results[0].provenance,
          workspaceFile,
        );
        expect.soft(inspectedFiles).toEqual([workspaceFile]);
        expect.soft(verdict).toMatchObject({
          result: 'INCONCLUSIVE',
          held: true,
          detail: { applicability: 'APPLICABLE' },
        });
        const batches = await collectCodeTraceabilityBatches({
          gitResult: result,
          repos,
          workspaceDir,
          stageId: 'code-generation',
          stageInstanceId: 's1',
        });
        expect.soft(batches).toEqual([
          expect.objectContaining({
            repository: repo,
            files: [expect.objectContaining({ filePath: repoFile })],
          }),
        ]);
      }
    },
  );

  it('declares the stage attempt on the committer lookup and the push', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'parked.ts'), 'export const parked = true;\n');
    const withGitCredential = vi.fn((_context, operation) => operation({ env: {} }));
    const resolveGitCommitter = vi.fn(async () => null);
    const result = await commitAndPushAll({
      repos: ['acme/api'],
      workspaceDir: work,
      branch: 'main',
      gitProvider: 'github',
      projectId: 'p',
      executionId: 'e',
      stageCallbackId: 'cb-1',
      message: 'park exit',
      withGitCredential,
      resolveGitCommitter,
    });
    expect(result.results[0]).toMatchObject({ committed: true, pushed: true });
    const attempt = {
      executionId: 'e',
      projectId: 'p',
      provider: 'github',
      repository: 'acme/api',
      stageCallbackId: 'cb-1',
    };
    expect(resolveGitCommitter).toHaveBeenCalledWith(attempt);
    // The push also carries the checkout directory and clean remote URL its
    // isolated Git directory needs; the attempt rides along with them.
    expect(withGitCredential).toHaveBeenCalledWith(
      expect.objectContaining({ ...attempt, requiredAccess: 'write' }),
      expect.any(Function),
    );
  });

  it.each([
    [1, false],
    [42, false],
    [null, false],
    [1, true],
  ])(
    'keeps a committed untracked directory unknown when diff-tree exits %s (status failed: %s)',
    async (exitCode, statusFailed) => {
      const { remote, work } = await initRemoteAndClone();
      await mkdir(path.join(work, 'src'));
      await writeFile(path.join(work, 'src/a.ts'), 'export const value = 1;\n');
      expect((await git(['status', '--porcelain', '-z'], work)).stdout).toBe('?? src/\0');
      const result = await commitAndPushAll({
        repos: ['acme/api'],
        workspaceDir: work,
        branch: 'main',
        message: 'untracked directory',
        urlsFor: () => ({ auth: remote, clean: remote }),
        resolveGitCommitter: async () => null,
        git: (args, options) => {
          if (statusFailed && args[0] === 'status' && args.includes('-z')) {
            return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'status unavailable' });
          }
          return args[0] === 'diff-tree'
            ? Promise.resolve({ exitCode, stdout: '', stderr: 'committed-file enumeration failed' })
            : runGit(args, options);
        },
      });
      expect(result).toMatchObject({ ok: true, committed: true });
      expect((await git(['show', 'HEAD:src/a.ts'], work)).stdout).toContain('value = 1');
      const reason = statusFailed
        ? 'git_status_failed; git_committed_files_failed'
        : 'git_committed_files_failed';
      expect.soft(result.results[0]).toMatchObject({
        files: null,
        provenance: {
          state: 'unknown',
          reason,
          detail: statusFailed
            ? 'status unavailable; committed-file enumeration failed'
            : 'committed-file enumeration failed',
        },
      });
      const { inspectedFiles, verdict } = await inspect(
        work,
        result.results[0].provenance,
        'src/a.ts',
      );
      expect.soft(inspectedFiles).toEqual(['src/a.ts']);
      expect.soft(verdict).toMatchObject({
        result: 'INCONCLUSIVE',
        held: true,
        detail: {
          applicability: 'UNKNOWN',
          provenance: { state: 'unknown', reason },
        },
      });
    },
  );
});

describe('commitAll', () => {
  it('commits the whole tree with the engine identity and returns the sha', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'src.js'), 'export const x = 1;\n');
    const res = await commitAll({ dir: work, message: 'aidlc(code-generation): e1' });
    expect(res.committed).toBe(true);
    expect(res.sha).toMatch(/^[0-9a-f]{40}$/);
    const log = await git(['log', '-1', '--format=%an|%ae|%s'], work);
    expect(log.stdout.trim()).toBe(
      'AI-DLC Engine|aidlc-engine@noreply.local|aidlc(code-generation): e1',
    );
    // The repo config was NOT mutated (identity passed per-command).
    const cfg = await git(['config', '--local', '--get', 'user.email'], work);
    expect(cfg.exitCode).not.toBe(0);
  });

  it('reports clean when there is nothing to commit', async () => {
    const { work } = await initRemoteAndClone();
    const res = await commitAll({ dir: work, message: 'aidlc(x): e1' });
    expect(res).toEqual({
      committed: false,
      reason: 'clean',
      provenance: { state: 'known', files: [] },
    });
  });

  it('is immune to ambient GIT_* env (running inside a git hook must not redirect or re-identify)', async () => {
    // Regression: when the engine is spawned from inside a git hook (or any
    // git-managed process), GIT_DIR / GIT_INDEX_FILE / GIT_AUTHOR_* leak into
    // child processes and redirect git to the WRONG repository or identity.
    const { work } = await initRemoteAndClone();
    const saved = {};
    const ambient = {
      GIT_DIR: path.join(root, 'bogus', '.git'),
      GIT_INDEX_FILE: path.join(root, 'bogus-index'),
      GIT_WORK_TREE: path.join(root, 'bogus-tree'),
      GIT_AUTHOR_NAME: 'Hook Author',
      GIT_AUTHOR_EMAIL: 'hook@example.com',
    };
    for (const [k, v] of Object.entries(ambient)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      await writeFile(path.join(work, 'hooked.js'), 'x\n');
      const res = await commitAll({ dir: work, message: 'aidlc(x): e1' });
      expect(res.committed).toBe(true);
      const log = await git(['log', '-1', '--format=%an|%ae'], work);
      expect(log.stdout.trim()).toBe('AI-DLC Engine|aidlc-engine@noreply.local');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it.each([1, 42, null])(
    'marks provenance unknown for an arbitrary pre-commit status failure (%s)',
    async (exitCode) => {
      const gitWithFailedStatus = vi.fn(async (args) => {
        const command = args.join(' ');
        if (command === 'status --porcelain -z') {
          return { exitCode, stdout: '', stderr: 'status collection interrupted' };
        }
        if (command === 'status --porcelain') {
          return { exitCode: 0, stdout: 'M  src/index.ts\n', stderr: '' };
        }
        if (command === 'rev-parse HEAD') {
          return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
        }
        // A full checkout: Git reports an unset key with exit 1.
        if (command === 'config --bool core.sparseCheckout') {
          return { exitCode: 1, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      });

      const result = await commitAll({
        dir: root,
        message: 'aidlc(x): e1',
        git: gitWithFailedStatus,
      });

      expect(result).toMatchObject({
        committed: true,
        provenance: {
          state: 'unknown',
          reason: 'git_status_failed',
          detail: 'status collection interrupted',
        },
      });
    },
  );

  it('captures filenames with spaces and non-ASCII verbatim', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'a file.ts'), 'x\n');
    await writeFile(path.join(work, 'café.ts'), 'y\n');

    const result = await commitAll({ dir: work, message: 'aidlc(x): e1' });

    expect(result.committed).toBe(true);
    expect(result.provenance).toMatchObject({ state: 'known' });
    expect(result.provenance.files).toContain('a file.ts');
    expect(result.provenance.files).toContain('café.ts');
  });

  it('captures untracked, modified AND deleted files (add -A semantics)', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'new.txt'), 'new\n');
    await rm(path.join(work, 'README.md'));
    const res = await commitAll({ dir: work, message: 'aidlc(x): e1' });
    expect(res.committed).toBe(true);
    const show = await git(['show', '--stat', '--format='], work);
    expect(show.stdout).toContain('new.txt');
    expect(show.stdout).toContain('README.md');
  });
});

// The engine must never execute the CLONED REPO's hooks. Two reasons:
// correctness (hooks that shell out to npm cannot work — the runtime never
// installs the checkout's dependencies, so a stage lost completed work to a
// husky/lint-staged pre-commit) and security (hooks are arbitrary untrusted code
// and pushes carry a credential in the environment).
//
// `--no-verify` is insufficient: it covers pre-commit and commit-msg only. These
// cases pin the hooks via `core.hooksPath` — the strongest form, because it
// proves the engine's own `-c core.hooksPath` overrides a hooksPath the
// repository configured for itself, not just the default `.git/hooks`.
describe('engine git ignores repository hooks', () => {
  const globalConfig = () => path.join(root, 'global.gitconfig');
  const isolatedGit = (args, options = {}) =>
    runGit(args, {
      ...options,
      env: { GIT_CONFIG_GLOBAL: globalConfig(), ...options.env },
    });
  const isolatedGitAt = (args, cwd) => isolatedGit(args, { cwd });

  // Install a hook that records that it ran and then fails the operation.
  const installHook = async (work, name, { viaConfig = false, body } = {}) => {
    const dir = viaConfig ? path.join(work, '.custom-hooks') : path.join(work, '.git', 'hooks');
    await mkdir(dir, { recursive: true });
    const marker = path.join(work, `${name}-ran.txt`);
    await writeFile(
      path.join(dir, name),
      body ?? `#!/bin/sh\necho ran > "${marker}"\necho "${name} rejected" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    if (viaConfig) await isolatedGitAt(['config', '--local', 'core.hooksPath', dir], work);
    return marker;
  };
  const configureGlobalHooksPath = async () => {
    const dir = path.join(root, 'global-hooks');
    await mkdir(dir, { recursive: true });
    await isolatedGitAt(['config', '--global', 'core.hooksPath', dir], root);
    return dir;
  };
  const readHooksPaths = async (work) => ({
    repository: (
      await isolatedGitAt(['config', '--local', '--get', 'core.hooksPath'], work)
    ).stdout.trim(),
    global: (
      await isolatedGitAt(['config', '--global', '--get', 'core.hooksPath'], work)
    ).stdout.trim(),
  });
  const ran = async (marker) => {
    try {
      await readFile(marker, 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg']) {
    it(`commits with a failing ${hook} hook configured via core.hooksPath`, async () => {
      const { work } = await initRemoteAndClone();
      const globalHooks = await configureGlobalHooksPath();
      const marker = await installHook(work, hook, { viaConfig: true });
      const hooksPathsBefore = await readHooksPaths(work);
      expect(hooksPathsBefore).toEqual({
        repository: path.join(work, '.custom-hooks'),
        global: globalHooks,
      });
      await writeFile(path.join(work, 'agent-work.txt'), 'artifacts the agent produced\n');

      const res = await commitAll({
        dir: work,
        message: 'aidlc(functional-design): e1',
        git: isolatedGit,
      });

      expect(res.committed).toBe(true);
      expect(res.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(await ran(marker)).toBe(false);
      expect(await readHooksPaths(work)).toEqual(hooksPathsBefore);
      const show = await isolatedGitAt(['show', '--stat', '--format='], work);
      expect(show.stdout).toContain('agent-work.txt');
    });
  }

  it('does not leave a dirty tree when prepare-commit-msg would abort', async () => {
    // prepare-commit-msg is the gap --no-verify left open: it can abort a commit,
    // which previously returned commit_failed with the work still uncommitted.
    const { work } = await initRemoteAndClone();
    await configureGlobalHooksPath();
    await installHook(work, 'prepare-commit-msg', { viaConfig: true });
    const hooksPathsBefore = await readHooksPaths(work);
    await writeFile(path.join(work, 'agent-work.txt'), 'work\n');

    const res = await commitAll({
      dir: work,
      message: 'aidlc(x): e1',
      git: isolatedGit,
    });

    expect(res.committed).toBe(true);
    expect(res.dirty).toBeFalsy();
    expect(await readHooksPaths(work)).toEqual(hooksPathsBefore);
    const status = await isolatedGitAt(['status', '--porcelain'], work);
    expect(status.stdout.trim()).toBe('');
  });

  it('does not run pre-push, so a hook cannot read the push credential', async () => {
    // A pre-push hook runs with the push environment, which carries
    // AIDLC_GIT_PASSWORD. If it executed it could exfiltrate the token, abort the
    // push, and surface the value in the returned error detail.
    const { work, remote } = await initRemoteAndClone();
    const globalHooks = await configureGlobalHooksPath();
    const leak = path.join(work, 'leaked-credential.txt');
    await installHook(work, 'pre-push', {
      viaConfig: true,
      body: `#!/bin/sh\nprintf '%s' "$AIDLC_GIT_PASSWORD" > "${leak}"\necho "pre-push rejected" >&2\nexit 1\n`,
    });
    const hooksPathsBefore = await readHooksPaths(work);
    expect(hooksPathsBefore).toEqual({
      repository: path.join(work, '.custom-hooks'),
      global: globalHooks,
    });
    await writeFile(path.join(work, 'agent-work.txt'), 'work\n');
    const commit = await commitAll({ dir: work, message: 'aidlc(x): e1', git: isolatedGit });
    expect(commit.committed).toBe(true);

    const res = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      urls: { clean: remote, tokenized: remote },
      git: isolatedGit,
      withGitCredential: async (_o, fn) =>
        fn({ AIDLC_GIT_PASSWORD: 'super-secret-token', GIT_TERMINAL_PROMPT: '0' }),
      log: () => {},
    });

    expect(res.pushed).toBe(true);
    expect(await ran(leak)).toBe(false);
    expect(JSON.stringify(res)).not.toContain('super-secret-token');
    expect(await readHooksPaths(work)).toEqual(hooksPathsBefore);
    const localHead = await isolatedGitAt(['rev-parse', 'HEAD'], work);
    expect(localHead.stdout.trim()).toBe(commit.sha);
    const remoteHead = await isolatedGitAt(['rev-parse', 'refs/heads/main'], remote);
    expect(remoteHead.stdout.trim()).toBe(localHead.stdout.trim());
  });
});

describe('seedInitialCommit', () => {
  it('roots history on the BASE branch and forks the intent branch off it (empty repo)', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: false });
    // Empty repo: unborn HEAD, currently on a branch with no commit.
    expect((await git(['rev-parse', '--verify', 'HEAD'], work)).exitCode).not.toBe(0);

    const res = await seedInitialCommit({
      dir: work,
      branch: 'aidlc/i1',
      baseBranch: 'main',
      remoteIsEmpty: async () => ({ empty: true }),
    });
    expect(res.seeded).toBe(true);
    expect(res.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(res.baseBranch).toBe('main');

    // Working tree ends on the intent branch, forked off the base at the same SHA.
    const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], work);
    expect(head.stdout.trim()).toBe('aidlc/i1');
    const baseSha = await git(['rev-parse', 'main'], work);
    const intentSha = await git(['rev-parse', 'aidlc/i1'], work);
    expect(baseSha.stdout.trim()).toBe(intentSha.stdout.trim());

    // The base branch pushes FIRST (becomes remote default), then the intent one.
    const basePush = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      urls: { auth: path.join(root, 'remote.git') },
    });
    expect(basePush.pushed).toBe(true);
    const intentPush = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'aidlc/i1',
      urls: { auth: path.join(root, 'remote.git') },
    });
    expect(intentPush.pushed).toBe(true);
  });

  it('defaults the base branch to main when none is provided', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: false });
    const res = await seedInitialCommit({
      dir: work,
      branch: 'aidlc/i1',
      remoteIsEmpty: async () => ({ empty: true }),
    });
    expect(res.seeded).toBe(true);
    expect(res.baseBranch).toBe('main');
    expect((await git(['rev-parse', '--verify', 'main'], work)).exitCode).toBe(0);
  });

  it('is a no-op on a repo that already has history', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: true });
    const res = await seedInitialCommit({ dir: work, branch: 'aidlc/i1', baseBranch: 'main' });
    expect(res).toEqual({ seeded: false, reason: 'not_empty' });
  });

  it('does not ask the remote when HEAD already exists', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: true });
    let asked = false;
    const res = await seedInitialCommit({
      dir: work,
      branch: 'aidlc/i1',
      baseBranch: 'main',
      remoteIsEmpty: async () => {
        asked = true;
        return { empty: true };
      },
    });
    expect(res).toEqual({ seeded: false, reason: 'not_empty' });
    expect(asked).toBe(false);
  });

  it('refuses to seed an unborn HEAD when the remote has a branch', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: false });
    const res = await seedInitialCommit({
      dir: work,
      branch: 'aidlc/i1',
      baseBranch: 'main',
      remoteIsEmpty: async () => ({ empty: false }),
    });
    expect(res).toEqual({ seeded: false, reason: 'remote_not_empty' });
    // No commit was created on the base branch.
    expect((await git(['rev-parse', '--verify', 'HEAD'], work)).exitCode).not.toBe(0);
  });

  it('refuses to seed when the remote cannot be asked', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: false });
    const res = await seedInitialCommit({
      dir: work,
      branch: 'aidlc/i1',
      baseBranch: 'main',
      remoteIsEmpty: async () => ({ empty: null, detail: 'ls-remote failed' }),
    });
    expect(res).toEqual({ seeded: false, reason: 'remote_unknown', detail: 'ls-remote failed' });
    expect((await git(['rev-parse', '--verify', 'HEAD'], work)).exitCode).not.toBe(0);
  });

  it('refuses to seed by default when the caller cannot prove the remote is empty', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: false });
    const res = await seedInitialCommit({ dir: work, branch: 'aidlc/i1', baseBranch: 'main' });
    expect(res).toEqual({ seeded: false, reason: 'remote_unknown' });
    expect((await git(['rev-parse', '--verify', 'HEAD'], work)).exitCode).not.toBe(0);
  });

  it('seeds when the remote has no branch', async () => {
    const { work } = await initRemoteAndClone({ withInitialCommit: false });
    const res = await seedInitialCommit({
      dir: work,
      branch: 'aidlc/i1',
      baseBranch: 'main',
      remoteIsEmpty: async () => ({ empty: true }),
    });
    expect(res.seeded).toBe(true);
  });
});

// ── commitAll durability hardening (the 2026-07 "no changes" incident) ───────
// Retry/self-heal paths are driven through a SCRIPTED git stub — real ENOSPC
// cannot be simulated hermetically. The stub answers by argv substring; more
// specific matchers first.
describe('commitAll — retry / ENOSPC self-heal / dirty reporting', () => {
  const scriptedGit = (script) => {
    const calls = [];
    const fn = async (args) => {
      const line = args.join(' ');
      calls.push(line);
      // A full checkout unless a script says otherwise: Git reports the unset
      // core.sparseCheckout key with exit 1.
      for (const [match, resp] of [
        ...script,
        ['config --bool core.sparseCheckout', { exitCode: 1 }],
      ]) {
        if (line.includes(match)) {
          const r = typeof resp === 'function' ? resp(args, calls) : resp;
          return { exitCode: 0, stdout: '', stderr: '', ...r };
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    fn.calls = calls;
    return fn;
  };
  const quiet = () => {};

  it('retries a transient commit failure with backoff and succeeds', async () => {
    let commits = 0;
    const g = scriptedGit([
      ['status --porcelain --ignored', { stdout: '' }],
      ['status --porcelain', { stdout: ' M src.js\n' }],
      [
        'commit',
        () =>
          ++commits === 1
            ? { exitCode: 1, stderr: 'error: unable to write — waiting to be backed up' }
            : { exitCode: 0 },
      ],
      ['rev-parse HEAD', { stdout: `${'a'.repeat(40)}\n` }],
    ]);
    const sleep = vi.fn(async () => {});
    const res = await commitAll({ dir: root, message: 'm', git: g, sleep, log: quiet });
    expect(res.committed).toBe(true);
    expect(commits).toBe(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('persistent ENOSPC reclaims ONLY well-known git-ignored dirs and then commits', async () => {
    let reclaimed = false;
    const rmDir = vi.fn(async () => {
      reclaimed = true;
    });
    const g = scriptedGit([
      // The ignored listing: node_modules is reclaimable; dist is NOT in the
      // reclaim set; .env is a file (no trailing slash) — both must survive.
      ['status --porcelain --ignored', { stdout: '!! node_modules/\n!! dist/\n!! .env\n' }],
      ['status --porcelain', { stdout: ' M src.js\n' }],
      [
        'commit',
        () =>
          reclaimed
            ? { exitCode: 0 }
            : {
                exitCode: 1,
                stderr: 'fatal: unable to write loose object: No space left on device',
              },
      ],
      ['rev-parse HEAD', { stdout: `${'b'.repeat(40)}\n` }],
    ]);
    const res = await commitAll({
      dir: root,
      message: 'm',
      git: g,
      sleep: async () => {},
      log: quiet,
      rmDir,
    });
    expect(res.committed).toBe(true);
    expect(res.reclaimed).toEqual(['node_modules']);
    expect(rmDir).toHaveBeenCalledTimes(1);
    expect(rmDir.mock.calls[0][0]).toBe(path.resolve(root, 'node_modules'));
  });

  it('a terminal commit failure reports dirty:true with the git stderr (stage-failing signal)', async () => {
    const rmDir = vi.fn();
    const g = scriptedGit([
      ['status --porcelain --ignored', { stdout: '' }],
      ['status --porcelain', { stdout: ' M src.js\n' }],
      ['commit', { exitCode: 1, stderr: 'fatal: disk I/O error' }],
    ]);
    const sleep = vi.fn(async () => {});
    const res = await commitAll({
      dir: root,
      message: 'm',
      git: g,
      sleep,
      log: quiet,
      rmDir,
    });
    expect(res).toMatchObject({
      committed: false,
      reason: 'commit_failed',
      dirty: true,
    });
    expect(res.detail).toContain('disk I/O error');
    // Non-ENOSPC failures never trigger the reclaim.
    expect(rmDir).not.toHaveBeenCalled();
    // All three attempts ran, with linear backoff between them.
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 4000]);
  });

  it('an add failure with a CLEAN tree reports dirty:false (no work at risk)', async () => {
    const g = scriptedGit([
      ['add -A', { exitCode: 1, stderr: 'error: transient lock' }],
      ['status --porcelain --ignored', { stdout: '' }],
      ['status --porcelain', { stdout: '' }],
    ]);
    const res = await commitAll({
      dir: root,
      message: 'm',
      git: g,
      sleep: async () => {},
      log: quiet,
    });
    expect(res).toMatchObject({ committed: false, reason: 'add_failed', dirty: false });
  });

  it('reclaim never escapes the repo dir (a hostile ignored path is skipped)', async () => {
    const rmDir = vi.fn(async () => {});
    const g = scriptedGit([
      ['status --porcelain --ignored', { stdout: '!! ../../outside/node_modules/\n' }],
      ['status --porcelain', { stdout: ' M src.js\n' }],
      ['commit', { exitCode: 1, stderr: 'No space left on device' }],
    ]);
    const res = await commitAll({
      dir: root,
      message: 'm',
      git: g,
      sleep: async () => {},
      log: quiet,
      rmDir,
    });
    expect(rmDir).not.toHaveBeenCalled();
    expect(res.committed).toBe(false);
  });
});

describe('isAheadOfRemote', () => {
  it('false right after clone (remote-tracking ref matches HEAD)', async () => {
    const { work } = await initRemoteAndClone();
    expect(await isAheadOfRemote({ dir: work, branch: 'main' })).toBe(false);
  });

  it('true when a new branch has never been pushed', async () => {
    const { work } = await initRemoteAndClone();
    await git(['checkout', '-b', 'ai-dlc/i1'], work);
    expect(await isAheadOfRemote({ dir: work, branch: 'ai-dlc/i1' })).toBe(true);
  });

  it('true after a local commit, false again after a push', async () => {
    const { work, remote } = await initRemoteAndClone();
    await writeFile(path.join(work, 'a.txt'), 'a\n');
    await commitAll({ dir: work, message: 'aidlc(x): e1' });
    expect(await isAheadOfRemote({ dir: work, branch: 'main' })).toBe(true);
    await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      urls: { auth: remote, clean: remote },
    });
    expect(await isAheadOfRemote({ dir: work, branch: 'main' })).toBe(false);
  });

  it('false for an empty repo (no HEAD)', async () => {
    const empty = path.join(root, 'empty');
    await git(['init', empty], root);
    expect(await isAheadOfRemote({ dir: empty, branch: 'main' })).toBe(false);
  });
});

describe('remoteBranchExists', () => {
  it('true for an existing remote branch, false for an absent one', async () => {
    const { work, remote } = await initRemoteAndClone();
    const urls = { auth: remote, clean: 'https://github.com/o/r.git' };

    const present = await remoteBranchExists({ dir: work, repo: 'o/r', branch: 'main', urls });
    expect(present).toEqual({ exists: true });

    const absent = await remoteBranchExists({
      dir: work,
      repo: 'o/r',
      branch: 'aidlc/never',
      urls,
    });
    expect(absent).toEqual({ exists: false });
  });

  it('restores the clean URL after the check (token window scrubbed)', async () => {
    const { work, remote } = await initRemoteAndClone();
    await remoteBranchExists({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      urls: { auth: remote, clean: 'https://github.com/o/r.git' },
    });
    const url = await git(['remote', 'get-url', 'origin'], work);
    expect(url.stdout.trim()).toBe('https://github.com/o/r.git');
  });

  it('returns exists:null (undetermined) when the remote is unreachable', async () => {
    const { work } = await initRemoteAndClone();
    const res = await remoteBranchExists({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      urls: { auth: path.join(root, 'does-not-exist.git'), clean: 'https://github.com/o/r.git' },
    });
    expect(res.exists).toBeNull();
  });
});

describe('remoteHasBranches', () => {
  it('is true when the remote has any branch, false when it has none', async () => {
    const { work, remote } = await initRemoteAndClone();
    const urls = { auth: remote, clean: 'https://github.com/o/r.git' };
    expect(await remoteHasBranches({ dir: work, repo: 'o/r', urls })).toEqual({ exists: true });

    const emptyRemote = path.join(root, 'empty.git');
    const emptyWork = path.join(root, 'empty-work');
    await git(['init', '--bare', '-b', 'main', emptyRemote], root);
    await git(['clone', emptyRemote, emptyWork], root);
    expect(
      await remoteHasBranches({
        dir: emptyWork,
        repo: 'o/r',
        urls: { auth: emptyRemote, clean: 'https://github.com/o/r.git' },
      }),
    ).toEqual({ exists: false });
  });

  it('returns exists:null when the remote is unreachable', async () => {
    const { work } = await initRemoteAndClone();
    const res = await remoteHasBranches({
      dir: work,
      repo: 'o/r',
      urls: { auth: path.join(root, 'does-not-exist.git'), clean: 'https://github.com/o/r.git' },
    });
    expect(res.exists).toBeNull();
  });
});

describe('pushBranch', () => {
  it('pushes HEAD to the branch refspec and verifies the remote head', async () => {
    const { work, remote } = await initRemoteAndClone();
    await writeFile(path.join(work, 'b.txt'), 'b\n');
    const commit = await commitAll({ dir: work, message: 'aidlc(x): e1' });
    const res = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'ai-dlc/i1', // remote branch name differs from local (HEAD refspec)
      urls: { auth: remote, clean: 'https://github.com/o/r.git' },
    });
    expect(res).toEqual({ pushed: true, sha: commit.sha, verified: true });
    const remoteHead = await git(
      ['rev-parse', 'refs/heads/ai-dlc/i1'],
      path.join(root, 'remote.git'),
    );
    expect(remoteHead.stdout.trim()).toBe(commit.sha);
  });

  it('ALWAYS restores the clean URL after the push window — success and failure', async () => {
    const { work, remote } = await initRemoteAndClone();
    await writeFile(path.join(work, 'c.txt'), 'c\n');
    await commitAll({ dir: work, message: 'aidlc(x): e1' });

    await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      urls: { auth: remote, clean: 'https://github.com/o/r.git' },
    });
    let url = await git(['remote', 'get-url', 'origin'], work);
    expect(url.stdout.trim()).toBe('https://github.com/o/r.git');

    // Failure path: unreachable auth URL; sleep stubbed to avoid backoff delay.
    const res = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      attempts: 2,
      sleep: async () => {},
      log: () => {},
      urls: { auth: path.join(root, 'nonexistent.git'), clean: 'https://github.com/o/r.git' },
    });
    expect(res.pushed).toBe(false);
    expect(res.reason).toBe('push_failed');
    url = await git(['remote', 'get-url', 'origin'], work);
    expect(url.stdout.trim()).toBe('https://github.com/o/r.git');
  });

  it('retries with backoff before giving up', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'd.txt'), 'd\n');
    await commitAll({ dir: work, message: 'aidlc(x): e1' });
    const sleeps = [];
    const res = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: 'main',
      attempts: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
      urls: { auth: path.join(root, 'nonexistent.git'), clean: 'https://github.com/o/r.git' },
    });
    expect(res.pushed).toBe(false);
    // Linear backoff between attempts (v1 semantics): 2s, 4s.
    expect(sleeps).toEqual([2000, 4000]);
  });

  it("returns the neutral 'empty' sentinel for a repo with no commits", async () => {
    const empty = path.join(root, 'empty');
    await git(['init', empty], root);
    const res = await pushBranch({
      dir: empty,
      repo: 'o/r',
      branch: 'main',
      urls: { auth: 'x', clean: 'y' },
    });
    expect(res).toEqual({ pushed: 'empty' });
  });

  it('refuses an option-shaped stored branch without publishing a ref', async () => {
    const { work, remote } = await initRemoteAndClone();
    await writeFile(path.join(work, 'e.txt'), 'e\n');
    await commitAll({ dir: work, message: 'aidlc(x): e1' });
    const res = await pushBranch({
      dir: work,
      repo: 'o/r',
      branch: '--detach',
      urls: { auth: remote, clean: 'https://github.com/o/r.git' },
    });
    expect(res).toEqual({ pushed: false, reason: 'invalid_branch' });
    const refs = await git(['for-each-ref', '--format=%(refname)'], path.join(root, 'remote.git'));
    expect(refs.stdout).not.toContain('--detach');
  });

  it('refuses without a branch', async () => {
    const res = await pushBranch({ dir: root, repo: 'o/r', branch: null });
    expect(res).toEqual({ pushed: false, reason: 'no_branch' });
  });
});

describe('commitAndPushAll — the stage-exit hook', () => {
  it('reconstructs the complete file set from commits spanning parked stage legs', async () => {
    const { work } = await initRemoteAndClone();
    await mkdir(path.join(work, 'src'), { recursive: true });
    await writeFile(path.join(work, 'src', 'app.ts'), 'export const app = true;\n');
    const first = await commitAll({ dir: work, message: 'aidlc(code-generation): park' });

    await mkdir(path.join(work, 'records', 'billing'), { recursive: true });
    await writeFile(
      path.join(work, 'records', 'billing', 'traceability.json'),
      '{"stage":"code-generation","unit":"billing","coverage":[]}\n',
    );
    const second = await commitAll({ dir: work, message: 'aidlc(code-generation): resume' });

    const result = await gitResultForCommitRefs({
      commitRefs: [
        { repo: 'o/r', sha: first.sha },
        { repo: 'o/r', sha: second.sha },
      ],
      repos: ['o/r'],
      workspaceDir: work,
    });

    expect(result).toEqual({
      ok: true,
      committed: true,
      results: [
        {
          repo: 'o/r',
          committed: true,
          pushed: true,
          sha: second.sha,
          files: ['records/billing/traceability.json', 'src/app.ts'],
          provenance: {
            state: 'known',
            files: ['records/billing/traceability.json', 'src/app.ts'],
          },
        },
      ],
    });
  });

  it('single repo: commits + pushes new work and reports ok', async () => {
    const { work, remote } = await initRemoteAndClone();
    await git(['checkout', '-b', 'ai-dlc/i1'], work);
    await writeFile(path.join(work, 'feature.js'), 'export const f = 1;\n');

    const res = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'ai-dlc/i1',
      gitProvider: 'github',
      message: 'aidlc(code-generation): e1',
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({ repo: 'o/r', committed: true, pushed: true });
    const remoteHead = await git(
      ['rev-parse', 'refs/heads/ai-dlc/i1'],
      path.join(root, 'remote.git'),
    );
    expect(remoteHead.stdout.trim()).toBe(res.results[0].sha);
  });

  it('clean tree + up-to-date remote: no commit, NO network (pushed: up_to_date)', async () => {
    const { work } = await initRemoteAndClone();
    const res = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      gitProvider: 'github',
      message: 'aidlc(x): e1',
      // Unreachable URLs — if the engine touched the network this would fail.
      urlsFor: () => ({ auth: path.join(root, 'nope.git'), clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(false);
    expect(res.results[0].pushed).toBe('up_to_date');
  });

  it('clean tree but ahead of remote: retries the push of earlier work', async () => {
    const { work, remote } = await initRemoteAndClone();
    // Simulate an earlier stage exit whose push failed: commit locally only.
    await writeFile(path.join(work, 'earlier.js'), 'x\n');
    await commitAll({ dir: work, message: 'aidlc(earlier): e1' });

    const res = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      gitProvider: 'github',
      message: 'aidlc(now): e1',
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(false); // THIS call created no commit…
    expect(res.results[0].pushed).toBe(true); // …but the earlier one got pushed
    expect(res.results[0].files).toEqual(['earlier.js']);
  });

  it('clean-tree retry uses the base ref to report every commit on a never-pushed branch', async () => {
    const { work, remote } = await initRemoteAndClone();
    await git(['checkout', '-b', 'aidlc/i1'], work);

    await writeFile(path.join(work, 'first.ts'), 'export const first = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'first'], work);
    await writeFile(path.join(work, 'second.ts'), 'export const second = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'second'], work);

    expect(
      (await git(['rev-parse', '--verify', 'refs/remotes/origin/aidlc/i1'], work)).exitCode,
    ).not.toBe(0);

    const result = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'aidlc/i1',
      baseBranch: 'main',
      gitProvider: 'github',
      message: 'aidlc(retry): e1',
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });

    expect(result).toMatchObject({ ok: true, committed: false });
    expect(result.results[0]).toMatchObject({
      committed: false,
      pushed: true,
      provenance: { state: 'known', files: ['first.ts', 'second.ts'] },
      files: ['first.ts', 'second.ts'],
    });
    expect(
      (await git(['rev-parse', '--verify', 'refs/heads/aidlc/i1'], remote)).stdout.trim(),
    ).toBe(result.results[0].sha);
  });

  it('clean-tree retry recovers and pushes both endpoints of an earlier rename', async () => {
    const { work, remote } = await initRemoteAndClone();
    await writeFile(path.join(work, 'legacy.ts'), 'export const value = true;\n');
    await git(['add', '-A'], work);
    await git(
      ['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'add legacy path'],
      work,
    );
    await git(['push', 'origin', 'main'], work);

    await git(['mv', 'legacy.ts', 'current.ts'], work);
    const earlier = await commitAll({ dir: work, message: 'aidlc(rename): e1' });
    expect(earlier.provenance).toEqual({
      state: 'known',
      files: ['current.ts', 'legacy.ts'],
    });

    const result = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      gitProvider: 'github',
      message: 'aidlc(retry): e1',
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
    });

    expect(result).toMatchObject({ ok: true, committed: false });
    expect(result.results[0]).toMatchObject({
      committed: false,
      pushed: true,
      provenance: { state: 'known' },
    });
    expect(result.results[0].files).toEqual(expect.arrayContaining(['legacy.ts', 'current.ts']));
    expect(result.results[0].files).toHaveLength(2);
  });

  it('push failure with a new commit: ok=false, committed=true (stage-failing condition)', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'atrisk.js'), 'y\n');
    const res = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      gitProvider: 'github',
      message: 'aidlc(x): e1',
      sleep: async () => {},
      log: () => {},
      urlsFor: () => ({ auth: path.join(root, 'nope.git'), clean: 'https://github.com/o/r.git' }),
    });
    expect(res.ok).toBe(false);
    expect(res.committed).toBe(true);
    expect(res.results[0]).toMatchObject({ committed: true, pushed: false, reason: 'push_failed' });
    // The commit is preserved locally for the retry.
    const head = await git(['log', '-1', '--format=%s'], work);
    expect(head.stdout.trim()).toBe('aidlc(x): e1');
  });

  it('empty repo list is a no-op with ok=true', async () => {
    const res = await commitAndPushAll({
      repos: [],
      workspaceDir: root,
      branch: 'main',
      message: 'aidlc(x): e1',
    });
    expect(res).toEqual({ ok: true, committed: false, results: [] });
  });

  it('multi-repo: normalizes each commit result once; one push failure flips ok', async () => {
    // repo A under <ws>/o/a (healthy), repo B under <ws>/o/b (push fails).
    const ws = path.join(root, 'ws');
    const remoteA = path.join(root, 'a.git');
    await git(['init', '--bare', '-b', 'main', remoteA], root);
    for (const sub of ['o/a', 'o/b']) {
      const dir = path.join(ws, sub);
      await git(['init', '-b', 'main', dir], root);
      await writeFile(path.join(dir, 'file.txt'), `${sub}\n`);
      await git(['remote', 'add', 'origin', 'https://github.com/x/y.git'], dir);
    }
    const res = await commitAndPushAll({
      repos: ['o/a', 'o/b'],
      workspaceDir: ws,
      branch: 'main',
      gitProvider: 'github',
      message: 'aidlc(x): e1',
      sleep: async () => {},
      log: () => {},
      urlsFor: (repo) =>
        repo === 'o/a'
          ? { auth: remoteA, clean: 'https://github.com/o/a.git' }
          : { auth: path.join(root, 'nope.git'), clean: 'https://github.com/o/b.git' },
    });
    expect(res.ok).toBe(false);
    expect(res.committed).toBe(true);
    const byRepo = Object.fromEntries(res.results.map((r) => [r.repo, r]));
    expect(byRepo['o/a']).toMatchObject({
      committed: true,
      pushed: true,
      provenance: { state: 'known', files: ['o/a/file.txt'] },
      files: ['o/a/file.txt'],
    });
    expect(byRepo['o/b']).toMatchObject({
      committed: true,
      pushed: false,
      provenance: { state: 'known', files: ['o/b/file.txt'] },
      files: ['o/b/file.txt'],
    });
    const reportedFiles = res.results.flatMap((result) => result.files);
    expect(reportedFiles).toEqual(['o/a/file.txt', 'o/b/file.txt']);
    expect(reportedFiles).not.toEqual(
      expect.arrayContaining(['o/a/o/a/file.txt', 'o/b/o/b/file.txt']),
    );
  });

  it('never throws — a crashing git runner becomes an engine_crashed result', async () => {
    const res = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: root,
      branch: 'main',
      message: 'aidlc(x): e1',
      log: () => {},
      git: async () => {
        throw new Error('spawn exploded');
      },
    });
    expect(res.ok).toBe(false);
    expect(res.results[0]).toMatchObject({ reason: 'engine_crashed', detail: 'spawn exploded' });
  });
});

// ── WP5: lane primitives (docs/v2-parallel.md A3 — lane start / lane end) ────

import { fetchOrigin, ensureLaneBranch, mergeBranchNoFf } from '../git-engine.js';

// Commit a file onto a branch of the bare remote via a throwaway clone —
// simulates another session (a lane / the pre-section stages) pushing work.
const commitOnRemote = async (remote, branch, file, content, msg = `add ${file}`) => {
  const dir = await mkdtemp(path.join(root, 'peer-'));
  await git(['clone', remote, dir], root);
  const co = await git(['checkout', branch], dir);
  if (co.exitCode !== 0) await git(['checkout', '-b', branch], dir);
  await writeFile(path.join(dir, file), content);
  await git(['add', '-A'], dir);
  await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', msg], dir);
  await git(['push', 'origin', `HEAD:refs/heads/${branch}`], dir);
};

const laneUrls = (remote) => ({ auth: remote, clean: 'https://github.com/o/r.git' });
const quiet = { sleep: async () => {}, log: () => {} };

describe('fetchOrigin', () => {
  it('fetches remote refs inside the token window and scrubs after', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'feat/x', 'x.txt', 'x\n');
    const res = await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
    expect(res).toEqual({ fetched: true });
    const ref = await git(['rev-parse', '--verify', 'refs/remotes/origin/feat/x'], work);
    expect(ref.exitCode).toBe(0);
    const { stdout } = await git(['remote', 'get-url', 'origin'], work);
    expect(stdout.trim()).toBe('https://github.com/o/r.git'); // scrubbed even on success
  });

  it('reports a fetch failure as a value and still scrubs', async () => {
    const { work } = await initRemoteAndClone();
    const res = await fetchOrigin({
      dir: work,
      repo: 'o/r',
      urls: { auth: path.join(root, 'nonexistent.git'), clean: 'https://github.com/o/r.git' },
    });
    expect(res.fetched).toBe(false);
    expect(res.reason).toBe('fetch_failed');
    const { stdout } = await git(['remote', 'get-url', 'origin'], work);
    expect(stdout.trim()).toBe('https://github.com/o/r.git');
  });
});

describe('ensureLaneBranch', () => {
  it('creates the unit branch from the intent branch remote HEAD and pushes it', async () => {
    const { remote, work } = await initRemoteAndClone();
    // The intent branch exists remotely (pre-section stages pushed it).
    await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
    const res = await ensureLaneBranch({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/i1',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res.ready).toBe(true);
    expect(res.created).toBe(true);
    // Checked out on the unit branch, containing the intent branch's work.
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], work);
    expect(branch.stdout.trim()).toBe('aidlc/i1--s1-unit-auth');
    const ls = await git(['ls-remote', remote, 'aidlc/i1--s1-unit-auth'], root);
    expect(ls.stdout.trim()).not.toBe(''); // registered on the remote
    const file = await readFile(path.join(work, 'intent.txt'), 'utf8');
    expect(file).toBe('intent work\n');
  });

  it('re-checks out an EXISTING remote unit branch (lane retry / wiped mount)', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'lane work\n');
    const res = await ensureLaneBranch({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/i1',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res.ready).toBe(true);
    expect(res.created).toBe(false);
    // The lane's prior pushed work is present — never recreated from scratch.
    const file = await readFile(path.join(work, 'auth.txt'), 'utf8');
    expect(file).toBe('lane work\n');
  });

  it('publishes a local commit rejected by the previous push without discarding it', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
    await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
    await git(['checkout', '-B', 'aidlc/i1--s1-unit-auth', 'refs/remotes/origin/aidlc/i1'], work);
    await git(['push', remote, 'HEAD:refs/heads/aidlc/i1--s1-unit-auth'], work);
    await writeFile(path.join(work, 'auth.txt'), 'unpublished lane work\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'lane work'], work);
    const localSha = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();

    const res = await ensureLaneBranch({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/i1',
      urls: laneUrls(remote),
      ...quiet,
    });

    expect(res).toEqual({ ready: true, created: false, sha: localSha });
    const remoteSha = (
      await git(['ls-remote', remote, 'refs/heads/aidlc/i1--s1-unit-auth'], root)
    ).stdout.split(/\s/)[0];
    expect(remoteSha).toBe(localSha);
    expect(await readFile(path.join(work, 'auth.txt'), 'utf8')).toBe('unpublished lane work\n');
  });

  it('publishes an unpublished local unit branch when no remote unit ref exists', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
    await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
    await git(['checkout', '-B', 'aidlc/i1--s1-unit-auth', 'refs/remotes/origin/aidlc/i1'], work);
    await writeFile(path.join(work, 'auth.txt'), 'local lane work\n');
    await git(['add', '-A'], work);
    await git(
      ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'local lane work'],
      work,
    );
    const localSha = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();

    const res = await ensureLaneBranch({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/i1',
      urls: laneUrls(remote),
      ...quiet,
    });

    expect(res).toEqual({ ready: true, created: true, sha: localSha });
    const remoteSha = (
      await git(['ls-remote', remote, 'refs/heads/aidlc/i1--s1-unit-auth'], root)
    ).stdout.split(/\s/)[0];
    expect(remoteSha).toBe(localSha);
  });

  describe('an option-shaped unit branch left by a run started before branch validation', () => {
    // `--orphan=x` as the intent branch gives this lane branch. Read as an
    // option, `git checkout` would succeed on a new orphan branch `x--s0-unit-a`.
    const legacyUnit = '--orphan=x--s0-unit-a';
    const headRef = async (work) => (await git(['symbolic-ref', 'HEAD'], work)).stdout.trim();

    it('checks out the existing local unit branch as a branch, then refuses to push it', async () => {
      const { remote, work } = await initRemoteAndClone();
      await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
      await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
      await git(['update-ref', `refs/heads/${legacyUnit}`, 'refs/remotes/origin/aidlc/i1'], work);

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch: legacyUnit,
        intentBranch: 'aidlc/i1',
        urls: laneUrls(remote),
        ...quiet,
      });

      expect(res).toMatchObject({ ready: false, reason: 'invalid_branch' });
      expect(await headRef(work)).toBe(`refs/heads/${legacyUnit}`);
      expect((await git(['branch', '--list', 'x--s0-unit-a'], work)).stdout.trim()).toBe('');
    });

    it('checks out a local unit branch ahead of its remote as a branch, then refuses to push it', async () => {
      const { remote, work } = await initRemoteAndClone();
      await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
      await git(['update-ref', `refs/heads/${legacyUnit}`, 'refs/heads/aidlc/i1'], remote);
      await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
      await git(['checkout', '--detach', `refs/remotes/origin/${legacyUnit}`], work);
      await writeFile(path.join(work, 'auth.txt'), 'unpublished lane work\n');
      await git(['add', '-A'], work);
      await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'lane work'], work);
      await git(['update-ref', `refs/heads/${legacyUnit}`, 'HEAD'], work);
      await git(['checkout', 'main'], work);

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch: legacyUnit,
        intentBranch: 'aidlc/i1',
        urls: laneUrls(remote),
        ...quiet,
      });

      expect(res).toMatchObject({ ready: false, reason: 'invalid_branch' });
      expect(await headRef(work)).toBe(`refs/heads/${legacyUnit}`);
      expect((await git(['branch', '--list', 'x--s0-unit-a'], work)).stdout.trim()).toBe('');
    });
  });

  describe('restartFromIntent (a revision of an integrated unit)', () => {
    const unitBranch = 'aidlc/i1--s1-unit-auth';
    const remoteHead = async (remote, branch) =>
      (await git(['ls-remote', remote, `refs/heads/${branch}`], root)).stdout.split(/\s/)[0];
    // The unit branch's work lands on the intent branch as one new commit,
    // as a squash merge does: the unit branch's own commits never reach it.
    const squashUnitIntoIntent = async (remote) => {
      await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
      await commitOnRemote(remote, unitBranch, 'auth.txt', 'auth v1\n', 'unit work');
      await commitOnRemote(remote, 'aidlc/i1', 'auth.txt', 'auth v1\n', 'squash: unit work');
      await commitOnRemote(remote, 'aidlc/i1', 'other.txt', 'another unit\n');
    };

    it('replaces a unit branch a squash merge left off the intent branch', async () => {
      const { remote, work } = await initRemoteAndClone();
      await squashUnitIntoIntent(remote);
      const intentSha = await remoteHead(remote, 'aidlc/i1');

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch,
        intentBranch: 'aidlc/i1',
        restartFromIntent: true,
        urls: laneUrls(remote),
        ...quiet,
      });

      expect(res).toEqual({ ready: true, created: false, sha: intentSha, restarted: true });
      expect(await remoteHead(remote, unitBranch)).toBe(intentSha);
      expect((await git(['rev-parse', 'HEAD'], work)).stdout.trim()).toBe(intentSha);
      expect(await readFile(path.join(work, 'other.txt'), 'utf8')).toBe('another unit\n');
    });

    it('recreates a unit branch deleted on merge from the intent branch, not a stale local ref', async () => {
      const { remote, work } = await initRemoteAndClone();
      await squashUnitIntoIntent(remote);
      await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
      await git(['checkout', '-B', unitBranch, `refs/remotes/origin/${unitBranch}`], work);
      await git(['push', remote, '--delete', unitBranch], work);
      const intentSha = await remoteHead(remote, 'aidlc/i1');

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch,
        intentBranch: 'aidlc/i1',
        restartFromIntent: true,
        urls: laneUrls(remote),
        ...quiet,
      });

      expect(res).toEqual({ ready: true, created: true, sha: intentSha, restarted: true });
      expect(await remoteHead(remote, unitBranch)).toBe(intentSha);
    });

    it('resumes a unit branch the intent branch already contains (merge commit)', async () => {
      const { remote, work } = await initRemoteAndClone();
      await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
      await commitOnRemote(remote, unitBranch, 'auth.txt', 'auth v1\n');
      const unitSha = await remoteHead(remote, unitBranch);
      // Merge the unit branch into the intent branch, as a merge commit does.
      const peer = await mkdtemp(path.join(root, 'merge-'));
      await git(['clone', remote, peer], root);
      await git(['checkout', 'aidlc/i1'], peer);
      await git(
        ['-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '--no-ff', `origin/${unitBranch}`],
        peer,
      );
      await git(['push', 'origin', 'aidlc/i1'], peer);

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch,
        intentBranch: 'aidlc/i1',
        restartFromIntent: true,
        urls: laneUrls(remote),
        ...quiet,
      });

      expect(res).toEqual({ ready: true, created: false, sha: unitSha });
      expect(await remoteHead(remote, unitBranch)).toBe(unitSha);
    });

    it('refuses to replace a unit branch that moved after the fetch', async () => {
      const { remote, work } = await initRemoteAndClone();
      await squashUnitIntoIntent(remote);
      // The lease names the head this call fetched; a push after it must win.
      const racingGit = async (args, opts) => {
        if (args[0] === 'push' && String(args[1]).startsWith('--force-with-lease')) {
          await commitOnRemote(remote, unitBranch, 'late.txt', 'pushed meanwhile\n');
        }
        return runGit(args, opts);
      };

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch,
        intentBranch: 'aidlc/i1',
        restartFromIntent: true,
        urls: laneUrls(remote),
        git: racingGit,
        ...quiet,
      });

      expect(res).toMatchObject({ ready: false, reason: 'push_failed' });
      const late = await git(['ls-tree', '--name-only', unitBranch], remote);
      expect(late.stdout).toContain('late.txt');
    });

    it('never force-pushes an option-shaped unit branch', async () => {
      const { remote, work } = await initRemoteAndClone();
      const legacyUnit = '-f--s1-unit-auth';
      await commitOnRemote(remote, 'aidlc/i1', 'intent.txt', 'intent work\n');
      await commitOnRemote(remote, 'side', 'auth.txt', 'auth v1\n', 'unit work');
      await git(['update-ref', `refs/heads/${legacyUnit}`, 'refs/heads/side'], remote);
      // git itself refuses `checkout -B -f--s1-unit-auth`; the push must not
      // depend on that, so the checkout is let through here.
      const pushes = [];
      const lenientGit = async (args, opts) => {
        if (args[0] === 'checkout' && args[1] === '-B' && args[2] === legacyUnit) {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'push') pushes.push(args);
        return runGit(args, opts);
      };

      const res = await ensureLaneBranch({
        dir: work,
        repo: 'o/r',
        unitBranch: legacyUnit,
        intentBranch: 'aidlc/i1',
        restartFromIntent: true,
        urls: laneUrls(remote),
        git: lenientGit,
        ...quiet,
      });

      expect(res).toEqual({ ready: false, reason: 'invalid_branch' });
      expect(pushes).toEqual([]);
    });
  });

  it('fails with intent_branch_missing when the fork point does not exist remotely', async () => {
    const { remote, work } = await initRemoteAndClone();
    const res = await ensureLaneBranch({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      intentBranch: 'aidlc/ghost',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res).toMatchObject({ ready: false, reason: 'intent_branch_missing' });
  });

  it('fails as a value when the remote is unreachable', async () => {
    const { work } = await initRemoteAndClone();
    const res = await ensureLaneBranch({
      dir: work,
      repo: 'o/r',
      unitBranch: 'u',
      intentBranch: 'i',
      urls: { auth: path.join(root, 'nonexistent.git'), clean: 'https://github.com/o/r.git' },
      ...quiet,
    });
    expect(res.ready).toBe(false);
    expect(res.reason).toBe('fetch_failed');
  });
});

describe('mergeBranchNoFf', () => {
  const setup = async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'base.txt', 'base\n');
    // The intent workspace sits on the intent branch (like the intent session).
    await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
    await git(['checkout', '-B', 'aidlc/i1', 'refs/remotes/origin/aidlc/i1'], work);
    return { remote, work };
  };

  it('merges the unit branch with --no-ff, engine identity, and pushes the intent branch', async () => {
    const { remote, work } = await setup();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const res = await mergeBranchNoFf({
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      message: 'aidlc(merge): auth — e1',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res.merged).toBe(true);
    expect(res.sha).toMatch(/^[0-9a-f]{40}$/);
    // A true merge commit (two parents) with the engine identity, on the remote.
    const parents = await git(['log', '-1', '--format=%P'], work);
    expect(parents.stdout.trim().split(' ')).toHaveLength(2);
    const who = await git(['log', '-1', '--format=%an|%s'], work);
    expect(who.stdout.trim()).toBe('AI-DLC Engine|aidlc(merge): auth — e1');
    const ls = await git(['ls-remote', remote, 'aidlc/i1'], root);
    expect(ls.stdout.trim().split(/\s/)[0]).toBe(res.sha);
    // The merged file is in the intent branch's tree.
    const file = await readFile(path.join(work, 'auth.txt'), 'utf8');
    expect(file).toBe('auth code\n');
  });

  it('is idempotent: a re-dispatched merge of an already-merged lane is up_to_date', async () => {
    const { remote, work } = await setup();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const args = {
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      message: 'aidlc(merge): auth — e1',
      urls: laneUrls(remote),
      ...quiet,
    };
    const first = await mergeBranchNoFf(args);
    expect(first.merged).toBe(true);
    const second = await mergeBranchNoFf(args);
    expect(second.merged).toBe('up_to_date');
  });

  it('serialized merges: a second lane merges on top of the first (deps see merged code)', async () => {
    const { remote, work } = await setup();
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-billing', 'billing.txt', 'billing code\n');
    const merge = (unit) =>
      mergeBranchNoFf({
        dir: work,
        repo: 'o/r',
        intentBranch: 'aidlc/i1',
        unitBranch: `aidlc/i1--s1-unit-${unit}`,
        message: `aidlc(merge): ${unit} — e1`,
        urls: laneUrls(remote),
        ...quiet,
      });
    expect((await merge('auth')).merged).toBe(true);
    expect((await merge('billing')).merged).toBe(true);
    // Both files present on the merged intent branch.
    expect(await readFile(path.join(work, 'auth.txt'), 'utf8')).toBe('auth code\n');
    expect(await readFile(path.join(work, 'billing.txt'), 'utf8')).toBe('billing code\n');
  });

  it('a conflict aborts cleanly, reports the conflicted paths, and leaves the tree pristine', async () => {
    const { remote, work } = await setup();
    // Both the intent branch and the unit branch edit the same file.
    await commitOnRemote(remote, 'aidlc/i1', 'shared.txt', 'intent version\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'shared.txt', 'lane version\n');
    const res = await mergeBranchNoFf({
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      message: 'aidlc(merge): auth — e1',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res.merged).toBe(false);
    expect(res.reason).toBe('merge_conflict');
    expect(res.conflicts).toEqual(['shared.txt']);
    // Tree pristine: no in-progress merge, no dirty files.
    const status = await git(['status', '--porcelain'], work);
    expect(status.stdout.trim()).toBe('');
    const mergeHead = await git(['rev-parse', '--verify', 'MERGE_HEAD'], work);
    expect(mergeHead.exitCode).not.toBe(0);
    // The remote intent branch did NOT move.
    const file = await readFile(path.join(work, 'shared.txt'), 'utf8');
    expect(file).toBe('intent version\n');
  });

  it('resets a stale local intent branch onto the remote before merging', async () => {
    const { remote, work } = await setup();
    // The local intent branch diverges (stale workspace state).
    await writeFile(path.join(work, 'stale.txt'), 'stale local work\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'stale'], work);
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const res = await mergeBranchNoFf({
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      message: 'aidlc(merge): auth — e1',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res.merged).toBe(true);
    // The stale local-only commit is NOT in the pushed merge (remote was the base).
    const log = await git(['log', '--format=%s', 'aidlc/i1'], work);
    expect(log.stdout).not.toContain('stale');
  });

  it('fails as a value when the unit branch does not exist remotely', async () => {
    const { remote, work } = await setup();
    const res = await mergeBranchNoFf({
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-ghost',
      message: 'm',
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res).toMatchObject({ merged: false, reason: 'unit_branch_missing' });
  });
});

// ── WP6: conflict-resolution primitives (docs/v2-parallel.md) ────────────────

import {
  beginConflictMerge,
  findRemainingConflictMarkers,
  concludeConflictMerge,
} from '../git-engine.js';

describe('beginConflictMerge / concludeConflictMerge', () => {
  // Remote with: intent branch (shared.txt = intent version) and a unit
  // branch that forked BEFORE that commit and adds its own shared.txt.
  const conflictSetup = async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'base.txt', 'base\n');
    // Unit branch forks from the CURRENT intent HEAD…
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-u', 'unit.txt', 'unit work\n');
    // …then BOTH sides add shared.txt with different content.
    await commitOnRemote(remote, 'aidlc/i1', 'shared.txt', 'intent version\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-u', 'shared.txt', 'unit version\n');
    return { remote, work };
  };
  const args = (remote, work) => ({
    dir: work,
    repo: 'o/r',
    unitBranch: 'aidlc/i1--s1-unit-u',
    intentBranch: 'aidlc/i1',
    message: 'aidlc(conflict-resolution): u — e1',
    urls: laneUrls(remote),
  });

  it('begins the reverse merge leaving REAL markers, then concludes after resolution and pushes', async () => {
    const { remote, work } = await conflictSetup();
    const begin = await beginConflictMerge(args(remote, work));
    expect(begin).toMatchObject({ conflicted: true, conflicts: ['shared.txt'] });
    // Genuine markers in the tree, merge in progress.
    const conflicted = await readFile(path.join(work, 'shared.txt'), 'utf8');
    expect(conflicted).toContain('<<<<<<<');
    expect((await git(['rev-parse', '--verify', 'MERGE_HEAD'], work)).exitCode).toBe(0);

    // "The agent" resolves the file (markers gone, both intents kept).
    await writeFile(path.join(work, 'shared.txt'), 'intent version + unit version\n');

    const conclude = await concludeConflictMerge({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      conflicts: begin.conflicts,
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(conclude.concluded).toBe(true);
    expect(conclude.sha).toMatch(/^[0-9a-f]{40}$/);
    // A true merge commit with the ENGINE identity, pushed to the unit branch.
    const who = await git(['log', '-1', '--format=%an|%P'], work);
    expect(who.stdout.trim().startsWith('AI-DLC Engine|')).toBe(true);
    expect(who.stdout.trim().split('|')[1].split(' ')).toHaveLength(2);
    const ls = await git(['ls-remote', remote, 'aidlc/i1--s1-unit-u'], root);
    expect(ls.stdout.trim().split(/\s/)[0]).toBe(conclude.sha);
    // The unit branch now CONTAINS the intent branch → the merge-back retry
    // is conflict-free by construction.
    const ancestor = await git(
      ['merge-base', '--is-ancestor', 'refs/remotes/origin/aidlc/i1', 'HEAD'],
      work,
    );
    expect(ancestor.exitCode).toBe(0);
  });

  it('conclude REFUSES when markers remain and aborts back to a pristine tree', async () => {
    const { remote, work } = await conflictSetup();
    const begin = await beginConflictMerge(args(remote, work));
    expect(begin.conflicted).toBe(true);
    // The "agent" did nothing — markers still present.
    const conclude = await concludeConflictMerge({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      conflicts: begin.conflicts,
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(conclude).toMatchObject({ concluded: false, reason: 'markers_remain' });
    expect(conclude.remaining).toEqual(['shared.txt']);
    // Aborted: no MERGE_HEAD, clean status, unit content restored.
    expect((await git(['rev-parse', '--verify', 'MERGE_HEAD'], work)).exitCode).not.toBe(0);
    expect((await git(['status', '--porcelain'], work)).stdout.trim()).toBe('');
    expect(await readFile(path.join(work, 'shared.txt'), 'utf8')).toBe('unit version\n');
  });

  it('a clean reverse merge needs no agent (merged: true) and up_to_date short-circuits', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'base.txt', 'base\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-u', 'unit.txt', 'unit work\n');
    // Non-overlapping change on the intent branch → clean reverse merge.
    await commitOnRemote(remote, 'aidlc/i1', 'other.txt', 'other\n');
    const first = await beginConflictMerge(args(remote, work));
    expect(first.conflicted).toBe(false);
    expect(first.merged).toBe(true);
    // Second begin: the intent branch is already an ancestor (local HEAD has
    // the merge; the remote unit branch does not — begin resets to remote, so
    // push the merge first via conclude with no conflicts).
    const conclude = await concludeConflictMerge({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      conflicts: [],
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(conclude.concluded).toBe(true);
    const second = await beginConflictMerge(args(remote, work));
    expect(second).toMatchObject({ conflicted: false, merged: 'up_to_date' });
  });
});

// ── "On behalf of" attribution (author = user, committer = engine) ──────────
// When the orchestrator supplies the starting user's identity, every engine
// commit/merge is AUTHORED by the user while the COMMITTER stays AI-DLC
// Engine — GitHub renders "<user> authored and AI-DLC Engine committed".

import { gitIdentity } from '../git-engine.js';

const AUTHOR = { name: 'Jane Dev', email: '123+janedev@users.noreply.github.com' };
const ENGINE = 'AI-DLC Engine|aidlc-engine@noreply.local';

describe('gitIdentity', () => {
  it('is engine-only without an author (null / missing fields / empty strings)', () => {
    const engineOnly = [
      '-c',
      'user.email=aidlc-engine@noreply.local',
      '-c',
      'user.name=AI-DLC Engine',
    ];
    expect(gitIdentity()).toEqual(engineOnly);
    expect(gitIdentity(null)).toEqual(engineOnly);
    expect(gitIdentity({ name: 'x' })).toEqual(engineOnly);
    expect(gitIdentity({ name: '', email: 'a@b' })).toEqual(engineOnly);
    expect(gitIdentity({ name: '  ', email: 'a@b' })).toEqual(engineOnly);
  });

  it('appends author.name/author.email for a valid author', () => {
    expect(gitIdentity(AUTHOR)).toEqual([
      '-c',
      'user.email=aidlc-engine@noreply.local',
      '-c',
      'user.name=AI-DLC Engine',
      '-c',
      `author.name=${AUTHOR.name}`,
      '-c',
      `author.email=${AUTHOR.email}`,
    ]);
  });

  it('names no other author when the committer is a GitLab platform identity (#1210)', () => {
    const platform = {
      name: 'Platform Bot',
      email: '42+bot@users.noreply.gitlab.com',
      asAuthor: true,
    };
    expect(gitIdentity(AUTHOR, platform)).toEqual([
      '-c',
      `user.email=${platform.email}`,
      '-c',
      `user.name=${platform.name}`,
    ]);
    // Without the flag, or without a usable committer, the starter still authors.
    expect(gitIdentity(AUTHOR, { ...platform, asAuthor: undefined })).toContain(
      `author.name=${AUTHOR.name}`,
    );
    expect(gitIdentity(AUTHOR, { asAuthor: true })).toContain(`author.name=${AUTHOR.name}`);
  });

  it('sanitizes newlines and angle brackets out of the ident fields', () => {
    const dirty = gitIdentity({ name: 'Ev<il>Name', email: 'a@b<x>' });
    expect(dirty).toContain('author.name=Ev il Name');
    expect(dirty).toContain('author.email=a@b x');
    // A field that sanitizes to NOTHING falls back to engine-only.
    expect(gitIdentity({ name: '<>\n', email: 'a@b' })).toHaveLength(4);
  });
});

describe('on-behalf-of attribution', () => {
  it('commitAll: author = user, committer = engine', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'src.js'), 'export const x = 1;\n');
    const res = await commitAll({
      dir: work,
      message: 'aidlc(code-generation): e1',
      author: AUTHOR,
    });
    expect(res.committed).toBe(true);
    const log = await git(['log', '-1', '--format=%an|%ae|%cn|%ce'], work);
    expect(log.stdout.trim()).toBe(`${AUTHOR.name}|${AUTHOR.email}|${ENGINE}`);
    // The repo config was NOT mutated (identity passed per-command).
    const cfg = await git(['config', '--local', '--get', 'author.name'], work);
    expect(cfg.exitCode).not.toBe(0);
  });

  it('commitAll: a malformed author falls back to the full engine identity (never fails the commit)', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'src.js'), 'x\n');
    const res = await commitAll({
      dir: work,
      message: 'aidlc(x): e1',
      author: { name: '<>\n', email: '' },
    });
    expect(res.committed).toBe(true);
    const log = await git(['log', '-1', '--format=%an|%ae|%cn|%ce'], work);
    expect(log.stdout.trim()).toBe(`${ENGINE}|${ENGINE}`);
  });

  it('commitAndPushAll forwards the author to the repo commit', async () => {
    const { remote, work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'src.js'), 'x\n');
    const res = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      author: AUTHOR,
      message: 'aidlc(code-generation): e1',
      urlsFor: () => ({ auth: remote, clean: 'https://github.com/o/r.git' }),
      ...quiet,
    });
    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    const log = await git(['log', '-1', '--format=%an|%ae|%cn|%ce'], work);
    expect(log.stdout.trim()).toBe(`${AUTHOR.name}|${AUTHOR.email}|${ENGINE}`);
  });

  it('mergeBranchNoFf: the merge commit is authored by the user, committed by the engine', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'base.txt', 'base\n');
    await fetchOrigin({ dir: work, repo: 'o/r', urls: laneUrls(remote) });
    await git(['checkout', '-B', 'aidlc/i1', 'refs/remotes/origin/aidlc/i1'], work);
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-auth', 'auth.txt', 'auth code\n');
    const res = await mergeBranchNoFf({
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      message: 'aidlc(merge): auth — e1',
      author: AUTHOR,
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(res.merged).toBe(true);
    const log = await git(['log', '-1', '--format=%an|%ae|%cn|%ce'], work);
    expect(log.stdout.trim()).toBe(`${AUTHOR.name}|${AUTHOR.email}|${ENGINE}`);
  });

  it('conflict resolution: begin + conclude both attribute to the user', async () => {
    const { remote, work } = await initRemoteAndClone();
    await commitOnRemote(remote, 'aidlc/i1', 'base.txt', 'base\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-u', 'unit.txt', 'unit work\n');
    await commitOnRemote(remote, 'aidlc/i1', 'shared.txt', 'intent version\n');
    await commitOnRemote(remote, 'aidlc/i1--s1-unit-u', 'shared.txt', 'unit version\n');
    const begin = await beginConflictMerge({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      intentBranch: 'aidlc/i1',
      message: 'aidlc(conflict-resolution): u — e1',
      author: AUTHOR,
      urls: laneUrls(remote),
    });
    expect(begin.conflicted).toBe(true);
    await writeFile(path.join(work, 'shared.txt'), 'both versions\n');
    const conclude = await concludeConflictMerge({
      dir: work,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      conflicts: begin.conflicts,
      author: AUTHOR,
      urls: laneUrls(remote),
      ...quiet,
    });
    expect(conclude.concluded).toBe(true);
    const log = await git(['log', '-1', '--format=%an|%ae|%cn|%ce'], work);
    expect(log.stdout.trim()).toBe(`${AUTHOR.name}|${AUTHOR.email}|${ENGINE}`);
  });
});

describe('findRemainingConflictMarkers', () => {
  it('detects real marker lines, tolerates deleted files, ignores marker-free text', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(
      path.join(work, 'bad.txt'),
      '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n',
    );
    await writeFile(path.join(work, 'ok.txt'), 'clean content\nno markers here\n');
    const remaining = await findRemainingConflictMarkers({
      dir: work,
      files: ['bad.txt', 'ok.txt', 'deleted.txt'],
    });
    expect(remaining).toEqual(['bad.txt']);
  });
});

// ── Runtime files must never enter the user's repo ───────────────────────────
// The workspace mount doubles as the repo checkout (single-repo projects), and
// it holds engine + CLI runtime state: .aidlc/ (MCP config with infra
// endpoints), .kiro/, .claude/, .kiro-data/ and .opencode-data/
// (conversation stores). The
// stage-exit `git add -A` must leave that runtime state out of user commits,
// including stages that produce no repo work at all.

import { ensureRuntimeExcludes, RUNTIME_EXCLUDES } from '../git-engine.js';

const seedRuntimeFiles = async (work) => {
  await mkdir(path.join(work, '.aidlc'), { recursive: true });
  await writeFile(
    path.join(work, '.aidlc', 'mcp-config.json'),
    '{"env":{"NEPTUNE_ENDPOINT":"internal"}}',
  );
  await writeFile(path.join(work, '.aidlc', 'rules.md'), 'rules');
  await mkdir(path.join(work, '.claude'), { recursive: true });
  await writeFile(path.join(work, '.claude', 'session.jsonl'), '{"conversation":"private"}');
  await mkdir(path.join(work, '.kiro-data'), { recursive: true });
  await writeFile(path.join(work, '.kiro-data', 'data.sqlite3'), 'db');
  await mkdir(path.join(work, '.opencode-data', 'opencode'), { recursive: true });
  await writeFile(path.join(work, '.opencode-data', 'opencode', 'opencode.db-wal'), 'wal');
  await mkdir(path.join(work, '.kiro', 'agents'), { recursive: true });
  await writeFile(path.join(work, '.kiro', 'agents', 'aidlc.json'), '{}');
};

describe('runtime excludes', () => {
  it('a tree with ONLY runtime files is CLEAN — no commit, no push, no network', async () => {
    const { work } = await initRemoteAndClone();
    await seedRuntimeFiles(work);
    const res = await commitAll({ dir: work, message: 'aidlc(workspace-scaffold): e1' });
    expect(res).toEqual({
      committed: false,
      reason: 'clean',
      provenance: { state: 'known', files: [] },
    });
    // The stage-exit hook then skips the network entirely (up_to_date).
    const hook = await commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      message: 'aidlc(workspace-scaffold): e1',
      urlsFor: () => ({ auth: 'unused', clean: 'https://github.com/o/r.git' }),
    });
    expect(hook.ok).toBe(true);
    expect(hook.committed).toBe(false);
    expect(hook.results[0].pushed).toBe('up_to_date');
  });

  it('real work commits WITHOUT the runtime files riding along', async () => {
    const { work } = await initRemoteAndClone();
    await seedRuntimeFiles(work);
    await writeFile(path.join(work, 'src.js'), 'export const x = 1;\n');
    const res = await commitAll({ dir: work, message: 'aidlc(code-generation): e1' });
    expect(res.committed).toBe(true);
    const tree = await git(['ls-tree', '-r', '--name-only', 'HEAD'], work);
    expect(tree.stdout).toContain('src.js');
    for (const bad of ['.aidlc', '.claude', '.kiro-data', '.opencode-data', '.kiro/']) {
      expect(tree.stdout).not.toContain(bad);
    }
  });

  it('writes the managed block into .git/info/exclude exactly once (idempotent, repo-local)', async () => {
    const { work } = await initRemoteAndClone();
    await ensureRuntimeExcludes({ dir: work });
    await ensureRuntimeExcludes({ dir: work });
    const exclude = await readFile(path.join(work, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.match(/aidlc-engine runtime excludes/g)).toHaveLength(1);
    for (const p of RUNTIME_EXCLUDES) expect(exclude).toContain(p);
    // Repo-local: nothing exclude-related is committable.
    await commitAll({ dir: work, message: 'x' });
    const status = await git(['status', '--porcelain'], work);
    expect(status.stdout.trim()).toBe('');
  });

  it('preserves user-supplied exclude content and does NOT untrack already-tracked paths', async () => {
    const { work } = await initRemoteAndClone();
    // User's own exclude content must survive.
    await writeFile(path.join(work, '.git', 'info', 'exclude'), '# mine\nmy-scratch/\n');
    // The repo ALREADY tracks a .claude file (the user's explicit choice).
    await mkdir(path.join(work, '.claude'), { recursive: true });
    await writeFile(path.join(work, '.claude', 'settings.json'), '{"user":"tracked"}');
    await git(['add', '-f', '.claude/settings.json'], work);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'track it'], work);

    await writeFile(path.join(work, '.claude', 'settings.json'), '{"user":"updated"}');
    const res = await commitAll({ dir: work, message: 'aidlc(x): e1' });
    // The tracked file's change still commits (excludes only hide UNTRACKED files).
    expect(res.committed).toBe(true);
    const show = await git(['show', 'HEAD:.claude/settings.json'], work);
    expect(show.stdout).toContain('updated');
    const exclude = await readFile(path.join(work, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('my-scratch/');
    expect(exclude).toContain('aidlc-engine runtime excludes');
  });

  it('node_modules (dir OR the engine off-mount symlink) never rides into a commit', async () => {
    const { work } = await initRemoteAndClone();
    // A real dir (pre-fix session)…
    await mkdir(path.join(work, 'node_modules', 'left-pad'), { recursive: true });
    await writeFile(path.join(work, 'node_modules', 'left-pad', 'index.js'), 'x');
    // …and the engine symlink layout in a nested package (repo does NOT
    // gitignore node_modules — only the runtime excludes protect it).
    await mkdir(path.join(work, 'frontend'), { recursive: true });
    const offMount = path.join(root, 'off-mount-nm');
    await mkdir(offMount, { recursive: true });
    const { symlink } = await import('node:fs/promises');
    await symlink(offMount, path.join(work, 'frontend', 'node_modules'), 'dir');

    await writeFile(path.join(work, 'src.js'), 'export const x = 1;\n');
    const res = await commitAll({ dir: work, message: 'aidlc(code-generation): e1' });
    expect(res.committed).toBe(true);
    const tree = await git(['ls-tree', '-r', '--name-only', 'HEAD'], work);
    expect(tree.stdout).toContain('src.js');
    expect(tree.stdout).not.toContain('node_modules');
  });

  it('the versioned marker upgrades a warm session holding an older block', async () => {
    const { work } = await initRemoteAndClone();
    // A warm mount whose exclude was written by the PRE-node_modules engine.
    await writeFile(
      path.join(work, '.git', 'info', 'exclude'),
      '# aidlc-engine runtime excludes (managed; do not edit this block)\n.aidlc/\n.kiro/\n.claude/\n.kiro-data/\n',
    );
    await ensureRuntimeExcludes({ dir: work });
    const exclude = await readFile(path.join(work, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('runtime excludes v3');
    expect(exclude).toContain('.opencode-data/');
    expect(exclude).toContain('node_modules');
    // Idempotent from here on.
    await ensureRuntimeExcludes({ dir: work });
    const again = await readFile(path.join(work, '.git', 'info', 'exclude'), 'utf8');
    expect(again.match(/runtime excludes v3/g)).toHaveLength(1);
  });
});

describe('aheadFiles', () => {
  it('returns known repo-relative files changed between the tracking ref and HEAD', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'retry.ts'), 'export const retry = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'retry'], work);

    expect(await aheadFiles({ dir: work, branch: 'main' })).toEqual({
      state: 'known',
      files: ['retry.ts'],
    });
  });

  it('falls back to the recorded base branch when the target tracking ref is absent', async () => {
    const { work } = await initRemoteAndClone();
    await git(['checkout', '-b', 'aidlc/i1'], work);
    await writeFile(path.join(work, 'intent.ts'), 'export const intent = true;\n');
    await git(['add', '-A'], work);
    await git(
      ['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'intent work'],
      work,
    );

    const targetRef = await git(['rev-parse', '--verify', 'refs/remotes/origin/aidlc/i1'], work);
    expect(targetRef.exitCode).not.toBe(0);
    expect(await aheadFiles({ dir: work, branch: 'aidlc/i1', baseBranch: 'main' })).toEqual({
      state: 'known',
      files: ['intent.ts'],
    });
  });

  it('falls back to origin/HEAD for older payloads without a recorded base branch', async () => {
    const { work } = await initRemoteAndClone();
    await git(['checkout', '-b', 'aidlc/legacy'], work);
    await writeFile(path.join(work, 'legacy.ts'), 'export const legacy = true;\n');
    await git(['add', '-A'], work);
    await git(
      ['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'legacy work'],
      work,
    );

    const defaultRef = await git(['symbolic-ref', 'refs/remotes/origin/HEAD'], work);
    expect(defaultRef.stdout.trim()).toBe('refs/remotes/origin/main');
    expect(await aheadFiles({ dir: work, branch: 'aidlc/legacy' })).toEqual({
      state: 'known',
      files: ['legacy.ts'],
    });
  });

  it('aggregates paths across every commit in a multi-commit unpushed range', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'first.ts'), 'export const first = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'first'], work);
    await writeFile(path.join(work, 'second.ts'), 'export const second = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'second'], work);

    const provenance = await aheadFiles({ dir: work, branch: 'main' });

    expect(provenance).toEqual({ state: 'known', files: ['first.ts', 'second.ts'] });
  });

  it('uses the merge base of a divergent stale tracking ref and excludes remote-only paths', async () => {
    const { remote, work } = await initRemoteAndClone();
    await git(['checkout', '-b', 'aidlc/diverged'], work);
    await writeFile(path.join(work, 'local-only.ts'), 'export const local = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'local work'], work);

    await commitOnRemote(
      remote,
      'aidlc/diverged',
      'remote-only.ts',
      'export const remote = true;\n',
    );
    await git(['fetch', 'origin', 'aidlc/diverged'], work);

    expect(await aheadFiles({ dir: work, branch: 'aidlc/diverged', baseBranch: 'main' })).toEqual({
      state: 'known',
      files: ['local-only.ts'],
    });
  });

  it('returns a known empty list when HEAD matches the tracking ref', async () => {
    const { work } = await initRemoteAndClone();
    expect(await aheadFiles({ dir: work, branch: 'main' })).toEqual({
      state: 'known',
      files: [],
    });
  });

  it.each([1, 42, null])(
    'returns unknown provenance with the Git failure reason for an arbitrary diff failure (%s)',
    async (exitCode) => {
      const failedGit = async (args) => {
        const command = args.join(' ');
        if (command === 'rev-parse --verify refs/remotes/origin/main') {
          return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
        }
        if (command === 'merge-base refs/remotes/origin/main HEAD') {
          return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
        }
        return { exitCode, stdout: '', stderr: 'diff collection interrupted' };
      };
      expect(await aheadFiles({ dir: root, branch: 'main', git: failedGit })).toEqual({
        state: 'unknown',
        reason: 'git_diff_failed',
        detail: 'diff collection interrupted',
      });
    },
  );
});

describe('rename and copy endpoint provenance', () => {
  it('preserves both endpoints of a staged rename before committing', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'old-name.ts'), 'export const renamed = true;\n');
    await git(['add', '-A'], work);
    await git(
      ['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'add old name'],
      work,
    );
    await git(['push', 'origin', 'main'], work);
    await writeFile(path.join(work, 'new-name.ts'), 'export const renamed = true;\n');
    await rm(path.join(work, 'old-name.ts'));
    await git(['add', '-A'], work);

    const result = await commitAll({ dir: work, message: 'aidlc(rename): e1' });

    expect(result.committed).toBe(true);
    expect(result.provenance).toEqual({
      state: 'known',
      files: ['new-name.ts', 'old-name.ts'],
    });
  });

  it('recovers both endpoints from unpushed rename and copy history on retry', async () => {
    const { work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'source.ts'), 'export const source = true;\n');
    await git(['add', '-A'], work);
    await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'add source'], work);
    await git(['push', 'origin', 'main'], work);

    await writeFile(path.join(work, 'renamed.ts'), 'export const source = true;\n');
    await rm(path.join(work, 'source.ts'));
    await writeFile(path.join(work, 'copied.ts'), 'export const source = true;\n');
    await commitAll({ dir: work, message: 'aidlc(rename-and-copy): e1' });

    const provenance = await aheadFiles({ dir: work, branch: 'main' });

    expect(provenance.state).toBe('known');
    expect(provenance.files).toEqual(
      expect.arrayContaining(['source.ts', 'renamed.ts', 'copied.ts']),
    );
  });

  it('keeps both projects in a cross-repository move through commitAndPushAll', async () => {
    const sourceRemote = path.join(root, 'source.git');
    const destinationRemote = path.join(root, 'destination.git');
    const sourceSeed = path.join(root, 'source-seed');
    const destinationSeed = path.join(root, 'destination-seed');
    for (const [remote, seed, file] of [
      [sourceRemote, sourceSeed, 'legacy.ts'],
      [destinationRemote, destinationSeed, 'README.md'],
    ]) {
      await git(['init', '--bare', '-b', 'main', remote], root);
      await git(['init', '-b', 'main', seed], root);
      await writeFile(path.join(seed, file), 'shared content\n');
      await git(['add', '-A'], seed);
      await git(['-c', 'user.name=test', '-c', 'user.email=t@t', 'commit', '-m', 'seed'], seed);
      await git(['push', remote, 'main'], seed);
    }

    await mkdir(path.join(root, 'acme'));
    const sourceDir = path.join(root, 'acme', 'source');
    const destinationDir = path.join(root, 'acme', 'destination');
    await git(['clone', sourceRemote, sourceDir], root);
    await git(['clone', destinationRemote, destinationDir], root);
    await writeFile(path.join(destinationDir, 'moved.ts'), 'shared content\n');
    await rm(path.join(sourceDir, 'legacy.ts'));

    const result = await commitAndPushAll({
      repos: ['acme/source', 'acme/destination'],
      workspaceDir: root,
      branch: 'main',
      gitProvider: 'github',
      message: 'aidlc(cross-project-rename): e1',
      urlsFor: (repo) => ({
        auth: repo === 'acme/source' ? sourceRemote : destinationRemote,
        clean: `https://github.com/${repo}.git`,
      }),
    });

    expect(result.ok).toBe(true);
    const byRepo = Object.fromEntries(result.results.map((entry) => [entry.repo, entry]));
    expect(byRepo['acme/source'].files).toEqual(['acme/source/legacy.ts']);
    expect(byRepo['acme/destination'].files).toEqual(['acme/destination/moved.ts']);
    expect(result.results.flatMap((entry) => entry.files)).toEqual(
      expect.arrayContaining(['acme/source/legacy.ts', 'acme/destination/moved.ts']),
    );
  });
});

import { pathToFileURL } from 'node:url';
import { deepenUntil, isShallowRepository } from '../git-engine.js';
import { SHALLOW_CLONE_ARGS } from '../workspace.js';

// ── Shallow checkouts (workspace.js clones --depth 1 --no-single-branch) ────
// Each case below fails on a shallow clone without the on-demand deepen:
// a merge base below the boundary reads as "unrelated histories", an
// already-merged lane reads as unmerged, and a stored commit is missing.
describe('shallow checkouts deepen on demand', () => {
  // A remote whose main has `depth` commits, with the intent branch at its tip.
  const deepRemote = async (depth = 30) => {
    const remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    await git(['init', '--bare', '-b', 'main', remote], root);
    await git(['init', '-b', 'main', seed], root);
    for (let i = 1; i <= depth; i++) {
      await writeFile(path.join(seed, `f${i}.txt`), `${i}\n`);
      await git(['add', '-A'], seed);
      await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', `c${i}`], seed);
    }
    await git(['push', remote, 'main', 'main:refs/heads/aidlc/i1'], seed);
    return { remote, seed };
  };
  // The engine's own clone, scrubbed to a clean URL like checkoutRepo.
  const shallowClone = async (remote, branch = 'aidlc/i1') => {
    const dir = await mkdtemp(path.join(root, 'shallow-'));
    const clone = await git([...SHALLOW_CLONE_ARGS, pathToFileURL(remote).href, dir], root);
    expect(clone.exitCode, clone.stderr).toBe(0);
    await git(['remote', 'set-url', 'origin', 'https://github.com/o/r.git'], dir);
    await git(['checkout', '-B', branch, `refs/remotes/origin/${branch}`], dir);
    expect(await isShallowRepository({ dir })).toBe(true);
    return dir;
  };
  // A branch forked from main~<back> on the remote, with one commit of its own.
  const forkOnRemote = async (seed, remote, branch, back, file) => {
    await git(['checkout', '-B', branch, `main~${back}`], seed);
    await writeFile(path.join(seed, file), `${branch}\n`);
    await git(['add', '-A'], seed);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', branch], seed);
    await git(['push', '--force', remote, `${branch}:refs/heads/${branch}`], seed);
    await git(['checkout', 'main'], seed);
  };

  it('isShallowRepository tells a shallow clone from a full one', async () => {
    const { remote } = await deepRemote(3);
    const full = path.join(root, 'full');
    await git(['clone', remote, full], root);
    expect(await isShallowRepository({ dir: full })).toBe(false);
    expect(await isShallowRepository({ dir: await shallowClone(remote) })).toBe(true);
  });

  it('merges a unit branch forked below the shallow boundary instead of refusing unrelated histories', async () => {
    const { remote, seed } = await deepRemote(30);
    const work = await shallowClone(remote);
    await forkOnRemote(seed, remote, 'aidlc/i1--s1-unit-old', 20, 'old.txt');

    const res = await mergeBranchNoFf({
      dir: work,
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-old',
      message: 'aidlc(merge): old — e1',
      urls: laneUrls(remote),
      ...quiet,
    });

    expect(res.merged).toBe(true);
    expect(await readFile(path.join(work, 'old.txt'), 'utf8')).toBe('aidlc/i1--s1-unit-old\n');
    const parents = await git(['log', '-1', '--format=%P'], work);
    expect(parents.stdout.trim().split(' ')).toHaveLength(2);
  });

  it('recognises an already-merged lane in a fresh shallow re-clone (no duplicate merge)', async () => {
    const { remote, seed } = await deepRemote(10);
    await forkOnRemote(seed, remote, 'aidlc/i1--s1-unit-auth', 0, 'auth.txt');
    const first = await shallowClone(remote);
    const args = {
      repo: 'o/r',
      intentBranch: 'aidlc/i1',
      unitBranch: 'aidlc/i1--s1-unit-auth',
      message: 'aidlc(merge): auth — e1',
      urls: laneUrls(remote),
      ...quiet,
    };
    expect((await mergeBranchNoFf({ ...args, dir: first })).merged).toBe(true);

    // The intent workspace was wiped and re-cloned at depth 1: the merged
    // unit tip now sits below the boundary, behind the merge commit.
    const recloned = await shallowClone(remote);
    const replay = await mergeBranchNoFf({ ...args, dir: recloned });

    expect(replay.merged).toBe('up_to_date');
    const merges = await git(
      ['rev-list', '--merges', '--count', 'refs/remotes/origin/aidlc/i1'],
      recloned,
    );
    expect(merges.stdout.trim()).toBe('1');
  });

  it('starts a conflict merge into a lane whose shallow clone shares no history with the intent tip', async () => {
    const { remote, seed } = await deepRemote(30);
    await forkOnRemote(seed, remote, 'aidlc/i1--s1-unit-u', 20, 'shared.txt');
    // The intent branch moves on with a conflicting version of the same file.
    await git(['checkout', '-B', 'aidlc/i1', 'main'], seed);
    await writeFile(path.join(seed, 'shared.txt'), 'intent version\n');
    await git(['add', '-A'], seed);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'intent'], seed);
    await git(['push', '--force', remote, 'aidlc/i1:refs/heads/aidlc/i1'], seed);
    const lane = await shallowClone(remote, 'aidlc/i1--s1-unit-u');

    const res = await beginConflictMerge({
      dir: lane,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      intentBranch: 'aidlc/i1',
      message: 'aidlc(conflict-resolution): u — e1',
      urls: laneUrls(remote),
    });

    expect(res).toMatchObject({ conflicted: true, conflicts: ['shared.txt'] });
  });

  it('deepens to a stored commit that a shallow re-clone does not hold', async () => {
    const { remote, seed } = await deepRemote(10);
    const stored = (await git(['rev-parse', 'main~4'], seed)).stdout.trim();
    const workspaceDir = await shallowClone(remote);
    expect((await git(['cat-file', '-e', `${stored}^{commit}`], workspaceDir)).exitCode).not.toBe(
      0,
    );

    const result = await gitResultForCommitRefs({
      commitRefs: [{ repo: 'o/r', sha: stored }],
      repos: ['o/r'],
      workspaceDir,
      projectId: 'p1',
      executionId: 'e1',
      urlsFor: () => laneUrls(remote),
    });

    expect(result.results).toEqual([
      expect.objectContaining({ repo: 'o/r', sha: stored, files: ['f6.txt'] }),
    ]);
  });

  it('deepens past a stored commit at the shallow tip so its parent-less diff does not list the whole tree', async () => {
    const { remote, seed } = await deepRemote(2);
    const stored = (await git(['rev-parse', 'main'], seed)).stdout.trim();
    const workspaceDir = await shallowClone(remote);
    // Present, but grafted as a root: --root alone would report f1.txt too.
    expect((await git(['cat-file', '-e', `${stored}^{commit}`], workspaceDir)).exitCode).toBe(0);

    const fetches = [];
    const result = await gitResultForCommitRefs({
      commitRefs: [{ repo: 'o/r', sha: stored }],
      repos: ['o/r'],
      workspaceDir,
      projectId: 'p1',
      executionId: 'e1',
      urlsFor: () => laneUrls(remote),
      git: async (args, opts) => {
        if (args[0] === 'fetch') fetches.push(args[1]);
        return runGit(args, opts);
      },
    });

    expect(fetches.length).toBeGreaterThan(0);
    expect(result.results).toEqual([
      expect.objectContaining({ repo: 'o/r', sha: stored, files: ['f2.txt'] }),
    ]);
  });

  it('deepens past a stored commit whose parent is present only as another branch tip', async () => {
    const { remote, seed } = await deepRemote(2);
    // A first stage commit directly on an unmoved main: its parent is main's
    // tip, so the parent object is in the clone but beyond the graft.
    await forkOnRemote(seed, remote, 'aidlc/i1', 0, 's.txt');
    const stored = (await git(['rev-parse', 'aidlc/i1'], seed)).stdout.trim();
    const parent = (await git(['rev-parse', 'main'], seed)).stdout.trim();
    const workspaceDir = await shallowClone(remote);
    expect((await git(['cat-file', '-e', `${parent}^{commit}`], workspaceDir)).exitCode).toBe(0);

    const fetches = [];
    const result = await gitResultForCommitRefs({
      commitRefs: [{ repo: 'o/r', sha: stored }],
      repos: ['o/r'],
      workspaceDir,
      projectId: 'p1',
      executionId: 'e1',
      urlsFor: () => laneUrls(remote),
      git: async (args, opts) => {
        if (args[0] === 'fetch') fetches.push(args[1]);
        return runGit(args, opts);
      },
    });

    expect(fetches.length).toBeGreaterThan(0);
    expect(result.results).toEqual([
      expect.objectContaining({ repo: 'o/r', sha: stored, files: ['s.txt'] }),
    ]);
  });

  describe('refuses a whole-tree diff when the boundary commit cannot be deepened', () => {
    // A first stage commit on an unmoved main: without deepening,
    // diff-tree --root would also report the untouched f1.txt and f2.txt.
    const boundaryCommit = async () => {
      const { remote, seed } = await deepRemote(2);
      await forkOnRemote(seed, remote, 'aidlc/i1', 0, 's.txt');
      const stored = (await git(['rev-parse', 'aidlc/i1'], seed)).stdout.trim();
      const workspaceDir = await shallowClone(remote);
      return { remote, stored, workspaceDir };
    };

    it('when the history fetch fails', async () => {
      const { remote, stored, workspaceDir } = await boundaryCommit();
      await expect(
        gitResultForCommitRefs({
          commitRefs: [{ repo: 'o/r', sha: stored }],
          repos: ['o/r'],
          workspaceDir,
          projectId: 'p1',
          executionId: 'e1',
          urlsFor: () => laneUrls(remote),
          git: async (args, opts) =>
            args[0] === 'fetch'
              ? { exitCode: 128, stdout: '', stderr: 'fatal: unable to access' }
              : runGit(args, opts),
        }),
      ).rejects.toThrow(/deepen_failed/);
      expect(await isShallowRepository({ dir: workspaceDir })).toBe(true);
    });

    it('when credentials are unavailable', async () => {
      const { stored, workspaceDir } = await boundaryCommit();
      // No network URL: withAuthenticatedRemote resolves a credential, as it
      // does in production, and here that resolution fails.
      await expect(
        gitResultForCommitRefs({
          commitRefs: [{ repo: 'o/r', sha: stored }],
          repos: ['o/r'],
          workspaceDir,
          projectId: 'p1',
          executionId: 'e1',
          urlsFor: () => ({}),
          withGitCredential: async () => {
            throw Object.assign(new Error('no credential'), { code: 'CREDENTIAL_UNAVAILABLE' });
          },
        }),
      ).rejects.toThrow(/credential_unavailable/);
    });

    it('when there is no credential context to deepen with', async () => {
      const { stored, workspaceDir } = await boundaryCommit();
      await expect(
        gitResultForCommitRefs({
          commitRefs: [{ repo: 'o/r', sha: stored }],
          repos: ['o/r'],
          workspaceDir,
        }),
      ).rejects.toThrow(/commit history not available/);
    });
  });

  it('reads a genuine root commit from a shallow clone without deepening', async () => {
    const { remote, seed } = await deepRemote(3);
    await git(['checkout', '--orphan', 'aidlc/orphan'], seed);
    await git(['rm', '-rf', '--quiet', '.'], seed);
    await writeFile(path.join(seed, 'root.txt'), 'root\n');
    await git(['add', '-A'], seed);
    await git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'root'], seed);
    await git(['push', remote, 'aidlc/orphan:refs/heads/aidlc/orphan'], seed);
    const stored = (await git(['rev-parse', 'aidlc/orphan'], seed)).stdout.trim();
    const workspaceDir = await shallowClone(remote);

    const fetches = [];
    const result = await gitResultForCommitRefs({
      commitRefs: [{ repo: 'o/r', sha: stored }],
      repos: ['o/r'],
      workspaceDir,
      projectId: 'p1',
      executionId: 'e1',
      urlsFor: () => laneUrls(remote),
      git: async (args, opts) => {
        if (args[0] === 'fetch') fetches.push(args[1]);
        return runGit(args, opts);
      },
    });

    expect(fetches).toEqual([]);
    expect(await isShallowRepository({ dir: workspaceDir })).toBe(true);
    expect(result.results).toEqual([
      expect.objectContaining({ repo: 'o/r', sha: stored, files: ['root.txt'] }),
    ]);
  });

  describe('deepenUntil', () => {
    it('fetches nothing for a full clone', async () => {
      const { remote } = await deepRemote(3);
      const full = path.join(root, 'full');
      await git(['clone', remote, full], root);
      const calls = [];
      const res = await deepenUntil({
        dir: full,
        repo: 'o/r',
        urls: laneUrls(remote),
        satisfied: async () => false,
        git: async (args, opts) => {
          calls.push(args.join(' '));
          return runGit(args, opts);
        },
      });
      expect(res).toEqual({ ok: true, deepened: 0 });
      expect(calls.some((c) => c.startsWith('fetch'))).toBe(false);
    });

    it('deepens in growing steps and stops once the condition holds', async () => {
      const { remote, seed } = await deepRemote(30);
      const work = await shallowClone(remote);
      const target = (await git(['rev-parse', 'main~25'], seed)).stdout.trim();
      const fetches = [];
      const res = await deepenUntil({
        dir: work,
        repo: 'o/r',
        urls: laneUrls(remote),
        steps: [5, 50],
        satisfied: async () =>
          (await git(['cat-file', '-e', `${target}^{commit}`], work)).exitCode === 0,
        git: async (args, opts) => {
          if (args[0] === 'fetch') fetches.push(args[1]);
          return runGit(args, opts);
        },
      });
      expect(res).toEqual({ ok: true, deepened: 2 });
      expect(fetches).toEqual(['--deepen=5', '--deepen=50']);
    });

    it('reports exhaustion after unshallowing when the condition never holds', async () => {
      const { remote } = await deepRemote(5);
      const work = await shallowClone(remote);
      const res = await deepenUntil({
        dir: work,
        repo: 'o/r',
        urls: laneUrls(remote),
        steps: [1],
        satisfied: async () => false,
      });
      expect(res).toMatchObject({ ok: true, exhausted: true });
      expect(await isShallowRepository({ dir: work })).toBe(false);
    });

    it('returns a deepen failure as a value and leaves the remote scrubbed', async () => {
      const { remote } = await deepRemote(5);
      const work = await shallowClone(remote);
      const res = await deepenUntil({
        dir: work,
        repo: 'o/r',
        urls: { auth: path.join(root, 'nonexistent.git'), clean: 'https://github.com/o/r.git' },
        satisfied: async () => false,
      });
      expect(res).toMatchObject({ ok: false, reason: 'deepen_failed' });
      const { stdout } = await git(['remote', 'get-url', 'origin'], work);
      expect(stdout.trim()).toBe('https://github.com/o/r.git');
    });

    it('falls back to --unshallow when the server refuses a relative deepen', async () => {
      const { remote, seed } = await deepRemote(30);
      const work = await shallowClone(remote);
      const target = (await git(['rev-parse', 'main~25'], seed)).stdout.trim();
      const fetches = [];
      const res = await deepenUntil({
        dir: work,
        repo: 'o/r',
        urls: laneUrls(remote),
        satisfied: async () =>
          (await git(['cat-file', '-e', `${target}^{commit}`], work)).exitCode === 0,
        // A server without deepen-relative: every --deepen fetch fails.
        git: async (args, opts) => {
          if (args[0] === 'fetch') fetches.push(args[1]);
          if (args[0] === 'fetch' && args[1].startsWith('--deepen=')) {
            return { exitCode: 128, stdout: '', stderr: 'fatal: Server does not support --deepen' };
          }
          return runGit(args, opts);
        },
      });
      expect(res).toEqual({ ok: true, deepened: 1 });
      expect(fetches).toEqual(['--deepen=50', '--unshallow']);
      expect(await isShallowRepository({ dir: work })).toBe(false);
    });
  });

  it('does not download history when a merge ref does not exist (merge-base exit 128)', async () => {
    const { remote, seed } = await deepRemote(30);
    const lane = await shallowClone(remote);
    await forkOnRemote(seed, remote, 'aidlc/i1--s1-unit-u', 0, 'u.txt');
    await fetchOrigin({ dir: lane, repo: 'o/r', urls: laneUrls(remote) });
    await git(
      ['checkout', '-B', 'aidlc/i1--s1-unit-u', 'refs/remotes/origin/aidlc/i1--s1-unit-u'],
      lane,
    );
    const fetches = [];

    const res = await beginConflictMerge({
      dir: lane,
      repo: 'o/r',
      unitBranch: 'aidlc/i1--s1-unit-u',
      intentBranch: 'aidlc/ghost',
      message: 'aidlc(conflict-resolution): u — e1',
      urls: laneUrls(remote),
      git: async (args, opts) => {
        if (args[0] === 'fetch') fetches.push(args.slice(1).join(' '));
        return runGit(args, opts);
      },
    });

    // Only the ordinary fetch ran: no --deepen or --unshallow for a ref that
    // can never resolve, and the repository stays shallow.
    expect(fetches).toEqual(['origin --prune']);
    expect(await isShallowRepository({ dir: lane })).toBe(true);
    expect(res.conflicted).toBe(false);
  });
});

describe('discardUnpushedCommits', () => {
  // A remote that rejects any push whose history adds a line with SECRET, as
  // push protection does. Every other git call is real.
  const rejectingGit = (args, opts) => {
    if (args[0] === 'push') {
      return runGit(['log', '-p', '--format=', 'refs/remotes/origin/main..HEAD'], opts).then(
        (log) =>
          /^\+.*SECRET/m.test(log.stdout)
            ? {
                exitCode: 1,
                stdout: '',
                stderr: [
                  'remote: PUSH BLOCKED: secrets detected',
                  'remote: -- creds.txt:1 | token',
                  ...Array.from({ length: 40 }, () => 'remote: ' + '-'.repeat(40)),
                  ' ! [remote rejected] HEAD -> main (pre-receive hook declined)',
                ].join('\n'),
              }
            : runGit(args, opts),
      );
    }
    return runGit(args, opts);
  };
  const stageExit = (work, remote) =>
    commitAndPushAll({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      executionId: 'e1',
      message: 'aidlc(cg): e1',
      urlsFor: () => laneUrls(remote),
      git: rejectingGit,
      ...quiet,
    });

  it('undoes rejected commits so the fixed tree pushes without them', async () => {
    const { remote, work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'creds.txt'), 'SECRET=abc\n');
    await writeFile(path.join(work, 'app.js'), 'run()\n');
    const rejected = await stageExit(work, remote);
    const [result] = rejected.results;
    expect(result).toMatchObject({ committed: true, pushed: false, reason: 'push_failed' });
    // The findings come before the trailer, so only `output` keeps them.
    expect(result.output).toContain('creds.txt:1');
    expect(result.detail).not.toContain('creds.txt:1');

    const discard = await discardUnpushedCommits({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      executionId: 'e1',
      urlsFor: () => laneUrls(remote),
    });
    expect(discard.results).toEqual([{ repo: 'o/r', discarded: true, shas: [result.sha] }]);
    // The changes survive, uncommitted.
    expect(await readFile(path.join(work, 'app.js'), 'utf8')).toBe('run()\n');
    const head = await git(['rev-parse', 'HEAD'], work);
    const remoteHead = await git(['rev-parse', 'refs/remotes/origin/main'], work);
    expect(head.stdout).toBe(remoteHead.stdout);

    await writeFile(path.join(work, 'creds.txt'), 'TOKEN_FROM_ENV\n');
    const fixed = await stageExit(work, remote);
    expect(fixed.ok).toBe(true);
    const history = await git(['log', '-p', 'main'], remote);
    expect(history.stdout).not.toContain('SECRET');
    expect(history.stdout).toContain('run()');
  });

  it('reports nothing to undo on a branch level with its remote', async () => {
    const { remote, work } = await initRemoteAndClone();
    const discard = await discardUnpushedCommits({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      urlsFor: () => laneUrls(remote),
    });
    expect(discard.results).toEqual([{ repo: 'o/r', discarded: 'none' }]);
  });

  it('refuses to reset onto a remote branch that has diverged', async () => {
    const { remote, work } = await initRemoteAndClone();
    await writeFile(path.join(work, 'local.txt'), 'local\n');
    await commitAll({ dir: work, message: 'local' });
    await commitOnRemote(remote, 'main', 'peer.txt', 'peer\n');
    const discard = await discardUnpushedCommits({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      urlsFor: () => laneUrls(remote),
    });
    expect(discard.results).toEqual([
      { repo: 'o/r', discarded: false, reason: 'diverged', detail: 'main' },
    ]);
    const log = await git(['log', '--format=%s', '-1'], work);
    expect(log.stdout.trim()).toBe('local');
  });

  it('reports a missing remote branch and a failed fetch as values', async () => {
    const { remote, work } = await initRemoteAndClone();
    const missing = await discardUnpushedCommits({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'nope',
      urlsFor: () => laneUrls(remote),
    });
    expect(missing.results[0]).toMatchObject({ discarded: false, reason: 'remote_branch_missing' });
    const unreachable = await discardUnpushedCommits({
      repos: ['o/r'],
      workspaceDir: work,
      branch: 'main',
      urlsFor: () => ({ auth: path.join(root, 'nope.git'), clean: 'https://github.com/o/r.git' }),
    });
    expect(unreachable.results[0]).toMatchObject({ discarded: false, reason: 'fetch_failed' });
  });
});
