// The browser push channel: sends a notification as a Web Push message to
// every device its recipient registered
// (lambda/shared/notification-push-devices.js). The message is encrypted for
// the browser of the device (RFC 8291) and signed with the key pair of the
// platform (VAPID, RFC 8292; lambda/shared/notification-vapid.js); the
// `web-push` library does both. The push service of the browser vendor
// passes the message on and cannot read it.
//
// The message holds what the service worker of the application shows
// (frontend/public/sw.js): the ID and the type of the notification, the line
// and the excerpt the inbox shows for it, and the path it opens. A push
// service has to accept 4,096 bytes; the message stays far below that.
//
// What a push service answers decides what happens to a device:
//   accepted                 the message is on its way
//   gone (404, 410)          the browser dropped the subscription: the device
//                            is removed, and only that one. A push service
//                            also says gone for the first seconds of a new
//                            subscription, so a device that was registered
//                            within the last minute is tried later instead
//   try later (429, 5xx), no answer
//                            the notification is handed back to the stream,
//                            which tries it again within its limits
//   refused (anything else)  logged and left: trying again would not help
// The channel is done for a notification when every device of the person has
// been accepted, removed or refused. One device that asks to try later makes
// the notification come again for all of them; a device that got the message
// before shows it once, because the browser replaces a notification that has
// the same ID and time.
//
// A device that subscribed with the public key of an earlier key pair is not
// sent to, and it is removed. Without a key pair nothing is sent.
//
// A request goes to an HTTPS address of a push service and nowhere else, and
// it follows no redirect. No log line holds an endpoint, a key or the text of
// a notification: a line about a device that was not accepted names the push
// service and its status.
import { createHash } from 'node:crypto';
import { generateRequestDetails } from 'web-push';
import { notificationEntryOf } from '../shared/notification-entry.js';
import { isPushServiceEndpoint } from '../shared/notification-push-devices.js';
import { vapidPublicKeyOf } from '../shared/notification-vapid.js';

// How long a push service keeps a message for a device that is offline.
export const PUSH_TTL_SECONDS = 24 * 60 * 60;
// How long a push service is given to answer.
export const PUSH_TIMEOUT_MS = 5000;
// How long after its registration a device is not removed on the word of a
// push service. Seen with Chrome: a message sent right after the browser
// subscribed is answered 410, and one sent five seconds later is accepted.
export const PUSH_NEW_DEVICE_MS = 60_000;

const TITLE_MAX_LENGTH = 120;
const BODY_MAX_LENGTH = 240;

const clipped = (text, max) =>
  typeof text === 'string' && text.length > max ? `${text.slice(0, max - 1)}…` : text;

// What the service worker receives for a notification.
export const pushMessageOf = (record) => {
  const { notificationId, eventType, createdAt, text, excerpt, link } = notificationEntryOf(record);
  return {
    notificationId,
    eventType,
    createdAt,
    title: clipped(text, TITLE_MAX_LENGTH),
    ...(excerpt ? { body: clipped(excerpt, BODY_MAX_LENGTH) } : {}),
    ...(link ? { link } : {}),
  };
};

// A push service keeps one message per topic for a device that is offline,
// so a newer occurrence of a notification replaces the one before it.
const topicOf = (notificationId) =>
  createHash('sha256').update(notificationId).digest('base64url').slice(0, 32);

const outcomeOf = (status) => {
  if (status >= 200 && status < 300) return 'accepted';
  if (status === 404 || status === 410) return 'gone';
  if (status === 429 || status >= 500) return 'later';
  return 'refused';
};

// `devices` is the device library, `channelSettings({ fresh })` gives what the
// platform stored for the channel (`publicKey` and `contact`), and
// `privateKey({ fresh })` gives the private key. `fetch` sends a request; the
// one of the runtime unless a test supplies a stand-in for a push service.
// The returned function sends one notification to the devices of `userId`.
export const createWebPushSender =
  ({
    devices,
    channelSettings,
    privateKey,
    fetch = globalThis.fetch,
    logger,
    clock = () => Date.now(),
  }) =>
  async ({ userId, record }) => {
    const registered = await devices.listDevices(userId);
    if (registered.length === 0) return;

    // The public key the platform gives to browsers, and the private key if
    // it is the one that belongs to it.
    const keysOf = async (fresh) => {
      const [{ publicKey, contact }, secret] = await Promise.all([
        channelSettings({ fresh }),
        privateKey({ fresh }),
      ]);
      const paired = Boolean(publicKey) && vapidPublicKeyOf(secret) === publicKey;
      return { publicKey, contact, privateKey: paired ? secret : undefined };
    };
    // The keys read last serve until something does not fit them: a device
    // with another key, or halves that do not belong together. Then a key
    // pair was generated meanwhile, and both are read again.
    let keys = await keysOf(false);
    if (!keys.privateKey || registered.some((device) => device.publicKey !== keys.publicKey)) {
      keys = await keysOf(true);
    }
    if (!keys.publicKey) return;
    if (!keys.privateKey) {
      throw new Error('The private key of browser push does not belong to the public key');
    }

    const message = JSON.stringify(pushMessageOf(record));
    const options = {
      vapidDetails: {
        subject: keys.contact,
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
      },
      TTL: PUSH_TTL_SECONDS,
      topic: topicOf(record.notificationId),
    };

    // Resolves to what became of the message for one device, with the answer
    // of the push service where there was one.
    const sendTo = async ({ endpoint, p256dh, auth, createdAt }) => {
      if (!isPushServiceEndpoint(endpoint)) return { outcome: 'refused' };
      const { hostname } = new URL(endpoint);
      let request;
      try {
        request = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, message, options);
      } catch {
        return { outcome: 'refused', answer: `${hostname} not encrypted` };
      }
      // The runtime sets the length of the body itself.
      const { 'Content-Length': _, ...headers } = request.headers;
      try {
        const response = await fetch(endpoint, {
          method: request.method,
          headers: Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [name, String(value)]),
          ),
          body: request.body,
          redirect: 'manual',
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
        });
        await response.body?.cancel();
        const answered = outcomeOf(response.status);
        // A subscription the push service may not know yet.
        const young = clock() - createdAt < PUSH_NEW_DEVICE_MS;
        const outcome = answered === 'gone' && young ? 'later' : answered;
        return outcome === 'accepted'
          ? { outcome }
          : { outcome, answer: `${hostname} ${response.status}` };
      } catch (error) {
        return { outcome: 'later', answer: `${hostname} ${error?.name ?? 'Error'}` };
      }
    };

    const current = registered.filter((device) => device.publicKey === keys.publicKey);
    const outdated = registered.filter((device) => device.publicKey !== keys.publicKey);
    const results = await Promise.all(current.map(sendTo));
    const count = (outcome) => results.filter((result) => result.outcome === outcome).length;

    const gone = current.filter((_, index) => results[index].outcome === 'gone');
    await Promise.all(
      [...gone, ...outdated].map(({ deviceId }) => devices.removeDevice(userId, deviceId)),
    );

    // The name of a push service and its status say where a problem is and
    // name nobody.
    if (count('accepted') !== results.length || outdated.length > 0) {
      logger.warn('Browser push not accepted by every device', {
        event: 'NotificationPushOutcome',
        accepted: count('accepted'),
        gone: count('gone'),
        later: count('later'),
        refused: count('refused'),
        outdated: outdated.length,
        answers: results.flatMap(({ answer }) => (answer ? [answer] : [])),
      });
    }
    if (count('later') > 0) throw new Error('A push service asked to try again later');
  };
