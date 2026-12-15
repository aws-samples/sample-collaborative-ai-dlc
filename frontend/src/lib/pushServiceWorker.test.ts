// The service worker of the application (public/sw.js), run against a
// stand-in for what a browser gives a service worker.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const source = readFileSync(path.resolve(import.meta.dirname, '../../public/sw.js'), 'utf8');
const ORIGIN = 'https://aidlc.example.com';

interface Shown {
  title: string;
  body?: string;
  tag?: string;
  icon?: string;
  data: { notificationId?: string; link?: string };
  close: () => void;
}

interface WindowClient {
  focused: boolean;
  visibilityState: 'visible' | 'hidden';
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
}

type Handler = (event: Record<string, unknown>) => void;

let handlers: Map<string, Handler>;
let shown: Shown[];
let windows: WindowClient[];
let opened: string[];
let skippedWaiting: boolean;
let claimed: boolean;

const windowClient = (fields: Partial<WindowClient> = {}): WindowClient => ({
  focused: false,
  visibilityState: 'hidden',
  focus: vi.fn(async () => {}),
  postMessage: vi.fn(),
  ...fields,
});

beforeEach(() => {
  handlers = new Map();
  shown = [];
  windows = [];
  opened = [];
  skippedWaiting = false;
  claimed = false;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
    skipWaiting: () => {
      skippedWaiting = true;
    },
    registration: {
      getNotifications: async () => [...shown],
      showNotification: async (title: string, options: Omit<Shown, 'title' | 'close'>) => {
        // A browser replaces a notification that has the same tag.
        if (options.tag) shown = shown.filter((item) => item.tag !== options.tag);
        const notification: Shown = {
          title,
          ...options,
          close: () => {
            shown = shown.filter((item) => item !== notification);
          },
        };
        shown.push(notification);
      },
    },
    clients: {
      claim: async () => {
        claimed = true;
      },
      matchAll: async () => windows,
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
  };
  new Function('self', source)(self);
});

// Fires an event and waits for what the service worker asked the browser to
// wait for.
const fire = async (type: string, event: Record<string, unknown> = {}) => {
  const waited: Promise<unknown>[] = [];
  handlers.get(type)!({ ...event, waitUntil: (work: Promise<unknown>) => waited.push(work) });
  await Promise.all(waited);
};

const push = (message?: unknown) =>
  fire('push', {
    data:
      message === undefined
        ? null
        : { json: () => (typeof message === 'string' ? JSON.parse(message) : message) },
  });

const select = (notification: Shown) => fire('notificationclick', { notification });

const MESSAGE = {
  notificationId: 'n1',
  eventType: 'discussion.mention',
  createdAt: 1_800_000_000_000,
  title: 'Grace mentioned you',
  body: 'please look at this',
  link: '/space/p1/intent/i1?discussion=d1',
};

describe('the service worker', () => {
  it('handles push and nothing else: no request goes through it', () => {
    expect(new Set(handlers.keys())).toEqual(
      new Set(['install', 'activate', 'push', 'notificationclick']),
    );
  });

  it('takes over at once', async () => {
    await fire('install');
    await fire('activate');

    expect(skippedWaiting).toBe(true);
    expect(claimed).toBe(true);
  });
});

describe('a push message', () => {
  it('is shown as a notification with its line, its excerpt and where it leads', async () => {
    await push(MESSAGE);

    expect(shown).toEqual([
      expect.objectContaining({
        title: 'Grace mentioned you',
        body: 'please look at this',
        tag: 'n1:1800000000000',
        icon: '/icons/icon-192.png',
        data: { notificationId: 'n1', link: '/space/p1/intent/i1?discussion=d1' },
      }),
    ]);
  });

  it('is shown once when it is delivered twice', async () => {
    await push(MESSAGE);
    await push(MESSAGE);

    expect(shown).toHaveLength(1);
  });

  it('takes the place of an older occurrence of the same notification, and of no other', async () => {
    await push(MESSAGE);
    await push({ ...MESSAGE, notificationId: 'n2', title: 'Ada replied' });

    await push({ ...MESSAGE, createdAt: 1_800_000_060_000, title: 'Grace and Linus replied' });

    expect(shown.map(({ title }) => title)).toEqual(['Ada replied', 'Grace and Linus replied']);
  });

  it.each([
    ['without data', undefined],
    ['that is not JSON', '{'],
    ['without a title', { notificationId: 'n1', createdAt: 1 }],
    ['with a title that is no text', { title: 42 }],
  ])(
    '%s is shown all the same: a browser expects a notification for every message',
    async (_, m) => {
      await push(m);

      expect(shown).toHaveLength(1);
      expect(shown[0].title).toBe('You have a notification');
    },
  );
});

describe('selecting a notification', () => {
  const notification = async (message: Record<string, unknown> = MESSAGE) => {
    await push(message);
    return shown[0];
  };

  it('closes it, brings the open application to the front and tells it where to go', async () => {
    const hidden = windowClient();
    const visible = windowClient({ visibilityState: 'visible' });
    windows = [hidden, visible];

    await select(await notification());

    expect(shown).toEqual([]);
    expect(visible.focus).toHaveBeenCalledOnce();
    expect(visible.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'notification-open',
      notificationId: 'n1',
      link: '/space/p1/intent/i1?discussion=d1',
    });
    expect(hidden.postMessage).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it('tells the application also when the browser does not let it come to the front', async () => {
    const open = windowClient({
      focus: vi.fn(async () => {
        throw new Error('Not allowed to focus');
      }),
    });
    windows = [open];

    await select(await notification());

    expect(open.postMessage).toHaveBeenCalledOnce();
  });

  it('opens the application where the notification leads, saying which one it was', async () => {
    await select(await notification());

    expect(opened).toEqual([`${ORIGIN}/space/p1/intent/i1?discussion=d1&notification=n1`]);
  });

  it.each([
    ['of another site', 'https://elsewhere.example.com/phish'],
    ['of another site without a scheme', '//elsewhere.example.com/phish'],
    ['that is no address', 'http://['],
  ])('opens the start page for a link %s', async (_, link) => {
    await select(await notification({ ...MESSAGE, link }));

    expect(opened).toEqual([`${ORIGIN}/?notification=n1`]);
  });

  it('opens the start page for a notification that says nothing', async () => {
    await select(await notification({}));

    expect(opened).toEqual([`${ORIGIN}/`]);
  });
});
