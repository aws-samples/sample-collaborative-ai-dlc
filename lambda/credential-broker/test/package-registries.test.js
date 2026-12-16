import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { handler } from '../index.js';
import {
  RESOLVE_PACKAGE_REGISTRIES,
  resolvePackageRegistriesRequest,
} from '../package-registries.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../shared/gateway-grant.js';
import { createPackageRegistryStore } from '../../shared/package-registry-store.js';
import { registryReference } from '../../shared/package-registries.js';
import {
  createFakeRegistryTable,
  createFakeSecretStore,
  registryValue,
} from '../../shared/test/helpers/package-registry-fakes.js';

const now = () => Date.parse('2026-12-16T12:00:00Z');
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const scope = { mode: 'stage', projectId: 'p', intentId: 'i', executionId: 'e', stageId: 's' };
const token = (claims = {}) =>
  issueGatewayGrant(
    { ...scope, ...claims },
    { keyId: 'trusted', sign: async (message) => sign('sha256', message, keys.privateKey), now },
  );
const verifyGrant = (grant) =>
  verifyGatewayGrant(grant, {
    now,
    publicKeyFor: async (id) => (id === 'trusted' ? keys.publicKey : null),
  });

const ENGINE_DATA = { ENGINE_DATA_ENABLED: 'true', V2_PROCESS_TABLE: 'process' };
const LEGACY = { V2_PROCESS_TABLE: 'process' };
const NPM_TOKEN = 'npm-token-value';
const MAVEN_PASSWORD = 'maven-password-value';

// A registry catalogue with two definitions, and an execution that captured
// both at its start.
const harness = async ({ env = ENGINE_DATA, meta = {} } = {}) => {
  const table = createFakeRegistryTable();
  const secrets = createFakeSecretStore();
  let counter = 0;
  const registryStore = createPackageRegistryStore({
    ddb: table,
    ssm: secrets,
    tableName: 'registry',
    ssmBase: '/app/dev',
    ids: () => `reg-${(counter += 1)}`,
  });
  const npm = await registryStore.createRegistry({
    value: registryValue(),
    secret: NPM_TOKEN,
    actor: 'admin@example.com',
  });
  const maven = await registryStore.createRegistry({
    value: registryValue({
      name: 'Corp maven',
      family: 'maven',
      url: 'https://nexus.example.com/repository/maven-public',
      auth: { kind: 'basic', username: 'reader' },
    }),
    secret: MAVEN_PASSWORD,
    actor: 'admin@example.com',
  });
  const rows = {
    'EXEC#e/META': {
      executionId: 'e',
      projectId: 'p',
      intentId: 'i',
      status: 'RUNNING',
      packageRegistries: [maven, npm].map(registryReference),
      ...meta,
    },
  };
  const logger = { error: vi.fn() };
  const deps = {
    env,
    verifyGrant,
    logger,
    registryStore,
    ddbClient: {
      send: vi.fn(async ({ input }) => ({ Item: rows[`${input.Key.pk}/${input.Key.sk}`] })),
    },
    ssmClient: secrets,
  };
  return { deps, table, secrets, registryStore, npm, maven, rows, logger };
};

const ask = async (deps, fields = {}) =>
  resolvePackageRegistriesRequest(
    {
      action: RESOLVE_PACKAGE_REGISTRIES,
      executionId: 'e',
      projectId: 'p',
      gatewayGrant: await token(),
      ...fields,
    },
    deps,
  );
const askLegacy = (deps, fields = {}) =>
  resolvePackageRegistriesRequest(
    { action: RESOLVE_PACKAGE_REGISTRIES, executionId: 'e', projectId: 'p', ...fields },
    deps,
  );

describe('resolve-package-registries', () => {
  it('gives a stage every captured definition with the secret stored with its URL', async () => {
    const { deps } = await harness();

    const result = await ask(deps);

    expect(result).toEqual({
      ok: true,
      registries: [
        {
          registryId: 'reg-2',
          name: 'Corp maven',
          family: 'maven',
          url: 'https://nexus.example.com/repository/maven-public',
          mode: 'replace',
          scopes: [],
          auth: { kind: 'basic', username: 'reader' },
          secret: MAVEN_PASSWORD,
          caPem: null,
        },
        {
          registryId: 'reg-1',
          name: 'Corp npm',
          family: 'npm',
          url: 'https://nexus.example.com/repository/npm-group',
          mode: 'replace',
          scopes: [],
          auth: { kind: 'token', username: null },
          secret: NPM_TOKEN,
          caPem: null,
        },
      ],
    });
  });

  it('gives a native turn the registries under the grant of its execution', async () => {
    const { deps } = await harness();

    const result = await ask(deps, {
      gatewayGrant: await token({ mode: 'execution', stageId: null }),
    });

    expect(result.registries.map((registry) => registry.name)).toEqual(['Corp maven', 'Corp npm']);
  });

  it('reads a definition as it is stored when the stage starts', async () => {
    const { deps, registryStore, npm } = await harness();
    await registryStore.updateRegistry(npm, {
      value: registryValue({ url: 'https://artifactory.example.com/api/npm/npm-virtual' }),
      secret: 'rotated-token',
      actor: 'admin@example.com',
    });

    const result = await ask(deps);

    expect(result.registries.find((registry) => registry.family === 'npm')).toMatchObject({
      url: 'https://artifactory.example.com/api/npm/npm-virtual',
      secret: 'rotated-token',
    });
  });

  it('gives nothing and reads no definition for an execution without registries', async () => {
    // A row from before the feature has no list at all.
    const { deps, table } = await harness({ meta: { packageRegistries: undefined } });
    const readsBefore = table.sent.length;

    expect(await ask(deps)).toEqual({ ok: true, registries: [] });
    expect(table.sent).toHaveLength(readsBefore);
  });

  it('serves a runtime without engine data by execution and project', async () => {
    const { deps } = await harness({ env: LEGACY });

    const result = await askLegacy(deps);

    expect(result.ok).toBe(true);
    expect(result.registries).toHaveLength(2);
  });

  it.each([
    ['another project', { projectId: 'other' }, {}, 'EXECUTION_NOT_FOUND'],
    ['an unknown execution', { executionId: 'missing' }, {}, 'EXECUTION_NOT_FOUND'],
    ['an execution that has ended', {}, { status: 'SUCCEEDED' }, 'EXECUTION_NOT_ACTIVE'],
  ])('refuses a legacy request for %s and reads no secret', async (_what, fields, meta, code) => {
    const { deps, secrets, table } = await harness({ env: LEGACY, meta });
    const read = vi.spyOn(secrets, 'send');
    const readsBefore = table.sent.length;

    await expect(askLegacy(deps, fields)).rejects.toMatchObject({ code });
    expect(read).not.toHaveBeenCalled();
    expect(table.sent).toHaveLength(readsBefore);
  });

  it.each([
    ['no grant', { gatewayGrant: undefined }, 'GATEWAY_GRANT_INVALID'],
    ['a tampered grant', { gatewayGrant: 'tampered-token' }, 'GATEWAY_GRANT_INVALID'],
    ['a grant of another project', { projectId: 'other' }, 'GATEWAY_GRANT_SCOPE_MISMATCH'],
    ['a grant of another execution', { executionId: 'other' }, 'GATEWAY_GRANT_SCOPE_MISMATCH'],
  ])('refuses %s once grants are enforced', async (_what, fields, code) => {
    const { deps, secrets } = await harness({
      env: { ...ENGINE_DATA, RUNTIME_GRANTS_ENFORCED: 'true' },
    });
    const read = vi.spyOn(secrets, 'send');

    await expect(ask(deps, fields)).rejects.toMatchObject({ code });
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses a grant that starts no agent, and a grant whose intent the execution is not', async () => {
    const { deps, secrets } = await harness();
    const read = vi.spyOn(secrets, 'send');

    await expect(
      ask(deps, {
        gatewayGrant: await token({
          mode: 'conflict',
          stageId: null,
          unitSlug: 'unit-a',
          sectionIndex: 0,
        }),
      }),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    await expect(
      ask(deps, { gatewayGrant: await token({ intentId: 'other-intent' }) }),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['a list of its own', { registries: [{ registryId: 'reg-9', name: 'X', family: 'npm' }] }],
    ['another action', { action: 'resolve-mcp-secrets' }],
    ['no execution', { executionId: '' }],
  ])('refuses a request with %s before anything is read', async (_what, fields) => {
    const { deps } = await harness();

    await expect(ask(deps, fields)).rejects.toMatchObject({
      code: 'PACKAGE_REGISTRY_REQUEST_INVALID',
    });
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });

  it('names a captured definition that was deleted and gives no registry at all', async () => {
    const { deps, registryStore, npm } = await harness();
    await registryStore.deleteRegistry(npm);

    expect(await ask(deps)).toEqual({
      ok: false,
      code: 'PACKAGE_REGISTRY_NOT_FOUND',
      registries: ['Corp npm'],
    });
  });

  it('names a definition whose secret cannot be read, without anonymous access', async () => {
    const { deps, secrets } = await harness();
    secrets.failWith(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));

    const result = await ask(deps);

    expect(result).toEqual({
      ok: false,
      code: 'PACKAGE_REGISTRY_SECRET_UNREADABLE',
      registries: ['Corp maven'],
    });
    expect(JSON.stringify(result)).not.toContain(MAVEN_PASSWORD);
  });

  it('names both definitions that claim the same requests after an edit', async () => {
    const { deps, registryStore } = await harness();
    const second = await registryStore.createRegistry({
      value: registryValue({ name: 'Second npm', url: 'https://npm.example.com/' }),
      secret: 'second-token',
      actor: 'admin@example.com',
    });
    deps.ddbClient.send.mockImplementation(async () => ({
      Item: {
        executionId: 'e',
        projectId: 'p',
        intentId: 'i',
        status: 'RUNNING',
        packageRegistries: [
          { registryId: 'reg-1', name: 'Corp npm', family: 'npm' },
          registryReference(second),
        ],
      },
    }));

    const result = await ask(deps);

    expect(result).toEqual({
      ok: false,
      code: 'PACKAGE_REGISTRY_CONFLICT',
      registries: ['Corp npm', 'Second npm'],
    });
    expect(JSON.stringify(result)).not.toContain(NPM_TOKEN);
  });

  it('reports a store that cannot be read with the name of the definition and logs no detail', async () => {
    const { deps, logger } = await harness();
    deps.registryStore = {
      resolveRegistry: async () => {
        throw Object.assign(new Error(`request with ${NPM_TOKEN}`), {
          name: 'ProvisionedThroughputExceededException',
        });
      },
    };

    expect(await ask(deps)).toEqual({
      ok: false,
      code: 'PACKAGE_REGISTRY_READ_FAILED',
      registries: ['Corp maven'],
    });
    expect(logger.error).toHaveBeenCalledWith('package registry could not be read', {
      registryName: 'Corp maven',
      errorName: 'ProvisionedThroughputExceededException',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(NPM_TOKEN);
  });
});

describe('the broker handler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('answers a registry failure with the names and logs the code and the action only', async () => {
    vi.stubEnv('V2_PROCESS_TABLE', 'process');
    vi.stubEnv('ENVIRONMENT_REGISTRY_TABLE', 'registry');
    vi.stubEnv('ENGINE_DATA_ENABLED', '');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const ddb = mockClient(DynamoDBDocumentClient);
    try {
      ddb.on(GetCommand).resolves({});
      ddb.on(GetCommand, { TableName: 'process' }).resolves({
        Item: {
          executionId: 'e',
          projectId: 'p',
          intentId: 'i',
          status: 'RUNNING',
          packageRegistries: [{ registryId: 'reg-1', name: 'Corp npm', family: 'npm' }],
        },
      });

      expect(
        await handler({ action: RESOLVE_PACKAGE_REGISTRIES, executionId: 'e', projectId: 'p' }),
      ).toEqual({ ok: false, code: 'PACKAGE_REGISTRY_NOT_FOUND', registries: ['Corp npm'] });
      expect(
        await handler({ action: RESOLVE_PACKAGE_REGISTRIES, executionId: 'e', projectId: 'q' }),
      ).toEqual({ ok: false, code: 'EXECUTION_NOT_FOUND' });
      expect(await handler({ action: RESOLVE_PACKAGE_REGISTRIES, projectId: 'p' })).toEqual({
        ok: false,
        code: 'PACKAGE_REGISTRY_REQUEST_INVALID',
      });
      expect(log.mock.calls).toEqual([
        [
          'request denied',
          { code: 'PACKAGE_REGISTRY_NOT_FOUND', action: RESOLVE_PACKAGE_REGISTRIES },
        ],
        ['request denied', { code: 'EXECUTION_NOT_FOUND', action: RESOLVE_PACKAGE_REGISTRIES }],
        [
          'request denied',
          { code: 'PACKAGE_REGISTRY_REQUEST_INVALID', action: RESOLVE_PACKAGE_REGISTRIES },
        ],
      ]);
    } finally {
      ddb.restore();
    }
  });
});
