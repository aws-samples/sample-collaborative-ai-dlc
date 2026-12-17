import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { createAzureGrantKeys } from '../azure/grants.js';
import { createDatabase } from '../postgres/database.js';
import { createPostgresGrantRetirement } from '../postgres/grant-retirement.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../gateway-grant.js';
import { createPlatform } from '../index.js';

let pool, platform;
beforeAll(async () => {
  pool = createDatabase({
    provider: 'local',
    connectionString: process.env.PLATFORM_TEST_DATABASE,
  });
  platform = await createPlatform({
    provider: 'local',
    pool,
    binding: {
      provider: 'local',
      adapterVersion: 1,
      schemaVersion: 1,
      workflowHost: 'contract-test',
      workflowVersion: '1',
      runtimeProfile: 'none',
    },
  });
});
afterAll(async () => {
  await pool?.end();
});
it('uses the existing ES256 grant contract with a pinned Key Vault signing/public-key adapter', async () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicJwk = pair.publicKey.export({ format: 'jwk' });
  const version = 'a'.repeat(32);
  const keyId = `https://fixture.vault.azure.net/keys/gateway/${version}`;
  const getKey = vi.fn(async () => ({
    properties: { version, enabled: true },
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: Buffer.from(publicJwk.x, 'base64url'),
      y: Buffer.from(publicJwk.y, 'base64url'),
    },
  }));
  const keys = createAzureGrantKeys({
    keyId,
    keyClient: { getKey },
    cryptographyClient: {
      signData: async (algorithm, bytes) => {
        expect(algorithm).toBe('ES256');
        return {
          signature: sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }),
        };
      },
    },
  });
  const token = await issueGatewayGrant(
    { mode: 'execution', projectId: 'p', intentId: 'i', executionId: 'e' },
    keys,
  );
  expect(
    await verifyGatewayGrant(token, {
      publicKeyFor: keys.publicKeyFor,
      isRetired: async () => false,
    }),
  ).toMatchObject({ projectId: 'p', intentId: 'i', executionId: 'e' });
  expect(
    await keys.publicKeyFor('https://other.vault.azure.net/keys/gateway/' + version),
  ).toBeNull();
  expect(getKey).toHaveBeenCalledTimes(1);
  expect(() =>
    createAzureGrantKeys({ keyId: 'https://fixture.vault.azure.net/keys/gateway' }),
  ).toThrow(/version-pinned/);
});

it('preserves monotonic execution cutoffs and cannot let a stale run retire a newer run', async () => {
  let time = Date.now();
  const retirements = createPostgresGrantRetirement(pool, { now: () => time });
  const executionId = randomUUID();
  await platform.execution.createExecution({
    executionId,
    projectId: 'p',
    intentId: executionId,
    status: 'RUNNING',
    orchestratorRunId: 'run-a',
  });
  const grantId = randomUUID();
  const claims = { grantId, executionId, issuedAt: Math.floor(time / 1000) };
  expect(await retirements.isRetired(claims)).toBe(false);
  expect(await retirements.retireGrant({ grantId, executionId })).toEqual({
    retired: true,
    alreadyRetired: false,
  });
  expect(await retirements.retireGrant({ grantId, executionId })).toEqual({
    retired: true,
    alreadyRetired: true,
  });
  expect(await retirements.isRetired(claims)).toBe(true);
  const cutoff = await retirements.retireExecution({
    executionId,
    ifOrchestratorRunId: 'run-a',
    reason: 'rewind',
  });
  expect(await retirements.isRetired({ ...claims, grantId: 'another-grant' })).toBe(true);
  time += 3000;
  await platform.execution.updateExecution({
    executionId,
    ifOrchestratorRunId: 'run-a',
    orchestratorRunId: 'run-b',
  });
  expect(
    await retirements.retireExecution({ executionId, ifOrchestratorRunId: 'run-a' }),
  ).toMatchObject({ retired: false, superseded: true });
  expect(await retirements.getExecutionRetirement(executionId)).toBe(cutoff.retiredAt);
  expect(
    await retirements.isRetired({
      ...claims,
      grantId: 'fresh-grant',
      issuedAt: Math.floor(time / 1000),
    }),
  ).toBe(false);
  await pool.query('UPDATE gateway_retirements SET data=$2 WHERE key=$1', [
    `EXEC#${executionId}`,
    { executionId },
  ]);
  expect(
    await retirements.isRetired({
      ...claims,
      grantId: 'unretired-grant',
      issuedAt: Math.floor(time / 1000),
    }),
  ).toBe(true);
});
