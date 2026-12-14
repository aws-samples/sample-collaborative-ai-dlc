// The one place that tells the kinds of notification apart and says what an
// entry shows and where it leads. Only the two discussion kinds are written
// today; the rule for the other four is provisional until their writers
// settle the record contract.

import type { NotificationEntry } from '@/services/notifications';

export type NotificationKind =
  | 'mention'
  | 'reply'
  | 'question'
  | 'validation-gate'
  | 'access-request'
  | 'member-added'
  | 'unknown';

export interface NotificationThreadTarget {
  projectId: string;
  intentId: string;
  discussionId: string;
}

/** Router state an entry hands to its destination. */
export interface NotificationLinkState {
  /** The thread to open once the intent is shown. */
  notificationThread?: NotificationThreadTarget;
  /** The Members tab then says why it shows no request. */
  fromAccessRequestNotification?: true;
}

export interface NotificationView {
  kind: NotificationKind;
  text: string;
  /** The stored text of a thread entry and of an entry of an unknown kind. */
  excerpt?: string;
  /** Absent for an unknown kind and for a record that lacks an ID its link needs. */
  link?: { to: string; state?: NotificationLinkState };
}

// A record may hold anything in a field this version does not know.
const textOf = (map: unknown, key: string): string | undefined => {
  const value = (map as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === 'string' && value ? value : undefined;
};

const kindOf = (entry: NotificationEntry): NotificationKind => {
  switch (entry.eventType) {
    case 'discussion.mention':
      return 'mention';
    case 'discussion.reply':
      return 'reply';
    case 'gate.pending':
      return textOf(entry.target, 'kind') === 'validation' ? 'validation-gate' : 'question';
    case 'space.access.requested':
      return 'access-request';
    case 'space.member.added':
      return 'member-added';
    default:
      return 'unknown';
  }
};

const segment = encodeURIComponent;

const linkOf = (kind: NotificationKind, entry: NotificationEntry): NotificationView['link'] => {
  const projectId = textOf(entry, 'projectId');
  const intentId = textOf(entry, 'intentId');
  if (!projectId) return undefined;
  const space = `/space/${segment(projectId)}`;
  const intent = intentId ? `${space}/intent/${segment(intentId)}` : undefined;
  const humanTaskId = textOf(entry.target, 'humanTaskId');
  const discussionId = textOf(entry.target, 'discussionId');

  switch (kind) {
    case 'mention':
    case 'reply':
      return intent && intentId && discussionId
        ? { to: intent, state: { notificationThread: { projectId, intentId, discussionId } } }
        : undefined;
    case 'question':
      return intent && humanTaskId ? { to: `${intent}?gate=${segment(humanTaskId)}` } : undefined;
    case 'validation-gate':
      return intent && humanTaskId ? { to: `${intent}/review/${segment(humanTaskId)}` } : undefined;
    case 'access-request':
      return {
        to: `${space}/settings?tab=members`,
        state: { fromAccessRequestNotification: true },
      };
    case 'member-added':
      return { to: space };
    default:
      return undefined;
  }
};

const textFor = (kind: NotificationKind, entry: NotificationEntry): string => {
  const author = textOf(entry.display, 'authorName') ?? 'Someone';
  switch (kind) {
    case 'mention':
      return `${author} mentioned you`;
    case 'reply':
      return `${author} replied`;
    case 'question':
      return 'A question is waiting for your answer';
    case 'validation-gate':
      return 'A review is waiting for your decision';
    case 'access-request':
      return 'Someone asked to join a space';
    case 'member-added':
      return 'You were added to a space';
    default:
      return 'You have a notification';
  }
};

export function describeNotification(entry: NotificationEntry): NotificationView {
  const kind = kindOf(entry);
  // A thread entry shows the start of its message. An entry of a kind this
  // version does not know shows the text its record holds: nothing else tells
  // the person what happened.
  const showsStoredText = kind === 'mention' || kind === 'reply' || kind === 'unknown';
  return {
    kind,
    text: textFor(kind, entry),
    excerpt: showsStoredText ? textOf(entry.display, 'excerpt') : undefined,
    link: linkOf(kind, entry),
  };
}
