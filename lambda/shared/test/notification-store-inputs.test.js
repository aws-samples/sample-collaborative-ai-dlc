// The cursor of the notification listing. The page size, the delivery channel
// and the delivery outcome are checked through the store, in
// notification-store-list.test.js and notification-store-updates.test.js.
import { describe, expect, it } from 'vitest';
import {
  decodeNotificationCursor,
  encodeNotificationCursor,
} from '../notification-store-inputs.js';
import { deriveNotificationId } from '../notification-store-record.js';

describe('notification cursor', () => {
  const notificationId = deriveNotificationId({ recipientKey: 'user#1', sourceEventId: 'e-1' });

  it.each([0, 1, 1_800_000_000_123, Number.MAX_SAFE_INTEGER])(
    'gives back the place it was built from, for a creation time of %i',
    (createdAt) => {
      const cursor = encodeNotificationCursor({ createdAt, notificationId });

      expect(cursor).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(decodeNotificationCursor(cursor)).toEqual({ createdAt, notificationId });
    },
  );

  it('holds the creation time and the ID of a record and nothing else', () => {
    const record = {
      recipientKey: 'user#1',
      notificationId,
      createdAt: 1_800_000_000_123,
      display: { title: 'x' },
    };

    expect(encodeNotificationCursor(record)).toBe(`1800000000123.${notificationId}`);
  });

  it.each([
    '',
    '.',
    '1800000000123',
    `.${notificationId}`,
    `1800000000123.${notificationId}.x`,
    `-1.${notificationId}`,
    `1.5.${notificationId}`,
    `1e3.${notificationId}`,
    ` 1.${notificationId}`,
    `9007199254740992.${notificationId}`,
    '1800000000123.not an id',
    `1800000000123.${'x'.repeat(129)}`,
  ])('refuses %j without putting it in the error', (cursor) => {
    expect(() => decodeNotificationCursor(cursor)).toThrow(
      expect.objectContaining({
        field: 'cursor',
        reason: 'invalid',
        message: 'Notification store validation failed: cursor invalid',
      }),
    );
  });
});
