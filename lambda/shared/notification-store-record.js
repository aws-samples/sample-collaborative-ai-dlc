// The record model of the durable notification store: what a notification
// record is, how it is keyed on the notification store table, and when it is
// expired. It is pure: it reads no table, no clock and no environment.
//
// This is the stored notification of a recipient. It is not the outbound event
// feed of `notification-events.js`, and neither module depends on the other.
import { createHash } from 'node:crypto';

export const NOTIFICATION_RECORD_VERSION = 1;

// The names the table definition must use: the key, the two local secondary
// indexes and the time-to-live attribute. The table is
// `aws_dynamodb_table.notification_store` in terraform/modules/data/dynamodb;
// scripts/test/terraform-hardening.test.mjs compares both sides.
export const NOTIFICATION_PARTITION_KEY = 'recipientKey';
export const NOTIFICATION_SORT_KEY = 'notificationId';
// Every record of a recipient by creation time: the listing.
export const NOTIFICATION_CREATED_AT_INDEX = 'by-created-at';
// The unread records of a recipient only: the unread count. A record is in
// this index while it has NOTIFICATION_UNREAD_ATTRIBUTE, which holds its
// creation time and is removed when the record is marked read.
export const NOTIFICATION_UNREAD_INDEX = 'unread-by-created-at';
export const NOTIFICATION_UNREAD_ATTRIBUTE = 'unreadCreatedAt';
// Holds the expiry in epoch seconds.
export const NOTIFICATION_TTL_ATTRIBUTE = 'ttl';

// The retention period is supplied by the caller of the store, in whole days.
// A day is elapsed time, not a calendar day.
export const NOTIFICATION_RETENTION_DEFAULT_DAYS = 30;
export const NOTIFICATION_RETENTION_MIN_DAYS = 7;
export const NOTIFICATION_RETENTION_MAX_DAYS = 90;
export const NOTIFICATION_DAY_MS = 86_400_000;

export const NOTIFICATION_DISPLAY_MAX_BYTES = 4096;
export const NOTIFICATION_TARGET_MAX_BYTES = 1024;

export const NOTIFICATION_STORE_VALIDATION_ERROR = 'NOTIFICATION_STORE_VALIDATION_ERROR';
export const NOTIFICATION_STORE_STORAGE_FAILURE = 'NOTIFICATION_STORE_STORAGE_FAILURE';

const RECIPIENT_KEY_MAX_BYTES = 512;
const SOURCE_EVENT_ID_MAX_BYTES = 512;
const OCCURRENCE_ID_MAX_BYTES = 256;
const PERSONAL_KEY_PREFIX = 'user#';
const SPACE_KEY_PREFIX = 'space#';
const NOTIFICATION_ID_FORMAT = /^[A-Za-z0-9_-]{1,128}$/;

const REQUIRED_TEXT_FIELDS = [
  ['recipientKey', RECIPIENT_KEY_MAX_BYTES],
  ['sourceEventId', SOURCE_EVENT_ID_MAX_BYTES],
  ['eventType', 128],
];
const PROJECT_ID_MAX_BYTES = 256;
const OPTIONAL_ID_FIELDS = [
  ['projectId', PROJECT_ID_MAX_BYTES],
  ['intentId', 256],
];
// Flat maps of text. `target` holds the IDs a client needs to open what the
// notification is about (for a mention: the discussion and the message);
// `display` holds the text that is shown.
const OPTIONAL_MAP_FIELDS = [
  ['target', NOTIFICATION_TARGET_MAX_BYTES],
  ['display', NOTIFICATION_DISPLAY_MAX_BYTES],
];
const REQUEST_FIELDS = new Set(
  [...REQUIRED_TEXT_FIELDS, ...OPTIONAL_ID_FIELDS, ...OPTIONAL_MAP_FIELDS].map(([field]) => field),
);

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

export const isMap = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const checkedText = (value, field, maxBytes) => {
  if (value === undefined || value === null || value === '') {
    throw notificationValidationError(field, 'required');
  }
  if (!isText(value)) throw notificationValidationError(field, 'invalid_type');
  if (utf8Bytes(value) > maxBytes) throw notificationValidationError(field, 'too_long');
  return value;
};

const checkedTextMap = (map, field, maxBytes) => {
  if (!isMap(map)) throw notificationValidationError(field, 'invalid_type');
  let bytes = 0;
  for (const [name, value] of Object.entries(map)) {
    if (name === '' || !isText(name) || !isText(value)) {
      throw notificationValidationError(field, 'invalid_type');
    }
    bytes += utf8Bytes(name) + utf8Bytes(value);
  }
  if (bytes > maxBytes) throw notificationValidationError(field, 'too_long');
  return { ...map };
};

export const isNotificationId = (value) =>
  typeof value === 'string' && NOTIFICATION_ID_FORMAT.test(value);

// A recipient key is opaque text: the store never interprets it.
export const isUsableRecipientKey = (value) =>
  isText(value) && value !== '' && utf8Bytes(value) <= RECIPIENT_KEY_MAX_BYTES;

// The personal key of a user. The prefix is fixed and the user ID is appended
// verbatim, so two different user IDs always give two different keys. Another
// kind of recipient (a shared audience, for example) uses its own prefix.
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

// The user ID of a personal key, or `undefined` for a key of another kind.
export const userIdOfPersonalKey = (recipientKey) =>
  isText(recipientKey) &&
  recipientKey.startsWith(PERSONAL_KEY_PREFIX) &&
  recipientKey.length > PERSONAL_KEY_PREFIX.length
    ? recipientKey.slice(PERSONAL_KEY_PREFIX.length)
    : undefined;

export const spaceRecipientKey = (spaceId) => {
  checkedText(spaceId, 'projectId', PROJECT_ID_MAX_BYTES);
  return `${SPACE_KEY_PREFIX}${spaceId}`;
};

export const spaceIdOfRecipientKey = (recipientKey) =>
  isText(recipientKey) &&
  recipientKey.startsWith(SPACE_KEY_PREFIX) &&
  recipientKey.length > SPACE_KEY_PREFIX.length
    ? recipientKey.slice(SPACE_KEY_PREFIX.length)
    : undefined;

export const isNotificationRetentionDays = (value) =>
  Number.isInteger(value) &&
  value >= NOTIFICATION_RETENTION_MIN_DAYS &&
  value <= NOTIFICATION_RETENTION_MAX_DAYS;

// Returns the request with the supplied fields only, values verbatim; an empty
// map is left out. Throws a validation error before anything is read or
// written.
export const validateCreateRequest = (request) => {
  if (!isMap(request)) throw notificationValidationError('request', 'invalid_type');
  if (Object.keys(request).some((field) => !REQUEST_FIELDS.has(field))) {
    throw notificationValidationError('request', 'unknown_field');
  }

  const valid = {};
  for (const [field, maxBytes] of REQUIRED_TEXT_FIELDS) {
    valid[field] = checkedText(request[field], field, maxBytes);
  }
  for (const [field, maxBytes] of OPTIONAL_ID_FIELDS) {
    if (request[field] !== undefined && request[field] !== null) {
      valid[field] = checkedText(request[field], field, maxBytes);
    }
  }
  for (const [field, maxBytes] of OPTIONAL_MAP_FIELDS) {
    if (request[field] !== undefined && request[field] !== null) {
      const map = checkedTextMap(request[field], field, maxBytes);
      if (Object.keys(map).length > 0) valid[field] = map;
    }
  }
  return valid;
};

// The time of an event in epoch milliseconds. Throws a validation error for a
// value that cannot be one.
export const validateOccurredAt = (occurredAt) => {
  if (occurredAt === undefined || occurredAt === null) {
    throw notificationValidationError('occurredAt', 'required');
  }
  if (!Number.isSafeInteger(occurredAt) || occurredAt <= 0) {
    throw notificationValidationError('occurredAt', 'invalid_type');
  }
  return occurredAt;
};

// The request of a record that always shows the latest occurrence of its
// source event (for a discussion thread: the latest reply). It holds the
// fields of a create request and two more: `occurredAt`, the time of the
// occurrence in epoch milliseconds, and `occurrenceId`, the ID of the
// occurrence (the message). The two order the occurrences of one source event:
// by time, and by ID when the times are equal.
export const validateLatestRequest = (request) => {
  if (!isMap(request)) throw notificationValidationError('request', 'invalid_type');
  const { occurredAt, occurrenceId, ...create } = request;
  const valid = validateCreateRequest(create);
  return {
    request: valid,
    occurredAt: validateOccurredAt(occurredAt),
    occurrenceId: checkedText(occurrenceId, 'occurrenceId', OCCURRENCE_ID_MAX_BYTES),
  };
};

// The ID of an occurrence, as a latest request holds it. Throws a validation
// error for a value that cannot be one.
export const validateOccurrenceId = (occurrenceId) =>
  checkedText(occurrenceId, 'occurrenceId', OCCURRENCE_ID_MAX_BYTES);

// The request that replaces the display content of the record of a source
// event for one recipient. The recipient and the source event name the record,
// as in a create request. `display` is the content the record gets; without
// one, or with an empty one, the record has no display content afterwards.
// `occurrenceId` is optional: with it, only a record that shows that
// occurrence is changed.
export const validateDisplayReplacement = (request) => {
  if (!isMap(request)) throw notificationValidationError('request', 'invalid_type');
  const { recipientKey, sourceEventId, display, occurrenceId, ...unknown } = request;
  if (Object.keys(unknown).length > 0)
    throw notificationValidationError('request', 'unknown_field');
  const valid = {
    recipientKey: checkedText(recipientKey, 'recipientKey', RECIPIENT_KEY_MAX_BYTES),
    sourceEventId: checkedText(sourceEventId, 'sourceEventId', SOURCE_EVENT_ID_MAX_BYTES),
    display:
      display === undefined || display === null
        ? {}
        : checkedTextMap(display, 'display', NOTIFICATION_DISPLAY_MAX_BYTES),
  };
  if (occurrenceId !== undefined && occurrenceId !== null) {
    valid.occurrenceId = checkedText(occurrenceId, 'occurrenceId', OCCURRENCE_ID_MAX_BYTES);
  }
  return valid;
};

// The request that deletes the records of one recipient that belong to one
// project: the recipient key and the project ID, as a create request has them.
export const validateProjectDeletion = (request) => {
  if (!isMap(request)) throw notificationValidationError('request', 'invalid_type');
  const { recipientKey, projectId, ...unknown } = request;
  if (Object.keys(unknown).length > 0)
    throw notificationValidationError('request', 'unknown_field');
  return {
    recipientKey: checkedText(recipientKey, 'recipientKey', RECIPIENT_KEY_MAX_BYTES),
    projectId: checkedText(projectId, 'projectId', PROJECT_ID_MAX_BYTES),
  };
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

export const computeExpiresAt = (createdAt, retentionDays) =>
  createdAt + retentionDays * NOTIFICATION_DAY_MS;

// Rounded up, so physical deletion can never come before the stored expiry.
export const computeTtl = (expiresAt) => Math.ceil(expiresAt / 1000);

// A record carries its own expiry, set when it was created. A later change of
// the retention period applies to the records created after it.
export const isExpired = (record, now) => now >= record.expiresAt;

// The item that is stored for a new notification. `request` is the result of
// validateCreateRequest.
export const buildNotificationItem = ({ request, createdAt, retentionDays }) => {
  const expiresAt = computeExpiresAt(createdAt, retentionDays);
  return {
    ...request,
    notificationId: deriveNotificationId(request),
    recordVersion: NOTIFICATION_RECORD_VERSION,
    createdAt,
    [NOTIFICATION_UNREAD_ATTRIBUTE]: createdAt,
    expiresAt,
    [NOTIFICATION_TTL_ATTRIBUTE]: computeTtl(expiresAt),
    delivery: {},
  };
};

// The item that is stored for the latest occurrence of a source event. It is a
// new notification of that time: unread, with no delivery outcome, and with a
// retention period that starts at the occurrence. `occurrenceId` is stored so
// that a later write can be compared with this one.
export const buildLatestNotificationItem = ({
  request,
  occurredAt,
  occurrenceId,
  retentionDays,
}) => ({
  ...buildNotificationItem({ request, createdAt: occurredAt, retentionDays }),
  occurrenceId,
});

// The record a caller receives: the stored item without the attribute that
// only places it in the unread index. `readAt` tells whether it is read.
export const toNotificationRecord = (item) => {
  const record = { ...item };
  delete record[NOTIFICATION_UNREAD_ATTRIBUTE];
  return record;
};
