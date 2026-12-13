// lambda/notification-ingest — the one writer of the notification store. It
// runs on the notification queue: every producer publishes its notification
// requests there (lambda/shared/notification-publisher.js), and this function
// writes the records (lambda/shared/notification-ingest.js). It has no route.
//
// A batch of the queue is answered message by message: a message whose
// records were written is done, and one that failed is returned to the queue
// and handled again. A message that keeps failing ends in the dead-letter
// queue. Handling a message again is safe.
//
// No log line holds the text of a notification, an excerpt or a name: a
// failure is logged with the ID of the queue message, an error code, an
// operation and a count.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { createNotificationIngest } from '../shared/notification-ingest.js';

const logger = new Logger({ persistentKeys: { component: 'notification-ingest' } });

let sharedIngest;
const defaultIngest = (body) => {
  sharedIngest ??= createNotificationIngest({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  });
  return sharedIngest.ingest(body);
};

// The error of a library names a field and a reason, or an operation; its
// cause may hold values of the notification, so only its name is logged.
const failureFields = (error) => ({
  errorName: error?.name,
  ...(error?.code ? { errorCode: error.code } : {}),
  ...(error?.field ? { errorField: error.field, errorReason: error.reason } : {}),
  ...(error?.operation ? { operation: error.operation } : {}),
  ...(error?.failed ? { failed: error.failed } : {}),
  ...(error?.cause?.code ? { causeCode: error.cause.code } : {}),
  ...(error?.cause?.operation ? { causeOperation: error.cause.operation } : {}),
  ...(error?.cause?.name ? { causeName: error.cause.name } : {}),
});

// `ingest` writes the records of one message; by default the writer on the
// tables the environment names, created with the first message. The returned
// function answers one batch of the queue with the messages that failed.
export const createNotificationIngestHandler =
  ({ ingest = defaultIngest, logger: log }) =>
  async (event) => {
    const batchItemFailures = [];
    for (const record of event?.Records ?? []) {
      try {
        await ingest(record.body);
      } catch (error) {
        log.error('Notification message not ingested', {
          event: 'NotificationIngestFailed',
          messageId: record.messageId,
          receiveCount: Number(record.attributes?.ApproximateReceiveCount) || undefined,
          ...failureFields(error),
        });
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };

const ingestBatch = createNotificationIngestHandler({ logger });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  return ingestBatch(event);
};
