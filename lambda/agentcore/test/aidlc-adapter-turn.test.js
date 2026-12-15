// How the AI-DLC adapter runs a turn and reads its end (aidlc-adapter.js).
// The host is one that records. The records are those AI-DLC 2.11.5 wrote in a
// run with Claude Code in the runtime image on 2026-12-03, at the end of the
// turn each directory of fixtures/aidlc-records is named after; of each audit
// file the last entries are kept.
//
// A turn that ends beside a workflow of the intent also says how far that
// workflow is (`progress`). `progressAt` holds the tree of each directory, so
// every comparison of a whole answer names the records the turn left.
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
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
import { progressAt } from './fixtures/aidlc-records-progress.js';
import {
  ANSWER_FILES,
  ANSWER_FILES_READ,
  INTENT_FILES,
  INTENT_FILES_READ,
  OFFICE_FILES,
  REPLY_FILES,
} from './helpers/native-file-wording.js';

const records = fileURLToPath(new URL('./fixtures/aidlc-records', import.meta.url));
const PROJECT = 'acme/app';
const RECORD = 'aidlc/spaces/default/intents/261203-health-endpoint';
const AUDIT = `${RECORD}/audit/abad4c67f33e-aec7b55a4205.md`;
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

// The records of `question` are those of the turn in which AI-DLC asked how
// its questions are to be answered: the audit log holds that question open,
// and the adapter answers it itself. These are the two entries AI-DLC logged
// in that run once the question had its reply (the audit log of
// `summary-confirmation` holds them, for the reply "Chat").
const MODE_ANSWERED = [
  '',
  '## Human Turn',
  '**Timestamp**: 2026-12-03T17:26:58Z',
  '**Event**: HUMAN_TURN',
  '**Session**: e41b9bd9-689e-4088-bff7-43e9a08ee621',
  '**Origin**: person',
  '**Source**: typed',
  '**Message Id**: 29b121a3',
  '**Open Questions**: 110e0441',
  '',
  '---',
  '',
  '## Question Answered',
  '**Timestamp**: 2026-12-03T17:27:02Z',
  '**Event**: QUESTION_ANSWERED',
  '**Stage**: intent-capture',
  '**Details**: Guide me',
  '**Person Reply**: Guide me',
  '**Message Id**: 29b121a3',
  '',
  '---',
  '',
].join('\n');
const answerMode = () => rewrite(AUDIT, (text) => text + MODE_ANSWERED);
// The same records with that question answered: what is open is the questions
// of the stage, whose answer slots nobody filled.
const withStageQuestions = async () => {
  await withRecords('question');
  await answerMode();
};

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

  // The page shows the questions of a run as a form below its message. A run
  // is told so, and what follows from it for what it writes.
  it.each([
    [
      'the page shows its questions as a form below the message',
      'The page renders "questions" as a form directly below "message": each question with its choices to pick from and a field for an answer in the person\'s own words.',
    ],
    [
      'the message ends before the questions and holds none of them',
      'The message ends before the questions. Do not list, number or quote the questions or their choices in it: the person would read each of them twice.',
    ],
    [
      'no line says how to reply',
      'Leave out every line about how to reply, such as which number to send or which row to pick for an answer in their own words. The form says that.',
    ],
    [
      'several open questions are asked together in one run',
      'When the workflow has you go through several open questions with the person, ask them together in one run and not one per run. The form shows all of them at once.',
    ],
    [
      'the message says why it asks, and is not shortened',
      '"message": what the person has to read, complete, in Markdown: what you did and found, and why you ask. It takes the place of your last chat message, so do not shorten it.',
    ],
    [
      'every question of the run is listed, in the wording of the workflow',
      'every question you ask in this run, in the order you ask them: its text, the choices you offer with label and description, and whether several can be chosen. Keep the wording of the workflow. Invent no question and leave none out.',
    ],
  ])('tells a run that %s', async (_name, sentence) => {
    const host = hostWith();
    await turnAidlc(turn(), host);
    expect(host.runs[0].instructions).toContain(sentence);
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
    await withStageQuestions();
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

// The files of the intent are in the workspace (native-references.js), and a
// turn is given where each is and what it came with: `intent` for an
// attachment of the intent, `reply` for a file of the answer the turn is
// given, `answer` for a file of an answer before it.
describe('what a run of AI-DLC is told of the files of the intent', () => {
  const reference = (name, filename, source) => ({
    path: `.aidlc/references/${name}`,
    filename,
    mimeType: 'text/markdown',
    ...(source ? { source } : {}),
  });
  const contract = reference('a1-contract.md', 'contract.md', 'intent');
  const sketch = reference('a2-sketch.png', 'sketch.png', 'intent');
  const schema = reference('b1-schema.md', 'schema.md', 'answer');
  // The name of a file is the member's: it is given as it is.
  const loadTest = reference('b2-load_test__final__v2.csv', 'load test (final) v2.csv', 'reply');
  const notes = reference('b3-notes.md', 'notes.md', 'reply');
  const lineOf = ({ path: file }) => `- ../../${file}`;
  const namedLineOf = (file) => `${lineOf(file)} (${file.filename})`;
  const attachmentsBlock = (...files) => [
    '',
    INTENT_FILES,
    ...files.map(lineOf),
    INTENT_FILES_READ,
  ];
  const answersBlock = (...files) => [
    '',
    ANSWER_FILES,
    ...files.map(namedLineOf),
    ANSWER_FILES_READ,
  ];
  const below = (reply, ...files) => [reply, '', REPLY_FILES, ...files.map(namedLineOf)].join('\n');

  // The system prompt of a turn without any file: how a run reports its end.
  let steering;
  beforeEach(async () => {
    const host = hostWith();
    await turnAidlc(turn(), host);
    [{ instructions: steering }] = host.runs;
  });
  const runsOf = async (over, answers) => {
    const host = hostWith(answers);
    await turnAidlc(turn(over), host);
    return host.runs;
  };
  const told = (...blocks) => [steering, ...blocks.flat()].join('\n');

  it('says how a run reports its end and nothing else for an intent without any file', () => {
    expect(steering).toEqual(STEERED);
    for (const sentence of [INTENT_FILES, ANSWER_FILES, REPLY_FILES, '.aidlc/references']) {
      expect(steering).not.toContain(sentence);
    }
  });

  it('tells of the attachments of the intent as it did before files came with answers', async () => {
    const [{ instructions, input }] = await runsOf({ references: [contract, sketch] });
    // The paths alone, without a name, and no word of an answer.
    expect(instructions).toBe(told(attachmentsBlock(contract, sketch)));
    expect(input).toBe(
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service, with a test.',
    );
  });

  it('takes a file that does not say what it came with for an attachment of the intent', async () => {
    const unsourced = [contract, sketch].map(({ source: _, ...file }) => file);
    const [{ instructions }] = await runsOf({ references: unsourced });
    expect(instructions).toBe(told(attachmentsBlock(contract, sketch)));
    // Also below an answer: it is no file of the reply.
    await withRecords('gate');
    const [{ input }] = await runsOf({ kind: 'answer', reply: 'Approve', references: unsourced });
    expect(input).toBe('Approve');
  });

  it('tells of the files of answers below the attachments, each with the name the member gave it', async () => {
    const [{ instructions }] = await runsOf({ references: [contract, schema, loadTest] });
    expect(instructions).toBe(told(attachmentsBlock(contract), answersBlock(schema, loadTest)));
    // A name with spaces and brackets stands as the member wrote it.
    expect(instructions).toContain(
      '- ../../.aidlc/references/b2-load_test__final__v2.csv (load test (final) v2.csv)',
    );
  });

  it('tells of the files of answers alone for an intent without an attachment', async () => {
    const [{ instructions }] = await runsOf({ references: [schema, notes] });
    expect(instructions).toBe(told(answersBlock(schema, notes)));
    expect(instructions).not.toContain(INTENT_FILES);
  });

  it('keeps the attachments and the files of answers apart, whatever order they come in', async () => {
    const [{ instructions }] = await runsOf({ references: [schema, contract, notes, sketch] });
    expect(instructions).toBe(
      told(attachmentsBlock(contract, sketch), answersBlock(schema, notes)),
    );
  });

  it('names a file that has no name by its path alone', async () => {
    const { filename: _, ...nameless } = notes;
    await withRecords('gate');
    const [{ instructions, input }] = await runsOf({
      kind: 'answer',
      reply: 'Approve',
      references: [nameless],
    });
    expect(instructions).toBe(
      told(['', ANSWER_FILES, '- ../../.aidlc/references/b3-notes.md', ANSWER_FILES_READ]),
    );
    expect(input).toBe(
      ['Approve', '', REPLY_FILES, '- ../../.aidlc/references/b3-notes.md'].join('\n'),
    );
  });

  it('gives an answer with the files that came with it below the words of the member', async () => {
    await withRecords('gate');
    const runs = await runsOf({
      kind: 'answer',
      reply: '1\n\nand keep it small',
      references: [contract, schema, loadTest, notes],
    });
    expect(runs).toEqual([
      {
        directory: PROJECT,
        // The files of this answer, and none of the intent or of an answer before.
        input: below('1\n\nand keep it small', loadTest, notes),
        instructions: told(attachmentsBlock(contract), answersBlock(schema, loadTest, notes)),
        schema: REPORTED,
        conversation: 'continue',
        environment: {},
      },
    ]);
    expect(runs[0].input).toBe(
      [
        '1',
        '',
        'and keep it small',
        '',
        REPLY_FILES,
        '- ../../.aidlc/references/b2-load_test__final__v2.csv (load test (final) v2.csv)',
        '- ../../.aidlc/references/b3-notes.md (notes.md)',
      ].join('\n'),
    );
  });

  // AI-DLC hands a PDF or a Word file to its own document tools, which take
  // files of the project only; the files of an intent lie beside it. A run is
  // told so, and how to read such a file, where one is listed, and only there.
  describe('with a PDF, a Word or an Excel file among them', () => {
    const spec = reference('a3-spec.pdf', 'spec.pdf', 'intent');
    const budget = reference('b4-budget.XLSX', 'Budget 2026.XLSX', 'answer');
    const review = reference('b5-review.docx', 'review.docx', 'reply');

    it('says once in the system prompt how they are read, below every list', async () => {
      await withRecords('gate');
      const [{ instructions }] = await runsOf({
        kind: 'continue',
        references: [contract, spec, schema, budget],
      });
      expect(instructions).toBe(
        told(attachmentsBlock(contract, spec), answersBlock(schema, budget), [OFFICE_FILES]),
      );
    });

    it.each([
      ['an attachment of the intent', [spec]],
      ['the file of an answer', [budget]],
    ])('says it in the system prompt for %s alone', async (_name, references) => {
      await withRecords('gate');
      const [{ instructions }] = await runsOf({ kind: 'continue', references });
      expect(instructions.endsWith(`\n${OFFICE_FILES}`)).toBe(true);
      expect(instructions.split(OFFICE_FILES)).toHaveLength(2);
    });

    it('says it below the files of an answer that holds one, and in its system prompt', async () => {
      await withRecords('gate');
      const [{ input, instructions }] = await runsOf({
        kind: 'answer',
        reply: 'Approve',
        references: [contract, notes, review],
      });
      expect(input).toBe([below('Approve', notes, review), OFFICE_FILES].join('\n'));
      expect(instructions).toBe(
        told(attachmentsBlock(contract), answersBlock(notes, review), [OFFICE_FILES]),
      );
    });

    it('does not say it below an answer whose own files are text, whatever the intent holds', async () => {
      await withRecords('gate');
      const [{ input, instructions }] = await runsOf({
        kind: 'answer',
        reply: 'Approve',
        references: [spec, notes],
      });
      expect(input).toBe(below('Approve', notes));
      expect(instructions).toBe(told(attachmentsBlock(spec), answersBlock(notes), [OFFICE_FILES]));
    });

    it('takes a file without a name by its path', async () => {
      await withRecords('gate');
      const [{ instructions }] = await runsOf({
        kind: 'continue',
        references: [{ path: '.aidlc/references/a4-plan.pdf' }],
      });
      expect(instructions.endsWith(`\n${OFFICE_FILES}`)).toBe(true);
    });

    it('says nothing of the kind for text, pictures and a name that only holds such an ending', async () => {
      await withRecords('gate');
      const [{ input, instructions }] = await runsOf({
        kind: 'answer',
        reply: 'Approve',
        references: [
          contract,
          sketch,
          schema,
          loadTest,
          reference('b6-pdf-notes.md', 'notes on the .pdf export.md', 'reply'),
        ],
      });
      expect(instructions).not.toContain('markitdown');
      expect(input).not.toContain('markitdown');
    });
  });

  // The reply names each file below the answer it came with. Two files of one
  // answer can have one name; only then a line says which answer a file is of.
  it('says which answer a file belongs to where two files of the answer have one name', async () => {
    await withRecords('gate');
    const picture = (name, question) => ({
      ...reference(name, 'image.png', 'reply'),
      mimeType: 'image/png',
      question,
    });
    const [{ input }] = await runsOf({
      kind: 'answer',
      reply:
        'First question\nAttached file: image.png\n\nSecond question\nAttached file: image.png',
      references: [
        picture('b7-image.png', 1),
        picture('b6-image.png', 0),
        picture('b8-image.png', null),
        picture('b9-image.png', 10),
        picture('c1-image.png', 20),
        picture('c2-image.png', 22),
        { ...notes, question: 1 },
      ],
    });
    expect(input.split('\n').slice(-8)).toEqual([
      REPLY_FILES,
      '- ../../.aidlc/references/b7-image.png (image.png), with the 2nd answer above',
      '- ../../.aidlc/references/b6-image.png (image.png), with the 1st answer above',
      '- ../../.aidlc/references/b8-image.png (image.png), with the answer as a whole',
      '- ../../.aidlc/references/b9-image.png (image.png), with the 11th answer above',
      '- ../../.aidlc/references/c1-image.png (image.png), with the 21st answer above',
      '- ../../.aidlc/references/c2-image.png (image.png), with the 23rd answer above',
      // A name that stands once says no more than before.
      '- ../../.aidlc/references/b3-notes.md (notes.md)',
    ]);
  });

  it('says no more than the name of a file whose name another answer also has', async () => {
    await withRecords('gate');
    const [{ input }] = await runsOf({
      kind: 'answer',
      reply: 'Approve',
      references: [
        { ...reference('b1-notes.md', 'notes.md', 'answer'), question: 0 },
        { ...notes, question: 0 },
      ],
    });
    expect(input).toBe(below('Approve', notes));
  });

  it('gives an answer that brought no file as the words of the member alone', async () => {
    await withRecords('gate');
    const [{ input, instructions }] = await runsOf({
      kind: 'answer',
      reply: 'Approve',
      references: [contract, schema],
    });
    expect(input).toBe('Approve');
    // The file of the answer before it is still said to be there.
    expect(instructions).toBe(told(attachmentsBlock(contract), answersBlock(schema)));
  });

  it('gives the answer with its files again after the conversation that asked was lost', async () => {
    await withRecords('gate');
    const runs = await runsOf(
      { kind: 'answer', reply: 'Approve', references: [schema, loadTest] },
      [{ lost: true }, { message: 'the gate again' }, { message: 'approved' }],
    );
    expect(
      runs.map(({ input, conversation, environment }) => [input, conversation, environment]),
    ).toEqual([
      [below('Approve', loadTest), 'continue', {}],
      // What shows the question again is no answer, and brings no file.
      ['/aidlc', 'new', UNATTENDED],
      [below('Approve', loadTest), 'continue', {}],
    ]);
    for (const run of runs) expect(run.instructions).toBe(told(answersBlock(schema, loadTest)));
  });

  // Only an answer is the word of a member, and only its input says which
  // files came with it. The other turns are told where the files are, in the
  // system prompt, as every run is.
  it.each([
    [
      'a first turn',
      { kind: 'start' },
      null,
      '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service, with a test.',
    ],
    ['a first turn that carries a workflow on', { kind: 'start' }, 'gate', '/aidlc'],
    ['a continuation', { kind: 'continue' }, 'in-progress', '/aidlc'],
    ['a resume', { kind: 'resume' }, 'in-progress', '/aidlc'],
  ])('gives %s no line of a file in its input', async (_name, over, recorded, input) => {
    if (recorded) await withRecords(recorded);
    // Also not for a file that is said to be one of a reply.
    const runs = await runsOf({ ...over, references: [contract, schema, loadTest] });
    expect(runs).toHaveLength(1);
    expect(runs[0].input).toBe(input);
    expect(runs[0].instructions).toBe(
      told(attachmentsBlock(contract), answersBlock(schema, loadTest)),
    );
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
    await withStageQuestions();
    expect(await endOf()).toEqual({
      result: 'waiting',
      message: 'what the CLI said last',
      wait: { kind: 'question', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('question'),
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
      begun: true,
      progress: progressAt('gate'),
    });
  });

  it('has work left when the workflow runs and AI-DLC asks nothing', async () => {
    await withRecords('in-progress');
    expect(await endOf()).toEqual({
      result: 'continue',
      message: 'what the CLI said last',
      begun: true,
      progress: progressAt('in-progress'),
    });
  });

  it('is done when the state of the workflow says it is complete and no stage is open', async () => {
    await withRecords('in-progress');
    // The run finishes the workflow that was in work before it.
    const host = hostWith(undefined, () => withRecords('completed'));
    expect(await turnAidlc(turn({ kind: 'continue' }), host)).toEqual({
      result: 'done',
      message: 'what the CLI said last',
      begun: true,
      progress: progressAt('completed'),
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
    await rewrite(AUDIT, (text) => text + logged);
    expect(await endOf()).toMatchObject({
      result: 'waiting',
      wait: { kind: 'question', subject: 'requirements-analysis' },
    });
    const answered = logged
      .replace('17:40:00Z', '17:41:00Z')
      .replace('DECISION_RECORDED', 'QUESTION_ANSWERED')
      .replace('## Decision Recorded', '## Question Answered');
    await rewrite(AUDIT, (text) => text + answered);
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

  // How far the workflow is goes by the lines of its stages alone. A file that
  // was not read says nothing of them; one that was read says so with or
  // without a status, and says null where its stages cannot be told.
  it.each([
    ['is not there', async () => unlink(inProject(RECORD, 'aidlc-state.md')), {}],
    [
      'holds no stage',
      async () =>
        rewrite(`${RECORD}/aidlc-state.md`, (text) => text.replaceAll(' — EXECUTE', ' - EXECUTE')),
      { progress: null },
    ],
    [
      'names no status',
      async () =>
        rewrite(`${RECORD}/aidlc-state.md`, (text) => text.replace(/^- \*\*Status\*\*:.*$/m, '')),
      { progress: progressAt('gate') },
    ],
    [
      'is a link to another file',
      async () => {
        const state = inProject(RECORD, 'aidlc-state.md');
        await cp(state, join(workspace, 'state-of-another-intent.md'));
        await unlink(state);
        await symlink(join(workspace, 'state-of-another-intent.md'), state);
      },
      {},
    ],
  ])(
    'cannot tell what happened when the state of the workflow %s',
    async (_name, arrange, says) => {
      await withRecords('gate');
      await arrange();
      expect(await endOf()).toEqual({
        result: 'needs-attention',
        message: 'what the CLI said last',
        found: 'the state of the AI-DLC workflow could not be read',
        ...says,
      });
    },
  );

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
  // A question as a run reports it, and as the wait of a turn holds it, which
  // is the shape of a gate.
  const plan = {
    question: 'Which plan should I run?',
    options: [
      { label: 'Express', description: 'Intent capture, requirements, code, build and test' },
      { label: 'Full', description: 'Every stage of the workflow' },
      { label: 'Something else' },
    ],
    multiple: false,
  };
  const planAsked = {
    text: 'Which plan should I run?',
    type: 'single',
    options: [
      { label: 'Express', description: 'Intent capture, requirements, code, build and test' },
      { label: 'Full', description: 'Every stage of the workflow' },
      { label: 'Something else' },
    ],
  };
  const approval = {
    question: 'Approve the intent capture?',
    options: [
      { label: 'Approve' },
      { label: 'Request changes', description: 'Say what to change' },
    ],
    multiple: false,
  };
  const approvalAsked = {
    text: 'Approve the intent capture?',
    type: 'single',
    options: [
      { label: 'Approve' },
      { label: 'Request changes', description: 'Say what to change' },
    ],
  };
  const planChoices = [
    '1. Express — Intent capture, requirements, code, build and test',
    '2. Full — Every stage of the workflow',
    '3. Something else',
  ];
  // The end of a run that brings the workflow to its end while it says that
  // it waits: the turn is done by the records, and has one text.
  const endOfLastRun = async (report) => {
    await withRecords('in-progress');
    const host = hostWith([said({ state: 'waiting', ...report })], () => withRecords('completed'));
    return turnAidlc(turn({ kind: 'answer', reply: 'x' }), host);
  };

  it('waits for the question a run reports before AI-DLC has made a workflow, with its choices', async () => {
    // No record of AI-DLC at all: the report alone says that the run asked.
    const report = {
      state: 'waiting',
      message: 'I read the request and propose a plan.',
      questions: [plan],
    };
    expect(await turnAidlc(turn(), hostWith([said(report)]))).toEqual({
      result: 'waiting',
      // The message is whole: a loop that knows no questions shows it alone.
      message: [
        'I read the request and propose a plan.',
        '',
        '**Which plan should I run?**',
        ...planChoices,
      ].join('\n'),
      // A loop that shows the questions on their own shows this above them.
      wait: {
        kind: 'question',
        questions: [planAsked],
        message: 'I read the request and propose a plan.',
      },
    });
  });

  // A wait holds the questions of the run twice. Its message is whole: the
  // message of the report with every question and its choices after it, also
  // where that message holds one already, so that no reader of the one text
  // misses a question. And the wait carries each question on its own, with
  // what the run said beside them.
  it.each([
    [
      'adds the text alone of a question without choices',
      { message: 'I need one thing.', questions: [{ question: 'Which port does it listen on?' }] },
      'I need one thing.\n\n**Which port does it listen on?**',
      [{ text: 'Which port does it listen on?', type: 'single', options: [] }],
    ],
    [
      'adds a question with its choices',
      { message: 'I propose a plan.', questions: [plan] },
      ['I propose a plan.', '', '**Which plan should I run?**', ...planChoices].join('\n'),
      [planAsked],
    ],
    [
      'adds a question and its choices also where the message holds the question',
      { message: 'I propose a plan. Which plan should I run?', questions: [plan] },
      [
        'I propose a plan. Which plan should I run?',
        '',
        '**Which plan should I run?**',
        ...planChoices,
      ].join('\n'),
      [planAsked],
    ],
    [
      'adds a question and its choices also where the message lists them',
      {
        message: 'Which plan should I run?\n\n1. **Express**\n2. **Full**\n3. Something else',
        questions: [plan],
      },
      [
        'Which plan should I run?\n\n1. **Express**\n2. **Full**\n3. Something else',
        '',
        '**Which plan should I run?**',
        ...planChoices,
      ].join('\n'),
      [planAsked],
    ],
    [
      'adds a question whose choices are letters, which every message holds',
      {
        message: 'Application Design is drafted. Before I Continue, three Decisions are open.',
        questions: [
          {
            question: 'Which store?',
            options: [
              { label: 'A', description: 'A table of its own' },
              { label: 'B', description: 'The table of the orders' },
              { label: 'C' },
            ],
          },
        ],
      },
      [
        'Application Design is drafted. Before I Continue, three Decisions are open.',
        '',
        '**Which store?**',
        '1. A — A table of its own',
        '2. B — The table of the orders',
        '3. C',
      ].join('\n'),
      [
        {
          text: 'Which store?',
          type: 'single',
          options: [
            { label: 'A', description: 'A table of its own' },
            { label: 'B', description: 'The table of the orders' },
            { label: 'C' },
          ],
        },
      ],
    ],
    [
      'adds a question without choices also where the message holds it',
      {
        message: 'Which port does it listen on?',
        questions: [{ question: 'Which port does it listen on?' }],
      },
      'Which port does it listen on?\n\n**Which port does it listen on?**',
      [{ text: 'Which port does it listen on?', type: 'single', options: [] }],
    ],
    [
      'lists several questions in the order they were asked',
      { message: 'Two things.', questions: [plan, { question: 'Any deadline?' }, approval] },
      [
        'Two things.',
        '',
        '**Which plan should I run?**',
        ...planChoices,
        '',
        '**Any deadline?**',
        '',
        '**Approve the intent capture?**',
        '1. Approve',
        '2. Request changes — Say what to change',
      ].join('\n'),
      [planAsked, { text: 'Any deadline?', type: 'single', options: [] }, approvalAsked],
    ],
  ])(
    '%s, in the message of a wait, and carries each question on its own in the wait',
    async (_name, report, message, questions) => {
      expect(await endOfRun(said({ state: 'waiting', ...report }))).toEqual({
        result: 'waiting',
        message,
        // What the run said beside the questions is its message as it wrote it.
        wait: { kind: 'question', questions, message: report.message },
      });
    },
  );

  it('says the last chat message of the CLI beside the questions of a report without a message', async () => {
    for (const message of ['', '   ', 12, undefined]) {
      expect(await endOfRun(said({ state: 'waiting', message, questions: [plan] }))).toEqual({
        result: 'waiting',
        // The whole message of such a report is its questions.
        message: ['**Which plan should I run?**', ...planChoices].join('\n'),
        wait: { kind: 'question', questions: [planAsked], message: 'the last chat message' },
      });
    }
  });

  it('says nothing beside the questions of a run that said nothing else at all', async () => {
    const found = await endOfRun(said({ state: 'waiting', message: '', questions: [plan] }, ''));
    expect(found).toEqual({
      result: 'waiting',
      message: ['**Which plan should I run?**', ...planChoices].join('\n'),
      wait: { kind: 'question', questions: [planAsked] },
    });
    expect(found.wait).not.toHaveProperty('message');
  });

  // An end that is no wait shows no question on its own: it has one text, the
  // message of the report with the questions and their choices after it.
  it.each([
    [
      'adds the text alone of a question without choices',
      { message: 'I need one thing.', questions: [{ question: 'Which port does it listen on?' }] },
      'I need one thing.\n\n**Which port does it listen on?**',
    ],
    [
      'adds a question with its choices',
      { message: 'I propose a plan.', questions: [plan] },
      ['I propose a plan.', '', '**Which plan should I run?**', ...planChoices].join('\n'),
    ],
    [
      'adds a question and its choices also where the message holds the question',
      { message: 'I propose a plan. Which plan should I run?', questions: [plan] },
      [
        'I propose a plan. Which plan should I run?',
        '',
        '**Which plan should I run?**',
        ...planChoices,
      ].join('\n'),
    ],
    [
      'adds a question whose choices are letters, which every message holds',
      {
        message: 'Application Design is drafted. Before I Continue, three Decisions are open.',
        questions: [{ question: 'Which store?', options: [{ label: 'A' }, { label: 'B' }] }],
      },
      [
        'Application Design is drafted. Before I Continue, three Decisions are open.',
        '',
        '**Which store?**',
        '1. A',
        '2. B',
      ].join('\n'),
    ],
    [
      'adds a question without choices also where the message holds it',
      {
        message: 'Which port does it listen on?',
        questions: [{ question: 'Which port does it listen on?' }],
      },
      'Which port does it listen on?\n\n**Which port does it listen on?**',
    ],
    [
      'shows the questions alone of a report without a message',
      { message: '', questions: [plan] },
      ['**Which plan should I run?**', ...planChoices].join('\n'),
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
    ],
  ])('%s, in the one text of a turn that is done', async (_name, report, message) => {
    expect(await endOfLastRun(report)).toEqual({
      result: 'done',
      message,
      begun: true,
      progress: progressAt('completed'),
    });
  });

  it('keeps the questions of a run in the one text of a turn that needs attention', async () => {
    await withRecords('gate');
    await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
      text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Completed'),
    );
    const report = { state: 'waiting', message: 'Intent capture is ready.', questions: [approval] };
    expect(await endOfRun(said(report))).toEqual({
      result: 'needs-attention',
      message: [
        'Intent capture is ready.',
        '',
        '**Approve the intent capture?**',
        '1. Approve',
        '2. Request changes — Say what to change',
      ].join('\n'),
      found: 'the AI-DLC workflow says it is complete while a stage is still open',
      begun: true,
      progress: progressAt('gate'),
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
        begun: true,
        progress: progressAt('in-progress'),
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
      wait: {
        kind: 'approval',
        subject: 'intent-capture',
        questions: [approvalAsked],
        message: 'Intent capture is ready.',
      },
      begun: true,
      progress: progressAt('gate'),
    });
  });

  it('waits for a question a run asked in the conversation, which no record of AI-DLC holds', async () => {
    await withRecords('in-progress');
    const asked = { question: 'Which command verifies the build?', options: [], multiple: false };
    const report = { state: 'waiting', message: 'One question.', questions: [asked] };
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: 'One question.\n\n**Which command verifies the build?**',
      wait: {
        kind: 'question',
        subject: 'requirements-analysis',
        questions: [{ text: 'Which command verifies the build?', type: 'single', options: [] }],
        message: 'One question.',
      },
      begun: true,
      progress: progressAt('in-progress'),
    });
  });

  it.each([
    [
      'the state of the workflow cannot be read',
      async () => unlink(inProject(RECORD, 'aidlc-state.md')),
      { kind: 'question' },
      // No state was read, so the end does not say that the work has begun,
      // and nothing of how far it is.
      {},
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
      { begun: true, progress: progressAt('question') },
    ],
  ])('still asks the member what a run reports when %s', async (_name, arrange, wait, says) => {
    await withStageQuestions();
    await arrange();
    const asked = { question: 'Which database do you use?', options: [], multiple: false };
    const report = { state: 'waiting', message: 'One question.', questions: [asked] };
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: 'One question.\n\n**Which database do you use?**',
      wait: {
        ...wait,
        questions: [{ text: 'Which database do you use?', type: 'single', options: [] }],
        message: 'One question.',
      },
      ...says,
    });
  });

  it.each([
    ['says it is working', { state: 'working', message: 'I wrote the questions down.' }],
    ['says the workflow is complete', { state: 'complete', message: 'All done.' }],
    ['reports nothing', null],
  ])('still waits for a question the records hold open when the run %s', async (_name, report) => {
    await withStageQuestions();
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: report?.message ?? 'the last chat message',
      wait: { kind: 'question', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('question'),
    });
  });

  it('has work left when the run says it is working and the records ask nothing', async () => {
    await withRecords('in-progress');
    expect(await endOfRun(said({ state: 'working', message: 'Half way.' }))).toEqual({
      result: 'continue',
      message: 'Half way.',
      begun: true,
      progress: progressAt('in-progress'),
    });
  });

  it('is not done because a run says the workflow is complete', async () => {
    await withRecords('in-progress');
    expect(
      await endOfRun(said({ state: 'complete', message: 'The workflow is complete.' })),
    ).toEqual({
      result: 'continue',
      message: 'The workflow is complete.',
      begun: true,
      progress: progressAt('in-progress'),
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
      begun: true,
      progress: progressAt('completed'),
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
      begun: true,
      // The status is not a line of a stage: every stage is as it was.
      progress: progressAt('completed'),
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
      begun: true,
      progress: progressAt('gate'),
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
      begun: true,
      progress: progressAt('in-progress'),
    });
  });

  // A card shows every question of a run as it was reported, or none. What a
  // gate cannot hold is not cut to fit: the wait then carries no question and
  // nothing said beside one. The message holds every question as it was
  // reported in either case; its own bound is the host's.
  const numbers = (length) => Array.from({ length }, (_unused, index) => index + 1);
  // What a run reports for questions a gate holds as `held`.
  const reportedAs = (held) => held.map(({ text, options }) => ({ question: text, options }));

  it('lists every question and choice of a run in the message when a gate cannot hold them, and none of them on its own', async () => {
    const questions = Array.from({ length: 40 }, (_unused, asked) => ({
      question: `Question ${asked + 1}?`,
      options: Array.from({ length: 20 }, (_none, choice) => ({ label: `Choice ${choice + 1}` })),
    }));
    const report = { message: 'Many questions.', questions };
    const message = [
      'Many questions.',
      ...numbers(40).map((asked) =>
        [
          `**Question ${asked}?**`,
          ...numbers(20).map((choice) => `${choice}. Choice ${choice}`),
        ].join('\n'),
      ),
    ].join('\n\n');
    expect(await endOfRun(said({ state: 'waiting', ...report }))).toEqual({
      result: 'waiting',
      message,
      wait: { kind: 'question' },
    });
    // The one text of an end that is no wait lists the same ones.
    await rm(inProject('aidlc'), { recursive: true, force: true });
    expect(await endOfLastRun(report)).toEqual({
      result: 'done',
      message,
      begun: true,
      progress: progressAt('completed'),
    });
  });

  it('keeps a question, a label and a description that are longer than a gate holds in the message, and shows none on its own', async () => {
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
    expect(found).toEqual({
      result: 'waiting',
      message: [
        'A long one.',
        '',
        `**${'q'.repeat(5000)}**`,
        `1. ${'l'.repeat(300)} — ${'d'.repeat(1500)}`,
      ].join('\n'),
      wait: { kind: 'question' },
    });
  });

  // Each bound of a gate on its own: the questions a gate holds at the bound,
  // and the message that lists them.
  it.each([
    [
      'the questions of a run',
      32,
      (count) =>
        numbers(count).map((asked) => ({
          text: `Question ${asked}?`,
          type: 'single',
          options: [],
        })),
      (count) =>
        ['At the bound.', ...numbers(count).map((asked) => `**Question ${asked}?**`)].join('\n\n'),
    ],
    [
      'the choices of a question',
      16,
      (count) => [
        {
          text: 'Which one?',
          type: 'single',
          options: numbers(count).map((choice) => ({ label: `Choice ${choice}` })),
        },
      ],
      (count) =>
        [
          'At the bound.',
          '',
          '**Which one?**',
          ...numbers(count).map((choice) => `${choice}. Choice ${choice}`),
        ].join('\n'),
    ],
    [
      'the characters of a question',
      4000,
      (count) => [{ text: 'q'.repeat(count), type: 'single', options: [] }],
      (count) => `At the bound.\n\n**${'q'.repeat(count)}**`,
    ],
    [
      'the characters of the label of a choice',
      200,
      (count) => [{ text: 'Which one?', type: 'single', options: [{ label: 'l'.repeat(count) }] }],
      (count) => `At the bound.\n\n**Which one?**\n1. ${'l'.repeat(count)}`,
    ],
    [
      'the characters of the description of a choice',
      1000,
      (count) => [
        {
          text: 'Which one?',
          type: 'single',
          options: [{ label: 'This one', description: 'd'.repeat(count) }],
        },
      ],
      (count) => `At the bound.\n\n**Which one?**\n1. This one — ${'d'.repeat(count)}`,
    ],
  ])(
    'holds %s to %i: the questions stand on their own at the bound, and none of them with one more',
    async (_name, bound, holding, listing) => {
      const report = (held) =>
        said({ state: 'waiting', message: 'At the bound.', questions: reportedAs(held) });
      const held = holding(bound);
      expect(await endOfRun(report(held))).toEqual({
        result: 'waiting',
        message: listing(bound),
        wait: { kind: 'question', questions: held, message: 'At the bound.' },
      });
      // One more: no question is left out of a card or cut in it, so there is
      // none. The message holds all of it, as the run reported it.
      expect(await endOfRun(report(holding(bound + 1)))).toEqual({
        result: 'waiting',
        message: listing(bound + 1),
        wait: { kind: 'question' },
      });
    },
  );

  // A list of questions is passed on whole or not at all: at most 32 KiB of
  // it, as a gate holds it. Nine questions without choices, of which the last
  // one fills the list up to `bytes`.
  const GATE_BYTES = 32 * 1024;
  const askedIn = (bytes) => {
    const held = (texts) => texts.map((text) => ({ text, type: 'single', options: [] }));
    const texts = Array.from({ length: 8 }, (_unused, index) =>
      `Question ${index + 1}? `.padEnd(3600, 'x'),
    );
    const room = bytes - Buffer.byteLength(JSON.stringify(held([...texts, ''])));
    texts.push('The last question? '.padEnd(room, 'x'));
    return { reported: texts.map((question) => ({ question })), held: held(texts) };
  };

  it('shows the questions of a run on their own up to 32 KiB of them', async () => {
    const { reported, held } = askedIn(GATE_BYTES);
    expect(Buffer.byteLength(JSON.stringify(held))).toBe(32_768);
    expect(
      await endOfRun(said({ state: 'waiting', message: 'Nine questions.', questions: reported })),
    ).toEqual({
      result: 'waiting',
      message: ['Nine questions.', ...reported.map(({ question }) => `**${question}**`)].join(
        '\n\n',
      ),
      wait: { kind: 'question', questions: held, message: 'Nine questions.' },
    });
  });

  it('keeps questions that are larger than that in sum in the message, and shows none on its own', async () => {
    const { reported, held } = askedIn(GATE_BYTES + 1);
    expect(Buffer.byteLength(JSON.stringify(held))).toBe(32_769);
    expect(
      await endOfRun(said({ state: 'waiting', message: 'Nine questions.', questions: reported })),
    ).toEqual({
      result: 'waiting',
      // Every question is there, in the order it was asked.
      message: ['Nine questions.', ...reported.map(({ question }) => `**${question}**`)].join(
        '\n\n',
      ),
      wait: { kind: 'question' },
    });
  });

  it('keeps as many questions as a gate shows in the message, with their choices, when their texts are long', async () => {
    await withRecords('gate');
    const questions = numbers(32).map((asked) => ({
      question: `Question ${asked}? `.padEnd(4000, 'x'),
      options: [{ label: `Yes to ${asked}`, description: 'Go on' }, { label: `No to ${asked}` }],
      multiple: asked % 2 === 0,
    }));
    expect(
      await endOfRun(said({ state: 'waiting', message: 'Intent capture is ready.', questions })),
    ).toEqual({
      result: 'waiting',
      message: [
        'Intent capture is ready.',
        ...numbers(32).map((asked) =>
          [
            `**${`Question ${asked}? `.padEnd(4000, 'x')}**`,
            `1. Yes to ${asked} — Go on`,
            `2. No to ${asked}`,
          ].join('\n'),
        ),
      ].join('\n\n'),
      // What the records say of the wait stays.
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
  });

  it('measures the questions in bytes, and not in characters', async () => {
    // 10,800 characters, each of three bytes.
    const questions = Array.from({ length: 9 }, (_unused, index) => ({
      question: `${index + 1}: ${'質'.repeat(1200)}`,
    }));
    expect(
      await endOfRun(said({ state: 'waiting', message: 'Nine questions.', questions })),
    ).toEqual({
      result: 'waiting',
      message: ['Nine questions.', ...questions.map(({ question }) => `**${question}**`)].join(
        '\n\n',
      ),
      wait: { kind: 'question' },
    });
  });

  it('drops a question without a text and a choice without a label', async () => {
    const report = {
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
    };
    const message = [
      'One real question.',
      '',
      '**Which database?**',
      '1. PostgreSQL',
      '2. SQLite',
      '3. Other — say which',
    ].join('\n');
    // What is dropped is no question and no choice: the one that is left
    // stands on its own, as a gate holds it.
    expect(await endOfRun(said({ state: 'waiting', ...report }))).toEqual({
      result: 'waiting',
      message,
      wait: {
        kind: 'question',
        questions: [
          {
            text: 'Which database?',
            type: 'single',
            options: [
              { label: 'PostgreSQL' },
              { label: 'SQLite' },
              { label: 'Other', description: 'say which' },
            ],
          },
        ],
        message: 'One real question.',
      },
    });
    // Nor does the one text of an end that is no wait hold them.
    expect(await endOfLastRun(report)).toEqual({
      result: 'done',
      message,
      begun: true,
      progress: progressAt('completed'),
    });
  });

  it('counts neither an entry without a text among the 32 questions of a gate, nor a choice without a label among its 16', async () => {
    // 40 entries, of which every fifth asks nothing: 32 questions. The first
    // offers 20 choices, of which every fifth has no label: 16 choices.
    const choices = numbers(20).map((choice) =>
      choice % 5 === 0 ? { description: `No label ${choice}` } : { label: `Choice ${choice}` },
    );
    const questions = numbers(40).map((entry) => {
      if (entry % 5 === 0) return { question: '   ', options: [{ label: `Nothing ${entry}` }] };
      return { question: `Question ${entry}?`, ...(entry === 1 ? { options: choices } : {}) };
    });
    const asked = numbers(40).filter((entry) => entry % 5 !== 0);
    const offered = numbers(20).filter((choice) => choice % 5 !== 0);
    expect(asked).toHaveLength(32);
    expect(offered).toHaveLength(16);
    expect(await endOfRun(said({ state: 'waiting', message: 'Many entries.', questions }))).toEqual(
      {
        result: 'waiting',
        // Every question that was asked is in the message, to the last one.
        message: [
          'Many entries.',
          [
            '**Question 1?**',
            ...offered.map((choice, index) => `${index + 1}. Choice ${choice}`),
          ].join('\n'),
          ...asked.slice(1).map((entry) => `**Question ${entry}?**`),
        ].join('\n\n'),
        wait: {
          kind: 'question',
          questions: asked.map((entry) => ({
            text: `Question ${entry}?`,
            type: 'single',
            options: entry === 1 ? offered.map((choice) => ({ label: `Choice ${choice}` })) : [],
          })),
          message: 'Many entries.',
        },
      },
    );
  });

  it('shows no question on its own when none of a report is left', async () => {
    const questions = [{ question: '   ' }, { options: [{ label: 'Yes' }] }, null];
    expect(
      await endOfRun(said({ state: 'waiting', message: 'Shall I go on?', questions })),
    ).toEqual({
      result: 'waiting',
      message: 'Shall I go on?',
      wait: { kind: 'question' },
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
    // A question says it in the word of a gate, and holds no other.
    expect(found).toEqual({
      result: 'waiting',
      message: [
        'Four questions.',
        '**Question 1?**',
        '**Question 2?**',
        '**Question 3?**',
        '**Question 4?**',
      ].join('\n\n'),
      wait: {
        kind: 'question',
        questions: [
          { text: 'Question 1?', type: 'multi', options: [] },
          { text: 'Question 2?', type: 'single', options: [] },
          { text: 'Question 3?', type: 'single', options: [] },
          { text: 'Question 4?', type: 'single', options: [] },
        ],
        message: 'Four questions.',
      },
    });
  });

  it('takes the questions of a run only when it says that it waits', async () => {
    const report = { state: 'working', message: 'I noted two things.', questions: [plan] };
    await withRecords('in-progress');
    expect(await endOfRun(said(report))).toEqual({
      result: 'continue',
      message: 'I noted two things.',
      begun: true,
      progress: progressAt('in-progress'),
    });
    // Where the records hold a question open, the wait is theirs alone.
    await rm(inProject('aidlc'), { recursive: true });
    await withStageQuestions();
    expect(await endOfRun(said(report))).toEqual({
      result: 'waiting',
      message: 'I noted two things.',
      wait: { kind: 'question', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('question'),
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
    wait: {
      kind: 'question',
      questions: [
        {
          text: 'Which plan should I run?',
          type: 'single',
          options: [{ label: 'Express' }, { label: 'Full' }],
        },
      ],
      message: 'I read the request.',
    },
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

  // AI-DLC 2.12 keeps the files of a session in a directory of its engine,
  // where 2.11 kept them beside the spaces.
  it('waits for the plan question where AI-DLC 2.12 keeps it, for a run that reports nothing', async () => {
    await withRecords('completed');
    await mkdir(inProject('aidlc/.aidlc-engine'), { recursive: true });
    await rename(inProject('aidlc/.aidlc-sessions'), inProject('aidlc/.aidlc-engine/sessions'));
    expect(await turnAidlc(turn(), hostWith())).toEqual({
      result: 'waiting',
      message: 'what the CLI said last',
      wait: { kind: 'question' },
    });
  });

  it('takes no plan question from a file of that name in another directory of the engine', async () => {
    await withRecords('completed');
    await mkdir(inProject('aidlc/.aidlc-engine'), { recursive: true });
    await rename(inProject('aidlc/.aidlc-sessions'), inProject('aidlc/.aidlc-engine/kept'));
    expect(await turnAidlc(turn(), hostWith())).toEqual({
      result: 'needs-attention',
      message: 'what the CLI said last',
      found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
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
      begun: true,
      // How far the new workflow is, and not the finished one beside it.
      progress: progressAt('gate'),
    });
    // A run that makes a workflow and brings it to its end in one go.
    await rm(inProject(SECOND), { recursive: true });
    await writeFile(inProject(POINTER), '261203-health-endpoint\n');
    expect(await turnAidlc(turn(), hostWith([], makesASecond('completed')))).toEqual({
      result: 'done',
      message: 'what the CLI said last',
      begun: true,
      progress: progressAt('completed'),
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
      begun: true,
      // The run changed the status alone: every stage is as it was.
      progress: progressAt('completed'),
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
      begun: true,
      progress: progressAt('completed'),
    });
  });

  it('is done by the records on a resume: the turn that failed may have finished the workflow', async () => {
    await withRecords('completed');
    const host = hostWith();
    expect(await turnAidlc(turn({ kind: 'resume' }), host)).toEqual({
      result: 'done',
      message: 'what the CLI said last',
      begun: true,
      // A resume is told of no finished workflow, so it says how far this is.
      progress: progressAt('completed'),
    });
    expect(host.runs.map(({ input, conversation }) => [input, conversation])).toEqual([
      ['/aidlc', 'new'],
    ]);
  });
});

describe('what the records of AI-DLC say of a question, for a run that reported none', () => {
  const endOf = async () => turnAidlc(turn({ kind: 'answer', reply: 'x' }), hostWith());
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
  // Every turn here ends beside a workflow in work whose state can be read, so
  // every end says that the work of the intent has begun, and how far it is:
  // no case changes the stages of `in-progress` but the one that says so.
  const waitingAt = (stage) => ({
    result: 'waiting',
    message: 'what the CLI said last',
    wait: { kind: 'question', subject: stage },
    begun: true,
    progress: progressAt('in-progress'),
  });
  const workLeft = {
    result: 'continue',
    message: 'what the CLI said last',
    begun: true,
    progress: progressAt('in-progress'),
  };
  const unread = {
    result: 'needs-attention',
    message: 'what the CLI said last',
    found: 'a record of the AI-DLC workflow could not be read',
    begun: true,
    progress: progressAt('in-progress'),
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
    expect(await endOf()).toEqual(workLeft);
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
    expect(await endOf()).toEqual(workLeft);
  });

  it('does not wait for a blank answer slot of a stage the workflow is not at', async () => {
    // A stage that has not begun: its questions are not asked yet.
    await questionsOf('construction', 'code-generation', '[Answer]:');
    expect(await endOf()).toEqual(workLeft);
  });

  it('does not wait for a blank answer slot of the stage it is at once that stage is finished', async () => {
    await questionsOf('inception', 'requirements-analysis', '[Answer]:');
    expect(await endOf()).toEqual(waitingAt('requirements-analysis'));
    // AI-DLC has completed the stage and has not moved on to the next one yet.
    for (const [marker, state] of [
      ['x', 'done'],
      ['S', 'skipped'],
    ]) {
      await rewrite(`${RECORD}/aidlc-state.md`, (text) =>
        text.replace(
          /^- \[.\] requirements-analysis — EXECUTE/m,
          `- [${marker}] requirements-analysis — EXECUTE`,
        ),
      );
      expect(await endOf()).toEqual({
        ...workLeft,
        progress: progressAt('in-progress', { 'requirements-analysis': state }),
      });
    }
  });

  it.each([
    ['a hidden directory of the record', '.kept/inception'],
    ['the directory of the audit log', 'audit'],
  ])('does not look for the questions of a stage in %s', async (_name, place) => {
    await questionsOf(place, 'requirements-analysis', '[Answer]:');
    expect(await endOf()).toEqual(workLeft);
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

// AI-DLC asks once per workflow how the person wants to answer the questions
// of a stage, and logs that question with a kind of its own. On the platform
// there is one way, so the adapter gives the reply in the same turn, and the
// member is asked the questions of the stage.
describe('the question of AI-DLC how its questions are to be answered', () => {
  const given = (host) =>
    host.runs.map(({ input, conversation, environment }) => [input, conversation, environment]);
  const mode = {
    question: 'How would you like to answer them?',
    options: [
      { label: 'Guide me', description: 'I ask the questions one at a time' },
      { label: "I'll edit the file", description: 'You fill in the questions file' },
      { label: 'Chat', description: 'We talk it through' },
    ],
    multiple: false,
  };
  const modeAsked = {
    text: 'How would you like to answer them?',
    type: 'single',
    options: [
      { label: 'Guide me', description: 'I ask the questions one at a time' },
      { label: "I'll edit the file", description: 'You fill in the questions file' },
      { label: 'Chat', description: 'We talk it through' },
    ],
  };
  // The run that asked it, and what a turn shows of that run alone.
  const asksTheMode = {
    message: 'The questions are in the file.',
    report: {
      state: 'waiting',
      message: 'I wrote three questions for intent capture.',
      questions: [mode],
    },
  };
  const modeChoices = [
    '1. Guide me — I ask the questions one at a time',
    "2. I'll edit the file — You fill in the questions file",
    '3. Chat — We talk it through',
  ];
  // This end and that of the run after the reply are read from the state of
  // the workflow that asked: both say that the work of the intent has begun,
  // and how far it is. The reply moves no stage: the stages are those of
  // `question` after either run.
  const waitsAtTheMode = {
    result: 'waiting',
    message: [
      'I wrote three questions for intent capture.',
      '',
      '**How would you like to answer them?**',
      ...modeChoices,
    ].join('\n'),
    wait: {
      kind: 'question',
      subject: 'intent-capture',
      questions: [modeAsked],
      message: 'I wrote three questions for intent capture.',
    },
    begun: true,
    progress: progressAt('question'),
  };
  // The run after the reply, which asks the questions of the stage.
  const asksTheStage = {
    message: 'Here is the first question.',
    report: {
      state: 'waiting',
      message: 'Two questions about the health endpoint.',
      questions: [
        {
          question: 'Does the contract of health-contract.md match what you need?',
          options: [
            { label: 'Yes', description: 'Implement this exact contract' },
            { label: 'No', description: 'I need a different response' },
          ],
          multiple: false,
        },
        {
          question: 'What should this first version leave out?',
          options: [{ label: 'Checks of dependencies' }, { label: 'Authentication' }],
          multiple: true,
        },
      ],
    },
  };
  const waitsAtTheStage = {
    result: 'waiting',
    message: [
      'Two questions about the health endpoint.',
      '',
      '**Does the contract of health-contract.md match what you need?**',
      '1. Yes — Implement this exact contract',
      '2. No — I need a different response',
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
            { label: 'No', description: 'I need a different response' },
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
    begun: true,
    progress: progressAt('question'),
  };
  // A turn of two runs says what both said: what the first run did and found
  // before it asked how to answer stays above what the run after the reply
  // says, in the one text and beside the questions. Whether the work has begun
  // is what the end of the run after the reply says of it.
  const EARLIER = 'I wrote three questions for intent capture.';
  const afterTheReply = (end) => ({
    ...end,
    message: `${EARLIER}\n\n${end.message}`,
    ...(end.wait?.questions
      ? { wait: { ...end.wait, message: `${EARLIER}\n\n${end.wait.message}` } }
      : {}),
  });
  // The question the adapter answers is not put to the member, so what the
  // first run said to put it is left out. The rest of what it said stays.
  it.each([
    [
      'the question alone',
      'How would you like to answer them?',
      waitsAtTheStage.message,
      waitsAtTheStage.wait.message,
    ],
    [
      'the question in other marks, space and case, below a sentence of the same paragraph',
      "I've created 3 questions at `the file`.\n**how would you   like to\nanswer them?**",
      `I've created 3 questions at \`the file\`.\n\n${waitsAtTheStage.message}`,
      `I've created 3 questions at \`the file\`.\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'what it found and the question in one paragraph',
      'The database has no health check. How would you like to answer them?',
      `The database has no health check.\n\n${waitsAtTheStage.message}`,
      `The database has no health check.\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'the question between two sentences of a paragraph',
      'The database has no health check. How would you like to answer them? The cache has one.',
      `The database has no health check. The cache has one.\n\n${waitsAtTheStage.message}`,
      `The database has no health check. The cache has one.\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'the question twice in a paragraph, once in marks',
      'How would you like to answer them? The database has no `health_check`. _How would you like to answer them?_',
      `The database has no \`health_check\`.\n\n${waitsAtTheStage.message}`,
      `The database has no \`health_check\`.\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'the question inside words that are marked as a whole',
      '**The database has no health check. How would you like to answer them?**',
      `**The database has no health check.**\n\n${waitsAtTheStage.message}`,
      `**The database has no health check.**\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'the question first inside words that are marked as a whole',
      '*How would you like to answer them? The database has no health check.*',
      `*The database has no health check.*\n\n${waitsAtTheStage.message}`,
      `*The database has no health check.*\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'the question with a mark before it that nothing closes, and space after it',
      'The folder holds no code yet.\n\n**How would you like to answer them? \n\nI wrote 3 questions.',
      `The folder holds no code yet.\n\nI wrote 3 questions.\n\n${waitsAtTheStage.message}`,
      `The folder holds no code yet.\n\nI wrote 3 questions.\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'a line of marks alone, which is no question',
      'The folder holds no code yet.\n\n```\n\nnpm test\n\n```\n\nHow would you like to answer them?',
      `The folder holds no code yet.\n\n\`\`\`\n\nnpm test\n\n\`\`\`\n\n${waitsAtTheStage.message}`,
      `The folder holds no code yet.\n\n\`\`\`\n\nnpm test\n\n\`\`\`\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'what it found, and then the question',
      'The folder holds no code yet.\n\nI wrote 3 questions.\n\nHow would you like to answer them?\n\nSay if you would rather switch.',
      `The folder holds no code yet.\n\nI wrote 3 questions.\n\nSay if you would rather switch.\n\n${waitsAtTheStage.message}`,
      `The folder holds no code yet.\n\nI wrote 3 questions.\n\nSay if you would rather switch.\n\n${waitsAtTheStage.wait.message}`,
    ],
    [
      'the question in words of its own',
      'Tell me how you want to answer.',
      `Tell me how you want to answer.\n\n${waitsAtTheStage.message}`,
      `Tell me how you want to answer.\n\n${waitsAtTheStage.wait.message}`,
    ],
  ])(
    'keeps of a first run that said %s what it said beside the question',
    async (_name, said, message, beside) => {
      await withRecords('question');
      const first = { ...asksTheMode, report: { ...asksTheMode.report, message: said } };
      const host = hostThatTakesTheReply([first, asksTheStage]);
      expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
        ...waitsAtTheStage,
        message,
        wait: { ...waitsAtTheStage.wait, message: beside },
      });
    },
  );

  it('leaves out the question as AI-DLC words it, with the questions file in the marks of a path', async () => {
    await withRecords('question');
    const file = 'aidlc/spaces/default/intents/261203-health-endpoint/intent-capture-questions.md';
    const first = {
      ...asksTheMode,
      report: {
        state: 'waiting',
        message: [
          'The folder has no code yet. If the work is on existing code, tell me.',
          `I've created 3 questions at \`${file}\`. How would you like to answer them?`,
        ].join('\n\n'),
        questions: [
          {
            ...mode,
            question: `I've created 3 questions at ${file}. How would you like to answer them?`,
          },
        ],
      },
    };
    const host = hostThatTakesTheReply([first, asksTheStage]);
    const found = 'The folder has no code yet. If the work is on existing code, tell me.';
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      ...waitsAtTheStage,
      message: `${found}\n\n${waitsAtTheStage.message}`,
      wait: { ...waitsAtTheStage.wait, message: `${found}\n\n${waitsAtTheStage.wait.message}` },
    });
  });

  it('leaves out a question that the report words inside marks and space', async () => {
    await withRecords('question');
    const first = {
      ...asksTheMode,
      report: {
        state: 'waiting',
        message: 'The folder holds no code yet.\n\nHow would you like to answer them?',
        questions: [{ ...mode, question: '** How would you like to answer them? **' }],
      },
    };
    const host = hostThatTakesTheReply([first, asksTheStage]);
    const found = 'The folder holds no code yet.';
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toMatchObject({
      message: `${found}\n\n${waitsAtTheStage.message}`,
      wait: { message: `${found}\n\n${waitsAtTheStage.wait.message}` },
    });
  });

  it('keeps what a first run said whose report holds a question of marks alone', async () => {
    await withRecords('question');
    const first = {
      ...asksTheMode,
      report: {
        state: 'waiting',
        message: 'The folder holds no code yet.\n\nI wrote 3 questions.',
        questions: [{ ...mode, question: '**' }],
      },
    };
    const host = hostThatTakesTheReply([first, asksTheStage]);
    const found = 'The folder holds no code yet.\n\nI wrote 3 questions.';
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      ...waitsAtTheStage,
      message: `${found}\n\n${waitsAtTheStage.message}`,
      wait: { ...waitsAtTheStage.wait, message: `${found}\n\n${waitsAtTheStage.wait.message}` },
    });
  });

  // A host whose CLI does with the reply what AI-DLC does: it logs the answer.
  const hostThatTakesTheReply = (answers, leaves = async () => {}) => {
    const host = hostWith(answers, async () => {
      if (host.runs.at(-1).input === 'Guide me') await answerMode();
      await leaves(host.runs.length);
    });
    return host;
  };
  // An entry of the audit log for a question, as AI-DLC writes one.
  const logged = (event, at, fields = []) =>
    [
      '',
      `## ${event}`,
      `**Timestamp**: 2026-12-03T${at}Z`,
      `**Event**: ${event}`,
      '**Stage**: intent-capture',
      ...fields,
      '',
      '---',
      '',
    ].join('\n');
  const log = (...entries) => rewrite(AUDIT, (text) => text + entries.join(''));
  // A run that asks something of its own, and what a turn shows of it.
  const asksSomething = {
    message: 'the last chat message',
    report: {
      state: 'waiting',
      message: 'One question.',
      questions: [{ question: 'Which database do you use?' }],
    },
  };
  const waitsForSomething = (wait) => ({
    result: 'waiting',
    message: 'One question.\n\n**Which database do you use?**',
    wait: {
      ...wait,
      questions: [{ text: 'Which database do you use?', type: 'single', options: [] }],
      message: 'One question.',
    },
  });

  it('gives the reply "Guide me" itself, into the conversation that asked, and reads the turn from the run that follows', async () => {
    await withRecords('question');
    const host = hostThatTakesTheReply([asksTheMode, asksTheStage]);
    const references = [{ path: '.aidlc/references/a1-contract.md', filename: 'contract.md' }];
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc', references }), host)).toEqual(
      afterTheReply(waitsAtTheStage),
    );
    expect(host.runs).toEqual([
      {
        directory: PROJECT,
        input: 'poc',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'continue',
        environment: {},
      },
      // AI-DLC takes this choice from a person only: the run is a reply, and
      // is not declared unattended.
      {
        directory: PROJECT,
        input: 'Guide me',
        instructions: STEERED,
        schema: REPORTED,
        conversation: 'continue',
        environment: {},
      },
    ]);
    // It is told what every run of the turn is told.
    expect(host.runs[1].instructions).toBe(host.runs[0].instructions);
    expect(host.runs[1].instructions).toContain('- ../../.aidlc/references/a1-contract.md');
  });

  it('gives its own reply without the files that came with the answer of the member', async () => {
    await withRecords('question');
    const host = hostThatTakesTheReply([asksTheMode, asksTheStage]);
    const references = [
      {
        path: '.aidlc/references/b1-schema.md',
        filename: 'schema.md',
        mimeType: 'text/markdown',
        source: 'reply',
      },
    ];
    await turnAidlc(turn({ kind: 'answer', reply: 'poc', references }), host);
    expect(given(host)).toEqual([
      [
        ['poc', '', REPLY_FILES, '- ../../.aidlc/references/b1-schema.md (schema.md)'].join('\n'),
        'continue',
        {},
      ],
      // The files came with what the member said, and not with this.
      ['Guide me', 'continue', {}],
    ]);
    // Both runs are told where the file is.
    expect(host.runs[0].instructions).toContain(ANSWER_FILES);
    expect(host.runs[1].instructions).toBe(host.runs[0].instructions);
  });

  it.each([
    [
      'a first turn that carries on a workflow in work',
      { kind: 'start' },
      [asksTheMode],
      [['/aidlc', 'new', UNATTENDED]],
    ],
    ['an answer', { kind: 'answer', reply: 'poc' }, [asksTheMode], [['poc', 'continue', {}]]],
    [
      'an answer whose conversation is gone',
      { kind: 'answer', reply: 'poc' },
      [{ lost: true }, { message: 'the plan again' }, asksTheMode],
      [
        ['poc', 'continue', {}],
        ['/aidlc', 'new', UNATTENDED],
        ['poc', 'continue', {}],
      ],
    ],
    ['a continuation', { kind: 'continue' }, [asksTheMode], [['/aidlc', 'continue', UNATTENDED]]],
    [
      'a continuation whose conversation is gone',
      { kind: 'continue' },
      [{ lost: true }, asksTheMode],
      [
        ['/aidlc', 'continue', UNATTENDED],
        ['/aidlc', 'new', UNATTENDED],
      ],
    ],
    ['a resume', { kind: 'resume' }, [asksTheMode], [['/aidlc', 'new', UNATTENDED]]],
  ])(
    'gives the reply at the end of %s, in the same conversation and never unattended',
    async (_name, over, before, runs) => {
      await withRecords('question');
      const host = hostThatTakesTheReply([...before, asksTheStage]);
      expect(await turnAidlc(turn(over), host)).toEqual(afterTheReply(waitsAtTheStage));
      expect(given(host)).toEqual([...runs, ['Guide me', 'continue', {}]]);
    },
  );

  it('gives the reply in a first turn whose run made the workflow and asked', async () => {
    const host = hostThatTakesTheReply([asksTheMode, asksTheStage], async (run) => {
      if (run === 1) await withRecords('question');
    });
    expect(await turnAidlc(turn(), host)).toEqual(afterTheReply(waitsAtTheStage));
    expect(given(host)).toEqual([
      [
        '/aidlc Add a health endpoint\n\nAdd GET /health to the HTTP service, with a test.',
        'new',
        {},
      ],
      ['Guide me', 'continue', {}],
    ]);
  });

  // What such a run said stays above what the run after the reply says. A
  // run that reports nothing has its last message, whole: no report says
  // which of its words put the question.
  const LAST = 'The database has no health check. How would you like to answer them?';
  it.each([
    [
      'says it is working',
      { state: 'working', message: 'I wrote the questions down.' },
      'I wrote the questions down.',
    ],
    ['reports nothing', null, LAST],
    [
      'says it waits and reports no question',
      { state: 'waiting', message: 'The database has no health check.' },
      'The database has no health check.',
    ],
    [
      'says it waits and reports more questions than a card holds',
      {
        state: 'waiting',
        message: 'The database has no health check. How would you like to answer them?',
        questions: [mode, ...Array.from({ length: 32 }, (_unused, n) => ({ question: `Q${n}?` }))],
      },
      'The database has no health check.',
    ],
  ])(
    'gives the reply for a question the records alone hold open, when the run %s',
    async (_name, report, earlier) => {
      await withRecords('question');
      const host = hostThatTakesTheReply([{ message: LAST, report }, asksTheStage]);
      expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
        ...waitsAtTheStage,
        message: `${earlier}\n\n${waitsAtTheStage.message}`,
        wait: {
          ...waitsAtTheStage.wait,
          message: `${earlier}\n\n${waitsAtTheStage.wait.message}`,
        },
      });
      expect(given(host)).toEqual([
        ['poc', 'continue', {}],
        ['Guide me', 'continue', {}],
      ]);
    },
  );

  it('gives the reply for the last question that was asked, although an earlier one was answered', async () => {
    await withRecords('summary-confirmation');
    // The summary is confirmed, and a later stage asks how to answer again.
    await log(
      logged('SUMMARY_CONFIRMATION_RECORDED', '17:28:30'),
      logged('DECISION_RECORDED', '17:29:00', [
        '**Decision**: How would you like to answer the questions?',
        "**Options**: Guide me,I'll edit the file,Chat",
        '**Question Kind**: answer-mode',
      ]),
    );
    const host = hostWith([asksTheMode, asksTheStage]);
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'Looks correct' }), host)).toEqual({
      ...afterTheReply(waitsAtTheStage),
      progress: progressAt('summary-confirmation'),
    });
    expect(given(host)).toEqual([
      ['Looks correct', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  it('gives the reply once in a turn: a run that leaves the question open after it ends the turn', async () => {
    await withRecords('question');
    // AI-DLC did not take the reply for an answer, and asks again. The
    // records stay as they were.
    const asksAgain = {
      message: 'the last chat message',
      report: { state: 'waiting', message: 'Please choose one of the three.', questions: [mode] },
    };
    const host = hostWith([asksTheMode, asksAgain, asksTheStage]);
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      result: 'waiting',
      message: [
        EARLIER,
        '',
        'Please choose one of the three.',
        '',
        '**How would you like to answer them?**',
        ...modeChoices,
      ].join('\n'),
      wait: {
        kind: 'question',
        subject: 'intent-capture',
        questions: [modeAsked],
        message: `${EARLIER}\n\nPlease choose one of the three.`,
      },
      begun: true,
      progress: progressAt('question'),
    });
    expect(given(host)).toEqual([
      ['poc', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  it('reads the end of the turn from the run after the reply, whatever it is', async () => {
    await withRecords('question');
    // The run after the reply goes on to the gate of the stage.
    const host = hostThatTakesTheReply(
      [asksTheMode, { message: 'Intent capture is ready. Approve?' }],
      async (run) => {
        if (run === 2) await withRecords('gate');
      },
    );
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      result: 'waiting',
      // What the first run said stays above it; a wait without questions has
      // nothing said beside them.
      message: `${EARLIER}\n\nIntent capture is ready. Approve?`,
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      // How far the run after the reply brought the workflow.
      progress: progressAt('gate'),
    });
    // And one that leaves work without a member is no wait.
    await rm(inProject('aidlc'), { recursive: true });
    await withRecords('question');
    const working = hostThatTakesTheReply(
      [
        asksTheMode,
        { message: 'the last chat message', report: { state: 'working', message: 'Half way.' } },
      ],
      async (run) => {
        if (run === 2) await withRecords('in-progress');
      },
    );
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), working)).toEqual({
      result: 'continue',
      message: `${EARLIER}\n\nHalf way.`,
      begun: true,
      progress: progressAt('in-progress'),
    });
    expect(given(working)).toEqual([
      ['poc', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  it('leaves the question to the member when the conversation is gone for the reply', async () => {
    await withRecords('question');
    const host = hostWith([asksTheMode, { lost: true }, asksTheStage]);
    // The turn does not fail, and no new conversation is started for it.
    expect(await turnAidlc(turn({ kind: 'resume' }), host)).toEqual(waitsAtTheMode);
    expect(given(host)).toEqual([
      ['/aidlc', 'new', UNATTENDED],
      ['Guide me', 'continue', {}],
    ]);
  });

  // A host whose CLI fails the run that is given `input`, as the real host
  // does for a CLI that exits with 1 or runs out of time: it throws.
  const hostWhoseRunFails = (input, answers, host = hostWith(answers)) => {
    const cli = host.cli;
    host.cli = async (run) => {
      const answer = await cli(run);
      if (run.input !== input) return answer;
      throw Object.assign(new Error('exit code 1'), { turnReason: 'cli_nonzero_exit' });
    };
    return host;
  };

  it('leaves the question to the member when the run of the reply fails, and does not fail the turn', async () => {
    await withRecords('question');
    const host = hostWhoseRunFails('Guide me', [asksTheMode, asksTheStage, asksTheStage]);
    // The turn ended at a question before the reply: that end stands, and the
    // reply is not given a second time.
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual(waitsAtTheMode);
    expect(given(host)).toEqual([
      ['poc', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  // The run of the reply can fail after AI-DLC took the reply. Its records
  // have moved on then: that question is answered, and another may be open.
  // The member is not asked a question that AI-DLC no longer asks. The turn
  // says what the first run found and that a member has to look.
  it.each([
    ['logged the answer', async () => {}],
    [
      'logged the answer and asked the next question',
      () =>
        log(
          logged('DECISION_RECORDED', '17:27:53', [
            '**Decision**: Does the contract of health-contract.md match what you need?',
            '**Options**: Yes,No',
          ]),
        ),
    ],
    [
      'left a file of the audit log that cannot be read',
      () => symlink(join(workspace, 'elsewhere.md'), inProject(RECORD, 'audit', 'another.md')),
    ],
  ])('asks for a member when the run of the reply fails after it %s', async (_name, leaves) => {
    await withRecords('question');
    const host = hostWhoseRunFails(
      'Guide me',
      [],
      hostThatTakesTheReply([asksTheMode, asksTheStage, asksTheStage], async (run) => {
        if (run === 2) await leaves();
      }),
    );
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      result: 'needs-attention',
      message: EARLIER,
      found:
        'the run that answered for the platform how the questions of AI-DLC are answered failed, and the records of AI-DLC no longer hold that question open',
      // The first run ended beside the workflow of the intent, and this end
      // says so in its place.
      begun: true,
      progress: progressAt('question'),
    });
    // The reply is not given a second time, and no run follows it.
    expect(given(host)).toEqual([
      ['poc', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  it('does not say that the work has begun for such an end when the first run was read from no state', async () => {
    await withRecords('question');
    await unlink(inProject(RECORD, 'aidlc-state.md'));
    const host = hostWhoseRunFails(
      'Guide me',
      [],
      hostThatTakesTheReply([asksTheMode, asksTheStage, asksTheStage]),
    );
    const end = await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host);
    expect(end).toMatchObject({ result: 'needs-attention', message: EARLIER });
    expect(end).not.toHaveProperty('begun');
    expect(given(host)).toEqual([
      ['poc', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  it('says what a first run without a report said when the run of the reply fails after it logged the answer', async () => {
    await withRecords('question');
    const host = hostWhoseRunFails(
      'Guide me',
      [],
      hostThatTakesTheReply([{ message: 'The database has no health check.' }, asksTheStage]),
    );
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toMatchObject({
      result: 'needs-attention',
      message: 'The database has no health check.',
    });
  });

  it('throws on what the run of the reply throws when that is no run that failed', async () => {
    await withRecords('question');
    const host = hostWith([asksTheMode, asksTheStage]);
    const { cli } = host;
    host.cli = async (run) => {
      if (run.input !== 'Guide me') return cli(run);
      // The host fails a run with the reason of the turn; this has none.
      throw new TypeError('not a run that failed');
    };
    await expect(turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).rejects.toThrow(
      new TypeError('not a run that failed'),
    );
  });

  it.each([
    ['a first turn', { kind: 'start' }, '/aidlc', 'new', UNATTENDED],
    ['an answer', { kind: 'answer', reply: 'poc' }, 'poc', 'continue', {}],
    ['a continuation', { kind: 'continue' }, '/aidlc', 'continue', UNATTENDED],
    ['a resume', { kind: 'resume' }, '/aidlc', 'new', UNATTENDED],
  ])(
    'fails %s whose own run fails, although the records hold that question open',
    async (_name, over, input, conversation, environment) => {
      await withRecords('question');
      const host = hostWhoseRunFails(input, [asksTheMode, asksTheStage]);
      // Only the run of the reply is spared: the failure of any other run is
      // the failure of the turn, as the host threw it.
      await expect(turnAidlc(turn(over), host)).rejects.toMatchObject({
        message: 'exit code 1',
        turnReason: 'cli_nonzero_exit',
      });
      expect(given(host)).toEqual([[input, conversation, environment]]);
    },
  );

  it.each([
    [
      'the question is answered: QUESTION_ANSWERED is logged after it',
      () => log(logged('QUESTION_ANSWERED', '17:27:02', ['**Details**: Guide me'])),
      { kind: 'question', subject: 'intent-capture' },
      { begun: true, progress: progressAt('question') },
    ],
    [
      'a later question of the stage is open instead, which has no kind',
      () =>
        log(
          logged('DECISION_RECORDED', '17:27:53', [
            '**Decision**: Does this all look correct before I generate the artifact?',
            '**Options**: Looks correct,Request changes',
            '**Question Type**: summary-confirmation',
          ]),
        ),
      { kind: 'question', subject: 'intent-capture' },
      { begun: true, progress: progressAt('question') },
    ],
    [
      'a later question of another kind is open instead',
      () =>
        log(
          logged('DECISION_RECORDED', '17:27:53', [
            '**Decision**: You asked me to keep it small. Keep that for next time?',
            '**Options**: Yes, for this project,Yes, for the team,No',
            '**Question Kind**: learnings-note',
          ]),
        ),
      { kind: 'question', subject: 'intent-capture' },
      { begun: true, progress: progressAt('question') },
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
      { kind: 'question', subject: 'intent-capture' },
      { begun: true, progress: progressAt('question') },
    ],
    [
      'a file of the audit log is larger than 16 MiB',
      // The file is extended with a hole: nothing is written.
      () => truncate(inProject(AUDIT), 16 * 1024 * 1024 + 1),
      { kind: 'question', subject: 'intent-capture' },
      { begun: true, progress: progressAt('question') },
    ],
    [
      'the pointers of AI-DLC name no workflow',
      () => unlink(inProject('aidlc/spaces/default/intents/active-intent')),
      { kind: 'question' },
      // No workflow was read, so the end does not say that the work has begun,
      // and nothing of how far it is.
      {},
    ],
  ])('gives no reply of its own when %s', async (_name, arrange, wait, says) => {
    await withRecords('question');
    await arrange();
    const host = hostWith([asksSomething, asksTheStage]);
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      ...waitsForSomething(wait),
      ...says,
    });
    expect(given(host)).toEqual([['poc', 'continue', {}]]);
  });

  // Which entry of the audit log is that question, by the two rules of the
  // engine of AI-DLC (isAnswerModeDecision): its kind says so, and an entry
  // without a kind is that question when it lists exactly the three choices.
  // The records of `question` hold the entry open, with these two fields; each
  // case has others in their place. The words of the question and its type
  // stay as they are in every case, and decide nothing.
  const CHOICES_AND_KIND =
    "**Options**: Guide me,I'll edit the file,Chat\n**Question Kind**: answer-mode\n";
  const recordedWith = async (fields) => {
    await withRecords('question');
    const entry = await readFile(inProject(AUDIT), 'utf8');
    expect(entry).toContain(
      `**Decision**: How would you like to answer the questions?\n${CHOICES_AND_KIND}**Question Id**: 110e0441\n**Question Type**: answer-mode\n`,
    );
    await writeFile(
      inProject(AUDIT),
      entry.replace(CHOICES_AND_KIND, fields.map((field) => `${field}\n`).join('')),
    );
  };

  it.each([
    [
      'its kind says so, whatever choices it lists',
      ['**Options**: Step by step,In the file', '**Question Kind**: answer-mode'],
    ],
    ['its kind says so, and it lists no choices', ['**Question Kind**: answer-mode']],
    [
      'it has no kind and lists exactly the three choices',
      ["**Options**: Guide me,I'll edit the file,Chat"],
    ],
    [
      'it has no kind and lists the three choices in another order',
      ["**Options**: Chat,Guide me,I'll edit the file"],
    ],
    [
      'it has no kind and lists the three choices in other case',
      ["**Options**: GUIDE ME,i'll Edit The File,chat"],
    ],
    [
      'it has no kind and lists the three choices with spaces around them',
      ["**Options**:   Guide me ,  I'll edit the file , Chat  "],
    ],
    [
      'it has no kind and lists the three choices and an empty one',
      ["**Options**: Guide me,I'll edit the file,,Chat,"],
    ],
    [
      'it has no kind and lists the three choices between bars',
      ["**Options**: | Guide me | I'll edit the file | Chat"],
    ],
    [
      'it has no kind and lists the three choices with a typographic apostrophe',
      ['**Options**: Guide me,I’ll edit the file,Chat'],
    ],
    // The engine reads a field also where it is an item of a list.
    ['its kind says so as an item of a list', ['- **Question Kind**: answer-mode']],
    [
      'it has no kind and lists the three choices as an item of a list',
      ["- **Options**: Guide me,I'll edit the file,Chat"],
    ],
  ])('gives the reply for an entry of the audit log when %s', async (_name, fields) => {
    await recordedWith(fields);
    const host = hostWith([asksTheMode, asksTheStage]);
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual(
      afterTheReply(waitsAtTheStage),
    );
    expect(given(host)).toEqual([
      ['poc', 'continue', {}],
      ['Guide me', 'continue', {}],
    ]);
  });

  it.each([
    ['it has no kind and lists no choices', []],
    ['it has no kind and lists two of the three choices', ['**Options**: Guide me,Chat']],
    [
      'it has no kind and lists a fourth choice beside the three',
      ["**Options**: Guide me,I'll edit the file,Chat,Skip the questions"],
    ],
    [
      'it has no kind and lists three choices of which one is another',
      ["**Options**: Guide me,I'll edit the file,Talk it through"],
    ],
    [
      'it has no kind and lists the three choices between bars in a list that starts with none',
      ["**Options**: Guide me,|I'll edit the file|Chat"],
    ],
    [
      'it has another kind, although it lists the three choices',
      ["**Options**: Guide me,I'll edit the file,Chat", '**Question Kind**: learnings-note'],
    ],
    [
      'it is a checkpoint, although it has no kind and lists the three choices',
      [
        "**Options**: Guide me,I'll edit the file,Chat",
        '**Checkpoint**: Consolidated Summary Confirmation',
      ],
    ],
    [
      'it is a checkpoint, although its kind says so',
      [
        "**Options**: Guide me,I'll edit the file,Chat",
        '**Question Kind**: answer-mode',
        '**Checkpoint**: Consolidated Summary Confirmation',
      ],
    ],
    // The engine reads the whole value of a field, and a field that is there
    // without a value is there.
    [
      'it is a checkpoint without a name, although it lists the three choices',
      ["**Options**: Guide me,I'll edit the file,Chat", '**Checkpoint**:'],
    ],
    [
      'its kind is there without a value, although it lists the three choices',
      ["**Options**: Guide me,I'll edit the file,Chat", '**Question Kind**:'],
    ],
    [
      'its kind says more than that',
      ['**Options**: Step by step,In the file', '**Question Kind**: answer-mode again'],
    ],
    [
      'the first of two kinds is another',
      ['**Question Kind**: learnings-note', '**Question Kind**: answer-mode'],
    ],
  ])('gives no reply of its own for an entry of the audit log when %s', async (_name, fields) => {
    await recordedWith(fields);
    // The run asks in the words of that question. They do not decide: the
    // member is asked what the run asked.
    const host = hostWith([asksTheMode, asksTheStage]);
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual(waitsAtTheMode);
    expect(given(host)).toEqual([['poc', 'continue', {}]]);
  });

  it('gives no reply of its own in the records of a later turn, where AI-DLC has its answer', async () => {
    await withRecords('summary-confirmation');
    const host = hostWith([asksSomething, asksTheStage]);
    expect(await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host)).toEqual({
      ...waitsForSomething({ kind: 'question', subject: 'intent-capture' }),
      begun: true,
      progress: progressAt('summary-confirmation'),
    });
    expect(given(host)).toEqual([['poc', 'continue', {}]]);
  });

  // The audit log holds the question open in each of these.
  it.each([
    [
      'needs attention because the state of the workflow cannot be read',
      () => unlink(inProject(RECORD, 'aidlc-state.md')),
      {
        result: 'needs-attention',
        message: 'what the CLI said last',
        found: 'the state of the AI-DLC workflow could not be read',
      },
    ],
    [
      'needs attention because the questions of the stage cannot be read',
      async () => {
        const file = inProject(RECORD, 'ideation/intent-capture/intent-capture-questions.md');
        await cp(file, join(workspace, 'questions-of-another-intent.md'));
        await unlink(file);
        await symlink(join(workspace, 'questions-of-another-intent.md'), file);
      },
      {
        result: 'needs-attention',
        message: 'what the CLI said last',
        found: 'a record of the AI-DLC workflow could not be read',
        begun: true,
        progress: progressAt('question'),
      },
    ],
    [
      'needs attention because the workflow says it is complete with a stage open',
      () =>
        rewrite(`${RECORD}/aidlc-state.md`, (text) =>
          text.replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Completed'),
        ),
      {
        result: 'needs-attention',
        message: 'what the CLI said last',
        found: 'the AI-DLC workflow says it is complete while a stage is still open',
        begun: true,
        progress: progressAt('question'),
      },
    ],
    [
      'is done by the state of the workflow',
      () =>
        rewrite(`${RECORD}/aidlc-state.md`, (text) =>
          text
            .replace(/^- \*\*Status\*\*:.*$/m, '- **Status**: Completed')
            .replaceAll(/^- \[.\] (.*) — EXECUTE/gm, '- [x] $1 — EXECUTE'),
        ),
      {
        result: 'done',
        message: 'what the CLI said last',
        begun: true,
        // Every stage the scope runs is done, as in the records of `completed`.
        progress: progressAt('completed'),
      },
    ],
  ])('gives no reply of its own in a turn that %s', async (_name, arrange, end) => {
    await withRecords('question');
    const host = hostWith([], arrange);
    expect(await turnAidlc(turn({ kind: 'continue' }), host)).toEqual(end);
    expect(given(host)).toEqual([['/aidlc', 'continue', UNATTENDED]]);
  });
});

// A resume after a turn that failed goes by whether the work of the intent
// has begun. From then on the request of the member is in a workflow of
// AI-DLC, and the bare `/aidlc` carries it on from the records; before that a
// resume has to bring the request again. An end that is read from the state
// of a workflow says so (`begun`). No other end says anything of it.
describe('which end of a turn of AI-DLC says that the work of the intent has begun', () => {
  const LAST = 'what the CLI said last';
  const STATE = `${RECORD}/aidlc-state.md`;
  const withStatus = (status) =>
    rewrite(STATE, (text) => text.replace(/^- \*\*Status\*\*:.*$/m, `- **Status**: ${status}`));
  // A run that says it asked the member something, in the conversation.
  const ASKED = 'Which port does it listen on?';
  const asks = { message: 'the last chat message', report: { state: 'waiting', message: ASKED } };

  // Every result the adapter reads from the state of a workflow. Such a turn
  // also says how far that workflow is.
  it.each([
    [
      'waits for an approval at an open gate',
      () => withRecords('gate'),
      {
        result: 'waiting',
        message: LAST,
        wait: { kind: 'approval', subject: 'intent-capture' },
        progress: progressAt('gate'),
      },
    ],
    [
      'waits for a question the run asked while a stage is in progress',
      () => withRecords('in-progress'),
      {
        result: 'waiting',
        message: ASKED,
        wait: { kind: 'question', subject: 'requirements-analysis' },
        progress: progressAt('in-progress'),
      },
      { says: [asks] },
    ],
    [
      'waits for a question only the questions file of the stage holds open',
      withStageQuestions,
      {
        result: 'waiting',
        message: LAST,
        wait: { kind: 'question', subject: 'intent-capture' },
        progress: progressAt('question'),
      },
    ],
    [
      'waits for a question only the audit log holds open',
      async () => {
        await withRecords('in-progress');
        await rewrite(
          AUDIT,
          (text) =>
            text +
            [
              '',
              '## Decision Recorded',
              '**Timestamp**: 2026-12-03T17:40:00Z',
              '**Event**: DECISION_RECORDED',
              '**Stage**: requirements-analysis',
              '**Decision**: Which command verifies the build?',
              '',
              '---',
              '',
            ].join('\n'),
        );
      },
      {
        result: 'waiting',
        message: LAST,
        wait: { kind: 'question', subject: 'requirements-analysis' },
        progress: progressAt('in-progress'),
      },
    ],
    [
      'has work left',
      () => withRecords('in-progress'),
      { result: 'continue', message: LAST, progress: progressAt('in-progress') },
    ],
    [
      'is done',
      () => withRecords('in-progress'),
      { result: 'done', message: LAST, progress: progressAt('completed') },
      // The run finishes the workflow that was in work before it.
      { leaves: () => withRecords('completed') },
    ],
    [
      'needs attention because the workflow says it is complete while a stage is open',
      async () => {
        await withRecords('gate');
        await withStatus('Completed');
      },
      {
        result: 'needs-attention',
        message: LAST,
        found: 'the AI-DLC workflow says it is complete while a stage is still open',
        progress: progressAt('gate'),
      },
    ],
    [
      'needs attention because a record of the workflow cannot be read',
      async () => {
        await withRecords('in-progress');
        await cp(inProject(AUDIT), join(workspace, 'audit-of-another-intent.md'));
        await symlink(
          join(workspace, 'audit-of-another-intent.md'),
          inProject(RECORD, 'audit', 'another-machine.md'),
        );
      },
      {
        result: 'needs-attention',
        message: LAST,
        found: 'a record of the AI-DLC workflow could not be read',
        progress: progressAt('in-progress'),
      },
    ],
    [
      'needs attention because the workflow is neither running nor complete',
      async () => {
        await withRecords('in-progress');
        await withStatus('Archived');
      },
      {
        result: 'needs-attention',
        message: LAST,
        found: 'the AI-DLC workflow is neither running nor complete: its status is "Archived"',
        progress: progressAt('in-progress'),
      },
    ],
  ])('says it of a turn that %s', async (_name, arrange, end, run) => {
    await arrange();
    const found = await turnAidlc(turn({ kind: 'continue' }), hostWith(run?.says, run?.leaves));
    expect(found).toEqual({ ...end, begun: true });
    // The word is the boolean itself, and nothing else that counts as true.
    expect(found.begun).toBe(true);
  });

  const stateIsGone = async () => {
    await withRecords('gate');
    await unlink(inProject(STATE));
  };

  it.each([
    [
      'waits for the choice of a plan before AI-DLC has made a workflow',
      () => withRecords('plan-question'),
      { result: 'waiting', message: LAST, wait: { kind: 'question' } },
    ],
    [
      'needs attention because AI-DLC made no workflow and the run asked nothing',
      async () => {},
      {
        result: 'needs-attention',
        message: LAST,
        found: 'the records of AI-DLC name no workflow in work, and the run asked nothing',
      },
    ],
    [
      'waits for a question the run asked beside a workflow whose state cannot be read',
      stateIsGone,
      { result: 'waiting', message: ASKED, wait: { kind: 'question' } },
      { says: [asks] },
    ],
    [
      'needs attention because the state of the workflow cannot be read',
      stateIsGone,
      {
        result: 'needs-attention',
        message: LAST,
        found: 'the state of the AI-DLC workflow could not be read',
      },
    ],
  ])('does not say it of a turn that %s', async (_name, arrange, end, run) => {
    await arrange();
    const found = await turnAidlc(turn(), hostWith(run?.says));
    expect(found).toEqual(end);
    // Nor does it say that the work has not begun: the end holds no word of it.
    expect(found).not.toHaveProperty('begun');
  });

  // The finished workflow of earlier work is not the work of this intent: the
  // pointers of AI-DLC stay on it until AI-DLC makes the next workflow.
  it.each([
    ['a first turn', { kind: 'start' }],
    ['an answer', { kind: 'answer', reply: 'Put it in the default space.' }],
    ['a continuation', { kind: 'continue' }],
  ])(
    'does not say it of %s beside a workflow that was complete before its run and is left as it was',
    async (_name, over) => {
      await withRecords('completed');
      const found = await turnAidlc(turn(over), hostWith([asks]));
      expect(found).toEqual({ result: 'waiting', message: ASKED, wait: { kind: 'question' } });
      expect(found).not.toHaveProperty('begun');
    },
  );

  // The kind of a turn decides what the CLI is given. What the end says of the
  // work is read from the records alone.
  it.each([
    ['a first turn', { kind: 'start' }],
    ['an answer', { kind: 'answer', reply: 'Approve' }],
    ['a continuation', { kind: 'continue' }],
    ['a resume', { kind: 'resume' }],
  ])(
    'says it of %s that ends beside a workflow in work, and not of one that ends without a workflow',
    async (_name, over) => {
      const without = await turnAidlc(turn(over), hostWith([asks]));
      expect(without).toEqual({ result: 'waiting', message: ASKED, wait: { kind: 'question' } });
      expect(without).not.toHaveProperty('begun');
      await withRecords('gate');
      expect(await turnAidlc(turn(over), hostWith())).toEqual({
        result: 'waiting',
        message: LAST,
        wait: { kind: 'approval', subject: 'intent-capture' },
        begun: true,
        progress: progressAt('gate'),
      });
    },
  );

  it('says it of a turn of two runs, as the run after the reply of the adapter left the workflow', async () => {
    await withRecords('question');
    // The first run asks how the questions are to be answered. The adapter
    // replies, AI-DLC logs the answer, and the run after it ends the turn.
    const host = hostWith(
      [
        {
          message: 'the last chat message',
          report: {
            state: 'waiting',
            message: 'I wrote three questions for intent capture.',
            questions: [{ question: 'How would you like to answer them?' }],
          },
        },
        { message: 'Here is the first question.' },
      ],
      async () => {
        if (host.runs.at(-1).input === 'Guide me') await answerMode();
      },
    );
    expect(await turnAidlc(turn({ kind: 'answer', reply: '1' }), host)).toEqual({
      result: 'waiting',
      message: 'I wrote three questions for intent capture.\n\nHere is the first question.',
      wait: { kind: 'question', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('question'),
    });
    expect(host.runs.map(({ input }) => input)).toEqual(['1', 'Guide me']);
  });
});

// A turn that ends beside a workflow of the intent says how far that workflow
// is (`progress`), for the plan and the stages the host shows: the phases of
// the section "Stage Progress" of `aidlc-state.md` in their order, each with
// its stages, and the scope of the workflow. It says null where the file is
// there and its stages cannot be told, and nothing where the turn left no
// workflow of the intent.
describe('how far the workflow is, as a turn of AI-DLC reports it', () => {
  const STATE = `${RECORD}/aidlc-state.md`;
  const LAST = 'what the CLI said last';
  // A first turn whose run makes the workflow, and leaves the records of a
  // fixture with the state file as `write` says.
  const turnThatWrites = async (name, write, answers) => {
    await rm(inProject('aidlc'), { recursive: true, force: true });
    return turnAidlc(
      turn(),
      hostWith(answers, async () => {
        await withRecords(name);
        await rewrite(STATE, write);
      }),
    );
  };
  // The same with a state file that `change` rewrote. A pattern that matched
  // nothing would leave the file as it was, and the case would hold for no
  // reason: the rewrite has to change it.
  const turnThatLeaves = (name, change = null, answers = undefined) =>
    turnThatWrites(
      name,
      (text) => {
        if (!change) return text;
        const changed = change(text);
        expect(changed).not.toBe(text);
        return changed;
      },
      answers,
    );
  // The same with `line` in the place of the line of the stage `id`.
  const turnWithLine = async (name, id, line) => {
    const found = await turnThatWrites(name, (text) =>
      text.replace(new RegExp(`^- \\[.\\] ${id} — .*$`, 'm'), line),
    );
    expect((await readFile(inProject(STATE), 'utf8')).split('\n')).toContain(line);
    return found;
  };
  // How a turn ends beside the records of `gate`. The cases below rewrite
  // what the end of a turn does not go by, so each of them ends like this.
  const atTheGate = {
    result: 'waiting',
    message: LAST,
    wait: { kind: 'approval', subject: 'intent-capture' },
    begun: true,
  };
  const stagesOf = (progress) => progress.phases.flatMap(({ stages }) => stages);
  const stageOf = (progress, id) => stagesOf(progress).find((stage) => stage.id === id);

  it('reports the phases of the state file in their order, each with its stages in theirs, and the scope', async () => {
    const { progress } = await turnThatLeaves('gate');
    expect(progress.scope).toBe('poc');
    // The id of a phase is its heading in lower case, and its name has a capital.
    expect(progress.phases.map(({ id, name }) => [id, name])).toEqual([
      ['initialization', 'Initialization'],
      ['ideation', 'Ideation'],
      ['inception', 'Inception'],
      ['construction', 'Construction'],
      ['operation', 'Operation'],
    ]);
    // Every line of a stage: the 8 the scope runs, and the 25 it leaves out.
    expect(stagesOf(progress)).toHaveLength(33);
    expect(stagesOf(progress).filter((stage) => stage.excluded)).toHaveLength(25);
    // A phase whose stages are all left out is a phase of the plan all the same.
    expect(progress.phases.at(-1).stages.every((stage) => stage.excluded)).toBe(true);
    // The whole tree and no key beside it: a stage has a state, or is left out.
    expect(progress).toStrictEqual(progressAt('gate'));
  });

  it.each(['question', 'summary-confirmation', 'in-progress', 'completed'])(
    'reports the stages as the state file of a real run holds them: %s',
    async (name) => {
      expect((await turnThatLeaves(name)).progress).toStrictEqual(progressAt(name));
    },
  );

  // How far a stage is, by the marker of its line: one case for every marker
  // AI-DLC writes, on a stage that the plan of the workflow runs.
  it.each([
    [' ', 'not started', 'pending'],
    ['-', 'in progress', 'running'],
    ['R', 'revised after a member rejected its gate', 'running'],
    ['?', 'awaiting approval', 'waiting'],
    ['x', 'completed', 'done'],
    ['S', 'skipped by a jump', 'skipped'],
  ])(
    'says of a stage the plan runs that is marked [%s], %s, that it is %s',
    async (marker, _meaning, state) => {
      const { progress } = await turnWithLine(
        'in-progress',
        'code-generation',
        `- [${marker}] code-generation — EXECUTE`,
      );
      expect(stageOf(progress, 'code-generation')).toStrictEqual({ id: 'code-generation', state });
      // No other stage is touched by it.
      expect(progress).toEqual(progressAt('in-progress', { 'code-generation': state }));
    },
  );

  it('leaves a stage out that the plan leaves out and that was never touched: it has no state', async () => {
    const { progress } = await turnWithLine(
      'in-progress',
      'user-stories',
      '- [ ] user-stories — SKIP',
    );
    expect(stageOf(progress, 'user-stories')).toStrictEqual({ id: 'user-stories', excluded: true });
  });

  // AI-DLC changes the word after the dash when the plan of a workflow
  // changes, and leaves the marker: such a stage was worked on.
  it.each([
    ['x', 'done'],
    ['S', 'skipped'],
    ['-', 'running'],
    ['R', 'running'],
    ['?', 'waiting'],
  ])(
    'keeps what a stage came to that the plan leaves out now: marked [%s], it is %s',
    async (marker, state) => {
      const found = await turnWithLine(
        'in-progress',
        'user-stories',
        `- [${marker}] user-stories — SKIP`,
      );
      expect(stageOf(found.progress, 'user-stories')).toStrictEqual({ id: 'user-stories', state });
      // The end of the turn goes by the stages the plan runs, and stays.
      expect(found).toEqual({
        result: 'continue',
        message: LAST,
        begun: true,
        progress: progressAt('in-progress', { 'user-stories': state }),
      });
    },
  );

  it.each([
    [
      'a line "Per unit: [TBD]" below the heading of a phase, as AI-DLC 2.11.0 and older wrote it',
      (text) =>
        text.replace('### CONSTRUCTION PHASE\n', '### CONSTRUCTION PHASE\nPer unit: [TBD]\n'),
    ],
    [
      'more blank lines and comments among its stages',
      (text) => text.replaceAll(' — SKIP\n', ' — SKIP\n\n<!-- a note of a plugin -->\n'),
    ],
    [
      'no comment and no blank line at all',
      (text) => text.replaceAll(/\n{2,}/g, '\n').replace(/^<!-- Checkbox states.*\n/m, ''),
    ],
    ['the line endings of Windows', (text) => text.replaceAll('\n', '\r\n')],
    ['no white space around the dash', (text) => text.replaceAll(/^(- \[.\] [a-z-]+) — /gm, '$1—')],
    [
      'more white space around the dash, with tabs',
      (text) => text.replaceAll(/^(- \[.\] [a-z-]+) — /gm, '$1 \t —\t  '),
    ],
    [
      'a reason after the word that leaves a stage out',
      (text) => text.replaceAll(' — SKIP\n', ' — SKIP: not in the scope poc\n'),
    ],
    [
      'a section of its units with a table, after the stages',
      (text) =>
        text.replace(
          '## Current Status\n',
          [
            '## Unit Progress',
            '',
            '| Unit | Stage | Status |',
            '| --- | --- | --- |',
            '| api | code-generation | [x] |',
            '| web | code-generation | [-] |',
            '',
            '## Current Status',
            '',
          ].join('\n'),
        ),
    ],
    [
      'a phase without a stage, which is no phase of the plan',
      (text) => text.replace('### OPERATION PHASE\n', '### REVIEW PHASE\n\n### OPERATION PHASE\n'),
    ],
    // Only the section of the stages is read for them.
    [
      'the heading of a phase and the line of a stage in a section before the stages',
      (text) =>
        text.replace(
          '## Stage Progress\n',
          '### PREPARATION PHASE\n- [x] warm-up — SKIP\n\n## Stage Progress\n',
        ),
    ],
    [
      'the heading of a phase and the line of a stage in a section after the stages',
      (text) => `${text}\n## Earlier Work\n### ARCHIVE PHASE\n- [x] clean-up — SKIP\n`,
    ],
  ])('reads the same stages from a state file that holds %s', async (_name, change) => {
    expect(await turnThatLeaves('gate', change)).toEqual({
      ...atTheGate,
      progress: progressAt('gate'),
    });
  });

  it('reads the end of the turn from a state file with the line endings of Windows as well', async () => {
    // The status ends its line. The end of that line is no part of it: the
    // workflow is running, and the turn goes on.
    const found = await turnThatLeaves('in-progress', (text) => text.replaceAll('\n', '\r\n'));
    expect(found).toMatchObject({ result: 'continue', begun: true });
    expect(found.progress).toStrictEqual(progressAt('in-progress'));
  });

  // The state file is written by the run of the intent, or comes with the
  // repository. Reading it must not take longer than its length, whatever a
  // line of it holds: the job of the turn reports that it is alive from the
  // same thread, and a turn whose job says nothing for too long is failed.
  // Each line here is one that a pattern which tries every split of a run of
  // space takes more than ten seconds for, and not hours: such a reader fails
  // the bound below, and the suite goes on.
  const SLOW = 5000;
  it.each([
    [
      'after the marks of a heading',
      (text) =>
        text.replace('### OPERATION PHASE\n', `###${' '.repeat(5000)}\n### OPERATION PHASE\n`),
      (progress) => progress,
    ],
    [
      'after the first word of a heading',
      (text) =>
        text.replace('### OPERATION PHASE\n', `### A${' '.repeat(200_000)}\n### OPERATION PHASE\n`),
      (progress) => progress,
    ],
    [
      // The host takes no scope that is longer than a name, and the stages.
      'inside the scope',
      (text) => text.replace('- **Scope**: poc\n', `- **Scope**: p${' '.repeat(100_000)}oc\n`),
      ({ phases }) => ({ phases }),
    ],
    // The gate is told by the line of its stage, whatever these two say.
    ...['Status', 'Current Stage'].map((field) => [
      `inside the field "${field}"`,
      (text) =>
        text.replace(
          new RegExp(`^- \\*\\*${field}\\*\\*: (\\w)`, 'm'),
          `- **${field}**: $1${' '.repeat(100_000)}`,
        ),
      (progress) => progress,
    ]),
  ])(
    'reads a state file with a long run of space %s in the time of its length',
    async (_name, change, reported) => {
      const started = performance.now();
      const found = await turnThatLeaves('gate', change);
      expect(performance.now() - started).toBeLessThan(SLOW);
      expect(found).toEqual({ ...atTheGate, progress: reported(progressAt('gate')) });
    },
  );

  it.each([
    ['no word before the last one', '### PHASE'],
    ['its marks and nothing else', '###'],
    ['no space after its marks', '###REVIEW PHASE'],
    ['another last word', '### REVIEW STAGES'],
    ['four marks', '#### REVIEW PHASE'],
  ])('passes over a line with %s as no heading of a phase', async (_name, line) => {
    // Among the stages of a phase: as a heading it would take the stages
    // below it into a phase of its own.
    const found = await turnThatLeaves('gate', (text) =>
      text.replace(
        '- [ ] deployment-pipeline — SKIP\n',
        `- [ ] deployment-pipeline — SKIP\n${line}\n`,
      ),
    );
    expect(found).toEqual({ ...atTheGate, progress: progressAt('gate') });
  });

  it('counts a stage that is listed twice as it stands first, and once', async () => {
    const found = await turnThatLeaves('gate', (text) =>
      text.replace('### OPERATION PHASE\n', '### OPERATION PHASE\n- [x] market-research — SKIP\n'),
    );
    // Left out, in its own phase. The second line would say that it is done.
    expect(stagesOf(found.progress).filter(({ id }) => id === 'market-research')).toStrictEqual([
      { id: 'market-research', excluded: true },
    ]);
    expect(found).toEqual({ ...atTheGate, progress: progressAt('gate') });
  });

  it('reads the end of the turn from a stage that is listed twice as it stands first as well', async () => {
    // The gate of the stage is open on its first line. A second line that
    // says it is completed would end the turn without the gate, while the
    // progress says that the stage waits.
    const found = await turnThatLeaves('gate', (text) =>
      text.replace(
        '### OPERATION PHASE\n',
        '### OPERATION PHASE\n- [x] intent-capture — EXECUTE\n',
      ),
    );
    expect(found).toEqual({ ...atTheGate, progress: progressAt('gate') });
  });

  it('reports no stages below a heading that names no phase the host could show, and leaves none of them out', async () => {
    // The stages of the phase would go with it, and the page would show the
    // others as if they were all.
    const found = await turnThatLeaves('gate', (text) =>
      text.replace('### OPERATION PHASE\n', '### 构思 PHASE\n'),
    );
    expect(found).toEqual({ ...atTheGate, progress: null });
  });

  it('reports a stage and a phase the platform has never heard of, as a plugin of AI-DLC brings them', async () => {
    const found = await turnThatLeaves('gate', (text) =>
      text
        .replace(
          '- [ ] build-and-test — EXECUTE\n',
          '- [ ] build-and-test — EXECUTE\n- [ ] threat-modelling — EXECUTE\n',
        )
        .replace(
          '## Current Status\n',
          '### SECURITY REVIEW PHASE\n- [ ] penetration-test — EXECUTE\n- [ ] soc2-evidence — SKIP\n\n## Current Status\n',
        ),
    );
    const expected = progressAt('gate');
    // Where the file lists it: after build-and-test, before ci-pipeline.
    expected.phases[3].stages.splice(6, 0, { id: 'threat-modelling', state: 'pending' });
    // The words of a heading are joined by hyphens in the id, and each has a
    // capital in the name.
    expected.phases.push({
      id: 'security-review',
      name: 'Security Review',
      stages: [
        { id: 'penetration-test', state: 'pending' },
        { id: 'soc2-evidence', excluded: true },
      ],
    });
    expect(found).toEqual({ ...atTheGate, progress: expected });
  });

  it('reports as many stages as the file lists: fewer than the 33 of AI-DLC, and more', async () => {
    // Two phases with ten stages: everything from the third phase on is gone.
    const fewer = await turnThatLeaves('gate', (text) =>
      text.replace(/### INCEPTION PHASE\n[\s\S]*?(?=## Current Status\n)/, ''),
    );
    expect(fewer).toEqual({
      ...atTheGate,
      progress: { scope: 'poc', phases: progressAt('gate').phases.slice(0, 2) },
    });
    expect(stagesOf(fewer.progress)).toHaveLength(10);
    // And 70 stages of plugins at the end of the last phase: none is cut.
    const added = Array.from({ length: 70 }, (_unused, index) => `plugin-stage-${index + 1}`);
    const more = await turnThatLeaves('gate', (text) =>
      text.replace(
        '\n## Current Status\n',
        `${added.map((id) => `- [ ] ${id} — SKIP`).join('\n')}\n\n## Current Status\n`,
      ),
    );
    const expected = progressAt('gate');
    expected.phases[4].stages.push(...added.map((id) => ({ id, excluded: true })));
    expect(more).toEqual({ ...atTheGate, progress: expected });
    expect(stagesOf(more.progress)).toHaveLength(103);
  });

  // Null says that the state file is there and its stages cannot be told. No
  // stage is guessed and none is left out: the host then shows the intent
  // without its stages. The turn ends as it ended.
  it.each([
    ['has no section of the stages', (text) => text.replace('## Stage Progress\n', '## Stages\n')],
    ['lists a stage above every phase', (text) => text.replace('### INITIALIZATION PHASE\n', '')],
  ])(
    'reports null for a state file that %s, and ends the turn as it ended',
    async (_name, change) => {
      expect(await turnThatLeaves('gate', change)).toEqual({ ...atTheGate, progress: null });
    },
  );

  it.each([
    ['the headings of its phases alone', (text) => text.replaceAll(/^- \[.\] .*\n/gm, '')],
    [
      'nothing at all',
      (text) =>
        text.replace(/## Stage Progress\n[\s\S]*?(?=## Current Status\n)/, '## Stage Progress\n\n'),
    ],
  ])('reports null for a section of the stages that holds %s', async (_name, change) => {
    // Without a stage the end of a turn cannot be read either, as before.
    expect(await turnThatLeaves('gate', change)).toEqual({
      result: 'needs-attention',
      message: LAST,
      found: 'the state of the AI-DLC workflow could not be read',
      progress: null,
    });
  });

  it.each([
    ['another word after the dash', '- [ ] market-research — DEFER'],
    ['a word that only begins as one', '- [ ] market-research — SKIPPED'],
    ['no word after the dash', '- [ ] market-research —'],
    ['a hyphen in the place of the dash', '- [ ] market-research - SKIP'],
    ['an id in capitals', '- [ ] Market-Research — SKIP'],
    ['an id of two words', '- [ ] market research — SKIP'],
    ['a marker of two characters', '- [xx] market-research — SKIP'],
    ['no marker between the brackets', '- [] market-research — SKIP'],
    ['a link, as an item of a list', '- [market research](market-research.md)'],
  ])(
    'reports null for a line that begins as the line of a stage and is none: %s',
    async (_name, line) => {
      expect(await turnWithLine('gate', 'market-research', line)).toEqual({
        ...atTheGate,
        progress: null,
      });
    },
  );

  it.each(['!', 'X', 's', 'r', '~', '✓'])(
    'reports null for a marker AI-DLC does not write today: [%s]',
    async (marker) => {
      // On a stage the plan leaves out, and on one it runs.
      for (const [id, plan] of [
        ['market-research', 'SKIP'],
        ['reverse-engineering', 'EXECUTE'],
      ]) {
        expect(await turnWithLine('gate', id, `- [${marker}] ${id} — ${plan}`)).toEqual({
          ...atTheGate,
          progress: null,
        });
      }
    },
  );

  // The scope is a word, as AI-DLC takes one. Whether the tree names one
  // decides nothing else: the stages are reported in either case.
  it.each(['MVP', 'feature-2.1', 'team_a+b@v2', '3', 's'.repeat(80)])(
    'reports the scope of the workflow as the state file names it: %s',
    async (scope) => {
      expect(
        await turnThatLeaves('gate', (text) =>
          text.replace('- **Scope**: poc\n', `- **Scope**: ${scope}\n`),
        ),
      ).toEqual({ ...atTheGate, progress: { ...progressAt('gate'), scope } });
    },
  );

  it('reports the scope without the space and the tabs around it', async () => {
    expect(
      await turnThatLeaves('gate', (text) =>
        text.replace('- **Scope**: poc\n', '- **Scope**:\t poc \t\n'),
      ),
    ).toEqual({ ...atTheGate, progress: progressAt('gate') });
  });

  it.each([
    ['is empty', (text) => text.replace('- **Scope**: poc\n', '- **Scope**:\n')],
    ['is nothing but space', (text) => text.replace('- **Scope**: poc\n', '- **Scope**:   \n')],
    [
      'is more than one word',
      (text) => text.replace('- **Scope**: poc\n', '- **Scope**: proof of concept\n'),
    ],
    ['is a path', (text) => text.replace('- **Scope**: poc\n', '- **Scope**: scopes/poc\n')],
    ['is not there', (text) => text.replace('- **Scope**: poc\n', '')],
    [
      // The host shows a scope as a name, and takes no tree with a longer one.
      'is a word longer than a name the host shows',
      (text) => text.replace('- **Scope**: poc\n', `- **Scope**: ${'s'.repeat(81)}\n`),
    ],
  ])(
    'names no scope where that of the state file %s, and reports the stages all the same',
    async (_name, change) => {
      const found = await turnThatLeaves('gate', change);
      expect(found).toEqual({ ...atTheGate, progress: { phases: progressAt('gate').phases } });
      expect(found.progress).not.toHaveProperty('scope');
    },
  );

  // AI-DLC writes these lines since 2.1.1. Nothing is decided by the version a
  // state file says it is: the records of the fixtures say 8.
  it.each([
    ['7', (text) => text.replace('- **State Version**: 8\n', '- **State Version**: 7\n')],
    ['9', (text) => text.replace('- **State Version**: 8\n', '- **State Version**: 9\n')],
    ['12', (text) => text.replace('- **State Version**: 8\n', '- **State Version**: 12\n')],
    ['none', (text) => text.replace('- **State Version**: 8\n', '')],
  ])(
    'reads the same stages whatever version the state file says it is: %s',
    async (_name, change) => {
      expect(await turnThatLeaves('gate', change)).toEqual({
        ...atTheGate,
        progress: progressAt('gate'),
      });
    },
  );

  // Which turns say it at all. The rule is the one the end of a turn is read
  // by: the workflow the pointers of AI-DLC name after the run, unless it was
  // complete before the run and is left as it was.
  it('says nothing of it before AI-DLC has made a workflow', async () => {
    await withRecords('plan-question');
    const found = await turnAidlc(turn(), hostWith());
    expect(found).toEqual({ result: 'waiting', message: LAST, wait: { kind: 'question' } });
    expect(found).not.toHaveProperty('progress');
  });

  it.each([
    ['a first turn', { kind: 'start' }],
    ['an answer', { kind: 'answer', reply: 'Put it in the default space.' }],
    ['a continuation', { kind: 'continue' }],
  ])(
    'says nothing of it in %s beside the finished work of an earlier time, whether the run asked something or not',
    async (_name, over) => {
      await withRecords('completed');
      const asks = {
        message: 'the last chat message',
        report: { state: 'waiting', message: 'Which plan should I run?' },
      };
      const asked = await turnAidlc(turn(over), hostWith([asks]));
      expect(asked).toEqual({
        result: 'waiting',
        message: 'Which plan should I run?',
        wait: { kind: 'question' },
      });
      // The stages of the intent stay as they are: those of the finished
      // workflow are not its own.
      expect(asked).not.toHaveProperty('progress');
      // A run that reports nothing waits for the plan question AI-DLC keeps.
      const silent = await turnAidlc(turn(over), hostWith());
      expect(silent).toEqual({ result: 'waiting', message: LAST, wait: { kind: 'question' } });
      expect(silent).not.toHaveProperty('progress');
    },
  );

  it.each([
    [
      'a resume beside a workflow that is complete, which is told of no finished one: every stage is done',
      'completed',
      { kind: 'resume' },
      { result: 'done', message: LAST, begun: true },
      ['/aidlc', 'new'],
    ],
    [
      'a first turn that finds a workflow in work and carries it on',
      'gate',
      { kind: 'start' },
      atTheGate,
      ['/aidlc', 'new'],
    ],
    [
      'a continuation beside a workflow in work',
      'in-progress',
      { kind: 'continue' },
      { result: 'continue', message: LAST, begun: true },
      ['/aidlc', 'continue'],
    ],
    ['an answer at a gate', 'gate', { kind: 'answer', reply: 'x' }, atTheGate, ['x', 'continue']],
  ])('says how far the workflow is in %s', async (_name, left, over, end, run) => {
    await withRecords(left);
    const host = hostWith();
    expect(await turnAidlc(turn(over), host)).toEqual({ ...end, progress: progressAt(left) });
    expect(host.runs.map(({ input, conversation }) => [input, conversation])).toEqual([run]);
  });

  // The state file of the workflow the pointers name. A file that is not
  // there says nothing, so the stages of the intent stay as they are. One
  // that is there says how far the workflow is by the lines of its stages
  // alone, also where the end of the turn cannot be read from it.
  const asksThePort = {
    message: 'the last chat message',
    report: { state: 'waiting', message: 'Which port does it listen on?' },
  };
  const unread = {
    result: 'needs-attention',
    message: LAST,
    found: 'the state of the AI-DLC workflow could not be read',
  };
  const waitsForThePort = {
    result: 'waiting',
    message: 'Which port does it listen on?',
    wait: { kind: 'question' },
  };
  const withoutStatus = (text) => text.replace(/^- \*\*Status\*\*:.*\n/m, '');
  const withoutPhases = (text) => withoutStatus(text).replaceAll(/^### .* PHASE\n/gm, '');
  it.each([
    [
      'says nothing of it where the state file is missing, in a turn that needs attention',
      () => unlink(inProject(STATE)),
      undefined,
      unread,
    ],
    [
      'says nothing of it where the state file is missing, in a turn that waits',
      () => unlink(inProject(STATE)),
      [asksThePort],
      waitsForThePort,
    ],
    [
      'says how far the workflow is where the state file has no status, in a turn that needs attention',
      () => rewrite(STATE, withoutStatus),
      undefined,
      { ...unread, progress: progressAt('gate') },
    ],
    [
      'says how far the workflow is where the state file has no status, in a turn that waits',
      () => rewrite(STATE, withoutStatus),
      [asksThePort],
      { ...waitsForThePort, progress: progressAt('gate') },
    ],
    [
      'says null where the state file has no status and its stages cannot be told, in a turn that needs attention',
      () => rewrite(STATE, withoutPhases),
      undefined,
      { ...unread, progress: null },
    ],
    [
      'says null where the state file has no status and its stages cannot be told, in a turn that waits',
      () => rewrite(STATE, withoutPhases),
      [asksThePort],
      { ...waitsForThePort, progress: null },
    ],
  ])('%s', async (_name, arrange, answers, end) => {
    await withRecords('gate');
    await arrange();
    const found = await turnAidlc(turn({ kind: 'answer', reply: 'x' }), hostWith(answers));
    expect(found).toEqual(end);
    expect('progress' in found).toBe('progress' in end);
  });

  it('says what the second run left in a turn of two runs: the stages are read after the reply of the adapter', async () => {
    await withRecords('question');
    // The first run asks how the questions are to be answered, with the stage
    // in progress. The adapter replies, and the run of the reply brings the
    // stage to its gate.
    const host = hostWith(
      [
        { message: 'The questions are in the file.' },
        { message: 'Intent capture is ready. Approve?' },
      ],
      async () => {
        if (host.runs.at(-1).input === 'Guide me') await withRecords('gate');
      },
    );
    const found = await turnAidlc(turn({ kind: 'answer', reply: 'poc' }), host);
    expect(host.runs.map(({ input }) => input)).toEqual(['poc', 'Guide me']);
    expect(found).toEqual({
      result: 'waiting',
      message: 'The questions are in the file.\n\nIntent capture is ready. Approve?',
      wait: { kind: 'approval', subject: 'intent-capture' },
      begun: true,
      progress: progressAt('gate'),
    });
    // Not as the first run left it, where the stage was in progress.
    expect(stageOf(found.progress, 'intent-capture')).toEqual({
      id: 'intent-capture',
      state: 'waiting',
    });
    expect(stageOf(progressAt('question'), 'intent-capture').state).toBe('running');
  });

  it('reports nothing of a turn that fails: it rejects as before, and reads no record after the failure', async () => {
    await withRecords('gate');
    const host = hostWith();
    const reads = [];
    const { read } = host;
    host.read = (file, options) => {
      reads.push(file);
      return read(file, options);
    };
    // The host fails a run with the reason of the turn.
    let readBefore = null;
    host.cli = async () => {
      readBefore = reads.length;
      throw Object.assign(new Error('exit code 1'), { turnReason: 'cli_nonzero_exit' });
    };
    await expect(turnAidlc(turn({ kind: 'continue' }), host)).rejects.toMatchObject({
      message: 'exit code 1',
      turnReason: 'cli_nonzero_exit',
    });
    expect(readBefore).toBeGreaterThan(0);
    expect(reads).toHaveLength(readBefore);
    // And so a turn the adapter fails itself: no conversation can be had.
    const lost = hostWith([{ lost: true }, { lost: true }]);
    await expect(turnAidlc(turn({ kind: 'continue' }), lost)).rejects.toMatchObject({
      failedByAdapter: true,
    });
  });

  // The adapter reads the workspace through the host, which follows no link
  // and reads no more than it is asked for (native-workspace.js).
  it('reads the state file through the host alone: it reports what the host gives it, and not the file at that path', async () => {
    await withRecords('gate');
    const later = await readFile(join(records, 'in-progress', STATE), 'utf8');
    const host = hostWith();
    const { read } = host;
    // The host answers for the state file with that of a later turn.
    host.read = (file, options) => (file === join(PROJECT, STATE) ? later : read(file, options));
    expect(await turnAidlc(turn({ kind: 'continue' }), host)).toEqual({
      result: 'continue',
      message: LAST,
      begun: true,
      progress: progressAt('in-progress'),
    });
  });

  it('reports no stage of a state file that is a link, and does not fail the turn for it', async () => {
    await withRecords('gate');
    // The state of another intent, which a run put in the place of its own.
    const other = join(workspace, 'state-of-another-intent.md');
    await cp(join(records, 'in-progress', STATE), other);
    await unlink(inProject(STATE));
    await symlink(other, inProject(STATE));
    const found = await turnAidlc(turn({ kind: 'continue' }), hostWith([asksThePort]));
    expect(found).toEqual(waitsForThePort);
    expect(found).not.toHaveProperty('progress');
  });

  it('reports no stage of a state file that is larger than a turn reads one: 512 KiB', async () => {
    await withRecords('gate');
    // The file is extended with a hole, after its last section: every line
    // of a stage is still there.
    await truncate(inProject(STATE), 512 * 1024 + 1);
    const found = await turnAidlc(turn({ kind: 'continue' }), hostWith());
    expect(found).toEqual(unread);
    expect(found).not.toHaveProperty('progress');
    // A file of exactly that size is read, with its stages.
    await truncate(inProject(STATE), 512 * 1024);
    expect(await turnAidlc(turn({ kind: 'continue' }), hostWith())).toEqual({
      ...atTheGate,
      progress: progressAt('gate'),
    });
  });
});
