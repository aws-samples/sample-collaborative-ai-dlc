// The writer of the notification store (notification-ingest.js) against
// DynamoDB Local, on a store table and a settings table with the keys of the
// deployed ones. The messages are the ones the publisher builds
// (notification-publisher.js), taken from a bus client that keeps them.
// Time is an injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { createTestMembershipStore } from '../../../test/membership-store.js';
import { createMembershipStore } from '../space-membership.js';
import {
  NOTIFICATION_INGEST_FAILURE,
  NOTIFICATION_MESSAGE_FRESH_SECONDS,
  createNotificationIngest,
} from '../notification-ingest.js';
import {
  NOTIFICATION_REPLACE_DISPLAY,
  buildNotificationMessages,
} from '../notification-message.js';
import { createNotificationPublisher } from '../notification-publisher.js';
import { createNotificationTypeRegistry } from '../notification-registry.js';
import {
  NOTIFICATION_SETTINGS_STORAGE_FAILURE,
  createNotificationSettings,
} from '../notification-settings.js';
import { createNotificationStore } from '../notification-store.js';
import {
  NOTIFICATION_DAY_MS,
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  deriveNotificationId,
  personalRecipientKey,
  spaceRecipientKey,
} from '../notification-store-record.js';
import {
  allItems,
  cleanup,
  createNotificationSettingsTable,
  createNotificationTable,
  ddb,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const T0 = 1_800_000_000_123;

const types = createNotificationTypeRegistry(
  [
    { id: 'test.once', label: 'Once', description: 'One record per event.' },
    {
      id: 'test.latest',
      label: 'Latest',
      description: 'One record that shows the latest occurrence.',
      storage: 'latest',
    },
    {
      id: 'test.quiet',
      label: 'Quiet',
      description: 'Off unless a person switches it on.',
      defaultEnabled: false,
    },
  ].map((type) => ({ ...type, text: () => type.label, link: () => undefined })),
);

let storeTableName;
let settingsTableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  storeTableName = await createNotificationTable();
  settingsTableName = await createNotificationSettingsTable();
});
afterAll(cleanup);
// One platform item for the table: every test starts without it.
beforeEach(async () => {
  await ddb.send(
    new DeleteCommand({ TableName: settingsTableName, Key: { pk: 'platform', sk: 'settings' } }),
  );
});

const person = () => `sub-${randomUUID()}`;

// Everybody a message names is a member of its space, unless a test brings
// the membership store of a space with it.
const everybody = { membersAmong: async (spaceId, userIds) => userIds };

// `fails(name, command)` decides for each request of the writer whether it
// fails instead of being sent. A message is handled at the time it was
// published unless a test says when that was.
const setup = ({ fails = () => false, memberships = everybody } = {}) => {
  const time = { now: T0 };
  const clock = () => time.now;
  const client = {
    send: (command) =>
      fails(command.constructor.name, command)
        ? Promise.reject(
            Object.assign(new Error('storage is unavailable'), { name: 'Unavailable' }),
          )
        : ddb.send(command),
  };
  const writer = createNotificationIngest({
    ddb: client,
    storeTableName,
    settingsTableName,
    memberships,
    types,
    clock,
  });
  const ingest = (message, options = { publishedAt: time.now }) => writer.ingest(message, options);
  const settings = createNotificationSettings({ ddb, tableName: settingsTableName, types, clock });
  const store = createNotificationStore({ ddb, tableName: storeTableName, clock });
  return { time, ingest, settings, store };
};

// The messages of these requests as the writer gets them: the detail of each
// event the publisher puts on the bus, which the bus hands on as a value.
const messagesOf = async (...requests) => {
  const messages = [];
  const eventBridge = {
    send: async ({ input }) => {
      messages.push(...input.Entries.map(({ Detail }) => JSON.parse(Detail)));
      return { FailedEntryCount: 0 };
    },
  };
  await createNotificationPublisher({ eventBridge, busName: 'bus', types }).publish(requests);
  return messages;
};

const request = (fields = {}) => {
  const thing = randomUUID();
  return {
    eventType: 'test.once',
    sourceEventId: `test:${thing}`,
    projectId: 'space-1',
    intentId: 'intent-1',
    target: { thingId: thing },
    display: { authorName: 'Ada Lovelace', excerpt: 'Can you look at this?' },
    ...fields,
  };
};

const recordOf = (store, userId, { sourceEventId }) => {
  const recipientKey = personalRecipientKey(userId);
  return store.getNotification({
    recipientKey,
    notificationId: deriveNotificationId({ recipientKey, sourceEventId }),
  });
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('ingesting a notification message', () => {
  it('writes one unread record per recipient, kept for the default period', async () => {
    const { ingest, store } = setup();
    const [grace, edsger] = [person(), person()];
    const published = request({ recipients: [grace, edsger] });
    const [message] = await messagesOf(published);

    expect(await ingest(message)).toEqual({ recipients: 2, written: 2, expired: 0 });

    for (const userId of [grace, edsger]) {
      expect(await recordOf(store, userId, published)).toMatchObject({
        recipientKey: personalRecipientKey(userId),
        eventType: 'test.once',
        sourceEventId: published.sourceEventId,
        projectId: 'space-1',
        intentId: 'intent-1',
        target: published.target,
        display: published.display,
        createdAt: T0,
        expiresAt: T0 + 30 * NOTIFICATION_DAY_MS,
      });
      expect(
        await store.countUnreadNotifications({ recipientKey: personalRecipientKey(userId) }),
      ).toBe(1);
    }
  });

  it('writes no record for a person who switched the type off, and no record of a type that is off for a person who did not switch it on', async () => {
    const { ingest, settings, store } = setup();
    const [off, on, silent] = [person(), person(), person()];
    await settings.putUserSettings(off, { types: { 'test.once': { enabled: false } } });
    await settings.putUserSettings(on, { types: { 'test.quiet': { enabled: true } } });
    const loud = request({ recipients: [off, on, silent] });
    const quiet = request({ eventType: 'test.quiet', recipients: [off, on, silent] });
    const [loudMessage, quietMessage] = await messagesOf(loud, quiet);

    expect(await ingest(loudMessage)).toEqual({ recipients: 3, written: 2, expired: 0 });
    expect(await ingest(quietMessage)).toEqual({ recipients: 3, written: 1, expired: 0 });

    expect(await recordOf(store, off, loud)).toBeNull();
    expect(await recordOf(store, on, loud)).not.toBeNull();
    expect(await recordOf(store, silent, loud)).not.toBeNull();
    expect(await recordOf(store, on, quiet)).not.toBeNull();
    expect(await recordOf(store, silent, quiet)).toBeNull();
    for (const recipientKey of [off].map(personalRecipientKey)) {
      expect(await store.countUnreadNotifications({ recipientKey })).toBe(0);
    }
  });

  it('follows a choice from the next message on: switched off, then on again', async () => {
    const { ingest, settings, store } = setup();
    const me = person();
    const [first, second, third] = [1, 2, 3].map(() => request({ recipients: [me] }));
    const [firstMessage, secondMessage, thirdMessage] = await messagesOf(first, second, third);

    await ingest(firstMessage);
    await settings.putUserSettings(me, { types: { 'test.once': { enabled: false } } });
    await ingest(secondMessage);
    await settings.putUserSettings(me, { types: { 'test.once': { enabled: true } } });
    await ingest(thirdMessage);

    // The record of before stays; what was skipped is not written later.
    expect(await recordOf(store, me, first)).not.toBeNull();
    expect(await recordOf(store, me, second)).toBeNull();
    expect(await recordOf(store, me, third)).not.toBeNull();
  });

  it('keeps one record for a type that is stored as the latest, whatever the order of the messages', async () => {
    const { ingest, store } = setup();
    const me = person();
    const event = request({ eventType: 'test.latest', recipients: [me] });
    const occurrence = (occurrenceId, occurredAt, excerpt) => ({
      ...event,
      occurredAt,
      occurrenceId,
      display: { authorName: 'Ada Lovelace', excerpt },
    });
    const [older, newer] = await messagesOf(
      occurrence('reply-1', T0 - 2_000, 'First reply'),
      occurrence('reply-2', T0 - 1_000, 'Second reply'),
    );

    await ingest(newer);
    await ingest(older);

    expect(await recordOf(store, me, event)).toMatchObject({
      createdAt: T0 - 1_000,
      occurrenceId: 'reply-2',
      display: { authorName: 'Ada Lovelace', excerpt: 'Second reply' },
    });
    const recipientKey = personalRecipientKey(me);
    expect(
      (await store.listNotifications({ recipientKey, pageSize: 20 })).notifications,
    ).toHaveLength(1);
  });

  it('changes nothing when a message is handled again: a read record stays read', async () => {
    const { ingest, store } = setup();
    const me = person();
    const published = request({ recipients: [me] });
    const [message] = await messagesOf(published);
    await ingest(message);
    const { notificationId, recipientKey } = await recordOf(store, me, published);
    await store.markNotificationRead({ recipientKey, notificationId });

    expect(await ingest(message)).toEqual({ recipients: 1, written: 1, expired: 0 });

    expect((await recordOf(store, me, published)).readAt).toBe(T0);
    expect(
      (await store.listNotifications({ recipientKey, pageSize: 20 })).notifications,
    ).toHaveLength(1);
  });

  it('keeps a new record for the period the platform has set', async () => {
    const { ingest, settings, store } = setup();
    await settings.putPlatformSettings({ retentionDays: 14 }, { actorId: 'sub-admin' });
    const me = person();
    const published = request({ recipients: [me] });
    const [message] = await messagesOf(published);

    await ingest(message);

    expect((await recordOf(store, me, published)).expiresAt).toBe(T0 + 14 * NOTIFICATION_DAY_MS);
  });

  it('writes the records of 250 people from the three messages of one request', async () => {
    const { ingest, store } = setup();
    const recipients = Array.from({ length: 250 }, person);
    const published = request({ recipients });
    const messages = await messagesOf(published);
    expect(messages).toHaveLength(3);

    const results = [];
    for (const message of messages) results.push(await ingest(message));

    expect(results.map(({ written }) => written)).toEqual([100, 100, 50]);
    expect(await recordOf(store, recipients[0], published)).not.toBeNull();
    expect(await recordOf(store, recipients[249], published)).not.toBeNull();
  });

  it('keeps the newer of two occurrences the bus took in the same second', async () => {
    const { ingest, store, time } = setup();
    const me = person();
    // The bus gives the time it took a message to the second.
    const second = T0 - (T0 % 1000);
    const thread = { eventType: 'test.latest', recipients: [me], sourceEventId: 'test:thread' };
    const older = request({ ...thread, occurredAt: second + 100, occurrenceId: 'm-z' });
    const newer = request({ ...thread, occurredAt: second + 600, occurrenceId: 'm-a' });
    const [olderMessage, newerMessage] = await messagesOf(older, newer);
    time.now = second + 900;

    await ingest(olderMessage, { publishedAt: second });
    await ingest(newerMessage, { publishedAt: second });

    expect(await recordOf(store, me, newer)).toMatchObject({
      createdAt: second + 600,
      occurrenceId: 'm-a',
    });
  });
});

// What a producer publishes when the text of its event was purged.
const replacementOf = ({ eventType, sourceEventId }, fields) => ({
  action: NOTIFICATION_REPLACE_DISPLAY,
  eventType,
  sourceEventId,
  display: { authorName: 'Ada Lovelace' },
  ...fields,
});

describe('a message that is handled late', () => {
  const FRESH_MS = NOTIFICATION_MESSAGE_FRESH_SECONDS * 1000;

  it('is written with its excerpt up to 16 minutes after it was published, and without it from then on', async () => {
    const { ingest, store, time } = setup();
    const [intime, late] = [person(), person()];
    const published = request({ recipients: [intime] });
    const replayed = request({ recipients: [late] });
    const [first, second] = await messagesOf(published, replayed);
    time.now = T0 + FRESH_MS;

    expect(await ingest(first, { publishedAt: T0 })).toEqual({
      recipients: 1,
      written: 1,
      expired: 0,
    });
    expect(await ingest(second, { publishedAt: T0 - 1 })).toEqual({
      recipients: 1,
      written: 1,
      expired: 0,
    });

    expect((await recordOf(store, intime, published)).display).toEqual(published.display);
    // The notification is there, with everything but the text of its source.
    expect(await recordOf(store, late, replayed)).toMatchObject({
      eventType: 'test.once',
      projectId: 'space-1',
      intentId: 'intent-1',
      target: replayed.target,
      display: { authorName: 'Ada Lovelace' },
      createdAt: T0 - 1,
    });
    expect(await store.countUnreadNotifications({ recipientKey: personalRecipientKey(late) })).toBe(
      1,
    );
  });

  it('is dated by the time it was published, so a message from the dead-letter queue does not show as new', async () => {
    const { ingest, store, time } = setup();
    const me = person();
    const published = request({ recipients: [me] });
    const [message] = await messagesOf(published);
    time.now = T0 + 3 * NOTIFICATION_DAY_MS;
    const newer = request({ recipients: [me] });
    await ingest((await messagesOf(newer))[0]);

    // An operator invokes the function with the event of the queue.
    await ingest(message, { publishedAt: T0 });

    expect(await recordOf(store, me, published)).toMatchObject({
      createdAt: T0,
      expiresAt: T0 + 30 * NOTIFICATION_DAY_MS,
    });
    const { notifications } = await store.listNotifications({
      recipientKey: personalRecipientKey(me),
      pageSize: 10,
    });
    expect(notifications.map(({ sourceEventId }) => sourceEventId)).toEqual([
      newer.sourceEventId,
      published.sourceEventId,
    ]);
  });

  it('dates the shared record of a space by the time it was published', async () => {
    const { ingest, store, time } = setup();
    const spaceId = `space-${randomUUID()}`;
    const put = (Item) => ddb.send(new PutCommand({ TableName: settingsTableName, Item }));
    await put({
      pk: 'platform',
      sk: 'settings',
      recordVersion: 1,
      channels: { slack: { state: 'configured' } },
    });
    await put({
      pk: `space#${spaceId}`,
      sk: 'settings',
      recordVersion: 1,
      'channel#slack': 'C123',
      types: { 'gate.pending': { enabled: true, channels: ['slack'] } },
    });
    const gate = {
      audience: 'space',
      eventType: 'gate.pending',
      sourceEventId: `gate:${randomUUID()}`,
      projectId: spaceId,
    };
    const [message] = await messagesOf(gate);
    time.now = T0 + 3 * NOTIFICATION_DAY_MS;

    // An operator invokes the function with the event of the queue.
    await ingest(message, { publishedAt: T0 });

    const recipientKey = spaceRecipientKey(spaceId);
    expect(
      await store.getNotification({
        recipientKey,
        notificationId: deriveNotificationId({ recipientKey, sourceEventId: gate.sourceEventId }),
      }),
    ).toMatchObject({ createdAt: T0, expiresAt: T0 + 30 * NOTIFICATION_DAY_MS });
  });

  it('is not written after the retention period of its records, and counts them apart', async () => {
    const { ingest, settings, store, time } = setup();
    await settings.putPlatformSettings({ retentionDays: 7 }, { actorId: 'sub-admin' });
    const [grace, edsger] = [person(), person()];
    const published = request({ recipients: [grace, edsger] });
    const [message] = await messagesOf(published);
    // The dead-letter queue keeps a message for 14 days.
    time.now = T0 + 10 * NOTIFICATION_DAY_MS;

    // An operator invokes the function with the event of the queue.
    expect(await ingest(message, { publishedAt: T0 })).toEqual({
      recipients: 2,
      written: 0,
      expired: 2,
    });

    expect(await recordOf(store, grace, published)).toBeNull();
    expect(await recordOf(store, edsger, published)).toBeNull();
  });

  it('is never dated after it is written, so mark all read reaches it', async () => {
    const { ingest, store } = setup();
    const me = person();
    const published = request({ recipients: [me] });
    const [message] = await messagesOf(published);

    await ingest(message, { publishedAt: T0 + NOTIFICATION_DAY_MS });

    expect(await recordOf(store, me, published)).toMatchObject({ createdAt: T0 });
    const recipientKey = personalRecipientKey(me);
    expect(await store.markAllNotificationsRead({ recipientKey })).toBe(1);
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(0);
  });

  it('dates an occurrence that names a later time by the time of its write, so mark all read reaches it', async () => {
    const { ingest, store, time } = setup();
    const me = person();
    const reply = request({
      eventType: 'test.latest',
      recipients: [me],
      occurredAt: T0 + NOTIFICATION_DAY_MS,
      occurrenceId: 'm-1',
    });
    const [message] = await messagesOf(reply);
    time.now = T0 + 1000;

    await ingest(message, { publishedAt: T0 });

    expect(await recordOf(store, me, reply)).toMatchObject({ createdAt: T0 + 1000 });
    const recipientKey = personalRecipientKey(me);
    expect(await store.markAllNotificationsRead({ recipientKey })).toBe(1);
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(0);
  });

  it('changes nothing when such an occurrence, with no time of its message, is handled again later', async () => {
    const { ingest, store, time } = setup();
    const me = person();
    const reply = request({
      eventType: 'test.latest',
      recipients: [me],
      occurredAt: T0 + NOTIFICATION_DAY_MS,
      occurrenceId: 'm-1',
    });
    const [message] = await messagesOf(reply);
    await ingest(message, {});
    const recipientKey = personalRecipientKey(me);
    await store.markAllNotificationsRead({ recipientKey });
    const read = await recordOf(store, me, reply);

    time.now = T0 + 60_000;
    await ingest(message, {});

    expect(await recordOf(store, me, reply)).toEqual(read);
    expect(await store.countUnreadNotifications({ recipientKey })).toBe(0);
  });

  it('does not bring back the text of a message that was redacted while it waited in the dead-letter queue', async () => {
    const { ingest, store, time } = setup();
    const me = person();
    const mention = request({ recipients: [me] });
    const [withText, replacement] = await messagesOf(mention, {
      eventType: 'test.once',
      sourceEventId: mention.sourceEventId,
      action: NOTIFICATION_REPLACE_DISPLAY,
      display: { authorName: 'Ada Lovelace' },
      recipients: [me],
    });
    // The writer was down: the request was given up, and both replacements of
    // the redaction found no record to change.
    expect(await ingest(replacement)).toEqual({ recipients: 1, replaced: 0 });
    time.now = T0 + 60 * 60_000;
    expect(await ingest(replacement)).toEqual({ recipients: 1, replaced: 0 });

    // An operator invokes the function with the event of the queue.
    await ingest(withText, { publishedAt: T0 });

    expect((await recordOf(store, me, mention)).display).toEqual({ authorName: 'Ada Lovelace' });
  });

  it('is written without its excerpt as the latest occurrence too, and with no display content when the excerpt was all of it', async () => {
    const { ingest, store, time } = setup();
    const me = person();
    const reply = request({
      eventType: 'test.latest',
      recipients: [me],
      occurredAt: T0,
      occurrenceId: 'm-1',
    });
    const bare = request({
      recipients: [me],
      display: { excerpt: 'Only the text', body: 'Only the text, all of it' },
    });
    const [replyMessage, bareMessage] = await messagesOf(reply, bare);
    time.now = T0 + FRESH_MS + 1;

    await ingest(replyMessage, { publishedAt: T0 });
    await ingest(bareMessage, { publishedAt: T0 });

    expect((await recordOf(store, me, reply)).display).toEqual({ authorName: 'Ada Lovelace' });
    expect((await recordOf(store, me, bare)).display).toBeUndefined();
  });

  it.each([
    ['no time', {}],
    ['no options', undefined],
    ['a time that is none', { publishedAt: Number.NaN }],
  ])('counts a message with %s as late', async (_case, options) => {
    const { store } = setup();
    const { ingest } = createNotificationIngest({
      ddb,
      storeTableName,
      settingsTableName,
      memberships: everybody,
      types,
      clock: () => T0,
    });
    const me = person();
    const published = request({ recipients: [me] });
    const [message] = await messagesOf(published);

    await (options === undefined ? ingest(message) : ingest(message, options));

    expect(await recordOf(store, me, published)).toMatchObject({
      display: { authorName: 'Ada Lovelace' },
      createdAt: T0,
    });
  });
});

describe('a recipient who is no longer a member of the space', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await createTestMembershipStore(createMembershipStore);
  });
  afterAll(async () => {
    await fixture.cleanup();
  });

  const join = (spaceId, userId, role) =>
    fixture.store.change({ spaceId, userId, role, actorId: userId, action: 'space-created' });

  it('gets no record from a request that was published while they were a member, also when it is handled days later from the dead-letter queue', async () => {
    const spaceId = `space-${randomUUID()}`;
    const [owner, removed, elsewhere] = [person(), person(), person()];
    await join(spaceId, owner, 'owner');
    await join(spaceId, removed, 'member');
    // A member of another space is no member of this one.
    await join(`space-${randomUUID()}`, elsewhere, 'owner');
    const { time, ingest, store } = setup({ memberships: fixture.store });
    const mention = request({ projectId: spaceId, recipients: [owner, removed, elsewhere] });
    const [message] = await messagesOf(mention);

    // The request is on its way when the member is removed.
    await fixture.store.change({
      spaceId,
      userId: removed,
      actorId: owner,
      before: await fixture.store.get(spaceId, removed),
      role: null,
      action: 'member-removed',
    });

    expect(await ingest(message)).toEqual({ recipients: 3, written: 1, expired: 0 });
    expect(await recordOf(store, owner, mention)).not.toBeNull();
    expect(await recordOf(store, removed, mention)).toBeNull();
    expect(await recordOf(store, elsewhere, mention)).toBeNull();

    // An operator handles the request again from the dead-letter queue.
    const published = time.now;
    time.now += 3 * 86_400_000;
    expect(await ingest(message, { publishedAt: published })).toEqual({
      recipients: 3,
      written: 1,
      expired: 0,
    });
    expect(await recordOf(store, removed, mention)).toBeNull();
    expect(
      await store.countUnreadNotifications({ recipientKey: personalRecipientKey(removed) }),
    ).toBe(0);
  });

  it('fails and writes nothing while the members cannot be read', async () => {
    const before = (await allItems(storeTableName)).length;
    const unavailable = Object.assign(new Error('storage is unavailable'), { name: 'Unavailable' });
    const { ingest } = setup({
      memberships: { membersAmong: () => Promise.reject(unavailable) },
    });
    const [message] = await messagesOf(request({ recipients: [person()] }));

    expect(await rejectionOf(ingest(message))).toBe(unavailable);
    expect(await allItems(storeTableName)).toHaveLength(before);
  });
});

describe('a message for the channels of a space', () => {
  const TEAMS_ID = '19:561fbdbbfca848a484f0a6f00ce9dbbd@thread.tacv2';
  const putSettings = (Item) =>
    ddb.send(new PutCommand({ TableName: settingsTableName, Item: { recordVersion: 1, ...Item } }));
  // A space that sends gates to its Microsoft Teams channel.
  const spaceOnTeams = async (teamsState) => {
    const spaceId = `space-${randomUUID()}`;
    await putSettings({
      pk: 'platform',
      sk: 'settings',
      channels: { teams: { state: teamsState } },
    });
    await putSettings({
      pk: `space#${spaceId}`,
      sk: 'settings',
      types: { 'gate.pending': { enabled: true, channels: ['teams'] } },
      'channel#teams': TEAMS_ID,
    });
    return spaceId;
  };
  const gateMessage = (spaceId) => {
    const sourceEventId = `gate:${randomUUID()}`;
    const [message] = buildNotificationMessages(
      {
        eventType: 'gate.pending',
        sourceEventId,
        projectId: spaceId,
        intentId: 'intent-1',
        audience: 'space',
      },
      { types },
    );
    return { message, sourceEventId };
  };
  const spaceRecordOf = (store, spaceId, sourceEventId) => {
    const recipientKey = spaceRecipientKey(spaceId);
    return store.getNotification({
      recipientKey,
      notificationId: deriveNotificationId({ recipientKey, sourceEventId }),
    });
  };

  it('writes the record of a space whose Microsoft Teams channel is set', async () => {
    const { ingest, store } = setup();
    const spaceId = await spaceOnTeams('configured');
    const { message, sourceEventId } = gateMessage(spaceId);

    const result = await ingest(message);

    expect(result).toEqual({ recipients: 1, written: 1, expired: 0 });
    expect(await spaceRecordOf(store, spaceId, sourceEventId)).toMatchObject({
      eventType: 'gate.pending',
      projectId: spaceId,
    });
  });

  it('writes nothing for that space while the Teams bot is not connected', async () => {
    const { ingest, store } = setup();
    const spaceId = await spaceOnTeams('not_configured');
    const { message, sourceEventId } = gateMessage(spaceId);

    const result = await ingest(message);

    expect(result).toEqual({ recipients: 1, written: 0, expired: 0 });
    expect(await spaceRecordOf(store, spaceId, sourceEventId)).toBeNull();
  });
});

describe('ingesting a display replacement', () => {
  it('takes the text out of the stored records, of a person who switched the type off since as well, and creates no record', async () => {
    const { ingest, settings, store } = setup();
    const [reader, off, without] = [person(), person(), person()];
    const published = request({ recipients: [reader, off] });
    const [message, replacement] = await messagesOf(
      published,
      replacementOf(published, { recipients: [reader, off, without] }),
    );
    await ingest(message);
    const { notificationId, recipientKey } = await recordOf(store, reader, published);
    await store.markNotificationRead({ recipientKey, notificationId });
    await settings.putUserSettings(off, { types: { 'test.once': { enabled: false } } });

    expect(await ingest(replacement)).toEqual({ recipients: 3, replaced: 2 });

    for (const userId of [reader, off]) {
      expect((await recordOf(store, userId, published)).display).toEqual({
        authorName: 'Ada Lovelace',
      });
    }
    expect(await recordOf(store, reader, published)).toMatchObject({
      readAt: T0,
      createdAt: T0,
      target: published.target,
    });
    expect(await recordOf(store, without, published)).toBeNull();
    // Handled again, it gives the same records.
    expect(await ingest(replacement)).toEqual({ recipients: 3, replaced: 2 });
  });

  it('changes a record of the latest occurrence while it shows the occurrence that is named, and not a later one', async () => {
    const { ingest, store } = setup();
    const [behind, ahead] = [person(), person()];
    const event = request({ eventType: 'test.latest' });
    const occurrence = (occurrenceId, occurredAt, excerpt, recipients) => ({
      ...event,
      occurredAt,
      occurrenceId,
      display: { authorName: 'Ada Lovelace', excerpt },
      recipients,
    });
    const [first, second, replacement] = await messagesOf(
      occurrence('reply-1', T0 - 2_000, 'First reply', [behind, ahead]),
      occurrence('reply-2', T0 - 1_000, 'Second reply', [ahead]),
      replacementOf(event, { occurrenceId: 'reply-1', recipients: [behind, ahead] }),
    );
    await ingest(first);
    await ingest(second);

    expect(await ingest(replacement)).toEqual({ recipients: 2, replaced: 1 });

    expect(await recordOf(store, behind, event)).toMatchObject({
      occurrenceId: 'reply-1',
      display: { authorName: 'Ada Lovelace' },
    });
    expect((await recordOf(store, behind, event)).display).not.toHaveProperty('excerpt');
    expect(await recordOf(store, ahead, event)).toMatchObject({
      occurrenceId: 'reply-2',
      display: { authorName: 'Ada Lovelace', excerpt: 'Second reply' },
    });
  });

  it('reads no setting, and fails when a record is not changed so that the message is handled again', async () => {
    const recipients = [person(), person()];
    const published = request({ recipients });
    const [message, replacement] = await messagesOf(
      published,
      replacementOf(published, { recipients }),
    );
    const requests = [];
    let failing = false;
    const { ingest, store } = setup({
      fails: (name, command) => {
        requests.push(`${name} ${command.input.TableName}`);
        return failing && name === 'UpdateCommand';
      },
    });
    await ingest(message);
    requests.length = 0;
    failing = true;

    const error = await rejectionOf(ingest(replacement));

    expect(error).toMatchObject({ code: NOTIFICATION_INGEST_FAILURE, failed: 2 });
    expect(error.cause).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'replaceDisplay',
    });
    expect(`${error.message} ${error.cause.message}`).not.toMatch(/Ada|Can you look/);
    expect(requests).toEqual(recipients.map(() => `UpdateCommand ${storeTableName}`));

    failing = false;
    expect(await ingest(replacement)).toEqual({ recipients: 2, replaced: 2 });
    for (const userId of recipients) {
      expect((await recordOf(store, userId, published)).display).toEqual({
        authorName: 'Ada Lovelace',
      });
    }
  });
});

describe('a message that cannot be ingested', () => {
  it.each([
    ['an event without a detail', undefined, 'message', 'invalid_type'],
    ['a list', [], 'message', 'invalid_type'],
    ['another version of the contract', { version: 2 }, 'version', 'unknown_version'],
    ['no recipients', { version: 1, eventType: 'test.once' }, 'recipients', 'invalid_type'],
    [
      'a type that is not registered',
      { version: 1, eventType: 'test.gone', sourceEventId: 'e', recipients: ['sub-a'] },
      'eventType',
      'unknown_type',
    ],
    [
      'a request that names no space',
      { version: 1, eventType: 'test.once', sourceEventId: 'e', recipients: ['sub-a'] },
      'projectId',
      'required',
    ],
    [
      'an action that is not known',
      {
        version: 1,
        action: 'delete',
        eventType: 'test.once',
        sourceEventId: 'e',
        recipients: ['sub-a'],
      },
      'action',
      'unknown_action',
    ],
  ])('refuses %s without a request to a table', async (_case, message, field, reason) => {
    let requests = 0;
    const { ingest } = setup({
      fails: () => {
        requests += 1;
        return false;
      },
    });

    expect(await rejectionOf(ingest(message))).toMatchObject({
      code: NOTIFICATION_STORE_VALIDATION_ERROR,
      field,
      reason,
    });
    expect(requests).toBe(0);
  });

  it('fails and writes nothing while the settings cannot be read', async () => {
    const before = (await allItems(storeTableName)).length;
    const { ingest } = setup({ fails: (name) => name === 'BatchGetCommand' });
    const [message] = await messagesOf(request({ recipients: [person()] }));

    expect(await rejectionOf(ingest(message))).toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'enabledRecipients',
    });
    expect(await allItems(storeTableName)).toHaveLength(before);
  });

  it('fails while the retention period cannot be read, and writes the records when the message is handled again', async () => {
    let unreadable = true;
    const { ingest, store } = setup({
      fails: (name, command) =>
        unreadable && name === 'GetCommand' && command.input.Key?.pk === 'platform',
    });
    const me = person();
    const published = request({ recipients: [me] });
    const [message] = await messagesOf(published);

    const error = await rejectionOf(ingest(message));

    expect(error).toMatchObject({ code: NOTIFICATION_INGEST_FAILURE, failed: 1 });
    expect(error.cause).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'readRetention',
    });
    expect(await recordOf(store, me, published)).toBeNull();

    unreadable = false;
    expect(await ingest(message)).toEqual({ recipients: 1, written: 1, expired: 0 });
    expect(await recordOf(store, me, published)).not.toBeNull();
  });

  it('fails when a record is not written, names no content, and completes the message when it is handled again', async () => {
    const recipients = Array.from({ length: 5 }, person);
    const published = request({ recipients });
    const [message] = await messagesOf(published);
    let writes = 0;
    let failing = true;
    const { ingest, store } = setup({
      fails: (name) => {
        if (name !== 'PutCommand') return false;
        writes += 1;
        return failing && writes === 3;
      },
    });

    const error = await rejectionOf(ingest(message));

    expect(error).toMatchObject({ code: NOTIFICATION_INGEST_FAILURE, failed: 1 });
    expect(error.cause).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'create',
    });
    expect(`${error.message} ${error.cause.message}`).not.toMatch(/Ada|Can you look/);
    const written = await Promise.all(
      recipients.map((userId) => recordOf(store, userId, published)),
    );
    expect(written.filter(Boolean)).toHaveLength(4);

    failing = false;
    expect(await ingest(message)).toEqual({ recipients: 5, written: 5, expired: 0 });
    for (const userId of recipients) {
      expect(await recordOf(store, userId, published)).not.toBeNull();
    }
  });
});
