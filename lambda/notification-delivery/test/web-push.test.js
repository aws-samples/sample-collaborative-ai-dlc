// The browser push channel (web-push.js) against a stand-in for a push
// service and stand-ins for browsers. A browser here holds the keys of a real
// subscription: the tests verify the signature of a message with the public
// key of the platform and decrypt it with the keys of the browser, as RFC 8292
// and RFC 8291 say, with the crypto of the runtime and not with the library
// that sent it. The devices are on DynamoDB Local, in the real device library.
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  randomUUID,
  verify,
} from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { createNotificationPushDevices } from '../../shared/notification-push-devices.js';
import { IN_APP_CHANNEL, WEB_PUSH_CHANNEL } from '../../shared/notification-registry.js';
import { createNotificationSettings } from '../../shared/notification-settings.js';
import {
  buildNotificationItem,
  personalRecipientKey,
  toNotificationRecord,
} from '../../shared/notification-store-record.js';
import { generateVapidKeyPair } from '../../shared/notification-vapid.js';
import {
  cleanup,
  createNotificationSettingsTable,
  createNotificationTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/notification-table.js';
import { createNotificationDeliveryHandler } from '../index.js';
import {
  PUSH_NEW_DEVICE_MS,
  PUSH_RETRY_DELAY_MS,
  PUSH_TTL_SECONDS,
  createWebPushSender,
  pushMessageOf,
} from '../web-push.js';

const NOW = Date.UTC(2026, 11, 13, 12);
const CONTACT = 'mailto:platform@example.com';
const SECRET_TEXT = 'the text nobody may log';

const ssmMock = mockClient(SSMClient);

let tableName;
let storeTableName;

beforeAll(async () => {
  requireDynamoDbLocal();
  tableName = await createNotificationSettingsTable();
  storeTableName = await createNotificationTable();
});
afterAll(cleanup);
beforeEach(() => {
  ssmMock.reset();
  return () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  };
});

const person = () => randomUUID();

const mentionItem = (userId, display = { authorName: 'Linus', excerpt: SECRET_TEXT }) =>
  buildNotificationItem({
    request: {
      projectId: 'p-1',
      intentId: 'i-1',
      target: { discussionId: 'd-1', messageId: 'm-1' },
      display,
      recipientKey: personalRecipientKey(userId),
      eventType: 'discussion.mention',
      sourceEventId: `discussion.mention:d-1:${randomUUID()}`,
    },
    createdAt: NOW - 1000,
    retentionDays: 30,
  });
const mention = (userId, display) => toNotificationRecord(mentionItem(userId, display));

// A browser that subscribed: its endpoint at a push service, and its keys.
const createBrowser = (address = 'https://fcm.googleapis.com/fcm/send/') => {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const auth = randomBytes(16);
  const endpoint = `${address}${randomUUID()}`;
  return {
    endpoint,
    subscription: (publicKey) => ({
      endpoint,
      keys: {
        p256dh: keys.getPublicKey().toString('base64url'),
        auth: auth.toString('base64url'),
      },
      publicKey,
      label: 'Test browser',
    }),
    // RFC 8291: the text of a message that was encrypted for this browser.
    decrypt: (body) => {
      const message = Buffer.from(body);
      const salt = message.subarray(0, 16);
      const senderKey = message.subarray(21, 21 + message[20]);
      const sealed = message.subarray(21 + message[20]);
      const derive = (key, saltOf, info, length) =>
        Buffer.from(hkdfSync('sha256', key, saltOf, Buffer.from(info), length));
      const keyInfo = Buffer.concat([
        Buffer.from('WebPush: info\0'),
        keys.getPublicKey(),
        senderKey,
      ]);
      const secret = derive(keys.computeSecret(senderKey), auth, keyInfo, 32);
      const decipher = createDecipheriv(
        'aes-128-gcm',
        derive(secret, salt, 'Content-Encoding: aes128gcm\0', 16),
        derive(secret, salt, 'Content-Encoding: nonce\0', 12),
        { authTagLength: 16 },
      );
      decipher.setAuthTag(sealed.subarray(-16));
      const text = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
      // The text ends with the mark of the last record.
      return text.subarray(0, text.lastIndexOf(2)).toString('utf8');
    },
  };
};

// RFC 8292: the claims of the token of a request, if the private key that
// belongs to `publicKey` signed it.
const signedClaims = (authorization, publicKey) => {
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(authorization) ?? [];
  if (key !== publicKey) return undefined;
  const [header, claims, signature] = token.split('.');
  const point = Buffer.from(publicKey, 'base64url');
  const verifier = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  });
  const valid = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    { key: verifier, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'),
  );
  return valid ? JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) : undefined;
};

// A push service: it accepts every message unless a test says what it
// answers for an endpoint, and it keeps the requests it got. Of several
// answers, each request gets the next one, and the last one stays.
const createPushService = () => {
  const requests = [];
  const answers = new Map();
  return {
    requests,
    answer: (endpoint, ...inOrder) => answers.set(endpoint, inOrder),
    to: ({ endpoint }) => requests.filter((request) => request.url === endpoint),
    fetch: async (url, init) => {
      requests.push({ url, init });
      const inOrder = answers.get(url) ?? [201];
      const answer = inOrder.length > 1 ? inOrder.shift() : inOrder[0];
      if (answer instanceof Error) throw answer;
      return new Response(null, { status: answer });
    },
  };
};

// The sender with the real devices, a push service, and the keys of the
// platform as two sources a test can change, which count how often they are
// read. Devices are registered at NOW; the sender runs at `time.now`, ten
// minutes later unless a test sets it. No test waits: `pauses` holds how long
// the sender would have. `removeDevice` stands in for the removal of a device.
const setup = ({ removeDevice } = {}) => {
  const time = { now: NOW + 10 * 60_000 };
  const pauses = [];
  const platform = { ...generateVapidKeyPair(), contact: CONTACT };
  const stored = { privateKey: platform.privateKey };
  const reads = { settings: [], privateKey: [] };
  const service = createPushService();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const devices = createNotificationPushDevices({ ddb, tableName, clock: () => NOW });
  const send = createWebPushSender({
    devices: removeDevice ? { ...devices, removeDevice } : devices,
    channelSettings: async ({ fresh }) => {
      reads.settings.push(fresh);
      return platform.publicKey
        ? { state: 'configured', publicKey: platform.publicKey, contact: platform.contact }
        : {};
    },
    privateKey: async ({ fresh }) => {
      reads.privateKey.push(fresh);
      return stored.privateKey;
    },
    fetch: service.fetch,
    logger,
    clock: () => time.now,
    pause: async (ms) => {
      pauses.push(ms);
    },
  });
  const register = async (userId, browser, publicKey = platform.publicKey) =>
    devices.registerDevice(userId, browser.subscription(publicKey), { publicKey });
  // A device as it is in the table, past the checks of a registration.
  const store = async (userId, browser, fields = {}) => {
    const deviceId = randomUUID().replaceAll('-', '');
    const { endpoint, keys } = browser.subscription(platform.publicKey);
    await ddb.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: `user#${userId}`,
          sk: `device#${deviceId}`,
          recordVersion: 1,
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          publicKey: platform.publicKey,
          label: 'Stored',
          createdAt: NOW,
          ...fields,
        },
      }),
    );
    return deviceId;
  };
  const deviceIds = async (userId) =>
    (await devices.listDevices(userId)).map(({ deviceId }) => deviceId);
  return {
    platform,
    stored,
    reads,
    service,
    logger,
    send,
    register,
    store,
    deviceIds,
    time,
    pauses,
  };
};

describe('a notification for a person with registered devices', () => {
  it('gives one message per device, signed by the platform and readable by that browser only', async () => {
    const me = person();
    const { platform, service, send, register, logger } = setup();
    const laptop = createBrowser();
    const phone = createBrowser('https://web.push.apple.com/');
    await register(me, laptop);
    await register(me, phone);
    const record = mention(me);

    await send({ userId: me, record });

    expect(service.requests).toHaveLength(2);
    for (const browser of [laptop, phone]) {
      const [request] = service.to(browser);
      expect(request.init.method).toBe('POST');
      expect(request.init.redirect).toBe('manual');
      expect(request.init.headers).toMatchObject({
        'Content-Encoding': 'aes128gcm',
        TTL: String(PUSH_TTL_SECONDS),
        Urgency: 'normal',
        Topic: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      });

      // Signed with the private key of the platform, for this push service.
      const claims = signedClaims(request.init.headers.Authorization, platform.publicKey);
      expect(claims).toMatchObject({ aud: new URL(browser.endpoint).origin, sub: CONTACT });
      expect(claims.exp * 1000).toBeGreaterThan(Date.now());
      expect(claims.exp * 1000).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);

      // Encrypted for this browser: it reads the message, the other cannot.
      expect(JSON.parse(browser.decrypt(request.init.body))).toEqual({
        notificationId: record.notificationId,
        eventType: 'discussion.mention',
        createdAt: record.createdAt,
        title: 'Linus mentioned you',
        body: SECRET_TEXT,
        link: '/space/p-1/intent/i-1?discussion=d-1',
      });
      expect(Buffer.from(request.init.body).toString('latin1')).not.toContain(SECRET_TEXT);
      expect(request.init.body.length).toBeLessThan(4096);
    }
    expect(() => laptop.decrypt(service.to(phone)[0].init.body)).toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not accept a signature of another key', async () => {
    const me = person();
    const { service, send, register } = setup();
    await register(me, createBrowser());

    await send({ userId: me, record: mention(me) });

    const [{ init }] = service.requests;
    expect(signedClaims(init.headers.Authorization, generateVapidKeyPair().publicKey)).toBe(
      undefined,
    );
  });

  it('keeps a long text short, and the message far below what a push service has to accept', async () => {
    const me = person();
    const { service, send, register } = setup();
    const browser = createBrowser();
    await register(me, browser);
    const record = mention(me, { authorName: 'ä'.repeat(100), excerpt: '語'.repeat(160) });
    const text = (message) => ({ title: message.title.length, body: message.body.length });

    expect(text(pushMessageOf(record)).body).toBeLessThanOrEqual(240);
    await send({ userId: me, record });

    const [{ init }] = service.to(browser);
    expect(text(JSON.parse(browser.decrypt(init.body)))).toEqual(text(pushMessageOf(record)));
    expect(init.body.length).toBeLessThan(2048);
  });

  it('sends nothing and reads no key for a person without a device', async () => {
    const { service, send, reads } = setup();

    await send({ userId: person(), record: mention(person()) });

    expect(service.requests).toEqual([]);
    expect(reads).toEqual({ settings: [], privateKey: [] });
  });
});

describe('what a push service answers', () => {
  it.each([404, 410])(
    'removes a device that is gone (%i), and only that one; the others get the message',
    async (status) => {
      const [me, other] = [person(), person()];
      const { service, send, register, deviceIds, logger } = setup();
      const [gone, kept] = [createBrowser(), createBrowser()];
      await register(me, gone);
      const { deviceId } = await register(me, kept);
      // The same browser, registered by somebody else, stays theirs.
      await register(other, gone);
      service.answer(gone.endpoint, status);

      await send({ userId: me, record: mention(me) });

      expect(await deviceIds(me)).toEqual([deviceId]);
      expect(await deviceIds(other)).toHaveLength(1);
      expect(service.to(kept)).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        'Browser push not accepted by every device',
        {
          event: 'NotificationPushOutcome',
          accepted: 1,
          gone: 1,
          later: 0,
          unanswered: 0,
          refused: 0,
          outdated: 0,
          notRemoved: 0,
          answers: [`fcm.googleapis.com ${status}`],
        },
      );
    },
  );

  it('keeps a device that was registered a moment ago and tries it once more: a push service says gone until it knows a new subscription', async () => {
    const me = person();
    const { service, send, register, deviceIds, logger, time, pauses } = setup();
    const [fresh, fine] = [createBrowser(), createBrowser()];
    await register(me, fresh);
    await register(me, fine);
    service.answer(fresh.endpoint, 410);
    time.now = NOW + 5000;

    await send({ userId: me, record: mention(me) });

    expect(await deviceIds(me)).toHaveLength(2);
    expect(service.to(fresh)).toHaveLength(2);
    expect(service.to(fine)).toHaveLength(1);
    expect(pauses).toEqual([PUSH_RETRY_DELAY_MS]);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ accepted: 1, gone: 0, later: 1 });

    // A minute after the registration the push service is believed.
    time.now = NOW + PUSH_NEW_DEVICE_MS;
    await send({ userId: me, record: mention(me) });

    expect(await deviceIds(me)).toHaveLength(1);
  });

  it.each([
    ['too many requests', 429, 'fcm.googleapis.com 429'],
    ['a server error', 503, 'fcm.googleapis.com 503'],
    [
      'a request that failed',
      Object.assign(new TypeError('fetch failed'), { cause: new Error(SECRET_TEXT) }),
      'fcm.googleapis.com TypeError',
    ],
  ])(
    'tries a device once more on %s, and leaves it when that does not help: nothing fails and nothing is removed',
    async (_, answer, logged) => {
      const me = person();
      const { service, send, register, deviceIds, logger, pauses } = setup();
      const [busy, fine] = [createBrowser(), createBrowser()];
      await register(me, busy);
      await register(me, fine);
      service.answer(busy.endpoint, answer);

      await send({ userId: me, record: mention(me) });

      // The second try is for the device that asked for it, and for no other.
      expect(service.to(busy)).toHaveLength(2);
      expect(service.to(fine)).toHaveLength(1);
      expect(pauses).toEqual([PUSH_RETRY_DELAY_MS]);
      expect(await deviceIds(me)).toHaveLength(2);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        'Browser push not accepted by every device',
        expect.objectContaining({ accepted: 1, later: 1, unanswered: 0, answers: [logged] }),
      );
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(SECRET_TEXT);
    },
  );

  it('reaches a device on the second try that asked to be tried later on the first', async () => {
    const me = person();
    const { service, send, register, logger, pauses } = setup();
    const browser = createBrowser();
    await register(me, browser);
    service.answer(browser.endpoint, 503, 201);
    const record = mention(me);

    await send({ userId: me, record });

    const [, second] = service.to(browser);
    expect(JSON.parse(browser.decrypt(second.init.body)).notificationId).toBe(
      record.notificationId,
    );
    expect(pauses).toEqual([PUSH_RETRY_DELAY_MS]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('removes a device that is gone on the second try', async () => {
    const me = person();
    const { service, send, register, deviceIds } = setup();
    const browser = createBrowser();
    await register(me, browser);
    service.answer(browser.endpoint, 503, 410);

    await send({ userId: me, record: mention(me) });

    expect(await deviceIds(me)).toEqual([]);
  });

  it('does not wait a second time for a push service that gave no answer in time', async () => {
    const me = person();
    const { service, send, register, deviceIds, logger, pauses } = setup();
    const [silent, fine] = [createBrowser(), createBrowser()];
    await register(me, silent);
    await register(me, fine);
    service.answer(
      silent.endpoint,
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    );

    await send({ userId: me, record: mention(me) });

    expect(service.to(silent)).toHaveLength(1);
    expect(service.to(fine)).toHaveLength(1);
    expect(pauses).toEqual([]);
    expect(await deviceIds(me)).toHaveLength(2);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({
      accepted: 1,
      later: 0,
      unanswered: 1,
      answers: ['fcm.googleapis.com TimeoutError'],
    });
  });

  it('fails nothing when a device that is gone cannot be removed: the other devices have the message', async () => {
    const me = person();
    const { service, send, register, deviceIds, logger } = setup({
      removeDevice: async () => {
        throw new Error('unavailable');
      },
    });
    const [gone, fine] = [createBrowser(), createBrowser()];
    await register(me, gone);
    await register(me, fine);
    service.answer(gone.endpoint, 410);

    await send({ userId: me, record: mention(me) });

    expect(service.to(fine)).toHaveLength(1);
    // The device stays for the next notification to remove.
    expect(await deviceIds(me)).toHaveLength(2);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ accepted: 1, gone: 1, notRemoved: 1 });
  });

  it.each([400, 401, 403, 413, 301])(
    'leaves a device that is refused (%i): nothing is removed and nothing is tried again',
    async (status) => {
      const me = person();
      const { service, send, register, deviceIds, logger } = setup();
      const browser = createBrowser();
      await register(me, browser);
      service.answer(browser.endpoint, status);

      await send({ userId: me, record: mention(me) });

      expect(await deviceIds(me)).toHaveLength(1);
      expect(logger.warn.mock.calls[0][1]).toMatchObject({
        refused: 1,
        answers: [`fcm.googleapis.com ${status}`],
      });
    },
  );

  it('names the push service and its status in a log line, and no endpoint, key or text', async () => {
    const me = person();
    const { platform, service, send, register, logger } = setup();
    const browser = createBrowser();
    await register(me, browser);
    service.answer(browser.endpoint, 403);

    await send({ userId: me, record: mention(me) });

    const lines = JSON.stringify(logger.warn.mock.calls);
    const { keys } = browser.subscription(platform.publicKey);
    for (const secret of [
      new URL(browser.endpoint).pathname,
      keys.p256dh,
      keys.auth,
      platform.privateKey,
      SECRET_TEXT,
      me,
    ]) {
      expect(lines).not.toContain(secret);
    }
  });
});

describe('the key pair of the platform', () => {
  it('sends nothing without a key pair', async () => {
    const me = person();
    const { platform, stored, service, send, register } = setup();
    await register(me, createBrowser());
    platform.publicKey = undefined;
    stored.privateKey = undefined;

    await send({ userId: me, record: mention(me) });

    expect(service.requests).toEqual([]);
  });

  it('works with the keys it read last while every device fits them', async () => {
    const me = person();
    const { reads, send, register } = setup();
    await register(me, createBrowser());

    await send({ userId: me, record: mention(me) });

    expect(reads).toEqual({ settings: [false], privateKey: [false] });
  });

  it('sends nothing to a device that subscribed with an earlier key pair, and removes it', async () => {
    const me = person();
    const { service, send, register, store, deviceIds, reads, logger } = setup();
    const [old, current] = [createBrowser(), createBrowser()];
    const { deviceId } = await register(me, current);
    await store(me, old, { publicKey: generateVapidKeyPair().publicKey });
    expect(await deviceIds(me)).toHaveLength(2);

    await send({ userId: me, record: mention(me) });

    expect(service.to(old)).toEqual([]);
    expect(service.to(current)).toHaveLength(1);
    expect(await deviceIds(me)).toEqual([deviceId]);
    // The keys were read again before a device was taken for outdated.
    expect(reads).toEqual({ settings: [false, true], privateKey: [false, true] });
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ accepted: 1, outdated: 1, answers: [] });
  });

  it('reads the keys again when a key pair was generated meanwhile, and signs with the new one', async () => {
    const me = person();
    const { platform, stored, service, send, register, deviceIds } = setup();
    const browser = createBrowser();
    await register(me, browser);
    const first = { ...platform };
    // A notification makes the sender read the first pair.
    await send({ userId: me, record: mention(me) });

    // A new pair, and the browser subscribed with it on its next visit.
    const second = generateVapidKeyPair();
    Object.assign(platform, second);
    stored.privateKey = second.privateKey;
    await register(me, browser);
    await send({ userId: me, record: mention(me) });

    const [, { init }] = service.to(browser);
    expect(signedClaims(init.headers.Authorization, second.publicKey)).toMatchObject({
      sub: CONTACT,
    });
    expect(signedClaims(init.headers.Authorization, first.publicKey)).toBeUndefined();
    expect(await deviceIds(me)).toHaveLength(1);
  });

  it('sends nothing, removes nothing and fails nothing while the private key does not belong to the public key', async () => {
    const me = person();
    const { stored, service, send, register, deviceIds, reads, logger } = setup();
    await register(me, createBrowser());
    stored.privateKey = generateVapidKeyPair().privateKey;

    await send({ userId: me, record: mention(me) });

    expect(service.requests).toEqual([]);
    expect(await deviceIds(me)).toHaveLength(1);
    expect(reads.privateKey).toEqual([false, true]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      'Browser push not sent: the private key does not belong to the public key',
      { event: 'NotificationPushKeyMismatch' },
    );
  });

  it('fails while the keys cannot be read: nothing was sent yet', async () => {
    const me = person();
    const { service, register } = setup();
    await register(me, createBrowser());
    const send = createWebPushSender({
      devices: createNotificationPushDevices({ ddb, tableName }),
      channelSettings: async () => {
        throw new Error('unavailable');
      },
      privateKey: async () => undefined,
      fetch: service.fetch,
      logger: { warn: vi.fn(), error: vi.fn() },
    });

    await expect(send({ userId: me, record: mention(me) })).rejects.toThrow('unavailable');

    expect(service.requests).toEqual([]);
  });
});

describe('where a message goes', () => {
  it('sends no request to an endpoint that is no push service, even when one is stored', async () => {
    const me = person();
    const { service, send, store, deviceIds, logger } = setup();
    // The check at registration keeps such an endpoint out; this one is put
    // into the table past it.
    await store(me, createBrowser(), { endpoint: 'https://169.254.169.254/latest/meta-data/' });

    await send({ userId: me, record: mention(me) });

    expect(service.requests).toEqual([]);
    expect(await deviceIds(me)).toHaveLength(1);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ refused: 1, answers: [] });
  });
});

describe('the delivery function', () => {
  it('does not hand a notification back to the stream for what a push service says: no channel gets it twice', async () => {
    const me = person();
    const { service, send, register } = setup();
    const [busy, fine] = [createBrowser(), createBrowser()];
    await register(me, busy);
    await register(me, fine);
    service.answer(busy.endpoint, 503);
    const inApp = vi.fn(async () => {});
    const logger = { error: vi.fn() };
    const item = mentionItem(me);
    const handle = createNotificationDeliveryHandler({
      channelsOf: async () => [IN_APP_CHANNEL, WEB_PUSH_CHANNEL],
      storedOf: async () => toNotificationRecord(item),
      senders: { [IN_APP_CHANNEL]: inApp, [WEB_PUSH_CHANNEL]: send },
      recordSent: async () => {},
      logger,
    });

    const answer = await handle({
      Records: [
        {
          eventName: 'INSERT',
          dynamodb: { SequenceNumber: '1', NewImage: marshall(item) },
        },
      ],
    });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(logger.error).not.toHaveBeenCalled();
    expect(inApp).toHaveBeenCalledTimes(1);
    expect(service.to(fine)).toHaveLength(1);
    expect(service.to(busy)).toHaveLength(2);
  });

  it('delivers a new notification as browser push once, with the store, the settings, the devices and the private key of the deployment', async () => {
    const me = person();
    const pair = generateVapidKeyPair();
    const service = createPushService();
    const browser = createBrowser('https://updates.push.services.mozilla.com/wpush/v2/');
    vi.stubGlobal('fetch', service.fetch);
    vi.stubEnv('NOTIFICATION_STORE_TABLE', storeTableName);
    vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', tableName);
    vi.stubEnv('NOTIFICATION_VAPID_PRIVATE_KEY_PARAMETER', '/aidlc/test/vapid-private-key');
    vi.stubEnv('AWS_ENDPOINT_URL_DYNAMODB', process.env.DYNAMODB_LOCAL_ENDPOINT);
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: pair.privateKey } });
    const settings = createNotificationSettings({ ddb, tableName });
    await settings.putChannelSettings(
      WEB_PUSH_CHANNEL,
      { state: 'configured', publicKey: pair.publicKey, contact: CONTACT },
      { actorId: 'admin-1' },
    );
    // Browser push only: the in-app channel has its own tests.
    await settings.putUserSettings(me, {
      types: { 'discussion.mention': { enabled: true, channels: [WEB_PUSH_CHANNEL] } },
    });
    await createNotificationPushDevices({ ddb, tableName }).registerDevice(
      me,
      browser.subscription(pair.publicKey),
      { publicKey: pair.publicKey },
    );
    const logger = { error: vi.fn(), warn: vi.fn() };
    const handle = createNotificationDeliveryHandler({ logger });
    // The function sends the record the store holds, not the image of the
    // stream, so the notification is stored.
    const item = mentionItem(me);
    await ddb.send(new PutCommand({ TableName: storeTableName, Item: item }));

    const record = {
      eventName: 'INSERT',
      dynamodb: { SequenceNumber: '1', NewImage: marshall(item) },
    };

    const answer = await handle({ Records: [record] });
    // The stream hands the record over again, as after a failure of another one.
    const again = await handle({ Records: [record] });

    expect(answer).toEqual({ batchItemFailures: [] });
    expect(again).toEqual({ batchItemFailures: [] });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: storeTableName,
        Key: { recipientKey: item.recipientKey, notificationId: item.notificationId },
      }),
    );
    expect(Item.delivery[WEB_PUSH_CHANNEL]).toMatchObject({ status: 'sent' });
    expect(service.to(browser)).toHaveLength(1);
    const [{ init }] = service.to(browser);
    expect(signedClaims(init.headers.Authorization, pair.publicKey)).toMatchObject({
      aud: 'https://updates.push.services.mozilla.com',
      sub: CONTACT,
    });
    expect(JSON.parse(browser.decrypt(init.body))).toMatchObject({
      notificationId: item.notificationId,
      title: 'Linus mentioned you',
    });
    expect(ssmMock.commandCalls(GetParameterCommand)[0].args[0].input).toEqual({
      Name: '/aidlc/test/vapid-private-key',
      WithDecryption: true,
    });
  });
});
