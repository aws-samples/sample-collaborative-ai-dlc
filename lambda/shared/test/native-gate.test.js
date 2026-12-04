import { describe, expect, it } from 'vitest';
import {
  NATIVE_REPLY_CHARACTERS,
  nativeGateAnswerIssue,
  nativeGatePrompt,
  nativeGateQuestions,
  nativeGateReply,
  readNativeGateAnswer,
} from '../native-gate.js';

const gate = (text, options) => ({ questions: nativeGateQuestions(text, options) });
const freeText = (text) => ({ answers: [{ selectedOptions: [], freeText: text }] });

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
    expect(read).toEqual([{ selected: [], labels: [], text: 'the small plan' }]);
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
    expect(read).toEqual([{ selected: [0], labels: ['Continue'], text: '' }]);
    expect(nativeGateReply(read)).toBe('Continue');
  });

  it('puts what was written after what was chosen', () => {
    const read = readNativeGateAnswer(gate('?', [{ label: 'A' }, { label: 'B' }]), {
      answers: [{ selectedOptions: [1], freeText: 'but smaller' }],
    });
    expect(nativeGateReply(read)).toBe('B\nbut smaller');
  });

  it('numbers the answers to several questions', () => {
    const questions = JSON.stringify([
      { text: 'One?', type: 'single', options: [{ label: 'Yes' }, { label: 'No' }] },
      { text: 'Two?', type: 'multi', options: [{ label: 'A' }, { label: 'B' }] },
      { text: 'Three?', type: 'single', options: [] },
    ]);
    const read = readNativeGateAnswer(
      { questions },
      {
        answers: [
          { selectedOptions: [1] },
          { selectedOptions: [0, 1, 1] },
          { selectedOptions: [], freeText: 'later' },
        ],
      },
    );
    expect(nativeGateReply(read)).toBe('1. No\n2. A, B\n3. later');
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
      { selected: [1], labels: ['B'], text: '' },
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

  it('counts a reply in bytes, so that one of wide characters is refused earlier', () => {
    // Three bytes each: 33,333 of them fit, 33,334 do not.
    expect(nativeGateAnswerIssue(gate('?'), freeText('界'.repeat(33_333)))).toBeNull();
    expect(nativeGateAnswerIssue(gate('?'), freeText('界'.repeat(33_334)))).toMatchObject({
      code: 'native_answer_invalid',
    });
  });
});
