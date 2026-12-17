// The devices of a person for browser push, on the notification settings
// table (lambda/shared/notification-settings.js). It is a library and writes
// no log line. The Notification Settings service registers, lists and removes
// the devices of the signed-in person (lambda/notification-settings), and the
// delivery of a notification reads them and removes the ones that are gone
// (lambda/notification-delivery).
//
// A device is the push subscription of one browser, or of the application
// installed on a phone: the endpoint its push service gave it, and the two
// keys a message to it is encrypted with (RFC 8291). One item per device, in
// the partition of the person:
//   pk  user#<userId>
//   sk  device#<deviceId>
// `deviceId` is derived from the endpoint, so a subscription that is
// registered again replaces its item. The deletion of a person removes the
// whole partition.
//
// `publicKey` is the public key of the platform the browser subscribed with
// (lambda/shared/notification-vapid.js). A subscription works with that key
// pair only: after the platform generated a new pair, a device that still
// holds the old key is of no use. It is not sent to, and it is removed when
// its person registers a device or is sent a notification. The browser
// subscribes again on its next visit.
//
// The endpoint comes from a browser, and the delivery sends a request to it.
// Only an HTTPS address of a push service of a browser vendor is accepted, so
// that a forged endpoint cannot make the platform call another host.
//
// Requests per call:
//   list      1 query
//   register  1 query, 1 write, and 1 delete per device with an old key
//   remove    1 delete
import { createHash } from 'node:crypto';
import { DeleteCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_SETTINGS_PARTITION_KEY,
  NOTIFICATION_SETTINGS_RECORD_VERSION,
  NOTIFICATION_SETTINGS_SORT_KEY,
  notificationSettingsInvalid as invalid,
  notificationSettingsStorageFailure as storageFailure,
  notificationUserPartition,
} from './notification-settings.js';
import { isMap } from './notification-store-record.js';

// The devices one person can have registered at a time, which also bounds the
// messages one notification gives.
export const NOTIFICATION_DEVICE_LIMIT = 10;
export const NOTIFICATION_DEVICE_LABEL_MAX_LENGTH = 80;

const DEVICE_SORT_KEY_PREFIX = 'device#';
const DEVICE_ID_FORM = /^[A-Za-z0-9_-]{32}$/;
const ENDPOINT_MAX_LENGTH = 2048;

// The push services of the browser vendors. A name that starts with a dot
// stands for every host below it.
const PUSH_SERVICE_HOSTS = [
  // Chrome, Edge, Opera, Brave and Samsung Internet, on desktop and Android.
  'fcm.googleapis.com',
  // Firefox.
  'updates.push.services.mozilla.com',
  // Safari, and the application on the Home Screen of an iPhone or iPad.
  '.push.apple.com',
  // Edge on Windows.
  '.notify.windows.com',
];

// Whether `endpoint` is an HTTPS address of a push service, on the standard
// port and without credentials.
export const isPushServiceEndpoint = (endpoint) => {
  if (typeof endpoint !== 'string' || endpoint.length > ENDPOINT_MAX_LENGTH) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  return PUSH_SERVICE_HOSTS.some((host) =>
    host.startsWith('.') ? url.hostname.endsWith(host) : url.hostname === host,
  );
};

const deviceIdOf = (endpoint) =>
  createHash('sha256').update(endpoint).digest('base64url').slice(0, 32);

// The bytes of a base64url text without padding, or `undefined`.
const bytesOf = (text) =>
  typeof text === 'string' && /^[A-Za-z0-9_-]+$/.test(text)
    ? Buffer.from(text, 'base64url')
    : undefined;

const missingOr = (value, reason) => (value === undefined || value === null ? 'required' : reason);

// `{ endpoint, keys: { p256dh, auth }, publicKey, label? }`: what the browser
// gives for its subscription (`PushSubscription.toJSON()`), the public key of
// the platform it subscribed with, and a name for the device.
const validSubscription = (input, currentPublicKey) => {
  if (!isMap(input)) throw invalid('device', missingOr(input, 'invalid_type'));
  const known = ['endpoint', 'keys', 'publicKey', 'label', 'expirationTime'];
  if (Object.keys(input).some((name) => !known.includes(name))) {
    throw invalid('device', 'unknown_field');
  }
  const { endpoint, keys, publicKey, label } = input;
  if (typeof endpoint !== 'string') throw invalid('endpoint', missingOr(endpoint, 'invalid_type'));
  if (!isPushServiceEndpoint(endpoint)) throw invalid('endpoint', 'not_allowed');
  if (!isMap(keys)) throw invalid('keys', missingOr(keys, 'invalid_type'));
  // The key of the browser is an uncompressed point on P-256, its secret 16
  // bytes.
  const p256dh = bytesOf(keys.p256dh);
  if (p256dh?.length !== 65 || p256dh[0] !== 4) throw invalid('keys', 'invalid');
  if (bytesOf(keys.auth)?.length !== 16) throw invalid('keys', 'invalid');
  if (typeof publicKey !== 'string') {
    throw invalid('publicKey', missingOr(publicKey, 'invalid_type'));
  }
  if (publicKey !== currentPublicKey) throw invalid('publicKey', 'outdated');
  if (label !== undefined && label !== null && typeof label !== 'string') {
    throw invalid('label', 'invalid_type');
  }
  return {
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    publicKey,
    label: (label ?? '').trim().slice(0, NOTIFICATION_DEVICE_LABEL_MAX_LENGTH),
  };
};

// What a person sees of a device. The endpoint and the keys stay in the store.
export const notificationDeviceView = ({ deviceId, label, createdAt }) => ({
  deviceId,
  label,
  createdAt,
});

export const createNotificationPushDevices = (options = {}) => {
  const {
    ddb,
    tableName = process.env.NOTIFICATION_SETTINGS_TABLE,
    clock = () => Date.now(),
  } = options;
  if (!ddb) throw invalid('ddb', 'required');
  if (!tableName) throw invalid('tableName', 'required');

  const send = async (command, operation) => {
    try {
      return await ddb.send(command);
    } catch (error) {
      throw storageFailure(operation, error);
    }
  };

  const keyOf = (userId, deviceId) => ({
    pk: notificationUserPartition(userId),
    sk: `${DEVICE_SORT_KEY_PREFIX}${deviceId}`,
  });

  // Resolves to the devices of the person, oldest first, as they are stored:
  // `{ deviceId, endpoint, p256dh, auth, publicKey, label, createdAt }`.
  const listDevices = async (userId, operation = 'listDevices') => {
    const pk = notificationUserPartition(userId);
    const devices = [];
    let ExclusiveStartKey;
    do {
      const page = await send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :devices)',
          ExpressionAttributeNames: {
            '#pk': NOTIFICATION_SETTINGS_PARTITION_KEY,
            '#sk': NOTIFICATION_SETTINGS_SORT_KEY,
          },
          ExpressionAttributeValues: { ':pk': pk, ':devices': DEVICE_SORT_KEY_PREFIX },
          ConsistentRead: true,
          ExclusiveStartKey,
        }),
        operation,
      );
      for (const item of page.Items ?? []) {
        if (item.recordVersion !== NOTIFICATION_SETTINGS_RECORD_VERSION) continue;
        const { endpoint, p256dh, auth, publicKey, label, createdAt } = item;
        devices.push({
          deviceId: item.sk.slice(DEVICE_SORT_KEY_PREFIX.length),
          endpoint,
          p256dh,
          auth,
          publicKey,
          label,
          createdAt,
        });
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return devices.toSorted((a, b) => a.createdAt - b.createdAt);
  };

  // Removes one device of the person. Safe to repeat, also for a device that
  // was never registered.
  const removeDevice = async (userId, deviceId) => {
    if (typeof deviceId !== 'string' || !DEVICE_ID_FORM.test(deviceId)) {
      throw invalid('deviceId', missingOr(deviceId, 'invalid'));
    }
    await send(
      new DeleteCommand({ TableName: tableName, Key: keyOf(userId, deviceId) }),
      'removeDevice',
    );
  };

  // Registers the subscription of a browser for the person and resolves to
  // the stored device. `publicKey` is the public key of the platform that is
  // in force: a subscription made with another key is rejected, and the
  // devices of the person that still hold another key are removed. A
  // subscription that is registered already keeps its place and its date.
  const registerDevice = async (userId, input, { publicKey }) => {
    const subscription = validSubscription(input, publicKey);
    const deviceId = deviceIdOf(subscription.endpoint);
    const registered = await listDevices(userId, 'registerDevice');
    const outdated = registered.filter((device) => device.publicKey !== publicKey);
    const current = registered.filter((device) => device.publicKey === publicKey);
    const before = current.find((device) => device.deviceId === deviceId);
    if (!before && current.length >= NOTIFICATION_DEVICE_LIMIT) {
      throw invalid('devices', 'too_many');
    }
    const now = clock();
    const device = { deviceId, ...subscription, createdAt: before?.createdAt ?? now };
    const { deviceId: _, ...stored } = device;
    await Promise.all([
      send(
        new PutCommand({
          TableName: tableName,
          Item: {
            ...keyOf(userId, deviceId),
            recordVersion: NOTIFICATION_SETTINGS_RECORD_VERSION,
            ...stored,
            updatedAt: now,
          },
        }),
        'registerDevice',
      ),
      ...outdated
        .filter((old) => old.deviceId !== deviceId)
        .map((old) => removeDevice(userId, old.deviceId)),
    ]);
    return device;
  };

  return { listDevices, registerDevice, removeDevice };
};
