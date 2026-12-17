import { createPublicKey } from 'node:crypto';
import { CryptographyClient, KeyClient } from '@azure/keyvault-keys';
import { PlatformError } from '../contracts.js';

const keyReference = (id) => {
  const url = new URL(id);
  const match = /^\/keys\/([A-Za-z0-9-]{1,127})\/([a-f0-9]{32})$/.exec(url.pathname);
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.vault.azure.net') ||
    !match ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new PlatformError(
      'GRANT_KEY_CONFIGURATION_REQUIRED',
      'A version-pinned Azure Key Vault EC key is required',
    );
  return { origin: url.origin, name: match[1], version: match[2] };
};
const derSignature = (signature) => {
  const raw = Buffer.from(signature);
  if (raw.length !== 64)
    throw new PlatformError(
      'GRANT_SIGNATURE_INVALID',
      'Key Vault did not return an ES256 signature',
      502,
    );
  const integer = (bytes) => {
    while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
    if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
    return Buffer.concat([Buffer.from([2, bytes.length]), bytes]);
  };
  const sequence = Buffer.concat([integer(raw.subarray(0, 32)), integer(raw.subarray(32))]);
  return Buffer.concat([Buffer.from([0x30, sequence.length]), sequence]);
};

/** Adapts Key Vault's P1363 signature to the existing ES256 grant issuer seam. */
export function createAzureGrantKeys({
  keyId,
  allowedKeyIds = [keyId],
  credential,
  cryptographyClient,
  keyClient,
}) {
  const selected = keyReference(keyId);
  if (
    !Array.isArray(allowedKeyIds) ||
    !allowedKeyIds.length ||
    allowedKeyIds.some((id) => keyReference(id).origin !== selected.origin) ||
    !allowedKeyIds.includes(keyId) ||
    (!credential && (!cryptographyClient || !keyClient))
  )
    throw new PlatformError(
      'GRANT_KEY_CONFIGURATION_REQUIRED',
      'Configure an explicit signing identity and trusted key versions',
    );
  const signer =
    cryptographyClient ??
    new CryptographyClient(keyId, credential, { retryOptions: { maxRetries: 0 } });
  const keys = keyClient ?? new KeyClient(selected.origin, credential);
  const trusted = new Set(allowedKeyIds);
  const cache = new Map();
  return {
    keyId,
    sign: async (bytes) => derSignature((await signer.signData('ES256', bytes)).signature),
    async publicKeyFor(id) {
      if (!trusted.has(id)) return null;
      if (cache.has(id)) return cache.get(id);
      const ref = keyReference(id);
      const result = await keys.getKey(ref.name, { version: ref.version });
      if (
        result.properties?.version !== ref.version ||
        result.properties?.enabled === false ||
        result.key?.kty !== 'EC' ||
        result.key.crv !== 'P-256' ||
        result.key.x?.length !== 32 ||
        result.key.y?.length !== 32
      )
        throw new PlatformError(
          'GRANT_KEY_UNAVAILABLE',
          'The selected verification key is unavailable',
          503,
        );
      const key = createPublicKey({
        format: 'jwk',
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: Buffer.from(result.key.x).toString('base64url'),
          y: Buffer.from(result.key.y).toString('base64url'),
        },
      });
      cache.set(id, key);
      return key;
    },
  };
}
