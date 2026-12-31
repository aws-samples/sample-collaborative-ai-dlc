// The registry of notifications: the types that producers write and the
// channels a notification can be delivered on. Pure: no table, no clock and no
// environment.
//
// A type says what it notifies about, which the settings of a person list,
// how its records are stored, which the writer of the notification store
// follows (lambda/shared/notification-ingest.js), and how a stored record of
// it reads and where it leads, which the inbox shows. A producer registers
// every type it publishes here and takes the `eventType` of its requests from
// here: lambda/discussions/notifications.js and
// lambda/intents/gate-notifications.js.
//
// A channel is a way to reach a person outside the inbox: a message in the
// open application, browser push, Slack or Teams, for example. Personal
// delivery is an explicit capability. The inbox is not a channel: a person
// who has a type enabled finds its records there, whatever channels they
// chose (lambda/shared/notification-settings.js).
// lambda/notification-delivery delivers a new record on the channels of its
// recipient.
import { validateDeliveryChannel } from './notification-store-inputs.js';

// Lower-case words joined by dots: the source, then what happened.
const TYPE_ID_FORM = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const TYPE_ID_MAX_LENGTH = 128;

export const UNKNOWN_NOTIFICATION_TEXT = 'You have a notification';

// How the records of a type are stored.
//   once    one record per source event and recipient, never changed
//   latest  one record per source event and recipient, which shows the latest
//           occurrence of that event; a request carries `occurredAt` and
//           `occurrenceId`
export const NOTIFICATION_STORAGE = Object.freeze({ ONCE: 'once', LATEST: 'latest' });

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
//   storage         how its records are stored (NOTIFICATION_STORAGE); `once`
//                   when it is left out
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
    'storage',
    'text',
    'excerpt',
    'link',
  ]);
  const {
    id,
    label,
    description,
    defaultEnabled = true,
    storage = NOTIFICATION_STORAGE.ONCE,
    text,
    excerpt,
    link,
  } = definition;
  if (typeof id !== 'string' || id.length > TYPE_ID_MAX_LENGTH || !TYPE_ID_FORM.test(id)) {
    throw new TypeError('A notification type needs an ID like "source.event"');
  }
  if (typeof defaultEnabled !== 'boolean') {
    throw new TypeError(`Notification type ${id}: defaultEnabled must be true or false`);
  }
  if (!Object.values(NOTIFICATION_STORAGE).includes(storage)) {
    throw new TypeError(`Notification type ${id}: storage must be once or latest`);
  }
  if (typeof text !== 'function' || typeof link !== 'function') {
    throw new TypeError(`Notification type ${id} needs a text and a link`);
  }
  if (excerpt !== undefined && typeof excerpt !== 'function') {
    throw new TypeError(`Notification type ${id}: excerpt must be a function`);
  }
  return Object.freeze({ id, label, description, defaultEnabled, storage, text, excerpt, link });
};

// A delivery channel.
//   id               the name its delivery outcomes are stored under
//                    (recordNotificationDelivery of the notification store)
//   label            its name in the settings
//   description      how it reaches a person, in one sentence
//   defaultSelected  whether a person who has not chosen is reached on it
//                    while it is configured
//   defaultState     the state of the channel while the platform has stored
//                    none (NOTIFICATION_CHANNEL_STATES): `configured` for a
//                    channel that works without a set-up, `not_configured`
//                    when it is left out
//   personalDelivery whether it can be selected for personal notifications
//   showsSettings    whether an administrator is shown what the platform
//                    stored for the channel besides its state; `false` when
//                    it is left out, so that a channel which keeps internal
//                    references there (Slack) shows none of them
// The state the platform stored for a channel is a platform setting, not part
// of the definition.
export const defineNotificationChannel = (definition) => {
  checkedKeys('channel', definition, [
    'id',
    'label',
    'description',
    'defaultSelected',
    'defaultState',
    'personalDelivery',
    'showsSettings',
    'spaceDestination',
  ]);
  const {
    id,
    label,
    description,
    defaultSelected = false,
    defaultState = NOTIFICATION_CHANNEL_STATES.NOT_CONFIGURED,
    personalDelivery = true,
    showsSettings = false,
    spaceDestination,
  } = definition;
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
  if (!Object.values(NOTIFICATION_CHANNEL_STATES).includes(defaultState)) {
    throw new TypeError(`Notification channel ${id}: defaultState must be a channel state`);
  }
  if (typeof personalDelivery !== 'boolean') {
    throw new TypeError(`Notification channel ${id}: personalDelivery must be true or false`);
  }
  if (typeof showsSettings !== 'boolean') {
    throw new TypeError(`Notification channel ${id}: showsSettings must be true or false`);
  }
  if (spaceDestination !== undefined) {
    if (
      !spaceDestination ||
      typeof spaceDestination !== 'object' ||
      ['label', 'description', 'placeholder', 'pattern'].some(
        (key) => !isLabel(spaceDestination[key]),
      ) ||
      Object.keys(spaceDestination).some(
        (key) => !['label', 'description', 'placeholder', 'pattern'].includes(key),
      )
    ) {
      throw new TypeError(`Notification channel ${id}: invalid space destination`);
    }
    // Both the API and the generic space form use this provider-owned rule.
    try {
      void new RegExp(spaceDestination.pattern);
    } catch (cause) {
      throw new TypeError(`Notification channel ${id}: invalid space destination pattern`, {
        cause,
      });
    }
  }
  return Object.freeze({
    id,
    label,
    description,
    defaultSelected,
    defaultState,
    personalDelivery,
    showsSettings,
    ...(spaceDestination ? { spaceDestination: Object.freeze({ ...spaceDestination }) } : {}),
  });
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

// ─── Gates (lambda/intents/gate-notifications.js) ───

// An intent waits for a person at a gate. A gate that waits for an answer to
// a question of an agent is one type, a gate that waits for a review, an
// approval or another decision is the other, so a person can switch each off.
export const GATE_QUESTION_TYPE = 'gate.question';
export const GATE_APPROVAL_TYPE = 'gate.approval';

// A link into the page of the intent; `gatePart` gives what follows the path
// of the intent for a gate.
const gateLink =
  (gatePart) =>
  ({ projectId, intentId, target }) =>
    projectId && intentId && target?.humanTaskId
      ? `/space/${segment(projectId)}/intent/${segment(intentId)}${gatePart(segment(target.humanTaskId))}`
      : undefined;

// The page of the intent with the question selected: a question is answered
// there, next to the work it is about.
const questionLink = gateLink((gate) => `?gate=${gate}`);

// The page of the gate itself: the review of a stage, or the decision the
// gate waits for. For a gate that is not waiting any more, that page says so,
// and who answered it.
const decisionLink = gateLink((gate) => `/review/${gate}`);

const inIntent = ({ display }) => (display?.intentTitle ? ` in “${display.intentTitle}”` : '');

// "Question", or "3 questions" for a gate that asks several: the excerpt is
// the first of them only.
const questionsAsked = ({ display }) => {
  const count = Number(display?.questionCount);
  return Number.isInteger(count) && count > 1 ? `${count} questions` : 'Question';
};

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
    // One record per member and thread, which shows the latest reply.
    storage: NOTIFICATION_STORAGE.LATEST,
    text: (record) => `${authorOf(record)} replied`,
    excerpt: messageExcerpt,
    link: discussionThreadLink,
  },
  {
    id: GATE_QUESTION_TYPE,
    label: 'Questions',
    description:
      'An agent asks a question in an intent, and you are one of the people who can answer it.',
    text: (record) => `${questionsAsked(record)}${inIntent(record)}`,
    excerpt: messageExcerpt,
    link: questionLink,
  },
  {
    id: GATE_APPROVAL_TYPE,
    label: 'Gates',
    description:
      'An intent waits for a review, an approval or another decision, and you are one of the people who can give it.',
    text: (record) => `Decision needed${inIntent(record)}`,
    excerpt: messageExcerpt,
    link: decisionLink,
  },
]);

// The message that appears in the open application. It travels on the
// WebSocket of the platform, so it needs no set-up.
export const IN_APP_CHANNEL = 'in-app';

// A notification of the browser or of the installed application, which also
// arrives while the application is closed (Web Push). The platform needs a key
// pair for it, which a platform administrator generates
// (lambda/notification-settings), and a person registers each device they want
// to be reached on (lambda/shared/notification-push-devices.js). A person who
// registered none gets nothing on this channel.
export const WEB_PUSH_CHANNEL = 'web-push';

// Microsoft Teams: a single-tenant bot that a platform administrator sets up
// (lambda/notification-settings/teams.js).
export const TEAMS_CHANNEL = 'teams';

// Shared-channel settings have their own kinds. They do not add entries to
// anyone's inbox or change the person's preferences.
export const SPACE_GATE_NOTIFICATION = 'gate.pending';
export const SPACE_QUESTION_NOTIFICATION = 'question.pending';
export const SPACE_MEMBER_NOTIFICATION = 'space.member.added';

export const spaceNotificationTypeRegistry = createNotificationTypeRegistry([
  {
    id: SPACE_GATE_NOTIFICATION,
    label: 'Gates',
    description: 'A gate in this space is waiting for review.',
    defaultEnabled: false,
    text: (record) => `Decision needed${inIntent(record)}`,
    excerpt: messageExcerpt,
    link: decisionLink,
  },
  {
    id: SPACE_QUESTION_NOTIFICATION,
    label: 'Questions',
    description: 'An agent in this space needs answers.',
    defaultEnabled: false,
    text: (record) => `${questionsAsked(record)}${inIntent(record)}`,
    excerpt: messageExcerpt,
    link: questionLink,
  },
  {
    id: SPACE_MEMBER_NOTIFICATION,
    label: 'New space members',
    description: 'Someone joins this space.',
    defaultEnabled: false,
    text: ({ display }) => `${display?.memberName || 'Someone'} joined this space`,
    link: ({ projectId }) => (projectId ? `/space/${segment(projectId)}` : undefined),
  },
]);
export const spaceNotificationTypes = spaceNotificationTypeRegistry.list;

export const notificationChannels = createNotificationChannelRegistry([
  {
    id: IN_APP_CHANNEL,
    label: 'In-app',
    description: 'A message that appears in the application while you have it open.',
    defaultSelected: true,
    defaultState: NOTIFICATION_CHANNEL_STATES.CONFIGURED,
  },
  {
    id: WEB_PUSH_CHANNEL,
    label: 'Browser push',
    description:
      'A notification of your browser or device, also while the application is closed, on the devices you turned it on for.',
    defaultSelected: true,
    showsSettings: true,
  },
  {
    id: 'slack',
    label: 'Slack',
    description: 'Slack app used for notifications.',
    personalDelivery: true,
    defaultSelected: true,
    spaceDestination: {
      label: 'Slack channel ID',
      description:
        'Copy the channel ID from its details in Slack. Use an ID beginning with C or G, not a channel name or URL.',
      placeholder: 'C0123456789',
      pattern: '^[CG][A-Z0-9]{1,127}$',
    },
  },
  // A Space Owner can choose a channel once a platform administrator set the
  // bot up. A person can choose Teams once they connected their Microsoft
  // account (linkedTeamsAccount in notification-settings.js). It is not
  // selected for them by default: they choose it in their settings.
  {
    id: TEAMS_CHANNEL,
    label: 'Microsoft Teams',
    description: 'Microsoft Teams bot used for notifications.',
    personalDelivery: true,
    // Channel IDs end in @thread.tacv2, or in @thread.skype for channels of
    // older teams; the Microsoft Graph reference shows both forms.
    spaceDestination: {
      label: 'Microsoft Teams channel ID',
      description:
        'In Teams, open the channel menu and select Get link to channel. Copy the part of the link that begins with 19: and ends with @thread.tacv2 (or @thread.skype in older teams). Replace %3A with : and %40 with @. Use the ID, not the link or the channel name.',
      placeholder: '19:abc123@thread.tacv2',
      pattern: '^19:[A-Za-z0-9_\\-]{1,128}@thread\\.(tacv2|skype)$',
    },
  },
]);
