import { normalizePrReviewPrompt, DEFAULT_PR_REVIEW_PROMPT } from '../shared/pr-review-policy.js';
import {
  readStageRoleEnforcement,
  writeStageRoleEnforcement,
} from '../shared/stage-role-enforcement.js';
import { discoverAgentModels } from '../shared/agent-model-discovery.js';
// Agents Lambda — v1 agent HISTORY (read-only) + shared admin/model plumbing.
//
// The v1 execution engine (ECS pool dispatch) was removed when v2 became the
// only runtime: v1 projects are read-only, no new v1 executions can start.
// What remains here:
//   - GET  /projects/{projectId}/agents        — sprint agent status (read;
//     lazily settles any non-terminal state left behind by the retired engine)
//   - GET  /projects/{projectId}/agents/tasks  — per-task agent statuses (read)
//   - GET  /agents/{taskId}                    — execution status/output (read)
//   - GET  /agents/{taskId}/questions          — recorded agent questions (read)
//   - GET  /agents/capabilities                — CLI/model discovery for the v2
//     model picker (a stored discovery of the AgentCore runtime, see
//     capabilities-store.js; a probe when there is none)
//   - `{ action: 'refresh-model-pricing' }`    — hourly schedule: rebuild the
//     model-pricing SSM table from the AWS Price List API
//   - `{ action: 'refresh-capabilities' }`     — read a capability discovery
//     again and store it: sent by this function for a stored one that is due
//     and after a credential was saved, and by a deployment for a new runtime
//     version, to fill the new key before the first reader
//   - GET/PUT /agents/settings                 — Admin CLI auth + model defaults
//     (SSM parameters consumed by the v2 AgentCore runtime and intents lambda)
//   - POST /agents/authentication-setup        — Admin setup steps of registered
//     authentication providers (authentication-settings-providers.js)
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  SSMClient,
  GetParameterCommand,
  GetParametersCommand,
  PutParameterCommand,
  DeleteParameterCommand,
} from '@aws-sdk/client-ssm';
import { BedrockClient, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock';
import { PricingClient, GetProductsCommand } from '@aws-sdk/client-pricing';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { LambdaClient } from '@aws-sdk/client-lambda';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { getUrlAndHeaders } from 'gremlin-aws-sigv4/lib/utils.js';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import { requirePlatformAdmin, isPlatformAdmin } from '../shared/authz.js';
import { normalizeCliModels, parseCliModels } from '../shared/cli-models.js';
import {
  disabledClisParameterName,
  normalizeDisabledClis,
  parseDisabledClis,
  readDisabledClis,
} from '../shared/agent-cli-availability.js';
import { normalizeTierModels, parseTierModels } from '../shared/tier-models.js';
import { validateMcpServersJson, extractSecretRefs } from '../shared/mcp-validator.js';
import { listMcpSecrets, putMcpSecrets } from '../shared/mcp-secrets-store.js';
import { getVal } from '../shared/trackers.js';
import { fetchMembershipRole } from '../shared/space-membership.js';
import {
  RUNTIME_MCP_GATEWAY_ONLY,
  RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
  RuntimeMcpPolicyError,
  assertDirectMcpConfigAllowed,
  assertMcpSecretWritesAllowed,
  gatewayOnlyMcp,
} from '../shared/runtime-mcp-policy.js';
import { listClaudeModels } from '../shared/bedrock-models.js';
import { PRICE_LIST_PROVIDERS, PRICE_LIST_SERVICE_CODE } from '../shared/model-pricing.js';
import { createModelCatalog, createModelPricing, runtimeLookups } from './model-catalog.js';
import { capabilitiesKey, createCapabilitiesStore } from './capabilities-store.js';
import { REFRESH_CAPABILITIES_ACTION, requestCapabilitiesRefresh } from './capabilities-refresh.js';
import {
  isEnvironmentResolutionError,
  resolveEnvironmentSnapshot,
} from '../shared/environment-snapshot.js';
import {
  resolveRuntimeTarget,
  runtimeSdkInput,
  runtimeTargetInput,
} from '../shared/runtime-target.js';
import { withDisposableSession } from '../shared/runtime-session.js';
import { createSessionCleanupStore } from '../shared/session-cleanup-store.js';
import {
  AGENT_CREDENTIAL_PROVIDERS,
  credentialProviderForCli,
  credentialSourcesFromBindings,
} from '../shared/agent-credentials.js';
import {
  readCredentialScopeStatusViaBroker,
  resolveEffectiveCredentialsViaBroker,
} from '../shared/agent-credential-metadata.js';
import { prepareAgentInvocation } from '../shared/agent-credential-service.js';
import {
  resolveInvocationSandbox,
  readSandboxSettings,
  sandboxSettingsView,
  writeSandboxSettings,
} from '../shared/sandbox-settings.js';
import { validateSandboxConfig } from '../shared/sandbox-config.js';
import { assertSandboxRuntime } from '../shared/agent-auth-runtime-capabilities.js';
import { issueMcpSecretVerificationGrant } from '../shared/mcp-secret-verification-grant.js';
import { createAuthenticationSettingsService } from './authentication-settings-service.js';
import {
  authorizeLegacyProjectRead,
  authorizeLegacySprintRead,
  fetchProjectIdForExecution,
} from '../shared/legacy-authz.js';
import { LANE_SYNC_POLICIES, normalizePlatformLaneSyncPolicy } from '../shared/lane-sync-policy.js';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
// Owner of the release of every one-shot probe session on an Instances
// runtime (shared/runtime-session.js withDisposableSession).
const sessionCleanupStore = createSessionCleanupStore({ ddb });
const ssm = new SSMClient({ region: process.env.AWS_REGION || 'us-east-1' });
// Model discovery must list the profiles of the region the CLIs invoke, and the
// price table is built for that region. Both clients retry a throttled or
// failed call up to three attempts in total.
const inferenceRegion = () => process.env.BEDROCK_REGION || process.env.AWS_REGION || 'us-east-1';
const bedrock = new BedrockClient({ region: inferenceRegion(), maxAttempts: 3 });
const agentcore = new BedrockAgentCoreClient({ region: process.env.AWS_REGION || 'us-east-1' });
// Sends this function its own `refresh-capabilities` events. A request waits
// for that send (a picker read, a credential save) and nothing depends on it,
// so it is one short attempt.
const lambda = new LambdaClient({
  maxAttempts: 1,
  requestHandler: { connectionTimeout: 2_000, requestTimeout: 3_000 },
});
const capabilitiesStore = createCapabilitiesStore({ ddb });
// The Bedrock gateway that API-key inference is sent to (Terraform bedrock_gateway_url). The
// credential views report it so a Bedrock key is entered and described as a gateway key.
const bedrockGatewayView = () =>
  process.env.BEDROCK_GATEWAY_URL ? { bedrockGatewayUrl: process.env.BEDROCK_GATEWAY_URL } : {};
// The AWS Price List API only serves us-east-1 / ap-south-1 — pin to the nearest.
const pricing = new PricingClient({
  region: (process.env.AWS_REGION || '').startsWith('ap-') ? 'ap-south-1' : 'us-east-1',
  maxAttempts: 3,
});

const logger = new Logger({ persistentKeys: { component: 'agents' } });
const traversal = gremlin.process.AnonymousTraversalSource.traversal;
const DriverRemoteConnection = gremlin.driver.DriverRemoteConnection;
const { cardinality } = gremlin.process;

const RUNTIME_MODEL_OVERRIDE = {
  kiro: true,
  claude: true,
  opencode: true,
  codex: true,
};
// The protected core runtime remains the target for global Admin discovery.
// Project-scoped probes resolve the project's published environment below.
const coreRuntimeTarget = () => runtimeTargetInput(null, process.env.AGENTCORE_RUNTIME_ARN || '');
// What a runtime target serves, for the key of a stored capability discovery
// (capabilities-store.js). The core runtime's version changes with every update
// of that runtime, image or configuration, and its default endpoint serves the
// newest one whatever revision the Standard environment has published; managed
// runtimes run under the same configuration. Any other target is also named by
// its environment revision. Null when the deployment does not pass the version:
// discoveries are then not stored.
const runtimeRevision = (target, revisionId = null) => {
  const version = process.env.CORE_RUNTIME_VERSION;
  if (!version) return null;
  const coreDefault =
    target.agentRuntimeArn === (process.env.AGENTCORE_RUNTIME_ARN || '') && !target.qualifier;
  if (coreDefault) return `core:${version}`;
  return revisionId ? `core:${version}/revision:${revisionId}` : null;
};
const PLATFORM_CREDENTIAL_BINDINGS = Object.fromEntries(
  AGENT_CREDENTIAL_PROVIDERS.map((provider) => [provider, { provider, source: 'platform' }]),
);

// Fetch the runtime's capabilities (installed + authed CLIs, Kiro model list) by
// invoking its `capabilities` command. Best-effort: returns null when no v2
// runtime is configured or the invoke fails, so the endpoint still returns
// Bedrock models + SSM auth state.
export const fetchRuntimeCapabilities = async (
  runtimeTarget = coreRuntimeTarget(),
  credentialBindings = PLATFORM_CREDENTIAL_BINDINGS,
  projectId = null,
) => {
  if (!runtimeTarget.agentRuntimeArn) return null;
  try {
    return await withDisposableSession(
      {
        client: agentcore,
        target: runtimeTarget,
        cleanupStore: sessionCleanupStore,
        source: 'capabilities-probe',
        context: { projectId },
      },
      (runtimeSessionId) =>
        probeRuntimeCapabilities({
          runtimeTarget: runtimeSdkInput(runtimeTarget),
          runtimeSessionId,
          credentialBindings,
          projectId,
        }),
    );
  } catch (e) {
    logger.error('[capabilities] runtime invoke failed', e);
    return null;
  }
};

const probeRuntimeCapabilities = async ({
  runtimeTarget,
  runtimeSessionId,
  credentialBindings,
  projectId,
}) => {
  const sandbox = await resolveInvocationSandbox({ payload: { projectId } });
  let runtimeCapabilities;
  if (
    sandbox.enabled ||
    Object.values(credentialBindings ?? {}).some((binding) => binding?.version === 2)
  ) {
    const probe = await agentcore.send(
      new InvokeAgentRuntimeCommand({
        ...runtimeTarget,
        runtimeSessionId,
        contentType: 'application/json',
        accept: 'application/json',
        payload: Buffer.from(JSON.stringify({ command: 'capabilities', agentSandbox: sandbox })),
      }),
    );
    runtimeCapabilities = JSON.parse(await probe.response.transformToString());
  }
  const { agentCredentialGrant } = await prepareAgentInvocation(
    {
      purpose: 'capabilities',
      projectId,
      credentialBindings,
      runtimeCapabilities,
    },
    {
      ssm,
      readSandbox: async () => sandbox,
      // This request already owns and probes the exact session it will use.
      qualifyRuntime: async () => runtimeCapabilities,
    },
  );
  const res = await agentcore.send(
    new InvokeAgentRuntimeCommand({
      ...runtimeTarget,
      runtimeSessionId,
      contentType: 'application/json',
      accept: 'application/json',
      payload: Buffer.from(
        JSON.stringify({
          command: 'capabilities',
          agentSandbox: sandbox,
          ...(credentialBindings ? { credentialBindings } : {}),
          ...(projectId ? { projectId } : {}),
          ...(agentCredentialGrant ? { agentCredentialGrant } : {}),
        }),
      ),
    }),
  );
  const text = res.response ? await res.response.transformToString() : '';
  return text ? JSON.parse(text) : null;
};

// Probe custom MCP servers by invoking the runtime's `verify-mcp` command IN the
// AgentCore container (the only place uvx/npx/etc. exist and the config's real
// egress applies). Forwards the two-tier config + tier-scoped just-typed secrets
// so the runtime resolves `${VAR}` refs (tier-bound, fail-closed) exactly as the
// real agent would. Returns the runtime's { results } | { error, issues }, or a
// { error } when no runtime is configured / the invoke fails. A fresh session
// per request; on Instances it is released right after the probe.
export const verifyMcpServers = async ({
  mcpServersByTier,
  projectId,
  unsavedSecrets,
  verificationGrant,
  runtimeTarget = coreRuntimeTarget(),
}) => {
  if (!runtimeTarget.agentRuntimeArn) {
    return { error: 'AgentCore runtime not configured' };
  }
  try {
    const text = await withDisposableSession(
      {
        client: agentcore,
        target: runtimeTarget,
        cleanupStore: sessionCleanupStore,
        source: 'verify-mcp',
        context: { projectId: projectId ?? null },
      },
      async (runtimeSessionId) => {
        const sandbox = await resolveInvocationSandbox({ payload: { projectId } });
        if (sandbox.enabled) {
          const probe = await agentcore.send(
            new InvokeAgentRuntimeCommand({
              ...runtimeSdkInput(runtimeTarget),
              runtimeSessionId,
              contentType: 'application/json',
              accept: 'application/json',
              payload: Buffer.from(
                JSON.stringify({ command: 'capabilities', agentSandbox: sandbox }),
              ),
            }),
          );
          assertSandboxRuntime(JSON.parse(await probe.response.transformToString()));
        }
        const res = await agentcore.send(
          new InvokeAgentRuntimeCommand({
            ...runtimeSdkInput(runtimeTarget),
            runtimeSessionId,
            contentType: 'application/json',
            accept: 'application/json',
            payload: Buffer.from(
              JSON.stringify({
                command: 'verify-mcp',
                agentSandbox: sandbox,
                mcpServersByTier,
                ...(projectId ? { projectId } : {}),
                ...(unsavedSecrets ? { unsavedSecrets } : {}),
                ...(verificationGrant ? { verificationGrant } : {}),
              }),
            ),
          }),
        );
        return res.response ? res.response.transformToString() : '';
      },
    );
    return text ? JSON.parse(text) : { error: 'Empty response from runtime' };
  } catch (e) {
    if (process.env.ENGINE_DATA_ENABLED === 'true') {
      logger.error('[verify-mcp] runtime invoke failed');
      return { error: 'MCP verification runtime invocation failed' };
    }
    logger.error('[verify-mcp] runtime invoke failed', e);
    return { error: `Runtime invoke failed: ${e.message}` };
  }
};

// Read the Admin global custom MCP servers from SSM as a parsed name-keyed
// OBJECT (refs-only; no secret values). Used to compute the surviving global
// servers for a PROJECT verify. Best-effort: any failure yields {}.
const fetchGlobalCustomMcpServers = async () => {
  const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
  if (!prefix) return {};
  try {
    const res = await ssm.send(
      new GetParametersCommand({ Names: [`${prefix}/custom-mcp-servers`], WithDecryption: true }),
    );
    const raw = res.Parameters?.[0]?.Value || '{}';
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

// Apply the Admin disabled-CLI set to a runtime CLI listing: a disabled CLI is
// reported with enabled=false and is never `available`, so pickers grey it out.
// Listing only — selection is enforced server-side in
// resolveSelectedAgentCredential, so a read failure here degrades to "none
// disabled" instead of failing the capabilities response.
const applyDisabledClis = async (clis) => {
  let disabledClis = [];
  try {
    disabledClis = await readDisabledClis(ssm, process.env.AGENT_SETTINGS_SSM_PREFIX || '');
  } catch (err) {
    logger.warn('[capabilities] disabled-clis read failed', { error: err?.message });
  }
  const marked = clis.map((cli) =>
    disabledClis.includes(cli.cli)
      ? { ...cli, enabled: false, available: false }
      : { ...cli, enabled: true },
  );
  return { disabledClis, clis: marked };
};

const getConnection = async () => {
  const host = process.env.NEPTUNE_ENDPOINT;
  const port = process.env.GREMLIN_PORT || '8182';
  const protocol = process.env.GREMLIN_PROTOCOL || 'wss';
  if (protocol !== 'wss') {
    return new DriverRemoteConnection(`${protocol}://${host}:${port}/gremlin`);
  }
  const region = process.env.AWS_REGION || 'us-east-1';
  const credentials = await fromNodeProviderChain()();
  credentials.region = region;
  const connInfo = getUrlAndHeaders(host, port, credentials, '/gremlin', protocol);
  return new DriverRemoteConnection(connInfo.url, { headers: connInfo.headers });
};

async function withNeptune(fn) {
  const conn = await getConnection();
  try {
    let g = traversal().withRemote(conn);
    if (process.env.GREMLIN_PARTITION) {
      g = g.withStrategies(
        new PartitionStrategy({
          partitionKey: '_partition',
          writePartition: process.env.GREMLIN_PARTITION,
          readPartitions: [process.env.GREMLIN_PARTITION],
        }),
      );
    }
    return await fn(g);
  } finally {
    await conn.close();
  }
}

// The runtime target of a published environment and what it serves.
const resolveEnvironmentRuntime = async (environmentId) => {
  const fallbackRuntimeArn = process.env.AGENTCORE_RUNTIME_ARN || '';
  const environment = await resolveEnvironmentSnapshot({
    ddb,
    tableName: process.env.ENVIRONMENT_REGISTRY_TABLE,
    environmentId,
    fallback: {
      runtimeArn: fallbackRuntimeArn,
      compatibilityVersion: process.env.RUNTIME_COMPATIBILITY_VERSION || '1',
    },
  });
  // SDK-shaped, plus the capacity provider on Instances so probes against it
  // get a cleanup owner (callers pass runtimeSdkInput(target) to the SDK).
  const { capacityProviderArn } = resolveRuntimeTarget({ environment }, fallbackRuntimeArn);
  const runtimeTarget = {
    ...runtimeTargetInput({ environment }, fallbackRuntimeArn),
    ...(capacityProviderArn ? { capacityProviderArn } : {}),
  };
  return { runtimeTarget, runtimeRevision: runtimeRevision(runtimeTarget, environment.revisionId) };
};

const resolveProjectRuntime = async (g, projectId) => {
  const result = await g.V().has('Project', 'id', projectId).valueMap('environment_id').next();
  if (result.done) return null;
  return resolveEnvironmentRuntime(getVal(result.value, 'environment_id') || 'standard');
};

export const resolveProjectRuntimeTarget = async (g, projectId) =>
  (await resolveProjectRuntime(g, projectId))?.runtimeTarget ?? null;

const projectRuntimeAccess = async (event, projectId, { requireEditor = false } = {}) => {
  const userId = event.requestContext?.authorizer?.claims?.sub;
  if (!userId) return { denied: true, statusCode: 401, error: 'Unauthorized' };

  return withNeptune(async (g) => {
    // The membership and the project's runtime are read at the same time; the
    // runtime, and any failure to resolve it, only counts for a member.
    const [role, resolved] = await Promise.all([
      fetchMembershipRole(g, projectId, userId),
      resolveProjectRuntime(g, projectId).then(
        (runtime) => ({ runtime }),
        (error) => ({ error }),
      ),
    ]);
    if (!role) return { denied: true, statusCode: 403, error: 'Not a project member' };
    if (requireEditor && role !== 'owner') {
      return {
        denied: true,
        statusCode: 403,
        error: 'Only project owners can verify MCP servers',
      };
    }
    if (resolved.error) throw resolved.error;
    if (!resolved.runtime) {
      return { denied: true, statusCode: 404, error: 'Project not found' };
    }
    return resolved.runtime;
  });
};

const authorizeExecutionRead = async (event, storedProjectId, executionIds) =>
  withNeptune(async (g) => {
    const projectId =
      storedProjectId || (await fetchProjectIdForExecution(g, executionIds.filter(Boolean)));
    if (!projectId) {
      return { denied: true, statusCode: 404, error: 'Agent execution not found' };
    }
    return authorizeLegacyProjectRead(g, event, projectId);
  });

const PUBLIC_AGENT_QUESTION_FIELDS = [
  'questionId',
  'agentTaskId',
  'questions',
  'status',
  'structuredAnswer',
  'answeredBy',
  'answeredByName',
  'answeredAt',
  'createdAt',
];

const publicAgentQuestion = (item) =>
  Object.fromEntries(
    PUBLIC_AGENT_QUESTION_FIELDS.filter((field) =>
      Object.prototype.hasOwnProperty.call(item, field),
    ).map((field) => [field, item[field]]),
  );

function modelPricingPath() {
  const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
  return prefix ? `${prefix}/model-pricing` : '';
}

// Fetch the on-demand token SKUs of the inference region from the AWS Price List
// API, one paginated query per provider. Returns the flat PriceList array the
// shared parser expects; any failed page fails the whole fetch, so a partial
// result is never turned into a price table.
async function fetchBedrockProducts() {
  const products = [];
  for (const provider of PRICE_LIST_PROVIDERS) {
    let token;
    do {
      const res = await pricing.send(
        new GetProductsCommand({
          ServiceCode: PRICE_LIST_SERVICE_CODE,
          Filters: [
            { Type: 'TERM_MATCH', Field: 'provider', Value: provider },
            { Type: 'TERM_MATCH', Field: 'regionCode', Value: inferenceRegion() },
            { Type: 'TERM_MATCH', Field: 'feature', Value: 'On-demand Inference' },
          ],
          NextToken: token,
        }),
      );
      products.push(...(res.PriceList ?? []));
      token = res.NextToken;
    } while (token);
  }
  return products;
}

// The SSM price table the intents lambda reads. Refreshed by the hourly
// schedule (`refresh-model-pricing`); a picker starts a refresh only while no
// table exists (pickerPrices). Best-effort: a failed refresh keeps the stored
// table. Intelligent-Tiering lets the parameter outgrow the 4 KB standard size
// without a deployment change.
const modelPricing = createModelPricing({
  region: inferenceRegion(),
  getProducts: fetchBedrockProducts,
  readTable: async () => {
    const path = modelPricingPath();
    if (!path) return null;
    try {
      const res = await ssm.send(new GetParameterCommand({ Name: path }));
      return res.Parameter?.Value ?? null;
    } catch (error) {
      if (error?.name === 'ParameterNotFound') return null;
      throw error;
    }
  },
  writeTable: async (value) => {
    const path = modelPricingPath();
    if (!path) throw new Error('AGENT_SETTINGS_SSM_PREFIX is not set');
    await ssm.send(
      new PutParameterCommand({
        Name: path,
        Value: value,
        Type: 'String',
        Tier: 'Intelligent-Tiering',
        Overwrite: true,
      }),
    );
  },
  logger,
});

const modelCatalog = createModelCatalog({ logger });

// Claude / OpenCode models with API keys: every page of the region's inference
// profiles (one page holds 100, and a region can list more).
const loadKeyClaudeModels = () =>
  modelCatalog.claudeModels(async () => {
    const summaries = [];
    let nextToken;
    do {
      const out = await bedrock.send(
        new ListInferenceProfilesCommand({ maxResults: 100, ...(nextToken ? { nextToken } : {}) }),
      );
      summaries.push(...(out.inferenceProfileSummaries ?? []));
      nextToken = out.nextToken;
    } while (nextToken);
    return listClaudeModels({
      region: inferenceRegion(),
      listInferenceProfiles: async () => summaries,
    });
  });

// One capability discovery: the runtime probe and, when this Lambda lists the
// Claude models itself (API keys), that list. `keyClaude` stays null when the
// list is the runtime's or no models were asked for.
const discoverCapabilities = async ({
  runtimeTarget,
  credentialBindings,
  projectId = null,
  withModels = true,
}) => {
  let keyClaude = null;
  const { runtimeCaps } = await discoverAgentModels({
    credentialBindings,
    withModels,
    loadKeyModels: async () => {
      keyClaude = await loadKeyClaudeModels();
      return keyClaude.models ?? [];
    },
    loadRuntimeCapabilities: () =>
      fetchRuntimeCapabilities(runtimeTarget, credentialBindings, projectId),
  });
  return { runtimeCaps, keyClaude };
};

// The model list lookups of a discovery (model-catalog.js). `keyClaude` is the
// Claude list where this Lambda reads it; a lookup that failed offers the list
// an earlier discovery had for it (`kept`, see storeDiscovery).
const discoveryLookups = ({ runtimeCaps, keyClaude, kept = {} }) => {
  const lookups = runtimeLookups(runtimeCaps);
  if (keyClaude) lookups.claude = keyClaude;
  for (const [cli, models] of Object.entries(kept)) {
    if (lookups[cli]?.ok === false) lookups[cli] = { ...lookups[cli], stale: models };
  }
  return lookups;
};

// The CLIs of a runtime answer whose installed check failed in the runtime
// (agentcore cli/discover.js): the probe could not tell whether its image has
// them, so their entries say nothing about it.
const cliEntries = (runtimeCaps) => (Array.isArray(runtimeCaps?.clis) ? runtimeCaps.clis : []);
const failedCliChecks = (runtimeCaps) =>
  cliEntries(runtimeCaps).filter((cli) => cli?.checkFailed === true);

// False for a discovery with a failed lookup or a failed CLI check, which is
// stored for a shorter time. A runtime that offers no Codex catalogue at all
// has answered.
const discoveryComplete = (discovery) => {
  const { claude, kiro, codex } = discoveryLookups(discovery);
  return (
    claude.ok &&
    kiro.ok &&
    (codex.ok || codex.absent === true) &&
    failedCliChecks(discovery.runtimeCaps).length === 0
  );
};

// What the stored discovery offers for the lookups that failed in a new one:
// its own answer, or the list it had kept itself.
const keptLists = (discovery, stored) => {
  if (!stored) return {};
  const before = discoveryLookups(stored);
  return Object.fromEntries(
    Object.entries(discoveryLookups(discovery))
      .filter(([, lookup]) => !lookup.ok && !lookup.absent)
      .map(([cli]) => [cli, before[cli].ok ? before[cli].models : before[cli].stale])
      .filter(([, models]) => models),
  );
};

// The runtime answer with, for each CLI whose installed check failed, the entry
// the stored discovery has from a check that answered. Both were made for one
// key, so on the same runtime version and with the same credentials.
const withKeptCliChecks = (runtimeCaps, stored) => {
  const answered = new Map(
    cliEntries(stored)
      .filter((cli) => !cli?.checkFailed)
      .map((cli) => [cli.cli, cli]),
  );
  if (failedCliChecks(runtimeCaps).every((cli) => !answered.has(cli.cli))) return runtimeCaps;
  return {
    ...runtimeCaps,
    clis: runtimeCaps.clis.map((cli) => (cli?.checkFailed && answered.get(cli.cli)) || cli),
  };
};

// Best-effort. A probe that got no answer from the runtime says nothing about
// it and is not stored, so the next request asks again.
//
// A discovery with a failed lookup or CLI check must not take away what the
// one it replaces had: every container answers from this record. It keeps the
// stored list for a failed lookup (`kept`, reported as `cached`) and the stored
// entry for a CLI whose check failed, takes everything else from the new
// probe, and is read again after the shorter age.
const storeDiscovery = async (key, { runtimeCaps, keyClaude }) => {
  if (!runtimeCaps) return false;
  const discovery = {
    runtimeCaps,
    // `stale` is the last list this container read; it is not part of the answer.
    keyClaude: keyClaude && (keyClaude.ok ? keyClaude : { ok: false }),
  };
  try {
    const complete = discoveryComplete(discovery);
    if (!complete) {
      const stored = (await capabilitiesStore.read(key))?.discovery;
      const kept = keptLists(discovery, stored);
      if (Object.keys(kept).length > 0) discovery.kept = kept;
      discovery.runtimeCaps = withKeptCliChecks(runtimeCaps, stored?.runtimeCaps);
    }
    await capabilitiesStore.save(key, discovery, { complete });
    return true;
  } catch (error) {
    logger.warn('[capabilities] discovery could not be stored', { error: error?.message });
    return false;
  }
};

// The sandbox policy a probe would run under, or null when it cannot be read.
const currentSandbox = (projectId = null) =>
  resolveInvocationSandbox({ payload: { projectId } }).catch(() => null);

// The key a discovery is stored under, or null when one of its inputs has no
// known revision (capabilities-store.js); the caller then probes.
const discoveryKey = async ({
  runtimeTarget,
  runtimeRevision: revision,
  credentialBindings,
  revisions,
  projectId = null,
  sandbox,
}) => {
  if (!process.env.V2_PROCESS_TABLE) return null;
  const { key, reason } = capabilitiesKey({
    runtime: { ...runtimeSdkInput(runtimeTarget), revision },
    credentialBindings,
    revisions,
    sandbox: await sandbox,
    region: inferenceRegion(),
    projectId,
  });
  if (!key) logger.info('[capabilities] discovery is not stored', { reason });
  return key ?? null;
};

// Ask this function to read a discovery again in an invocation of its own.
// `scope` names whose discovery it is ({ projectId?, userId? }); the runtime,
// the credentials and the key are resolved again by that invocation
// (refreshRequestFor), never taken from the event.
const startCapabilitiesRefresh = (scope) =>
  requestCapabilitiesRefresh(lambda, process.env.AWS_LAMBDA_FUNCTION_NAME, scope);

// Start the background read that is due for a stored discovery. True while one
// is running, whichever request started it.
const refreshStoredDiscovery = async (key, record, scope) => {
  try {
    if (!(await capabilitiesStore.claimRefresh(key, record))) return true;
    await startCapabilitiesRefresh(scope);
    return true;
  } catch (error) {
    logger.warn('[capabilities] background read could not be started', { error: error?.message });
    await capabilitiesStore.releaseRefresh(key).catch(() => {});
    return false;
  }
};

// The discovery for one runtime and set of bindings, whether it is being read
// again, and the key it is stored under (null when it cannot be stored). The
// stored one is returned as it is: what the platform can change is in its key,
// and only the model catalogues outside the platform can be newer than it.
// Without a key, or when the store fails, this is the probe every request made
// before discoveries were stored. `scope` is whose runtime and credentials
// these are, for the background read (startCapabilitiesRefresh).
const capabilityDiscovery = async ({
  runtimeTarget,
  runtimeRevision: revision,
  credentialBindings,
  revisions,
  projectId = null,
  withModels,
  sandbox,
  scope,
}) => {
  const request = { runtimeTarget, credentialBindings, projectId };
  const probe = async (key = null) => ({
    discovery: await discoverCapabilities({ ...request, withModels }),
    refreshing: false,
    key,
  });
  const key = await discoveryKey({
    runtimeTarget,
    runtimeRevision: revision,
    credentialBindings,
    revisions,
    projectId,
    sandbox,
  });
  if (!key) return probe();
  let record;
  try {
    record = await capabilitiesStore.read(key);
  } catch (error) {
    logger.warn('[capabilities] stored discovery could not be read', { error: error?.message });
    return probe(key);
  }
  if (!record) {
    // Stored with the model lists whatever this request asked for.
    const discovery = await discoverCapabilities(request);
    await storeDiscovery(key, discovery);
    return { discovery, refreshing: false, key };
  }
  return {
    discovery: record.discovery,
    refreshing: capabilitiesStore.due(record)
      ? await refreshStoredDiscovery(key, record, scope)
      : record.refreshing,
    key,
  };
};

// The price resolver over the stored table. The hourly schedule keeps the
// table current; a picker starts a refresh, without waiting for it, only while
// there is no table at all (a new deployment before the first scheduled run).
const pickerPrices = async () => {
  const priceFor = await modelPricing.priceResolver();
  if (!modelPricing.hasTable()) modelPricing.refresh().catch(() => {});
  return priceFor;
};

// The `models` block of a capabilities response, built from a discovery and
// the price table already stored.
//
// A failed lookup falls back to the list this container read before for the
// same discovery key (model-catalog.js), so never to one read before a key was
// saved or the runtime changed. A discovery that cannot be stored has no key
// and is told apart by its runtime, space, user and bindings, as it was before
// discoveries were stored.
const assembleModels = ({
  discovery,
  priceFor,
  key,
  runtimeTarget,
  projectId,
  userId,
  credentialBindings,
}) => {
  const models = modelCatalog.assemble({
    key:
      key ??
      JSON.stringify([
        runtimeTarget?.agentRuntimeArn ?? null,
        projectId ?? null,
        userId ?? null,
        credentialBindings,
      ]),
    ...discoveryLookups(discovery),
    priceFor,
  });
  const failed = Object.entries(models.sources).filter(
    ([, source]) => source === 'error' || source === 'cached',
  );
  if (failed.length > 0) {
    logger.warn('[capabilities] model list lookup failed', { sources: Object.fromEntries(failed) });
  }
  return models;
};

// What a capabilities response is built from: the runtime's answer, with
// `withModels` the `models` block, and whether the discovery is being read
// again in the background. `scope` is what the runtime and the credentials
// were resolved for: a member of a space, or nothing for the platform's.
const capabilitiesFor = async ({
  runtimeTarget,
  runtimeRevision: revision,
  credentialBindings,
  revisions = {},
  projectId = null,
  userId = null,
  withModels,
  sandbox = currentSandbox(projectId),
  scope = {},
}) => {
  const [{ discovery, refreshing, key }, priceFor] = await Promise.all([
    capabilityDiscovery({
      runtimeTarget,
      runtimeRevision: revision,
      credentialBindings,
      revisions,
      projectId,
      withModels,
      sandbox,
      scope,
    }),
    withModels ? pickerPrices() : null,
  ]);
  return {
    runtimeCaps: discovery.runtimeCaps,
    refreshing,
    ...(withModels
      ? {
          models: assembleModels({
            discovery,
            priceFor,
            key,
            runtimeTarget,
            projectId,
            userId,
            credentialBindings,
          }),
        }
      : {}),
  };
};

// The runtime, bindings and key of the discovery a scope leads to now: a
// member's on their space's runtime, or a user's or the platform's on the core
// runtime. These are the lookups a capabilities request makes for that scope,
// so a refresh stores under the key the next such request reads.
//
// Like that request, it uses a user's own credentials in a space only for a
// member of the space. For anyone else the scope is the space's alone, whoever
// sent the event: a personal key is never leased into the runtime of a space
// its owner does not belong to.
const refreshRequestFor = async ({ projectId = null, userId = null }) => {
  const [runtime, member] = projectId
    ? await withNeptune((g) =>
        Promise.all([
          resolveProjectRuntime(g, projectId),
          userId ? fetchMembershipRole(g, projectId, userId).then(Boolean) : false,
        ]),
      )
    : [
        {
          runtimeTarget: coreRuntimeTarget(),
          runtimeRevision: runtimeRevision(coreRuntimeTarget()),
        },
        true,
      ];
  if (!runtime) return null;
  const { bindings: credentialBindings, revisions } = await resolveEffectiveCredentialsViaBroker({
    providers: AGENT_CREDENTIAL_PROVIDERS,
    reserve: false,
    ...(projectId ? { projectId } : {}),
    ...(userId && member ? { userId } : {}),
  });
  const key = await discoveryKey({
    ...runtime,
    credentialBindings,
    revisions,
    projectId,
    sandbox: currentSandbox(projectId),
  });
  return { key, runtimeTarget: runtime.runtimeTarget, credentialBindings, projectId };
};

// The scope a `refresh-capabilities` event names, or null when it is not one.
// Only these two identifiers are taken from an event.
const absentOrIdentifier = (value) => value == null || (typeof value === 'string' && value !== '');
const refreshScope = ({ projectId, userId }) => {
  if (!absentOrIdentifier(projectId) || !absentOrIdentifier(userId)) return null;
  return { ...(projectId ? { projectId } : {}), ...(userId ? { userId } : {}) };
};

// `{ action: 'refresh-capabilities' }`: probe once and store the discovery.
//   { projectId?, userId? } — the discovery of that scope (refreshRequestFor):
//       a stored one that is due, sent by the request that found it, or the
//       one a saved credential or a new runtime version leads to;
//   { ..., defer: true }    — a deployment: only queue the read, so a runtime
//       that is slow to start its first session cannot fail the apply.
// The event says whose discovery to read and nothing about it: the runtime,
// the credentials and the key are resolved here, as for a request, so a
// payload cannot name them.
// Never throws: a failed read leaves what is stored, and the next due request
// starts another.
const refreshCapabilities = async (event) => {
  try {
    const scope = refreshScope(event);
    if (!scope) return { refreshed: false };
    if (event.defer === true) {
      await startCapabilitiesRefresh(scope);
      return { queued: true };
    }
    const request = await refreshRequestFor(scope);
    if (!request?.key) return { refreshed: false };
    return { refreshed: await storeDiscovery(request.key, await discoverCapabilities(request)) };
  } catch (error) {
    logger.error('[capabilities] refresh failed', error);
    return { refreshed: false };
  }
};

// After a credential was saved its revision is new, and so is the key of every
// discovery made with it. Fill the one the saver is most likely to read next,
// so that read finds it. Best-effort: without it the first reader probes.
const fillCapabilitiesAfterSave = async (input, context) => {
  if (!process.env.V2_PROCESS_TABLE || input?.reviewAction === 'preview') return;
  try {
    await startCapabilitiesRefresh(context);
  } catch (error) {
    logger.warn('[capabilities] fill after a credential save was not started', {
      error: error?.message,
    });
  }
};

const authenticationSettings = () =>
  createAuthenticationSettingsService({
    ddb,
    ssm,
    withNeptune,
    agentcore,
    logger,
    resolveTarget: (projectId) => withNeptune((g) => resolveProjectRuntimeTarget(g, projectId)),
    sessionCleanupStore,
  });
const authenticationView = (request) => authenticationSettings().authenticationView(request);
const reviewedCredentialUpdate = (request) =>
  authenticationSettings().reviewedCredentialUpdate(request);
const authChangeResponse = (response, error) =>
  response(
    error.code?.startsWith('AGENT_AUTH_') ? (error.code === 'AGENT_AUTH_INVALID' ? 400 : 409) : 500,
    {
      error: error.code?.startsWith('AGENT_AUTH_')
        ? error.message
        : 'Failed to apply credential change; retry the same review',
      code: error.code?.startsWith('AGENT_AUTH_') ? error.code : 'AGENT_AUTH_WRITE_FAILED',
    },
  );

// --- Handler ---

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  logger.resetKeys();
  logSafeEventIfEnabled(logger, event);
  // Hourly EventBridge schedule (terraform: agents_model_pricing_refresh).
  if (event?.action === 'refresh-model-pricing') {
    return { refreshed: await modelPricing.refresh({ force: true }) };
  }
  if (event?.action === REFRESH_CAPABILITIES_ACTION) return refreshCapabilities(event);
  const response = buildResponse(event);
  const { httpMethod, path = '', pathParameters, body } = event;
  const projectId = pathParameters?.projectId;
  const taskId = pathParameters?.taskId ? decodeURIComponent(pathParameters.taskId) : null;
  const credentialUserId = event.requestContext?.authorizer?.claims?.sub || '';
  const actor = { userId: credentialUserId, platformAdmin: isPlatformAdmin(event) };
  logger.appendKeys({
    ...(projectId && { projectId }),
    ...(taskId && { taskId }),
    ...(credentialUserId && { userId: credentialUserId }),
  });

  try {
    // POST /agents/authentication-setup — provider setup steps (defaults, generated
    // documents, connection checks), selected by the body's mode and action.
    if (httpMethod === 'POST' && path.endsWith('/agents/authentication-setup')) {
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
      let input;
      try {
        input = JSON.parse(body || '{}');
      } catch {
        return response(400, { error: 'Invalid JSON body' });
      }
      if (!input || typeof input !== 'object' || Array.isArray(input))
        return response(400, { error: 'Invalid authentication setup request' });
      const result = await authenticationSettings().providerAction(input, actor);
      return response(result.statusCode, result.body);
    }

    // ===== HIERARCHICAL AGENT CREDENTIALS =====

    // GET/PUT /users/me/agent-credentials — the authenticated user's personal
    // credentials. The user id always comes from Cognito claims, never input.
    if (path.endsWith('/users/me/agent-credentials')) {
      if (!credentialUserId) return response(401, { error: 'Unauthorized' });
      if (httpMethod === 'GET') {
        try {
          const status = await readCredentialScopeStatusViaBroker({
            source: 'user',
            userId: credentialUserId,
          });
          return response(200, {
            ...status,
            ...bedrockGatewayView(),
            ...(process.env.V2_PROCESS_TABLE
              ? {
                  authentication: await authenticationView({
                    source: 'user',
                    userId: credentialUserId,
                    scopeStatus: status,
                    actor,
                  }),
                }
              : {}),
          });
        } catch (error) {
          logger.error('[user agent credentials] GET failed', error);
          return response(500, { error: 'Failed to load personal agent credentials' });
        }
      }
      if (httpMethod === 'PUT') {
        let input;
        try {
          input = JSON.parse(body || '{}');
        } catch {
          return response(400, { error: 'Invalid JSON body' });
        }
        try {
          const saved = await reviewedCredentialUpdate({
            input,
            source: 'user',
            userId: credentialUserId,
            actorId: credentialUserId,
          });
          await fillCapabilitiesAfterSave(input, { userId: credentialUserId });
          return response(200, saved);
        } catch (error) {
          logger.error('[user agent credentials] PUT failed', {
            code: error.code?.startsWith('AGENT_AUTH_') ? error.code : 'AGENT_AUTH_WRITE_FAILED',
          });
          return authChangeResponse(response, error);
        }
      }
      return response(405, { error: 'Method not allowed' });
    }

    // GET/PUT /projects/{projectId}/agent-credentials — space credentials.
    // Owners/admins may inspect set-state and rotate/clear; values never return.
    if (projectId && path.endsWith('/agent-credentials')) {
      if (!credentialUserId) return response(401, { error: 'Unauthorized' });
      const role = await withNeptune((g) => fetchMembershipRole(g, projectId, credentialUserId));
      if (role !== 'owner' && !isPlatformAdmin(event)) {
        return response(403, {
          error: 'Only space owners can manage agent credentials',
        });
      }
      if (httpMethod === 'GET') {
        try {
          const [space, platformFallback] = await Promise.all([
            readCredentialScopeStatusViaBroker({
              source: 'space',
              projectId,
            }),
            readCredentialScopeStatusViaBroker({
              source: 'platform',
            }),
          ]);
          return response(200, {
            ...space,
            platformFallback,
            ...bedrockGatewayView(),
            ...(process.env.V2_PROCESS_TABLE
              ? {
                  authentication: await authenticationView({
                    source: 'space',
                    projectId,
                    scopeStatus: space,
                    actor,
                  }),
                }
              : {}),
          });
        } catch (error) {
          logger.error('[space agent credentials] GET failed', error);
          return response(500, { error: 'Failed to load space agent credentials' });
        }
      }
      if (httpMethod === 'PUT') {
        let input;
        try {
          input = JSON.parse(body || '{}');
        } catch {
          return response(400, { error: 'Invalid JSON body' });
        }
        try {
          const saved = await reviewedCredentialUpdate({
            input,
            source: 'space',
            projectId,
            actorId: credentialUserId,
          });
          // A platform admin may save a space's keys without belonging to
          // it; the discovery to fill is then the space's, not theirs.
          await fillCapabilitiesAfterSave(
            input,
            role ? { projectId, userId: credentialUserId } : { projectId },
          );
          return response(200, saved);
        } catch (error) {
          logger.error('[space agent credentials] PUT failed', {
            code: error.code?.startsWith('AGENT_AUTH_') ? error.code : 'AGENT_AUTH_WRITE_FAILED',
          });
          return authChangeResponse(response, error);
        }
      }
      return response(405, { error: 'Method not allowed' });
    }

    // GET /projects/{projectId}/agent-capabilities — installed runtime CLIs
    // intersected with this member's effective user > space > platform keys.
    if (projectId && httpMethod === 'GET' && path.endsWith('/agent-capabilities')) {
      // The sandbox policy is a platform setting, so it is read while the
      // membership check runs. The effective credentials are read from the
      // space's and the caller's stored keys, so only for a member.
      const sandbox = currentSandbox(projectId);
      const access = await projectRuntimeAccess(event, projectId);
      if (access.denied) return response(access.statusCode, { error: access.error });
      let credentialBindings;
      let revisions;
      try {
        ({ bindings: credentialBindings, revisions } = await resolveEffectiveCredentialsViaBroker({
          providers: AGENT_CREDENTIAL_PROVIDERS,
          reserve: false,
          projectId,
          userId: credentialUserId,
        }));
      } catch (error) {
        logger.error('[effective agent credentials] resolve failed', error);
        return response(500, { error: 'Failed to resolve agent credentials' });
      }
      const withModels = event.queryStringParameters?.models === '1';
      const { models, runtimeCaps, refreshing } = await capabilitiesFor({
        runtimeTarget: access.runtimeTarget,
        runtimeRevision: access.runtimeRevision,
        credentialBindings,
        revisions,
        projectId,
        userId: credentialUserId,
        withModels,
        sandbox,
        scope: { projectId, userId: credentialUserId },
      });
      const credentialSources = credentialSourcesFromBindings(credentialBindings);
      const { disabledClis, clis: runtimeClis } = await applyDisabledClis(
        (runtimeCaps?.clis ?? []).map((cli) => ({
          ...cli,
          credentialSource: credentialSources[credentialProviderForCli(cli.cli)] ?? null,
        })),
      );
      const available = runtimeClis.filter((cli) => cli.available).map((cli) => cli.cli);
      return response(200, {
        available,
        runtimeModelOverride: RUNTIME_MODEL_OVERRIDE,
        runtimeClis,
        credentialSources,
        disabledClis,
        ...(withModels ? { models } : {}),
        // The model lists are older than their maximum age and are being read
        // again; CLI availability above does not depend on that.
        ...(refreshing ? { refreshing: true } : {}),
      });
    }

    // ===== AGENT SETTINGS (SSM-backed, editable via Admin UI) =====

    // GET /agents/settings — read credential set-state through the metadata
    // broker and the remaining non-secret/model settings directly from SSM.
    if (httpMethod === 'GET' && path.endsWith('/settings')) {
      if (event.queryStringParameters?.section === 'stageRoles') {
        const denied = requirePlatformAdmin(event);
        if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
        return response(200, { enforceStageRoles: await readStageRoleEnforcement(ddb) });
      }
      const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
      const cliModelsPath = `${prefix}/cli-models`;
      const tierModelsPath = `${prefix}/tier-models`;
      const deriveEnrichmentPath = `${prefix}/derive-enrichment`;
      const customMcpServersPath = `${prefix}/custom-mcp-servers`;
      const stageSkippingPath = `${prefix}/stage-skipping`;
      const composeLlmBypassPath = `${prefix}/compose-llm-bypass`;
      const prStrategyPath = `${prefix}/pr-strategy`;
      const laneSyncPolicyPath = `${prefix}/lane-sync-policy`;
      const prReviewPromptPath = `${prefix}/pr-review-prompt`;
      const disabledClisPath = disabledClisParameterName(prefix);
      try {
        const [result, platformCredentialStatus] = await Promise.all([
          ssm.send(
            new GetParametersCommand({
              Names: [
                cliModelsPath,
                tierModelsPath,
                deriveEnrichmentPath,
                customMcpServersPath,
                stageSkippingPath,
                composeLlmBypassPath,
                prStrategyPath,
                laneSyncPolicyPath,
                prReviewPromptPath,
                disabledClisPath,
              ],
              WithDecryption: true,
            }),
          ),
          readCredentialScopeStatusViaBroker({ source: 'platform' }),
        ]);
        const byName = {};
        for (const p of result.Parameters || []) byName[p.Name] = p.Value;
        const cliModels = parseCliModels(byName[cliModelsPath] || '{}');
        // Tier-model config: per-agent-tier model rows (judgment/balanced/
        // templated) + the fallback and Quorum rows (shared/tier-models.js).
        const tierModels = parseTierModels(byName[tierModelsPath] || '{}');
        const deriveEnrichment = byName[deriveEnrichmentPath] === 'llm' ? 'llm' : 'off';
        // Platform stage-skipping toggle (shared/stage-skip.js): fail-safe to
        // 'disabled' — anything but an explicit 'enabled' means off.
        const stageSkipping = byName[stageSkippingPath] === 'enabled' ? 'enabled' : 'disabled';
        // Composer LLM bypass: when 'enabled' (default) a clean keyword match
        // answers a front compose deterministically without an LLM call;
        // 'disabled' forces every compose through the composer agent.
        const composeLlmBypass =
          byName[composeLlmBypassPath] === 'disabled' ? 'disabled' : 'enabled';
        const prStrategy = byName[prStrategyPath] === 'pr-per-unit' ? 'pr-per-unit' : 'intent-pr';
        const laneSyncPolicy = normalizePlatformLaneSyncPolicy(byName[laneSyncPolicyPath]);
        // Agent CLIs the platform admin switched off (shared/agent-cli-availability.js).
        // A missing parameter means every CLI is enabled.
        const disabledClis = parseDisabledClis(byName[disabledClisPath]);
        // Custom MCP servers may carry secrets in env/headers — only expose the
        // raw config to platform admins (the only ones who can edit it). Others
        // get an empty object so the non-secret settings fields still load.
        const rawCustomMcp = byName[customMcpServersPath] || '{}';
        const customMcpServers = isPlatformAdmin(event) ? rawCustomMcp : '{}';
        // Server NAMES only (no command/env/headers) are non-sensitive, so any
        // authenticated caller gets them — lets the project MCP UI show which
        // servers are already provided globally.
        let customMcpServerNames = [];
        try {
          const parsedMcp = JSON.parse(rawCustomMcp);
          if (parsedMcp && typeof parsedMcp === 'object' && !Array.isArray(parsedMcp)) {
            customMcpServerNames = Object.keys(parsedMcp);
          }
        } catch {
          customMcpServerNames = [];
        }
        // Global servers' `${VAR}` ref names, keyed by GLOBAL SERVER NAME (not
        // values, not config) — non-sensitive metadata exposed to any
        // authenticated caller so the PROJECT MCP editor can compute survivors
        // (a global server the project overrides by name does NOT survive) and
        // run the SAME cross-tier collision check the backend does. A flat ref
        // list would false-block a legitimate same-name override. (A server name
        // and a var name are both non-secret; only the SSM value is.)
        let globalMcpServerSecretRefs = {};
        try {
          const parsedGlobal = JSON.parse(rawCustomMcp);
          if (parsedGlobal && typeof parsedGlobal === 'object' && !Array.isArray(parsedGlobal)) {
            for (const [serverName, server] of Object.entries(parsedGlobal)) {
              const refs = [...extractSecretRefs({ [serverName]: server }).refs];
              if (refs.length) globalMcpServerSecretRefs[serverName] = refs;
            }
          }
        } catch {
          globalMcpServerSecretRefs = {};
        }
        // Custom MCP secrets: per-var set-state (never values). Only the platform
        // admin (who authors the global config) needs the field states; others
        // get an empty map. Best-effort — a listing failure yields {}. (Var names
        // are the keys of the map; a separate names array would be redundant.)
        let mcpSecretsSet = {};
        if (isPlatformAdmin(event)) {
          try {
            ({ set: mcpSecretsSet } = await listMcpSecrets(ssm, { base: prefix }));
          } catch (e) {
            logger.error('[settings] mcp-secrets list failed', e);
          }
        }
        // Return secrets as masked flags (never send the raw values to the browser)
        return response(200, {
          ...platformCredentialStatus,
          bedrockRegion: inferenceRegion(),
          ...bedrockGatewayView(),
          ...(process.env.V2_PROCESS_TABLE
            ? {
                authentication: await authenticationView({
                  scopeStatus: platformCredentialStatus,
                  actor,
                }),
              }
            : {}),
          cliModels,
          tierModels,
          deriveEnrichment,
          stageSkipping,
          composeLlmBypass,
          prStrategy,
          laneSyncPolicy,
          prReviewPrompt:
            normalizePrReviewPrompt(byName[prReviewPromptPath]).value ?? DEFAULT_PR_REVIEW_PROMPT,
          disabledClis,
          customMcpServers,
          customMcpServerNames,
          mcpSecretsSet,
          globalMcpServerSecretRefs,
          ...(isPlatformAdmin(event) && process.env.V2_PROCESS_TABLE
            ? {
                sandbox: sandboxSettingsView(
                  await readSandboxSettings({ ddb, tableName: process.env.V2_PROCESS_TABLE }),
                ),
              }
            : {}),
          // Only in the strict profile, so the default response is unchanged.
          ...(gatewayOnlyMcp() ? { runtimeMcpCredentials: 'gateway_only' } : {}),
        });
      } catch (err) {
        logger.error('[settings] GET failed', err);
        return response(500, { error: 'Failed to load settings from SSM' });
      }
    }

    // PUT /agents/settings — write bearer token, Kiro API key, and/or model defaults to SSM
    if (httpMethod === 'PUT' && path.endsWith('/settings')) {
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
      const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
      let input;
      try {
        input = JSON.parse(body || '{}');
      } catch {
        return response(400, { error: 'Invalid JSON body' });
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return response(400, { error: 'Invalid settings request' });
      }
      const reviewPrompt = normalizePrReviewPrompt(input.prReviewPrompt);
      if (!reviewPrompt.valid) return response(400, { error: reviewPrompt.error });
      const errors = [];

      if (Object.hasOwn(input, 'enforceStageRoles')) {
        if (typeof input.enforceStageRoles !== 'boolean' || Object.keys(input).length !== 1)
          return response(400, { error: 'Save enforceStageRoles separately as a boolean.' });
        await writeStageRoleEnforcement(ddb, input.enforceStageRoles);
        return response(200, { saved: true });
      }

      if (Object.hasOwn(input, 'sandbox')) {
        // A sandbox operation is atomic and must not partially apply unrelated
        // credentials/model updates if validation or the revision check fails.
        if (Object.keys(input).length !== 1) {
          return response(400, { error: 'Save sandbox settings separately from other settings' });
        }
        const request = input.sandbox;
        if (
          !request ||
          !['draft', 'apply', 'toggle'].includes(request.action) ||
          !Number.isSafeInteger(request.expectedRevision) ||
          request.expectedRevision < 0 ||
          Object.keys(request).some(
            (key) => !['action', 'expectedRevision', 'config', 'enabled'].includes(key),
          ) ||
          (request.action === 'toggle'
            ? request.config !== undefined || typeof request.enabled !== 'boolean'
            : request.enabled !== undefined || typeof request.config !== 'string')
        ) {
          return response(400, { error: 'Invalid sandbox settings request' });
        }
        try {
          const config =
            request.action === 'toggle' ? undefined : validateSandboxConfig(request.config);
          const sandbox = await writeSandboxSettings({
            ddb,
            tableName: process.env.V2_PROCESS_TABLE,
            expectedRevision: request.expectedRevision,
            action: request.action,
            enabled: request.enabled,
            config,
            actor: credentialUserId,
          });
          return response(200, { saved: true, sandbox });
        } catch (error) {
          if (error.code === 'sandbox_invalid' || error.code === 'sandbox_conflict') {
            return response(error.code === 'sandbox_conflict' ? 409 : 400, {
              error: error.message,
              code: error.code,
              ...(error.issues ? { issues: error.issues } : {}),
            });
          }
          throw error;
        }
      }

      // gateway_only: refuse direct MCP servers and secret values before ANY
      // setting in this request is written. An invalid config is left to the
      // validation below.
      try {
        if (input.customMcpServers !== undefined) {
          const raw =
            typeof input.customMcpServers === 'string'
              ? input.customMcpServers
              : JSON.stringify(input.customMcpServers ?? {});
          if (validateMcpServersJson(raw || '{}').valid) {
            assertDirectMcpConfigAllowed(JSON.parse(raw || '{}'));
          }
        }
        if (input.mcpSecrets !== undefined) assertMcpSecretWritesAllowed(input.mcpSecrets);
      } catch (error) {
        if (!(error instanceof RuntimeMcpPolicyError)) throw error;
        return response(400, { error: error.message, code: error.code });
      }

      if (input.authenticationChange) {
        const settings = authenticationSettings();
        const service = settings.authenticationChanges();
        try {
          const request = input.authenticationChange;
          if (request.action === 'preview')
            return response(
              200,
              await service.preview(
                await settings.changeCandidate(request.candidate),
                credentialUserId,
              ),
            );
          if (request.action === 'apply')
            return response(200, await service.apply(request.reviewId, credentialUserId));
          return response(400, { error: 'Unsupported authentication change action' });
        } catch (error) {
          return authChangeResponse(response, error);
        }
      }
      if (typeof input.bedrockBearerToken === 'string' || typeof input.kiroApiKey === 'string') {
        try {
          const result = await reviewedCredentialUpdate({
            input,
            source: 'platform',
            actorId: credentialUserId,
          });
          await fillCapabilitiesAfterSave(input, {});
          if (process.env.V2_PROCESS_TABLE) return response(200, result);
        } catch (error) {
          return authChangeResponse(response, error);
        }
      }

      if (input.cliModels !== undefined) {
        const validation = normalizeCliModels(input.cliModels);
        if (!validation.valid) {
          return response(400, {
            error: 'Invalid CLI model configuration',
            issues: validation.issues,
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/cli-models`,
              Value: JSON.stringify(validation.value),
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write CLI models', err);
          errors.push('cliModels: ' + err.message);
        }
      }

      if (input.tierModels !== undefined) {
        // Tier-model config: what model each agent tier (judgment/balanced/
        // templated) runs per CLI, plus the fallback row (no tier resolvable)
        // and the Quorum row (discussion/edit one-shots). Validated with the
        // same per-CLI rules as the flat map.
        const validation = normalizeTierModels(input.tierModels);
        if (!validation.valid) {
          return response(400, {
            error: 'Invalid tier model configuration',
            issues: validation.issues,
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/tier-models`,
              Value: JSON.stringify(validation.value),
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write tier models', err);
          errors.push('tierModels: ' + err.message);
        }
      }

      if (input.deriveEnrichment !== undefined) {
        // Derive-time graph enrichment mode. Strict allowlist: it gates model
        // spend (one bounded CLI call per approved artifact when "llm").
        if (input.deriveEnrichment !== 'off' && input.deriveEnrichment !== 'llm') {
          return response(400, {
            error: 'Invalid deriveEnrichment value',
            issues: ['deriveEnrichment must be "off" or "llm"'],
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/derive-enrichment`,
              Value: input.deriveEnrichment,
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write derive enrichment mode', err);
          errors.push('deriveEnrichment: ' + err.message);
        }
      }

      if (input.stageSkipping !== undefined) {
        // Platform stage-skipping toggle (shared/stage-skip.js): gates whether
        // intents may deselect CONDITIONAL stages at create and whether
        // validation gates offer "skip to stage X". Snapshotted per intent at
        // create — flipping this never changes an in-flight run.
        if (input.stageSkipping !== 'enabled' && input.stageSkipping !== 'disabled') {
          return response(400, {
            error: 'Invalid stageSkipping value',
            issues: ['stageSkipping must be "enabled" or "disabled"'],
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/stage-skipping`,
              Value: input.stageSkipping,
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write stage skipping mode', err);
          errors.push('stageSkipping: ' + err.message);
        }
      }

      if (input.composeLlmBypass !== undefined) {
        // Composer LLM bypass toggle: 'enabled' lets a clean keyword match
        // answer a front compose without the LLM; 'disabled' routes every
        // compose through the composer agent.
        if (input.composeLlmBypass !== 'enabled' && input.composeLlmBypass !== 'disabled') {
          return response(400, {
            error: 'Invalid composeLlmBypass value',
            issues: ['composeLlmBypass must be "enabled" or "disabled"'],
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/compose-llm-bypass`,
              Value: input.composeLlmBypass,
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write compose LLM bypass mode', err);
          errors.push('composeLlmBypass: ' + err.message);
        }
      }

      if (input.prStrategy !== undefined) {
        if (input.prStrategy !== 'intent-pr' && input.prStrategy !== 'pr-per-unit') {
          return response(400, {
            error: 'Invalid prStrategy value',
            issues: ['prStrategy must be "intent-pr" or "pr-per-unit"'],
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/pr-strategy`,
              Value: input.prStrategy,
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write PR strategy', err);
          errors.push('prStrategy: ' + err.message);
        }
      }

      if (input.prReviewPrompt !== undefined) {
        const restoreDefault = input.prReviewPrompt === null || !input.prReviewPrompt.trim();
        const Name = `${prefix}/pr-review-prompt`;
        try {
          await ssm.send(
            restoreDefault
              ? new DeleteParameterCommand({ Name })
              : new PutParameterCommand({
                  Name,
                  Value: reviewPrompt.value,
                  Type: 'String',
                  Overwrite: true,
                }),
          );
        } catch (err) {
          if (!(restoreDefault && err.name === 'ParameterNotFound')) {
            logger.error('[settings] Failed to write PR review prompt', err);
            errors.push('prReviewPrompt: ' + err.message);
          }
        }
      }

      if (input.laneSyncPolicy !== undefined) {
        // Platform lane sync policy (shared/lane-sync-policy.js); spaces may
        // override it. Snapshotted per intent at create.
        if (!LANE_SYNC_POLICIES.includes(input.laneSyncPolicy)) {
          return response(400, {
            error: 'Invalid laneSyncPolicy value',
            issues: [`laneSyncPolicy must be one of: ${LANE_SYNC_POLICIES.join(', ')}`],
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/lane-sync-policy`,
              Value: input.laneSyncPolicy,
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write lane sync policy', err);
          errors.push('laneSyncPolicy: ' + err.message);
        }
      }

      if (input.disabledClis !== undefined) {
        // Agent CLIs switched off platform-wide. Gates new selections only;
        // executions that already pinned a CLI keep running on it.
        const validation = normalizeDisabledClis(input.disabledClis);
        if (!validation.valid) {
          return response(400, {
            error: 'Invalid disabledClis value',
            issues: validation.issues,
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: disabledClisParameterName(prefix),
              Value: JSON.stringify(validation.value),
              Type: 'String',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write disabled CLIs', err);
          errors.push('disabledClis: ' + err.message);
        }
      }

      if (input.customMcpServers !== undefined) {
        // Global custom MCP servers injected into every agent session (merged
        // with project-level entries at intent-create; project wins by name).
        const raw =
          typeof input.customMcpServers === 'string'
            ? input.customMcpServers
            : JSON.stringify(input.customMcpServers ?? {});
        const validation = validateMcpServersJson(raw || '{}');
        if (!validation.valid) {
          return response(400, {
            error: 'Invalid MCP servers configuration',
            issues: validation.issues,
          });
        }
        try {
          await ssm.send(
            new PutParameterCommand({
              Name: `${prefix}/custom-mcp-servers`,
              Value: raw || '{}',
              // SecureString: the config may carry secrets in env/headers. Note
              // the project-tier equivalent lives on the Neptune vertex and is
              // NOT encrypted (documented tradeoff — treat projects as trusted).
              Type: 'SecureString',
              Overwrite: true,
            }),
          );
        } catch (err) {
          logger.error('[settings] Failed to write custom MCP servers', err);
          errors.push('customMcpServers: ' + err.message);
        }
      }

      if (input.mcpSecrets !== undefined) {
        // Per-var MCP secret values → SSM SecureString at {prefix}/mcp-secrets/{VAR}.
        // Empty string clears (DeleteParameter). Never logged. Platform-admin only
        // (the surrounding PUT is already guarded above).
        if (
          input.mcpSecrets === null ||
          typeof input.mcpSecrets !== 'object' ||
          Array.isArray(input.mcpSecrets)
        ) {
          return response(400, { error: 'mcpSecrets must be an object of { VAR: value }' });
        }
        try {
          const { errors: secretErrors } = await putMcpSecrets(ssm, {
            base: prefix,
            secrets: input.mcpSecrets,
          });
          errors.push(...secretErrors.map((e) => `mcpSecrets.${e}`));
        } catch (err) {
          logger.error('[settings] Failed to write MCP secrets', err);
          errors.push('mcpSecrets: ' + err.message);
        }
      }

      if (errors.length > 0) return response(500, { error: errors.join('; ') });
      return response(200, { saved: true });
    }

    // GET /agents/capabilities — CLI availability + (with ?models=1) the model
    // catalog for the v2 project-settings model picker:
    //   models.claude / models.opencode — region-valid Bedrock inference profiles
    //   models.kiro                     — Kiro-native models (from the runtime)
    //   runtimeClis                     — per-CLI {installed, authed, available}
    //                                     from the v2 AgentCore runtime
    // The v2 AgentCore runtime is the sole authority for CLI availability.
    // POST /agents/verify-mcp — probe custom MCP servers in the AgentCore
    // container (same image/egress the real agent uses). Body: { mcpServers }.
    // Validates the config first (fast reject), then invokes the runtime.
    if (httpMethod === 'POST' && path.endsWith('/verify-mcp')) {
      let input;
      try {
        input = JSON.parse(body || '{}');
      } catch {
        return response(400, { error: 'Invalid JSON body' });
      }

      // Authorization — the verifier spawns configured commands and probes
      // arbitrary URLs from inside the runtime (with its env), so gate it to
      // exactly who can EDIT the config, using the caller's Cognito identity:
      //   projectId present → must be owner of that project
      //   projectId absent  → global config → platform admin
      const verifyProjectId = input.projectId;
      let runtimeTarget = coreRuntimeTarget();
      if (verifyProjectId) {
        const access = await projectRuntimeAccess(event, verifyProjectId, {
          requireEditor: true,
        });
        if (access.denied) return response(access.statusCode, { error: access.error });
        runtimeTarget = access.runtimeTarget;
      } else {
        const denied = requirePlatformAdmin(event);
        if (denied) {
          return response(denied.statusCode, { error: denied.error, code: denied.code });
        }
      }

      // gateway_only: the probe would connect from the runtime and resolve the
      // config's secrets (saved or just typed) into it. Refused before any
      // grant is issued or the runtime is invoked.
      if (gatewayOnlyMcp()) {
        return response(400, {
          error: RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
          code: RUNTIME_MCP_GATEWAY_ONLY,
        });
      }

      const raw =
        typeof input.mcpServers === 'string'
          ? input.mcpServers
          : JSON.stringify(input.mcpServers ?? {});
      const validation = validateMcpServersJson(raw || '{}');
      if (!validation.valid) {
        return response(400, {
          error: 'Invalid MCP servers configuration',
          issues: validation.issues,
        });
      }
      const editedConfig = JSON.parse(raw || '{}');

      // Build the two-tier config the runtime resolves against. A PROJECT verify
      // is testing the project config; the SURVIVING global servers are included
      // in the probe and their refs resolve from the SAVED global SSM values. A
      // GLOBAL verify tests the global config alone (no project tier).
      let mcpServersByTier;
      if (verifyProjectId) {
        mcpServersByTier = { global: await fetchGlobalCustomMcpServers(), project: editedConfig };
      } else {
        mcpServersByTier = { global: editedConfig, project: {} };
      }

      // Just-typed (unsaved) secret values, so a user can Test BEFORE Save. They
      // are tier-scoped to the caller by the runtime resolver: a project verify's
      // unsavedSecrets bind to project refs only (never a global-named ref). Never
      // logged (see below).
      let unsavedSecrets =
        input.unsavedSecrets && typeof input.unsavedSecrets === 'object'
          ? input.unsavedSecrets
          : undefined;

      let verificationGrant;
      if (process.env.ENGINE_DATA_ENABLED === 'true') {
        try {
          verificationGrant = await issueMcpSecretVerificationGrant(ssm, {
            projectId: verifyProjectId || null,
            mcpServersByTier,
          });
          // The editor retains drafts for renamed/removed refs; only current editable refs travel.
          if (unsavedSecrets) {
            const editableRefs = extractSecretRefs(editedConfig).refs;
            unsavedSecrets = Object.fromEntries(
              Object.entries(unsavedSecrets).filter(([ref]) => editableRefs.has(ref)),
            );
          }
        } catch {
          logger.error('[verify-mcp] authorization failed');
          return response(502, { error: 'MCP verification authorization failed' });
        }
      }

      const result = await verifyMcpServers({
        mcpServersByTier,
        projectId: verifyProjectId,
        unsavedSecrets,
        ...(verificationGrant ? { verificationGrant } : {}),
        runtimeTarget,
      });
      if (result.error) return response(502, result);
      return response(200, result);
    }

    if (httpMethod === 'GET' && path.endsWith('/capabilities')) {
      const capabilitiesProjectId = event.queryStringParameters?.projectId;
      let runtimeTarget = coreRuntimeTarget();
      let revision = runtimeRevision(runtimeTarget);
      let credentialBindings = PLATFORM_CREDENTIAL_BINDINGS;
      let revisions = {};
      if (!capabilitiesProjectId && process.env.V2_PROCESS_TABLE)
        ({ bindings: credentialBindings, revisions } = await resolveEffectiveCredentialsViaBroker({
          providers: AGENT_CREDENTIAL_PROVIDERS,
          reserve: false,
        }));
      if (capabilitiesProjectId) {
        const access = await projectRuntimeAccess(event, capabilitiesProjectId);
        if (access.denied) return response(access.statusCode, { error: access.error });
        runtimeTarget = access.runtimeTarget;
        revision = access.runtimeRevision;
        try {
          ({ bindings: credentialBindings, revisions } = await resolveEffectiveCredentialsViaBroker(
            {
              providers: AGENT_CREDENTIAL_PROVIDERS,
              reserve: false,
              projectId: capabilitiesProjectId,
              userId: credentialUserId,
            },
          ));
        } catch (error) {
          logger.error('[effective agent credentials] resolve failed', error);
          return response(500, { error: 'Failed to resolve agent credentials' });
        }
      }

      // Bedrock (claude/opencode) + runtime (kiro, codex + auth state) discovery.
      // Both are best-effort — a failure yields the last list this container
      // read or an empty one, never a 500.
      const withModels = event.queryStringParameters?.models === '1';
      const { models, runtimeCaps, refreshing } = await capabilitiesFor({
        runtimeTarget,
        runtimeRevision: revision,
        credentialBindings,
        revisions,
        projectId: capabilitiesProjectId || null,
        userId: credentialUserId,
        withModels,
        scope: capabilitiesProjectId
          ? { projectId: capabilitiesProjectId, userId: credentialUserId }
          : {},
      });
      const { disabledClis, clis: markedClis } = await applyDisabledClis(runtimeCaps?.clis ?? []);
      const available = markedClis
        .filter((c) => c.available)
        .map((c) => c.cli)
        .filter(Boolean);
      if (!withModels) {
        return response(200, {
          available,
          runtimeModelOverride: RUNTIME_MODEL_OVERRIDE,
          disabledClis,
        });
      }
      return response(200, {
        available,
        runtimeModelOverride: RUNTIME_MODEL_OVERRIDE,
        // Per-CLI availability from the v2 runtime (installed + authed), with
        // the Admin disabled-CLI set applied.
        runtimeClis: runtimeCaps?.clis ? markedClis : null,
        disabledClis,
        // Per-CLI model lists; `priced: false` marks a model without a price.
        models,
        ...(refreshing ? { refreshing: true } : {}),
      });
    }

    // ===== V1 AGENT HISTORY (read-only) =====

    // GET /projects/{projectId}/agents/tasks - Per-task agent status for construction
    if (httpMethod === 'GET' && path.endsWith('/agents/tasks') && projectId) {
      const sprintId = event.queryStringParameters?.sprintId;
      if (!sprintId) return response(400, { error: 'sprintId query parameter required' });
      return await withNeptune(async (g) => {
        const auth = await authorizeLegacySprintRead(g, event, sprintId, projectId);
        if (auth.denied) return response(auth.statusCode, { error: auth.error });
        const tasks = await g
          .V()
          .has('Project', 'id', projectId)
          .out('HAS_SPRINT')
          .has('Sprint', 'id', sprintId)
          .out('CONTAINS')
          .hasLabel('Task')
          .valueMap(true)
          .toList();
        const taskStatuses = tasks.map((t) => {
          const props = {};
          t.forEach((v, k) => {
            props[k] = Array.isArray(v) ? v[0] : v;
          });
          return {
            taskId: props.id,
            title: props.title,
            status: props.status,
            executionId: props.task_execution_id || null,
            executionArn: props.task_execution_arn || null,
            executionStatus: props.task_execution_status || null,
          };
        });
        return response(200, { tasks: taskStatuses });
      });
    }

    // GET /projects/{projectId}/agents
    //
    // Historical status read. The execution engine is gone, so nothing can be
    // RUNNING anymore — but sprints abandoned mid-run by the retired engine may
    // still carry a non-terminal current_agent_status. This read lazily settles
    // such rows: the recorded final status from agent-outputs wins; anything
    // else is marked failed so the UI never shows a perpetual spinner.
    if (httpMethod === 'GET' && path.endsWith('/agents') && projectId) {
      const sprintId = event.queryStringParameters?.sprintId;

      return await withNeptune(async (g) => {
        const auth = sprintId
          ? await authorizeLegacySprintRead(g, event, sprintId, projectId)
          : await authorizeLegacyProjectRead(g, event, projectId);
        if (auth.denied) return response(auth.statusCode, { error: auth.error });

        // Use Sprint vertex if sprintId provided, otherwise fallback to Project.
        const scopedVertex = () =>
          sprintId
            ? g.V().has('Project', 'id', projectId).out('HAS_SPRINT').has('Sprint', 'id', sprintId)
            : g.V().has('Project', 'id', projectId);

        const result = await scopedVertex().valueMap().next();
        const v = result.value;
        if (!v) return response(200, { executionArn: null, executionId: null, status: null });

        const arn = v?.get?.('current_execution_arn')?.[0] || null;
        const execId = v?.get?.('current_execution_id')?.[0] || null;
        const currentStatus = v?.get?.('current_agent_status')?.[0] || null;

        if (!arn) return response(200, { executionArn: null, executionId: null, status: null });

        // Helper to write terminal status to Sprint and AgentRun nodes
        const writeTerminalStatus = async (statusStr, execIdForRun) => {
          const completedAt = new Date().toISOString();
          await scopedVertex()
            .property(cardinality.single, 'current_agent_status', statusStr)
            .property(cardinality.single, 'agent_completed_at', completedAt)
            .next();
          if (execIdForRun) {
            const runs = sprintId
              ? scopedVertex().out('HAS_AGENT_RUN')
              : scopedVertex().out('HAS_SPRINT').out('HAS_AGENT_RUN');
            await runs
              .hasLabel('AgentRun')
              .has('execution_id', execIdForRun)
              .property(cardinality.single, 'status', statusStr)
              .property(cardinality.single, 'completed_at', completedAt)
              .next()
              .catch(() => {});
          }
        };

        // The recorded final status from agent-outputs is authoritative.
        if (process.env.AGENT_OUTPUTS_TABLE && execId) {
          const outputQuery = await ddb.send(
            new QueryCommand({
              TableName: process.env.AGENT_OUTPUTS_TABLE,
              KeyConditionExpression: 'executionId = :eid',
              ExpressionAttributeValues: { ':eid': execId },
              Limit: 1,
            }),
          );
          const outputItem = outputQuery.Items?.[0];
          if (outputItem) {
            const s = outputItem.status;
            const mapped = s === 'completed' ? 'SUCCEEDED' : s === 'failed' ? 'FAILED' : 'FAILED';
            const statusStr = mapped.toLowerCase();
            if (statusStr !== currentStatus) {
              await writeTerminalStatus(statusStr, execId);
            }
            return response(200, { executionArn: arn, executionId: execId, status: mapped });
          }
        }

        // No recorded output: the run was lost with the retired engine. Settle
        // any non-terminal state as failed.
        const TERMINAL = ['succeeded', 'failed', 'cancelled'];
        if (currentStatus && TERMINAL.includes(currentStatus)) {
          return response(200, {
            executionArn: arn,
            executionId: execId,
            status: currentStatus.toUpperCase(),
          });
        }
        await writeTerminalStatus('failed', execId);
        return response(200, { executionArn: arn, executionId: execId, status: 'FAILED' });
      });
    }

    // GET /agents/{taskId}/questions
    if (httpMethod === 'GET' && taskId && path.endsWith('/questions')) {
      const result = await ddb.send(
        new QueryCommand({
          TableName: process.env.QUESTIONS_TABLE,
          IndexName: 'AgentTaskIdIndex',
          KeyConditionExpression: 'agentTaskId = :taskId',
          ExpressionAttributeValues: { ':taskId': taskId },
        }),
      );
      const projectIds = [
        ...new Set((result.Items || []).map((item) => item.projectId).filter(Boolean)),
      ];
      if (projectIds.length > 1) {
        logger.error('Questions for execution span multiple projects', { projectIds });
        return response(500, { error: 'Internal server error' });
      }
      const auth = await authorizeExecutionRead(event, projectIds[0], [taskId]);
      if (auth.denied) return response(auth.statusCode, { error: auth.error });
      return response(200, { questions: (result.Items || []).map(publicAgentQuestion) });
    }

    // GET /agents/{taskId}
    if (httpMethod === 'GET' && taskId) {
      // taskId may be an executionId (exec-...) or a legacy ECS task ARN
      if (process.env.AGENT_OUTPUTS_TABLE) {
        // Try taskId directly as executionId
        let outputQuery = await ddb.send(
          new QueryCommand({
            TableName: process.env.AGENT_OUTPUTS_TABLE,
            KeyConditionExpression: 'executionId = :eid',
            ExpressionAttributeValues: { ':eid': taskId },
            Limit: 1,
          }),
        );
        // Also try the executionId query param if provided
        if (!outputQuery.Items?.length && event.queryStringParameters?.executionId) {
          outputQuery = await ddb.send(
            new QueryCommand({
              TableName: process.env.AGENT_OUTPUTS_TABLE,
              KeyConditionExpression: 'executionId = :eid',
              ExpressionAttributeValues: { ':eid': event.queryStringParameters.executionId },
              Limit: 1,
            }),
          );
        }
        const outputItem = outputQuery.Items?.[0];
        const requestedExecutionId = event.queryStringParameters?.executionId;
        const auth = await authorizeExecutionRead(event, outputItem?.projectId, [
          taskId,
          requestedExecutionId,
        ]);
        if (auth.denied) return response(auth.statusCode, { error: auth.error });
        if (outputItem) {
          const s = outputItem.status;
          const mapped = s === 'completed' ? 'SUCCEEDED' : s === 'failed' ? 'FAILED' : 'FAILED';
          return response(200, {
            status: mapped,
            executionArn: taskId,
            outputText: outputItem.outputText,
            errorMessage: outputItem.errorMessage,
          });
        }
      } else {
        const auth = await authorizeExecutionRead(event, null, [
          taskId,
          event.queryStringParameters?.executionId,
        ]);
        if (auth.denied) return response(auth.statusCode, { error: auth.error });
      }
      // No recorded output — the run predates output tracking or was lost with
      // the retired engine. Nothing can be running anymore.
      return response(200, { status: 'FAILED', executionArn: taskId });
    }

    return response(404, { error: 'Not found' });
  } catch (err) {
    if (isEnvironmentResolutionError(err)) {
      return response(409, { error: err.message, code: err.code });
    }
    logger.error('Handler error', err);
    return response(500, { error: 'Internal server error' });
  }
};
