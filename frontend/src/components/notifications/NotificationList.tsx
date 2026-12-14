// The list of the signed-in person's notifications, shared by the panel under
// the bell and the Notifications page: both read the same cached list and
// count, so an entry marked read in one is read in the other.

import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Bell, CheckCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { useProjectsCache } from '@/hooks/useProjectsCache';
import { describeNotification } from '@/lib/notificationKinds';
import { notificationListQuery, notificationUnreadCountQuery } from '@/lib/notificationQueries';
import { querySessionOpen } from '@/lib/queryClient';
import { cn } from '@/lib/utils';
import { notificationsService, type NotificationEntry } from '@/services/notifications';

interface NotificationListProps {
  /** The heading of the panel. The page has its own header. */
  title?: ReactNode;
  /** Heading level of the empty and error states (default 3). */
  headingLevel?: 2 | 3;
  /** Called when an entry is opened, so the panel can close. */
  onNavigate?: () => void;
  className?: string;
}

export function NotificationList({
  title,
  headingLevel = 3,
  onNavigate,
  className,
}: NotificationListProps) {
  // Opening the panel or the page refreshes the list and the count.
  const list = useInfiniteQuery({
    ...notificationListQuery(),
    enabled: querySessionOpen,
    refetchOnMount: 'always',
  });
  // The bell keeps the count current on its timer; a second timer here would
  // double the count requests while the list is shown.
  const { data: unreadCount = 0 } = useQuery({
    ...notificationUnreadCountQuery(),
    enabled: querySessionOpen,
    refetchOnMount: 'always',
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
  const markAll = useMutation({ mutationFn: notificationsService.markAllRead });

  const { projects } = useProjectsCache();
  const spaceNames = useMemo(
    () => new Map(projects.map(({ project }) => [project.id, project.name])),
    [projects],
  );

  // A reply entry that moved to the top between two page requests can be in
  // two pages until the next refresh: it is shown once, at its newer place.
  const entries = useMemo(() => {
    const seen = new Set<string>();
    const unique: NotificationEntry[] = [];
    for (const entry of list.data?.pages.flatMap((page) => page.notifications) ?? []) {
      if (seen.has(entry.notificationId)) continue;
      seen.add(entry.notificationId);
      unique.push(entry);
    }
    return unique;
  }, [list.data]);

  const showMarkAll = entries.length > 0 && unreadCount > 0;

  return (
    <div data-testid="notification-list" className={cn('flex min-h-0 flex-col', className)}>
      {(title || showMarkAll) && (
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
          {title}
          {showMarkAll && (
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
              {markAll.isError && (
                <p role="alert" className="text-xs text-destructive">
                  Couldn't mark all as read. Try again.
                </p>
              )}
              <Button
                variant="ghost"
                size="xs"
                onClick={() => markAll.mutate()}
                loading={markAll.isPending}
                data-testid="notifications-mark-all-read"
              >
                <CheckCheck aria-hidden="true" />
                Mark all as read
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {list.isPending ? (
          <LoadingState label="Loading notifications" className="m-3" />
        ) : !list.data ? (
          <ErrorState
            size="section"
            headingLevel={headingLevel}
            title="Couldn't load notifications"
            description="Your notifications are unchanged."
            className="m-3"
            secondaryAction={
              <Button
                variant="outline"
                size="sm"
                onClick={() => void list.refetch()}
                loading={list.isFetching}
                data-testid="notifications-retry"
              >
                Try again
              </Button>
            }
          />
        ) : entries.length === 0 ? (
          <EmptyState
            size="section"
            headingLevel={headingLevel}
            icon={Bell}
            title="No notifications"
            description="Mentions, replies and requests that need you will appear here."
            className="m-3"
          />
        ) : (
          <ul className="divide-y">
            {entries.map((entry) => (
              <NotificationRow
                key={entry.notificationId}
                entry={entry}
                spaceName={entry.projectId ? spaceNames.get(entry.projectId) : undefined}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        )}

        {entries.length > 0 && list.hasNextPage && (
          <div className="flex flex-wrap items-center justify-center gap-2 border-t px-3 py-2">
            {list.isFetchNextPageError ? (
              <>
                <p role="alert" className="text-xs text-destructive">
                  Couldn't load older notifications.
                </p>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void list.fetchNextPage()}
                  loading={list.isFetchingNextPage}
                  data-testid="notifications-load-older-retry"
                >
                  Try again
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void list.fetchNextPage()}
                loading={list.isFetchingNextPage}
                data-testid="notifications-load-older"
              >
                Load older notifications
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function NotificationRow({
  entry,
  spaceName,
  onNavigate,
}: {
  entry: NotificationEntry;
  spaceName?: string;
  onNavigate?: () => void;
}) {
  const view = describeNotification(entry);
  const unread = entry.readAt == null;
  // "Mark as read" is about the reply the row shows. A newer reply that
  // replaced it since the list was read stays unread, and the refresh that
  // follows shows it.
  const mark = useMutation({
    mutationFn: () => notificationsService.markRead(entry.notificationId, entry.occurrenceId),
  });

  // Opening an entry shows its thread, newer replies included, so it marks
  // whatever the entry holds by then. A mark-read that fails leaves the entry
  // unread and never holds the navigation back.
  const open = () => {
    if (unread) void notificationsService.markRead(entry.notificationId).catch(() => {});
    onNavigate?.();
  };

  return (
    <li
      className={cn('px-3 py-2.5', unread && 'bg-accent/40')}
      data-testid="notification-entry"
      data-unread={unread}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          {view.link ? (
            <Link
              to={view.link.to}
              state={view.link.state}
              onClick={open}
              className={cn(
                'inline-flex min-h-6 items-center rounded-sm text-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                unread ? 'font-semibold' : 'font-normal',
              )}
            >
              {view.text}
            </Link>
          ) : (
            <p className={cn('text-sm', unread ? 'font-semibold' : 'font-normal')}>{view.text}</p>
          )}
          {view.excerpt && (
            <p className="line-clamp-2 break-words text-xs text-muted-foreground">{view.excerpt}</p>
          )}
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span className={unread ? 'font-medium text-foreground' : undefined}>
              {unread ? 'Unread' : 'Read'}
            </span>
            <span aria-hidden="true">·</span>
            {spaceName && (
              <>
                <span className="max-w-full truncate">{spaceName}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <RelativeTime value={entry.createdAt} />
          </p>
        </div>
        {unread && (
          <Button
            variant="ghost"
            size="xs"
            className="shrink-0"
            onClick={() => mark.mutate()}
            loading={mark.isPending}
            aria-label={`Mark as read: ${view.text}`}
          >
            Mark as read
          </Button>
        )}
      </div>
      {unread && mark.isError && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          Couldn't mark this notification as read. Try again.
        </p>
      )}
    </li>
  );
}
