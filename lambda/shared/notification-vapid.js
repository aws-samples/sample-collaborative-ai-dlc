// The key pair of the platform for browser push (VAPID, RFC 8292). A push
// service accepts a message for a browser only when it is signed with the
// private key that belongs to the public key the browser subscribed with.
//
// The key pair is generated here, in the platform: an ordinary key pair on the
// curve P-256, in the form browsers and push services exchange it. The public
// key is a setting of the browser push channel
// (lambda/shared/notification-settings.js) and is given to every browser. The
// private key is a secret: it is kept as a SecureString parameter of Systems
// Manager, which the Notification Settings service writes and never reads
// back, and which the delivery of notifications reads and never writes. It is
// in no response, no log line and no table.
import { createECDH } from 'node:crypto';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  notificationSettingsInvalid,
  notificationSettingsStorageFailure,
} from './notification-settings.js';

const CURVE = 'prime256v1';
const PRIVATE_KEY_BYTES = 32;
// 32 bytes as base64url without padding.
const PRIVATE_KEY_FORM = /^[A-Za-z0-9_-]{43}$/;

// How long the delivery of notifications works with the private key it read
// last. A caller that finds it does not fit asks for a fresh one.
export const VAPID_PRIVATE_KEY_CACHE_MS = 5 * 60_000;

export const VAPID_CONTACT_MAX_LENGTH = 320;

// A new key pair: `{ publicKey, privateKey }`, both as base64url. The public
// key is the uncompressed point (65 bytes), the private key the number (32
// bytes).
export const generateVapidKeyPair = () => {
  const curve = createECDH(CURVE);
  curve.generateKeys();
  const number = curve.getPrivateKey();
  // A number with leading zero bytes comes back shorter.
  const privateKey = Buffer.concat([Buffer.alloc(PRIVATE_KEY_BYTES - number.length), number]);
  return {
    publicKey: curve.getPublicKey().toString('base64url'),
    privateKey: privateKey.toString('base64url'),
  };
};

// The public key that belongs to a private key, or `undefined` for a value
// that is no private key.
export const vapidPublicKeyOf = (privateKey) => {
  if (typeof privateKey !== 'string' || !PRIVATE_KEY_FORM.test(privateKey)) return undefined;
  try {
    const curve = createECDH(CURVE);
    curve.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    return curve.getPublicKey().toString('base64url');
  } catch {
    return undefined;
  }
};

// The contact a push service can reach the operator of the platform at: a
// `mailto:` address or an `https:` address. It is sent to the push service
// with every message. Returns the contact, or throws a validation error of
// the notification settings.
export const validVapidContact = (contact) => {
  if (contact === undefined || contact === null || contact === '') {
    throw notificationSettingsInvalid('contact', 'required');
  }
  if (typeof contact !== 'string') throw notificationSettingsInvalid('contact', 'invalid_type');
  const trimmed = contact.trim();
  if (trimmed.length > VAPID_CONTACT_MAX_LENGTH) {
    throw notificationSettingsInvalid('contact', 'too_long');
  }
  if (/^mailto:[^\s@:]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return trimmed;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw notificationSettingsInvalid('contact', 'invalid');
  }
  // A push service refuses a message whose contact is an address of the
  // sender's own machine.
  if (url.protocol !== 'https:' || !url.hostname.includes('.') || /\s/.test(trimmed)) {
    throw notificationSettingsInvalid('contact', 'invalid');
  }
  return trimmed;
};

// The store of the private key. `ssm` is a Systems Manager client and
// `parameterName` the name of the parameter, which the deployment creates
// with a placeholder (terraform/modules/api/lambda/notification-settings.tf).
export const createVapidPrivateKeyStore = (options = {}) => {
  const {
    ssm,
    parameterName = process.env.NOTIFICATION_VAPID_PRIVATE_KEY_PARAMETER,
    clock = () => Date.now(),
  } = options;
  if (!ssm) throw notificationSettingsInvalid('ssm', 'required');
  if (!parameterName) throw notificationSettingsInvalid('parameterName', 'required');

  let cached;

  // Stores the private key in place of the one before it.
  const put = async (privateKey) => {
    if (!vapidPublicKeyOf(privateKey)) throw notificationSettingsInvalid('privateKey', 'invalid');
    try {
      await ssm.send(
        new PutParameterCommand({
          Name: parameterName,
          Value: privateKey,
          Type: 'SecureString',
          Overwrite: true,
        }),
      );
    } catch (error) {
      throw notificationSettingsStorageFailure('putVapidPrivateKey', error);
    }
    cached = undefined;
  };

  // Resolves to the private key, or to `undefined` while none was generated.
  // `fresh` reads it again; without it the key read last is taken while it is
  // younger than VAPID_PRIVATE_KEY_CACHE_MS.
  const get = async ({ fresh = false } = {}) => {
    const now = clock();
    if (fresh || !cached || now >= cached.until) {
      let value;
      try {
        const { Parameter } = await ssm.send(
          new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
        );
        value = Parameter?.Value;
      } catch (error) {
        if (error?.name !== 'ParameterNotFound') {
          throw notificationSettingsStorageFailure('getVapidPrivateKey', error);
        }
      }
      cached = {
        privateKey: vapidPublicKeyOf(value) ? value : undefined,
        until: now + VAPID_PRIVATE_KEY_CACHE_MS,
      };
    }
    return cached.privateKey;
  };

  return { put, get };
};
