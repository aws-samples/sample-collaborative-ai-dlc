// lambda/intents — notifications for the gates of an intent. This module is a
// producer: it publishes notification requests to the event bus of the
// platform (lambda/shared/notification-publisher.js). It does not write to the
// notification store and reads no notification setting; the writer of the
// store does both (lambda/shared/notification-ingest.js).
//
// The orchestrator tells the platform that a run parked on a gate: it
// publishes a gate notice to the same bus (lambda/shared/gate-pending-notice.js),
// and a rule of the bus hands the notice to this service. A notice names the
// gate. The gate, the intent and the members are read when the notice is
// handled, so a gate that was answered or retired by then notifies nobody.
//
// A gate gives one request, of one of two registered notification types
// (lambda/shared/notification-registry.js):
//   question  the gate waits for an answer to a question of an agent
//   approval  the gate waits for a review, an approval or another decision: a
//             checkpoint of an agent, a stage review, and the gates the engine
//             raises for a section
// The split is the one of the outbound `gate.pending` event (`need`,
// lambda/shared/notification-events.js).
//
// Who is to be notified is decided here: the members whose answer the gate
// accepts at that moment (lambda/intents/gate-access.js). While business roles
// are enforced in the space those are the people the stage names; otherwise
// every Owner and Member. A Viewer is never one of them. Whether a member gets
// the record is decided by the writer: a member who has switched the type off
// gets none.
//
// A record is created once per gate and member and is not changed afterwards:
// it stays as it is when somebody answers the gate, and when a rewind or a
// cancellation retires it. A member who gets the right to answer later is not
// notified about a gate that is already waiting.
//
// Handling a notice again is safe: the request names the same source event,
// and the writer creates each record once. A notice that fails is handed over
// again by Lambda and ends in the dead-letter queue of the function.
//
// No log line of this module holds a question, a prompt or a title.
import { Logger } from '@aws-lambda-powertools/logger';
import { gateOfPendingNotice } from '../shared/gate-pending-notice.js';
import { gateNeed, gatePromptText, gateQuestionCount } from '../shared/notification-events.js';
import {
  GATE_APPROVAL_TYPE,
  GATE_QUESTION_TYPE,
  SPACE_GATE_NOTIFICATION,
  SPACE_QUESTION_NOTIFICATION,
} from '../shared/notification-registry.js';
import { NOTIFICATION_STORE_VALIDATION_ERROR } from '../shared/notification-store-record.js';

const logger = new Logger({ persistentKeys: { component: 'intents' } });

// The lengths of the two texts a record shows, in UTF-16 units.
export const GATE_EXCERPT_LENGTH = 140;
export const GATE_INTENT_TITLE_LENGTH = 80;

// One source event per gate. Gate IDs are unique within an execution only.
export const gateSourceEventId = (executionId, humanTaskId) => `gate:${executionId}:${humanTaskId}`;

// The text on one line: its first `length` UTF-16 units and '…' when it is
// longer, one unit fewer when the cut would fall between the two halves of a
// character. The result is well-formed Unicode, which the store requires.
const lineOf = (value, length) => {
  const text = (typeof value === 'string' ? value : '').toWellFormed().replace(/\s+/g, ' ').trim();
  if (text.length <= length) return text;
  const code = text.charCodeAt(length - 1);
  const splitsPair = code >= 0xd800 && code <= 0xdbff;
  return `${text.slice(0, splitsPair ? length - 1 : length)}…`;
};

// What a record shows: the title of the intent and the start of the prompt
// of the gate, or of its first question when it has no prompt. A gate that
// asks several questions says how many, so the one that is shown does not
// read as the only one.
const displayOf = (gate, meta, asksQuestions) => {
  const display = {};
  const intentTitle = lineOf(meta.title, GATE_INTENT_TITLE_LENGTH);
  if (intentTitle) display.intentTitle = intentTitle;
  const excerpt = lineOf(gatePromptText(gate), GATE_EXCERPT_LENGTH);
  if (excerpt) display.excerpt = excerpt;
  const questions = asksQuestions ? gateQuestionCount(gate) : 0;
  if (questions > 1) display.questionCount = String(questions);
  return display;
};

// `store` is the process store of the intents. `whoMayActOnGate` is the rule
// of lambda/intents/gate-access.js. `publish(requests)` publishes notification
// requests to the bus of the platform.
export const createGateNotifications = ({ store, whoMayActOnGate, publish }) => {
  // Publishes the notification request of the gate a notice names. Resolves
  // to `{ recipients }`, the number of people the request names: none for a
  // gate that is not waiting any more, and for an intent that is gone or is
  // not in the space the notice names. A failed read and a bus that did not
  // take the request reject.
  const notify = async ({ projectId, intentId, executionId, humanTaskId }) => {
    const gate = await store.getHumanTask(executionId, humanTaskId, { consistentRead: true });
    if (gate?.status !== 'pending') return { recipients: 0 };
    const meta = await store.getExecution(executionId, { consistentRead: true });
    if (!meta || meta.projectId !== projectId) return { recipients: 0 };
    const recipients = await whoMayActOnGate({
      meta,
      intentId: executionId,
      gate,
      action: 'decide',
    });
    const asksQuestions = gateNeed(gate) === 'answer';
    await publish([
      {
        eventType: asksQuestions ? GATE_QUESTION_TYPE : GATE_APPROVAL_TYPE,
        sourceEventId: gateSourceEventId(executionId, humanTaskId),
        projectId,
        intentId,
        target: { humanTaskId },
        display: displayOf(gate, meta, asksQuestions),
        recipients,
      },
      {
        audience: 'space',
        eventType: asksQuestions ? SPACE_QUESTION_NOTIFICATION : SPACE_GATE_NOTIFICATION,
        sourceEventId: gateSourceEventId(executionId, humanTaskId),
        projectId,
        intentId,
        target: { humanTaskId },
        display: displayOf(gate, meta, asksQuestions),
      },
    ]);
    return { recipients: recipients.length };
  };

  // Handles one gate notice, given as the event of the bus. Rejects when the
  // notice is to be handed over again.
  const handle = async (event) => {
    const ids = gateOfPendingNotice(event);
    if (!ids) {
      // A notice this version does not read is not read by a later attempt
      // either.
      logger.error('Gate notice not understood', { event: 'GateNotificationNoticeRejected' });
      return { ok: false };
    }
    let failure;
    try {
      const { recipients } = await notify(ids);
      logger.info('Gate notifications requested', {
        event: 'GateNotificationsRequested',
        ...ids,
        recipients,
      });
      return { ok: true, recipients };
    } catch (error) {
      failure = error;
    }
    // A request that is not valid is not valid in any later attempt either.
    const rejected = failure?.code === NOTIFICATION_STORE_VALIDATION_ERROR;
    logger.error('Gate notifications not requested', {
      event: 'GateNotificationsFailed',
      ...ids,
      rejected,
      errorName: failure?.name,
      ...(failure?.code ? { errorCode: failure.code } : {}),
      ...(failure?.field ? { errorField: failure.field, errorReason: failure.reason } : {}),
      ...(failure?.failed ? { failed: failure.failed } : {}),
    });
    if (rejected) return { ok: false };
    // Lambda logs the error an invocation ends with and puts it in the
    // dead-letter record, so the invocation ends with an error that holds no
    // value of the gate.
    throw new Error('Gate notifications not requested');
  };

  return { notify, handle };
};
