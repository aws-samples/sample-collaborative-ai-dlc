import type { AssistCommand, DiscussionMessage } from '../services/discussions';

export const discussionSlashCommand = (
  text: string,
): { command: AssistCommand; instructions: string } | null => {
  const match = /^\/(summarize|explain|brainstorm|ask)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  return { command: match[1].toLowerCase() as AssistCommand, instructions: match[2]?.trim() || '' };
};

// Pure discussion logic — kept free of React/Yjs so it is unit
// testable. One total order everywhere: display order (createdAt, id), change
// order (updatedAt, id). Both server-assigned ISO strings; ties break on id.

export const compareByCreated = (a: DiscussionMessage, b: DiscussionMessage): number => {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
};

export const compareByUpdated = (a: DiscussionMessage, b: DiscussionMessage): number => {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
};

export const sortMessages = (messages: DiscussionMessage[]): DiscussionMessage[] =>
  [...messages].toSorted(compareByCreated);

/**
 * Merge precedence: entries with a newer `updatedAt` overwrite —
 * this is how redactions of already-synced messages win over the stale copy.
 * Returns the message that should be kept.
 */
export const newerOf = (
  existing: DiscussionMessage | undefined,
  incoming: DiscussionMessage,
): DiscussionMessage => {
  if (!existing) return incoming;
  return compareByUpdated(existing, incoming) < 0 ? incoming : existing;
};

/**
 * The change cursor for `?after=` delta reconciliation: the maximum
 * (updatedAt, id) over everything seen. Returns the wire format
 * `{updatedAt},{id}` or null when nothing has been seen.
 */
export const changeCursorOf = (messages: DiscussionMessage[]): string | null => {
  let max: DiscussionMessage | null = null;
  for (const m of messages) {
    if (!max || compareByUpdated(max, m) < 0) max = m;
  }
  return max ? `${max.updatedAt},${max.id}` : null;
};

/** Display-order keyset cursor for `?before=` history paging. */
export const displayCursorOf = (m: DiscussionMessage): string => `${m.createdAt},${m.id}`;

/**
 * Client-generated message id: `dm-{ts}-{rand}` — idempotent retry
 * key AND the Yjs map key. Server-validated against /^dm-[a-z0-9-]{8,64}$/.
 */
export const makeMessageId = (now: number = Date.now()): string =>
  `dm-${now}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * First-unread divider placement: given the sorted message count
 * and the caller's unreadCount (computed server-side against the composite
 * cursor), the divider sits before the (unreadCount)-last message. Returns
 * the index of the first unread message, or null when nothing is unread.
 */
export const firstUnreadIndex = (messageCount: number, unreadCount: number): number | null => {
  if (unreadCount <= 0 || messageCount === 0) return null;
  return Math.max(messageCount - unreadCount, 0);
};

// Characters that can appear inside an `@token` — must mirror the mention
// charset the input recognizes (see DiscussionInput's `/(^|\s)@([\w.+-]*)$/`).
const MENTION_BOUNDARY = '\\w.+-';

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Resolve which mentioned userIds survived editing. A naive
 * `text.includes('@' + label)` false-matches a prefix: with members `john` and
 * `johnny`, the text `@johnny` would also count `john` as mentioned. Require
 * each `@label` to sit on a token boundary — preceded by start-of-string or a
 * non-mention char, and NOT followed by another mention char — so `@johnny`
 * matches `johnny` only.
 *
 * @param mentioned [userId, label] pairs, as produced by the mention combobox.
 */
export const mentionedUserIds = (text: string, mentioned: Iterable<[string, string]>): string[] => {
  const ids: string[] = [];
  for (const [userId, label] of mentioned) {
    const re = new RegExp(
      `(^|[^${MENTION_BOUNDARY}])@${escapeRegExp(label)}(?![${MENTION_BOUNDARY}])`,
    );
    if (re.test(text)) ids.push(userId);
  }
  return ids;
};

const RELATIVE_STEPS: Array<[number, Intl.RelativeTimeFormatUnit]> = [
  [60, 'second'],
  [60, 'minute'],
  [24, 'hour'],
  [7, 'day'],
  [4.34524, 'week'],
  [12, 'month'],
  [Number.POSITIVE_INFINITY, 'year'],
];

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** "5 minutes ago" style relative timestamp for message bubbles. */
export const relativeTime = (iso: string, now: number = Date.now()): string => {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  let delta = (then - now) / 1000;
  for (const [step, unit] of RELATIVE_STEPS) {
    if (Math.abs(delta) < step) return rtf.format(Math.round(delta), unit);
    delta /= step;
  }
  return '';
};

/**
 * Group consecutive messages by the same author within a short window so the
 * thread renders compact author blocks.
 */
export interface MessageGroup {
  authorId: string;
  authorName: string;
  authorType: 'user' | 'agent';
  messages: DiscussionMessage[];
}

const GROUP_WINDOW_MS = 5 * 60 * 1000;

export const groupMessages = (sorted: DiscussionMessage[]): MessageGroup[] => {
  const groups: MessageGroup[] = [];
  for (const m of sorted) {
    const last = groups[groups.length - 1];
    const lastMessage = last?.messages[last.messages.length - 1];
    if (
      last &&
      lastMessage &&
      last.authorId === m.authorId &&
      last.authorType === m.authorType &&
      Date.parse(m.createdAt) - Date.parse(lastMessage.createdAt) < GROUP_WINDOW_MS
    ) {
      last.messages.push(m);
    } else {
      groups.push({
        authorId: m.authorId,
        authorName: m.authorName,
        authorType: m.authorType,
        messages: [m],
      });
    }
  }
  return groups;
};

/** Instructions in a leading Quorum mention; null means an ordinary message. */
export const quorumMention = (text: string): string | null => {
  const match = /^@quorum(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? match[1]?.trim() || '' : null;
};
