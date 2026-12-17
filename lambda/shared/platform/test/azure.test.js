import { beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { createEntraIdentity } from '../azure/identity.js';
import { createAzureSecretStore } from '../azure/secrets.js';
import { createAzureRealtimePublisher } from '../azure/realtime.js';
import { createAzuriteBlobStore } from '../azure/blob.js';
import { BlobServiceClient } from '@azure/storage-blob';
import { buildGateOptions, livePayloadFor } from '../../workflow-decisions.js';

let privateKey;
let identity;
let identities;
const tenantId = '11111111-2222-3333-4444-555555555555';
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const audience = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  const publicKey = await exportJWK(keys.publicKey);
  identities = { resolve: vi.fn(async () => 'application-user') };
  identity = createEntraIdentity({
    tenantId,
    audience,
    requiredScope: 'access_as_user',
    adminRole: 'Platform.Admin',
    identities,
    keySet: createLocalJWKSet({ keys: [{ ...publicKey, kid: 'test-key', alg: 'RS256' }] }),
  });
});
const token = (extra = {}, expiry = '5m') =>
  new SignJWT({ tid: tenantId, ver: '2.0', scp: 'access_as_user', ...extra })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(extra.iss ?? issuer)
    .setAudience(extra.aud ?? audience)
    .setSubject('subject')
    .setIssuedAt()
    .setExpirationTime(expiry)
    .sign(privateKey);

describe('Entra access-token boundary', () => {
  it('maps validated issuer/subject and only explicitly assigned admin roles', async () => {
    const user = await identity.validateAccessToken(
      await token({ roles: ['Platform.Admin'], email: 'untrusted-display@example.invalid' }),
    );
    expect(user).toMatchObject({
      userId: 'application-user',
      issuer,
      subject: 'subject',
      groups: ['platform-admin'],
    });
    expect(user).not.toHaveProperty('email');
    expect(identities.resolve).toHaveBeenLastCalledWith({
      issuer,
      subject: 'subject',
      issuedAt: expect.any(Number),
      profile: { displayName: '', email: 'untrusted-display@example.invalid' },
    });
    expect((await identity.validateAccessToken(await token({ roles: ['member'] }))).groups).toEqual(
      [],
    );
  });
  it.each([
    { tid: 'other-tenant' },
    { aud: '00000003-0000-0000-c000-000000000000' },
    { iss: 'https://untrusted.invalid' },
    { scp: undefined },
    { scp: 'User.Read' },
    { ver: '1.0' },
  ])('refuses wrong tenant, audience, issuer, ID/Graph tokens or version: %j', async (claims) => {
    await expect(identity.validateAccessToken(await token(claims))).rejects.toMatchObject({
      statusCode: 401,
    });
  });
  it('rejects an expired token and a forged signature before identity lookup', async () => {
    await expect(identity.validateAccessToken(await token({}, '1s'))).resolves.toHaveProperty(
      'userId',
    );
    await expect(identity.validateAccessToken(await token({}, 0))).rejects.toMatchObject({
      statusCode: 401,
    });
    const signed = await token();
    const [header, payload, signature] = signed.split('.');
    const bytes = Buffer.from(signature, 'base64url');
    bytes[0] ^= 1;
    await expect(
      identity.validateAccessToken(`${header}.${payload}.${bytes.toString('base64url')}`),
    ).rejects.toMatchObject({ statusCode: 401 });
  });
});

it('requires a pinned enabled secret version with no latest-version or credential fallback', async () => {
  const version = 'a'.repeat(32);
  const client = {
    getSecret: vi.fn(async () => ({
      value: 'test-fixture-only',
      properties: { version, enabled: true },
    })),
  };
  const store = createAzureSecretStore({ vaultUrl: 'https://example.vault.azure.net', client });
  await expect(store.get({ name: 'agent-token' })).rejects.toThrow(/explicit versioned/);
  expect(client.getSecret).not.toHaveBeenCalled();
  expect(await store.get({ name: 'agent-token', version })).toBe('test-fixture-only');
  client.getSecret.mockResolvedValueOnce({
    value: 'test-fixture-only',
    properties: { version, enabled: false },
  });
  await expect(store.get({ name: 'agent-token', version })).rejects.toMatchObject({
    statusCode: 403,
  });
});

it('issues receive-only realtime tokens after current intent authorization', async () => {
  const client = {
    getClientAccessToken: vi.fn(async () => ({ url: 'wss://example.invalid/scoped' })),
    group: vi.fn(() => ({ sendToAll: vi.fn() })),
    closeUserConnections: vi.fn(),
  };
  const audience = vi.fn(async () => []);
  const realtime = createAzureRealtimePublisher({ hub: 'aidlc', client, audience });
  const request = {
    identity: { userId: 'user' },
    scope: { projectId: 'space', intentId: 'intent' },
  };
  await expect(realtime.connect(request)).rejects.toMatchObject({ statusCode: 403 });
  expect(client.getClientAccessToken).not.toHaveBeenCalled();
  audience.mockResolvedValue([{ userId: 'user', generation: 'first-admission' }]);
  await realtime.connect(request);
  expect(client.getClientAccessToken).toHaveBeenCalledWith({
    userId: 'user',
    groups: [
      expect.stringMatching(/^intent-member-[a-f0-9]{64}$/),
      expect.stringMatching(/^membership-[a-f0-9]{64}$/),
    ],
    roles: [],
    expirationTimeInMinutes: 10,
  });
});

it('refuses ambiguous local connection fields and a differing SDK-resolved endpoint before any storage access', () => {
  const connectionString =
    'DefaultEndpointsProtocol=http;AccountName=localtest;AccountKey=bG9jYWw=;BlobEndpoint=http://127.0.0.1:10000/localtest';
  const factory = vi.spyOn(BlobServiceClient, 'fromConnectionString').mockReturnValue({
    url: 'https://remote.blob.core.windows.net',
  });
  try {
    expect(() =>
      createAzuriteBlobStore({
        connectionString: `${connectionString};blobendpoint=https://remote.blob.core.windows.net`,
        containerName: 'test',
      }),
    ).toThrow(/unambiguous/);
    expect(factory).not.toHaveBeenCalled();
    expect(() => createAzuriteBlobStore({ connectionString, containerName: 'test' })).toThrow(
      /SDK endpoint must match/,
    );
  } finally {
    factory.mockRestore();
  }
});

it('shares non-overridable gate and event decisions without loading a durable SDK', () => {
  const findings = [{ severity: 'blocking', overridable: false }];
  expect(buildGateOptions({ findings, autonomyGrantOffered: true })).toEqual(['request-changes']);
  expect(livePayloadFor('v2.execution.failed', 'Failure')).toEqual({
    action: 'agent.execution',
    status: 'FAILED',
    summary: 'Failure',
  });
});
