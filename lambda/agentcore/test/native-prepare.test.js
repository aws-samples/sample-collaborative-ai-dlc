// native-prepare: the workspace of a native intent on the workspace storage.
// The first part drives the command with stand-ins for Git and the store, the
// second with real Git against a local server and the engine's own credential
// path. The storage is a temporary directory; the cover that hides the rest of
// it from a process is proven in the image (workspace-scope-integration.mjs).
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanGitEnv, gitHttpBackend, startGitServer } from './git-http-server.js';

// The credential broker and the provider's URL of a repository are the two
// things replaced for the real Git part. Everything between them is the
// engine's own: git-auth.js, workspace.js and git-runner.js.
const remote = vi.hoisted(() => ({ calls: [], url: null, token: null, refuse: false }));
vi.mock('../clients.js', async (importOriginal) => ({
  ...(await importOriginal()),
  invokeCredentialBroker: vi.fn(async (request) => {
    remote.calls.push(request);
    if (remote.refuse) {
      throw Object.assign(new Error('denied'), { code: 'REPOSITORY_NOT_ON_EXECUTION' });
    }
    return { ok: true, username: 'x-access-token', password: remote.token, committer: null };
  }),
}));
vi.mock('../../shared/git-providers.js', async (importOriginal) => ({
  ...(await importOriginal()),
  buildCloneUrl: (_provider, repository) => `${remote.url}/${repository}.git`,
}));
// The removal of a file goes to the file system itself, unless a test lets the
// storage refuse one (`refuses`): nothing a test can make lets this file
// system refuse a removal. See "that cannot be emptied".
const storage = vi.hoisted(() => ({ refuses: null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    unlink: (entry, ...rest) => {
      const refusal = storage.refuses?.(entry);
      return refusal ? Promise.reject(refusal) : real.unlink(entry, ...rest);
    },
  };
});

const { materializeAttachments } = await import('../attachments.js');
const { commandDefinition } = await import('../command-registry.js');
const { createBusyTracker, dispatchInvocation } = await import('../http-server.js');
const { createNativePrepareStart, nativePrepare } = await import('../commands/native-prepare.js');
const { runGitCommand } = await import('../git-runner.js');
const { emptyNativeWorkspace } = await import('../native-workspace.js');
const { currentSandbox, DEFAULT_SANDBOX_CONFIG } = await import('../sandbox/launcher.js');
const { currentWorkspaceScope, mountTable } = await import('../sandbox/workspace-scope.js');
const { checkoutRepos } = await import('../workspace.js');

vi.setConfig({ testTimeout: 30_000 });

const ids = { projectId: 'p1', intentId: 'i1', executionId: 'i1' };
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

// The launch the row names when prepare reads it.
const LAUNCH = 'intent-i1-0123456789abcdef';

// The primary repository of an intent is one of its repositories, and the
// first of them, unless a test says otherwise.
const nativeMeta = ({ repos = ['acme/api', 'acme/web'], ...over } = {}) => ({
  executionId: 'i1',
  intentId: 'i1',
  projectId: 'p1',
  engine: 'native',
  status: 'RUNNING',
  durableExecutionName: LAUNCH,
  repos,
  primaryRepo: repos[0],
  branch: 'aidlc/add-search',
  baseBranch: null,
  baseBranches: { 'acme/api': 'develop' },
  gitProvider: 'github',
  repoProviders: { 'acme/web': 'gitlab' },
  attachments: [],
  nativeMethodology: { id: 'aidlc', settings: null },
  ...over,
});

// What the install of the methodology answers. It is replaced in these tests:
// native-install.test.js has the install itself.
const INSTALLED = {
  id: 'aidlc',
  version: '2.11.5',
  sources: [
    {
      repository: 'https://github.com/awslabs/aidlc-workflows',
      ref: 'refs/tags/v2.11.5',
      commit: 'c'.repeat(40),
    },
  ],
};
const METHODOLOGY = { ...INSTALLED, reused: false };
const fakeInstall = () => vi.fn(async () => ({ install: INSTALLED, reused: false }));

// The execution row, as the process store hands it out and takes the record:
// once, and only in the launch that the row names. `row` is the execution as
// it is now, which is `meta` unless a test moves it on meanwhile.
const storeOf = (meta, row = meta) => ({
  getExecution: vi.fn(async () => meta),
  recordNativeWorkspace: vi.fn(async ({ repos, ifDurableExecutionName }) => {
    if (
      row.nativeWorkspace ||
      (ifDurableExecutionName !== undefined && ifDurableExecutionName !== row.durableExecutionName)
    ) {
      throw Object.assign(new Error('refused'), { name: 'ConditionalCheckFailedException' });
    }
    row.nativeWorkspace = { repos, preparedAt: '2026-12-02T08:00:00.000Z' };
    return row;
  }),
});

let root;
let workspace;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'native-prepare-')));
  workspace = path.join(root, 'spaces', 'p1', 'intents', 'i1');
  remote.calls.length = 0;
  remote.refuse = false;
  storage.refuses = null;
});
afterEach(async () => {
  vi.restoreAllMocks();
  storage.refuses = null;
  // Attachments are placed read-only, the directory included.
  await chmod(path.join(workspace, '.aidlc', 'references'), 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {
    // A test that failed has left a tree that lies deeper than a path can be
    // long. Node names every entry by its whole path; the tools of the system
    // go down directory by directory.
    spawnSync('chmod', ['-R', 'u+rwx', '--', root]);
    spawnSync('rm', ['-rf', '--', root]);
  });
});

describe('nativePrepare', () => {
  // A checkout as the stand-in for Git leaves it: a directory with `.git`.
  const fakeCheckoutRepos = (rows = {}) =>
    vi.fn(async ({ repos, workspaceDir }) => {
      const out = [];
      for (const repo of repos) {
        const targetDir = path.join(workspaceDir, repo);
        const row = { repo, targetDir, cloned: true, branchOk: true, ...rows[repo] };
        if (row.cloned) await mkdir(path.join(targetDir, '.git'), { recursive: true });
        out.push(row);
      }
      return out;
    });
  const heads = { 'acme/api': COMMIT_A, 'acme/web': COMMIT_B };
  // Git asked about a fresh checkout: which branch it is on, and the tip of
  // the intent branch. A tip is a commit, nothing for a branch without one, or
  // an answer that is none (`{ code }`). `on` names the branch per checkout.
  // Told to keep a setting in the checkout, it does, unless `config` says
  // otherwise for that checkout.
  const fakeGit = (tips = heads, on = {}, config = {}) =>
    vi.fn(async (_command, args, { cwd }) => {
      const repo = path.relative(workspace, cwd);
      if (args[0] === 'symbolic-ref') {
        return { code: 0, stdout: `${on[repo] ?? 'refs/heads/aidlc/add-search'}\n`, stderr: '' };
      }
      if (args[0] === 'config') return { code: 0, stdout: '', stderr: '', ...config[repo] };
      const answer = tips[repo];
      if (answer && typeof answer === 'object') return { stdout: '', stderr: '', ...answer };
      return { code: 0, stdout: answer ? `${answer}\n` : '', stderr: '' };
    });
  const depsFor = (meta, over = {}) => ({
    store: storeOf(meta),
    checkoutRepos: fakeCheckoutRepos(),
    git: fakeGit(),
    materializeAttachments: vi.fn(async () => ({})),
    install: fakeInstall(),
    root,
    storageAvailable: async () => true,
    ...over,
  });
  const mounted = () =>
    vi
      .spyOn(mountTable, 'read')
      .mockReturnValue(`521 579 0:51 / ${root} rw - nfs4 127.0.0.1:/ rw,vers=4.1,port=20362`);
  const unscoped = (_ids, operation) => operation();
  // Every entry below a directory, by its path from there. No link is followed.
  const holds = async (directory) => (await readdir(directory, { recursive: true })).toSorted();
  // The emptying of the runtime, with its calls counted.
  const emptying = () =>
    vi.fn(() => emptyNativeWorkspace({ projectId: 'p1', intentId: 'i1', root }));

  // The files of an intent as the runtime places them: read-only, with their
  // directory (attachments.js). The bucket is a stand-in.
  const NOTES = [{ attachmentId: 'a1', filename: 'notes.md', s3Key: 'k1', s3VersionId: 'v1' }];
  const REFERENCES = ['a1-notes.md', 'manifest.json'].map((name) =>
    path.join('.aidlc', 'references', name),
  );
  const placed = (args) =>
    materializeAttachments({
      ...args,
      bucket: 'artifacts',
      env: {},
      client: {
        send: async () => ({ Body: { transformToByteArray: async () => Buffer.from('notes') } }),
      },
    });
  // The checkouts as the stand-in for Git leaves them, and nothing else.
  const FRESH = ['acme', 'acme/api', 'acme/api/.git', 'acme/web', 'acme/web/.git'];

  // A workspace as a run leaves it that prepared it and worked in it: the
  // checkouts with a setting of a turn, work that was not delivered and a
  // tree of packages, the conversation store, the files of the intent, and
  // beside the repositories a file and a link. Answers where the link leads:
  // the workspace of another intent of the space.
  const workedIn = async () => {
    const neighbour = path.join(root, 'spaces', 'p1', 'intents', 'i2');
    await mkdir(path.join(neighbour, 'acme', 'api', '.git'), { recursive: true });
    await writeFile(path.join(neighbour, 'acme', 'api', 'work.txt'), 'of another intent');
    for (const repo of ['acme/api', 'acme/web']) {
      await mkdir(path.join(workspace, repo, '.git'), { recursive: true });
      await writeFile(path.join(workspace, repo, '.git', 'config'), '[user]\n\tname = a turn\n');
      await writeFile(path.join(workspace, repo, 'not-delivered.txt'), 'work of a turn');
    }
    const packages = path.join(workspace, 'acme', 'api', 'node_modules');
    for (const name of ['left-pad', path.join('@scope', 'tool')]) {
      await mkdir(path.join(packages, name, 'lib'), { recursive: true });
      await writeFile(path.join(packages, name, 'lib', 'index.js'), 'module.exports = 1;\n');
    }
    await mkdir(path.join(packages, '.bin'));
    await symlink('../left-pad/lib/index.js', path.join(packages, '.bin', 'left-pad'));
    await mkdir(path.join(workspace, '.aidlc', 'claude', 'projects'), { recursive: true });
    await writeFile(path.join(workspace, '.aidlc', 'claude', 'projects', 'session.jsonl'), '{}\n');
    await placed({ workspaceDir: workspace, attachments: NOTES });
    await writeFile(path.join(workspace, 'beside.txt'), 'left by a process');
    await symlink(neighbour, path.join(workspace, 'neighbour'));
    return neighbour;
  };

  // A tree that lies deeper than a path can be long, as a run can leave it:
  // 35 directories below each other under names of 200 bytes, a file in each,
  // and at the bottom a link that leads `out` of the workspace, a directory
  // without any right that holds a file and, where a test names one, a
  // directory with one `file`. No path reaches its lower levels, so a process
  // makes it level by level, each from inside the one above
  // (native-workspace.test.js has more of what such a tree can hold).
  const DEEP = 'd'.repeat(200);
  const nestedTooDeep = ({ out, file = '' }) =>
    execFileSync(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs');
         const [name, out, file] = process.argv.slice(1);
         for (let level = 0; level < 35; level += 1) {
           fs.mkdirSync(name);
           process.chdir(name);
           fs.writeFileSync('file.txt', 'file');
         }
         fs.symlinkSync(out, 'out');
         fs.mkdirSync('closed');
         fs.writeFileSync('closed/file.txt', 'file');
         fs.chmodSync('closed', 0);
         if (file) {
           fs.mkdirSync('held');
           fs.writeFileSync('held/' + file, 'file');
         }`,
        DEEP,
        out,
        file,
      ],
      // With an environment of its own: nothing of the test run reaches it.
      { cwd: workspace, env: {} },
    );
  // The runtime moves a directory that lies too deep to the top of the
  // workspace, by a limit that is set for Linux, where it runs. macOS takes no
  // path of more than 1,024 bytes: a directory there is out of reach before
  // the runtime moves it, and such a tree cannot be emptied.
  const pathsTooShort = process.platform === 'darwin';
  const WITH_REFERENCES = ['.aidlc', '.aidlc/references', ...REFERENCES, ...FRESH];

  describe('what it refuses before it touches the storage', () => {
    const untouched = async (deps) => {
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    };

    it.each([
      { projectId: '..', intentId: 'i1' },
      { projectId: 'p1', intentId: 'i1/../i2' },
      { projectId: 'p1/intents/i2', intentId: 'i1' },
      { projectId: 'p1' },
    ])('an id that is no path segment, before the store is asked: %j', async (bad) => {
      const deps = depsFor(nativeMeta());
      const result = await nativePrepare({ ...bad, executionId: 'i1' }, deps);
      expect(result).toMatchObject({ ok: false, reason: 'native_identifier_invalid' });
      expect(deps.store.getExecution).not.toHaveBeenCalled();
      await untouched(deps);
    });

    it('an execution row it may not read: the grant is missing or names another execution', async () => {
      const deps = depsFor(nativeMeta());
      deps.store.getExecution.mockRejectedValue(
        Object.assign(new Error('No engine data grant for this invocation'), {
          code: 'ENGINE_DATA_GRANT_MISSING',
        }),
      );
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'execution_unavailable',
        detail: 'ENGINE_DATA_GRANT_MISSING',
      });
      await untouched(deps);
    });

    it.each([
      ['a row that does not exist', null],
      ['a row of another space', nativeMeta({ projectId: 'p2' })],
      ['a row of another intent', nativeMeta({ intentId: 'i2' })],
    ])('%s', async (_name, meta) => {
      const deps = depsFor(meta ?? {});
      deps.store.getExecution.mockResolvedValue(meta);
      expect(await nativePrepare(ids, deps)).toEqual({ ok: false, reason: 'execution_not_found' });
      await untouched(deps);
    });

    // A deployment without engine data has no execution grants, for no
    // command. The checks against the row are then all there is, and they hold.
    it("a row that is not the invocation's, also where no grant exists to refuse it", async () => {
      const { currentGatewayGrant } = await import('../mcp/gateway-context.js');
      expect(currentGatewayGrant()).toBeNull();
      const deps = depsFor(nativeMeta({ projectId: 'p2' }));
      expect(await nativePrepare(ids, deps)).toEqual({ ok: false, reason: 'execution_not_found' });
      await untouched(deps);
    });

    it('a platform execution', async () => {
      const platform = nativeMeta();
      delete platform.engine;
      const deps = depsFor(platform);
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_execution_required',
      });
      await untouched(deps);
    });

    // Cancel takes the run id off the row before it stops the session. A
    // prepare that was dispatched in that moment arrives afterwards.
    it.each([
      ['a row without a run, as Cancel leaves it', null],
      ['a row that never had one', undefined],
      ['a row of another run', 'run-8'],
    ])('a run that is no longer the one on the row: %s', async (_name, orchestratorRunId) => {
      const storageAvailable = vi.fn(async () => true);
      const deps = depsFor(nativeMeta({ orchestratorRunId }), { storageAvailable });
      expect(await nativePrepare({ ...ids, orchestratorRunId: 'run-7' }, deps)).toEqual({
        ok: false,
        reason: 'retired',
      });
      expect(storageAvailable).not.toHaveBeenCalled();
      await untouched(deps);
    });

    it('a native execution without a repository', async () => {
      const deps = depsFor(nativeMeta({ repos: [] }));
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_repository_required',
      });
      await untouched(deps);
    });

    it('a runtime without the storage', async () => {
      const deps = depsFor(nativeMeta(), { storageAvailable: async () => false });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_storage_unavailable',
      });
      await untouched(deps);
    });

    it('a directory at the root that is not the storage', async () => {
      // No stand-in for the check here: a temporary directory is not NFS.
      const { storageAvailable: _, ...deps } = depsFor(nativeMeta());
      expect(await nativePrepare(ids, deps)).toMatchObject({
        reason: 'native_storage_unavailable',
      });
      await untouched(deps);
    });
  });

  describe('the first run', () => {
    it('checks out inside the scope of the intent, from what the execution row says', async () => {
      mounted();
      const meta = nativeMeta({ orchestratorRunId: 'run-1' });
      const seen = [];
      const deps = depsFor(meta);
      const { enterScope: _, ...withRealScope } = deps;
      // Git of the checkout, as the engine's runner would start it.
      const spawned = [];
      const spawnFn = (...launch) => {
        spawned.push(launch);
        const child = new EventEmitter();
        setImmediate(() => child.emit('close', 0));
        return child;
      };
      withRealScope.checkoutRepos = vi.fn(async (args) => {
        seen.push(currentWorkspaceScope());
        await runGitCommand('git', ['checkout', '-b', args.branch], {
          cwd: args.workspaceDir,
          spawnFn,
        });
        return fakeCheckoutRepos()(args);
      });
      // A payload cannot choose a repository, a branch or a directory. The run
      // it names is the one on the row.
      const result = await nativePrepare(
        {
          ...ids,
          repos: ['evil/repo'],
          branch: 'main',
          baseBranches: { 'acme/api': 'other' },
          workspaceDir: '/mnt/workspace',
          root: '/tmp',
          orchestratorRunId: 'run-1',
        },
        withRealScope,
      );
      expect(result).toEqual({
        ok: true,
        intentId: 'i1',
        executionId: 'i1',
        repos: [
          { repo: 'acme/api', startCommit: COMMIT_A },
          { repo: 'acme/web', startCommit: COMMIT_B },
        ],
        reused: false,

        methodology: METHODOLOGY,
        gateAttachments: true,
      });
      expect(seen).toEqual([{ root, workspace }]);
      expect(currentWorkspaceScope()).toBeNull();
      // No process of the intent has run in a workspace without a record, so
      // Git of the fresh checkout runs behind the cover and not in the sandbox.
      const [[command, gitArgs, options]] = spawned;
      expect(command).toBe('/usr/bin/bwrap');
      expect(gitArgs).toEqual(expect.arrayContaining(['--bind', workspace, workspace]));
      expect(gitArgs.slice(-3)).toEqual(['checkout', '-b', 'aidlc/add-search']);
      expect(options.stdio).not.toContain('ipc');
      const [args] = withRealScope.checkoutRepos.mock.calls[0];
      expect(args).toMatchObject({
        repos: ['acme/api', 'acme/web'],
        branch: 'aidlc/add-search',
        baseBranch: null,
        baseBranches: { 'acme/api': 'develop' },
        gitProvider: 'github',
        repoProviders: { 'acme/web': 'gitlab' },
        projectId: 'p1',
        executionId: 'i1',
        workspaceDir: workspace,
        nested: true,
      });
      // No entry in the user's Git configuration.
      await expect(args.trustDirectory({ targetDir: workspace })).resolves.toBe(true);
      expect(withRealScope.store.getExecution).toHaveBeenCalledWith('i1', {
        consistentRead: true,
      });
    });

    it('prepares for the run that the row names', async () => {
      mounted();
      const deps = depsFor(nativeMeta({ orchestratorRunId: 'run-7' }));
      expect(await nativePrepare({ ...ids, orchestratorRunId: 'run-7' }, deps)).toMatchObject({
        ok: true,
        reused: false,
      });
      expect(deps.checkoutRepos).toHaveBeenCalledTimes(1);
    });

    // The engine's own checkout inside the real scope, with the processes it
    // would start recorded: the clone holds the credential, every other
    // command reads the fresh checkout, and the rule of the Git runner lets
    // all of them start, behind the cover and outside the sandbox.
    it('starts every Git command of the checkout behind the cover of the intent', async () => {
      mounted();
      remote.url = 'https://git.example.invalid';
      remote.token = 'fixture-credential';
      const launches = [];
      const spawnFn = (command, args, options) => {
        // What Git was asked, without the cover and the hook override.
        const git = args.slice(args.indexOf('--') + 2);
        while (git[0] === '-c') git.splice(0, 2);
        launches.push({ command, args, options, git });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(async () => {
          // A clone leaves a checkout; the branch does not exist until made.
          if (git[0] === 'clone') await mkdir(path.join(git.at(-1), '.git'), { recursive: true });
          const [subcommand, ...rest] = git;
          if (subcommand === 'symbolic-ref')
            child.stdout.emit('data', 'refs/heads/aidlc/add-search\n');
          if (subcommand === 'for-each-ref') child.stdout.emit('data', `${COMMIT_A}\n`);
          child.emit('close', subcommand === 'checkout' && rest.at(-1) === '--' ? 1 : 0);
        });
        return child;
      };
      const git = (command, args, options) => runGitCommand(command, args, { ...options, spawnFn });
      const { enterScope: _, ...deps } = depsFor(nativeMeta({ repos: ['acme/api'] }), {
        checkoutRepos,
        git,
      });
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: true,
        repos: [{ repo: 'acme/api', startCommit: COMMIT_A }],
      });
      const checkout = path.join(workspace, 'acme', 'api');
      expect(launches.map(({ git: command }) => command)).toEqual([
        ['clone', 'https://git.example.invalid/acme/api.git', checkout],
        ['remote', 'set-url', 'origin', 'https://git.example.invalid/acme/api.git'],
        ['checkout', '--end-of-options', 'aidlc/add-search', '--'],
        ['checkout', '-b', 'aidlc/add-search', 'origin/develop'],
        ['symbolic-ref', '--quiet', 'HEAD'],
        ['for-each-ref', '--format=%(objectname)', 'refs/heads/aidlc/add-search'],
        ['config', '--local', 'checkout.workers', '8'],
      ]);
      for (const { command, args, options } of launches) {
        expect(command).toBe('/usr/bin/bwrap');
        expect(args).toEqual(expect.arrayContaining(['--bind', workspace, workspace]));
        // Not the sandbox, and not the configuration of the session's user.
        expect(options.stdio).not.toContain('ipc');
        expect(options.env.GIT_CONFIG_GLOBAL).toBe(devNull);
      }
      // Only the clone holds the credential, and it runs in no checkout.
      expect(launches.map(({ options }) => options.env.AIDLC_GIT_PASSWORD)).toEqual([
        'fixture-credential',
        ...Array(6).fill(undefined),
      ]);
      expect(launches[0].options.cwd).toBeUndefined();
      expect(launches.slice(1).every(({ options }) => options.cwd === checkout)).toBe(true);
      // What writes a work tree is told to write it with several workers.
      const writers = launches.filter(({ git: [subcommand] }) =>
        ['clone', 'checkout'].includes(subcommand),
      );
      expect(writers).toHaveLength(3);
      for (const { args } of writers) expect(args).toContain('checkout.workers=8');
      // And the checkout keeps the setting, for Git that runs there later.
      expect(launches.at(-1).git[0]).toBe('config');
    });

    it('records the commit each repository starts on, once', async () => {
      const meta = nativeMeta();
      const deps = depsFor(meta, { enterScope: (_ids, operation) => operation() });
      await nativePrepare(ids, deps);
      // With the launch in which the row was read.
      expect(deps.store.recordNativeWorkspace.mock.calls).toEqual([
        [
          {
            executionId: 'i1',
            repos: [
              { repo: 'acme/api', startCommit: COMMIT_A },
              { repo: 'acme/web', startCommit: COMMIT_B },
            ],
            ifDurableExecutionName: LAUNCH,
          },
        ],
      ]);
      expect(
        deps.git.mock.calls.map(([command, args, options]) => [command, args, options]),
      ).toEqual(
        ['acme/api', 'acme/web'].flatMap((repo) =>
          [
            ['symbolic-ref', '--quiet', 'HEAD'],
            ['for-each-ref', '--format=%(objectname)', 'refs/heads/aidlc/add-search'],
            ['config', '--local', 'checkout.workers', '8'],
          ].map((args) => ['git', args, { cwd: path.join(workspace, repo), captureOutput: true }]),
        ),
      );
    });

    it('records no commit for a repository that has none', async () => {
      const meta = nativeMeta({ repos: ['acme/empty'], baseBranches: null });
      const deps = depsFor(meta, {
        enterScope: (_ids, operation) => operation(),
        git: fakeGit({}),
      });
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: true,
        repos: [{ repo: 'acme/empty', startCommit: null }],
      });
    });

    it('puts one repository below the workspace as well', async () => {
      const meta = nativeMeta({ repos: ['acme/api'] });
      const deps = depsFor(meta, { enterScope: (_ids, operation) => operation() });
      await nativePrepare(ids, deps);
      expect(deps.checkoutRepos.mock.calls[0][0]).toMatchObject({
        repos: ['acme/api'],
        workspaceDir: workspace,
        nested: true,
      });
      expect((await lstat(path.join(workspace, 'acme', 'api', '.git'))).isDirectory()).toBe(true);
    });

    it('removes what a run that did not finish left, and clones again', async () => {
      const meta = nativeMeta();
      await mkdir(path.join(workspace, 'acme', 'api', '.git'), { recursive: true });
      await writeFile(path.join(workspace, 'acme', 'api', 'half-written.txt'), 'partial');
      const deps = depsFor(meta, { enterScope: (_ids, operation) => operation() });
      expect(await nativePrepare(ids, deps)).toMatchObject({ ok: true, reused: false });
      expect(deps.checkoutRepos).toHaveBeenCalledOnce();
      expect(existsSync(path.join(workspace, 'acme', 'api', 'half-written.txt'))).toBe(false);
    });

    it.each([
      [
        'a repository that cannot be cloned',
        { 'acme/web': { cloned: false, branchOk: false, error: 'clone_failed' } },
        {
          reason: 'checkout_failed',
          detail:
            'clone failed for acme/web: the repository is unreachable or the space has no working connection to it',
        },
      ],
      // What Git said last names the cause; the page gets that and no guess.
      [
        'a clone that Git ended',
        {
          'acme/web': {
            cloned: false,
            branchOk: false,
            error: 'clone_failed',
            detail: 'fatal: early EOF\nfatal: fetch-pack: invalid index-pack output',
          },
        },
        {
          reason: 'checkout_failed',
          detail:
            'clone failed for acme/web:\nfatal: early EOF\nfatal: fetch-pack: invalid index-pack output',
        },
      ],
      [
        'a clone that Git ended beside one that never ran',
        {
          'acme/api': { cloned: false, branchOk: false, error: 'credential_unavailable' },
          'acme/web': {
            cloned: false,
            branchOk: false,
            error: 'clone_failed',
            detail: "fatal: repository 'https://github.com/acme/web/' not found",
          },
        },
        {
          reason: 'checkout_failed',
          detail:
            "clone failed for acme/web:\nfatal: repository 'https://github.com/acme/web/' not found\nclone failed for acme/api: the repository is unreachable or the space has no working connection to it",
        },
      ],
      [
        'a base branch that does not exist',
        { 'acme/api': { branchOk: false } },
        { reason: 'branch_setup_failed', detail: expect.stringContaining('acme/api') },
      ],
    ])('fails with a named reason and records nothing: %s', async (_name, rows, expected) => {
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        checkoutRepos: fakeCheckoutRepos(rows),
      });
      expect(await nativePrepare(ids, deps)).toMatchObject({ ok: false, ...expected });
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
    });

    it.each([
      ['two repositories in one directory', ['acme/api', 'acme/api/sub']],
      ['an id that is no repository path', ['../outside']],
    ])('fails before any directory of a checkout is made: %s', async (_name, repos) => {
      const deps = depsFor(nativeMeta({ repos }), { enterScope: (_ids, operation) => operation() });
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: false,
        reason: 'checkout_failed',
      });
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
      expect(await readdir(workspace)).toEqual([]);
    });

    it('fails when a checkout is not on the intent branch, whatever the checkout reported', async () => {
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        git: fakeGit(heads, { 'acme/web': 'refs/heads/main' }),
      });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'branch_setup_failed',
        detail: "the checkout of acme/web is not on the intent branch 'aidlc/add-search'",
      });
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
    });

    // Sandboxed, a Git that cannot be started reports 1, as a command would.
    it.each([
      ['Git was not started', { code: null }],
      ['Git, or the sandbox in its place, answers 1', { code: 1 }],
      ['Git prints something that is no commit', { code: 0, stdout: 'warning: odd\n' }],
    ])('fails when the start commit cannot be read: %s', async (_name, answer) => {
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        git: fakeGit({ 'acme/api': COMMIT_A, 'acme/web': answer }),
      });
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: false,
        reason: 'checkout_failed',
        detail: expect.stringContaining('acme/web'),
      });
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
    });

    // A recorded workspace is not touched again, so the setting of the
    // parallel checkout is in every checkout before the record is written.
    it('fails when the parallel checkout setting cannot be kept in a checkout', async () => {
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        git: fakeGit(heads, {}, { 'acme/web': { code: 1 } }),
      });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'checkout_failed',
        detail: 'could not write the Git configuration of acme/web',
      });
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
    });

    it('fails when the record cannot be written', async () => {
      const deps = depsFor(nativeMeta(), { enterScope: (_ids, operation) => operation() });
      deps.store.recordNativeWorkspace.mockRejectedValue(
        Object.assign(new Error('denied'), { code: 'ENGINE_DATA_ACCESS_DENIED' }),
      );
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_record_failed',
        detail: 'ENGINE_DATA_ACCESS_DENIED',
      });
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
    });

    // The intent was started again while this job cloned: the row names
    // another launch by now, and a start over has taken the records off it.
    // The run that follows sets the workspace up itself, so these checkouts
    // are not recorded, and nothing more is done for a run that is over.
    it('is refused for a row that was launched again since the job read it, and fails the run', async () => {
      const meta = nativeMeta();
      const row = structuredClone(meta);
      const clone = fakeCheckoutRepos();
      const deps = depsFor(meta, {
        store: storeOf(meta, row),
        enterScope: (_ids, operation) => operation(),
        checkoutRepos: vi.fn(async (...args) => {
          const cloned = await clone(...args);
          row.durableExecutionName = 'intent-i1-fedcba9876543210';
          return cloned;
        }),
      });

      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_record_failed',
        detail: 'ConditionalCheckFailedException',
      });

      expect(deps.store.recordNativeWorkspace).toHaveBeenCalledOnce();
      expect(deps.store.recordNativeWorkspace.mock.calls[0][0].ifDurableExecutionName).toBe(LAUNCH);
      expect(row).not.toHaveProperty('nativeWorkspace');
      expect(deps.materializeAttachments).not.toHaveBeenCalled();
      expect(deps.install).not.toHaveBeenCalled();
    });

    it('passes on why the scope could not be entered', async () => {
      // The storage is gone between the check and the checkout.
      vi.spyOn(mountTable, 'read').mockReturnValue('');
      const { enterScope: _, ...deps } = depsFor(nativeMeta());
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: false,
        reason: 'native_storage_unavailable',
      });
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
    });

    it('refuses a link in the place of the workspace', async () => {
      const elsewhere = await mkdtemp(path.join(tmpdir(), 'native-prepare-elsewhere-'));
      try {
        await mkdir(path.dirname(workspace), { recursive: true });
        await symlink(elsewhere, workspace);
        const deps = depsFor(nativeMeta());
        expect(await nativePrepare(ids, deps)).toMatchObject({
          ok: false,
          reason: 'native_workspace_invalid',
        });
        expect(deps.checkoutRepos).not.toHaveBeenCalled();
        expect(await readdir(elsewhere)).toEqual([]);
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
      }
    });
  });

  // No record of the checkouts on the row: the workspace is set up from
  // nothing. That is a first start, a run that did not finish, and an intent
  // that a member starts over, whose records Start took off the row. Turns
  // have run in the workspace of such an intent, and Git is about to run
  // there without the sandbox.
  describe('a run without a record on a workspace that an earlier run worked in', () => {
    const REPOS = [
      { repo: 'acme/api', startCommit: COMMIT_A },
      { repo: 'acme/web', startCommit: COMMIT_B },
    ];

    it('empties the workspace before the first Git command, and sets it up again', async () => {
      const neighbour = await workedIn();
      const references = path.join(workspace, '.aidlc', 'references');
      expect((await lstat(references)).mode & 0o777).toBe(0o555);
      const theirs = await holds(neighbour);
      const seen = {};
      const clone = fakeCheckoutRepos();
      const answer = fakeGit();
      const meta = nativeMeta({ attachments: NOTES, orchestratorRunId: 'run-2' });
      const deps = depsFor(meta, {
        enterScope: unscoped,
        checkoutRepos: vi.fn(async (args) => {
          seen.atTheClone ??= await holds(workspace);
          return clone(args);
        }),
        git: vi.fn(async (...args) => {
          seen.atGit ??= await holds(workspace);
          return answer(...args);
        }),
        materializeAttachments: vi.fn(placed),
      });

      const result = await nativePrepare({ ...ids, orchestratorRunId: 'run-2' }, deps);

      // Nothing that a process of the intent wrote is there when the clone
      // begins, and Git that reads a checkout finds the fresh ones alone.
      expect(seen).toEqual({ atTheClone: [], atGit: FRESH });
      expect(result).toEqual({
        ok: true,
        intentId: 'i1',
        executionId: 'i1',
        repos: REPOS,
        reused: false,
        methodology: METHODOLOGY,
        gateAttachments: true,
      });
      // The fresh checkouts are recorded, the files of the intent placed
      // again and the methodology installed again.
      expect(deps.store.recordNativeWorkspace.mock.calls).toEqual([
        [{ executionId: 'i1', repos: REPOS, ifDurableExecutionName: LAUNCH }],
      ]);
      expect(deps.materializeAttachments).toHaveBeenCalledExactlyOnceWith({
        workspaceDir: workspace,
        attachments: NOTES,
      });
      expect(deps.install).toHaveBeenCalledExactlyOnceWith({
        meta,
        projectId: 'p1',
        executionId: 'i1',
        workspace,
        project: path.join(workspace, 'acme', 'api'),
      });
      expect(await holds(workspace)).toEqual([
        '.aidlc',
        '.aidlc/references',
        ...REFERENCES,
        ...FRESH,
      ]);
      expect(await readFile(path.join(references, 'a1-notes.md'), 'utf8')).toBe('notes');
      // Where the link beside the repositories led, all is as it was.
      expect(await holds(neighbour)).toEqual(theirs);
      expect(await readFile(path.join(neighbour, 'acme', 'api', 'work.txt'), 'utf8')).toBe(
        'of another intent',
      );
    });

    // The runtime empties in its own process, which sees the whole storage,
    // and enters the scope of the intent for the clone only then. Git of the
    // clone runs behind the cover and not in the sandbox, which holds because
    // the workspace is empty by then.
    it('empties before it enters the scope of the intent, and clones behind the cover', async () => {
      mounted();
      await workedIn();
      const steps = [];
      const spawned = [];
      const spawnFn = (...launch) => {
        spawned.push(launch);
        const child = new EventEmitter();
        setImmediate(() => child.emit('close', 0));
        return child;
      };
      const emptyWorkspace = vi.fn(async () => {
        steps.push({
          step: 'empty',
          scope: currentWorkspaceScope(),
          holds: await holds(workspace),
        });
        return emptyNativeWorkspace({ projectId: 'p1', intentId: 'i1', root });
      });
      const { enterScope: _, ...deps } = depsFor(nativeMeta(), {
        emptyWorkspace,
        checkoutRepos: vi.fn(async (args) => {
          steps.push({
            step: 'clone',
            scope: currentWorkspaceScope(),
            holds: await holds(workspace),
          });
          await runGitCommand('git', ['checkout', '-b', args.branch], {
            cwd: args.workspaceDir,
            spawnFn,
          });
          return fakeCheckoutRepos()(args);
        }),
      });

      expect(await nativePrepare(ids, deps)).toMatchObject({ ok: true, reused: false });

      expect(steps).toEqual([
        { step: 'empty', scope: null, holds: expect.arrayContaining(['beside.txt', 'neighbour']) },
        { step: 'clone', scope: { root, workspace }, holds: [] },
      ]);
      expect(emptyWorkspace).toHaveBeenCalledOnce();
      const [[command, gitArgs, options]] = spawned;
      expect(command).toBe('/usr/bin/bwrap');
      expect(gitArgs).toEqual(expect.arrayContaining(['--bind', workspace, workspace]));
      expect(options.stdio).not.toContain('ipc');
    });

    it('empties on a first start as well, where there is nothing to remove', async () => {
      const emptyWorkspace = emptying();
      const deps = depsFor(nativeMeta(), { enterScope: unscoped, emptyWorkspace });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: true,
        intentId: 'i1',
        executionId: 'i1',
        repos: REPOS,
        reused: false,
        methodology: METHODOLOGY,
        gateAttachments: true,
      });
      expect(emptyWorkspace).toHaveBeenCalledOnce();
      await expect(emptyWorkspace.mock.results[0].value).resolves.toEqual({ removed: 0 });
      expect(emptyWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
        deps.checkoutRepos.mock.invocationCallOrder[0],
      );
      expect(await holds(workspace)).toEqual(FRESH);
    });

    // Nothing stands in for the emptying here, nor for the file system.
    it.skipIf(pathsTooShort)(
      'empties a tree that lies deeper than a path can be long, and goes on to clone',
      async () => {
        const neighbour = await workedIn();
        const theirs = await holds(neighbour);
        nestedTooDeep({ out: neighbour });
        await expect(
          lstat(path.join(workspace, ...Array.from({ length: 35 }, () => DEEP))),
        ).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
        const seen = [];
        const clone = fakeCheckoutRepos();
        const deps = depsFor(nativeMeta({ attachments: NOTES }), {
          enterScope: unscoped,
          checkoutRepos: vi.fn(async (args) => {
            seen.push(await holds(workspace));
            return clone(args);
          }),
          materializeAttachments: vi.fn(placed),
        });

        expect(await nativePrepare(ids, deps)).toEqual({
          ok: true,
          intentId: 'i1',
          executionId: 'i1',
          repos: REPOS,
          reused: false,
          methodology: METHODOLOGY,
          gateAttachments: true,
        });

        // Nothing of the tree is there when the clone begins, under a name of
        // the runtime either, and the workspace holds what prepare made.
        expect(seen).toEqual([[]]);
        expect(await holds(workspace)).toEqual(WITH_REFERENCES);
        // The link at the bottom led to the workspace of another intent.
        expect(await holds(neighbour)).toEqual(theirs);
        expect(await readFile(path.join(neighbour, 'acme', 'api', 'work.txt'), 'utf8')).toBe(
          'of another intent',
        );
      },
    );

    // The runtime sees the whole storage. A link that a turn left in the
    // place of the files of the intent is removed as a link with the rest,
    // and the files are placed in a directory of the workspace. What the link
    // led to is not written and not removed.
    it.each([
      ['.aidlc', (other) => symlink(other, path.join(workspace, '.aidlc'))],
      [
        '.aidlc/references',
        async (other) => {
          await mkdir(path.join(workspace, '.aidlc'));
          await symlink(
            path.join(other, 'references'),
            path.join(workspace, '.aidlc', 'references'),
          );
        },
      ],
      [
        '.aidlc as a file',
        async () => {
          await writeFile(path.join(workspace, '.aidlc'), '');
        },
      ],
    ])(
      'removes a link in the place of %s and places the files in the workspace',
      async (_name, plant) => {
        const other = path.join(root, 'spaces', 'p2', 'intents', 'i9', '.aidlc');
        await mkdir(path.join(other, 'references'), { recursive: true });
        await writeFile(path.join(other, 'references', 'theirs.txt'), 'theirs');
        await mkdir(workspace, { recursive: true });
        await plant(other);
        const prepared = depsFor(nativeMeta({ attachments: NOTES }), {
          enterScope: unscoped,
          materializeAttachments: vi.fn(placed),
        });
        expect(await nativePrepare(ids, prepared)).toMatchObject({ ok: true, reused: false });
        expect(await holds(workspace)).toEqual([
          '.aidlc',
          '.aidlc/references',
          ...REFERENCES,
          ...FRESH,
        ]);
        expect((await lstat(path.join(workspace, '.aidlc'))).isDirectory()).toBe(true);
        expect((await lstat(path.join(workspace, '.aidlc', 'references'))).isDirectory()).toBe(
          true,
        );
        expect(await holds(path.dirname(other))).toEqual([
          '.aidlc',
          '.aidlc/references',
          '.aidlc/references/theirs.txt',
        ]);
        expect(await readFile(path.join(other, 'references', 'theirs.txt'), 'utf8')).toBe('theirs');
      },
    );

    describe('that cannot be emptied', () => {
      const nothingDone = (deps) => {
        expect(deps.checkoutRepos).not.toHaveBeenCalled();
        expect(deps.git).not.toHaveBeenCalled();
        expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
        expect(deps.materializeAttachments).not.toHaveBeenCalled();
        expect(deps.install).not.toHaveBeenCalled();
      };

      it.each([
        [
          'an entry that the file system does not remove',
          Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY' }),
          { reason: 'native_workspace_not_emptied', detail: 'EBUSY' },
        ],
        [
          'a failure that has no code',
          new Error('the storage went away'),
          { reason: 'native_workspace_not_emptied', detail: 'the storage went away' },
        ],
        [
          'a workspace that is no real directory any more',
          Object.assign(new Error('The native workspace is not a directory'), {
            code: 'native_workspace_invalid',
          }),
          // The words of the refusal, as where the workspace is made.
          { reason: 'native_workspace_invalid', detail: 'The native workspace is not a directory' },
        ],
      ])(
        'answers a named reason for %s, and clones, records and installs nothing',
        async (_name, error, expected) => {
          await workedIn();
          const before = await holds(workspace);
          const enterScope = vi.fn(unscoped);
          const deps = depsFor(nativeMeta({ attachments: NOTES }), {
            enterScope,
            emptyWorkspace: vi.fn(async () => {
              throw error;
            }),
          });
          expect(await nativePrepare(ids, deps)).toEqual({ ok: false, ...expected });
          nothingDone(deps);
          // The scope of the intent is not entered for a clone that does not run.
          expect(enterScope).not.toHaveBeenCalled();
          expect(await holds(workspace)).toEqual(before);
        },
      );

      // The emptying of the runtime itself, on a storage that does not let one
      // file go. Prepare answers the code of the storage and sets nothing up.
      // Once the storage lets go, the next run removes what the first left,
      // and clones into a workspace that is empty. The file lies in a
      // directory of its own: what else a directory holds whose file is not
      // let go stays with it, as far as the storage listed it behind the file.
      const notLetGo = async (plant, left) => {
        const neighbour = await workedIn();
        await plant(neighbour);
        const seen = [];
        const clone = fakeCheckoutRepos();
        const enterScope = vi.fn(unscoped);
        const deps = depsFor(nativeMeta({ attachments: NOTES }), {
          enterScope,
          checkoutRepos: vi.fn(async (args) => {
            seen.push(await holds(workspace));
            return clone(args);
          }),
          materializeAttachments: vi.fn(placed),
        });
        storage.refuses = (entry) =>
          path.basename(entry.toString()) === 'held.txt'
            ? Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY' })
            : null;

        expect(await nativePrepare(ids, deps)).toEqual({
          ok: false,
          reason: 'native_workspace_not_emptied',
          detail: 'EBUSY',
        });
        nothingDone(deps);
        expect(enterScope).not.toHaveBeenCalled();
        await left();

        storage.refuses = null;
        expect(await nativePrepare(ids, deps)).toMatchObject({ ok: true, reused: false });
        expect(seen).toEqual([[]]);
        expect(await holds(workspace)).toEqual(WITH_REFERENCES);
        expect(await readFile(path.join(neighbour, 'acme', 'api', 'work.txt'), 'utf8')).toBe(
          'of another intent',
        );
      };

      it('answers native_workspace_not_emptied for a file that the storage does not let go, and the next run empties the rest and clones', () =>
        notLetGo(
          async () => {
            await mkdir(path.join(workspace, 'acme', 'api', 'build'));
            await writeFile(path.join(workspace, 'acme', 'api', 'build', 'held.txt'), 'held');
          },
          // The file in its place, and nothing else.
          async () =>
            expect(await holds(workspace)).toEqual([
              'acme',
              'acme/api',
              'acme/api/build',
              'acme/api/build/held.txt',
            ]),
        ));

      it.skipIf(pathsTooShort)(
        'answers native_workspace_not_emptied for such a file at the bottom of a tree that lies deeper than a path can be long, and the next run removes the directories that were moved as well',
        () =>
          notLetGo(
            (neighbour) => nestedTooDeep({ out: neighbour, file: 'held.txt' }),
            // The directories that the runtime moved to the top are still
            // there, beside the top of the tree, and nothing else.
            async () => {
              const top = (await readdir(workspace)).toSorted();
              expect(top.at(-1)).toBe(DEEP);
              expect(top.length).toBeGreaterThanOrEqual(4);
              for (const moved of top.slice(0, -1))
                expect(moved).toMatch(/^\.emptying-[0-9a-f-]{36}$/);
            },
          ),
      );
    });
  });

  // Each of these is asked before the workspace is touched: the workspace of
  // an earlier run stays as it is, with what was not delivered.
  describe('what it refuses before it empties a workspace', () => {
    const run7 = { ...ids, orchestratorRunId: 'run-7' };
    it.each([
      // Cancel takes the run id off the row, and a start over puts a new one.
      [
        'a run that is no longer the one on the row',
        'retired',
        () => ({ meta: nativeMeta({ orchestratorRunId: 'run-8' }), payload: run7 }),
      ],
      [
        'a row without a run, as Cancel leaves it',
        'retired',
        () => ({ meta: nativeMeta({ orchestratorRunId: null }), payload: run7 }),
      ],
      [
        'a platform execution',
        'native_execution_required',
        () => {
          const meta = nativeMeta();
          delete meta.engine;
          return { meta };
        },
      ],
      [
        'a row of another space',
        'execution_not_found',
        () => ({ meta: nativeMeta({ projectId: 'p2' }) }),
      ],
      [
        'a row of another intent',
        'execution_not_found',
        () => ({ meta: nativeMeta({ intentId: 'i2' }) }),
      ],
      [
        'a row it may not read',
        'execution_unavailable',
        () => ({
          meta: nativeMeta(),
          over: {
            store: {
              getExecution: vi.fn(async () => {
                throw Object.assign(new Error('No engine data grant for this invocation'), {
                  code: 'ENGINE_DATA_GRANT_MISSING',
                });
              }),
              recordNativeWorkspace: vi.fn(),
            },
          },
        }),
      ],
      [
        'an execution without a repository',
        'native_repository_required',
        () => ({ meta: nativeMeta({ repos: [] }) }),
      ],
      [
        'an execution without a branch',
        'branch_setup_failed',
        () => ({ meta: nativeMeta({ branch: null }) }),
      ],
      [
        'a runtime without the storage',
        'native_storage_unavailable',
        () => ({ meta: nativeMeta(), over: { storageAvailable: async () => false } }),
      ],
      [
        'two repositories in one directory',
        'checkout_failed',
        () => ({ meta: nativeMeta({ repos: ['acme/api', 'acme/api/sub'] }) }),
      ],
    ])('%s: %s', async (_name, reason, build) => {
      const { meta, payload = ids, over = {} } = build();
      await workedIn();
      const before = await holds(workspace);
      const emptyWorkspace = emptying();
      const deps = depsFor(meta, { enterScope: unscoped, emptyWorkspace, ...over });
      expect(await nativePrepare(payload, deps)).toMatchObject({ ok: false, reason });
      expect(emptyWorkspace).not.toHaveBeenCalled();
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
      expect(await holds(workspace)).toEqual(before);
    });
  });

  // The command has two names (shared/agent-command-registry.js). The loop
  // asks under the second one where runs have written in the workspace, so
  // that an image from before this one refuses. In this runtime the name says
  // nothing: what prepare does follows from the row.
  describe('dispatched under either name of the command', () => {
    it.each(['native-prepare-start', 'native-prepare-anew-start'])(
      '%s empties and clones for a row without a record, and keeps the workspace of a row with one',
      async (command) => {
        await workedIn();
        const atTheClone = [];
        const clone = fakeCheckoutRepos();
        const deps = depsFor(nativeMeta({ attachments: NOTES }), {
          enterScope: unscoped,
          checkoutRepos: vi.fn(async (args) => {
            atTheClone.push(await holds(workspace));
            return clone(args);
          }),
          materializeAttachments: vi.fn(placed),
        });
        const sent = [];
        const start = createNativePrepareStart({
          nativePrepare: (payload) => nativePrepare(payload, deps),
          sendCallbackSuccess: async (callbackId, result) => {
            sent.push({ callbackId, result });
            return { delivered: true };
          },
          sendCallbackHeartbeat: async () => ({ delivered: true }),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        // Through the dispatch of the server, to the answer of the job.
        const answered = async (callbackId) => {
          const { statusCode, body } = await dispatchInvocation({
            payload: { command, ...ids, callbackId, gatewayGrant: 'grant' },
            handlers: { nativePrepareStart: start },
          });
          expect([statusCode, body]).toMatchObject([200, { ok: true, accepted: true, command }]);
          await vi.waitFor(() => expect(sent.at(-1)?.callbackId).toBe(callbackId));
          return sent.at(-1).result;
        };
        const prepared = {
          ok: true,
          intentId: 'i1',
          executionId: 'i1',
          repos: [
            { repo: 'acme/api', startCommit: COMMIT_A },
            { repo: 'acme/web', startCommit: COMMIT_B },
          ],
          methodology: METHODOLOGY,
          gateAttachments: true,
        };

        expect(await answered('cb-1')).toEqual({ ...prepared, reused: false });
        expect(atTheClone).toEqual([[]]);
        expect(await holds(workspace)).toEqual(WITH_REFERENCES);

        // The row records the checkouts now, and a turn has worked in them.
        await writeFile(path.join(workspace, 'acme', 'api', 'work.txt'), 'of a turn');
        expect(await answered('cb-2')).toEqual({ ...prepared, reused: true });
        expect(deps.checkoutRepos).toHaveBeenCalledOnce();
        expect(await readFile(path.join(workspace, 'acme', 'api', 'work.txt'), 'utf8')).toBe(
          'of a turn',
        );
      },
    );
  });

  describe('a run on a workspace that is recorded', () => {
    const recorded = () =>
      nativeMeta({
        nativeWorkspace: {
          repos: [
            { repo: 'acme/api', startCommit: COMMIT_A },
            { repo: 'acme/web', startCommit: COMMIT_B },
          ],
          preparedAt: '2026-12-01T10:00:00.000Z',
        },
      });
    const checkouts = async () => {
      for (const repo of ['acme/api', 'acme/web']) {
        await mkdir(path.join(workspace, repo, '.git'), { recursive: true });
        await writeFile(path.join(workspace, repo, 'local-work.txt'), 'not committed');
      }
    };

    it('touches nothing, runs no Git command and keeps the record', async () => {
      mounted();
      await checkouts();
      const meta = recorded();
      const { enterScope: _, ...deps } = depsFor(meta);
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: true,
        intentId: 'i1',
        executionId: 'i1',
        repos: meta.nativeWorkspace.repos,
        reused: true,

        methodology: METHODOLOGY,
        gateAttachments: true,
      });
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
      expect(deps.git).not.toHaveBeenCalled();
      expect(deps.store.recordNativeWorkspace).not.toHaveBeenCalled();
      expect(remote.calls).toEqual([]);
      for (const repo of ['acme/api', 'acme/web']) {
        expect(await readFile(path.join(workspace, repo, 'local-work.txt'), 'utf8')).toBe(
          'not committed',
        );
      }
    });

    it.each([
      ['is gone', (checkout) => rm(checkout, { recursive: true })],
      [
        'has lost its Git directory',
        (checkout) => rm(path.join(checkout, '.git'), { recursive: true }),
      ],
      [
        'is a link now',
        async (checkout) => {
          await rm(checkout, { recursive: true });
          await symlink(path.join(workspace, 'acme', 'api'), checkout);
        },
      ],
    ])('reports a checkout that %s and clones nothing again', async (_name, damage) => {
      await checkouts();
      await damage(path.join(workspace, 'acme', 'web'));
      const emptyWorkspace = emptying();
      const deps = depsFor(recorded(), { enterScope: unscoped, emptyWorkspace });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_checkout_missing',
        detail: 'the workspace has no checkout of acme/web',
      });
      // Nor is the workspace emptied for it: a member starts the intent over.
      expect(emptyWorkspace).not.toHaveBeenCalled();
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
      expect(deps.git).not.toHaveBeenCalled();
      expect(await readFile(path.join(workspace, 'acme', 'api', 'local-work.txt'), 'utf8')).toBe(
        'not committed',
      );
    });

    // The record says that the workspace is the intent's: what its turns
    // wrote, in the checkouts and beside them, is what the next turn needs.
    it('empties nothing: the work of the turns and their conversations stay', async () => {
      const neighbour = await workedIn();
      const before = await holds(workspace);
      const emptyWorkspace = emptying();
      const deps = depsFor(
        { ...recorded(), attachments: NOTES },
        {
          enterScope: unscoped,
          emptyWorkspace,
          materializeAttachments: vi.fn(placed),
        },
      );
      expect(await nativePrepare(ids, deps)).toMatchObject({ ok: true, reused: true });
      expect(emptyWorkspace).not.toHaveBeenCalled();
      expect(deps.checkoutRepos).not.toHaveBeenCalled();
      expect(await holds(workspace)).toEqual(before);
      expect(await readFile(path.join(workspace, 'acme', 'api', 'not-delivered.txt'), 'utf8')).toBe(
        'work of a turn',
      );
      expect(
        await readFile(
          path.join(workspace, '.aidlc', 'claude', 'projects', 'session.jsonl'),
          'utf8',
        ),
      ).toBe('{}\n');
      expect(await readFile(path.join(workspace, 'beside.txt'), 'utf8')).toBe('left by a process');
      expect(await readlink(path.join(workspace, 'neighbour'))).toBe(neighbour);
    });

    // The runtime sees the whole storage. On a workspace that is recorded
    // nothing is removed, so a link that a turn left in the place of the
    // files of the intent is still there, and must not lead the writes of
    // the runtime into another workspace.
    it.each([
      ['.aidlc', (other) => symlink(other, path.join(workspace, '.aidlc'))],
      [
        '.aidlc/references',
        async (other) => {
          await mkdir(path.join(workspace, '.aidlc'));
          await symlink(
            path.join(other, 'references'),
            path.join(workspace, '.aidlc', 'references'),
          );
        },
      ],
      [
        '.aidlc as a file',
        async () => {
          await writeFile(path.join(workspace, '.aidlc'), '');
        },
      ],
    ])(
      'refuses to write through a link in the place of %s, and leaves it there',
      async (_name, plant) => {
        const other = path.join(root, 'spaces', 'p2', 'intents', 'i9', '.aidlc');
        await mkdir(path.join(other, 'references'), { recursive: true });
        await writeFile(path.join(other, 'references', 'theirs.txt'), 'theirs');
        await checkouts();
        await plant(other);
        const before = await holds(workspace);
        const prepared = depsFor({ ...recorded(), attachments: NOTES }, { enterScope: unscoped });
        expect(await nativePrepare(ids, prepared)).toMatchObject({
          ok: false,
          reason: 'native_workspace_invalid',
        });
        expect(prepared.materializeAttachments).not.toHaveBeenCalled();
        expect(prepared.install).not.toHaveBeenCalled();
        expect(await readdir(path.join(other, 'references'))).toEqual(['theirs.txt']);
        expect(await holds(workspace)).toEqual(before);
      },
    );
  });

  describe('attachments', () => {
    const attachments = [
      { attachmentId: 'a1', filename: 'notes.md', s3Key: 'k1', s3VersionId: 'v1' },
    ];
    const deps = (over) =>
      depsFor(nativeMeta({ attachments }), {
        enterScope: (_ids, operation) => operation(),
        ...over,
      });

    it('are those of the execution row, placed in the workspace after the checkout', async () => {
      const order = [];
      const prepared = deps({
        checkoutRepos: vi.fn(async (args) => {
          order.push('checkout');
          return fakeCheckoutRepos()(args);
        }),
        materializeAttachments: vi.fn(async () => order.push('attachments')),
      });
      const result = await nativePrepare(
        { ...ids, attachments: [{ attachmentId: 'other', s3Key: 'elsewhere' }] },
        prepared,
      );
      expect(result.ok).toBe(true);
      expect(order).toEqual(['checkout', 'attachments']);
      expect(prepared.materializeAttachments).toHaveBeenCalledExactlyOnceWith({
        workspaceDir: workspace,
        attachments,
      });
    });

    // On a workspace that is recorded, where nothing is removed: a link in
    // the place of the files is of no account to an intent that has none.
    it('are not looked at when the intent has none', async () => {
      const elsewhere = path.join(root, 'elsewhere');
      await mkdir(elsewhere);
      await writeFile(path.join(elsewhere, 'theirs.txt'), 'theirs');
      for (const repo of ['acme/api', 'acme/web']) {
        await mkdir(path.join(workspace, repo, '.git'), { recursive: true });
      }
      await symlink(elsewhere, path.join(workspace, '.aidlc'));
      const prepared = depsFor(
        nativeMeta({
          nativeWorkspace: {
            repos: [
              { repo: 'acme/api', startCommit: COMMIT_A },
              { repo: 'acme/web', startCommit: COMMIT_B },
            ],
          },
        }),
        { enterScope: unscoped },
      );
      expect(await nativePrepare(ids, prepared)).toMatchObject({ ok: true, reused: true });
      expect(prepared.materializeAttachments).not.toHaveBeenCalled();
      expect(await readlink(path.join(workspace, '.aidlc'))).toBe(elsewhere);
      expect(await readdir(elsewhere)).toEqual(['theirs.txt']);
    });

    // The files of an answer (native-references.js). A member attaches them
    // while the intent runs, so a first run has none. A run on a recorded
    // workspace is a resume, in a session that may be a new one.
    describe('with the files of answers on the row', () => {
      const answered = [
        {
          attachmentId: 'b1',
          filename: 'schema.md',
          s3Key: 'k2',
          s3VersionId: 'v2',
          humanTaskId: 'gate-1',
          questionIndex: 0,
        },
        {
          attachmentId: 'b2',
          filename: 'sketch.png',
          s3Key: 'k3',
          s3VersionId: 'v3',
          humanTaskId: 'gate-2',
          questionIndex: null,
        },
      ];
      // Uploaded for a question that is still open, and not sent.
      const notSent = {
        pendingGateAttachments: [
          {
            attachmentId: 'c1',
            filename: 'draft.md',
            s3Key: 'k4',
            s3VersionId: 'v4',
            humanTaskId: 'gate-3',
            questionIndex: 0,
          },
        ],
        pendingAttachmentUploads: [
          { attachmentId: 'd1', filename: 'upload.md', s3Key: 'staging/d1', humanTaskId: 'gate-3' },
        ],
      };
      const recordedWith = async (over) => {
        const repos = ['acme/api', 'acme/web'];
        for (const repo of repos) {
          await mkdir(path.join(workspace, repo, '.git'), { recursive: true });
        }
        return nativeMeta({
          nativeWorkspace: {
            repos: [
              { repo: 'acme/api', startCommit: COMMIT_A },
              { repo: 'acme/web', startCommit: COMMIT_B },
            ],
            preparedAt: '2026-12-01T10:00:00.000Z',
          },
          ...over,
        });
      };
      const resumed = async (over, depsOver = {}) =>
        depsFor(await recordedWith(over), {
          enterScope: (_ids, operation) => operation(),
          ...depsOver,
        });

      it('places them again on a resume, after the attachments of the intent, and none that was not sent', async () => {
        const prepared = await resumed({ attachments, answerAttachments: answered, ...notSent });
        expect(await nativePrepare(ids, prepared)).toMatchObject({ ok: true, reused: true });
        expect(prepared.checkoutRepos).not.toHaveBeenCalled();
        expect(prepared.materializeAttachments).toHaveBeenCalledExactlyOnceWith({
          workspaceDir: workspace,
          attachments: [...attachments, ...answered],
        });
      });

      it('places them for an intent that has no attachment of its own', async () => {
        const prepared = await resumed({ attachments: [], answerAttachments: answered });
        expect(await nativePrepare(ids, prepared)).toMatchObject({ ok: true, reused: true });
        expect(prepared.materializeAttachments).toHaveBeenCalledExactlyOnceWith({
          workspaceDir: workspace,
          attachments: answered,
        });
      });

      it('calls nothing for an intent that holds only what was uploaded and not sent', async () => {
        const prepared = await resumed({ attachments: [], answerAttachments: [], ...notSent });
        expect(await nativePrepare(ids, prepared)).toMatchObject({ ok: true, reused: true });
        expect(prepared.materializeAttachments).not.toHaveBeenCalled();
      });

      it('places them before the methodology is installed', async () => {
        const order = [];
        const prepared = await resumed(
          { attachments: [], answerAttachments: answered },
          {
            materializeAttachments: vi.fn(async () => order.push('files')),
            install: vi.fn(async () => {
              order.push('install');
              return { install: INSTALLED, reused: true };
            }),
          },
        );
        expect(await nativePrepare(ids, prepared)).toMatchObject({ ok: true });
        expect(order).toEqual(['files', 'install']);
      });

      it('refuses a link in their place, fetches nothing and installs nothing', async () => {
        const other = path.join(root, 'spaces', 'p2', 'intents', 'i9', '.aidlc');
        await mkdir(path.join(other, 'references'), { recursive: true });
        await writeFile(path.join(other, 'references', 'theirs.txt'), 'theirs');
        const prepared = await resumed({ attachments: [], answerAttachments: answered });
        await symlink(other, path.join(workspace, '.aidlc'));
        expect(await nativePrepare(ids, prepared)).toEqual({
          ok: false,
          reason: 'native_workspace_invalid',
          detail: 'The place of the attachments is not a directory',
        });
        expect(prepared.materializeAttachments).not.toHaveBeenCalled();
        expect(prepared.install).not.toHaveBeenCalled();
        expect(await readdir(path.join(other, 'references'))).toEqual(['theirs.txt']);
      });

      it('fails the run with a named reason when they cannot be fetched, and installs nothing', async () => {
        const prepared = await resumed(
          { attachments: [], answerAttachments: answered },
          {
            materializeAttachments: vi.fn(async () => {
              throw new Error('The specified version does not exist.');
            }),
          },
        );
        expect(await nativePrepare(ids, prepared)).toEqual({
          ok: false,
          reason: 'attachment_materialization_failed',
          detail: 'The specified version does not exist.',
        });
        expect(prepared.install).not.toHaveBeenCalled();
      });
    });

    // The loop offers files to a member only for a run whose runtime says
    // that it puts them into the workspace before the turn of their answer.
    it.each([
      ['a first run', () => nativeMeta(), false],
      ['a first run of an intent with attachments', () => nativeMeta({ attachments }), false],
      [
        'a run on a recorded workspace',
        () =>
          nativeMeta({
            nativeWorkspace: {
              repos: [
                { repo: 'acme/api', startCommit: COMMIT_A },
                { repo: 'acme/web', startCommit: COMMIT_B },
              ],
            },
          }),
        true,
      ],
    ])('says that this runtime takes files with an answer: %s', async (_name, meta, reused) => {
      for (const repo of reused ? ['acme/api', 'acme/web'] : []) {
        await mkdir(path.join(workspace, repo, '.git'), { recursive: true });
      }
      const prepared = depsFor(meta(), { enterScope: (_ids, operation) => operation() });
      const result = await nativePrepare(ids, prepared);
      expect(result).toMatchObject({ ok: true, reused });
      expect(result.gateAttachments).toBe(true);
    });

    it('does not say so for a run that failed', async () => {
      const prepared = deps({
        materializeAttachments: vi.fn(async () => {
          throw new Error('The specified version does not exist.');
        }),
      });
      expect(await nativePrepare(ids, prepared)).not.toHaveProperty('gateAttachments');
    });

    it('fail the run with a named reason when they cannot be placed', async () => {
      const prepared = deps({
        materializeAttachments: vi.fn(async () => {
          throw new Error('Attachment metadata is missing its immutable object version');
        }),
      });
      expect(await nativePrepare(ids, prepared)).toEqual({
        ok: false,
        reason: 'attachment_materialization_failed',
        detail: 'Attachment metadata is missing its immutable object version',
      });
      // The checkout is recorded: the next run places the attachments only.
      expect(prepared.store.recordNativeWorkspace).toHaveBeenCalledOnce();
      // A methodology is not installed into a workspace that is not ready.
      expect(prepared.install).not.toHaveBeenCalled();
    });
  });

  // The install itself is native-install.js. These are what prepare adds: when
  // it runs, where, and in which scope.
  describe('the methodology', () => {
    const attachments = [{ id: 'att-1', name: 'notes.md', s3Key: 'k', s3VersionId: 'v', size: 5 }];

    it('is installed last, in the scope of the intent, into the primary repository', async () => {
      const order = [];
      const meta = nativeMeta({ attachments });
      const deps = depsFor(meta, {
        enterScope: vi.fn(async (scope, operation) => {
          order.push(`scope ${scope.projectId}/${scope.intentId}`);
          const result = await operation();
          order.push('scope left');
          return result;
        }),
        materializeAttachments: vi.fn(async () => {
          order.push('attachments');
          return {};
        }),
        install: vi.fn(async () => {
          // The checkouts are recorded by now: no code of a methodology runs
          // in a workspace that still counts as untouched.
          order.push(`install, recorded: ${Boolean(meta.nativeWorkspace)}`);
          return { install: INSTALLED, reused: false };
        }),
      });

      expect(await nativePrepare(ids, deps)).toMatchObject({ ok: true, methodology: METHODOLOGY });
      expect(order).toEqual([
        'scope p1/i1',
        'scope left',
        'attachments',
        'scope p1/i1',
        'install, recorded: true',
        'scope left',
      ]);
      expect(deps.install).toHaveBeenCalledExactlyOnceWith({
        meta,
        projectId: 'p1',
        executionId: 'i1',
        workspace,
        project: path.join(workspace, 'acme', 'api'),
      });
    });

    it('fails for a primary repository that is not one of the intent, and installs nothing', async () => {
      const deps = depsFor(nativeMeta({ primaryRepo: 'acme/elsewhere' }), {
        enterScope: (_ids, operation) => operation(),
      });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_repository_required',
        detail: 'the primary repository of the intent is not one of its repositories',
      });
      expect(deps.install).not.toHaveBeenCalled();
    });

    // The install runs code from outside the platform, under the policy every
    // agent command of the execution runs under: the one the row captured.
    it('runs under the sandbox policy the execution captured, not one of the payload', async () => {
      const agentSandbox = {
        enabled: true,
        version: 7,
        settings: {
          ...DEFAULT_SANDBOX_CONFIG.settings,
          network: { ...DEFAULT_SANDBOX_CONFIG.settings.network, allowedDomains: ['example.com'] },
        },
      };
      let seen;
      const deps = depsFor(nativeMeta({ agentSandbox }), {
        enterScope: (_ids, operation) => operation(),
        install: vi.fn(async () => {
          seen = currentSandbox();
          return { install: INSTALLED, reused: false };
        }),
      });
      const payload = { ...ids, agentSandbox: { enabled: false }, sandbox: { enabled: false } };
      expect(await nativePrepare(payload, deps)).toMatchObject({ ok: true });
      expect(seen).toMatchObject({ enabled: true, version: 7 });
      expect(seen.settings.network.allowedDomains).toEqual(['example.com']);
      // Nothing of it is left once the command has answered.
      expect(currentSandbox().enabled).toBe(false);
    });

    it('runs under the default for a row that captured no policy', async () => {
      let seen;
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        install: vi.fn(async () => {
          seen = currentSandbox();
          return { install: INSTALLED, reused: false };
        }),
      });
      await nativePrepare(ids, deps);
      // Off here, where no scope is entered; inside a scope the launcher
      // switches it on with the starter settings.
      expect(seen).toMatchObject({ enabled: false });
    });

    it('fails for a captured policy that does not pass the rules, and installs nothing', async () => {
      const agentSandbox = { enabled: true, version: 3, settings: { filesystem: 'everything' } };
      const deps = depsFor(nativeMeta({ agentSandbox }), {
        enterScope: (_ids, operation) => operation(),
      });
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: false,
        reason: 'native_sandbox_invalid',
      });
      expect(deps.install).not.toHaveBeenCalled();
    });

    it.each([
      ['the repository the intent names as primary', { primaryRepo: 'acme/web' }, 'acme/web'],
      [
        'the only repository of an intent that names none',
        { repos: ['acme/web'], primaryRepo: undefined },
        'acme/web',
      ],
    ])('goes into %s', async (_name, over, repository) => {
      const deps = depsFor(nativeMeta({ baseBranches: null, ...over }), {
        enterScope: (_ids, operation) => operation(),
      });
      await nativePrepare(ids, deps);
      expect(deps.install.mock.calls[0][0].project).toBe(path.join(workspace, repository));
    });

    it('says when a recorded install was found and nothing was installed', async () => {
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        install: vi.fn(async () => ({ install: INSTALLED, reused: true })),
      });
      expect(await nativePrepare(ids, deps)).toMatchObject({
        ok: true,
        reused: false,
        methodology: { ...INSTALLED, reused: true },
      });
    });

    it('fails the run with the reason of the install, and keeps the checkouts and their record', async () => {
      const refusal = {
        ok: false,
        reason: 'native_methodology_source_unreachable',
        detail: 'acme/aidlc-fork: it did not answer',
      };
      const deps = depsFor(nativeMeta(), {
        enterScope: (_ids, operation) => operation(),
        install: vi.fn(async () => refusal),
      });
      expect(await nativePrepare(ids, deps)).toEqual(refusal);
      expect(deps.store.recordNativeWorkspace).toHaveBeenCalledOnce();
      expect(await readdir(path.join(workspace, 'acme'))).toEqual(['api', 'web']);
    });

    it('is made up for by the next run, on a workspace that is recorded', async () => {
      const meta = nativeMeta();
      const failing = depsFor(meta, {
        enterScope: (_ids, operation) => operation(),
        install: vi.fn(async () => ({ ok: false, reason: 'native_methodology_install_failed' })),
      });
      expect(await nativePrepare(ids, failing)).toMatchObject({ ok: false });

      // The same row, now with the record of the checkouts.
      const again = depsFor(meta, { enterScope: (_ids, operation) => operation() });
      again.store = failing.store;
      expect(await nativePrepare(ids, again)).toMatchObject({
        ok: true,
        reused: true,
        methodology: METHODOLOGY,
      });
      expect(again.checkoutRepos).not.toHaveBeenCalled();
      expect(again.install).toHaveBeenCalledOnce();
    });

    it.each([
      ['a checkout fails', { checkoutRepos: async () => [{ repo: 'acme/api', cloned: false }] }],
      [
        'the record of the checkouts cannot be written',
        {
          store: {
            getExecution: async () => nativeMeta(),
            recordNativeWorkspace: async () => {
              throw new Error('denied');
            },
          },
        },
      ],
    ])('is not installed when %s', async (_name, over) => {
      const deps = depsFor(nativeMeta(), { enterScope: (_ids, operation) => operation(), ...over });
      expect(await nativePrepare(ids, deps)).toMatchObject({ ok: false });
      expect(deps.install).not.toHaveBeenCalled();
    });

    it('passes on why the scope could not be entered for it', async () => {
      let entered = 0;
      const deps = depsFor(nativeMeta(), {
        enterScope: async (_ids, operation) => {
          entered += 1;
          if (entered === 1) return operation();
          throw Object.assign(new Error('The native workspace storage is not mounted'), {
            code: 'native_storage_unavailable',
          });
        },
      });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_storage_unavailable',
        detail: 'The native workspace storage is not mounted',
      });
      expect(deps.install).not.toHaveBeenCalled();
    });

    it('is the real install unless a test replaces it: a row without a setting is refused', async () => {
      const { install: _, ...deps } = depsFor(nativeMeta({ nativeMethodology: undefined }), {
        enterScope: (_ids, operation) => operation(),
      });
      expect(await nativePrepare(ids, deps)).toEqual({
        ok: false,
        reason: 'native_methodology_setting_invalid',
        detail: 'the intent has no methodology setting',
      });
    });
  });
});

describe.skipIf(!existsSync(gitHttpBackend))('nativePrepare with real Git', () => {
  const token = ['fixture', 'access', 'token', '7c1e'].join('-');
  const git = (args, cwd) =>
    execFileSync('git', args, { cwd, env: cleanGitEnv, encoding: 'utf8' }).trim();
  const commitAs = ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m'];
  let served;
  let server;
  let bases;

  // acme/api has `main` and `develop`, acme/web has `main`, acme/empty nothing.
  const serve = async () => {
    served = path.join(root, 'served');
    const seed = path.join(root, 'seed');
    bases = {};
    for (const [repo, branches] of [
      ['acme/api', ['main', 'develop']],
      ['acme/web', ['main']],
      ['acme/empty', []],
    ]) {
      const bare = path.join(served, `${repo}.git`);
      await mkdir(bare, { recursive: true });
      git(['init', '-q', '--bare', '-b', 'main', bare]);
      for (const branch of branches) {
        const work = path.join(seed, repo, branch);
        await mkdir(work, { recursive: true });
        git(['init', '-q', '-b', branch, work]);
        await writeFile(path.join(work, 'README.md'), `${repo} ${branch}\n`);
        git(['add', '-A'], work);
        git([...commitAs, `${branch} of ${repo}`], work);
        git(['push', '-q', bare, branch], work);
        bases[`${repo}@${branch}`] = git(['rev-parse', 'HEAD'], work);
      }
    }
    server = await startGitServer(served, `x-access-token:${token}`);
    remote.url = server.url;
    remote.token = token;
  };
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  const fakeS3 = {
    send: async () => ({ Body: { transformToByteArray: async () => Buffer.from('notes') } }),
  };
  const run = (meta, over = {}) => {
    const deps = {
      store: storeOf(meta),
      checkoutRepos: vi.fn(checkoutRepos),
      materializeAttachments: (args) =>
        materializeAttachments({ ...args, bucket: 'artifacts', client: fakeS3, env: {} }),
      root,
      storageAvailable: async () => true,
      // The cover needs the storage and bubblewrap; the image fixture has both.
      enterScope: (_ids, operation) => operation(),
      install: fakeInstall(),
      ...over,
    };
    return { deps, result: nativePrepare(ids, deps) };
  };
  const everyFile = async (directory) => {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
      if (entry.isFile()) files.push(path.join(entry.parentPath, entry.name));
    }
    return files;
  };

  it('checks out every repository on the intent branch, each from its base branch', async () => {
    await serve();
    const meta = nativeMeta({
      attachments: [
        {
          attachmentId: 'a1',
          filename: 'notes.md',
          mimeType: 'text/markdown',
          s3Key: 'k',
          s3VersionId: 'v',
        },
      ],
    });
    const written = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const { result } = run(meta);
    const outcome = await result;
    stdout.mockRestore();

    expect(outcome).toEqual({
      ok: true,
      intentId: 'i1',
      executionId: 'i1',
      repos: [
        // The base branch the intent names, and the default branch otherwise.
        { repo: 'acme/api', startCommit: bases['acme/api@develop'] },
        { repo: 'acme/web', startCommit: bases['acme/web@main'] },
      ],
      reused: false,

      methodology: METHODOLOGY,
      gateAttachments: true,
    });
    expect(meta.nativeWorkspace.repos).toEqual(outcome.repos);
    expect((await readdir(workspace)).toSorted()).toEqual(['.aidlc', 'acme']);
    for (const repo of ['acme/api', 'acme/web']) {
      const checkout = path.join(workspace, repo);
      expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('aidlc/add-search');
      expect(git(['status', '--porcelain'], checkout)).toBe('');
      // The remote is the provider's URL, without a credential.
      expect(git(['remote', 'get-url', 'origin'], checkout)).toBe(`${server.url}/${repo}.git`);
      // Git that runs in the checkout later writes a work tree with workers.
      expect(git(['config', '--local', '--get', 'checkout.workers'], checkout)).toBe('8');
    }
    expect(await readFile(path.join(workspace, 'acme', 'api', 'README.md'), 'utf8')).toBe(
      'acme/api develop\n',
    );
    // Attachments lie beside the repositories, as init-ws places them.
    expect(
      await readFile(path.join(workspace, '.aidlc', 'references', 'a1-notes.md'), 'utf8'),
    ).toBe('notes');

    // The credential reached Git through the broker, for reading, per clone.
    expect(remote.calls).toEqual(
      ['acme/api', 'acme/web'].map((repository) => ({
        executionId: 'i1',
        projectId: 'p1',
        provider: repository === 'acme/web' ? 'gitlab' : 'github',
        repository,
        requiredAccess: 'read',
      })),
    );
    // It is in no file of the workspace, in no log line and not in the result.
    for (const file of await everyFile(workspace)) {
      expect((await readFile(file)).includes(token), file).toBe(false);
    }
    expect(written.join('')).not.toContain(token);
    expect(JSON.stringify(outcome)).not.toContain(token);
  });

  it('keeps local work on a second run: no reset, no clone, no new record', async () => {
    await serve();
    const meta = nativeMeta();
    await run(meta).result;
    const record = structuredClone(meta.nativeWorkspace);
    const api = path.join(workspace, 'acme', 'api');
    await writeFile(path.join(api, 'feature.js'), 'export const feature = 1;\n');
    git(['add', '-A'], api);
    git([...commitAs, 'a commit of the methodology'], api);
    const local = git(['rev-parse', 'HEAD'], api);
    await writeFile(path.join(api, 'not-committed.txt'), 'work in progress');
    // The base moves on at the remote in the meantime.
    const peer = path.join(root, 'peer');
    git(['clone', '-q', path.join(served, 'acme', 'api.git'), peer]);
    git(['checkout', '-q', 'develop'], peer);
    await writeFile(path.join(peer, 'upstream.txt'), 'upstream');
    git(['add', '-A'], peer);
    git([...commitAs, 'upstream'], peer);
    git(['push', '-q', 'origin', 'develop'], peer);
    remote.calls.length = 0;

    const second = run(meta);
    expect(await second.result).toEqual({
      ok: true,
      intentId: 'i1',
      executionId: 'i1',
      repos: record.repos,
      reused: true,

      methodology: METHODOLOGY,
      gateAttachments: true,
    });
    expect(second.deps.checkoutRepos).not.toHaveBeenCalled();
    expect(remote.calls).toEqual([]);
    expect(meta.nativeWorkspace).toEqual(record);
    expect(git(['rev-parse', 'HEAD'], api)).toBe(local);
    expect(git(['symbolic-ref', '--short', 'HEAD'], api)).toBe('aidlc/add-search');
    expect(await readFile(path.join(api, 'not-committed.txt'), 'utf8')).toBe('work in progress');
    expect(existsSync(path.join(api, 'upstream.txt'))).toBe(false);
  });

  // An intent that a member starts over. Start has taken the record of the
  // checkouts off the row, and the runs before have worked in the workspace.
  it('sets up again a workspace that an earlier run worked in: fresh clones on the intent branch, and a new record', async () => {
    await serve();
    const meta = nativeMeta({
      attachments: [{ attachmentId: 'a1', filename: 'notes.md', s3Key: 'k', s3VersionId: 'v' }],
    });
    const first = await run(meta).result;
    expect(first).toMatchObject({ ok: true, reused: false });
    // What the turns left: a commit that was not delivered, a file that was
    // not committed, a setting in the checkout, the conversation store, and
    // a file and a link beside the repositories.
    const api = path.join(workspace, 'acme', 'api');
    await writeFile(path.join(api, 'feature.js'), 'export const feature = 1;\n');
    git(['add', '-A'], api);
    git([...commitAs, 'a commit of a turn'], api);
    const local = git(['rev-parse', 'HEAD'], api);
    await writeFile(path.join(api, 'not-committed.txt'), 'work in progress');
    git(['config', '--local', 'user.name', 'a turn'], api);
    await mkdir(path.join(workspace, '.aidlc', 'claude'));
    await writeFile(path.join(workspace, '.aidlc', 'claude', 'session.jsonl'), '{}\n');
    await writeFile(path.join(workspace, 'beside.txt'), 'left by a process');
    await symlink(served, path.join(workspace, 'to-the-remote'));
    // The base has moved on at the remote since.
    const peer = path.join(root, 'peer');
    git(['clone', '-q', path.join(served, 'acme', 'api.git'), peer]);
    git(['checkout', '-q', 'develop'], peer);
    await writeFile(path.join(peer, 'upstream.txt'), 'upstream');
    git(['add', '-A'], peer);
    git([...commitAs, 'upstream'], peer);
    git(['push', '-q', 'origin', 'develop'], peer);
    const upstream = git(['rev-parse', 'HEAD'], peer);
    const remoteRefs = () =>
      ['acme/api', 'acme/web'].map((repo) =>
        git(['for-each-ref'], path.join(served, `${repo}.git`)),
      );
    const atTheRemote = remoteRefs();
    delete meta.nativeWorkspace;
    remote.calls.length = 0;

    const again = run(meta);
    const repos = [
      { repo: 'acme/api', startCommit: upstream },
      { repo: 'acme/web', startCommit: bases['acme/web@main'] },
    ];
    expect(await again.result).toEqual({ ...first, repos });
    // Cloned again, recorded again, and the methodology installed again.
    expect(remote.calls.map(({ repository }) => repository)).toEqual(['acme/api', 'acme/web']);
    expect(meta.nativeWorkspace.repos).toEqual(repos);
    expect(again.deps.store.recordNativeWorkspace).toHaveBeenCalledOnce();
    expect(again.deps.install).toHaveBeenCalledOnce();

    // The workspace holds the fresh checkouts and the files of the intent,
    // and nothing of the runs before.
    expect((await readdir(workspace)).toSorted()).toEqual(['.aidlc', 'acme']);
    expect(await readdir(path.join(workspace, '.aidlc'))).toEqual(['references']);
    expect(
      await readFile(path.join(workspace, '.aidlc', 'references', 'a1-notes.md'), 'utf8'),
    ).toBe('notes');
    expect((await readdir(path.join(workspace, 'acme'))).toSorted()).toEqual(['api', 'web']);
    for (const repo of ['acme/api', 'acme/web']) {
      const checkout = path.join(workspace, repo);
      expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('aidlc/add-search');
      expect(git(['status', '--porcelain'], checkout)).toBe('');
    }
    // The checkout is the remote's of now, without the commit of the turn...
    expect(git(['rev-parse', 'HEAD'], api)).toBe(upstream);
    expect(upstream).not.toBe(local);
    expect((await readdir(api)).toSorted()).toEqual(['.git', 'README.md', 'upstream.txt']);
    expect(() => git(['cat-file', '-e', `${local}^{commit}`], api)).toThrow();
    // ...and its configuration is the engine's own, without the turn's.
    const settings = git(['config', '--local', '--name-only', '--list'], api).split('\n');
    expect(settings).toContain('checkout.workers');
    expect(settings).not.toContain('user.name');
    // Where the link led, nothing is gone, and nothing was pushed.
    expect(remoteRefs()).toEqual(atTheRemote);
  });

  it('fails for a repository that cannot be reached and leaves no checkout of it', async () => {
    await serve();
    const meta = nativeMeta({ repos: ['acme/api', 'acme/gone'], baseBranches: null });
    expect(await run(meta).result).toEqual({
      ok: false,
      reason: 'checkout_failed',
      detail: expect.stringContaining('acme/gone'),
    });
    expect(meta.nativeWorkspace).toBeUndefined();
    expect(existsSync(path.join(workspace, 'acme', 'gone'))).toBe(false);
    // The next run starts over, and succeeds once the repository is there.
    git([
      'clone',
      '-q',
      '--bare',
      path.join(served, 'acme', 'web.git'),
      path.join(served, 'acme', 'gone.git'),
    ]);
    expect(await run(meta).result).toMatchObject({
      ok: true,
      reused: false,
      repos: [
        { repo: 'acme/api', startCommit: bases['acme/api@main'] },
        { repo: 'acme/gone', startCommit: bases['acme/web@main'] },
      ],
    });
  });

  it('fails when the broker gives no credential, and clones nothing', async () => {
    await serve();
    remote.refuse = true;
    const meta = nativeMeta();
    expect(await run(meta).result).toMatchObject({ ok: false, reason: 'checkout_failed' });
    expect(meta.nativeWorkspace).toBeUndefined();
    expect(existsSync(path.join(workspace, 'acme', 'api', '.git'))).toBe(false);
  });

  it('fails for a base branch the repository does not have', async () => {
    await serve();
    const meta = nativeMeta({ baseBranches: { 'acme/web': 'release' } });
    expect(await run(meta).result).toMatchObject({
      ok: false,
      reason: 'branch_setup_failed',
      detail: expect.stringContaining('acme/web'),
    });
    expect(meta.nativeWorkspace).toBeUndefined();
  });

  it('prepares a repository without a commit and records no start commit for it', async () => {
    await serve();
    const meta = nativeMeta({ repos: ['acme/empty'], baseBranches: null });
    expect(await run(meta).result).toMatchObject({
      ok: true,
      repos: [{ repo: 'acme/empty', startCommit: null }],
    });
    const checkout = path.join(workspace, 'acme', 'empty');
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('aidlc/add-search');
    // Nothing was pushed: the remote is as empty as before.
    expect(git(['for-each-ref'], path.join(served, 'acme', 'empty.git'))).toBe('');
  });

  // `git checkout docs` alone would succeed for a directory `docs` and switch
  // no branch; the checkout still has to end up on the intent branch.
  it('prepares the intent branch when its name is also a path of the repository', async () => {
    await serve();
    const peer = path.join(root, 'peer-docs');
    git(['clone', '-q', path.join(served, 'acme', 'web.git'), peer]);
    await mkdir(path.join(peer, 'docs'));
    await writeFile(path.join(peer, 'docs', 'guide.md'), 'guide');
    git(['add', '-A'], peer);
    git([...commitAs, 'docs'], peer);
    git(['push', '-q', 'origin', 'main'], peer);
    const base = git(['rev-parse', 'HEAD'], peer);
    const meta = nativeMeta({ repos: ['acme/web'], branch: 'docs', baseBranches: null });
    expect(await run(meta).result).toMatchObject({
      ok: true,
      repos: [{ repo: 'acme/web', startCommit: base }],
    });
    const checkout = path.join(workspace, 'acme', 'web');
    expect(git(['symbolic-ref', '--short', 'HEAD'], checkout)).toBe('docs');
    expect(await readFile(path.join(checkout, 'docs', 'guide.md'), 'utf8')).toBe('guide');
  });

  it('starts from the intent branch of the remote when the remote has one', async () => {
    await serve();
    const peer = path.join(root, 'peer-branch');
    git(['clone', '-q', path.join(served, 'acme', 'web.git'), peer]);
    git(['checkout', '-q', '-b', 'aidlc/add-search'], peer);
    await writeFile(path.join(peer, 'earlier.txt'), 'earlier work');
    git(['add', '-A'], peer);
    git([...commitAs, 'earlier work on the intent branch'], peer);
    git(['push', '-q', 'origin', 'aidlc/add-search'], peer);
    const tip = git(['rev-parse', 'HEAD'], peer);
    const meta = nativeMeta({ repos: ['acme/web'], baseBranches: null });
    expect(await run(meta).result).toMatchObject({
      ok: true,
      repos: [{ repo: 'acme/web', startCommit: tip }],
    });
    expect(tip).not.toBe(bases['acme/web@main']);
    expect(await readFile(path.join(workspace, 'acme', 'web', 'earlier.txt'), 'utf8')).toBe(
      'earlier work',
    );
  });

  it('pushes nothing: the remote has no intent branch after prepare', async () => {
    await serve();
    await run(nativeMeta()).result;
    for (const repo of ['acme/api', 'acme/web']) {
      const refs = git(['for-each-ref', '--format=%(refname)'], path.join(served, `${repo}.git`));
      expect(refs).not.toContain('aidlc/add-search');
    }
    expect(remote.calls.every((call) => call.requiredAccess === 'read')).toBe(true);
  });
});

describe('native-prepare-start', () => {
  const payload = { command: 'native-prepare-start', ...ids, callbackId: 'cb-prepare' };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const startWith = (over = {}) => {
    const sent = [];
    const deps = {
      nativePrepare: vi.fn(async () => ({
        ok: true,
        intentId: 'i1',
        executionId: 'i1',
        repos: [],
      })),
      sendCallbackSuccess: vi.fn(async (callbackId, result) => {
        sent.push({ callbackId, result });
        return { delivered: true };
      }),
      sendCallbackHeartbeat: vi.fn(async () => ({ delivered: true })),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...over,
    };
    return { sent, deps, start: createNativePrepareStart(deps) };
  };

  it('is routed by the command registry, accepts at once and answers through the callback', async () => {
    const { sent, deps, start } = startWith();
    const busy = createBusyTracker();
    const { statusCode, body } = await dispatchInvocation({
      payload: { ...payload, gatewayGrant: 'grant' },
      handlers: { nativePrepareStart: start },
      busy,
    });
    expect(statusCode).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      accepted: true,
      callbackId: 'cb-prepare',
      // The reservation prepare shares with a turn of the execution.
      jobKey: 'i1:native-workspace',
      command: 'native-prepare-start',
    });
    await flush();
    // The job gets the ids, without the transport fields.
    expect(deps.nativePrepare).toHaveBeenCalledExactlyOnceWith(ids);
    expect(sent).toEqual([
      {
        callbackId: 'cb-prepare',
        result: { ok: true, intentId: 'i1', executionId: 'i1', repos: [] },
      },
    ]);
  });

  it('answers 400 unknown command on an image without the handler', async () => {
    const { statusCode, body } = await dispatchInvocation({ payload, handlers: {} });
    expect(statusCode).toBe(400);
    expect(body.error).toBe('unknown command "native-prepare-start"');
  });

  it('starts no job without a callback', async () => {
    const { deps, start } = startWith();
    expect(await start({ ...payload, callbackId: undefined })).toEqual({
      ok: false,
      reason: 'missing_callback_id',
    });
    expect(deps.nativePrepare).not.toHaveBeenCalled();
  });

  it('reports under its own names: a refusal, a crash and a second job', async () => {
    const refused = startWith({ sendCallbackHeartbeat: vi.fn(async () => ({ delivered: false })) });
    expect(await refused.start(payload)).toMatchObject({
      ok: false,
      reason: 'native_prepare_callback_heartbeat_failed',
    });

    const crashed = startWith({
      nativePrepare: vi.fn(async () => {
        throw new Error('EIO: i/o error, mkdir');
      }),
    });
    await crashed.start(payload);
    await flush();
    expect(crashed.sent[0].result).toEqual({
      ok: false,
      reason: 'native_prepare_job_crashed',
      detail: 'EIO: i/o error, mkdir',
    });

    let finish;
    const running = startWith({
      nativePrepare: vi.fn(() => new Promise((resolve) => (finish = resolve))),
    });
    await running.start(payload);
    expect(await running.start({ ...payload, callbackId: 'cb-other' })).toEqual({
      ok: false,
      reason: 'native_prepare_already_running',
      detail: 'i1:native-workspace',
    });
    finish({ ok: true });
    await flush();
  });

  it('logs a failure of the job with its reason, as the dispatcher does for a command', async () => {
    const { deps, start } = startWith({
      nativePrepare: vi.fn(async () => ({
        ok: false,
        reason: 'checkout_failed',
        detail: 'acme/api',
      })),
    });
    await start(payload);
    await flush();
    expect(deps.log.warn).toHaveBeenCalledWith('command returned failure', {
      command: 'native-prepare-start',
      executionId: 'i1',
      callbackId: 'cb-prepare',
      reason: 'checkout_failed',
      detail: 'acme/api',
    });
  });
});

// The second name of the command (shared/agent-command-registry.js). The loop
// asks under it where runs have written in the workspace: an image from before
// this one does not know the name and refuses, where it would clone beside
// what the runs left. In this runtime both names are one job. The server
// builds one handler for it (http-server.js, in the function that also wires
// the clients and listens), so these go through the dispatch with one handler,
// which is what holds the jobs of both names.
describe('native-prepare-anew-start', () => {
  const FIRST = 'native-prepare-start';
  const SECOND = 'native-prepare-anew-start';
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const PREPARED = { ok: true, intentId: 'i1', executionId: 'i1', repos: [] };
  const serverWith = (over = {}) => {
    const sent = [];
    const deps = {
      nativePrepare: vi.fn(async () => structuredClone(PREPARED)),
      sendCallbackSuccess: vi.fn(async (callbackId, result) => {
        sent.push({ callbackId, result });
        return { delivered: true };
      }),
      sendCallbackHeartbeat: vi.fn(async () => ({ delivered: true })),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ...over,
    };
    const handlers = { nativePrepareStart: createNativePrepareStart(deps) };
    const dispatch = async (command, callbackId = 'cb-prepare') => {
      const { statusCode, body } = await dispatchInvocation({
        payload: { command, ...ids, callbackId, gatewayGrant: 'grant' },
        handlers,
        busy: createBusyTracker(),
      });
      // When the dispatch answered says nothing of the job.
      const { at: _at, ...answer } = body;
      return { statusCode, ...answer };
    };
    return { sent, deps, dispatch };
  };
  // A job that runs until the test lets it end.
  const held = () => {
    let finish;
    const prepare = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    return { prepare, finish: () => finish(structuredClone(PREPARED)) };
  };

  it('is the command that native-prepare-start is: one handler, the grant of an execution, no credentials of an agent', () => {
    expect(commandDefinition(SECOND)).toEqual({
      handler: 'nativePrepareStart',
      agentAuth: false,
      grantScope: 'execution',
    });
    expect(commandDefinition(SECOND)).toEqual(commandDefinition(FIRST));
  });

  it.each([FIRST, SECOND])(
    'starts the job under %s: accepted at once, the ids alone for the job, its answer through the callback',
    async (command) => {
      const { sent, deps, dispatch } = serverWith();
      expect(await dispatch(command)).toEqual({
        statusCode: 200,
        ok: true,
        accepted: true,
        callbackId: 'cb-prepare',
        // The reservation that prepare shares with a turn of the execution.
        jobKey: 'i1:native-workspace',
        command,
      });
      await flush();
      expect(deps.nativePrepare).toHaveBeenCalledExactlyOnceWith(ids);
      expect(sent).toEqual([{ callbackId: 'cb-prepare', result: PREPARED }]);
    },
  );

  it.each([
    [SECOND, FIRST],
    [FIRST, SECOND],
  ])('starts no job under %s while one under %s runs', async (asked, running) => {
    const job = held();
    const { sent, deps, dispatch } = serverWith({ nativePrepare: job.prepare });
    expect(await dispatch(running, 'cb-running')).toMatchObject({ ok: true, accepted: true });
    expect(await dispatch(asked, 'cb-asked')).toEqual({
      statusCode: 200,
      ok: false,
      reason: 'native_prepare_already_running',
      detail: 'i1:native-workspace',
      command: asked,
    });
    job.finish();
    await flush();
    expect(deps.nativePrepare).toHaveBeenCalledOnce();
    expect(sent).toEqual([{ callbackId: 'cb-running', result: PREPARED }]);
    // The reservation is free again, for either name.
    expect(await dispatch(asked, 'cb-asked')).toMatchObject({ ok: true, accepted: true });
    job.finish();
    await flush();
    expect(sent.map(({ callbackId }) => callbackId)).toEqual(['cb-running', 'cb-asked']);
  });

  // The loop sends a dispatch again when it did not get the answer.
  it.each([FIRST, SECOND])(
    'answers a dispatch under %s that comes again: accepted while the job runs, finished afterwards, and the job runs once',
    async (command) => {
      const job = held();
      const { sent, deps, dispatch } = serverWith({ nativePrepare: job.prepare });
      expect(await dispatch(command)).toMatchObject({ ok: true, accepted: true });
      expect(await dispatch(command)).toEqual({
        statusCode: 200,
        ok: true,
        accepted: true,
        alreadyRunning: true,
        callbackId: 'cb-prepare',
        command,
      });
      job.finish();
      await flush();
      expect(await dispatch(command)).toEqual({
        statusCode: 200,
        ok: true,
        accepted: true,
        alreadyCompleted: true,
        callbackId: 'cb-prepare',
        command,
      });
      await flush();
      expect(deps.nativePrepare).toHaveBeenCalledOnce();
      expect(sent).toEqual([{ callbackId: 'cb-prepare', result: PREPARED }]);
      // The callback of a job that ended is not kept alive.
      expect(deps.sendCallbackHeartbeat).toHaveBeenCalledOnce();
    },
  );

  // What the loop reads as a runtime that does not know the command: HTTP 400
  // and these words (v2-orchestrator/native.js).
  it.each([
    'native-prepare-again-start',
    'native-prepare-anew',
    'native-prepare',
    'native-prepare-anew-start ',
    'Native-Prepare-Anew-Start',
    'nativePrepareStart',
  ])('refuses %j as an unknown command, with the handler of prepare in place', async (command) => {
    const { sent, deps, dispatch } = serverWith();
    expect(await dispatch(command)).toEqual({
      statusCode: 400,
      error: `unknown command "${command}"`,
    });
    await flush();
    expect(deps.nativePrepare).not.toHaveBeenCalled();
    expect(deps.sendCallbackHeartbeat).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('answers 400 unknown command on an image without the handler', async () => {
    const { statusCode, body } = await dispatchInvocation({
      payload: { command: SECOND, ...ids, callbackId: 'cb-prepare' },
      handlers: {},
    });
    expect(statusCode).toBe(400);
    expect(body.error).toBe('unknown command "native-prepare-anew-start"');
  });
});
