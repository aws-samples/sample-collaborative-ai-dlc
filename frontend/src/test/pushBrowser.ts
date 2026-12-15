// Stand-ins for browser push: what a browser offers for it (the permission of
// the person, the service worker registration and its push subscription), and
// the devices the platform holds. jsdom has no push, so a test that does not
// install the browser runs in a browser without it.

import { vi, type Mock } from 'vitest';

export interface FakePushSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer };
  toJSON: () => { endpoint: string; expirationTime: null; keys: { p256dh: string; auth: string } };
  unsubscribe: () => Promise<boolean>;
}

export interface PushBrowser {
  /** What the person has allowed so far. */
  permission: NotificationPermission;
  /** What the person answers when the browser asks. */
  answer: NotificationPermission;
  /** The subscription of this browser. */
  subscription: FakePushSubscription | null;
  /** The service worker scripts the application registered. */
  registered: string[];
  /** The public keys the application subscribed with, in order. */
  subscribedWith: string[];
  /** How often the person was asked for permission. */
  asked: number;
  unsubscribed: number;
  /** A subscription as this browser makes it for a public key. */
  subscriptionFor: (publicKey: string) => FakePushSubscription;
  /** A message of the service worker to the page. */
  message: (data: unknown) => void;
  /** Takes push out of the browser again. */
  remove: () => void;
}

/** A public key of the platform as it is exchanged: 65 bytes as base64url. */
export const pushKey = (fill: number): string =>
  btoa(String.fromCharCode(...new Uint8Array(65).fill(fill)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

const base64urlOf = (bytes: ArrayBuffer | ArrayBufferView): string => {
  const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer);
  return btoa(String.fromCharCode(...view))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
};

const bufferOf = (base64url: string): ArrayBuffer => {
  const text = atob(base64url.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = new Uint8Array(new ArrayBuffer(text.length));
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
  return bytes.buffer;
};

export function installPushBrowser(
  initial: Partial<Pick<PushBrowser, 'permission' | 'answer'>> = {},
): PushBrowser {
  let endpoints = 0;
  let hasRegistration = false;
  const listeners = new Set<(event: MessageEvent) => void>();

  const browser: PushBrowser = {
    permission: 'default',
    answer: 'granted',
    ...initial,
    subscription: null,
    registered: [],
    subscribedWith: [],
    asked: 0,
    unsubscribed: 0,
    subscriptionFor: (publicKey) => {
      endpoints += 1;
      const endpoint = `https://fcm.googleapis.com/fcm/send/browser-${endpoints}`;
      const subscription: FakePushSubscription = {
        endpoint,
        options: { applicationServerKey: bufferOf(publicKey) },
        toJSON: () => ({
          endpoint,
          expirationTime: null,
          keys: { p256dh: `p256dh-${endpoints}`, auth: `auth-${endpoints}` },
        }),
        unsubscribe: async () => {
          browser.unsubscribed += 1;
          if (browser.subscription === subscription) browser.subscription = null;
          return true;
        },
      };
      hasRegistration = true;
      return subscription;
    },
    message: (data) => {
      for (const listener of listeners) listener(new MessageEvent('message', { data }));
    },
    remove: () => {
      Reflect.deleteProperty(navigator, 'serviceWorker');
      Reflect.deleteProperty(window, 'PushManager');
      Reflect.deleteProperty(window, 'Notification');
    },
  };

  const registration = {
    pushManager: {
      getSubscription: async () => browser.subscription,
      subscribe: async (options: {
        userVisibleOnly: boolean;
        applicationServerKey: BufferSource;
      }) => {
        if (!options.userVisibleOnly) throw new Error('A push message must be shown');
        if (browser.permission !== 'granted') throw new DOMException('denied', 'NotAllowedError');
        if (browser.subscription) throw new DOMException('subscribed', 'InvalidStateError');
        const publicKey = base64urlOf(options.applicationServerKey);
        browser.subscribedWith.push(publicKey);
        browser.subscription = browser.subscriptionFor(publicKey);
        return browser.subscription;
      },
    },
  };

  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      register: vi.fn(async (url: string) => {
        browser.registered.push(url);
        hasRegistration = true;
        return registration;
      }),
      get ready() {
        return Promise.resolve(registration);
      },
      getRegistration: async () => (hasRegistration ? registration : undefined),
      addEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
        listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
        listeners.delete(listener),
    },
  });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: () => {} });
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    value: {
      get permission() {
        return browser.permission;
      },
      requestPermission: async () => {
        browser.asked += 1;
        if (browser.permission === 'default') browser.permission = browser.answer;
        return browser.permission;
      },
    },
  });

  return browser;
}

// ── The devices the platform holds ──

export interface PushDevice {
  deviceId: string;
  label: string;
  createdAt: number;
}

export interface PushDeviceBackend {
  /** The public key of the platform. Absent while it has no key pair. */
  publicKey?: string;
  devices: PushDevice[];
  failing: Set<'list' | 'register' | 'remove'>;
  /** What the browsers registered, in order. */
  registrations: Array<{ endpoint: string; keys: unknown; publicKey: string; label: string }>;
  /** While set, a removal waits for it. */
  removeGate?: Promise<void>;
}

export const PUSH_DEVICE_CREATED_AT = 1_800_000_000_000;

/** The ID the stand-in gives the device of an endpoint. */
export const pushDeviceIdOf = (endpoint: string) => `device-${endpoint.split('/').pop()}`;

/**
 * A stand-in for the devices of the caller behind a mocked `@/services/api`.
 * It keeps its own records and answers with copies.
 */
export function pushDeviceBackend(
  api: { get: Mock; post: Mock; delete: Mock },
  initial: Partial<Pick<PushDeviceBackend, 'publicKey' | 'devices'>> = {},
): PushDeviceBackend {
  const BASE = '/users/me/notification-devices';
  const backend: PushDeviceBackend = {
    devices: [],
    ...initial,
    failing: new Set(),
    registrations: [],
  };
  const unavailable = () => new Error('Service unavailable');

  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path !== BASE) throw new Error(`Unexpected GET ${path}`);
    if (backend.failing.has('list')) throw unavailable();
    return {
      ...(backend.publicKey ? { publicKey: backend.publicKey } : {}),
      devices: backend.devices.map((device) => ({ ...device })),
    };
  });
  api.post.mockReset().mockImplementation(async (path: string, body: unknown) => {
    if (path !== BASE) throw new Error(`Unexpected POST ${path}`);
    if (backend.failing.has('register')) throw unavailable();
    const registration = body as PushDeviceBackend['registrations'][number];
    if (registration.publicKey !== backend.publicKey) throw new Error('The key is outdated');
    backend.registrations.push(registration);
    const deviceId = pushDeviceIdOf(registration.endpoint);
    const device = backend.devices.find((item) => item.deviceId === deviceId) ?? {
      deviceId,
      label: registration.label,
      createdAt: PUSH_DEVICE_CREATED_AT,
    };
    backend.devices = [...backend.devices.filter((item) => item.deviceId !== deviceId), device];
    return { ...device };
  });
  api.delete.mockReset().mockImplementation(async (path: string) => {
    const deviceId = /^\/users\/me\/notification-devices\/([^/]+)$/.exec(path)?.[1];
    if (!deviceId) throw new Error(`Unexpected DELETE ${path}`);
    await backend.removeGate;
    if (backend.failing.has('remove')) throw unavailable();
    backend.devices = backend.devices.filter(
      (device) => device.deviceId !== decodeURIComponent(deviceId),
    );
  });

  return backend;
}
