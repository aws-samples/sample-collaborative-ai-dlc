// The notification request of a producer and the message that carries it on
// the event bus of the platform. Pure: no bus, no table, no clock and no
// environment.
//
// A producer says what happened and who is to be notified. It does not write
// to the notification store and reads no notification setting: the writer of
// the store does both, the same way for every producer
// (lambda/shared/notification-ingest.js).
//
// A request:
//   audience       optional "space" for one shared record of projectId, with
//                  a space notification type and no personal recipients.
//   eventType      a registered notification type
//                  (lambda/shared/notification-registry.js)
//   sourceEventId  the event the notification is about
//   recipients     the user IDs of the people to notify. Who that is, is the
//                  decision of the producer.
//   projectId      the space of the notification. Required, except in a display
//                  replacement: a person gets a record only while they are a
//                  member of that space.
//   intentId, target, display
//                  optional, as the notification store defines them
//   occurredAt, occurrenceId
//                  for a type that is stored as `latest`, and only for it: the
//                  time and the ID of this occurrence of the source event
//   action         optional. NOTIFICATION_REPLACE_DISPLAY asks for no record:
//                  it replaces the display content of the records the source
//                  event has, for a producer whose text was purged at its
//                  source. Such a request holds `eventType`, `sourceEventId`,
//                  `recipients` and the new `display`; for a type that is
//                  stored as `latest` it holds `occurrenceId` as well, and
//                  only a record that still shows that occurrence is changed.
//
// A message is a request for at most NOTIFICATION_MESSAGE_MAX_RECIPIENTS
// people, with the version of this contract. A request for more people is
// several messages.
import { NOTIFICATION_STORAGE, spaceNotificationTypeRegistry } from './notification-registry.js';
import {
  isMap,
  notificationValidationError,
  personalRecipientKey,
  spaceRecipientKey,
  validateCreateRequest,
  validateDisplayReplacement,
  validateLatestRequest,
} from './notification-store-record.js';

export const NOTIFICATION_MESSAGE_VERSION = 1;

// One message is one batch read of the settings of its recipients.
export const NOTIFICATION_MESSAGE_MAX_RECIPIENTS = 100;

export const NOTIFICATION_REPLACE_DISPLAY = 'replace-display';

const CONTENT_FIELDS = [
  'eventType',
  'sourceEventId',
  'projectId',
  'intentId',
  'target',
  'display',
  'occurredAt',
  'occurrenceId',
];
const REPLACEMENT_FIELDS = ['eventType', 'sourceEventId', 'display', 'occurrenceId'];

// The record request of one recipient, as the notification store takes it.
// Throws the validation error of the store for a recipient that is not a user
// ID.
export const recordRequestOf = (content, userId) => ({
  ...content,
  recipientKey: personalRecipientKey(userId),
});

// The writer gives a person a record only while they are a member of the
// space of the request (lambda/shared/notification-ingest.js), so a request
// that creates personal records names its space. Throws the validation error
// of the store for one that does not.
export const requireSpaceOf = ({ projectId }) => {
  if (projectId === undefined || projectId === null || projectId === '') {
    throw notificationValidationError('projectId', 'required');
  }
  if (typeof projectId !== 'string') throw notificationValidationError('projectId', 'invalid_type');
};

const checkRecordRequest = (request, storage) =>
  storage === NOTIFICATION_STORAGE.LATEST
    ? validateLatestRequest(request)
    : validateCreateRequest(request);

// The display replacement of one recipient, as the notification store takes
// it. The type is not part of it: it names the record by its source event.
export const displayReplacementOf = (content, userId) => {
  const replacement = recordRequestOf(content, userId);
  delete replacement.eventType;
  return replacement;
};

// A record of the latest occurrence is changed while it shows the occurrence
// the replacement names, so that type needs the occurrence and no other has
// one.
const checkDisplayReplacement = (replacement, storage) => {
  const { occurrenceId } = validateDisplayReplacement(replacement);
  const latest = storage === NOTIFICATION_STORAGE.LATEST;
  if (latest && occurrenceId === undefined) {
    throw notificationValidationError('occurrenceId', 'required');
  }
  if (!latest && occurrenceId !== undefined) {
    throw notificationValidationError('request', 'unknown_field');
  }
};

// The messages of one request, in the order of its recipients. Throws a
// validation error for a request the writer would reject: a type that is not
// registered, a recipient that is not a user ID, or content the notification
// store does not accept. A request for nobody gives no message.
export const buildNotificationMessages = (request, { types }) => {
  if (!isMap(request)) throw notificationValidationError('request', 'invalid_type');
  const { recipients, action, audience, ...content } = request;
  if (audience !== undefined && audience !== 'space')
    throw notificationValidationError('audience', 'not_allowed');
  const replacement = action === NOTIFICATION_REPLACE_DISPLAY;
  if (action !== undefined && action !== null && !replacement) {
    throw notificationValidationError('action', 'unknown_action');
  }
  const fields = replacement ? REPLACEMENT_FIELDS : CONTENT_FIELDS;
  if (Object.keys(content).some((field) => !fields.includes(field))) {
    throw notificationValidationError('request', 'unknown_field');
  }
  const type = (audience === 'space' ? spaceNotificationTypeRegistry : types).get(
    content.eventType,
  );
  if (!type) throw notificationValidationError('eventType', 'unknown_type');
  if (audience === 'space') {
    if (action !== undefined || recipients !== undefined)
      throw notificationValidationError('request', 'unknown_field');
    validateCreateRequest({ ...content, recipientKey: spaceRecipientKey(content.projectId) });
    return [{ version: NOTIFICATION_MESSAGE_VERSION, audience, ...content }];
  }
  if (!Array.isArray(recipients)) {
    throw notificationValidationError(
      'recipients',
      recipients === undefined || recipients === null ? 'required' : 'invalid_type',
    );
  }
  if (!replacement) requireSpaceOf(content);
  const userIds = [...new Set(recipients)];
  for (const [field, value] of Object.entries(content)) {
    if (value === undefined || value === null) delete content[field];
  }
  // Every record of a request has the same content: the record of the first
  // recipient checks the content, and the key of each recipient checks each ID.
  userIds.forEach((userId, index) => {
    const record = replacement
      ? displayReplacementOf(content, userId)
      : recordRequestOf(content, userId);
    if (index === 0)
      (replacement ? checkDisplayReplacement : checkRecordRequest)(record, type.storage);
  });

  const messages = [];
  for (let start = 0; start < userIds.length; start += NOTIFICATION_MESSAGE_MAX_RECIPIENTS) {
    messages.push({
      version: NOTIFICATION_MESSAGE_VERSION,
      ...(replacement ? { action } : {}),
      ...content,
      recipients: userIds.slice(start, start + NOTIFICATION_MESSAGE_MAX_RECIPIENTS),
    });
  }
  return messages;
};

// A message as the writer gets it, the detail of an event of the bus:
// `{ content, recipients }`, where `content` is what every record of the
// message holds, and `action` when the message has one. Throws a validation
// error for a value that is not a message of this version, and for an action
// that is not known. The content itself is checked when the records are
// written.
export const parseNotificationMessage = (message) => {
  if (!isMap(message)) throw notificationValidationError('message', 'invalid_type');
  const { version, action, recipients, audience, ...content } = message;
  if (version !== NOTIFICATION_MESSAGE_VERSION) {
    throw notificationValidationError('version', 'unknown_version');
  }
  if (audience !== undefined) {
    // Space requests name exactly one space and cannot create personal records.
    buildNotificationMessages(
      { audience, action, recipients, ...content },
      { types: spaceNotificationTypeRegistry },
    );
    return { audience, content, recipients: [] };
  }
  if (action !== undefined && action !== NOTIFICATION_REPLACE_DISPLAY) {
    throw notificationValidationError('action', 'unknown_action');
  }
  if (
    !Array.isArray(recipients) ||
    recipients.length === 0 ||
    recipients.length > NOTIFICATION_MESSAGE_MAX_RECIPIENTS
  ) {
    throw notificationValidationError('recipients', 'invalid_type');
  }
  return { ...(action ? { action } : {}), content, recipients: [...new Set(recipients)] };
};
