// The notifications of the signed-in person (bell, panel and Notifications page).
// Backed by the notifications Lambda:
//   GET  /users/me/notifications?pageSize=&cursor=     — one page, newest first
//   GET  /users/me/notifications/unread-count
//   POST /users/me/notifications/{notificationId}/read
//   POST /users/me/notifications/read-all
// The person is the authenticated identity: no request names one.
//
// What an entry shows and where it leads comes from the registered type of
// the notification (lambda/shared/notification-registry.js), not from here.

import { afterWrite } from '@/lib/afterWrite';
import { qk } from '@/lib/queryKeys';
import { api, type ApiGetOptions } from './api';

export const NOTIFICATION_PAGE_SIZE = 20;

export interface NotificationEntry {
  notificationId: string;
  /** The registered type of the notification, e.g. `discussion.mention`. */
  eventType: string;
  projectId?: string;
  /** What happened, in one line. */
  text: string;
  /** A second line, for a type that has one. */
  excerpt?: string;
  /** The path in the application the entry opens. Absent when it has none. */
  link?: string;
  /**
   * The occurrence a reply entry shows: the latest reply of its thread.
   * Absent on an entry that is never replaced.
   */
  occurrenceId?: string;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds; absent while the notification is unread. */
  readAt?: number;
}

export interface NotificationPage {
  notifications: NotificationEntry[];
  /** Present when an older entry exists. */
  cursor?: string;
}

const BASE = '/users/me/notifications';

export const notificationsService = {
  list: (cursor?: string, options?: ApiGetOptions) =>
    api.get<NotificationPage>(
      `${BASE}?pageSize=${NOTIFICATION_PAGE_SIZE}${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`,
      options,
    ),

  unreadCount: async (options?: ApiGetOptions) =>
    (await api.get<{ unreadCount: number }>(`${BASE}/unread-count`, options)).unreadCount,

  // The list and the count change together, so both are refreshed after every
  // mark-read, also after one that failed. With `seenOccurrenceId` the entry
  // is marked only while it still shows that occurrence: when a newer reply
  // replaced it in between, the answer is the newer entry, unread.
  markRead: (notificationId: string, seenOccurrenceId?: string) =>
    afterWrite(
      api.post<NotificationEntry>(
        `${BASE}/${encodeURIComponent(notificationId)}/read`,
        seenOccurrenceId ? { occurrenceId: seenOccurrenceId } : {},
      ),
      qk.notifications(),
    ),

  markAllRead: () =>
    afterWrite(api.post<{ marked: number }>(`${BASE}/read-all`, {}), qk.notifications()),
};
