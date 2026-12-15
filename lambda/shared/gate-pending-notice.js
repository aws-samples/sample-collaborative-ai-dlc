// The notice that a gate of an intent waits for a person, on the event bus of
// the platform. The orchestrator publishes it when a run parks on a gate
// (lambda/v2-orchestrator). The intents service takes it from the bus and asks
// for the notifications of the people who may act on the gate
// (lambda/intents/gate-notifications.js): who may act is the rule of that
// service, and the orchestrator reads no membership and no role.
//
// The notice is an event of the platform for itself. It has the source of the
// notification requests (lambda/shared/notification-publisher.js) and a detail
// type of its own, which the rule in
// terraform/modules/api/lambda/gate-notifications.tf matches. It is not the
// outbound `gate.pending` event of lambda/shared/notification-events.js, which
// has the source of a deployment and is published only where that feed is
// switched on. The two share neither source nor detail type, so a rule of an
// integration on either one never gets a notice.
//
// A notice names the gate and holds nothing of it: the intents service reads
// the gate when it handles the notice, so a gate that was answered or retired
// in between gives no notification.
//
// Publishing never throws and never holds the caller longer than TIMEOUT_MS:
// a gate opens whether or not somebody is told. A notice that was not
// published is not published later.
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { Logger } from '@aws-lambda-powertools/logger';
import { NOTIFICATION_REQUEST_SOURCE } from './notification-publisher.js';

const logger = new Logger({ persistentKeys: { component: 'gate-pending-notice' } });

export const GATE_PENDING_DETAIL_TYPE = 'notification.gate-pending';
export const GATE_PENDING_NOTICE_VERSION = 1;

const TIMEOUT_MS = 2000;
const ID_FIELDS = ['projectId', 'intentId', 'executionId', 'humanTaskId'];

let sharedClient;
const defaultClient = () => {
  sharedClient ??= new EventBridgeClient({ maxAttempts: 2 });
  return sharedClient;
};

const idsOf = (source) => {
  const ids = {};
  for (const field of ID_FIELDS) {
    const value = source?.[field];
    if (typeof value !== 'string' || value === '') return null;
    ids[field] = value;
  }
  return ids;
};

// Whether an event of the bus is a gate notice, of any version.
export const isGatePendingNotice = (event) =>
  event?.source === NOTIFICATION_REQUEST_SOURCE &&
  event?.['detail-type'] === GATE_PENDING_DETAIL_TYPE;

// The IDs of the gate a notice names, or `null` for an event that is not a
// notice of this version.
export const gateOfPendingNotice = (event) =>
  isGatePendingNotice(event) && event.detail?.version === GATE_PENDING_NOTICE_VERSION
    ? idsOf(event.detail)
    : null;

// Rejects when the signal aborts.
const pastDeadline = (signal) =>
  new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

// Publishes the notice of one gate. Resolves to `true` when the bus took it,
// and to `false` when there is no bus (NOTIFICATION_REQUEST_BUS), an ID is
// missing, or the bus did not take it in time.
export const publishGatePendingNotice = async (gate, deps = {}) => {
  const busName = deps.busName ?? process.env.NOTIFICATION_REQUEST_BUS;
  const ids = idsOf(gate);
  if (!busName || !ids) return false;
  const signal = deps.signal ?? AbortSignal.timeout(TIMEOUT_MS);
  try {
    // The race ends the wait at the deadline even where the request itself
    // does not end with the signal.
    const { FailedEntryCount = 0 } = await Promise.race([
      (deps.client ?? defaultClient()).send(
        new PutEventsCommand({
          Entries: [
            {
              EventBusName: busName,
              Source: NOTIFICATION_REQUEST_SOURCE,
              DetailType: GATE_PENDING_DETAIL_TYPE,
              Detail: JSON.stringify({ version: GATE_PENDING_NOTICE_VERSION, ...ids }),
            },
          ],
        }),
        { abortSignal: signal },
      ),
      pastDeadline(signal),
    ]);
    if (FailedEntryCount === 0) return true;
    logger.warn('Gate notice not taken by the event bus', {
      event: 'GatePendingNoticeNotPublished',
      ...ids,
    });
  } catch (error) {
    logger.warn('Gate notice not published', {
      event: 'GatePendingNoticeNotPublished',
      ...ids,
      errorName: error?.name,
    });
  }
  return false;
};
