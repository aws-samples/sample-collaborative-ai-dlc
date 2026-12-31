// lambda/notification-ingest — the one writer of the notification store. A
// rule of the event bus of the platform invokes it with each notification
// request a producer publishes there (lambda/shared/notification-publisher.js),
// and this function writes the records (lambda/shared/notification-ingest.js).
// It has no route.
//
// One invocation is one message. An invocation that fails is run again by
// Lambda, and a message that keeps failing ends in the dead-letter queue.
// Handling a message again is safe, also by hand with an event of that queue:
// the writer gets the time of the event with the message, and writes a
// message that is handled late without its excerpt.
//
// No log line holds the text of a notification, an excerpt or a name: a
// failure is logged with the ID of the event, an error code, an operation and
// a count.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { createNotificationIngest } from '../shared/notification-ingest.js';

const logger = new Logger({ persistentKeys: { component: 'notification-ingest' } });

let sharedIngest;
const defaultIngest = (message, options) => {
  sharedIngest ??= createNotificationIngest({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  });
  return sharedIngest.ingest(message, options);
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
// function handles one event of the bus and rejects when its message was not
// written, so Lambda runs the invocation again. `time` of the event is when
// the bus took the message from its producer; an event that names no time
// gives none, which the writer takes for late. A message that is handled
// after the retention period of some of its records, from the dead-letter
// queue, writes none of those, which is logged with their count.
export const createNotificationIngestHandler =
  ({ ingest = defaultIngest, logger: log }) =>
  async (event) => {
    let failure;
    try {
      const result = await ingest(event?.detail, { publishedAt: Date.parse(event?.time) });
      if (result?.expired > 0) {
        log.warn('Notification records not written: their retention period is over', {
          event: 'NotificationRecordsExpired',
          eventId: event?.id,
          expired: result.expired,
        });
      }
      return;
    } catch (error) {
      failure = error;
    }
    log.error('Notification message not ingested', {
      event: 'NotificationIngestFailed',
      eventId: event?.id,
      ...failureFields(failure),
    });
    // Lambda logs the error an invocation ends with and puts it in the
    // dead-letter record. The cause of the failure may hold values of the
    // notification, so the invocation ends with an error that names none.
    throw new Error('Notification message not ingested');
  };

const ingestEvent = createNotificationIngestHandler({ logger });

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  return ingestEvent(event);
};
