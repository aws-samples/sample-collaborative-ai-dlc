// The notice that a gate no longer waits for a person: somebody answered it,
// or its run was cancelled, rewound or replaced. The intents service publishes
// it to the event bus of the platform, and notification delivery changes the
// chat messages about the gate (lambda/notification-delivery/slack-settled.js).
// Like the notice of a pending gate (gate-pending-notice.js), it is an event of
// the platform for itself, and publishing it never throws: the gate has ended
// whether or not a message says so.
//
// It says how the gate ended and who ended it, and holds nothing of the answer.
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { Logger } from '@aws-lambda-powertools/logger';
import { NOTIFICATION_REQUEST_SOURCE } from './notification-publisher.js';

const logger = new Logger({ persistentKeys: { component: 'gate-settled-notice' } });

export const GATE_SETTLED_DETAIL_TYPE = 'notification.gate-settled';
export const GATE_SETTLED_NOTICE_VERSION = 1;
export const GATE_OUTCOMES = Object.freeze(['answered', 'approved', 'rejected', 'superseded']);

const TIMEOUT_MS = 2000;
const NAME_LENGTH = 256;
const isId = (value) => typeof value === 'string' && value !== '';

export const isGateSettledNotice = (event) =>
  event?.source === NOTIFICATION_REQUEST_SOURCE &&
  event?.['detail-type'] === GATE_SETTLED_DETAIL_TYPE;

// What a notice says, or `null` for one this version does not read.
export const gateOfSettledNotice = ({ detail }) => {
  const { version, executionId, humanTaskId, outcome, by } = detail ?? {};
  return version === GATE_SETTLED_NOTICE_VERSION &&
    isId(executionId) &&
    isId(humanTaskId) &&
    GATE_OUTCOMES.includes(outcome)
    ? { executionId, humanTaskId, outcome, ...(isId(by) ? { by } : {}) }
    : null;
};

export const publishGateSettledNotice = async (
  { executionId, humanTaskId, outcome, by },
  { client, busName = process.env.NOTIFICATION_REQUEST_BUS },
) => {
  if (!busName) return false;
  const detail = {
    version: GATE_SETTLED_NOTICE_VERSION,
    executionId,
    humanTaskId,
    outcome,
    ...(by ? { by: Array.from(by).slice(0, NAME_LENGTH).join('') } : {}),
  };
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let errorName;
  try {
    const { FailedEntryCount = 0 } = await client.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: busName,
            Source: NOTIFICATION_REQUEST_SOURCE,
            DetailType: GATE_SETTLED_DETAIL_TYPE,
            Detail: JSON.stringify(detail),
          },
        ],
      }),
      { abortSignal: signal },
    );
    if (FailedEntryCount === 0) return true;
  } catch (error) {
    errorName = error?.name;
  }
  logger.warn('Gate settled notice not published', {
    event: 'GateSettledNoticeNotPublished',
    executionId,
    humanTaskId,
    errorName,
  });
  return false;
};
