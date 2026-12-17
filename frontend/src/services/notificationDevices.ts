// The devices of the signed-in person for browser push. Backed by the
// notification-settings Lambda:
//   GET    /users/me/notification-devices             — the public key of the
//          platform and the devices of the caller
//   POST   /users/me/notification-devices             — registers the push
//          subscription of this browser
//   DELETE /users/me/notification-devices/{deviceId}  — removes a device
// The person is the authenticated identity: no request names one. The read is
// the query factory in lib/settingsQueries.ts.
//
// A device is one browser, or the application installed on a phone. Turning
// push on asks the browser for a subscription (lib/webPush.ts) and registers
// it; from then on a notification also arrives there while the application is
// closed.

import { afterWrite, refreshAfterWrite } from '@/lib/afterWrite';
import { qk } from '@/lib/queryKeys';
import {
  currentPushSubscription,
  forgetPushDevice,
  pushDeviceLabel,
  pushPermission,
  pushSupport,
  rememberPushDevice,
  rememberedPushDevice,
  requestPushPermission,
  subscribeToPush,
  subscribedWith,
} from '@/lib/webPush';
import { api } from './api';

export interface NotificationDevice {
  deviceId: string;
  /** A name for the device, e.g. "Chrome on macOS". */
  label: string;
  /** Epoch milliseconds. */
  createdAt: number;
}

export interface NotificationDevices {
  /** The key a browser subscribes with. Absent while the platform has no key pair. */
  publicKey?: string;
  devices: NotificationDevice[];
}

/** `denied`: the person did not allow notifications. `unavailable`: the platform has no key pair. */
export type PushEnableResult = 'enabled' | 'denied' | 'unavailable';

const BASE = '/users/me/notification-devices';

// How long the sign-out waits for the removal of this device.
const SIGN_OUT_WAIT_MS = 3000;

const list = () => api.get<NotificationDevices>(BASE);

const register = async (userId: string, subscription: PushSubscription, publicKey: string) => {
  const { endpoint, keys } = subscription.toJSON();
  const device = await api.post<NotificationDevice>(BASE, {
    endpoint,
    keys,
    publicKey,
    label: pushDeviceLabel(),
  });
  rememberPushDevice({ userId, deviceId: device.deviceId });
  return device;
};

const remove = (deviceId: string) =>
  afterWrite(api.delete(`${BASE}/${encodeURIComponent(deviceId)}`), qk.notificationDevices());

// Ends push in this browser. The browser is unsubscribed first: from then on
// nothing arrives here, also when the removal of the device fails or takes
// long. A device that stays behind is dropped by the platform once the push
// service reports it gone.
const endHere = async (userId: string) => {
  const remembered = rememberedPushDevice();
  const subscription = await currentPushSubscription().catch(() => null);
  await subscription?.unsubscribe().catch(() => {});
  forgetPushDevice();
  if (remembered?.userId === userId) await remove(remembered.deviceId);
};

export const notificationDevicesService = {
  /**
   * Turns push on in this browser for `userId`. Call it from a click: the
   * browser asks the person for permission first.
   */
  async enableHere(userId: string): Promise<PushEnableResult> {
    if ((await requestPushPermission()) !== 'granted') return 'denied';
    const { publicKey } = await list();
    if (!publicKey) return 'unavailable';
    const subscription = await subscribeToPush(publicKey);
    await afterWrite(register(userId, subscription, publicKey), qk.notificationDevices());
    return 'enabled';
  },

  disableHere: endHere,

  /** Removes a device of the person, this one or another. */
  async remove(userId: string, deviceId: string): Promise<void> {
    const remembered = rememberedPushDevice();
    if (remembered?.userId === userId && remembered.deviceId === deviceId) return endHere(userId);
    await remove(deviceId);
  },

  /**
   * Brings this browser and the platform together again, when the
   * application starts for `userId`:
   * - a subscription that another person of this browser made is ended, so
   *   that their notifications do not appear here;
   * - after the platform generated a new key pair, or the browser dropped its
   *   subscription, the browser subscribes again, without asking;
   * - a device the person removed elsewhere is unsubscribed here.
   * Does nothing in a browser where nobody turned push on.
   */
  async syncHere(userId: string): Promise<void> {
    if (pushSupport() !== 'supported' || pushPermission() !== 'granted') return;
    const remembered = rememberedPushDevice();
    const subscription = await currentPushSubscription();
    if (remembered?.userId !== userId) {
      if (subscription) await subscription.unsubscribe();
      forgetPushDevice();
      return;
    }
    const { publicKey, devices } = await list();
    if (!publicKey) return;
    if (subscription && subscribedWith(subscription, publicKey)) {
      if (devices.some(({ deviceId }) => deviceId === remembered.deviceId)) return;
      await subscription.unsubscribe();
      forgetPushDevice();
      refreshAfterWrite(qk.notificationDevices());
      return;
    }
    await afterWrite(
      register(userId, await subscribeToPush(publicKey), publicKey),
      qk.notificationDevices(),
    );
  },

  /**
   * Ends push in this browser before `userId` signs out, while the session
   * still allows the removal. Never fails and never holds the sign-out up for
   * long.
   */
  async endForSignOut(userId: string | undefined): Promise<void> {
    if (!userId || rememberedPushDevice()?.userId !== userId) return;
    await Promise.race([
      endHere(userId).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, SIGN_OUT_WAIT_MS)),
    ]);
  },
};
