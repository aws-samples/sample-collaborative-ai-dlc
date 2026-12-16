// The list of the signed-in person's notifications, shared by the panel under
// the bell and the Notifications page: both read the same cached list and
// count, so an entry marked read in one is read in the other.

import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Bell, CheckCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { useProjectsCache } from '@/hooks/useProjectsCache';
import { formatAbsolute } from '@/lib/timeAgo';
import { notificationListQuery, notificationUnreadCountQuery } from '@/lib/notificationQueries';
import { querySessionOpen } from '@/lib/queryClient';
import { cn } from '@/lib/utils';
import { notificationsService, type NotificationEntry } from '@/services/notifications';

interface NotificationListProps {
  /** The heading of the panel. The page has its own header. */
  title?: ReactNode;
  /** The heading in `title`, which takes the focus after "Mark all as read". */
  titleRef?: RefObject<HTMLElement | null>;
  /** Heading level of the empty and error states (default 3). */
  headingLevel?: 2 | 3;
  /** Called when an entry is opened, so the panel can close. */
  onNavigate?: () => void;
  className?: string;
}

export function NotificationList({
  title,
  titleRef,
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
  // A button that went away or a description that changed under the focus is
  // not read out, so the result of "Mark as read" and "Mark all as read" is
  // said here. Each one is a new node, so the same text twice is said twice.
  const [announcement, setAnnouncement] = useState({ text: '', count: 0 });
  const announce = (text: string) => setAnnouncement(({ count }) => ({ text, count: count + 1 }));

  const markAll = useMutation({
    mutationFn: notificationsService.markAllRead,
    onSuccess: () => announce('Marked all as read'),
  });
  const listRef = useRef<HTMLUListElement>(null);
  // "Mark all as read" is disabled while its request is on its way and goes
  // away once nothing is unread, so the focus moves before it is sent: to the
  // heading of the panel, or to the list on the page, whose heading is outside.
  const markAllRead = () => {
    (titleRef?.current ?? listRef.current)?.focus();
    markAll.mutate();
  };
  // A failure keeps "Mark all as read" for another try, so the focus goes back
  // to it, unless the person has moved it meanwhile.
  const markAllRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!markAll.isError) return;
    if (document.activeElement === (titleRef?.current ?? listRef.current)) {
      markAllRef.current?.focus();
    }
  }, [markAll.isError, titleRef]);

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

  // "Load older notifications" is disabled while the page loads, then goes away
  // after the last one or gives way to "Try again" when the page fails. So the
  // focus moves to the first entry the page added, or to "Try again", unless
  // the person has moved it meanwhile.
  const [focusEntryId, setFocusEntryId] = useState<string>();
  const [focusRetry, setFocusRetry] = useState(false);
  const retryRef = useRef<HTMLButtonElement>(null);
  const loadOlder = async (control: HTMLElement) => {
    const shown = new Set(entries.map((entry) => entry.notificationId));
    const { data, isFetchNextPageError } = await list.fetchNextPage();
    if (!isFocusStillOn(control)) return;
    if (isFetchNextPageError) {
      setFocusRetry(true);
      return;
    }
    const added = data?.pages
      .at(-1)
      ?.notifications.find((entry) => !shown.has(entry.notificationId));
    if (added) setFocusEntryId(added.notificationId);
  };
  // "Try again" can take the focus once it is shown and no longer disabled.
  useEffect(() => {
    const retry = retryRef.current;
    if (!focusRetry || !retry || retry.disabled) return;
    retry.focus();
    setFocusRetry(false);
  }, [focusRetry, list.isFetchNextPageError, list.isFetchingNextPage]);

  return (
    <div data-testid="notification-list" className={cn('flex min-h-0 flex-col', className)}>
      <p aria-live="polite" className="sr-only">
        <span key={announcement.count}>{announcement.text}</span>
      </p>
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
                ref={markAllRef}
                variant="ghost"
                size="xs"
                onClick={markAllRead}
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
          // On the page, the list takes the focus after "Mark all as read", and
          // its heading is outside it, so the list has a name of its own.
          <ul
            ref={listRef}
            tabIndex={-1}
            aria-label="Notifications"
            className="divide-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {entries.map((entry) => (
              <NotificationRow
                key={entry.notificationId}
                entry={entry}
                spaceName={entry.projectId ? spaceNames.get(entry.projectId) : undefined}
                onNavigate={onNavigate}
                focusRequested={entry.notificationId === focusEntryId}
                onFocused={() => setFocusEntryId(undefined)}
                onMarkedRead={() => announce(`Marked as read: ${entry.text}`)}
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
                  ref={retryRef}
                  variant="outline"
                  size="xs"
                  onClick={(event) => void loadOlder(event.currentTarget)}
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
                onClick={(event) => void loadOlder(event.currentTarget)}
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

// Whether the focus is still where pressing `control` left it: on the control,
// or on the page once the control was disabled or went away.
function isFocusStillOn(control: HTMLElement) {
  const active = document.activeElement;
  return active === control || active === null || active === document.body;
}

function NotificationRow({
  entry,
  spaceName,
  onNavigate,
  focusRequested = false,
  onFocused,
  onMarkedRead,
}: {
  entry: NotificationEntry;
  spaceName?: string;
  onNavigate?: () => void;
  /** Moves the focus to the entry, e.g. the first one a page added. */
  focusRequested?: boolean;
  /** Called once the focus has moved, so a later mount does not move it again. */
  onFocused?: () => void;
  onMarkedRead?: () => void;
}) {
  const unread = entry.readAt == null;
  const detailsId = useId();
  const details = [unread ? 'Unread' : 'Read', spaceName, formatAbsolute(entry.createdAt)]
    .filter(Boolean)
    .join(', ');
  // The link of the entry, or its text when it leads nowhere.
  const focusTarget = useRef<HTMLElement | null>(null);
  const setFocusTarget = (node: HTMLElement | null) => {
    focusTarget.current = node;
  };
  useEffect(() => {
    if (!focusRequested) return;
    focusTarget.current?.focus();
    onFocused?.();
  }, [focusRequested, onFocused]);
  // "Mark as read" is about the reply the row shows. A newer reply that
  // replaced it since the list was read stays unread, and the refresh that
  // follows shows it.
  const mark = useMutation({
    mutationFn: () => notificationsService.markRead(entry.notificationId, entry.occurrenceId),
    onSuccess: onMarkedRead,
  });

  // Opening an entry shows its thread, newer replies included, so it marks
  // whatever the entry holds by then. A mark-read that fails leaves the entry
  // unread and never holds the navigation back.
  const open = () => {
    if (unread) void notificationsService.markRead(entry.notificationId).catch(() => {});
    onNavigate?.();
  };

  // "Mark as read" is disabled while its request is on its way and goes away
  // once it succeeds, so the focus moves to the entry before it is sent.
  const markRead = () => {
    focusTarget.current?.focus();
    mark.mutate();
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
              ref={setFocusTarget}
              to={entry.link}
              aria-describedby={detailsId}
              onClick={open}
              className={cn(
                'inline-flex min-h-6 items-center rounded-sm text-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                unread ? 'font-semibold' : 'font-normal',
              )}
            >
              {entry.text}
            </Link>
          ) : (
            <p
              ref={setFocusTarget}
              tabIndex={-1}
              aria-describedby={detailsId}
              className={cn(
                'rounded-sm text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                unread ? 'font-semibold' : 'font-normal',
              )}
            >
              {entry.text}
            </p>
          )}
          {entry.excerpt && (
            <p className="line-clamp-2 break-words text-xs text-muted-foreground">
              {entry.excerpt}
            </p>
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
            <RelativeTime value={entry.createdAt} focusable={false} />
          </p>
          {/* The time is no Tab stop of its own, so the exact date it shows on
              hover is part of what a screen reader says for the entry. */}
          <span id={detailsId} hidden>
            {details}
          </span>
        </div>
        {unread && (
          <Button
            variant="ghost"
            size="xs"
            className="shrink-0"
            onClick={markRead}
            loading={mark.isPending}
            aria-label={`Mark as read: ${entry.text}`}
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
