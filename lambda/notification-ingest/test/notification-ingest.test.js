// The writer Lambda (index.js) on batches of the notification queue. The
// writer itself is covered on real tables in
// lambda/shared/test/notification-ingest.test.js; here it is a stand-in, so
// these tests cover what the function adds: one answer per message of a
// batch, and what it logs.
import { describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_INGEST_FAILURE,
  NotificationIngestError,
} from '../../shared/notification-ingest.js';
import { notificationStorageFailure } from '../../shared/notification-store-record.js';
import { createNotificationIngestHandler } from '../index.js';

const record = (messageId, body, receiveCount = 1) => ({
  messageId,
  body,
  attributes: { ApproximateReceiveCount: String(receiveCount) },
});

const setup = (ingest) => {
  const logger = { error: vi.fn() };
  return { logger, handle: createNotificationIngestHandler({ ingest, logger }) };
};

describe('the writer on a batch of the queue', () => {
  it('hands every message to the writer, in order, and reports no failure', async () => {
    const bodies = [];
    const { handle, logger } = setup(async (body) => {
      bodies.push(body);
    });

    const answer = await handle({ Records: [record('m-1', 'first'), record('m-2', 'second')] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(bodies).toEqual(['first', 'second']);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('returns only the message that failed to the queue, and handles the ones after it', async () => {
    const handled = [];
    const { handle } = setup(async (body) => {
      if (body === 'second') throw new Error('unavailable');
      handled.push(body);
    });

    const answer = await handle({
      Records: [record('m-1', 'first'), record('m-2', 'second'), record('m-3', 'third')],
    });

    expect(answer).toEqual({ batchItemFailures: [{ itemIdentifier: 'm-2' }] });
    expect(handled).toEqual(['first', 'third']);
  });

  it('logs a failure with the message ID, the operation and the count, and nothing of the notification', async () => {
    const cause = notificationStorageFailure(
      'create',
      Object.assign(new Error('Ada Lovelace: Can you look at this?'), { name: 'Throttled' }),
    );
    const { handle, logger } = setup(async () => {
      throw new NotificationIngestError(3, cause);
    });

    await handle({ Records: [record('m-1', '{"display":{"authorName":"Ada Lovelace"}}', 4)] });

    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Notification message not ingested', {
      event: 'NotificationIngestFailed',
      messageId: 'm-1',
      receiveCount: 4,
      errorName: 'NotificationIngestError',
      errorCode: NOTIFICATION_INGEST_FAILURE,
      failed: 3,
      causeCode: cause.code,
      causeOperation: 'create',
      causeName: 'NotificationStoreError',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(/Ada|Can you look/);
  });

  it('answers an event without messages', async () => {
    const { handle } = setup(async () => {
      throw new Error('not called');
    });

    expect(await handle({})).toEqual({ batchItemFailures: [] });
  });
});
