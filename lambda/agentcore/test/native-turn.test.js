// The host's part of a native turn (native-turn.js), with an adapter of the
// test's own and a scripted stand-in for Claude Code: a real process, started
// through the runtime's own launch code, with no model behind it. Nothing here
// names AI-DLC: the host works for any methodology (D83).
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_AGENT_CLIS } from '../../shared/v2-process-keys.js';
import { runTurn, TURN_REASONS, TURN_RESULTS } from '../native-turn.js';
import { scriptedClaude } from './helpers/scripted-claude.js';

const fakeToken = ['fixture', 'bearer', 'token', '9a41'].join('-');
const MODEL = 'us.anthropic.claude-sonnet-4-6';
const ids = { projectId: 'p1', intentId: 'i1', executionId: 'i1' };

let root;
let workspace;
let claude;
let row;
let outputs;
let metrics;
let conversations;
let broadcast;

const nativeMeta = (over = {}) => ({
  ...ids,
  engine: 'native',
  status: 'RUNNING',
  title: 'Add a health endpoint',
  prompt: 'With a test.',
  agentCli: 'claude',
  cliModels: { claude: MODEL },
  repos: ['acme/app'],
  primaryRepo: 'acme/app',
  nativeWorkspace: { repos: [{ repo: 'acme/app', startCommit: null }] },
  nativeInstall: { id: 'fixture', version: '1.0.0', sources: [] },
  ...over,
});

// The store a turn writes to: the row, the output and the usage.
const recordConversation = async ({ conversation, samples = [], requestId }) => {
  conversations.push({ conversation: structuredClone(conversation), samples });
  row = { ...row, nativeConversation: structuredClone(conversation) };
  return samples.map((sample, index) => ({ ...sample, metricId: `${requestId}-${index}` }));
};
const store = {
  getExecution: vi.fn(async () => row),
  appendOutput: vi.fn(async (output) => {
    outputs.push(output);
    return { ...output, seq: outputs.length, timestamp: '2026-12-03T10:00:00.000Z' };
  }),
  recordMetric: vi.fn(async (metric) => {
    metrics.push(metric);
    return { ...metric, metricId: `metric-${metrics.length}` };
  }),
  recordNativeConversation: vi.fn(recordConversation),
};
// An error of the store that says nothing about the write: it may have landed.
const storeError = () =>
  Object.assign(new Error('the request to the table timed out'), { name: 'TimeoutError' });

// A methodology of the test's own. It runs the CLI as the turn says, in the
// primary repository, and reads how the turn ended from a file the CLI wrote.
const fixtureAdapter = async ({ kind, reply, project, title, prompt }, host) => {
  const input = { start: `begin: ${title} / ${prompt}`, answer: reply, continue: 'carry on' }[kind];
  let said = await host.cli({
    directory: project,
    input,
    conversation: kind === 'start' ? 'new' : 'continue',
  });
  if (said.lost) said = await host.cli({ directory: project, input, conversation: 'new' });
  const state = (await host.read(join(project, 'STATE')))?.trim();
  if (!TURN_RESULTS.includes(state)) host.fail(`the fixture methodology left no state: ${state}`);
  return { result: state, message: said.message };
};

const turnWith = (over = {}, deps = {}) =>
  runTurn(
    {
      meta: row,
      ...ids,
      workspace,
      project: 'acme/app',
      references: [],
      turn: { kind: 'start' },
      ...over,
    },
    {
      store,
      env: { AWS_BEARER_TOKEN_BEDROCK: fakeToken, AWS_REGION: 'us-east-1' },
      availableClis: ['claude'],
      broadcast,
      adapter: () => fixtureAdapter,
      temporary: root,
      ...deps,
    },
  );

const waits = (say = 'Which database?') => ({ say, write: { STATE: 'waiting\n' } });

// A launch of the test's own in the place of the CLI, for what no script of
// the stand-in can play: it prints the events of a run of Claude Code and ends
// as the test says.
const printing =
  (events, ended = { exitCode: 0, stderrTail: '' }) =>
  async ({ onStdout }) => {
    onStdout(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    return ended;
  };
const textOf = (text, over = {}) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
  ...over,
});
const resultOf = (over = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'the result of the run',
  ...over,
});
// An adapter that runs the CLI once, as the test says, and keeps its answer.
const asking = (run, seen = []) =>
  Object.assign(
    async ({ kind, project }, host) => {
      const said = await host.cli({
        directory: project,
        input: 'go',
        conversation: kind === 'start' ? 'new' : 'continue',
        ...run,
      });
      seen.push(said);
      return { result: 'waiting', message: said.message ?? '' };
    },
    { seen },
  );

beforeEach(async () => {
  // As the system names it: the stand-in records the directory it runs in with
  // every link resolved, and the temporary directory of macOS is reached
  // through one.
  root = await realpath(await mkdtemp(join(tmpdir(), 'native-turn-')));
  workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
  await mkdir(join(workspace, 'acme', 'app', '.git'), { recursive: true });
  row = nativeMeta();
  outputs = [];
  metrics = [];
  conversations = [];
  broadcast = vi.fn(async () => {});
  vi.clearAllMocks();
  store.recordNativeConversation.mockImplementation(recordConversation);
  claude = null;
});

afterEach(async () => {
  await claude?.remove();
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// What a message that was cut ends with: a member has to know that more was
// said.
const CUT = '\n\n_The message ends here: it was too long to be shown in full._';

// What the runtime writes to its log while `operation` runs.
const logged = async (operation) => {
  const lines = [];
  const keep = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  const streams = [
    vi.spyOn(process.stdout, 'write').mockImplementation(keep),
    vi.spyOn(process.stderr, 'write').mockImplementation(keep),
  ];
  try {
    return { answer: await operation(), log: lines.join('') };
  } finally {
    for (const stream of streams) stream.mockRestore();
  }
};

describe('a turn of a native intent', () => {
  it('runs the CLI in the directory the adapter names, with the input on stdin', async () => {
    claude = await scriptedClaude([waits()]);
    const answer = await turnWith();
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: 'Which database?',
    });
    const [run] = await claude.runs();
    expect(run.cwd).toBe(join(workspace, 'acme', 'app'));
    expect(run.prompt).toBe('begin: Add a health endpoint / With a test.');
    // Headless, as a stage runs it, and with the member's model.
    expect(run.args.slice(0, 1)).toEqual(['-p']);
    expect(run.args).toContain('--output-format');
    expect(run.args[run.args.indexOf('--model') + 1]).toBe(MODEL);
    // The prompt is the adapter's input and nothing of the platform's: no
    // stage prompt, and no system prompt the adapter did not ask for.
    expect(run.args).not.toContain('--append-system-prompt');
    expect(run.args.join(' ')).not.toContain('begin:');
  });

  // The scope of a turn refuses a workspace that is reached through a link
  // (workspace-scope.test.js), so the host gets none in the runtime. A test
  // can hand it one, as every temporary directory of macOS is: the CLI then
  // runs in the same checkout, and the adapter reads what it wrote there.
  it('runs the CLI in the same checkout when the workspace is reached through a link', async () => {
    await symlink(join(root, 'spaces'), join(root, 'linked'));
    claude = await scriptedClaude([waits()]);
    const answer = await turnWith({ workspace: join(root, 'linked', 'p1', 'intents', 'i1') });
    // The adapter read, through the link, the state the CLI wrote.
    expect(answer).toMatchObject({ ok: true, result: 'waiting' });
    const [run] = await claude.runs();
    expect(run.cwd).toBe(join(workspace, 'acme', 'app'));
  });

  it("hands the adapter's instructions to the CLI beside the input, also when it resumes", async () => {
    claude = await scriptedClaude([waits(), waits()]);
    const instructed = async ({ kind, project }, host) => {
      const said = await host.cli({
        directory: project,
        input: 'the words of the member',
        instructions: 'what the platform has to say',
        conversation: kind === 'start' ? 'new' : 'continue',
      });
      return { result: 'waiting', message: said.message };
    };
    await turnWith({}, { adapter: () => instructed });
    await turnWith({ meta: row, turn: { kind: 'continue' } }, { adapter: () => instructed });
    for (const run of await claude.runs()) {
      expect(run.args[run.args.indexOf('--append-system-prompt') + 1]).toBe(
        'what the platform has to say',
      );
      expect(run.prompt).toBe('the words of the member');
    }
  });

  it('gives the CLI the invocation credential and the conversation store of the workspace', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'runtime-role-key');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'runtime-role-secret');
    claude = await scriptedClaude([waits()]);
    const hostile = async ({ project }, host) => {
      const said = await host.cli({
        directory: project,
        input: 'go',
        conversation: 'new',
        environment: {
          METHODOLOGY_FLAG: '1',
          AWS_BEARER_TOKEN_BEDROCK: 'another-credential',
          CLAUDE_CONFIG_DIR: '/tmp/elsewhere',
        },
      });
      return { result: 'waiting', message: said.message };
    };
    await turnWith({}, { adapter: () => hostile });
    const [{ env }] = await claude.runs();
    expect(env.METHODOLOGY_FLAG).toBe('1');
    // Neither the credential nor the place of the conversation is the adapter's.
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBe(fakeToken);
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(workspace, '.aidlc', 'claude'));
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    // The runtime's own identity does not reach the CLI.
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.AWS_EC2_METADATA_DISABLED).toBe('true');
    // Package caches stay off the workspace storage.
    expect(env.npm_config_cache).toBe('/tmp/aidlc-cache/npm');
  });

  it("keeps the conversation in the workspace, whatever store the invocation's own environment names", async () => {
    claude = await scriptedClaude([waits()]);
    // The runtime image names the store of a platform stage, on the session's
    // own storage, which is gone with the session.
    await turnWith(
      {},
      {
        env: {
          AWS_BEARER_TOKEN_BEDROCK: fakeToken,
          AWS_REGION: 'us-east-1',
          CLAUDE_CONFIG_DIR: '/mnt/workspace/.claude',
        },
      },
    );
    const [{ env, sessionId }] = await claude.runs();
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(workspace, '.aidlc', 'claude'));
    expect(await readdir(join(workspace, '.aidlc', 'claude', 'conversations'))).toEqual([
      `${sessionId}.json`,
    ]);
  });

  it('lets no secret of an MCP server take the place of the credential or of the conversation store', async () => {
    claude = await scriptedClaude([waits()]);
    row = nativeMeta({
      mcpServersByTier: {
        project: { docs: { command: 'npx', args: ['docs'], env: { DOCS_KEY: '${DOCS_KEY}' } } },
      },
    });
    // A secret is named by the space: its name can be the one of a variable the
    // CLI itself reads.
    const resolveSecrets = async () => ({
      secretEnv: {
        DOCS_KEY: 'the-secret-value',
        AWS_BEARER_TOKEN_BEDROCK: 'x',
        CLAUDE_CONFIG_DIR: join(root, 'elsewhere'),
      },
    });
    await turnWith({}, { resolveSecrets });
    const [{ env }] = await claude.runs();
    expect(env.DOCS_KEY).toBe('the-secret-value');
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toBe(fakeToken);
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(workspace, '.aidlc', 'claude'));
  });

  it('starts the launch beside the repositories, and the CLI in the one the adapter names', async () => {
    const run = vi.fn(printing([resultOf()]));
    expect(await turnWith({}, { run, adapter: () => asking() })).toMatchObject({ ok: true });
    // The sandbox guards files where it starts and leaves placeholders there:
    // that is the workspace, and never a checkout.
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ startIn: workspace, cwd: join(workspace, 'acme', 'app') }),
    );
  });

  it("uses the member's model and no tier of the space's tier models", async () => {
    claude = await scriptedClaude([waits(), waits()]);
    const tierModels = {
      fallback: { claude: 'us.anthropic.claude-haiku-4-5-20251001-v1:0' },
      tiers: { deep: { claude: 'us.anthropic.claude-opus-4-1-20250805-v1:0' } },
    };
    row = nativeMeta({ tierModels });
    await turnWith();
    row = nativeMeta({ tierModels, cliModels: {} });
    await turnWith({}, { env: { AWS_BEARER_TOKEN_BEDROCK: fakeToken, BEDROCK_MODEL: MODEL } });
    const runs = await claude.runs();
    expect(runs.map((run) => run.args[run.args.indexOf('--model') + 1])).toEqual([MODEL, MODEL]);
  });

  it('sends what the CLI says to the output of the intent, under no stage', async () => {
    claude = await scriptedClaude([waits('Which database do you use?')]);
    await turnWith();
    expect(outputs).toEqual([
      expect.objectContaining({
        executionId: 'i1',
        stageInstanceId: null,
        kind: 'stdout',
        content: 'Which database do you use?',
      }),
    ]);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'agent.output',
        ...ids,
        stageInstanceId: null,
        seq: 1,
        content: 'Which database do you use?',
      }),
    );
  });

  it('answers only once the output of the run is stored, however slow the store is', async () => {
    const slow = {
      ...store,
      appendOutput: async (output) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return store.appendOutput(output);
      },
    };
    const run = printing([textOf('The last thing the CLI says.'), resultOf()]);
    const answer = await turnWith({}, { run, adapter: () => asking(), store: slow });
    expect(answer).toMatchObject({ ok: true });
    // The answer of a turn ends its job: what is not stored by then is lost.
    expect(outputs.map(({ content }) => content)).toEqual(['The last thing the CLI says.']);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'agent.output', seq: 1 }),
    );
  });

  it('does not fail a turn for output the store did not take, and stores what comes after it', async () => {
    let refused = 0;
    const failing = {
      ...store,
      appendOutput: async (output) => {
        if (output.content === 'The first thing the CLI says.') {
          refused += 1;
          throw storeError();
        }
        return store.appendOutput(output);
      },
    };
    const run = printing([
      textOf('The first thing the CLI says.'),
      textOf('The last thing the CLI says.'),
      resultOf(),
    ]);
    const answer = await turnWith({}, { run, adapter: () => asking(), store: failing });
    // As for a stage: the output is shown while the CLI runs, and is no result.
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: 'the result of the run',
    });
    expect(refused).toBe(1);
    expect(outputs.map(({ content }) => content)).toEqual(['The last thing the CLI says.']);
  });

  it('caps the message, says where it was cut, and takes terminal controls out of it', async () => {
    claude = await scriptedClaude([waits(`\u001b[31mred\u001b[0m ${'x'.repeat(40_000)}`)]);
    const { message } = await turnWith();
    expect(message).toHaveLength(30_000);
    expect(message).toBe(`red ${'x'.repeat(30_000 - 4 - CUT.length)}${CUT}`);
  });

  it('passes on a message that is as long as a turn may say as it is', async () => {
    claude = await scriptedClaude([waits('x'.repeat(30_000))]);
    const { message } = await turnWith();
    expect(message).toBe('x'.repeat(30_000));
  });

  it('runs no Git and holds no way to a remote: the host imports none of the engine Git', async () => {
    for (const file of ['../native-turn.js', '../commands/native-turn.js']) {
      const source = await readFile(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      expect(source).not.toMatch(/from '[^']*\/(git-runner|git-engine|git-auth|workspace)\.js'/);
    }
  });
});

describe('the conversation of a turn', () => {
  it('records a new conversation before the CLI starts, and continues it by its id', async () => {
    claude = await scriptedClaude([waits('first'), waits('second')]);
    store.recordNativeConversation.mockImplementationOnce(async ({ conversation }) => {
      // Nothing has run yet when the record is written.
      expect(await claude.runs()).toEqual([]);
      row = { ...row, nativeConversation: structuredClone(conversation) };
      conversations.push({ conversation: structuredClone(conversation), samples: [] });
      return [];
    });
    await turnWith();
    const started = conversations[0].conversation;
    expect(started).toEqual({ cli: 'claude', sessionId: expect.any(String), usageTotals: {} });

    const answer = await turnWith({ meta: row, turn: { kind: 'answer', reply: 'PostgreSQL' } });
    expect(answer.message).toBe('second');
    const [first, second] = await claude.runs();
    expect(first.args[first.args.indexOf('--session-id') + 1]).toBe(started.sessionId);
    expect(first.resumed).toBe(false);
    expect(second.args.slice(0, 2)).toEqual(['--resume', started.sessionId]);
    expect(second.args).not.toContain('--session-id');
    expect(second.prompt).toBe('PostgreSQL');
  });

  it('starts no CLI for a new conversation that could not be recorded', async () => {
    claude = await scriptedClaude([waits()]);
    store.recordNativeConversation.mockRejectedValueOnce(storeError());
    // A conversation the row does not name could not be continued by a later
    // turn: the run does not start.
    expect(await turnWith()).toMatchObject({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.turn,
    });
    expect(await claude.runs()).toEqual([]);
    expect(row.nativeConversation).toBeUndefined();
  });

  it('says so when it is to continue a conversation the intent does not have, and runs nothing', async () => {
    claude = await scriptedClaude([waits()]);
    const seen = [];
    const asks = async ({ project }, host) => {
      seen.push(await host.cli({ directory: project, input: 'go', conversation: 'continue' }));
      const said = await host.cli({ directory: project, input: 'go', conversation: 'new' });
      return { result: 'waiting', message: said.message };
    };
    await turnWith({ turn: { kind: 'continue' } }, { adapter: () => asks });
    expect(seen).toEqual([{ lost: true }]);
    expect(await claude.runs()).toHaveLength(1);
  });

  it('says so when the CLI no longer has the conversation, and the next one replaces it', async () => {
    claude = await scriptedClaude([waits('from a new conversation')]);
    row = nativeMeta({
      nativeConversation: { cli: 'claude', sessionId: 'gone-with-the-store', usageTotals: {} },
    });
    const answer = await turnWith({ turn: { kind: 'answer', reply: 'PostgreSQL' } });
    expect(answer).toMatchObject({ ok: true, message: 'from a new conversation' });
    const [lost, fresh] = await claude.runs();
    expect(lost.args.slice(0, 2)).toEqual(['--resume', 'gone-with-the-store']);
    expect(fresh.resumed).toBe(false);
    expect(row.nativeConversation.sessionId).not.toBe('gone-with-the-store');
    expect(row.nativeConversation.sessionId).toBe(fresh.sessionId);
  });

  it('takes the same words of a run that started a conversation for a failure, not for a lost one', async () => {
    claude = await scriptedClaude([
      { exit: 1, stderr: 'No conversation found with session ID: x\n', result: null },
      waits(),
    ]);
    // Only a run that was to continue a conversation can have lost it.
    const starts = asking({ conversation: 'new' });
    expect(await turnWith({}, { adapter: () => starts })).toEqual({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.cliExit,
      detail: 'exit code 1',
    });
    expect(starts.seen).toEqual([]);
    expect(await claude.runs()).toHaveLength(1);
  });

  it('does not continue the conversation of another CLI', async () => {
    claude = await scriptedClaude([waits()]);
    row = nativeMeta({
      nativeConversation: { cli: 'codex', sessionId: 'a-codex-thread', usageTotals: {} },
    });
    await turnWith({ turn: { kind: 'answer', reply: 'yes' } });
    const runs = await claude.runs();
    expect(runs).toHaveLength(1);
    expect(runs[0].resumed).toBe(false);
  });

  it("records each turn's own usage, and keeps the conversation's totals with it", async () => {
    claude = await scriptedClaude([
      { ...waits(), usage: { [MODEL]: { inputTokens: 10, outputTokens: 5 } } },
      { ...waits(), usage: { [MODEL]: { inputTokens: 3, outputTokens: 2 } } },
    ]);
    await turnWith();
    await turnWith({ meta: row, turn: { kind: 'answer', reply: 'yes' } });
    // The CLI reports a running total; a turn records what it added.
    const recorded = conversations.filter(({ samples }) => samples.length > 0);
    expect(recorded.map(({ samples }) => samples[0].metrics)).toEqual([
      expect.objectContaining({ tokensInput: 10, tokensOutput: 5 }),
      expect.objectContaining({ tokensInput: 3, tokensOutput: 2 }),
    ]);
    expect(recorded[1].samples[0]).toMatchObject({ resolvedModel: MODEL, measured: true });
    expect(row.nativeConversation.usageTotals).toEqual({
      [MODEL]: expect.objectContaining({ tokensInput: 13, tokensOutput: 7 }),
    });
    // With the totals, in one write: not as rows of their own.
    expect(metrics).toEqual([]);
  });

  // The turn of a reply whose conversation was lost runs the CLI twice: a new
  // conversation that carries on, and the reply into it.
  const twice = async ({ project }, host) => {
    await host.cli({ directory: project, input: 'carry on', conversation: 'new' });
    const said = await host.cli({
      directory: project,
      input: 'the reply',
      conversation: 'continue',
    });
    return { result: 'waiting', message: said.message };
  };

  it('keeps the usage of a run whose record failed, and sends it before that of the next run of the turn', async () => {
    claude = await scriptedClaude([
      { say: 'the question again', usage: { [MODEL]: { inputTokens: 10, outputTokens: 5 } } },
      { say: 'thank you', usage: { [MODEL]: { inputTokens: 3, outputTokens: 2 } } },
    ]);
    // The record of the new conversation is written; the usage of its first
    // run then fails twice, which is as often as one run tries.
    let failures = 0;
    store.recordNativeConversation.mockImplementation(async (write) => {
      if (write.samples?.length > 0 && failures < 2) {
        failures += 1;
        throw storeError();
      }
      return recordConversation(write);
    });
    expect(await turnWith({}, { adapter: () => twice })).toMatchObject({
      ok: true,
      message: 'thank you',
    });
    expect(failures).toBe(2);
    const [first, second] = await claude.runs();
    expect(second.sessionId).toBe(first.sessionId);
    // Both runs are recorded, each with what it added, the older one first.
    const recorded = conversations.filter(({ samples }) => samples.length > 0);
    expect(recorded.map(({ samples }) => samples.map((sample) => sample.metrics))).toEqual([
      [expect.objectContaining({ tokensInput: 10, tokensOutput: 5 })],
      [expect.objectContaining({ tokensInput: 3, tokensOutput: 2 })],
    ]);
    // Each write carries the totals of the conversation as they were with it,
    // and the row ends with those of the whole conversation.
    expect(recorded.map(({ conversation }) => conversation.usageTotals[MODEL])).toEqual([
      expect.objectContaining({ tokensInput: 10, tokensOutput: 5 }),
      expect.objectContaining({ tokensInput: 13, tokensOutput: 7 }),
    ]);
    expect(row.nativeConversation).toEqual({
      cli: 'claude',
      sessionId: first.sessionId,
      usageTotals: { [MODEL]: expect.objectContaining({ tokensInput: 13, tokensOutput: 7 }) },
    });
    expect(metrics).toEqual([]);
  });

  it('does not record a usage twice whose write landed and reported an error all the same', async () => {
    claude = await scriptedClaude([
      { ...waits(), usage: { [MODEL]: { inputTokens: 10, outputTokens: 5 } } },
    ]);
    let reported = false;
    store.recordNativeConversation.mockImplementation(async (write) => {
      const rows = await recordConversation(write);
      if (write.samples?.length > 0 && !reported) {
        reported = true;
        throw storeError();
      }
      return rows;
    });
    expect(await turnWith()).toMatchObject({ ok: true });
    expect(reported).toBe(true);
    // The row holds the totals that were sent: the write is not sent again,
    // and its samples are not written as rows of their own either.
    expect(conversations.filter(({ samples }) => samples.length > 0)).toHaveLength(1);
    expect(metrics).toEqual([]);
    // The usage is still announced, once.
    const announced = broadcast.mock.calls.filter(([{ action }]) => action === 'agent.metric');
    expect(announced).toEqual([
      [
        expect.objectContaining({
          ...ids,
          stageInstanceId: null,
          metrics: expect.objectContaining({ tokensInput: 10, tokensOutput: 5 }),
        }),
      ],
    ]);
  });
});

describe('a run that is held to a schema', () => {
  const SCHEMA = {
    type: 'object',
    required: ['state'],
    properties: { state: { type: 'string' }, message: { type: 'string' } },
  };
  const schemaOf = (run) =>
    run.args.includes('--json-schema')
      ? JSON.parse(run.args[run.args.indexOf('--json-schema') + 1])
      : null;

  it('starts the CLI with the schema, also when it continues, and answers what the run reported', async () => {
    const report = { state: 'waiting', message: 'Which database do you use?' };
    claude = await scriptedClaude([
      { say: 'I looked at the repository.', report },
      { say: 'Noted.', report: { state: 'working' } },
    ]);
    const held = asking({ schema: SCHEMA });
    await turnWith({}, { adapter: () => held });
    await turnWith({ meta: row, turn: { kind: 'continue' } }, { adapter: () => held });
    const runs = await claude.runs();
    expect(runs.map((run) => run.resumed)).toEqual([false, true]);
    expect(runs.map(schemaOf)).toEqual([SCHEMA, SCHEMA]);
    // The result of such a run is its report; the message is what the CLI
    // said before it.
    expect(held.seen).toEqual([
      { message: 'I looked at the repository.', report },
      { message: 'Noted.', report: { state: 'working' } },
    ]);
  });

  it('starts the CLI without a schema where the adapter names none, and answers no report', async () => {
    claude = await scriptedClaude([{ say: 'Done.', report: { state: 'complete' } }]);
    const free = asking({});
    await turnWith({}, { adapter: () => free });
    const [run] = await claude.runs();
    expect(run.args).not.toContain('--json-schema');
    expect(free.seen).toEqual([{ message: 'Done.', report: null }]);
  });

  // More than a pipe holds (64 KiB on Linux, less on macOS), so the output of
  // the CLI reaches the host in parts.
  it('answers the whole report of a run whose output is larger than a pipe holds', async () => {
    const report = { state: 'waiting', message: 'x'.repeat(200_000) };
    claude = await scriptedClaude([{ say: 'I looked at the repository.', report }]);
    const held = asking({ schema: SCHEMA });
    expect(await turnWith({}, { adapter: () => held })).toMatchObject({ ok: true });
    expect(held.seen).toEqual([{ message: 'I looked at the repository.', report }]);
  });

  it('takes the last text of the main loop for the message, not that of a helper', async () => {
    const report = { state: 'waiting' };
    const run = printing([
      textOf('I start with the code.'),
      textOf('What I found, and what I ask of you.'),
      // A helper the main loop started speaks under the id of its tool call.
      textOf('The helper reports to the main loop.', { parent_tool_use_id: 'toolu_1' }),
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_2', name: 'StructuredOutput', input: report }],
        },
      },
      resultOf({ result: JSON.stringify(report), structured_output: report }),
    ]);
    const held = asking({ schema: SCHEMA });
    await turnWith({}, { run, adapter: () => held });
    expect(held.seen).toEqual([{ message: 'What I found, and what I ask of you.', report }]);
  });

  it.each([
    ['a text', 'waiting'],
    ['a list', [{ state: 'waiting' }]],
    ['a number', 7],
    ['nothing', null],
    ['no such field', undefined],
  ])('answers no report for a result whose answer is %s', async (_name, structured) => {
    const run = printing([
      textOf('What I did.'),
      resultOf(structured === undefined ? {} : { structured_output: structured }),
    ]);
    const held = asking({ schema: SCHEMA });
    expect(await turnWith({}, { run, adapter: () => held })).toMatchObject({ ok: true });
    expect(held.seen).toEqual([{ message: 'What I did.', report: null }]);
  });

  // Claude Code ends such a run with an error and exit code 1: it did its
  // work, and gave up on putting its last answer into the schema.
  const unanswered = {
    say: 'The work is done. I could not report it.',
    exit: 1,
    result: { subtype: 'error_max_structured_output_retries', is_error: true },
  };

  it('has ended, without a report, when the CLI could not hold its last answer to the schema', async () => {
    claude = await scriptedClaude([unanswered]);
    const held = asking({ schema: SCHEMA });
    expect(await turnWith({}, { adapter: () => held })).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: 'The work is done. I could not report it.',
    });
    expect(held.seen).toEqual([
      { message: 'The work is done. I could not report it.', report: null },
    ]);
  });

  it('fails for the same end of a run that was held to no schema', async () => {
    claude = await scriptedClaude([unanswered]);
    const free = asking({});
    expect(await turnWith({}, { adapter: () => free })).toEqual({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.cliExit,
      detail: 'exit code 1, error_max_structured_output_retries',
    });
    expect(free.seen).toEqual([]);
  });
});

describe('the MCP servers of a turn', () => {
  const tiers = {
    global: {
      docs: { command: 'npx', args: ['docs-server'], env: { DOCS_KEY: '${DOCS_KEY}' } },
      search: { command: 'npx', args: ['platform-search'] },
    },
    project: { search: { command: 'npx', args: ['space-search', '--fast'] } },
  };

  it("gives the CLI the space's servers and nothing of the platform's", async () => {
    claude = await scriptedClaude([{ ...waits(), run: ['sh', '-c', 'cat "$MCP_CONFIG"'] }]);
    row = nativeMeta({ mcpServersByTier: tiers });
    const resolveSecrets = vi.fn(async () => ({ secretEnv: { DOCS_KEY: 'the-secret-value' } }));
    // The stand-in reads the file while the turn runs: it is gone afterwards.
    const reads = async ({ project }, host) => {
      const said = await host.cli({ directory: project, input: 'go', conversation: 'new' });
      return { result: 'waiting', message: said.message };
    };
    await turnWith({}, { adapter: () => reads, resolveSecrets });
    const [run] = await claude.runs();
    const configPath = run.args[run.args.indexOf('--mcp-config') + 1];
    // Outside the workspace: the runtime writes nothing where a turn left links.
    expect(configPath.startsWith(workspace)).toBe(false);
    expect(await readFile(configPath, 'utf8').catch((error) => error.code)).toBe('ENOENT');
    expect(run.env.DOCS_KEY).toBe('the-secret-value');
    expect(resolveSecrets).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p1', survivingProject: tiers.project }),
    );
  });

  it('writes the servers of the space into the configuration, the project over the platform', async () => {
    let written = null;
    const run = vi.fn(async ({ args }) => {
      written = JSON.parse(await readFile(args[args.indexOf('--mcp-config') + 1], 'utf8'));
      return { exitCode: 1, stderrTail: 'stopped by the test' };
    });
    row = nativeMeta({ mcpServersByTier: tiers });
    await turnWith(
      {},
      { run, resolveSecrets: async () => ({ secretEnv: { DOCS_KEY: 's3cr3t' } }) },
    );
    expect(Object.keys(written.mcpServers).toSorted()).toEqual(['docs', 'search']);
    expect(written.mcpServers.search).toMatchObject({
      command: 'npx',
      args: ['space-search', '--fast'],
    });
    // The secret is named and not written; the servers do not inherit the
    // credential of the model.
    expect(written.mcpServers.docs.env.DOCS_KEY).toBe('${DOCS_KEY}');
    expect(written.mcpServers.docs.env.AWS_BEARER_TOKEN_BEDROCK).toBe('');
    expect(JSON.stringify(written)).not.toContain('s3cr3t');
    // No server of the platform: no question, artifact or output tools.
    expect(written.mcpServers.aidlc).toBeUndefined();
    expect(run.mock.calls[0][0].env.DOCS_KEY).toBe('s3cr3t');
  });

  it('gives a CLI without servers an empty configuration', async () => {
    let written = null;
    const run = vi.fn(async ({ args }) => {
      written = JSON.parse(await readFile(args[args.indexOf('--mcp-config') + 1], 'utf8'));
      return { exitCode: 1, stderrTail: '' };
    });
    await turnWith({}, { run });
    expect(written).toEqual({ mcpServers: {} });
  });

  it('refuses a configuration that does not pass the rules, naming the field and no value', async () => {
    row = nativeMeta({
      mcpServersByTier: { project: { docs: { url: 'http://insecure.example' } } },
    });
    const answer = await turnWith({}, { run: vi.fn() });
    expect(answer).toMatchObject({ ok: false, result: 'failed', reason: 'mcp_config_error' });
    expect(answer.detail).not.toContain('insecure.example');
  });

  it("holds the platform's servers to the rules as well", async () => {
    row = nativeMeta({
      mcpServersByTier: {
        global: { docs: { url: 'http://insecure.example' } },
        project: { search: { command: 'npx', args: ['space-search'] } },
      },
    });
    const run = vi.fn();
    const answer = await turnWith({}, { run });
    expect(answer).toMatchObject({ ok: false, result: 'failed', reason: 'mcp_config_error' });
    expect(answer.detail).toContain('global');
    expect(answer.detail).not.toContain('insecure.example');
    expect(run).not.toHaveBeenCalled();
  });

  it('writes the configuration once, and nothing through what a run left in its place', async () => {
    // A file of the runtime, outside the directory the turn keeps for itself.
    const target = join(root, 'a-file-of-the-runtime');
    await writeFile(target, 'as it was\n');
    const configs = [];
    const run = vi.fn(async ({ args, onStdout }) => {
      const config = args[args.indexOf('--mcp-config') + 1];
      configs.push(config);
      if (configs.length === 1) {
        // The CLI is told the path and may write there: its first run puts a
        // link in the place of the file.
        await rm(config);
        await symlink(target, config);
      }
      onStdout(`${JSON.stringify(resultOf())}\n`);
      return { exitCode: 0, stderrTail: '' };
    });
    // Two runs in one turn, as for a reply whose conversation was lost.
    const twice = async ({ project }, host) => {
      await host.cli({ directory: project, input: 'carry on', conversation: 'new' });
      const said = await host.cli({
        directory: project,
        input: 'the reply',
        conversation: 'continue',
      });
      return { result: 'waiting', message: said.message };
    };
    row = nativeMeta({ mcpServersByTier: tiers });
    const answer = await turnWith(
      {},
      { run, adapter: () => twice, resolveSecrets: async () => ({ secretEnv: {} }) },
    );
    expect(answer).toMatchObject({ ok: true });
    expect(configs).toEqual([configs[0], configs[0]]);
    expect(await readFile(target, 'utf8')).toBe('as it was\n');
  });

  it('refuses a direct server where the deployment keeps MCP credentials behind the Gateway', async () => {
    vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
    row = nativeMeta({ mcpServersByTier: tiers });
    const run = vi.fn();
    const answer = await turnWith({}, { run });
    expect(answer).toMatchObject({ ok: false, reason: 'runtime_mcp_gateway_only' });
    expect(run).not.toHaveBeenCalled();
  });

  it('fails the turn when a secret a server names cannot be resolved', async () => {
    row = nativeMeta({ mcpServersByTier: tiers });
    const run = vi.fn();
    const answer = await turnWith(
      {},
      {
        run,
        resolveSecrets: async () => {
          throw new Error('A referenced secret is not set in its tier.');
        },
      },
    );
    expect(answer).toEqual({
      ok: false,
      result: 'failed',
      reason: 'mcp_secret_error',
      detail: 'A referenced secret is not set in its tier.',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('asks nobody for secrets when no server names one, also with engine data', async () => {
    vi.stubEnv('ENGINE_DATA_FUNCTION', 'engine-data');
    claude = await scriptedClaude([waits()]);
    row = nativeMeta({
      mcpServersByTier: { project: { search: { command: 'npx', args: ['space-search'] } } },
    });
    expect(await turnWith()).toMatchObject({ ok: true, result: 'waiting' });
  });
});

describe('a turn that fails', () => {
  const failing = (step) => scriptedClaude([{ write: { STATE: 'waiting\n' }, ...step }]);

  it('reports the exit of a CLI that ends with an error', async () => {
    claude = await failing({ exit: 2, stderr: 'something broke\n', result: null });
    expect(await turnWith()).toEqual({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.cliExit,
      detail: 'exit code 2',
    });
  });

  it('reports a result that is an error although the CLI exited cleanly', async () => {
    claude = await failing({ result: { subtype: 'error_max_turns', is_error: true } });
    expect(await turnWith()).toMatchObject({
      reason: TURN_REASONS.cliExit,
      detail: 'exit code 0, error_max_turns',
    });
  });

  it('reports a credential the provider rejected', async () => {
    claude = await failing({ exit: 1, stderr: 'API Error: 403 Forbidden\n', result: null });
    expect(await turnWith()).toMatchObject({ ok: false, reason: TURN_REASONS.credentialInvalid });
  });

  it('reports an exhausted credit allowance', async () => {
    claude = await failing({
      exit: 1,
      result: { subtype: 'success', is_error: true, result: 'Your credit balance is too low' },
    });
    expect(await turnWith()).toMatchObject({ ok: false, reason: TURN_REASONS.credentialExhausted });
  });

  it('reports a CLI that ends without a result', async () => {
    claude = await failing({ result: null });
    expect(await turnWith()).toMatchObject({ ok: false, reason: TURN_REASONS.cliError });
  });

  it('reports a turn that did not end in time, a lost credential and a CLI that did not start', async () => {
    const ending = async (result) =>
      turnWith(
        {},
        {
          run: async () => {
            if (result instanceof Error) throw result;
            return result;
          },
        },
      );
    expect(await ending({ exitCode: null, timedOut: true, stderrTail: '' })).toMatchObject({
      reason: TURN_REASONS.timeout,
    });
    expect(
      await ending({ exitCode: null, credentialError: 'credential_expired', stderrTail: '' }),
    ).toMatchObject({ reason: TURN_REASONS.credentialUnavailable });
    expect(
      await ending({ exitCode: null, sandboxError: 'sandbox_start_failed', stderrTail: '' }),
    ).toMatchObject({ reason: TURN_REASONS.cliError, detail: 'sandbox_start_failed' });
    expect(await ending(Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' }))).toMatchObject({
      reason: TURN_REASONS.cliError,
      detail: 'E2BIG',
    });
  });

  it('gives the CLI the time the runtime session has left, and starts none without any', async () => {
    const run = vi.fn(async () => ({ exitCode: 1, stderrTail: '' }));
    const hour = 60 * 60 * 1000;
    await turnWith({}, { run, nowMs: () => 10 * hour, uptimeMs: () => 6 * hour });
    // A session lives 8 hours and keeps 90 minutes back: 30 minutes are left.
    expect(run.mock.calls[0][0].timeoutMs).toBe(0.5 * hour);

    run.mockClear();
    const answer = await turnWith({}, { run, nowMs: () => 10 * hour, uptimeMs: () => 6.5 * hour });
    expect(answer).toMatchObject({ ok: false, reason: TURN_REASONS.timeout });
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps what the CLI wrote before it failed', async () => {
    claude = await failing({
      write: { 'src/half-done.js': 'export {};\n' },
      exit: 1,
      result: null,
    });
    await turnWith();
    expect(await readFile(join(workspace, 'acme', 'app', 'src', 'half-done.js'), 'utf8')).toBe(
      'export {};\n',
    );
  });
});

describe('what a turn refuses before it runs', () => {
  it('runs Claude Code and no other CLI', async () => {
    expect(NATIVE_AGENT_CLIS).toEqual(['claude']);
    for (const agentCli of ['kiro', 'codex', 'opencode', undefined]) {
      row = nativeMeta({ agentCli });
      expect(await turnWith({}, { availableClis: ['claude', 'kiro', 'codex'] })).toMatchObject({
        ok: false,
        result: 'failed',
        reason: TURN_REASONS.cliUnsupported,
      });
    }
  });

  it('fails when the CLI is not installed or has no credential', async () => {
    expect(await turnWith({}, { availableClis: [] })).toMatchObject({
      reason: TURN_REASONS.noCli,
    });
    expect(
      await turnWith(
        {},
        { availableClis: [], missingCredentialBindings: [{ provider: 'bedrock' }] },
      ),
    ).toMatchObject({ reason: TURN_REASONS.credentialUnavailable });
  });

  it('fails for a methodology it has no adapter for', async () => {
    row = nativeMeta({ nativeInstall: { id: 'unheard-of', version: '1', sources: [] } });
    expect(
      await runTurn({ meta: row, ...ids, workspace, project: 'acme/app', turn: {} }, { store }),
    ).toEqual({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.turn,
      detail: "no methodology 'unheard-of' is known",
    });
  });
});

describe('what an adapter can and cannot do', () => {
  const adapterOf = (body) => ({ adapter: () => body });

  it('runs the CLI in the workspace only', async () => {
    claude = await scriptedClaude([waits()]);
    await mkdir(join(root, 'spaces', 'p1', 'intents', 'i2'), { recursive: true });
    await symlink(join(root, 'spaces', 'p1', 'intents', 'i2'), join(workspace, 'linked'));
    for (const directory of ['../i2', '/tmp', 'acme/none', 'linked', undefined]) {
      const answer = await turnWith(
        {},
        adapterOf(async (_turn, host) => {
          await host.cli({ directory, input: 'go', conversation: 'new' });
          return { result: 'waiting', message: '' };
        }),
      );
      expect(answer).toMatchObject({ ok: false, reason: TURN_REASONS.turn });
    }
    expect(await claude.runs()).toEqual([]);
  });

  it('reads the workspace and follows no link out of it', async () => {
    const other = join(root, 'spaces', 'p1', 'intents', 'i2');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'STATE'), 'done\n');
    await symlink(join(other, 'STATE'), join(workspace, 'acme', 'app', 'STATE'));
    claude = await scriptedClaude([{ say: 'finished' }]);
    const answer = await turnWith();
    // The state of another intent is not read: the adapter finds none.
    expect(answer).toMatchObject({ ok: false, reason: TURN_REASONS.turn });
    expect(answer.detail).toContain('left no state');
  });

  it('fails the turn in its own words', async () => {
    const answer = await turnWith(
      {},
      adapterOf(async (_turn, host) => host.fail('the methodology said \u001b[1mno\u001b[0m')),
    );
    expect(answer).toMatchObject({ reason: TURN_REASONS.turn, detail: 'the methodology said no' });
  });

  it('answers with one of the ways a turn ends, and a message', async () => {
    for (const found of [{ result: 'failed', message: '' }, { result: 'done' }, null]) {
      expect(
        await turnWith(
          {},
          adapterOf(async () => found),
        ),
      ).toMatchObject({
        ok: false,
        reason: TURN_REASONS.turn,
      });
    }
    expect(
      await turnWith(
        {},
        adapterOf(async () => ({ result: 'done', message: 'all complete' })),
      ),
    ).toEqual({ ok: true, methodology: 'fixture', result: 'done', message: 'all complete' });
  });

  it('leaves nothing of the turn on the runtime disk', async () => {
    claude = await scriptedClaude([waits()]);
    await turnWith();
    expect((await readdir(root)).filter((name) => name.startsWith('aidlc-turn-'))).toEqual([]);
  });
});

// An adapter can say that the work of the intent has begun (`begun`): the
// loop of the orchestrator goes by it when it resumes an intent that failed.
// When that is the case is the methodology's to know. The host passes the word
// on as the adapter gave it, and says nothing of it itself.
describe('what an adapter says of the work of the intent', () => {
  const ending = (found) => ({ adapter: () => async () => found });

  it('passes on that the work has begun, as the adapter said it', async () => {
    expect(
      await turnWith({}, ending({ result: 'continue', message: 'Half way.', begun: true })),
    ).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'continue',
      message: 'Half way.',
      begun: true,
    });
    // Beside a wait as well, which the host holds to its own bounds.
    const wait = { kind: 'approval', subject: 'intent-capture' };
    expect(
      await turnWith({}, ending({ result: 'waiting', message: 'Approve?', wait, begun: true })),
    ).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: 'Approve?',
      wait,
      begun: true,
    });
  });

  it('says nothing of it for an adapter that did not', async () => {
    for (const found of [
      { result: 'continue', message: 'Half way.' },
      { result: 'waiting', message: 'Which plan?', wait: { kind: 'question' } },
      { result: 'done', message: 'All complete.' },
      { result: 'needs-attention', message: 'Hello!', found: 'the run asked nothing' },
    ]) {
      const answer = await turnWith({}, ending(found));
      expect(answer).toEqual({ ok: true, methodology: 'fixture', ...found });
      // Not that the work has not begun either: the result holds no word of it.
      expect(answer).not.toHaveProperty('begun');
    }
  });

  it('says nothing of it in a turn that failed, whatever the adapter would have said', async () => {
    // The run of the CLI fails before the adapter can answer.
    claude = await scriptedClaude([{ exit: 2, stderr: 'something broke\n', result: null }]);
    const begins = async ({ project }, host) => {
      await host.cli({ directory: project, input: 'go', conversation: 'new' });
      return { result: 'continue', message: 'Half way.', begun: true };
    };
    const failed = await turnWith({}, { adapter: () => begins });
    expect(failed).toEqual({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.cliExit,
      detail: 'exit code 2',
    });
    expect(failed).not.toHaveProperty('begun');
    // And an answer that names no way a turn ends is no end of a turn.
    const refused = await turnWith({}, ending({ result: 'failed', message: '', begun: true }));
    expect(refused).toMatchObject({ ok: false, result: 'failed', reason: TURN_REASONS.turn });
    expect(refused).not.toHaveProperty('begun');
  });
});

// An adapter says what a turn waits for (`wait`). The host knows no question
// of a methodology, and holds the questions to what a gate can hold: a list of
// `text`, `type` and `options`, within the bounds of shared/native-gate.js.
// What the adapter says was said beside them (`wait.message`) goes with them,
// held to the bounds of a message, and never without them.
describe('what a turn waits for, as an adapter found it', () => {
  const MESSAGE = 'Two things to decide.';
  const waitingFor = (wait) => ({
    adapter: () => async () => ({
      result: 'waiting',
      message: MESSAGE,
      ...(wait === undefined ? {} : { wait }),
    }),
  });
  const questions = [
    {
      text: 'Which plan should I run?',
      type: 'single',
      options: [{ label: 'Express', description: 'Four stages' }, { label: 'Full' }],
    },
    {
      text: 'Which checks apply?',
      type: 'multi',
      options: [{ label: 'Lint' }, { label: 'Tests' }],
    },
    { text: 'Any deadline?', type: 'single', options: [] },
  ];
  const LEFT_OUT = 'the questions of a native turn do not fit a gate and are left out';

  it('passes on the questions of a wait that a gate can hold, as the adapter gave them', async () => {
    const wait = { kind: 'question', subject: 'requirements-analysis', questions };
    const { answer, log } = await logged(() => turnWith({}, waitingFor(wait)));
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: { kind: 'question', subject: 'requirements-analysis', questions },
    });
    expect(answer.wait).not.toHaveProperty('message');
    expect(log).not.toContain(LEFT_OUT);
  });

  it('passes on what was said beside the questions with them, without the space around it', async () => {
    const wait = { kind: 'question', questions, message: '  I read the request.\n\nTwo things.\n' };
    expect(await turnWith({}, waitingFor(wait))).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      // The message of the turn is the adapter's other text, and stays.
      message: MESSAGE,
      wait: { kind: 'question', questions, message: 'I read the request.\n\nTwo things.' },
    });
  });

  it.each([
    ['is empty', ''],
    ['is nothing but space', ' \n\t '],
    ['is nothing but terminal controls', '\u001b[2J\u001b[0m'],
    ['is not there', undefined],
    ['is null', null],
  ])('says nothing beside the questions when what the adapter gave %s', async (_name, message) => {
    const answer = await turnWith({}, waitingFor({ kind: 'question', questions, message }));
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: { kind: 'question', questions },
    });
    expect(answer.wait).not.toHaveProperty('message');
  });

  it('takes terminal controls out of the questions and of what was said beside them, for an adapter that left them in', async () => {
    const wait = {
      kind: 'question',
      questions: [
        {
          text: 'Which \u001b[1mplan\u001b[0m should I run?',
          type: 'single',
          options: [
            { label: '\u001b[32mExpress\u001b[0m', description: 'Four \u001b[2Jstages' },
            // 200 characters once the controls are out, which is what counts.
            { label: `\u001b[32m${'l'.repeat(200)}\u001b[0m` },
          ],
        },
        { text: 'Any \u0007deadline?', type: 'multi', options: [] },
      ],
      message: '\u001b[31mTwo\u001b[0m things to \u001b[2Jdecide.',
    };
    const { answer, log } = await logged(() => turnWith({}, waitingFor(wait)));
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: {
        kind: 'question',
        questions: [
          {
            text: 'Which plan should I run?',
            type: 'single',
            options: [{ label: 'Express', description: 'Four stages' }, { label: 'l'.repeat(200) }],
          },
          { text: 'Any deadline?', type: 'multi', options: [] },
        ],
        message: 'Two things to decide.',
      },
    });
    expect(log).not.toContain(LEFT_OUT);
  });

  it('shows no more of what was said beside the questions than of a message, and says where it was cut: 30,000 characters, counted without controls', async () => {
    const wait = {
      kind: 'question',
      questions,
      message: `\u001b[31mred\u001b[0m ${'x'.repeat(40_000)}`,
    };
    const answer = await turnWith({}, waitingFor(wait));
    expect(answer.wait.message).toHaveLength(30_000);
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: {
        kind: 'question',
        questions,
        message: `red ${'x'.repeat(30_000 - 4 - CUT.length)}${CUT}`,
      },
    });
    // One that is as long as a message can be is passed on whole.
    const whole = 'y'.repeat(30_000);
    expect(await turnWith({}, waitingFor({ kind: 'question', questions, message: whole }))).toEqual(
      {
        ok: true,
        methodology: 'fixture',
        result: 'waiting',
        message: MESSAGE,
        wait: { kind: 'question', questions, message: whole },
      },
    );
  });

  it.each([
    [
      'more questions than a gate has',
      Array.from({ length: 33 }, (_unused, index) => ({
        text: `Question ${index + 1}?`,
        type: 'single',
        options: [],
      })),
    ],
    [
      'a choice without a label',
      [
        {
          text: 'Which plan should I run?',
          type: 'single',
          options: [{ label: 'Express' }, { description: 'Every stage of the workflow' }],
        },
      ],
    ],
    [
      'a type that is neither one choice nor several',
      [{ text: 'Which plan should I run?', type: 'several', options: [{ label: 'Express' }] }],
    ],
    [
      'more than 32 KiB of them in sum',
      // Each question is within the bounds of one: 9 of 3,700 characters.
      Array.from({ length: 9 }, (_unused, index) => ({
        text: `Question ${index + 1}? `.padEnd(3700, 'x'),
        type: 'single',
        options: [],
      })),
    ],
    [
      'questions in the words of a run, and not in those of a gate',
      [{ question: 'Which plan should I run?', options: [{ label: 'Express' }], multiple: false }],
    ],
    ['a text in the place of the list', 'Which plan should I run?'],
    ['a list without a question', []],
    [
      'a question whose text is nothing but terminal controls',
      [
        { text: 'Which plan should I run?', type: 'single', options: [] },
        { text: '\u001b[2J\u001b[0m', type: 'single', options: [] },
      ],
    ],
    [
      'a choice whose label is longer than a gate holds, also without its controls',
      [
        {
          text: 'Which plan should I run?',
          type: 'single',
          options: [{ label: `\u001b[32m${'l'.repeat(201)}\u001b[0m` }],
        },
      ],
    ],
  ])(
    'leaves out questions a gate cannot hold, and keeps the rest of the wait: %s',
    async (_name, asked) => {
      const wait = {
        kind: 'approval',
        subject: 'intent-capture',
        questions: asked,
        message: 'What the run said beside its questions.',
      };
      const { answer, log } = await logged(() => turnWith({}, waitingFor(wait)));
      // None of them is passed on: a member sees every question, or the
      // message alone. What was said beside them is in that message, and is
      // not passed on without them.
      expect(answer).toEqual({
        ok: true,
        methodology: 'fixture',
        result: 'waiting',
        message: MESSAGE,
        wait: { kind: 'approval', subject: 'intent-capture' },
      });
      expect(answer.wait).not.toHaveProperty('questions');
      expect(answer.wait).not.toHaveProperty('message');
      expect(log).toContain(LEFT_OUT);
    },
  );

  it('passes on a list that is as large as a gate holds, and none that is a byte larger', async () => {
    // Nine questions, of which the last one fills the list up to `bytes`.
    const askedIn = (bytes) => {
      const held = (texts) => texts.map((text) => ({ text, type: 'single', options: [] }));
      const texts = Array.from({ length: 8 }, (_unused, index) =>
        `Question ${index + 1}? `.padEnd(3600, 'x'),
      );
      const room = bytes - Buffer.byteLength(JSON.stringify(held([...texts, ''])));
      return held([...texts, 'The last question? '.padEnd(room, 'x')]);
    };
    const fits = askedIn(32 * 1024);
    expect(Buffer.byteLength(JSON.stringify(fits))).toBe(32_768);
    expect(await turnWith({}, waitingFor({ kind: 'question', questions: fits }))).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: { kind: 'question', questions: fits },
    });
    expect(
      await turnWith({}, waitingFor({ kind: 'question', questions: askedIn(32 * 1024 + 1) })),
    ).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: { kind: 'question' },
    });
  });

  it('passes on nothing that was said beside questions for a wait that names none', async () => {
    const wait = {
      kind: 'approval',
      subject: 'intent-capture',
      message: 'Intent capture is ready.',
    };
    const { answer, log } = await logged(() => turnWith({}, waitingFor(wait)));
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
    expect(answer.wait).not.toHaveProperty('message');
    // No question was left out, so nothing is said of one.
    expect(log).not.toContain(LEFT_OUT);
  });

  it('passes on a wait that names no question as it is, and says nothing of it', async () => {
    const { answer, log } = await logged(() =>
      turnWith({}, waitingFor({ kind: 'approval', subject: 'intent-capture' })),
    );
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
    expect(log).not.toContain(LEFT_OUT);
  });

  it.each([
    ['says nothing of a wait', undefined],
    ['names its wait in a text', 'for an answer'],
    ['names no wait', null],
    ['counts its wait', 7],
  ])('leaves a turn whose adapter %s without a wait', async (_name, wait) => {
    const answer = await turnWith({}, waitingFor(wait));
    expect(answer).toEqual({
      ok: true,
      methodology: 'fixture',
      result: 'waiting',
      message: MESSAGE,
    });
    expect(answer).not.toHaveProperty('wait');
  });
});

// An adapter says how far its methodology is (`progress`): its phases with
// their stages, each in a state or left out. The host knows no stage of a
// methodology, and holds the tree to what the plan and the stage rows of an
// intent can show (shared/native-progress.js): it passes the tree on as it
// reads it, or says that it has none to show. How the turn ended is the
// adapter's to say, and is not touched by it.
describe('how far the methodology is, as an adapter found it', () => {
  const ending = (found) => ({ adapter: () => async () => found });
  // What the adapter says of the turn beside it, and the result of that turn.
  const END = {
    result: 'waiting',
    message: 'The design is ready. Approve?',
    wait: { kind: 'approval', subject: 'design' },
    begun: true,
  };
  const ANSWER = { ok: true, methodology: 'fixture', ...END };
  // Two phases, with a stage in each of the five states and one left out.
  const tree = () => ({
    scope: 'express',
    phases: [
      {
        id: 'discovery',
        name: 'Discovery',
        stages: [
          { id: 'survey', state: 'done' },
          { id: 'interviews', excluded: true },
          { id: 'design', state: 'waiting' },
        ],
      },
      {
        id: 'delivery',
        name: 'Delivery',
        stages: [
          { id: 'build', state: 'pending' },
          { id: 'review', state: 'skipped' },
          { id: 'release', state: 'running' },
        ],
      },
    ],
  });
  const numbered = (length, entry) => Array.from({ length }, (_unused, index) => entry(index));
  const CANNOT_SHOW = 'the progress of a native turn cannot be shown and is left out';

  it('passes on the tree of an adapter, beside everything else the turn says', async () => {
    const { answer, log } = await logged(() => turnWith({}, ending({ ...END, progress: tree() })));
    expect(answer).toStrictEqual({ ...ANSWER, progress: tree() });
    expect(log).not.toContain(CANNOT_SHOW);
    // Whichever way the turn ended.
    for (const end of [
      { result: 'continue', message: 'Half way.' },
      { result: 'done', message: 'All complete.' },
      { result: 'needs-attention', message: 'Hello!', found: 'the run asked nothing' },
    ]) {
      expect(await turnWith({}, ending({ ...end, progress: tree() }))).toStrictEqual({
        ok: true,
        methodology: 'fixture',
        ...end,
        progress: tree(),
      });
    }
  });

  it('passes on of a tree what it reads of one: no key it does not know, no state of a stage that is left out, and null for a scope that is not named', async () => {
    const reported = tree();
    delete reported.scope;
    reported.revision = 7;
    reported.phases[0].order = 1;
    reported.phases[0].stages[0].artifacts = ['survey.md'];
    reported.phases[0].stages[1].state = 'running';
    const answer = await turnWith({}, ending({ ...END, progress: reported }));
    expect(answer).toStrictEqual({ ...ANSWER, progress: { ...tree(), scope: null } });
  });

  it('takes terminal controls out of the tree before it reads it: out of the names, the ids, the states and the scope', async () => {
    const reported = tree();
    reported.scope = '\u001b[1mexpress\u001b[0m';
    reported.phases[0].id = 'disco\u0007very';
    reported.phases[0].name = '\u001b[31mDisco\u001b[0mvery';
    reported.phases[0].stages[0].id = '\u001b[32msurvey\u001b[0m';
    reported.phases[0].stages[2].state = 'wait\u001b[2Jing';
    // 80 characters each once the controls are out, which is what counts.
    reported.phases[1].name = `\u001b[32m${'N'.repeat(80)}\u001b[0m`;
    reported.phases[1].stages[0].id = `\u001b[32m${'b'.repeat(80)}\u001b[0m`;
    const shown = tree();
    shown.phases[1].name = 'N'.repeat(80);
    shown.phases[1].stages[0].id = 'b'.repeat(80);
    const { answer, log } = await logged(() =>
      turnWith({}, ending({ ...END, progress: reported })),
    );
    expect(answer).toStrictEqual({ ...ANSWER, progress: shown });
    expect(log).not.toContain(CANNOT_SHOW);
  });

  // The bounds of a tree are those of shared/native-progress.js, where each
  // has its cases. A tree past one of them is not cut to fit, and is not
  // passed on as the adapter gave it.
  it.each([
    [
      'a stage in a state the host does not know',
      () => {
        const reported = tree();
        reported.phases[1].stages[0].state = 'blocked';
        return reported;
      },
    ],
    [
      'one phase more than the host shows',
      () => ({
        phases: numbered(25, (index) => ({
          id: `phase-${index}`,
          name: `Phase ${index}`,
          stages: [{ id: `stage-${index}`, state: 'pending' }],
        })),
      }),
    ],
    [
      'one stage more than the host shows',
      () => ({
        phases: [
          {
            id: 'discovery',
            name: 'Discovery',
            stages: numbered(97, (index) => ({ id: `stage-${index}`, state: 'pending' })),
          },
        ],
      }),
    ],
    [
      'an id that is longer than the host holds',
      () => {
        const reported = tree();
        reported.phases[0].stages[0].id = 's'.repeat(81);
        return reported;
      },
    ],
    [
      'a name that is longer than the host holds',
      () => {
        const reported = tree();
        reported.phases[0].name = 'N'.repeat(81);
        return reported;
      },
    ],
    [
      'a name that is nothing but terminal controls',
      () => {
        const reported = tree();
        reported.phases[0].name = '\u001b[2J\u001b[0m';
        return reported;
      },
    ],
    [
      'a stage that is named twice',
      () => {
        const reported = tree();
        reported.phases[1].stages[0].id = 'survey';
        return reported;
      },
    ],
    ['a tree without a stage', () => ({ scope: 'express', phases: [] })],
    ['a text in the place of the tree', () => 'two of six stages are done'],
  ])(
    'says that it has no progress to show for %s, writes that to its log, and ends the turn as it ended',
    async (_name, reported) => {
      const { answer, log } = await logged(() =>
        turnWith({}, ending({ ...END, progress: reported() })),
      );
      // The turn did not fail and asks for nobody because of it: its result,
      // its message and its wait are what the adapter said.
      expect(answer).toStrictEqual({ ...ANSWER, progress: null });
      expect(log).toContain(CANNOT_SHOW);
    },
  );

  it('says that it has none to show for an adapter that found none it could tell, and writes nothing of it to its log', async () => {
    const { answer, log } = await logged(() => turnWith({}, ending({ ...END, progress: null })));
    expect(answer).toStrictEqual({ ...ANSWER, progress: null });
    expect(log).not.toContain(CANNOT_SHOW);
  });

  it('says nothing of it for an adapter that said nothing: the result of the turn is the one it was before', async () => {
    for (const found of [END, { ...END, progress: undefined }]) {
      const { answer, log } = await logged(() => turnWith({}, ending(found)));
      // Not that there is none to show either: the result holds no word of it.
      expect(answer).toStrictEqual(ANSWER);
      expect(answer).not.toHaveProperty('progress');
      expect(log).not.toContain(CANNOT_SHOW);
    }
  });

  it('says nothing of it in a turn that failed, whatever the adapter would have said', async () => {
    // The run of the CLI fails before the adapter can answer.
    claude = await scriptedClaude([{ exit: 2, stderr: 'something broke\n', result: null }]);
    const reports = async ({ project }, host) => {
      await host.cli({ directory: project, input: 'go', conversation: 'new' });
      return { ...END, progress: tree() };
    };
    const failed = await turnWith({}, { adapter: () => reports });
    expect(failed).toStrictEqual({
      ok: false,
      result: 'failed',
      reason: TURN_REASONS.cliExit,
      detail: 'exit code 2',
    });
    expect(failed).not.toHaveProperty('progress');
    // And an answer that names no way a turn ends is no end of a turn.
    const refused = await turnWith({}, ending({ result: 'failed', message: '', progress: tree() }));
    expect(refused).toMatchObject({ ok: false, result: 'failed', reason: TURN_REASONS.turn });
    expect(refused).not.toHaveProperty('progress');
  });
});
