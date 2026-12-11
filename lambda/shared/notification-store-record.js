// The record model of the durable notification store: what a notification
// record is, how it is keyed on the existing `notifications` table, and when it
// is expired. It is pure: it reads no table, no clock and no environment, so
// the store and the retention setting share one definition of the record.
//
// This is the stored notification of a recipient. It is not the outbound event
// feed of `notification-events.js`, and neither module depends on the other.
import { createHash } from 'node:crypto';

export const NOTIFICATION_RECORD_VERSION = 1;

// Partition values with this prefix belong to the store (lookup entries, the
// retention setting). A recipient key can never start with it.
export const NOTIFICATION_STORE_RESERVED_PREFIX = 'notification-store#';

export const NOTIFICATION_DISPLAY_MAX_BYTES = 4096;

// The attribute that holds the time-to-live value in epoch seconds. Table
// time-to-live must be enabled on this exact attribute name.
export const NOTIFICATION_TTL_ATTRIBUTE = 'ttl';

// A retention day is elapsed time, not a calendar day.
export const NOTIFICATION_DAY_MS = 86_400_000;

// Sort value = creation time in ms x 1000 + slot, so up to 1,000 records of
// one recipient can share one millisecond and stay ordered by creation time.
export const NOTIFICATION_SLOT_COUNT = 1000;

// The largest creation time whose sort value is still an exact integer.
export const NOTIFICATION_CREATED_AT_MAX_MS = 9_007_199_254_740;

export const NOTIFICATION_STORE_VALIDATION_ERROR = 'NOTIFICATION_STORE_VALIDATION_ERROR';
export const NOTIFICATION_STORE_STORAGE_FAILURE = 'NOTIFICATION_STORE_STORAGE_FAILURE';

const RECIPIENT_KEY_MAX_BYTES = 512;
const PERSONAL_KEY_PREFIX = 'user#';
const NOTIFICATION_ID_FORMAT = /^[A-Za-z0-9_-]{1,128}$/;
const LOOKUP_PREFIX = `${NOTIFICATION_STORE_RESERVED_PREFIX}lookup#`;
const RETENTION_PARTITION = `${NOTIFICATION_STORE_RESERVED_PREFIX}retention-setting`;

const REQUIRED_TEXT_FIELDS = [
  ['recipientKey', RECIPIENT_KEY_MAX_BYTES],
  ['sourceEventId', 512],
  ['eventType', 128],
];
const OPTIONAL_ID_FIELDS = [
  ['projectId', 256],
  ['intentId', 256],
  ['targetId', 256],
];
const REQUEST_FIELDS = new Set([
  ...REQUIRED_TEXT_FIELDS.map(([field]) => field),
  ...OPTIONAL_ID_FIELDS.map(([field]) => field),
  'display',
]);

// Validation errors and storage failures are one error type; `code` tells them
// apart. A message is fixed text plus a known field name and a reason token,
// or an operation name: it never holds a value the caller supplied, so it is
// safe to log.
export class NotificationStoreError extends Error {
  constructor(code, message, { field, reason, operation, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'NotificationStoreError';
    this.code = code;
    if (field !== undefined) this.field = field;
    if (reason !== undefined) this.reason = reason;
    if (operation !== undefined) this.operation = operation;
  }
}

export const notificationValidationError = (field, reason) =>
  new NotificationStoreError(
    NOTIFICATION_STORE_VALIDATION_ERROR,
    `Notification store validation failed: ${field} ${reason}`,
    { field, reason },
  );

export const notificationStorageFailure = (operation, cause) =>
  new NotificationStoreError(
    NOTIFICATION_STORE_STORAGE_FAILURE,
    `Notification store storage failure during ${operation}`,
    { operation, cause },
  );

const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');

// Text that is not well-formed Unicode cannot be stored verbatim (the table
// holds UTF-8), so it is not accepted as text.
const isText = (value) => typeof value === 'string' && value.isWellFormed();

const isMap = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

const checkedText = (value, field, maxBytes) => {
  if (value === undefined || value === null || value === '') {
    throw notificationValidationError(field, 'required');
  }
  if (!isText(value)) throw notificationValidationError(field, 'invalid_type');
  if (utf8Bytes(value) > maxBytes) throw notificationValidationError(field, 'too_long');
  return value;
};

const checkedDisplay = (display) => {
  if (!isMap(display)) throw notificationValidationError('display', 'invalid_type');
  let bytes = 0;
  for (const [name, value] of Object.entries(display)) {
    if (name === '' || !isText(name) || !isText(value)) {
      throw notificationValidationError('display', 'invalid_type');
    }
    bytes += utf8Bytes(name) + utf8Bytes(value);
  }
  if (bytes > NOTIFICATION_DISPLAY_MAX_BYTES) {
    throw notificationValidationError('display', 'too_long');
  }
  return { ...display };
};

export const isNotificationId = (value) =>
  typeof value === 'string' && NOTIFICATION_ID_FORMAT.test(value);

export const isUsableRecipientKey = (value) =>
  isText(value) &&
  value !== '' &&
  utf8Bytes(value) <= RECIPIENT_KEY_MAX_BYTES &&
  !value.startsWith(NOTIFICATION_STORE_RESERVED_PREFIX);

// The personal key of a user. The prefix is fixed and the user ID is appended
// verbatim, so two different user IDs always give two different keys.
export const personalRecipientKey = (userId) => {
  if (userId === undefined || userId === null || userId === '') {
    throw notificationValidationError('userId', 'required');
  }
  if (!isText(userId)) throw notificationValidationError('userId', 'invalid_type');
  const recipientKey = `${PERSONAL_KEY_PREFIX}${userId}`;
  if (utf8Bytes(recipientKey) > RECIPIENT_KEY_MAX_BYTES) {
    throw notificationValidationError('userId', 'too_long');
  }
  return recipientKey;
};

// The kind of a recipient key is the text before its first `#`; `user` marks a
// personal key. A key without `#` has no kind. Keys stay opaque to the store.
export const recipientKind = (recipientKey) => {
  if (typeof recipientKey !== 'string') return null;
  const separator = recipientKey.indexOf('#');
  return separator === -1 ? null : recipientKey.slice(0, separator);
};

// Returns the request with the supplied fields only, values verbatim. Throws a
// validation error before anything is read or written.
export const validateCreateRequest = (request) => {
  if (!isMap(request)) throw notificationValidationError('request', 'invalid_type');
  if (Object.keys(request).some((field) => !REQUEST_FIELDS.has(field))) {
    throw notificationValidationError('request', 'unknown_field');
  }

  const valid = {};
  for (const [field, maxBytes] of REQUIRED_TEXT_FIELDS) {
    valid[field] = checkedText(request[field], field, maxBytes);
  }
  if (valid.recipientKey.startsWith(NOTIFICATION_STORE_RESERVED_PREFIX)) {
    throw notificationValidationError('recipientKey', 'reserved');
  }
  for (const [field, maxBytes] of OPTIONAL_ID_FIELDS) {
    if (request[field] !== undefined && request[field] !== null) {
      valid[field] = checkedText(request[field], field, maxBytes);
    }
  }
  if (request.display !== undefined && request.display !== null) {
    const display = checkedDisplay(request.display);
    if (Object.keys(display).length > 0) valid.display = display;
  }
  return valid;
};

const lengthPrefixed = (text) => {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

// SHA-256 over the two values, each written as a 4-byte big-endian byte length
// followed by its UTF-8 bytes, as base64url (43 characters). The length prefix
// keeps ('ab', 'c') and ('a', 'bc') apart. The ID carries no time and does not
// reveal its inputs. Changing this encoding would break idempotent create for
// every notification already stored.
export const deriveNotificationId = ({ recipientKey, sourceEventId }) =>
  createHash('sha256')
    .update(lengthPrefixed(recipientKey))
    .update(lengthPrefixed(sourceEventId))
    .digest('base64url');

// The slot a create tries first: the first 4 bytes of the SHA-256 of the
// notification ID, read as an unsigned big-endian integer, modulo 1000. It
// spreads the records of one millisecond over the slots.
export const notificationHomeSlot = (notificationId) =>
  createHash('sha256').update(notificationId, 'utf8').digest().readUInt32BE(0) %
  NOTIFICATION_SLOT_COUNT;

export const notificationSortValue = (createdAt, slot) =>
  createdAt * NOTIFICATION_SLOT_COUNT + slot;

export const isUsableCreatedAt = (value) =>
  Number.isInteger(value) && value >= 0 && value <= NOTIFICATION_CREATED_AT_MAX_MS;

export const notificationRecordKey = (recipientKey, timestamp) => ({
  userId: recipientKey,
  timestamp,
});

// The requested recipient key is part of the lookup key, so the ID of one
// recipient finds nothing when it is read for another. A notification ID holds
// no `#`, so the two parts cannot run into each other.
export const notificationLookupKey = ({ notificationId, recipientKey }) => ({
  userId: `${LOOKUP_PREFIX}${notificationId}#${recipientKey}`,
  timestamp: 0,
});

export const notificationRetentionKey = () => ({ userId: RETENTION_PARTITION, timestamp: 0 });

export const computeExpiresAt = (createdAt, retentionDays) =>
  createdAt + retentionDays * NOTIFICATION_DAY_MS;

// Rounded up, so physical deletion can never come before the stored expiry.
export const computeTtl = (expiresAt) => Math.ceil(expiresAt / 1000);

// Expired from the earlier of the stored expiry and the creation time plus the
// retention period in force now. Shortening the period hides records at once;
// lengthening it never extends a record past its stored expiry.
export const isExpired = (record, { now, retentionDays }) =>
  now >= Math.min(record.expiresAt, computeExpiresAt(record.createdAt, retentionDays));

// `request` is the result of validateCreateRequest. The record is what a caller
// receives: every stored attribute except the key attributes.
export const buildNotificationRecord = ({ request, notificationId, createdAt, retentionDays }) => {
  const expiresAt = computeExpiresAt(createdAt, retentionDays);
  const record = {
    recordVersion: NOTIFICATION_RECORD_VERSION,
    notificationId,
    sourceEventId: request.sourceEventId,
    recipientKey: request.recipientKey,
    eventType: request.eventType,
  };
  for (const [field] of OPTIONAL_ID_FIELDS) {
    if (request[field] !== undefined) record[field] = request[field];
  }
  record.createdAt = createdAt;
  record.expiresAt = expiresAt;
  record[NOTIFICATION_TTL_ATTRIBUTE] = computeTtl(expiresAt);
  record.delivery = {};
  if (request.display !== undefined) record.display = { ...request.display };
  return record;
};

export const buildNotificationItem = (record, timestamp) => ({
  ...notificationRecordKey(record.recipientKey, timestamp),
  ...record,
});

// The identity of a notification, written together with its record. It holds
// no content: only what is needed to find the record and to expire with it.
export const buildNotificationLookupEntry = (record, recordTimestamp) => ({
  ...notificationLookupKey(record),
  recordVersion: NOTIFICATION_RECORD_VERSION,
  notificationId: record.notificationId,
  recipientKey: record.recipientKey,
  recordTimestamp,
  createdAt: record.createdAt,
  expiresAt: record.expiresAt,
  [NOTIFICATION_TTL_ATTRIBUTE]: record[NOTIFICATION_TTL_ATTRIBUTE],
});

export const toNotificationRecord = (item) => {
  const record = { ...item };
  delete record.userId;
  delete record.timestamp;
  return record;
};

const isNonEmptyText = (value) => typeof value === 'string' && value !== '';

// An item that is not a supported record is ignored and left untouched by
// every operation; it is never an error.
export const isSupportedRecord = (item) =>
  isMap(item) &&
  item.recordVersion === NOTIFICATION_RECORD_VERSION &&
  isNotificationId(item.notificationId) &&
  isNonEmptyText(item.sourceEventId) &&
  isNonEmptyText(item.recipientKey) &&
  item.userId === item.recipientKey &&
  isNonEmptyText(item.eventType) &&
  isCount(item.createdAt) &&
  isCount(item.timestamp) &&
  Math.floor(item.timestamp / NOTIFICATION_SLOT_COUNT) === item.createdAt &&
  isCount(item.expiresAt) &&
  isCount(item[NOTIFICATION_TTL_ATTRIBUTE]) &&
  isMap(item.delivery) &&
  OPTIONAL_ID_FIELDS.every(([field]) => item[field] === undefined || isNonEmptyText(item[field])) &&
  (item.readAt === undefined || isCount(item.readAt)) &&
  (item.display === undefined || isMap(item.display));

export const isSupportedLookupEntry = (item) =>
  isMap(item) &&
  item.recordVersion === NOTIFICATION_RECORD_VERSION &&
  isNotificationId(item.notificationId) &&
  isNonEmptyText(item.recipientKey) &&
  isCount(item.recordTimestamp);
