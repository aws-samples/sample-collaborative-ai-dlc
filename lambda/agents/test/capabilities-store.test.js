import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  CAPABILITIES_FAILED_MAX_AGE_MS,
  CAPABILITIES_MAX_AGE_MS,
  CAPABILITIES_REFRESH_WINDOW_MS,
  CAPABILITIES_RETENTION_SECONDS,
  capabilitiesKey,
  createCapabilitiesStore,
} from '../capabilities-store.js';
import {
  cleanup,
  createAuthTable,
  ddb,
  requireDynamoDbLocal,
} from '../../shared/test/helpers/auth-table.js';

const RUNTIME = {
  agentRuntimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/core',
  revision: 'core:19',
};
const SANDBOX = { enabled: false, version: null, settings: { network: { allowedDomains: [] } } };
const platformKey = (provider) => ({ provider, source: 'platform' });
const kiroConnection = (connectionRevision, policyRevision = 1) => ({
  version: 2,
  provider: 'kiro',
  source: 'platform',
  connectionId: 'kiro-platform',
  connectionRevision,
  policyRevision,
  mode: 'kiro',
  backend: 'kiro',
  mechanism: 'api-key',
  configuration: {},
});
const inputs = (overrides = {}) => ({
  runtime: RUNTIME,
  credentialBindings: { bedrock: platformKey('bedrock'), kiro: platformKey('kiro') },
  revisions: { bedrock: '3:1700000000000', kiro: '1:1700000000000' },
  sandbox: SANDBOX,
  region: 'us-east-1',
  projectId: 'p-1',
  ...overrides,
});
const keyOf = (overrides) => capabilitiesKey(inputs(overrides)).key;

describe('the key of a stored capability discovery', () => {
  it('is the same for the same inputs, whoever asks', () => {
    expect(keyOf()).toMatch(/^[0-9a-f]{64}$/);
    expect(keyOf()).toBe(keyOf());
    // Platform keys are not tied to the space that reads them.
    expect(keyOf({ projectId: 'p-2' })).toBe(keyOf());
    expect(keyOf({ projectId: null })).toBe(keyOf());
  });

  it.each([
    ['the runtime serves a new version', { runtime: { ...RUNTIME, revision: 'core:20' } }],
    [
      'the project runs on another runtime',
      { runtime: { ...RUNTIME, agentRuntimeArn: `${RUNTIME.agentRuntimeArn}-managed` } },
    ],
    [
      'the runtime is reached through another endpoint',
      { runtime: { ...RUNTIME, qualifier: 'r-2' } },
    ],
    [
      'a key was saved again',
      { revisions: { bedrock: '4:1700000500000', kiro: '1:1700000000000' } },
    ],
    [
      'a key was deleted and created again',
      { revisions: { bedrock: '3:1700000000000', kiro: '1:1700000900000' } },
    ],
    [
      'a provider lost its credential',
      { credentialBindings: { bedrock: platformKey('bedrock'), kiro: null } },
    ],
    [
      'a personal key takes over',
      {
        credentialBindings: {
          bedrock: platformKey('bedrock'),
          kiro: { provider: 'kiro', source: 'user', userId: 'u-1' },
        },
      },
    ],
    ['the sandbox policy changed', { sandbox: { ...SANDBOX, enabled: true, version: 2 } }],
    ['the inference region changed', { region: 'eu-central-1' }],
  ])('changes when %s', (_label, overrides) => {
    expect(keyOf(overrides)).toMatch(/^[0-9a-f]{64}$/);
    expect(keyOf(overrides)).not.toBe(keyOf());
  });

  it('keeps the space keys of two spaces apart', () => {
    const spaceKeys = {
      credentialBindings: {
        bedrock: { provider: 'bedrock', source: 'space' },
        kiro: platformKey('kiro'),
      },
    };
    expect(keyOf({ ...spaceKeys, projectId: 'p-1' })).not.toBe(
      keyOf({ ...spaceKeys, projectId: 'p-2' }),
    );
  });

  // A personal key's revision is a version and a write time, which two users'
  // keys can share; the binding names the user.
  it('keeps the personal keys of two users apart', () => {
    const personalKey = (userId) => ({
      credentialBindings: {
        bedrock: { provider: 'bedrock', source: 'user', userId },
        kiro: platformKey('kiro'),
      },
    });
    expect(keyOf(personalKey('u-1'))).toBe(keyOf(personalKey('u-1')));
    expect(keyOf(personalKey('u-2'))).not.toBe(keyOf(personalKey('u-1')));
  });

  it('follows the revisions a connection binding carries itself', () => {
    const withConnection = (connectionRevision, policyRevision) =>
      keyOf({
        credentialBindings: {
          bedrock: platformKey('bedrock'),
          kiro: kiroConnection(connectionRevision, policyRevision),
        },
        // A connection binding has no stored-key revision.
        revisions: { bedrock: '3:1700000000000' },
      });
    expect(withConnection(1)).toBe(withConnection(1));
    expect(withConnection(2)).not.toBe(withConnection(1));
    expect(withConnection(1, 2)).not.toBe(withConnection(1, 1));
  });

  it.each([
    ['no runtime is configured', { runtime: { agentRuntimeArn: '' } }, 'no-runtime'],
    [
      'the deployment does not say what the runtime serves',
      { runtime: { ...RUNTIME, revision: null } },
      'runtime-revision-unknown',
    ],
    [
      'the broker reports no revision for a key',
      { revisions: { bedrock: '3:1700000000000' } },
      'credential-revision-unknown',
    ],
    ['the sandbox policy cannot be read', { sandbox: null }, 'sandbox-policy-unknown'],
  ])('has no key when %s', (_label, overrides, reason) => {
    expect(capabilitiesKey(inputs(overrides))).toEqual({ reason });
  });
});

describe('the capabilities store', () => {
  const KEY = 'a'.repeat(64);
  const DISCOVERY = {
    runtimeCaps: { ok: true, clis: [{ cli: 'claude', available: true }] },
    keyClaude: { ok: true, models: [{ id: 'us.anthropic.claude-sonnet-4-6' }] },
  };
  let tableName;
  let clock;
  let store;

  beforeAll(requireDynamoDbLocal);
  afterAll(cleanup);
  beforeEach(async () => {
    tableName = await createAuthTable('capabilities');
    clock = 1_800_000_000_000;
    store = createCapabilitiesStore({ ddb, tableName: () => tableName, now: () => clock });
  });

  it('has nothing for a key that was never stored', async () => {
    expect(await store.read(KEY)).toBeNull();
  });

  it('returns a stored discovery unchanged and expires it when nobody reads it', async () => {
    await store.save(KEY, DISCOVERY, { complete: true });

    const record = await store.read(KEY);
    expect(record).toMatchObject({ discovery: DISCOVERY, storedAt: clock, refreshing: false });
    const { Item } = await ddb.send(
      new GetCommand({ TableName: tableName, Key: { pk: `CAPABILITIES#${KEY}`, sk: 'DISCOVERY' } }),
    );
    expect(Item.agentAuthTtl).toBe(Math.floor(clock / 1000) + CAPABILITIES_RETENTION_SECONDS);
  });

  it('is due for another read after an hour, and after five minutes with a failed lookup', async () => {
    await store.save(KEY, DISCOVERY, { complete: true });
    const complete = await store.read(KEY);
    clock += CAPABILITIES_MAX_AGE_MS - 1;
    expect(store.due(complete)).toBe(false);
    clock += 1;
    expect(store.due(complete)).toBe(true);

    await store.save(KEY, DISCOVERY, { complete: false });
    const incomplete = await store.read(KEY);
    clock += CAPABILITIES_FAILED_MAX_AGE_MS - 1;
    expect(store.due(incomplete)).toBe(false);
    clock += 1;
    expect(store.due(incomplete)).toBe(true);
  });

  it('gives the read that is due to one reader only', async () => {
    await store.save(KEY, DISCOVERY, { complete: true });
    clock += CAPABILITIES_MAX_AGE_MS;
    // Two requests read the same due record before either claims it.
    const [first, second] = await Promise.all([store.read(KEY), store.read(KEY)]);

    const claims = await Promise.all([
      store.claimRefresh(KEY, first),
      store.claimRefresh(KEY, second),
    ]);

    expect(claims.toSorted()).toEqual([false, true]);
    // Still the stored discovery, now reported as being read again.
    expect(await store.read(KEY)).toMatchObject({ discovery: DISCOVERY, refreshing: true });
  });

  it('does not start a read that never finishes again with every request', async () => {
    await store.save(KEY, DISCOVERY, { complete: true });
    clock += CAPABILITIES_MAX_AGE_MS;
    expect(await store.claimRefresh(KEY, await store.read(KEY))).toBe(true);

    // The read is no longer reported as running, and is not due either.
    clock += CAPABILITIES_REFRESH_WINDOW_MS;
    const abandoned = await store.read(KEY);
    expect(abandoned.refreshing).toBe(false);
    expect(store.due(abandoned)).toBe(false);

    clock += CAPABILITIES_FAILED_MAX_AGE_MS - CAPABILITIES_REFRESH_WINDOW_MS;
    expect(store.due(await store.read(KEY))).toBe(true);
  });

  it('replaces the discovery when the background read stores its result', async () => {
    await store.save(KEY, DISCOVERY, { complete: true });
    clock += CAPABILITIES_MAX_AGE_MS;
    await store.claimRefresh(KEY, await store.read(KEY));
    clock += 2_000;
    const newer = { ...DISCOVERY, runtimeCaps: { ok: true, clis: [] } };

    await store.save(KEY, newer, { complete: true });

    const record = await store.read(KEY);
    expect(record).toMatchObject({ discovery: newer, storedAt: clock, refreshing: false });
    expect(store.due(record)).toBe(false);
  });

  it('stops reporting a read that could not be started', async () => {
    await store.save(KEY, DISCOVERY, { complete: true });
    clock += CAPABILITIES_MAX_AGE_MS;
    await store.claimRefresh(KEY, await store.read(KEY));

    await store.releaseRefresh(KEY);

    expect(await store.read(KEY)).toMatchObject({ discovery: DISCOVERY, refreshing: false });
  });
});
