// Check of a native turn with a real model (docs/development/native-execution-plan.md,
// PR 9). It runs in a container of the runtime image, or in a session of the
// core AgentCore runtime beside the runtime's server, as the image's user, and
// calls the code that the image holds:
//
//   1 prepare, as scripts/native-prepare-probe.mjs runs it: the workspace, a
//     clone of a public repository, AI-DLC from upstream installed into it
//   2 a first turn: Claude Code started with the request, in the sandbox of
//     the intent, and the end of the turn read from the report of the run and
//     from AI-DLC's records
//   3 what the turn left: the conversation on the row and in the workspace,
//     the usage, the output, and a repository without a file of the sandbox
//   4 an answer, which has to reach the same conversation
//   5 what Git lists afterwards: what the install and AI-DLC wrote, and no
//     commit of the engine
//
// It makes REAL MODEL CALLS: two runs of Claude Code, each some model turns
// long (about one US dollar with Claude Sonnet when this was written).
//
// Before PR 11 no intent can reach the command, so three things stand in here.
// The execution row is an object of this script. The repository is a public
// one, fetched without a credential. And the model credential comes from the
// environment of this script, where a deployed turn takes it from the
// credential broker:
//
//   AWS_BEARER_TOKEN_BEDROCK   a Bedrock API key, or
//   BEDROCK_GATEWAY_URL and AIDLC_BEDROCK_GATEWAY_TOKEN   a Bedrock gateway
//
// Further settings:
//
//   PROBE_MODEL        the model of the intent (default: the runtime's)
//   PROBE_REPOSITORY   a public GitHub repository (default awslabs/aidlc-workflows)
//   PROBE_REQUEST      the prompt of the intent
//   PROBE_REPLY        the member's reply to the first question (default: the
//                      smallest plan, which asks again soon)
//   PROBE_CLI_ENV      JSON of variables added to the environment of the CLI,
//                      for the model endpoint of a test machine
//   PROBE_STORAGE_CHECK=skip   outside AgentCore, where the storage is no NFS mount
//
// It prints no secret. It makes the workspace of an intent `probe-<random>` in
// a space `native-probe` on the storage, and that space's cache, and removes
// them again.
import { randomBytes } from 'node:crypto';
import { lstat, readdir, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const runtime = process.env.PROBE_RUNTIME_DIR || '/opt/agentcore';
const { runChild } = await import(`${runtime}/cli/spawn.js`);
const { nativePrepare } = await import(`${runtime}/commands/native-prepare.js`);
const { nativeTurn } = await import(`${runtime}/commands/native-turn.js`);
const { runGitCommand } = await import(`${runtime}/git-runner.js`);
const { nativeWorkspaceAvailable, nativeWorkspaceDir } = await import(
  `${runtime}/native-workspace.js`
);
const { withWorkspaceScope } = await import(`${runtime}/sandbox/workspace-scope.js`);
const { checkoutRepos } = await import(`${runtime}/workspace.js`);

const repository = process.env.PROBE_REPOSITORY || 'awslabs/aidlc-workflows';
const projectId = 'native-probe';
const intentId = `probe-${randomBytes(4).toString('hex')}`;
const ids = { projectId, intentId, executionId: intentId };
const meta = {
  ...ids,
  engine: 'native',
  status: 'RUNNING',
  title: 'Probe of a native turn',
  prompt:
    process.env.PROBE_REQUEST ||
    'Add a file PROBE.md to the root of the repository that holds the single line "probe".',
  repos: [repository],
  primaryRepo: repository,
  branch: 'aidlc/native-probe',
  gitProvider: 'github',
  attachments: [],
  nativeMethodology: { id: 'aidlc', settings: null },
  agentCli: 'claude',
  cliModels: process.env.PROBE_MODEL ? { claude: process.env.PROBE_MODEL } : {},
};
const outputs = [];
const samples = [];
const conversations = [];
const store = {
  getExecution: async () => meta,
  recordNativeWorkspace: async ({ repos }) => {
    meta.nativeWorkspace = { repos };
  },
  recordNativeInstall: async ({ install }) => {
    meta.nativeInstall = install;
  },
  appendOutput: async (output) => {
    outputs.push(output);
    return { ...output, seq: outputs.length, timestamp: new Date().toISOString() };
  },
  recordMetric: async (metric) => {
    samples.push(metric);
    return { metricId: `probe-${samples.length}` };
  },
  recordNativeConversation: async ({ conversation, samples: recorded = [], requestId }) => {
    meta.nativeConversation = conversation;
    conversations.push(conversation.sessionId);
    samples.push(...recorded);
    return recorded.map((sample, index) => ({ ...sample, metricId: `${requestId}-${index}` }));
  },
};
const skipStorageCheck =
  process.env.PROBE_STORAGE_CHECK === 'skip' ? { storageAvailable: async () => true } : {};
const cliEnv = JSON.parse(process.env.PROBE_CLI_ENV || '{}');
const turnDeps = {
  store,
  env: process.env,
  availableClis: ['claude'],
  // The launch of the runtime, with the variables of a test machine added.
  run: (launch) => runChild({ ...launch, env: { ...launch.env, ...cliEnv } }),
  ...skipStorageCheck,
};
const prepareDeps = {
  store,
  checkoutRepos: (args) =>
    checkoutRepos({
      ...args,
      withGitCredential: (_context, operation) => operation({ env: { GIT_TERMINAL_PROMPT: '0' } }),
    }),
  ...skipStorageCheck,
};

const workspace = nativeWorkspaceDir(ids);
const checkout = join(workspace, repository);
const cache = join(dirname(dirname(workspace)), 'aidlc-cache');
const say = (title, value) => console.log(`${title}: ${JSON.stringify(value)}`);
let failed = false;
const expect = (title, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAILED'} ${title}`);
  if (!ok) failed = true;
};
const timed = async (operation) => {
  const started = Date.now();
  const result = await operation();
  return [result, Date.now() - started];
};
// The entries of a directory that are neither a file nor a directory: the
// placeholders of the sandbox are such, while a CLI runs.
const special = async (directory) => {
  const names = [];
  for (const name of await readdir(directory)) {
    const entry = await lstat(join(directory, name));
    if (!entry.isFile() && !entry.isDirectory()) names.push(name);
  }
  return names;
};
const tokens = () =>
  samples.reduce(
    (sum, sample) => sum + (sample.metrics?.tokensInput ?? 0) + (sample.metrics?.tokensOutput ?? 0),
    0,
  );
const shown = (answer) => ({
  ...answer,
  message: `${String(answer.message ?? '').slice(0, 400)}`,
  ...(answer.wait ? { wait: { ...answer.wait, questions: answer.wait.questions?.length } } : {}),
});

try {
  console.log('== 1 prepare');
  say('storage mounted and writable', await nativeWorkspaceAvailable());
  const [prepared, prepareMs] = await timed(() => nativePrepare(ids, prepareDeps));
  say('milliseconds', prepareMs);
  if (prepared.ok !== true) say('result', prepared);
  expect('the workspace is prepared and AI-DLC is installed', prepared.ok === true);
  if (prepared.ok !== true) throw new Error('prepare did not finish');
  say('methodology', { id: prepared.methodology.id, version: prepared.methodology.version });

  console.log('== 2 first turn');
  const [first, firstMs] = await timed(() =>
    nativeTurn({ ...ids, turn: { kind: 'start' } }, turnDeps),
  );
  say('result', shown(first));
  say('milliseconds', firstMs);
  expect('the turn ran to its end', first.ok === true);
  if (first.ok !== true) throw new Error('the first turn failed');
  expect(
    'AI-DLC waits for the member, and the turn says so with its message',
    first.result === 'waiting' && first.message.length > 0,
  );
  say(
    'questions of the run',
    first.wait?.questions?.map((asked) => asked.options.length),
  );
  expect(
    'the run reported what it asks, with the choices it offers',
    first.wait?.questions?.length > 0 && first.wait.questions[0].options.length > 1,
  );

  console.log('== 3 what the turn left');
  const firstSession = meta.nativeConversation?.sessionId;
  say('conversation on the row', {
    cli: meta.nativeConversation?.cli,
    models: Object.keys(meta.nativeConversation?.usageTotals ?? {}),
  });
  expect('the conversation is recorded on the row, with its usage so far', Boolean(firstSession));
  const kept = await readdir(join(workspace, '.aidlc', 'claude'), { recursive: true }).catch(
    () => [],
  );
  say('files of the conversation store', kept.length);
  expect(
    'the conversation is kept in the workspace',
    kept.some((name) => name.includes(firstSession ?? 'no session')),
  );
  say('usage samples', samples.length);
  say('tokens in and out', tokens());
  expect('the usage of the turn is recorded', samples.length > 0 && tokens() > 0);
  say('output chunks', outputs.length);
  expect(
    'what the CLI said is the output of the intent, under no stage',
    outputs.length > 0 && outputs.every((output) => output.stageInstanceId === null),
  );
  say('workspace entries', (await readdir(workspace)).toSorted());
  expect(
    'the sandbox left no file of its own in the repository or the workspace',
    (await special(checkout)).length === 0 && (await special(workspace)).length === 0,
  );

  console.log('== 4 an answer');
  const reply = process.env.PROBE_REPLY || 'Use the poc plan instead.';
  const [second, secondMs] = await timed(() =>
    nativeTurn({ ...ids, turn: { kind: 'answer', reply } }, turnDeps),
  );
  say('result', shown(second));
  say('milliseconds', secondMs);
  expect('the answer turn ran to its end', second.ok === true);
  expect(
    'the reply reached the same conversation',
    meta.nativeConversation?.sessionId === firstSession && new Set(conversations).size === 1,
  );
  expect(
    'the turn ended in a way the records of AI-DLC say',
    ['waiting', 'continue', 'done'].includes(second.result),
  );

  console.log('== 5 Git afterwards');
  const git = (args) =>
    withWorkspaceScope(ids, () =>
      runGitCommand('git', args, { cwd: checkout, captureOutput: true }),
    );
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  expect(
    'no commit was made: the checkout is on the commit it started on',
    head === meta.nativeWorkspace?.repos?.[0]?.startCommit,
  );
  const status = await git(['status', '--porcelain']);
  const changed = status.stdout.split('\n').filter(Boolean);
  say('entries Git lists', changed.length);
  expect('Git answers, and lists what the install and AI-DLC wrote', changed.length > 0);
} catch (error) {
  failed = true;
  console.log(`FAILED ${error.code ?? error.name}: ${error.message}`);
} finally {
  for (const directory of [workspace, cache]) {
    await rm(directory, { recursive: true, force: true });
  }
  // The levels above, when nothing else is in them.
  for (const directory of [dirname(workspace), dirname(dirname(workspace))]) {
    await rmdir(directory).catch(() => {});
  }
  console.log(`cleanup done: ${JSON.stringify(await readdir(workspace).catch(() => 'removed'))}`);
}
console.log(failed ? 'PROBE FAILED' : 'PROBE PASSED');
process.exit(failed ? 1 : 0);
