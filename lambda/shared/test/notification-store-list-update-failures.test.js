// The listing and the two updates of the notification store on an in-memory
// stand-in for the table: the selection and the pages of a listing, every
// refused input, the requests each call sends, and what a failing request
// leaves behind. Needs no DynamoDB Local; the real conditional writes and the
// real query are in notification-store-list.test.js and
// notification-store-updates.test.js. Time is an injected clock; no test waits.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
  deriveNotificationId,
  notificationLookupKey,
} from '../notification-store-record.js';
import { createNotificationStore } from '../notification-store.js';
import { createNotificationStubDdb } from './helpers/notification-stub-ddb.js';

const TABLE = 'notifications-test';
const DAY = 86_400_000;
const T0 = 1_800_000_000_123;
const RECIPIENT = 'user#7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OTHER = 'team#platform';
const UNUSABLE_RECIPIENT_KEYS = [
  ['no recipient key', undefined],
  ['a recipient key that is not text', 42],
  ['an empty recipient key', ''],
  ['a recipient key in the reserved key space', 'notification-store#retention-setting'],
  ['a recipient key that is too long', `user#${'u'.repeat(508)}`],
];

const setup = (options = {}, stubOptions = {}) => {
  const ddb = createNotificationStubDdb(stubOptions);
  const time = { now: T0, reads: 0 };
  const clock = () => {
    time.reads += 1;
    return time.now;
  };
  return {
    ddb,
    time,
    store: createNotificationStore({ ddb, tableName: TABLE, clock, ...options }),
  };
};

// A retention reader whose period a test can change between calls.
const changingRetention = (days = 30) => {
  const period = { days };
  return { period, retention: { readRetentionDays: vi.fn(async () => period.days) } };
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

const nameOf = (command) => command.constructor.name;
const names = (ddb) => ddb.sends.map(nameOf);
const forget = ({ ddb, time }) => {
  ddb.sends.length = 0;
  time.reads = 0;
};
const isRead = (command) => nameOf(command) === 'GetCommand';
const isRetentionRead = (command) =>
  isRead(command) && command.input.Key.userId === 'notification-store#retention-setting';
const isLookupRead = (command) =>
  isRead(command) && command.input.Key.userId.startsWith('notification-store#lookup#');
const isRecordRead = (command) =>
  isRead(command) && !command.input.Key.userId.startsWith('notification-store#');
const isQuery = (command) => nameOf(command) === 'QueryCommand';
const isUpdate = (command) => nameOf(command) === 'UpdateCommand';
const nth = (matches, position) => {
  let seen = 0;
  return (command) => {
    if (!matches(command)) return false;
    seen += 1;
    return seen === position;
  };
};

const expectValidationError = (error, field, reason) => {
  expect(error).toBeInstanceOf(NotificationStoreError);
  expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
  expect(error.message).toBe(`Notification store validation failed: ${field} ${reason}`);
};

const expectStorageFailure = (error, operation, cause) => {
  expect(error).toBeInstanceOf(NotificationStoreError);
  expect(error).toMatchObject({ code: NOTIFICATION_STORE_STORAGE_FAILURE, operation });
  expect(error.message).toBe(`Notification store storage failure during ${operation}`);
  if (cause) expect(error.cause).toBe(cause);
};

// Creates `count` notifications for one recipient, one millisecond apart from
// `start`, and returns their records oldest first.
const seed = async (context, recipientKey, count, { start = T0, prefix = 'evt' } = {}) => {
  const records = [];
  for (let index = 0; index < count; index += 1) {
    context.time.now = start + index;
    const { notification } = await context.store.createNotification({
      recipientKey,
      sourceEventId: `${prefix}-${index}`,
      eventType: 'intent.completed',
      display: { title: `Title ${prefix} ${index}`, excerpt: `Excerpt ${prefix} ${index}` },
    });
    records.push(notification);
  }
  forget(context);
  return records;
};

const newestFirst = (records) => records.toReversed();
const idsOf = (records) => records.map((record) => record.notificationId);

const rawItemOf = (ddb, { recipientKey, notificationId }) =>
  ddb.all().find((item) => item.userId === recipientKey && item.notificationId === notificationId);
const lookupEntryOf = (ddb, record) => ddb.get(notificationLookupKey(record));

// A second store on the same items whose first Update is preceded by
// `interfere`: what another caller does between the read and the write.
const racingStore = (context, interfere) => {
  let done = false;
  const send = async (command) => {
    if (!done && isUpdate(command)) {
      done = true;
      interfere();
    }
    return context.ddb.send(command);
  };
  return createNotificationStore({
    ddb: { send },
    tableName: TABLE,
    clock: () => context.time.now,
  });
};

const UNUSABLE_TARGETS = [
  ...UNUSABLE_RECIPIENT_KEYS.map(([label, recipientKey]) => [
    label,
    { recipientKey, notificationId: 'abc' },
  ]),
  ['no notification ID', { recipientKey: RECIPIENT }],
  ['a notification ID that is not text', { recipientKey: RECIPIENT, notificationId: 7 }],
  ['an empty notification ID', { recipientKey: RECIPIENT, notificationId: '' }],
  [
    'a notification ID with a character no ID has',
    { recipientKey: RECIPIENT, notificationId: 'abc#def' },
  ],
  [
    'a notification ID that is too long',
    { recipientKey: RECIPIENT, notificationId: 'a'.repeat(129) },
  ],
];

// Every page of a listing, from the newest record until a page has no cursor.
const walk = async (store, recipientKey, pageSize) => {
  const pages = [];
  let cursor;
  do {
    const page = await store.listNotifications({ recipientKey, pageSize, cursor });
    pages.push(page);
    cursor = page.cursor;
  } while (cursor !== undefined && pages.length < 1000);
  return pages;
};

// A cursor put together outside the store.
const builtCursor = (recipientKey, position) => {
  const bytes = Buffer.alloc(41);
  bytes.writeUInt8(1, 0);
  bytes.writeBigUInt64BE(BigInt(position), 1);
  createHash('sha256').update(recipientKey, 'utf8').digest().copy(bytes, 9);
  return bytes.toString('base64url');
};

describe('notification listing: selection and order', () => {
  it('returns the records of the recipient of the call only, newest first, as get returns them', async () => {
    const context = setup();
    const mine = await seed(context, RECIPIENT, 3, { prefix: 'mine' });
    const theirs = await seed(context, OTHER, 3, { start: T0 + 1, prefix: 'theirs' });
    context.time.now = T0 + 1000;

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 10 });
    const otherPage = await context.store.listNotifications({ recipientKey: OTHER, pageSize: 10 });

    expect(page).toEqual({ notifications: newestFirst(mine) });
    expect(otherPage).toEqual({ notifications: newestFirst(theirs) });
    expect(page).not.toHaveProperty('cursor');
    for (const record of page.notifications) {
      expect(record).not.toHaveProperty('userId');
      expect(record).not.toHaveProperty('timestamp');
      expect(record.recipientKey).toBe(RECIPIENT);
      expect(await context.store.getNotification(record)).toEqual(record);
    }
    expect(page.notifications[0].display).toEqual({
      title: 'Title mine 2',
      excerpt: 'Excerpt mine 2',
    });
  });

  it('gives two records with the identical creation time the same order every time', async () => {
    const context = setup();
    const created = [];
    for (const sourceEventId of ['evt-same-a', 'evt-same-b']) {
      const { notification } = await context.store.createNotification({
        recipientKey: RECIPIENT,
        sourceEventId,
        eventType: 'intent.completed',
      });
      created.push(notification);
    }
    expect(created[0].createdAt).toBe(created[1].createdAt);

    const first = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });
    const second = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });
    const paged = await walk(context.store, RECIPIENT, 1);

    expect(idsOf(first.notifications).toSorted()).toEqual(idsOf(created).toSorted());
    expect(second).toEqual(first);
    expect(paged.flatMap((page) => idsOf(page.notifications))).toEqual(idsOf(first.notifications));
  });

  it('returns an empty page without a cursor for a recipient with no record', async () => {
    const context = setup();
    await seed(context, OTHER, 2);

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 10 });

    expect(page).toEqual({ notifications: [] });
    expect(page).not.toHaveProperty('cursor');
  });

  it('shows a record created before the call and writes nothing', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const before = context.ddb.all();

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 1 });

    expect(page).toEqual({ notifications: [record] });
    expect(context.ddb.all()).toEqual(before);
    expect(new Set(names(context.ddb))).toEqual(new Set(['GetCommand', 'QueryCommand']));
  });
});

describe('notification listing: pages', () => {
  it('walks seven records in pages of three: 3, 3 and 1, each record exactly once', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 7);

    const pages = await walk(context.store, RECIPIENT, 3);

    expect(pages.map((page) => page.notifications.length)).toEqual([3, 3, 1]);
    expect(pages.map((page) => typeof page.cursor)).toEqual(['string', 'string', 'undefined']);
    expect(pages[2]).not.toHaveProperty('cursor');
    expect(pages.flatMap((page) => page.notifications)).toEqual(newestFirst(records));
    expect(pages[0].cursor).not.toBe(pages[1].cursor);
  });

  it('walks with a page size of one', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 3);

    const pages = await walk(context.store, RECIPIENT, 1);

    expect(pages.map((page) => page.notifications.length)).toEqual([1, 1, 1]);
    expect(pages.flatMap((page) => page.notifications)).toEqual(newestFirst(records));
    expect(pages.at(-1)).not.toHaveProperty('cursor');
  });

  it('returns no cursor when the page holds exactly the last records', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 3);

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 3 });

    expect(page).toEqual({ notifications: newestFirst(records) });
    expect(page).not.toHaveProperty('cursor');
  });

  it('returns a full page of 100 with a cursor, and the rest on the next page', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 130);

    const pages = await walk(context.store, RECIPIENT, 100);

    expect(pages.map((page) => page.notifications.length)).toEqual([100, 30]);
    expect(pages.flatMap((page) => idsOf(page.notifications))).toEqual(idsOf(newestFirst(records)));
  });

  it('gives the same page again for the same cursor', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 5);
    const first = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 });

    const once = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 2,
      cursor: first.cursor,
    });
    const again = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 2,
      cursor: first.cursor,
    });

    expect(again).toEqual(once);
    expect(once.notifications).toHaveLength(2);
  });

  it('treats a cursor of null as no cursor', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 2);

    const page = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 1,
      cursor: null,
    });

    expect(page.notifications).toEqual([records[1]]);
  });

  it('never returns a record twice when a record is created during the walk', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 4);
    const first = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 });
    await seed(context, RECIPIENT, 1, { start: T0 + 500, prefix: 'late' });

    const second = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 2,
      cursor: first.cursor,
    });

    expect([...first.notifications, ...second.notifications]).toEqual(newestFirst(records));
    expect(second).not.toHaveProperty('cursor');
  });

  it('starts strictly below the position of a cursor whose record is gone, and can be empty', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 3);
    const first = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 });
    // The record at the position of the cursor and the one after it are removed.
    context.ddb.remove(rawItemOf(context.ddb, records[1]));
    context.ddb.remove(rawItemOf(context.ddb, records[0]));

    const second = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 2,
      cursor: first.cursor,
    });

    expect(second).toEqual({ notifications: [] });
    expect(second).not.toHaveProperty('cursor');
  });

  it('accepts a cursor built outside the store for the same recipient and lists from its position', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 3);
    await seed(context, OTHER, 3, { prefix: 'theirs' });
    const position = rawItemOf(context.ddb, records[2]).timestamp;

    const page = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 10,
      cursor: builtCursor(RECIPIENT, position),
    });
    const fromTheTop = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 10,
      cursor: builtCursor(RECIPIENT, Number.MAX_SAFE_INTEGER),
    });

    expect(page).toEqual({ notifications: [records[1], records[0]] });
    expect(fromTheTop).toEqual({ notifications: newestFirst(records) });
  });

  it('issues a cursor that holds the position of the last record on the page', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 3);

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 });

    const position = rawItemOf(context.ddb, records[1]).timestamp;
    expect(page.cursor).toBe(builtCursor(RECIPIENT, position));
    expect(page.cursor).toMatch(/^[A-Za-z0-9_-]{55}$/);
  });
});

describe('notification listing: items that are passed over', () => {
  it('passes over five expired newest records and returns the two unexpired ones behind them', async () => {
    const { period, retention } = changingRetention(30);
    const context = setup({ retention });
    const older = await seed(context, RECIPIENT, 2, { prefix: 'older' });
    // Created under a period of 7 days: their stored expiry comes first.
    period.days = 7;
    const newer = await seed(context, RECIPIENT, 5, { start: T0 + DAY, prefix: 'newer' });
    period.days = 30;
    context.time.now = T0 + 9 * DAY;
    const before = context.ddb.all();

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 });

    expect(page).toEqual({ notifications: newestFirst(older) });
    expect(page).not.toHaveProperty('cursor');
    // Each storage read asks for what is still needed, plus one.
    expect(context.ddb.sent('QueryCommand').map((command) => command.input.Limit)).toEqual([
      3, 3, 2,
    ]);
    expect(context.ddb.all()).toEqual(before);
    for (const record of newer) {
      expect(await context.store.getNotification(record)).toBeNull();
    }

    const pages = await walk(context.store, RECIPIENT, 1);
    expect(pages.map((each) => each.notifications)).toEqual([[older[1]], [older[0]]]);
  });

  it('passes over an item that is not a supported record between two valid records', async () => {
    const context = setup();
    const [oldest, middle, newest] = await seed(context, RECIPIENT, 3);
    const raw = rawItemOf(context.ddb, middle);
    const unsupported = { ...raw, recordVersion: 2 };
    context.ddb.put(unsupported);

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 10 });
    const pages = await walk(context.store, RECIPIENT, 1);

    expect(page).toEqual({ notifications: [newest, oldest] });
    expect(pages.map((each) => each.notifications)).toEqual([[newest], [oldest]]);
    expect(context.ddb.get(raw)).toEqual(unsupported);
  });

  it.each([
    ['an item with nothing but its key', (key) => ({ ...key })],
    ['an item of another recipient key', (key, raw) => ({ ...raw, recipientKey: OTHER })],
    ['an item without a delivery map', (key, raw) => ({ ...raw, delivery: undefined })],
    [
      'an item whose key does not match its creation time',
      (key, raw) => ({ ...raw, createdAt: 5 }),
    ],
  ])('passes over %s', async (_label, damage) => {
    const context = setup();
    const [oldest, middle, newest] = await seed(context, RECIPIENT, 3);
    const raw = rawItemOf(context.ddb, middle);
    context.ddb.put(damage({ userId: raw.userId, timestamp: raw.timestamp }, raw));

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 10 });

    expect(page).toEqual({ notifications: [newest, oldest] });
  });

  it('includes a record one millisecond before its expiry and omits it at its expiry', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const before = context.ddb.all();

    context.time.now = record.expiresAt - 1;
    const lastMoment = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 5,
    });
    context.time.now = record.expiresAt;
    const expired = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });

    expect(record.expiresAt).toBe(T0 + 30 * DAY);
    expect(lastMoment).toEqual({ notifications: [record] });
    expect(expired).toEqual({ notifications: [] });
    expect(context.ddb.all()).toEqual(before);
  });

  it('hides records from the next call when the retention period is shortened, and shows them again when it is lengthened', async () => {
    const { period, retention } = changingRetention(30);
    const context = setup({ retention });
    const [tenDaysOld] = await seed(context, RECIPIENT, 1, { prefix: 'ten' });
    const [fiveDaysOld] = await seed(context, RECIPIENT, 1, {
      start: T0 + 5 * DAY,
      prefix: 'five',
    });
    context.time.now = T0 + 10 * DAY;
    const before = context.ddb.all();
    retention.readRetentionDays.mockClear();
    const list = () => context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });

    expect(await list()).toEqual({ notifications: [fiveDaysOld, tenDaysOld] });
    period.days = 7;
    expect(await list()).toEqual({ notifications: [fiveDaysOld] });
    period.days = 30;
    expect(await list()).toEqual({ notifications: [fiveDaysOld, tenDaysOld] });

    expect(retention.readRetentionDays).toHaveBeenCalledTimes(3);
    expect(context.ddb.all()).toEqual(before);
  });

  it('stops reading at the first record that the current retention period makes expired', async () => {
    const { period, retention } = changingRetention(90);
    const context = setup({ retention });
    await seed(context, RECIPIENT, 40, { prefix: 'hidden' });
    period.days = 30;
    const fresh = await seed(context, RECIPIENT, 2, { start: T0 + 40 * DAY, prefix: 'fresh' });
    context.time.now = T0 + 40 * DAY + 10;

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });

    expect(page).toEqual({ notifications: newestFirst(fresh) });
    expect(page).not.toHaveProperty('cursor');
    // One storage read: the 40 hidden records behind the horizon are not read,
    // although storage reported that more items follow.
    const queries = context.ddb.sent('QueryCommand');
    expect(queries).toHaveLength(1);
    expect(queries[0].input.Limit).toBe(6);
  });

  it('does not stop at an unsupported item that looks older than the retention horizon', async () => {
    const context = setup();
    const [oldest, middle, newest] = await seed(context, RECIPIENT, 3);
    const raw = rawItemOf(context.ddb, middle);
    context.ddb.put({ ...raw, recordVersion: 2, createdAt: 0 });

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 10 });

    expect(page).toEqual({ notifications: [newest, oldest] });
  });

  it('reads on when storage ends a response before the requested number of items', async () => {
    const context = setup({}, { queryPageSize: 2 });
    const records = await seed(context, RECIPIENT, 7);

    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });

    expect(page.notifications).toEqual(newestFirst(records).slice(0, 5));
    expect(typeof page.cursor).toBe('string');
    expect(context.ddb.sent('QueryCommand').map((command) => command.input.Limit)).toEqual([
      6, 4, 2,
    ]);
    const rest = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 5,
      cursor: page.cursor,
    });
    expect(rest).toEqual({ notifications: newestFirst(records).slice(5) });
  });
});

describe('notification listing: refused input', () => {
  const zeroRequests = async (query) => {
    const { retention } = changingRetention(30);
    const context = setup({ retention });
    await seed(context, RECIPIENT, 3);
    retention.readRetentionDays.mockClear();

    const error = await rejectionOf(context.store.listNotifications(query));

    expect(context.ddb.sends).toEqual([]);
    expect(context.time.reads).toBe(0);
    expect(retention.readRetentionDays).not.toHaveBeenCalled();
    return error;
  };

  it.each([
    ['0', 0, 'out_of_range'],
    ['a negative number', -3, 'out_of_range'],
    ['2.5', 2.5, 'not_integer'],
    ['101', 101, 'out_of_range'],
    ['no page size', undefined, 'required'],
    ['text', '10', 'invalid_type'],
    ['not-a-number', Number.NaN, 'not_integer'],
  ])('refuses a page size of %s before any storage request', async (_label, pageSize, reason) => {
    const error = await zeroRequests({ recipientKey: RECIPIENT, pageSize });

    expectValidationError(error, 'pageSize', reason);
  });

  it('refuses a call without a query', async () => {
    expectValidationError(await zeroRequests(undefined), 'pageSize', 'required');
  });

  it.each([
    ['a cursor the store did not issue', 'bm90LWEtY3Vyc29y', 'not_issued'],
    ['an empty cursor', '', 'not_issued'],
    ['a cursor of more than 256 characters', 'A'.repeat(257), 'not_issued'],
    ['a cursor that is not text', 42, 'invalid_type'],
    ['a cursor built for another recipient', builtCursor(OTHER, T0 * 1000), 'not_issued'],
  ])('refuses %s before any storage request', async (_label, cursor, reason) => {
    const error = await zeroRequests({ recipientKey: RECIPIENT, pageSize: 2, cursor });

    expectValidationError(error, 'cursor', reason);
  });

  it('refuses the cursor of one recipient in a listing for another, and returns no record of either', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 3, { prefix: 'mine' });
    await seed(context, OTHER, 3, { prefix: 'theirs' });
    const { cursor } = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 1,
    });
    forget(context);

    const error = await rejectionOf(
      context.store.listNotifications({ recipientKey: OTHER, pageSize: 1, cursor }),
    );

    expectValidationError(error, 'cursor', 'not_issued');
    expect(context.ddb.sends).toEqual([]);
    expect(context.time.reads).toBe(0);
    // The same cursor is still good for the recipient it was issued for.
    const next = await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 1,
      cursor,
    });
    expect(next.notifications).toHaveLength(1);
  });

  it('checks the page size before the cursor', async () => {
    const error = await zeroRequests({ recipientKey: RECIPIENT, pageSize: 0, cursor: 42 });

    expectValidationError(error, 'pageSize', 'out_of_range');
  });

  it.each(UNUSABLE_RECIPIENT_KEYS)(
    'returns an empty page for %s without any storage request',
    async (_label, recipientKey) => {
      const { retention } = changingRetention(30);
      const context = setup({ retention });

      const page = await context.store.listNotifications({ recipientKey, pageSize: 10 });

      expect(page).toEqual({ notifications: [] });
      expect(page).not.toHaveProperty('cursor');
      expect(context.ddb.sends).toEqual([]);
      expect(context.time.reads).toBe(0);
      expect(retention.readRetentionDays).not.toHaveBeenCalled();
    },
  );

  it.each(UNUSABLE_RECIPIENT_KEYS)(
    'checks the page size and the cursor also for %s',
    async (_label, recipientKey) => {
      expectValidationError(
        await zeroRequests({ recipientKey, pageSize: 101 }),
        'pageSize',
        'out_of_range',
      );
      expectValidationError(
        await zeroRequests({ recipientKey, pageSize: 5, cursor: builtCursor(RECIPIENT, 7) }),
        'cursor',
        'not_issued',
      );
    },
  );
});

describe('notification listing: requests', () => {
  it('reads the retention period once, then the clock once, then queries the partition of the recipient only', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 4);
    await seed(context, OTHER, 4, { prefix: 'theirs' });

    await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 3 });

    expect(names(context.ddb)).toEqual(['GetCommand', 'QueryCommand']);
    expect(isRetentionRead(context.ddb.sends[0])).toBe(true);
    expect(context.time.reads).toBe(1);
    const { input } = context.ddb.sends[1];
    expect(input).toMatchObject({
      TableName: TABLE,
      ScanIndexForward: false,
      ConsistentRead: true,
      Limit: 4,
    });
    expect(Object.values(input.ExpressionAttributeValues)).toEqual([RECIPIENT]);
    expect(Object.values(input.ExpressionAttributeNames)).toEqual(['userId']);
    expect(input.FilterExpression).toBeUndefined();
    expect(input.IndexName).toBeUndefined();
    expect(input.ExclusiveStartKey).toBeUndefined();
  });

  it('bounds the query by the position of the cursor', async () => {
    const context = setup();
    const records = await seed(context, RECIPIENT, 4);
    const first = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 });
    forget(context);

    await context.store.listNotifications({
      recipientKey: RECIPIENT,
      pageSize: 2,
      cursor: first.cursor,
    });

    const [query] = context.ddb.sent('QueryCommand');
    expect(Object.values(query.input.ExpressionAttributeValues).toSorted()).toEqual(
      [RECIPIENT, rawItemOf(context.ddb, records[2]).timestamp].toSorted(),
    );
    expect(Object.values(query.input.ExpressionAttributeNames).toSorted()).toEqual([
      'timestamp',
      'userId',
    ]);
    expect(query.input.KeyConditionExpression).toContain('<');
  });

  it.each([
    [1, 2],
    [50, 51],
    [100, 101],
  ])('asks storage for at most %s records plus one', async (pageSize, limit) => {
    const context = setup();
    await seed(context, RECIPIENT, 3);

    await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize });

    for (const query of context.ddb.sent('QueryCommand')) {
      expect(query.input.Limit).toBeGreaterThanOrEqual(1);
      expect(query.input.Limit).toBeLessThanOrEqual(limit);
    }
    expect(context.ddb.sent('QueryCommand')[0].input.Limit).toBe(limit);
  });

  it('reads the retention period and the clock again in every call', async () => {
    const { retention } = changingRetention(30);
    const context = setup({ retention });
    await seed(context, RECIPIENT, 5);
    retention.readRetentionDays.mockClear();

    await walk(context.store, RECIPIENT, 2);

    expect(retention.readRetentionDays).toHaveBeenCalledTimes(3);
    expect(context.time.reads).toBe(3);
  });
});

describe('notification listing: storage failures', () => {
  it('fails with the operation readRetention when the retention period cannot be read', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 2);
    const cause = new Error('throttled');
    context.ddb.fail(isRetentionRead, cause);

    const error = await rejectionOf(
      context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 }),
    );

    expectStorageFailure(error, 'readRetention', cause);
    expect(names(context.ddb)).toEqual(['GetCommand']);
    expect(context.time.reads).toBe(0);
  });

  it('fails when the retention period that was read cannot be used', async () => {
    const context = setup({ retention: { readRetentionDays: async () => 5 } });

    const error = await rejectionOf(
      context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 }),
    );

    expectStorageFailure(error, 'readRetention');
    expect(context.ddb.sends).toEqual([]);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no clock');
      },
    ],
    ['returns a value that is not a time', () => 'now'],
  ])('fails with the operation list when the clock %s', async (_label, clock) => {
    const context = setup({ clock });

    const error = await rejectionOf(
      context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 }),
    );

    expectStorageFailure(error, 'list');
    expect(context.ddb.sent('QueryCommand')).toEqual([]);
  });

  it('fails with the operation list when the query fails, after one attempt', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 2);
    const cause = new Error('unavailable');
    context.ddb.fail('QueryCommand', cause);

    const error = await rejectionOf(
      context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 2 }),
    );

    expectStorageFailure(error, 'list', cause);
    expect(names(context.ddb)).toEqual(['GetCommand', 'QueryCommand']);
  });

  it('returns no part of a page when a later storage read fails, and the repeat gives the whole page', async () => {
    const context = setup({}, { queryPageSize: 2 });
    const records = await seed(context, RECIPIENT, 5);
    const before = context.ddb.all();
    const cause = new Error('unavailable');
    context.ddb.fail(nth(isQuery, 2), cause, 1);

    const outcome = await context.store
      .listNotifications({ recipientKey: RECIPIENT, pageSize: 3 })
      .then(
        (page) => ({ page }),
        (error) => ({ error }),
      );

    expect(outcome).not.toHaveProperty('page');
    expectStorageFailure(outcome.error, 'list', cause);
    expect(names(context.ddb)).toEqual(['GetCommand', 'QueryCommand', 'QueryCommand']);
    expect(context.ddb.all()).toEqual(before);

    const repeat = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 3 });
    expect(repeat.notifications).toEqual(newestFirst(records).slice(0, 3));
  });
});

describe('notification read update', () => {
  it('records the read time of the call on an unread notification and changes nothing else', async () => {
    const context = setup();
    const [record, untouched] = await seed(context, RECIPIENT, 2);
    const before = rawItemOf(context.ddb, record);
    const lookupBefore = lookupEntryOf(context.ddb, record);
    const othersBefore = context.ddb.all().filter((item) => item.timestamp !== before.timestamp);
    context.time.now = T0 + 5000;

    const result = await context.store.markNotificationRead(record);

    expect(record).not.toHaveProperty('readAt');
    expect(result).toEqual({ ...record, readAt: T0 + 5000 });
    expect(context.ddb.get(before)).toEqual({ ...before, readAt: T0 + 5000 });
    expect(lookupEntryOf(context.ddb, record)).toEqual(lookupBefore);
    expect(context.ddb.all().filter((item) => item.timestamp !== before.timestamp)).toEqual(
      othersBefore,
    );
    expect(await context.store.getNotification(record)).toEqual(result);
    expect(await context.store.getNotification(untouched)).toEqual(untouched);
    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });
    expect(page.notifications).toEqual([untouched, result]);
  });

  it('changes nothing when the notification is already read, and returns the first read time', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    context.time.now = T0 + 5000;
    const first = await context.store.markNotificationRead(record);
    const stored = context.ddb.all();
    forget(context);
    context.time.now = T0 + 9000;

    const second = await context.store.markNotificationRead(record);

    expect(second).toEqual(first);
    expect(second.readAt).toBe(T0 + 5000);
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(stored);
  });

  it('gives not-found for an ID that was never issued, and stores nothing', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 1);
    const before = context.ddb.all();

    const result = await context.store.markNotificationRead({
      recipientKey: RECIPIENT,
      notificationId: deriveNotificationId({ recipientKey: RECIPIENT, sourceEventId: 'never' }),
    });

    expect(result).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
  });

  it('marks a record one millisecond before its expiry and gives not-found at its expiry', async () => {
    const context = setup();
    const [early, late] = await seed(context, RECIPIENT, 2);

    context.time.now = early.expiresAt - 1;
    const marked = await context.store.markNotificationRead(early);
    context.time.now = late.expiresAt;
    const before = context.ddb.all();
    forget(context);
    const expired = await context.store.markNotificationRead(late);

    expect(marked.readAt).toBe(early.expiresAt - 1);
    expect(expired).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
    expect(rawItemOf(context.ddb, late)).not.toHaveProperty('readAt');
  });

  it('gives not-found for the ID of another recipient, leaves that record unread and creates nothing', async () => {
    const context = setup();
    const [theirs] = await seed(context, OTHER, 1);
    const before = context.ddb.all();

    const result = await context.store.markNotificationRead({
      recipientKey: RECIPIENT,
      notificationId: theirs.notificationId,
    });

    expect(result).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
    expect(await context.store.getNotification(theirs)).toEqual(theirs);
  });

  it('marks the record of one recipient of a source event and leaves the record of the other unread', async () => {
    const context = setup();
    const request = { sourceEventId: 'evt-shared', eventType: 'intent.completed' };
    const { notification: mine } = await context.store.createNotification({
      ...request,
      recipientKey: RECIPIENT,
    });
    const { notification: theirs } = await context.store.createNotification({
      ...request,
      recipientKey: OTHER,
    });
    const theirsBefore = rawItemOf(context.ddb, theirs);
    context.time.now = T0 + 100;

    const result = await context.store.markNotificationRead(mine);

    expect(mine.notificationId).not.toBe(theirs.notificationId);
    expect(result.readAt).toBe(T0 + 100);
    expect(rawItemOf(context.ddb, theirs)).toEqual(theirsBefore);
    expect(await context.store.getNotification(theirs)).not.toHaveProperty('readAt');
  });

  it.each([
    ['a record that is not supported', (ddb, raw) => ddb.put({ ...raw, recordVersion: 2 })],
    ['a record that is missing', (ddb, raw) => ddb.remove(raw)],
    [
      'a record of another notification at that place',
      (ddb, raw) => ddb.put({ ...raw, notificationId: 'another-notification' }),
    ],
    [
      'a lookup entry that is not supported',
      (ddb, raw, lookup) => ddb.put({ ...lookup, recordVersion: 2 }),
    ],
  ])('gives not-found for %s and sends no write', async (_label, damage) => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    damage(context.ddb, rawItemOf(context.ddb, record), lookupEntryOf(context.ddb, record));
    const before = context.ddb.all();

    const result = await context.store.markNotificationRead(record);

    expect(result).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
  });

  it.each(UNUSABLE_TARGETS)(
    'gives not-found for %s without any storage request',
    async (_label, target) => {
      const { retention } = changingRetention(30);
      const context = setup({ retention });

      expect(await context.store.markNotificationRead(target)).toBeNull();

      expect(context.ddb.sends).toEqual([]);
      expect(context.time.reads).toBe(0);
      expect(retention.readRetentionDays).not.toHaveBeenCalled();
    },
  );

  it('gives not-found for a call without a target', async () => {
    const context = setup();

    expect(await context.store.markNotificationRead()).toBeNull();
    expect(context.ddb.sends).toEqual([]);
  });

  it('hides a record from the next read update when the retention period is shortened', async () => {
    const { period, retention } = changingRetention(30);
    const context = setup({ retention });
    const [record] = await seed(context, RECIPIENT, 1);
    context.time.now = T0 + 10 * DAY;
    period.days = 7;
    const before = context.ddb.all();

    expect(await context.store.markNotificationRead(record)).toBeNull();
    expect(context.ddb.all()).toEqual(before);

    period.days = 30;
    expect(await context.store.markNotificationRead(record)).toMatchObject({
      readAt: T0 + 10 * DAY,
      expiresAt: record.expiresAt,
      ttl: record.ttl,
    });
  });

  it('returns the stored record, still read, when the source event is created again', async () => {
    const context = setup();
    const request = {
      recipientKey: RECIPIENT,
      sourceEventId: 'evt-replay',
      eventType: 'intent.completed',
      display: { title: 'First title' },
    };
    const { notification } = await context.store.createNotification(request);
    context.time.now = T0 + 100;
    const read = await context.store.markNotificationRead(notification);
    const stored = context.ddb.all();
    context.time.now = T0 + 200;

    const replay = await context.store.createNotification({
      ...request,
      display: { title: 'Another title' },
    });

    expect(replay).toEqual({ created: false, notification: read });
    expect(replay.notification.readAt).toBe(T0 + 100);
    expect(context.ddb.all()).toEqual(stored);
  });
});

describe('notification read update: requests and the conditional write', () => {
  it('sends a retention read, two key reads and one conditional write for a first marking', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    context.time.now = T0 + 77;

    await context.store.markNotificationRead(record);

    expect(names(context.ddb)).toEqual(['GetCommand', 'GetCommand', 'GetCommand', 'UpdateCommand']);
    expect(context.ddb.sends.map((command) => isRetentionRead(command))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(isLookupRead(context.ddb.sends[1])).toBe(true);
    expect(isRecordRead(context.ddb.sends[2])).toBe(true);
    expect(context.time.reads).toBe(1);
    const { input } = context.ddb.sends[3];
    expect(input).toMatchObject({
      TableName: TABLE,
      Key: { userId: raw.userId, timestamp: raw.timestamp },
      ReturnValues: 'ALL_NEW',
    });
    expect(Object.values(input.ExpressionAttributeNames).toSorted()).toEqual([
      'notificationId',
      'readAt',
    ]);
    expect(Object.values(input.ExpressionAttributeValues).toSorted()).toEqual(
      [T0 + 77, record.notificationId].toSorted(),
    );
    expect(input.ConditionExpression).toContain('attribute_not_exists');
  });

  it('sends three reads for a notification that is already read and two for an ID never issued', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    await context.store.markNotificationRead(record);
    forget(context);

    await context.store.markNotificationRead(record);
    expect(names(context.ddb)).toEqual(['GetCommand', 'GetCommand', 'GetCommand']);

    forget(context);
    await context.store.markNotificationRead({ recipientKey: RECIPIENT, notificationId: 'never' });
    expect(names(context.ddb)).toEqual(['GetCommand', 'GetCommand']);
    expect(isLookupRead(context.ddb.sends[1])).toBe(true);
  });

  it('returns the first read time when another call marked the notification between the read and the write', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    const store = racingStore(context, () => context.ddb.put({ ...raw, readAt: T0 + 5 }));
    context.time.now = T0 + 9;

    const result = await store.markNotificationRead(record);

    expect(result).toEqual({ ...record, readAt: T0 + 5 });
    expect(context.ddb.get(raw)).toEqual({ ...raw, readAt: T0 + 5 });
    // The refused write is followed by one more key read of the record.
    expect(names(context.ddb)).toEqual([
      'GetCommand',
      'GetCommand',
      'GetCommand',
      'UpdateCommand',
      'GetCommand',
    ]);
    expect(context.ddb.sends[4].input.Key).toEqual({
      userId: raw.userId,
      timestamp: raw.timestamp,
    });
    expect(context.ddb.sends[4].input.ConsistentRead).toBe(true);
  });

  it.each([
    ['is gone', (ddb, raw) => ddb.remove(raw), undefined],
    [
      'holds another notification',
      (ddb, raw) => ddb.put({ ...raw, notificationId: 'another-notification' }),
      'another-notification',
    ],
    [
      'is read but no longer a supported record',
      (ddb, raw) => ddb.put({ ...raw, readAt: T0 + 5, recordVersion: 2 }),
      undefined,
    ],
  ])(
    'gives not-found and stores nothing when the record %s at the time of the write',
    async (_label, interfere, keptId) => {
      const context = setup();
      const [record] = await seed(context, RECIPIENT, 1);
      const raw = rawItemOf(context.ddb, record);
      const store = racingStore(context, () => interfere(context.ddb, raw));
      let after;
      const result = await store.markNotificationRead(record).finally(() => {
        after = context.ddb.get(raw);
      });

      expect(result).toBeNull();
      expect(context.ddb.sent('UpdateCommand')).toHaveLength(1);
      // The refused write created no item and wrote no read time of its own.
      if (after === undefined) {
        expect(context.ddb.all().some((item) => item.userId === RECIPIENT)).toBe(false);
      } else {
        expect(after.readAt === undefined || after.readAt === T0 + 5).toBe(true);
        if (keptId) expect(after.notificationId).toBe(keptId);
      }
    },
  );

  it('returns the record as stored after the write, with an outcome recorded between the read and the write', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    const entry = { status: 'sent', updatedAt: T0 + 3 };
    const store = racingStore(context, () =>
      context.ddb.put({ ...raw, delivery: { email: entry } }),
    );
    context.time.now = T0 + 9;

    const result = await store.markNotificationRead(record);

    expect(result).toEqual({ ...record, delivery: { email: entry }, readAt: T0 + 9 });
    expect(context.ddb.get(raw)).toEqual({ ...raw, delivery: { email: entry }, readAt: T0 + 9 });
  });
});

describe('notification read update: storage failures', () => {
  it.each([
    ['the retention read', isRetentionRead, 'readRetention', ['GetCommand']],
    ['the read of the lookup entry', isLookupRead, 'markRead', ['GetCommand', 'GetCommand']],
    [
      'the read of the record',
      isRecordRead,
      'markRead',
      ['GetCommand', 'GetCommand', 'GetCommand'],
    ],
    [
      'the write',
      isUpdate,
      'markRead',
      ['GetCommand', 'GetCommand', 'GetCommand', 'UpdateCommand'],
    ],
  ])(
    'fails when %s fails, after one attempt, and stores nothing',
    async (_label, matches, operation, sent) => {
      const context = setup();
      const [record] = await seed(context, RECIPIENT, 1);
      const before = context.ddb.all();
      const cause = new Error('unavailable');
      context.ddb.fail(matches, cause, 1);

      const error = await rejectionOf(context.store.markNotificationRead(record));

      expectStorageFailure(error, operation, cause);
      expect(names(context.ddb)).toEqual(sent);
      expect(context.ddb.all()).toEqual(before);

      // The repeat of the caller marks the notification.
      context.time.now = T0 + 50;
      expect(await context.store.markNotificationRead(record)).toEqual({
        ...record,
        readAt: T0 + 50,
      });
    },
  );

  it('fails when the read after a refused write fails', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    const store = racingStore(context, () => context.ddb.put({ ...raw, readAt: T0 + 5 }));
    const cause = new Error('unavailable');
    context.ddb.fail(nth(isRecordRead, 2), cause, 1);

    const error = await rejectionOf(store.markNotificationRead(record));

    expectStorageFailure(error, 'markRead', cause);
    expect(names(context.ddb)).toEqual([
      'GetCommand',
      'GetCommand',
      'GetCommand',
      'UpdateCommand',
      'GetCommand',
    ]);
  });

  it('fails when the write reports no stored record', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const send = async (command) => {
      const result = await context.ddb.send(command);
      return isUpdate(command) ? {} : result;
    };
    const store = createNotificationStore({ ddb: { send }, tableName: TABLE, clock: () => T0 });

    const error = await rejectionOf(store.markNotificationRead(record));

    expectStorageFailure(error, 'markRead');
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no clock');
      },
    ],
    ['returns a value that is not a time', () => Number.NaN],
  ])('fails with the operation markRead when the clock %s', async (_label, clock) => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const store = createNotificationStore({ ddb: context.ddb, tableName: TABLE, clock });

    const error = await rejectionOf(store.markNotificationRead(record));

    expectStorageFailure(error, 'markRead');
    expect(names(context.ddb)).toEqual(['GetCommand']);
  });
});

const SENT = { status: 'sent' };
const FAILED = { status: 'failed' };
const deliver = (store, { recipientKey, notificationId }, channel, outcome) =>
  store.recordNotificationDelivery({ recipientKey, notificationId, channel, outcome });

describe('notification delivery update', () => {
  it('records the status and the time of the call for one channel and changes nothing else', async () => {
    const context = setup();
    const [record, untouched] = await seed(context, RECIPIENT, 2);
    const before = rawItemOf(context.ddb, record);
    const lookupBefore = lookupEntryOf(context.ddb, record);
    const othersBefore = context.ddb.all().filter((item) => item.timestamp !== before.timestamp);
    context.time.now = T0 + 4000;

    const result = await deliver(context.store, record, 'email', SENT);

    const delivery = { email: { status: 'sent', updatedAt: T0 + 4000 } };
    expect(record.delivery).toEqual({});
    expect(result).toEqual({ ...record, delivery });
    expect(result).not.toHaveProperty('readAt');
    expect(context.ddb.get(before)).toEqual({ ...before, delivery });
    expect(lookupEntryOf(context.ddb, record)).toEqual(lookupBefore);
    expect(context.ddb.all().filter((item) => item.timestamp !== before.timestamp)).toEqual(
      othersBefore,
    );
    expect(await context.store.getNotification(record)).toEqual(result);
    expect(await context.store.getNotification(untouched)).toEqual(untouched);
    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });
    expect(page.notifications).toEqual([untouched, result]);
  });

  it('keeps the outcomes of two channels apart', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);

    context.time.now = T0 + 10;
    await deliver(context.store, record, 'email', SENT);
    context.time.now = T0 + 20;
    const result = await deliver(context.store, record, 'push', FAILED);

    expect(result.delivery).toEqual({
      email: { status: 'sent', updatedAt: T0 + 10 },
      push: { status: 'failed', updatedAt: T0 + 20 },
    });
    expect(await context.store.getNotification(record)).toEqual(result);
  });

  it('keeps the read time when an outcome is recorded, and the outcome when the notification is marked read', async () => {
    const context = setup();
    const [readFirst, deliveredFirst] = await seed(context, RECIPIENT, 2);

    context.time.now = T0 + 10;
    await context.store.markNotificationRead(readFirst);
    await deliver(context.store, deliveredFirst, 'email', FAILED);
    context.time.now = T0 + 20;
    const delivered = await deliver(context.store, readFirst, 'email', SENT);
    const read = await context.store.markNotificationRead(deliveredFirst);

    expect(delivered).toEqual({
      ...readFirst,
      readAt: T0 + 10,
      delivery: { email: { status: 'sent', updatedAt: T0 + 20 } },
    });
    expect(read).toEqual({
      ...deliveredFirst,
      readAt: T0 + 20,
      delivery: { email: { status: 'failed', updatedAt: T0 + 10 } },
    });
  });

  it('keeps the notification stored, retrievable and listed after a failure that is recorded three times', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const stored = context.ddb.all().length;

    for (const offset of [100, 200, 300]) {
      context.time.now = T0 + offset;
      await deliver(context.store, record, 'email', FAILED);
    }

    const expected = { ...record, delivery: { email: { status: 'failed', updatedAt: T0 + 300 } } };
    expect(await context.store.getNotification(record)).toEqual(expected);
    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });
    expect(page).toEqual({ notifications: [expected] });
    expect(Object.keys(rawItemOf(context.ddb, record).delivery.email).toSorted()).toEqual([
      'status',
      'updatedAt',
    ]);
    // No history and no further item: the entry was replaced each time.
    expect(context.ddb.all()).toHaveLength(stored);
    expect(expected).not.toHaveProperty('readAt');
    expect(expected.expiresAt).toBe(record.expiresAt);
    expect(expected.ttl).toBe(record.ttl);
  });

  it('records three outcomes of one channel as given, the last one stays, and the ID and the place in the listing do not move', async () => {
    const context = setup();
    const [older, record, newer] = await seed(context, RECIPIENT, 3);
    const key = rawItemOf(context.ddb, record);
    const results = [];

    for (const [offset, outcome] of [
      [100, SENT],
      [200, FAILED],
      [300, SENT],
    ]) {
      context.time.now = T0 + offset;
      results.push(await deliver(context.store, record, 'email', outcome));
    }

    expect(results.map((result) => result.delivery.email)).toEqual([
      { status: 'sent', updatedAt: T0 + 100 },
      { status: 'failed', updatedAt: T0 + 200 },
      { status: 'sent', updatedAt: T0 + 300 },
    ]);
    for (const result of results) {
      expect(result.notificationId).toBe(record.notificationId);
      expect(result).toMatchObject({
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        ttl: record.ttl,
        display: record.display,
      });
    }
    const after = rawItemOf(context.ddb, record);
    expect({ userId: after.userId, timestamp: after.timestamp }).toEqual({
      userId: key.userId,
      timestamp: key.timestamp,
    });
    const page = await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 5 });
    expect(idsOf(page.notifications)).toEqual(idsOf([newer, record, older]));
  });

  it.each(['in-app', 'web_push', 'sms2', 'a', `c${'9'.repeat(63)}`])(
    'reads the channel name %s back exactly',
    async (channel) => {
      const context = setup();
      const [record] = await seed(context, RECIPIENT, 1);
      context.time.now = T0 + 5;

      const result = await deliver(context.store, record, channel, SENT);

      expect(Object.keys(result.delivery)).toEqual([channel]);
      expect((await context.store.getNotification(record)).delivery).toEqual({
        [channel]: { status: 'sent', updatedAt: T0 + 5 },
      });
    },
  );

  it('gives not-found for an ID that was never issued, and stores nothing', async () => {
    const context = setup();
    await seed(context, RECIPIENT, 1);
    const before = context.ddb.all();

    const result = await deliver(
      context.store,
      {
        recipientKey: RECIPIENT,
        notificationId: deriveNotificationId({ recipientKey: RECIPIENT, sourceEventId: 'never' }),
      },
      'email',
      SENT,
    );

    expect(result).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
  });

  it('gives not-found for the ID of another recipient, leaves that record as it is and creates nothing', async () => {
    const context = setup();
    const [theirs] = await seed(context, OTHER, 1);
    const before = context.ddb.all();

    const result = await deliver(
      context.store,
      { recipientKey: RECIPIENT, notificationId: theirs.notificationId },
      'email',
      SENT,
    );

    expect(result).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
    expect(await context.store.getNotification(theirs)).toEqual(theirs);
  });

  it('records an outcome for one recipient of a source event and leaves the record of the other as it is', async () => {
    const context = setup();
    const request = { sourceEventId: 'evt-shared', eventType: 'intent.completed' };
    const { notification: mine } = await context.store.createNotification({
      ...request,
      recipientKey: RECIPIENT,
    });
    const { notification: theirs } = await context.store.createNotification({
      ...request,
      recipientKey: OTHER,
    });
    const theirsBefore = rawItemOf(context.ddb, theirs);

    const result = await deliver(context.store, mine, 'email', FAILED);

    expect(result.delivery).toEqual({ email: { status: 'failed', updatedAt: T0 } });
    expect(rawItemOf(context.ddb, theirs)).toEqual(theirsBefore);
    expect((await context.store.getNotification(theirs)).delivery).toEqual({});
  });

  it('records an outcome one millisecond before the expiry of a record and gives not-found at its expiry', async () => {
    const context = setup();
    const [early, late] = await seed(context, RECIPIENT, 2);

    context.time.now = early.expiresAt - 1;
    const recorded = await deliver(context.store, early, 'email', SENT);
    context.time.now = late.expiresAt;
    const before = context.ddb.all();
    forget(context);
    const expired = await deliver(context.store, late, 'email', SENT);

    expect(recorded.delivery.email).toEqual({ status: 'sent', updatedAt: early.expiresAt - 1 });
    expect(expired).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
  });

  it('hides a record from the next delivery update when the retention period is shortened', async () => {
    const { period, retention } = changingRetention(30);
    const context = setup({ retention });
    const [record] = await seed(context, RECIPIENT, 1);
    context.time.now = T0 + 10 * DAY;
    period.days = 7;
    const before = context.ddb.all();

    expect(await deliver(context.store, record, 'email', SENT)).toBeNull();
    expect(context.ddb.all()).toEqual(before);

    period.days = 30;
    expect(await deliver(context.store, record, 'email', SENT)).toMatchObject({
      delivery: { email: { status: 'sent', updatedAt: T0 + 10 * DAY } },
      expiresAt: record.expiresAt,
      ttl: record.ttl,
    });
  });

  it.each([
    ['a record that is not supported', (ddb, raw) => ddb.put({ ...raw, recordVersion: 2 })],
    ['a record that is missing', (ddb, raw) => ddb.remove(raw)],
    [
      'a record of another notification at that place',
      (ddb, raw) => ddb.put({ ...raw, notificationId: 'another-notification' }),
    ],
    [
      'a lookup entry that is not supported',
      (ddb, raw, lookup) => ddb.put({ ...lookup, recordVersion: 2 }),
    ],
  ])('gives not-found for %s and sends no write', async (_label, damage) => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    damage(context.ddb, rawItemOf(context.ddb, record), lookupEntryOf(context.ddb, record));
    const before = context.ddb.all();

    const result = await deliver(context.store, record, 'email', SENT);

    expect(result).toBeNull();
    expect(context.ddb.sent('UpdateCommand')).toEqual([]);
    expect(context.ddb.all()).toEqual(before);
  });

  it.each(UNUSABLE_TARGETS)(
    'gives not-found for %s without any storage request',
    async (_label, target) => {
      const { retention } = changingRetention(30);
      const context = setup({ retention });

      expect(await deliver(context.store, target, 'email', SENT)).toBeNull();

      expect(context.ddb.sends).toEqual([]);
      expect(context.time.reads).toBe(0);
      expect(retention.readRetentionDays).not.toHaveBeenCalled();
    },
  );

  it('handles a recipient key that is not a personal key in the listing and in both updates', async () => {
    const context = setup();
    const [record] = await seed(context, OTHER, 1);
    context.time.now = T0 + 50;

    await deliver(context.store, record, 'email', SENT);
    const read = await context.store.markNotificationRead(record);
    const page = await context.store.listNotifications({ recipientKey: OTHER, pageSize: 5 });

    expect(read).toEqual({
      ...record,
      readAt: T0 + 50,
      delivery: { email: { status: 'sent', updatedAt: T0 + 50 } },
    });
    expect(page).toEqual({ notifications: [read] });
  });

  it('returns the stored record, with its read time and its outcomes, when the source event is created again', async () => {
    const context = setup();
    const request = {
      recipientKey: RECIPIENT,
      sourceEventId: 'evt-replay',
      eventType: 'intent.completed',
      display: { title: 'First title' },
    };
    const { notification } = await context.store.createNotification(request);
    context.time.now = T0 + 100;
    await context.store.markNotificationRead(notification);
    const updated = await deliver(context.store, notification, 'email', FAILED);
    const stored = context.ddb.all();
    context.time.now = T0 + 200;

    const replay = await context.store.createNotification(request);

    expect(replay).toEqual({ created: false, notification: updated });
    expect(replay.notification).toMatchObject({
      notificationId: notification.notificationId,
      readAt: T0 + 100,
      delivery: { email: { status: 'failed', updatedAt: T0 + 100 } },
    });
    expect(context.ddb.all()).toEqual(stored);
  });
});

describe('notification delivery update: refused input', () => {
  const zeroRequests = async (call) => {
    const { retention } = changingRetention(30);
    const context = setup({ retention });
    const [record] = await seed(context, RECIPIENT, 1);
    retention.readRetentionDays.mockClear();
    const before = context.ddb.all();

    const error = await rejectionOf(context.store.recordNotificationDelivery(call(record)));

    expect(context.ddb.sends).toEqual([]);
    expect(context.time.reads).toBe(0);
    expect(retention.readRetentionDays).not.toHaveBeenCalled();
    expect(context.ddb.all()).toEqual(before);
    return error;
  };
  const target = ({ recipientKey, notificationId }) => ({ recipientKey, notificationId });

  it.each([
    ['no channel', undefined, 'required'],
    ['an empty channel', '', 'required'],
    ['a channel that is not text', 7, 'invalid_type'],
    ['a channel of 65 characters', `c${'a'.repeat(64)}`, 'too_long'],
    ['a channel with an upper-case letter', 'Email', 'not_allowed'],
    ['a channel that starts with a digit', '2fa', 'not_allowed'],
    ['a channel with a dot', 'delivery.email', 'not_allowed'],
    ['a channel that names an expression placeholder', '#readAt', 'not_allowed'],
  ])('refuses %s before any storage request', async (_label, channel, reason) => {
    const error = await zeroRequests((record) => ({ ...target(record), channel, outcome: SENT }));

    expectValidationError(error, 'channel', reason);
  });

  it.each([
    ['no outcome', undefined, 'outcome', 'required'],
    ['an outcome that is not a map', 'sent', 'outcome', 'invalid_type'],
    [
      'an outcome with a further field',
      { status: 'failed', error: 'x' },
      'outcome',
      'unknown_field',
    ],
    ['an outcome without a status', {}, 'status', 'required'],
    ['a status that is not text', { status: 1 }, 'status', 'invalid_type'],
    ['a status that is not known', { status: 'delivered' }, 'status', 'not_allowed'],
  ])('refuses %s before any storage request', async (_label, outcome, field, reason) => {
    const error = await zeroRequests((record) => ({
      ...target(record),
      channel: 'email',
      outcome,
    }));

    expectValidationError(error, field, reason);
  });

  it('checks the channel before the outcome', async () => {
    const error = await zeroRequests((record) => ({
      ...target(record),
      channel: 'Email',
      outcome: { status: 'delivered' },
    }));

    expectValidationError(error, 'channel', 'not_allowed');
  });

  it('refuses a call without a target', async () => {
    const context = setup();

    const error = await rejectionOf(context.store.recordNotificationDelivery());

    expectValidationError(error, 'channel', 'required');
    expect(context.ddb.sends).toEqual([]);
  });

  it.each(UNUSABLE_TARGETS)(
    'checks the channel and the outcome also for %s',
    async (_label, unusable) => {
      expectValidationError(
        await zeroRequests(() => ({ ...unusable, channel: 'in app', outcome: SENT })),
        'channel',
        'not_allowed',
      );
      expectValidationError(
        await zeroRequests(() => ({ ...unusable, channel: 'email', outcome: { status: 'no' } })),
        'status',
        'not_allowed',
      );
    },
  );

  it('checks the channel and the outcome also for a notification that does not exist', async () => {
    const error = await zeroRequests(() => ({
      recipientKey: RECIPIENT,
      notificationId: 'never-issued',
      channel: 'email',
      outcome: { status: 'failed', attempts: 3 },
    }));

    expectValidationError(error, 'outcome', 'unknown_field');
  });
});

describe('notification delivery update: requests and the conditional write', () => {
  it('sends a retention read, two key reads and one conditional write', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    context.time.now = T0 + 77;

    await deliver(context.store, record, 'web_push', FAILED);

    expect(names(context.ddb)).toEqual(['GetCommand', 'GetCommand', 'GetCommand', 'UpdateCommand']);
    expect(isRetentionRead(context.ddb.sends[0])).toBe(true);
    expect(isLookupRead(context.ddb.sends[1])).toBe(true);
    expect(isRecordRead(context.ddb.sends[2])).toBe(true);
    expect(context.time.reads).toBe(1);
    const { input } = context.ddb.sends[3];
    expect(input).toMatchObject({
      TableName: TABLE,
      Key: { userId: raw.userId, timestamp: raw.timestamp },
      ReturnValues: 'ALL_NEW',
    });
    expect(Object.values(input.ExpressionAttributeNames).toSorted()).toEqual([
      'delivery',
      'notificationId',
      'web_push',
    ]);
    expect(Object.values(input.ExpressionAttributeValues)).toContainEqual({
      status: 'failed',
      updatedAt: T0 + 77,
    });
    expect(Object.values(input.ExpressionAttributeValues)).toContain(record.notificationId);
    expect(Object.values(input.ExpressionAttributeValues)).toHaveLength(2);
    // The channel reaches storage as an attribute name, never as expression text.
    expect(input.UpdateExpression).not.toContain('web_push');
    expect(input.ConditionExpression).not.toContain('web_push');
    expect(input.ConditionExpression).not.toContain('attribute_not_exists');
  });

  it('sends two reads for an ID never issued and three for a record that is missing', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);

    await deliver(
      context.store,
      { recipientKey: RECIPIENT, notificationId: 'never' },
      'email',
      SENT,
    );
    expect(names(context.ddb)).toEqual(['GetCommand', 'GetCommand']);

    context.ddb.remove(rawItemOf(context.ddb, record));
    forget(context);
    await deliver(context.store, record, 'email', SENT);
    expect(names(context.ddb)).toEqual(['GetCommand', 'GetCommand', 'GetCommand']);
  });

  it('reads the retention period and the clock again in every call', async () => {
    const { retention } = changingRetention(30);
    const context = setup({ retention });
    const [record] = await seed(context, RECIPIENT, 1);
    retention.readRetentionDays.mockClear();

    await deliver(context.store, record, 'email', SENT);
    await deliver(context.store, record, 'email', SENT);
    await context.store.markNotificationRead(record);
    await context.store.markNotificationRead(record);

    expect(retention.readRetentionDays).toHaveBeenCalledTimes(4);
    expect(context.time.reads).toBe(4);
  });

  it.each([
    ['is gone', (ddb, raw) => ddb.remove(raw)],
    [
      'holds another notification',
      (ddb, raw) => ddb.put({ ...raw, notificationId: 'another-notification' }),
    ],
  ])(
    'gives not-found, with one write and no further read, when the record %s at the time of the write',
    async (_label, interfere) => {
      const context = setup();
      const [record] = await seed(context, RECIPIENT, 1);
      const raw = rawItemOf(context.ddb, record);
      let expected;
      const store = racingStore(context, () => {
        interfere(context.ddb, raw);
        expected = context.ddb.all();
      });

      const result = await deliver(store, record, 'email', SENT);

      expect(result).toBeNull();
      expect(names(context.ddb)).toEqual([
        'GetCommand',
        'GetCommand',
        'GetCommand',
        'UpdateCommand',
      ]);
      // The refused write created no item and changed none.
      expect(context.ddb.all()).toEqual(expected);
    },
  );

  it('returns the record as stored after the write, with a read time set between the read and the write', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    const store = racingStore(context, () => context.ddb.put({ ...raw, readAt: T0 + 3 }));
    context.time.now = T0 + 9;

    const result = await deliver(store, record, 'email', SENT);

    const delivery = { email: { status: 'sent', updatedAt: T0 + 9 } };
    expect(result).toEqual({ ...record, readAt: T0 + 3, delivery });
    expect(context.ddb.get(raw)).toEqual({ ...raw, readAt: T0 + 3, delivery });
  });

  it('keeps an outcome of another channel that was recorded between the read and the write, and replaces one of the same channel', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    const others = {
      push: { status: 'failed', updatedAt: T0 + 3 },
      email: { status: 'failed', updatedAt: T0 + 3 },
    };
    const store = racingStore(context, () => context.ddb.put({ ...raw, delivery: others }));
    context.time.now = T0 + 9;

    const result = await deliver(store, record, 'email', SENT);

    expect(result.delivery).toEqual({
      push: { status: 'failed', updatedAt: T0 + 3 },
      email: { status: 'sent', updatedAt: T0 + 9 },
    });
  });

  it('sends the same requests for a recipient with one record and for a recipient with 200 records, and neither a query nor a scan', async () => {
    const context = setup();
    const [single] = await seed(context, RECIPIENT, 1, { prefix: 'single' });
    const many = await seed(context, OTHER, 200, { prefix: 'many' });
    const sequences = {};

    for (const [label, record] of [
      ['one', single],
      ['many', many[0]],
    ]) {
      forget(context);
      await context.store.markNotificationRead(record);
      await context.store.markNotificationRead(record);
      await deliver(context.store, record, 'email', SENT);
      await deliver(context.store, record, 'email', FAILED);
      sequences[label] = names(context.ddb);
    }

    expect(sequences.many).toEqual(sequences.one);
    const writing = ['GetCommand', 'GetCommand', 'GetCommand', 'UpdateCommand'];
    const alreadyRead = ['GetCommand', 'GetCommand', 'GetCommand'];
    expect(sequences.one).toEqual([writing, alreadyRead, writing, writing].flat());
  });
});

describe('notification delivery update: storage failures', () => {
  it.each([
    ['the retention read', isRetentionRead, 'readRetention', ['GetCommand']],
    ['the read of the lookup entry', isLookupRead, 'recordDelivery', ['GetCommand', 'GetCommand']],
    [
      'the read of the record',
      isRecordRead,
      'recordDelivery',
      ['GetCommand', 'GetCommand', 'GetCommand'],
    ],
    [
      'the write',
      isUpdate,
      'recordDelivery',
      ['GetCommand', 'GetCommand', 'GetCommand', 'UpdateCommand'],
    ],
  ])(
    'fails when %s fails, after one attempt, and stores nothing',
    async (_label, matches, operation, sent) => {
      const context = setup();
      const [record] = await seed(context, RECIPIENT, 1);
      const before = context.ddb.all();
      const cause = new Error('unavailable');
      context.ddb.fail(matches, cause, 1);

      const error = await rejectionOf(deliver(context.store, record, 'email', FAILED));

      expectStorageFailure(error, operation, cause);
      expect(names(context.ddb)).toEqual(sent);
      expect(context.ddb.all()).toEqual(before);

      // The repeat of the caller records the outcome.
      context.time.now = T0 + 50;
      expect((await deliver(context.store, record, 'email', FAILED)).delivery).toEqual({
        email: { status: 'failed', updatedAt: T0 + 50 },
      });
    },
  );

  it('records the same status again, with the later time, when a caller repeats an update that was applied', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    // The write is applied, but its answer does not reach the store.
    let lost = false;
    const send = async (command) => {
      const result = await context.ddb.send(command);
      if (!lost && isUpdate(command)) {
        lost = true;
        throw new Error('connection reset');
      }
      return result;
    };
    const store = createNotificationStore({
      ddb: { send },
      tableName: TABLE,
      clock: () => context.time.now,
    });
    context.time.now = T0 + 10;

    const error = await rejectionOf(deliver(store, record, 'email', SENT));
    context.time.now = T0 + 20;
    const repeat = await deliver(store, record, 'email', SENT);

    expectStorageFailure(error, 'recordDelivery');
    expect(repeat.delivery).toEqual({ email: { status: 'sent', updatedAt: T0 + 20 } });
    expect(Object.keys(rawItemOf(context.ddb, record).delivery)).toEqual(['email']);
  });

  it('fails when storage refuses the write for a reason other than its condition', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const raw = rawItemOf(context.ddb, record);
    const withoutMap = { ...raw };
    delete withoutMap.delivery;
    const store = racingStore(context, () => context.ddb.put(withoutMap));

    const error = await rejectionOf(deliver(store, record, 'email', SENT));

    expectStorageFailure(error, 'recordDelivery');
    expect(error.cause.name).toBe('ValidationException');
    expect(context.ddb.get(raw)).toEqual(withoutMap);
  });

  it('fails when the write reports no stored record', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const send = async (command) => {
      const result = await context.ddb.send(command);
      return isUpdate(command) ? {} : result;
    };
    const store = createNotificationStore({ ddb: { send }, tableName: TABLE, clock: () => T0 });

    const error = await rejectionOf(deliver(store, record, 'email', SENT));

    expectStorageFailure(error, 'recordDelivery');
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no clock');
      },
    ],
    ['returns a value that is not a time', () => Number.NaN],
  ])('fails with the operation recordDelivery when the clock %s', async (_label, clock) => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const store = createNotificationStore({ ddb: context.ddb, tableName: TABLE, clock });

    const error = await rejectionOf(deliver(store, record, 'email', SENT));

    expectStorageFailure(error, 'recordDelivery');
    expect(names(context.ddb)).toEqual(['GetCommand']);
  });
});

describe('notification listing and updates: outcomes, logs and errors', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ends every call with a result, with not-found, or with one of the two errors of the store', async () => {
    const context = setup();
    const [record] = await seed(context, RECIPIENT, 1);
    const missing = { recipientKey: RECIPIENT, notificationId: 'never-issued' };
    context.ddb.fail(isRecordRead, new Error('unavailable'), 2);

    const outcomes = [
      await context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 1 }),
      await context.store.markNotificationRead(missing),
      await deliver(context.store, missing, 'email', SENT),
      await rejectionOf(context.store.listNotifications({ recipientKey: RECIPIENT, pageSize: 0 })),
      await rejectionOf(deliver(context.store, record, 'email', { status: 'unknown' })),
      await rejectionOf(context.store.markNotificationRead(record)),
      await rejectionOf(deliver(context.store, record, 'email', SENT)),
    ];

    expect(outcomes[0]).toEqual({ notifications: [record] });
    expect(outcomes.slice(1, 3)).toEqual([null, null]);
    expect(outcomes.slice(3).map((error) => error.code)).toEqual([
      NOTIFICATION_STORE_VALIDATION_ERROR,
      NOTIFICATION_STORE_VALIDATION_ERROR,
      NOTIFICATION_STORE_STORAGE_FAILURE,
      NOTIFICATION_STORE_STORAGE_FAILURE,
    ]);
    for (const error of outcomes.slice(3)) {
      expect(error).toBeInstanceOf(NotificationStoreError);
      // A caller tells the two apart without reading the message.
      expect(Object.hasOwn(error, 'operation')).toBe(
        error.code === NOTIFICATION_STORE_STORAGE_FAILURE,
      );
      expect(Object.hasOwn(error, 'field') && Object.hasOwn(error, 'reason')).toBe(
        error.code === NOTIFICATION_STORE_VALIDATION_ERROR,
      );
    }
  });

  it('writes no log line and puts no caller value in an error', async () => {
    const MARKERS = [
      'RECIPIENT-3d4e',
      'EVENT-1b2c',
      'TITLE-7f3a',
      'BODY-9c1d',
      'CHANNEL-5a6b',
      'STATUS-8c9d',
      'DETAIL-2e3f',
    ];
    const recipientKey = 'user#RECIPIENT-3d4e';
    const written = [];
    const capture = (...parts) => {
      written.push(parts.map(String).join(' '));
      return true;
    };
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
      vi.spyOn(console, method).mockImplementation(capture);
    }
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);

    const { ddb, store } = setup();
    const created = [];
    for (const sourceEventId of ['EVENT-1b2c-1', 'EVENT-1b2c-2']) {
      const { notification } = await store.createNotification({
        recipientKey,
        sourceEventId,
        eventType: 'intent.completed',
        display: { title: 'TITLE-7f3a', body: 'BODY-9c1d — ünï' },
      });
      created.push(notification);
    }
    const [record] = created;
    // Success: a listing with a cursor, the page after it, and both updates.
    const { cursor } = await store.listNotifications({ recipientKey, pageSize: 1 });
    await store.listNotifications({ recipientKey, pageSize: 1, cursor });
    await store.markNotificationRead(record);
    await deliver(store, record, 'email', SENT);
    // Refused input.
    const errors = [
      await rejectionOf(store.listNotifications({ recipientKey, pageSize: 'TITLE-7f3a' })),
      await rejectionOf(
        store.listNotifications({ recipientKey, pageSize: 1, cursor: 'TITLE-7f3a_BODY-9c1d' }),
      ),
      await rejectionOf(
        store.listNotifications({ recipientKey: 'user#EVENT-1b2c', pageSize: 1, cursor }),
      ),
      await rejectionOf(deliver(store, record, 'CHANNEL-5a6b', SENT)),
      await rejectionOf(deliver(store, record, 'email', { status: 'STATUS-8c9d' })),
      await rejectionOf(
        deliver(store, record, 'email', { status: 'failed', detail: 'DETAIL-2e3f' }),
      ),
    ];
    // A storage failure in each operation.
    ddb.fail(isQuery, new Error('unavailable'), 1);
    errors.push(await rejectionOf(store.listNotifications({ recipientKey, pageSize: 1 })));
    ddb.fail(isUpdate, new Error('unavailable'), 2);
    errors.push(await rejectionOf(store.markNotificationRead(created[1])));
    errors.push(await rejectionOf(deliver(store, record, 'email', FAILED)));

    vi.restoreAllMocks();

    expect(errors.map((error) => error?.code)).toEqual([
      ...Array.from({ length: 6 }, () => NOTIFICATION_STORE_VALIDATION_ERROR),
      ...Array.from({ length: 3 }, () => NOTIFICATION_STORE_STORAGE_FAILURE),
    ]);
    expect(errors.slice(6).map((error) => error.operation)).toEqual([
      'list',
      'markRead',
      'recordDelivery',
    ]);
    // The modules write no log line at all.
    expect(written).toEqual([]);
    for (const error of errors) {
      const text = [error.message, String(error), error.stack, JSON.stringify(error)].join('\n');
      for (const marker of MARKERS) expect(text).not.toContain(marker);
      expect(text).not.toContain(cursor);
    }
    // A cursor holds a version, a position and a digest: no part of a record.
    const decoded = Buffer.from(cursor, 'base64url').toString('latin1');
    for (const marker of MARKERS) expect(decoded).not.toContain(marker);
  });
});
