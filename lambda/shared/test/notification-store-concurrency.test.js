// Concurrent creates against DynamoDB Local. Every caller has its own store, as
// separate Lambda instances would, and all of them read the same clock value.
// Each test runs 10 times in a row on a fresh recipient: one failed run fails
// the test.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deriveNotificationId,
  notificationHomeSlot,
  toNotificationRecord,
} from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  cleanup,
  createNotificationTable,
  ddb,
  partitionItems,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const CALLERS = 20;
const RUNS = 10;
const TIME_LIMIT_MS = 120_000;
const T0 = 1_800_000_000_123;

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable('notification-store-concurrency');
});
afterAll(cleanup);

const createConcurrently = (requests) =>
  Promise.all(
    requests.map((request) =>
      createNotificationStore({ ddb, tableName, clock: () => T0 }).createNotification(request),
    ),
  );

const expectAllCreated = async (recipientKey, requests) => {
  const results = await createConcurrently(requests);

  expect(results.map((result) => result.created)).toEqual(Array(CALLERS).fill(true));
  const ids = results.map((result) => result.notification.notificationId);
  expect(new Set(ids).size).toBe(CALLERS);
  const items = await partitionItems(tableName, recipientKey);
  expect(items).toHaveLength(CALLERS);
  expect(new Set(items.map((item) => item.timestamp)).size).toBe(CALLERS);
  expect(items.map((item) => item.createdAt)).toEqual(Array(CALLERS).fill(T0));
  expect(items.map((item) => item.notificationId).toSorted()).toEqual(ids.toSorted());
};

describe('notification store under concurrent creates', () => {
  it(
    'Test A: 20 concurrent creates of one event store exactly one record',
    async () => {
      for (let run = 0; run < RUNS; run += 1) {
        const recipientKey = `user#${randomUUID()}`;
        const request = {
          recipientKey,
          sourceEventId: `evt-same-${run}`,
          eventType: 'intent.completed',
          display: { title: `run ${run}` },
        };

        const results = await createConcurrently(Array.from({ length: CALLERS }, () => request));

        expect(results.filter((result) => result.created)).toHaveLength(1);
        const notificationId = deriveNotificationId(request);
        const items = await partitionItems(tableName, recipientKey);
        expect(items).toHaveLength(1);
        expect(items[0].notificationId).toBe(notificationId);
        const stored = toNotificationRecord(items[0]);
        // Every caller receives the one stored record, with the same ID.
        for (const result of results) expect(result.notification).toEqual(stored);
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'Test B: 20 concurrent creates of 20 events at one creation time store 20 records',
    async () => {
      for (let run = 0; run < RUNS; run += 1) {
        const recipientKey = `user#${randomUUID()}`;
        await expectAllCreated(
          recipientKey,
          Array.from({ length: CALLERS }, (_unused, index) => ({
            recipientKey,
            sourceEventId: `evt-different-${run}-${index}`,
            eventType: 'intent.completed',
          })),
        );
      }
    },
    TIME_LIMIT_MS,
  );

  it(
    'Test B with one home slot: 20 concurrent creates that start in the same slot store 20 records',
    async () => {
      for (let run = 0; run < RUNS; run += 1) {
        const recipientKey = `user#${randomUUID()}`;
        // 20 events of this recipient whose records all try the same slot first.
        const bySlot = new Map();
        let sameSlot;
        for (let index = 0; !sameSlot; index += 1) {
          const sourceEventId = `evt-collide-${run}-${index}`;
          const slot = notificationHomeSlot(deriveNotificationId({ recipientKey, sourceEventId }));
          const events = bySlot.get(slot) ?? [];
          events.push(sourceEventId);
          bySlot.set(slot, events);
          if (events.length === CALLERS) sameSlot = events;
        }

        await expectAllCreated(
          recipientKey,
          sameSlot.map((sourceEventId) => ({
            recipientKey,
            sourceEventId,
            eventType: 'intent.completed',
          })),
        );
      }
    },
    TIME_LIMIT_MS,
  );
});
