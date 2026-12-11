// The input checks of the listing and of the delivery update, and the cursor of
// the listing. All of it is pure: no table, no clock.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_CHANNEL_MAX_LENGTH,
  NOTIFICATION_CURSOR_MAX_LENGTH,
  NOTIFICATION_DELIVERY_STATUSES,
  NOTIFICATION_PAGE_SIZE_MAX,
  decodeNotificationCursor,
  encodeNotificationCursor,
  validateDeliveryChannel,
  validateDeliveryOutcome,
  validatePageSize,
} from '../notification-store-inputs.js';
import {
  NOTIFICATION_STORE_VALIDATION_ERROR,
  NotificationStoreError,
} from '../notification-store-record.js';

const RECIPIENT = 'user#7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OTHER = 'user#0f8fad5b-d9cb-469f-a165-70867728950e';
const POSITION = 1_800_000_000_123_456;

const refusalOf = (action) => {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
};

const expectRefused = (action, field, reason) => {
  const error = refusalOf(action);
  expect(error).toBeInstanceOf(NotificationStoreError);
  expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
  expect(error).not.toHaveProperty('operation');
  return error;
};

// A cursor put together outside the store, from the layout the store uses.
const cursorBytes = ({ version = 1, position = POSITION, recipientKey = RECIPIENT } = {}) => {
  const bytes = Buffer.alloc(41);
  bytes.writeUInt8(version, 0);
  bytes.writeBigUInt64BE(BigInt(position), 1);
  createHash('sha256').update(recipientKey, 'utf8').digest().copy(bytes, 9);
  return bytes;
};
const builtCursor = (parts) => cursorBytes(parts).toString('base64url');

describe('notification page size', () => {
  it('has a documented maximum of 100', () => {
    expect(NOTIFICATION_PAGE_SIZE_MAX).toBe(100);
  });

  it.each([1, 3, 100])('accepts %s', (pageSize) => {
    expect(validatePageSize(pageSize)).toBe(pageSize);
  });

  it.each([
    ['no page size', undefined, 'required'],
    ['null', null, 'required'],
    ['text', '3', 'invalid_type'],
    ['a boolean', true, 'invalid_type'],
    ['a big integer', 3n, 'invalid_type'],
    ['a map', { size: 3 }, 'invalid_type'],
    ['2.5', 2.5, 'not_integer'],
    ['not-a-number', Number.NaN, 'not_integer'],
    ['infinity', Number.POSITIVE_INFINITY, 'not_integer'],
    ['negative infinity', Number.NEGATIVE_INFINITY, 'not_integer'],
    ['0', 0, 'out_of_range'],
    ['a negative number', -1, 'out_of_range'],
    ['101', 101, 'out_of_range'],
    ['a very large number', 1e9, 'out_of_range'],
  ])('refuses %s', (_label, pageSize, reason) => {
    expectRefused(() => validatePageSize(pageSize), 'pageSize', reason);
  });
});

describe('notification cursor', () => {
  it.each([0, 1, POSITION, Number.MAX_SAFE_INTEGER])(
    'gives back position %s for the recipient it was issued for',
    (position) => {
      const cursor = encodeNotificationCursor({ recipientKey: RECIPIENT, position });
      expect(decodeNotificationCursor(cursor, RECIPIENT)).toBe(position);
    },
  );

  it('gives the same text for the same content, and another text for other content', () => {
    const cursor = encodeNotificationCursor({ recipientKey: RECIPIENT, position: POSITION });
    expect(encodeNotificationCursor({ recipientKey: RECIPIENT, position: POSITION })).toBe(cursor);
    expect(encodeNotificationCursor({ recipientKey: RECIPIENT, position: POSITION + 1 })).not.toBe(
      cursor,
    );
    expect(encodeNotificationCursor({ recipientKey: OTHER, position: POSITION })).not.toBe(cursor);
  });

  it('is URL-safe text within the documented length', () => {
    expect(NOTIFICATION_CURSOR_MAX_LENGTH).toBe(256);
    for (const recipientKey of [RECIPIENT, 'team#ünï', `user#${'u'.repeat(507)}`]) {
      const cursor = encodeNotificationCursor({ recipientKey, position: POSITION });
      expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(cursor).toHaveLength(55);
      expect(cursor.length).toBeLessThanOrEqual(NOTIFICATION_CURSOR_MAX_LENGTH);
    }
  });

  it('holds a version, a position and a digest of the recipient key, and nothing else', () => {
    const cursor = encodeNotificationCursor({ recipientKey: RECIPIENT, position: POSITION });
    const bytes = Buffer.from(cursor, 'base64url');

    expect(bytes).toHaveLength(1 + 8 + 32);
    expect(bytes.readUInt8(0)).toBe(1);
    expect(bytes.readBigUInt64BE(1)).toBe(BigInt(POSITION));
    expect(bytes.subarray(9)).toEqual(createHash('sha256').update(RECIPIENT, 'utf8').digest());
    // The recipient key is not in the cursor in clear.
    expect(bytes.toString('latin1')).not.toContain('7c9e6679');
    expect(cursor).toBe(builtCursor());
  });

  it('accepts a well-formed cursor built outside the store for the same recipient only', () => {
    const cursor = builtCursor({ position: 42 });

    expect(decodeNotificationCursor(cursor, RECIPIENT)).toBe(42);
    expectRefused(() => decodeNotificationCursor(cursor, OTHER), 'cursor', 'not_issued');
  });

  it.each([
    ['a number', 42],
    ['a map', { position: 42 }],
    ['a list', ['x']],
    ['a boolean', true],
  ])('refuses %s as not text', (_label, cursor) => {
    expectRefused(() => decodeNotificationCursor(cursor, RECIPIENT), 'cursor', 'invalid_type');
  });

  it.each([
    ['an empty text', ''],
    ['text that is no cursor', 'not-a-cursor'],
    ['text with characters outside the alphabet', `${builtCursor().slice(0, 54)}!`],
    ['text of more than 256 characters', 'A'.repeat(257)],
    ['a cursor with a character added', `${builtCursor()}A`],
    ['a cursor with a character removed', builtCursor().slice(0, 54)],
    ['a cursor with padding', `${builtCursor()}=`],
    ['a cursor in the base64 alphabet that is not URL-safe', cursorBytes().toString('base64')],
    ['a cursor of version 0', builtCursor({ version: 0 })],
    ['a cursor of version 2', builtCursor({ version: 2 })],
    [
      'a position above the largest sort value',
      builtCursor({ position: BigInt(Number.MAX_SAFE_INTEGER) + 1n }),
    ],
    ['a cursor of another recipient', builtCursor({ recipientKey: OTHER })],
    ['fewer bytes than a cursor', cursorBytes().subarray(0, 40).toString('base64url')],
    [
      'more bytes than a cursor',
      Buffer.concat([cursorBytes(), Buffer.from([0])]).toString('base64url'),
    ],
  ])('refuses %s as not issued', (_label, cursor) => {
    expectRefused(() => decodeNotificationCursor(cursor, RECIPIENT), 'cursor', 'not_issued');
  });

  it('refuses a text that decodes to an issued cursor but is not the text the store writes', () => {
    const cursor = builtCursor();
    // 41 bytes leave two unused bits in the last character: another last
    // character can decode to the same bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const twins = [...alphabet]
      .map((last) => `${cursor.slice(0, 54)}${last}`)
      .filter((text) => text !== cursor && Buffer.from(text, 'base64url').equals(cursorBytes()));

    expect(twins).toHaveLength(3);
    for (const twin of twins) {
      expectRefused(() => decodeNotificationCursor(twin, RECIPIENT), 'cursor', 'not_issued');
    }
  });

  it.each([
    ['no recipient key', undefined],
    ['a recipient key that is not text', 42],
    ['an empty recipient key', ''],
    ['a recipient key in the reserved key space', 'notification-store#retention-setting'],
    ['a recipient key that is too long', `user#${'u'.repeat(508)}`],
  ])('refuses every cursor for %s', (_label, recipientKey) => {
    expectRefused(
      () => decodeNotificationCursor(builtCursor(), recipientKey),
      'cursor',
      'not_issued',
    );
  });

  it('puts neither the cursor nor the recipient key in the error', () => {
    const error = expectRefused(
      () => decodeNotificationCursor(builtCursor({ recipientKey: OTHER }), RECIPIENT),
      'cursor',
      'not_issued',
    );
    expect(error.message).toBe('Notification store validation failed: cursor not_issued');
    const text = [error.message, String(error), error.stack, JSON.stringify(error)].join('\n');
    expect(text).not.toContain(builtCursor({ recipientKey: OTHER }));
    expect(text).not.toContain(RECIPIENT);
    expect(text).not.toContain(OTHER);
  });
});

describe('delivery channel', () => {
  it('allows names of at most 64 characters', () => {
    expect(NOTIFICATION_CHANNEL_MAX_LENGTH).toBe(64);
  });

  it.each([
    ['one letter', 'a'],
    ['a word', 'email'],
    ['a name with a hyphen', 'in-app'],
    ['a name with an underscore', 'web_push'],
    ['a name with digits', 'sms2'],
    ['a name that ends with a hyphen', 'push-'],
    ['a name of 64 characters', `c${'9'.repeat(63)}`],
  ])('accepts %s and returns it unchanged', (_label, channel) => {
    expect(validateDeliveryChannel(channel)).toBe(channel);
  });

  it.each([
    ['an absent channel', undefined, 'required'],
    ['a null channel', null, 'required'],
    ['an empty channel', '', 'required'],
    ['a number', 7, 'invalid_type'],
    ['a list', ['email'], 'invalid_type'],
    ['a map', { name: 'email' }, 'invalid_type'],
    ['a text object', new String('email'), 'invalid_type'],
    ['65 characters', `c${'a'.repeat(64)}`, 'too_long'],
    ['65 characters that are not allowed either', 'É'.repeat(65), 'too_long'],
    ['an upper-case letter', 'Email', 'not_allowed'],
    ['an upper-case letter inside', 'inApp', 'not_allowed'],
    ['a first character that is a digit', '2fa', 'not_allowed'],
    ['a first character that is a hyphen', '-email', 'not_allowed'],
    ['a first character that is an underscore', '_email', 'not_allowed'],
    ['a space', 'in app', 'not_allowed'],
    ['a dot', 'in.app', 'not_allowed'],
    ['a hash', 'email#1', 'not_allowed'],
    ['a letter outside a to z', 'émail', 'not_allowed'],
    ['a line break at the end', 'email\n', 'not_allowed'],
    ['the name of an expression placeholder', '#channel', 'not_allowed'],
  ])('refuses %s', (_label, channel, reason) => {
    expectRefused(() => validateDeliveryChannel(channel), 'channel', reason);
  });

  it('does not put the channel in the error', () => {
    const error = expectRefused(
      () => validateDeliveryChannel('Secret Channel'),
      'channel',
      'not_allowed',
    );
    expect(error.message).toBe('Notification store validation failed: channel not_allowed');
    const text = [error.message, String(error), error.stack, JSON.stringify(error)].join('\n');
    expect(text).not.toContain('Secret Channel');
  });
});

describe('delivery outcome', () => {
  it('knows two statuses', () => {
    expect(NOTIFICATION_DELIVERY_STATUSES).toEqual(['sent', 'failed']);
    expect(Object.isFrozen(NOTIFICATION_DELIVERY_STATUSES)).toBe(true);
  });

  it.each(['sent', 'failed'])('accepts the status %s and returns it', (status) => {
    expect(validateDeliveryOutcome({ status })).toBe(status);
    expect(validateDeliveryOutcome(Object.assign(Object.create(null), { status }))).toBe(status);
  });

  it.each([
    ['an absent outcome', undefined, 'outcome', 'required'],
    ['a null outcome', null, 'outcome', 'required'],
    ['a text', 'sent', 'outcome', 'invalid_type'],
    ['a number', 1, 'outcome', 'invalid_type'],
    ['a list', ['sent'], 'outcome', 'invalid_type'],
    ['an object that is not a plain map', new Map([['status', 'sent']]), 'outcome', 'invalid_type'],
    ['an error detail', { status: 'failed', error: 'mailbox full' }, 'outcome', 'unknown_field'],
    ['a time of its own', { status: 'sent', updatedAt: 1 }, 'outcome', 'unknown_field'],
    ['another field only', { state: 'sent' }, 'outcome', 'unknown_field'],
    [
      'a field named by a symbol',
      { status: 'sent', [Symbol('detail')]: 'x' },
      'outcome',
      'unknown_field',
    ],
    ['no status', {}, 'status', 'required'],
    ['a null status', { status: null }, 'status', 'required'],
    ['a status that is a number', { status: 1 }, 'status', 'invalid_type'],
    ['a status that is a truth value', { status: true }, 'status', 'invalid_type'],
    ['a status that is a list', { status: ['sent'] }, 'status', 'invalid_type'],
    ['an empty status', { status: '' }, 'status', 'not_allowed'],
    ['another status', { status: 'delivered' }, 'status', 'not_allowed'],
    ['a status in upper case', { status: 'SENT' }, 'status', 'not_allowed'],
    ['a status with a space', { status: 'sent ' }, 'status', 'not_allowed'],
  ])('refuses %s', (_label, outcome, field, reason) => {
    expectRefused(() => validateDeliveryOutcome(outcome), field, reason);
  });

  it('does not put a value of the outcome in the error', () => {
    const error = expectRefused(
      () => validateDeliveryOutcome({ status: 'failed', error: 'Mailbox of Ana is full' }),
      'outcome',
      'unknown_field',
    );
    const refusedStatus = expectRefused(
      () => validateDeliveryOutcome({ status: 'Ana did not answer' }),
      'status',
      'not_allowed',
    );
    for (const each of [error, refusedStatus]) {
      const text = [each.message, String(each), each.stack, JSON.stringify(each)].join('\n');
      expect(text).not.toContain('Ana');
    }
  });
});
