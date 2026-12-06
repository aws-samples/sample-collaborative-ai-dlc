// A native intent of AI-DLC, turn by turn, through the command and the real
// adapter. The model is scripted: a stand-in for Claude Code leaves, at the end
// of each run, the records AI-DLC 2.11.5 had left at that point of a real run
// (fixtures/aidlc-records), and says what the script gives it.
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeTurn } from '../commands/native-turn.js';
import { scriptedClaude } from './helpers/scripted-claude.js';

const records = fileURLToPath(new URL('./fixtures/aidlc-records', import.meta.url));
const ids = { projectId: 'p1', intentId: 'i1', executionId: 'i1' };
const fakeToken = ['fixture', 'bearer', 'token', '5c2e'].join('-');

// The records of a fixture, as files for the stand-in to write.
const recordsOf = async (name) => {
  const root = join(records, name);
  const files = {};
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else files[relative(root, file)] = await readFile(file, 'utf8');
    }
  };
  await visit(root);
  return files;
};

let root;
let workspace;
let claude;
let row;
// The records the primary checkout holds before a turn.
const checkoutHolds = async (files) => {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(workspace, 'acme', 'app', file)), { recursive: true });
    await writeFile(join(workspace, 'acme', 'app', file), text);
  }
};
const store = {
  getExecution: vi.fn(async () => row),
  appendOutput: vi.fn(async (output) => ({ ...output, seq: 1, timestamp: 'now' })),
  recordMetric: vi.fn(async () => ({ metricId: 'm' })),
  recordNativeConversation: vi.fn(async ({ conversation }) => {
    row = { ...row, nativeConversation: structuredClone(conversation) };
    return [];
  }),
};
const turn = (requested) =>
  nativeTurn(
    { ...ids, turn: requested },
    {
      store,
      root,
      storageAvailable: async () => true,
      // The cover of the scope needs bubblewrap; the image fixture proves it.
      enterScope: (_ids, operation) => operation(),
      env: { AWS_BEARER_TOKEN_BEDROCK: fakeToken, AWS_REGION: 'us-east-1' },
      availableClis: ['claude'],
      temporary: root,
    },
  );

beforeEach(async () => {
  // As the system names it: the stand-in records the directory it runs in with
  // every link resolved (native-turn.test.js).
  root = await realpath(await mkdtemp(join(tmpdir(), 'native-turn-aidlc-')));
  workspace = join(root, 'spaces', 'p1', 'intents', 'i1');
  await mkdir(join(workspace, 'acme', 'app', '.git'), { recursive: true });
  row = {
    ...ids,
    engine: 'native',
    status: 'RUNNING',
    title: 'Add a health endpoint',
    prompt: 'Add GET /health to the HTTP service in src/server.js, with a test.',
    agentCli: 'claude',
    cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
    repos: ['acme/app'],
    primaryRepo: 'acme/app',
    attachments: [
      { attachmentId: 'a1', filename: 'health-contract.md', mimeType: 'text/markdown', s3Key: 'k' },
    ],
    nativeWorkspace: { repos: [{ repo: 'acme/app', startCommit: null }] },
    nativeInstall: { id: 'aidlc', version: '2.11.5', sources: [] },
  };
  vi.clearAllMocks();
});
afterEach(async () => {
  await claude?.remove();
  await rm(root, { recursive: true, force: true });
});

describe('a native intent of AI-DLC, with a scripted model', () => {
  it('goes from the request to completion: a plan, a gate, work without a member, done', async () => {
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      { say: 'Intent capture is ready. Approve?', write: await recordsOf('gate') },
      { say: 'Reverse engineering is under way.', write: await recordsOf('in-progress') },
      { say: 'The workflow is complete.', write: await recordsOf('completed') },
    ]);

    // 1. The first turn starts AI-DLC with the member's request.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: "I'd run the express plan. Go ahead?",
      wait: { kind: 'question' },
    });
    // 2. The reply goes into the same conversation. AI-DLC stops at a gate.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
    // 3. The approval. The CLI stops with work left and nothing asked.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Reverse engineering is under way.',
    });
    // 4. A turn without a member carries on, to the end of the workflow.
    expect(await turn({ kind: 'continue' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
    });

    const runs = await claude.runs();
    expect(runs.map((run) => run.cwd)).toEqual(Array(4).fill(join(workspace, 'acme', 'app')));
    expect(runs.map((run) => run.prompt)).toEqual([
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
      '1',
      'Approve',
      '/aidlc',
    ]);
    // One conversation: started once, then continued by its id.
    expect(runs.map((run) => run.resumed)).toEqual([false, true, true, true]);
    expect(new Set(runs.map((run) => run.sessionId)).size).toBe(1);
    // Only the turn no member wrote is declared unattended to AI-DLC.
    expect(runs.map((run) => run.env.AIDLC_UNATTENDED)).toEqual([
      undefined,
      undefined,
      undefined,
      '1',
    ]);
    // Where the attachments are is said beside the request, in every run.
    for (const run of runs) {
      expect(run.args[run.args.indexOf('--append-system-prompt') + 1]).toContain(
        '- ../../.aidlc/references/a1-health-contract.md',
      );
    }
  });

  it('goes the same way with what each run reports of its end: the plan and its choices, a gate, work, done', async () => {
    const plan = {
      question: 'Which plan should I run?',
      options: [
        { label: 'Express', description: 'Intent capture, requirements, code, build and test' },
        { label: 'Full', description: 'Every stage of the workflow' },
      ],
      multiple: false,
    };
    const approval = {
      question: 'Approve the intent capture?',
      options: [{ label: 'Approve' }, { label: 'Request changes' }],
      multiple: false,
    };
    claude = await scriptedClaude([
      {
        say: 'I read the request.',
        report: { state: 'waiting', message: "I'd run the express plan.", questions: [plan] },
        write: await recordsOf('plan-question'),
      },
      {
        say: 'The artifact of intent capture is written.',
        report: { state: 'waiting', message: 'Intent capture is ready.', questions: [approval] },
        write: await recordsOf('gate'),
      },
      {
        say: 'I stop here for now.',
        report: { state: 'working', message: 'Reverse engineering is under way.' },
        write: await recordsOf('in-progress'),
      },
      // This run says more than the records of AI-DLC hold: it leaves them as
      // they were, with a stage in progress.
      { say: 'That is all.', report: { state: 'complete', message: 'Everything is done.' } },
      {
        say: 'That was the last stage.',
        report: { state: 'complete', message: 'The workflow is complete.' },
        write: await recordsOf('completed'),
      },
    ]);

    // 1. The plan is asked in the conversation, before a workflow exists: the
    //    report holds the question and its choices.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: [
        "I'd run the express plan.",
        '',
        '**Which plan should I run?**',
        '1. Express — Intent capture, requirements, code, build and test',
        '2. Full — Every stage of the workflow',
      ].join('\n'),
      wait: { kind: 'question', questions: [plan] },
    });
    // 2. The gate is the records': its stage, and that it is an approval.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: [
        'Intent capture is ready.',
        '',
        '**Approve the intent capture?**',
        '1. Approve',
        '2. Request changes',
      ].join('\n'),
      wait: { kind: 'approval', subject: 'intent-capture', questions: [approval] },
    });
    // 3. The run stops with work left and says so.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Reverse engineering is under way.',
    });
    // 4. A run that says the workflow is complete while its records still run
    //    has work left: only the records say that a workflow is done.
    expect(await turn({ kind: 'continue' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Everything is done.',
    });
    // 5. Now the records say so as well.
    expect(await turn({ kind: 'continue' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
    });

    const runs = await claude.runs();
    expect(runs.map((run) => run.prompt)).toEqual([
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
      '1',
      'Approve',
      '/aidlc',
      '/aidlc',
    ]);
    expect(runs.map((run) => run.resumed)).toEqual([false, true, true, true, true]);
    // Every run is told how to report its end and is held to the report, also
    // the ones that continue the conversation.
    for (const run of runs) {
      expect(run.args[run.args.indexOf('--append-system-prompt') + 1]).toContain(
        'The last answer of every run is a JSON object',
      );
      expect(JSON.parse(run.args[run.args.indexOf('--json-schema') + 1])).toMatchObject({
        type: 'object',
        required: ['state', 'message'],
        properties: { state: { enum: ['waiting', 'working', 'complete'] } },
      });
    }
  });

  it('starts new work in a repository that holds the finished workflow of earlier work', async () => {
    // The repository tracks the pointers of AI-DLC, so the checkout names a
    // workflow that is complete. The new one gets a directory of its own.
    await checkoutHolds(await recordsOf('completed'));
    const asNew = (files) =>
      Object.fromEntries(
        Object.entries(files).map(([file, text]) => [
          file.replaceAll('261203-health-endpoint', '261206-readiness-endpoint'),
          text.replaceAll('261203-health-endpoint', '261206-readiness-endpoint'),
        ]),
      );
    const plan = {
      question: 'Which plan should I run?',
      options: [{ label: 'Express' }, { label: 'Full' }],
      multiple: false,
    };
    claude = await scriptedClaude([
      // AI-DLC asks before it makes a workflow: the records stay as they were.
      {
        say: 'I read the request.',
        report: { state: 'waiting', message: "I'd run the express plan.", questions: [plan] },
      },
      { say: 'Intent capture is ready. Approve?', write: asNew(await recordsOf('gate')) },
      { say: 'The workflow is complete.', write: asNew(await recordsOf('completed')) },
    ]);

    // 1. The finished workflow is not the work of this intent.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: "I'd run the express plan.\n\n**Which plan should I run?**\n1. Express\n2. Full",
      wait: { kind: 'question', questions: [plan] },
    });
    // 2. The answer makes the new workflow, which stops at its gate.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
    // 3. The new workflow is done by its own records.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
    });
    expect((await claude.runs()).map((run) => run.prompt)).toEqual([
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
      '1',
      'Approve',
    ]);
  });

  it('resumes after a failed turn in a new conversation, from the records of AI-DLC', async () => {
    claude = await scriptedClaude([
      { say: 'Intent capture is ready. Approve?', write: await recordsOf('gate') },
      { exit: 1, stderr: 'the model endpoint did not answer\n', result: null },
      { say: 'Intent capture is ready. Approve?' },
    ]);
    await turn({ kind: 'start' });
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: false,
      result: 'failed',
      reason: 'cli_nonzero_exit',
      detail: 'exit code 1',
    });
    // The work of the first turn is still there, and the gate is still open.
    expect(await turn({ kind: 'resume' })).toMatchObject({
      ok: true,
      result: 'waiting',
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
    const [first, failed, resumed] = await claude.runs();
    expect(resumed.resumed).toBe(false);
    expect(resumed.sessionId).not.toBe(first.sessionId);
    expect(failed.sessionId).toBe(first.sessionId);
    expect(resumed.prompt).toBe('/aidlc');
    expect(resumed.env.AIDLC_UNATTENDED).toBe('1');
    // The reply is the member's, and is not sent again by the platform.
    expect(resumed.prompt).not.toContain('Approve');
  });

  it('delivers a reply after the conversation was lost: AI-DLC shows its question again first', async () => {
    claude = await scriptedClaude([
      { say: 'Intent capture is ready. Approve?' },
      { say: 'Approved. Reverse engineering is under way.', write: await recordsOf('in-progress') },
    ]);
    // The records are at a gate, and the row names a conversation the store
    // of the CLI no longer has.
    await checkoutHolds(await recordsOf('gate'));
    row = {
      ...row,
      nativeConversation: { cli: 'claude', sessionId: 'lost-with-its-store', usageTotals: {} },
    };
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toMatchObject({
      ok: true,
      result: 'continue',
      message: 'Approved. Reverse engineering is under way.',
    });
    const runs = await claude.runs();
    expect(runs.map(({ prompt, resumed, env }) => [prompt, resumed, env.AIDLC_UNATTENDED])).toEqual(
      [
        ['Approve', true, undefined],
        ['/aidlc', false, '1'],
        ['Approve', true, undefined],
      ],
    );
    expect(runs[2].sessionId).toBe(runs[1].sessionId);
    expect(row.nativeConversation.sessionId).toBe(runs[1].sessionId);
  });

  // The host caps the last message of the CLI and takes terminal controls out
  // of it (native-turn.test.js). With a report, what a member reads is the
  // message of the report and its questions instead.
  it('shows a member no more of the message of a report than of a last message of the CLI', async () => {
    claude = await scriptedClaude([
      { say: 'I read the request.', report: { state: 'waiting', message: 'x'.repeat(40_000) } },
    ]);
    const answer = await turn({ kind: 'start' });
    expect(answer).toMatchObject({ ok: true, result: 'waiting' });
    expect(answer.message.length).toBeLessThanOrEqual(30_000);
  });

  it('takes terminal controls out of what a run reports: its message and its questions', async () => {
    claude = await scriptedClaude([
      {
        say: 'I read the request.',
        report: {
          state: 'waiting',
          message: '\u001b[31mOne\u001b[0m question.',
          questions: [
            {
              question: 'Go \u001b[1mon\u001b[0m?',
              options: [{ label: '\u001b[32mYes\u001b[0m', description: 'and \u001b[2Jclear' }],
            },
          ],
        },
      },
    ]);
    const answer = await turn({ kind: 'start' });
    expect(answer.message).toBe('One question.\n\n**Go on?**\n1. Yes — and clear');
    expect(answer.wait.questions).toEqual([
      {
        question: 'Go on?',
        options: [{ label: 'Yes', description: 'and clear' }],
        multiple: false,
      },
    ]);
  });

  it('does not take the end of the CLI for the end of the work', async () => {
    claude = await scriptedClaude([{ say: 'All done! The workflow is complete.' }]);
    // AI-DLC left no record at all: the end cannot be read, and is not `done`.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'needs-attention',
      message: 'All done! The workflow is complete.',
      found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
    });
  });
});
