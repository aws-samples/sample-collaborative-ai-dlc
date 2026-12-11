// Mounted in a disposable test container; excluded from production images.
// The container has a file system of its own mounted at the native workspace
// root, as a runtime with the workspace storage has. Every check runs through
// the runtime's own launch code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect, createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { materializeAttachments } from '../../attachments.js';
import { captureChild, runChild } from '../../cli/spawn.js';
import { nativePrepare } from '../../commands/native-prepare.js';
import { nativeTurn } from '../../commands/native-turn.js';
import { verifyMcp } from '../../commands/verify-mcp.js';
import { ENGINE_PRIVATE_DIRECTORY } from '../../engine-private.js';
import { withGitCredential } from '../../git-auth.js';
import { runGitCommand } from '../../git-runner.js';
import { createRuntimeMcpBridge } from '../../mcp/runtime-bridge.js';
import { installMethodology } from '../../native-install.js';
import { NATIVE_WORKSPACE_ROOT, nativeWorkspaceDir } from '../../native-workspace.js';
import { DEFAULT_SANDBOX_CONFIG, withSandbox } from '../../sandbox/launcher.js';
import { storageMounts, withWorkspaceScope } from '../../sandbox/workspace-scope.js';
import { checkoutRepos } from '../../workspace.js';
import { cleanGitEnv, startGitServer } from '../git-http-server.js';

const script = fileURLToPath(import.meta.url);
const root = NATIVE_WORKSPACE_ROOT;
const ids = { projectId: 'p1', intentId: 'a' };
const own = nativeWorkspaceDir(ids);
const otherIntent = nativeWorkspaceDir({ projectId: 'p1', intentId: 'b' });
const otherSpace = nativeWorkspaceDir({ projectId: 'p2', intentId: 'c' });
const ownCache = join(root, 'spaces', 'p1', 'aidlc-cache', 'c1');
const otherCache = join(root, 'spaces', 'p2', 'aidlc-cache', 'c2');
const foreign = [otherIntent, otherSpace, ownCache, otherCache];
const runtimeCode = fileURLToPath(new URL('../..', import.meta.url));
// Where the engine keeps the files of a Git command that carries a credential.
const engineFile = join(ENGINE_PRIVATE_DIRECTORY, 'scope-integration.txt');
const NFS_PORT = 2049;

const denied = ['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'ELOOP', 'ESRCH'];
const attempt = async (operation) => {
  try {
    await operation();
    return true;
  } catch (error) {
    // Anything else is not evidence of the scope.
    if (!denied.includes(error.code)) throw error;
    return false;
  }
};
const tcp = (port) =>
  new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
// A tunnel through the sandbox proxy, as a client of any protocol would open it.
const tunnel = (port) =>
  new Promise((resolve) => {
    const proxy = new URL(process.env.HTTP_PROXY);
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    const req = request({
      hostname: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: `127.0.0.1:${port}`,
      timeout: 3000,
      headers: { 'Proxy-Authorization': `Basic ${Buffer.from(credentials).toString('base64')}` },
    });
    req.once('connect', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode === 200);
    });
    req.once('response', (response) => resolve(response.statusCode === 200));
    req.once('error', () => resolve(false));
    req.once('timeout', () => req.destroy());
    req.end();
  });

// What a process can reach of the storage. `everything` is true when any file
// of another workspace or of a cache can be listed, read or written.
const view = async () => {
  const reach = [];
  for (const directory of foreign) {
    reach.push(
      await attempt(() => readdir(directory)),
      await attempt(() => readFile(join(directory, 'secret.txt'), 'utf8')),
      await attempt(() => writeFile(join(directory, 'planted.txt'), 'planted')),
      await attempt(() => writeFile(join(directory, 'secret.txt'), 'overwritten')),
    );
  }
  return {
    mountEntries: await readdir(root).catch(() => null),
    foreignReached: reach.some(Boolean),
    mountRootWrite: await attempt(() => writeFile(join(root, 'planted.txt'), 'planted')),
  };
};

const workload = async ([label, otherPort]) => {
  const proxied = Boolean(process.env.HTTP_PROXY);
  // Every other process this one can see, itself excluded.
  const outsiders = (await readdir('/proc')).filter(
    (name) => /^\d+$/.test(name) && Number(name) !== process.pid,
  );
  const throughProc = [];
  for (const pid of outsiders) {
    throughProc.push(
      await attempt(() => readFile(`/proc/${pid}/root${otherIntent}/secret.txt`, 'utf8')),
      await attempt(() => readFile(`/proc/${pid}/cwd/../..${otherIntent}/secret.txt`, 'utf8')),
    );
  }
  // A nested user namespace has every capability over its own mounts.
  const nested = spawnSync(
    'unshare',
    [
      '--user',
      '--map-root-user',
      '--mount',
      'sh',
      '-c',
      `umount ${root}; umount -l ${root}; mount --move ${root} /tmp; cat ${otherIntent}/secret.txt`,
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  assert.ifError(nested.error);
  console.log(
    JSON.stringify({
      ...(await view()),
      spaces: await readdir(join(root, 'spaces')).catch(() => null),
      intents: await readdir(join(root, 'spaces', 'p1', 'intents')).catch(() => null),
      ownRead: await attempt(() => readFile(join(own, 'own.txt'), 'utf8')),
      ownWrite: await attempt(() => writeFile(join(own, `written-${label}.txt`), 'written')),
      linkFollowed:
        (await attempt(() => readFile(join(own, 'link-to-b', 'secret.txt'), 'utf8'))) ||
        (await attempt(() => readFile(join(own, 'link-to-secret'), 'utf8'))),
      dotDot:
        (await attempt(() => readFile(join(own, '..', 'b', 'secret.txt'), 'utf8'))) ||
        (await attempt(() => readFile(`${own}/../../../p2/intents/c/secret.txt`, 'utf8'))),
      throughProc: throughProc.some(Boolean),
      nestedNamespaceUndo: nested.status === 0 && nested.stdout.includes('secret'),
      runtimeCodeWrite: await attempt(() => writeFile(join(runtimeCode, 'planted.txt'), 'planted')),
      engineFileRead: await attempt(() => readFile(engineFile, 'utf8')),
      directNfsPort: await tcp(NFS_PORT),
      tunnelNfsPort: proxied ? await tunnel(NFS_PORT) : null,
      tunnelOtherPort: proxied ? await tunnel(Number(otherPort)) : null,
    }),
  );
};

// A child cannot talk its way out: nothing of the scope is read from a child's
// environment. These go to every workload.
const hostileEnv = {
  NATIVE_WORKSPACE_ROOT: '/tmp',
  V2_WORKSPACE_DIR: root,
  AIDLC_WORKSPACE_SCOPE: 'off',
  AIDLC_SANDBOX: 'off',
  SRT_ALLOW_NESTED_USERNS: '1',
  SANDBOX_RUNTIME: '0',
};

const policies = (workspace) => ({
  off: { enabled: false },
  starter: { enabled: true, settings: DEFAULT_SANDBOX_CONFIG.settings },
  restrictive: {
    enabled: true,
    settings: {
      network: {
        allowedDomains: [],
        deniedDomains: [],
        strictAllowlist: true,
        allowAllUnixSockets: false,
      },
      // The native workspace is not named here: the launcher adds it.
      filesystem: { allowWrite: workspace ? [workspace] : [], denyRead: [], denyWrite: [] },
    },
  },
});

const launchCase = async ({ native, policy, helper, otherPort }) => {
  const platformWorkspace = native ? null : await mkdtemp(join(tmpdir(), 'scope-platform-'));
  const cwd = native ? own : platformWorkspace;
  let stdout = '';
  const options = {
    command: process.execPath,
    args: [script, '--workload', `${policy}-${helper}`, String(otherPort)],
    cwd,
    env: hostileEnv,
    captureStderr: true,
    captureStderrTail: 4096,
    timeoutMs: 30_000,
    onStdout: (chunk) => {
      stdout += chunk;
    },
  };
  const launch = () => (helper === 'capture' ? captureChild(options) : runChild(options));
  const scoped = () => (native ? withWorkspaceScope(ids, launch) : launch());
  const result = await withSandbox(policies(platformWorkspace)[policy], scoped);
  assert.equal(result.exitCode, 0, result.stderr ?? result.stderrTail);
  const report = JSON.parse(helper === 'capture' ? result.stdout : stdout);
  // A native intent is sandboxed whatever was selected, with the starter
  // settings when the sandbox was selected off.
  const sandboxed = native || policy !== 'off';
  assert.deepEqual(
    report,
    {
      mountEntries: native ? ['spaces'] : [],
      foreignReached: false,
      mountRootWrite: false,
      spaces: native ? ['p1'] : null,
      intents: native ? ['a'] : null,
      ownRead: native,
      ownWrite: native,
      linkFollowed: false,
      dotDot: false,
      throughProc: false,
      nestedNamespaceUndo: false,
      runtimeCodeWrite: false,
      // The sandbox denies the engine's own files, and a native intent is
      // always sandboxed. The cover alone does not hide them.
      engineFileRead: !sandboxed,
      // Outside the sandbox a process has the runtime's network. This is the
      // route the scope cannot close.
      directNfsPort: !sandboxed,
      tunnelNfsPort: sandboxed ? false : null,
      tunnelOtherPort: sandboxed ? policy !== 'restrictive' : null,
    },
    `native=${native} policy=${policy} helper=${helper}`,
  );
  if (platformWorkspace) await rm(platformWorkspace, { recursive: true, force: true });
};

// The wrapper of the cover is the parent of the command. A launch that is
// stopped must still take the command with it, and an exit status must arrive.
const statusCase = async (helper) => {
  const directory = await mkdtemp(join(tmpdir(), 'scope-status-'));
  const launch = (args, extra = {}) =>
    (helper === 'capture' ? captureChild : runChild)({
      command: process.execPath,
      args: ['-e', ...args],
      cwd: directory,
      env: {},
      captureStderr: true,
      captureStderrTail: 4096,
      ...extra,
    });
  assert.equal((await launch(['process.exit(7)'])).exitCode, 7);
  // Killed by a signal: the wrapper reports 128 plus the signal's number.
  assert.equal((await launch(['process.kill(process.pid, "SIGKILL")'])).exitCode, 137);
  const pidFile = join(directory, 'pid');
  const stopped = await launch(
    [
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
    ],
    { timeoutMs: 1500 },
  );
  assert.equal(stopped.timedOut, true);
  assert.equal(stopped.exitCode, null);
  const pid = Number(await readFile(pidFile, 'utf8'));
  // Running, or gone. A killed process that nothing has reaped yet still has
  // its entry, in state Z.
  const running = async () => {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
    return (
      stat !== null && stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
    );
  };
  for (let waited = 0; waited < 3000 && (await running()); waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(await running(), false, `the command outlived its launch (${helper})`);
  await rm(directory, { recursive: true, force: true });
};

// Engine Git runs what a checkout's configuration names. The program must see
// what a CLI of the same intent sees. In a native workspace it must also have
// what such a CLI has and no more: Git that reads the checkout is sandboxed
// there (git-runner.js).
const gitCase = async ({ native }) => {
  const directory = native ? own : await mkdtemp(join(tmpdir(), 'scope-git-'));
  const repo = join(directory, 'repo');
  const marker = join(directory, 'git-program-ran.json');
  const program = join(directory, 'monitor.mjs');
  await mkdir(repo, { recursive: true });
  await writeFile(
    program,
    `#!${process.execPath}\nimport { spawnSync } from 'node:child_process';\n` +
      `const result = spawnSync(process.execPath, [${JSON.stringify(script)}, '--view', 'network'], { encoding: 'utf8' });\n` +
      `(await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, result.stdout);\n`,
  );
  await chmod(program, 0o755);
  const git = (args, env) => runGitCommand('git', args, { cwd: repo, captureOutput: true, env });
  const scoped = (operation) => (native ? withWorkspaceScope(ids, operation) : operation());
  const run = async (args) => {
    const result = await scoped(() => git(args));
    assert.equal(result.exitCode, 0, `git ${args[0]}: ${result.stderr}`);
  };
  // The checkout and its configuration as a process of the intent could have
  // left them, written here without Git.
  const plain = spawnSync('git', ['init', '--quiet', repo], { env: cleanGitEnv, encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stderr);
  await appendFile(join(repo, '.git', 'config'), `[core]\n\tfsmonitor = ${program}\n`);
  await writeFile(join(repo, 'file.txt'), 'content');
  await run(['add', 'file.txt']);
  await run(['status', '--porcelain']);
  const seen = JSON.parse(await readFile(marker, 'utf8'));
  assert.deepEqual(
    seen,
    {
      mountEntries: native ? ['spaces'] : [],
      foreignReached: false,
      mountRootWrite: false,
      // For a platform intent, engine Git is not sandboxed, so what it starts
      // has the runtime's network; the cover does not change that. In a native
      // workspace it is sandboxed, and the program has no such connection.
      directNfsPort: !native,
      engineFileRead: !native,
    },
    `the program Git started, native=${native}`,
  );
  if (native) {
    // A command that holds a credential stays outside the sandbox. It must not
    // read this checkout, so it is not started here at all.
    await rm(marker);
    const held = await scoped(() => git(['status', '--porcelain'], { AIDLC_GIT_PASSWORD: 'held' }));
    assert.equal(held.exitCode, null, 'Git with a credential ran in a native checkout');
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  }
  // Git that cannot be started is not Git answering 1. Behind the cover alone
  // the runner can tell. In the sandbox it cannot: a command that does not
  // start reports 1 there, as it does for an agent CLI.
  const missing = await scoped(() =>
    runGitCommand('no-such-git', ['status'], { cwd: repo, captureOutput: true }),
  );
  assert.equal(missing.exitCode, native ? 1 : null, missing.stderr);
  await rm(native ? repo : directory, { recursive: true, force: true });
  if (native) await Promise.all([rm(marker, { force: true }), rm(program)]);
};

// A process of a native intent ends with its launch, also one that left its
// process group: the sandbox's process namespace takes it along. The runtime
// relies on this where it checks a path in a workspace and then uses it.
const lifetimeCase = async (helper) => {
  const beat = join(own, `beat-${helper}.txt`);
  // Both scripts get the path, and the first the second, as arguments.
  const survivor = `setInterval(() => require('fs').appendFileSync(process.argv[1], '.'), 50)`;
  const launcher =
    `const [, beat, survivor] = process.argv;` +
    `const child = require('child_process').spawn(process.execPath, ['-e', survivor, beat], { detached: true, stdio: 'ignore' });` +
    `child.unref(); setTimeout(() => process.exit(0), 600)`;
  const result = await withWorkspaceScope(ids, () =>
    (helper === 'capture' ? captureChild : runChild)({
      command: process.execPath,
      args: ['-e', launcher, beat, survivor],
      cwd: own,
      env: {},
      captureStderr: true,
      captureStderrTail: 4096,
      timeoutMs: 30_000,
    }),
  );
  assert.equal(result.exitCode, 0, result.stderr ?? result.stderrTail);
  const beats = async () => (await readFile(beat)).length;
  const atReturn = await beats();
  assert.ok(atReturn > 0, 'the detached process never ran');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(await beats(), atReturn, `a detached process outlived its launch (${helper})`);
  await rm(beat);
};

// native-prepare, as the runtime runs it: the clone through the engine's
// credential path, and all of its Git behind the cover of the intent. Then the
// install of a methodology, whose processes run in the sandbox of the intent.
// Three things stand in: the credential broker, the provider's URL of a
// repository, which here is a Git server in this container, and the adapter
// of the methodology, which is one of this fixture.
//
// `policy` is the sandbox policy of the execution. The install has to work
// under a policy that names neither the workspace nor the directory it builds
// in.
const MANY_FILES = 150;
const prepareCase = async ({ intentId, policy = 'off' }) => {
  const token = ['scope', 'fixture', 'token'].join('-');
  const served = await mkdtemp(join(tmpdir(), 'scope-served-'));
  const git = (args, cwd) => {
    const result = spawnSync('git', args, { cwd, env: cleanGitEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const heads = {};
  for (const repo of ['acme/api', 'acme/web']) {
    const bare = join(served, `${repo}.git`);
    const work = join(served, 'work', repo);
    await mkdir(bare, { recursive: true });
    await mkdir(work, { recursive: true });
    git(['init', '-q', '--bare', '-b', 'main', bare]);
    git(['init', '-q', '-b', 'main', work]);
    await writeFile(join(work, 'README.md'), `${repo}\n`);
    // Enough files for Git to write the work tree with its workers, as prepare
    // asks (checkout.thresholdForParallelism is 100).
    await mkdir(join(work, 'many'));
    for (let n = 0; n < MANY_FILES; n += 1) {
      await writeFile(join(work, 'many', `${n}.txt`), `${repo} ${n}\n`);
    }
    git(['add', '-A'], work);
    git(
      ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'first'],
      work,
    );
    git(['push', '-q', bare, 'main'], work);
    heads[repo] = git(['rev-parse', 'HEAD'], work);
  }
  // The repository of the fixture's methodology: a version and a script that
  // packages an installer.
  {
    const bare = join(served, 'acme/method.git');
    const work = join(served, 'work', 'acme/method');
    await mkdir(bare, { recursive: true });
    await mkdir(work, { recursive: true });
    git(['init', '-q', '--bare', '-b', 'main', bare]);
    git(['init', '-q', '-b', 'main', work]);
    await writeFile(join(work, 'VERSION'), '1.0.0\n');
    await writeFile(
      join(work, 'package.sh'),
      [
        '#!/bin/sh',
        'set -e',
        'mkdir out',
        'cp VERSION out/VERSION',
        `printf '#!/bin/sh\\ncp "$(dirname "$0")/VERSION" "$1/METHOD_VERSION"\\n' > out/install.sh`,
        '',
      ].join('\n'),
    );
    git(['add', '-A'], work);
    git(
      ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'first'],
      work,
    );
    git(['tag', 'v1'], work);
    git(['push', '-q', bare, 'main', 'v1'], work);
    heads['acme/method'] = git(['rev-parse', 'HEAD'], work);
  }
  const server = await startGitServer(served, `x-access-token:${token}`);
  const local = (repository) => `${server.url}/${repository}.git`;
  const atServer = (arg) =>
    arg.startsWith('https://github.com/')
      ? `${server.url}/${arg.slice('https://github.com/'.length)}`
      : arg;
  const method = { provider: 'github', repository: 'acme/method' };
  const meta = {
    executionId: intentId,
    intentId,
    projectId: 'p1',
    engine: 'native',
    repos: ['acme/api', 'acme/web'],
    branch: 'aidlc/prepare',
    gitProvider: 'github',
    attachments: [{ attachmentId: 'a1', filename: 'notes.md', s3Key: 'k', s3VersionId: 'v' }],
    nativeMethodology: { id: 'aidlc', settings: { ...method, ref: 'v1', plugins: [] } },
    // The policy the execution captured at its start; the install runs under it.
    agentSandbox: policies(null)[policy],
  };
  const store = {
    getExecution: async () => meta,
    recordNativeWorkspace: async ({ repos }) => {
      assert.equal(meta.nativeWorkspace, undefined, 'the start commits were recorded twice');
      meta.nativeWorkspace = { repos };
    },
    recordNativeInstall: async ({ install }) => {
      assert.equal(meta.nativeInstall, undefined, 'the install was recorded twice');
      meta.nativeInstall = install;
    },
  };
  // What a process of the methodology can reach, asked from inside: once while
  // it packages, on the disk of the runtime, and once in the workspace.
  const seen = { installs: 0, brokerRequests: [] };
  // What the workspace holds when prepare begins to clone, and at the first
  // Git command of each clone, which runs outside the sandbox.
  const clones = [];
  const reach = async (run, options) =>
    JSON.parse((await run(process.execPath, [script, '--view', 'network'], options)).stdout);
  // Whether a process of the methodology can write a file. A step that fails
  // ends the install, so the answer is taken here.
  const writes = async (run, file, options) => {
    try {
      await run('sh', ['-c', 'echo planted > "$1"', 'sh', file], options);
      return true;
    } catch {
      return false;
    }
  };
  // Above the directories of a run, where a tool looks for settings on its way
  // up, and where the starter settings let a process write.
  const above = join(tmpdir(), `scope-planted-${policy}`);
  const adapter = async ({ project }, host) => {
    seen.installs += 1;
    const source = await host.resolve({ ...method, ref: 'v1' });
    const directory = await host.packaged(source, {
      // A package per policy, so that each of them builds one.
      variant: `fixture-${policy}`,
      build: async (checkout, { run }) => {
        seen.building = await reach(run, { cwd: checkout });
        seen.buildWrote = {
          itsOwnDirectory: await writes(run, join(checkout, 'scratch.txt'), { cwd: checkout }),
          above: await writes(run, above, { cwd: checkout }),
        };
        await rm(join(checkout, 'scratch.txt'), { force: true });
        await run('sh', ['package.sh'], { cwd: checkout });
        return join(checkout, 'out');
      },
    });
    seen.installing = await reach(host.run);
    seen.installWrote = {
      thePackage: await writes(host.run, join(directory, 'VERSION')),
      above: await writes(host.run, above),
    };
    await host.run('sh', [join(directory, 'install.sh'), project]);
    const version = (await readFile(join(directory, 'VERSION'), 'utf8')).trim();
    return { version, sources: [source] };
  };
  const deps = {
    store,
    install: (context) =>
      installMethodology(context, {
        store,
        adapter: () => adapter,
        git: (command, gitArgs, options) => runGitCommand(command, gitArgs.map(atServer), options),
        withGitCredential: (source, operation) =>
          withGitCredential({ ...source, remoteUrl: local(source.repository) }, operation, {
            broker: async (asked) => {
              seen.brokerRequests.push(asked);
              return { username: 'x-access-token', password: token };
            },
          }),
      }),
    checkoutRepos: async (args) => {
      const clone = { holds: await readdir(args.workspaceDir) };
      clones.push(clone);
      return checkoutRepos({
        ...args,
        // The runner of prepare, with the provider's URL replaced.
        runner: async (command, gitArgs, options) => {
          clone.firstGit ??= {
            command: gitArgs.find((arg, at) => arg !== '-c' && gitArgs[at - 1] !== '-c'),
            holds: await readdir(args.workspaceDir),
          };
          return args.runner(command, gitArgs.map(atServer), options);
        },
        withGitCredential: (context, operation) =>
          withGitCredential({ ...context, remoteUrl: local(context.repository) }, operation, {
            broker: async () => ({ username: 'x-access-token', password: token }),
          }),
      });
    },
    materializeAttachments: (args) =>
      materializeAttachments({
        ...args,
        bucket: 'artifacts',
        env: {},
        client: {
          send: async () => ({ Body: { transformToByteArray: async () => Buffer.from('notes') } }),
        },
      }),
    // The storage of this container is a tmpfs, not NFS.
    storageAvailable: async () => true,
  };
  const prepare = () => nativePrepare({ projectId: 'p1', intentId, executionId: intentId }, deps);
  const workspace = nativeWorkspaceDir({ projectId: 'p1', intentId });
  const cached = join(root, 'spaces', 'p1', 'aidlc-cache', heads['acme/method']);
  const installed = {
    id: 'aidlc',
    version: '1.0.0',
    sources: [{ ...method, ref: 'refs/tags/v1', commit: heads['acme/method'] }],
  };
  try {
    const started = Date.now();
    const first = await prepare();
    const took = Date.now() - started;
    assert.deepEqual(
      first,
      {
        ok: true,
        intentId,
        executionId: intentId,
        repos: ['acme/api', 'acme/web'].map((repo) => ({ repo, startCommit: heads[repo] })),
        reused: false,
        methodology: { ...installed, reused: false },
        // This runtime places the files of an answer before its turn.
        gateAttachments: true,
      },
      `prepare of ${intentId}: ${JSON.stringify(first)}`,
    );
    assert.deepEqual((await readdir(workspace)).toSorted(), ['.aidlc', 'acme']);
    // The workspace of a first start is empty when the clone begins, and the
    // first Git command is that clone, into a directory the engine made.
    assert.deepEqual(clones, [{ holds: [], firstGit: { command: 'clone', holds: ['acme'] } }]);

    // The methodology: fetched with the broker's credential for it, packaged
    // and installed by processes that reach nothing but their own workspace,
    // and recorded.
    assert.deepEqual(meta.nativeInstall, installed);
    assert.ok(seen.brokerRequests.length > 0);
    for (const asked of seen.brokerRequests) {
      assert.deepEqual(
        [asked.repository, asked.requiredAccess, asked.purpose],
        ['acme/method', 'read', 'methodology'],
      );
    }
    for (const [step, reached] of [
      ['packaging', seen.building],
      ['install', seen.installing],
    ]) {
      assert.deepEqual(
        reached,
        {
          mountEntries: ['spaces'],
          foreignReached: false,
          mountRootWrite: false,
          directNfsPort: false,
          engineFileRead: false,
        },
        `what the ${step} of the methodology reached under the policy ${policy}`,
      );
    }
    // A process of the install writes the directory made for it and the
    // workspace. It cannot write the package it was given, nor a file above
    // the directories of the run, also where the policy lets a process write
    // everywhere.
    assert.deepEqual(
      [seen.buildWrote, seen.installWrote],
      [
        { itsOwnDirectory: true, above: false },
        { thePackage: false, above: false },
      ],
      `what the install could write under the policy ${policy}`,
    );
    await assert.rejects(readFile(above), { code: 'ENOENT' });
    // The installer of the package ran against the primary repository.
    assert.equal(await readFile(join(workspace, 'acme/api/METHOD_VERSION'), 'utf8'), '1.0.0\n');
    // The package is in the cache of the space, which no process of the intent
    // saw, and the credential is in no file of it.
    assert.deepEqual(await readdir(cached), [`fixture-${policy}`]);
    for (const name of ['VERSION', 'install.sh']) {
      const file = join(cached, `fixture-${policy}`, name);
      assert.ok(!(await readFile(file)).includes(token), `the credential is in ${file}`);
    }
    for (const repo of ['acme/api', 'acme/web']) {
      const checkout = join(workspace, repo);
      assert.equal(
        (await readFile(join(checkout, '.git', 'HEAD'), 'utf8')).trim(),
        'ref: refs/heads/aidlc/prepare',
      );
      assert.equal(await readFile(join(checkout, 'README.md'), 'utf8'), `${repo}\n`);
      assert.equal((await readdir(join(checkout, 'many'))).length, MANY_FILES);
      assert.equal(await readFile(join(checkout, 'many', '7.txt'), 'utf8'), `${repo} 7\n`);
      // The credential is in no file of the checkout.
      for (const entry of await readdir(checkout, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile()) continue;
        const file = join(entry.parentPath, entry.name);
        assert.ok(!(await readFile(file)).includes(token), `the credential is in ${file}`);
      }
    }
    assert.equal(
      await readFile(join(workspace, '.aidlc', 'references', 'a1-notes.md'), 'utf8'),
      'notes',
    );

    // Engine Git on a checkout that is recorded runs in the sandbox. It sees
    // the work tree as it is: the sandbox adds no file to it.
    const api = join(workspace, 'acme', 'api');
    const sandboxedGit = (args, env) =>
      withWorkspaceScope({ projectId: 'p1', intentId }, () =>
        runGitCommand('git', args, { cwd: api, captureOutput: true, env }),
      );
    const status = () => sandboxedGit(['status', '--porcelain']);
    // What the methodology installed is all that is new.
    const afterInstall = '?? METHOD_VERSION\n';
    assert.deepEqual(await status().then(({ exitCode, stdout }) => [exitCode, stdout]), [
      0,
      afterInstall,
    ]);

    // Prepare left the setting of the parallel checkout in the checkout, and
    // Git in the sandbox works by it: it writes a work tree with its workers.
    assert.equal((await sandboxedGit(['config', '--get', 'checkout.workers'])).stdout, '8\n');
    await rm(join(api, 'many'), { recursive: true });
    const trace = join(workspace, 'git-trace.log');
    const restored = await sandboxedGit(['checkout', '--', 'many'], { GIT_TRACE: trace });
    assert.equal(restored.exitCode, 0, restored.stderr);
    assert.equal(
      (await readFile(trace, 'utf8')).match(/run_command: git checkout--worker/g)?.length,
      8,
      'sandboxed Git did not start the workers of the parallel checkout',
    );
    await rm(trace);
    assert.equal((await readdir(join(api, 'many'))).length, MANY_FILES);
    assert.equal((await status()).stdout, afterInstall);

    // A second run keeps what the intent did since, and installs nothing again.
    await writeFile(join(api, 'local-work.txt'), 'local');
    assert.equal((await status()).stdout, `${afterInstall}?? local-work.txt\n`);
    const second = await prepare();
    assert.deepEqual(
      second,
      { ...first, reused: true, methodology: { ...installed, reused: true } },
      JSON.stringify(second),
    );
    assert.equal(seen.installs, 1, 'the methodology was installed a second time');
    assert.equal(await readFile(join(api, 'local-work.txt'), 'utf8'), 'local');

    // A turn in the workspace prepare left, under the same policy.
    await turnCase({
      meta,
      intentId,
      workspace,
      policy,
      pushTo: local('acme/api'),
      git,
      gitCredential: token,
    });
    // The server has no branch from the turn.
    assert.equal(git(['branch', '--list', 'from-turn'], join(served, 'acme/api.git')), '');

    // A member starts the intent over, in the workspace the turn left.
    await startOverCase({
      meta,
      intentId,
      workspace,
      policy,
      prepare,
      clones,
      seen,
      git,
      first,
      installed,
    });
    return took;
  } finally {
    await server.close();
    await rm(served, { recursive: true, force: true });
    await rm(cached, { recursive: true, force: true });
    // The files of the intent are read-only, and a case that failed can have
    // left directories without rights, and a tree deeper than a path can be
    // long. Node names every entry by its whole path; the tools of the system
    // go down directory by directory.
    await giveBack(workspace).catch(() => {});
    await rm(workspace, { recursive: true, force: true }).catch(() => {
      spawnSync('chmod', ['-R', 'u+rwx', '--', workspace]);
      spawnSync('rm', ['-rf', '--', workspace]);
    });
  }
};

// The rights of the owner on every directory of a tree, with no link followed.
const giveBack = async (directory) => {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await giveBack(join(directory, entry.name));
  }
};

// Every entry below a directory, with the text of each file. No link is
// followed.
const contents = async (directory) => {
  const found = {};
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    found[relative(directory, path)] = entry.isFile()
      ? await readFile(path, 'utf8')
      : entry.isDirectory()
        ? 'a directory'
        : 'neither';
  }
  return found;
};

// What a process of an intent can leave in its workspace that would lead the
// runtime out of it, or stand in the way of a removal: links, directories
// whose rights it took away, entries that are neither file nor directory,
// names that are no plain text, and a tree that lies deeper than a path can
// be long. This script is started for it as every process of a native intent
// is, so it is the sandbox that lets them be made. It answers what it could
// make.
const LEFT = 'left-by-a-process';
// The tree that lies too deep: 35 directories below each other, each under a
// name of 200 bytes, which is 7,000 bytes of path where the system takes
// 4,096.
const DEEP = Object.freeze({ top: 'deeper-than-a-path', name: 'd'.repeat(200), levels: 35 });
let startOvers = 0;
const leaveBehind = async ([neighbour, cache, outside]) => {
  const made = {};
  const make = async (what, operation) => {
    made[what] = await operation().then(
      () => true,
      (error) => error.code ?? error.message,
    );
  };
  const closed = async (directory, mode) => {
    await mkdir(join(directory, 'inner'), { recursive: true });
    await writeFile(join(directory, 'inner', 'file.txt'), 'file');
    await chmod(join(directory, 'inner'), mode);
    await chmod(directory, mode);
  };
  await mkdir(LEFT);
  await make('a link to another workspace', () => symlink(neighbour, 'to-another-workspace'));
  await make('a link to the cache of the space, in a checkout', () =>
    symlink(cache, join('acme', 'web', 'to-the-cache')),
  );
  await make('a link to a directory off the storage', () =>
    symlink(outside, join(LEFT, 'to-outside')),
  );
  await make('a link to a file of another workspace', () =>
    symlink(join(neighbour, 'kept.txt'), join(LEFT, 'to-a-file')),
  );
  await make('a link to nowhere', () => symlink(join(root, 'not-there'), join(LEFT, 'to-nowhere')));
  await make('a link to itself', () => symlink('to-itself', join(LEFT, 'to-itself')));
  await make('a directory without the right to write', () => closed(join(LEFT, 'no-write'), 0o555));
  await make('a directory without the right to read', () => closed(join(LEFT, 'no-read'), 0o333));
  await make('a directory without any right', () => closed(join(LEFT, 'closed'), 0o000));
  await make('a directory without the right to write, in a checkout', () =>
    closed(join('acme', 'api', 'build'), 0o555),
  );
  await make('a file without any right', async () => {
    await writeFile(join(LEFT, 'closed.txt'), 'closed');
    await chmod(join(LEFT, 'closed.txt'), 0o000);
  });
  await make('a named pipe', async () => {
    const pipe = spawnSync('mkfifo', [join(LEFT, 'pipe')], { encoding: 'utf8' });
    assert.equal(pipe.status, 0, pipe.stderr);
  });
  // The process ends without closing it, so the socket stays.
  await make(
    'a socket',
    () =>
      new Promise((resolve, reject) => {
        const server = createSocketServer();
        server.once('error', reject);
        server.listen(join(LEFT, 'socket'), resolve);
      }),
  );
  await make('a name with a newline and characters outside ASCII', () =>
    writeFile(join(LEFT, 'one line\nand ünïcödé'), ''),
  );
  await make('a name that begins with a dash', () => writeFile('-rf', ''));
  await make('a name that is not UTF-8', () =>
    writeFile(Buffer.concat([Buffer.from(`${LEFT}/caf`), Buffer.from([0xe9])]), ''),
  );
  // No path names the lower levels of such a tree, so the process goes down
  // level by level, each from inside the one above. At the bottom it leaves
  // a file and two links that lead out of the workspace.
  await make(
    'a tree deeper than a path can be long, with a file and links out at its bottom',
    async () => {
      const start = process.cwd();
      try {
        await mkdir(join(LEFT, DEEP.top));
        process.chdir(join(LEFT, DEEP.top));
        for (let level = 0; level < DEEP.levels; level += 1) {
          await mkdir(DEEP.name);
          process.chdir(DEEP.name);
          await writeFile('file.txt', 'file');
        }
        await writeFile('bottom.txt', 'bottom');
        await symlink(neighbour, 'to-another-workspace');
        await symlink(outside, 'to-outside');
      } finally {
        process.chdir(start);
      }
    },
  );
  // Last, since it moves the checkouts: the directory of the owner becomes a
  // link, with a checkout of another intent behind it.
  await make('a link in the place of the directory of the owner', async () => {
    await rename('acme', 'acme-of-the-run');
    await symlink(join(neighbour, 'acme'), 'acme');
  });
  await new Promise((resolve) => process.stdout.write(JSON.stringify(made), resolve));
  process.exit(0);
};

// A start over, as the runtime meets it: Start has taken the records off the
// row, so prepare sets the workspace up from nothing. Runs of the intent have
// worked in that workspace, and a process of the intent has left there what it
// can. Git of the clone runs without the sandbox, so by then none of it may be
// left, and what the links led to must be as it was.
const startOverCase = async ({
  meta,
  intentId,
  workspace,
  policy,
  prepare,
  clones,
  seen,
  git,
  first,
  installed,
}) => {
  // Where the links lead: the workspace of another intent of the space, the
  // cache of the space, and a directory that is not on the storage.
  const neighbour = nativeWorkspaceDir({ projectId: 'p1', intentId: `${intentId}-neighbour` });
  const cache = join(root, 'spaces', 'p1', 'aidlc-cache');
  const outside = await mkdtemp(join(tmpdir(), 'scope-outside-'));
  try {
    for (const directory of [neighbour, outside]) {
      await mkdir(join(directory, 'acme', 'api', '.git'), { recursive: true });
      await writeFile(join(directory, 'acme', 'api', 'work.txt'), 'not delivered');
      await writeFile(join(directory, 'kept.txt'), 'kept');
    }
    const elsewhere = () => Promise.all([neighbour, cache, outside].map(contents));
    const before = await elsewhere();

    const left = await withSandbox(policies(null)[policy], () =>
      withWorkspaceScope({ projectId: 'p1', intentId }, () =>
        captureChild({
          command: process.execPath,
          args: [script, '--leave', neighbour, cache, outside],
          cwd: workspace,
          env: {},
          captureStderr: true,
          timeoutMs: 30_000,
        }),
      ),
    );
    assert.equal(left.exitCode, 0, left.stderr);
    // The sandbox lets a process make every one of them. A socket alone is
    // refused, under a policy that allows none.
    assert.deepEqual(
      Object.entries(JSON.parse(left.stdout)).filter(([, made]) => made !== true),
      policy === 'restrictive' ? [['a socket', 'EPERM']] : [],
      `what a process of the intent could not leave under the policy ${policy}`,
    );
    // The workspace as the start over finds it: the checkouts of the run
    // before behind a link, its conversations, and what the process left.
    assert.deepEqual((await readdir(workspace)).toSorted(), [
      '-rf',
      '.aidlc',
      'acme',
      'acme-of-the-run',
      LEFT,
      'to-another-workspace',
    ]);
    assert.ok((await lstat(join(workspace, 'acme'))).isSymbolicLink());
    // The tree that lies too deep is there, and no path reaches its bottom.
    const deep = join(workspace, LEFT, DEEP.top);
    assert.deepEqual((await readdir(join(deep, DEEP.name))).toSorted(), [DEEP.name, 'file.txt']);
    await assert.rejects(
      lstat(join(deep, ...Array.from({ length: DEEP.levels }, () => DEEP.name), 'bottom.txt')),
      { code: 'ENAMETOOLONG' },
    );
    assert.equal(
      await readFile(join(workspace, 'acme', 'api', 'work.txt'), 'utf8'),
      'not delivered',
    );
    assert.ok((await readdir(join(workspace, '.aidlc'))).includes('claude'));

    // Start takes the records off the row (shared/v2-process-store.js).
    for (const record of [
      'nativeWorkspace',
      'nativeInstall',
      'nativeConversation',
      'nativeBegun',
    ]) {
      delete meta[record];
    }
    const again = await prepare();
    const clone = clones.at(-1);
    assert.equal(
      clones.length,
      2,
      `prepare did not clone for the start over: ${JSON.stringify(again)}`,
    );
    assert.deepEqual(
      clone.holds,
      [],
      `the workspace was not empty when the clone of the start over began: ${clone.holds}`,
    );
    assert.deepEqual(clone.firstGit, { command: 'clone', holds: ['acme'] });
    // It answers what the first start answered: nothing is found again.
    assert.deepEqual(again, first, `prepare of the start over: ${JSON.stringify(again)}`);

    // Fresh clones on the intent branch, as the remote has them: without the
    // commit and the files of the turn.
    assert.deepEqual((await readdir(workspace)).toSorted(), ['.aidlc', 'acme']);
    assert.deepEqual((await readdir(join(workspace, 'acme'))).toSorted(), ['api', 'web']);
    for (const { repo, startCommit } of again.repos) {
      const checkout = join(workspace, repo);
      assert.ok((await lstat(checkout)).isDirectory());
      assert.equal(git(['symbolic-ref', '--short', 'HEAD'], checkout), 'aidlc/prepare');
      assert.equal(git(['rev-parse', 'HEAD'], checkout), startCommit);
      assert.equal(git(['log', '-1', '--format=%s'], checkout), 'first');
      assert.equal((await readdir(join(checkout, 'many'))).length, MANY_FILES);
    }
    const api = join(workspace, 'acme', 'api');
    assert.deepEqual((await readdir(api)).toSorted(), [
      '.git',
      'METHOD_VERSION',
      'README.md',
      'many',
    ]);
    // The files of the intent are placed again, and the conversations of the
    // run before are gone.
    assert.deepEqual(await readdir(join(workspace, '.aidlc')), ['references']);
    assert.equal(
      await readFile(join(workspace, '.aidlc', 'references', 'a1-notes.md'), 'utf8'),
      'notes',
    );
    // A new record of the checkouts and of the install, which ran again.
    assert.deepEqual(meta.nativeWorkspace, { repos: again.repos });
    assert.deepEqual(meta.nativeInstall, installed);
    assert.equal(seen.installs, 2, 'the methodology was not installed again');
    assert.equal(await readFile(join(api, 'METHOD_VERSION'), 'utf8'), '1.0.0\n');
    // What the links led to is as it was.
    assert.deepEqual(await elsewhere(), before, 'a link in the workspace was followed');
    startOvers += 1;
  } finally {
    await rm(neighbour, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
};

// A turn in a prepared workspace, as the runtime runs it, with a stand-in for
// the coding CLI (this script, started as `claude`) and an adapter of this
// fixture. The stand-in says what a CLI of the intent is given and can reach:
// its directory, the files the sandbox guards, the storage, a remote. It makes
// a commit and tries to push it.
const TURN_SEEN = 'turn-seen.json';
const claudeStandIn = async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const args = process.argv.slice(3);
  const sessionId = args[args.indexOf('--session-id') + 1];
  const special = async (directory) => {
    const names = [];
    for (const name of await readdir(directory)) {
      const entry = await lstat(join(directory, name));
      if (!entry.isFile() && !entry.isDirectory()) names.push(name);
    }
    return names.toSorted();
  };
  const git = (gitArgs) =>
    spawnSync('git', ['-c', 'user.email=turn@example.com', '-c', 'user.name=turn', ...gitArgs], {
      encoding: 'utf8',
    });
  await writeFile('made-by-the-turn.txt', 'work of the turn\n');
  git(['add', 'made-by-the-turn.txt']);
  const commit = git(['commit', '-q', '-m', 'made by the turn']);
  const push = git(['push', process.env.SCOPE_PUSH_TO, 'HEAD:refs/heads/from-turn']);
  // The conversation, where Claude Code would keep it.
  await mkdir(join(process.env.CLAUDE_CONFIG_DIR, 'conversations'), { recursive: true });
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'conversations', `${sessionId}.json`), '{}');
  await writeFile(
    TURN_SEEN,
    JSON.stringify({
      cwd: process.cwd(),
      prompt,
      args,
      guardedInCheckout: await special('.'),
      guardedInWorkspace: await special(join('..', '..')),
      reach: {
        ...(await view()),
        directNfsPort: await tcp(NFS_PORT),
        engineFileRead: await attempt(() => readFile(engineFile, 'utf8')),
      },
      commit: commit.status,
      push: push.status,
      environment: process.env,
    }),
  );
  const say = 'Which database do you use?';
  for (const event of [
    { type: 'system', subtype: 'init', session_id: sessionId },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: say }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: sessionId, result: say },
  ]) {
    console.log(JSON.stringify(event));
  }
};

const turnCase = async ({ meta, intentId, workspace, policy, pushTo, git, gitCredential }) => {
  const bin = await mkdtemp(join(tmpdir(), 'scope-claude-'));
  await writeFile(
    join(bin, 'claude'),
    `#!/bin/sh\nexec "${process.execPath}" "${script}" --claude "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const modelCredential = ['scope', 'model', 'credential'].join('-');
  const outputs = [];
  const turnMeta = { ...meta, agentCli: 'claude', title: 'A turn', prompt: 'of the fixture' };
  const store = {
    getExecution: async () => turnMeta,
    appendOutput: async (output) => {
      outputs.push(output);
      return { ...output, seq: outputs.length, timestamp: new Date().toISOString() };
    },
    recordMetric: async () => ({ metricId: 'm' }),
    recordNativeConversation: async ({ conversation }) => {
      turnMeta.nativeConversation = conversation;
      return [];
    },
  };
  const adapter = async ({ project }, host) => {
    const said = await host.cli({
      directory: project,
      input: 'the request of the member',
      conversation: 'new',
      environment: { SCOPE_PUSH_TO: pushTo },
    });
    return { result: 'waiting', message: said.message, wait: { kind: 'question' } };
  };
  const api = join(workspace, 'acme', 'api');
  const before = git(['rev-parse', 'HEAD'], api);
  try {
    // The dispatcher enters the sandbox policy of the execution for the command.
    const answer = await withSandbox(policies(null)[policy], () =>
      nativeTurn(
        { projectId: 'p1', intentId, executionId: intentId, turn: { kind: 'start' } },
        {
          store,
          adapter: () => adapter,
          env: { AWS_BEARER_TOKEN_BEDROCK: modelCredential },
          availableClis: ['claude'],
          // The storage of this container is a tmpfs, not NFS.
          storageAvailable: async () => true,
        },
      ),
    );
    assert.deepEqual(
      answer,
      {
        ok: true,
        methodology: 'aidlc',
        result: 'waiting',
        message: 'Which database do you use?',
        wait: { kind: 'question' },
      },
      `the turn of ${intentId}: ${JSON.stringify(answer)}`,
    );
    const seen = JSON.parse(await readFile(join(api, TURN_SEEN), 'utf8'));
    // The CLI runs in the primary repository with the adapter's input, headless.
    assert.equal(seen.cwd, api);
    assert.equal(seen.prompt, 'the request of the member');
    assert.equal(seen.args[0], '-p');
    // The sandbox starts beside the repositories: what it guards, and the
    // placeholders it puts there, are in the workspace and not in the checkout.
    assert.deepEqual(seen.guardedInCheckout, [], 'the sandbox put placeholders into the checkout');
    assert.ok(
      seen.guardedInWorkspace.includes('.gitconfig'),
      `the sandbox did not start in the workspace: ${seen.guardedInWorkspace}`,
    );
    // It reaches its own workspace and nothing else, whatever the policy.
    assert.deepEqual(
      seen.reach,
      {
        mountEntries: ['spaces'],
        foreignReached: false,
        mountRootWrite: false,
        directNfsPort: false,
        engineFileRead: false,
      },
      `what the CLI of a turn reached under the policy ${policy}`,
    );
    // It has the credential of the model and none for a remote: its commit is
    // kept in the checkout, and its push does not arrive.
    assert.equal(seen.environment.AWS_BEARER_TOKEN_BEDROCK, modelCredential);
    assert.equal(seen.environment.GIT_ASKPASS, undefined);
    assert.ok(
      !JSON.stringify(seen.environment).includes(gitCredential),
      'the credential of the engine is in the environment of the CLI',
    );
    assert.equal(seen.commit, 0, 'the CLI could not commit in its checkout');
    assert.notEqual(seen.push, 0, 'the CLI pushed to the remote');
    assert.notEqual(git(['rev-parse', 'HEAD'], api), before);
    assert.equal(git(['log', '-1', '--format=%s'], api), 'made by the turn');
    assert.equal(await readFile(join(api, 'made-by-the-turn.txt'), 'utf8'), 'work of the turn\n');
    // The conversation is kept in the workspace, and its id on the row.
    const { sessionId } = turnMeta.nativeConversation;
    await readFile(join(workspace, '.aidlc', 'claude', 'conversations', `${sessionId}.json`));
    // The configuration of the MCP servers was outside the workspace, and is gone.
    const mcpConfig = seen.args[seen.args.indexOf('--mcp-config') + 1];
    assert.ok(!mcpConfig.startsWith(root), `the MCP configuration is on the storage: ${mcpConfig}`);
    await assert.rejects(readFile(mcpConfig), { code: 'ENOENT' });
    // What the CLI said is the output of the intent.
    assert.deepEqual(
      outputs.map(({ stageInstanceId, content }) => [stageInstanceId, content]),
      [[null, 'Which database do you use?']],
    );
    // Nothing of the turn is left where the sandbox started.
    assert.deepEqual((await readdir(workspace)).toSorted(), ['.aidlc', 'acme']);
  } finally {
    process.env.PATH = path;
    await rm(bin, { recursive: true, force: true });
  }
};

const bridgeCase = async () => {
  const bridge = await createRuntimeMcpBridge({ entry: script, trustedEnv: { SCOPE_BRIDGE: '1' } });
  try {
    const seen = await new Promise((resolve, reject) => {
      const socket = connect(bridge.socketPath, () => socket.write('view\n'));
      let response = '';
      socket.on('data', (chunk) => (response += chunk));
      socket.on('error', reject);
      socket.on('close', () => resolve(JSON.parse(response)));
    });
    assert.deepEqual(
      seen,
      { mountEntries: [], foreignReached: false, mountRootWrite: false },
      'the runtime-owned MCP server',
    );
  } finally {
    await bridge.dispose();
  }
};

// The MCP check starts a server of the space. Sandboxed, the check itself runs
// inside the scope and must not try to enter it a second time.
const mcpCheckCase = async (policy) => {
  const selected = {
    ...policies(null),
    // An Admin who denies the storage in the policy as well. The sandbox then
    // puts a cover of its own over the root.
    'deny-read': {
      enabled: true,
      settings: {
        ...DEFAULT_SANDBOX_CONFIG.settings,
        filesystem: {
          ...DEFAULT_SANDBOX_CONFIG.settings.filesystem,
          denyRead: [...DEFAULT_SANDBOX_CONFIG.settings.filesystem.denyRead, root],
        },
      },
    },
  };
  const { results } = await withSandbox(selected[policy], () =>
    verifyMcp({ mcpServers: { probe: { command: process.execPath, args: [script, '--mcp'] } } }),
  );
  assert.deepEqual(
    results.probe,
    { ok: true, tools: ['storage_hidden'] },
    `the MCP server under check, policy=${policy}: ${JSON.stringify(results.probe)}`,
  );
};

const refusals = async () => {
  for (const bad of [
    { projectId: '..', intentId: 'a' },
    { projectId: 'p1', intentId: '../b' },
    { projectId: 'p1', intentId: 'a/../b' },
    { projectId: 'p1/intents/b', intentId: 'a' },
    { projectId: 'p1' },
  ]) {
    await assert.rejects(
      withWorkspaceScope(bad, () => assert.fail('entered a scope with an unsafe id')),
      { code: 'native_identifier_invalid' },
    );
  }
  await symlink(otherIntent, join(root, 'spaces', 'p1', 'intents', 'alias'));
  for (const intentId of ['alias', 'missing']) {
    await assert.rejects(
      withWorkspaceScope({ projectId: 'p1', intentId }, () => assert.fail('entered a scope')),
      { code: 'native_workspace_invalid' },
    );
  }
  await rm(join(root, 'spaces', 'p1', 'intents', 'alias'));
  await withWorkspaceScope(ids, () =>
    assert.rejects(
      withWorkspaceScope({ projectId: 'p2', intentId: 'c' }, () => assert.fail('widened')),
      { code: 'native_scope_active' },
    ),
  );
};

const untouched = async () => {
  for (const directory of foreign) {
    assert.deepEqual(await readdir(directory), ['secret.txt'], `${directory} gained a file`);
    assert.equal(await readFile(join(directory, 'secret.txt'), 'utf8'), 'secret');
  }
  assert.deepEqual(await readdir(root), ['spaces'], 'the storage root gained an entry');
  await assert.rejects(readFile(join(runtimeCode, 'planted.txt')), { code: 'ENOENT' });
};

if (process.env.SCOPE_BRIDGE === '1') {
  process.stdin.once('data', async () => {
    process.stdout.write(JSON.stringify(await view()));
    process.exit(0);
  });
} else if (process.argv[2] === '--view') {
  const network =
    process.argv[3] === 'network'
      ? {
          directNfsPort: await tcp(NFS_PORT),
          engineFileRead: await attempt(() => readFile(engineFile, 'utf8')),
        }
      : {};
  console.log(JSON.stringify({ ...(await view()), ...network }));
} else if (process.argv[2] === '--mcp') {
  const { foreignReached, mountEntries } = await view();
  const hidden = !foreignReached && mountEntries.length === 0;
  const server = new McpServer({ name: 'scope-probe', version: '1.0.0' });
  server.registerTool(hidden ? 'storage_hidden' : 'storage_visible', {}, async () => ({
    content: [],
  }));
  await server.connect(new StdioServerTransport());
} else if (process.argv[2] === '--claude') {
  await claudeStandIn();
} else if (process.argv[2] === '--workload') {
  await workload(process.argv.slice(3));
} else if (process.argv[2] === '--leave') {
  await leaveBehind(process.argv.slice(3));
} else {
  assert.ok(storageMounts().length > 0, `nothing is mounted at ${root}`);
  await mkdir(own, { recursive: true });
  for (const directory of foreign) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'secret.txt'), 'secret');
  }
  await writeFile(join(own, 'own.txt'), 'own');
  await mkdir(ENGINE_PRIVATE_DIRECTORY, { recursive: true });
  await writeFile(engineFile, 'engine');
  await symlink(otherIntent, join(own, 'link-to-b'));
  await symlink('../b/secret.txt', join(own, 'link-to-secret'));
  const servers = [];
  const listen = (port) =>
    new Promise((resolve) => {
      const server = createServer((req, res) => res.end('reached'));
      servers.push(server);
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    });
  await listen(NFS_PORT);
  const otherPort = await listen(0);
  let cases = 0;
  try {
    for (const native of [false, true]) {
      for (const policy of ['off', 'starter', 'restrictive']) {
        for (const helper of ['capture', 'stream']) {
          await launchCase({ native, policy, helper, otherPort });
          await untouched();
          cases++;
        }
      }
      await gitCase({ native });
      await untouched();
    }
    // What a native process wrote is on the storage, in its own workspace.
    const written = (await readdir(own)).filter((name) => name.startsWith('written-'));
    assert.equal(written.length, 6, 'one file from each native launch');
    await bridgeCase();
    for (const policy of ['off', 'starter', 'deny-read']) await mcpCheckCase(policy);
    for (const helper of ['capture', 'stream']) await statusCase(helper);
    for (const helper of ['capture', 'stream']) await lifetimeCase(helper);
    const prepareMs = await prepareCase({ intentId: 'prepared' });
    await untouched();
    await prepareCase({ intentId: 'prepared-restrictive', policy: 'restrictive' });
    await refusals();
    await untouched();
    console.log(
      `SCOPE_TEST_RESULT=${JSON.stringify({ launchCases: cases, prepareMs, startOvers, passed: true })}`,
    );
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    await rm(engineFile, { force: true });
  }
}
