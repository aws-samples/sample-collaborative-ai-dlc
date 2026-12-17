// Browser push in the open application. It shows nothing: a push notification
// is shown by the browser (public/sw.js). Mounted on every page of the
// application (App.tsx), it
// - brings the push subscription of this browser and the platform together
//   again when the application starts with a person signed in
//   (services/notificationDevices.ts), and
// - opens what a push notification leads to when the person selects it, and
//   marks that notification read, as opening its toast or its entry under the
//   bell does.
//
// The service worker tells an open application which notification was
// selected; a window it had to open carries the notification in its address
// (`?notification=<ID>`). An open application nobody is signed in to (the
// sign-in page after the session ran out) cannot open the notification or
// mark it read yet. It puts the notification into the address as well, and
// the address goes through sign-in (components/ProtectedRoute.tsx,
// pages/Login.tsx): the person arrives where the notification leads, and it
// is marked read then.

import { useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { notificationDevicesService } from '@/services/notificationDevices';
import { notificationsService } from '@/services/notifications';

const NOTIFICATION_PARAM = 'notification';

const isNotificationId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

// A mark-read that fails leaves the notification unread and holds nothing up.
const markRead = (notificationId: unknown) => {
  if (!isNotificationId(notificationId)) return;
  void notificationsService.markRead(notificationId).catch(() => {});
};

// A path of the application only, whatever the message says.
const pathOf = (link: unknown) =>
  typeof link === 'string' && /^\/(?!\/)/.test(link) ? link : undefined;

// The path with the notification it is opened from, as the service worker
// writes the address of a window it opens.
const withNotification = (path: string, notificationId: unknown) => {
  if (!isNotificationId(notificationId)) return path;
  const target = new URL(path, window.location.origin);
  target.searchParams.set(NOTIFICATION_PARAM, notificationId);
  return `${target.pathname}${target.search}${target.hash}`;
};

export function PushNotifications() {
  const userId = useAuth().user?.userId;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    if (!userId) return;
    void notificationDevicesService.syncHere(userId).catch((error) => {
      console.error('Failed to bring browser push up to date:', error);
    });
  }, [userId]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const open = (event: MessageEvent) => {
      const message = event.data as { type?: string; notificationId?: unknown; link?: unknown };
      if (message?.type !== 'notification-open') return;
      const path = pathOf(message.link);
      if (!userId) {
        // Nobody is signed in: the notification goes through sign-in in the
        // address, and is opened and marked read after it.
        if (path) void navigate(withNotification(path, message.notificationId));
        return;
      }
      markRead(message.notificationId);
      if (path) void navigate(path);
    };
    const worker = navigator.serviceWorker;
    worker.addEventListener('message', open);
    return () => worker.removeEventListener('message', open);
  }, [userId, navigate]);

  const opened = searchParams.get(NOTIFICATION_PARAM);
  useEffect(() => {
    if (!userId || !opened) return;
    markRead(opened);
    setSearchParams(
      (current) => {
        const rest = new URLSearchParams(current);
        rest.delete(NOTIFICATION_PARAM);
        return rest;
      },
      { replace: true },
    );
  }, [userId, opened, setSearchParams]);

  return null;
}
