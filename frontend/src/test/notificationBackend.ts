// A stand-in for the notification service behind a mocked `@/services/api`,
// for the tests of the bell, the panel and the page. It keeps its own records
// and answers with copies, so a screen shows a change only after it reads the
// service again.

import type { Mock } from 'vitest';
import type { NotificationEntry } from '@/services/notifications';

export const NOTIFICATION_READ_AT = 1_800_000_000_000;

type Failure = 'list' | 'older' | 'count' | 'markRead' | 'markAll';

export interface NotificationBackend {
  entries: NotificationEntry[];
  /** Replaces the count of the unread `entries`, e.g. for a count above the list. */
  unreadCount?: number;
  failing: Set<Failure>;
  /** Requests made so far. */
  calls: { list: number; older: number; count: number };
  /** While set, list requests wait for it. */
  listGate?: Promise<void>;
}

const BASE = '/users/me/notifications';

export function sampleNotification(
  index: number,
  fields: Partial<NotificationEntry> = {},
): NotificationEntry {
  return {
    notificationId: `n${index}`,
    eventType: 'discussion.mention',
    projectId: 'p1',
    intentId: 'i1',
    target: { discussionId: `d${index}`, messageId: `m${index}` },
    display: { authorName: `Author ${index}`, excerpt: `Excerpt ${index}` },
    createdAt: Date.now() - index * 60_000,
    ...fields,
  };
}

export const sampleNotifications = (count: number, fields: Partial<NotificationEntry> = {}) =>
  Array.from({ length: count }, (_, index) => sampleNotification(index + 1, fields));

export function notificationBackend(
  api: { get: Mock; post: Mock },
  entries: NotificationEntry[] = [],
): NotificationBackend {
  const backend: NotificationBackend = {
    entries,
    failing: new Set(),
    calls: { list: 0, older: 0, count: 0 },
  };
  const unavailable = () => new Error('Service unavailable');

  api.get.mockReset().mockImplementation(async (path: string) => {
    const url = new URL(path, 'http://api.test');
    if (url.pathname === `${BASE}/unread-count`) {
      backend.calls.count++;
      if (backend.failing.has('count')) throw unavailable();
      return {
        unreadCount:
          backend.unreadCount ?? backend.entries.filter((entry) => entry.readAt == null).length,
      };
    }
    if (url.pathname !== BASE) throw new Error(`Unexpected GET ${path}`);
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const size = Number(url.searchParams.get('pageSize'));
    backend.calls[start ? 'older' : 'list']++;
    await backend.listGate;
    if (backend.failing.has(start ? 'older' : 'list')) throw unavailable();
    const end = start + size;
    return {
      notifications: backend.entries.slice(start, end).map((entry) => ({ ...entry })),
      ...(end < backend.entries.length ? { cursor: String(end) } : {}),
    };
  });

  api.post
    .mockReset()
    .mockImplementation(async (path: string, body?: { occurrenceId?: string }) => {
      if (path === `${BASE}/read-all`) {
        if (backend.failing.has('markAll')) throw unavailable();
        const unread = backend.entries.filter((entry) => entry.readAt == null);
        for (const entry of unread) entry.readAt = NOTIFICATION_READ_AT;
        backend.unreadCount = undefined;
        return { marked: unread.length };
      }
      const id = /^\/users\/me\/notifications\/([^/]+)\/read$/.exec(path)?.[1];
      if (!id) throw new Error(`Unexpected POST ${path}`);
      if (backend.failing.has('markRead')) throw unavailable();
      const entry = backend.entries.find((item) => item.notificationId === decodeURIComponent(id));
      if (!entry) throw new Error('Notification not found');
      // An entry that shows another occurrence than the one named stays unread.
      const seen = body?.occurrenceId;
      if (seen === undefined || seen === entry.occurrenceId) entry.readAt ??= NOTIFICATION_READ_AT;
      return { ...entry };
    });

  return backend;
}
