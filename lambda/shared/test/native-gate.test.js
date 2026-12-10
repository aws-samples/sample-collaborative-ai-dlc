import { describe, expect, it } from 'vitest';
import {
  NATIVE_FILES_ALONE,
  NATIVE_GATE_QUESTIONS_BYTES,
  NATIVE_REPLY_CHARACTERS,
  answeredNativeGate,
  nativeGateAnswerIssue,
  nativeGatePrompt,
  nativeGateQuestions,
  nativeGateReply,
  nativeTurnGate,
  readNativeGateAnswer,
  readNativeQuestions,
  storedNativeGateAnswer,
} from '../native-gate.js';

const gate = (text, options) => ({ questions: nativeGateQuestions(text, options) });
const freeText = (text) => ({ answers: [{ selectedOptions: [], freeText: text }] });

// What a turn reports when it asks: a choice of one, a choice of several, and
// a question without choices.
const PLAN = {
  text: 'Which plan should this run?',
  type: 'single',
  options: [
    { label: 'express', description: 'Six stages' },
    { label: 'poc', description: 'Four stages' },
  ],
};
const CHECKS = {
  text: 'Which checks should run?\n\nPick every one that applies.',
  type: 'multi',
  options: [{ label: 'Lint' }, { label: 'Tests' }, { label: 'Other (please specify)' }],
};
const NAME = { text: 'What is the service called?', type: 'single', options: [] };
const gateOf = (...questions) => ({ questions: JSON.stringify(questions) });

describe('the questions of a native gate', () => {
  it('holds the message as one free-text question of the question editor', () => {
    expect(JSON.parse(nativeGateQuestions('Which plan?\n\nI propose poc.'))).toEqual([
      { text: 'Which plan?\n\nI propose poc.', type: 'single', options: [] },
    ]);
  });

  it('keeps the options with their descriptions, and leaves out an empty description', () => {
    expect(
      JSON.parse(
        nativeGateQuestions('Stopped.', [
          { label: 'Continue', description: 'Carry on' },
          { label: 'Other', description: '' },
        ]),
      )[0].options,
    ).toEqual([{ label: 'Continue', description: 'Carry on' }, { label: 'Other' }]);
  });
});

describe('the questions a turn reports', () => {
  it('are taken as a gate holds them, in their order', () => {
    expect(readNativeQuestions([PLAN, CHECKS, NAME])).toEqual([PLAN, CHECKS, NAME]);
  });

  it('keep what a gate shows and nothing else of an entry', () => {
    expect(
      readNativeQuestions([
        {
          text: '  Which plan?  ',
          type: 'single',
          multiple: true,
          options: [{ label: ' poc ', description: ' Four stages ', value: 7 }, { label: 'mvp' }],
          stage: 'intent-capture',
        },
      ]),
    ).toEqual([
      {
        text: 'Which plan?',
        type: 'single',
        options: [{ label: 'poc', description: 'Four stages' }, { label: 'mvp' }],
      },
    ]);
  });

  it('take a question without options as one for a reply in free text', () => {
    expect(readNativeQuestions([{ text: 'Why?', type: 'single' }])).toEqual([
      { text: 'Why?', type: 'single', options: [] },
    ]);
  });

  it.each([null, '', undefined])('leave out a description that is %j', (description) => {
    expect(
      readNativeQuestions([{ text: '?', type: 'single', options: [{ label: 'A', description }] }]),
    ).toEqual([{ text: '?', type: 'single', options: [{ label: 'A' }] }]);
  });

  it('take as many questions and options as the bounds allow', () => {
    const options = Array.from({ length: 16 }, (_, index) => ({ label: `Option ${index}` }));
    const questions = Array.from({ length: 32 }, (_, index) => ({
      text: `Question ${index}?`,
      type: 'single',
      options,
    }));
    expect(readNativeQuestions(questions)).toEqual(questions);
  });

  it.each([
    ['nothing', undefined],
    ['no list', { text: 'Which plan?' }],
    ['an empty list', []],
    ['a question too many', Array.from({ length: 33 }, () => NAME)],
    ['an entry that is no question', [PLAN, 'Which plan?']],
    ['a question without a text', [{ type: 'single', options: [] }]],
    ['a question with a blank text', [{ ...NAME, text: '  \n ' }]],
    ['a text that is no string', [{ ...NAME, text: 7 }]],
    ['a text that is too long', [{ ...NAME, text: 'x'.repeat(4001) }]],
    ['a type the editor does not know', [{ ...NAME, type: 'ranking' }]],
    ['no type', [{ text: 'Why?', options: [] }]],
    ['options that are no list', [{ ...NAME, options: 'yes or no' }]],
    [
      'an option too many',
      [{ ...NAME, options: Array.from({ length: 17 }, () => ({ label: 'A' })) }],
    ],
    ['an option that is no object', [{ ...NAME, options: ['A'] }]],
    ['an option without a label', [{ ...NAME, options: [{ description: 'Four stages' }] }]],
    ['a label that is too long', [{ ...NAME, options: [{ label: 'x'.repeat(201) }] }]],
    [
      'a description that is too long',
      [{ ...NAME, options: [{ label: 'A', description: 'x'.repeat(1001) }] }],
    ],
    ['a description that is no text', [{ ...NAME, options: [{ label: 'A', description: 7 }] }]],
  ])('are not taken with %s: no question is cut or left out', (_name, questions) => {
    expect(readNativeQuestions(questions)).toBeNull();
  });

  it('are bounded in sum, in bytes, so that a gate stays within what a row and a step hold', () => {
    // One question of this size is far within its own bounds; nine of them
    // are not within the sum.
    const large = { text: 'x'.repeat(3900), type: 'single', options: [] };
    const fits = Array.from({ length: 8 }, () => large);
    expect(Buffer.byteLength(JSON.stringify(fits))).toBeLessThanOrEqual(
      NATIVE_GATE_QUESTIONS_BYTES,
    );
    expect(readNativeQuestions(fits)).toEqual(fits);
    expect(readNativeQuestions([...fits, large])).toBeNull();
    // Wide characters count by their bytes: the same number of them is too much.
    const wide = Array.from({ length: 8 }, () => ({ ...large, text: '界'.repeat(3900) }));
    expect(readNativeQuestions(wide)).toBeNull();
  });
});

describe('the gate of a turn that waits', () => {
  // Everything a member has to read, the questions included as text.
  const WHOLE = 'Requirements are captured.\n\n**Which plan should this run?**\n1. express\n2. poc';

  it('asks each question the turn reported, below what it said beside them', () => {
    const turn = {
      message: WHOLE,
      wait: {
        kind: 'question',
        subject: 'requirements-analysis',
        questions: [PLAN, CHECKS, NAME],
        message: '\nRequirements are captured.\n\n| Artifact | Contents |\n|---|---|\n',
      },
    };
    const built = nativeTurnGate(turn, 'The agent waits for an answer.');
    expect(JSON.parse(built.questions)).toEqual([PLAN, CHECKS, NAME]);
    expect(built).toMatchObject({
      message: 'Requirements are captured.\n\n| Artifact | Contents |\n|---|---|',
      prompt: 'Which plan should this run?',
      count: 3,
    });
  });

  it.each([undefined, null, '', '  \n', 7])(
    'has no message when the turn said %j beside its questions',
    (beside) => {
      const built = nativeTurnGate(
        { message: WHOLE, wait: { questions: [PLAN], message: beside } },
        'It waits.',
      );
      expect(built).toMatchObject({
        message: null,
        prompt: 'Which plan should this run?',
        count: 1,
      });
      expect(JSON.parse(built.questions)).toEqual([PLAN]);
    },
  );

  it('cuts what the turn said beside its questions at what a turn may say', () => {
    const built = nativeTurnGate(
      { message: WHOLE, wait: { questions: [PLAN], message: 'x'.repeat(30_001) } },
      'It waits.',
    );
    expect(built.message).toBe('x'.repeat(30_000));
  });

  it.each([
    ['reported no questions', { kind: 'approval' }],
    ['reported no wait', undefined],
    ['reported questions a gate cannot hold', { questions: [{ text: 'Why?' }], message: 'Hm.' }],
    [
      'reported them in the shape of an earlier runtime',
      { questions: [{ question: 'Which plan?', options: [{ label: 'poc' }], multiple: false }] },
    ],
    ['reported a list without a question', { questions: [], message: 'Hm.' }],
  ])(
    'asks one question in free text, the whole message with its questions, when the turn %s',
    (_name, wait) => {
      const built = nativeTurnGate({ message: WHOLE, wait }, 'It waits.');
      expect(built).toEqual({
        questions: nativeGateQuestions(WHOLE),
        message: null,
        prompt: 'Requirements are captured.',
        count: 1,
      });
    },
  );

  it.each([undefined, null, '', ' \n', 7])(
    'asks with the words it is given for a turn whose message is %j',
    (message) => {
      expect(nativeTurnGate({ message }, 'The agent waits for an answer.')).toEqual({
        questions: nativeGateQuestions('The agent waits for an answer.'),
        message: null,
        prompt: 'The agent waits for an answer.',
        count: 1,
      });
    },
  );
});

describe('the prompt of a native gate', () => {
  it('is the first line that says something', () => {
    expect(nativeGatePrompt('\n   \n  Which plan should this run?  \n\nI propose poc.')).toBe(
      'Which plan should this run?',
    );
  });

  it('is cut at 200 characters', () => {
    const prompt = nativeGatePrompt('x'.repeat(500));
    expect(prompt).toHaveLength(200);
    expect(prompt.endsWith('…')).toBe(true);
  });

  it.each([undefined, null, '', '  \n '])('is empty for %j', (text) => {
    expect(nativeGatePrompt(text)).toBe('');
  });
});

describe('reading the answer to a native gate', () => {
  it('reads a reply in free text, without the space around it', () => {
    const read = readNativeGateAnswer(gate('Which plan?'), freeText('  the small plan\n'));
    expect(read).toEqual([
      { question: 'Which plan?', selected: [], labels: [], choices: [], text: 'the small plan' },
    ]);
    expect(nativeGateReply(read)).toBe('the small plan');
  });

  it('keeps the lines of a reply as they were written', () => {
    const read = readNativeGateAnswer(gate('?'), freeText('first\n\n  second'));
    expect(nativeGateReply(read)).toBe('first\n\n  second');
  });

  it('reads a chosen option by its label', () => {
    const read = readNativeGateAnswer(gate('Stopped.', [{ label: 'Continue' }]), {
      answers: [{ selectedOptions: [0] }],
    });
    expect(read).toEqual([
      {
        question: 'Stopped.',
        selected: [0],
        labels: ['Continue'],
        choices: ['Continue'],
        text: '',
      },
    ]);
    expect(nativeGateReply(read)).toBe('Continue');
  });

  it('says each of several choices on a line of its own, since a choice can hold a comma', () => {
    const picked = {
      text: 'Which parts?',
      type: 'multi',
      options: [
        { label: 'A', description: 'Auth, with SSO' },
        { label: 'B', description: 'Audit log, exported nightly' },
        { label: 'C' },
      ],
    };
    const read = readNativeGateAnswer(gateOf(picked), {
      answers: [{ selectedOptions: [0, 1, 2], freeText: 'in that order' }],
    });
    expect(nativeGateReply(read)).toBe(
      'A — Auth, with SSO\nB — Audit log, exported nightly\nC\nin that order',
    );
  });

  it('says a choice with what its label stands for', () => {
    const read = readNativeGateAnswer(gateOf(PLAN), { answers: [{ selectedOptions: [1] }] });
    expect(read).toEqual([
      {
        question: 'Which plan should this run?',
        selected: [1],
        labels: ['poc'],
        choices: ['poc — Four stages'],
        text: '',
      },
    ]);
    expect(nativeGateReply(read)).toBe('poc — Four stages');
  });

  it('puts what was written after what was chosen', () => {
    const read = readNativeGateAnswer(gate('?', [{ label: 'A' }, { label: 'B' }]), {
      answers: [{ selectedOptions: [1], freeText: 'but smaller' }],
    });
    expect(nativeGateReply(read)).toBe('B\nbut smaller');
  });

  it('puts the answer to each of several questions below the first line of its question', () => {
    const read = readNativeGateAnswer(gateOf(PLAN, CHECKS, NAME), {
      answers: [
        { selectedOptions: [1] },
        { selectedOptions: [0, 2, 2], freeText: 'and a link check' },
        { selectedOptions: [], freeText: 'ledger\n\nfor now' },
      ],
    });
    expect(nativeGateReply(read)).toBe(
      [
        'Which plan should this run?\npoc — Four stages',
        'Which checks should run?\nLint\nOther (please specify)\nand a link check',
        'What is the service called?\nledger\n\nfor now',
      ].join('\n\n'),
    );
  });

  it('takes several options of a question that offers several, and one of any other', () => {
    const several = { answers: [{ selectedOptions: [0, 1] }] };
    expect(readNativeGateAnswer(gateOf(CHECKS), several)?.[0].labels).toEqual(['Lint', 'Tests']);
    expect(readNativeGateAnswer(gateOf(PLAN), several)).toBeNull();
    expect(readNativeGateAnswer(gateOf({ ...PLAN, type: undefined }), several)).toBeNull();
  });

  it('reads nothing when one of several questions has no answer that fits', () => {
    const answers = [
      { selectedOptions: [0] },
      { selectedOptions: [1] },
      { selectedOptions: [], freeText: 'ledger' },
    ];
    const gateOfThree = gateOf(PLAN, CHECKS, NAME);
    expect(readNativeGateAnswer(gateOfThree, { answers })).toHaveLength(3);
    expect(readNativeGateAnswer(gateOfThree, { answers: answers.slice(0, 2) })).toBeNull();
    expect(
      readNativeGateAnswer(gateOfThree, {
        answers: [answers[0], { selectedOptions: [3] }, answers[2]],
      }),
    ).toBeNull();
    expect(
      readNativeGateAnswer(gateOfThree, { answers: [answers[0], answers[1], { freeText: ' ' }] }),
    ).toBeNull();
    // The options of one question are not those of another.
    expect(
      readNativeGateAnswer(gateOfThree, {
        answers: [{ selectedOptions: [2] }, answers[1], answers[2]],
      }),
    ).toBeNull();
    expect(nativeGateAnswerIssue(gateOfThree, { answers: answers.slice(0, 2) })).toEqual({
      error:
        'The answer does not fit the questions: answer each of them with one of its options or with a reply',
      code: 'native_answer_invalid',
    });
  });

  it.each([
    ['no answer', undefined],
    ['an answer of another gate kind', { decision: 'approve' }],
    ['no entry', { answers: [] }],
    ['an entry too many', { answers: [{ freeText: 'a' }, { freeText: 'b' }] }],
    ['an entry that is no object', { answers: ['yes'] }],
    ['an entry that is a list', { answers: [[]] }],
    ['neither a choice nor a text', { answers: [{ selectedOptions: [], freeText: '   ' }] }],
    ['a text that is no string', { answers: [{ freeText: 7 }] }],
    ['choices that are no list', { answers: [{ selectedOptions: 0, freeText: 'a' }] }],
    ['an option the gate does not have', { answers: [{ selectedOptions: [1] }] }],
    ['an option below the first', { answers: [{ selectedOptions: [-1] }] }],
    ['an option that is no index', { answers: [{ selectedOptions: ['0'] }] }],
  ])('reads nothing from %s', (_name, answer) => {
    const asked = gate('Stopped.', [{ label: 'Continue' }]);
    expect(readNativeGateAnswer(asked, answer)).toBeNull();
    expect(nativeGateAnswerIssue(asked, answer)).toMatchObject({ code: 'native_answer_invalid' });
  });

  it('takes one option of a question that offers one choice', () => {
    const asked = gate('?', [{ label: 'A' }, { label: 'B' }]);
    expect(readNativeGateAnswer(asked, { answers: [{ selectedOptions: [0, 1] }] })).toBeNull();
    expect(readNativeGateAnswer(asked, { answers: [{ selectedOptions: [1, 1] }] })).toEqual([
      { question: '?', selected: [1], labels: ['B'], choices: ['B'], text: '' },
    ]);
  });

  it.each([
    ['no questions', {}],
    ['questions that are no JSON', { questions: '{' }],
    ['questions that are no list', { questions: '{"text":"?"}' }],
    ['questions that are not stored as text', { questions: [{ text: '?' }] }],
    ['no gate', null],
  ])('reads nothing against a gate with %s', (_name, asked) => {
    expect(readNativeGateAnswer(asked, freeText('yes'))).toBeNull();
  });
});

describe('the answer a gate keeps', () => {
  it('is what was read of it: the choices once each, and the text without the space around it', () => {
    expect(
      storedNativeGateAnswer(gateOf(PLAN, CHECKS, NAME), {
        answers: [
          { selectedOptions: [1], freeText: '' },
          { selectedOptions: [2, 0, 2], freeText: '  and a link check \n' },
          { freeText: 'ledger' },
        ],
      }),
    ).toEqual({
      answers: [
        { selectedOptions: [1] },
        { selectedOptions: [2, 0], freeText: 'and a link check' },
        { selectedOptions: [], freeText: 'ledger' },
      ],
    });
  });

  it('holds nothing an answer brought beside its choices and its texts', () => {
    const padding = 'x'.repeat(300_000);
    const stored = storedNativeGateAnswer(gateOf(NAME), {
      answers: [{ selectedOptions: [], freeText: `ledger${' '.repeat(300_000)}`, note: padding }],
      padding,
    });
    expect(stored).toEqual({ answers: [{ selectedOptions: [], freeText: 'ledger' }] });
  });

  it('reads back as the answer it was made from', () => {
    const answer = {
      answers: [
        { selectedOptions: [0] },
        { selectedOptions: [1, 2], freeText: 'a link check' },
        { selectedOptions: [], freeText: 'ledger' },
      ],
    };
    const gateOfThree = gateOf(PLAN, CHECKS, NAME);
    const stored = storedNativeGateAnswer(gateOfThree, answer);
    expect(readNativeGateAnswer(gateOfThree, stored)).toEqual(
      readNativeGateAnswer(gateOfThree, answer),
    );
  });

  it('is nothing for an answer that does not fit the gate', () => {
    expect(
      storedNativeGateAnswer(gateOf(PLAN), { answers: [{ selectedOptions: [2] }] }),
    ).toBeNull();
  });
});

describe('the answer route’s check of an answer', () => {
  it('passes an answer a turn can be given', () => {
    expect(nativeGateAnswerIssue(gate('?'), freeText('yes'))).toBeNull();
    expect(
      nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(NATIVE_REPLY_CHARACTERS))),
    ).toBeNull();
  });

  it('refuses a reply that is longer than a turn takes', () => {
    expect(
      nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(NATIVE_REPLY_CHARACTERS + 1))),
    ).toEqual({
      error:
        'The reply is too long: at most 100000 characters, and fewer where they are not plain letters',
      code: 'native_answer_invalid',
    });
  });

  it('counts what a turn is given for several questions: their first lines, the choices and the texts', () => {
    const text = 'x'.repeat(NATIVE_REPLY_CHARACTERS / 2);
    const two = gateOf(NAME, { ...NAME, text: 'Who owns it?' });
    const answer = (second) => ({ answers: [{ freeText: text }, { freeText: second }] });
    // 'What is the service called?\n' + text + '\n\n' + 'Who owns it?\n' + the second text
    const room = NATIVE_REPLY_CHARACTERS - text.length - 28 - 2 - 13;
    expect(nativeGateAnswerIssue(two, answer('y'.repeat(room)))).toBeNull();
    expect(nativeGateAnswerIssue(two, answer('y'.repeat(room + 1)))).toMatchObject({
      code: 'native_answer_invalid',
    });
  });

  it('counts a reply in bytes, so that one of wide characters is refused earlier', () => {
    // Three bytes each: 33,333 of them fit, 33,334 do not.
    expect(nativeGateAnswerIssue(gate('?'), freeText('界'.repeat(33_333)))).toBeNull();
    expect(nativeGateAnswerIssue(gate('?'), freeText('界'.repeat(33_334)))).toMatchObject({
      code: 'native_answer_invalid',
    });
  });
});

// A file of an answer as the gate and the row keep it: for one question of
// the gate, or for the answer as a whole.
const file = (filename, questionIndex = null) => ({
  attachmentId: `id-of-${filename}`,
  filename,
  questionIndex,
});

describe('what the loop keeps of an answered native gate', () => {
  const row = {
    pk: 'EXEC#i1',
    sk: 'HUMAN#eg-native-gate-0-run-1',
    humanTaskId: 'eg-native-gate-0-run-1',
    orchestratorRunId: 'run-1',
    kind: 'question',
    status: 'answered',
    prompt: 'Which path?',
    questions: JSON.stringify([{ text: 'Which path?', type: 'single', options: [] }]),
    message: 'What the turn said beside its question.',
    answer: { answers: [{ selectedOptions: [], freeText: '/healthz' }] },
    draftAnswer: { answers: [{ freeText: '/heal' }] },
    draftSavedBy: 'member-1',
    answeredBy: 'member-1',
    answeredByName: 'Alex Example',
    callbackId: 'durable-1',
  };
  const stored = (filename, questionIndex) => ({
    attachmentId: `id-${filename}`,
    filename,
    mimeType: 'text/markdown',
    size: 12,
    s3Key: `intent-attachments/committed/i1/id-${filename}`,
    s3VersionId: 'v1',
    uploadedBy: 'member-1',
    uploadedByName: 'Alex Example',
    humanTaskId: row.humanTaskId,
    ...(questionIndex === undefined ? {} : { questionIndex }),
  });

  it('keeps the questions, the answer and its id, and nothing else of the row', () => {
    expect(answeredNativeGate(row)).toStrictEqual({
      humanTaskId: row.humanTaskId,
      questions: row.questions,
      answer: row.answer,
    });
    expect(answeredNativeGate({ ...row, attachments: [] })).not.toHaveProperty('attachments');
    expect(answeredNativeGate({ ...row, attachments: 'none' })).not.toHaveProperty('attachments');
  });

  it('keeps of each file its name and its question, and reads as the row does', () => {
    const attachments = [stored('schema.md', 0), stored('brief.md', null), stored('notes.md')];
    expect(answeredNativeGate({ ...row, attachments }).attachments).toStrictEqual([
      { filename: 'schema.md', questionIndex: 0 },
      { filename: 'brief.md', questionIndex: null },
      { filename: 'notes.md', questionIndex: null },
    ]);
    // A question that was answered with a file alone reads from what is kept.
    const alone = { ...row, answer: { answers: [{ selectedOptions: [] }] }, attachments };
    const kept = answeredNativeGate(alone);
    expect(readNativeGateAnswer(kept, kept.answer)).toEqual(
      readNativeGateAnswer(alone, alone.answer),
    );
    expect(nativeGateReply(readNativeGateAnswer(kept, kept.answer))).toBe(
      'Attached file: schema.md',
    );
  });
});

describe('the files of the answer to a native gate', () => {
  const THREE = gateOf(PLAN, CHECKS, NAME);
  const PICKS = [
    { selectedOptions: [1] },
    { selectedOptions: [0], freeText: 'and a link check' },
    { selectedOptions: [], freeText: 'ledger' },
  ];
  const INVALID = {
    error:
      'The answer does not fit the questions: answer each of them with one of its options or with a reply',
    code: 'native_answer_invalid',
  };

  it('reads the names of the files of each question, in their order, and none for a question without', () => {
    const read = readNativeGateAnswer(THREE, { answers: PICKS }, [
      file('lint.md', 1),
      file('plan.pdf', 0),
      file('tests.md', 1),
    ]);
    expect(read).toStrictEqual([
      {
        question: 'Which plan should this run?',
        selected: [1],
        labels: ['poc'],
        choices: ['poc — Four stages'],
        text: '',
        files: ['plan.pdf'],
      },
      {
        question: 'Which checks should run?',
        selected: [0],
        labels: ['Lint'],
        choices: ['Lint'],
        text: 'and a link check',
        files: ['lint.md', 'tests.md'],
      },
      {
        question: 'What is the service called?',
        selected: [],
        labels: [],
        choices: [],
        text: 'ledger',
      },
    ]);
  });

  it.each([
    ['no question', { attachmentId: 'a', filename: 'whole.pdf' }],
    ['the question null', file('whole.pdf', null)],
  ])('reads a file with %s, one for the whole answer, into no entry', (_name, whole) => {
    const without = readNativeGateAnswer(THREE, { answers: PICKS }, []);
    expect(readNativeGateAnswer(THREE, { answers: PICKS }, [whole])).toStrictEqual(without);
    for (const entry of without) expect(entry).not.toHaveProperty('files');
    // The one question of a gate does not name it either.
    expect(readNativeGateAnswer(gateOf(NAME), freeText('ledger'), [whole])).toStrictEqual([
      {
        question: 'What is the service called?',
        selected: [],
        labels: [],
        choices: [],
        text: 'ledger',
      },
    ]);
  });

  it.each([
    ['no choice and no text', { selectedOptions: [] }],
    ['nothing at all', {}],
    ['a blank text', { selectedOptions: [], freeText: '  \n' }],
    ['a text that is null', { freeText: null }],
  ])('takes a file as the whole answer to its question: an entry with %s', (_name, entry) => {
    const answer = { answers: [PICKS[0], PICKS[1], entry] };
    expect(readNativeGateAnswer(THREE, answer)).toBeNull();
    const read = readNativeGateAnswer(THREE, answer, [file('name.txt', 2)]);
    expect(read?.[2]).toStrictEqual({
      question: 'What is the service called?',
      selected: [],
      labels: [],
      choices: [],
      text: '',
      files: ['name.txt'],
    });
    expect(nativeGateAnswerIssue(THREE, answer, [file('name.txt', 2)])).toBeNull();
  });

  it('takes any file of the answer as the answer to the one question of a gate', () => {
    const empty = { answers: [{ selectedOptions: [] }] };
    const asked = gateOf(NAME);
    expect(readNativeGateAnswer(asked, empty)).toBeNull();
    expect(readNativeGateAnswer(asked, empty, [])).toBeNull();
    expect(nativeGateAnswerIssue(asked, empty, [])).toEqual(INVALID);
    // For the whole answer: the entry names no file.
    const whole = readNativeGateAnswer(asked, empty, [file('whole.pdf')]);
    expect(whole).toStrictEqual([
      { question: 'What is the service called?', selected: [], labels: [], choices: [], text: '' },
    ]);
    expect(nativeGateAnswerIssue(asked, empty, [file('whole.pdf')])).toBeNull();
    // For the question: the entry names it.
    expect(readNativeGateAnswer(asked, empty, [file('own.pdf', 0)])?.[0].files).toEqual([
      'own.pdf',
    ]);
  });

  it.each([
    ['no file', []],
    ['a file for the whole answer', [file('whole.pdf')]],
    ['a file of another question', [file('plan.pdf', 0)]],
    ['files of every other question', [file('plan.pdf', 0), file('name.txt', 2), file('all.md')]],
    ['a file of a question the gate does not have', [file('fourth.pdf', 3)]],
  ])(
    'reads nothing when one of several questions has no choice, no text and no file of its own: %s',
    (_name, files) => {
      const answer = { answers: [PICKS[0], { selectedOptions: [] }, PICKS[2]] };
      expect(readNativeGateAnswer(THREE, answer, files)).toBeNull();
      expect(nativeGateAnswerIssue(THREE, answer, files)).toEqual(INVALID);
      expect(storedNativeGateAnswer(THREE, answer, files)).toBeNull();
      // A file of its own is what was missing.
      expect(readNativeGateAnswer(THREE, answer, [...files, file('lint.md', 1)])).toHaveLength(3);
    },
  );

  it.each([
    ['an option the gate does not have', { selectedOptions: [7] }],
    ['two choices where one can be taken', { selectedOptions: [0, 1] }],
    ['a text that is no string', { freeText: 7 }],
    ['an entry that is no object', 'see the file'],
    ['no entry', undefined],
  ])('reads nothing from %s, whatever files come with it', (_name, entry) => {
    const files = [file('plan.pdf', 0), file('whole.pdf')];
    expect(readNativeGateAnswer(gateOf(PLAN), { answers: [entry] }, files)).toBeNull();
    expect(readNativeGateAnswer(THREE, { answers: [entry, PICKS[1], PICKS[2]] }, files)).toBeNull();
    expect(nativeGateAnswerIssue(gateOf(PLAN), { answers: [entry] }, files)).toEqual(INVALID);
  });

  it('reads nothing from files alone where an entry is missing for a question', () => {
    const files = [file('plan.pdf', 0), file('lint.md', 1), file('name.txt', 2)];
    expect(readNativeGateAnswer(THREE, { answers: PICKS.slice(0, 2) }, files)).toBeNull();
    expect(readNativeGateAnswer(THREE, { answers: [] }, files)).toBeNull();
    expect(readNativeGateAnswer(THREE, undefined, files)).toBeNull();
    expect(readNativeGateAnswer(gateOf(NAME), {}, [file('whole.pdf')])).toBeNull();
  });

  it.each([
    ['null', null],
    ['a name', 'design.pdf'],
    ['one file that is not in a list', file('design.pdf', 0)],
    ['a number', 7],
  ])('counts files that are %s as none', (_name, files) => {
    expect(readNativeGateAnswer(gateOf(NAME), freeText('ledger'), files)).toStrictEqual(
      readNativeGateAnswer(gateOf(NAME), freeText('ledger'), []),
    );
    expect(readNativeGateAnswer(gateOf(NAME), { answers: [{}] }, files)).toBeNull();
    expect(nativeGateAnswerIssue(gateOf(NAME), { answers: [{}] }, files)).toEqual(INVALID);
  });

  // The loop reads an answered gate back from its row, which keeps the files
  // of the answer as `attachments`.
  it('reads the files a gate keeps when none are given, and the ones given in their place', () => {
    const row = {
      ...gateOf(PLAN, NAME),
      status: 'answered',
      answer: { answers: [{ selectedOptions: [0] }, { selectedOptions: [] }] },
      attachments: [file('name.txt', 1), file('whole.pdf')],
    };
    const read = readNativeGateAnswer(row, row.answer);
    expect(read?.map((entry) => entry.files)).toEqual([undefined, ['name.txt']]);
    expect(nativeGateReply(read)).toBe(
      'Which plan should this run?\nexpress — Six stages\n\nWhat is the service called?\nAttached file: name.txt',
    );
    expect(storedNativeGateAnswer(row, row.answer)).toEqual(row.answer);
    expect(nativeGateAnswerIssue(row, row.answer)).toBeNull();
    // Files that are given are the files of the answer, not those of the row.
    expect(readNativeGateAnswer(row, row.answer, [])).toBeNull();
    expect(readNativeGateAnswer(row, row.answer, [file('other.md', 1)])?.[1].files).toEqual([
      'other.md',
    ]);
    // A row that keeps no file reads as an answer without one.
    expect(readNativeGateAnswer({ ...row, attachments: undefined }, row.answer)).toBeNull();
  });

  describe('in the reply a turn is given', () => {
    it('stand after what was chosen and what was written, each on a line of its own', () => {
      const read = readNativeGateAnswer(
        gateOf(CHECKS),
        { answers: [{ selectedOptions: [0, 1], freeText: 'as in the files\n\nboth of them' }] },
        [file('lint.md', 0), file('whole.pdf'), file('tests.md', 0)],
      );
      expect(nativeGateReply(read)).toBe(
        [
          'Lint',
          'Tests',
          'as in the files\n\nboth of them',
          'Attached file: lint.md',
          'Attached file: tests.md',
        ].join('\n'),
      );
    });

    it('are the whole reply to a question that was answered with them alone', () => {
      const read = readNativeGateAnswer(gateOf(NAME), { answers: [{}] }, [
        file('name.txt', 0),
        file('logo.png', 0),
      ]);
      expect(nativeGateReply(read)).toBe('Attached file: name.txt\nAttached file: logo.png');
    });

    it('are pointed at, without a name, where they came for the whole answer and nothing else was said', () => {
      const read = readNativeGateAnswer(gateOf(NAME), { answers: [{}] }, [file('whole.pdf')]);
      expect(NATIVE_FILES_ALONE).toBe('(see the attached files)');
      expect(nativeGateReply(read)).toBe('(see the attached files)');
      // What was said stands alone: the files of the whole answer add no line.
      expect(
        nativeGateReply(readNativeGateAnswer(gateOf(NAME), freeText('ledger'), [file('all.pdf')])),
      ).toBe('ledger');
    });

    it('stand below the first line of their question, each question apart from the next', () => {
      const read = readNativeGateAnswer(
        THREE,
        { answers: [PICKS[0], { selectedOptions: [] }, PICKS[2]] },
        [file('plan.pdf', 0), file('lint.md', 1), file('tests.md', 1), file('whole.pdf')],
      );
      expect(nativeGateReply(read)).toBe(
        [
          'Which plan should this run?\npoc — Four stages\nAttached file: plan.pdf',
          'Which checks should run?\nAttached file: lint.md\nAttached file: tests.md',
          'What is the service called?\nledger',
        ].join('\n\n'),
      );
    });

    it('say for each of several parts that is empty that the files are attached', () => {
      // What the loop reads of an answer whose choice it leaves out.
      expect(
        nativeGateReply([
          { question: 'First?', choices: [], text: '' },
          { question: 'Second?', choices: ['B'], text: '', files: [] },
          { question: 'Third?', choices: [], text: '', files: ['third.md'] },
        ]),
      ).toBe('First?\n(see the attached files)\n\nSecond?\nB\n\nThird?\nAttached file: third.md');
    });

    it.each([
      'Q3 plan (final) v2.pdf',
      'Übersicht – 設計 №1.png',
      "reference's [draft] #2 & notes.md",
      '.env.example.txt',
    ])('give the name %j as it is', (filename) => {
      const read = readNativeGateAnswer(gateOf(NAME), freeText('as attached'), [file(filename, 0)]);
      expect(read[0].files).toEqual([filename]);
      expect(nativeGateReply(read)).toBe(`as attached\nAttached file: ${filename}`);
    });
  });

  describe('in the answer a gate keeps', () => {
    it('are no part: a question answered with a file alone keeps no choice and no text', () => {
      expect(
        storedNativeGateAnswer(gateOf(NAME), { answers: [{ freeText: '  ' }] }, [
          file('name.txt', 0),
        ]),
      ).toStrictEqual({ answers: [{ selectedOptions: [] }] });
      expect(
        storedNativeGateAnswer(gateOf(NAME), { answers: [{}] }, [file('whole.pdf')]),
      ).toStrictEqual({ answers: [{ selectedOptions: [] }] });
      expect(
        storedNativeGateAnswer(
          THREE,
          {
            answers: [
              { selectedOptions: [1, 1], files: ['plan.pdf'] },
              { attachmentIds: ['id-of-lint.md'] },
              { freeText: ' ledger ' },
            ],
            attachmentIds: ['id-of-lint.md'],
          },
          [file('plan.pdf', 0), file('lint.md', 1)],
        ),
      ).toStrictEqual({
        answers: [
          { selectedOptions: [1] },
          { selectedOptions: [] },
          { selectedOptions: [], freeText: 'ledger' },
        ],
      });
    });

    it('read back with the files the gate keeps as the answer that was given with them', () => {
      const answer = { answers: [PICKS[0], {}, { selectedOptions: [], freeText: ' ledger' }] };
      const files = [file('lint.md', 1), file('whole.pdf')];
      const stored = storedNativeGateAnswer(THREE, answer, files);
      const row = { ...THREE, status: 'answered', answer: stored, attachments: files };
      expect(readNativeGateAnswer(row, row.answer)).toStrictEqual(
        readNativeGateAnswer(THREE, answer, files),
      );
      expect(nativeGateReply(readNativeGateAnswer(row, row.answer))).toBe(
        nativeGateReply(readNativeGateAnswer(THREE, answer, files)),
      );
    });
  });

  describe('in the answer route’s check', () => {
    const TOO_LONG = {
      error:
        'The reply is too long: at most 100000 characters, and fewer where they are not plain letters',
      code: 'native_answer_invalid',
    };

    it('count with their lines in the size of a reply', () => {
      // A reply that fills what a turn takes goes over it with the name of a file.
      const full = freeText('x'.repeat(NATIVE_REPLY_CHARACTERS));
      expect(nativeGateAnswerIssue(gate('?'), full)).toBeNull();
      expect(nativeGateAnswerIssue(gate('?'), full, [])).toBeNull();
      expect(nativeGateAnswerIssue(gate('?'), full, [file('a.pdf', 0)])).toEqual(TOO_LONG);
      // The text, a line break, 'Attached file: ' and the name.
      const room = NATIVE_REPLY_CHARACTERS - 1 - 15 - 'a.pdf'.length;
      expect(
        nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(room)), [file('a.pdf', 0)]),
      ).toBeNull();
      expect(
        nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(room + 1)), [file('a.pdf', 0)]),
      ).toEqual(TOO_LONG);
      // Each file has a line.
      expect(
        nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(room)), [
          file('a.pdf', 0),
          file('b.pdf', 0),
        ]),
      ).toEqual(TOO_LONG);
    });

    it('count by the bytes of their names', () => {
      // Three bytes for the wide character: one letter less than the room in characters.
      const room = NATIVE_REPLY_CHARACTERS - 1 - 15 - Buffer.byteLength('界.pdf');
      expect(
        nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(room)), [file('界.pdf', 0)]),
      ).toBeNull();
      expect(
        nativeGateAnswerIssue(gate('?'), freeText('x'.repeat(room + 1)), [file('界.pdf', 0)]),
      ).toEqual(TOO_LONG);
    });

    it('add nothing to the size of a reply where they came for the whole answer', () => {
      const full = freeText('x'.repeat(NATIVE_REPLY_CHARACTERS));
      expect(nativeGateAnswerIssue(gate('?'), full, [file('whole.pdf')])).toBeNull();
    });

    it('count for each of several questions, below the first line of its question', () => {
      const text = 'x'.repeat(NATIVE_REPLY_CHARACTERS / 2);
      const two = gateOf(NAME, { ...NAME, text: 'Who owns it?' });
      const answer = (second) => ({ answers: [{ freeText: text }, { freeText: second }] });
      // 'What is the service called?\n' + text + '\nAttached file: a.pdf' + '\n\n'
      // + 'Who owns it?\n' + the second text
      const room = NATIVE_REPLY_CHARACTERS - text.length - 28 - 21 - 2 - 13;
      const files = [file('a.pdf', 0)];
      expect(nativeGateAnswerIssue(two, answer('y'.repeat(room)), files)).toBeNull();
      expect(nativeGateAnswerIssue(two, answer('y'.repeat(room + 1)), files)).toEqual(TOO_LONG);
      expect(nativeGateAnswerIssue(two, answer('y'.repeat(room + 1)), [])).toBeNull();
    });
  });
});
