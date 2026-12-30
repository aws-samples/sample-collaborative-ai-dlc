import { describe, expect, it } from 'vitest';
import {
  readSlackGateView,
  slackGateAnswerOf,
  slackGateFormOf,
  slackGateView,
} from '../slack/gate-form.js';

const questionGate = (...questions) => ({
  kind: 'question',
  questions: JSON.stringify(questions),
});
const region = {
  text: 'Which region?',
  type: 'single',
  options: [{ label: 'Ireland', description: 'closest' }, { label: 'x'.repeat(200) }],
};
const metadata = { userId: 'u1', title: 'Homepage' };
const stateOf = (values) => ({
  values: Object.fromEntries(Object.entries(values).map(([block, value]) => [block, { value }])),
});

describe('which gates have a form in Slack', () => {
  it.each([
    [
      'more options than Slack shows',
      questionGate({ ...region, options: Array.from({ length: 11 }, () => ({ label: 'a' })) }),
    ],
    ['more questions than fit', questionGate(...Array.from({ length: 21 }, () => region))],
    ['a text that does not fit', questionGate({ ...region, text: 'x'.repeat(3000) })],
    ['no readable question', { kind: 'question', questions: '[{"text' }],
    ['another choice', { kind: 'approval', options: ['retry', 'skip', 'abort'] }],
    ['no options', { kind: 'approval' }],
    ['a review verdict', { kind: 'review-verdict', options: ['approve', 'request-changes'] }],
  ])('has none for %s', (_case, gate) => {
    expect(slackGateFormOf(gate)).toBeUndefined();
  });
});

describe('the form of a question', () => {
  const form = slackGateFormOf(questionGate(region, { text: 'Why?' }));
  const view = slackGateView({ form, metadata });
  const saved = JSON.parse(view.private_metadata);

  it('shows every option in full, within the limits of Slack', () => {
    const [, asked, choice] = view.blocks;
    expect(asked.text.text).toBe(`Which region?\n1. Ireland — closest\n2. ${'x'.repeat(200)}`);
    expect(choice.element.options.map(({ value }) => value)).toEqual(['0', '1']);
    expect(Array.from(choice.element.options[1].text.text)).toHaveLength(75);
  });

  it('reads a choice and a text into the answer the application sends', () => {
    const { filled } = readSlackGateView(
      saved,
      stateOf({
        'choice-0': { selected_option: { value: '1' } },
        'text-0': { value: null },
        'text-1': { value: ' Cost ' },
      }),
    );
    expect(slackGateAnswerOf(form, filled)).toEqual({
      status: 'answered',
      answer: {
        answers: [{ selectedOptions: [1] }, { selectedOptions: [], freeText: 'Cost' }],
      },
    });
  });

  it('asks for every answer that is missing', () => {
    expect(
      readSlackGateView(saved, stateOf({ 'choice-0': { selected_option: null }, 'text-1': {} })),
    ).toEqual({
      errors: { 'text-0': 'Answer this question.', 'text-1': 'Answer this question.' },
    });
  });

  it('reads several choices', () => {
    const multi = slackGateFormOf(questionGate({ ...region, type: 'multi' }));
    const { private_metadata } = slackGateView({ form: multi, metadata });
    expect(
      readSlackGateView(
        JSON.parse(private_metadata),
        stateOf({ 'choice-0': { selected_options: [{ value: '0' }, { value: '1' }] } }),
      ).filled,
    ).toEqual({ answers: [{ selectedOptions: [0, 1] }] });
  });
});

describe('the form of a decision', () => {
  const form = slackGateFormOf({ kind: 'approval', options: ['approve', 'request-changes'] });
  const saved = JSON.parse(slackGateView({ form, metadata }).private_metadata);
  const decide = (decision, feedback) =>
    readSlackGateView(
      saved,
      stateOf({
        'choice-0': { selected_option: decision ? { value: decision } : null },
        'text-0': { value: feedback },
      }),
    );

  it('needs a decision, and a reason to request changes', () => {
    expect(decide(null).errors).toHaveProperty('choice-0');
    expect(decide('request-changes', ' ').errors).toHaveProperty('text-0');
  });

  it('gives the status the engine expects for each decision', () => {
    expect(slackGateAnswerOf(form, decide('approve').filled)).toEqual({
      status: 'approved',
      answer: { decision: 'approve' },
    });
    expect(slackGateAnswerOf(form, decide('request-changes', 'Shorter').filled)).toEqual({
      status: 'rejected',
      answer: { decision: 'request-changes', feedback: 'Shorter' },
    });
    expect(slackGateAnswerOf(form, { decision: 'override-and-approve' })).toBeUndefined();
  });
});
