// The browser push routes of the Notification Settings service against
// DynamoDB Local: the key pair of the platform, and the devices of a person.
// The settings and the device library and their table are the real ones;
// Systems Manager, which keeps the private key, is mocked.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { createNotificationPushDevices } from '../../shared/notification-push-devices.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import { createVapidPrivateKeyStore, vapidPublicKeyOf } from '../../shared/notification-vapid.js';
import {
  cleanup,
  countingClient,
  createNotificationSettingsTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';
import { createNotificationSettingsService } from '../index.js';

const T0 = 1_800_000_000_123;
const ADMIN = '/admin/notification-settings';
const KEYS = `${ADMIN}/web-push/keys`;
const CONTACT = `${ADMIN}/web-push`;
const USER = '/users/me/notification-settings';
const DEVICES = '/users/me/notification-devices';
const PLATFORM_KEY = { pk: 'platform', sk: 'settings' };
const PARAMETER = '/aidlc/test/notifications/web-push/vapid-private-key';
const MAIL = 'mailto:platform@example.com';

const ssmMock = mockClient(SSMClient);

let tableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
});
afterAll(cleanup);
beforeEach(async () => {
  ssmMock.reset();
  ssmMock.on(PutParameterCommand).resolves({});
  await ddb.send(new DeleteCommand({ TableName: tableName, Key: PLATFORM_KEY }));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const person = () => `sub-${randomUUID()}`;
const rawItem = async (Key) =>
  (await ddb.send(new GetCommand({ TableName: tableName, Key, ConsistentRead: true }))).Item;
const storedPrivateKeys = () =>
  ssmMock.commandCalls(PutParameterCommand).map((call) => call.args[0].input.Value);

const setup = (clientOptions = {}) => {
  const client = countingClient(clientOptions);
  const logger = { error: vi.fn(), info: vi.fn() };
  const service = createNotificationSettingsService({
    settings: createNotificationSettings({ ddb: client, tableName, clock: () => T0 }),
    devices: createNotificationPushDevices({ ddb: client, tableName, clock: () => T0 }),
    privateKeys: createVapidPrivateKeyStore({ ssm: new SSMClient({}), parameterName: PARAMETER }),
    logger,
    clock: () => T0,
  });
  return { client, logger, service };
};

const respond = (statusCode, body) => ({ statusCode, body: JSON.stringify(body) });

const call = async (service, userId, httpMethod, path, { admin = false, body } = {}) => {
  const answer = await service(
    {
      httpMethod,
      path,
      body: body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body),
      requestContext: {
        authorizer: { claims: { sub: userId, 'cognito:groups': admin ? '[platform-admin]' : '' } },
      },
    },
    respond,
    userId,
  );
  return { status: answer.statusCode, body: JSON.parse(answer.body), raw: answer.body };
};

const pushOf = ({ body }) => body.channels.find(({ id }) => id === 'web-push');

// Generates a key pair as an administrator and gives its public key.
const generate = async (service, contact = MAIL) => {
  const answer = await call(service, person(), 'POST', KEYS, { admin: true, body: { contact } });
  expect(answer.status).toBe(200);
  return pushOf(answer).settings.publicKey;
};

// What a browser gives for a subscription it made with `publicKey`.
const subscription = (publicKey, overrides = {}) => {
  const browser = createECDH('prime256v1');
  browser.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
    keys: {
      p256dh: browser.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
    publicKey,
    label: 'Chrome on macOS',
    ...overrides,
  };
};

describe('browser push: the key pair of the platform', () => {
  it('lets a platform administrator generate the key pair: the channel is configured, and the private key is stored as a secret and is in no answer and no log line', async () => {
    const admin = person();
    const { service, logger } = setup();

    const answer = await call(service, admin, 'POST', KEYS, {
      admin: true,
      body: { contact: MAIL },
    });

    expect(answer.status).toBe(200);
    const [privateKey] = storedPrivateKeys();
    expect(storedPrivateKeys()).toHaveLength(1);
    expect(ssmMock.commandCalls(PutParameterCommand)[0].args[0].input).toMatchObject({
      Name: PARAMETER,
      Type: 'SecureString',
      Overwrite: true,
    });
    expect(pushOf(answer)).toMatchObject({
      state: 'configured',
      settings: {
        publicKey: vapidPublicKeyOf(privateKey),
        contact: MAIL,
        generatedAt: T0,
        generatedBy: admin,
      },
    });
    // The private key is nowhere but in the secret.
    expect(answer.raw).not.toContain(privateKey);
    expect(JSON.stringify(await rawItem(PLATFORM_KEY))).not.toContain(privateKey);
    expect(JSON.stringify([logger.info.mock.calls, logger.error.mock.calls])).not.toContain(
      privateKey,
    );
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('Notification push key pair generated', {
      event: 'NotificationPushKeysGenerated',
      actorId: admin,
      replaced: false,
    });
    // The service never reads the private key back.
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  it('shows the key pair to an administrator afterwards, and to a person only that the channel is available', async () => {
    const { service } = setup();
    const publicKey = await generate(service);

    const platform = await call(service, person(), 'GET', ADMIN, { admin: true });
    const mine = await call(service, person(), 'GET', USER);

    expect(pushOf(platform).settings).toEqual({
      publicKey,
      contact: MAIL,
      generatedAt: T0,
      generatedBy: expect.any(String),
    });
    expect(pushOf(mine)).toEqual({
      id: 'web-push',
      label: 'Browser push',
      description: expect.any(String),
      state: 'configured',
    });
    // Once it is configured, a person who never chose is reached on it.
    expect(mine.body.types[0].channels).toEqual(['in-app', 'web-push']);
  });

  it('generates another pair in place of the first, keeps the retention period, and records that a pair was replaced', async () => {
    const { service, logger } = setup();
    await call(service, person(), 'PUT', ADMIN, { admin: true, body: { retentionDays: 14 } });
    const first = await generate(service);

    const second = await generate(service, 'https://example.com/contact');

    expect(second).not.toBe(first);
    expect(storedPrivateKeys().map(vapidPublicKeyOf)).toEqual([first, second]);
    expect(await rawItem(PLATFORM_KEY)).toMatchObject({
      retentionDays: 14,
      channels: {
        'web-push': {
          state: 'configured',
          publicKey: second,
          contact: 'https://example.com/contact',
        },
      },
    });
    expect(logger.info).toHaveBeenLastCalledWith(
      'Notification push key pair generated',
      expect.objectContaining({ replaced: true }),
    );
  });

  it.each([
    ['POST', KEYS, { contact: MAIL }],
    ['PUT', CONTACT, { contact: MAIL }],
  ])(
    'refuses %s %s from somebody who is no platform administrator, and changes nothing',
    async (httpMethod, path, body) => {
      const { service, client } = setup();

      const answer = await call(service, person(), httpMethod, path, { body });

      expect(answer.status).toBe(403);
      expect(client.requests).toEqual([]);
      expect(storedPrivateKeys()).toEqual([]);
      expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
    },
  );

  it.each([
    [{}, 'contact', 'required'],
    [{ contact: 'platform@example.com' }, 'contact', 'invalid'],
    [{ contact: MAIL, publicKey: 'mine' }, 'body', 'unknown_field'],
  ])('generates nothing for the request %j', async (body, field, reason) => {
    const { service } = setup();

    const answer = await call(service, person(), 'POST', KEYS, { admin: true, body });

    expect(answer).toMatchObject({
      status: 400,
      body: { error: 'Invalid notification settings', field, reason },
    });
    expect(storedPrivateKeys()).toEqual([]);
    expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
  });

  it('gives no browser a public key when the private key could not be stored', async () => {
    const { service, logger } = setup();
    ssmMock.on(PutParameterCommand).rejects(new Error('refused'));

    const answer = await call(service, person(), 'POST', KEYS, {
      admin: true,
      body: { contact: MAIL },
    });

    expect(answer).toMatchObject({ status: 500, body: { error: 'Internal server error' } });
    expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Notification settings request failed', {
      operation: 'putVapidPrivateKey',
      code: 'NOTIFICATION_SETTINGS_STORAGE_FAILURE',
      cause: 'Error',
    });
  });

  it('changes the contact without a new key pair', async () => {
    const admin = person();
    const { service, logger } = setup();
    const publicKey = await generate(service);

    const answer = await call(service, admin, 'PUT', CONTACT, {
      admin: true,
      body: { contact: 'https://example.com/contact' },
    });

    expect(answer.status).toBe(200);
    expect(pushOf(answer).settings).toMatchObject({
      publicKey,
      contact: 'https://example.com/contact',
    });
    expect(storedPrivateKeys()).toHaveLength(1);
    expect(logger.info).toHaveBeenLastCalledWith('Notification push contact changed', {
      event: 'NotificationPushContactChanged',
      actorId: admin,
    });
  });

  it('has no contact to change while no key pair exists', async () => {
    const { service } = setup();

    const answer = await call(service, person(), 'PUT', CONTACT, {
      admin: true,
      body: { contact: MAIL },
    });

    expect(answer).toMatchObject({
      status: 409,
      body: {
        error: 'Browser push is not set up on this platform',
        code: 'NOTIFICATION_PUSH_NOT_CONFIGURED',
      },
    });
    expect(await rawItem(PLATFORM_KEY)).toBeUndefined();
  });
});

describe('browser push: the devices of a person', () => {
  it('gives no public key and takes no device while the platform has no key pair', async () => {
    const me = person();
    const { service } = setup();

    expect(await call(service, me, 'GET', DEVICES)).toMatchObject({
      status: 200,
      body: { devices: [] },
    });
    expect(
      await call(service, me, 'POST', DEVICES, { body: subscription('B'.repeat(87)) }),
    ).toMatchObject({ status: 409, body: { code: 'NOTIFICATION_PUSH_NOT_CONFIGURED' } });
    expect((await call(service, me, 'GET', DEVICES)).body).toEqual({ devices: [] });
  });

  it('gives a person the public key, registers their browser and lists it without the endpoint and the keys', async () => {
    const me = person();
    const { service } = setup();
    const publicKey = await generate(service);
    const input = subscription(publicKey);

    const registered = await call(service, me, 'POST', DEVICES, { body: input });
    const listed = await call(service, me, 'GET', DEVICES);

    expect(registered).toMatchObject({
      status: 200,
      body: { deviceId: expect.any(String), label: 'Chrome on macOS', createdAt: T0 },
    });
    expect(listed.body).toEqual({ publicKey, devices: [registered.body] });
    for (const secret of [input.endpoint, input.keys.p256dh, input.keys.auth]) {
      expect(registered.raw + listed.raw).not.toContain(secret);
    }
  });

  it('takes the person from the identity only: nobody lists or removes the devices of somebody else', async () => {
    const [me, other] = [person(), person()];
    const { service } = setup();
    const publicKey = await generate(service);
    const mine = await call(service, me, 'POST', DEVICES, { body: subscription(publicKey) });

    expect((await call(service, other, 'GET', DEVICES)).body.devices).toEqual([]);
    expect((await call(service, other, 'DELETE', `${DEVICES}/${mine.body.deviceId}`)).status).toBe(
      200,
    );
    expect((await call(service, me, 'GET', DEVICES)).body.devices).toEqual([mine.body]);

    expect(await call(service, me, 'DELETE', `${DEVICES}/${mine.body.deviceId}`)).toEqual(
      expect.objectContaining({ status: 200, body: { removed: true } }),
    );
    expect((await call(service, me, 'GET', DEVICES)).body.devices).toEqual([]);
  });

  it.each([
    ['an endpoint that is no push service', { endpoint: 'https://example.com/push' }, 'endpoint'],
    ['an endpoint without HTTPS', { endpoint: 'http://fcm.googleapis.com/x' }, 'endpoint'],
    ['an address inside the platform', { endpoint: 'https://169.254.169.254/' }, 'endpoint'],
  ])('refuses %s with 400 and stores nothing', async (_, overrides, field) => {
    const me = person();
    const { service } = setup();
    const publicKey = await generate(service);

    const answer = await call(service, me, 'POST', DEVICES, {
      body: subscription(publicKey, overrides),
    });

    expect(answer).toMatchObject({ status: 400, body: { field, reason: 'not_allowed' } });
    expect((await call(service, me, 'GET', DEVICES)).body.devices).toEqual([]);
  });

  it('no longer lists a device after the key pair was generated again, and refuses its old subscription', async () => {
    const me = person();
    const { service } = setup();
    const first = await generate(service);
    const input = subscription(first);
    await call(service, me, 'POST', DEVICES, { body: input });

    const second = await generate(service);

    expect((await call(service, me, 'GET', DEVICES)).body).toEqual({
      publicKey: second,
      devices: [],
    });
    expect(await call(service, me, 'POST', DEVICES, { body: input })).toMatchObject({
      status: 400,
      body: { field: 'publicKey', reason: 'outdated' },
    });
    // The browser subscribes with the new key and is registered again.
    const again = await call(service, me, 'POST', DEVICES, { body: subscription(second) });
    expect((await call(service, me, 'GET', DEVICES)).body.devices).toEqual([again.body]);
  });

  it.each([
    ['PUT', DEVICES],
    ['DELETE', DEVICES],
    ['GET', `${DEVICES}/${'a'.repeat(32)}`],
    ['GET', KEYS],
    ['GET', CONTACT],
  ])('answers 405 for %s %s', async (httpMethod, path) => {
    const { service } = setup();

    expect((await call(service, person(), httpMethod, path, { admin: true })).status).toBe(405);
  });

  it('answers 400 for a device ID that is none', async () => {
    const { service } = setup();

    expect(await call(service, person(), 'DELETE', `${DEVICES}/settings`)).toMatchObject({
      status: 400,
      body: { field: 'deviceId' },
    });
  });
});

describe('browser push: the handler', () => {
  it('keeps the subscription of a browser out of the event log', async () => {
    // The logger reads these when the module is loaded.
    vi.stubEnv('POWERTOOLS_LOGGER_LOG_EVENT', 'true');
    vi.stubEnv('POWERTOOLS_DEV', 'true');
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', '');
    vi.resetModules();
    const { handler: logging } = await import('../index.js');
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
    const input = subscription('B'.repeat(87));
    const event = (path, body) => ({
      httpMethod: 'POST',
      path,
      headers: {},
      requestContext: { authorizer: { claims: { sub: person() } } },
      body: JSON.stringify(body),
    });

    try {
      await logging(event(DEVICES, input));
      await logging(event(KEYS, { contact: MAIL }));

      const lines = JSON.stringify(logged.mock.calls);
      // The event is logged without its body, on every route.
      expect(lines).toContain(DEVICES);
      expect(lines).toContain(KEYS);
      expect(lines).not.toContain('platform@example.com');
      for (const secret of [input.endpoint, input.keys.p256dh, input.keys.auth]) {
        expect(lines).not.toContain(secret);
      }
    } finally {
      logged.mockRestore();
    }
  });
});
