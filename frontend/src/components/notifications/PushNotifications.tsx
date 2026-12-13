// Browser push in the open application. It shows nothing: a push notification
// is shown by the browser (public/sw.js). Mounted while a person is signed in,
// it
// - brings the push subscription of this browser and the platform together
//   again when the application starts (services/notificationDevices.ts), and
// - opens what a push notification leads to when the person selects it, and
//   marks that notification read, as opening its toast or its entry under the
//   bell does.
//
// The service worker tells an open application which notification was
// selected; a window it had to open carries the notification in its address
// (`?notification=<ID>`).

import { useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { notificationDevicesService } from '@/services/notificationDevices';
import { notificationsService } from '@/services/notifications';

const NOTIFICATION_PARAM = 'notification';

// A mark-read that fails leaves the notification unread and holds nothing up.
const markRead = (notificationId: unknown) => {
  if (typeof notificationId !== 'string' || notificationId === '') return;
  void notificationsService.markRead(notificationId).catch(() => {});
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
    if (!userId || !('serviceWorker' in navigator)) return;
    const open = (event: MessageEvent) => {
      const message = event.data as { type?: string; notificationId?: unknown; link?: unknown };
      if (message?.type !== 'notification-open') return;
      markRead(message.notificationId);
      // A path of the application only, whatever the message says.
      if (typeof message.link === 'string' && /^\/(?!\/)/.test(message.link)) {
        void navigate(message.link);
      }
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
