// Remote-mode closure: with engine-data and the MCP Gateway configured, the
// representative engine commands wired the way the container wires them reach
// AWS data only through Lambda invocations of engine-data, the credential
// broker and the source-control runtime alias. Every direct DynamoDB, S3, SSM
// and API Gateway client, and the Gremlin driver, is a tripwire that fails the
// command and is counted, so a path that still uses the runtime role's data
// permissions cannot pass.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import gremlin from 'gremlin';
import { mockClient } from 'aws-sdk-client-mock';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';
import { runWithGatewayGrant } from '../mcp/gateway-context.js';
import {
  broadcastToIntent,
  invokeSourceControlOperation,
  openGraph as openDirectGraph,
} from '../clients.js';
import { startMcpServer } from '../mcp/index.js';
import { customRulePinsFor, graphAccessFor, processStoreFor } from '../http-server.js';
import { initWs } from '../commands/init-ws.js';
import { runStage, verifyReviewTargets } from '../commands/run-stage.js';
import { deriveArtifacts } from '../commands/derive-artifacts.js';
import { recordPr } from '../commands/record-pr.js';
import { initLane } from '../commands/lane.js';
import { nativePrepare } from '../commands/native-prepare.js';
import { nativeTurn } from '../commands/native-turn.js';
import { installMethodology } from '../native-install.js';
import { verifyMcp } from '../commands/verify-mcp.js';
import { resolveStageMcpSecrets } from '../mcp-secret-broker.js';
import { fetchCustomRules } from '../custom-rules.js';
import { materializeMcpConfig, mcpServerLaunch, renderRulesDoc } from '../stage-materializer.js';
import { createReleaseScriptClosureReader } from '../release-script-closure.js';
import { issueGatewayGrant, verifyGatewayGrant } from '../../shared/gateway-grant.js';
import { stageInstanceId as planStageInstanceId } from '../../shared/v2-execution-plan.js';
import {
  STAGE_WRITE_METHODS,
  STORE_READ_METHODS,
  createStoreGateway,
} from '../../engine-data/store-gateway.js';
import { GRAPH_OPS } from '../../engine-data/graph-schemas.js';
import { createGraphGateway } from '../../engine-data/graph-gateway.js';

const GRANT = 'stage-grant-token';
const SOURCE_CONTROL_ALIAS =
  'arn:aws:lambda:us-east-1:123456789012:function:source-control:runtime';
const REMOTE_ENV = {
  ENGINE_DATA_FUNCTION: 'engine-data',
  AIDLC_MCP_GATEWAY_URL: 'https://gateway.example',
  CREDENTIAL_BROKER_FUNCTION: 'credential-broker',
  SOURCE_CONTROL_FUNCTION: SOURCE_CONTROL_ALIAS,
  V2_PROCESS_TABLE: 'process-test',
  ARTIFACTS_BUCKET: 'artifacts-test',
  CONNECTIONS_TABLE: 'connections-test',
  WEBSOCKET_ENDPOINT: 'https://ws.example',
};
const IDS = { projectId: 'p-1', intentId: 'i-1', executionId: 'i-1' };
// The launch the row of that execution names.
const LAUNCH = 'intent-i-1-0123456789abcdef';

const directMocks = [
  mockClient(DynamoDBClient),
  mockClient(DynamoDBDocumentClient),
  mockClient(S3Client),
  mockClient(SSMClient),
  mockClient(ApiGatewayManagementApiClient),
];
const lambdaMock = mockClient(LambdaClient);
let directGraph;
let invocations;
let workspace;
// When set, store.* and graph.* requests are answered by the real engine-data
// gateways (grant verification and scope binding included).
let engineDataGateway = null;

// engine-data answers for the ops these commands use; everything else is a
// successful no-result call, as for a store write.
const ENGINE_DATA_RESULTS = {
  'graph.getIntentGraph': [],
  'graph.recordPullRequest': { recorded: true },
  'blob.readCustomRules': [{ filename: 'a.md', content: 'Rule A' }],
  'catalog.loadScriptClosure': [{ relativePath: 'aidlc-lib.ts', content: 'export {};' }],
};

const respond = (value) => ({ Payload: Buffer.from(JSON.stringify(value)) });
const serveLambda = () =>
  lambdaMock.on(InvokeCommand).callsFake(async ({ FunctionName, Payload }) => {
    const request = JSON.parse(Buffer.from(Payload).toString('utf8'));
    invocations.push({ FunctionName, request });
    if (FunctionName === 'engine-data' && engineDataGateway?.handles(request.op)) {
      return respond(await engineDataGateway.handle(request));
    }
    if (FunctionName === 'engine-data') {
      const result = Object.hasOwn(ENGINE_DATA_RESULTS, request.op)
        ? ENGINE_DATA_RESULTS[request.op]
        : null;
      return respond({ ok: true, result });
    }
    if (FunctionName === 'credential-broker') {
      if (request.action === 'resolve-mcp-secrets') {
        return respond({
          ok: true,
          secretEnv: { PK: 'project-value' },
          ...(request.verificationGrant ? { results: { p: { ok: true } } } : {}),
        });
      }
      return respond({ ok: true, committer: null });
    }
    if (FunctionName === SOURCE_CONTROL_ALIAS) {
      if (request.operation === 'default-branch') return respond({ ok: true, result: 'trunk' });
      if (request.operation === 'pr-status') {
        return respond({ ok: true, result: { state: 'open', draft: false } });
      }
      return respond({ ok: true, result: { state: 'open', draft: true } });
    }
    throw new Error(`unexpected function ${FunctionName}`);
  });

const directCallCount = () =>
  directMocks.reduce((sum, mock) => sum + mock.calls().length, 0) + directGraph.mock.calls.length;

// The container's wiring (http-server main) in remote mode.
const containerDeps = () => {
  const store = processStoreFor({ env: REMOTE_ENV });
  const { engineData, openGraph, openEngineGraph } = graphAccessFor({
    env: REMOTE_ENV,
    openGraph: async () => {
      throw new Error('the direct opener must never be handed to commands');
    },
  });
  return {
    engineData,
    store,
    openGraph,
    openEngineGraph,
    broadcast: (payload) => broadcastToIntent(payload?.intentId, payload, { env: REMOTE_ENV }),
  };
};

const granted = (fn) => runWithGatewayGrant(GRANT, fn);
const functionsCalled = () => [...new Set(invocations.map((call) => call.FunctionName))].toSorted();
const opsCalled = () =>
  invocations.filter((call) => call.FunctionName === 'engine-data').map((call) => call.request.op);

beforeEach(async () => {
  for (const [key, value] of Object.entries(REMOTE_ENV)) vi.stubEnv(key, value);
  for (const mock of directMocks) {
    mock.reset();
    mock.onAnyCommand().rejects(new Error('direct AWS client tripwire'));
  }
  lambdaMock.reset();
  serveLambda();
  invocations = [];
  directGraph = vi
    .spyOn(gremlin.driver.DriverRemoteConnection.prototype, 'open')
    .mockRejectedValue(new Error('direct Neptune tripwire'));
  workspace = await mkdtemp(path.join(tmpdir(), 'runtime-closure-'));
});

afterEach(async () => {
  engineDataGateway = null;
  vi.unstubAllEnvs();
  directGraph.mockRestore();
  await rm(workspace, { recursive: true, force: true });
});

describe('runtime data closure in remote mode', () => {
  it('selects only remote facades and a direct-graph tripwire', async () => {
    const deps = containerDeps();
    expect(deps.engineData).toBe(true);
    await expect(deps.openGraph()).rejects.toMatchObject({ code: 'ENGINE_DATA_GRAPH_DIRECT' });
    expect(directCallCount()).toBe(0);
  });

  // Under enforced runtime grants the runtime role holds none of the
  // permissions these would use, so each must refuse before any request.
  it('refuses every direct path the container still links', async () => {
    await expect(openDirectGraph()).rejects.toMatchObject({ code: 'ENGINE_DATA_GRAPH_DIRECT' });
    await expect(startMcpServer({ env: REMOTE_ENV })).rejects.toMatchObject({
      code: 'MCP_LOCAL_SERVER_DISABLED',
    });
    // Without the runtime bridge the CLI would spawn the local server itself.
    await expect(
      materializeMcpConfig({
        workspaceDir: workspace,
        mcpEntry: '/srv/mcp/index.js',
        scope: { ...IDS, stageId: 's', stageInstanceId: 'si-1' },
        env: REMOTE_ENV,
      }),
    ).rejects.toMatchObject({ code: 'MCP_LOCAL_SERVER_DISABLED' });
    expect(() =>
      mcpServerLaunch({
        mcpEntry: '/srv/mcp/index.js',
        trustedEnv: {},
        env: { ENGINE_DATA_FUNCTION: 'engine-data' },
        grant: GRANT,
      }),
    ).toThrow(expect.objectContaining({ code: 'MCP_LOCAL_SERVER_DISABLED' }));
    expect(directGraph).not.toHaveBeenCalled();
    expect(directCallCount()).toBe(0);
    expect(invocations).toEqual([]);
  });

  it('init-ws seeds through engine-data and resolves the base branch through the alias', async () => {
    const result = await granted(() =>
      initWs(
        { ...IDS, repos: ['acme/api'], branch: 'aidlc/i-1', gitProvider: 'github', title: 'T' },
        {
          ...containerDeps(),
          workspaceDir: workspace,
          checkoutRepos: async () => [
            { repo: 'acme/api', targetDir: workspace, cloned: true, branchOk: true },
          ],
          remoteBranchExists: async () => ({ exists: false }),
          seedInitialCommit: async ({ baseBranch }) => ({ seeded: true, baseBranch }),
          pushBranch: async () => ({ pushed: true }),
        },
      ),
    );
    expect(result).toMatchObject({ ok: true, repos: ['acme/api'] });
    expect(opsCalled()).toEqual(
      expect.arrayContaining([
        'graph.ensureIntent',
        'store.createExecution',
        'store.appendEvent',
        'realtime.broadcastIntent',
      ]),
    );
    const alias = invocations.find((call) => call.FunctionName === SOURCE_CONTROL_ALIAS);
    expect(alias.request).toEqual({
      action: 'operate',
      gatewayGrant: GRANT,
      executionId: 'i-1',
      projectId: 'p-1',
      provider: 'github',
      repo: 'acme/api',
      operation: 'default-branch',
      args: {},
    });
    expect(
      invocations.find((call) => call.FunctionName === 'credential-broker').request,
    ).toMatchObject({ action: 'source-control', gatewayGrant: GRANT, requiredAccess: 'identity' });
    expect(directCallCount()).toBe(0);
  });

  it('run-stage review recheck, MCP secrets and custom rules use only their services', async () => {
    const rows = await granted(() =>
      verifyReviewTargets({
        targets: [{ repoId: 'acme/api', number: 7 }],
        projectId: 'p-1',
        executionId: 'i-1',
        gitProvider: 'github',
      }),
    );
    expect(rows[0]).toMatchObject({ repoId: 'acme/api' });
    expect(
      invocations
        .filter((call) => call.FunctionName === SOURCE_CONTROL_ALIAS)
        .map(({ request }) => [request.operation, request.args, request.gatewayGrant]),
    ).toEqual([
      ['pr-status', { number: 7 }, GRANT],
      ['set-pr-draft', { number: 7, draft: true }, GRANT],
    ]);
    await expect(
      granted(() =>
        resolveStageMcpSecrets({
          projectId: 'p-1',
          mcpServersByTier: { global: {}, project: { p: { command: 'npx', env: { K: '${PK}' } } } },
        }),
      ),
    ).resolves.toEqual({ secretEnv: { PK: 'project-value' } });
    await expect(
      granted(() =>
        fetchCustomRules({
          customRules: [{ filename: 'a.md', s3Key: 'custom-rules/p-1/a.md' }],
          env: REMOTE_ENV,
        }),
      ),
    ).resolves.toEqual([{ filename: 'a.md', content: 'Rule A' }]);
    expect(functionsCalled()).toEqual(
      ['credential-broker', 'engine-data', SOURCE_CONTROL_ALIAS].toSorted(),
    );
    expect(directCallCount()).toBe(0);
  });

  // run-stage builds this reader with its default catalog read for a pinned
  // intent; a release sensor's sibling imports are release objects.
  it("a release sensor's import closure is read through engine-data", async () => {
    const reader = createReleaseScriptClosureReader({
      methodologyRelease: { releaseId: 'aidlc:1', sourceSha: 'a'.repeat(40), closureDigest: 'b' },
      releaseOwnsSensor: () => true,
    });
    await expect(
      granted(() => reader('type-check', 'import { lib } from "./aidlc-lib.ts";')),
    ).resolves.toEqual([{ relativePath: 'aidlc-lib.ts', content: 'export {};' }]);
    expect(opsCalled()).toEqual(['catalog.loadScriptClosure']);
    expect(directCallCount()).toBe(0);
  });

  it('checkpoint rule pins go through engine-data', async () => {
    const pin = customRulePinsFor({ env: REMOTE_ENV });
    await granted(() => pin({ rules: [{ filename: 'a.md' }] }));
    expect(opsCalled()).toEqual(['blob.pinCustomRuleVersions']);
    expect(directCallCount()).toBe(0);
  });

  it('derive-artifacts and record-pr reach the graph only through engine-data', async () => {
    const deps = containerDeps();
    await expect(
      granted(() => deriveArtifacts({ ...IDS, stageInstanceId: 'si-1' }, deps)),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      granted(() =>
        recordPr({ ...IDS, prs: [{ repo: 'acme/api', url: 'https://x/pr/1', number: 1 }] }, deps),
      ),
    ).resolves.toMatchObject({ ok: true, recorded: [{ recorded: true }] });
    expect(opsCalled()).toEqual(
      expect.arrayContaining([
        'graph.getIntentGraph',
        'graph.recordPullRequest',
        'realtime.broadcastIntent',
      ]),
    );
    expect(directCallCount()).toBe(0);
  });

  it('a unit lane records and broadcasts through engine-data', async () => {
    const { store, broadcast } = containerDeps();
    const result = await granted(() =>
      initLane(
        {
          ...IDS,
          unitSlug: 'auth',
          sectionIndex: 0,
          repos: ['acme/api'],
          unitBranch: 'aidlc/i-1--auth',
          intentBranch: 'aidlc/i-1',
          workspaceDir: workspace,
        },
        {
          store,
          broadcast,
          checkoutRepo: async () => ({ cloned: true }),
          ensureLaneBranch: async () => ({ ready: true, created: true, sha: 'abc' }),
        },
      ),
    );
    expect(result).toMatchObject({ ok: true, unitSlug: 'auth' });
    expect(opsCalled()).toEqual(['store.appendEvent', 'realtime.broadcastIntent']);
    expect(directCallCount()).toBe(0);
  });

  it('verify-mcp resolves secrets through the broker without a Gateway grant', async () => {
    const probeServer = vi.fn(async () => ({ ok: true, tools: ['t'] }));
    const result = await verifyMcp(
      {
        projectId: 'p-1',
        mcpServersByTier: { global: {}, project: { p: { command: 'npx', env: { K: '${PK}' } } } },
        verificationGrant: 'verification-token',
      },
      { probeServer },
    );
    expect(result.results).toMatchObject({ p: { ok: true } });
    expect(invocations).toHaveLength(1);
    expect(invocations[0].FunctionName).toBe('credential-broker');
    expect(invocations[0].request).not.toHaveProperty('gatewayGrant');
    expect(directCallCount()).toBe(0);
  });
});

describe('source-control client with engine-data off', () => {
  it('keeps the legacy unqualified request without grant or execution', async () => {
    vi.stubEnv('ENGINE_DATA_FUNCTION', '');
    vi.stubEnv('SOURCE_CONTROL_FUNCTION', 'source-control');
    lambdaMock.on(InvokeCommand).resolves(respond({ ok: true, result: 'main' }));
    await expect(
      granted(() =>
        invokeSourceControlOperation({
          projectId: 'p-1',
          executionId: 'i-1',
          provider: 'github',
          repo: 'acme/api',
          operation: 'default-branch',
        }),
      ),
    ).resolves.toBe('main');
    const [
      {
        args: [command],
      },
    ] = lambdaMock.commandCalls(InvokeCommand);
    expect(command.input.FunctionName).toBe('source-control');
    expect(JSON.parse(Buffer.from(command.input.Payload))).toEqual({
      action: 'operate',
      projectId: 'p-1',
      provider: 'github',
      repo: 'acme/api',
      operation: 'default-branch',
      args: {},
    });
  });
});

// run-stage under a real signed stage grant, with every process-store and graph
// call answered by the engine-data gateways: none of the calls the stage makes
// may be denied by the stage binding.
describe('run-stage under a stage grant', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const NOW = Date.now();
  const WORKFLOW = { id: 'aidlc-v2', version: 3 };
  const STAGE_ID = 'requirements-analysis';
  const OWN_SI = planStageInstanceId('aidlc-v2@3', STAGE_ID);
  const LEG = { orchestratorRunId: 'run-1', stageCallbackId: 'cb-1' };

  const library = () => ({
    stagesById: {
      [STAGE_ID]: {
        id: STAGE_ID,
        version: 1,
        phase: 'inception',
        mode: 'inline',
        leadAgent: 'aidlc-product-agent',
        produces: [STAGE_ID],
        consumes: [],
        sensors: [],
        humanValidation: 'required',
        bodyRef: { s3Key: 'blocks/bodies/sha256/stage' },
      },
    },
    agentsById: {
      'aidlc-product-agent': {
        id: 'aidlc-product-agent',
        modelOverride: null,
        bodyRef: { s3Key: 'blocks/bodies/sha256/agent' },
      },
    },
    sensorsById: {},
    rulesById: {},
    artifactsById: { [STAGE_ID]: { id: STAGE_ID, terminal: true } },
    knowledgeById: {},
  });
  const workflow = () => ({
    ...WORKFLOW,
    placements: [{ stageId: STAGE_ID, order: 0, scopeMembership: { feature: 'EXECUTE' } }],
    ruleRefs: [],
    scopeRefs: [{ scopeId: 'feature' }],
  });

  // An in-memory process store behind the gateway: the scope reads the gateway
  // makes and a plausible answer for each write.
  const backingStore = () => {
    const stages = new Map();
    const meta = {
      ...IDS,
      status: 'RUNNING',
      workflowId: WORKFLOW.id,
      workflowVersion: WORKFLOW.version,
      orchestratorRunId: LEG.orchestratorRunId,
    };
    const upsert = (input) => {
      stages.set(input.stageInstanceId, {
        ...stages.get(input.stageInstanceId),
        executionId: IDS.executionId,
        stageId: STAGE_ID,
        ...input,
      });
      return {};
    };
    const explicit = {
      getExecution: async () => meta,
      getStage: async (_e, id) => stages.get(id) ?? null,
      getHumanTask: async () => null,
      claimStageAttempt: async ({ ownership }) => upsert({ ...ownership, state: 'RUNNING' }),
      putStage: async (input) => upsert(input),
      resumeStageRow: async (input) => upsert(input),
      updateStageState: async (input) => upsert(input),
      appendOutput: async () => ({ seq: 1, timestamp: 'T' }),
      recordMetric: async () => ({ metricId: 'm-1' }),
      recordSensorRun: async () => ({ sensorRunId: 'sr-1' }),
      listReceipts: async () => [],
      listSensorRuns: async () => [],
      listPendingSteering: async () => [],
      listEvents: async () => [],
    };
    // Any other write succeeds with an empty row.
    return new Proxy(explicit, {
      get: (target, name) => target[name] ?? (async () => ({})),
    });
  };

  // A graph that holds the Intent anchor and answers every operation emptily.
  const anchoredGraph = () => {
    const chain = {
      V: () => chain,
      has: () => chain,
      values: () => chain,
      toList: async () => [IDS.projectId],
      hasNext: async () => true,
    };
    return chain;
  };

  const serveEngineData = () => {
    const verifyGrant = (token) =>
      verifyGatewayGrant(token, { publicKeyFor: async () => publicKey });
    const denials = [];
    const audit = (record) => {
      if (record.decision === 'deny') denials.push(record);
    };
    const store = backingStore();
    const storeGateway = createStoreGateway({ verifyGrant, createStore: () => store, audit });
    const graphGateway = createGraphGateway({
      verifyGrant,
      createStore: () => store,
      withGraph: (fn) => fn(anchoredGraph()),
      createOps: () => new Proxy({}, { get: () => async () => [] }),
      audit,
    });
    engineDataGateway = {
      handles: (op) => op.startsWith('store.') || op.startsWith('graph.'),
      handle: (request) =>
        request.op.startsWith('store.') ? storeGateway(request) : graphGateway(request),
    };
    return denials;
  };

  const stageGrant = (scope) =>
    issueGatewayGrant(
      { mode: 'stage', ...IDS, stageId: STAGE_ID, ...scope },
      { keyId: 'kid', sign: async (m) => cryptoSign('sha256', m, privateKey), now: () => NOW },
    );

  const runDeps = () => ({
    ...containerDeps(),
    loadLibrary: async () => ({ workflow: workflow(), library: library() }),
    loadBlockBody: async (b) => (b?.bodyRef?.s3Key ? `body:${b.bodyRef.s3Key}` : ''),
    materializeStage: async ({ stage }) => ({
      prompt: `PROMPT ${stage.stageId}`,
      mcpConfigPath: '/ws/.aidlc/mcp.json',
    }),
    materializeMcpConfig: async () => '/ws/.aidlc/mcp.json',
    materializeKiroAgent: async () => 'aidlc',
    materializeOpenCodeConfig: async () => '{"share":"disabled"}',
    materializeCodexHome: async () => '/ws/.aidlc/codex-home',
    renderRulesDoc,
    mcpEntry: '/opt/agentcore/mcp/index.js',
    availableClis: ['claude'],
    env: { ...REMOTE_ENV, BEDROCK_MODEL: 'us.anthropic.claude-sonnet-4-6' },
    spawnFn: () => ({
      on: (event, callback) => event === 'close' && setImmediate(() => callback(0)),
      stdin: { end() {} },
    }),
    clock: () => 'T',
    commitAndPushAll: async () => ({ ok: true, committed: false, results: [] }),
  });

  const payload = {
    ...IDS,
    stageId: STAGE_ID,
    workflowId: WORKFLOW.id,
    workflowVersion: WORKFLOW.version,
    scope: 'feature',
    workspaceDir: '/ws',
    mcpServersByTier: { global: {}, project: { p: { command: 'npx', env: { K: '${PK}' } } } },
  };

  it.each([
    ['an orchestrated leg', LEG],
    ['a legacy dispatch without a leg', {}],
  ])('makes only calls the binding allows for %s', async (_label, leg) => {
    const denials = serveEngineData();
    const token = await stageGrant(leg);
    const result = await runWithGatewayGrant(token, () =>
      runStage({ ...payload, ...leg }, runDeps()),
    );
    expect(result).toMatchObject({ ok: true, state: 'SUCCEEDED', stageInstanceId: OWN_SI });
    const ops = opsCalled();
    expect(ops).toEqual(
      expect.arrayContaining([
        'store.putStage',
        'store.updateExecution',
        'store.updateStageState',
        'store.appendEvent',
      ]),
    );
    if (leg.orchestratorRunId) expect(ops).toContain('store.claimStageAttempt');
    expect(denials).toEqual([]);
    expect(directCallCount()).toBe(0);
  });

  // The path above does not reach every call site (parks, sensors, loop-backs,
  // ensembles, change control), so the code that runs under a stage grant is
  // also read for every store method and graph operation it names.
  it('names only store methods and graph operations a stage grant may call', async () => {
    const sources = await Promise.all(
      [
        'commands/run-stage.js',
        'ensemble-runner.js',
        'sensor-runner.js',
        'release-script-closure.js',
        'persona-dispatch.js',
        'auth-resolver.js',
        'code-traceability.js',
      ].map((file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8')),
    );
    const source = sources.join('\n');
    const stageStore = new Set([...STORE_READ_METHODS, ...STAGE_WRITE_METHODS]);
    const storeCalls = new Set(
      [...source.matchAll(/\b(?:store|processStore)\s*\??\.\s*([A-Za-z]+)\s*(?:\?\.\s*)?\(/g)].map(
        ([, method]) => method,
      ),
    );
    expect(storeCalls.size).toBeGreaterThan(10);
    // Optional calls (`store.method?.(…)`) are calls too: the checkpoint repair
    // raises its counter that way.
    expect(storeCalls).toContain('raiseStageCounter');
    expect([...storeCalls].filter((method) => !stageStore.has(method))).toEqual([]);
    const graphCalls = Object.keys(GRAPH_OPS).filter((name) =>
      new RegExp(`\\.${name}\\s*(?:\\?\\.\\s*)?\\(`).test(source),
    );
    expect(graphCalls.length).toBeGreaterThan(3);
    expect(graphCalls.filter((name) => !GRAPH_OPS[name].stageGrant)).toEqual([]);
  });

  it('is denied when the grant names another stage', async () => {
    const denials = serveEngineData();
    const token = await stageGrant({ ...LEG, stageId: 'application-design' });
    await runWithGatewayGrant(token, () => runStage({ ...payload, ...LEG }, runDeps())).catch(
      () => null,
    );
    expect(denials.length).toBeGreaterThan(0);
    expect(denials[0]).toMatchObject({ reason: expect.stringMatching(/mismatch/) });
  });
});

// native-prepare works from the execution row, and reads and writes it through
// engine-data under the invocation's grant. So the grant decides whether the
// command does anything: the runtime itself verifies no grant.
describe('native-prepare under the grant of its invocation', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const forged = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const COMMIT = 'c'.repeat(40);
  const grant = (scope = {}, key = privateKey) =>
    issueGatewayGrant(
      { mode: 'execution', ...IDS, ...scope },
      { keyId: 'kid', sign: async (m) => cryptoSign('sha256', m, key), now: () => Date.now() },
    );
  let meta;
  let denials;
  // The launch each record of the checkouts and of the install named.
  let preparedIn;
  let installedIn;
  let checkoutRepos;

  // The real store gateway in front of the one execution row.
  beforeEach(() => {
    meta = {
      ...IDS,
      engine: 'native',
      status: 'RUNNING',
      repos: ['acme/api'],
      branch: 'aidlc/i-1',
      gitProvider: 'github',
      nativeMethodology: { id: 'aidlc', settings: null },
      durableExecutionName: LAUNCH,
    };
    denials = [];
    preparedIn = [];
    installedIn = [];
    const store = {
      getExecution: async (executionId) => (executionId === meta.executionId ? meta : null),
      getStage: async () => null,
      recordNativeWorkspace: async ({ repos, ifDurableExecutionName }) => {
        preparedIn.push(ifDurableExecutionName);
        meta = { ...meta, nativeWorkspace: { repos, preparedAt: 'T' } };
        return meta;
      },
      recordNativeInstall: async ({ install, ifDurableExecutionName }) => {
        installedIn.push(ifDurableExecutionName);
        meta = { ...meta, nativeInstall: { ...install, installedAt: 'T' } };
        return meta;
      },
    };
    const storeGateway = createStoreGateway({
      verifyGrant: (token) => verifyGatewayGrant(token, { publicKeyFor: async () => publicKey }),
      createStore: () => store,
      audit: (record) => record.decision === 'deny' && denials.push(record),
    });
    engineDataGateway = { handles: (op) => op.startsWith('store.'), handle: storeGateway };
    checkoutRepos = vi.fn(async ({ repos, workspaceDir }) => {
      const out = [];
      for (const repo of repos) {
        const targetDir = path.join(workspaceDir, repo);
        await mkdir(path.join(targetDir, '.git'), { recursive: true });
        out.push({ repo, targetDir, cloned: true, branchOk: true });
      }
      return out;
    });
  });

  // The host's install with an adapter that fetches and runs nothing: what is
  // looked at here is the record, which goes through engine-data as well.
  const SOURCE = { repository: 'https://example.com/acme/method', ref: COMMIT };
  const adapter = async (_context, host) => ({
    version: '1.0.0',
    sources: [await host.resolve(SOURCE)],
  });
  const prepare = () =>
    nativePrepare(IDS, {
      store: containerDeps().store,
      install: (context) =>
        installMethodology(context, {
          store: containerDeps().store,
          adapter: () => adapter,
          root: workspace,
        }),
      checkoutRepos,
      // A fresh checkout: on the intent branch, at one commit.
      git: async (_command, [subcommand]) => ({
        code: 0,
        stdout: subcommand === 'symbolic-ref' ? `refs/heads/${meta.branch}\n` : `${COMMIT}\n`,
        stderr: '',
      }),
      // The storage of this test is the temporary directory of the suite.
      root: workspace,
      storageAvailable: async () => true,
      enterScope: (_ids, operation) => operation(),
    });
  const untouched = async () => {
    expect(checkoutRepos).not.toHaveBeenCalled();
    expect(meta.nativeWorkspace).toBeUndefined();
    expect(await readdir(workspace)).toEqual([]);
  };

  it('reads the execution and records the start commits and the install through engine-data alone', async () => {
    const result = await runWithGatewayGrant(await grant(), prepare);
    const installed = {
      id: 'aidlc',
      version: '1.0.0',
      sources: [{ repository: SOURCE.repository, ref: null, commit: COMMIT }],
    };
    expect(result).toMatchObject({
      ok: true,
      repos: [{ repo: 'acme/api', startCommit: COMMIT }],
      reused: false,
      methodology: { ...installed, reused: false },
    });
    expect(opsCalled()).toEqual([
      'store.getExecution',
      'store.recordNativeWorkspace',
      'store.recordNativeInstall',
    ]);
    expect(meta.nativeWorkspace.repos).toEqual([{ repo: 'acme/api', startCommit: COMMIT }]);
    expect(meta.nativeInstall).toEqual({ ...installed, installedAt: 'T' });
    // The checkouts and the install name the launch that prepare read on the
    // row, and the gateway hands it to the store.
    expect(preparedIn).toEqual([LAUNCH]);
    expect(installedIn).toEqual([LAUNCH]);
    expect(denials).toEqual([]);
    expect(directCallCount()).toBe(0);
  });

  it('is refused without a grant, before engine-data is asked', async () => {
    expect(await prepare()).toEqual({
      ok: false,
      reason: 'execution_unavailable',
      detail: 'ENGINE_DATA_GRANT_MISSING',
    });
    expect(invocations).toEqual([]);
    await untouched();
  });

  it.each([
    ['a grant of another execution', () => grant({ intentId: 'i-2', executionId: 'i-2' })],
    ['a grant of another space', () => grant({ projectId: 'p-2' })],
    ['a grant that this deployment did not sign', () => grant({}, forged)],
    ['a token that is no grant', async () => 'not-a-grant'],
  ])('is refused with %s', async (_name, issue) => {
    const result = await runWithGatewayGrant(await issue(), prepare);
    expect(result).toMatchObject({ ok: false, reason: 'execution_unavailable' });
    expect(denials).toHaveLength(1);
    expect(opsCalled()).toEqual(['store.getExecution']);
    await untouched();
    expect(directCallCount()).toBe(0);
  });

  it('is refused for a platform execution, although the grant is its own', async () => {
    delete meta.engine;
    expect(await runWithGatewayGrant(await grant(), prepare)).toEqual({
      ok: false,
      reason: 'native_execution_required',
    });
    await untouched();
  });

  // A stage grant may read the execution, so the command gets as far as the
  // record. engine-data takes that from an execution grant only.
  it('cannot record under a stage grant', async () => {
    const token = await grant({
      mode: 'stage',
      stageId: 'requirements-analysis',
      orchestratorRunId: 'run-1',
      stageCallbackId: 'cb-1',
    });
    expect(await runWithGatewayGrant(token, prepare)).toMatchObject({
      ok: false,
      reason: 'native_record_failed',
    });
    expect(meta.nativeWorkspace).toBeUndefined();
    expect(denials).toEqual([expect.objectContaining({ reason: 'op_not_allowed' })]);
  });

  // The same for the record of the install, on a workspace whose checkouts an
  // execution grant recorded before.
  it('cannot record an install under a stage grant', async () => {
    meta = {
      ...meta,
      nativeWorkspace: { repos: [{ repo: 'acme/api', startCommit: COMMIT }], preparedAt: 'T' },
    };
    await mkdir(
      path.join(workspace, 'spaces', IDS.projectId, 'intents', IDS.intentId, 'acme/api/.git'),
      { recursive: true },
    );
    const token = await grant({
      mode: 'stage',
      stageId: 'requirements-analysis',
      orchestratorRunId: 'run-1',
      stageCallbackId: 'cb-1',
    });
    expect(await runWithGatewayGrant(token, prepare)).toMatchObject({
      ok: false,
      reason: 'native_methodology_record_failed',
    });
    expect(meta.nativeInstall).toBeUndefined();
    expect(denials).toEqual([expect.objectContaining({ reason: 'op_not_allowed' })]);
  });
});

// A turn of a native intent reads its execution row, records the conversation
// it starts, sends what the CLI says to the output of the intent and records
// the usage, all through engine-data under the invocation's grant. The CLI is
// a launch of the test's own, and the methodology an adapter of its own: what
// is looked at here is what reaches the store.
describe('native-turn under the grant of its invocation', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const forged = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const MODEL = 'us.anthropic.claude-sonnet-4-6';
  const invocationToken = ['fixture', 'bearer', 'token', '3d7a'].join('-');
  const grant = (scope = {}, key = privateKey) =>
    issueGatewayGrant(
      { mode: 'execution', ...IDS, ...scope },
      { keyId: 'kid', sign: async (m) => cryptoSign('sha256', m, key), now: () => Date.now() },
    );
  let meta;
  let denials;
  let outputs;
  let records;
  let run;

  // The real store gateway in front of the row of a prepared native execution.
  beforeEach(async () => {
    meta = {
      ...IDS,
      engine: 'native',
      status: 'RUNNING',
      title: 'Add a health endpoint',
      agentCli: 'claude',
      cliModels: { claude: MODEL },
      repos: ['acme/api'],
      branch: 'aidlc/i-1',
      gitProvider: 'github',
      nativeMethodology: { id: 'aidlc', settings: null },
      nativeWorkspace: { repos: [{ repo: 'acme/api', startCommit: 'c'.repeat(40) }] },
      nativeInstall: { id: 'aidlc', version: '1.0.0', sources: [] },
    };
    denials = [];
    outputs = [];
    records = [];
    const store = {
      getExecution: async (executionId) => (executionId === meta.executionId ? meta : null),
      getStage: async () => null,
      appendOutput: async (output) => {
        outputs.push(output);
        return { seq: outputs.length, timestamp: 'T' };
      },
      recordNativeConversation: async ({ conversation, samples = [], requestId }) => {
        records.push({ conversation, samples });
        meta = { ...meta, nativeConversation: { ...conversation, updatedAt: 'T' } };
        return samples.map((sample, index) => ({ ...sample, metricId: `${requestId}-${index}` }));
      },
    };
    const storeGateway = createStoreGateway({
      verifyGrant: (token) => verifyGatewayGrant(token, { publicKeyFor: async () => publicKey }),
      createStore: () => store,
      audit: (record) => record.decision === 'deny' && denials.push(record),
    });
    engineDataGateway = { handles: (op) => op.startsWith('store.'), handle: storeGateway };
    await mkdir(
      path.join(workspace, 'spaces', IDS.projectId, 'intents', IDS.intentId, 'acme/api/.git'),
      { recursive: true },
    );
    // What a run of Claude Code prints: its message, and a result with the
    // usage of the conversation so far.
    run = vi.fn(async ({ onStdout }) => {
      // The conversation is on the row before the CLI starts.
      expect(meta.nativeConversation).toMatchObject({ cli: 'claude', usageTotals: {} });
      const events = [
        { type: 'system', subtype: 'init', model: MODEL },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Which database?' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Which database?',
          modelUsage: { [MODEL]: { inputTokens: 10, outputTokens: 5 } },
        },
      ];
      onStdout(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
      return { exitCode: 0, stderrTail: '' };
    });
  });

  const adapter = async ({ project }, host) => {
    const said = await host.cli({ directory: project, input: 'go', conversation: 'new' });
    return { result: 'waiting', message: said.message };
  };
  const turn = () => {
    const { store, broadcast } = containerDeps();
    return nativeTurn(
      { ...IDS, turn: { kind: 'start' } },
      {
        store,
        broadcast,
        env: { AWS_BEARER_TOKEN_BEDROCK: invocationToken, AWS_REGION: 'us-east-1' },
        availableClis: ['claude'],
        adapter: () => adapter,
        run,
        // The storage of this test is the temporary directory of the suite.
        root: workspace,
        storageAvailable: async () => true,
        enterScope: (_ids, operation) => operation(),
      },
    );
  };
  const storeOps = () => opsCalled().filter((op) => op.startsWith('store.'));
  const nothingRecorded = () => {
    expect(run).not.toHaveBeenCalled();
    expect(records).toEqual([]);
    expect(outputs).toEqual([]);
    expect(meta.nativeConversation).toBeUndefined();
  };

  it('records its conversation, its output and its usage through engine-data alone', async () => {
    const result = await runWithGatewayGrant(await grant(), turn);
    expect(result).toEqual({
      ok: true,
      methodology: 'aidlc',
      result: 'waiting',
      message: 'Which database?',
    });
    expect(run).toHaveBeenCalledOnce();
    // One read of the row, then the new conversation before anything else.
    expect(storeOps().slice(0, 2)).toEqual([
      'store.getExecution',
      'store.recordNativeConversation',
    ]);
    expect(storeOps().toSorted()).toEqual([
      'store.appendOutput',
      'store.getExecution',
      'store.recordNativeConversation',
      'store.recordNativeConversation',
    ]);
    const sessionId = records[0].conversation.sessionId;
    expect(records).toEqual([
      { conversation: { cli: 'claude', sessionId, usageTotals: {} }, samples: [] },
      {
        conversation: {
          cli: 'claude',
          sessionId,
          usageTotals: { [MODEL]: { tokensInput: 10, tokensOutput: 5 } },
        },
        samples: [
          {
            metrics: { tokensInput: 10, tokensOutput: 5 },
            resolvedModel: MODEL,
            measured: true,
          },
        ],
      },
    ]);
    expect(meta.nativeConversation).toMatchObject({
      cli: 'claude',
      sessionId,
      usageTotals: { [MODEL]: { tokensInput: 10, tokensOutput: 5 } },
    });
    // Under no stage: the output of the intent.
    expect(outputs).toEqual([
      {
        executionId: 'i-1',
        stageInstanceId: null,
        unitSlug: null,
        sectionIndex: null,
        kind: 'stdout',
        content: 'Which database?',
        display: expect.anything(),
      },
    ]);
    expect(denials).toEqual([]);
    expect(functionsCalled()).toEqual(['engine-data']);
    expect(directCallCount()).toBe(0);
  });

  it('is refused without a grant, before engine-data is asked', async () => {
    expect(await turn()).toEqual({
      ok: false,
      result: 'failed',
      reason: 'execution_unavailable',
      detail: 'ENGINE_DATA_GRANT_MISSING',
    });
    expect(invocations).toEqual([]);
    nothingRecorded();
  });

  it.each([
    ['a grant of another execution', () => grant({ intentId: 'i-2', executionId: 'i-2' })],
    ['a grant of another space', () => grant({ projectId: 'p-2' })],
    ['a grant that this deployment did not sign', () => grant({}, forged)],
    ['a token that is no grant', async () => 'not-a-grant'],
  ])('is refused with %s', async (_name, issue) => {
    const result = await runWithGatewayGrant(await issue(), turn);
    expect(result).toMatchObject({ ok: false, result: 'failed', reason: 'execution_unavailable' });
    expect(denials).toHaveLength(1);
    expect(opsCalled()).toEqual(['store.getExecution']);
    nothingRecorded();
    expect(directCallCount()).toBe(0);
  });

  // A stage grant may read the execution, so the command gets as far as the
  // record of the conversation. engine-data takes that from an execution
  // grant only, and no CLI starts without it.
  it('records nothing and starts no CLI under a stage grant', async () => {
    const token = await grant({
      mode: 'stage',
      stageId: 'requirements-analysis',
      orchestratorRunId: 'run-1',
      stageCallbackId: 'cb-1',
    });
    expect(await runWithGatewayGrant(token, turn)).toMatchObject({
      ok: false,
      result: 'failed',
      reason: 'native_turn_failed',
    });
    expect(storeOps()).toEqual(['store.getExecution', 'store.recordNativeConversation']);
    expect(denials).toEqual([expect.objectContaining({ reason: 'op_not_allowed' })]);
    nothingRecorded();
    expect(directCallCount()).toBe(0);
  });
});
