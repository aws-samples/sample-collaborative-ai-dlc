import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation();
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
                  {t('notifications.markAllFailed')}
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
                {t('notifications.markAll')}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {list.isPending ? (
          <LoadingState label={t('notifications.loading')} className="m-3" />
        ) : !list.data ? (
          <ErrorState
            size="section"
            headingLevel={headingLevel}
            title={t('notifications.loadError')}
            description={t('notifications.unchanged')}
            className="m-3"
            secondaryAction={
              <Button
                variant="outline"
                size="sm"
                onClick={() => void list.refetch()}
                loading={list.isFetching}
                data-testid="notifications-retry"
              >
                {t('notifications.tryAgain')}
              </Button>
            }
          />
        ) : entries.length === 0 ? (
          <EmptyState
            size="section"
            headingLevel={headingLevel}
            icon={Bell}
            title={t('notifications.empty')}
            description={t('notifications.emptyHint')}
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
                  {t('notifications.olderError')}
                </p>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void list.fetchNextPage()}
                  loading={list.isFetchingNextPage}
                  data-testid="notifications-load-older-retry"
                >
                  {t('notifications.tryAgain')}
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
                {t('notifications.older')}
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
  const { t } = useTranslation();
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
          {entry.link ? (
            <Link
              to={entry.link}
              onClick={open}
              className={cn(
                'inline-flex min-h-6 items-center rounded-sm text-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                unread ? 'font-semibold' : 'font-normal',
              )}
            >
              {entry.text}
            </Link>
          ) : (
            <p className={cn('text-sm', unread ? 'font-semibold' : 'font-normal')}>{entry.text}</p>
          )}
          {entry.excerpt && (
            <p className="line-clamp-2 break-words text-xs text-muted-foreground">
              {entry.excerpt}
            </p>
          )}
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span className={unread ? 'font-medium text-foreground' : undefined}>
              {unread ? t('notifications.unread') : t('notifications.read')}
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
            aria-label={t('notifications.markLabel', { text: entry.text })}
          >
            {t('notifications.mark')}
          </Button>
        )}
      </div>
      {unread && mark.isError && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {t('notifications.markError')}
        </p>
      )}
    </li>
  );
}
