// The one way a producer asks for notifications: it publishes notification
// requests (lambda/shared/notification-message.js) to the notification queue.
// The writer of the notification store takes them from there
// (lambda/shared/notification-ingest.js). A producer does not write to the
// store and reads no notification setting.
//
// A request is checked before anything is sent, so a request the writer would
// reject fails here, where its producer can see it. Delivery is at least once:
// a message can arrive twice, and the writer stores each record once.
//
// This is a library and writes no log line. Its errors hold no value of a
// request.
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { buildNotificationMessages } from './notification-message.js';
import { notificationTypes } from './notification-registry.js';
import { notificationValidationError } from './notification-store-record.js';

export const NOTIFICATION_PUBLISH_FAILURE = 'NOTIFICATION_PUBLISH_FAILURE';

// The limits of one send to the queue. The size is kept well below the limit
// of the service.
const BATCH_MAX_MESSAGES = 10;
const BATCH_MAX_BYTES = 200_000;

// `failed` is the number of messages the queue did not take; a later publish
// of the same requests is safe.
export class NotificationPublishError extends Error {
  constructor(failed, cause) {
    super('Notification requests were not published', cause === undefined ? undefined : { cause });
    this.name = 'NotificationPublishError';
    this.code = NOTIFICATION_PUBLISH_FAILURE;
    this.failed = failed;
  }
}

// The body of a queue message. The queue takes the characters of XML 1.0
// only, and rejects a message that holds another one. JSON.stringify writes
// the control characters and the halves of a broken pair as escapes; it leaves
// U+FFFE and U+FFFF as they are, which a message text can hold. They are
// written as escapes here, and JSON.parse reads them back as the same
// characters.
const bodyOf = (message) =>
  JSON.stringify(message).replace(
    /[\uFFFE\uFFFF]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16)}`,
  );

const batchesOf = (bodies) => {
  const batches = [];
  let batch = [];
  let bytes = 0;
  for (const body of bodies) {
    const size = Buffer.byteLength(body);
    if (
      batch.length === BATCH_MAX_MESSAGES ||
      (batch.length > 0 && bytes + size > BATCH_MAX_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(body);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
};

// `sqs` is an SQS client and `queueUrl` the notification queue. `types` is the
// registry the requests are checked against; the registered types unless a
// test supplies its own.
export const createNotificationPublisher = (options = {}) => {
  const { sqs, queueUrl = process.env.NOTIFICATION_QUEUE_URL, types = notificationTypes } = options;
  if (!sqs) throw notificationValidationError('sqs', 'required');
  if (!queueUrl) throw notificationValidationError('queueUrl', 'required');

  // Publishes the requests and resolves to `{ messages }`, the number of
  // messages the queue took. Throws a validation error, and sends nothing,
  // when one request is not valid. Throws a NotificationPublishError when the
  // queue did not take every message; some may have been taken.
  const publish = async (requests) => {
    const bodies = requests
      .flatMap((request) => buildNotificationMessages(request, { types }))
      .map(bodyOf);
    let failed = 0;
    let cause;
    for (const batch of batchesOf(bodies)) {
      try {
        const { Failed = [] } = await sqs.send(
          new SendMessageBatchCommand({
            QueueUrl: queueUrl,
            Entries: batch.map((MessageBody, index) => ({ Id: String(index), MessageBody })),
          }),
        );
        failed += Failed.length;
      } catch (error) {
        failed += batch.length;
        cause ??= error;
      }
    }
    if (failed > 0) throw new NotificationPublishError(failed, cause);
    return { messages: bodies.length };
  };

  return { publish };
};
