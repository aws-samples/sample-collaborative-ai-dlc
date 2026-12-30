// A gate as a form in Slack. The intents service decides which gates have one
// and turns what a person filled in into an answer; lambda/slack-interactions
// shows the form. Pure.
import { slackTarget } from './target.js';

export const SLACK_GATE_ACTION = 'gate_answer';
export const SLACK_GATE_SOURCE = 'slack-gate';
export const slackGateTarget = slackTarget(['userId', 'projectId', 'intentId', 'humanTaskId']);

// The limits of a Slack modal: 100 blocks, 10 radio buttons, 3000 characters
// in a section, 75 in the text of an option.
const MAX_QUESTIONS = 20;
const MAX_OPTIONS = 10;
const SECTION_LENGTH = 3000;
const OPTION_LENGTH = 75;
const TEXT_INPUT_LENGTH = 3000;
const PLAIN_DECISIONS = ['approve', 'request-changes'];

const isText = (value) => typeof value === 'string' && value.trim() !== '';

const questionsOf = (gate) => {
  try {
    const questions =
      typeof gate.questions === 'string' ? JSON.parse(gate.questions) : gate.questions;
    return Array.isArray(questions) ? questions : [];
  } catch {
    return [];
  }
};

// The text of a question with its options in full, which the text of a radio
// button cannot hold.
const questionText = ({ text, options }) =>
  [
    text,
    ...options.map(
      ({ label, description }, index) =>
        `${index + 1}. ${label}${description ? ` — ${description}` : ''}`,
    ),
  ].join('\n');

const questionFormOf = (gate) => {
  const questions = questionsOf(gate).map((question) => ({
    text: question?.text,
    type: question?.type === 'multi' ? 'multi' : 'single',
    options: Array.isArray(question?.options)
      ? question.options.map((option) => ({
          label: option?.label,
          description: option?.description,
        }))
      : [],
  }));
  const fits =
    questions.length > 0 &&
    questions.length <= MAX_QUESTIONS &&
    questions.every(
      (question) =>
        isText(question.text) &&
        question.options.length <= MAX_OPTIONS &&
        question.options.every(({ label }) => isText(label)) &&
        questionText(question).length <= SECTION_LENGTH,
    );
  return fits ? { kind: 'question', questions } : undefined;
};

// A plain review offers approval and changes. A gate with findings, or with
// any other choice, needs what the review page shows.
const isPlainReview = (gate) =>
  ['validation', 'approval'].includes(gate.kind) &&
  Array.isArray(gate.options) &&
  gate.options.length === PLAIN_DECISIONS.length &&
  PLAIN_DECISIONS.every((option) => gate.options.includes(option)) &&
  !gate.findings?.length &&
  !gate.loopBackReason;

// The form of a gate, or `undefined` for one that is answered in the platform.
export const slackGateFormOf = (gate) => {
  if (gate?.kind === 'question') return questionFormOf(gate);
  return gate && isPlainReview(gate) ? { kind: 'decision' } : undefined;
};

// The body of the answer request for what a person filled in, in the shapes
// the application sends (frontend GateCard, StageReviewPanel, QuestionEditor).
export const slackGateAnswerOf = (form, filled) => {
  if (form.kind === 'question') {
    return Array.isArray(filled?.answers) && filled.answers.length === form.questions.length
      ? { status: 'answered', answer: { answers: filled.answers } }
      : undefined;
  }
  const { decision, feedback } = filled ?? {};
  if (!PLAIN_DECISIONS.includes(decision)) return undefined;
  return {
    status: decision === 'approve' ? 'approved' : 'rejected',
    answer: { decision, ...(isText(feedback) ? { feedback: feedback.trim() } : {}) },
  };
};

// ─── The modal ───

const plain = (text) => ({ type: 'plain_text', text, emoji: false });
const choiceBlock = (index) => `choice-${index}`;
const textBlock = (index) => `text-${index}`;
const VALUE = 'value';

const optionOf = (text, value) => {
  const characters = Array.from(text);
  return {
    text: plain(
      characters.length <= OPTION_LENGTH
        ? text
        : `${characters.slice(0, OPTION_LENGTH - 1).join('')}…`,
    ),
    value,
  };
};

const textInput = (index, { label, optional }) => ({
  type: 'input',
  block_id: textBlock(index),
  optional,
  label: plain(label),
  element: {
    type: 'plain_text_input',
    action_id: VALUE,
    multiline: true,
    max_length: TEXT_INPUT_LENGTH,
  },
});

const questionBlocks = (question, index) => {
  const { type, options } = question;
  const hasOptions = options.length > 0;
  return [
    { type: 'section', text: plain(questionText(question)) },
    ...(hasOptions
      ? [
          {
            type: 'input',
            block_id: choiceBlock(index),
            optional: true,
            label: plain(type === 'multi' ? 'Choose one or more' : 'Choose one'),
            element: {
              type: type === 'multi' ? 'checkboxes' : 'radio_buttons',
              action_id: VALUE,
              options: options.map(({ label }, option) =>
                optionOf(`${option + 1}. ${label}`, String(option)),
              ),
            },
          },
        ]
      : []),
    textInput(index, {
      label: hasOptions ? 'Another answer, or a note' : 'Your answer',
      optional: hasOptions,
    }),
  ];
};

const DECISION_BLOCKS = [
  {
    type: 'section',
    text: plain('Read the documents in AI-DLC before you approve. Your decision resumes the run.'),
  },
  {
    type: 'input',
    block_id: choiceBlock(0),
    label: plain('Your decision'),
    element: {
      type: 'radio_buttons',
      action_id: VALUE,
      options: [optionOf('Approve', 'approve'), optionOf('Request changes', 'request-changes')],
    },
  },
  textInput(0, { label: 'What should change, or a note', optional: true }),
];

const VIEW_TITLE = plain('Answer in AI-DLC');

// `metadata` is what the submission hands back.
export const slackGateView = ({ form, metadata }) => ({
  type: 'modal',
  callback_id: SLACK_GATE_ACTION,
  private_metadata: JSON.stringify({
    ...metadata,
    // The number of answers a submission must hold. A decision has none.
    ...(form.kind === 'question' ? { questions: form.questions.length } : {}),
  }),
  title: VIEW_TITLE,
  submit: plain('Submit'),
  close: plain('Cancel'),
  blocks: [
    ...(metadata.title ? [{ type: 'context', elements: [plain(metadata.title)] }] : []),
    ...(form.kind === 'question' ? form.questions.flatMap(questionBlocks) : DECISION_BLOCKS),
  ],
});

export const slackGateNotice = (text) => ({
  type: 'modal',
  title: VIEW_TITLE,
  close: plain('Close'),
  blocks: [{ type: 'section', text: plain(text) }],
});

// What a person filled in: `{ filled }`, or `{ errors }` by block for a form
// that is not complete.
export const readSlackGateView = ({ questions }, state) => {
  const valueOf = (block) => state?.values?.[block]?.[VALUE];
  const textOf = (index) => valueOf(textBlock(index))?.value?.trim() ?? '';
  if (questions === undefined) {
    const decision = valueOf(choiceBlock(0))?.selected_option?.value;
    const feedback = textOf(0);
    if (!decision) return { errors: { [choiceBlock(0)]: 'Choose a decision.' } };
    return decision === 'request-changes' && !feedback
      ? { errors: { [textBlock(0)]: 'Say what should change.' } }
      : { filled: { decision, feedback } };
  }
  const errors = {};
  const answers = Array.from({ length: questions }, (_, index) => {
    const choice = valueOf(choiceBlock(index));
    const chosen =
      choice?.selected_options ?? (choice?.selected_option ? [choice.selected_option] : []);
    const freeText = textOf(index);
    if (chosen.length === 0 && !freeText) errors[textBlock(index)] = 'Answer this question.';
    return {
      selectedOptions: chosen.map(({ value }) => Number(value)),
      ...(freeText ? { freeText } : {}),
    };
  });
  return Object.keys(errors).length > 0 ? { errors } : { filled: { answers } };
};
