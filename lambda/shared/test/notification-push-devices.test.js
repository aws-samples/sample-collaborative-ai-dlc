// The devices of browser push against DynamoDB Local, on a table with the key
// of the deployed notification settings table.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_DEVICE_LIMIT,
  createNotificationPushDevices,
  isPushServiceEndpoint,
  notificationDeviceView,
} from '../notification-push-devices.js';
import {
  NOTIFICATION_SETTINGS_STORAGE_FAILURE,
  NOTIFICATION_SETTINGS_VALIDATION_ERROR,
  createNotificationSettings,
} from '../notification-settings.js';
import {
  allItems,
  cleanup,
  countingClient,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from './helpers/notification-table.js';

const T0 = 1_800_000_000_123;
const KEY = 'B'.repeat(87);
const OLD_KEY = 'C'.repeat(87);

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
});
afterAll(cleanup);

const person = () => `sub-${randomUUID()}`;

// What a browser gives for a subscription.
const subscription = (overrides = {}) => {
  const browser = createECDH('prime256v1');
  browser.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
    expirationTime: null,
    keys: {
      p256dh: browser.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
    publicKey: KEY,
    label: 'Chrome on macOS',
    ...overrides,
  };
};

const setup = (clientOptions = {}) => {
  let now = T0;
  const client = countingClient(clientOptions);
  const devices = createNotificationPushDevices({ ddb: client, tableName, clock: () => now });
  return {
    client,
    devices,
    advance: (ms) => {
      now += ms;
    },
  };
};

const invalid = (field, reason) =>
  expect.objectContaining({ code: NOTIFICATION_SETTINGS_VALIDATION_ERROR, field, reason });

describe('isPushServiceEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com/wp/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-by3p.notify.windows.com/w/?token=abc',
    'https://fcm.googleapis.com:443/fcm/send/abc',
  ])('accepts %s', (endpoint) => {
    expect(isPushServiceEndpoint(endpoint)).toBe(true);
  });

  it.each([
    ['another protocol', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['another host', 'https://example.com/fcm/send/abc'],
    ['an address of the platform itself', 'https://169.254.169.254/latest/meta-data/'],
    ['a private address', 'https://10.0.0.5/push'],
    ['the name of the machine', 'https://localhost/push'],
    ['a host that only ends like a push service', 'https://evilfcm.googleapis.com.example.com/x'],
    ['a host that only starts like one', 'https://fcm.googleapis.com.example.com/x'],
    ['a host that has the name as a suffix without a dot', 'https://evilpush.apple.com/x'],
    ['the bare suffix', 'https://push.apple.com/x'],
    [
      'a push service behind credentials of another host',
      'https://fcm.googleapis.com@example.com/x',
    ],
    ['credentials', `https://${['user', 'secret'].join(':')}@fcm.googleapis.com/x`],
    ['another port', 'https://fcm.googleapis.com:8443/fcm/send/abc'],
    ['a trailing dot', 'https://fcm.googleapis.com./fcm/send/abc'],
    ['no address', 'fcm.googleapis.com/fcm/send/abc'],
    ['an address that is too long', `https://fcm.googleapis.com/${'a'.repeat(2048)}`],
    ['no text', 42],
  ])('refuses %s', (_, endpoint) => {
    expect(isPushServiceEndpoint(endpoint)).toBe(false);
  });
});

describe('registering a device', () => {
  it('stores the subscription and lists it with what a message to it needs', async () => {
    const { devices, client } = setup();
    const me = person();
    const input = subscription();

    const device = await devices.registerDevice(me, input, { publicKey: KEY });

    expect(device.deviceId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(notificationDeviceView(device)).toEqual({
      deviceId: device.deviceId,
      label: 'Chrome on macOS',
      createdAt: T0,
    });
    expect(await devices.listDevices(me)).toEqual([
      {
        deviceId: device.deviceId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        publicKey: KEY,
        label: 'Chrome on macOS',
        createdAt: T0,
      },
    ]);
    expect(client.requests).toEqual(['QueryCommand', 'PutCommand', 'QueryCommand']);
  });

  it('keeps one item for a subscription that is registered again, with the date of the first time', async () => {
    const { devices, advance } = setup();
    const me = person();
    const input = subscription();

    const first = await devices.registerDevice(me, input, { publicKey: KEY });
    advance(60_000);
    const again = await devices.registerDevice(
      me,
      { ...input, label: 'Work laptop' },
      { publicKey: KEY },
    );

    expect(again).toMatchObject({ deviceId: first.deviceId, label: 'Work laptop', createdAt: T0 });
    expect(await devices.listDevices(me)).toHaveLength(1);
  });

  it('lists the devices of the person only, oldest first', async () => {
    const { devices, advance } = setup();
    const me = person();
    const other = person();

    const first = await devices.registerDevice(me, subscription(), { publicKey: KEY });
    advance(1000);
    await devices.registerDevice(other, subscription(), { publicKey: KEY });
    advance(1000);
    const second = await devices.registerDevice(me, subscription(), { publicKey: KEY });

    expect((await devices.listDevices(me)).map(({ deviceId }) => deviceId)).toEqual([
      first.deviceId,
      second.deviceId,
    ]);
    expect(await devices.listDevices(person())).toEqual([]);
  });

  it('removes the devices of the person that subscribed with an earlier key pair, and only those', async () => {
    const { devices } = setup();
    const me = person();
    const other = person();
    await devices.registerDevice(me, subscription({ publicKey: OLD_KEY }), { publicKey: OLD_KEY });
    const kept = await devices.registerDevice(other, subscription({ publicKey: OLD_KEY }), {
      publicKey: OLD_KEY,
    });

    const current = await devices.registerDevice(me, subscription(), { publicKey: KEY });

    expect((await devices.listDevices(me)).map(({ deviceId }) => deviceId)).toEqual([
      current.deviceId,
    ]);
    expect((await devices.listDevices(other)).map(({ deviceId }) => deviceId)).toEqual([
      kept.deviceId,
    ]);
  });

  it('refuses a subscription that was made with another key than the one in force', async () => {
    const { devices } = setup();
    const me = person();

    await expect(
      devices.registerDevice(me, subscription({ publicKey: OLD_KEY }), { publicKey: KEY }),
    ).rejects.toEqual(invalid('publicKey', 'outdated'));
    expect(await devices.listDevices(me)).toEqual([]);
  });

  it(`refuses one device more than ${NOTIFICATION_DEVICE_LIMIT}, and still takes one of them again`, async () => {
    const { devices } = setup();
    const me = person();
    const inputs = Array.from({ length: NOTIFICATION_DEVICE_LIMIT }, () => subscription());
    for (const input of inputs) await devices.registerDevice(me, input, { publicKey: KEY });

    await expect(devices.registerDevice(me, subscription(), { publicKey: KEY })).rejects.toEqual(
      invalid('devices', 'too_many'),
    );
    await devices.registerDevice(me, inputs[0], { publicKey: KEY });

    expect(await devices.listDevices(me)).toHaveLength(NOTIFICATION_DEVICE_LIMIT);
  });

  it.each([
    ['no subscription', () => undefined, 'device', 'required'],
    ['a field nobody knows', () => subscription({ userId: 'somebody' }), 'device', 'unknown_field'],
    ['no endpoint', () => subscription({ endpoint: undefined }), 'endpoint', 'required'],
    [
      'an endpoint that is no push service',
      () => subscription({ endpoint: 'https://example.com/push' }),
      'endpoint',
      'not_allowed',
    ],
    [
      'an endpoint without HTTPS',
      () => subscription({ endpoint: 'http://fcm.googleapis.com/fcm/send/abc' }),
      'endpoint',
      'not_allowed',
    ],
    ['no keys', () => subscription({ keys: undefined }), 'keys', 'required'],
    [
      'a key that is no point',
      () => subscription({ keys: { p256dh: 'AAAA', auth: randomBytes(16).toString('base64url') } }),
      'keys',
      'invalid',
    ],
    [
      'a secret of the wrong length',
      () => {
        const valid = subscription();
        return { ...valid, keys: { ...valid.keys, auth: 'AAAA' } };
      },
      'keys',
      'invalid',
    ],
    ['no public key', () => subscription({ publicKey: undefined }), 'publicKey', 'required'],
    ['a label that is no text', () => subscription({ label: 42 }), 'label', 'invalid_type'],
  ])('refuses %s and stores nothing', async (_, input, field, reason) => {
    const { devices, client } = setup();
    const me = person();

    await expect(devices.registerDevice(me, input(), { publicKey: KEY })).rejects.toEqual(
      invalid(field, reason),
    );
    expect(client.requests).toEqual([]);
  });

  it('shortens a long label', async () => {
    const { devices } = setup();

    const device = await devices.registerDevice(
      person(),
      subscription({ label: 'x'.repeat(200) }),
      {
        publicKey: KEY,
      },
    );

    expect(device.label).toHaveLength(80);
  });
});

describe('removing a device', () => {
  it('removes that device of that person and no other', async () => {
    const { devices } = setup();
    const me = person();
    const other = person();
    const input = subscription();
    const mine = await devices.registerDevice(me, input, { publicKey: KEY });
    const second = await devices.registerDevice(me, subscription(), { publicKey: KEY });
    // The same browser, registered by somebody else.
    await devices.registerDevice(other, input, { publicKey: KEY });

    await devices.removeDevice(me, mine.deviceId);
    await devices.removeDevice(me, mine.deviceId);

    expect((await devices.listDevices(me)).map(({ deviceId }) => deviceId)).toEqual([
      second.deviceId,
    ]);
    expect(await devices.listDevices(other)).toHaveLength(1);
  });

  it.each([undefined, '', 'settings', '../settings', 'a'.repeat(33)])(
    'refuses the device ID %j',
    async (deviceId) => {
      const { devices, client } = setup();

      await expect(devices.removeDevice(person(), deviceId)).rejects.toMatchObject({
        code: NOTIFICATION_SETTINGS_VALIDATION_ERROR,
        field: 'deviceId',
      });
      expect(client.requests).toEqual([]);
    },
  );
});

describe('the devices and the rest of the table', () => {
  it('leaves the settings item of the person out of the devices', async () => {
    const { devices } = setup();
    const me = person();
    const settings = createNotificationSettings({ ddb, tableName, clock: () => T0 });
    await settings.putUserSettings(me, { types: {} });
    const device = await devices.registerDevice(me, subscription(), { publicKey: KEY });

    expect((await devices.listDevices(me)).map(({ deviceId }) => deviceId)).toEqual([
      device.deviceId,
    ]);
  });

  it('leaves out a device of a record version it does not know', async () => {
    const { devices } = setup();
    const me = person();
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: { pk: `user#${me}`, sk: `device#${'z'.repeat(32)}`, recordVersion: 2 },
      }),
    );

    expect(await devices.listDevices(me)).toEqual([]);
  });

  it('is removed with everything else of a person who is deleted', async () => {
    const { devices } = setup();
    const me = person();
    const other = person();
    const settings = createNotificationSettings({ ddb, tableName, clock: () => T0 });
    await settings.putUserSettings(me, { types: {} });
    await devices.registerDevice(me, subscription(), { publicKey: KEY });
    await devices.registerDevice(me, subscription(), { publicKey: KEY });
    await devices.registerDevice(other, subscription(), { publicKey: KEY });

    await settings.deleteUserSettings(me);
    await settings.deleteUserSettings(me);

    const left = (await allItems(tableName)).filter(({ pk }) => pk === `user#${me}`);
    expect(left).toEqual([]);
    expect(await devices.listDevices(other)).toHaveLength(1);
  });

  it('reports a failure of the table as a storage failure', async () => {
    const { devices } = setup({ failing: ['QueryCommand'] });

    await expect(devices.listDevices(person())).rejects.toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'listDevices',
    });
  });
});
