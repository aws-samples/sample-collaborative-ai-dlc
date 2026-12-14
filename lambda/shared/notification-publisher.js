// The one way a producer asks for notifications: it publishes notification
// requests (lambda/shared/notification-message.js) to the event bus of the
// platform. A rule of the bus hands them to the writer of the notification
// store (lambda/shared/notification-ingest.js). A producer does not write to
// the store and reads no notification setting.
//
// A request is checked before anything is sent, so a request the writer would
// reject fails here, where its producer can see it. Delivery is at least once:
// a message can arrive twice, and the writer stores each record once.
//
// This is a library and writes no log line. Its errors hold no value of a
// request.
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { buildNotificationMessages } from './notification-message.js';
import { notificationTypes } from './notification-registry.js';
import { notificationValidationError } from './notification-store-record.js';

export const NOTIFICATION_PUBLISH_FAILURE = 'NOTIFICATION_PUBLISH_FAILURE';

// The event that carries a message: the rule of the writer matches both
// values (terraform/modules/api/lambda/notification-ingest.tf). The source is
// not the one of the outbound notification events
// (lambda/shared/notification-events.js), which integrations put their own
// rules on: a rule on that source never gets a notification request.
export const NOTIFICATION_REQUEST_SOURCE = 'collaborative-ai-dlc.internal';
export const NOTIFICATION_REQUEST_DETAIL_TYPE = 'notification.requested';

// The limits of one send to the bus. The size is kept well below the limit
// of the service.
const BATCH_MAX_MESSAGES = 10;
const BATCH_MAX_BYTES = 200_000;

// `failed` is the number of messages the bus did not take; a later publish
// of the same requests is safe.
export class NotificationPublishError extends Error {
  constructor(failed, cause) {
    super('Notification requests were not published', cause === undefined ? undefined : { cause });
    this.name = 'NotificationPublishError';
    this.code = NOTIFICATION_PUBLISH_FAILURE;
    this.failed = failed;
  }
}

// The detail of an event. JSON.stringify writes the control characters and
// the halves of a broken pair as escapes; it leaves U+FFFE and U+FFFF as they
// are, which a message text can hold. The two are no characters of XML 1.0,
// and a service that takes those only refuses the text (SQS does). They are
// written as escapes here, so a detail is taken wherever it is sent, and
// JSON.parse reads them back as the same characters.
const detailOf = (message) =>
  JSON.stringify(message).replace(
    /[\uFFFE\uFFFF]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16)}`,
  );

const batchesOf = (details) => {
  const batches = [];
  let batch = [];
  let bytes = 0;
  for (const detail of details) {
    const size = Buffer.byteLength(detail);
    if (
      batch.length === BATCH_MAX_MESSAGES ||
      (batch.length > 0 && bytes + size > BATCH_MAX_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(detail);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
};

// `eventBridge` is an EventBridge client and `busName` the event bus of the
// platform. `types` is the registry the requests are checked against; the
// registered types unless a test supplies its own.
export const createNotificationPublisher = (options = {}) => {
  const {
    eventBridge,
    busName = process.env.NOTIFICATION_REQUEST_BUS,
    types = notificationTypes,
  } = options;
  if (!eventBridge) throw notificationValidationError('eventBridge', 'required');
  if (!busName) throw notificationValidationError('busName', 'required');

  // Publishes the requests and resolves to `{ messages }`, the number of
  // messages the bus took. Throws a validation error, and sends nothing,
  // when one request is not valid. Throws a NotificationPublishError when the
  // bus did not take every message; some may have been taken.
  const publish = async (requests) => {
    const details = requests
      .flatMap((request) => buildNotificationMessages(request, { types }))
      .map(detailOf);
    let failed = 0;
    let cause;
    for (const batch of batchesOf(details)) {
      try {
        const { FailedEntryCount = 0 } = await eventBridge.send(
          new PutEventsCommand({
            Entries: batch.map((Detail) => ({
              EventBusName: busName,
              Source: NOTIFICATION_REQUEST_SOURCE,
              DetailType: NOTIFICATION_REQUEST_DETAIL_TYPE,
              Detail,
            })),
          }),
        );
        failed += FailedEntryCount;
      } catch (error) {
        failed += batch.length;
        cause ??= error;
      }
    }
    if (failed > 0) throw new NotificationPublishError(failed, cause);
    return { messages: details.length };
  };

  return { publish };
};
