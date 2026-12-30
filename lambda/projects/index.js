import { parseGithubRepo } from '../shared/github-instance.js';
import { spacePermissions, VIEWER_DENIED } from '../shared/space-permissions.js';
import { realtimePermissions } from '../shared/realtime-permissions.js';
import { fetchMembershipRole, membershipStore } from '../shared/space-membership.js';
import { spaceNotificationSettingsDelete } from '../shared/notification-settings.js';
import {
  readSpaceStageRoleEnforcement,
  writeSpaceStageRoleOverride,
} from '../shared/stage-role-enforcement.js';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { randomUUID } from 'node:crypto';
import { publishNotificationEvent } from '../shared/notification-events.js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { getUrlAndHeaders } from 'gremlin-aws-sigv4/lib/utils.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import {
  AGENT_CLI_IDS,
  agentCliDisabledError,
  defaultAgentCli,
  readDisabledClis,
} from '../shared/agent-cli-availability.js';
import { readNativeExecution } from '../shared/native-execution.js';
import {
  describeNativeMethodology,
  parseStoredNativeMethodology,
} from '../shared/native-methodology.js';
import {
  connectedRepositoryFields,
  describeMethodologyConnections,
  isConnectionOfSetting,
  methodologyConnectionIssues,
  methodologyConnectionRequests,
  normalizeNativeMethodologySave,
} from '../shared/methodology-connections.js';
import { parseLambdaPayload } from '../shared/lambda-payload.js';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Logger } from '@aws-lambda-powertools/logger';
import nodePath from 'node:path';
import { buildResponse } from '../shared/response.js';
import {
  normalizeConversationLanguage,
  parseStoredConversationLanguage,
} from '../shared/conversation-language.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import {
  isEnvironmentResolutionError,
  resolvePublishedEnvironment,
} from '../shared/environment-snapshot.js';
import { resolveDefaultEnvironmentId } from '../shared/environment-default.js';
import { requirePlatformAdmin } from '../shared/authz.js';
import {
  archiveSpace,
  isSpaceArchived,
  listArchivedSpaces,
  readArchiveDeletedSpaces,
  restoreSpace,
} from '../shared/space-archive.js';
import { runTrackerMigration } from '../shared/tracker-migration.js';
import { getGitConnection } from '../shared/git-connection-store.js';
import { ensureFreshGitToken } from '../shared/git-token.js';
import { getProvider } from '../shared/git-providers.js';
import { getVal, projectTrackersFoldStep, mapBinding } from '../shared/trackers.js';
import { normalizeCliModels, parseCliModels } from '../shared/cli-models.js';
import { normalizeTierModels, parseTierModels } from '../shared/tier-models.js';
import { createProcessStore } from '../shared/v2-process-store.js';
import {
  listDiscoverableSpaces,
  normalizeDirectoryInput,
  readDirectorySettings,
} from './space-directory.js';
import { deleteIntentCascade } from '../shared/intent-deletion.js';
import {
  GatewayGrantRetirementError,
  gatewayExecutionRetirerFromEnv,
} from '../shared/gateway-grant-retirement.js';
import { requireYjsCleanupTime, revokeYjsScope } from '../shared/yjs-revocation.js';
import { runtimeTargetInput } from '../shared/runtime-target.js';
import { createSessionCleanupStore } from '../shared/session-cleanup-store.js';
import {
  findCheckoutPathCollision,
  isSafeRepo,
  isValidRepoPath,
} from '../shared/repo-validation.js';
import { validateMcpServersJson, extractSecretRefs } from '../shared/mcp-validator.js';
import { listMcpSecrets, putMcpSecrets } from '../shared/mcp-secrets-store.js';
import {
  RuntimeMcpPolicyError,
  assertDirectMcpConfigAllowed,
  assertMcpSecretWritesAllowed,
} from '../shared/runtime-mcp-policy.js';
import { deleteCredentialScope } from '../shared/agent-credentials.js';
import { invalidateTrackerBindingsByDelegator } from '../shared/tracker-binding-delegation.js';
import {
  METHODOLOGY,
  invalidateProjectBindingsByDelegator,
  listProjectBindings,
} from '../shared/source-control-bindings.js';
import {
  PROJECT_PR_STRATEGIES,
  DEFAULT_PR_STRATEGY,
  normalizeProjectPrStrategy,
} from '../shared/pr-strategy.js';
import {
  PROJECT_LANE_SYNC_POLICIES,
  normalizeProjectLaneSyncPolicy,
} from '../shared/lane-sync-policy.js';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});
const secrets = new SecretsManagerClient({});
const lambdaClient = new LambdaClient({});
const agentcore = new BedrockAgentCoreClient({});
const sessionCleanupStore = createSessionCleanupStore({
  ddb,
  tableName: process.env.ENVIRONMENT_REGISTRY_TABLE,
});
const store = createProcessStore({ ddb });

// Structured logger (Powertools). serviceName defaults to 'projects' and is
// overridden by POWERTOOLS_SERVICE_NAME; level via POWERTOOLS_LOG_LEVEL.
const logger = new Logger({ persistentKeys: { component: 'projects' } });

// A project delete force-deletes its intents, live runs included: retire each
// execution's Gateway grants first. Fail-closed: a failed write throws, the
// intent's cascade aborts before anything is removed, and the project delete
// reports the intent as failed (retryable). Fenced on the run id the delete
// read: when a relaunch replaced it meanwhile, nothing is retired and the
// intent is reported failed too, so the retried delete sees the current run.
// No-op without the retirement table.
const retireExecutionGrants = async (executionId, reason, ifOrchestratorRunId) => {
  const retire = gatewayExecutionRetirerFromEnv({ ddb });
  if (!retire) return;
  let retired;
  try {
    retired = await retire({ executionId, reason, ifOrchestratorRunId });
  } catch (error) {
    logger.error('gateway execution retirement failed', {
      code: 'GATEWAY_GRANT_RETIREMENT_FAILED',
      metric: 'GatewayGrantRetirementFailed',
      value: 1,
      executionId,
      reason,
      error: error?.name ?? 'Error',
    });
    throw new GatewayGrantRetirementError(executionId, error);
  }
  if (retired?.superseded) {
    throw Object.assign(new Error('The run changed while the project was being deleted'), {
      code: 'GATEWAY_GRANT_RETIREMENT_SUPERSEDED',
      executionId,
    });
  }
};

const DriverRemoteConnection = gremlin.driver.DriverRemoteConnection;
const traversal = gremlin.process.AnonymousTraversalSource.traversal;
const __ = gremlin.process.statics;
const { cardinality } = gremlin.process;

// Synthetic-binding id for legacy projects (issue_integration_enabled='true'
// but no HAS_TRACKER edge). Lets the frontend render the GitHub-issues panel
// against the project's gitRepo without requiring the user to migrate first.
// The trackers lambda special-cases this id on the issue routes.
export const LEGACY_GITHUB_BINDING_ID = 'legacy-github';

// Project kind discriminator. v2 is the only kind that can be created: POST
// rejects an explicit kind='v1' and an omitted kind now means v2. Pre-freeze
// projects without the property remain implicitly v1 and are read-only —
// viewable through the GET paths (their v1 execution runtime was deleted),
// with project-level admin ops (rename/delete/membership) still allowed.
// v2 projects run the AI-DLC v2 block/workflow runtime (intents, dynamic
// phases/stages) and carry the extra settings below.
const DEFAULT_V2_WORKFLOW_ID = 'aidlc-v2';
// Seconds a parked (waiting-for-human) stage's compute lingers before release.
// Default 5 min; bounded by the runtime idle backstop (900s) — see v2-open.md D1.
const DEFAULT_PARK_RELEASE_SECONDS = 300;
const MAX_PARK_RELEASE_SECONDS = 900;
// Concurrency cap for parallel unit lanes (docs/v2-parallel.md WP5).
// 0 = unbounded (the unit DAG is the only limit). Bounded well below the
// AgentCore session quotas (2.5k+ active sessions) — a workflow fan-out past
// this is a smell, not a need.
const DEFAULT_MAX_PARALLEL_UNITS = 0;
const MAX_MAX_PARALLEL_UNITS = 64;
// Project PR strategy override. `default` inherits the platform SSM setting;
// executions snapshot the resolved strategy at intent creation.
const DEFAULT_PROJECT_PR_STRATEGY = 'default';
// Per-project stage-skipping override (shared/stage-skip.js): 'default'
// inherits the platform Admin setting; enabled/disabled override it for
// intents of THIS project. The effective value is resolved + snapshotted onto
// each execution META row at intent create.
const STAGE_SKIPPING_OVERRIDES = ['default', 'enabled', 'disabled'];
const DEFAULT_STAGE_SKIPPING = 'default';

// Validate + normalize the project-level lane sync override
// (shared/lane-sync-policy.js): 'default' inherits the platform setting.
const normalizeLaneSyncPolicy = (raw) => {
  const value = normalizeProjectLaneSyncPolicy(raw);
  return value
    ? { valid: true, value }
    : {
        valid: false,
        error: `laneSyncPolicy must be one of: ${PROJECT_LANE_SYNC_POLICIES.join(', ')}`,
      };
};

// Validate + normalize park_release_seconds. Returns { valid, value?, error? }.
const normalizeParkReleaseSeconds = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: DEFAULT_PARK_RELEASE_SECONDS };
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_PARK_RELEASE_SECONDS) {
    return {
      valid: false,
      error: `parkReleaseSeconds must be an integer between 0 and ${MAX_PARK_RELEASE_SECONDS}`,
    };
  }
  return { valid: true, value: n };
};

// Validate + normalize max_parallel_units. Returns { valid, value?, error? }.
const normalizeMaxParallelUnits = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: DEFAULT_MAX_PARALLEL_UNITS };
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_MAX_PARALLEL_UNITS) {
    return {
      valid: false,
      error: `maxParallelUnits must be an integer between 0 (unbounded) and ${MAX_MAX_PARALLEL_UNITS}`,
    };
  }
  return { valid: true, value: n };
};

// Validate + normalize the project-level PR strategy override.
const normalizePrStrategy = (raw, { legacyDefault = false } = {}) => {
  if (raw === undefined || raw === null || raw === '') {
    return {
      valid: true,
      value: legacyDefault ? DEFAULT_PR_STRATEGY : DEFAULT_PROJECT_PR_STRATEGY,
    };
  }
  const value = normalizeProjectPrStrategy(raw);
  return value
    ? { valid: true, value }
    : {
        valid: false,
        error: `prStrategy must be one of: ${PROJECT_PR_STRATEGIES.join(', ')}`,
      };
};

// Validate + normalize stage_skipping. Returns { valid, value?, error? }.
const normalizeStageSkipping = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: DEFAULT_STAGE_SKIPPING };
  }
  if (!STAGE_SKIPPING_OVERRIDES.includes(raw)) {
    return {
      valid: false,
      error: `stageSkipping must be one of: ${STAGE_SKIPPING_OVERRIDES.join(', ')}`,
    };
  }
  return { valid: true, value: raw };
};

// Assemble the v2 settings block returned on a project DTO. Reads are
// defaulted so a v1 project (no v2 properties) still produces a coherent shape
// without these fields surfacing.
const readV2Settings = (v) => {
  const kind = getVal(v, 'kind') || 'v1';
  if (kind !== 'v2') return { kind };
  const rawVersion = getVal(v, 'workflow_version');
  const conversationLanguage = parseStoredConversationLanguage(getVal(v, 'conversation_language'));
  return {
    kind,
    workflowId: getVal(v, 'workflow_id') || DEFAULT_V2_WORKFLOW_ID,
    workflowVersion: rawVersion ? Number(rawVersion) : null,
    parkReleaseSeconds: Number(getVal(v, 'park_release_seconds') || DEFAULT_PARK_RELEASE_SECONDS),
    // `|| default` would coerce a stored "0" back to the default — 0 is a
    // meaningful value here (unbounded), so read it explicitly.
    maxParallelUnits:
      getVal(v, 'max_parallel_units') === undefined || getVal(v, 'max_parallel_units') === ''
        ? DEFAULT_MAX_PARALLEL_UNITS
        : Number(getVal(v, 'max_parallel_units')),
    // Missing means a pre-inheritance project. Preserve its former explicit
    // intent-pr behavior instead of silently changing it with the platform.
    prStrategy:
      normalizeProjectPrStrategy(getVal(v, 'pr_strategy'), { legacyDefault: true }) ||
      DEFAULT_PR_STRATEGY,
    stageSkipping: getVal(v, 'stage_skipping') || DEFAULT_STAGE_SKIPPING,
    laneSyncPolicy: normalizeProjectLaneSyncPolicy(getVal(v, 'lane_sync_policy')) || 'default',
    environmentId: getVal(v, 'environment_id') || 'standard',
    // Conversation language for agent prose (#784). OMITTED, not nulled, when
    // unset (agents keep today's behaviour), so existing DTOs stay
    // byte-identical for deployed clients.
    ...(conversationLanguage ? { conversationLanguage } : {}),
  };
};

const buildLegacyBinding = (project) => ({
  id: LEGACY_GITHUB_BINDING_ID,
  provider: 'github-issues',
  instance: parseGithubRepo(project.gitRepo).instance ?? 'public',
  externalProjectKey: project.gitRepo,
  displayName: project.gitRepo,
  createdAt: project.createdAt,
  createdBy: null,
});

// Append a synthetic legacy binding when the project still uses the
// issueIntegrationEnabled boolean and has no real bindings yet. Mutates +
// returns the same project object for terse call sites.
const withLegacyTracker = (project) => {
  if (
    project.issueIntegrationEnabled &&
    project.trackers.length === 0 &&
    project.gitProvider === 'github' &&
    project.gitRepo
  ) {
    project.trackers.push(buildLegacyBinding(project));
  }
  return project;
};

const getConnection = async () => {
  const host = process.env.NEPTUNE_ENDPOINT;
  const port = process.env.GREMLIN_PORT ?? '8182';
  const protocol = process.env.GREMLIN_PROTOCOL ?? 'wss';

  const credentials = await fromNodeProviderChain()();
  credentials.region = process.env.AWS_REGION ?? 'us-east-1';
  const { url, headers } = getUrlAndHeaders(host, port, credentials, '/gremlin', protocol);
  return new DriverRemoteConnection(url, { headers });
};

// ---------------------------------------------------------------------------
// Repo helpers
// ---------------------------------------------------------------------------

// Fetch all Repository vertices linked to a project via HAS_REPO edges.
const fetchRepos = async (g, projectId) => {
  // Project + coalesce so defaults are applied in-query (no getVal/valueMap
  // array-unwrapping). The driver still returns Map per row, so we marshal once.
  const rows = await g
    .V()
    .has('Project', 'id', projectId)
    .out('HAS_REPO')
    .hasLabel('Repository')
    // Stable ordering by add time so promotion-after-delete and any
    // "first repo" fallback are deterministic across calls.
    .order()
    .by(__.coalesce(__.values('added_at'), __.constant('')))
    .project('url', 'provider', 'role', 'detectedStack', 'addedAt')
    .by('url')
    .by(__.coalesce(__.values('provider'), __.constant('github')))
    .by(__.coalesce(__.values('role'), __.constant('unknown')))
    .by(__.coalesce(__.values('detected_stack'), __.constant('')))
    .by(__.coalesce(__.values('added_at'), __.constant('')))
    .toList();
  return rows.map((r) => ({
    url: r.get('url'),
    provider: r.get('provider'),
    role: r.get('role'),
    detectedStack: r.get('detectedStack'),
    addedAt: r.get('addedAt'),
  }));
};

// Backward-compat: derive the legacy `gitRepo` field from the repos list.
const derivePrimaryRepo = (repos, legacyGitRepo) => {
  if (repos.length === 0) return legacyGitRepo || '';
  const primary = repos.find((r) => r.role === 'primary') || repos[0];
  return primary.url;
};

// Reconcile repo role labels so exactly one repo carries `primary`. The
// matching repo is promoted; any stale `primary` is demoted to `secondary`;
// other roles are left untouched. Callers that already hold the repo list can
// pass it in to avoid a redundant fetch.
const syncPrimaryRepo = async (g, projectId, primaryUrl, preloadedRepos) => {
  const repos = preloadedRepos ?? (await fetchRepos(g, projectId));

  // Guard: if primaryUrl matches no repo, don't blindly demote the existing
  // primary (that would leave the project with zero primaries).
  if (!repos.some((repo) => repo.url === primaryUrl)) return;

  for (const repo of repos) {
    const nextRole =
      repo.url === primaryUrl ? 'primary' : repo.role === 'primary' ? 'secondary' : repo.role;
    if (nextRole === repo.role) continue;

    await g
      .V()
      .has('Project', 'id', projectId)
      .out('HAS_REPO')
      .has('Repository', 'url', repo.url)
      .property(cardinality.single, 'role', nextRole)
      .next();
  }
};

// The legacy `gitRepo` field is historically a freeform string (bare names,
// SSH URLs). We can't tighten it to owner/repo without breaking that contract,
// but it still flows into the v2 workspace `git clone`. The shell/traversal-safe
// guard lives in shared/ so it can't drift (esbuild bundles ../shared).

// Canonical repository role + provider vocabularies. Keep in sync with
// `RepoRole` and `ProjectRepo.provider` in frontend/src/services/projects.ts.
const ALLOWED_REPO_ROLES = new Set([
  'primary',
  'secondary',
  'frontend',
  'backend',
  'api',
  'infra',
  'shared',
  'docs',
  'unknown',
]);
const ALLOWED_PROVIDERS = new Set(['github', 'gitlab', 'bitbucket', 'azure-devops', 'codecommit']);

// Validate a single repo input's role/provider against the canonical
// vocabularies. Returns an error string when invalid, or null when valid.
// Shared by POST /projects/:id/repos and POST /projects so the two paths can't
// drift. `url` validation differs per caller, so it's intentionally excluded.
const validateRepoRoleAndProvider = ({ role, provider }) => {
  if (role && !ALLOWED_REPO_ROLES.has(role)) {
    return `Invalid role "${role}". Allowed: ${[...ALLOWED_REPO_ROLES].join(', ')}`;
  }
  if (provider && !ALLOWED_PROVIDERS.has(provider)) {
    return `Invalid provider "${provider}". Allowed: ${[...ALLOWED_PROVIDERS].join(', ')}`;
  }
  return null;
};

// Auto-detect role from repo URL patterns (lightweight heuristic).
const guessRole = (url) => {
  const lower = (url || '').toLowerCase();
  if (/front|ui|web|app|client|dashboard/.test(lower)) return 'frontend';
  if (/back|api|server|service|lambda/.test(lower)) return 'backend';
  if (/infra|terraform|cdk|deploy|devops|platform/.test(lower)) return 'infra';
  if (/shared|common|lib|util|pkg/.test(lower)) return 'shared';
  if (/doc|wiki|guide/.test(lower)) return 'docs';
  return 'unknown';
};

// Ensure a HAS_REPO edge + Repository vertex exists for a legacy git_repo value.
// Called lazily on read — idempotent.
const ensureLegacyRepoMigrated = async (g, projectId, legacyGitRepo, projectProvider) => {
  if (!legacyGitRepo) return;
  // Defense-in-depth: this is the final gate before a value becomes a cloneable
  // Repository vertex (and flows into the v2 workspace's git clone).
  // Legacy git_repo is freeform, so we only enforce shell-safety here (not strict
  // owner/repo). Skip (don't throw) on a dangerous value — this runs on read paths
  // and must not break GETs of old projects.
  if (!isValidRepoPath(legacyGitRepo) && !isSafeRepo(legacyGitRepo)) {
    logger.error('Skipping migration of unsafe git_repo value', {
      projectId,
      gitRepo: legacyGitRepo,
    });
    return;
  }
  const exists = await g
    .V()
    .has('Project', 'id', projectId)
    .out('HAS_REPO')
    .has('Repository', 'url', legacyGitRepo)
    .hasNext();
  if (exists) return;

  const provider =
    projectProvider ||
    getVal(
      (await g.V().has('Project', 'id', projectId).valueMap('git_provider').next()).value,
      'git_provider',
    ) ||
    'github';
  const repoId = `repo-${randomUUID()}`;
  await g
    .addV('Repository')
    .property('id', repoId)
    .property('url', legacyGitRepo)
    .property('provider', provider)
    .property('role', 'primary')
    .property('detected_stack', '')
    .property('added_at', new Date().toISOString())
    .as('r')
    .V()
    .has('Project', 'id', projectId)
    .addE('HAS_REPO')
    .to('r')
    .next();
};

// ---------------------------------------------------------------------------
// Quick detection — lightweight tech stack detection via GitHub API
// ---------------------------------------------------------------------------

const CONFIG_SIGNATURES = {
  'package.json': { lang: 'JavaScript', parse: detectNodeStack },
  'tsconfig.json': { lang: 'TypeScript', parse: null },
  'go.mod': { lang: 'Go', parse: detectGoStack },
  'Cargo.toml': { lang: 'Rust', parse: null },
  'pyproject.toml': { lang: 'Python', parse: detectPythonStack },
  'requirements.txt': { lang: 'Python', parse: null },
  'pom.xml': { lang: 'Java', parse: null },
  'build.gradle': { lang: 'Java', parse: null },
  'build.gradle.kts': { lang: 'Kotlin', parse: null },
  Gemfile: { lang: 'Ruby', parse: null },
  'mix.exs': { lang: 'Elixir', parse: null },
  'composer.json': { lang: 'PHP', parse: null },
  Dockerfile: { lang: null, parse: null },
  'docker-compose.yml': { lang: null, parse: null },
  terraform: { lang: null, parse: null, type: 'dir', framework: 'Terraform' },
  'cdk.json': { lang: null, parse: null, framework: 'AWS CDK' },
  'serverless.yml': { lang: null, parse: null, framework: 'Serverless Framework' },
  'sam.json': { lang: null, parse: null, framework: 'AWS SAM' },
  'template.yaml': { lang: null, parse: null, framework: 'AWS SAM' },
};

function detectNodeStack(content) {
  try {
    const pkg = JSON.parse(content);
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    const frameworks = [];
    if (allDeps['next']) frameworks.push('Next.js');
    if (allDeps['react']) frameworks.push('React');
    if (allDeps['vue']) frameworks.push('Vue');
    if (allDeps['svelte']) frameworks.push('Svelte');
    if (allDeps['@angular/core']) frameworks.push('Angular');
    if (allDeps['express']) frameworks.push('Express');
    if (allDeps['fastify']) frameworks.push('Fastify');
    if (allDeps['hono']) frameworks.push('Hono');
    if (allDeps['nestjs'] || allDeps['@nestjs/core']) frameworks.push('NestJS');
    if (allDeps['aws-cdk-lib']) frameworks.push('AWS CDK');
    const hasTS = !!allDeps['typescript'];
    return { frameworks, hasTS };
  } catch {
    return { frameworks: [], hasTS: false };
  }
}

function detectGoStack(content) {
  const frameworks = [];
  if (/github\.com\/gin-gonic\/gin/.test(content)) frameworks.push('Gin');
  if (/github\.com\/gofiber\/fiber/.test(content)) frameworks.push('Fiber');
  if (/github\.com\/labstack\/echo/.test(content)) frameworks.push('Echo');
  if (/github\.com\/gorilla\/mux/.test(content)) frameworks.push('Gorilla');
  return { frameworks };
}

function detectPythonStack(content) {
  const frameworks = [];
  if (/fastapi/i.test(content)) frameworks.push('FastAPI');
  if (/django/i.test(content)) frameworks.push('Django');
  if (/flask/i.test(content)) frameworks.push('Flask');
  if (/streamlit/i.test(content)) frameworks.push('Streamlit');
  if (/aws-cdk/i.test(content)) frameworks.push('AWS CDK');
  return { frameworks };
}

function detectRoleFromContents(fileNames, dirNames, frameworks) {
  const fwSet = new Set(frameworks.map((f) => f.toLowerCase()));
  if (
    fwSet.has('next.js') ||
    fwSet.has('react') ||
    fwSet.has('vue') ||
    fwSet.has('svelte') ||
    fwSet.has('angular')
  )
    return 'frontend';
  if (
    fwSet.has('terraform') ||
    fwSet.has('aws cdk') ||
    fwSet.has('aws sam') ||
    fwSet.has('serverless framework')
  )
    return 'infra';
  if (
    fwSet.has('express') ||
    fwSet.has('fastify') ||
    fwSet.has('nestjs') ||
    fwSet.has('fastapi') ||
    fwSet.has('django') ||
    fwSet.has('flask') ||
    fwSet.has('gin')
  )
    return 'backend';
  if (dirNames.has('src') && fileNames.has('index.html')) return 'frontend';
  if (fileNames.has('Dockerfile') && (fileNames.has('go.mod') || fileNames.has('pom.xml')))
    return 'backend';
  return null;
}

// Resolve the caller's personal OAuth token for optional stack detection.
// Project workflows use project bindings; this pre-binding project setup path
// is only repository discovery metadata and never supplies runtime credentials.
// Returns null when no credential is available — detection is best-effort,
// so callers treat null as "skip detection".
const getUserGitToken = async (userId, provider, repo) => {
  if (!provider) return null;
  if (!userId) return null;
  try {
    const adapter = getProvider(provider);
    const instance = adapter.instanceFor(repo);
    if (instance) adapter.oauth.secretNameFor(instance);
    const item = await getGitConnection(ddb, userId, provider, instance);
    if (!item?.parameterName) return null;
    // Refresh GitLab OAuth tokens just-in-time (they live ~2h); passthrough for
    // other providers. Keeps detection working even if the stored token expired.
    return await ensureFreshGitToken({ ssm, secrets, ddb, item, gitProvider: provider });
  } catch {
    return null;
  }
};

// Top-level file/dir names from a recursive blob tree. The provider abstraction
// returns a flat list of blob paths (recursive); the signature scan only cares
// about the repo root, so derive root files and root directories from paths.
const rootEntriesFromTree = (tree) => {
  const fileNames = new Set();
  const dirNames = new Set();
  for (const entry of tree) {
    const segments = (entry.path || '').split('/');
    if (segments.length === 1) {
      if (segments[0]) fileNames.add(segments[0]);
    } else if (segments.length > 1) {
      if (segments[0]) dirNames.add(segments[0]);
    }
  }
  return { fileNames, dirNames };
};

// Provider-agnostic repo stack detection. Works for any git provider in the
// shared abstraction (github, gitlab) — reads the repo tree + select config
// files through the provider, so a GitLab repo is detected the same as GitHub.
// All failures are non-fatal; the caller falls back to guessRole.
async function detectRepoStack(repoUrl, token, providerId = 'github') {
  if (!repoUrl || !token) {
    return { languages: [], frameworks: [], role: guessRole(repoUrl), summary: '' };
  }

  let provider;
  try {
    provider = getProvider(providerId);
  } catch {
    return { languages: [], frameworks: [], role: guessRole(repoUrl), summary: '' };
  }
  const ctx = {
    token,
    instance: provider.instanceFor(repoUrl),
  };

  let tree;
  try {
    tree = await provider.getTree(ctx, repoUrl);
  } catch {
    // Branch may not be 'main', repo may be empty/inaccessible — non-fatal.
    return { languages: [], frameworks: [], role: guessRole(repoUrl), summary: '' };
  }

  const { fileNames, dirNames } = rootEntriesFromTree(tree);
  const languages = new Set();
  const frameworks = new Set();

  for (const [name, sig] of Object.entries(CONFIG_SIGNATURES)) {
    const found = sig.type === 'dir' ? dirNames.has(name) : fileNames.has(name);
    if (!found) continue;
    if (sig.lang) languages.add(sig.lang);
    if (sig.framework) frameworks.add(sig.framework);

    if (sig.parse && !sig.type) {
      try {
        const file = await provider.getFileContents(ctx, repoUrl, name);
        if (file?.content) {
          const result = sig.parse(file.content);
          if (result.frameworks) result.frameworks.forEach((f) => frameworks.add(f));
          if (result.hasTS) languages.add('TypeScript');
        }
      } catch {
        /* parse / fetch failure is non-fatal */
      }
    }
  }

  const langArr = [...languages];
  const fwArr = [...frameworks];
  const role = detectRoleFromContents(fileNames, dirNames, fwArr) || guessRole(repoUrl);
  const parts = [...fwArr];
  if (langArr.length > 0 && fwArr.length === 0) parts.push(...langArr);
  else if (langArr.includes('TypeScript')) parts.push('TypeScript');
  const summary = parts.join(' + ');

  return { languages: langArr, frameworks: fwArr, role, summary };
}

// ---------------------------------------------------------------------------
// Project-level custom MCP servers: GET/PUT /projects/{projectId}/custom-mcp-servers
// Stored as a JSON string on the Project vertex `custom_mcp_servers` property
// (the app's name-keyed author shape: { "<name>": {…} }; the runtime transforms
// it per CLI). Merged with the global tier at intent-create.
// ---------------------------------------------------------------------------

const MAX_CUSTOM_RULES = 20;
// Max bytes per custom-rule body. Enforced here on commit (via HeadObject) AND
// again at runtime (agentcore/custom-rules.js MAX_RULE_BYTES) AND in the browser
// (CustomRulesSection.tsx MAX_FILE_SIZE) — keep the three in sync.
const MAX_CUSTOM_RULE_BYTES = 100 * 1024;

// runtime_mcp_credentials = gateway_only: direct custom MCP entries and their
// secrets are refused at write time (reads and clears keep working).
const gatewayOnlyRefusal = (response, check) => {
  try {
    check();
    return null;
  } catch (error) {
    if (!(error instanceof RuntimeMcpPolicyError)) throw error;
    return response(400, { error: error.message, code: error.code });
  }
};

const handleProjectCustomMcpServers = async (
  g,
  response,
  httpMethod,
  projectId,
  userId,
  body,
  requestPath = '',
) => {
  if (!userId) return response(401, { error: 'Unauthorized' });

  // The config may carry secrets in env/headers, so the RAW config (and the
  // secrets sub-route) stays owner-only. Plain members may read the
  // derived server NAMES only (GET on the main route) — see below.
  const role = await fetchMembershipRole(g, projectId, userId);
  if (!role) return response(403, { error: 'Access denied' });
  const canEdit = role === 'owner';

  // Sub-route: /custom-mcp-servers/secrets — per-var SecureString CRUD under the
  // project's SSM prefix. GET returns set-state only; PUT rotates/clears.
  // Owner only (never exposed to members).
  if (/\/custom-mcp-servers\/secrets(\/|$)/.test(requestPath)) {
    if (!canEdit) {
      return response(403, { error: 'Only project owners can access MCP secrets' });
    }
    const base = mcpSecretsPrefix();
    if (!base) return response(500, { error: 'MCP secret store not configured' });
    if (httpMethod === 'GET') {
      try {
        const { set } = await listMcpSecrets(ssm, { base, projectId });
        return response(200, { mcpSecretsSet: set });
      } catch (e) {
        logger.error('project mcp-secrets: list failed', e);
        return response(500, { error: 'Failed to list MCP secrets' });
      }
    }
    if (httpMethod === 'PUT') {
      let data;
      try {
        data = JSON.parse(body || '{}');
      } catch {
        return response(400, { error: 'Invalid JSON body' });
      }
      const secretsMap = data.mcpSecrets;
      if (secretsMap === null || typeof secretsMap !== 'object' || Array.isArray(secretsMap)) {
        return response(400, { error: 'mcpSecrets must be an object of { VAR: value }' });
      }
      const refused = gatewayOnlyRefusal(response, () => assertMcpSecretWritesAllowed(secretsMap));
      if (refused) return refused;
      try {
        const { errors } = await putMcpSecrets(ssm, { base, projectId, secrets: secretsMap });
        if (errors.length) return response(400, { error: errors.join('; ') });
        return response(200, { saved: true });
      } catch (e) {
        logger.error('project mcp-secrets: write failed', e);
        return response(500, { error: 'Failed to write MCP secrets' });
      }
    }
    return response(405, { error: 'Method not allowed' });
  }

  if (httpMethod === 'GET') {
    const result = await g
      .V()
      .has('Project', 'id', projectId)
      .valueMap('custom_mcp_servers')
      .next();
    const raw = result.value ? getVal(result.value, 'custom_mcp_servers') : '{}';
    // Members get the server NAMES only — never the raw config, which may carry
    // inline secrets or internal endpoints. Owners/admins get the full JSON.
    if (!canEdit) {
      let names = [];
      try {
        const parsed = JSON.parse(raw || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          names = Object.keys(parsed);
        }
      } catch {
        names = [];
      }
      return response(200, { mcpServerNames: names });
    }
    return response(200, { customMcpServers: raw || '{}' });
  }

  if (httpMethod === 'PUT') {
    if (!canEdit) {
      return response(403, { error: 'Only project owners can modify MCP servers' });
    }
    let data;
    try {
      data = JSON.parse(body || '{}');
    } catch {
      return response(400, { error: 'Invalid JSON body' });
    }
    const mcpServersJson =
      typeof data.customMcpServers === 'string'
        ? data.customMcpServers
        : JSON.stringify(data.customMcpServers ?? {});
    const validation = validateMcpServersJson(mcpServersJson || '{}');
    if (!validation.valid) {
      return response(400, {
        error: 'Invalid MCP servers configuration',
        issues: validation.issues,
      });
    }
    const refused = gatewayOnlyRefusal(response, () =>
      assertDirectMcpConfigAllowed(JSON.parse(mcpServersJson || '{}')),
    );
    if (refused) return refused;
    // Save-time cross-tier collision check (authoritative server-side guard; the
    // client also does this for fast feedback). The child env is one flat
    // namespace, so a `${VAR}` name used by a SURVIVING global server (one the
    // project does NOT override by name) and this project config cannot coexist.
    const collision = await checkCrossTierRefCollision(projectId, mcpServersJson);
    if (collision) {
      return response(400, { error: collision });
    }
    await g
      .V()
      .has('Project', 'id', projectId)
      .property(cardinality.single, 'custom_mcp_servers', mcpServersJson || '{}')
      .next();
    return response(200, { saved: true });
  }

  return response(405, { error: 'Method not allowed' });
};

// The SSM base prefix for this deployment (`/{project}/{env}`), from which the
// project mcp-secrets bag is derived. Empty string when unconfigured.
const mcpSecretsPrefix = () => process.env.MCP_SECRETS_SSM_PREFIX || '';

// The methodology setting a space stored (shared/native-methodology.js), or
// null when it set nothing. A stored value that no longer passes the rules is
// shown as the default and logged; what is logged is the fact, never the value.
const storedNativeMethodology = (v, projectId) => {
  const { value, invalid } = parseStoredNativeMethodology(getVal(v, 'native_methodology'));
  if (invalid) {
    logger.warn('stored native methodology does not pass the rules; reporting the default', {
      projectId,
      code: 'native_methodology_setting_invalid',
    });
  }
  return value;
};

// The connections of the methodology setting (shared/methodology-connections.js)
// are verified, stored and removed by the source-control service, which holds
// the credentials for it. This service reads them and decides nothing. It
// reaches that service through the alias made for it, which no other caller
// may invoke: a connection is made with the identity of the member named
// here.
const invokeSourceControl = async (input) => {
  const functionName = process.env.SOURCE_CONTROL_METHODOLOGY_FUNCTION || '';
  if (!functionName) throw new Error('Source-control service is not configured');
  const result = await lambdaClient.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'RequestResponse',
      Payload: Buffer.from(JSON.stringify(input)),
    }),
  );
  if (result.FunctionError) throw new Error('Source-control service invocation failed');
  return parseLambdaPayload(result.Payload);
};

// Give every repository that the setting names with a provider a connection of
// the space, before anything of the save is written (D130). `connect` is the
// part of the request that says how (normalizeNativeMethodologySave). Returns
// null when every repository is connected, and the response of the refused
// save otherwise. A setting without such a repository contacts nothing.
const connectNativeMethodology = async ({ projectId, userId, actorName, setting, connect }) => {
  const repositories = methodologyConnectionRequests(setting, connect.ways);
  if (repositories.length === 0) return null;
  let result;
  try {
    result = await invokeSourceControl({
      action: 'connect-methodology',
      projectId,
      userId,
      actorName,
      repositories,
      confirmDelegation: connect.confirmDelegation,
    });
  } catch (error) {
    logger.error('methodology connection service failed', error);
  }
  if (result?.ok === true) return null;
  if (Array.isArray(result?.failures)) {
    return {
      status: 409,
      body: {
        error: 'A repository of the methodology has no connection',
        code: 'native_methodology_source_not_connected',
        issues: methodologyConnectionIssues(setting, result.failures),
      },
    };
  }
  if (result) {
    // The service answered and made no connection, for a reason that is no
    // verdict on a repository. Its code is one of a fixed list.
    logger.error('methodology connection service answered without a result', {
      projectId,
      code: typeof result.code === 'string' ? result.code : null,
    });
  }
  return {
    status: 503,
    body: {
      error: 'The connections of the methodology could not be checked',
      code: 'native_methodology_connection_unavailable',
    },
  };
};

// The connections the space holds for its methodology, as the space detail
// reports them. A setting without a repository of a provider has none, and
// nothing is read for it.
const methodologyConnections = async (projectId, setting, { privileged }) => {
  if (connectedRepositoryFields(setting).length === 0) return [];
  const bindings = await listProjectBindings(ddb, projectId, {
    purpose: METHODOLOGY,
    consistent: true,
  });
  return describeMethodologyConnections(setting, bindings, { privileged });
};

// After the setting is saved: remove the connections of repositories it no
// longer names, and report the ones it holds. The saving member is an Owner.
const settleMethodologyConnections = async (projectId, setting) => {
  // A consistent read: the connections of this save were written a moment ago.
  const bindings = await listProjectBindings(ddb, projectId, {
    purpose: METHODOLOGY,
    consistent: true,
  });
  const kept = bindings.filter((binding) => isConnectionOfSetting(setting, binding));
  if (kept.length < bindings.length) {
    const pruned = await invokeSourceControl({
      action: 'prune-methodology',
      projectId,
      repositories: connectedRepositoryFields(setting).map(({ provider, repository }) => ({
        provider,
        repository,
      })),
    });
    if (pruned?.ok !== true) {
      throw new Error('The connections of the methodology could not be removed');
    }
  }
  return describeMethodologyConnections(setting, kept, { privileged: true });
};

// The methodology setting as the space detail reports it: the setting with its
// default filled in, and `connections`. Who delegated a connection is for
// Owners only.
const reportNativeMethodology = async (projectId, setting, role) => ({
  ...describeNativeMethodology(setting),
  connections: await methodologyConnections(projectId, setting, { privileged: role === 'owner' }),
});

// Every field of a space save, checked before its first write and before a
// connection is made for the methodology setting: a save that is refused for
// one field changes nothing, not even a connection. The checks read and never
// write. Returns `{ refused: { status, body } }` for the first field that does
// not pass, or `{ checked }` with what the save writes.
const refuse = (status, body) => ({ refused: { status, body } });
const checkSpaceSave = async (g, projectId, data) => {
  // The methodology of the space's native intents and its settings
  // (shared/native-methodology.js), and how its repositories are connected
  // (shared/methodology-connections.js).
  let normalizedNativeMethodology;
  let nativeMethodologyConnect;
  const nativeMethodologySet = data.nativeMethodology !== undefined;
  if (nativeMethodologySet) {
    const validation = normalizeNativeMethodologySave(data.nativeMethodology);
    if (!validation.valid) {
      return refuse(400, {
        error: 'Invalid nativeMethodology configuration',
        code: 'native_methodology_setting_invalid',
        issues: validation.issues,
      });
    }
    normalizedNativeMethodology = validation.value;
    nativeMethodologyConnect = validation.connect;
  }
  const directory = normalizeDirectoryInput(data);
  if (!directory.valid) return refuse(400, { error: directory.error });
  // SECURITY: same execSync sink as POST. This value also feeds
  // ensureLegacyRepoMigrated/syncPrimaryRepo, which can create a
  // Repository vertex — so enforce the same safe repository path
  // as POST /repos, including nested namespaces.
  if (data.gitRepo && !isValidRepoPath(data.gitRepo)) {
    return refuse(400, {
      error: `Invalid gitRepo "${data.gitRepo}": expected "namespace/repository" path.`,
    });
  }
  if (data.agentCli) {
    if (!AGENT_CLI_IDS.includes(data.agentCli)) {
      return refuse(400, {
        error: `Invalid agentCli value. Must be one of: ${AGENT_CLI_IDS.join(', ')}`,
      });
    }
    // Changing the recommendation to a CLI the platform admin disabled is
    // rejected; leaving an already-recommended CLI in place is not.
    const currentCli = await g.V().has('Project', 'id', projectId).values('agent_cli').next();
    // Matches the read path's legacy default for projects without agent_cli.
    if ((currentCli.value || 'kiro') !== data.agentCli) {
      const disabledClis = await readDisabledClis(ssm, process.env.AGENT_SETTINGS_SSM_PREFIX || '');
      if (disabledClis.includes(data.agentCli)) {
        const disabledError = agentCliDisabledError(data.agentCli);
        return refuse(disabledError.statusCode, disabledError.body);
      }
    }
  }
  let normalizedCliModels;
  if (data.cliModels !== undefined) {
    const validation = normalizeCliModels(data.cliModels);
    if (!validation.valid) {
      return refuse(400, { error: 'Invalid cliModels configuration', issues: validation.issues });
    }
    normalizedCliModels = validation.value;
  }
  let normalizedTierModels;
  if (data.tierModels !== undefined) {
    const validation = normalizeTierModels(data.tierModels);
    if (!validation.valid) {
      return refuse(400, { error: 'Invalid tierModels configuration', issues: validation.issues });
    }
    normalizedTierModels = validation.value;
  }
  let normalizedParkReleaseSeconds;
  if (data.parkReleaseSeconds !== undefined) {
    const parkValidation = normalizeParkReleaseSeconds(data.parkReleaseSeconds);
    if (!parkValidation.valid) return refuse(400, { error: parkValidation.error });
    normalizedParkReleaseSeconds = parkValidation.value;
  }
  let normalizedMaxParallelUnits;
  if (data.maxParallelUnits !== undefined) {
    const parallelValidation = normalizeMaxParallelUnits(data.maxParallelUnits);
    if (!parallelValidation.valid) return refuse(400, { error: parallelValidation.error });
    normalizedMaxParallelUnits = parallelValidation.value;
  }
  let normalizedPrStrategy;
  if (data.prStrategy !== undefined) {
    const prValidation = normalizePrStrategy(data.prStrategy);
    if (!prValidation.valid) return refuse(400, { error: prValidation.error });
    normalizedPrStrategy = prValidation.value;
  }
  let normalizedConversationLanguage;
  let conversationLanguageSet = false;
  if (data.conversationLanguage !== undefined) {
    const languageValidation = normalizeConversationLanguage(data.conversationLanguage);
    if (languageValidation.error) {
      return refuse(400, {
        error: languageValidation.error.message,
        code: languageValidation.error.code,
      });
    }
    normalizedConversationLanguage = languageValidation.value;
    conversationLanguageSet = true;
  }
  let normalizedStageSkipping;
  if (data.stageSkipping !== undefined) {
    const skipValidation = normalizeStageSkipping(data.stageSkipping);
    if (!skipValidation.valid) return refuse(400, { error: skipValidation.error });
    normalizedStageSkipping = skipValidation.value;
  }
  let normalizedLaneSyncPolicy;
  if (data.laneSyncPolicy !== undefined) {
    const laneSyncValidation = normalizeLaneSyncPolicy(data.laneSyncPolicy);
    if (!laneSyncValidation.valid) return refuse(400, { error: laneSyncValidation.error });
    normalizedLaneSyncPolicy = laneSyncValidation.value;
  }
  return {
    checked: {
      nativeMethodologySet,
      normalizedNativeMethodology,
      nativeMethodologyConnect,
      directory,
      normalizedCliModels,
      normalizedTierModels,
      normalizedParkReleaseSeconds,
      normalizedMaxParallelUnits,
      normalizedPrStrategy,
      normalizedConversationLanguage,
      conversationLanguageSet,
      normalizedStageSkipping,
      normalizedLaneSyncPolicy,
    },
  };
};

// The platform's native-execution flag, for the space detail response. Every
// open space page polls that response to refresh its permissions, so the flag
// is read from SSM at most once per minute per warm container; a switch of the
// flag reaches the browser within that minute. The value only tells the browser
// what to offer. The gate is the intents Lambda, which reads the flag uncached
// whenever a native intent is created.
const NATIVE_EXECUTION_TTL_MS = 60_000;
let cachedNativeExecution = null; // { value, expiresAt }
const fetchNativeExecution = async () => {
  if (cachedNativeExecution && Date.now() < cachedNativeExecution.expiresAt) {
    return cachedNativeExecution.value;
  }
  const value = await readNativeExecution(ssm, process.env.AGENT_SETTINGS_SSM_PREFIX || '', {
    onError: (error) =>
      logger.warn('native-execution flag could not be read; reporting it as disabled', {
        error: error?.name,
      }),
  });
  // A failed read is cached as well, so a persistent failure costs one read and
  // one warning per minute instead of one per poll.
  cachedNativeExecution = { value, expiresAt: Date.now() + NATIVE_EXECUTION_TTL_MS };
  return value;
};

// Read the Admin GLOBAL custom MCP config from SSM as a parsed object (refs-only).
// The global config is written by the agents lambda under AGENT_SETTINGS_SSM_PREFIX.
// Best-effort: any failure yields {}.
const fetchGlobalMcpConfig = async () => {
  const prefix = process.env.AGENT_SETTINGS_SSM_PREFIX || '';
  if (!prefix) return {};
  try {
    const res = await ssm.send(
      new GetParameterCommand({ Name: `${prefix}/custom-mcp-servers`, WithDecryption: true }),
    );
    const parsed = JSON.parse(res.Parameter?.Value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

// Return an error message if the project config's `${VAR}` names collide with a
// SURVIVING global server's refs (a global server the project does NOT override
// by name), else null. Mirrors the runtime's flat-env collision guard so a bad
// save is rejected at authoring time.
const checkCrossTierRefCollision = async (projectId, projectJson) => {
  let projectMap = {};
  try {
    const p = JSON.parse(projectJson || '{}');
    if (p && typeof p === 'object' && !Array.isArray(p)) projectMap = p;
  } catch {
    return null; // validation already caught this
  }
  const globalMap = await fetchGlobalMcpConfig();
  // Surviving global servers = global entries the project does NOT override.
  const survivingGlobal = {};
  for (const [name, server] of Object.entries(globalMap)) {
    if (!(name in projectMap)) survivingGlobal[name] = server;
  }
  const globalRefs = extractSecretRefs(survivingGlobal).refs;
  const projectRefs = extractSecretRefs(projectMap).refs;
  for (const name of projectRefs) {
    if (globalRefs.has(name)) {
      // Name the platform server using the ref, if we can find one.
      const owner = Object.keys(survivingGlobal).find((n) =>
        extractSecretRefs({ [n]: survivingGlobal[n] }).refs.has(name),
      );
      return (
        `\`\${${name}}\` is already used by the platform-wide server ` +
        `\`${owner ?? 'unknown'}\` — rename your variable or override server ` +
        `\`${owner ?? name}\` by name.`
      );
    }
  }
  return null;
};

// ---------------------------------------------------------------------------
// Project-level custom agent rules: GET/PUT /projects/{projectId}/custom-rules
// Metadata (filename + s3Key) lives on the Project vertex `custom_rules`
// property; the .md bodies live in S3 under custom-rules/{projectId}/. GET
// returns presigned download URLs; PUT returns presigned upload URLs.
// ---------------------------------------------------------------------------

// Permanently purge an S3 object INCLUDING all noncurrent versions — the
// artifacts bucket is versioned with no noncurrent-version expiry, so a plain
// DeleteObject would only add a delete marker and leave the body retrievable.
// Best-effort: logs and swallows errors (a delete must never fail the commit).
const purgeS3Object = async (s3, bucket, key) => {
  try {
    const versions = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key }));
    // Prefix is not an exact match — keep only the entries for THIS exact key.
    const objects = [...(versions.Versions ?? []), ...(versions.DeleteMarkers ?? [])]
      .filter((v) => v.Key === key)
      .map((v) => ({ Key: v.Key, VersionId: v.VersionId }));
    if (objects.length === 0) return;
    await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }));
  } catch (err) {
    logger.error('Failed to purge S3 object', err, { key });
  }
};

const handleProjectCustomRules = async (g, response, httpMethod, projectId, userId, body) => {
  if (!userId) return response(401, { error: 'Unauthorized' });

  // Read (GET) is open to any project member so they can see which steering
  // docs the agent runs with; write (PUT) stays owner-only. Members get
  // filenames only — no presigned download URL is minted for them (below).
  const role = await fetchMembershipRole(g, projectId, userId);
  if (!role) return response(403, { error: 'Access denied' });
  const canEdit = role === 'owner';
  if (httpMethod === 'PUT' && !canEdit) {
    return response(403, { error: 'Only project owners can modify custom rules' });
  }

  const artifactsBucket = process.env.ARTIFACTS_BUCKET;
  const region = process.env.AWS_REGION || 'us-east-1';
  const s3 = new S3Client({ region });

  if (httpMethod === 'GET') {
    const result = await g.V().has('Project', 'id', projectId).valueMap('custom_rules').next();
    const raw = result.value ? getVal(result.value, 'custom_rules') : '[]';
    let docs = [];
    try {
      docs = JSON.parse(raw || '[]');
    } catch {
      docs = [];
    }

    const docsWithUrls = await Promise.all(
      docs.map(async (doc) => {
        // Members see the filename only — never a presigned download URL, so
        // the doc body stays owner-only even if the UI leaked a button.
        if (!canEdit) return { filename: doc.filename };
        if (!doc.s3Key || !artifactsBucket) return doc;
        try {
          const downloadUrl = await getSignedUrl(
            s3,
            new GetObjectCommand({ Bucket: artifactsBucket, Key: doc.s3Key }),
            { expiresIn: 3600 },
          );
          return { ...doc, downloadUrl };
        } catch {
          return doc;
        }
      }),
    );

    return response(200, { customRules: docsWithUrls });
  }

  if (httpMethod === 'PUT') {
    let data;
    try {
      data = JSON.parse(body || '{}');
    } catch {
      return response(400, { error: 'Invalid JSON body' });
    }
    const incomingDocs = Array.isArray(data.customRules) ? data.customRules : [];
    // Two-phase to avoid persisting metadata for an object that never uploaded:
    //   mode 'presign' — return upload URLs, DO NOT persist (default when the
    //                    client is about to upload new files)
    //   mode 'commit'  — persist the final set (after the browser confirms the
    //                    uploads succeeded), and for deletes. No upload URLs.
    const mode = data.mode === 'commit' ? 'commit' : 'presign';

    if (!artifactsBucket) {
      return response(500, { error: 'ARTIFACTS_BUCKET env var not configured' });
    }
    if (incomingDocs.length > MAX_CUSTOM_RULES) {
      return response(400, { error: `Maximum ${MAX_CUSTOM_RULES} custom rules per project` });
    }

    // Validate filenames + compute S3 keys once (shared by both modes).
    const docs = [];
    for (const doc of incomingDocs) {
      const filename = doc.filename || '';
      const safeBase = nodePath.basename(filename);
      if (!safeBase || safeBase !== filename || !safeBase.toLowerCase().endsWith('.md')) {
        return response(400, {
          error: `Invalid filename "${filename}". Must end in .md and contain no path separators.`,
        });
      }
      docs.push({ filename: safeBase, s3Key: `custom-rules/${projectId}/${safeBase}` });
    }

    if (mode === 'presign') {
      // Mint upload URLs only — the client uploads, then calls back with
      // mode:'commit' to persist the set that actually landed in S3.
      const uploadUrls = [];
      for (const doc of docs) {
        try {
          const uploadUrl = await getSignedUrl(
            s3,
            new PutObjectCommand({
              Bucket: artifactsBucket,
              Key: doc.s3Key,
              ContentType: 'text/markdown',
            }),
            { expiresIn: 3600 },
          );
          uploadUrls.push({ filename: doc.filename, s3Key: doc.s3Key, uploadUrl });
        } catch (err) {
          logger.error('Failed to generate presigned URL', {
            s3Key: doc.s3Key,
            error: err,
          });
        }
      }
      return response(200, { uploadUrls });
    }

    // mode 'commit' — persist the confirmed metadata to Neptune, then purge the
    // S3 objects for any keys that were removed (delete / replace-to-fewer) so a
    // "deleted" rule is actually gone, not just unlinked (bucket is versioned).
    //
    // Validate each committed object in S3 first (same HeadObject serves both):
    //   - it must exist — the two-phase flow assumes the client uploaded between
    //     presign and commit; a direct API caller could commit a filename it
    //     never uploaded, leaving dangling metadata whose GET hands out download
    //     URLs for missing objects.
    //   - it must be within the size cap — the browser enforces 100 KB, but a
    //     direct PUT has no size constraint; reject here so an oversized object
    //     is never persisted (the runtime would otherwise silently skip it).
    const checks = await Promise.all(
      docs.map(async (doc) => {
        try {
          const head = await s3.send(
            new HeadObjectCommand({ Bucket: artifactsBucket, Key: doc.s3Key }),
          );
          return { doc, exists: true, size: head.ContentLength ?? 0 };
        } catch {
          return { doc, exists: false, size: 0 };
        }
      }),
    );
    const missingDocs = checks.filter((c) => !c.exists).map((c) => c.doc.filename);
    if (missingDocs.length > 0) {
      return response(400, {
        error: `No uploaded object found for: ${missingDocs.join(', ')}. Upload the file(s) before committing.`,
      });
    }
    const oversizedDocs = checks
      .filter((c) => c.size > MAX_CUSTOM_RULE_BYTES)
      .map((c) => c.doc.filename);
    if (oversizedDocs.length > 0) {
      return response(400, {
        error: `File(s) exceed the ${MAX_CUSTOM_RULE_BYTES / 1024} KB limit: ${oversizedDocs.join(', ')}.`,
      });
    }

    const prevRes = await g.V().has('Project', 'id', projectId).valueMap('custom_rules').next();
    let prevKeys = [];
    try {
      const prevRaw = prevRes.value ? getVal(prevRes.value, 'custom_rules') : '[]';
      prevKeys = (JSON.parse(prevRaw || '[]') || []).map((d) => d.s3Key).filter(Boolean);
    } catch {
      prevKeys = [];
    }

    await g
      .V()
      .has('Project', 'id', projectId)
      .property(cardinality.single, 'custom_rules', JSON.stringify(docs))
      .next();

    const keptKeys = new Set(docs.map((d) => d.s3Key));
    const removed = prevKeys.filter((k) => !keptKeys.has(k));
    await Promise.all(removed.map((key) => purgeS3Object(s3, artifactsBucket, key)));

    return response(200, { saved: true });
  }

  return response(405, { error: 'Method not allowed' });
};

const readPublishedEnvironment = (environmentId) =>
  resolvePublishedEnvironment({
    ddb,
    tableName: process.env.ENVIRONMENT_REGISTRY_TABLE,
    environmentId,
    fallback: {
      compatibilityVersion: process.env.RUNTIME_COMPATIBILITY_VERSION || '1',
    },
  });

const handleProjectEnvironment = async (g, response, httpMethod, projectId, userId, body) => {
  if (!userId) return response(401, { error: 'Unauthorized' });
  const role = await fetchMembershipRole(g, projectId, userId);
  if (!role) return response(403, { error: 'Access denied' });

  try {
    if (httpMethod === 'GET') {
      const result = await g.V().has('Project', 'id', projectId).valueMap('environment_id').next();
      if (result.done) return response(404, { error: 'Project not found' });
      const environmentId = getVal(result.value, 'environment_id') || 'standard';
      try {
        const published = await readPublishedEnvironment(environmentId);
        return response(200, {
          environmentId,
          environment: published.environment,
          revision: published.revision,
        });
      } catch (error) {
        if (!isEnvironmentResolutionError(error)) throw error;
        // The read must stay available when the assigned environment was
        // retired or unpublished after assignment — the settings page needs
        // the current state to offer a replacement. Assigning (PUT) keeps
        // refusing unresolvable environments.
        return response(200, {
          environmentId,
          environment: null,
          revision: null,
          unavailable: { code: error.code, message: error.message },
        });
      }
    }

    if (httpMethod === 'PUT') {
      if (role !== 'owner') {
        return response(403, {
          error: 'Only project owners can assign environments',
        });
      }
      let data;
      try {
        data = JSON.parse(body || '{}');
      } catch {
        return response(400, { error: 'Invalid JSON body' });
      }
      const environmentId = String(data.environmentId || '').trim();
      if (!environmentId) return response(400, { error: 'environmentId is required' });
      const published = await readPublishedEnvironment(environmentId);
      const updatedAt = new Date().toISOString();
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(cardinality.single, 'environment_id', environmentId)
        .property(cardinality.single, 'updated_at', updatedAt)
        .next();
      return response(200, {
        environmentId,
        environment: published.environment,
        revision: published.revision,
        updatedAt,
      });
    }

    return response(405, { error: 'Method not allowed' });
  } catch (error) {
    if (isEnvironmentResolutionError(error)) {
      return response(409, { error: error.message, code: error.code });
    }
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Route: /projects/{projectId}/repos
// ---------------------------------------------------------------------------

const handleReposRoute = async (g, response, event, projectId, userId) => {
  const { httpMethod } = event;

  // Membership check — all repo routes require project membership
  const role = await fetchMembershipRole(g, projectId, userId);
  if (!role) return response(403, { error: 'Access denied' });

  if (httpMethod === 'DELETE') {
    if (role !== 'owner')
      return response(403, { error: 'Only Space Owners can remove repositories' });

    const repoUrl = event.queryStringParameters?.url;
    if (!repoUrl) return response(400, { error: 'url query parameter is required' });
    const decoded = repoUrl.startsWith('azure-devops:') ? repoUrl : decodeURIComponent(repoUrl);

    const existingRepos = await fetchRepos(g, projectId);
    const targetRepo = existingRepos.find((repo) => repo.url === decoded);
    if (!targetRepo) {
      return response(404, { error: 'Repository not found on this project' });
    }

    await g
      .V()
      .has('Project', 'id', projectId)
      .outE('HAS_REPO')
      .where(__.inV().has('Repository', 'url', decoded))
      .drop()
      .next();

    const stillReferenced = await g.V().has('Repository', 'url', decoded).inE('HAS_REPO').hasNext();
    if (!stillReferenced) {
      await g.V().has('Repository', 'url', decoded).drop().next();
    }

    if (targetRepo.role === 'primary') {
      const remainingRepos = await fetchRepos(g, projectId);
      const nextPrimaryUrl = remainingRepos[0]?.url || '';
      if (nextPrimaryUrl) {
        // Reuse the list we just fetched to avoid a redundant round-trip.
        await syncPrimaryRepo(g, projectId, nextPrimaryUrl, remainingRepos);
      }
      await g
        .V()
        .has('Project', 'id', projectId)
        .property(cardinality.single, 'git_repo', nextPrimaryUrl)
        .next();
    }

    return response(200, { removed: decoded });
  }

  // GET /projects/{projectId}/repos
  if (httpMethod === 'GET') {
    const legacyGitRepo = getVal(
      (await g.V().has('Project', 'id', projectId).valueMap('git_repo').next()).value,
      'git_repo',
    );
    if (spacePermissions(role).write) await ensureLegacyRepoMigrated(g, projectId, legacyGitRepo);
    const repos = await fetchRepos(g, projectId);
    return response(200, repos);
  }

  // POST /projects/{projectId}/repos
  if (httpMethod === 'POST') {
    if (role !== 'owner') return response(403, { error: 'Only Space Owners can add repositories' });

    const data = JSON.parse(event.body || '{}');
    if (!data.url) return response(400, { error: 'url is required' });
    if (!isValidRepoPath(data.url)) {
      return response(400, { error: 'url must be a namespace/repository path' });
    }
    const repoInputError = validateRepoRoleAndProvider(data);
    if (repoInputError) return response(400, { error: repoInputError });

    // Check for duplicates
    const duplicate = await g
      .V()
      .has('Project', 'id', projectId)
      .out('HAS_REPO')
      .has('Repository', 'url', data.url)
      .hasNext();
    if (duplicate) return response(409, { error: 'Repository already added to this project' });
    // Distinct repositories must not share a workspace checkout directory
    // (the agent would reuse one's clone for the other).
    const existingUrls = await g
      .V()
      .has('Project', 'id', projectId)
      .out('HAS_REPO')
      .values('url')
      .toList();
    const collision = findCheckoutPathCollision([...existingUrls, data.url]);
    if (collision) {
      return response(409, {
        error: `Repository ${collision.second} would share a checkout directory with ${collision.first}`,
        code: 'REPOSITORY_PATH_COLLISION',
      });
    }

    // Run quick detection (non-blocking — failures are non-fatal). Detection
    // runs against the repo's own provider so GitLab repos are detected too.
    const detectionProvider = data.provider || 'github';
    const token = await getUserGitToken(userId, detectionProvider, data.url);
    let detection = { languages: [], frameworks: [], role: guessRole(data.url), summary: '' };
    if (token) {
      try {
        detection = await detectRepoStack(data.url, token, detectionProvider);
      } catch (e) {
        logger.error('Quick detection failed', e);
      }
    }

    const newRepoId = `repo-${randomUUID()}`;
    const addedAt = new Date().toISOString();
    const repoRole = data.role || detection.role || 'unknown';
    const provider = detectionProvider;
    const detectedStack = data.detectedStack || detection.summary || '';

    await g
      .addV('Repository')
      .property('id', newRepoId)
      .property('url', data.url)
      .property('provider', provider)
      .property('role', repoRole)
      .property('detected_stack', detectedStack)
      .property('added_at', addedAt)
      .as('r')
      .V()
      .has('Project', 'id', projectId)
      .addE('HAS_REPO')
      .to('r')
      .next();

    // Reconcile role labels and the legacy git_repo field. When the new repo is
    // primary, demote any previous primary so only one remains.
    const allRepos = await fetchRepos(g, projectId);
    let primaryUrl;
    if (repoRole === 'primary') {
      await syncPrimaryRepo(g, projectId, data.url, allRepos);
      primaryUrl = data.url;
    } else {
      primaryUrl = derivePrimaryRepo(allRepos, '');
    }
    await g
      .V()
      .has('Project', 'id', projectId)
      .property(cardinality.single, 'git_repo', primaryUrl)
      .next();

    return response(201, { url: data.url, provider, role: repoRole, detectedStack, addedAt });
  }

  return response(405, { error: 'Method not allowed' });
};

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export const handler = async (event, context) => {
  const cleanupDeadline = Date.now() + 10_000;
  if (context) logger.addContext(context);
  logger.resetKeys();
  logSafeEventIfEnabled(logger, event);
  const response = buildResponse(event);

  // Handle OPTIONS for CORS
  if (event.httpMethod === 'OPTIONS') {
    return response(200, {});
  }

  let conn;
  try {
    conn = await getConnection();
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

    if (event.action === 'realtime-permissions' && !event.httpMethod && !event.requestContext) {
      return await realtimePermissions(g, store, event);
    }

    const { httpMethod, pathParameters, body, path } = event;
    const projectId = pathParameters?.projectId;
    const userId = event.requestContext?.authorizer?.claims?.sub;
    if (projectId && httpMethod !== 'GET') {
      if (!userId) return response(401, { error: 'Unauthorized' });
      const currentRole = await fetchMembershipRole(g, projectId, userId);
      // Route handlers retain their resource/Owner checks, including deletion
      // retries after graph teardown that use the retained membership record.
      if (currentRole && !spacePermissions(currentRole).write) return response(403, VIEWER_DENIED);
    }
    logger.appendKeys({
      ...(projectId && { projectId }),
      ...(userId && { userId }),
    });
    const userEmail = event.requestContext?.authorizer?.claims?.email || '';
    const isMigrateTracker = httpMethod === 'POST' && path?.endsWith('/migrate-tracker');
    const isAdminMigrationStatus =
      httpMethod === 'GET' && path?.endsWith('/admin/tracker-migration/status');
    const isAdminMigrationRun = httpMethod === 'POST' && path?.endsWith('/admin/tracker-migration');

    // POST /projects/{projectId}/migrate-tracker — owner only.
    // Backfills the tracker_* fields on this project's sprints + creates a
    // synthetic HAS_TRACKER edge if the project still uses the legacy
    // issue_integration_enabled boolean. Idempotent. See parent issue #194.
    if (isMigrateTracker) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      const role = await fetchMembershipRole(g, projectId, userId);
      if (!role) return response(403, { error: 'Access denied' });
      if (role !== 'owner') {
        return response(403, { error: 'Only project owners can migrate trackers' });
      }
      let dryRun = false;
      if (body) {
        try {
          dryRun = Boolean(JSON.parse(body)?.dryRun);
        } catch {
          return response(400, { error: 'Invalid JSON body' });
        }
      }
      const result = await runTrackerMigration(g, { projectId, dryRun });
      return response(200, result);
    }

    // GET /admin/tracker-migration/status — operator-facing whole-graph
    // count of projects + sprints still on the legacy tracker shape. Drives
    // the Admin page's "Tracker Migration" card. Implemented as a dry-run
    // of the same shared core that the per-project endpoint and the bulk
    // CLI lambda use, so the three paths cannot drift. See parent issue
    // #194 phase #198. Restricted to the Cognito `platform-admin` group
    // (see shared/authz.js).
    if (isAdminMigrationStatus) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
      const result = await runTrackerMigration(g, { dryRun: true });
      return response(200, result);
    }

    // POST /admin/tracker-migration — operator-facing bulk migration
    // trigger. Same effect as `aws lambda invoke ... migrate-tracker-fields`,
    // exposed through the API so operators don't need shell access. Body
    // `{ dryRun?: boolean }`. Idempotent. Platform-admin only.
    if (isAdminMigrationRun) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      const denied = requirePlatformAdmin(event);
      if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
      let dryRun = false;
      if (body) {
        try {
          dryRun = Boolean(JSON.parse(body)?.dryRun);
        } catch {
          return response(400, { error: 'Invalid JSON body' });
        }
      }
      const result = await runTrackerMigration(g, { dryRun });
      return response(200, result);
    }

    // Route: /projects/{projectId}/repos
    const requestPath = event.path || '';
    if (projectId && /\/repos(\/|$)/.test(requestPath)) {
      if (!userId) return response(401, { error: 'Unauthorized' });
      return await handleReposRoute(g, response, event, projectId, userId);
    }
    // Route: /projects/{projectId}/custom-mcp-servers (and .../secrets)
    if (projectId && /\/custom-mcp-servers(\/|$)/.test(requestPath)) {
      return await handleProjectCustomMcpServers(
        g,
        response,
        httpMethod,
        projectId,
        userId,
        body,
        requestPath,
      );
    }
    // Route: /projects/{projectId}/custom-rules
    if (projectId && /\/custom-rules(\/|$)/.test(requestPath)) {
      return await handleProjectCustomRules(g, response, httpMethod, projectId, userId, body);
    }
    if (projectId && /\/environment\/?$/.test(requestPath)) {
      return await handleProjectEnvironment(g, response, httpMethod, projectId, userId, body);
    }

    switch (httpMethod) {
      case 'GET':
        if (projectId) {
          // Single project lookup - verify user is a member and return their
          // role. Single round-trip: role + project valueMap + trackers all
          // fold into one traversal (parity with the list endpoint).
          if (!userId) return response(401, { error: 'Unauthorized' });

          const role = await fetchMembershipRole(g, projectId, userId);
          if (!role) return response(403, { error: 'Access denied' });
          if (event.queryStringParameters?.section === 'stageRoles')
            return response(200, await readSpaceStageRoleEnforcement(ddb, projectId));
          if (event.queryStringParameters?.section === 'deletion')
            return response(200, { archive: await readArchiveDeletedSpaces(ddb) });
          const single = await g
            .V()
            .has('Project', 'id', projectId)
            .project('vertex', 'trackers')
            .by(__.valueMap())
            .by(projectTrackersFoldStep())
            .next();
          if (single.done) return response(403, { error: 'Access denied' });
          const pBundle = single.value;
          const v = pBundle instanceof Map ? pBundle.get('vertex') : pBundle.vertex;
          const trackerMaps =
            (pBundle instanceof Map ? pBundle.get('trackers') : pBundle.trackers) ?? [];
          const legacyGitRepo = getVal(v, 'git_repo');

          // Lazy migration: ensure legacy git_repo has a corresponding Repository vertex
          if (spacePermissions(role).write)
            await ensureLegacyRepoMigrated(g, projectId, legacyGitRepo);
          const repos = await fetchRepos(g, projectId);
          const v2Settings = readV2Settings(v);
          const project = {
            id: getVal(v, 'id') || projectId,
            name: getVal(v, 'name'),
            gitProvider: getVal(v, 'git_provider') || 'github',
            gitRepo: derivePrimaryRepo(repos, legacyGitRepo),
            agentCli: getVal(v, 'agent_cli') || 'kiro',
            cliModels: parseCliModels(getVal(v, 'cli_models')),
            tierModels: parseTierModels(getVal(v, 'tier_models')),
            issueIntegrationEnabled: getVal(v, 'issue_integration_enabled') === 'true',
            createdAt: getVal(v, 'created_at') || new Date().toISOString(),
            // Legacy projects created before updated_at existed fall back to created_at.
            updatedAt: getVal(v, 'updated_at') || getVal(v, 'created_at') || null,
            userRole: role,
            permissions: spacePermissions(role),
            trackers: trackerMaps.map(mapBinding),
            repos,
            ...v2Settings,
            // The platform's native-execution flag ('enabled' | 'disabled'), so
            // the browser can offer the native engine. A platform setting, not
            // a space setting: reported on this single-space response only, and
            // only for a v2 space, the kind that holds intents.
            // `nativeMethodology` is the space setting that names the
            // methodology of the space's native intents and holds its settings
            // (shared/native-methodology.js). It is reported whatever the flag
            // says, with the default filled in when the space set nothing, and
            // with the connections the space holds for its repositories.
            ...(v2Settings.kind === 'v2'
              ? {
                  nativeExecution: await fetchNativeExecution(),
                  nativeMethodology: await reportNativeMethodology(
                    projectId,
                    storedNativeMethodology(v, projectId),
                    role,
                  ),
                }
              : {}),
            ...readDirectorySettings(v),
          };
          return response(200, withLegacyTracker(project));
        }

        // List projects - only return projects where the current user is a member.
        // Trackers fold into the same traversal so we don't fan out into N+1
        // per-project fetches.
        if (!userId) return response(401, { error: 'Unauthorized' });

        // The space directory: discoverable spaces for any signed-in user.
        if (event.queryStringParameters?.discoverable === '1') {
          const spaces = await listDiscoverableSpaces({
            g,
            store: membershipStore,
            userId,
            onError: (failures) =>
              logger.error('Discoverable spaces failed to load and were omitted', {
                count: failures.length,
                spaces: failures.map(({ spaceId, error }) => ({
                  spaceId,
                  error: error?.name,
                  message: error?.message,
                })),
              }),
          });
          return response(200, spaces);
        }

        if (event.queryStringParameters?.archived === '1') {
          const denied = requirePlatformAdmin(event);
          if (denied)
            return response(denied.statusCode, { error: denied.error, code: denied.code });
          return response(200, await listArchivedSpaces(g));
        }

        const paged = event.queryStringParameters?.paged === '1';
        const projects = [];
        let nextToken = paged ? event.queryStringParameters?.nextToken : undefined;
        do {
          const membershipPage = await membershipStore.listUserSpaces(userId, nextToken);
          const settled = await Promise.allSettled(
            membershipPage.items.map(async (membership) => {
              const pid = membership.pk.slice('SPACE#'.length);
              // Index propagation cannot re-authorize a revoked member or preserve an old role.
              const role = await fetchMembershipRole(g, pid, userId);
              if (!role) return null;
              const result = await g
                .V()
                .has('Project', 'id', pid)
                .project('vertex', 'trackers')
                .by(__.valueMap())
                .by(projectTrackersFoldStep())
                .next();
              if (result.done) return null;
              const pBundle = result.value;
              const v = pBundle instanceof Map ? pBundle.get('vertex') : pBundle.vertex;
              const trackerMaps =
                (pBundle instanceof Map ? pBundle.get('trackers') : pBundle.trackers) ?? [];
              const legacyGitRepo = getVal(v, 'git_repo');

              if (spacePermissions(role).write)
                await ensureLegacyRepoMigrated(g, pid, legacyGitRepo);
              const directory = readDirectorySettings(v);
              // Requests to join exist only in a discoverable space and only
              // its Owners decide them, so every other space skips the count.
              // It runs beside the repository read, and a failed count leaves
              // the number out instead of dropping the space from the list.
              const [repos, pendingAccessRequests] = await Promise.all([
                fetchRepos(g, pid),
                directory.discoverable && spacePermissions(role).manage
                  ? membershipStore.countRequests(pid).catch((error) => {
                      logger.warn('Access request count failed and was omitted', {
                        projectId: pid,
                        error: error?.name,
                      });
                      return undefined;
                    })
                  : undefined,
              ]);

              return withLegacyTracker({
                id: pid,
                name: getVal(v, 'name'),
                gitProvider: getVal(v, 'git_provider') || 'github',
                gitRepo: derivePrimaryRepo(repos, legacyGitRepo),
                agentCli: getVal(v, 'agent_cli') || 'kiro',
                cliModels: parseCliModels(getVal(v, 'cli_models')),
                tierModels: parseTierModels(getVal(v, 'tier_models')),
                issueIntegrationEnabled: getVal(v, 'issue_integration_enabled') === 'true',
                createdAt: getVal(v, 'created_at') || new Date().toISOString(),
                // Legacy projects created before updated_at existed fall back to created_at.
                updatedAt: getVal(v, 'updated_at') || getVal(v, 'created_at') || null,
                userRole: role,
                permissions: spacePermissions(role),
                trackers: trackerMaps.map(mapBinding),
                repos,
                ...readV2Settings(v),
                ...directory,
                pendingAccessRequests,
              });
            }),
          );
          // Don't let one project's enrichment failure 500 the whole list.
          const failed = settled.filter((r) => r.status === 'rejected');
          if (failed.length > 0) {
            logger.error('Projects failed to enrich and were omitted', {
              count: failed.length,
              reasons: failed.map((f) => f.reason?.message),
            });
          }
          projects.push(
            ...settled
              .filter((r) => r.status === 'fulfilled')
              .map((r) => r.value)
              .filter(Boolean),
          );
          nextToken = membershipPage.nextToken;
          if (paged) return response(200, { items: projects, nextToken });
        } while (nextToken);
        return response(200, projects);

      case 'POST': {
        if (!userId) return response(401, { error: 'Unauthorized' });

        const data = JSON.parse(body);
        const id = randomUUID();
        const createdAt = new Date().toISOString();

        // Support both legacy `gitRepo` (string) and new `repos` (array) input.
        // SECURITY: repo urls become `git clone` targets in the v2 workspace.
        // The multi-repo `repos[]` entries must be safe namespace/repository
        // paths. The legacy `gitRepo` string also accepts shell-safe freeform
        // values for backward compatibility.
        if (data.repos !== undefined && !Array.isArray(data.repos)) {
          return response(400, { error: 'repos must be an array' });
        }
        // Copy so the legacy-fallback push below never mutates the parsed body.
        const inputRepos = [...(data.repos || [])];
        const legacyGitRepo = data.gitRepo || '';

        for (const repo of inputRepos) {
          if (!isValidRepoPath(repo.url)) {
            return response(400, {
              error: `Invalid repository url "${repo.url}". Expected "namespace/repository" path.`,
            });
          }
          const repoInputError = validateRepoRoleAndProvider(repo);
          if (repoInputError) return response(400, { error: repoInputError });
        }
        if (legacyGitRepo && !isValidRepoPath(legacyGitRepo) && !isSafeRepo(legacyGitRepo)) {
          return response(400, { error: `Invalid gitRepo "${legacyGitRepo}".` });
        }

        if (inputRepos.length === 0 && legacyGitRepo) {
          inputRepos.push({
            url: legacyGitRepo,
            provider: data.gitProvider || 'github',
            role: 'primary',
          });
        }

        const collision = findCheckoutPathCollision(inputRepos.map((repo) => repo.url));
        if (collision) {
          return response(400, {
            error: `Repositories ${collision.first} and ${collision.second} would share a checkout directory`,
            code: 'REPOSITORY_PATH_COLLISION',
          });
        }

        const primaryUrl = derivePrimaryRepo(inputRepos, '');

        // Only the description is accepted at creation; spaces start private.
        const createDirectory = normalizeDirectoryInput({ description: data.description });
        if (!createDirectory.valid) return response(400, { error: createDirectory.error });
        const description = createDirectory.value.description ?? '';
        const issueIntegrationEnabled = data.issueIntegrationEnabled === true;
        const cliModelsValidation = normalizeCliModels(data.cliModels);
        if (!cliModelsValidation.valid) {
          return response(400, {
            error: 'Invalid cliModels configuration',
            issues: cliModelsValidation.issues,
          });
        }
        const cliModels = cliModelsValidation.value;
        // Per-project tier-model overrides (shared/tier-models.js): merged OVER
        // the Admin global tier config at intent create (project wins per row
        // per CLI).
        const tierModelsValidation = normalizeTierModels(data.tierModels);
        if (!tierModelsValidation.valid) {
          return response(400, {
            error: 'Invalid tierModels configuration',
            issues: tierModelsValidation.issues,
          });
        }
        const tierModels = tierModelsValidation.value;

        // v2 is the only supported project kind: reject explicit v1 creation,
        // and treat an omitted kind as v2. Existing pre-freeze v1 projects are
        // read-only (their execution runtime was deleted).
        if (data.kind === 'v1') {
          return response(400, {
            error: 'v1 projects can no longer be created; v2 is the only supported project kind',
          });
        }
        const kind = 'v2';
        const parkValidation = normalizeParkReleaseSeconds(data.parkReleaseSeconds);
        if (!parkValidation.valid) return response(400, { error: parkValidation.error });
        const parallelValidation = normalizeMaxParallelUnits(data.maxParallelUnits);
        if (!parallelValidation.valid) return response(400, { error: parallelValidation.error });
        const prValidation = normalizePrStrategy(data.prStrategy);
        if (!prValidation.valid) return response(400, { error: prValidation.error });
        const skipValidation = normalizeStageSkipping(data.stageSkipping);
        if (!skipValidation.valid) return response(400, { error: skipValidation.error });
        const laneSyncValidation = normalizeLaneSyncPolicy(data.laneSyncPolicy);
        if (!laneSyncValidation.valid) return response(400, { error: laneSyncValidation.error });
        // The recommended CLI is advisory (selection is enforced at intent
        // start), so a settings read failure must not block space creation.
        let disabledClis = [];
        try {
          disabledClis = await readDisabledClis(ssm, process.env.AGENT_SETTINGS_SSM_PREFIX || '');
        } catch (err) {
          logger.warn('[create] disabled-clis read failed', { error: err?.message });
        }
        if (data.agentCli && disabledClis.includes(data.agentCli)) {
          const disabledError = agentCliDisabledError(data.agentCli);
          return response(disabledError.statusCode, disabledError.body);
        }
        const agentCli = data.agentCli || defaultAgentCli(disabledClis);
        const v2Settings = {
          kind,
          workflowId: data.workflowId || DEFAULT_V2_WORKFLOW_ID,
          // Empty pin = "resolve latest at intent create" (left to the intents API).
          workflowVersion: Number.isInteger(data.workflowVersion) ? data.workflowVersion : null,
          // Scope is NOT a project property — it is chosen per-intent.
          parkReleaseSeconds: parkValidation.value,
          maxParallelUnits: parallelValidation.value,
          prStrategy: prValidation.value,
          stageSkipping: skipValidation.value,
          laneSyncPolicy: laneSyncValidation.value,
        };

        if (
          data.environmentId !== undefined &&
          (typeof data.environmentId !== 'string' || !data.environmentId.trim())
        ) {
          return response(400, { error: 'environmentId must be a non-empty string' });
        }
        // Validate an explicit selection before writing the space. Only the
        // inherited default may fall back to Standard.
        const requestedEnvironmentId = data.environmentId?.trim();
        if (requestedEnvironmentId) {
          try {
            await readPublishedEnvironment(requestedEnvironmentId);
          } catch (error) {
            if (isEnvironmentResolutionError(error)) {
              return response(409, { error: error.message, code: error.code });
            }
            throw error;
          }
        }
        // The platform's default environment for new spaces; Standard if unset
        // or no longer published (shared/environment-default.js).
        const environmentId =
          requestedEnvironmentId ??
          (await resolveDefaultEnvironmentId({
            ddb,
            tableName: process.env.ENVIRONMENT_REGISTRY_TABLE,
            fallback: { compatibilityVersion: process.env.RUNTIME_COMPATIBILITY_VERSION || '1' },
            onFallback: (error, configured) =>
              logger.warn('Default environment unavailable; new space uses Standard', {
                environmentId: configured,
                code: error?.code,
                error: error?.message,
              }),
          }));

        // Create the project vertex with creator tracking
        const createV = g
          .addV('Project')
          .property('id', id)
          .property('name', data.name)
          .property('git_provider', data.gitProvider || 'github')
          .property('git_repo', primaryUrl)
          .property('agent_cli', agentCli)
          .property('cli_models', JSON.stringify(cliModels))
          .property('tier_models', JSON.stringify(tierModels))
          .property('issue_integration_enabled', issueIntegrationEnabled ? 'true' : 'false')
          .property('kind', kind)
          .property('description', description)
          .property('created_by', userId)
          .property('created_at', createdAt)
          .property('updated_at', createdAt)
          .property('workflow_id', v2Settings.workflowId)
          .property(
            'workflow_version',
            v2Settings.workflowVersion == null ? '' : String(v2Settings.workflowVersion),
          )
          .property('park_release_seconds', String(v2Settings.parkReleaseSeconds))
          .property('max_parallel_units', String(v2Settings.maxParallelUnits))
          .property('pr_strategy', v2Settings.prStrategy)
          .property('stage_skipping', v2Settings.stageSkipping)
          .property('lane_sync_policy', v2Settings.laneSyncPolicy)
          .property('environment_id', environmentId);
        await createV.next();

        // Create Repository vertices and HAS_REPO edges. Normalize so at most
        // one repo keeps the `primary` role: `primaryUrl` is the canonical
        // primary (first explicit primary, else first repo); any other repo
        // that asked for `primary` is demoted to `secondary`.
        const reposOut = [];
        for (const repo of inputRepos) {
          const repoId = `repo-${randomUUID()}`;
          const addedAt = new Date().toISOString();
          const requestedRole = repo.role || guessRole(repo.url);
          const repoRole =
            requestedRole === 'primary' && repo.url !== primaryUrl ? 'secondary' : requestedRole;
          const provider = repo.provider || data.gitProvider || 'github';

          await g
            .addV('Repository')
            .property('id', repoId)
            .property('url', repo.url)
            .property('provider', provider)
            .property('role', repoRole)
            .property('detected_stack', repo.detectedStack || '')
            .property('added_at', addedAt)
            .as('r')
            .V()
            .has('Project', 'id', id)
            .addE('HAS_REPO')
            .to('r')
            .next();

          reposOut.push({
            url: repo.url,
            provider,
            role: repoRole,
            detectedStack: repo.detectedStack || '',
            addedAt,
          });
        }

        // Ensure the User vertex exists
        const userExists = await g.V().has('User', 'id', userId).hasNext();
        if (!userExists) {
          await g.addV('User').property('id', userId).property('email', userEmail).next();
        }

        // Membership and its baseline history commit together.
        await membershipStore.change({
          spaceId: id,
          userId,
          actorId: userId,
          role: 'owner',
          action: 'space-created',
        });

        // Notification event for integrations (best-effort, never throws).
        await publishNotificationEvent('space.created', {
          eventId: id,
          projectId: id,
          name: data.name,
          createdById: userId,
          createdByEmail: userEmail,
          gitProvider: data.gitProvider || 'github',
          repoCount: reposOut.length,
          createdAt,
        });

        return response(201, {
          id,
          name: data.name,
          description,
          gitProvider: data.gitProvider || 'github',
          gitRepo: primaryUrl,
          agentCli,
          cliModels,
          tierModels,
          issueIntegrationEnabled,
          createdAt,
          updatedAt: createdAt,
          repos: reposOut,
          environmentId,
          ...v2Settings,
        });
      }

      case 'PUT': {
        if (!userId) return response(401, { error: 'Unauthorized' });

        if (event.queryStringParameters?.section === 'archive') {
          const denied = requirePlatformAdmin(event);
          if (denied)
            return response(denied.statusCode, { error: denied.error, code: denied.code });
          let archived;
          try {
            archived = JSON.parse(body)?.archived;
          } catch {
            return response(400, { error: 'Invalid JSON body' });
          }
          if (archived !== false)
            return response(400, {
              error: 'archived must be false: delete a space to archive it.',
            });
          if (!(await isSpaceArchived(g, projectId)))
            return response(404, { error: 'Archived space not found' });
          await restoreSpace({
            g,
            memberships: membershipStore,
            spaceId: projectId,
            actorId: userId,
          });
          logger.info('Space restored', { projectId, actor: userId });
          return response(200, { id: projectId, archived: false });
        }

        // Owners can update project settings
        const updaterRole = await fetchMembershipRole(g, projectId, userId);
        if (!updaterRole) return response(403, { error: 'Access denied' });
        if (updaterRole !== 'owner') {
          return response(403, { error: 'Only project owners can update settings' });
        }

        if (event.queryStringParameters?.section === 'stageRoles') {
          let override;
          try {
            override = JSON.parse(body)?.override;
          } catch {
            return response(400, { error: 'Invalid JSON body' });
          }
          if (typeof override !== 'boolean' && override !== null)
            return response(400, {
              error: 'override must be true, false, or null to follow the platform default.',
            });
          await writeSpaceStageRoleOverride(ddb, projectId, override);
          return response(200, await readSpaceStageRoleEnforcement(ddb, projectId));
        }

        const data = JSON.parse(body);
        // Checked as a whole before the first write (checkSpaceSave).
        const { refused: refusedField, checked } = await checkSpaceSave(g, projectId, data);
        if (refusedField) return response(refusedField.status, refusedField.body);
        const {
          nativeMethodologySet,
          normalizedNativeMethodology,
          nativeMethodologyConnect,
          directory,
          normalizedCliModels,
          normalizedTierModels,
          normalizedParkReleaseSeconds,
          normalizedMaxParallelUnits,
          normalizedPrStrategy,
          normalizedConversationLanguage,
          conversationLanguageSet,
          normalizedStageSkipping,
          normalizedLaneSyncPolicy,
        } = checked;
        // A repository that the setting names with a provider gets a
        // connection of the space (shared/methodology-connections.js). This
        // is the last step before the first write: a repository that gets
        // none refuses the save, and no other field can refuse it afterwards.
        // A setting without such a repository contacts no repository and no
        // other service.
        if (nativeMethodologySet) {
          const refused = await connectNativeMethodology({
            projectId,
            userId,
            actorName:
              event.requestContext?.authorizer?.claims?.name ||
              event.requestContext?.authorizer?.claims?.email ||
              null,
            setting: normalizedNativeMethodology,
            connect: nativeMethodologyConnect,
          });
          if (refused) return response(refused.status, refused.body);
        }
        if (data.name) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'name', data.name)
            .next();
        }
        if (data.gitRepo !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'git_repo', data.gitRepo)
            .next();
          if (data.gitRepo) {
            await ensureLegacyRepoMigrated(g, projectId, data.gitRepo, data.gitProvider);
            await syncPrimaryRepo(g, projectId, data.gitRepo);
          }
        }
        if (data.gitProvider) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'git_provider', data.gitProvider)
            .next();
        }
        if (data.agentCli) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'agent_cli', data.agentCli)
            .next();
        }
        if (data.cliModels !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'cli_models', JSON.stringify(normalizedCliModels))
            .next();
        }
        if (data.tierModels !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'tier_models', JSON.stringify(normalizedTierModels))
            .next();
        }
        if (data.issueIntegrationEnabled !== undefined) {
          const vertex = g.V().has('Project', 'id', projectId);
          await vertex
            .property(
              cardinality.single,
              'issue_integration_enabled',
              data.issueIntegrationEnabled ? 'true' : 'false',
            )
            .next();
        }
        // v2 settings — owner tunable. Only meaningful for v2 projects;
        // writing them on a v1 project is harmless (readV2Settings ignores them).
        if (data.parkReleaseSeconds !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(
              cardinality.single,
              'park_release_seconds',
              String(normalizedParkReleaseSeconds),
            )
            .next();
        }
        // Concurrency cap for parallel unit lanes (docs/v2-parallel.md WP5).
        if (data.maxParallelUnits !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'max_parallel_units', String(normalizedMaxParallelUnits))
            .next();
        }
        // PR delivery strategy: explicit override or platform inheritance.
        if (data.prStrategy !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'pr_strategy', normalizedPrStrategy)
            .next();
        }
        // Conversation language for agent-authored prose (#784). Stored as the
        // resolved { tag, englishName, nativeName } JSON; '' clears it.
        if (conversationLanguageSet) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(
              cardinality.single,
              'conversation_language',
              normalizedConversationLanguage ? JSON.stringify(normalizedConversationLanguage) : '',
            )
            .next();
        }
        // Per-project stage-skipping override (shared/stage-skip.js).
        if (data.stageSkipping !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'stage_skipping', normalizedStageSkipping)
            .next();
        }
        // Per-project lane sync override (shared/lane-sync-policy.js).
        if (data.laneSyncPolicy !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'lane_sync_policy', normalizedLaneSyncPolicy)
            .next();
        }
        if (data.workflowId !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'workflow_id', data.workflowId || DEFAULT_V2_WORKFLOW_ID)
            .next();
        }
        if (data.workflowVersion !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(
              cardinality.single,
              'workflow_version',
              Number.isInteger(data.workflowVersion) ? String(data.workflowVersion) : '',
            )
            .next();
        }
        // Stored as JSON; '' when the space is back on the default.
        if (nativeMethodologySet) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(
              cardinality.single,
              'native_methodology',
              normalizedNativeMethodology ? JSON.stringify(normalizedNativeMethodology) : '',
            )
            .next();
        }
        if (directory.value.description !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(cardinality.single, 'description', directory.value.description)
            .next();
        }
        if (directory.value.discoverable !== undefined) {
          await g
            .V()
            .has('Project', 'id', projectId)
            .property(
              cardinality.single,
              'discoverable',
              directory.value.discoverable ? 'true' : 'false',
            )
            .next();
          // Hidden again: nobody can be waiting on a space they can no longer find.
          if (!directory.value.discoverable) await membershipStore.deleteSpaceRequests(projectId);
        }
        // Stamp updated_at on every successful settings change so lists can
        // sort by recency.
        const updatedAt = new Date().toISOString();
        await g
          .V()
          .has('Project', 'id', projectId)
          .property(cardinality.single, 'updated_at', updatedAt)
          .next();
        // Only once the setting is stored, and behind every other write, do
        // the connections of repositories it no longer names go: until then
        // the earlier setting is in force, and a removal that fails leaves
        // nothing else of the save undone.
        const nativeMethodologyConnections = nativeMethodologySet
          ? await settleMethodologyConnections(projectId, normalizedNativeMethodology)
          : undefined;
        return response(200, {
          id: projectId,
          ...data,
          ...directory.value,
          updatedAt,
          ...(normalizedCliModels !== undefined ? { cliModels: normalizedCliModels } : {}),
          ...(normalizedTierModels !== undefined ? { tierModels: normalizedTierModels } : {}),
          ...(normalizedParkReleaseSeconds !== undefined
            ? { parkReleaseSeconds: normalizedParkReleaseSeconds }
            : {}),
          ...(normalizedMaxParallelUnits !== undefined
            ? { maxParallelUnits: normalizedMaxParallelUnits }
            : {}),
          ...(normalizedPrStrategy !== undefined ? { prStrategy: normalizedPrStrategy } : {}),
          ...(normalizedStageSkipping !== undefined
            ? { stageSkipping: normalizedStageSkipping }
            : {}),
          ...(conversationLanguageSet
            ? { conversationLanguage: normalizedConversationLanguage }
            : {}),
          ...(normalizedLaneSyncPolicy !== undefined
            ? { laneSyncPolicy: normalizedLaneSyncPolicy }
            : {}),
          ...(nativeMethodologySet
            ? {
                nativeMethodology: {
                  ...describeNativeMethodology(normalizedNativeMethodology),
                  connections: nativeMethodologyConnections,
                },
              }
            : {}),
        });
      }

      case 'DELETE':
        if (!userId) return response(401, { error: 'Unauthorized' });

        // A platform admin deletes an archived space for good; every other
        // delete is a Space Owner's, and archives when the platform says so.
        const permanent = event.queryStringParameters?.permanent === '1';
        const archived = await isSpaceArchived(g, projectId);
        if (permanent) {
          const denied = requirePlatformAdmin(event);
          if (denied)
            return response(denied.statusCode, { error: denied.error, code: denied.code });
          if (!archived) return response(404, { error: 'Archived space not found' });
        } else {
          const deletingMember = await membershipStore.get(projectId, userId);
          if (deletingMember?.membershipRole !== 'owner')
            return response(403, { error: 'Only Space Owners can delete spaces' });
          // A repeated delete must not remove what the first one kept.
          if (archived) return response(204, {});
          const archive = await readArchiveDeletedSpaces(ddb);
          // The Owner confirmed an archive, and the setting changed since.
          if (event.queryStringParameters?.archive === '1' && !archive)
            return response(409, {
              error:
                'Deleting a space is now permanent on this platform. Nothing was deleted. Close this dialog and try again to review.',
            });
          if (archive && (await g.V().has('Project', 'id', projectId).hasNext())) {
            await archiveSpace({
              g,
              processStore: store,
              memberships: membershipStore,
              spaceId: projectId,
              actorId: userId,
              actor: userEmail || userId,
            });
            logger.info('Space archived', { projectId, actor: userId });
            return response(204, {});
          }
        }
        const finalWrites = [spaceNotificationSettingsDelete(projectId)];
        const beforeRemove = async (memberId) => {
          requireYjsCleanupTime(cleanupDeadline);
          await invalidateTrackerBindingsByDelegator(g, memberId, 'space_deleted', projectId);
          await invalidateProjectBindingsByDelegator(ddb, projectId, memberId, 'space_deleted', {
            actor: userId,
          });
        };
        // If graph teardown succeeded but the final membership transaction failed,
        // the same owner can finish cleanup on retry without granting content access.
        if (!(await g.V().has('Project', 'id', projectId).hasNext())) {
          await writeSpaceStageRoleOverride(ddb, projectId, null);
          await membershipStore.deleteSpaceMembers(projectId, userId, {
            beforeRemove,
            finalWrites,
          });
          return response(204, {});
        }

        // Full cascade. A project owns many intents; each intent owns an entire
        // EXEC#<id> DynamoDB partition (META, stages, events, gates, METRIC#,
        // outputs, sensors, steering, units), intent-scoped Yjs realtime docs,
        // and a Neptune subgraph. Dropping only the Project vertex (the old
        // behavior) orphaned ALL of that — a permanent leak since the process
        // table has no TTL. So we delete every child intent with the SAME
        // hardened, intent_id-guarded cascade the intents lambda uses
        // (force:true — a RUNNING intent is retired + its session stopped, then
        // deleted; project delete is an owner-level teardown, not a per-intent
        // guard). Ordering mirrors the intent cascade: child data first, the
        // Project vertex LAST, so a partial failure leaves the project listed
        // and the delete is simply retryable.
        {
          const actor = userEmail || userId;
          const legacySprintIds = await g
            .V()
            .has('Project', 'id', projectId)
            .out('HAS_SPRINT')
            .hasLabel('Sprint')
            .values('id')
            .toList();
          for (const [type, scopeId] of [
            ['project', projectId],
            ...legacySprintIds.map((sprintId) => ['sprint', sprintId]),
          ]) {
            requireYjsCleanupTime(cleanupDeadline);
            await revokeYjsScope({
              ddb,
              table: process.env.YJS_DOCUMENTS_TABLE,
              type,
              id: scopeId,
              bucket: process.env.ARTIFACTS_BUCKET,
              deadline: cleanupDeadline,
            });
          }
          const execs = await store.listProjectExecutions({ projectId, limit: 1000 });
          const failures = [];
          for (const execMeta of execs) {
            requireYjsCleanupTime(cleanupDeadline);
            const intentId = execMeta.intentId ?? execMeta.executionId;
            try {
              await deleteIntentCascade({
                g,
                store,
                ddb,
                agentcore,
                lambdaClient,
                intentId,
                meta: execMeta,
                yjsTable: process.env.YJS_DOCUMENTS_TABLE,
                cleanupDeadline,
                agentcoreRuntimeTarget: runtimeTargetInput(
                  execMeta,
                  process.env.AGENTCORE_RUNTIME_ARN || '',
                ),
                sessionCleanupStore,
                artifactsBucket: process.env.ARTIFACTS_BUCKET || '',
                actor,
                retireExecutionGrants: (reason) =>
                  retireExecutionGrants(intentId, reason, execMeta.orchestratorRunId ?? null),
                force: true,
              });
            } catch (err) {
              if (err?.code === 'YJS_CLEANUP_PENDING') throw err;
              logger.error('Project delete: intent cascade failed', {
                intentId,
                error: err,
              });
              failures.push(intentId);
            }
          }
          // If any intent failed to purge, stop BEFORE dropping the project
          // vertex so the project (and its remaining intents) stay listed and
          // the whole delete can be re-run.
          if (failures.length) {
            return response(500, {
              error: `Failed to delete ${failures.length} of ${execs.length} intent(s); project not removed. Retry the delete.`,
              intents: failures,
            });
          }

          // Space-scoped agent credentials are independent SecureStrings.
          // Delete both provider parameters before graph teardown so a failed
          // cleanup leaves the Project vertex available for a safe retry.
          await deleteCredentialScope(ssm, {
            base: process.env.AGENT_SETTINGS_SSM_PREFIX || '',
            source: 'space',
            projectId,
          });

          // Project-scoped Neptune vertices the per-intent cascade deliberately
          // spares (they are cross-intent by design): the team knowledge corpus
          // and learning-rule guardrails anchored on the Project
          // (graph-writer.js HAS_KNOWLEDGE / HAS_LEARNING).
          await g
            .V()
            .has('Project', 'id', projectId)
            .out('HAS_KNOWLEDGE', 'HAS_LEARNING')
            .drop()
            .next();

          // Associated Repository vertices. drop() on an empty traversal is a
          // no-op, so a rejection here is a real error — let it propagate to the
          // handler-level catch instead of being swallowed.
          await g
            .V()
            .has('Project', 'id', projectId)
            .out('HAS_REPO')
            .hasLabel('Repository')
            .drop()
            .next();

          // An admin's authority is not a membership, so the archived vertex
          // goes last: until then the space stays listed and can be retried.
          if (permanent) {
            await membershipStore.recordSpaceEvent({
              spaceId: projectId,
              actorId: userId,
              action: 'space-deleted',
            });
            await writeSpaceStageRoleOverride(ddb, projectId, null);
            await membershipStore.deleteSpaceMembers(projectId, userId, {
              asAdmin: true,
              beforeRemove,
              finalWrites,
            });
            await g.V().has('Project', 'id', projectId).drop().next();
            logger.info('Archived space deleted', {
              projectId,
              actor,
              intentsPurged: execs.length,
            });
            return response(204, {});
          }

          // Drain other memberships while retaining this owner's retry permission.
          await membershipStore.deleteSpaceMembers(projectId, userId, {
            keepActor: true,
            beforeRemove,
          });
          await g.V().has('Project', 'id', projectId).drop().next();
          await writeSpaceStageRoleOverride(ddb, projectId, null);
          await membershipStore.deleteSpaceMembers(projectId, userId, {
            beforeRemove,
            finalWrites,
          });
          logger.info('Project deleted', {
            projectId,
            actor,
            intentsPurged: execs.length,
          });
          return response(204, {});
        }

      default:
        return response(405, { error: 'Method not allowed' });
    }
  } catch (err) {
    if (err.statusCode) return response(err.statusCode, { error: err.message });
    if (err?.code === 'YJS_CLEANUP_PENDING')
      return response(409, {
        error: 'Collaboration cleanup is in progress. Retry deletion shortly.',
        code: 'deletion_pending',
      });
    logger.error('Unhandled error', err);
    return response(500, {
      error: 'Internal server error',
      message: err.message,
      neptune: process.env.NEPTUNE_ENDPOINT,
    });
  } finally {
    if (conn) {
      try {
        await conn.close();
      } catch (e) {
        logger.error('Error closing connection', e);
      }
    }
  }
};
