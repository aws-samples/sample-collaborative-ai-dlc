// The service worker of the application. It does one thing: browser push. It
// shows a notification the platform sent as a Web Push message
// (lambda/notification-delivery/web-push.js), also while the application is
// closed, and it opens the application where the notification leads.
//
// It handles no request and keeps no cache, so it changes nothing about how
// the application loads. The application registers it when a person turns
// browser push on (src/lib/webPush.ts).

// A new version takes over at once: there is no cache an open page could
// depend on.
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

const messageOf = (event) => {
  try {
    return (event.data && event.data.json()) || {};
  } catch {
    return {};
  }
};

const textOf = (value) => (typeof value === 'string' && value !== '' ? value : undefined);

// A browser expects a notification for every push message, so one is shown
// also for a message this version cannot read.
self.addEventListener('push', (event) => {
  const message = messageOf(event);
  const notificationId = textOf(message.notificationId);
  // One occurrence of a notification. A message that is delivered twice has
  // the same tag and is shown once.
  const tag = notificationId ? `${notificationId}:${message.createdAt}` : undefined;

  event.waitUntil(
    (async () => {
      // A newer occurrence (a further reply in a thread) takes the place of
      // the one before it.
      if (tag) {
        const shown = await self.registration.getNotifications().catch(() => []);
        for (const notification of shown) {
          if (notification.data?.notificationId === notificationId && notification.tag !== tag) {
            notification.close();
          }
        }
      }
      await self.registration.showNotification(textOf(message.title) ?? 'You have a notification', {
        body: textOf(message.body),
        tag,
        icon: '/icons/icon-192.png',
        data: { notificationId, link: textOf(message.link) },
      });
    })(),
  );
});

// The address a notification opens: a path of the application, whatever the
// message says.
const targetOf = (link) => {
  try {
    const target = new URL(link ?? '/', self.location.origin);
    if (target.origin === self.location.origin) return target;
  } catch {
    // Not an address: the start page.
  }
  return new URL('/', self.location.origin);
};

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { notificationId, link } = event.notification.data ?? {};
  const target = targetOf(link);

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open =
        windows.find((client) => client.focused) ??
        windows.find((client) => client.visibilityState === 'visible') ??
        windows[0];
      // An open application goes there itself and keeps what it holds
      // (src/components/notifications/PushNotifications.tsx). It listens on
      // every page: one nobody is signed in to, the sign-in page after the
      // session ran out, takes the notification with it through sign-in.
      if (open) {
        await open.focus().catch(() => {});
        const message = {
          type: 'notification-open',
          notificationId,
          link: `${target.pathname}${target.search}${target.hash}`,
        };
        // `open` is a client of this service worker, and Client.postMessage
        // takes no target origin: the rule is about window.postMessage.
        // eslint-disable-next-line unicorn/require-post-message-target-origin
        open.postMessage(message);
        return;
      }
      // A new window says which notification it was opened from, so that the
      // application marks it read.
      if (notificationId) target.searchParams.set('notification', notificationId);
      await self.clients.openWindow(target.href);
    })(),
  );
});
