import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';
import { notificationsService } from '@/services/notifications';
import { qk } from './queryKeys';

export const NOTIFICATION_REFRESH_MS = 30_000;

// No realtime channel reaches the bell. Its queries reload on a timer while
// the tab is visible and when the tab returns to the foreground, which the
// shared client leaves off for everything else.
const refresh = {
  refetchInterval: NOTIFICATION_REFRESH_MS,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: 'always',
} as const;

export const notificationUnreadCountQuery = () =>
  queryOptions({
    queryKey: qk.notificationUnreadCount(),
    queryFn: ({ signal }) => notificationsService.unreadCount({ signal }),
    ...refresh,
  });

export const notificationListQuery = () =>
  infiniteQueryOptions({
    queryKey: qk.notificationList(),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => notificationsService.list(pageParam, { signal }),
    getNextPageParam: (last) => last.cursor,
    ...refresh,
  });
