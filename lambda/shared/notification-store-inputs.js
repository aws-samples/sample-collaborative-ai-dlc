// Input checks of the notification listing and of the notification updates,
// and the cursor of the listing. Pure: no table and no clock. See "DynamoDB
// notification store" in docs/concepts/data-model.md.
import {
  isMap,
  notificationValidationError,
  validateOccurrenceId,
} from './notification-store-record.js';

export const NOTIFICATION_PAGE_SIZE_MAX = 100;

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

// A cursor is the place of the last record of a page: its creation time and
// its ID. It names no recipient: the listing reads the records of the
// recipient of the call only, whatever the cursor holds.
const CURSOR_FORM = /^(\d{1,16})\.([A-Za-z0-9_-]{1,128})$/;

export const encodeNotificationCursor = ({ createdAt, notificationId }) =>
  `${createdAt}.${notificationId}`;

export const decodeNotificationCursor = (cursor) => {
  if (typeof cursor !== 'string') throw notificationValidationError('cursor', 'invalid_type');
  const [, time, notificationId] = CURSOR_FORM.exec(cursor) ?? [];
  const createdAt = Number(time);
  if (!Number.isSafeInteger(createdAt)) throw notificationValidationError('cursor', 'invalid');
  return { createdAt, notificationId };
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

// The occurrence a sender read before making an external request. An absent
// occurrence ID means the stored record must also have no occurrence ID.
export const validateDeliveryOccurrence = (expected) => {
  if (!isMap(expected)) {
    throw notificationValidationError('expectedOccurrence', 'invalid_type');
  }
  const { createdAt, occurrenceId } = expected;
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) {
    throw notificationValidationError('createdAt', 'invalid_type');
  }
  return {
    createdAt,
    occurrenceId: occurrenceId === undefined ? undefined : validateOccurrenceId(occurrenceId),
  };
};
