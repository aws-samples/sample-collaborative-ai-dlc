// The gate of a native intent: the question a turn of the coding CLI ended
// with, as the orchestrator loop writes it, the intent page shows it and the
// answer route takes its answer (docs/development/native-execution-plan.md).
//
// It is a gate of the kind `question` without a stage and without a section.
// Its `questions` hold one entry in the shape of the question editor: `text`,
// `type` and `options` with `label` and `description`. Without options the
// answer is free text. The answer comes back through the existing answer
// route as `answers`, one per question, with `selectedOptions` (indexes into
// the options) and `freeText`.
//
// This module knows no methodology: the text is what a turn reported.

// What a turn takes as the reply of a member at once. The runtime refuses a
// longer one (agentcore/commands/native-turn.js), so the answer route does.
export const NATIVE_REPLY_CHARACTERS = 100_000;

const PROMPT_CHARACTERS = 200;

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

const questionsOf = (gate) => {
  try {
    const parsed = typeof gate?.questions === 'string' ? JSON.parse(gate.questions) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const readEntry = (question, entry) => {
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
  if (selected.length === 0 && text === '') return null;
  return { selected, labels: selected.map((index) => String(options[index].label)), text };
};

// What an answer says, read against the questions of its gate: one entry per
// question with the indexes and labels of the chosen options and the text the
// member wrote. Null for an answer that does not fit the gate: no entry for a
// question, an option the gate does not have, or neither a choice nor a text.
export const readNativeGateAnswer = (gate, answer) => {
  const questions = questionsOf(gate);
  const entries = answer?.answers;
  if (questions.length === 0 || !Array.isArray(entries) || entries.length !== questions.length) {
    return null;
  }
  const read = questions.map((question, index) => readEntry(question, entries[index]));
  return read.includes(null) ? null : read;
};

// The words of the member as a turn is given them. The answer to one question
// is the text as it was written, after the labels of what was chosen. Several
// answers are numbered in the order of their questions.
export const nativeGateReply = (read) => {
  const parts = read.map(({ labels, text }) =>
    [labels.join(', '), text].filter(Boolean).join('\n'),
  );
  return parts.length === 1 ? parts[0] : parts.map((part, i) => `${i + 1}. ${part}`).join('\n');
};

// Why the answer route refuses an answer to the gate of a native intent, or
// null when a turn can be given it.
export const nativeGateAnswerIssue = (gate, answer) => {
  const read = readNativeGateAnswer(gate, answer);
  if (!read) {
    return {
      error: 'The answer does not fit the question: choose one of its options or write a reply',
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
