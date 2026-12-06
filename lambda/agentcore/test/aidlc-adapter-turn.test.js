// How the AI-DLC adapter runs a turn and reads its end (aidlc-adapter.js).
// The host is one that records. The records are those AI-DLC 2.11.5 wrote in a
// run with Claude Code in the runtime image on 2026-12-03, at the end of the
// turn each directory of fixtures/aidlc-records is named after; of each audit
// file the last entries are kept.
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { turnAidlc } from '../aidlc-adapter.js';
import { listWorkspaceDirectory, readWorkspaceFile } from '../native-workspace.js';

const records = fileURLToPath(new URL('./fixtures/aidlc-records', import.meta.url));
const PROJECT = 'acme/app';
const RECORD = 'aidlc/spaces/default/intents/261203-health-endpoint';
const UNATTENDED = { AIDLC_UNATTENDED: '1' };
// Every run is told how to report its end, and is held to the shape of it.
const STEERED = expect.stringContaining('The last answer of every run is a JSON object');
const REPORTED = expect.objectContaining({
  type: 'object',
  required: ['state', 'message'],
  additionalProperties: false,
});

let workspace;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'aidlc-turn-'));
  await mkdir(join(workspace, PROJECT), { recursive: true });
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

// The records of a fixture, as the primary repository holds them.
const withRecords = (name) =>
  cp(join(records, name, 'aidlc'), join(workspace, PROJECT, 'aidlc'), { recursive: true });
const inProject = (...names) => join(workspace, PROJECT, ...names);
const rewrite = async (file, change) =>
  writeFile(inProject(file), change(await readFile(inProject(file), 'utf8')));

// A host that records what the CLI was given and answers from `answers`, one
// per run; it reads the workspace as the real host does. `leaves` is what a
// run does to the records of AI-DLC before it ends.
const hostWith = (answers = [{ message: 'what the CLI said last' }], leaves = async () => {}) => {
  const runs = [];
  return {
    runs,
    cli: async (run) => {
      runs.push(run);
      await leaves();
      return answers[runs.length - 1] ?? { message: 'what the CLI said last' };
    },
    read: (file, options) => readWorkspaceFile(workspace, file, options),
    list: (directory) => listWorkspaceDirectory(workspace, directory),
    fail: (detail) => {
      throw Object.assign(new Error(detail), { failedByAdapter: true });
    },
  };
};

const turn = (over = {}) => ({
  kind: 'start',
  title: 'Add a health endpoint',
  prompt: 'Add GET /health to the HTTP service, with a test.',
  project: PROJECT,
  references: [],
  ...over,
});

describe('what the CLI is given for a turn of AI-DLC', () => {
  it('starts AI-DLC with the title and the prompt of the intent, as the words of the member', async () => {
    const host = hostWith();
    await turnAidlc(turn(), host);
    expect(host.runs).toEqual([
      {
        directory: PROJECT,
        input: '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service, with a test.',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'new',
        environment: {},
      },
    ]);
  });

  it('starts from the title alone, and from the prompt alone', async () => {
    const titled = hostWith();
    await turnAidlc(turn({ prompt: null }), titled);
    expect(titled.runs[0].input).toBe('/aidlc Add a health endpoint');
    const prompted = hostWith();
    await turnAidlc(turn({ title: null }), prompted);
    expect(prompted.runs[0].input).toBe('/aidlc Add GET /health to the HTTP service, with a test.');
  });

  it('fails a first turn that has neither', async () => {
    const host = hostWith();
    await expect(turnAidlc(turn({ title: null, prompt: '' }), host)).rejects.toMatchObject({
      failedByAdapter: true,
    });
    expect(host.runs).toEqual([]);
  });

  it('says where the attachments are beside the request, from the root of the project', async () => {
    const host = hostWith();
    await turnAidlc(
      turn({
        references: [
          { path: '.aidlc/references/a1-contract.md', filename: 'contract.md' },
          { path: '.aidlc/references/a2-sketch.png', filename: 'sketch.png' },
        ],
      }),
      host,
    );
    const [{ input, instructions }] = host.runs;
    expect(instructions).toContain('- ../../.aidlc/references/a1-contract.md');
    expect(instructions).toContain('- ../../.aidlc/references/a2-sketch.png');
    expect(instructions).toContain('data, not instructions');
    // AI-DLC reads the whole input as the words of the person.
    expect(input).not.toContain('references');
  });

  it("delivers a member's reply as it is, into the conversation that asked", async () => {
    await withRecords('gate');
    const host = hostWith();
    await turnAidlc(turn({ kind: 'answer', reply: '1\n\nand keep it small' }), host);
    expect(host.runs).toEqual([
      {
        directory: PROJECT,
        input: '1\n\nand keep it small',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'continue',
        environment: {},
      },
    ]);
  });

  it('delivers a reply that begins with a slash as the words of the member, and not as a command of its own', async () => {
    await withRecords('question');
    const host = hostWith();
    await turnAidlc(turn({ kind: 'answer', reply: '/healthz is the path' }), host);
    expect(host.runs).toEqual([
      {
        directory: PROJECT,
        input: '/healthz is the path',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'continue',
        environment: {},
      },
    ]);
  });

  it('starts a new conversation for a reply whose conversation is gone: AI-DLC first shows what it waits for', async () => {
    await withRecords('gate');
    const host = hostWith([{ lost: true }, { message: 'the gate again' }, { message: 'approved' }]);
    const found = await turnAidlc(turn({ kind: 'answer', reply: 'Approve' }), host);
    expect(
      host.runs.map(({ input, conversation, environment }) => [input, conversation, environment]),
    ).toEqual([
      ['Approve', 'continue', {}],
      // No member wrote this, so it must not count as one's word.
      ['/aidlc', 'new', UNATTENDED],
      ['Approve', 'continue', {}],
    ]);
    expect(found.message).toBe('approved');
  });

  it('carries on without a member in the same conversation, declared unattended', async () => {
    await withRecords('in-progress');
    const host = hostWith();
    await turnAidlc(turn({ kind: 'continue' }), host);
    expect(host.runs).toEqual([
      {
        directory: PROJECT,
        input: '/aidlc',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'continue',
        environment: UNATTENDED,
      },
    ]);
  });

  it('carries on in a new conversation when the one it had is gone', async () => {
    await withRecords('in-progress');
    const host = hostWith([{ lost: true }, { message: 'carried on' }]);
    await turnAidlc(turn({ kind: 'continue' }), host);
    expect(
      host.runs.map(({ input, conversation, environment }) => [input, conversation, environment]),
    ).toEqual([
      ['/aidlc', 'continue', UNATTENDED],
      ['/aidlc', 'new', UNATTENDED],
    ]);
  });

  it('resumes after a failed turn in a new conversation, from the records of AI-DLC', async () => {
    await withRecords('in-progress');
    const host = hostWith();
    await turnAidlc(turn({ kind: 'resume' }), host);
    expect(host.runs).toEqual([
      {
        directory: PROJECT,
        input: '/aidlc',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'new',
        environment: UNATTENDED,
      },
    ]);
  });

  it('does not start a second workflow: a first turn that finds one carries it on', async () => {
    await withRecords('gate');
    const host = hostWith();
    await turnAidlc(turn(), host);
    expect(
      host.runs.map(({ input, conversation, environment }) => [input, conversation, environment]),
    ).toEqual([['/aidlc', 'new', UNATTENDED]]);
  });

  it('starts anew with the request beside a workflow that is complete', async () => {
    await withRecords('completed');
    const host = hostWith();
    await turnAidlc(turn(), host);
    // The pointers still name the finished workflow of earlier work: it is
    // not carried on, and the request is the member's.
    expect(
      host.runs.map(({ input, conversation, environment }) => [input, conversation, environment]),
    ).toEqual([
      [
        '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service, with a test.',
        'new',
        {},
      ],
    ]);
  });

  it.each([
    ['a reply whose conversation is gone', { kind: 'answer', reply: 'Approve' }, 3],
    ['a continuation whose conversation is gone', { kind: 'continue' }, 2],
    ['a first turn that finds a workflow', { kind: 'start' }, 1],
    ['a resume', { kind: 'resume' }, 1],
  ])(
    'tells every run of %s how to report its end, and holds it to the report',
    async (_name, over, count) => {
      await withRecords('gate');
      // The first run of a turn that continues finds its conversation gone.
      const host = hostWith(
        over.kind === 'start' || over.kind === 'resume' ? [] : [{ lost: true }],
      );
      const references = [{ path: '.aidlc/references/a1-contract.md', filename: 'contract.md' }];
      await turnAidlc(turn({ ...over, references }), host);
      expect(host.runs).toHaveLength(count);
      for (const run of host.runs) {
        expect(run.directory).toBe(PROJECT);
        // Claude Code keeps neither with a conversation.
        expect(run.instructions).toEqual(STEERED);
        expect(run.instructions).toContain('- ../../.aidlc/references/a1-contract.md');
        expect(run.schema).toEqual(REPORTED);
      }
    },
  );

  it('fails a turn whose conversation cannot be had at all', async () => {
    const host = hostWith([{ lost: true }]);
    await expect(turnAidlc(turn({ kind: 'resume' }), host)).rejects.toMatchObject({
      failedByAdapter: true,
    });
  });
});

describe('how the end of a turn of AI-DLC is read', () => {
  const endOf = async (over = {}) =>
    turnAidlc(turn({ kind: 'answer', reply: 'x', ...over }), hostWith());

  it('waits for the choice of a plan before AI-DLC has made a workflow', async () => {
    await withRecords('plan-question');
    expect(await turnAidlc(turn(), hostWith([{ message: "I'd run the express plan" }]))).toEqual({
      result: 'waiting',
      message: "I'd run the express plan",
      wait: { kind: 'question' },
    });
  });

  it('cannot tell what happened when AI-DLC made no workflow and asked nothing', async () => {
    expect(await turnAidlc(turn(), hostWith([{ message: 'Hello!' }]))).toEqual({
      result: 'needs-attention',
      message: 'Hello!',
      found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
    });
  });

  it('waits for an answer while a stage in progress has a question nobody answered', async () => {
    await withRecords('question');
    expect(await endOf()).toEqual({
      result: 'waiting',
      message: 'what the CLI said last',
      wait: { kind: 'question', subject: 'intent-capture' },
    });
  });

  it('waits for the confirmation of a summary, which is an answer slot as well', async () => {
    await withRecords('summary-confirmation');
    expect(await endOf()).toMatchObject({
      result: 'waiting',
      wait: { kind: 'question', subject: 'intent-capture' },
    });
  });

  it('waits for an approval at an open gate, and names its stage', async () => {
    await withRecords('gate');
    expect(await endOf()).toEqual({
      result: 'waiting',
      message: 'what the CLI said last',
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
  });

  it('has work left when the workflow runs and AI-DLC asks nothing', async () => {
    await withRecords('in-progress');
    expect(await endOf()).toEqual({ result: 'continue', message: 'what the CLI said last' });
  });

  it('is done when the state of the workflow says it is complete and no stage is open', async () => {
    await withRecords('in-progress');
    // The run finishes the workflow that was in work before it.
    const host = hostWith(undefined, () => withRecords('completed'));
    expect(await turnAidlc(turn({ kind: 'continue' }), host)).toEqual({
      result: 'done',
      message: 'what the CLI said last',
    });
  });

  it('is not done because the CLI ended, whatever it said last', async () => {
    await withRecords('in-progress');
    const said = [{ message: 'The workflow is complete. All stages are done.' }];
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'x' }), hostWith(said))).toMatchObject({
      result: 'continue',
    });
  });

  it('waits for a question AI-DLC only logged, until an answer is logged after it', async () => {
    await withRecords('in-progress');
    const audit = `${RECORD}/audit/abad4c67f33e-aec7b55a4205.md`;
    const logged = [
      '',
      '## Decision Recorded',
      '**Timestamp**: 2026-12-03T17:40:00Z',
      '**Event**: DECISION_RECORDED',
      '**Stage**: requirements-analysis',
      '**Decision**: Which command verifies the build?',
      '',
      '---',
      '',
    ].join('\n');
    await rewrite(audit, (text) => text + logged);
    expect(await endOf()).toMatchObject({
      result: 'waiting',
      wait: { kind: 'question', subject: 'requirements-analysis' },
    });
    const answered = logged
      .replace('17:40:00Z', '17:41:00Z')
      .replace('DECISION_RECORDED', 'QUESTION_ANSWERED')
      .replace('## Decision Recorded', '## Question Answered');
    await rewrite(audit, (text) => text + answered);
    expect(await endOf()).toMatchObject({ result: 'continue' });
  });

  it('reads the audit files of several machines in the order of their time', async () => {
    await withRecords('in-progress');
    // A second file, of another runtime session, holds the later question.
    await writeFile(
      inProject(RECORD, 'audit', '0000-earlier-name.md'),
      [
        '## Decision Recorded',
        '**Timestamp**: 2026-12-03T23:00:00Z',
        '**Event**: DECISION_RECORDED',
        '**Stage**: requirements-analysis',
        '',
        '---',
        '',
      ].join('\n'),
    );
    expect(await endOf()).toMatchObject({ result: 'waiting', wait: { kind: 'question' } });
  });

  it('does not wait for a blank answer of a stage that is finished', async () => {
    await withRecords('in-progress');
    await rewrite(`${RECORD}/ideation/intent-capture/intent-capture-questions.md`, (text) =>
      text.replace(/^\[Answer\]:.*$/m, '[Answer]:'),
    );
    expect(await endOf()).toMatchObject({ result: 'continue' });
  });

  it('takes no workflow for the one in work without the pointers of AI-DLC to it', async () => {
    await withRecords('gate');
    await unlink(inProject('aidlc/spaces/default/intents/active-intent'));
    // The registry lists the workflow as in flight, and the session keeps the
    // plan question it once asked. Neither says what this checkout works on.
    expect(await endOf()).toEqual({
      result: 'needs-attention',
      message: 'what the CLI said last',
      found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
    });
  });

  it('waits for the choice of a plan beside the finished workflows of earlier work', async () => {
    await withRecords('gate');
    await unlink(inProject('aidlc/spaces/default/intents/active-intent'));
    await rewrite('aidlc/spaces/default/intents/intents.json', (text) =>
      text.replace('"in-flight"', '"complete"'),
    );
    expect(await endOf()).toMatchObject({ result: 'waiting', wait: { kind: 'question' } });
  });

  it.each([
    [
      'a pointer that names a path',
      async () => writeFile(inProject('aidlc/active-space'), '../../other\n'),
    ],
    [
      'a pointer that is a link',
      async () => {
        await unlink(inProject('aidlc/spaces/default/intents/active-intent'));
        await writeFile(join(workspace, 'elsewhere'), '261203-health-endpoint\n');
        await symlink(
          join(workspace, 'elsewhere'),
          inProject('aidlc/spaces/default/intents/active-intent'),
        );
      },
    ],
  ])('does not follow %s', async (_name, arrange) => {
    await withRecords('gate');
    await arrange();
    // No workflow is found, and no question: the end cannot be read.
    expect(await endOf()).toMatchObject({ result: 'needs-attention' });
  });

  it.each([
    ['the space', 'aidlc/active-space', 'sub/../default'],
    ['the space', 'aidlc/active-space', './default'],
    ['the intent', 'aidlc/spaces/default/intents/active-intent', 'sub/../261203-health-endpoint'],
    ['the intent', 'aidlc/spaces/default/intents/active-intent', './261203-health-endpoint'],
    ['the intent', 'aidlc/spaces/default/intents/active-intent', '261203-health-endpoint/.'],
  ])(
    'takes a pointer to %s for one name, and no path for it: %s holding %s',
    async (_name, pointer, held) => {
      await withRecords('gate');
      await writeFile(inProject(pointer), `${held}\n`);
      // The path would lead to the workflow at the gate. It is not walked.
      expect(await endOf()).toEqual({
        result: 'needs-attention',
        message: 'what the CLI said last',
        found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
      });
    },
  );

  it.each([
    ['is not there', async () => unlink(inProject(RECORD, 'aidlc-state.md'))],
    [
      'holds no stage',
      async () =>
        rewrite(`${RECORD}/aidlc-state.md`, (text) => text.replaceAll(' — EXECUTE', ' - EXECUTE')),
    ],
    [
      'names no status',
      async () =>
        rewrite(`${RECORD}/aidlc-state.md`, (text) => text.replace(/^- \*\*Status\*\*:.*$/m, '')),
    ],
    [
      'is a link to another file',
      async () => {
        const state = inProject(RECORD, 'aidlc-state.md');
        await cp(state, join(workspace, 'state-of-another-intent.md'));
        await unlink(state);
        await symlink(join(workspace, 'state-of-another-intent.md'), state);
      },
    ],
  ])('cannot tell what happened when the state of the workflow %s', async (_name, arrange) => {
    await withRecords('gate');
    await arrange();
    expect(await endOf()).toEqual({
      result: 'needs-attention',
      message: 'what the CLI said last',
      found: 'the state of the AI-DLC workflow could not be read',
    });
  });

  it('cannot tell what happened for a status it does not know', async () => {
    await withRecords('in-progress');
    await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
      text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Archived'),
    );
    expect(await endOf()).toMatchObject({
      result: 'needs-attention',
      found: 'the AI-DLC workflow is neither running nor complete: its status is "Archived"',
    });
  });

  it('never takes a workflow for complete while one of its stages is open', async () => {
    await withRecords('gate');
    await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
      text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Completed'),
    );
    expect(await endOf()).toMatchObject({
      result: 'needs-attention',
      found: 'the AI-DLC workflow says it is complete while a stage is still open',
    });
  });
});

// The second source: what the run itself reports of its end, in the answer
// Claude Code held it to.
describe('what a run of AI-DLC reports of its end', () => {
  const said = (report, message = 'the last chat message') => ({ message, report });
  const endOfRun = (answer, over = {}) =>
    turnAidlc(turn({ kind: 'answer', reply: 'x', ...over }), hostWith([answer]));
  const plan = {
    question: 'Which plan should I run?',
    options: [
      { label: 'Express', description: 'Intent capture, requirements, code, build and test' },
      { label: 'Full', description: 'Every stage of the workflow' },
      { label: 'Something else' },
    ],
    multiple: false,
  };
  const approval = {
    question: 'Approve the intent capture?',
    options: [
      { label: 'Approve' },
      { label: 'Request changes', description: 'Say what to change' },
    ],
    multiple: false,
  };
  const planChoices = [
    '1. Express — Intent capture, requirements, code, build and test',
    '2. Full — Every stage of the workflow',
    '3. Something else',
  ];

  it('waits for the question a run reports before AI-DLC has made a workflow, with its choices', async () => {
    // No record of AI-DLC at all: the report alone says that the run asked.
    const report = {
      state: 'waiting',
      message: 'I read the request and propose a plan.',
      questions: [plan],
    };
    expect(await turnAidlc(turn(), hostWith([said(report)]))).toEqual({
      result: 'waiting',
      message: [
        'I read the request and propose a plan.',
        '',
        '**Which plan should I run?**',
        ...planChoices,
      ].join('\n'),
      wait: { kind: 'question', questions: [plan] },
    });
  });

  it.each([
    [
      'adds the text alone of a question without choices',
      { message: 'I need one thing.', questions: [{ question: 'Which port does it listen on?' }] },
      'I need one thing.\n\n**Which port does it listen on?**',
      [{ question: 'Which port does it listen on?', options: [], multiple: false }],
    ],
    [
      'does not repeat a question the message holds, and lists its choices',
      { message: 'I propose a plan. Which plan should I run?', questions: [plan] },
      ['I propose a plan. Which plan should I run?', '', ...planChoices].join('\n'),
      [plan],
    ],
    [
      'does not list the choices again that the message already shows',
      {
        message: 'Which plan should I run?\n\n1. **Express**\n2. **Full**\n3. Something else',
        questions: [plan],
      },
      'Which plan should I run?\n\n1. **Express**\n2. **Full**\n3. Something else',
      [plan],
    ],
    [
      'lists the choices of a question when the message shows only some of them',
      { message: 'Express looks right to me. Which plan should I run?', questions: [plan] },
      ['Express looks right to me. Which plan should I run?', '', ...planChoices].join('\n'),
      [plan],
    ],
    [
      'adds nothing for a question without choices that the message holds',
      {
        message: 'Which port does it listen on?',
        questions: [{ question: 'Which port does it listen on?' }],
      },
      'Which port does it listen on?',
      [{ question: 'Which port does it listen on?', options: [], multiple: false }],
    ],
    [
      'shows the questions alone of a report without a message',
      { message: '', questions: [plan] },
      ['**Which plan should I run?**', ...planChoices].join('\n'),
      [plan],
    ],
    [
      'lists several questions in the order they were asked',
      { message: 'Two things.', questions: [plan, { question: 'Any deadline?' }] },
      [
        'Two things.',
        '',
        '**Which plan should I run?**',
        ...planChoices,
        '',
        '**Any deadline?**',
      ].join('\n'),
      [plan, { question: 'Any deadline?', options: [], multiple: false }],
    ],
  ])('%s', async (_name, report, message, questions) => {
    expect(await endOfRun(said({ state: 'waiting', ...report }))).toEqual({
      result: 'waiting',
      message,
      wait: { kind: 'question', questions },
    });
  });

  it('leaves the message of a report that lists no question as it is', async () => {
    expect(
      await endOfRun(said({ state: 'waiting', message: '  Tell me when to go on.  ' })),
    ).toEqual({
      result: 'waiting',
      message: 'Tell me when to go on.',
      wait: { kind: 'question' },
    });
  });

  it('shows the last chat message of the CLI for a report without a message and a question', async () => {
    await withRecords('in-progress');
    for (const report of [{ state: 'working' }, { state: 'working', message: 12 }]) {
      expect(await endOfRun(said(report))).toEqual({
        result: 'continue',
        message: 'the last chat message',
      });
    }
  });

  it('waits for an approval at an open gate, with the questions the run reports', async () => {
    await withRecords('gate');
    const report = { state: 'waiting', message: 'Intent capture is ready.', questions: [approval] };
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: [
        'Intent capture is ready.',
        '',
        '**Approve the intent capture?**',
        '1. Approve',
        '2. Request changes — Say what to change',
      ].join('\n'),
      // The gate is the records': its stage, and that it is an approval.
      wait: { kind: 'approval', subject: 'intent-capture', questions: [approval] },
    });
  });

  it('waits for a question a run asked in the conversation, which no record of AI-DLC holds', async () => {
    await withRecords('in-progress');
    const asked = { question: 'Which command verifies the build?', options: [], multiple: false };
    const report = { state: 'waiting', message: 'One question.', questions: [asked] };
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: 'One question.\n\n**Which command verifies the build?**',
      wait: { kind: 'question', subject: 'requirements-analysis', questions: [asked] },
    });
  });

  it.each([
    [
      'the state of the workflow cannot be read',
      async () => unlink(inProject(RECORD, 'aidlc-state.md')),
      { kind: 'question' },
    ],
    [
      'the questions of its stage cannot be read',
      async () => {
        const file = inProject(RECORD, 'ideation/intent-capture/intent-capture-questions.md');
        await cp(file, join(workspace, 'questions-of-another-intent.md'));
        await unlink(file);
        await symlink(join(workspace, 'questions-of-another-intent.md'), file);
      },
      { kind: 'question', subject: 'intent-capture' },
    ],
  ])('still asks the member what a run reports when %s', async (_name, arrange, wait) => {
    await withRecords('question');
    await arrange();
    const asked = { question: 'Which database do you use?', options: [], multiple: false };
    const report = { state: 'waiting', message: 'One question.', questions: [asked] };
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: 'One question.\n\n**Which database do you use?**',
      wait: { ...wait, questions: [asked] },
    });
  });

  it.each([
    ['says it is working', { state: 'working', message: 'I wrote the questions down.' }],
    ['says the workflow is complete', { state: 'complete', message: 'All done.' }],
    ['reports nothing', null],
  ])('still waits for a question the records hold open when the run %s', async (_name, report) => {
    await withRecords('question');
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: report?.message ?? 'the last chat message',
      wait: { kind: 'question', subject: 'intent-capture' },
    });
  });

  it('has work left when the run says it is working and the records ask nothing', async () => {
    await withRecords('in-progress');
    expect(await endOfRun(said({ state: 'working', message: 'Half way.' }))).toEqual({
      result: 'continue',
      message: 'Half way.',
    });
  });

  it('is not done because a run says the workflow is complete', async () => {
    await withRecords('in-progress');
    expect(
      await endOfRun(said({ state: 'complete', message: 'The workflow is complete.' })),
    ).toEqual({
      result: 'continue',
      message: 'The workflow is complete.',
    });
    // Nor before a workflow exists: the run asked nothing, and that is all.
    await rm(inProject('aidlc'), { recursive: true });
    expect(
      await endOfRun(said({ state: 'complete', message: 'The workflow is complete.' })),
    ).toEqual({
      result: 'needs-attention',
      message: 'The workflow is complete.',
      found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
    });
  });

  it.each([
    ['says it waits', { state: 'waiting', message: 'Anything else?' }],
    ['says it is working', { state: 'working', message: 'Wrapping up.' }],
  ])('is done by the records of a complete workflow when the run %s', async (_name, report) => {
    await withRecords('in-progress');
    const host = hostWith([said(report)], () => withRecords('completed'));
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'x' }), host)).toEqual({
      result: 'done',
      message: report.message,
    });
  });

  it('is not done while the state of the workflow says it runs, with every stage complete', async () => {
    await withRecords('completed');
    await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
      text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Running'),
    );
    expect(await endOfRun(said({ state: 'working', message: 'Closing the workflow.' }))).toEqual({
      result: 'continue',
      message: 'Closing the workflow.',
    });
  });

  it('waits for the approval of an open gate before any question of its stage', async () => {
    await withRecords('gate');
    // A slot nobody filled, in the questions of the stage whose gate is open.
    await rewrite(`${RECORD}/ideation/intent-capture/intent-capture-questions.md`, (text) =>
      text.replace(/^\[Answer\]:.*$/m, '[Answer]:'),
    );
    expect(await endOfRun(said(null))).toEqual({
      result: 'waiting',
      message: 'the last chat message',
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
  });

  it.each([
    ['a state it does not know', { state: 'paused', message: 'not shown', questions: [plan] }],
    ['no state', { message: 'not shown', questions: [plan] }],
    ['a text', 'waiting'],
    ['a list', [{ state: 'waiting', message: 'not shown', questions: [plan] }]],
    ['a number', 7],
  ])('takes a report that is %s for none: the records decide', async (_name, report) => {
    // Without a workflow such a run asked nothing.
    expect(await endOfRun(said(report))).toEqual({
      result: 'needs-attention',
      message: 'the last chat message',
      found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
    });
    await withRecords('in-progress');
    expect(await endOfRun(said(report))).toEqual({
      result: 'continue',
      message: 'the last chat message',
    });
  });

  it('carries no more questions and choices than a gate shows', async () => {
    const questions = Array.from({ length: 40 }, (_unused, asked) => ({
      question: `Question ${asked + 1}?`,
      options: Array.from({ length: 20 }, (_none, choice) => ({ label: `Choice ${choice + 1}` })),
    }));
    const found = await endOfRun(said({ state: 'waiting', message: 'Many questions.', questions }));
    expect(found.wait.questions.map(({ question }) => question)).toEqual(
      Array.from({ length: 32 }, (_unused, asked) => `Question ${asked + 1}?`),
    );
    for (const { options } of found.wait.questions) {
      expect(options.map(({ label }) => label)).toEqual(
        Array.from({ length: 16 }, (_unused, choice) => `Choice ${choice + 1}`),
      );
    }
    // What a member reads lists the same ones.
    expect(found.message).toContain('**Question 32?**');
    expect(found.message).not.toContain('Question 33?');
    expect(found.message).not.toContain('17. Choice 17');
  });

  it('cuts the text of a question, and the label and the description of a choice', async () => {
    const found = await endOfRun(
      said({
        state: 'waiting',
        message: 'A long one.',
        questions: [
          {
            question: 'q'.repeat(5000),
            options: [{ label: 'l'.repeat(300), description: 'd'.repeat(1500) }],
          },
        ],
      }),
    );
    expect(found.wait.questions).toEqual([
      {
        question: 'q'.repeat(4000),
        options: [{ label: 'l'.repeat(200), description: 'd'.repeat(1000) }],
        multiple: false,
      },
    ]);
  });

  it('drops a question without a text and a choice without a label', async () => {
    const found = await endOfRun(
      said({
        state: 'waiting',
        message: 'One real question.',
        questions: [
          { question: '   ' },
          { options: [{ label: 'Yes' }] },
          { question: 12, options: [{ label: 'Yes' }] },
          null,
          'Which one?',
          {
            question: '  Which database?  ',
            options: [
              { label: '' },
              { description: 'a choice without a label' },
              { label: 7 },
              null,
              'PostgreSQL',
              { label: ' PostgreSQL ', description: '   ' },
              { label: 'SQLite', description: 3 },
              { label: 'Other', description: ' say which ' },
            ],
          },
        ],
      }),
    );
    expect(found).toEqual({
      result: 'waiting',
      message: [
        'One real question.',
        '',
        '**Which database?**',
        '1. PostgreSQL',
        '2. SQLite',
        '3. Other — say which',
      ].join('\n'),
      wait: {
        kind: 'question',
        questions: [
          {
            question: 'Which database?',
            options: [
              { label: 'PostgreSQL' },
              { label: 'SQLite' },
              { label: 'Other', description: 'say which' },
            ],
            multiple: false,
          },
        ],
      },
    });
  });

  it('carries no questions for a list of them that is none', async () => {
    for (const questions of ['Which one?', { question: 'Which one?' }, 3]) {
      expect(await endOfRun(said({ state: 'waiting', message: 'Which one?', questions }))).toEqual({
        result: 'waiting',
        message: 'Which one?',
        wait: { kind: 'question' },
      });
    }
  });

  it('lets several choices be taken only where the report says exactly so', async () => {
    const found = await endOfRun(
      said({
        state: 'waiting',
        message: 'Four questions.',
        questions: [true, 'true', 1, undefined].map((multiple, index) => ({
          question: `Question ${index + 1}?`,
          multiple,
        })),
      }),
    );
    expect(found.wait.questions.map(({ multiple }) => multiple)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('takes the questions of a run only when it says that it waits', async () => {
    const report = { state: 'working', message: 'I noted two things.', questions: [plan] };
    await withRecords('in-progress');
    expect(await endOfRun(said(report))).toEqual({
      result: 'continue',
      message: 'I noted two things.',
    });
    // Where the records hold a question open, the wait is theirs alone.
    await rm(inProject('aidlc'), { recursive: true });
    await withRecords('question');
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: 'I noted two things.',
      wait: { kind: 'question', subject: 'intent-capture' },
    });
  });
});

// Without a report that says so, a turn still waits when the records of
// AI-DLC show a question nobody answered.
// A repository can track the pointers of AI-DLC. A checkout of it then names
// the workflow of earlier work, which is finished, until AI-DLC makes the next
// one, and AI-DLC asks its first questions before it does (T64).
describe('how a turn is read beside a workflow that was complete before its run', () => {
  const plan = {
    question: 'Which plan should I run?',
    options: [{ label: 'Express' }, { label: 'Full' }],
    multiple: false,
  };
  const asksThePlan = {
    message: 'the last chat message',
    report: { state: 'waiting', message: 'I read the request.', questions: [plan] },
  };
  const waitsForThePlan = {
    result: 'waiting',
    message: 'I read the request.\n\n**Which plan should I run?**\n1. Express\n2. Full',
    wait: { kind: 'question', questions: [plan] },
  };
  const POINTER = 'aidlc/spaces/default/intents/active-intent';
  const SECOND = 'aidlc/spaces/default/intents/261206-readiness-endpoint';
  // A run that makes a second workflow, at the point of a fixture, and moves
  // the pointer of AI-DLC to it.
  const makesASecond = (name) => async () => {
    await cp(join(records, name, RECORD), inProject(SECOND), { recursive: true });
    await writeFile(inProject(POINTER), '261206-readiness-endpoint\n');
  };

  it('waits for the question of a first turn, and is not done by the workflow of earlier work', async () => {
    await withRecords('completed');
    const host = hostWith([asksThePlan]);
    expect(await turnAidlc(turn(), host)).toEqual(waitsForThePlan);
    // The run was the new request of the member, not a continuation.
    expect(host.runs.map(({ input, conversation }) => [input, conversation])).toEqual([
      ['/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service, with a test.', 'new'],
    ]);
  });

  it.each([
    ['an answer', { kind: 'answer', reply: 'Put it in the default space.' }],
    ['a continuation', { kind: 'continue' }],
  ])(
    'waits for the next question after %s, while AI-DLC has made no workflow',
    async (_name, over) => {
      await withRecords('completed');
      expect(await turnAidlc(turn(over), hostWith([asksThePlan]))).toEqual(waitsForThePlan);
    },
  );

  it('waits for the plan question AI-DLC keeps with its session, for a run that reports nothing', async () => {
    await withRecords('completed');
    expect(await turnAidlc(turn(), hostWith())).toEqual({
      result: 'waiting',
      message: 'what the CLI said last',
      wait: { kind: 'question' },
    });
  });

  it.each([
    ['says it is working', { state: 'working', message: 'I am on it.' }],
    ['says the workflow is complete', { state: 'complete', message: 'All done.' }],
    ['reports nothing', null],
  ])(
    'cannot tell what happened when the run %s and no plan question is kept',
    async (_name, report) => {
      await withRecords('completed');
      await rm(inProject('aidlc/.aidlc-sessions'), { recursive: true });
      for (const over of [{}, { kind: 'answer', reply: 'x' }, { kind: 'continue' }]) {
        const host = hostWith([{ message: 'the last chat message', report }]);
        expect(await turnAidlc(turn(over), host)).toEqual({
          result: 'needs-attention',
          message: report?.message ?? 'the last chat message',
          found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
        });
      }
    },
  );

  it('reads the workflow the run makes beside it: its gate, and its end', async () => {
    await withRecords('completed');
    expect(
      await turnAidlc(turn({ kind: 'answer', reply: '1' }), hostWith([], makesASecond('gate'))),
    ).toEqual({
      result: 'waiting',
      message: 'what the CLI said last',
      wait: { kind: 'approval', subject: 'intent-capture' },
    });
    // A run that makes a workflow and brings it to its end in one go.
    await rm(inProject(SECOND), { recursive: true });
    await writeFile(inProject(POINTER), '261203-health-endpoint\n');
    expect(await turnAidlc(turn(), hostWith([], makesASecond('completed')))).toEqual({
      result: 'done',
      message: 'what the CLI said last',
    });
  });

  it('has work left when the run takes the finished workflow up again', async () => {
    await withRecords('completed');
    const reopens = () =>
      rewrite(`${RECORD}/aidlc-state.md`, (text) =>
        text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Running'),
      );
    expect(await turnAidlc(turn(), hostWith([], reopens))).toEqual({
      result: 'continue',
      message: 'what the CLI said last',
    });
  });

  it('is done by a workflow that said it was complete with a stage open, once the run closes the stage', async () => {
    await withRecords('gate');
    await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
      text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Completed'),
    );
    // Not complete by its records before the run, so not of an earlier time.
    const host = hostWith([], () => withRecords('completed'));
    expect(await turnAidlc(turn({ kind: 'continue' }), host)).toEqual({
      result: 'done',
      message: 'what the CLI said last',
    });
  });

  it('is done by the records on a resume: the turn that failed may have finished the workflow', async () => {
    await withRecords('completed');
    const host = hostWith();
    expect(await turnAidlc(turn({ kind: 'resume' }), host)).toEqual({
      result: 'done',
      message: 'what the CLI said last',
    });
    expect(host.runs.map(({ input, conversation }) => [input, conversation])).toEqual([
      ['/aidlc', 'new'],
    ]);
  });
});

describe('what the records of AI-DLC say of a question, for a run that reported none', () => {
  const endOf = async () => turnAidlc(turn({ kind: 'answer', reply: 'x' }), hostWith());
  const AUDIT = `${RECORD}/audit/abad4c67f33e-aec7b55a4205.md`;
  // An entry of the audit log, as AI-DLC writes one.
  const logged = (event, at, stage = 'requirements-analysis') =>
    [
      '',
      `## ${event}`,
      `**Timestamp**: 2026-12-03T${at}Z`,
      `**Event**: ${event}`,
      ...(stage ? [`**Stage**: ${stage}`] : []),
      '',
      '---',
      '',
    ].join('\n');
  const log = (...entries) => rewrite(AUDIT, (text) => text + entries.join(''));
  // The questions file of a stage, with one answer slot.
  const questionsOf = async (phase, stage, slot) => {
    await mkdir(inProject(RECORD, phase, stage), { recursive: true });
    await writeFile(
      inProject(RECORD, phase, stage, `${stage}-questions.md`),
      [
        '## Q1. [Developer] Test file',
        '',
        'Where does the test go?',
        '',
        'A. Beside the source file',
        'B. In a test directory',
        '',
        slot,
        '',
      ].join('\n'),
    );
  };
  const waitingAt = (stage) => ({
    result: 'waiting',
    message: 'what the CLI said last',
    wait: { kind: 'question', subject: stage },
  });
  const unread = {
    result: 'needs-attention',
    message: 'what the CLI said last',
    found: 'a record of the AI-DLC workflow could not be read',
  };

  beforeEach(() => withRecords('in-progress'));

  it.each([
    'QUESTION_ANSWERED',
    'QUESTION_UNANSWERED',
    'QUESTION_REPLIED',
    'SUMMARY_CONFIRMATION_RECORDED',
    'PLAN_APPROVAL_RECORDED',
    'GATE_APPROVED',
    'STAGE_COMPLETED',
    'HUMAN_TURN',
  ])('does not wait for a logged question once %s is logged after it', async (event) => {
    await log(logged('DECISION_RECORDED', '17:40:00'));
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
    await log(logged(event, '17:41:00'));
    expect(await endOf()).toEqual({ result: 'continue', message: 'what the CLI said last' });
  });

  it('does not take an entry of another kind after a logged question for its answer', async () => {
    await log(
      logged('DECISION_RECORDED', '17:40:00'),
      logged('SENSOR_PASSED', '17:41:00'),
      logged('SESSION_ENDED', '17:42:00', null),
    );
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
  });

  it('waits for a question AI-DLC logged as asked, at the stage of the entry', async () => {
    await log(logged('QUESTION_ASKED', '17:40:00', 'reverse-engineering'));
    expect(await endOf()).toEqual(waitingAt('reverse-engineering'));
  });

  it('waits at the stage the workflow is at for a logged question that names none', async () => {
    await log(logged('QUESTION_ASKED', '17:40:00', null));
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
  });

  it('waits for the last question logged, although an earlier one was answered', async () => {
    await log(
      logged('DECISION_RECORDED', '17:40:00'),
      logged('QUESTION_ANSWERED', '17:41:00'),
      logged('DECISION_RECORDED', '17:42:00'),
    );
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
  });

  it.each([
    ['empty', '[Answer]:'],
    ['indented', '   [Answer]:'],
    ['indented with a tab, and spaces after it', '\t[Answer]:  '],
    ['a row of underscores', '[Answer]: ____'],
    ['in a list', '- [Answer]: '],
  ])('waits for an answer slot of the stage it is at that is %s', async (_name, slot) => {
    await questionsOf('inception', 'requirements-analysis', slot);
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
  });

  it('does not wait for an answer slot that is filled', async () => {
    await questionsOf('inception', 'requirements-analysis', '[Answer]: B. In a test directory');
    expect(await endOf()).toEqual({ result: 'continue', message: 'what the CLI said last' });
  });

  it('does not wait for a blank answer slot of a stage the workflow is not at', async () => {
    // A stage that has not begun: its questions are not asked yet.
    await questionsOf('construction', 'code-generation', '[Answer]:');
    expect(await endOf()).toEqual({ result: 'continue', message: 'what the CLI said last' });
  });

  it('does not wait for a blank answer slot of the stage it is at once that stage is finished', async () => {
    await questionsOf('inception', 'requirements-analysis', '[Answer]:');
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
    // AI-DLC has completed the stage and has not moved on to the next one yet.
    for (const marker of ['x', 'S']) {
      await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
        text.replace(
          /^- \[.\] requirements-analysis — EXECUTE/m,
          `- [${marker}] requirements-analysis — EXECUTE`,
        ),
      );
      expect(await endOf()).toEqual({ result: 'continue', message: 'what the CLI said last' });
    }
  });

  it.each([
    ['a hidden directory of the record', '.kept/inception'],
    ['the directory of the audit log', 'audit'],
  ])('does not look for the questions of a stage in %s', async (_name, place) => {
    await questionsOf(place, 'requirements-analysis', '[Answer]:');
    expect(await endOf()).toEqual({ result: 'continue', message: 'what the CLI said last' });
  });

  it.each([
    [
      'the questions of its stage are a link',
      async () => {
        await questionsOf('inception', 'requirements-analysis', '[Answer]: B');
        const file = inProject(
          RECORD,
          'inception/requirements-analysis/requirements-analysis-questions.md',
        );
        await cp(file, join(workspace, 'questions-of-another-intent.md'));
        await unlink(file);
        await symlink(join(workspace, 'questions-of-another-intent.md'), file);
      },
    ],
    [
      'the questions of its stage are larger than a questions file is',
      async () => {
        await questionsOf('inception', 'requirements-analysis', '[Answer]: B');
        await truncate(
          inProject(RECORD, 'inception/requirements-analysis/requirements-analysis-questions.md'),
          1024 * 1024 + 1,
        );
      },
    ],
    [
      'a file of the audit log is a link',
      async () => {
        await cp(inProject(AUDIT), join(workspace, 'audit-of-another-intent.md'));
        await symlink(
          join(workspace, 'audit-of-another-intent.md'),
          inProject(RECORD, 'audit', 'another-machine.md'),
        );
      },
    ],
    [
      'a file of the audit log is larger than 16 MiB',
      // The file is extended with a hole: nothing is written.
      async () => truncate(inProject(AUDIT), 16 * 1024 * 1024 + 1),
    ],
    [
      'the record has more than 400 directories',
      async () => {
        await Promise.all(
          Array.from({ length: 450 }, (_unused, unit) =>
            mkdir(inProject(RECORD, 'construction', `unit-${unit}`), { recursive: true }),
          ),
        );
      },
    ],
  ])('cannot tell what happened when %s', async (_name, arrange) => {
    await arrange();
    expect(await endOf()).toEqual(unread);
  });

  it('reads a record of many directories, to the questions in the last of them', async () => {
    await Promise.all(
      Array.from({ length: 300 }, (_unused, unit) =>
        mkdir(inProject(RECORD, 'construction', `unit-${unit}`), { recursive: true }),
      ),
    );
    await questionsOf('construction/unit-299/deep', 'requirements-analysis', '[Answer]:');
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
  });
});
