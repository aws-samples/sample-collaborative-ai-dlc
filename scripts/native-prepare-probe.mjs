// Dev check of native-prepare (docs/development/native-execution-plan.md,
// PR 7 and PR 8). It runs inside a session of the core AgentCore runtime,
// beside the runtime's server, as the image's user, and calls the code that
// the deployed image holds:
//
//   1 the storage check that prepare makes first
//   2 a first run: the workspace directory and a clone, behind the cover, and
//     then the install of AI-DLC into the checkout: fetched from upstream,
//     packaged and set up by processes in the sandbox of the intent
//   3 what the workspace holds afterwards, and what the install put there
//   4 engine Git on that checkout, which runs in the sandbox there, and the
//     setting of the parallel checkout that it reads from the checkout
//   5 a second run, which has to keep what the intent did since and installs
//     nothing again
//   6 the install for a second intent of the space, which has to come from the
//     cache: no fetch and no packaging
//
// Before PR 11 no intent can reach the command: its callback needs a durable
// execution of the orchestrator, and the credential broker gives no Git
// credential for a draft. So two things stand in here. The execution row is an
// object of this script, and the repositories are public ones, fetched without
// a credential. Nothing is read from or written to DynamoDB.
//
// The install needs two hosts from inside the sandbox: github.com for the
// AI-DLC source, and registry.npmjs.org for the one package its packaging
// script takes from there.
//
// It prints no secret. It makes the workspaces of two intents `probe-<random>`
// in a space `native-probe` on the storage, and that space's cache, and
// removes them again.
//
// From the repository root, with `in_session` from the plan's testing steps:
//   in_session "pr8-probe-$(uuidgen)" \
//     "/bin/bash -c 'echo $(base64 <scripts/native-prepare-probe.mjs | tr -d '\n') | base64 -d >/tmp/pr8-probe.mjs && node /tmp/pr8-probe.mjs 2>&1'"
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const runtime = process.env.PROBE_RUNTIME_DIR || '/opt/agentcore';
const { nativePrepare } = await import(`${runtime}/commands/native-prepare.js`);
const { runGitCommand } = await import(`${runtime}/git-runner.js`);
const { installMethodology } = await import(`${runtime}/native-install.js`);
const { ensureNativeWorkspace, nativeWorkspaceAvailable, nativeWorkspaceDir } = await import(
  `${runtime}/native-workspace.js`
);
const { withWorkspaceScope } = await import(`${runtime}/sandbox/workspace-scope.js`);
const { checkoutRepos } = await import(`${runtime}/workspace.js`);

const repository = process.env.PROBE_REPOSITORY || 'awslabs/aidlc-workflows';
// The methodology of the probe: AI-DLC from upstream, at its newest stable
// release unless a ref is named.
const nativeMethodology = {
  id: 'aidlc',
  settings: process.env.PROBE_AIDLC_REF ? { ref: process.env.PROBE_AIDLC_REF } : null,
};
const projectId = 'native-probe';
const rowOf = (intentId, over = {}) => ({
  projectId,
  intentId,
  executionId: intentId,
  engine: 'native',
  repos: [repository],
  branch: 'aidlc/native-probe',
  gitProvider: 'github',
  attachments: [],
  nativeMethodology,
  ...over,
});
const storeOf = (row) => ({
  getExecution: async () => row,
  recordNativeWorkspace: async ({ repos }) => {
    row.nativeWorkspace = { repos };
  },
  recordNativeInstall: async ({ install }) => {
    row.nativeInstall = install;
  },
});
const timed = async (operation) => {
  const started = Date.now();
  const result = await operation();
  return [result, Date.now() - started];
};
// Git as the install starts it, with what it was asked to do.
const countingGit = () => {
  const verbs = [];
  return Object.assign(
    (command, args, options) => {
      verbs.push(args[0]);
      return runGitCommand(command, args, options);
    },
    { verbs },
  );
};

const intentId = `probe-${randomBytes(4).toString('hex')}`;
const ids = { projectId, intentId, executionId: intentId };
const meta = rowOf(intentId);
const store = storeOf(meta);
const installGit = countingGit();
let installMs = null;
const deps = {
  store,
  checkoutRepos: (args) =>
    checkoutRepos({
      ...args,
      withGitCredential: (_context, operation) => operation({ env: { GIT_TERMINAL_PROMPT: '0' } }),
    }),
  // The install of the image, with a clock around it.
  install: async (context) => {
    const [result, took] = await timed(() =>
      installMethodology(context, { store, git: installGit }),
    );
    installMs = took;
    return result;
  },
  // Only for a run outside AgentCore, where the storage is not an NFS mount.
  ...(process.env.PROBE_STORAGE_CHECK === 'skip' ? { storageAvailable: async () => true } : {}),
};
const workspace = nativeWorkspaceDir(ids);
const checkout = join(workspace, repository);
const secondIds = { projectId, intentId: `${intentId}-b`, executionId: `${intentId}-b` };
const secondWorkspace = nativeWorkspaceDir(secondIds);
const cache = join(dirname(dirname(workspace)), 'aidlc-cache');
const say = (title, value) => console.log(`${title}: ${JSON.stringify(value)}`);
let failed = false;
const expect = (title, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAILED'} ${title}`);
  if (!ok) failed = true;
};
const stampOf = async (project) =>
  JSON.parse(
    await readFile(join(project, '.claude', 'tools', 'data', 'aidlc-stamp.json'), 'utf8').catch(
      () => 'null',
    ),
  );

try {
  console.log('== 1 storage');
  say('mounted and writable', await nativeWorkspaceAvailable());

  console.log('== 2 first run');
  const [first, firstMs] = await timed(() => nativePrepare(ids, deps));
  say('result', first);
  say('milliseconds', firstMs);
  say('milliseconds of the install', installMs);
  say('Git of the install', installGit.verbs);
  expect('the first run succeeds and clones', first.ok === true && first.reused === false);
  if (first.ok !== true) throw new Error('the first run did not prepare the workspace');
  const source = first.methodology?.sources?.[0];
  expect(
    'the methodology is installed now, and the result names its version and commit',
    first.methodology?.id === 'aidlc' &&
      first.methodology.reused === false &&
      /^\d+\.\d+\.\d+/.test(first.methodology.version) &&
      /^[0-9a-f]{40,64}$/.test(source?.commit ?? ''),
  );
  expect(
    'the source was fetched and packaged',
    ['ls-remote', 'init', 'fetch', 'checkout'].every((verb) => installGit.verbs.includes(verb)),
  );

  console.log('== 3 workspace');
  say('entries', (await readdir(workspace)).toSorted());
  const head = (await readFile(join(checkout, '.git', 'HEAD'), 'utf8')).trim();
  say('HEAD', head);
  expect('the checkout is on the intent branch', head === `ref: refs/heads/${meta.branch}`);
  const files = await readdir(checkout, { recursive: true });
  say('files and directories of the checkout', files.length);
  expect(
    'the start commit is recorded',
    /^[0-9a-f]{40,64}$/.test(meta.nativeWorkspace?.repos?.[0]?.startCommit ?? ''),
  );
  const stamp = await stampOf(checkout);
  say('stamp of the install', stamp);
  expect(
    'the checkout holds AI-DLC for Claude Code, at the version of the result',
    stamp?.frameworkVersion === first.methodology?.version && stamp?.distribution === 'claude',
  );
  const agents = await readdir(join(checkout, '.claude', 'agents')).catch(() => []);
  say('files in .claude/agents', agents.length);
  expect(
    'its agents are there, which the sandbox lets be written from the workspace',
    agents.length > 0,
  );
  expect(
    'the install is recorded',
    meta.nativeInstall?.version === first.methodology?.version &&
      meta.nativeInstall?.sources?.[0]?.commit === source?.commit,
  );
  say('cache of the space', await readdir(join(cache, source?.commit ?? '')).catch(() => null));

  console.log('== 4 engine Git in the sandbox');
  const [status, statusMs] = await timed(() =>
    withWorkspaceScope(ids, () =>
      runGitCommand('git', ['status', '--porcelain'], { cwd: checkout, captureOutput: true }),
    ),
  );
  say('exit code', status.exitCode);
  say('milliseconds', statusMs);
  const changed = status.stdout.split('\n').filter(Boolean);
  say('entries Git lists', changed.length);
  // What the install added to the checkout, and nothing else.
  const foreign = changed.filter((line) => !/^.. "?(\.claude\/|aidlc\/|\.gitignore$)/.test(line));
  if (status.exitCode !== 0 || foreign.length > 0) {
    say('stdout', status.stdout.slice(0, 600));
    say('stderr', status.stderr.slice(-600));
  }
  expect(
    'Git answers, and lists what the install added and nothing else',
    status.exitCode === 0 && changed.length > 0 && foreign.length === 0,
  );
  // The first run left the setting of the parallel checkout in the checkout.
  const workers = await withWorkspaceScope(ids, () =>
    runGitCommand('git', ['config', '--get', 'checkout.workers'], {
      cwd: checkout,
      captureOutput: true,
    }),
  );
  say('checkout.workers', workers.stdout.trim());
  expect('Git reads the parallel checkout setting there', workers.stdout.trim() === '8');

  console.log('== 5 second run');
  await writeFile(join(checkout, 'local-work.txt'), 'local');
  const [second, secondMs] = await timed(() => nativePrepare(ids, deps));
  say('result', second);
  say('milliseconds', secondMs);
  expect('the second run reuses the workspace', second.ok === true && second.reused === true);
  expect(
    'and the install: the same version and commit, and nothing installed again',
    second.methodology?.reused === true &&
      second.methodology.version === first.methodology.version &&
      second.methodology.sources[0].commit === source.commit,
  );
  expect(
    'local work is kept',
    (await readFile(join(checkout, 'local-work.txt'), 'utf8').catch(() => null)) === 'local',
  );

  console.log('== 6 a second intent of the space');
  // Its workspace with an empty repository in the place of a checkout: what is
  // looked at is the install, which the first intent has put into the cache.
  await ensureNativeWorkspace(secondIds);
  const secondProject = join(secondWorkspace, repository);
  await mkdir(secondProject, { recursive: true });
  const init = await withWorkspaceScope(secondIds, () =>
    runGitCommand('git', ['init', '--quiet'], { cwd: secondProject, captureOutput: true }),
  );
  if (init.exitCode !== 0) throw new Error('Git could not make the second repository');
  const secondRow = rowOf(secondIds.intentId, { nativeWorkspace: { repos: [] } });
  const secondGit = countingGit();
  const [cached, cachedMs] = await timed(() =>
    withWorkspaceScope(secondIds, () =>
      installMethodology(
        {
          meta: secondRow,
          projectId,
          executionId: secondIds.executionId,
          workspace: secondWorkspace,
          project: secondProject,
        },
        { store: storeOf(secondRow), git: secondGit },
      ),
    ),
  );
  say('result', cached);
  say('milliseconds', cachedMs);
  say('Git of the install', secondGit.verbs);
  expect(
    'it gets the same commit installed',
    cached.install?.sources?.[0]?.commit === source.commit && cached.reused === false,
  );
  // The ref is asked again, because it may have moved; nothing is fetched.
  expect('without a fetch: the package comes from the cache', !secondGit.verbs.includes('fetch'));
  expect(
    'its repository holds AI-DLC as well',
    (await stampOf(secondProject))?.frameworkVersion === first.methodology.version,
  );
} catch (error) {
  failed = true;
  console.log(`FAILED ${error.code ?? error.name}: ${error.message}`);
} finally {
  const [, cleanupMs] = await timed(async () => {
    for (const directory of [workspace, secondWorkspace, cache]) {
      await rm(directory, { recursive: true, force: true });
    }
    // The levels above, when nothing else is in them.
    for (const directory of [dirname(workspace), dirname(dirname(workspace))]) {
      await rmdir(directory).catch(() => {});
    }
  });
  console.log(`cleanup done: ${JSON.stringify(await readdir(workspace).catch(() => 'removed'))}`);
  say('milliseconds of the cleanup', cleanupMs);
}
console.log(failed ? 'PROBE FAILED' : 'PROBE PASSED');
process.exit(failed ? 1 : 0);
