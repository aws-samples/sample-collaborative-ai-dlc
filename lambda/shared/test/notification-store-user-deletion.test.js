// The notification records of a deleted user are left to expire: neither the
// deletion of a user nor the cleanup of the access of a user that is gone from
// the directory reads, changes or removes a notification item. The user
// deletion service runs here as it does in its own tests (Cognito mocked, the
// membership store on DynamoDB Local), next to a notification table that holds
// two notifications of that user.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { createMembershipStore } from '../space-membership.js';
import { createTestMembershipStore } from '../../../test/membership-store.js';
import { createUserDeletionService } from '../user-deletion.js';
import { notificationLookupKey, personalRecipientKey } from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import {
  allItems,
  cleanup as dropNotificationTables,
  createNotificationTable,
  ddb as notificationDdb,
  getRawItem,
  partitionItems,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

// As in user-deletion.test.js: the two binding invalidations reach the graph
// and another table, and are not part of what this test is about.
const invalidation = vi.hoisted(() => ({ trackers: vi.fn(), sourceControl: vi.fn() }));
vi.mock('../tracker-binding-delegation.js', () => ({
  invalidateTrackerBindingsByDelegator: invalidation.trackers,
}));
vi.mock('../source-control-bindings.js', () => ({
  invalidateProjectBindingsByDelegator: invalidation.sourceControl,
}));

const T0 = 1_800_000_000_123;
const TIME_LIMIT_MS = 120_000;

const cognito = new CognitoIdentityProviderClient({ maxAttempts: 1 });
const directory = mockClient(cognito);
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// Every table name a request names: its own, and the one of each action of a
// transaction or of a batch.
const tableNamesOf = (value, found = new Set()) => {
  if (Array.isArray(value)) {
    for (const each of value) tableNamesOf(each, found);
  } else if (typeof value === 'object' && value !== null && !(value instanceof Set)) {
    for (const [name, each] of Object.entries(value)) {
      if (name === 'TableName' && typeof each === 'string') found.add(each);
      else if (name === 'RequestItems')
        for (const table of Object.keys(each ?? {})) found.add(table);
      tableNamesOf(each, found);
    }
  }
  return found;
};

const scheduledHour = (hour) => new Date(Date.UTC(2026, 10, 29, hour)).toISOString();

let fixture;
let membership;
let service;
let serviceRequests;
let notificationTable;
let time;
let notifications;

beforeAll(() => {
  requireDynamoDbLocal();
});

beforeEach(async () => {
  fixture = await createTestMembershipStore(createMembershipStore);
  membership = fixture.store;
  // Records every request of the database client that the membership store and
  // the user deletion service share.
  serviceRequests = [];
  const send = fixture.ddb.send;
  fixture.ddb.send = (command, ...rest) => {
    serviceRequests.push(command);
    return send(command, ...rest);
  };

  directory.reset();
  vi.clearAllMocks();
  invalidation.trackers.mockResolvedValue();
  invalidation.sourceControl.mockResolvedValue();
  // Only the lookup of a space name is simulated.
  const traversal = {
    has: () => traversal,
    values: () => traversal,
    toList: async () => ['Space A'],
  };
  service = createUserDeletionService({
    store: membership,
    cognito,
    userPoolId: 'pool',
    g: { V: () => traversal },
    ddb: fixture.ddb,
    logger,
    wait: async () => {},
  });

  notificationTable = await createNotificationTable('notification-user-deletion');
  time = { now: T0 };
  notifications = createNotificationStore({
    ddb: notificationDdb,
    tableName: notificationTable,
    clock: () => time.now,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fixture.cleanup();
});
afterAll(dropNotificationTables);

// A user with a membership and two notifications, one of them read and with a
// delivery outcome, so that every attribute an update writes is compared too.
const userWithTwoNotifications = async () => {
  const userId = randomUUID();
  const recipientKey = personalRecipientKey(userId);
  await membership.change({
    spaceId: 'a',
    userId: 'owner',
    actorId: 'owner',
    role: 'owner',
    action: 'space-created',
  });
  await membership.change({
    spaceId: 'a',
    userId,
    actorId: userId,
    role: 'member',
    action: 'space-created',
  });

  const records = [];
  for (const [index, sourceEventId] of ['evt-first', 'evt-second'].entries()) {
    time.now = T0 + index;
    const { notification } = await notifications.createNotification({
      recipientKey,
      sourceEventId,
      eventType: 'intent.completed',
      display: { title: 'Revue demandée', actorName: 'Aiko 田中', excerpt: 'Un extrait ✅' },
    });
    records.push(notification);
  }
  time.now = T0 + 10;
  await notifications.markNotificationRead(records[0]);
  await notifications.recordNotificationDelivery({
    ...records[0],
    channel: 'email',
    outcome: { status: 'failed' },
  });
  records[0] = await notifications.getNotification(records[0]);
  return { userId, recipientKey, records };
};

const storedState = async ({ recipientKey, records }) => ({
  records: await partitionItems(notificationTable, recipientKey),
  lookupEntries: await Promise.all(
    records.map((record) => getRawItem(notificationTable, notificationLookupKey(record))),
  ),
  table: (await allItems(notificationTable)).toSorted(
    (a, b) => a.userId.localeCompare(b.userId, 'en') || a.timestamp - b.timestamp,
  ),
});

const expectUntouched = async (user, before) => {
  const after = await storedState(user);
  // Attribute by attribute, `ttl` included.
  expect(after.records).toEqual(before.records);
  expect(after.lookupEntries).toEqual(before.lookupEntries);
  expect(after.table).toEqual(before.table);
  expect(after.records).toHaveLength(2);
  for (const item of [...after.records, ...after.lookupEntries]) {
    expect(item.ttl).toBe(Math.ceil(item.expiresAt / 1000));
  }

  // The service did send requests, and none of them named the notification table.
  const named = new Set(serviceRequests.flatMap((command) => [...tableNamesOf(command.input)]));
  expect(named.has(fixture.accessTable)).toBe(true);
  expect(named.has(notificationTable)).toBe(false);
  expect([...named].filter((name) => name.startsWith('notification'))).toEqual([]);
};

const expectStillReturnedThenExpired = async ({ recipientKey, records }) => {
  // Still returned to their recipient key one millisecond before the first expiry.
  time.now = records[0].expiresAt - 1;
  expect(await notifications.getNotification(records[0])).toEqual(records[0]);
  expect(await notifications.listNotifications({ recipientKey, pageSize: 10 })).toEqual({
    notifications: [records[1], records[0]],
  });

  // At the expiry instant of the newer record neither is returned, and the
  // items are still stored: nothing in the store deletes them.
  time.now = records[1].expiresAt;
  for (const record of records) {
    expect(await notifications.getNotification(record)).toBeNull();
    expect(await notifications.markNotificationRead(record)).toBeNull();
  }
  expect(await notifications.listNotifications({ recipientKey, pageSize: 10 })).toEqual({
    notifications: [],
  });
  expect(await partitionItems(notificationTable, recipientKey)).toHaveLength(2);
};

describe('notification records of a deleted user', () => {
  it(
    'are left unchanged by the deletion of the user, and then expire',
    async () => {
      const user = await userWithTwoNotifications();
      directory.on(AdminGetUserCommand).resolves({
        Username: 'Entra_target',
        UserAttributes: [{ Name: 'sub', Value: user.userId }],
      });
      directory.on(AdminDeleteUserCommand).resolves({});
      const before = await storedState(user);
      serviceRequests.length = 0;

      const result = await service.deleteUser({
        username: 'Entra_target',
        userId: user.userId,
        actorId: 'admin',
      });

      expect(result).toEqual({ membershipsRemoved: 1, ownerlessSpaces: [] });
      expect(directory.commandCalls(AdminDeleteUserCommand)).toHaveLength(1);
      expect(await membership.get('a', user.userId)).toBeNull();
      await expectUntouched(user, before);
      await expectStillReturnedThenExpired(user);
    },
    TIME_LIMIT_MS,
  );

  it(
    'are left unchanged when the cleanup removes the access of a user that is gone, and then expire',
    async () => {
      const user = await userWithTwoNotifications();
      // The directory lists the remaining owner only: the user is gone from it.
      directory.on(ListUsersCommand).callsFake(async ({ Filter }) => ({
        Users: Filter ? [] : [{ Username: 'owner', Attributes: [{ Name: 'sub', Value: 'owner' }] }],
      }));
      const before = await storedState(user);
      serviceRequests.length = 0;

      // The access is removed at the second hourly confirmation.
      const first = await service.cleanup({ scheduledTime: scheduledHour(0) });
      expect(first).toMatchObject({ usersRemoved: 0, usersDeferred: 1 });
      await expectUntouched(user, before);
      const second = await service.cleanup({ scheduledTime: scheduledHour(1) });

      expect(second).toMatchObject({ usersRemoved: 1, membershipsRemoved: 1, failures: 0 });
      expect(await membership.get('a', user.userId)).toBeNull();
      expect(await membership.get('a', 'owner')).not.toBeNull();
      await expectUntouched(user, before);
      await expectStillReturnedThenExpired(user);
    },
    TIME_LIMIT_MS,
  );
});
