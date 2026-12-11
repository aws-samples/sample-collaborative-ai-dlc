// The record model of the notification store: what a create request may hold,
// how the notification ID is derived, and how a stored item is built. Pure
// functions; no table.
import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_STORE_STORAGE_FAILURE,
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
  buildNotificationItem,
  computeExpiresAt,
  computeTtl,
  deriveNotificationId,
  isExpired,
  isNotificationId,
  isNotificationRetentionDays,
  isUsableRecipientKey,
  notificationStorageFailure,
  personalRecipientKey,
  toNotificationRecord,
  validateCreateRequest,
} from '../notification-store-record.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_123;

const baseRequest = () => ({
  recipientKey: 'user#3f1c9a52-0d4e-4b7a-9c11-2a6f0e5d8b40',
  sourceEventId: 'gate.pending#task-42',
  eventType: 'gate.pending',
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

describe('notification record model: create request', () => {
  it('accepts the three required fields alone, and every field verbatim', () => {
    expect(validateCreateRequest(baseRequest())).toEqual(baseRequest());

    const full = {
      ...baseRequest(),
      projectId: ' space 1 ',
      intentId: 'intent-1',
      target: { humanTaskId: 'task-42' },
      display: { title: 'Frage wartet', body: '検証をお願いします' },
    };
    expect(validateCreateRequest(full)).toEqual(full);
  });

  it('leaves out an optional field that is absent, null or an empty map', () => {
    const request = {
      ...baseRequest(),
      projectId: null,
      intentId: undefined,
      target: {},
      display: null,
    };

    expect(validateCreateRequest(request)).toEqual(baseRequest());
  });

  it.each(['recipientKey', 'sourceEventId', 'eventType'])('requires %s as text', (field) => {
    for (const missing of [undefined, null, '']) {
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), [field]: missing }),
        field,
        'required',
      );
    }
    for (const wrong of [42, {}, ['x'], '\uD800']) {
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), [field]: wrong }),
        field,
        'invalid_type',
      );
    }
  });

  it.each([
    ['recipientKey', 512],
    ['sourceEventId', 512],
    ['eventType', 128],
    ['projectId', 256],
    ['intentId', 256],
  ])('limits %s to %i bytes of UTF-8', (field, limit) => {
    // Two bytes each, so the limit is in bytes and not in characters.
    const fits = 'é'.repeat(limit / 2);
    expect(validateCreateRequest({ ...baseRequest(), [field]: fits })[field]).toBe(fits);
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), [field]: `${fits}x` }),
      field,
      'too_long',
    );
  });

  it.each([
    ['target', 1024],
    ['display', 4096],
  ])('takes %s as a flat map of text of at most %i bytes', (field, limit) => {
    const fits = { title: 'é'.repeat(Math.floor((limit - 5) / 2)) };
    expect(validateCreateRequest({ ...baseRequest(), [field]: fits })[field]).toEqual(fits);
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), [field]: { ...fits, a: 'bc' } }),
      field,
      'too_long',
    );
    for (const wrong of [
      'text',
      ['a'],
      { nested: { a: 'b' } },
      { count: 3 },
      { '': 'x' },
      new Map(),
    ]) {
      expectValidationError(
        () => validateCreateRequest({ ...baseRequest(), [field]: wrong }),
        field,
        'invalid_type',
      );
    }
  });

  it('refuses a request that is not a map or that holds an unknown field', () => {
    for (const wrong of [undefined, null, 'text', [baseRequest()]]) {
      expectValidationError(() => validateCreateRequest(wrong), 'request', 'invalid_type');
    }
    expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), readAt: T0 }),
      'request',
      'unknown_field',
    );
  });

  it('never puts a caller value into an error', () => {
    const error = expectValidationError(
      () => validateCreateRequest({ ...baseRequest(), 'SECRET-FIELD': 'SECRET-VALUE' }),
      'request',
      'unknown_field',
    );
    expect(error.message).toBe('Notification store validation failed: request unknown_field');
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain('SECRET');

    const cause = new Error('SECRET-VALUE');
    const failure = notificationStorageFailure('create', cause);
    expect(failure).toMatchObject({
      code: NOTIFICATION_STORE_STORAGE_FAILURE,
      operation: 'create',
    });
    expect(failure.message).toBe('Notification store storage failure during create');
    expect(failure.cause).toBe(cause);
  });
});

describe('notification record model: recipient key', () => {
  it('builds the personal key of a user from the user ID, unchanged', () => {
    expect(personalRecipientKey('3f1c9a52')).toBe('user#3f1c9a52');
    expect(personalRecipientKey('a#b')).not.toBe(personalRecipientKey('a'));
    expectValidationError(() => personalRecipientKey(''), 'userId', 'required');
    expectValidationError(() => personalRecipientKey(42), 'userId', 'invalid_type');
    expectValidationError(() => personalRecipientKey('u'.repeat(508)), 'userId', 'too_long');
  });

  it('takes any text of at most 512 bytes as a recipient key', () => {
    for (const key of ['user#1', 'team#platform', 'x', 'u'.repeat(512)]) {
      expect(isUsableRecipientKey(key)).toBe(true);
    }
    for (const key of [undefined, null, '', 42, 'u'.repeat(513), '\uD800']) {
      expect(isUsableRecipientKey(key)).toBe(false);
    }
  });
});

describe('notification record model: notification ID', () => {
  const pair = { recipientKey: 'user#1', sourceEventId: 'gate.pending#task-42' };

  it('gives the same ID for the same recipient and source event, and another ID for another pair', () => {
    expect(deriveNotificationId(pair)).toBe(deriveNotificationId({ ...pair }));
    expect(deriveNotificationId({ ...pair, recipientKey: 'user#2' })).not.toBe(
      deriveNotificationId(pair),
    );
    expect(deriveNotificationId({ ...pair, sourceEventId: 'gate.answered#task-42' })).not.toBe(
      deriveNotificationId(pair),
    );
    // Text moved from one value to the other is another pair.
    expect(deriveNotificationId({ recipientKey: 'ab', sourceEventId: 'c' })).not.toBe(
      deriveNotificationId({ recipientKey: 'a', sourceEventId: 'bc' }),
    );
  });

  it('keeps the encoding stable: URL-safe text of 43 characters', () => {
    // A change of this value would break idempotent create for stored records.
    expect(deriveNotificationId(pair)).toBe('5ejGALMqKxuYqpcyEw7GRzWbn-ndxKoYYx2EXBx_tGk');
    expect(isNotificationId(deriveNotificationId(pair))).toBe(true);
    for (const wrong of [undefined, '', 'a b', 'a.b', 'a#b', 'x'.repeat(129), 42]) {
      expect(isNotificationId(wrong)).toBe(false);
    }
  });
});

describe('notification record model: expiry and stored item', () => {
  it('adds whole days to the creation time and rounds the time-to-live value up', () => {
    expect(computeExpiresAt(T0, 30)).toBe(T0 + 30 * DAY);
    expect(computeTtl(1_800_000_000_000)).toBe(1_800_000_000);
    expect(computeTtl(1_800_000_000_001)).toBe(1_800_000_001);
    expect(isExpired({ expiresAt: T0 }, T0 - 1)).toBe(false);
    expect(isExpired({ expiresAt: T0 }, T0)).toBe(true);
  });

  it('takes a retention period of 7 to 90 whole days', () => {
    for (const days of [7, 30, 90]) expect(isNotificationRetentionDays(days)).toBe(true);
    for (const days of [6, 91, 30.5, '30', null, undefined, Number.NaN]) {
      expect(isNotificationRetentionDays(days)).toBe(false);
    }
  });

  it('builds an unread item with its own expiry, and returns it as a record without its place in the unread index', () => {
    const request = { ...baseRequest(), target: { humanTaskId: 'task-42' } };

    const item = buildNotificationItem({ request, createdAt: T0, retentionDays: 7 });

    expect(item).toEqual({
      ...request,
      notificationId: deriveNotificationId(request),
      recordVersion: 1,
      createdAt: T0,
      unreadCreatedAt: T0,
      expiresAt: T0 + 7 * DAY,
      ttl: Math.ceil((T0 + 7 * DAY) / 1000),
      delivery: {},
    });
    const record = toNotificationRecord(item);
    expect(record).toEqual({ ...item, unreadCreatedAt: undefined });
    expect(Object.hasOwn(record, 'unreadCreatedAt')).toBe(false);
    expect(item.unreadCreatedAt).toBe(T0);
  });
});
