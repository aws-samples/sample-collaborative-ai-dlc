import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { Logger } from '@aws-lambda-powertools/logger';
import { authorizeCredentialRequest, handler } from '../index.js';
import { createBrokerProviderRegistry } from '../agent-provider-registry.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../shared/gateway-grant.js';
import { canonicalRepo } from '../../shared/source-control-bindings.js';
import { resolveBindingCredential } from '../../shared/source-control-credentials.js';

vi.mock('../../shared/source-control-credentials.js', () => ({
  resolveBindingCredential: vi.fn(async () => ({ username: 'test', password: 'inert-test-value' })),
}));

const now = () => Date.parse('2026-10-19T12:00:00Z');
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const foreignKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const scope = { mode: 'execution', projectId: 'p', intentId: 'i', executionId: 'e' };
const request = {
  action: 'source-control',
  projectId: 'p',
  executionId: 'e',
  provider: 'github',
  repository: 'Acme/API',
  requiredAccess: 'identity',
};
const env = { ENGINE_DATA_ENABLED: 'true', V2_PROCESS_TABLE: 'process' };
const signer = {
  sign: async (message) => sign('sha256', message, keys.privateKey),
  keyId: 'trusted',
  now,
};
const verifyGrant = (token) =>
  verifyGatewayGrant(token, {
    now,
    publicKeyFor: async (id) => (id === 'trusted' ? keys.publicKey : null),
  });
const token = (overrides = {}, options = {}) =>
  issueGatewayGrant({ ...scope, ...overrides }, { ...signer, ...options });

const harness = (overrides = {}) => {
  const execution = {
    projectId: 'p',
    intentId: 'i',
    status: 'RUNNING',
    repos: ['acme/api'],
    gitProvider: 'github',
    ...overrides.execution,
  };
  const binding = {
    status: 'active',
    actorName: 'App',
    actorEmail: 'app@example.test',
    capabilities: { repositoryWrite: true },
    ...overrides.binding,
  };
  const ddbClient = {
    send: vi.fn(async ({ input }) => ({
      Item: String(input.Key.pk ?? '').startsWith('PRREVIEW#')
        ? overrides.review
        : input.Key.pk
          ? execution
          : binding,
    })),
  };
  const ssmClient = {
    send: vi.fn(() => {
      throw new Error('secret read tripwire');
    }),
  };
  return { ddbClient, ssmClient, env, verifyGrant };
};

beforeEach(() => {
  vi.stubEnv('SOURCE_CONTROL_BINDINGS_TABLE', 'bindings');
  vi.mocked(resolveBindingCredential).mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('broker source-control security matrix', () => {
  it.each(['identity', 'read', 'write'])(
    'requires a grant for %s access before any data read',
    async (requiredAccess) => {
      const deps = harness();
      await expect(
        authorizeCredentialRequest({ ...request, requiredAccess }, deps),
      ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_INVALID' });
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
      expect(deps.ssmClient.send).not.toHaveBeenCalled();
    },
  );

  it.each(['forged', 'expired', 'wrong-key', 'wrong-audience', 'wrong-issuer'])(
    'denies %s tokens',
    async (kind) => {
      let gatewayGrant;
      if (kind === 'forged')
        gatewayGrant = await token(
          {},
          { sign: async (message) => sign('sha256', message, foreignKeys.privateKey) },
        );
      if (kind === 'expired')
        gatewayGrant = await token({}, { now: () => now() - 300_000, ttlSeconds: 300 });
      if (kind === 'wrong-key') gatewayGrant = await token({}, { keyId: 'untrusted' });
      if (kind === 'wrong-audience' || kind === 'wrong-issuer') {
        const [header, encoded] = (await token()).split('.');
        const claims = JSON.parse(Buffer.from(encoded, 'base64url'));
        claims[kind === 'wrong-audience' ? 'aud' : 'iss'] = 'other';
        const input = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
        gatewayGrant = `${input}.${sign('sha256', Buffer.from(input), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
      }
      const deps = harness();
      await expect(
        authorizeCredentialRequest({ ...request, gatewayGrant }, deps),
      ).rejects.toMatchObject({
        code: kind === 'expired' ? 'GATEWAY_GRANT_EXPIRED' : 'GATEWAY_GRANT_INVALID',
      });
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
    },
  );

  it.each([{ projectId: 'foreign' }, { executionId: 'foreign' }, { mode: 'discussion' }])(
    'denies signed scope mismatch %j',
    async (overrides) => {
      const deps = harness();
      await expect(
        authorizeCredentialRequest({ ...request, gatewayGrant: await token(overrides) }, deps),
      ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
    },
  );

  it.each([{ projectId: 'foreign' }, { intentId: 'foreign' }])(
    'denies META mismatch %j',
    async (execution) => {
      const deps = harness({ execution });
      await expect(
        authorizeCredentialRequest({ ...request, gatewayGrant: await token() }, deps),
      ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
      expect(deps.ddbClient.send).toHaveBeenCalledTimes(1);
      expect(deps.ddbClient.send.mock.calls[0][0].input.ConsistentRead).toBe(true);
      expect(deps.ssmClient.send).not.toHaveBeenCalled();
    },
  );

  it('denies a stage grant of a run the execution replaced and serves the current run', async () => {
    const gatewayGrant = await token({
      mode: 'stage',
      stageId: 's',
      stageCallbackId: 'cb-1',
      orchestratorRunId: 'run-old',
    });
    await expect(
      authorizeCredentialRequest(
        { ...request, gatewayGrant },
        harness({ execution: { orchestratorRunId: 'run-old' } }),
      ),
    ).resolves.toBeDefined();
    const deps = harness({ execution: { orchestratorRunId: 'retired-1' } });
    await expect(
      authorizeCredentialRequest({ ...request, gatewayGrant }, deps),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_RETIRED' });
    expect(deps.ddbClient.send).toHaveBeenCalledTimes(1);
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it.each([
    [{ execution: { status: 'SUCCEEDED' } }, 'EXECUTION_NOT_ACTIVE'],
    [{ execution: { repos: ['acme/other'] } }, 'REPOSITORY_NOT_ON_EXECUTION'],
    [{ binding: { status: 'invalid' } }, 'SOURCE_CONTROL_NOT_READY'],
  ])('preserves existing denial checks %j', async (options, code) => {
    await expect(
      authorizeCredentialRequest({ ...request, gatewayGrant: await token() }, harness(options)),
    ).rejects.toMatchObject({ code });
  });

  it('preserves the write capability check after grant verification', async () => {
    const deps = harness({ binding: { capabilities: { repositoryWrite: false } } });
    await expect(
      authorizeCredentialRequest(
        { ...request, requiredAccess: 'write', gatewayGrant: await token() },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'WRITE_ACCESS_REQUIRED' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it.each(['execution', 'stage', 'conflict'])(
    'accepts engine mode %s and canonical attached repository identity',
    async (mode) => {
      await expect(
        authorizeCredentialRequest(
          {
            ...request,
            gatewayGrant: await token({
              mode,
              ...(mode === 'conflict' ? { unitSlug: 'u', sectionIndex: 0 } : {}),
            }),
          },
          harness(),
        ),
      ).resolves.toEqual({ committer: { name: 'App', email: 'app@example.test' } });
    },
  );

  it.each(['read', 'write'])(
    'forwards authorized %s access through the existing credential resolver',
    async (requiredAccess) => {
      const deps = harness();
      await expect(
        authorizeCredentialRequest(
          { ...request, requiredAccess, gatewayGrant: await token() },
          deps,
        ),
      ).resolves.toEqual({ username: 'test', password: 'inert-test-value' });
      expect(resolveBindingCredential).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          requiredAccess,
          executionId: 'e',
          ddb: deps.ddbClient,
          ssm: deps.ssmClient,
          binding: expect.objectContaining({ status: 'active' }),
        }),
      );
    },
  );

  it('denies missing META before checking a binding or resolving credentials', async () => {
    const deps = { ...harness(), ddbClient: { send: vi.fn(async () => ({})) } };
    await expect(
      authorizeCredentialRequest({ ...request, gatewayGrant: await token() }, deps),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ddbClient.send).toHaveBeenCalledTimes(1);
    expect(resolveBindingCredential).not.toHaveBeenCalled();
  });

  it('fails closed without a configured public key allowlist', async () => {
    await expect(
      authorizeCredentialRequest(
        { ...request, gatewayGrant: await token() },
        { ...harness(), verifyGrant: undefined },
      ),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_INVALID' });
  });

  it('keeps flag-off legacy requests without Gateway authority', async () => {
    const deps = {
      ...harness(),
      env: { ...env, ENGINE_DATA_ENABLED: 'false' },
      verifyGrant: vi.fn(),
    };
    await expect(authorizeCredentialRequest(request, deps)).resolves.toHaveProperty('committer');
    expect(deps.verifyGrant).not.toHaveBeenCalled();
  });
});

// The park-exit push window: the engine's commit+push at a parked stage exit
// arrives while META is already WAITING (the gate parks it before the CLI
// exits). Only the attempt that owns the pending parked gate may be served.
describe('broker parked-stage push window', () => {
  const parkedDeps = ({ execution = {}, gate, env: brokerEnv = env } = {}) => {
    const meta = {
      projectId: 'p',
      intentId: 'i',
      status: 'WAITING',
      pendingHumanTaskId: 'q-1',
      orchestratorRunId: 'run-1',
      repos: ['acme/api'],
      gitProvider: 'github',
      ...execution,
    };
    const binding = {
      status: 'active',
      actorName: 'App',
      actorEmail: 'app@example.test',
      capabilities: { repositoryWrite: true },
    };
    const ddbClient = {
      send: vi.fn(async ({ input }) => {
        if (!input.Key.pk) return { Item: binding };
        if (String(input.Key.sk ?? '').startsWith('HUMAN#')) return { Item: gate };
        return { Item: meta };
      }),
    };
    const ssmClient = {
      send: vi.fn(() => {
        throw new Error('secret read tripwire');
      }),
    };
    return { ddbClient, ssmClient, env: brokerEnv, verifyGrant };
  };
  const stageGrant = (overrides = {}) =>
    token({
      mode: 'stage',
      stageId: 's',
      stageCallbackId: 'cb-1',
      orchestratorRunId: 'run-1',
      ...overrides,
    });
  const parkedGate = { stageCallbackId: 'cb-1', status: 'pending' };

  it.each(['identity', 'write'])(
    'serves %s access while WAITING to the stage grant whose attempt owns the parked gate',
    async (requiredAccess) => {
      const deps = parkedDeps({ gate: parkedGate });
      await expect(
        authorizeCredentialRequest(
          { ...request, requiredAccess, gatewayGrant: await stageGrant() },
          deps,
        ),
      ).resolves.toBeDefined();
      // The gate is read consistently, keyed by META's own pending pointer.
      const gateRead = deps.ddbClient.send.mock.calls
        .map(([cmd]) => cmd.input)
        .find((input) => String(input.Key?.sk ?? '').startsWith('HUMAN#'));
      expect(gateRead).toMatchObject({ Key: { sk: 'HUMAN#q-1' }, ConsistentRead: true });
    },
  );

  // An answer can land after the park polling grace but before the CLI exits:
  // the gate is answered while META is still WAITING on it, and the stage-exit
  // commit and push still belong to the parked attempt.
  it.each(['answered', 'approved', 'rejected'])(
    'serves the owning stage grant when the parked gate was %s before the CLI exited',
    async (status) => {
      await expect(
        authorizeCredentialRequest(
          { ...request, requiredAccess: 'write', gatewayGrant: await stageGrant() },
          parkedDeps({ gate: { ...parkedGate, status } }),
        ),
      ).resolves.toBeDefined();
    },
  );

  it("denies another attempt's stage grant while parked", async () => {
    await expect(
      authorizeCredentialRequest(
        { ...request, gatewayGrant: await stageGrant({ stageCallbackId: 'cb-other' }) },
        parkedDeps({ gate: parkedGate }),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });

  it.each([
    ['the gate row is missing', { gate: undefined }],
    ['the parked gate carries no attempt (engine gate)', { gate: { status: 'pending' } }],
    ['the parked gate was superseded', { gate: { ...parkedGate, status: 'superseded' } }],
    [
      "another attempt's gate was answered",
      { gate: { ...parkedGate, stageCallbackId: 'cb-other', status: 'answered' } },
    ],
    [
      'META no longer points at a gate',
      { gate: parkedGate, execution: { pendingHumanTaskId: null } },
    ],
  ])('denies while WAITING when %s', async (_name, options) => {
    await expect(
      authorizeCredentialRequest(
        { ...request, gatewayGrant: await stageGrant() },
        parkedDeps(options),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });

  it('denies read access to the parked attempt', async () => {
    await expect(
      authorizeCredentialRequest(
        { ...request, requiredAccess: 'read', gatewayGrant: await stageGrant() },
        parkedDeps({ gate: parkedGate }),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });

  it('never lets a declared attempt stand in for the one a grant names', async () => {
    await expect(
      authorizeCredentialRequest(
        { ...request, stageCallbackId: 'cb-1', gatewayGrant: await token() },
        parkedDeps({ gate: parkedGate }),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });

  it('denies an execution-mode grant while WAITING', async () => {
    await expect(
      authorizeCredentialRequest(
        { ...request, gatewayGrant: await token() },
        parkedDeps({ gate: parkedGate }),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });

  it.each(['SUCCEEDED', 'FAILED', 'CANCELLED'])(
    'keeps denying a matching stage grant once the execution is %s',
    async (status) => {
      await expect(
        authorizeCredentialRequest(
          { ...request, gatewayGrant: await stageGrant() },
          parkedDeps({ gate: parkedGate, execution: { status } }),
        ),
      ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
    },
  );
});

// Grant-less requests (enable_engine_data off, or a pre-engine-data runtime in
// transition) declare their stage attempt. The window is the same one.
describe.each([
  ['without engine data', { V2_PROCESS_TABLE: 'process' }],
  ['in transition', env],
])('broker parked-stage push window for grant-less requests %s', (_mode, brokerEnv) => {
  const { action: _action, ...legacyRequest } = request;
  const parked = (gate, execution = {}) => {
    const meta = {
      projectId: 'p',
      intentId: 'i',
      status: 'WAITING',
      pendingHumanTaskId: 'q-1',
      repos: ['acme/api'],
      gitProvider: 'github',
      ...execution,
    };
    const binding = {
      status: 'active',
      actorName: 'App',
      actorEmail: 'app@example.test',
      capabilities: { repositoryWrite: true },
    };
    const ddbClient = {
      send: vi.fn(async ({ input }) => {
        if (!input.Key.pk) return { Item: binding };
        if (String(input.Key.sk ?? '').startsWith('HUMAN#')) return { Item: gate };
        return { Item: meta };
      }),
    };
    const ssmClient = {
      send: vi.fn(() => {
        throw new Error('secret read tripwire');
      }),
    };
    return { ddbClient, ssmClient, env: brokerEnv, verifyGrant: vi.fn() };
  };
  const parkedGate = { stageCallbackId: 'cb-1', status: 'pending' };
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });

  it.each(['identity', 'write'])(
    'serves %s access to the declared attempt that owns the pending parked gate',
    async (requiredAccess) => {
      const deps = parked(parkedGate);
      await expect(
        authorizeCredentialRequest(
          { ...legacyRequest, requiredAccess, stageCallbackId: 'cb-1' },
          deps,
        ),
      ).resolves.toBeDefined();
      expect(deps.verifyGrant).not.toHaveBeenCalled();
    },
  );

  it.each(['answered', 'approved', 'rejected'])(
    'serves the declared owning attempt when the parked gate was %s before the CLI exited',
    async (status) => {
      await expect(
        authorizeCredentialRequest(
          { ...legacyRequest, requiredAccess: 'write', stageCallbackId: 'cb-1' },
          parked({ ...parkedGate, status }),
        ),
      ).resolves.toBeDefined();
    },
  );

  it.each([
    ['no attempt is declared', {}, parkedGate],
    ['another attempt is declared', { stageCallbackId: 'cb-other' }, parkedGate],
    ['the declaration is not a string', { stageCallbackId: { $ne: null } }, parkedGate],
    ['read access is asked', { stageCallbackId: 'cb-1', requiredAccess: 'read' }, parkedGate],
    ['the gate has no attempt', { stageCallbackId: 'cb-1' }, { status: 'pending' }],
    [
      'the gate was superseded',
      { stageCallbackId: 'cb-1' },
      { ...parkedGate, status: 'superseded' },
    ],
    ['the gate row is missing', { stageCallbackId: 'cb-1' }, undefined],
  ])('denies while WAITING when %s', async (_name, fields, gate) => {
    await expect(
      authorizeCredentialRequest({ ...legacyRequest, ...fields }, parked(gate)),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });

  it.each([
    ['the execution is CANCELLED', { status: 'CANCELLED' }],
    ['META no longer points at a gate', { pendingHumanTaskId: null }],
  ])('denies the declared attempt when %s', async (_name, execution) => {
    await expect(
      authorizeCredentialRequest(
        { ...legacyRequest, stageCallbackId: 'cb-1' },
        parked(parkedGate, execution),
      ),
    ).rejects.toMatchObject({ code: 'EXECUTION_NOT_ACTIVE' });
  });
});

describe('broker source-control rollout modes', () => {
  const { action: _action, ...legacyRequest } = request;
  const enforced = { ...env, RUNTIME_GRANTS_ENFORCED: 'true' };

  it.each(['identity', 'read', 'write'])(
    'serves the legacy %s request shape in transition through the legacy checks',
    async (requiredAccess) => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      const deps = { ...harness(), verifyGrant: vi.fn() };
      await expect(
        authorizeCredentialRequest({ ...legacyRequest, requiredAccess }, deps),
      ).resolves.toBeDefined();
      expect(deps.verifyGrant).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith('legacy runtime request', {
        code: 'LEGACY_RUNTIME_REQUEST',
        action: 'source-control',
      });
    },
  );

  it.each([
    [{ execution: { status: 'SUCCEEDED' } }, 'EXECUTION_NOT_ACTIVE'],
    // A grant-less legacy request gets no parked-stage push window.
    [{ execution: { status: 'WAITING', pendingHumanTaskId: 'q-1' } }, 'EXECUTION_NOT_ACTIVE'],
    [{ execution: { projectId: 'foreign' } }, 'EXECUTION_NOT_FOUND'],
    [{ execution: { repos: ['acme/other'] } }, 'REPOSITORY_NOT_ON_EXECUTION'],
    [{ binding: { status: 'invalid' } }, 'SOURCE_CONTROL_NOT_READY'],
  ])('keeps legacy denial checks for transition legacy requests %j', async (options, code) => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    await expect(authorizeCredentialRequest(legacyRequest, harness(options))).rejects.toMatchObject(
      { code },
    );
  });

  it.each(['forged', 'expired', 'foreign'])(
    'denies a present %s grant in transition, never downgrading it',
    async (kind) => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      const gatewayGrant =
        kind === 'forged'
          ? await token(
              {},
              { sign: async (message) => sign('sha256', message, foreignKeys.privateKey) },
            )
          : kind === 'expired'
            ? await token({}, { now: () => now() - 300_000, ttlSeconds: 300 })
            : await token({ projectId: 'foreign' });
      for (const shape of [request, legacyRequest]) {
        const deps = harness();
        await expect(
          authorizeCredentialRequest({ ...shape, gatewayGrant }, deps),
        ).rejects.toMatchObject({
          code: {
            forged: 'GATEWAY_GRANT_INVALID',
            expired: 'GATEWAY_GRANT_EXPIRED',
            foreign: 'GATEWAY_GRANT_SCOPE_MISMATCH',
          }[kind],
        });
        expect(deps.ddbClient.send).not.toHaveBeenCalled();
      }
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['an explicit action without a grant', { action: 'source-control' }],
    ['an empty grant field', { gatewayGrant: undefined }],
    ['a nonce without a grant', { invocationNonce: '00000000-0000-4000-8000-000000000000' }],
    ['a command without a grant', { command: 'run-stage' }],
    ['a verification grant', { verificationGrant: 'token' }],
  ])('denies a transition request carrying %s', async (_, fields) => {
    const deps = harness();
    await expect(
      authorizeCredentialRequest({ ...legacyRequest, ...fields }, deps),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_INVALID' });
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });

  it('denies the legacy request shape once runtime grants are enforced', async () => {
    const deps = { ...harness(), env: enforced };
    await expect(authorizeCredentialRequest(legacyRequest, deps)).rejects.toMatchObject({
      code: 'GATEWAY_GRANT_INVALID',
    });
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });

  it('accepts a valid grant once runtime grants are enforced', async () => {
    await expect(
      authorizeCredentialRequest(
        { ...request, gatewayGrant: await token() },
        { ...harness(), env: enforced },
      ),
    ).resolves.toEqual({ committer: { name: 'App', email: 'app@example.test' } });
  });

  it('ignores the enforcement flag without engine data', async () => {
    const deps = {
      ...harness(),
      env: { ...enforced, ENGINE_DATA_ENABLED: 'false' },
      verifyGrant: vi.fn(),
    };
    await expect(authorizeCredentialRequest(legacyRequest, deps)).resolves.toHaveProperty(
      'committer',
    );
    expect(deps.verifyGrant).not.toHaveBeenCalled();
  });

  it('serves the legacy shape at the handler only in transition', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const ddb = mockClient(DynamoDBDocumentClient);
    ddb.on(GetCommand).callsFake(({ Key }) => ({
      Item: Key.pk
        ? {
            projectId: 'p',
            intentId: 'i',
            status: 'RUNNING',
            repos: ['acme/api'],
            gitProvider: 'github',
          }
        : { status: 'active', actorName: 'App', actorEmail: 'app@example.test', capabilities: {} },
    }));
    try {
      vi.stubEnv('ENGINE_DATA_ENABLED', 'true');
      vi.stubEnv('V2_PROCESS_TABLE', 'process');
      expect(await handler(legacyRequest)).toEqual({
        ok: true,
        committer: { name: 'App', email: 'app@example.test' },
      });
      vi.stubEnv('RUNTIME_GRANTS_ENFORCED', 'true');
      expect(await handler(legacyRequest)).toEqual({ ok: false, code: 'GATEWAY_GRANT_INVALID' });
    } finally {
      ddb.restore();
    }
  });
});

describe('broker source-control methodology credentials', () => {
  // What a native intent was started with: an AI-DLC fork and one plugin, both
  // reached through a provider, and neither a repository of the execution.
  const fork = { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3' };
  const plugin = { provider: 'gitlab', repository: 'acme/house-rules', ref: '' };
  const captured = { id: 'aidlc', settings: { ...fork, plugins: [plugin] } };
  const nativeRow = (overrides = {}) => ({
    engine: 'native',
    nativeMethodology: captured,
    ...overrides,
  });
  const active = (bindingKey) => ({
    bindingKey,
    status: 'active',
    capabilities: { repositoryWrite: false },
  });
  const apiBinding = active('github#acme/api');
  // The connections the space holds for its methodology, under their own key.
  const forkBinding = active('methodology#github#acme/aidlc-fork');
  const pluginBinding = active('methodology#gitlab#acme/house-rules');
  // The fork as a repository of the space as well: the binding the engine
  // delivers through, made on the Source Control tab and writable.
  const forkRepositoryBinding = {
    ...active('github#acme/aidlc-fork'),
    capabilities: { repositoryWrite: true },
  };

  // The harness with the space's bindings by key, in place of its one binding
  // for every key: a test sees which binding a credential came from, and that
  // a repository without a binding gets none.
  const space = (
    execution,
    bindings = [apiBinding, forkRepositoryBinding, forkBinding, pluginBinding],
  ) => {
    const deps = harness({ execution });
    const rows = deps.ddbClient.send.getMockImplementation();
    deps.ddbClient.send.mockImplementation(async (command) => {
      const { Key } = command.input;
      if (Key.pk) return rows(command);
      return { Item: bindings.find((binding) => binding.bindingKey === Key.bindingKey) };
    });
    return deps;
  };
  const bindingKeysRead = (deps) =>
    deps.ddbClient.send.mock.calls
      .map(([command]) => command.input.Key)
      .filter((key) => !key.pk)
      .map((key) => key.bindingKey);

  const methodologyRequest = {
    ...request,
    ...fork,
    purpose: 'methodology',
    requiredAccess: 'read',
  };
  const ask = async (fields, deps) =>
    authorizeCredentialRequest(
      { ...methodologyRequest, gatewayGrant: await token(), ...fields },
      deps,
    );
  // A refusal resolves no credential and reads no secret. `bindings` is what
  // it read of the space's bindings: nothing, unless the binding is the reason.
  const expectRefused = async (promise, deps, code, bindings = []) => {
    await expect(promise).rejects.toMatchObject({ code });
    expect(bindingKeysRead(deps)).toEqual(bindings);
    expect(resolveBindingCredential).not.toHaveBeenCalled();
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  };

  it.each([
    ['the AI-DLC repository', fork, forkBinding],
    ['a plugin', plugin, pluginBinding],
    [
      'the AI-DLC repository in another spelling',
      { ...fork, repository: 'Acme/AIDLC-Fork' },
      forkBinding,
    ],
  ])(
    'gives a read credential for %s of the captured setting, from its own binding',
    async (_name, { provider, repository }, binding) => {
      const deps = space(nativeRow());
      await expect(ask({ provider, repository }, deps)).resolves.toEqual({
        username: 'test',
        password: 'inert-test-value',
      });
      expect(bindingKeysRead(deps)).toEqual([binding.bindingKey]);
      expect(resolveBindingCredential).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          requiredAccess: 'read',
          executionId: 'e',
          ddb: deps.ddbClient,
          ssm: deps.ssmClient,
          binding,
        }),
      );
    },
  );

  // A deployment without engine data signs no grant, and its runtime sends
  // none: IAM is the boundary there, for this request as for every other. So
  // such a deployment fetches a private source too, and a save of the setting
  // makes its connection there as well (D134).
  it('gives the connection without a grant on a deployment without engine data', async () => {
    const deps = { ...space(nativeRow()), env: { ...env, ENGINE_DATA_ENABLED: 'false' } };
    await expect(authorizeCredentialRequest(methodologyRequest, deps)).resolves.toEqual({
      username: 'test',
      password: 'inert-test-value',
    });
    expect(bindingKeysRead(deps)).toEqual([forkBinding.bindingKey]);
    expect(resolveBindingCredential).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requiredAccess: 'read', binding: forkBinding }),
    );
    // What the request may reach is checked there as well.
    const other = { ...space(nativeRow()), env: { ...env, ENGINE_DATA_ENABLED: 'false' } };
    await expect(
      authorizeCredentialRequest(
        { ...methodologyRequest, provider: request.provider, repository: request.repository },
        other,
      ),
    ).rejects.toMatchObject({ code: 'REPOSITORY_NOT_IN_METHODOLOGY' });
  });

  it('does not widen a request without a purpose', async () => {
    const deps = space(nativeRow());
    const { purpose: _purpose, ...withoutPurpose } = methodologyRequest;
    await expectRefused(
      authorizeCredentialRequest({ ...withoutPurpose, gatewayGrant: await token() }, deps),
      deps,
      'REPOSITORY_NOT_ON_EXECUTION',
    );
  });

  it('refuses a platform execution, even one that holds a setting', async () => {
    const { engine: _engine, ...platformRow } = nativeRow();
    const deps = space(platformRow);
    await expectRefused(ask({}, deps), deps, 'REPOSITORY_NOT_IN_METHODOLOGY');
  });

  it('refuses a native execution without a captured setting', async () => {
    const { nativeMethodology: _setting, ...row } = nativeRow();
    const deps = space(row);
    await expectRefused(ask({}, deps), deps, 'REPOSITORY_NOT_IN_METHODOLOGY');
  });

  it.each([
    ['of a methodology that is not known', { ...captured, id: 'other' }],
    ['with an unsafe ref', { id: 'aidlc', settings: { ...fork, ref: '--upload-pack=id' } }],
    ['with one plugin that does not pass', { id: 'aidlc', settings: { ...fork, plugins: [{}] } }],
    ['in the flat form, without the methodology around it', { ...fork, plugins: [plugin] }],
    ['held as text', JSON.stringify(captured)],
  ])(
    'refuses a captured setting %s, although it names the repository',
    async (_name, nativeMethodology) => {
      const deps = space(nativeRow({ nativeMethodology }));
      await expectRefused(ask({}, deps), deps, 'REPOSITORY_NOT_IN_METHODOLOGY');
    },
  );

  it.each([
    ['a repository it does not name', 'github', 'acme/other'],
    ['the AI-DLC repository under another provider', 'gitlab', 'acme/aidlc-fork'],
    ['the plugin under another provider', 'github', 'acme/house-rules'],
    ['a repository that is only on the execution', 'github', 'acme/api'],
    ['a value that is not a repository id', 'github', 'aidlc-fork'],
    ['a provider that is not known', 'sourcehut', 'acme/aidlc-fork'],
  ])('refuses %s', async (_name, provider, repository) => {
    const deps = space(nativeRow());
    await expectRefused(ask({ provider, repository }, deps), deps, 'REPOSITORY_NOT_IN_METHODOLOGY');
  });

  // A public URL is fetched without a credential. Naming it as a repository of
  // a provider must not turn the space's connection to that provider into one.
  it.each([
    [
      'a source that is a public URL',
      { repository: 'https://github.com/acme/aidlc-fork', ref: '', plugins: [] },
      'acme/aidlc-fork',
    ],
    [
      'a source that is a public URL, asked for by that URL',
      { repository: 'https://github.com/acme/aidlc-fork', ref: '', plugins: [] },
      'https://github.com/acme/aidlc-fork',
    ],
    ['the default source, which is upstream AI-DLC', null, 'awslabs/aidlc-workflows'],
  ])('refuses %s, even with a binding for that repository', async (_name, settings, repository) => {
    const deps = space(nativeRow({ nativeMethodology: { id: 'aidlc', settings } }), [
      forkBinding,
      active('github#awslabs/aidlc-workflows'),
    ]);
    await expectRefused(ask({ repository }, deps), deps, 'REPOSITORY_NOT_IN_METHODOLOGY');
  });

  it.each([
    ['omitted', undefined],
    ['write', 'write'],
    ['identity', 'identity'],
  ])('refuses %s access before any data read', async (_name, requiredAccess) => {
    const deps = space(nativeRow());
    const { requiredAccess: _access, ...withoutAccess } = methodologyRequest;
    await expectRefused(
      authorizeCredentialRequest(
        {
          ...withoutAccess,
          ...(requiredAccess ? { requiredAccess } : {}),
          gatewayGrant: await token(),
        },
        deps,
      ),
      deps,
      'INVALID_REQUEST',
    );
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });

  it.each([
    ['other'],
    ['Methodology'],
    ['methodology '],
    [''],
    [null],
    [undefined],
    [0],
    [true],
    [['methodology']],
    [{ methodology: true }],
  ])('refuses the unknown purpose %j, also for a repository of the execution', async (purpose) => {
    for (const repository of [fork.repository, 'acme/api']) {
      const deps = space(nativeRow());
      await expectRefused(ask({ purpose, repository }, deps), deps, 'INVALID_REQUEST');
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
    }
  });

  it.each(['DRAFT', 'FAILED', 'CANCELLED', 'SUCCEEDED'])(
    'refuses an execution with status %s',
    async (status) => {
      const deps = space(nativeRow({ status }));
      await expectRefused(ask({}, deps), deps, 'EXECUTION_NOT_ACTIVE');
    },
  );

  it('refuses a repository the space holds no binding for, whatever else it holds', async () => {
    const deps = space(nativeRow(), [apiBinding, pluginBinding]);
    await expectRefused(ask({}, deps), deps, 'SOURCE_CONTROL_NOT_READY', [forkBinding.bindingKey]);
  });

  it('refuses a repository that is only attached to the space, and does not read its binding', async () => {
    // The binding of a repository of the space is made for delivery, possibly
    // with the identity of a member who never agreed to a methodology read.
    const deps = space(nativeRow(), [apiBinding, forkRepositoryBinding, pluginBinding]);
    await expectRefused(ask({}, deps), deps, 'SOURCE_CONTROL_NOT_READY', [forkBinding.bindingKey]);
  });

  it('gives a repository of the execution its own binding, not the connection of the methodology', async () => {
    // The fork is a repository of this execution too. Its request has no
    // purpose and is answered from the binding of the repository.
    const deps = space(nativeRow({ repos: ['acme/aidlc-fork'] }), [
      forkRepositoryBinding,
      forkBinding,
    ]);
    const { purpose: _purpose, ...withoutPurpose } = methodologyRequest;
    await authorizeCredentialRequest({ ...withoutPurpose, gatewayGrant: await token() }, deps);
    expect(bindingKeysRead(deps)).toEqual([forkRepositoryBinding.bindingKey]);
    expect(resolveBindingCredential).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ binding: forkRepositoryBinding }),
    );
  });

  it('refuses a binding that is not active', async () => {
    const deps = space(nativeRow(), [apiBinding, { ...forkBinding, status: 'invalid' }]);
    await expectRefused(ask({}, deps), deps, 'SOURCE_CONTROL_NOT_READY', [forkBinding.bindingKey]);
  });

  it('refuses the row of another project, with a grant and without one', async () => {
    const granted = space(nativeRow({ projectId: 'foreign' }));
    await expectRefused(ask({}, granted), granted, 'GATEWAY_GRANT_SCOPE_MISMATCH');
    const legacy = {
      ...space(nativeRow({ projectId: 'foreign' })),
      env: { ...env, ENGINE_DATA_ENABLED: 'false' },
    };
    await expectRefused(
      authorizeCredentialRequest(methodologyRequest, legacy),
      legacy,
      'EXECUTION_NOT_FOUND',
    );
  });

  it.each([
    ['no grant', async () => undefined, 'GATEWAY_GRANT_INVALID'],
    [
      'a grant for another execution',
      () => token({ executionId: 'foreign' }),
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    ],
    [
      'a grant for another project',
      () => token({ projectId: 'foreign' }),
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    ],
    ['a discussion grant', () => token({ mode: 'discussion' }), 'GATEWAY_GRANT_SCOPE_MISMATCH'],
    // Prepare installs the methodology under the grant of its execution. A
    // stage of that execution and the resolution of a conflict are served a
    // repository of the execution, and not this.
    [
      'a stage grant',
      () => token({ mode: 'stage', stageId: 's', stageCallbackId: 'cb-1' }),
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    ],
    [
      'a conflict grant',
      () => token({ mode: 'conflict', unitSlug: 'u', sectionIndex: 0 }),
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    ],
  ])(
    'requires the grant of this execution: %s is refused before any data read',
    async (_name, grant, code) => {
      const deps = space(nativeRow());
      await expectRefused(ask({ gatewayGrant: await grant() }, deps), deps, code);
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
    },
  );

  // The window that serves a parked stage its own push is for identity and
  // write access. A methodology is read, so no window opens for it: not for
  // the attempt that owns the gate either.
  it('refuses an execution that waits at a gate, also for the attempt that owns the gate', async () => {
    const parked = () => {
      const deps = space(
        nativeRow({ status: 'WAITING', pendingHumanTaskId: 'q-1', orchestratorRunId: 'run-1' }),
      );
      const rows = deps.ddbClient.send.getMockImplementation();
      deps.ddbClient.send.mockImplementation(async (command) =>
        String(command.input.Key.sk ?? '').startsWith('HUMAN#')
          ? { Item: { stageCallbackId: 'cb-1', status: 'pending' } }
          : rows(command),
      );
      return deps;
    };
    const waiting = parked();
    await expectRefused(ask({}, waiting), waiting, 'EXECUTION_NOT_ACTIVE');
    // The grant of the attempt that owns the gate, which the window serves its
    // push: it is a stage grant, and gets no methodology.
    const owned = parked();
    const owner = await token({
      mode: 'stage',
      stageId: 's',
      stageCallbackId: 'cb-1',
      orchestratorRunId: 'run-1',
    });
    await expectRefused(ask({ gatewayGrant: owner }, owned), owned, 'GATEWAY_GRANT_SCOPE_MISMATCH');
    // Without engine data no grant says who asks; the attempt names itself.
    const declared = { ...parked(), env: { ...env, ENGINE_DATA_ENABLED: 'false' } };
    await expectRefused(
      authorizeCredentialRequest({ ...methodologyRequest, stageCallbackId: 'cb-1' }, declared),
      declared,
      'EXECUTION_NOT_ACTIVE',
    );
  });

  it('requires a grant once runtime grants are enforced, and serves the grant of the execution', async () => {
    const enforced = { ...env, RUNTIME_GRANTS_ENFORCED: 'true' };
    const without = { ...space(nativeRow()), env: enforced };
    const { action: _action, ...withoutAction } = methodologyRequest;
    await expectRefused(
      authorizeCredentialRequest(withoutAction, without),
      without,
      'GATEWAY_GRANT_INVALID',
    );
    await expect(ask({}, { ...space(nativeRow()), env: enforced })).resolves.toEqual({
      username: 'test',
      password: 'inert-test-value',
    });
  });

  // A repository as each provider spells it, held against the setting in the
  // form its binding is kept under.
  it.each([
    [
      'gitlab',
      'gitlab:gitlab.example.com/Acme/Group/Method',
      'gitlab:gitlab.example.com/acme/group/method',
    ],
    ['bitbucket', 'Acme/Method', 'acme/method'],
    ['azure-devops', 'azure-devops:acme/Project/Method', 'azure-devops:acme/Project/Method'],
    [
      'codecommit',
      'arn:aws:codecommit:eu-west-1:111122223333:Method',
      'arn:aws:codecommit:eu-west-1:111122223333:Method',
    ],
  ])(
    'gives a credential for a %s repository the setting names as %s',
    async (provider, named, asked) => {
      const bindingKey = `methodology#${provider}#${canonicalRepo(provider, named)}`;
      const deps = space(
        nativeRow({
          nativeMethodology: {
            id: 'aidlc',
            settings: { provider, repository: named, ref: 'v1', plugins: [] },
          },
        }),
        [active(bindingKey)],
      );
      await expect(ask({ provider, repository: asked }, deps)).resolves.toEqual({
        username: 'test',
        password: 'inert-test-value',
      });
      expect(bindingKeysRead(deps)).toEqual([bindingKey]);
      // A setting that names another repository gives nothing for this one.
      vi.mocked(resolveBindingCredential).mockClear();
      const other = space(nativeRow(), [active(bindingKey)]);
      await expectRefused(
        ask({ provider, repository: asked }, other),
        other,
        'REPOSITORY_NOT_IN_METHODOLOGY',
      );
    },
  );

  // In transition a request without an action or a grant is served the legacy
  // way. No runtime from before engine data sends a purpose, so this one is not.
  it('requires a grant in transition also without an action', async () => {
    const { action: _action, ...withoutAction } = methodologyRequest;
    const deps = space(nativeRow());
    await expectRefused(
      authorizeCredentialRequest(withoutAction, deps),
      deps,
      'GATEWAY_GRANT_INVALID',
    );
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });

  it('refuses a grant for another intent once the row is read', async () => {
    const deps = space(nativeRow());
    await expectRefused(
      ask({ gatewayGrant: await token({ intentId: 'foreign' }) }, deps),
      deps,
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    );
    expect(deps.ddbClient.send).toHaveBeenCalledTimes(1);
  });

  it('answers at the handler with the credential, or with the code of the refusal', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const ddb = mockClient(DynamoDBDocumentClient);
    let execution = { ...nativeRow(), projectId: 'p', intentId: 'i', status: 'RUNNING' };
    ddb.on(GetCommand).callsFake(({ Key }) => ({ Item: Key.pk ? execution : forkBinding }));
    try {
      vi.stubEnv('ENGINE_DATA_ENABLED', 'false');
      vi.stubEnv('V2_PROCESS_TABLE', 'process');
      expect(await handler(methodologyRequest)).toEqual({
        ok: true,
        username: 'test',
        password: 'inert-test-value',
      });
      execution = { ...execution, engine: undefined };
      expect(await handler(methodologyRequest)).toEqual({
        ok: false,
        code: 'REPOSITORY_NOT_IN_METHODOLOGY',
      });
      expect(await handler({ ...methodologyRequest, purpose: 'other' })).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
    } finally {
      ddb.restore();
    }
  });
});

describe('broker dispatch security matrix', () => {
  it('preserves Gateway-denial codes and never logs supplied token or repository values', async () => {
    vi.stubEnv('ENGINE_DATA_ENABLED', 'true');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    expect(
      await handler({ ...request, gatewayGrant: 'secret-sentinel', repository: 'secret-sentinel' }),
    ).toEqual({ ok: false, code: 'GATEWAY_GRANT_INVALID' });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-sentinel');
  });
  it.each(['true', 'false'])(
    'denies unknown actions without reads or caller values in logs, enabled=%s',
    async (enabled) => {
      vi.stubEnv('ENGINE_DATA_ENABLED', enabled);
      const ddb = mockClient(DynamoDBDocumentClient);
      const ssm = mockClient(SSMClient);
      const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      try {
        const sentinel = 'caller-controlled-secret-value';
        for (const action of [sentinel, '', null, false, 0, {}, [], 'toString', 'constructor']) {
          expect(
            await handler({
              ...request,
              action,
              repository: sentinel,
              grant: sentinel,
              gatewayGrant: sentinel,
              ticket: sentinel,
            }),
          ).toEqual({ ok: false, code: 'INVALID_ACTION' });
        }
        expect(ddb.commandCalls(GetCommand)).toHaveLength(0);
        expect(ssm.commandCalls(GetParameterCommand)).toHaveLength(0);
        expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
      } finally {
        ddb.restore();
        ssm.restore();
      }
    },
  );

  it.each(['heartbeat-invocation', 'finish-invocation', 'resolve-mcp-secrets'])(
    'reserves %s against provider renewal collisions',
    (action) => {
      expect(() =>
        createBrokerProviderRegistry([
          {
            id: 'test',
            adapters: { 'test:api-key': () => {} },
            renewal: { action, audience: 'test-renewal', ttlSeconds: 300 },
          },
        ]),
      ).toThrow('reserved action');
    },
  );
});

describe('PR review Git credentials', () => {
  const review = {
    projectId: 'p',
    executionId: 'e',
    intentId: 'i',
    reviewId: 'r',
    revision: 2,
    state: 'RUNNING',
    deadlineAt: '2099-01-01T00:00:00.000Z',
    pullRequest: { provider: 'github', repository: 'acme/api' },
  };
  const reviewGrant = () =>
    token({
      mode: 'pr-review',
      reviewRepository: 'github:acme/api',
      reviewNumber: '1',
      reviewHeadSha: 'a'.repeat(40),
      reviewId: 'r',
      reviewRevision: 2,
    });
  it.each(['SUCCEEDED', 'WAITING'])(
    'allows only checkout reads for a %s intent',
    async (status) => {
      const gatewayGrant = await reviewGrant();
      const deps = harness({ execution: { status }, review });
      await expect(
        authorizeCredentialRequest({ ...request, requiredAccess: 'read', gatewayGrant }, deps),
      ).resolves.toHaveProperty('username');
      for (const requiredAccess of ['write', 'identity']) {
        await expect(
          authorizeCredentialRequest({ ...request, requiredAccess, gatewayGrant }, deps),
        ).rejects.toHaveProperty('code', 'GATEWAY_GRANT_SCOPE_MISMATCH');
      }
    },
  );
  it.each([
    { state: 'COMPLETED' },
    { revision: 3 },
    { deadlineAt: '2000-01-01T00:00:00Z' },
    { intentId: 'other' },
  ])('rejects an inactive or replaced review: %j', async (change) => {
    await expect(
      authorizeCredentialRequest(
        { ...request, requiredAccess: 'read', gatewayGrant: await reviewGrant() },
        harness({ execution: { status: 'SUCCEEDED' }, review: { ...review, ...change } }),
      ),
    ).rejects.toThrow();
    expect(resolveBindingCredential).not.toHaveBeenCalled();
  });
  it('does not authorize a different attached repository', async () => {
    await expect(
      authorizeCredentialRequest(
        {
          ...request,
          repository: 'acme/other',
          requiredAccess: 'read',
          gatewayGrant: await reviewGrant(),
        },
        harness({ execution: { repos: ['acme/api', 'acme/other'] }, review }),
      ),
    ).rejects.toHaveProperty('code', 'GATEWAY_GRANT_SCOPE_MISMATCH');
    expect(resolveBindingCredential).not.toHaveBeenCalled();
  });
});
