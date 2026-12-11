// Input checks of the notification listing and of the notification updates,
// and the cursor of the listing. Pure: no table and no clock. See "DynamoDB
// notification store" in docs/concepts/data-model.md.
import { createHash } from 'node:crypto';
import { isUsableRecipientKey, notificationValidationError } from './notification-store-record.js';

export const NOTIFICATION_PAGE_SIZE_MAX = 100;
export const NOTIFICATION_CURSOR_MAX_LENGTH = 256;

const CURSOR_VERSION = 1;
const CURSOR_POSITION_OFFSET = 1;
const CURSOR_BINDING_OFFSET = 9;
const CURSOR_BYTES = 41;
const CURSOR_ALPHABET = /^[A-Za-z0-9_-]+$/;

export const validatePageSize = (pageSize) => {
  if (pageSize === undefined || pageSize === null) {
    throw notificationValidationError('pageSize', 'required');
  }
  if (typeof pageSize !== 'number') throw notificationValidationError('pageSize', 'invalid_type');
  if (!Number.isInteger(pageSize)) throw notificationValidationError('pageSize', 'not_integer');
  if (pageSize < 1 || pageSize > NOTIFICATION_PAGE_SIZE_MAX) {
    throw notificationValidationError('pageSize', 'out_of_range');
  }
  return pageSize;
};

// One version byte, the position as eight bytes, then a SHA-256 digest of the
// recipient key. The digest binds the cursor to one recipient without holding
// the key in clear. It is not a signature: the listing reads only the partition
// of the recipient key of the call, whatever the cursor holds.
export const encodeNotificationCursor = ({ recipientKey, position }) => {
  const bytes = Buffer.alloc(CURSOR_BYTES);
  bytes.writeUInt8(CURSOR_VERSION, 0);
  bytes.writeBigUInt64BE(BigInt(position), CURSOR_POSITION_OFFSET);
  createHash('sha256').update(recipientKey, 'utf8').digest().copy(bytes, CURSOR_BINDING_OFFSET);
  return bytes.toString('base64url');
};

const cursorPosition = (cursor) => {
  if (cursor.length === 0 || cursor.length > NOTIFICATION_CURSOR_MAX_LENGTH) return undefined;
  if (!CURSOR_ALPHABET.test(cursor)) return undefined;
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.length !== CURSOR_BYTES || bytes.readUInt8(0) !== CURSOR_VERSION) return undefined;
  const position = bytes.readBigUInt64BE(CURSOR_POSITION_OFFSET);
  return position <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(position) : undefined;
};

// Returns the position of a cursor the store could have issued for this
// recipient key. Encoding the position again checks the binding and that the
// text is exactly the one the store writes.
export const decodeNotificationCursor = (cursor, recipientKey) => {
  if (typeof cursor !== 'string') throw notificationValidationError('cursor', 'invalid_type');
  const position = cursorPosition(cursor);
  if (
    position === undefined ||
    !isUsableRecipientKey(recipientKey) ||
    encodeNotificationCursor({ recipientKey, position }) !== cursor
  ) {
    throw notificationValidationError('cursor', 'not_issued');
  }
  return position;
};

// The store keeps no list of channels: any name of this form is a channel. The
// form leaves no character that has a meaning in an update expression.
export const NOTIFICATION_CHANNEL_MAX_LENGTH = 64;
const CHANNEL_FORM = /^[a-z][a-z0-9_-]*$/;

export const NOTIFICATION_DELIVERY_STATUSES = Object.freeze(['sent', 'failed']);

export const validateDeliveryChannel = (channel) => {
  if (channel === undefined || channel === null || channel === '') {
    throw notificationValidationError('channel', 'required');
  }
  if (typeof channel !== 'string') throw notificationValidationError('channel', 'invalid_type');
  if (channel.length > NOTIFICATION_CHANNEL_MAX_LENGTH) {
    throw notificationValidationError('channel', 'too_long');
  }
  if (!CHANNEL_FORM.test(channel)) throw notificationValidationError('channel', 'not_allowed');
  return channel;
};

const isMap = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

// Returns the status of an outcome. An outcome holds a status and nothing
// else, so that no detail of a failed attempt, which could name a person, is
// stored with a notification.
export const validateDeliveryOutcome = (outcome) => {
  if (outcome === undefined || outcome === null) {
    throw notificationValidationError('outcome', 'required');
  }
  if (!isMap(outcome)) throw notificationValidationError('outcome', 'invalid_type');
  if (Reflect.ownKeys(outcome).some((field) => field !== 'status')) {
    throw notificationValidationError('outcome', 'unknown_field');
  }
  const { status } = outcome;
  if (status === undefined || status === null) {
    throw notificationValidationError('status', 'required');
  }
  if (typeof status !== 'string') throw notificationValidationError('status', 'invalid_type');
  if (!NOTIFICATION_DELIVERY_STATUSES.includes(status)) {
    throw notificationValidationError('status', 'not_allowed');
  }
  return status;
};
