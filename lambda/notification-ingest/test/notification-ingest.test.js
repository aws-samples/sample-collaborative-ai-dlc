// The writer Lambda (index.js) on an event of the bus. The writer itself is
// covered on real tables in lambda/shared/test/notification-ingest.test.js;
// here it is a stand-in, so these tests cover what the function adds: it
// hands the detail of the event to the writer, fails the invocation when the
// message was not written, and what it logs.
import { describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_INGEST_FAILURE,
  NotificationIngestError,
} from '../../shared/notification-ingest.js';
import { notificationStorageFailure } from '../../shared/notification-store-record.js';
import { createNotificationIngestHandler } from '../index.js';

// An event as the rule of the bus hands it to the function. `time` is when
// the bus took it from its producer.
const PUBLISHED = '2026-12-14T09:30:00Z';
const busEvent = (id, detail) => ({
  version: '0',
  id,
  'detail-type': 'notification.requested',
  source: 'collaborative-ai-dlc.internal',
  time: PUBLISHED,
  detail,
});

const setup = (ingest) => {
  const logger = { error: vi.fn(), warn: vi.fn() };
  return { logger, handle: createNotificationIngestHandler({ ingest, logger }) };
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('the writer on an event of the bus', () => {
  it('hands the detail of the event to the writer, with the time the event was published', async () => {
    const ingest = vi.fn(async () => {});
    const { handle, logger } = setup(ingest);
    const detail = { version: 1, eventType: 'test.once', recipients: ['sub-grace'] };

    await handle(busEvent('event-1', detail));

    expect(ingest.mock.calls).toEqual([[detail, { publishedAt: Date.parse(PUBLISHED) }]]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('gives the writer no time for an event that names none, which the writer takes for late', async () => {
    const ingest = vi.fn(async () => {});
    const { handle } = setup(ingest);
    const { time: _, ...event } = busEvent('event-1', { version: 1 });

    await handle(event);
    await handle({ ...event, time: 'yesterday' });

    expect(ingest.mock.calls.map(([, options]) => options)).toEqual([
      { publishedAt: Number.NaN },
      { publishedAt: Number.NaN },
    ]);
  });

  it('fails the invocation when the message was not written, so that it is run again', async () => {
    const { handle } = setup(async () => {
      throw new Error('unavailable');
    });

    expect(await rejectionOf(handle(busEvent('event-1', {})))).toBeInstanceOf(Error);
  });

  it('logs a failure with the event ID, the operation and the count, and nothing of the notification', async () => {
    const cause = notificationStorageFailure(
      'create',
      Object.assign(new Error('Ada Lovelace: Can you look at this?'), { name: 'Throttled' }),
    );
    const { handle, logger } = setup(async () => {
      throw new NotificationIngestError(3, cause);
    });

    const error = await rejectionOf(
      handle(busEvent('event-1', { display: { authorName: 'Ada Lovelace' } })),
    );

    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Notification message not ingested', {
      event: 'NotificationIngestFailed',
      eventId: 'event-1',
      errorName: 'NotificationIngestError',
      errorCode: NOTIFICATION_INGEST_FAILURE,
      failed: 3,
      causeCode: cause.code,
      causeOperation: 'create',
      causeName: 'NotificationStoreError',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(/Ada|Can you look/);
    // Lambda logs the error of the invocation and keeps it with the
    // dead-letter record: it holds no cause and no value either.
    expect(error.cause).toBeUndefined();
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toMatch(
      /Ada|Can you look/,
    );
  });

  it('logs the count of the records that were not written because their retention period is over', async () => {
    const { handle, logger } = setup(async () => ({ recipients: 3, written: 1, expired: 2 }));

    await handle(busEvent('event-1', { display: { authorName: 'Ada Lovelace' } }));

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'Notification records not written: their retention period is over',
      { event: 'NotificationRecordsExpired', eventId: 'event-1', expired: 2 },
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs nothing when every record was written', async () => {
    const { handle, logger } = setup(async () => ({ recipients: 3, written: 3, expired: 0 }));

    await handle(busEvent('event-1', {}));

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('fails an event without a detail like any other message that is not valid', async () => {
    const seen = [];
    const { handle } = setup(async (message) => {
      seen.push(message);
      throw new Error('not a message');
    });

    expect(await rejectionOf(handle({}))).toBeInstanceOf(Error);
    expect(seen).toEqual([undefined]);
  });
});
