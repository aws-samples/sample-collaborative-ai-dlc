// The notification service of a signed-in person (index.js) against
// DynamoDB Local: the store and its table are the real ones. Time is an
// injected clock; no test waits.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNotificationStore } from '../../shared/notification-store.js';
import {
  cleanup,
  countingClient,
  createNotificationTable,
  getRawItem,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';
import { createNotificationService, handler } from '../index.js';

const T0 = 1_800_000_000_123;
const BASE = '/users/me/notifications';
const AUTHOR = 'Ada Lovelace';
const EXCERPT = 'the text of the message that nobody may log';
const LINK = '/space/space-1/intent/intent-1?discussion=disc-1';
const ENTRY_FIELDS = [
  'createdAt',
  'eventType',
  'excerpt',
  'link',
  'notificationId',
  'projectId',
  'text',
];

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationTable();
});
afterAll(cleanup);
afterEach(() => {
  vi.unstubAllEnvs();
});

const person = () => `sub-${randomUUID()}`;

const setup = (now = T0, options = {}) => {
  const client = countingClient(options);
  const time = { now };
  const logger = { error: vi.fn() };
  const store = createNotificationStore({ ddb: client, tableName, clock: () => time.now });
  return { client, time, logger, store, service: createNotificationService({ store, logger }) };
};

// One unread mention of the person, created at `createdAt`.
const seed = async (userId, createdAt = T0) => {
  const { notification } = await setup(createdAt).store.createNotification({
    recipientKey: `user#${userId}`,
    sourceEventId: `discussion.mention:disc-1:${randomUUID()}`,
    eventType: 'discussion.mention',
    projectId: 'space-1',
    intentId: 'intent-1',
    target: { discussionId: 'disc-1', messageId: 'dm-1' },
    display: { authorName: AUTHOR, excerpt: EXCERPT },
  });
  return notification;
};

// The reply record of one thread of the person, showing the reply `messageId`.
const seedReply = async (userId, messageId, occurredAt) => {
  const { notification } = await setup(occurredAt).store.putLatestNotification({
    recipientKey: `user#${userId}`,
    sourceEventId: 'discussion.reply:disc-1',
    eventType: 'discussion.reply',
    projectId: 'space-1',
    intentId: 'intent-1',
    target: { discussionId: 'disc-1', messageId },
    display: { authorName: AUTHOR, excerpt: `text of ${messageId}` },
    occurredAt,
    occurrenceId: messageId,
  });
  return notification;
};

const respond = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });

const call = async (service, userId, httpMethod, path, extra = {}) => {
  const answer = await service(
    { httpMethod, path, queryStringParameters: null, body: null, ...extra },
    respond,
    userId,
  );
  return { status: answer.statusCode, body: JSON.parse(answer.body) };
};

// The entry of a seeded mention: what its notification type shows for it.
const entryOf = ({ notificationId, eventType, projectId, createdAt }) => ({
  notificationId,
  eventType,
  projectId,
  createdAt,
  text: `${AUTHOR} mentioned you`,
  excerpt: EXCERPT,
  link: LINK,
});

// The entry of a seeded reply record: the reply it shows.
const replyEntryOf = ({ notificationId, eventType, projectId, createdAt, occurrenceId }) => ({
  notificationId,
  eventType,
  projectId,
  occurrenceId,
  createdAt,
  text: `${AUTHOR} replied`,
  excerpt: `text of ${occurrenceId}`,
  link: LINK,
});

describe('notification service: list', () => {
  it('returns 20 entries by default, newest first, and the following page for the cursor', async () => {
    const me = person();
    const records = [];
    for (let index = 0; index < 23; index += 1) records.push(await seed(me, T0 + index));
    await seed(person());
    const newestFirst = records.toReversed().map(entryOf);
    const { service } = setup(T0 + 100);

    const first = await call(service, me, 'GET', BASE);

    expect(first.status).toBe(200);
    expect(first.body.notifications).toEqual(newestFirst.slice(0, 20));
    expect(first.body.cursor).toEqual(expect.any(String));

    const second = await call(service, me, 'GET', BASE, {
      queryStringParameters: { cursor: first.body.cursor },
    });

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ notifications: newestFirst.slice(20) });
  });

  it('pages 45 notifications as 20, 20 and 5, newest first, each once, and ends without a cursor', async () => {
    const me = person();
    const records = [];
    for (let index = 0; index < 45; index += 1) records.push(await seed(me, T0 + index));
    await seed(person(), T0 + 7);
    const { service } = setup(T0 + 100);

    const pages = [];
    let cursor;
    do {
      const page = await call(service, me, 'GET', BASE, {
        queryStringParameters: cursor ? { cursor } : null,
      });
      expect(page.status).toBe(200);
      pages.push(page.body);
      cursor = page.body.cursor;
    } while (cursor && pages.length < 5);

    expect(pages.map((page) => page.notifications.length)).toEqual([20, 20, 5]);
    expect(pages.map((page) => typeof page.cursor)).toEqual(['string', 'string', 'undefined']);
    expect(pages.flatMap((page) => page.notifications)).toEqual(records.toReversed().map(entryOf));
  });

  it('returns at most the page size that is given', async () => {
    const me = person();
    for (let index = 0; index < 3; index += 1) await seed(me, T0 + index);

    const { status, body } = await call(setup().service, me, 'GET', BASE, {
      queryStringParameters: { pageSize: '2' },
    });

    expect(status).toBe(200);
    expect(body.notifications).toHaveLength(2);
    expect(body.cursor).toEqual(expect.any(String));
  });

  it('returns the fields of an entry and no other stored field', async () => {
    const me = person();
    const record = await seed(me);
    await setup(T0 + 5).store.recordNotificationDelivery({
      ...record,
      channel: 'mail',
      outcome: { status: 'sent' },
    });
    const { service } = setup(T0 + 10);

    const unread = await call(service, me, 'GET', BASE);
    const marked = await call(service, me, 'POST', `${BASE}/${record.notificationId}/read`);
    const read = await call(service, me, 'GET', BASE);

    expect(Object.keys(unread.body.notifications[0]).toSorted()).toEqual(ENTRY_FIELDS);
    expect(Object.keys(marked.body).toSorted()).toEqual([...ENTRY_FIELDS, 'readAt'].toSorted());
    expect(read.body.notifications).toEqual([{ ...entryOf(record), readAt: T0 + 10 }]);
  });

  it('returns an entry without the text of its message once that message is redacted', async () => {
    const me = person();
    const mention = {
      recipientKey: `user#${me}`,
      sourceEventId: `discussion.mention:disc-1:${randomUUID()}`,
      eventType: 'discussion.mention',
      projectId: 'space-1',
      intentId: 'intent-1',
      target: { discussionId: 'disc-1', messageId: 'dm-1' },
      display: { authorName: AUTHOR, excerpt: EXCERPT },
    };
    const { store, service } = setup(T0 + 10);
    const { notification: record } = await setup().store.createNotification(mention);

    const written = await call(service, me, 'GET', BASE);
    // What the discussion service does to the records of a redacted message.
    await store.replaceNotificationDisplay({
      recipientKey: mention.recipientKey,
      sourceEventId: mention.sourceEventId,
      display: { authorName: AUTHOR },
    });
    const redacted = await call(service, me, 'GET', BASE);
    const marked = await call(service, me, 'POST', `${BASE}/${record.notificationId}/read`);

    const withoutText = entryOf(record);
    delete withoutText.excerpt;
    expect(written.body.notifications).toEqual([entryOf(record)]);
    expect(redacted.body.notifications).toEqual([withoutText]);
    expect(redacted.body.notifications[0]).not.toHaveProperty('excerpt');
    expect(marked.body).toEqual({ ...withoutText, readAt: T0 + 10 });
    expect(JSON.stringify([redacted.body, marked.body])).not.toContain(EXCERPT);
  });

  it('shows a record of a type that is not registered with its stored text and without a link', async () => {
    const me = person();
    const { store, service } = setup();
    await store.createNotification({
      recipientKey: `user#${me}`,
      sourceEventId: `future.event:${randomUUID()}`,
      eventType: 'future.event',
      projectId: 'space-1',
      intentId: 'intent-1',
      target: { discussionId: 'disc-1' },
      display: { authorName: AUTHOR, excerpt: EXCERPT },
    });

    const { body } = await call(service, me, 'GET', BASE);

    expect(body.notifications).toEqual([
      {
        notificationId: expect.any(String),
        eventType: 'future.event',
        projectId: 'space-1',
        createdAt: T0,
        text: 'You have a notification',
        excerpt: EXCERPT,
      },
    ]);
  });

  it('returns no entry of another person and none that has expired', async () => {
    const me = person();
    const other = person();
    await seed(other);
    await seed(me, T0);
    const { service } = setup(T0 + 31 * 86_400_000);

    expect((await call(service, me, 'GET', BASE)).body).toEqual({ notifications: [] });
    expect((await call(service, me, 'GET', `${BASE}/unread-count`)).body).toEqual({
      unreadCount: 0,
    });
  });
});

describe('notification service: unread count and read state', () => {
  it('counts the unread notifications of the caller only', async () => {
    const me = person();
    const other = person();
    await seed(me, T0);
    await seed(me, T0 + 1);
    await seed(other);

    const { status, body } = await call(setup().service, me, 'GET', `${BASE}/unread-count`);

    expect(status).toBe(200);
    expect(body).toEqual({ unreadCount: 2 });
  });

  it('marks one notification read, answers it, and keeps the first read time when repeated', async () => {
    const me = person();
    const record = await seed(me);
    const untouched = await seed(me, T0 + 1);
    const path = `${BASE}/${record.notificationId}/read`;

    const first = await call(setup(T0 + 50).service, me, 'POST', path);
    const again = await call(setup(T0 + 900).service, me, 'POST', path);

    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ...entryOf(record), readAt: T0 + 50 });
    expect(again).toEqual(first);
    expect(await getRawItem(tableName, untouched)).toMatchObject({ unreadCreatedAt: T0 + 1 });
    expect((await call(setup().service, me, 'GET', `${BASE}/unread-count`)).body).toEqual({
      unreadCount: 1,
    });
  });

  it('leaves a reply entry unread when a newer reply replaced the one the person saw', async () => {
    const me = person();
    await seedReply(me, 'dm-a', T0);
    const [shown] = (await call(setup(T0 + 1).service, me, 'GET', BASE)).body.notifications;
    const newer = await seedReply(me, 'dm-b', T0 + 10_000);
    const path = `${BASE}/${shown.notificationId}/read`;
    const seen = (occurrenceId) => ({ body: JSON.stringify({ occurrenceId }) });

    const late = await call(setup(T0 + 20_000).service, me, 'POST', path, seen(shown.occurrenceId));

    expect(shown).toMatchObject({ occurrenceId: 'dm-a', excerpt: 'text of dm-a' });
    expect(late).toEqual({ status: 200, body: replyEntryOf(newer) });
    expect((await call(setup().service, me, 'GET', `${BASE}/unread-count`)).body).toEqual({
      unreadCount: 1,
    });

    const current = await call(setup(T0 + 30_000).service, me, 'POST', path, seen('dm-b'));

    expect(current.body).toEqual({ ...late.body, readAt: T0 + 30_000 });
    expect((await call(setup().service, me, 'GET', `${BASE}/unread-count`)).body).toEqual({
      unreadCount: 0,
    });
  });

  it('marks what a reply entry shows when the request names no occurrence', async () => {
    const me = person();
    await seedReply(me, 'dm-a', T0);
    const newer = await seedReply(me, 'dm-b', T0 + 10_000);
    const path = `${BASE}/${newer.notificationId}/read`;

    const marked = await call(setup(T0 + 20_000).service, me, 'POST', path, { body: '{}' });

    expect(marked.body).toEqual({ ...replyEntryOf(newer), readAt: T0 + 20_000 });
  });

  it('answers 404 for the notification of another person, as for one that does not exist, and changes nothing', async () => {
    const me = person();
    const other = person();
    const foreign = await seed(other);
    const { service } = setup(T0 + 50);

    const denied = await call(service, me, 'POST', `${BASE}/${foreign.notificationId}/read`);
    const unknown = await call(service, me, 'POST', `${BASE}/never-issued/read`);

    expect(denied).toEqual({ status: 404, body: { error: 'Notification not found' } });
    expect(unknown).toEqual(denied);
    expect(await getRawItem(tableName, foreign)).toEqual({ ...foreign, unreadCreatedAt: T0 });
  });

  it('marks every unread notification of the caller, and of nobody else', async () => {
    const me = person();
    const other = person();
    const mine = [await seed(me, T0), await seed(me, T0 + 1), await seed(me, T0 + 2)];
    const foreign = await seed(other);
    const { service } = setup(T0 + 50);

    const first = await call(service, me, 'POST', `${BASE}/read-all`);
    const again = await call(service, me, 'POST', `${BASE}/read-all`);

    expect(first).toEqual({ status: 200, body: { marked: 3 } });
    expect(again).toEqual({ status: 200, body: { marked: 0 } });
    for (const record of mine) {
      expect(await getRawItem(tableName, record)).toEqual({ ...record, readAt: T0 + 50 });
    }
    expect(await getRawItem(tableName, foreign)).toEqual({ ...foreign, unreadCreatedAt: T0 });
  });

  it('marks 150 unread notifications in one call: the count goes from 150 to 0 and every entry is read', async () => {
    const me = person();
    const other = person();
    for (let index = 0; index < 150; index += 1) await seed(me, T0 + index);
    const foreign = await seed(other);
    const { service } = setup(T0 + 1000);
    const count = async (userId, from = service) =>
      (await call(from, userId, 'GET', `${BASE}/unread-count`)).body;
    const everyEntry = async () => {
      const entries = [];
      let cursor;
      do {
        const page = await call(service, me, 'GET', BASE, {
          queryStringParameters: { pageSize: '100', ...(cursor ? { cursor } : {}) },
        });
        entries.push(...page.body.notifications);
        cursor = page.body.cursor;
      } while (cursor && entries.length < 300);
      return entries;
    };

    expect(await count(me)).toEqual({ unreadCount: 150 });
    expect((await everyEntry()).filter((entry) => entry.readAt === undefined)).toHaveLength(150);

    const first = await call(service, me, 'POST', `${BASE}/read-all`);

    expect(first).toEqual({ status: 200, body: { marked: 150 } });
    expect(await count(me)).toEqual({ unreadCount: 0 });
    const read = await everyEntry();
    expect(read).toHaveLength(150);
    expect(read.every((entry) => entry.readAt === T0 + 1000)).toBe(true);

    // Repeating it is safe, and it reaches nobody else.
    expect(await call(service, me, 'POST', `${BASE}/read-all`)).toEqual({
      status: 200,
      body: { marked: 0 },
    });
    expect(await count(other)).toEqual({ unreadCount: 1 });
    expect(await getRawItem(tableName, foreign)).toEqual({ ...foreign, unreadCreatedAt: T0 });

    // One that is written after the call stays unread.
    const later = await seed(me, T0 + 2000);
    const afterwards = setup(T0 + 3000).service;
    expect(await count(me, afterwards)).toEqual({ unreadCount: 1 });
    expect((await call(afterwards, me, 'GET', BASE)).body.notifications[0]).toEqual(entryOf(later));
  });

  it('keeps the read state in the store: a new service instance lists and counts what an earlier one left', async () => {
    const me = person();
    const written = await seed(me);

    const afterSignIn = setup(T0 + 10).service;
    expect((await call(afterSignIn, me, 'GET', `${BASE}/unread-count`)).body).toEqual({
      unreadCount: 1,
    });
    expect((await call(afterSignIn, me, 'GET', BASE)).body).toEqual({
      notifications: [entryOf(written)],
    });
    const marked = await call(afterSignIn, me, 'POST', `${BASE}/${written.notificationId}/read`);
    expect(marked.status).toBe(200);

    const afterReload = setup(T0 + 5000).service;
    expect((await call(afterReload, me, 'GET', BASE)).body).toEqual({
      notifications: [{ ...entryOf(written), readAt: T0 + 10 }],
    });
    expect((await call(afterReload, me, 'GET', `${BASE}/unread-count`)).body).toEqual({
      unreadCount: 0,
    });
  });

  it('takes the person from the identity only: a field that names another person is ignored', async () => {
    const me = person();
    const other = person();
    const mine = await seed(me);
    const foreign = await seed(other);
    const naming = {
      queryStringParameters: { userId: other, recipientKey: `user#${other}` },
      pathParameters: { userId: other },
      body: JSON.stringify({ userId: other, recipientKey: `user#${other}` }),
    };
    const { service } = setup(T0 + 50);

    const listed = await call(service, me, 'GET', BASE, naming);
    const counted = await call(service, me, 'GET', `${BASE}/unread-count`, naming);
    const marked = await call(service, me, 'POST', `${BASE}/read-all`, naming);

    expect(listed.body.notifications).toEqual([entryOf(mine)]);
    expect(counted.body).toEqual({ unreadCount: 1 });
    expect(marked.body).toEqual({ marked: 1 });
    expect(await getRawItem(tableName, foreign)).toEqual({ ...foreign, unreadCreatedAt: T0 });
  });
});

describe('notification service: refused requests', () => {
  it.each([
    ['a page size of 0', { pageSize: '0' }, 'pageSize', 'out_of_range'],
    ['a page size of 101', { pageSize: '101' }, 'pageSize', 'out_of_range'],
    ['a negative page size', { pageSize: '-1' }, 'pageSize', 'out_of_range'],
    ['a page size with a fraction', { pageSize: '1.5' }, 'pageSize', 'not_integer'],
    ['a page size that is no number', { pageSize: 'abc' }, 'pageSize', 'not_integer'],
    ['an empty page size', { pageSize: '' }, 'pageSize', 'not_integer'],
    ['a cursor that cannot be read', { cursor: 'not a cursor' }, 'cursor', 'invalid'],
    ['an empty cursor', { cursor: '' }, 'cursor', 'invalid'],
  ])(
    'answers 400 with a structured error for %s and sends no request',
    async (_, queryStringParameters, field, reason) => {
      const me = person();
      await seed(me);
      const { service, client, logger } = setup();

      const answer = await call(service, me, 'GET', BASE, { queryStringParameters });

      expect(answer).toEqual({
        status: 400,
        body: { error: 'Invalid notification request', field, reason },
      });
      expect(client.requests).toEqual([]);
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it.each(['not an id', 'a.b', 'x'.repeat(129), '%2e%2e'])(
    'answers 400 for the malformed notification ID %s and changes nothing',
    async (notificationId) => {
      const me = person();
      const record = await seed(me);
      const { service, client } = setup(T0 + 50);

      const answer = await call(service, me, 'POST', `${BASE}/${notificationId}/read`);

      expect(answer).toEqual({
        status: 400,
        body: { error: 'Invalid notification request', field: 'notificationId', reason: 'invalid' },
      });
      expect(client.requests).toEqual([]);
      expect(await getRawItem(tableName, record)).toEqual({ ...record, unreadCreatedAt: T0 });
    },
  );

  it.each([
    ['a body that is no JSON', '{', 'body', 'invalid_json'],
    ['a body that is no object', '["dm-a"]', 'body', 'invalid_type'],
    ['an occurrence that is no text', '{"occurrenceId":7}', 'occurrenceId', 'invalid_type'],
    ['an empty occurrence', '{"occurrenceId":""}', 'occurrenceId', 'required'],
  ])('answers 400 for a mark-read with %s and changes nothing', async (_, body, field, reason) => {
    const me = person();
    const record = await seed(me);
    const { service, client } = setup(T0 + 50);

    const answer = await call(service, me, 'POST', `${BASE}/${record.notificationId}/read`, {
      body,
    });

    expect(answer).toEqual({
      status: 400,
      body: { error: 'Invalid notification request', field, reason },
    });
    expect(client.requests).toEqual([]);
    expect(await getRawItem(tableName, record)).toEqual({ ...record, unreadCreatedAt: T0 });
  });

  it.each([
    ['DELETE', BASE],
    ['POST', BASE],
    ['POST', `${BASE}/unread-count`],
    ['GET', `${BASE}/read-all`],
    ['GET', `${BASE}/some-id/read`],
    ['PUT', `${BASE}/some-id/read`],
  ])('answers 405 for %s %s and sends no request', async (httpMethod, path) => {
    const { service, client } = setup();

    const answer = await call(service, person(), httpMethod, path);

    expect(answer).toEqual({ status: 405, body: { error: 'Method not allowed' } });
    expect(client.requests).toEqual([]);
  });

  it.each([`${BASE}/some-id`, `${BASE}/some-id/unread`, `${BASE}/a/b/read`, '/users'])(
    'answers 404 for the path %s, which is no route of the service',
    async (path) => {
      const { service, client } = setup();

      expect(await call(service, person(), 'GET', path)).toEqual({
        status: 404,
        body: { error: 'Not found' },
      });
      expect(client.requests).toEqual([]);
    },
  );
});

describe('notification service: failures and logs', () => {
  it.each([
    ['GET', BASE, 'QueryCommand', 'list'],
    ['GET', `${BASE}/unread-count`, 'QueryCommand', 'countUnread'],
    ['POST', `${BASE}/read-all`, 'QueryCommand', 'markAllRead'],
    ['POST', `${BASE}/ID/read`, 'UpdateCommand', 'markRead'],
  ])(
    'answers 500 without a detail when %s %s cannot reach the store, and logs no text, excerpt, name or person',
    async (httpMethod, path, failing, operation) => {
      const me = person();
      const record = await seed(me);
      const { service, logger } = setup(T0 + 50, { failing: [failing] });

      const answer = await call(service, me, httpMethod, path.replace('ID', record.notificationId));

      expect(answer).toEqual({ status: 500, body: { error: 'Internal server error' } });
      expect(logger.error).toHaveBeenCalledExactlyOnceWith('Notification request failed', {
        operation,
        code: 'NOTIFICATION_STORE_STORAGE_FAILURE',
        cause: 'Error',
      });
      const logged = JSON.stringify(logger.error.mock.calls);
      for (const secret of [AUTHOR, EXCERPT, me, record.notificationId]) {
        expect(logged).not.toContain(secret);
      }
    },
  );

  it('writes no log line for a request that succeeds or is refused', async () => {
    const me = person();
    const record = await seed(me);
    const { service, logger } = setup(T0 + 50);

    await call(service, me, 'GET', BASE);
    await call(service, me, 'GET', `${BASE}/unread-count`);
    await call(service, me, 'POST', `${BASE}/${record.notificationId}/read`);
    await call(service, me, 'POST', `${BASE}/never-issued/read`);
    await call(service, me, 'POST', `${BASE}/read-all`);

    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('notification handler', () => {
  const event = (httpMethod, path, sub) => ({
    httpMethod,
    path,
    headers: { origin: 'https://app.example.com' },
    pathParameters: null,
    queryStringParameters: null,
    requestContext: { authorizer: sub ? { claims: { sub } } : {} },
    body: null,
  });

  it.each([
    ['GET', BASE],
    ['GET', `${BASE}/unread-count`],
    ['POST', `${BASE}/some-id/read`],
    ['POST', `${BASE}/read-all`],
  ])('refuses %s %s without an authenticated identity with 401', async (httpMethod, path) => {
    vi.stubEnv('NOTIFICATION_STORE_TABLE', tableName);

    const answer = await handler(event(httpMethod, path, undefined));

    expect(answer.statusCode).toBe(401);
    expect(JSON.parse(answer.body)).toEqual({ error: 'Unauthorized' });
  });

  it('answers 500 when the table of the store is not configured', async () => {
    vi.stubEnv('NOTIFICATION_STORE_TABLE', '');

    const answer = await handler(event('GET', `${BASE}/unread-count`, person()));

    expect(answer.statusCode).toBe(500);
    expect(JSON.parse(answer.body)).toEqual({ error: 'Notification store not configured' });
  });

  it('serves the caller from the configured table, and allows GET and POST only', async () => {
    const me = person();
    const other = person();
    const mine = await seed(me);
    const foreign = await seed(other);
    vi.stubEnv('CORS_ALLOWED_ORIGINS', 'https://app.example.com');
    vi.stubEnv('NOTIFICATION_STORE_TABLE', tableName);
    vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);

    const counted = await handler(event('GET', `${BASE}/unread-count`, me));
    const listed = await handler(event('GET', BASE, me));
    const denied = await handler(event('POST', `${BASE}/${foreign.notificationId}/read`, me));
    const marked = await handler(event('POST', `${BASE}/${mine.notificationId}/read`, me));

    expect(counted.statusCode).toBe(200);
    expect(counted.headers['Access-Control-Allow-Methods']).toBe('GET,POST,OPTIONS');
    expect(counted.headers['Access-Control-Allow-Origin']).toBe('https://app.example.com');
    expect(JSON.parse(counted.body)).toEqual({ unreadCount: 1 });
    expect(JSON.parse(listed.body)).toEqual({ notifications: [entryOf(mine)] });
    expect(denied.statusCode).toBe(404);
    expect(marked.statusCode).toBe(200);
    expect(JSON.parse(marked.body)).toMatchObject({ notificationId: mine.notificationId });
    expect(JSON.parse(marked.body).readAt).toEqual(expect.any(Number));
    expect(await getRawItem(tableName, foreign)).toEqual({ ...foreign, unreadCreatedAt: T0 });
  });
});
