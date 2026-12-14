// The registry of notifications: the types that producers write and the
// channels a notification can be delivered on. Pure: no table, no clock and no
// environment.
//
// A type says what it notifies about, which the settings of a person list, and
// how a stored record of it reads and where it leads, which the inbox shows. A
// producer registers every type it writes here and takes the `eventType` of
// its records from here. lambda/discussions/notifications.js is the first.
//
// A channel is a way to deliver notifications: browser push, Slack
// or Teams, for example. Personal delivery is an explicit capability.
// The inbox is not a channel:
// every record is in it, whatever the settings say
// (lambda/shared/notification-settings.js).
import { validateDeliveryChannel } from './notification-store-inputs.js';

// Lower-case words joined by dots: the source, then what happened.
const TYPE_ID_FORM = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const TYPE_ID_MAX_LENGTH = 128;

export const UNKNOWN_NOTIFICATION_TEXT = 'You have a notification';

export const NOTIFICATION_CHANNEL_STATES = Object.freeze({
  NOT_CONFIGURED: 'not_configured',
  CONFIGURED: 'configured',
  ERROR: 'error',
});

const isLabel = (value) => typeof value === 'string' && value.trim() !== '';

const checkedKeys = (kind, definition, known) => {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError(`A notification ${kind} needs a definition`);
  }
  const unknown = Object.keys(definition).find((key) => !known.includes(key));
  if (unknown) throw new TypeError(`Notification ${kind} field ${unknown} is not known`);
  if (!isLabel(definition.label) || !isLabel(definition.description)) {
    throw new TypeError(`A notification ${kind} needs a label and a description`);
  }
};

// A notification type.
//   id              the `eventType` of its records
//   label           its name in the settings of a person
//   description     what it notifies about, in one sentence
//   defaultEnabled  what is in force for a person who has not chosen
//   text(record)    the line an entry of the inbox shows
//   excerpt(record) a second line, when the type has one
//   link(record)    the path in the application the entry opens, or
//                   `undefined` when the record lacks an ID the path needs
// `record` is a stored notification record. Its `display` and `target` maps
// may be absent.
export const defineNotificationType = (definition) => {
  checkedKeys('type', definition, [
    'id',
    'label',
    'description',
    'defaultEnabled',
    'text',
    'excerpt',
    'link',
  ]);
  const { id, label, description, defaultEnabled = true, text, excerpt, link } = definition;
  if (typeof id !== 'string' || id.length > TYPE_ID_MAX_LENGTH || !TYPE_ID_FORM.test(id)) {
    throw new TypeError('A notification type needs an ID like "source.event"');
  }
  if (typeof defaultEnabled !== 'boolean') {
    throw new TypeError(`Notification type ${id}: defaultEnabled must be true or false`);
  }
  if (typeof text !== 'function' || typeof link !== 'function') {
    throw new TypeError(`Notification type ${id} needs a text and a link`);
  }
  if (excerpt !== undefined && typeof excerpt !== 'function') {
    throw new TypeError(`Notification type ${id}: excerpt must be a function`);
  }
  return Object.freeze({ id, label, description, defaultEnabled, text, excerpt, link });
};

// A delivery channel.
//   id               the name its delivery outcomes are stored under
//                    (recordNotificationDelivery of the notification store)
//   label            its name in the settings
//   description      how it reaches a person, in one sentence
//   defaultSelected  whether a person who has not chosen is reached on it once
//                    the platform has configured it
//   personalDelivery whether it can be selected for personal notifications
// Whether a channel is configured is a platform setting, not part of the
// definition.
export const defineNotificationChannel = (definition) => {
  checkedKeys('channel', definition, [
    'id',
    'label',
    'description',
    'defaultSelected',
    'personalDelivery',
  ]);
  const { id, label, description, defaultSelected = false, personalDelivery = true } = definition;
  try {
    validateDeliveryChannel(id);
  } catch (cause) {
    throw new TypeError('A notification channel needs an ID the notification store accepts', {
      cause,
    });
  }
  if (typeof defaultSelected !== 'boolean') {
    throw new TypeError(`Notification channel ${id}: defaultSelected must be true or false`);
  }
  if (typeof personalDelivery !== 'boolean') {
    throw new TypeError(`Notification channel ${id}: personalDelivery must be true or false`);
  }
  return Object.freeze({ id, label, description, defaultSelected, personalDelivery });
};

const registryOf = (kind, entries) => {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  if (byId.size !== entries.length) {
    throw new TypeError(`A notification ${kind} is registered twice`);
  }
  return { list: Object.freeze(entries), get: (id) => byId.get(id) };
};

// `list` holds the types in the order they are shown; `get` gives the type of
// an ID, or `undefined`. `describe` gives what the inbox shows for a stored
// record: `{ text, excerpt?, link? }`. A record of a type that is not
// registered, written by a newer or an older version, reads as a notification
// without a link. It shows the excerpt its record holds: nothing else tells
// the person what happened.
export const createNotificationTypeRegistry = (definitions) => {
  const registry = registryOf('type', definitions.map(defineNotificationType));
  const describe = (record) => {
    const type = registry.get(record.eventType);
    const view = { text: type ? type.text(record) : UNKNOWN_NOTIFICATION_TEXT };
    const excerpt = type ? type.excerpt?.(record) : record.display?.excerpt;
    if (excerpt) view.excerpt = excerpt;
    const link = type?.link(record);
    if (link) view.link = link;
    return view;
  };
  return Object.freeze({ ...registry, describe });
};

// `list` holds the channels in the order they are shown; `get` gives the
// channel of an ID, or `undefined`.
export const createNotificationChannelRegistry = (definitions) =>
  Object.freeze(registryOf('channel', definitions.map(defineNotificationChannel)));

// ─── Discussions (lambda/discussions/notifications.js) ───

export const DISCUSSION_MENTION_TYPE = 'discussion.mention';
export const DISCUSSION_REPLY_TYPE = 'discussion.reply';

const segment = encodeURIComponent;

// The page of the intent, which opens the thread named by `discussion`.
const discussionThreadLink = ({ projectId, intentId, target }) =>
  projectId && intentId && target?.discussionId
    ? `/space/${segment(projectId)}/intent/${segment(intentId)}?discussion=${segment(target.discussionId)}`
    : undefined;

const authorOf = ({ display }) => display?.authorName || 'Someone';
const messageExcerpt = ({ display }) => display?.excerpt;

// ─── The registered types and channels ───

export const notificationTypes = createNotificationTypeRegistry([
  {
    id: DISCUSSION_MENTION_TYPE,
    label: 'Mentions',
    description: 'Somebody mentions you in a discussion of an intent.',
    text: (record) => `${authorOf(record)} mentioned you`,
    excerpt: messageExcerpt,
    link: discussionThreadLink,
  },
  {
    id: DISCUSSION_REPLY_TYPE,
    label: 'Replies',
    description:
      'Somebody replies in a discussion thread of a space you belong to, or Quorum completes an answer there.',
    text: (record) => `${authorOf(record)} replied`,
    excerpt: messageExcerpt,
    link: discussionThreadLink,
  },
]);

export const notificationChannels = createNotificationChannelRegistry([
  {
    id: 'slack',
    label: 'Slack',
    description: 'Slack app used for notifications.',
    personalDelivery: false,
  },
]);
