// The devices of a person for browser push, on stand-ins for the browser and
// for the platform (test/pushBrowser.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));

import { queryClient } from '@/lib/queryClient';
import { rememberPushDevice, rememberedPushDevice } from '@/lib/webPush';
import {
  installPushBrowser,
  pushDeviceBackend,
  pushDeviceIdOf,
  pushKey,
  type PushBrowser,
  type PushDeviceBackend,
} from '@/test/pushBrowser';
import { notificationDevicesService } from './notificationDevices';

const ADA = 'ada';
const GRACE = 'grace';
const KEY = pushKey(1);
const NEW_KEY = pushKey(2);
const BASE = '/users/me/notification-devices';

let browser: PushBrowser;
let backend: PushDeviceBackend;

beforeEach(() => {
  queryClient.clear();
  window.localStorage.clear();
  browser = installPushBrowser();
  backend = pushDeviceBackend(api, { publicKey: KEY });
});
afterEach(() => {
  browser.remove();
  vi.useRealTimers();
});

// Ada turned push on in this browser.
const turnedOn = async () => {
  expect(await notificationDevicesService.enableHere(ADA)).toBe('enabled');
  return rememberedPushDevice()!.deviceId;
};

describe('turning push on', () => {
  it('asks the person, subscribes the browser and registers it as a device', async () => {
    expect(await notificationDevicesService.enableHere(ADA)).toBe('enabled');

    expect(browser.asked).toBe(1);
    expect(browser.subscribedWith).toEqual([KEY]);
    expect(backend.registrations).toEqual([
      {
        endpoint: browser.subscription!.endpoint,
        keys: browser.subscription!.toJSON().keys,
        publicKey: KEY,
        label: expect.any(String),
      },
    ]);
    expect(rememberedPushDevice()).toEqual({
      userId: ADA,
      deviceId: pushDeviceIdOf(browser.subscription!.endpoint),
    });
  });

  it('stops when the person does not allow notifications', async () => {
    browser.answer = 'denied';

    expect(await notificationDevicesService.enableHere(ADA)).toBe('denied');

    expect(api.get).not.toHaveBeenCalled();
    expect(browser.subscription).toBeNull();
    expect(rememberedPushDevice()).toBeNull();
  });

  it('is unavailable while the platform has no key pair', async () => {
    backend.publicKey = undefined;

    expect(await notificationDevicesService.enableHere(ADA)).toBe('unavailable');

    expect(browser.subscription).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('remembers nothing when the platform refuses the device', async () => {
    backend.failing.add('register');

    await expect(notificationDevicesService.enableHere(ADA)).rejects.toThrow('Service unavailable');

    expect(rememberedPushDevice()).toBeNull();
  });
});

describe('turning push off', () => {
  it('removes the device and unsubscribes the browser', async () => {
    const deviceId = await turnedOn();

    await notificationDevicesService.disableHere(ADA);

    expect(api.delete).toHaveBeenCalledExactlyOnceWith(`${BASE}/${deviceId}`);
    expect(backend.devices).toEqual([]);
    expect(browser.subscription).toBeNull();
    expect(rememberedPushDevice()).toBeNull();
  });

  it('unsubscribes the browser also when the removal fails', async () => {
    await turnedOn();
    backend.failing.add('remove');

    await expect(notificationDevicesService.disableHere(ADA)).rejects.toThrow(
      'Service unavailable',
    );

    expect(browser.subscription).toBeNull();
    expect(rememberedPushDevice()).toBeNull();
  });

  it('removes another device of the person and leaves this browser alone', async () => {
    const here = await turnedOn();
    backend.devices.push({ deviceId: 'phone', label: 'Safari on iPhone', createdAt: 1 });

    await notificationDevicesService.remove(ADA, 'phone');

    expect(backend.devices.map(({ deviceId }) => deviceId)).toEqual([here]);
    expect(browser.subscription).not.toBeNull();
    expect(rememberedPushDevice()).toEqual({ userId: ADA, deviceId: here });
  });

  it('ends push here when the device to remove is this one', async () => {
    const here = await turnedOn();

    await notificationDevicesService.remove(ADA, here);

    expect(backend.devices).toEqual([]);
    expect(browser.subscription).toBeNull();
  });
});

describe('bringing the browser and the platform together', () => {
  it('does nothing in a browser where nobody turned push on', async () => {
    await notificationDevicesService.syncHere(ADA);

    expect(browser.asked).toBe(0);
    expect(browser.registered).toEqual([]);
    expect(api.get).not.toHaveBeenCalled();
  });

  it('changes nothing while the browser and the platform agree', async () => {
    await turnedOn();
    api.post.mockClear();

    await notificationDevicesService.syncHere(ADA);

    expect(api.post).not.toHaveBeenCalled();
    expect(browser.unsubscribed).toBe(0);
    expect(browser.subscribedWith).toEqual([KEY]);
  });

  it('ends the subscription another person of this browser made', async () => {
    const deviceId = await turnedOn();
    api.get.mockClear();

    await notificationDevicesService.syncHere(GRACE);

    expect(browser.subscription).toBeNull();
    expect(rememberedPushDevice()).toBeNull();
    // Grace cannot remove the device of Ada, and reads nothing for it.
    expect(api.get).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
    expect(backend.devices.map((device) => device.deviceId)).toEqual([deviceId]);
  });

  it('ends a subscription nobody is remembered for', async () => {
    await turnedOn();
    window.localStorage.clear();

    await notificationDevicesService.syncHere(ADA);

    expect(browser.subscription).toBeNull();
  });

  it('subscribes again, without asking, after the platform generated a new key pair', async () => {
    await turnedOn();
    // Generating a key pair removes the devices of the old one.
    backend.publicKey = NEW_KEY;
    backend.devices = [];

    await notificationDevicesService.syncHere(ADA);

    expect(browser.asked).toBe(1);
    expect(browser.subscribedWith).toEqual([KEY, NEW_KEY]);
    expect(backend.registrations.at(-1)).toMatchObject({
      endpoint: browser.subscription!.endpoint,
      publicKey: NEW_KEY,
    });
    expect(rememberedPushDevice()).toEqual({
      userId: ADA,
      deviceId: pushDeviceIdOf(browser.subscription!.endpoint),
    });
    expect(backend.devices).toHaveLength(1);
  });

  it('subscribes again after the browser dropped its subscription', async () => {
    await turnedOn();
    await browser.subscription!.unsubscribe();
    backend.devices = [];

    await notificationDevicesService.syncHere(ADA);

    expect(browser.subscription).not.toBeNull();
    expect(backend.devices.map(({ deviceId }) => deviceId)).toEqual([
      rememberedPushDevice()!.deviceId,
    ]);
  });

  it('unsubscribes a browser whose device the person removed elsewhere', async () => {
    await turnedOn();
    backend.devices = [];
    api.post.mockClear();

    await notificationDevicesService.syncHere(ADA);

    expect(browser.subscription).toBeNull();
    expect(rememberedPushDevice()).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('leaves the browser as it is while the platform has no key pair', async () => {
    await turnedOn();
    backend.publicKey = undefined;

    await notificationDevicesService.syncHere(ADA);

    expect(browser.subscription).not.toBeNull();
    expect(rememberedPushDevice()).not.toBeNull();
  });

  it('does nothing once the person blocked notifications', async () => {
    rememberPushDevice({ userId: ADA, deviceId: 'device-1' });
    browser.permission = 'denied';

    await notificationDevicesService.syncHere(ADA);

    expect(api.get).not.toHaveBeenCalled();
    expect(rememberedPushDevice()).toEqual({ userId: ADA, deviceId: 'device-1' });
  });
});

describe('signing out', () => {
  it('removes the device and unsubscribes the browser', async () => {
    await turnedOn();

    await notificationDevicesService.endForSignOut(ADA);

    expect(backend.devices).toEqual([]);
    expect(browser.subscription).toBeNull();
    expect(rememberedPushDevice()).toBeNull();
  });

  it('touches nothing for a person who did not turn push on here, or for nobody', async () => {
    await turnedOn();

    await notificationDevicesService.endForSignOut(GRACE);
    await notificationDevicesService.endForSignOut(undefined);

    expect(api.delete).not.toHaveBeenCalled();
    expect(browser.subscription).not.toBeNull();
  });

  it('does not fail when the removal fails, and the browser is unsubscribed all the same', async () => {
    await turnedOn();
    backend.failing.add('remove');

    await expect(notificationDevicesService.endForSignOut(ADA)).resolves.toBeUndefined();

    expect(browser.subscription).toBeNull();
  });

  it('does not wait long for a removal that does not answer, with the browser unsubscribed already', async () => {
    await turnedOn();
    backend.removeGate = new Promise(() => {});
    vi.useFakeTimers();
    let done = false;

    const ending = notificationDevicesService.endForSignOut(ADA).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);
    expect(browser.subscription).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    await ending;
    expect(done).toBe(true);
  });
});
