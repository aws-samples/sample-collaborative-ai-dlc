import { describe, expect, it } from 'vitest';
import {
  NATIVE_GATE_QUESTIONS_BYTES,
  NATIVE_REPLY_CHARACTERS,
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
