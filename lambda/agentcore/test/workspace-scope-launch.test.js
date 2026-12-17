// Every place where the runtime starts a process for an intent, with the
// native workspace storage mounted. Without the storage these places are
// covered by their own suites, which do not know the scope.
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureChild, runChild } from '../cli/spawn.js';
import { verifyMcp } from '../commands/verify-mcp.js';
import { ENGINE_PRIVATE_DIRECTORY } from '../engine-private.js';
import { withGitCredential } from '../git-auth.js';
import { runGitCommand, withUntouchedWorkspace } from '../git-runner.js';
import { createRuntimeMcpBridge } from '../mcp/runtime-bridge.js';
import { preparePackageRegistries } from '../package-registry-setup.js';
import { currentSandbox, DEFAULT_SANDBOX_CONFIG, withSandbox } from '../sandbox/launcher.js';
import { mountTable, withWorkspaceScope } from '../sandbox/workspace-scope.js';
import { createSensorRunner } from '../sensor-runner.js';
import { TEST_CA_PEM } from '../../shared/test/fixtures/package-registry-ca.js';

const stdioTransports = vi.hoisted(() => []);
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', async (importOriginal) => ({
  ...(await importOriginal()),
  StdioClientTransport: class {
    constructor(parameters) {
      stdioTransports.push(parameters);
    }
    async start() {
      throw new Error('fixture transport does not start');
    }
    async close() {}
  },
}));

const nfs =
  '521 579 0:51 / /mnt/aidlc rw,relatime master:263 - nfs4 127.0.0.1:/ rw,vers=4.1,proto=tcp,port=20362';
const runtimeCode = ['..', '../../shared'].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)).replace(/\/$/, ''),
);
const readOnlyRuntimeCode = runtimeCode.flatMap((path) => ['--ro-bind', path, path]);
const cover = [
  '--unshare-user',
  '--dev-bind',
  '/',
  '/',
  '--tmpfs',
  '/mnt/aidlc',
  '--remount-ro',
  '/mnt/aidlc',
  ...readOnlyRuntimeCode,
  '--die-with-parent',
  '--',
];
const restrictive = {
  network: { strictAllowlist: true, allowedDomains: ['*'], deniedDomains: ['denied.invalid'] },
  filesystem: { allowWrite: ['/work'], denyRead: [], denyWrite: [] },
};

const fakeChild = ({ exit = 0 } = {}) => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  if (exit !== null) setImmediate(() => child.emit('close', exit));
  return child;
};
// A sandbox worker: answers the launch request it is sent and exits.
const fakeWorker = (requests) => () => {
  const child = fakeChild({ exit: null });
  child.send = (request, callback) => {
    requests.push(request);
    callback?.();
    setImmediate(() => {
      child.emit('message', { type: 'sandbox.starting' });
      child.emit('close', 0);
    });
  };
  return child;
};

beforeEach(() => {
  vi.spyOn(mountTable, 'read').mockReturnValue(nfs);
  stdioTransports.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe('a platform process on a runtime with the storage', () => {
  it.each([captureChild, runChild])(
    'starts a CLI behind the cover while the Admin sandbox is off ($name)',
    async (launch) => {
      const spawnFn = vi.fn(() => fakeChild());
      const result = await launch({
        command: 'claude',
        args: ['-p', '--verbose'],
        env: { FIXTURE: '1' },
        cwd: '/mnt/workspace',
        spawnFn,
      });
      expect(result.exitCode).toBe(0);
      const [command, args, options] = spawnFn.mock.calls[0];
      expect([command, args]).toEqual(['/usr/bin/bwrap', [...cover, 'claude', '-p', '--verbose']]);
      // Nothing else about the launch changes.
      expect(options.cwd).toBe('/mnt/workspace');
      expect(options.env.FIXTURE).toBe('1');
      expect(options.shell).toBe(false);
      expect(options.stdio).not.toContain('ipc');
    },
  );

  it('puts the cover round the sandbox worker and denies the ports of the storage', async () => {
    const requests = [];
    const spawnFn = vi.fn(fakeWorker(requests));
    await withSandbox({ enabled: true, settings: restrictive }, () =>
      captureChild({ command: 'codex', args: ['exec'], env: {}, spawnFn }),
    );
    const [command, args] = spawnFn.mock.calls[0];
    expect(command).toBe('/usr/bin/bwrap');
    expect(args.slice(0, cover.length)).toEqual(cover);
    expect(args.slice(cover.length, -2)).toEqual([
      '/usr/bin/unshare',
      '--user',
      '--map-current-user',
      '--mount',
      '--pid',
      '--fork',
      '--kill-child',
      '--mount-proc',
    ]);
    expect(args.at(-1)).toContain('sandbox/worker.js');
    const [{ settings, command: sandboxed, args: sandboxedArgs }] = requests;
    expect([sandboxed, sandboxedArgs]).toEqual(['codex', ['exec']]);
    // The policy keeps its own rules. A deny wins over its allow-all entry.
    expect(settings.network).toEqual({
      strictAllowlist: true,
      allowedDomains: ['*'],
      deniedDomains: ['denied.invalid', '*:2049', '*:20362'],
    });
    expect(settings.filesystem.allowWrite).toEqual([
      '/work',
      expect.stringContaining('aidlc-srt-'),
    ]);
    expect(restrictive.network.deniedDomains).toEqual(['denied.invalid']);
  });

  it('starts engine Git behind the cover, with its hook override', async () => {
    const spawnFn = vi.fn(() => fakeChild());
    await runGitCommand('git', ['status', '--porcelain'], { cwd: '/mnt/workspace', spawnFn });
    expect(spawnFn.mock.calls[0].slice(0, 2)).toEqual([
      '/usr/bin/bwrap',
      [...cover, 'git', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain'],
    ]);
    expect(spawnFn.mock.calls[0][2].cwd).toBe('/mnt/workspace');
  });

  it('starts the runtime-owned MCP server behind the cover', async () => {
    const spawnFn = vi.fn(() => fakeChild({ exit: null }));
    const bridge = await createRuntimeMcpBridge({
      entry: '/opt/agentcore/mcp/index.js',
      trustedEnv: { V2_EXECUTION_ID: 'e1' },
      runtimeEnv: {},
      spawnFn,
    });
    try {
      await new Promise((resolve, reject) => {
        const socket = connect(bridge.socketPath, () => socket.end());
        socket.on('error', reject);
        socket.on('close', resolve);
      });
      await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
      expect(spawnFn.mock.calls[0].slice(0, 2)).toEqual([
        '/usr/bin/bwrap',
        [...cover, process.execPath, '/opt/agentcore/mcp/index.js'],
      ]);
      expect(spawnFn.mock.calls[0][2].env).toEqual({ V2_EXECUTION_ID: 'e1' });
    } finally {
      await bridge.dispose();
    }
  });

  it('starts a script sensor behind the cover while the Admin sandbox is off', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'scope-sensor-'));
    try {
      await writeFile(join(workspace, 'file.ts'), 'export const value = 1;');
      const spawnFn = vi.fn(() => {
        const child = fakeChild();
        child.stdout.write('{"pass":true}');
        return child;
      });
      const runner = createSensorRunner({
        graph: null,
        workspaceDir: workspace,
        loadBlockScript: async () => 'console.log("{}")',
        spawnFn,
      });
      const [verdict] = await runner.runStageSensors({
        sensors: [
          {
            sensorId: 'linter',
            severity: 'blocking',
            runtime: 'bun',
            command: 'bun x.ts',
            matches: '**/*.ts',
            timeoutSeconds: 5,
          },
        ],
        stageId: 'code-generation',
      });
      expect(verdict.result).toBe('PASS');
      const [command, args, options] = spawnFn.mock.calls[0];
      expect(command).toBe('/usr/bin/bwrap');
      expect(args.slice(0, cover.length + 1)).toEqual([...cover, 'bun']);
      expect(options.cwd).toBe(workspace);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('starts an MCP server under check behind the cover', async () => {
    const { results } = await verifyMcp({
      mcpServers: { fetch: { command: 'uvx', args: ['mcp-server-fetch'] } },
    });
    expect(results.fetch.ok).toBe(false);
    expect(stdioTransports).toHaveLength(1);
    expect(stdioTransports[0]).toMatchObject({
      command: '/usr/bin/bwrap',
      args: [...cover, 'uvx', 'mcp-server-fetch'],
    });
  });

  it('starts java and keytool for the CA of a package registry behind the cover', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scope-registry-'));
    try {
      const home = join(root, 'home');
      const jdk = join(root, 'jdk');
      await mkdir(home);
      await mkdir(join(jdk, 'bin'), { recursive: true });
      await mkdir(join(jdk, 'lib', 'security'), { recursive: true });
      await writeFile(join(jdk, 'bin', 'keytool'), '');
      await writeFile(join(jdk, 'lib', 'security', 'cacerts'), 'jdk-cacerts');
      const definition = {
        registryId: 'reg-1',
        name: 'Corp maven',
        family: 'maven',
        url: 'https://nexus.example.com/repository/maven-public',
        mode: 'replace',
        scopes: [],
        auth: { kind: 'none', username: null },
        secret: null,
        caPem: TEST_CA_PEM,
      };
      const exec = vi.fn(async (_command, args) =>
        args.includes('java') ? { stdout: '', stderr: `    java.home = ${jdk}\n` } : {},
      );

      const prepared = await preparePackageRegistries(
        {
          packageRegistries: [{ registryId: 'reg-1', name: 'Corp maven', family: 'maven' }],
          executionId: 'e',
          projectId: 'p',
        },
        {
          broker: async () => ({ ok: true, registries: [definition] }),
          env: { HOME: home },
          exec,
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        },
      );
      await prepared.release();

      expect(exec.mock.calls[0]).toEqual([
        '/usr/bin/bwrap',
        [...cover, 'java', '-XshowSettings:properties', '-version'],
      ]);
      expect(exec).toHaveBeenCalledTimes(2);
      const [command, args] = exec.mock.calls[1];
      expect(command).toBe('/usr/bin/bwrap');
      expect(args.slice(0, cover.length + 2)).toEqual([
        ...cover,
        join(jdk, 'bin', 'keytool'),
        '-importcert',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('a launch that fails in the wrapper', () => {
  // The wrapper exits 1 with a message of its own when it cannot make the
  // namespace or cannot start the command.
  const failedWrapper = (message) => () => {
    const child = fakeChild({ exit: null });
    setImmediate(() => {
      child.stderr.write(message);
      setImmediate(() => child.emit('close', 1));
    });
    return child;
  };

  it('is no answer of Git: the exit code is null, as for a failed spawn', async () => {
    const failed = await runGitCommand('git', ['merge-base', '--is-ancestor', 'a', 'b'], {
      captureOutput: true,
      spawnFn: failedWrapper('bwrap: execvp git: No such file or directory\n'),
    });
    expect(failed).toMatchObject({ exitCode: null, code: null });
    expect(failed.stderr).toContain('bwrap: execvp git');
    // Git's own answer 1 stays 1.
    const answered = await runGitCommand('git', ['merge-base', '--is-ancestor', 'a', 'b'], {
      captureOutput: true,
      spawnFn: failedWrapper(''),
    });
    expect(answered.exitCode).toBe(1);
  });

  it("blocks a script sensor, where an exit code 1 of the script is the script's", async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'scope-sensor-'));
    try {
      await writeFile(join(workspace, 'file.ts'), 'export const value = 1;');
      const run = (spawnFn) =>
        createSensorRunner({
          graph: null,
          workspaceDir: workspace,
          loadBlockScript: async () => 'console.log("{}")',
          spawnFn,
        }).runStageSensors({
          sensors: [
            {
              sensorId: 'linter',
              severity: 'blocking',
              runtime: 'bun',
              command: 'bun x.ts',
              matches: '**/*.ts',
              timeoutSeconds: 5,
            },
          ],
          stageId: 'code-generation',
        });
      const [blocked] = await run(
        failedWrapper("bwrap: Can't mount tmpfs on /newroot/mnt/aidlc\n"),
      );
      expect(blocked.result).toBe('BLOCKED');
      const [own] = await run(failedWrapper('2 problems\n'));
      // The verdict a script's own exit code 1 gets on a runtime without the storage.
      expect(own.result).toBe('INCONCLUSIVE');
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('starts nothing when the mount table cannot be read', async () => {
    mountTable.read.mockImplementation(() => {
      throw Object.assign(new Error('EIO: mountinfo'), { code: 'EIO' });
    });
    const spawnFn = vi.fn(() => fakeChild());
    await expect(runChild({ command: 'claude', args: [], env: {}, spawnFn })).rejects.toMatchObject(
      {
        code: 'EIO',
      },
    );
    expect((await captureChild({ command: 'claude', args: [], env: {}, spawnFn })).exitCode).toBe(
      null,
    );
    expect((await runGitCommand('git', ['status'], { spawnFn })).exitCode).toBeNull();
    const { results } = await verifyMcp({ mcpServers: { fetch: { command: 'uvx' } } });
    expect(results.fetch).toMatchObject({ ok: false });
    expect(stdioTransports).toHaveLength(0);
    const bridge = await createRuntimeMcpBridge({
      entry: '/opt/agentcore/mcp/index.js',
      trustedEnv: {},
      runtimeEnv: {},
      spawnFn,
    });
    try {
      await new Promise((resolve, reject) => {
        const socket = connect(bridge.socketPath);
        socket.on('error', reject);
        socket.on('close', resolve);
      });
    } finally {
      await bridge.dispose();
    }
    expect(spawnFn).not.toHaveBeenCalled();
  });
});

// A new place that starts a process has to decide about the scope. This fails
// when one appears, so that it is added here on purpose.
describe('the places that start a process', () => {
  const agentcore = fileURLToPath(new URL('..', import.meta.url));
  const sources = async () => {
    const entries = await readdir(agentcore, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && /\.m?js$/.test(entry.name))
      .map((entry) => join(entry.parentPath, entry.name).slice(agentcore.length))
      .filter((file) => !file.startsWith('test/') && !file.includes('node_modules/'));
  };
  const using = async (pattern) => {
    const found = [];
    for (const file of await sources()) {
      if (pattern.test(await readFile(join(agentcore, file), 'utf8'))) found.push(file);
    }
    return found.toSorted();
  };

  it('are known, and each one uses the workspace scope or says why not', async () => {
    const scoped = [
      'cli/spawn.js',
      'commands/verify-mcp.js',
      'git-runner.js',
      'mcp/runtime-bridge.js',
      'package-registry-setup.js',
      'sandbox/launcher.js',
      'sensor-runner.js',
    ];
    const exempt = [
      // The version probe at container start: fixed commands, before a mount.
      'cli/discover.js',
      // These two run inside a scope already: the launcher started them there.
      'sandbox/command.js',
      'sandbox/worker.js',
    ];
    expect(await using(/from 'node:child_process'|StdioClientTransport\(/)).toEqual(
      [...scoped, ...exempt].toSorted(),
    );
    expect(await using(/\bscopedCommand\b/)).toEqual(
      [...scoped, 'sandbox/workspace-scope.js'].toSorted(),
    );
  });
});

describe('a process in the scope of a native intent', () => {
  let root;
  let workspace;
  const ids = { projectId: 'p1', intentId: 'i1' };
  const enter = (operation) => withWorkspaceScope(ids, operation, { root });
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'scope-launch-')));
    workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
    await mkdir(workspace, { recursive: true });
    mountTable.read.mockReturnValue(
      `521 579 0:51 / ${root} rw - nfs4 127.0.0.1:/ rw,vers=4.1,port=20362`,
    );
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  // The invocation's sandbox comes from the payload for a draft and from the
  // Admin setting otherwise. Neither can switch the sandbox of a scope off.
  it.each([
    ['no sandbox selected', (run) => run()],
    ['the sandbox selected off', (run) => withSandbox({ enabled: false }, run)],
    [
      'the sandbox selected off with settings of its own',
      (run) => withSandbox({ enabled: false, settings: restrictive }, run),
    ],
  ])('runs in the sandbox with the starter settings: %s', async (_name, select) => {
    const requests = [];
    const spawnFn = vi.fn(fakeWorker(requests));
    await select(() =>
      enter(async () => {
        expect(currentSandbox()).toMatchObject({ enabled: true, version: null });
        // Selecting it off again inside the scope changes nothing either.
        return withSandbox({ enabled: false }, () =>
          runChild({ command: 'claude', args: ['-p'], env: {}, cwd: workspace, spawnFn }),
        );
      }),
    );
    const [command, args] = spawnFn.mock.calls[0];
    expect(command).toBe('/usr/bin/bwrap');
    expect(args.slice(0, 11)).toEqual([
      '--unshare-user',
      '--dev-bind',
      '/',
      '/',
      '--tmpfs',
      root,
      '--bind',
      workspace,
      workspace,
      '--remount-ro',
      root,
    ]);
    expect(args.slice(args.indexOf('--') + 1, -1)).toContain('/usr/bin/unshare');
    expect(args.at(-1)).toContain('sandbox/worker.js');
    const [{ settings }] = requests;
    expect(settings.network).toEqual({
      ...DEFAULT_SANDBOX_CONFIG.settings.network,
      deniedDomains: ['*:2049', '*:20362'],
    });
    // The launcher's own file rules stay: the engine's directory is denied.
    const starter = DEFAULT_SANDBOX_CONFIG.settings.filesystem;
    expect(settings.filesystem).toEqual({
      ...starter,
      allowWrite: ['/', expect.stringContaining('aidlc-srt-'), workspace],
      denyRead: [...starter.denyRead, ENGINE_PRIVATE_DIRECTORY],
      denyWrite: [...starter.denyWrite, ENGINE_PRIVATE_DIRECTORY],
    });
    expect(DEFAULT_SANDBOX_CONFIG.settings.network.deniedDomains).toEqual([]);
    expect(currentSandbox()).toBe(DEFAULT_SANDBOX_CONFIG);
  });

  // A turn runs its CLI in a checkout. The sandbox guards files where it
  // starts and puts placeholders there, so it starts beside the checkouts and
  // the command changes to its own directory inside it.
  it('starts the sandbox where the launch says and the command in its own directory', async () => {
    const checkout = join(workspace, 'acme', 'api');
    await mkdir(checkout, { recursive: true });
    const requests = [];
    const spawnFn = vi.fn(fakeWorker(requests));
    const result = await enter(() =>
      runChild({
        command: 'claude',
        args: ['-p', '--verbose'],
        env: { FIXTURE: '1' },
        cwd: checkout,
        startIn: workspace,
        spawnFn,
      }),
    );
    expect(result.exitCode).toBe(0);
    const [command, args, options] = spawnFn.mock.calls[0];
    expect(command).toBe('/usr/bin/bwrap');
    expect(args.at(-1)).toContain('sandbox/worker.js');
    expect(options.cwd).toBe(workspace);
    const [request] = requests;
    expect([request.command, request.args]).toEqual([
      '/bin/sh',
      ['-c', 'cd -- "$1" && shift && exec "$@"', 'sh', checkout, 'claude', '-p', '--verbose'],
    ]);
    expect(request.env.FIXTURE).toBe('1');
    // Without another start the worker starts where the command runs.
    await enter(() =>
      runChild({ command: 'claude', args: ['-p'], env: {}, cwd: checkout, spawnFn }),
    );
    expect(spawnFn.mock.calls[1][2].cwd).toBe(checkout);
    expect([requests[1].command, requests[1].args]).toEqual(['claude', ['-p']]);
  });

  it('keeps the policy an Admin applied and makes the workspace writable under it', async () => {
    const requests = [];
    const spawnFn = vi.fn(fakeWorker(requests));
    await withSandbox({ enabled: true, version: 7, settings: restrictive }, () =>
      enter(() => {
        expect(currentSandbox()).toMatchObject({ enabled: true, version: 7 });
        return captureChild({ command: 'bun', args: ['x'], env: {}, cwd: workspace, spawnFn });
      }),
    );
    const [{ settings }] = requests;
    expect(settings.network.strictAllowlist).toBe(true);
    expect(settings.network.deniedDomains).toEqual(['denied.invalid', '*:2049', '*:20362']);
    expect(settings.filesystem.allowWrite).toEqual([
      '/work',
      expect.stringContaining('aidlc-srt-'),
      workspace,
    ]);
  });

  it('keeps the workspace writable under a policy that switches file rules off', async () => {
    const requests = [];
    const spawnFn = vi.fn(fakeWorker(requests));
    const filesOff = {
      ...restrictive,
      filesystem: { disabled: true, allowWrite: [], denyRead: [], denyWrite: [] },
    };
    await withSandbox({ enabled: true, settings: filesOff }, () =>
      enter(() => runChild({ command: 'bun', args: ['x'], env: {}, cwd: workspace, spawnFn })),
    );
    // The launcher switches the rules on for the engine's directory. The
    // workspace is writable with every other path.
    expect(requests[0].settings.filesystem).toEqual({
      disabled: false,
      allowWrite: ['/', expect.stringContaining('aidlc-srt-'), workspace],
      denyRead: [ENGINE_PRIVATE_DIRECTORY],
      denyWrite: [ENGINE_PRIVATE_DIRECTORY],
    });
  });

  // Engine Git in a native workspace has one of two shapes (git-runner.js): it
  // reads the checkout and runs in the sandbox, or it holds a credential and
  // reads no configuration the intent can write.
  describe('engine Git', () => {
    const credential = (context, operation) =>
      withGitCredential(
        {
          executionId: 'i1',
          projectId: 'p1',
          provider: 'github',
          repository: 'acme/api',
          ...context,
        },
        operation,
        {
          broker: async () => ({ username: 'x-access-token', password: 'fixture-credential' }),
          // The one Git call of the credential code itself: the object format.
          git: async () => ({ code: 0, stdout: '' }),
        },
      );
    const coverOf = (args) => args.slice(4, 11);
    const ownCover = () => ['--tmpfs', root, '--bind', workspace, workspace, '--remount-ro', root];
    let checkout;
    beforeEach(async () => {
      checkout = join(workspace, 'acme', 'api');
      await mkdir(join(checkout, '.git'), { recursive: true });
      await writeFile(join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    });

    it('runs in the sandbox when it reads the checkout, without the runtime environment', async () => {
      vi.stubEnv('V2_PROCESS_TABLE', 'the-process-table');
      const requests = [];
      const spawnFn = vi.fn(fakeWorker(requests));
      const result = await enter(() =>
        runGitCommand('git', ['status', '--porcelain'], {
          cwd: checkout,
          env: { GIT_AUTHOR_NAME: 'A Member' },
          captureOutput: true,
          spawnFn,
        }),
      ).finally(() => vi.unstubAllEnvs());
      expect(result.exitCode).toBe(0);
      const [command, args, options] = spawnFn.mock.calls[0];
      expect(command).toBe('/usr/bin/bwrap');
      expect(coverOf(args)).toEqual(ownCover());
      expect(args.at(-1)).toContain('sandbox/worker.js');
      // The sandbox starts beside the repositories, not in the checkout: the
      // placeholders it puts into its working directory are no files of a
      // work tree. Git is told where to run.
      expect(options.cwd).toBe(workspace);
      const [request] = requests;
      expect([request.command, request.args]).toEqual([
        'git',
        ['-C', checkout, '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain'],
      ]);
      // What the command asked for and what any child may have, nothing else.
      expect(request.env).toMatchObject({ GIT_AUTHOR_NAME: 'A Member', PATH: process.env.PATH });
      expect(request.env).not.toHaveProperty('V2_PROCESS_TABLE');
      expect(request.settings.network.deniedDomains).toEqual(['*:2049', '*:20362']);
      expect(request.settings.filesystem.allowWrite).toContain(workspace);
      expect(request.settings.filesystem.denyRead).toContain(ENGINE_PRIVATE_DIRECTORY);
    });

    it('stays behind the cover only in a workspace no process of the intent has run in', async () => {
      const spawnFn = vi.fn(() => fakeChild());
      await enter(async () => {
        await withUntouchedWorkspace(() =>
          runGitCommand('git', ['checkout', '-b', 'aidlc/i1'], { cwd: checkout, spawnFn }),
        );
        const [command, args, options] = spawnFn.mock.calls[0];
        expect(command).toBe('/usr/bin/bwrap');
        expect(coverOf(args)).toEqual(ownCover());
        expect(args.slice(args.indexOf('--') + 1)).toEqual([
          'git',
          '-c',
          'core.hooksPath=/dev/null',
          'checkout',
          '-b',
          'aidlc/i1',
        ]);
        expect(options.stdio).not.toContain('ipc');
        // The session's user may have a configuration older than the workspace.
        expect(options.env.GIT_CONFIG_GLOBAL).toBe(devNull);
        // It ends with the operation that said so.
        const requests = [];
        await runGitCommand('git', ['status'], { cwd: checkout, spawnFn: fakeWorker(requests) });
        expect(requests).toHaveLength(1);
      });
    });

    it('keeps the policy an Admin applied for it', async () => {
      const requests = [];
      const spawnFn = vi.fn(fakeWorker(requests));
      await withSandbox({ enabled: true, version: 7, settings: restrictive }, () =>
        enter(() => runGitCommand('git', ['status'], { cwd: checkout, spawnFn })),
      );
      expect(requests[0].settings.network.strictAllowlist).toBe(true);
      expect(requests[0].settings.filesystem.allowWrite).toEqual([
        '/work',
        expect.stringContaining('aidlc-srt-'),
        workspace,
      ]);
    });

    it('is no answer of Git when the sandbox does not start', async () => {
      const spawnFn = vi.fn(() => {
        const child = fakeChild({ exit: null });
        child.send = (_request, callback) => {
          callback?.();
          // The worker ends without having started the sandbox.
          setImmediate(() => child.emit('close', 1));
        };
        return child;
      });
      const result = await enter(() =>
        runGitCommand('git', ['merge-base', '--is-ancestor', 'a', 'b'], { cwd: checkout, spawnFn }),
      );
      expect(result).toMatchObject({ exitCode: null, code: null });
    });

    it('runs a clone behind the cover only: it holds a credential and has no checkout yet', async () => {
      const spawnFn = vi.fn(() => fakeChild());
      const target = join(workspace, 'acme', 'web');
      await enter(() =>
        credential({}, ({ env }) =>
          runGitCommand('git', ['clone', 'https://github.com/acme/web.git', target], {
            env,
            spawnFn,
          }),
        ),
      );
      const [command, args, options] = spawnFn.mock.calls[0];
      expect(command).toBe('/usr/bin/bwrap');
      expect(coverOf(args)).toEqual(ownCover());
      expect(args.slice(args.indexOf('--') + 1)).toEqual([
        'git',
        '-c',
        'core.hooksPath=/dev/null',
        'clone',
        'https://github.com/acme/web.git',
        target,
      ]);
      expect(options.stdio).not.toContain('ipc');
      expect(options.env.AIDLC_GIT_PASSWORD).toBe('fixture-credential');
    });

    it('runs a credentialed command of a checkout in the Git directory of the engine', async () => {
      const spawnFn = vi.fn(() => fakeChild());
      await enter(() =>
        credential({ directory: checkout }, ({ env }) =>
          runGitCommand('git', ['fetch', 'origin'], { cwd: checkout, env, spawnFn }),
        ),
      );
      const [command, args, options] = spawnFn.mock.calls[0];
      expect(command).toBe('/usr/bin/bwrap');
      expect(args.slice(args.indexOf('--') + 1)).toEqual([
        'git',
        '-c',
        'core.hooksPath=/dev/null',
        'fetch',
        'origin',
      ]);
      expect(options.stdio).not.toContain('ipc');
      expect(options.env.GIT_DIR.startsWith(`${ENGINE_PRIVATE_DIRECTORY}/`)).toBe(true);
    });

    it('does not start a credentialed command that would read the checkout', async () => {
      const spawnFn = vi.fn(() => fakeChild());
      const results = await enter(() =>
        credential({}, async ({ env }) => [
          await runGitCommand('git', ['fetch', 'origin'], { cwd: checkout, env, spawnFn }),
          await runGitCommand('git', ['ls-remote', 'origin'], { cwd: workspace, env, spawnFn }),
        ]),
      );
      expect(results.map((result) => result.exitCode)).toEqual([null, null]);
      expect(spawnFn).not.toHaveBeenCalled();
    });

    it('is as before outside a scope: a platform checkout keeps one shape', async () => {
      const spawnFn = vi.fn(() => fakeChild());
      await credential({}, ({ env }) =>
        runGitCommand('git', ['fetch', 'origin'], { cwd: checkout, env, spawnFn }),
      );
      await runGitCommand('git', ['status'], { cwd: checkout, spawnFn });
      // Nothing is mounted at the default root here, so there is no cover.
      expect(spawnFn.mock.calls.map(([command, args]) => [command, args.at(-1)])).toEqual([
        ['git', 'origin'],
        ['git', 'status'],
      ]);
      for (const [, , options] of spawnFn.mock.calls) expect(options.stdio).not.toContain('ipc');
    });
  });

  it('fails the launch, without an unscoped fallback, when the storage is gone', async () => {
    const spawnFn = vi.fn(() => fakeChild());
    await enter(async () => {
      mountTable.read.mockReturnValue('');
      await expect(
        runChild({ command: 'claude', args: [], env: {}, spawnFn }),
      ).rejects.toMatchObject({ code: 'native_storage_unavailable' });
      expect(await captureChild({ command: 'claude', args: [], env: {}, spawnFn })).toMatchObject({
        exitCode: null,
        sandboxError: 'sandbox_start_failed',
      });
      expect((await runGitCommand('git', ['status'], { spawnFn })).exitCode).toBeNull();
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
