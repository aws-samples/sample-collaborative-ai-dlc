// Dev check of native-prepare (docs/development/native-execution-plan.md,
// PR 7). It runs inside a session of the core AgentCore runtime, beside the
// runtime's server, as the image's user, and calls the code that the deployed
// image holds:
//
//   1 the storage check that prepare makes first
//   2 a first run: the workspace directory and a clone, behind the cover
//   3 what the workspace holds afterwards
//   4 engine Git on that checkout, which runs in the sandbox there, and the
//     setting of the parallel checkout that it reads from the checkout
//   5 a second run, which has to keep what the intent did since
//
// Before PR 11 no intent can reach the command: its callback needs a durable
// execution of the orchestrator, and the credential broker gives no Git
// credential for a draft. So two things stand in here. The execution row is an
// object of this script, and the repository is a public one, cloned without a
// credential. Nothing is read from or written to DynamoDB.
//
// It prints no secret. It makes the workspace of an intent `probe-<random>` in
// a space `pr7-probe` on the storage and removes both again.
//
// From the repository root, with `in_session` from the plan's testing steps:
//   in_session "pr7-probe-$(uuidgen)" \
//     "/bin/bash -c 'echo $(base64 <scripts/native-prepare-probe.mjs | tr -d '\n') | base64 -d >/tmp/pr7-probe.mjs && node /tmp/pr7-probe.mjs 2>&1'"
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const runtime = process.env.PROBE_RUNTIME_DIR || '/opt/agentcore';
const { nativePrepare } = await import(`${runtime}/commands/native-prepare.js`);
const { runGitCommand } = await import(`${runtime}/git-runner.js`);
const { nativeWorkspaceAvailable, nativeWorkspaceDir } = await import(
  `${runtime}/native-workspace.js`
);
const { withWorkspaceScope } = await import(`${runtime}/sandbox/workspace-scope.js`);
const { checkoutRepos } = await import(`${runtime}/workspace.js`);

const repository = process.env.PROBE_REPOSITORY || 'awslabs/aidlc-workflows';
const intentId = `probe-${randomBytes(4).toString('hex')}`;
const ids = { projectId: 'pr7-probe', intentId, executionId: intentId };
const meta = {
  ...ids,
  engine: 'native',
  repos: [repository],
  branch: 'aidlc/pr7-probe',
  gitProvider: 'github',
  attachments: [],
};
const deps = {
  store: {
    getExecution: async () => meta,
    recordNativeWorkspace: async ({ repos }) => {
      meta.nativeWorkspace = { repos };
    },
  },
  checkoutRepos: (args) =>
    checkoutRepos({
      ...args,
      withGitCredential: (_context, operation) => operation({ env: { GIT_TERMINAL_PROMPT: '0' } }),
    }),
  // Only for a run outside AgentCore, where the storage is not an NFS mount.
  ...(process.env.PROBE_STORAGE_CHECK === 'skip' ? { storageAvailable: async () => true } : {}),
};
const workspace = nativeWorkspaceDir(ids);
const checkout = join(workspace, repository);
const timed = async (operation) => {
  const started = Date.now();
  const result = await operation();
  return [result, Date.now() - started];
};
const say = (title, value) => console.log(`${title}: ${JSON.stringify(value)}`);
let failed = false;
const expect = (title, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAILED'} ${title}`);
  if (!ok) failed = true;
};

try {
  console.log('== 1 storage');
  say('mounted and writable', await nativeWorkspaceAvailable());

  console.log('== 2 first run');
  const [first, firstMs] = await timed(() => nativePrepare(ids, deps));
  say('result', first);
  say('milliseconds', firstMs);
  expect('the first run succeeds and clones', first.ok === true && first.reused === false);
  if (first.ok !== true) throw new Error('the first run did not prepare the workspace');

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

  console.log('== 4 engine Git in the sandbox');
  const [status, statusMs] = await timed(() =>
    withWorkspaceScope(ids, () =>
      runGitCommand('git', ['status', '--porcelain'], { cwd: checkout, captureOutput: true }),
    ),
  );
  say('exit code', status.exitCode);
  say('milliseconds', statusMs);
  if (status.exitCode !== 0 || status.stdout !== '') {
    say('stdout', status.stdout.slice(0, 600));
    say('stderr', status.stderr.slice(-600));
  }
  expect('Git answers, and the checkout is clean', status.exitCode === 0 && status.stdout === '');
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
    'local work is kept',
    (await readFile(join(checkout, 'local-work.txt'), 'utf8').catch(() => null)) === 'local',
  );
} catch (error) {
  failed = true;
  console.log(`FAILED ${error.code ?? error.name}: ${error.message}`);
} finally {
  await rm(workspace, { recursive: true, force: true });
  // The levels above, when nothing else is in them.
  for (const directory of [dirname(workspace), dirname(dirname(workspace))]) {
    await rmdir(directory).catch(() => {});
  }
  console.log(`cleanup done: ${JSON.stringify(await readdir(workspace).catch(() => 'removed'))}`);
}
console.log(failed ? 'PROBE FAILED' : 'PROBE PASSED');
process.exit(failed ? 1 : 0);
