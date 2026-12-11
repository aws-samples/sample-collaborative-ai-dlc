import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_CREATED_AT_MAX_MS,
  NOTIFICATION_DAY_MS,
  NOTIFICATION_DISPLAY_MAX_BYTES,
  NOTIFICATION_RECORD_VERSION,
  NOTIFICATION_SLOT_COUNT,
  NOTIFICATION_STORE_RESERVED_PREFIX,
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NOTIFICATION_TTL_ATTRIBUTE,
  NotificationStoreError,
  buildNotificationItem,
  buildNotificationLookupEntry,
  buildNotificationRecord,
  computeExpiresAt,
  computeTtl,
  deriveNotificationId,
  isExpired,
  isNotificationId,
  isSupportedLookupEntry,
  isSupportedRecord,
  isUsableCreatedAt,
  isUsableRecipientKey,
  notificationHomeSlot,
  notificationLookupKey,
  notificationRecordKey,
  notificationRetentionKey,
  notificationSortValue,
  notificationStorageFailure,
  notificationValidationError,
  personalRecipientKey,
  recipientKind,
  toNotificationRecord,
  validateCreateRequest,
} from '../notification-store-record.js';

const T_2100 = Date.UTC(2100, 0, 1);

const baseRequest = () => ({
  recipientKey: 'user#3f1c9a52-0d4e-4b7a-9c11-2a6f0e5d8b40',
  sourceEventId: 'evt-0001',
  eventType: 'gate.opened',
});

const thrownBy = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

const expectValidationError = (fn, field, reason) => {
  const error = thrownBy(fn);
  expect(error).toBeInstanceOf(NotificationStoreError);
  expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
  return error;
};

describe('notification record model: constants', () => {
  it('exposes the agreed constants', () => {
    expect(NOTIFICATION_RECORD_VERSION).toBe(1);
    expect(NOTIFICATION_STORE_RESERVED_PREFIX).toBe('notification-store#');
    expect(NOTIFICATION_DISPLAY_MAX_BYTES).toBe(4096);
    expect(NOTIFICATION_TTL_ATTRIBUTE).toBe('ttl');
    expect(NOTIFICATION_DAY_MS).toBe(86_400_000);
    expect(NOTIFICATION_SLOT_COUNT).toBe(1000);
    expect(NOTIFICATION_CREATED_AT_MAX_MS).toBe(9_007_199_254_740);
    expect(T_2100).toBe(4_102_444_800_000);
  });
});

describe('notification record model: errors', () => {
  it('raises one error type with a code that tells the two failures apart', () => {
    const validation = notificationValidationError('eventType', 'too_long');
    expect(validation).toBeInstanceOf(NotificationStoreError);
    expect(validation).toBeInstanceOf(Error);
    expect(validation.name).toBe('NotificationStoreError');
    expect(validation.code).toBe(NOTIFICATION_STORE_VALIDATION_ERROR);
    expect(validation.field).toBe('eventType');
    expect(validation.reason).toBe('too_long');
    expect(validation.operation).toBeUndefined();

    const cause = new Error('socket hang up');
    const storage = notificationStorageFailure('create', cause);
    expect(storage).toBeInstanceOf(NotificationStoreError);
    expect(storage.code).toBe(NOTIFICATION_STORE_STORAGE_FAILURE);
    expect(storage.operation).toBe('create');
    expect(storage.cause).toBe(cause);
    expect(storage.field).toBeUndefined();
    expect(NOTIFICATION_STORE_VALIDATION_ERROR).not.toBe(NOTIFICATION_STORE_STORAGE_FAILURE);
  });

  it('builds the message from fixed text, the field name and the reason token only', () => {
    expect(notificationValidationError('display', 'too_long').message).toBe(
      'Notification store validation failed: display too_long',
    );
    expect(notificationStorageFailure('get', new Error('boom: secret-value')).message).toBe(
      'Notification store storage failure during get',
    );
  });
});

describe('notification record model: create request validation', () => {
  it('accepts the three required fields alone and returns them unchanged', () => {
    expect(validateCreateRequest(baseRequest())).toEqual(baseRequest());
  });

  it.each(['recipientKey', 'sourceEventId', 'eventType'])(
    'refuses a missing, null or empty %s with reason required',
    (field) => {
      const missing = baseRequest();
      delete missing[field];
      expectValidationError(() => validateCreateRequest(missing), field, 'required');
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), [field]: null }),
        field,
        'required',
      );
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), [field]: '' }),
        field,
        'required',
      );
    },
  );

  it.each(['recipientKey', 'sourceEventId', 'eventType'])(
    'refuses a %s that is not text with reason invalid_type',
    (field) => {
      for (const value of [42, true, {}, ['a'], Symbol('x')]) {
        expectValidationError(
          () => validateCreateRequest({ ...baseRequest(), [field]: value }),
          field,
          'invalid_type',
        );
      }
    },
  );

  it.each(['projectId', 'intentId', 'targetId'])(
    'treats an omitted or null %s as absent, never as an empty string',
    (field) => {
      expect(validateCreateRequest(baseRequest())).not.toHaveProperty(field);
      expect(validateCreateRequest({ ...baseRequest(), [field]: null })).not.toHaveProperty(field);
      expect(validateCreateRequest({ ...baseRequest(), [field]: undefined })).not.toHaveProperty(
        field,
      );
      expect(validateCreateRequest({ ...baseRequest(), [field]: 'p-1' })[field]).toBe('p-1');
    },
  );

  it.each(['projectId', 'intentId', 'targetId'])('refuses an empty or non-text %s', (field) => {
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), [field]: '' }),
      field,
      'required',
    );
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), [field]: 7 }),
      field,
      'invalid_type',
    );
  });

  it.each([
    ['recipientKey', 512],
    ['sourceEventId', 512],
    ['eventType', 128],
    ['projectId', 256],
    ['intentId', 256],
    ['targetId', 256],
  ])('limits %s to %i UTF-8 bytes', (field, max) => {
    const atLimit = 'k'.repeat(max);
    expect(validateCreateRequest({ ...baseRequest(), [field]: atLimit })[field]).toBe(atLimit);
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), [field]: `${atLimit}k` }),
      field,
      'too_long',
    );

    // Two bytes per character: half as many characters reach the same limit.
    const nonAscii = 'é'.repeat(max / 2);
    expect(validateCreateRequest({ ...baseRequest(), [field]: nonAscii })[field]).toBe(nonAscii);
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), [field]: `${nonAscii}k` }),
      field,
      'too_long',
    );
  });

  it('keeps supplied values verbatim, spaces included', () => {
    const request = {
      recipientKey: '  User#MiXed Case  ',
      sourceEventId: '   ',
      eventType: ' Gate.Opened ',
      projectId: ' p ',
      display: { ' Title ': '  Déjà vu — 通知  ' },
    };
    expect(validateCreateRequest(request)).toEqual(request);
  });

  it('refuses text that cannot be stored verbatim because it is not well-formed', () => {
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), sourceEventId: 'evt-\uD800' }),
      'sourceEventId',
      'invalid_type',
    );
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), display: { title: 'cut \uD83D' } }),
      'display',
      'invalid_type',
    );
  });

  it('refuses a recipient key in the reserved key space', () => {
    for (const recipientKey of [
      'notification-store#',
      'notification-store#retention-setting',
      'notification-store#lookup#abc#user#1',
    ]) {
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), recipientKey }),
        'recipientKey',
        'reserved',
      );
    }
    // Only the exact prefix is reserved.
    expect(
      validateCreateRequest({ ...baseRequest(), recipientKey: 'notification-store' }).recipientKey,
    ).toBe('notification-store');
  });

  it('accepts any other recipient key as opaque text', () => {
    for (const recipientKey of ['team#blue', 'no-kind-at-all', '#', 'user#a#b', '42']) {
      expect(validateCreateRequest({ ...baseRequest(), recipientKey }).recipientKey).toBe(
        recipientKey,
      );
    }
  });

  it('refuses a request that is not a map', () => {
    for (const request of [undefined, null, 'text', 3, [], [baseRequest()], new Map()]) {
      expectValidationError(() => validateCreateRequest(request), 'request', 'invalid_type');
    }
  });

  it('refuses an unknown top-level field without echoing its name', () => {
    const error = expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), surpriseField: 'surprise-value' }),
      'request',
      'unknown_field',
    );
    expect(error.message).not.toContain('surpriseField');
    expect(error.message).not.toContain('surprise-value');
    // The stored-only and store-owned attributes are not request fields either.
    for (const field of ['userId', 'timestamp', 'readAt', 'delivery', 'ttl', 'notificationId']) {
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), [field]: 1 }),
        'request',
        'unknown_field',
      );
    }
  });

  it('never puts a caller value into an error message', () => {
    const secret = 'Zx9-private-content';
    const errors = [
      thrownBy(() => validateCreateRequest({ ...baseRequest(), eventType: secret.repeat(20) })),
      thrownBy(() => validateCreateRequest({ ...baseRequest(), recipientKey: [secret] })),
      thrownBy(() =>
        validateCreateRequest({ ...baseRequest(), recipientKey: `notification-store#${secret}` }),
      ),
      thrownBy(() => validateCreateRequest({ ...baseRequest(), display: { [secret]: 5 } })),
      thrownBy(() =>
        validateCreateRequest({ ...baseRequest(), display: { title: secret.repeat(400) } }),
      ),
      thrownBy(() => personalRecipientKey(secret.repeat(40))),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(NotificationStoreError);
      expect(error.message).not.toContain(secret);
      expect(JSON.stringify({ ...error })).not.toContain(secret);
    }
  });
});

describe('notification record model: display content', () => {
  it('stores a flat text map unchanged, non-ASCII included', () => {
    const display = { title: 'Revue demandée', body: '承認が必要です 🚀', empty: '' };
    const validated = validateCreateRequest({ ...baseRequest(), display });
    expect(validated.display).toEqual(display);
    expect(validated.display).not.toBe(display);
  });

  it('counts the UTF-8 bytes of every field name and value against 4,096', () => {
    const atLimit = { a: 'x'.repeat(4095) };
    expect(validateCreateRequest({ ...baseRequest(), display: atLimit }).display).toEqual(atLimit);
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), display: { a: 'x'.repeat(4096) } }),
      'display',
      'too_long',
    );

    // 2 + 4092 bytes, in 1,365 characters.
    const nonAscii = { é: '日'.repeat(1364) };
    expect(validateCreateRequest({ ...baseRequest(), display: nonAscii }).display).toEqual(
      nonAscii,
    );
    // 3 + 4092 + 1 + 1 = 4,097 bytes spread over two fields.
    expectValidationError(
      () =>
        validateCreateRequest({
          ...baseRequest(),
          display: { 日: '日'.repeat(1364), b: 'c' },
        }),
      'display',
      'too_long',
    );
    // A long field name counts as much as a long value.
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), display: { ['n'.repeat(4096)]: 'v' } }),
      'display',
      'too_long',
    );
  });

  it('refuses display content that is not a flat map from text to text', () => {
    for (const display of [
      'text',
      7,
      true,
      ['a'],
      new Map([['a', 'b']]),
      { title: 1 },
      { title: null },
      { title: { nested: 'x' } },
      { title: ['x'] },
      { '': 'value' },
    ]) {
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), display }),
        'display',
        'invalid_type',
      );
    }
  });

  it('names only the field display, never a display field name or value', () => {
    const error = expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), display: { privateFieldName: 12345 } }),
      'display',
      'invalid_type',
    );
    expect(error.message).toBe('Notification store validation failed: display invalid_type');
  });

  it('leaves display absent when it is omitted, null or empty', () => {
    for (const display of [undefined, null, {}]) {
      expect(validateCreateRequest({ ...baseRequest(), display })).not.toHaveProperty('display');
    }
  });
});

describe('notification record model: recipient key', () => {
  it('builds a personal key from the user ID, unchanged', () => {
    expect(personalRecipientKey('3f1c9a52-0d4e-4b7a-9c11-2a6f0e5d8b40')).toBe(
      'user#3f1c9a52-0d4e-4b7a-9c11-2a6f0e5d8b40',
    );
    expect(personalRecipientKey(' Mixed Case ')).toBe('user# Mixed Case ');
  });

  it('gives two different keys for two different user IDs, also with # inside', () => {
    const ids = ['a', 'a#', 'a#b', '#a', 'user#a', 'A', 'a ', 'notification-store#x'];
    const keys = ids.map(personalRecipientKey);
    expect(new Set(keys).size).toBe(ids.length);
    for (const key of keys) {
      expect(recipientKind(key)).toBe('user');
      expect(isUsableRecipientKey(key)).toBe(true);
    }
  });

  it('refuses a user ID that is missing, not text or too long', () => {
    expectValidationError(() => personalRecipientKey(undefined), 'userId', 'required');
    expectValidationError(() => personalRecipientKey(null), 'userId', 'required');
    expectValidationError(() => personalRecipientKey(''), 'userId', 'required');
    expectValidationError(() => personalRecipientKey(12), 'userId', 'invalid_type');
    expectValidationError(() => personalRecipientKey({}), 'userId', 'invalid_type');
    // `user#` takes 5 of the 512 bytes.
    expect(personalRecipientKey('u'.repeat(507))).toHaveLength(512);
    expectValidationError(() => personalRecipientKey('u'.repeat(508)), 'userId', 'too_long');
    expectValidationError(() => personalRecipientKey('é'.repeat(254)), 'userId', 'too_long');
  });

  it('reads the kind as the text before the first #', () => {
    expect(recipientKind('user#abc')).toBe('user');
    expect(recipientKind('team#blue#green')).toBe('team');
    expect(recipientKind('#abc')).toBe('');
    expect(recipientKind('user')).toBeNull();
    expect(recipientKind('no-separator')).toBeNull();
    expect(recipientKind(undefined)).toBeNull();
    expect(recipientKind(5)).toBeNull();
  });

  it('tells a usable recipient key from one that cannot name a recipient', () => {
    expect(isUsableRecipientKey('user#abc')).toBe(true);
    expect(isUsableRecipientKey('k'.repeat(512))).toBe(true);
    for (const value of [
      undefined,
      null,
      '',
      5,
      {},
      'k'.repeat(513),
      'é'.repeat(257),
      'notification-store#lookup#x#user#1',
      'bad-\uD800',
    ]) {
      expect(isUsableRecipientKey(value)).toBe(false);
    }
  });
});

describe('notification record model: notification ID', () => {
  const pair = { recipientKey: 'user#abc', sourceEventId: 'evt-0001' };

  it('gives the same ID for the same pair and a different ID for another pair', () => {
    const id = deriveNotificationId(pair);
    expect(deriveNotificationId({ ...pair })).toBe(id);
    expect(deriveNotificationId({ ...pair, sourceEventId: 'evt-0002' })).not.toBe(id);
    expect(deriveNotificationId({ ...pair, recipientKey: 'user#abd' })).not.toBe(id);
    // Only the two values count.
    expect(deriveNotificationId({ ...pair, eventType: 'x', projectId: 'p' })).toBe(id);
  });

  it('does not confuse text moved from one value to the other', () => {
    const ids = [
      deriveNotificationId({ recipientKey: 'user#ab', sourceEventId: 'c' }),
      deriveNotificationId({ recipientKey: 'user#a', sourceEventId: 'bc' }),
      deriveNotificationId({ recipientKey: 'user#abc', sourceEventId: '' }),
      deriveNotificationId({ recipientKey: 'c', sourceEventId: 'user#ab' }),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is URL-safe text of 43 characters that reveals neither value', () => {
    const id = deriveNotificationId(pair);
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isNotificationId(id)).toBe(true);
    expect(id).not.toContain('abc');
    expect(id).not.toContain('evt');
  });

  // The ID is the stored identity of a notification: a change of the encoding
  // would break idempotent create for every notification already stored.
  it('keeps the encoding stable', () => {
    expect(deriveNotificationId(pair)).toBe('G0_-WiSqw-zZy3bfx-qi3jBU58UHC3xZoj3LK5PId0c');
    expect(notificationHomeSlot('G0_-WiSqw-zZy3bfx-qi3jBU58UHC3xZoj3LK5PId0c')).toBe(172);
  });

  it('recognises the ID format', () => {
    expect(isNotificationId('a')).toBe(true);
    expect(isNotificationId('A-z_09')).toBe(true);
    expect(isNotificationId('a'.repeat(128))).toBe(true);
    for (const value of [
      '',
      'a'.repeat(129),
      'a#b',
      'a b',
      'a/b',
      'é',
      'a\n',
      5,
      null,
      undefined,
    ]) {
      expect(isNotificationId(value)).toBe(false);
    }
  });

  it('derives a home slot from 0 to 999 from the ID alone', () => {
    const slots = new Set();
    for (let index = 0; index < 200; index += 1) {
      const id = deriveNotificationId({ recipientKey: 'user#abc', sourceEventId: `evt-${index}` });
      const slot = notificationHomeSlot(id);
      expect(Number.isInteger(slot)).toBe(true);
      expect(slot).toBeGreaterThanOrEqual(0);
      expect(slot).toBeLessThan(NOTIFICATION_SLOT_COUNT);
      expect(notificationHomeSlot(id)).toBe(slot);
      slots.add(slot);
    }
    // 200 IDs spread over the slots; a constant slot would defeat the scheme.
    expect(slots.size).toBeGreaterThan(100);
  });
});

describe('notification record model: keys', () => {
  it('builds the record key from the recipient key and the sort value', () => {
    expect(notificationSortValue(1_700_000_000_000, 0)).toBe(1_700_000_000_000_000);
    expect(notificationSortValue(1_700_000_000_000, 999)).toBe(1_700_000_000_000_999);
    expect(notificationRecordKey('user#abc', 1_700_000_000_000_007)).toEqual({
      userId: 'user#abc',
      timestamp: 1_700_000_000_000_007,
    });
  });

  it('builds the lookup key in the reserved key space, bound to the recipient', () => {
    expect(notificationLookupKey({ notificationId: 'ID-1', recipientKey: 'user#abc' })).toEqual({
      userId: 'notification-store#lookup#ID-1#user#abc',
      timestamp: 0,
    });
    expect(notificationLookupKey({ notificationId: 'ID-1', recipientKey: 'user#abd' })).not.toEqual(
      notificationLookupKey({ notificationId: 'ID-1', recipientKey: 'user#abc' }),
    );
  });

  it('builds the retention-setting key in the reserved key space', () => {
    expect(notificationRetentionKey()).toEqual({
      userId: 'notification-store#retention-setting',
      timestamp: 0,
    });
  });

  it('accepts a clock reading only as an integer inside the exact range', () => {
    for (const value of [0, 1, 1_700_000_000_000, T_2100, NOTIFICATION_CREATED_AT_MAX_MS]) {
      expect(isUsableCreatedAt(value)).toBe(true);
    }
    for (const value of [
      -1,
      1.5,
      NOTIFICATION_CREATED_AT_MAX_MS + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1700000000000',
      null,
      undefined,
      new Date(),
      10n,
    ]) {
      expect(isUsableCreatedAt(value)).toBe(false);
    }
  });
});

describe('notification record model: expiry and time-to-live value', () => {
  const createdAt = 1_700_000_000_000;

  it('adds whole days of 86,400,000 ms to the creation time', () => {
    expect(computeExpiresAt(createdAt, 30)).toBe(createdAt + 2_592_000_000);
    expect(computeExpiresAt(createdAt, 7)).toBe(createdAt + 604_800_000);
    expect(computeExpiresAt(createdAt, 60)).toBe(createdAt + 5_184_000_000);
    expect(computeExpiresAt(createdAt, 90)).toBe(createdAt + 7_776_000_000);
  });

  it('writes the time-to-live value in epoch seconds, rounded up', () => {
    expect(computeTtl(1_702_592_000_000)).toBe(1_702_592_000);
    expect(computeTtl(1_702_592_000_001)).toBe(1_702_592_001);
    expect(computeTtl(1_702_592_000_999)).toBe(1_702_592_001);
    // Physical deletion can never come before the stored expiry.
    for (const expiresAt of [1, 999, 1000, 1001, 1_702_592_000_123]) {
      expect(computeTtl(expiresAt) * 1000).toBeGreaterThanOrEqual(expiresAt);
    }
  });

  it('expires a record at the stored expiry, not one millisecond before', () => {
    const record = { createdAt, expiresAt: computeExpiresAt(createdAt, 30) };
    expect(isExpired(record, { now: record.expiresAt - 1, retentionDays: 30 })).toBe(false);
    expect(isExpired(record, { now: record.expiresAt, retentionDays: 30 })).toBe(true);
    expect(isExpired(record, { now: record.expiresAt + 1, retentionDays: 30 })).toBe(true);
    expect(isExpired(record, { now: createdAt, retentionDays: 30 })).toBe(false);
  });

  it('expires a record earlier when the current period is shorter', () => {
    const record = { createdAt, expiresAt: computeExpiresAt(createdAt, 30) };
    const sevenDays = createdAt + 7 * NOTIFICATION_DAY_MS;
    expect(isExpired(record, { now: sevenDays - 1, retentionDays: 7 })).toBe(false);
    expect(isExpired(record, { now: sevenDays, retentionDays: 7 })).toBe(true);
  });

  it('does not extend a record when the current period is longer', () => {
    const record = { createdAt, expiresAt: computeExpiresAt(createdAt, 30) };
    expect(isExpired(record, { now: record.expiresAt - 1, retentionDays: 60 })).toBe(false);
    expect(isExpired(record, { now: record.expiresAt, retentionDays: 60 })).toBe(true);
    expect(isExpired(record, { now: record.expiresAt, retentionDays: 90 })).toBe(true);
  });
});

describe('notification record model: record and lookup entry', () => {
  const createdAt = 1_700_000_000_000;
  const fullRequest = () => ({
    ...baseRequest(),
    projectId: 'project-1',
    intentId: 'intent-1',
    targetId: 'gate-7',
    display: { title: 'Revue demandée', body: '承認が必要です' },
  });
  const build = (request = fullRequest(), retentionDays = 30) => {
    const valid = validateCreateRequest(request);
    return buildNotificationRecord({
      request: valid,
      notificationId: deriveNotificationId(valid),
      createdAt,
      retentionDays,
    });
  };

  it('builds a new record with every agreed field, unread and with no delivery outcome', () => {
    const request = fullRequest();
    expect(build(request)).toEqual({
      recordVersion: 1,
      notificationId: deriveNotificationId(request),
      sourceEventId: 'evt-0001',
      recipientKey: request.recipientKey,
      eventType: 'gate.opened',
      projectId: 'project-1',
      intentId: 'intent-1',
      targetId: 'gate-7',
      createdAt,
      expiresAt: createdAt + 2_592_000_000,
      ttl: Math.ceil((createdAt + 2_592_000_000) / 1000),
      delivery: {},
      display: { title: 'Revue demandée', body: '承認が必要です' },
    });
  });

  it('leaves out what was not supplied', () => {
    const record = build(baseRequest());
    expect(Object.keys(record).toSorted()).toEqual(
      [
        'recordVersion',
        'notificationId',
        'sourceEventId',
        'recipientKey',
        'eventType',
        'createdAt',
        'expiresAt',
        'ttl',
        'delivery',
      ].toSorted(),
    );
    expect(record).not.toHaveProperty('readAt');
    expect(record.delivery).toEqual({});
    expect(Object.values(record)).not.toContain(undefined);
  });

  it('uses the retention period in force for the stored expiry', () => {
    expect(build(fullRequest(), 7).expiresAt).toBe(createdAt + 604_800_000);
    expect(build(fullRequest(), 60).expiresAt).toBe(createdAt + 5_184_000_000);
    expect(build(fullRequest(), 90).expiresAt).toBe(createdAt + 7_776_000_000);
  });

  it('builds the stored item on the existing key and gives the record back without it', () => {
    const record = build();
    const timestamp = notificationSortValue(createdAt, 421);
    const item = buildNotificationItem(record, timestamp);
    expect(item).toEqual({ userId: record.recipientKey, timestamp, ...record });
    expect(isSupportedRecord(item)).toBe(true);
    expect(toNotificationRecord(item)).toEqual(record);
    expect(toNotificationRecord(item)).not.toHaveProperty('userId');
    expect(toNotificationRecord(item)).not.toHaveProperty('timestamp');
  });

  it('builds a lookup entry that points to the record and holds no content', () => {
    const record = build();
    const timestamp = notificationSortValue(createdAt, 421);
    const lookup = buildNotificationLookupEntry(record, timestamp);
    expect(lookup).toEqual({
      userId: `notification-store#lookup#${record.notificationId}#${record.recipientKey}`,
      timestamp: 0,
      recordVersion: 1,
      notificationId: record.notificationId,
      recipientKey: record.recipientKey,
      recordTimestamp: timestamp,
      createdAt,
      expiresAt: record.expiresAt,
      ttl: record.ttl,
    });
    expect(isSupportedLookupEntry(lookup)).toBe(true);
  });

  it('holds every number exactly for a creation time in the year 2100', () => {
    const valid = validateCreateRequest(fullRequest());
    const record = buildNotificationRecord({
      request: valid,
      notificationId: deriveNotificationId(valid),
      createdAt: T_2100,
      retentionDays: 90,
    });
    const timestamp = notificationSortValue(T_2100, 999);
    expect(record.createdAt).toBe(4_102_444_800_000);
    expect(record.expiresAt).toBe(4_110_220_800_000);
    expect(record.ttl).toBe(4_110_220_800);
    expect(timestamp).toBe(4_102_444_800_000_999);
    for (const value of [record.createdAt, record.expiresAt, record.ttl, timestamp]) {
      expect(Number.isSafeInteger(value)).toBe(true);
      expect(value).toBeLessThanOrEqual(9_007_199_254_740_991);
    }
    expect(Math.floor(timestamp / 1000)).toBe(record.createdAt);
  });

  describe('supported items', () => {
    const supportedItem = () => buildNotificationItem(build(), notificationSortValue(createdAt, 5));
    const supportedLookup = () =>
      buildNotificationLookupEntry(build(), notificationSortValue(createdAt, 5));

    it('accepts what the store writes, with and without the optional attributes', () => {
      expect(isSupportedRecord(supportedItem())).toBe(true);
      expect(
        isSupportedRecord(
          buildNotificationItem(build(baseRequest()), notificationSortValue(createdAt, 0)),
        ),
      ).toBe(true);
      expect(isSupportedRecord({ ...supportedItem(), readAt: createdAt + 5 })).toBe(true);
      expect(
        isSupportedRecord({ ...supportedItem(), delivery: { email: { status: 'sent' } } }),
      ).toBe(true);
    });

    it.each([
      ['no record version', { recordVersion: undefined }],
      ['another record version', { recordVersion: 2 }],
      ['a record version as text', { recordVersion: '1' }],
      ['no notification ID', { notificationId: undefined }],
      ['a notification ID outside the format', { notificationId: 'not an id' }],
      ['no source-event ID', { sourceEventId: undefined }],
      ['an empty source-event ID', { sourceEventId: '' }],
      ['no recipient key', { recipientKey: undefined }],
      ['a partition that is not the recipient key', { userId: 'user#someone-else' }],
      ['no event type', { eventType: undefined }],
      ['an event type that is not text', { eventType: 9 }],
      ['no creation time', { createdAt: undefined }],
      ['a creation time as text', { createdAt: '1700000000000' }],
      ['a creation time that is not the sort value / 1000', { createdAt: createdAt + 1 }],
      ['a sort value that is not a number', { timestamp: '1700000000000005' }],
      ['no stored expiry', { expiresAt: undefined }],
      ['a stored expiry that is not an integer', { expiresAt: 1.5 }],
      ['no time-to-live value', { ttl: undefined }],
      ['no delivery map', { delivery: undefined }],
      ['a delivery that is not a map', { delivery: 'sent' }],
      ['an empty optional ID', { projectId: '' }],
      ['an optional ID that is not text', { targetId: 3 }],
      ['a read time that is not a number', { readAt: 'yesterday' }],
      ['display content that is not a map', { display: 'title' }],
    ])('refuses a record with %s', (_label, change) => {
      expect(isSupportedRecord({ ...supportedItem(), ...change })).toBe(false);
    });

    it('refuses what is not an item at all', () => {
      for (const value of [undefined, null, 'text', 1, [], notificationRetentionKey()]) {
        expect(isSupportedRecord(value)).toBe(false);
        expect(isSupportedLookupEntry(value)).toBe(false);
      }
      // A lookup entry is not a record and a record is not a lookup entry.
      expect(isSupportedRecord(supportedLookup())).toBe(false);
      expect(isSupportedLookupEntry(supportedItem())).toBe(false);
    });

    it.each([
      ['another record version', { recordVersion: 2 }],
      ['no notification ID', { notificationId: undefined }],
      ['a notification ID outside the format', { notificationId: 'a#b' }],
      ['no recipient key', { recipientKey: undefined }],
      ['a recipient key that is not text', { recipientKey: 4 }],
      ['no record sort value', { recordTimestamp: undefined }],
      ['a record sort value that is not an integer', { recordTimestamp: 1.5 }],
      ['a record sort value as text', { recordTimestamp: '5' }],
    ])('refuses a lookup entry with %s', (_label, change) => {
      expect(isSupportedLookupEntry({ ...supportedLookup(), ...change })).toBe(false);
    });
  });
});
