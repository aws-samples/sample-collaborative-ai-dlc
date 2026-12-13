// The key pair of browser push: what is generated, which contact is accepted,
// and the store of the private key against a mocked Systems Manager.
import { createECDH, createSign, createVerify } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  NOTIFICATION_SETTINGS_STORAGE_FAILURE,
  NOTIFICATION_SETTINGS_VALIDATION_ERROR,
} from '../notification-settings.js';
import {
  VAPID_PRIVATE_KEY_CACHE_MS,
  createVapidPrivateKeyStore,
  generateVapidKeyPair,
  validVapidContact,
  vapidPublicKeyOf,
} from '../notification-vapid.js';

const ssmMock = mockClient(SSMClient);
const PARAMETER = '/aidlc/test/notifications/web-push/vapid-private-key';

beforeEach(() => {
  ssmMock.reset();
});

describe('generateVapidKeyPair', () => {
  it('gives a P-256 key pair in the form browsers and push services exchange', () => {
    const { publicKey, privateKey } = generateVapidKeyPair();

    const point = Buffer.from(publicKey, 'base64url');
    expect(point).toHaveLength(65);
    expect(point[0]).toBe(4);
    expect(Buffer.from(privateKey, 'base64url')).toHaveLength(32);
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(privateKey).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('gives a pair whose halves belong together: a signature of the private key verifies with the public key', () => {
    const { publicKey, privateKey } = generateVapidKeyPair();
    const point = Buffer.from(publicKey, 'base64url');
    const jwk = (d) => ({
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
      ...(d ? { d } : {}),
    });

    const signature = createSign('SHA256')
      .update('message')
      .sign({ key: jwk(privateKey), format: 'jwk' });

    expect(
      createVerify('SHA256').update('message').verify({ key: jwk(), format: 'jwk' }, signature),
    ).toBe(true);
    expect(vapidPublicKeyOf(privateKey)).toBe(publicKey);
  });

  it('gives another pair every time', () => {
    expect(generateVapidKeyPair().privateKey).not.toBe(generateVapidKeyPair().privateKey);
  });
});

describe('vapidPublicKeyOf', () => {
  it('gives the public key of a private key that has leading zero bytes', () => {
    const number = Buffer.concat([Buffer.alloc(2), Buffer.alloc(30, 7)]);
    const curve = createECDH('prime256v1');
    curve.setPrivateKey(number);

    expect(vapidPublicKeyOf(number.toString('base64url'))).toBe(
      curve.getPublicKey().toString('base64url'),
    );
  });

  it.each([undefined, null, '', 'placeholder', 'A'.repeat(42), `${'A'.repeat(42)}=`, 42])(
    'gives nothing for %j, which is no private key',
    (value) => {
      expect(vapidPublicKeyOf(value)).toBeUndefined();
    },
  );
});

describe('validVapidContact', () => {
  it.each([
    'mailto:platform@example.com',
    'https://example.com/contact',
    '  mailto:platform@example.com  ',
  ])('accepts %j', (contact) => {
    expect(validVapidContact(contact)).toBe(contact.trim());
  });

  it.each([
    [undefined, 'required'],
    ['', 'required'],
    [42, 'invalid_type'],
    ['platform@example.com', 'invalid'],
    ['mailto:platform', 'invalid'],
    ['mailto: platform@example.com', 'invalid'],
    ['http://example.com', 'invalid'],
    ['https://localhost/contact', 'invalid'],
    ['javascript:alert(1)', 'invalid'],
    [`mailto:${'a'.repeat(320)}@example.com`, 'too_long'],
  ])('rejects %j as %s', (contact, reason) => {
    expect(() => validVapidContact(contact)).toThrow(
      expect.objectContaining({
        code: NOTIFICATION_SETTINGS_VALIDATION_ERROR,
        field: 'contact',
        reason,
      }),
    );
  });
});

describe('the store of the private key', () => {
  const setup = () => {
    let now = 1_800_000_000_000;
    const store = createVapidPrivateKeyStore({
      ssm: new SSMClient({}),
      parameterName: PARAMETER,
      clock: () => now,
    });
    return {
      store,
      advance: (ms) => {
        now += ms;
      },
    };
  };

  it('stores the private key as a SecureString in place of the one before it', async () => {
    ssmMock.on(PutParameterCommand).resolves({});
    const { privateKey } = generateVapidKeyPair();

    await setup().store.put(privateKey);

    expect(ssmMock.commandCalls(PutParameterCommand).map((call) => call.args[0].input)).toEqual([
      { Name: PARAMETER, Value: privateKey, Type: 'SecureString', Overwrite: true },
    ]);
  });

  it('stores nothing that is no private key', async () => {
    await expect(setup().store.put('placeholder')).rejects.toMatchObject({
      code: NOTIFICATION_SETTINGS_VALIDATION_ERROR,
      field: 'privateKey',
    });
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
  });

  it('reads the private key decrypted, and reads it again only when it is old or a fresh one is asked for', async () => {
    const first = generateVapidKeyPair().privateKey;
    const second = generateVapidKeyPair().privateKey;
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: first } })
      .resolves({ Parameter: { Value: second } });
    const { store, advance } = setup();

    expect(await store.get()).toBe(first);
    expect(await store.get()).toBe(first);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
    expect(ssmMock.commandCalls(GetParameterCommand)[0].args[0].input).toEqual({
      Name: PARAMETER,
      WithDecryption: true,
    });

    expect(await store.get({ fresh: true })).toBe(second);
    advance(VAPID_PRIVATE_KEY_CACHE_MS);
    expect(await store.get()).toBe(second);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(3);
  });

  it.each([
    ['the placeholder of the deployment', () => ({ Parameter: { Value: 'placeholder' } })],
    ['no value', () => ({})],
  ])('gives no private key for %s', async (_, answer) => {
    ssmMock.on(GetParameterCommand).resolves(answer());

    expect(await setup().store.get()).toBeUndefined();
  });

  it('gives no private key while the parameter does not exist', async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error('missing'), { name: 'ParameterNotFound' }));

    expect(await setup().store.get()).toBeUndefined();
  });

  it('reports a failure of Systems Manager without the private key in the message', async () => {
    const { privateKey } = generateVapidKeyPair();
    ssmMock.on(PutParameterCommand).rejects(new Error(`refused ${privateKey}`));
    ssmMock.on(GetParameterCommand).rejects(new Error('refused'));
    const { store } = setup();

    const failure = await store.put(privateKey).catch((error) => error);
    expect(failure).toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'putVapidPrivateKey',
    });
    expect(failure.message).not.toContain(privateKey);
    await expect(store.get()).rejects.toMatchObject({
      code: NOTIFICATION_SETTINGS_STORAGE_FAILURE,
      operation: 'getVapidPrivateKey',
    });
  });
});
