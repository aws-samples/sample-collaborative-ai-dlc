// The in-app channel in the browser. While a person is signed in, the app
// keeps the socket of their personal channel open on every page; a
// notification delivered on it (lambda/notification-delivery) is shown here
// for a moment and brings the bell up to date.
//
// A toast is the entry the list under the bell shows, in the shape the inbox
// returns it. Opening it marks the notification read, as opening it in the
// list does; dismissing it, or letting it pass, leaves the notification
// unread under the bell.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Bell, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { refreshAfterWrite } from '@/lib/afterWrite';
import { qk } from '@/lib/queryKeys';
import { personalChannel } from '@/lib/realtimeToken';
import { notificationsService, type NotificationEntry } from '@/services/notifications';
import { personalRealtimeService } from '@/services/realtime';

export const NOTIFICATION_TOAST_MS = 8000;
const MAX_TOASTS = 3;
// Occurrences remembered, so that one delivered twice is shown once.
const REMEMBERED = 50;

interface Toast {
  /** One occurrence of a notification: a newer reply reuses the notification. */
  key: string;
  entry: NotificationEntry;
}

const entryOf = (data: unknown): NotificationEntry | null => {
  const entry = (data as { notification?: Partial<NotificationEntry> } | null)?.notification;
  return typeof entry?.notificationId === 'string' && typeof entry.text === 'string'
    ? (entry as NotificationEntry)
    : null;
};

export function NotificationToasts() {
  const userId = useAuth().user?.userId;
  const [toasts, setToasts] = useState<Toast[]>([]);
  const shown = useRef<string[]>([]);

  useEffect(() => {
    if (!userId) return;
    const connection = personalRealtimeService.acquireConnection(personalChannel(userId), {
      userId,
    });
    // The service keeps trying to connect; until it does, the bell still
    // reloads on its timer.
    connection.ready.catch(() => {});
    const unsubscribe = personalRealtimeService.on('notification', (data) => {
      const entry = entryOf(data);
      if (!entry) return;
      const key = `${entry.notificationId}:${entry.createdAt}`;
      if (shown.current.includes(key)) return;
      shown.current = [...shown.current.slice(1 - REMEMBERED), key];
      refreshAfterWrite(qk.notifications());
      setToasts((current) => [
        ...current
          .filter((toast) => toast.entry.notificationId !== entry.notificationId)
          .slice(1 - MAX_TOASTS),
        { key, entry },
      ]);
    });
    return () => {
      unsubscribe();
      connection.release();
      shown.current = [];
      setToasts([]);
    };
  }, [userId]);

  const remove = useCallback(
    (key: string) => setToasts((current) => current.filter((toast) => toast.key !== key)),
    [],
  );

  return (
    <div
      aria-live="polite"
      data-testid="notification-toasts"
      // `bottom-10` keeps the stack clear of the status bar (`h-6`) of the shell.
      className="pointer-events-none fixed bottom-10 right-4 z-50 flex w-[min(20rem,calc(100vw-2rem))] flex-col gap-2"
    >
      {toasts.map(({ key, entry }) => (
        <NotificationToast key={key} entry={entry} onClose={() => remove(key)} />
      ))}
    </div>
  );
}

function NotificationToast({ entry, onClose }: { entry: NotificationEntry; onClose: () => void }) {
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const timer = window.setTimeout(() => close.current(), NOTIFICATION_TOAST_MS);
    return () => clearTimeout(timer);
  }, []);

  // A mark-read that fails leaves the entry unread and never holds the
  // navigation back.
  const open = () => {
    void notificationsService.markRead(entry.notificationId).catch(() => {});
    onClose();
  };

  return (
    <div
      data-testid="notification-toast"
      className="pointer-events-auto flex items-start gap-2 rounded-lg border bg-background p-3 shadow-lg animate-in slide-in-from-bottom-2"
    >
      <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10">
        <Bell className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="break-words text-xs font-medium">{entry.text}</p>
        {entry.excerpt && (
          <p className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
            {entry.excerpt}
          </p>
        )}
        {entry.link && (
          <Link
            to={entry.link}
            onClick={open}
            aria-label={`Open: ${entry.text}`}
            className="mt-0.5 inline-flex min-h-6 items-center rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Open
          </Link>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="h-6 w-6 shrink-0"
        onClick={onClose}
        aria-label={`Dismiss: ${entry.text}`}
      >
        <X className="h-3 w-3" aria-hidden="true" />
      </Button>
    </div>
  );
}
