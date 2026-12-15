// Browser push in this browser: whether it can be used, the service worker,
// the push subscription, and what this browser remembers about it. The calls
// to the platform are in services/notificationDevices.ts.
//
// A push subscription belongs to the browser, not to an account: it keeps
// receiving until it is unsubscribed. So the browser remembers which person
// turned push on, and the application ends a subscription that another
// person, or nobody, would otherwise inherit.

export const SERVICE_WORKER_URL = '/sw.js';

const DEVICE_STORAGE_KEY = 'aidlc-push-device';

/**
 * `supported`: push can be turned on here. `install`: an iPhone or iPad,
 * where push exists only for the application on the Home Screen.
 * `unsupported`: this browser has no push.
 */
export type PushSupport = 'supported' | 'install' | 'unsupported';

export function pushSupport(): PushSupport {
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) {
    return 'supported';
  }
  // An iPad says it is a Mac; it is the one with a touch screen.
  const apple =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);
  const installed =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as { standalone?: boolean }).standalone === true;
  return apple && !installed ? 'install' : 'unsupported';
}

export const pushPermission = (): NotificationPermission =>
  'Notification' in window ? Notification.permission : 'denied';

/** Asks the person. Call it from a click: a browser asks only then. */
export const requestPushPermission = (): Promise<NotificationPermission> =>
  Notification.requestPermission();

// ── What this browser remembers ──

export interface RememberedPushDevice {
  /** The person who turned push on in this browser. */
  userId: string;
  deviceId: string;
}

export function rememberedPushDevice(): RememberedPushDevice | null {
  try {
    const stored = JSON.parse(window.localStorage.getItem(DEVICE_STORAGE_KEY) ?? 'null');
    return typeof stored?.userId === 'string' && typeof stored.deviceId === 'string'
      ? { userId: stored.userId, deviceId: stored.deviceId }
      : null;
  } catch {
    return null;
  }
}

export function rememberPushDevice(device: RememberedPushDevice): void {
  try {
    window.localStorage.setItem(DEVICE_STORAGE_KEY, JSON.stringify(device));
  } catch {
    // Without storage the next visit takes the subscription for somebody
    // else's and ends it: push is then turned on again by hand.
  }
}

export function forgetPushDevice(): void {
  try {
    window.localStorage.removeItem(DEVICE_STORAGE_KEY);
  } catch {
    // Nothing was remembered.
  }
}

// ── The subscription ──

const bytesOf = (base64url: string): Uint8Array<ArrayBuffer> => {
  const base64 = base64url.replaceAll('-', '+').replaceAll('_', '/');
  const text = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  const bytes = new Uint8Array(new ArrayBuffer(text.length));
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
  return bytes;
};

const base64urlOf = (buffer: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

/** Whether the subscription was made with this public key of the platform. */
export function subscribedWith(subscription: PushSubscription, publicKey: string): boolean {
  const key = subscription.options?.applicationServerKey;
  return key != null && base64urlOf(key) === publicKey;
}

/** The subscription of this browser, or `null` when it has none. */
export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== 'supported') return null;
  const registration = await navigator.serviceWorker.getRegistration(SERVICE_WORKER_URL);
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/**
 * The subscription of this browser for the public key of the platform. One
 * that was made with another key is replaced: a push service accepts a
 * message only from the key a browser subscribed with. The person must have
 * allowed notifications.
 */
export async function subscribeToPush(publicKey: string): Promise<PushSubscription> {
  await navigator.serviceWorker.register(SERVICE_WORKER_URL);
  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  if (existing && subscribedWith(existing, publicKey)) return existing;
  if (existing) await existing.unsubscribe();
  return registration.pushManager.subscribe({
    // Every message is shown as a notification (public/sw.js).
    userVisibleOnly: true,
    applicationServerKey: bytesOf(publicKey),
  });
}

/** A name a person recognises the device by, e.g. "Chrome on macOS". */
export function pushDeviceLabel(): string {
  const agent = navigator.userAgent;
  const browser =
    [
      ['Edg/', 'Edge'],
      ['OPR/', 'Opera'],
      ['Firefox/', 'Firefox'],
      ['Chrome/', 'Chrome'],
      ['Safari/', 'Safari'],
    ].find(([mark]) => agent.includes(mark))?.[1] ?? 'Browser';
  const system =
    [
      ['iPhone', 'iPhone'],
      ['iPad', 'iPad'],
      ['Android', 'Android'],
      ['Windows', 'Windows'],
      ['Macintosh', navigator.maxTouchPoints > 1 ? 'iPad' : 'macOS'],
      ['Linux', 'Linux'],
    ].find(([mark]) => agent.includes(mark))?.[1] ?? '';
  return system ? `${browser} on ${system}` : browser;
}
