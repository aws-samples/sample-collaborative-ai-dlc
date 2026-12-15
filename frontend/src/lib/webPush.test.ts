// Browser push in this browser, on a stand-in for what a browser offers
// (test/pushBrowser.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installPushBrowser, pushKey, type PushBrowser } from '@/test/pushBrowser';
import {
  SERVICE_WORKER_URL,
  currentPushSubscription,
  forgetPushDevice,
  pushDeviceLabel,
  pushPermission,
  pushSupport,
  rememberPushDevice,
  rememberedPushDevice,
  subscribeToPush,
  subscribedWith,
} from './webPush';

const KEY = pushKey(1);
const NEW_KEY = pushKey(2);

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

let browser: PushBrowser | undefined;

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  browser?.remove();
  browser = undefined;
  vi.restoreAllMocks();
});

const as = (userAgent: string) =>
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);

describe('pushSupport', () => {
  it('is supported in a browser that has a service worker, push and notifications', () => {
    browser = installPushBrowser();

    expect(pushSupport()).toBe('supported');
  });

  it('is not supported in a browser without them, where no permission was given either', () => {
    expect(pushSupport()).toBe('unsupported');
    expect(pushPermission()).toBe('denied');
  });

  it('asks for the Home Screen on an iPhone whose browser tab has no push', () => {
    as(IPHONE);

    expect(pushSupport()).toBe('install');
  });

  it('is not supported in an application on the Home Screen of an iPhone that is too old for push', () => {
    as(IPHONE);
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });

    try {
      expect(pushSupport()).toBe('unsupported');
    } finally {
      Reflect.deleteProperty(navigator, 'standalone');
    }
  });
});

describe('the subscription', () => {
  it('registers the service worker and subscribes with the public key of the platform', async () => {
    browser = installPushBrowser({ permission: 'granted' });

    const subscription = await subscribeToPush(KEY);

    expect(browser.registered).toEqual([SERVICE_WORKER_URL]);
    expect(browser.subscribedWith).toEqual([KEY]);
    expect(subscribedWith(subscription, KEY)).toBe(true);
    expect(subscribedWith(subscription, NEW_KEY)).toBe(false);
    expect(await currentPushSubscription()).toBe(subscription);
  });

  it('keeps a subscription that was made with the same key', async () => {
    browser = installPushBrowser({ permission: 'granted' });
    const first = await subscribeToPush(KEY);

    expect(await subscribeToPush(KEY)).toBe(first);
    expect(browser.subscribedWith).toEqual([KEY]);
    expect(browser.unsubscribed).toBe(0);
  });

  it('replaces a subscription that was made with another key', async () => {
    browser = installPushBrowser({ permission: 'granted' });
    const first = await subscribeToPush(KEY);

    const second = await subscribeToPush(NEW_KEY);

    expect(second).not.toBe(first);
    expect(browser.unsubscribed).toBe(1);
    expect(browser.subscribedWith).toEqual([KEY, NEW_KEY]);
    expect(subscribedWith(second, NEW_KEY)).toBe(true);
  });

  it('has no subscription in a browser where the application never registered its service worker, or without push', async () => {
    expect(await currentPushSubscription()).toBeNull();
    browser = installPushBrowser();
    expect(await currentPushSubscription()).toBeNull();
  });
});

describe('what the browser remembers', () => {
  it('remembers who turned push on and for which device, until it is told to forget', () => {
    expect(rememberedPushDevice()).toBeNull();

    rememberPushDevice({ userId: 'ada', deviceId: 'device-1' });
    expect(rememberedPushDevice()).toEqual({ userId: 'ada', deviceId: 'device-1' });

    forgetPushDevice();
    expect(rememberedPushDevice()).toBeNull();
  });

  it.each(['not json', '{"userId":42}', '"ada"', 'null'])(
    'takes %s in the storage for nothing remembered',
    (stored) => {
      window.localStorage.setItem('aidlc-push-device', stored);

      expect(rememberedPushDevice()).toBeNull();
    },
  );
});

describe('pushDeviceLabel', () => {
  it.each([
    [CHROME_MAC, 'Chrome on macOS'],
    [IPHONE, 'Safari on iPhone'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Edge on Windows',
    ],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0', 'Firefox on Linux'],
    [
      'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
      'Chrome on Android',
    ],
    ['Something else', 'Browser'],
  ])('names %s as %s', (userAgent, label) => {
    as(userAgent);

    expect(pushDeviceLabel()).toBe(label);
  });
});
