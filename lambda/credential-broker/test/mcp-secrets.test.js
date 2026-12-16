import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { Logger } from '@aws-lambda-powertools/logger';
import { authorizeMcpSecretRequest } from '../mcp-secrets.js';
import { handler } from '../index.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../shared/gateway-grant.js';
import { signMcpSecretVerificationGrant } from '../../shared/mcp-secret-verification-grant.js';
import { stageInstanceId } from '../../shared/v2-execution-plan.js';

const now = () => Date.parse('2026-10-19T12:00:00Z');
const secret = 'test-mcp-verification-key'.repeat(3);
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const scope = { mode: 'stage', projectId: 'p', intentId: 'i', executionId: 'e', stageId: 's' };
const instanceId = stageInstanceId('workflow@1', 's');
const token = (claims = {}, options = {}) =>
  issueGatewayGrant(
    { ...scope, ...claims },
    {
      keyId: 'trusted',
      sign: async (message) => sign('sha256', message, keys.privateKey),
      now,
      ...options,
    },
  );
const server = (ref) => ({ command: 'npx', ...(ref ? { env: { K: `\${${ref}}` } } : {}) });
const config = { global: { g: server('GK') }, project: { p: server('PK') } };
const env = {
  ENGINE_DATA_ENABLED: 'true',
  AGENT_SETTINGS_SSM_PREFIX: '/app/dev',
  V2_PROCESS_TABLE: 'process',
  AGENT_CREDENTIAL_GRANT_SECRET: secret,
};
const verifyToken = (mcpServersByTier = config, projectId = 'p', options = {}) =>
  signMcpSecretVerificationGrant({ mcpServersByTier, projectId }, secret, { now, ...options });
const request = (mcpServersByTier = config, projectId = 'p') => ({
  action: 'resolve-mcp-secrets',
  projectId,
  mcpServersByTier,
  verificationGrant: verifyToken(mcpServersByTier, projectId),
});
const rewrite = (tokenValue, changes, resign = true) => {
  const [encoded, signature] = tokenValue.split('.');
  const claims = { ...JSON.parse(Buffer.from(encoded, 'base64url')), ...changes };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${resign ? createHmac('sha256', secret).update(payload).digest('base64url') : signature}`;
};
const harness = ({ meta = {}, stage = {}, values = {} } = {}) => {
  const rows = {
    'EXEC#e/META': {
      executionId: 'e',
      projectId: 'p',
      intentId: 'i',
      workflowId: 'workflow',
      workflowVersion: 1,
      mcpServersByTier: config,
      ...meta,
    },
    [`EXEC#e/STAGE#${instanceId}`]: {
      executionId: 'e',
      stageId: 's',
      stageInstanceId: instanceId,
      ...stage,
    },
  };
  const saved = {
    '/app/dev/mcp-secrets/GK': 'global-value',
    '/app/dev/projects/p/mcp-secrets/PK': 'project-value',
    ...values,
  };
  return {
    env,
    now,
    verifyGrant: (grant) =>
      verifyGatewayGrant(grant, {
        now,
        publicKeyFor: async (id) => (id === 'trusted' ? keys.publicKey : null),
      }),
    ddbClient: {
      send: vi.fn(async ({ input }) => ({ Item: rows[`${input.Key.pk}/${input.Key.sk}`] })),
    },
    ssmClient: { send: vi.fn(async ({ input }) => ({ Parameter: { Value: saved[input.Name] } })) },
    rows,
  };
};
const paths = (deps) => deps.ssmClient.send.mock.calls.map(([command]) => command.input.Name);
// A native intent has no workflow and no stages. Its row says what runs it
// and, once prepare is through, what it checked out and what it installed.
const nativeInstall = {
  id: 'aidlc',
  version: '2.11.5',
  sources: [{ repository: 'awslabs/aidlc-workflows', ref: 'v2.11.5', commit: 'b'.repeat(40) }],
  installedAt: '2026-10-19T11:30:00.000Z',
};
const nativeHarness = ({ meta = {}, values } = {}) => {
  const deps = harness({
    meta: {
      engine: 'native',
      workflowId: null,
      workflowVersion: null,
      nativeWorkspace: {
        repos: [{ repo: 'acme/api', startCommit: 'a'.repeat(40) }],
        preparedAt: '2026-10-19T11:00:00.000Z',
      },
      nativeInstall,
      ...meta,
    },
    values,
  });
  delete deps.rows[`EXEC#e/STAGE#${instanceId}`];
  return deps;
};
// A turn runs under the grant of its execution, which names no stage.
const executionToken = (claims = {}) => token({ mode: 'execution', stageId: null, ...claims });
const ask = async (deps, { gatewayGrant, ...fields } = {}) =>
  authorizeMcpSecretRequest(
    {
      action: 'resolve-mcp-secrets',
      gatewayGrant: gatewayGrant ?? (await executionToken()),
      ...fields,
    },
    deps,
  );
// A refusal reads no secret. `metaReads` is how often the execution was read:
// not at all where the request or the grant alone is the reason.
const expectRefused = async (promise, deps, code, metaReads = 1) => {
  await expect(promise).rejects.toMatchObject({ code });
  expect(deps.ssmClient.send).not.toHaveBeenCalled();
  expect(deps.ddbClient.send.mock.calls.map(([command]) => command.input.Key)).toEqual(
    Array.from({ length: metaReads }, () => ({ pk: 'EXEC#e', sk: 'META' })),
  );
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('MCP broker stage security matrix', () => {
  it.each([{ gatewayGrant: null }, { gatewayGrant: 'tampered-token' }])(
    'rejects invalid stage token before data reads',
    async (authority) => {
      const deps = harness();
      await expect(
        authorizeMcpSecretRequest({ action: 'resolve-mcp-secrets', ...authority }, deps),
      ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_INVALID' });
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
      expect(deps.ssmClient.send).not.toHaveBeenCalled();
    },
  );
  it('uses the signed unit/section selectors for stage membership', async () => {
    const deps = harness();
    const laneId = stageInstanceId('workflow@1', 's', 'auth', 2);
    deps.rows[`EXEC#e/STAGE#${laneId}`] = {
      executionId: 'e',
      stageId: 's',
      stageInstanceId: laneId,
      unitSlug: 'auth',
      sectionIndex: 2,
    };
    expect(
      await authorizeMcpSecretRequest(
        {
          action: 'resolve-mcp-secrets',
          gatewayGrant: await token({ unitSlug: 'auth', sectionIndex: 2 }),
        },
        deps,
      ),
    ).toMatchObject({ ok: true });
    expect(deps.ddbClient.send.mock.calls[1][0].input.Key).toEqual({
      pk: 'EXEC#e',
      sk: `STAGE#${laneId}`,
    });
    deps.ssmClient.send.mockClear();
    await expect(
      authorizeMcpSecretRequest(
        {
          action: 'resolve-mcp-secrets',
          gatewayGrant: await token({ unitSlug: 'auth', sectionIndex: 3 }),
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it('uses consistent signed META/stage keys and server-derived paths', async () => {
    const deps = harness();
    expect(
      await authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).toEqual({ ok: true, secretEnv: { GK: 'global-value', PK: 'project-value' } });
    expect(deps.ddbClient.send.mock.calls.map(([command]) => command.input)).toEqual([
      { TableName: 'process', Key: { pk: 'EXEC#e', sk: 'META' }, ConsistentRead: true },
      {
        TableName: 'process',
        Key: { pk: 'EXEC#e', sk: `STAGE#${instanceId}` },
        ConsistentRead: true,
      },
    ]);
    expect(paths(deps)).toEqual(['/app/dev/mcp-secrets/GK', '/app/dev/projects/p/mcp-secrets/PK']);
    expect(
      deps.ssmClient.send.mock.calls.every(([command]) => command.input.WithDecryption === true),
    ).toBe(true);
  });
  it('normalizes legacy customMcpServers and ignores overridden global refs', async () => {
    const legacy = { p: server('PK') };
    const deps = harness({ meta: { mcpServersByTier: null, customMcpServers: legacy } });
    expect(
      await authorizeMcpSecretRequest(
        {
          action: 'resolve-mcp-secrets',
          gatewayGrant: await token(),
          mcpServersByTier: { project: legacy },
        },
        deps,
      ),
    ).toEqual({ ok: true, secretEnv: { PK: 'project-value' } });
    expect(paths(deps)).toEqual(['/app/dev/projects/p/mcp-secrets/PK']);
    const overridden = harness({
      meta: { mcpServersByTier: { global: { p: server('KIRO_API_KEY') }, project: legacy } },
    });
    await authorizeMcpSecretRequest(
      { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
      overridden,
    );
    expect(paths(overridden)).toEqual(['/app/dev/projects/p/mcp-secrets/PK']);
  });
  // A conflict grant always names its unit lane.
  const laneOf = (mode) => ({
    mode,
    stageId: null,
    ...(mode === 'conflict' ? { unitSlug: 'auth', sectionIndex: 0 } : {}),
  });
  it.each(['conflict', 'discussion'])('denies %s authority before META', async (mode) => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token(laneOf(mode)) },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each([
    { executionId: 'other' },
    { projectId: 'other' },
    { intentId: 'other' },
    { stageId: 'other' },
    { stageId: null },
    { unitSlug: 'foreign-unit' },
  ])('denies signed foreign scope %j', async (claims) => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token(claims) },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each([
    { meta: { projectId: 'other' } },
    { meta: { intentId: 'other' } },
    { meta: { executionId: 'other' } },
    { stage: { executionId: 'other' } },
    { stage: { stageId: 'other' } },
    { stage: { stageInstanceId: 'other' } },
  ])('denies contradictory persisted ownership %j', async (options) => {
    const deps = harness(options);
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each(['META', 'stage'])('denies missing %s', async (row) => {
    const deps = harness();
    delete deps.rows[row === 'META' ? 'EXEC#e/META' : `EXEC#e/STAGE#${instanceId}`];
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each([
    [{ projectId: 'other' }, 'GATEWAY_GRANT_SCOPE_MISMATCH'],
    [{ mcpServersByTier: { global: {}, project: {} } }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [
      { mcpServersByTier: { global: { g: server('FORGED_GLOBAL') }, project: config.project } },
      'MCP_SECRET_SCOPE_MISMATCH',
    ],
    [{ unsavedSecrets: {} }, 'MCP_SECRET_REQUEST_INVALID'],
    [{ unsavedSecrets: { PK: 'override' } }, 'MCP_SECRET_REQUEST_INVALID'],
  ])('denies request overrides %j', async (changes, code) => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token(), ...changes },
        deps,
      ),
    ).rejects.toMatchObject({ code });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each([
    [{ global: {}, project: { p: server('AWS_SECRET_ACCESS_KEY') } }, 'MCP_SECRET_RESERVED'],
    // Case variant of a reserved npm-config name — npm/pnpm read these env keys
    // case-insensitively (pnpm prefers uppercase), so it is equally reserved.
    [{ global: {}, project: { p: server('NPM_CONFIG_VIRTUAL_STORE_DIR') } }, 'MCP_SECRET_RESERVED'],
    [{ global: { g: server('SHARED') }, project: { p: server('SHARED') } }, 'MCP_SECRET_COLLISION'],
  ])('rejects policy failures before any secret read', async (mcpServersByTier, code) => {
    const deps = harness({ meta: { mcpServersByTier } });
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).rejects.toMatchObject({ code });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it('never falls back to the global or another project prefix on a missing own-tier value', async () => {
    const deps = harness({
      meta: { mcpServersByTier: { project: { p: server('GK') } } },
      values: { '/app/dev/projects/other/mcp-secrets/GK': 'foreign' },
    });
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'MCP_SECRET_MISSING' });
    expect(paths(deps)).toEqual(['/app/dev/projects/p/mcp-secrets/GK']);
  });
});

describe('MCP broker native execution security matrix', () => {
  it.each([
    ['as the runtime sends it', { projectId: 'p', mcpServersByTier: config }],
    ['without the fields a request may leave out', {}],
  ])(
    'gives a prepared native execution the secrets its row names, asked %s',
    async (_name, fields) => {
      // The space holds more secrets than the captured servers name.
      const deps = nativeHarness({
        values: {
          '/app/dev/mcp-secrets/UNNAMED': 'other-global-value',
          '/app/dev/projects/p/mcp-secrets/UNNAMED': 'other-project-value',
        },
      });
      expect(await ask(deps, fields)).toEqual({
        ok: true,
        secretEnv: { GK: 'global-value', PK: 'project-value' },
      });
      // The execution, read consistently, and no stage: it has none.
      expect(deps.ddbClient.send.mock.calls.map(([command]) => command.input)).toEqual([
        { TableName: 'process', Key: { pk: 'EXEC#e', sk: 'META' }, ConsistentRead: true },
      ]);
      expect(paths(deps)).toEqual([
        '/app/dev/mcp-secrets/GK',
        '/app/dev/projects/p/mcp-secrets/PK',
      ]);
      expect(
        deps.ssmClient.send.mock.calls.every(([command]) => command.input.WithDecryption === true),
      ).toBe(true);
    },
  );

  it('reads only the servers that survive, and nothing for a row without servers', async () => {
    const overridden = nativeHarness({
      meta: { mcpServersByTier: { global: { p: server('GK') }, project: { p: server('PK') } } },
    });
    expect(await ask(overridden)).toEqual({ ok: true, secretEnv: { PK: 'project-value' } });
    expect(paths(overridden)).toEqual(['/app/dev/projects/p/mcp-secrets/PK']);
    const none = nativeHarness({ meta: { mcpServersByTier: null } });
    expect(await ask(none)).toEqual({ ok: true, secretEnv: {} });
    expect(none.ssmClient.send).not.toHaveBeenCalled();
  });

  // Platform intents get MCP secrets under stage grants only. The row here has
  // its workflow pin and its STAGE row, which is all a stage grant needs.
  it.each([
    ['a platform execution', {}],
    ['a platform execution that holds an install record', { nativeInstall }],
    ['an execution of an engine that is not known', { engine: 'Native', nativeInstall }],
    ['an execution whose engine is not a name', { engine: true, nativeInstall }],
  ])('refuses %s under an execution grant', async (_name, meta) => {
    const deps = harness({ meta });
    await expectRefused(ask(deps), deps, 'GATEWAY_GRANT_SCOPE_MISMATCH');
  });

  // Prepare runs under a grant of the same execution, and installs what the
  // methodology names. Nothing of the intent gets a secret before it is through.
  it.each([
    ['that prepare has not reached', { nativeWorkspace: undefined, nativeInstall: undefined }],
    ['with its checkouts and no install', { nativeInstall: undefined }],
    ['whose install record is null', { nativeInstall: null }],
    ['whose install record is not a record', { nativeInstall: 'aidlc' }],
    ['whose install record is a list', { nativeInstall: [nativeInstall] }],
  ])('refuses a native execution %s', async (_name, meta) => {
    const deps = nativeHarness({ meta });
    await expectRefused(ask(deps), deps, 'GATEWAY_GRANT_SCOPE_MISMATCH');
  });

  it('refuses a grant whose execution has no row', async () => {
    const deps = nativeHarness();
    delete deps.rows['EXEC#e/META'];
    await expectRefused(ask(deps), deps, 'GATEWAY_GRANT_SCOPE_MISMATCH');
  });

  it.each([{ projectId: 'other' }, { intentId: 'other' }, { executionId: 'other' }])(
    'refuses a row that names another owner than the grant %j',
    async (meta) => {
      const deps = nativeHarness({ meta });
      await expectRefused(ask(deps), deps, 'GATEWAY_GRANT_SCOPE_MISMATCH');
    },
  );

  it.each([{ projectId: 'other' }, { intentId: 'other' }])(
    'refuses a grant signed for another owner than the row %j',
    async (claims) => {
      const deps = nativeHarness();
      await expectRefused(
        ask(deps, { gatewayGrant: await executionToken(claims) }),
        deps,
        'GATEWAY_GRANT_SCOPE_MISMATCH',
      );
    },
  );

  // The grant says which execution is asked about; a request cannot. A space
  // with a prepared native execution lends nothing to its other executions.
  it.each([
    ['that has no row', undefined],
    ['that is a platform execution of the same intent', { workflowId: 'workflow' }],
    ['that is a native execution not yet prepared', { engine: 'native' }],
    [
      'that is a prepared native execution of another space',
      { engine: 'native', nativeInstall, projectId: 'other' },
    ],
  ])('refuses the grant of another execution %s', async (_name, other) => {
    const deps = nativeHarness();
    if (other) {
      deps.rows['EXEC#other/META'] = {
        executionId: 'other',
        projectId: 'p',
        intentId: 'i',
        mcpServersByTier: config,
        ...other,
      };
    }
    await expect(
      ask(deps, { gatewayGrant: await executionToken({ executionId: 'other' }) }),
    ).rejects.toMatchObject({ code: 'GATEWAY_GRANT_SCOPE_MISMATCH' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
    expect(deps.ddbClient.send.mock.calls.map(([command]) => command.input.Key)).toEqual([
      { pk: 'EXEC#other', sk: 'META' },
    ]);
  });

  it('refuses a space id that is no part of a parameter path, before any read', async () => {
    // The row agrees with the grant, so the id alone is the reason.
    const deps = nativeHarness({ meta: { projectId: '..' } });
    await expectRefused(
      ask(deps, { gatewayGrant: await executionToken({ projectId: '..' }) }),
      deps,
      'GATEWAY_GRANT_SCOPE_MISMATCH',
      0,
    );
  });

  it.each([
    [{ projectId: 'other' }, 'GATEWAY_GRANT_SCOPE_MISMATCH', 0],
    [{ projectId: null }, 'GATEWAY_GRANT_SCOPE_MISMATCH', 0],
    [{ mcpServersByTier: { global: {}, project: {} } }, 'MCP_SECRET_SCOPE_MISMATCH', 1],
    [
      { mcpServersByTier: { global: { g: server('FORGED_GLOBAL') }, project: config.project } },
      'MCP_SECRET_SCOPE_MISMATCH',
      1,
    ],
    [
      { mcpServersByTier: { global: config.global, project: { p: server('GK') } } },
      'MCP_SECRET_SCOPE_MISMATCH',
      1,
    ],
    [{ unsavedSecrets: {} }, 'MCP_SECRET_REQUEST_INVALID', 0],
    [{ unsavedSecrets: { PK: 'override' } }, 'MCP_SECRET_REQUEST_INVALID', 0],
  ])('denies request overrides %j', async (fields, code, metaReads) => {
    const deps = nativeHarness();
    await expectRefused(ask(deps, fields), deps, code, metaReads);
  });

  it('does not verify the grant of a request that brings a secret of its own', async () => {
    const deps = nativeHarness();
    const verifyGrant = vi.fn(deps.verifyGrant);
    await expectRefused(
      ask({ ...deps, verifyGrant }, { unsavedSecrets: { PK: 'override' } }),
      deps,
      'MCP_SECRET_REQUEST_INVALID',
      0,
    );
    expect(verifyGrant).not.toHaveBeenCalled();
  });

  // The resolution of a conflict and a discussion start no MCP server of the
  // space, for a native execution as for any other.
  it.each([
    ['a conflict grant', { mode: 'conflict', stageId: null, unitSlug: 'auth', sectionIndex: 0 }],
    ['a discussion grant', { mode: 'discussion', stageId: null }],
    [
      'a discussion grant without an execution',
      { mode: 'discussion', stageId: null, executionId: null },
    ],
  ])('refuses %s for a prepared native execution, before any read', async (_name, claims) => {
    const deps = nativeHarness();
    await expectRefused(
      ask(deps, { gatewayGrant: await token(claims) }),
      deps,
      'GATEWAY_GRANT_SCOPE_MISMATCH',
      0,
    );
  });

  it('refuses a mode no grant is signed with, should a verifier ever pass one', async () => {
    const deps = nativeHarness();
    const verifyGrant = async (grant) => ({ ...(await deps.verifyGrant(grant)), mode: 'turn' });
    await expectRefused(ask({ ...deps, verifyGrant }), deps, 'GATEWAY_GRANT_SCOPE_MISMATCH', 0);
  });

  // A native execution has no workflow pin, which a stage grant is held to.
  it('refuses a stage grant for a native execution, also one that has a STAGE row', async () => {
    const deps = nativeHarness();
    await expectRefused(
      ask(deps, { gatewayGrant: await token() }),
      deps,
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    );
    const withStage = nativeHarness();
    withStage.rows[`EXEC#e/STAGE#${instanceId}`] = {
      executionId: 'e',
      stageId: 's',
      stageInstanceId: instanceId,
    };
    await expectRefused(
      ask(withStage, { gatewayGrant: await token() }),
      withStage,
      'GATEWAY_GRANT_SCOPE_MISMATCH',
    );
  });

  it.each(['GATEWAY_GRANT_INVALID', 'GATEWAY_GRANT_EXPIRED', 'GATEWAY_GRANT_RETIRED'])(
    'refuses a grant the verifier refuses with %s, before any read',
    async (code) => {
      const deps = nativeHarness();
      const verifyGrant = async () => {
        throw Object.assign(new Error(code), { code });
      };
      await expectRefused(ask({ ...deps, verifyGrant }), deps, code, 0);
    },
  );

  it.each([
    [{ global: {}, project: { p: server('AWS_SECRET_ACCESS_KEY') } }, 'MCP_SECRET_RESERVED'],
    [{ global: { g: server('SHARED') }, project: { p: server('SHARED') } }, 'MCP_SECRET_COLLISION'],
  ])('rejects policy failures before any secret read', async (mcpServersByTier, code) => {
    const deps = nativeHarness({ meta: { mcpServersByTier } });
    await expectRefused(ask(deps), deps, code);
  });

  it('fails the whole request for one missing secret, and reads no other tier for it', async () => {
    const deps = nativeHarness({
      meta: { mcpServersByTier: { global: config.global, project: { p: server('ABSENT') } } },
      values: { '/app/dev/mcp-secrets/ABSENT': 'global-namesake' },
    });
    await expect(ask(deps)).rejects.toMatchObject({ code: 'MCP_SECRET_MISSING' });
    expect(paths(deps)).toEqual([
      '/app/dev/mcp-secrets/GK',
      '/app/dev/projects/p/mcp-secrets/ABSENT',
    ]);
  });

  it('fails closed without engine data or a server prefix', async () => {
    const deps = nativeHarness();
    await expect(
      ask({ ...deps, env: { ...env, ENGINE_DATA_ENABLED: 'false' } }),
    ).rejects.toMatchObject({ code: 'MCP_SECRETS_DISABLED' });
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
    await expect(
      ask({ ...deps, env: { ...env, AGENT_SETTINGS_SSM_PREFIX: '' } }),
    ).rejects.toMatchObject({ code: 'MCP_SECRET_NOT_CONFIGURED' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
});

describe('MCP broker verification security matrix', () => {
  it('redeems full-config refs without META or a Gateway grant', async () => {
    const deps = harness();
    expect(
      await authorizeMcpSecretRequest({ ...request(), unsavedSecrets: { PK: 'typed' } }, deps),
    ).toEqual({
      ok: true,
      secretEnv: { GK: 'global-value', PK: 'typed' },
      results: { g: { ok: true }, p: { ok: true } },
    });
    expect(paths(deps)).toEqual(['/app/dev/mcp-secrets/GK']);
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });
  it('permits global overrides only for a global verification token', async () => {
    const global = { global: config.global, project: {} };
    const deps = harness();
    const result = await authorizeMcpSecretRequest(
      { ...request(global, null), unsavedSecrets: { GK: 'typed-global' } },
      deps,
    );
    expect(result.secretEnv).toEqual({ GK: 'typed-global' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each([
    [{ projectId: 'other' }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [
      { mcpServersByTier: { global: { g: server('FORGED') }, project: config.project } },
      'MCP_SECRET_SCOPE_MISMATCH',
    ],
    [{ unsavedSecrets: { GK: 'typed-global' } }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [{ unsavedSecrets: { UNUSED: 'typed' } }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [{ unsavedSecrets: { project: { PK: 'typed' } } }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [{ unsavedSecrets: [] }, 'MCP_SECRET_SCOPE_MISMATCH'],
  ])('denies altered request %j', async (changes, code) => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest({ ...request(), ...changes }, deps),
    ).rejects.toMatchObject({ code });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
  });
  it.each([
    [{ audience: 'aidlc-invocation-accounting' }, 'MCP_VERIFICATION_GRANT_INVALID'],
    [{ purpose: 'capabilities' }, 'MCP_VERIFICATION_GRANT_INVALID'],
    [{ expiresAt: now() / 1000 }, 'MCP_VERIFICATION_GRANT_EXPIRED'],
    [{ configDigest: 'a'.repeat(64) }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [{ allowedRefs: { global: ['FORGED'], project: ['PK'] } }, 'MCP_SECRET_SCOPE_MISMATCH'],
    [{ overrideTier: 'global' }, 'MCP_VERIFICATION_GRANT_INVALID'],
  ])('checks even correctly signed invalid claims %j', async (changes, code) => {
    const deps = harness();
    const original = verifyToken(config, 'p', { now: () => now() - 1000 });
    await expect(
      authorizeMcpSecretRequest(
        { ...request(), verificationGrant: rewrite(original, changes) },
        deps,
      ),
    ).rejects.toMatchObject({ code });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it.each([
    { configDigest: 'b'.repeat(64) },
    { allowedRefs: { global: ['FORGED'], project: ['PK'] } },
    { overrideTier: 'global' },
  ])('rejects unsigned token tampering %j', async (changes) => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest(
        { ...request(), verificationGrant: rewrite(verifyToken(), changes, false) },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'MCP_VERIFICATION_GRANT_INVALID' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it('preserves per-server partial success and returns only safe missing/collision/reserved errors', async () => {
    const partial = {
      global: { g: server('GK'), clashG: server('CLASH'), p: server('DROPPED') },
      project: {
        p: server('PK'),
        clashP: server('CLASH'),
        reserved: server('PATH'),
        missing: server('MISSING'),
        plain: server(),
      },
    };
    const deps = harness();
    const result = await authorizeMcpSecretRequest(request(partial), deps);
    expect(result.secretEnv).toEqual({ GK: 'global-value', PK: 'project-value' });
    expect(result.results).toMatchObject({
      g: { ok: true },
      p: { ok: true },
      plain: { ok: true },
      clashG: { code: 'MCP_SECRET_COLLISION' },
      clashP: { code: 'MCP_SECRET_COLLISION' },
      reserved: { code: 'MCP_SECRET_RESERVED' },
      missing: { code: 'MCP_SECRET_MISSING' },
    });
    expect(paths(deps).toSorted()).toEqual([
      '/app/dev/mcp-secrets/GK',
      '/app/dev/projects/p/mcp-secrets/MISSING',
      '/app/dev/projects/p/mcp-secrets/PK',
    ]);
    expect(
      Object.values(result.results)
        .map((entry) => entry.error)
        .join(' '),
    ).not.toMatch(/global-value|project-value|\/app\/dev|MISSING|CLASH|PATH/);
  });
});

describe('MCP broker request and logging boundary', () => {
  it.each([{}, { gatewayGrant: 'g', verificationGrant: 'v' }])(
    'requires exactly one authority %j',
    async (authority) => {
      const deps = harness();
      await expect(
        authorizeMcpSecretRequest({ action: 'resolve-mcp-secrets', ...authority }, deps),
      ).rejects.toMatchObject({ code: 'MCP_SECRET_AUTHORITY_REQUIRED' });
      expect(deps.ddbClient.send).not.toHaveBeenCalled();
      expect(deps.ssmClient.send).not.toHaveBeenCalled();
    },
  );
  it.each([
    'parameterName',
    'prefix',
    'refs',
    'allowedRefs',
    'tier',
    'overrideTier',
    'executionId',
    '__proto__',
  ])('rejects caller selector %s', async (field) => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest({ ...request(), [field]: 'arbitrary' }, deps),
    ).rejects.toMatchObject({ code: 'MCP_SECRET_REQUEST_INVALID' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it('fails closed when disabled or missing server prefix', async () => {
    const deps = harness();
    await expect(
      authorizeMcpSecretRequest(request(), {
        ...deps,
        env: { ...env, ENGINE_DATA_ENABLED: 'false' },
      }),
    ).rejects.toMatchObject({ code: 'MCP_SECRETS_DISABLED' });
    await expect(
      authorizeMcpSecretRequest(request(), {
        ...deps,
        env: { ...env, AGENT_SETTINGS_SSM_PREFIX: '' },
      }),
    ).rejects.toMatchObject({ code: 'MCP_SECRET_NOT_CONFIGURED' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });
  it('handler never logs tokens, unsaved values or upstream secret metadata', async () => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const ssm = mockClient(SSMClient);
    const sentinel = 'private-secret-sentinel';
    try {
      ssm.on(GetParameterCommand).rejects(new Error(`${sentinel} /app/dev/mcp-secrets/GK`));
      const verificationGrant = verifyToken(config, 'p', { now: Date.now });
      const result = await handler({
        ...request(),
        verificationGrant,
        unsavedSecrets: { PK: sentinel },
      });
      expect(result.results.g).toMatchObject({ ok: false, code: 'MCP_SECRET_READ_FAILED' });
      expect(result.secretEnv).toEqual({ PK: sentinel });
      expect(JSON.stringify(result.results)).not.toContain(sentinel);
      expect(await handler({ ...request(), verificationGrant: sentinel })).toEqual({
        ok: false,
        code: 'MCP_VERIFICATION_GRANT_INVALID',
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
      expect(JSON.stringify(log.mock.calls)).not.toContain(verificationGrant);
      expect(JSON.stringify(log.mock.calls)).not.toContain('/app/dev');
    } finally {
      ssm.restore();
    }
  });
});

describe('runtime_mcp_credentials = gateway_only', () => {
  const gatewayOnly = (deps) => ({
    ...deps,
    env: { ...deps.env, RUNTIME_MCP_CREDENTIALS: 'gateway_only' },
  });

  it('refuses a stage request for a pinned config before any secret read', async () => {
    const deps = gatewayOnly(harness());
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'MCP_SECRETS_GATEWAY_ONLY' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it('refuses a stage request naming servers before reading the execution', async () => {
    const deps = gatewayOnly(harness());
    await expect(
      authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token(), mcpServersByTier: config },
        deps,
      ),
    ).rejects.toMatchObject({ code: 'MCP_SECRETS_GATEWAY_ONLY' });
    expect(deps.ddbClient.send).not.toHaveBeenCalled();
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it('refuses a verification request, including typed secrets, before any read', async () => {
    const deps = gatewayOnly(harness());
    await expect(
      authorizeMcpSecretRequest({ ...request(), unsavedSecrets: { PK: 'typed' } }, deps),
    ).rejects.toMatchObject({ code: 'MCP_SECRETS_GATEWAY_ONLY' });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it('resolves nothing, and reads nothing, for an execution without servers', async () => {
    const deps = gatewayOnly(harness({ meta: { mcpServersByTier: { global: {}, project: {} } } }));
    expect(
      await authorizeMcpSecretRequest(
        { action: 'resolve-mcp-secrets', gatewayGrant: await token() },
        deps,
      ),
    ).toEqual({ ok: true, secretEnv: {} });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it('refuses a native request for a pinned config before any secret read', async () => {
    const deps = gatewayOnly(nativeHarness());
    await expectRefused(ask(deps), deps, 'MCP_SECRETS_GATEWAY_ONLY');
  });

  it('refuses a native request naming servers before reading the execution', async () => {
    const deps = gatewayOnly(nativeHarness());
    await expectRefused(
      ask(deps, { projectId: 'p', mcpServersByTier: config }),
      deps,
      'MCP_SECRETS_GATEWAY_ONLY',
      0,
    );
  });

  it('resolves nothing, and reads nothing, for a native execution without servers', async () => {
    const deps = gatewayOnly(
      nativeHarness({ meta: { mcpServersByTier: { global: {}, project: {} } } }),
    );
    expect(
      await ask(deps, { projectId: 'p', mcpServersByTier: { global: {}, project: {} } }),
    ).toEqual({
      ok: true,
      secretEnv: {},
    });
    expect(deps.ssmClient.send).not.toHaveBeenCalled();
  });

  it('returns only the allowlisted code through the handler', async () => {
    vi.stubEnv('RUNTIME_MCP_CREDENTIALS', 'gateway_only');
    vi.stubEnv('ENGINE_DATA_ENABLED', 'true');
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const ssm = mockClient(SSMClient);
    try {
      expect(await handler(request())).toEqual({ ok: false, code: 'MCP_SECRETS_GATEWAY_ONLY' });
      expect(ssm.commandCalls(GetParameterCommand)).toHaveLength(0);
    } finally {
      ssm.restore();
    }
  });
});
