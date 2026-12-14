// A native intent of AI-DLC, turn by turn, through the command and the real
// adapter. The model is scripted: a stand-in for Claude Code leaves, at the end
// of each run, the records AI-DLC 2.11.5 had left at that point of a real run
// (fixtures/aidlc-records), and says what the script gives it.
//
// From the turn in which AI-DLC makes its workflow, a turn also says how far
// that workflow is (`progress`): `progressAt` holds the tree of each directory
// of the records, as the host passes it on.
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { materializeAttachments } from '../attachments.js';
import { nativeTurn } from '../commands/native-turn.js';
import { progressAt } from './fixtures/aidlc-records-progress.js';
import { REPLY_FILES } from './helpers/native-file-wording.js';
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
// A stand-in for the bucket of the attachments: the bytes of each object by
// its key, and the keys it was asked for. Every turn fetches the files of the
// intent from it with the runtime's own fetch (attachments.js).
const HEALTH_CONTRACT = '# Health contract\n\nGET /health answers 200 with {"status":"ok"}.\n';
let objects;
let fetched;
const bucket = {
  send: async ({ input }) => {
    fetched.push(input.Key);
    if (!(input.Key in objects)) throw new Error(`the bucket holds no object ${input.Key}`);
    return { Body: { transformToByteArray: async () => Buffer.from(objects[input.Key]) } };
  },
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
      materializeAttachments: (args) =>
        materializeAttachments({ ...args, bucket: 'artifacts', client: bucket, env: {} }),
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
      {
        attachmentId: 'a1',
        filename: 'health-contract.md',
        mimeType: 'text/markdown',
        s3Key: 'k',
        s3VersionId: 'v',
      },
    ],
    nativeWorkspace: { repos: [{ repo: 'acme/app', startCommit: null }] },
    nativeInstall: { id: 'aidlc', version: '2.11.5', sources: [] },
  };
  objects = { k: HEALTH_CONTRACT };
  fetched = [];
  vi.clearAllMocks();
});
afterEach(async () => {
  await claude?.remove();
  // The files of the intent are placed read-only, the directory included.
  await chmod(join(workspace, '.aidlc', 'references'), 0o755).catch(() => {});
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

    // 1. The first turn starts AI-DLC with the member's request. AI-DLC has
    //    made no workflow yet, so the turn does not say that the work has begun.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: "I'd run the express plan. Go ahead?",
      wait: { kind: 'question' },
    });
    // 2. The reply goes into the same conversation. AI-DLC stops at a gate of
    //    the workflow it made: from this turn on the work has begun, and the
    //    turn says how far it is.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
    // 3. The approval. The CLI stops with work left and nothing asked.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Reverse engineering is under way.',
      begun: true,
      progress: progressAt('in-progress'),
    });
    // 4. A turn without a member carries on, to the end of the workflow.
    expect(await turn({ kind: 'continue' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
      begun: true,
      progress: progressAt('completed'),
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

  // A member answers a question with a file. The answer route puts it on the
  // row under the gate that was answered, and the loop names that gate with
  // the turn of the answer (v2-orchestrator/native.js).
  it('brings the file of an answer into the workspace before the run of that answer, and says below the reply where it is', async () => {
    const GATE = '12345678-1234-1234-1234-123456789abc';
    const LOAD_TEST = 'endpoint;p95 ms\n/health;12\n';
    const directory = '../../.aidlc/references';
    const file = `${directory}/b1-load_test__final_.csv`;
    claude = await scriptedClaude([
      {
        say: "I'd run the express plan. Go ahead?",
        write: await recordsOf('plan-question'),
        run: ['ls', directory],
      },
      // The run of the answer reads the file, as a model does with a tool.
      {
        say: 'Intent capture is ready. Approve?',
        write: await recordsOf('gate'),
        run: ['cat', file],
      },
      {
        say: 'Reverse engineering is under way.',
        write: await recordsOf('in-progress'),
        run: ['ls', directory],
      },
    ]);

    // 1. The first turn: the row holds the attachment of the intent alone.
    expect(await turn({ kind: 'start' })).toMatchObject({ ok: true, result: 'waiting' });
    expect(fetched).toEqual(['k']);

    // 2. The member answers with a file. The answer route accepted it: it is
    //    on the row under its gate. A second file was uploaded for the same
    //    question and not sent, and a third upload was never finished.
    const answered = {
      attachmentId: 'b1',
      filename: 'load test (final).csv',
      mimeType: 'text/csv',
      s3Key: 'intent-attachments/committed/i1/b1.csv',
      s3VersionId: 'v-b1',
      humanTaskId: GATE,
      questionIndex: null,
    };
    const notSent = {
      ...answered,
      attachmentId: 'c1',
      filename: 'draft.csv',
      s3Key: 'intent-attachments/committed/i1/c1.csv',
      humanTaskId: 'gate-of-a-later-question',
    };
    objects = { ...objects, [answered.s3Key]: LOAD_TEST, [notSent.s3Key]: 'not sent\n' };
    row = {
      ...row,
      answerAttachments: [answered],
      pendingGateAttachments: [notSent],
      pendingAttachmentUploads: [
        { ...notSent, attachmentId: 'd1', s3Key: 'intent-attachments/staging/i1/d1.csv' },
      ],
    };
    // The reply as the loop words an answer with a file (shared/native-gate.js).
    const reply = '1\nAttached file: load test (final).csv';
    expect(await turn({ kind: 'answer', reply, gate: GATE })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
    // The file is in the workspace, with its bytes, read-only, beside the
    // attachment of the intent; what was not sent is not.
    const references = join(workspace, '.aidlc', 'references');
    expect(await readFile(join(references, 'b1-load_test__final_.csv'), 'utf8')).toBe(LOAD_TEST);
    expect((await stat(join(references, 'b1-load_test__final_.csv'))).mode & 0o222).toBe(0);
    expect((await readdir(references)).toSorted()).toEqual([
      'a1-health-contract.md',
      'b1-load_test__final_.csv',
      'manifest.json',
    ]);
    expect(fetched).not.toContain(notSent.s3Key);
    expect(fetched).not.toContain('intent-attachments/staging/i1/d1.csv');
    const afterAnswer = [...fetched];
    expect(afterAnswer).toContain(answered.s3Key);

    // 3. The approval brings no file and names no gate: nothing is fetched,
    //    and the file of the answer before it stays where it is.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Reverse engineering is under way.',
      begun: true,
      progress: progressAt('in-progress'),
    });
    expect(fetched).toEqual(afterAnswer);

    const runs = await claude.runs();
    // The run of the answer is given the words of the member, and below them
    // where the file is that came with them. The other runs get no such lines.
    expect(runs.map((run) => run.prompt)).toEqual([
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
      [reply, '', REPLY_FILES, `- ${file} (load test (final).csv)`].join('\n'),
      'Approve',
    ]);
    expect(runs[1].prompt.endsWith(`\n- ${file} (load test (final).csv)`)).toBe(true);
    // The file was there while the CLI of its answer ran, which read it from
    // the directory it works in; before that answer it was not, and after it
    // it still is.
    expect(await claude.ran()).toEqual([
      { status: 0, stdout: 'a1-health-contract.md\nmanifest.json\n', stderr: '' },
      { status: 0, stdout: LOAD_TEST, stderr: '' },
      {
        status: 0,
        stdout: 'a1-health-contract.md\nb1-load_test__final_.csv\nmanifest.json\n',
        stderr: '',
      },
    ]);
    // Every run from that answer on is told in its system prompt that the
    // file is there, with the name the member gave it; the first run is not.
    const told = runs.map((run) => run.args[run.args.indexOf('--append-system-prompt') + 1]);
    expect(told[0]).not.toContain('b1-load_test__final_.csv');
    for (const instructions of told.slice(1)) {
      expect(instructions).toContain(`- ${file} (load test (final).csv)`);
    }
    for (const instructions of told) {
      expect(instructions).toContain(`- ${directory}/a1-health-contract.md`);
      expect(instructions).not.toContain('draft.csv');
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
    //    report holds the question and its choices. The message of the turn is
    //    whole, with the question in it. The wait carries the question as well,
    //    in the shape of a gate, with what the run said beside it. The work has
    //    not begun, and the turn does not say that it has.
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
      wait: {
        kind: 'question',
        questions: [
          {
            text: 'Which plan should I run?',
            type: 'single',
            options: [
              {
                label: 'Express',
                description: 'Intent capture, requirements, code, build and test',
              },
              { label: 'Full', description: 'Every stage of the workflow' },
            ],
          },
        ],
        message: "I'd run the express plan.",
      },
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
      wait: {
        kind: 'approval',
        subject: 'intent-capture',
        questions: [
          {
            text: 'Approve the intent capture?',
            type: 'single',
            options: [{ label: 'Approve' }, { label: 'Request changes' }],
          },
        ],
        message: 'Intent capture is ready.',
      },
      begun: true,
      progress: progressAt('gate'),
    });
    // 3. The run stops with work left and says so.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Reverse engineering is under way.',
      begun: true,
      progress: progressAt('in-progress'),
    });
    // 4. A run that says the workflow is complete while its records still run
    //    has work left: only the records say that a workflow is done, and how
    //    far it is.
    expect(await turn({ kind: 'continue' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'continue',
      message: 'Everything is done.',
      begun: true,
      progress: progressAt('in-progress'),
    });
    // 5. Now the records say so as well.
    expect(await turn({ kind: 'continue' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
      begun: true,
      progress: progressAt('completed'),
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

    // 1. The finished workflow is not the work of this intent, whose work has
    //    not begun: the turn says nothing of how far that one is.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: "I'd run the express plan.\n\n**Which plan should I run?**\n1. Express\n2. Full",
      wait: {
        kind: 'question',
        questions: [
          {
            text: 'Which plan should I run?',
            type: 'single',
            options: [{ label: 'Express' }, { label: 'Full' }],
          },
        ],
        message: "I'd run the express plan.",
      },
    });
    // 2. The answer makes the new workflow, which stops at its gate. With it
    //    the work of this intent has begun.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
    // 3. The new workflow is done by its own records.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
      begun: true,
      progress: progressAt('completed'),
    });
    expect((await claude.runs()).map((run) => run.prompt)).toEqual([
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
      '1',
      'Approve',
    ]);
  });

  // AI-DLC asks how the questions of a stage are to be answered. The records
  // of `question` hold that question open. A run that is given the reply logs
  // the answer, as the run of the fixtures did, and asks the questions.
  const AUDIT =
    'aidlc/spaces/default/intents/261203-health-endpoint/audit/abad4c67f33e-aec7b55a4205.md';
  const asksHowToAnswer = async () => ({
    say: 'The questions are in the file.',
    report: {
      state: 'waiting',
      message: 'I wrote three questions for intent capture.',
      questions: [
        {
          question: 'How would you like to answer them?',
          options: [{ label: 'Guide me' }, { label: "I'll edit the file" }, { label: 'Chat' }],
        },
      ],
    },
    write: await recordsOf('question'),
  });
  const asksTheQuestions = async () => {
    const asked = await recordsOf('question');
    return {
      say: 'Here is the first question.',
      report: {
        state: 'waiting',
        message: 'Two questions about the health endpoint.',
        questions: [
          {
            question: 'Does the contract of health-contract.md match what you need?',
            options: [
              { label: 'Yes', description: 'Implement this exact contract' },
              { label: 'No' },
            ],
          },
          {
            question: 'What should this first version leave out?',
            options: [{ label: 'Checks of dependencies' }, { label: 'Authentication' }],
            multiple: true,
          },
        ],
      },
      write: {
        ...asked,
        [AUDIT]: [
          asked[AUDIT],
          '## Question Answered',
          '**Timestamp**: 2026-12-03T17:27:02Z',
          '**Event**: QUESTION_ANSWERED',
          '**Stage**: intent-capture',
          '**Details**: Guide me',
          '**Person Reply**: Guide me',
          '',
          '---',
          '',
        ].join('\n'),
      },
    };
  };
  const waitsForTheQuestions = {
    ok: true,
    methodology: 'aidlc',
    result: 'waiting',
    message: [
      'Two questions about the health endpoint.',
      '',
      '**Does the contract of health-contract.md match what you need?**',
      '1. Yes — Implement this exact contract',
      '2. No',
      '',
      '**What should this first version leave out?**',
      '1. Checks of dependencies',
      '2. Authentication',
    ].join('\n'),
    wait: {
      kind: 'question',
      subject: 'intent-capture',
      questions: [
        {
          text: 'Does the contract of health-contract.md match what you need?',
          type: 'single',
          options: [
            { label: 'Yes', description: 'Implement this exact contract' },
            { label: 'No' },
          ],
        },
        {
          text: 'What should this first version leave out?',
          type: 'multi',
          options: [{ label: 'Checks of dependencies' }, { label: 'Authentication' }],
        },
      ],
      message: 'Two questions about the health endpoint.',
    },
    // The questions are those of a stage of the workflow: the work has begun,
    // and that stage is in progress.
    begun: true,
    progress: progressAt('question'),
  };

  it('answers for the member how the questions of a stage are answered, and asks them the questions', async () => {
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      await asksHowToAnswer(),
      await asksTheQuestions(),
      { say: 'Intent capture is ready. Approve?', write: await recordsOf('gate') },
    ]);

    await turn({ kind: 'start' });
    // The run of the reply asks how to answer. The member is not asked that:
    // the turn ends with the questions of the run after it.
    // The turn says what both of its runs said: what the first one did before
    // it asked how to answer, and then the questions of the stage.
    const earlier = 'I wrote three questions for intent capture.';
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ...waitsForTheQuestions,
      message: `${earlier}\n\n${waitsForTheQuestions.message}`,
      wait: {
        ...waitsForTheQuestions.wait,
        message: `${earlier}\n\n${waitsForTheQuestions.wait.message}`,
      },
    });
    // The answers of the member go into the same conversation.
    expect(await turn({ kind: 'answer', reply: 'Yes\n\nAuthentication' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });

    const runs = await claude.runs();
    expect(runs.map((run) => run.prompt)).toEqual([
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
      '1',
      'Guide me',
      'Yes\n\nAuthentication',
    ]);
    expect(runs.map((run) => run.resumed)).toEqual([false, true, true, true]);
    expect(new Set(runs.map((run) => run.sessionId)).size).toBe(1);
    expect(row.nativeConversation.sessionId).toBe(runs[0].sessionId);
    // AI-DLC takes that choice from a person only: the run is not declared
    // unattended, and it is told and held to what every run is.
    expect(runs.map((run) => run.env.AIDLC_UNATTENDED)).toEqual(Array(4).fill(undefined));
    for (const run of runs) {
      expect(run.args[run.args.indexOf('--append-system-prompt') + 1]).toContain(
        'The last answer of every run is a JSON object',
      );
      expect(run.args).toContain('--json-schema');
    }
  });

  // What the run that asked how to answer found stays above the questions of
  // the run after it, also where it stands in one paragraph with that
  // question, and where the run reported nothing.
  const FOUND = 'The database has no health check.';
  it.each([
    [
      'in one paragraph with that question',
      async () => {
        const asks = await asksHowToAnswer();
        return {
          ...asks,
          report: { ...asks.report, message: `${FOUND} How would you like to answer them?` },
        };
      },
      FOUND,
    ],
    [
      'in a last message without a report',
      async () => ({
        say: `${FOUND} How would you like to answer them?`,
        write: await recordsOf('question'),
      }),
      // No report says which of its words put the question: all of it stays.
      `${FOUND} How would you like to answer them?`,
    ],
  ])('keeps what the run that asked how to answer found, %s', async (_name, asks, earlier) => {
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      await asks(),
      await asksTheQuestions(),
    ]);

    await turn({ kind: 'start' });
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ...waitsForTheQuestions,
      message: `${earlier}\n\n${waitsForTheQuestions.message}`,
      wait: {
        ...waitsForTheQuestions.wait,
        message: `${earlier}\n\n${waitsForTheQuestions.wait.message}`,
      },
    });
    expect((await claude.runs()).map((run) => run.prompt).slice(1)).toEqual(['1', 'Guide me']);
  });

  it('asks the member how to answer when the run of its own reply fails, and does not fail the turn', async () => {
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      await asksHowToAnswer(),
      { exit: 1, stderr: 'the model endpoint did not answer\n', result: null },
      await asksTheQuestions(),
    ]);

    await turn({ kind: 'start' });
    // The turn ended at a question before the reply was given: that end
    // stands, with the question of the run that asked.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: [
        'I wrote three questions for intent capture.',
        '',
        '**How would you like to answer them?**',
        '1. Guide me',
        "2. I'll edit the file",
        '3. Chat',
      ].join('\n'),
      wait: {
        kind: 'question',
        subject: 'intent-capture',
        questions: [
          {
            text: 'How would you like to answer them?',
            type: 'single',
            options: [{ label: 'Guide me' }, { label: "I'll edit the file" }, { label: 'Chat' }],
          },
        ],
        message: 'I wrote three questions for intent capture.',
      },
      // The run that asked left the workflow of the intent.
      begun: true,
      progress: progressAt('question'),
    });
    // The member answers it, in the conversation that asked.
    expect(await turn({ kind: 'answer', reply: 'Guide me' })).toEqual(waitsForTheQuestions);

    const runs = await claude.runs();
    expect(runs.map(({ prompt, resumed }) => [prompt, resumed])).toEqual([
      [
        '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
        false,
      ],
      ['1', true],
      // The reply of the adapter, once, and then the member's own.
      ['Guide me', true],
      ['Guide me', true],
    ]);
    expect(new Set(runs.map((run) => run.sessionId)).size).toBe(1);
    expect(row.nativeConversation.sessionId).toBe(runs[0].sessionId);
  });

  it('asks for a member, and not how to answer, when the run of its own reply fails after AI-DLC took the reply', async () => {
    const asked = await asksTheQuestions();
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      await asksHowToAnswer(),
      // AI-DLC logged the answer, and the run failed before it said anything.
      {
        exit: 1,
        stderr: 'the model endpoint did not answer\n',
        result: null,
        write: asked.write,
      },
      asked,
    ]);

    await turn({ kind: 'start' });
    // The question how to answer is answered in the records of AI-DLC: the
    // member is not asked it. The turn says what its first run found, and
    // that a member has to look.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'needs-attention',
      message: 'I wrote three questions for intent capture.',
      found:
        'the run that answered for the platform how the questions of AI-DLC are answered failed, and the records of AI-DLC no longer hold that question open',
      // The first run ended beside the workflow of the intent.
      begun: true,
      progress: progressAt('question'),
    });
    // The member lets it go on: AI-DLC carries on from its records, in the
    // same conversation, and asks the questions of the stage.
    expect(await turn({ kind: 'continue' })).toEqual(waitsForTheQuestions);

    const runs = await claude.runs();
    expect(runs.map(({ prompt, resumed }) => [prompt, resumed])).toEqual([
      [
        '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.',
        false,
      ],
      ['1', true],
      // The reply of the adapter, once.
      ['Guide me', true],
      ['/aidlc', true],
    ]);
    expect(new Set(runs.map((run) => run.sessionId)).size).toBe(1);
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

  // A resume goes by whether the work of the intent has begun, which a turn
  // says once AI-DLC has made its workflow. Until then the loop runs the first
  // turn again, which brings the request; from then on it carries on from the
  // records. These are the turns that choice relies on, in the order of an
  // intent.
  it('says that the work of the intent has begun once AI-DLC has made its workflow: before that a first turn brings the request again, after it one carries the workflow on', async () => {
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      { say: "I'd run the express plan. Go ahead?" },
      { say: 'Intent capture is ready. Approve?', write: await recordsOf('gate') },
      { say: 'Intent capture is still ready. Approve?' },
      { say: 'The workflow is complete.', write: await recordsOf('completed') },
      { say: 'Nothing is left to do.' },
    ]);
    const request =
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service in src/server.js, with a test.';
    const asksThePlan = {
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: "I'd run the express plan. Go ahead?",
      wait: { kind: 'question' },
    };

    // 1. The first turn ends at the choice of a plan. AI-DLC has made no
    //    workflow: the turn does not say that the work has begun.
    const first = await turn({ kind: 'start' });
    expect(first).toEqual(asksThePlan);
    expect(first).not.toHaveProperty('begun');
    // 2. The first turn again, as a resume runs it at this point: it finds no
    //    workflow and brings the request again.
    const again = await turn({ kind: 'start' });
    expect(again).toEqual(asksThePlan);
    expect(again).not.toHaveProperty('begun');
    // 3. The answer makes the workflow of AI-DLC: now the work has begun.
    expect(await turn({ kind: 'answer', reply: '1' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
    // 4. A first turn that finds the workflow in work carries it on, and says
    //    so as well.
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Intent capture is still ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
    // 5. The approval brings the workflow to its end.
    expect(await turn({ kind: 'answer', reply: 'Approve' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'The workflow is complete.',
      begun: true,
      progress: progressAt('completed'),
    });
    // 6. A resume beside the workflow that is complete is done by its records:
    //    the request is not taken for new work.
    expect(await turn({ kind: 'resume' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'Nothing is left to do.',
      begun: true,
      progress: progressAt('completed'),
    });

    const runs = await claude.runs();
    expect(runs.map(({ prompt, resumed, env }) => [prompt, resumed, env.AIDLC_UNATTENDED])).toEqual(
      [
        [request, false, undefined],
        // Before the workflow, the request is the only place the work is in.
        [request, false, undefined],
        ['1', true, undefined],
        // With a workflow, no request is sent: it would start a second one.
        ['/aidlc', false, '1'],
        ['Approve', true, undefined],
        ['/aidlc', false, '1'],
      ],
    );
    // Each new conversation is one of its own, and a reply continues the last.
    expect(new Set(runs.map((run) => run.sessionId)).size).toBe(4);
    expect(runs[2].sessionId).toBe(runs[1].sessionId);
    expect(runs[4].sessionId).toBe(runs[3].sessionId);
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
    expect(answer.message).toHaveLength(30_000);
    expect(
      answer.message.endsWith('_The message ends here: it was too long to be shown in full._'),
    ).toBe(true);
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
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'One question.\n\n**Go on?**\n1. Yes — and clear',
      wait: {
        kind: 'question',
        questions: [
          { text: 'Go on?', type: 'single', options: [{ label: 'Yes', description: 'and clear' }] },
        ],
        message: 'One question.',
      },
    });
  });

  it('takes terminal controls out of the questions that stay in the message as well', async () => {
    claude = await scriptedClaude([
      {
        say: 'That was the last stage.',
        report: {
          state: 'waiting',
          message: '\u001b[31mAll\u001b[0m done.',
          questions: [
            {
              question: 'Anything \u001b[1melse\u001b[0m?',
              options: [{ label: '\u001b[32mNo\u001b[0m', description: 'and \u001b[2Jclear' }],
            },
          ],
        },
        write: await recordsOf('completed'),
      },
    ]);
    // The run finishes the workflow that was in work: the turn is done, and
    // has one text.
    await checkoutHolds(await recordsOf('in-progress'));
    expect(await turn({ kind: 'start' })).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'done',
      message: 'All done.\n\n**Anything else?**\n1. No — and clear',
      begun: true,
      progress: progressAt('completed'),
    });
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

  // How far the workflow is, from the state file AI-DLC left to the answer of
  // the command: the adapter reads the stages, and the host passes on what the
  // plan and the stage rows of the intent can show.
  const STATE = 'aidlc/spaces/default/intents/261203-health-endpoint/aidlc-state.md';
  const waitsAtTheGate = {
    ok: true,
    methodology: 'aidlc',
    result: 'waiting',
    message: 'Intent capture is ready. Approve?',
    wait: { kind: 'approval', subject: 'intent-capture' },
    begun: true,
  };

  it('says with the turn that ends at a gate of AI-DLC how far its workflow is, and nothing of it before there is one', async () => {
    claude = await scriptedClaude([
      { say: "I'd run the express plan. Go ahead?", write: await recordsOf('plan-question') },
      { say: 'Intent capture is ready. Approve?', write: await recordsOf('gate') },
    ]);
    // The stages of the intent stay as they are: it has none yet.
    const first = await turn({ kind: 'start' });
    expect(first).toMatchObject({ ok: true, result: 'waiting', wait: { kind: 'question' } });
    expect(first).not.toHaveProperty('progress');
    const atTheGate = await turn({ kind: 'answer', reply: '1' });
    expect(atTheGate).toEqual({ ...waitsAtTheGate, progress: progressAt('gate') });
    // The tree of that state file and no key beside it: five phases with 33
    // stages, of which the one at the gate waits.
    expect(atTheGate.progress).toStrictEqual(progressAt('gate'));
    expect(atTheGate.progress.phases.map(({ id, stages }) => [id, stages.length])).toEqual([
      ['initialization', 3],
      ['ideation', 7],
      ['inception', 9],
      ['construction', 7],
      ['operation', 7],
    ]);
    expect(atTheGate.progress.phases[1].stages[0]).toEqual({
      id: 'intent-capture',
      state: 'waiting',
    });
  });

  it.each([
    [
      'that it has no stages to show, for a state file whose stages cannot be told',
      (state) => state.replace('- [ ] market-research — SKIP\n', '- [!] market-research — SKIP\n'),
      null,
    ],
    [
      'that it has no stages to show, for a workflow with more stages than an intent shows',
      (state) =>
        state.replace(
          '\n## Current Status\n',
          `${Array.from({ length: 70 }, (_unused, index) => `- [ ] plugin-stage-${index + 1} — SKIP`).join('\n')}\n\n## Current Status\n`,
        ),
      null,
    ],
    [
      'the stages without a scope, for a state file that names none',
      (state) => state.replace('- **Scope**: poc\n', ''),
      { ...progressAt('gate'), scope: null },
    ],
  ])('ends the turn at the gate as it ended, and says %s', async (_name, change, progress) => {
    const gate = await recordsOf('gate');
    const state = change(gate[STATE]);
    expect(state).not.toBe(gate[STATE]);
    claude = await scriptedClaude([
      { say: 'Intent capture is ready. Approve?', write: { ...gate, [STATE]: state } },
    ]);
    // Not failed, and not for a member to look at: the gate is open as before.
    expect(await turn({ kind: 'start' })).toEqual({ ...waitsAtTheGate, progress });
  });
});
