// The gate of a native intent: the question a turn of the coding CLI ended
// with, as the orchestrator loop writes it, the intent page shows it and the
// answer route takes its answer (docs/development/native-execution-plan.md).
//
// It is a gate of the kind `question` without a stage and without a section.
// Its `questions` hold entries in the shape of the question editor: `text`,
// `type` and `options` with `label` and `description`. A turn that reports its
// questions gives one entry each, and what it said beside them is the
// `message` of the gate, which the page shows above them. A turn that reports
// none gives one entry with its whole message and no options. Without options
// the answer is free text. The answer comes back through the existing answer
// route as `answers`, one per question, with `selectedOptions` (indexes into
// the options) and `freeText`.
//
// What a turn reports when it waits: `message`, everything a member has to
// read, its questions included as text; and in `wait`, where it reports them,
// `questions` in the shape above with `message`, what it said beside them. A
// loop that cannot show the questions on their own still shows all of it.
//
// Files can come with an answer (shared/intent-attachment-keys.js): each one
// for a question of the gate, or for the answer as a whole. The gate keeps
// them as its `attachments`. A file can be the whole answer to its question.
//
// This module knows no methodology: the texts are what a turn reported.

// What a turn takes as the reply of a member at once. The runtime refuses a
// longer one (agentcore/commands/native-turn.js), so the answer route does.
export const NATIVE_REPLY_CHARACTERS = 100_000;

const PROMPT_CHARACTERS = 200;

// The bounds of the questions a turn reports. A gate is one item of the
// process table, is read back through a durable step and is sent to the open
// pages in one message, each of which holds a few hundred kilobytes at most.
// The questions share that room with the message of the turn and with the
// answer, so they are bounded in sum as well, in bytes.
export const NATIVE_GATE_QUESTIONS = 32;
export const NATIVE_GATE_OPTIONS = 16;
export const NATIVE_GATE_QUESTION_CHARACTERS = 4000;
export const NATIVE_GATE_LABEL_CHARACTERS = 200;
export const NATIVE_GATE_DESCRIPTION_CHARACTERS = 1000;
export const NATIVE_GATE_QUESTIONS_BYTES = 32 * 1024;
// What a turn says to a member, at most.
export const NATIVE_GATE_MESSAGE_CHARACTERS = 30_000;
// What a reply says for a question that was answered with files and with
// nothing else, where it has no file of its own to name.
export const NATIVE_FILES_ALONE = '(see the attached files)';
const QUESTION_TYPES = ['single', 'multi'];

// The `questions` of a gate row: a JSON string, as every writer of a question
// gate stores it.
export const nativeGateQuestions = (text, options = []) =>
  JSON.stringify([
    {
      text,
      type: 'single',
      options: options.map(({ label, description }) => ({
        label,
        ...(description ? { description } : {}),
      })),
    },
  ]);

// A text within its bound, without the space around it. Empty for a text
// that is longer, and for what is no text.
const boundedText = (value, limit) =>
  typeof value === 'string' && value.length <= limit ? value.trim() : '';

const readOption = (option) => {
  const label = boundedText(option?.label, NATIVE_GATE_LABEL_CHARACTERS);
  if (!label) return null;
  const { description } = option;
  if (description === undefined || description === null || description === '') return { label };
  const described = boundedText(description, NATIVE_GATE_DESCRIPTION_CHARACTERS);
  return described ? { label, description: described } : null;
};

const readQuestion = (asked) => {
  const text = boundedText(asked?.text, NATIVE_GATE_QUESTION_CHARACTERS);
  if (!text || !QUESTION_TYPES.includes(asked.type)) return null;
  const offered = asked.options ?? [];
  if (!Array.isArray(offered) || offered.length > NATIVE_GATE_OPTIONS) return null;
  const options = offered.map(readOption);
  return options.includes(null) ? null : { text, type: asked.type, options };
};

// The questions a turn reports, as a gate holds them: a list of `text`, `type`
// (`single` or `multi`) and `options` with `label` and `description`. Null
// for what a gate cannot hold: no list, no question, more questions or
// options than the bounds, a part that is missing or too long, or a list
// that is too large in sum. Nothing is cut and no question is left out: a
// member either sees every question a turn asked, or its message alone.
export const readNativeQuestions = (asked) => {
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > NATIVE_GATE_QUESTIONS) {
    return null;
  }
  const questions = asked.map(readQuestion);
  if (questions.includes(null)) return null;
  return Buffer.byteLength(JSON.stringify(questions), 'utf8') > NATIVE_GATE_QUESTIONS_BYTES
    ? null
    : questions;
};

// The short form of a gate: its first line. The gate card shows the questions
// and not this; the tab of a second open gate and a notification do.
export const nativeGatePrompt = (text) => {
  const line =
    String(text ?? '')
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? '';
  return line.length > PROMPT_CHARACTERS ? `${line.slice(0, PROMPT_CHARACTERS - 1)}…` : line;
};

const said = (text) =>
  typeof text === 'string' ? text.trim().slice(0, NATIVE_GATE_MESSAGE_CHARACTERS) : '';

// The gate of a turn that waits for a member: `questions` as the row holds
// them, the `message` the page shows above them, the `prompt`, and the number
// of questions. A turn that reported questions a gate can hold asks each of
// them, with what it said beside them as the message. Any other turn asks one
// question in free text, which is its whole message: that one holds the
// questions as text, so a loop that cannot show them on their own still
// shows them.
export const nativeTurnGate = ({ message, wait }, fallback) => {
  const questions = readNativeQuestions(wait?.questions);
  if (!questions) {
    const text = said(message) || fallback;
    return {
      questions: nativeGateQuestions(text),
      message: null,
      prompt: nativeGatePrompt(text),
      count: 1,
    };
  }
  return {
    questions: JSON.stringify(questions),
    message: said(wait.message) || null,
    prompt: nativeGatePrompt(questions[0].text),
    count: questions.length,
  };
};

const questionsOf = (gate) => {
  try {
    const parsed = typeof gate?.questions === 'string' ? JSON.parse(gate.questions) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

// A choice in words: its label, and what the label stands for. A turn may
// offer `A` to `D` and say in the description what each one means.
const choiceWords = ({ label, description }) =>
  description ? `${label} — ${description}` : String(label);

// The names of the files that came with the answer to one question.
const filesOf = (files, index) =>
  files.filter((file) => file?.questionIndex === index).map((file) => String(file.filename));

const readEntry = (question, entry, { files, attached }) => {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const options = Array.isArray(question?.options) ? question.options : [];
  const chosen = entry.selectedOptions ?? [];
  if (!Array.isArray(chosen)) return null;
  const selected = [...new Set(chosen)];
  if (selected.some((index) => !Number.isInteger(index) || index < 0 || index >= options.length)) {
    return null;
  }
  if (question?.type !== 'multi' && selected.length > 1) return null;
  const { freeText = '' } = entry;
  if (freeText !== null && typeof freeText !== 'string') return null;
  const text = (freeText ?? '').trim();
  if (selected.length === 0 && text === '' && !attached) return null;
  return {
    question: nativeGatePrompt(question?.text),
    selected,
    labels: selected.map((index) => String(options[index].label)),
    choices: selected.map((index) => choiceWords(options[index])),
    text,
    ...(files.length > 0 ? { files } : {}),
  };
};

// What the loop keeps of an answered gate when it reads the row back: the
// questions, the answer, and of each file its name and its question. That
// read is the result of one durable step, which holds 256 KiB, and the row
// holds more than the loop needs: the message of the turn, a draft that was
// saved while the gate was open, and where each file is stored. Kept whole,
// a gate at every bound at once with the files of its answer would not fit.
export const answeredNativeGate = ({ humanTaskId, questions, answer, attachments }) => ({
  humanTaskId,
  questions,
  answer,
  ...(Array.isArray(attachments) && attachments.length > 0
    ? {
        attachments: attachments.map(({ filename, questionIndex }) => ({
          filename,
          questionIndex: questionIndex ?? null,
        })),
      }
    : {}),
});

// What an answer says, read against the questions of its gate: one entry per
// question with the first line of the question, the indexes and labels of the
// chosen options, each choice in words, the text the member wrote, and the
// names of the files that came with it. Null for an answer that does not fit
// the gate: no entry for a question, an option the gate does not have, or a
// question with neither a choice nor a text nor a file. `files` are the files
// of the answer: those the gate keeps once it is answered, and before that
// the ones the answer route is about to accept with it. The one question of
// a gate is answered by any file of the answer; of several questions each
// needs its own.
export const readNativeGateAnswer = (gate, answer, files = gate?.attachments) => {
  const questions = questionsOf(gate);
  const entries = answer?.answers;
  if (questions.length === 0 || !Array.isArray(entries) || entries.length !== questions.length) {
    return null;
  }
  const sent = Array.isArray(files) ? files : [];
  const read = questions.map((question, index) => {
    const own = filesOf(sent, index);
    const attached = own.length > 0 || (questions.length === 1 && sent.length > 0);
    return readEntry(question, entries[index], { files: own, attached });
  });
  return read.includes(null) ? null : read;
};

// The words of the member as a turn is given them. The answer to one question
// is the text as it was written, after what was chosen, one choice a line: a
// choice can hold a comma. Then the files that came with it, each by its
// name; where they are in the workspace is the runtime's to say. A question
// that was answered with files of the whole answer alone says so. The answers
// to several questions stand each below the first line of its question, so
// that a turn reads them whatever numbers its questions carry.
export const nativeGateReply = (read) => {
  const parts = read.map(
    ({ choices, text, files = [] }) =>
      [...choices, text, ...files.map((name) => `Attached file: ${name}`)]
        .filter(Boolean)
        .join('\n') || NATIVE_FILES_ALONE,
  );
  return parts.length === 1
    ? parts[0]
    : parts.map((part, index) => `${read[index].question}\n${part}`).join('\n\n');
};

// The answer as the gate keeps it: what was read of it and nothing else. The
// loop reads the gate back through a durable step, whose result is bounded in
// bytes, so the row holds no key the answer route did not check and no space
// around a text. The files are not part of it: the gate keeps them beside the
// answer. Null for an answer that does not fit the gate.
export const storedNativeGateAnswer = (gate, answer, files) => {
  const read = readNativeGateAnswer(gate, answer, files);
  return read
    ? {
        answers: read.map(({ selected, text }) => ({
          selectedOptions: selected,
          ...(text ? { freeText: text } : {}),
        })),
      }
    : null;
};

// Why the answer route refuses an answer to the gate of a native intent, or
// null when a turn can be given it. `files` are the files the answer names.
export const nativeGateAnswerIssue = (gate, answer, files) => {
  const read = readNativeGateAnswer(gate, answer, files);
  if (!read) {
    return {
      error:
        'The answer does not fit the questions: answer each of them with one of its options or with a reply',
      code: 'native_answer_invalid',
    };
  }
  // Counted in bytes: the gate keeps the answer beside the question, and the
  // loop reads the gate back through a durable step, whose result is bounded
  // in bytes. A reply within this bound is within the runtime's as well. The
  // answer route measures the whole answer before it comes here and refuses
  // one over GATE_ANSWER_MAX_BYTES (shared/gate-answer.js), which is less. This
  // bound is on the reply, which also holds the labels of what was chosen.
  if (Buffer.byteLength(nativeGateReply(read), 'utf8') > NATIVE_REPLY_CHARACTERS) {
    return {
      error: `The reply is too long: at most ${NATIVE_REPLY_CHARACTERS} characters, and fewer where they are not plain letters`,
      code: 'native_answer_invalid',
    };
  }
  return null;
};
