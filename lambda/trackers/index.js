import { parseGithubRepo } from '../shared/github-instance.js';
import { githubInstanceSecrets } from '../shared/git-providers/github-instance.js';
import { validTenant } from '../shared/git-providers/azure-devops-oauth.js';
import { spacePermissions, VIEWER_DENIED } from '../shared/space-permissions.js';
import { parseGitlabRepo } from '../shared/gitlab-instance.js';
import { gitlabInstanceSecrets } from '../shared/git-providers/gitlab-instance.js';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { getUrlAndHeaders } from 'gremlin-aws-sigv4/lib/utils.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  DeleteCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { SSMClient, DeleteParameterCommand } from '@aws-sdk/client-ssm';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
  PutSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import { requirePlatformAdmin } from '../shared/authz.js';
import { trackerBindingProjectionStep, mapBinding } from '../shared/trackers.js';
import { fetchMembershipRole } from '../shared/space-membership.js';
import { getGitConnection, deleteGitConnection } from '../shared/git-connection-store.js';
import {
  OAUTH_ACCOUNT_MISMATCH_ERROR,
  OAUTH_STATE_USED_ERROR,
  decodeOAuthState,
} from '../shared/git-oauth.js';
import { consumeOAuthStateNonce, issueOAuthStateNonce } from '../shared/oauth-state-store.js';
import {
  invalidateBindingsByCredentialRef,
  oauthCredentialRef,
} from '../shared/source-control-bindings.js';
import { createProcessStore } from '../shared/v2-process-store.js';
import { broadcastToIntentChannel } from '../shared/ws-fanout.js';
import { getProvider, KNOWN_PROVIDERS, ProviderError } from './providers/index.js';
import { jiraBindingContext, prepareJiraDelegation, writeJiraBinding } from './jira-binding.js';
import { invalidateTrackerBindingsByDelegator } from '../shared/tracker-binding-delegation.js';
import { createDeliverySynchronizer } from './delivery-sync.js';
import {
  buildAuthorizeUrl,
  exchangeCode,
  listAccessibleResources,
  persistConnection,
} from './providers/jira-cloud.js';
import { INVALID_PAGE_ERROR, parsePageParam } from '../shared/list-page.js';
import { parseAzureBoardsProject } from '../shared/git-providers/azure-boards-project.js';

const DriverRemoteConnection = gremlin.driver.DriverRemoteConnection;
const traversal = gremlin.process.AnonymousTraversalSource.traversal;
const { cardinality, merge, statics: __, t } = gremlin.process;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});
const secrets = new SecretsManagerClient({});
const lambda = new LambdaClient({});
const processStore = createProcessStore({ ddb });

// Structured logger (Powertools). serviceName defaults to 'trackers' and is
// overridden by POWERTOOLS_SERVICE_NAME; level via POWERTOOLS_LOG_LEVEL.
const logger = new Logger({ persistentKeys: { component: 'trackers' } });

const TRACKER_GIT_PROVIDERS = new Map([
  ['github-issues', 'github'],
  ['gitlab-issues', 'gitlab'],
  ['azure-boards', 'azure-devops'],
]);

const BOARDS_ERRORS = new Map([
  ['INVALID_BOARDS_PROJECT', [400, 'Invalid Azure Boards project']],
  ['INVALID_BOARDS_QUERY', [400, 'Invalid Azure Boards work item query']],
  [
    'BOARDS_PROJECT_MISMATCH',
    [
      403,
      'The Azure Boards project must belong to an attached repository with an active connection',
    ],
  ],
  ['BOARDS_ACCESS_DENIED', [403, 'The delegated connection does not have access to Azure Boards']],
  ['BOARDS_WORK_ITEM_NOT_FOUND', [404, 'Work item was not found in the bound project']],
  ['BOARDS_DISABLED', [409, 'Azure Boards is disabled for this project']],
]);

const invokeSourceControl = async ({ projectId, provider, repository, operation, args = {} }) => {
  const functionName = process.env.SOURCE_CONTROL_FUNCTION;
  if (!functionName) throw new ProviderError(503, 'Project source control is not configured');
  const result = await lambda.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'RequestResponse',
      Payload: Buffer.from(
        JSON.stringify({
          action: 'operate',
          projectId,
          provider,
          repo: repository,
          operation,
          args,
        }),
      ),
    }),
  );
  if (result.FunctionError) {
    throw new ProviderError(502, 'Project source-control service failed');
  }
  const payload = JSON.parse(Buffer.from(result.Payload || []).toString() || '{}');
  if (!payload.ok) {
    if (provider === 'azure-devops' && BOARDS_ERRORS.has(payload.code)) {
      const [status, message] = BOARDS_ERRORS.get(payload.code);
      throw new ProviderError(status, message, { code: payload.code });
    }
    const status =
      payload.code === 'SOURCE_CONTROL_NOT_READY'
        ? 409
        : payload.code === 'REPOSITORY_NOT_ON_PROJECT'
          ? 403
          : 502;
    throw new ProviderError(status, 'Project source control is not ready', {
      code: payload.code || 'SOURCE_CONTROL_OPERATION_FAILED',
    });
  }
  return payload.result;
};

const invokeProjectSourceControl = ({
  projectId,
  trackerProvider,
  repository,
  operation,
  args = {},
}) => {
  const provider = TRACKER_GIT_PROVIDERS.get(trackerProvider);
  if (!provider) throw new ProviderError(400, 'Tracker is not backed by source control');
  return invokeSourceControl({ projectId, provider, repository, operation, args });
};

// HMAC-signed envelope for the OAuth `state` parameter and the multi-site
// `ticket` payload. Mirrors the pattern used in lambda/github/index.js —
// see the comment there for why we re-use the OAuth client_secret rather
// than maintaining a separate HMAC key.
const STATE_TTL_MS = 10 * 60 * 1000;

const signEnvelope = (payload, secret) => {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(data).digest('hex');
  return `${data}.${sig}`;
};

const verifyEnvelope = (token, secret) => {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = createHmac('sha256', secret).update(data).digest('hex');
  try {
    if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return null;
  } catch {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(data, 'base64url').toString());
  } catch {
    return null;
  }
  if (!payload.ts || Date.now() - payload.ts > STATE_TTL_MS) return null;
  return payload;
};

// Per-provider OAuth-app metadata. The secret holds client_id +
// client_secret pairs; the env var lets terraform vary the secret name
// per environment. Shape lets us add future providers (Linear, GitLab)
// without touching the per-route logic below.
const PROVIDER_OAUTH_CONFIG = {
  'jira-cloud': {
    label: 'Jira Cloud',
    instances: ['cloud'],
    secretEnvVar: 'JIRA_OAUTH_SECRET_NAME',
    callbackPath: '/trackers/callback/jira-cloud',
  },
  'github-issues': {
    label: 'GitHub Issues',
    instances: ['public'],
    secretEnvVar: 'GITHUB_OAUTH_SECRET_NAME',
    callbackPath: '/github/callback',
  },
  'gitlab-issues': {
    label: 'GitLab Issues',
    instances: ['public'],
    secretEnvVar: 'GITLAB_OAUTH_SECRET_NAME',
    callbackPath: '/gitlab/callback',
  },
  'azure-devops': {
    label: 'Azure Repos',
    instances: ['public'],
    secretEnvVar: 'AZURE_DEVOPS_OAUTH_SECRET_NAME',
    callbackPath: '/azure-devops/callback',
  },
  'bitbucket-issues': {
    label: 'Bitbucket Issues',
    instances: ['public'],
    secretEnvVar: 'BITBUCKET_OAUTH_SECRET_NAME',
    callbackPath: '/bitbucket/callback',
  },
};

// Reads + validates an OAuth secret. Returns the parsed credentials on
// success or `{configured: false, reason}` on any failure mode (missing
// secret, malformed JSON, missing fields). Used both to actually fetch
// credentials for an OAuth flow and to compute the boolean exposed by
// `GET /trackers/providers`.
const readOAuthSecret = async (envVarName) => {
  const secretId = process.env[envVarName];
  if (!secretId) {
    return { configured: false, reason: 'env-var-missing' };
  }
  let result;
  try {
    result = await secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
  } catch (err) {
    if (err.name === 'ResourceNotFoundException') {
      return { configured: false, reason: 'secret-not-found' };
    }
    throw err;
  }
  if (!result.SecretString) {
    return { configured: false, reason: 'empty' };
  }
  let parsed;
  try {
    parsed = JSON.parse(result.SecretString);
  } catch {
    return { configured: false, reason: 'invalid-json' };
  }
  if (
    !parsed?.client_id ||
    !parsed?.client_secret ||
    (envVarName === 'AZURE_DEVOPS_OAUTH_SECRET_NAME' && !validTenant(parsed.tenant))
  ) {
    return { configured: false, reason: 'missing-fields' };
  }
  return { configured: true, clientId: parsed.client_id, clientSecret: parsed.client_secret };
};

const getJiraOAuthCredentials = async () => {
  const result = await readOAuthSecret('JIRA_OAUTH_SECRET_NAME');
  if (!result.configured) {
    throw new ProviderError(503, 'Jira OAuth not configured on this environment');
  }
  return { clientId: result.clientId, clientSecret: result.clientSecret };
};

// Writes a {client_id, client_secret} OAuth pair to the provider's
// Secrets-Manager slot. Operator-facing — invoked from the Admin panel.
// Caller validates input shape; this helper just persists.
const writeOAuthSecret = async (envVarName, clientId, clientSecret, tenant) => {
  const secretId = process.env[envVarName];
  if (!secretId) {
    throw new ProviderError(
      503,
      'OAuth secret slot is not provisioned in this environment (missing env var)',
    );
  }
  await secrets.send(
    new PutSecretValueCommand({
      SecretId: secretId,
      SecretString: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        ...(tenant && { tenant }),
      }),
    }),
  );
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

const requireUserId = (event) => event.requestContext?.authorizer?.claims?.sub;

// Synthetic-binding id served for legacy projects (issue_integration_enabled
// AND no HAS_TRACKER edge). Mirrors the constant exported from
// lambda/projects so the issue-list panel can be rendered against an
// unmigrated project without writing any new graph state.
const LEGACY_GITHUB_BINDING_ID = 'legacy-github';

// Tiny `coalesce(values('k'), constant(null))` helper used by the legacy
// project lookup. Inlined to keep the projection block readable.
const coalesceProp = (key) =>
  gremlin.process.statics.coalesce(
    gremlin.process.statics.values(key),
    gremlin.process.statics.constant(null),
  );

// Reads gitRepo + issue_integration_enabled for a project so we can
// synthesize a github-issues binding for legacy callers. Returns null when
// the project doesn't qualify (no gitRepo, or already migrated).
//
// This synthesizer is GitHub-only by design: it exists purely to back-fill the
// pre-tracker-subsystem projects, which were all GitHub. GitLab support post-
// dates the tracker subsystem, so GitLab projects always create a real
// TrackerBinding (POST /projects/{id}/trackers) instead of relying on this
// legacy shim.
const fetchLegacyBindingFor = async (g, projectId) => {
  const r = await g
    .V()
    .has('Project', 'id', projectId)
    .project('gitRepo', 'gitProvider', 'issueIntegrationEnabled', 'createdAt')
    .by(coalesceProp('git_repo'))
    .by(coalesceProp('git_provider'))
    .by(coalesceProp('issue_integration_enabled'))
    .by(coalesceProp('created_at'))
    .next();
  if (r.done) return null;
  const get = (k) => (r.value instanceof Map ? r.value.get(k) : r.value[k]);
  const gitRepo = get('gitRepo');
  const gitProvider = get('gitProvider') || 'github';
  const enabled = get('issueIntegrationEnabled') === 'true';
  if (!enabled || !gitRepo || gitProvider !== 'github') return null;
  return {
    id: LEGACY_GITHUB_BINDING_ID,
    provider: 'github-issues',
    instance: parseGithubRepo(gitRepo).instance ?? 'public',
    externalProjectKey: gitRepo,
    displayName: gitRepo,
    createdAt: get('createdAt') || null,
    createdBy: null,
  };
};

// Membership + binding lookups both project server-side via the shared
// `trackerBindingProjectionStep`, returning camelCase API shape directly so
// no JS-side reshape is needed. Recognizes the legacy-github sentinel id
// and synthesizes a binding from the project's gitRepo when applicable.
const fetchBinding = async (g, projectId, bindingId) => {
  if (bindingId === LEGACY_GITHUB_BINDING_ID) {
    return fetchLegacyBindingFor(g, projectId);
  }
  const r = await g
    .V()
    .has('Project', 'id', projectId)
    .out('HAS_TRACKER')
    .hasLabel('TrackerBinding')
    .has('id', bindingId)
    .flatMap(trackerBindingProjectionStep())
    .next();
  if (r.done) return null;
  return mapBinding(r.value);
};

// Returns real bindings + the synthetic legacy one when the project still
// uses issue_integration_enabled. Two disjoint reads run concurrently.
const listBindingsForProject = async (g, projectId) => {
  const [list, legacy] = await Promise.all([
    g
      .V()
      .has('Project', 'id', projectId)
      .out('HAS_TRACKER')
      .hasLabel('TrackerBinding')
      .flatMap(trackerBindingProjectionStep())
      .toList(),
    fetchLegacyBindingFor(g, projectId),
  ]);
  const bindings = list.map(mapBinding);
  if (legacy && bindings.length === 0) bindings.push(legacy);
  return bindings;
};

const findAzureBoardsBinding = async (g, projectId, projectKey) =>
  (await listBindingsForProject(g, projectId)).find(
    (binding) => binding.provider === 'azure-boards' && binding.externalProjectKey === projectKey,
  );

async function writeAzureBoardsBinding(g, projectId, projectKey, displayName, userId) {
  // Allocate the public binding UUID when this space first binds the project.
  // Deleting and re-adding a tracker gives it a new binding ID.
  const id = randomUUID();
  const identity = new Map([
    [t.label, 'TrackerBinding'],
    ['provider', 'azure-boards'],
    ['space_id', projectId],
    ['external_project_key', projectKey],
  ]);
  const properties = new Map([
    ['id', id],
    ['instance', 'public'],
    ['display_name', displayName],
    ['created_at', new Date().toISOString()],
    ['created_by', userId],
  ]);
  try {
    const row = await g
      .V()
      .has('Project', 'id', projectId)
      .as('space')
      .mergeV(identity)
      .option(merge.onCreate, properties)
      .as('tracker')
      .coalesce(
        __.inE('HAS_TRACKER').where(__.outV().has('Project', 'id', projectId)),
        __.addE('HAS_TRACKER').from_('space'),
      )
      .select('tracker')
      .flatMap(trackerBindingProjectionStep())
      .next();
    const binding = mapBinding(row.value);
    return { binding, created: binding.id === id };
  } catch (err) {
    const binding = await findAzureBoardsBinding(g, projectId, projectKey);
    if (binding) return { binding, created: false };
    throw err;
  }
}

const graphTraversal = (conn) => {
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
  return g;
};

export const bindingContext = (g, projectId, binding) => ({
  ddb,
  ssm,
  secrets,
  ...(binding.provider === 'jira-cloud'
    ? jiraBindingContext({ g, ddb, projectId, binding })
    : {
        sourceControl: ({ repository, operation, args }) =>
          invokeProjectSourceControl({
            projectId,
            trackerProvider: binding.provider,
            repository,
            operation,
            args,
          }),
      }),
});

const runTrackerDeliveryMaintenance = async (event = {}) => {
  const conn = await getConnection();
  try {
    const g = graphTraversal(conn);
    const synchronizer = createDeliverySynchronizer({
      store: processStore,
      resolveBinding: (projectId, bindingId) => fetchBinding(g, projectId, bindingId),
      getTrackerProvider: getProvider,
      trackerContext: (projectId, binding) => bindingContext(g, projectId, binding),
      getPullRequestStatus: ({ projectId, provider, repository, number }) => {
        if (!provider || !repository || number === null || number === undefined) {
          throw new ProviderError(400, 'Final pull request identity is incomplete');
        }
        return invokeSourceControl({
          projectId,
          provider,
          repository,
          operation: 'pr-status',
          args: { number },
        });
      },
      applicationUrl: process.env.APPLICATION_URL,
      broadcast: broadcastToIntentChannel,
    });
    return synchronizer.runScheduled({ limit: Number(event.limit) || 25 });
  } finally {
    await conn.close().catch(() => {});
  }
};

const handleProviderError = (response, err) => {
  if (err instanceof ProviderError) {
    if (err.status === 429) return response(429, err.extra);
    return response(err.status, { error: err.message || 'Provider error', ...err.extra });
  }
  if (err.code === 'NOT_CONNECTED') {
    return response(400, { error: err.message || 'Provider not connected' });
  }
  logger.error('Provider error', err);
  return response(500, { error: 'Internal server error' });
};

// GET /trackers — unified listing across the legacy git-connections table
// (still the only place GitHub PATs live, by design) and
// tracker-connections (Phase 3 will start writing Jira rows here).
const listTrackerConnections = async (response, userId) => {
  // Git connections (github/gitlab) and tracker-only connections (Jira) live in
  // separate tables. A user can now hold BOTH a GitHub and a GitLab connection,
  // so probe each git provider individually (the store also lazily migrates
  // legacy rows on read). Tracker-only providers come from tracker-connections.
  const [gitGithub, gitGitlab, trackerItems] = await Promise.all([
    Promise.all(
      [undefined, ...Object.keys(githubInstanceSecrets())].map((instance) =>
        getGitConnection(ddb, userId, 'github', instance).catch((err) => {
          logger.error('Failed to read github connection', err, { instance: instance ?? 'public' });
          return null;
        }),
      ),
    ),
    Promise.all(
      [undefined, ...Object.keys(gitlabInstanceSecrets())].map((instance) =>
        getGitConnection(ddb, userId, 'gitlab', instance).catch((err) => {
          logger.error('Failed to read gitlab connection', err, { instance: instance ?? 'public' });
          return null;
        }),
      ),
    ),
    process.env.TRACKER_CONNECTIONS_TABLE
      ? ddb
          .send(
            new ScanCommand({
              TableName: process.env.TRACKER_CONNECTIONS_TABLE,
              FilterExpression: 'userId = :u',
              ExpressionAttributeValues: { ':u': userId },
            }),
          )
          .then((r) => r.Items ?? [])
          .catch((err) => {
            logger.error('Failed to scan tracker-connections', err);
            return [];
          })
      : Promise.resolve([]),
  ]);

  const out = [];
  for (const connection of gitGithub.filter(Boolean)) {
    out.push({
      provider: 'github-issues',
      instance: connection.instance ?? 'public',
      connectedAt: connection.createdAt || null,
      scope: connection.scope || null,
    });
  }
  for (const connection of gitGitlab.filter(Boolean)) {
    out.push({
      provider: 'gitlab-issues',
      instance: connection.instance ?? 'public',
      connectedAt: connection.createdAt || null,
      scope: connection.scope || null,
    });
  }
  // tracker-connections is keyed (userId, provider#instance) — Jira etc. Scan
  // with a userId filter is fine; N is small (one row per provider per user).
  for (const item of trackerItems) {
    const [provider, instance] = (item.providerInstance || '').split('#');
    if (!provider) continue;
    out.push({
      provider,
      instance: instance || null,
      connectedAt: item.createdAt || null,
      scope: item.scope || null,
    });
  }
  return response(200, out);
};

// DELETE /trackers/{provider}/{instance}
const disconnectTracker = async (response, userId, provider, instance) => {
  const host = instance === 'public' ? undefined : instance;
  if (
    (provider === 'github-issues' && (!host || Object.hasOwn(githubInstanceSecrets(), host))) ||
    (provider === 'gitlab-issues' && (!host || Object.hasOwn(gitlabInstanceSecrets(), host)))
  ) {
    // github-issues/gitlab-issues reuse the git connection. Map the tracker id
    // to its git provider and resolve the row (lazily migrating if needed).
    const gitProvider = provider === 'gitlab-issues' ? 'gitlab' : 'github';
    const Item = await getGitConnection(ddb, userId, gitProvider, host);
    if (Item?.parameterName) {
      try {
        await ssm.send(new DeleteParameterCommand({ Name: Item.parameterName }));
      } catch (e) {
        logger.error('Failed to delete git token parameter', e);
      }
    }
    // Remove from both the new and legacy tables.
    await deleteGitConnection(ddb, userId, gitProvider, host);
    await invalidateBindingsByCredentialRef(
      ddb,
      oauthCredentialRef(gitProvider, userId, host),
      'oauth_disconnected',
      { actor: userId },
    );
    return response(200, { success: true });
  }
  if (provider === 'jira-cloud' && instance === 'cloud') {
    const conn = await getConnection();
    try {
      await invalidateTrackerBindingsByDelegator(
        graphTraversal(conn),
        userId,
        'oauth_disconnected',
      );
    } finally {
      await conn.close();
    }
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: process.env.TRACKER_CONNECTIONS_TABLE,
        Key: { userId, providerInstance: 'jira-cloud#cloud' },
      }),
    );
    if (Item?.parameterName) {
      try {
        await ssm.send(new DeleteParameterCommand({ Name: Item.parameterName }));
      } catch (e) {
        logger.error('Failed to delete jira token parameter', e);
      }
    }
    await ddb.send(
      new DeleteCommand({
        TableName: process.env.TRACKER_CONNECTIONS_TABLE,
        Key: { userId, providerInstance: 'jira-cloud#cloud' },
      }),
    );
    return response(200, { success: true });
  }
  return response(400, { error: `Disconnect not implemented for ${provider}/${instance}` });
};

const handleIssueAttachments = async (event) => {
  let conn;
  try {
    conn = await getConnection();
    const g = graphTraversal(conn);
    if (!event.userId || !(await fetchMembershipRole(g, event.projectId, event.userId))) {
      return { status: 'failed', reason: 'Access to the source project is no longer available.' };
    }
    const binding = await fetchBinding(g, event.projectId, event.bindingId);
    if (!binding)
      return { status: 'failed', reason: 'The source tracker binding is no longer available.' };
    const provider = getProvider(binding.provider, binding.instance);
    return await provider.issueAttachments(
      bindingContext(g, event.projectId, binding),
      binding.externalProjectKey,
      event.resourceId,
      {
        attachmentId: event.attachmentId,
        uploadUrl: event.uploadUrl,
        maxBytes: event.maxBytes,
      },
    );
  } catch {
    return {
      status: 'failed',
      reason:
        'Could not read source attachments. Check the tracker connection and access to the issue.',
    };
  } finally {
    await conn?.close().catch(() => {});
  }
};

const handleTrackerAuth = async ({
  pathParameters,
  path,
  response,
  userId,
  queryStringParameters,
}) => {
  // pathParameters.provider is set by API Gateway's path templating, but
  // local invocations may pass a bare path string — fall back to splitting.
  const providerId = pathParameters.provider || path.split('/').filter(Boolean).slice(-1)[0] || '';
  if (providerId === 'github-issues') {
    return response(501, {
      error: 'github-issues auth lives at /github/auth — connect GitHub there',
    });
  }
  if (providerId === 'gitlab-issues') {
    return response(501, {
      error: 'gitlab-issues auth lives at /gitlab/auth — connect GitLab there',
    });
  }
  if (providerId === 'jira-cloud') {
    try {
      if (path.includes('/trackers/auth/')) {
        if (!userId) return response(401, { error: 'Unauthorized' });
        const { clientId, clientSecret } = await getJiraOAuthCredentials();
        const nonce = await issueOAuthStateNonce(ddb);
        const state = signEnvelope({ userId, clientId, ts: Date.now(), nonce }, clientSecret);
        const url = buildAuthorizeUrl({
          clientId,
          redirectUri: process.env.JIRA_REDIRECT_URI,
          state,
        });
        return response(200, { url });
      }
      // /trackers/callback/jira-cloud — Atlassian redirects the browser to the
      // application's callback page, which calls this route with the session
      // of whoever is signed in.
      const { code, state } = queryStringParameters || {};
      if (!code) return response(400, { error: 'Missing code parameter' });
      if (!state) return response(400, { error: 'Missing state parameter' });
      const { clientId, clientSecret } = await getJiraOAuthCredentials();
      const statePayload = verifyEnvelope(decodeOAuthState(state), clientSecret);
      if (!statePayload?.userId || (statePayload.clientId && statePayload.clientId !== clientId)) {
        return response(400, { error: 'Invalid or expired state' });
      }
      // A state is presented once; see lambda/shared/oauth-state-store.js.
      if (!(await consumeOAuthStateNonce(ddb, statePayload.nonce))) {
        return response(400, { error: OAUTH_STATE_USED_ERROR });
      }
      // The state names the account that asked for the authorize URL; the
      // person who approved at Atlassian can be somebody else. Their grant is
      // stored, or handed out as a ticket, only to the account in the state,
      // and the code is not redeemed otherwise.
      if (statePayload.userId !== userId) {
        return response(403, { error: OAUTH_ACCOUNT_MISMATCH_ERROR });
      }
      const tokens = await exchangeCode({
        clientId,
        clientSecret,
        redirectUri: process.env.JIRA_REDIRECT_URI,
        code,
      });
      const resources = await listAccessibleResources(tokens.accessToken);
      if (resources.length === 0) {
        return response(400, { error: 'No Atlassian sites accessible to this account' });
      }
      if (resources.length === 1) {
        await persistConnection({
          ddb,
          ssm,
          userId: statePayload.userId,
          clientId,
          resource: resources[0],
          tokens,
        });
        return response(200, { success: true });
      }
      // Multi-site: defer the row write until the user picks. The ticket
      // signs the just-issued tokens so we don't need a DDB scratch row.
      const ticket = signEnvelope(
        {
          userId: statePayload.userId,
          clientId,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresIn: tokens.expiresIn,
          ts: Date.now(),
        },
        clientSecret,
      );
      return response(200, {
        pendingChoice: {
          ticket,
          resources: resources.map((r) => ({
            cloudId: r.cloudId,
            name: r.name,
            host: r.host,
            url: r.url,
          })),
        },
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        return response(err.status, { error: err.message, ...err.extra });
      }
      logger.error('Jira auth/callback error', err);
      return response(500, { error: 'Internal server error' });
    }
  }
  if (KNOWN_PROVIDERS.includes(providerId)) {
    return response(501, { error: `Auth flow for ${providerId} not yet implemented` });
  }
  return response(404, { error: 'Unknown provider' });
};

const handleFinalizeConnection = async ({ userId, response, pathParameters, body }) => {
  if (!userId) return response(401, { error: 'Unauthorized' });
  if (pathParameters.provider !== 'jira-cloud' || pathParameters.instance !== 'cloud') {
    return response(404, { error: 'Unknown provider connection' });
  }
  try {
    const data = body ? JSON.parse(body) : {};
    if (!data.ticket || !data.cloudId) {
      return response(400, { error: 'ticket and cloudId are required' });
    }
    const { clientId, clientSecret } = await getJiraOAuthCredentials();
    const ticketPayload = verifyEnvelope(data.ticket, clientSecret);
    if (
      !ticketPayload?.userId ||
      ticketPayload.userId !== userId ||
      ticketPayload.clientId !== clientId
    ) {
      return response(400, { error: 'Invalid or expired ticket' });
    }
    const resources = await listAccessibleResources(ticketPayload.accessToken);
    const chosen = resources.find((r) => r.cloudId === data.cloudId);
    if (!chosen) {
      return response(400, { error: 'Chosen cloudId is not accessible to this account' });
    }
    await persistConnection({
      ddb,
      ssm,
      userId,
      clientId,
      resource: chosen,
      tokens: {
        accessToken: ticketPayload.accessToken,
        refreshToken: ticketPayload.refreshToken,
        expiresIn: ticketPayload.expiresIn,
      },
    });
    return response(200, { success: true });
  } catch (err) {
    if (err instanceof ProviderError) {
      return response(err.status, { error: err.message, ...err.extra });
    }
    logger.error('Jira finalize error', err);
    return response(500, { error: 'Internal server error' });
  }
};

const handleListExternalProjects = async ({ userId, response, pathParameters }) => {
  if (!userId) return response(401, { error: 'Unauthorized' });
  let providerImpl;
  try {
    providerImpl = getProvider(pathParameters.provider, pathParameters.instance);
  } catch (err) {
    return handleProviderError(response, err);
  }
  try {
    const items = await providerImpl.listExternalProjects({ ddb, ssm, secrets, userId });
    return response(200, items);
  } catch (err) {
    return handleProviderError(response, err);
  }
};

const handleListProviders = async ({ userId, response }) => {
  if (!userId) return response(401, { error: 'Unauthorized' });
  // Independent Secrets-Manager probes — fire concurrently so the Admin
  // page doesn't pay N×latency. Treat any unexpected error as
  // "not configured" so the UI can keep rendering.
  const out = await Promise.all(
    Object.entries(PROVIDER_OAUTH_CONFIG).map(async ([id, cfg]) => {
      let configured = false;
      try {
        const r = await readOAuthSecret(cfg.secretEnvVar);
        configured = r.configured;
      } catch (err) {
        logger.error('Failed to probe OAuth secret', err, { providerId: id });
      }
      const instances =
        id === 'gitlab-issues'
          ? [...cfg.instances, ...Object.keys(gitlabInstanceSecrets())]
          : id === 'github-issues'
            ? [...cfg.instances, ...Object.keys(githubInstanceSecrets())]
            : cfg.instances;
      return { id, label: cfg.label, instances, configured };
    }),
  );
  const azureRepos = out.find(({ id }) => id === 'azure-devops');
  return response(200, [...out, { ...azureRepos, id: 'azure-boards', label: 'Azure Boards' }]);
};

const handleSaveOAuthConfig = async ({ userId, response, event, pathParameters, body }) => {
  if (!userId) return response(401, { error: 'Unauthorized' });
  const denied = requirePlatformAdmin(event);
  if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
  const cfg = PROVIDER_OAUTH_CONFIG[pathParameters.provider];
  if (!cfg) {
    return response(400, { error: `Unknown tracker provider: ${pathParameters.provider}` });
  }
  let data;
  try {
    data = body ? JSON.parse(body) : {};
  } catch {
    return response(400, { error: 'Invalid JSON body' });
  }
  const clientId = typeof data.clientId === 'string' ? data.clientId.trim() : '';
  const clientSecret = typeof data.clientSecret === 'string' ? data.clientSecret.trim() : '';
  if (!clientId || !clientSecret) {
    return response(400, { error: 'clientId and clientSecret are both required' });
  }
  if (clientId.length > 1024 || clientSecret.length > 1024) {
    return response(400, { error: 'clientId / clientSecret too long' });
  }
  try {
    const tenant = pathParameters.provider === 'azure-devops' ? data.tenant?.trim?.() : undefined;
    if (pathParameters.provider === 'azure-devops' && !validTenant(tenant))
      return response(400, { error: 'A valid directory (tenant) ID is required' });
    await writeOAuthSecret(cfg.secretEnvVar, clientId, clientSecret, tenant);
  } catch (err) {
    if (err instanceof ProviderError) {
      return response(err.status, { error: err.message });
    }
    logger.error('Failed to write OAuth secret', err);
    return response(500, { error: 'Failed to write OAuth secret' });
  }
  return response(200, { success: true });
};

const handleListProjectTrackers = async ({
  queryStringParameters,
  role,
  response,
  projectId,
  g,
}) => {
  if (queryStringParameters?.available === 'azure-boards') {
    if (role !== 'owner') {
      return response(403, { error: 'Only project owners can add trackers' });
    }
    try {
      return response(
        200,
        await invokeProjectSourceControl({
          projectId,
          trackerProvider: 'azure-boards',
          operation: 'list-azure-boards-projects',
        }),
      );
    } catch (err) {
      return handleProviderError(response, err);
    }
  }
  const bindings = await listBindingsForProject(g, projectId);
  return response(200, bindings);
};

const handleCreateProjectTracker = async ({ role, response, body, g, projectId, userId }) => {
  if (role !== 'owner') {
    return response(403, { error: 'Only project owners can add trackers' });
  }
  const data = body ? JSON.parse(body) : {};
  const provider = data.provider;
  const instance = data.instance || 'public';
  const externalProjectKey = data.externalProjectKey;
  const displayName = data.displayName || externalProjectKey;
  if (!provider || !KNOWN_PROVIDERS.includes(provider)) {
    return response(400, { error: 'Unknown or missing provider' });
  }
  if (!externalProjectKey) {
    return response(400, { error: 'externalProjectKey is required' });
  }
  // Validate provider+instance before probing the project's source control.
  try {
    getProvider(provider, instance);
    if (
      provider === 'github-issues' &&
      instance !== (parseGithubRepo(externalProjectKey).instance ?? 'public')
    ) {
      return response(400, { error: 'GitHub tracker instance must match its repository' });
    }
    if (
      provider === 'gitlab-issues' &&
      instance !== (parseGitlabRepo(externalProjectKey).instance ?? 'public')
    ) {
      return response(400, { error: 'GitLab tracker instance must match its repository' });
    }
  } catch (err) {
    if (err.status === 400) return response(400, { error: err.message });
    return handleProviderError(response, err);
  }

  let existing;
  if (data.bindingId) {
    existing = await fetchBinding(g, projectId, data.bindingId);
    if (!existing) return response(404, { error: 'Binding not found' });
    if (provider !== 'jira-cloud') {
      return response(400, { error: 'Reconnection must preserve the bound Jira project' });
    }
  }

  if (provider === 'jira-cloud') {
    try {
      const delegation = await prepareJiraDelegation({
        existing,
        data,
        userId,
        ddb,
        ssm,
        secrets,
      });
      const binding = await writeJiraBinding(g, {
        projectId,
        existing,
        data,
        userId,
        delegation,
      });
      return response(existing ? 200 : 201, binding);
    } catch (err) {
      return handleProviderError(response, err);
    }
  }

  // Git-backed trackers use the project binding, not the caller's personal
  // connection. The read probe also rejects repositories not on the project.
  if (provider === 'azure-boards') {
    try {
      const projectKey = parseAzureBoardsProject(externalProjectKey).join('/');
      const verified = await invokeProjectSourceControl({
        projectId,
        trackerProvider: provider,
        operation: 'azure-boards-project',
        args: { projectKey },
      });
      const { binding, created } = await writeAzureBoardsBinding(
        g,
        projectId,
        projectKey,
        verified.name,
        userId,
      );
      return response(created ? 201 : 200, binding);
    } catch (err) {
      if (err.code === 'INVALID_BOARDS_PROJECT') {
        return response(400, { error: err.message });
      }
      return handleProviderError(response, err);
    }
  } else if (provider === 'github-issues' || provider === 'gitlab-issues') {
    try {
      await invokeProjectSourceControl({
        projectId,
        trackerProvider: provider,
        repository: externalProjectKey,
        operation: 'default-branch',
      });
    } catch (err) {
      return handleProviderError(response, err);
    }
  }

  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await g
    .V()
    .has('Project', 'id', projectId)
    .as('p')
    .addV('TrackerBinding')
    .property(cardinality.single, 'id', id)
    .property(cardinality.single, 'provider', provider)
    .property(cardinality.single, 'instance', instance)
    .property(cardinality.single, 'external_project_key', externalProjectKey)
    .property(cardinality.single, 'display_name', displayName)
    .property(cardinality.single, 'created_at', createdAt)
    .property(cardinality.single, 'created_by', userId)
    .as('b')
    .addE('HAS_TRACKER')
    .from_('p')
    .to('b')
    .next();

  return response(201, {
    id,
    provider,
    instance,
    externalProjectKey,
    displayName,
    createdAt,
    createdBy: userId,
  });
};

const handleDeleteProjectTracker = async ({
  role,
  response,
  bindingId,
  bindingOrNull,
  g,
  projectId,
}) => {
  if (role !== 'owner') {
    return response(403, { error: 'Only project owners can remove trackers' });
  }
  if (bindingId === LEGACY_GITHUB_BINDING_ID) {
    // Legacy synthetic binding has no corresponding graph edge to drop.
    // The user-visible way to remove it is to migrate the project (which
    // turns it into a real edge) or to set issueIntegrationEnabled=false
    // on the project itself.
    return response(400, {
      error: 'Migrate this project before removing the legacy GitHub-issues binding',
    });
  }
  if (!bindingOrNull) return response(404, { error: 'Binding not found' });
  await g
    .V()
    .has('Project', 'id', projectId)
    .out('HAS_TRACKER')
    .hasLabel('TrackerBinding')
    .has('id', bindingId)
    .drop()
    .next();
  return response(204, {});
};

const handleListIssueComments = async ({
  queryStringParameters,
  response,
  provider,
  ctx,
  binding,
  resourceId,
}) => {
  const page = parsePageParam(queryStringParameters?.page);
  if (page === null) return response(400, { error: INVALID_PAGE_ERROR });
  if (page !== undefined && provider.getIssueDiscussionPage) {
    return response(
      200,
      await provider.getIssueDiscussionPage(
        ctx,
        binding.externalProjectKey,
        resourceId,
        page,
        ...(binding.provider === 'azure-boards' ? [queryStringParameters?.pageToken] : []),
      ),
    );
  }
  // An unpaged request (an older client) gets the first page, as before
  // paging, rather than a whole discussion read behind the timeout.
  if (provider.getIssueDiscussionPage) {
    const first = await provider.getIssueDiscussionPage(
      ctx,
      binding.externalProjectKey,
      resourceId,
      1,
    );
    return response(200, first.comments);
  }
  const comments = await provider.getIssueDiscussion(ctx, binding.externalProjectKey, resourceId);
  return response(200, page === undefined ? comments : { comments, nextPage: null });
};

const handleAddIssueComment = async ({ provider, response, body, ctx, binding, resourceId }) => {
  if (typeof provider.addIssueComment !== 'function')
    return response(405, { error: 'Comments are read-only for this tracker' });
  const data = body ? JSON.parse(body) : {};
  if (!String(data.body || '').trim()) {
    return response(400, { error: 'body is required' });
  }
  const comment = await provider.addIssueComment(
    ctx,
    binding.externalProjectKey,
    resourceId,
    String(data.body).trim(),
  );
  return response(201, comment);
};

const handleGetIssue = async ({ provider, ctx, binding, resourceId, response }) => {
  const issue = await provider.getIssue(ctx, binding.externalProjectKey, resourceId);
  return response(200, issue);
};

const handleListIssues = async ({ queryStringParameters, provider, ctx, binding, response }) => {
  const options = {
    state: queryStringParameters?.state,
    q: queryStringParameters?.q,
    page: queryStringParameters?.page,
    perPage: queryStringParameters?.perPage,
    // Cursor for providers (Jira Cloud since CHANGE-2046) that require
    // it; ignored by GitHub which uses page-number pagination.
    pageToken: queryStringParameters?.pageToken,
    // Issue-type filter for providers that expose issue types.
    type: queryStringParameters?.type,
    // Children of this issue, or linked ideas in Jira Product Discovery.
    parent: queryStringParameters?.parent,
    // Ask for the project's issue types alongside the first page.
    withTypes: queryStringParameters?.withTypes,
    withChildren: queryStringParameters?.withChildren,
  };
  const issues = await provider.listIssues(ctx, binding.externalProjectKey, options);
  return response(200, issues);
};

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  // Internal Lambda-only entry point: intents supplies its stored source and
  // authenticated user. Recheck membership and resolve the binding here;
  // credentials and provider download URLs never reach the browser.
  if (event?.action === 'issue-attachments') {
    return await handleIssueAttachments(event);
  }

  logSafeEventIfEnabled(logger, event);
  if (event?.action === 'reconcile-tracker-deliveries') {
    return runTrackerDeliveryMaintenance(event);
  }
  const response = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return response(200, {});

  const userId = requireUserId(event);
  const { httpMethod, queryStringParameters, body, path = '' } = event;
  const pathParameters = event.pathParameters || {};

  // CloudFront prepends the stage prefix (`/api`) to the path the lambda
  // sees, so anchor-relative checks like `startsWith('/trackers/...')` would
  // miss in production while still passing locally. Switch to `includes`
  // for the route-prefix matching below — same pattern Phase 2 relied on
  // with `endsWith(...)` and `pathParameters`.

  // Every route in this handler requires an authenticated user, the OAuth
  // callback included.
  if (!userId) return response(401, { error: 'Unauthorized' });

  // /trackers/auth/{provider} — returns the authorize URL (Atlassian for
  // jira-cloud).
  // /trackers/callback/{provider} — called by the application's callback page
  // after the provider redirected the browser there.
  if (path.includes('/trackers/auth/') || path.includes('/trackers/callback/')) {
    return await handleTrackerAuth({
      pathParameters,
      path,
      response,
      userId,
      queryStringParameters,
    });
  }

  // POST /trackers/connections/{provider}/{instance} — finalize an OAuth flow
  // that returned a pendingChoice. Today only jira-cloud uses this.
  if (
    httpMethod === 'POST' &&
    path.includes('/trackers/connections/') &&
    pathParameters.provider &&
    pathParameters.instance
  ) {
    return await handleFinalizeConnection({ userId, response, pathParameters, body });
  }

  // GET /trackers/external-projects/{provider}/{instance} — picker for
  // listing the user's accessible Jira projects (or future providers'
  // equivalents) before creating a binding.
  if (
    httpMethod === 'GET' &&
    path.includes('/trackers/external-projects/') &&
    pathParameters.provider &&
    pathParameters.instance
  ) {
    return await handleListExternalProjects({ userId, response, pathParameters });
  }

  // GET /trackers/providers — operator-configuration status for each
  // tracker provider. Drives the Admin OAuth-config form and the
  // project-level "Connect ..." button gating. Returns one entry per
  // provider with a `configured` boolean computed from its Secrets-
  // Manager slot.
  if (
    httpMethod === 'GET' &&
    path.endsWith('/trackers/providers') &&
    !pathParameters.provider &&
    !pathParameters.projectId
  ) {
    return await handleListProviders({ userId, response });
  }

  // PUT /trackers/providers/{provider}/oauth-config — admin-facing
  // writer. Persists {client_id, client_secret} to the provider's
  // Secrets-Manager slot. Restricted to the Cognito `platform-admin`
  // group (see shared/authz.js).
  if (
    httpMethod === 'PUT' &&
    path.includes('/trackers/providers/') &&
    path.endsWith('/oauth-config') &&
    pathParameters.provider
  ) {
    return await handleSaveOAuthConfig({ userId, response, event, pathParameters, body });
  }

  // GET /trackers
  if (
    httpMethod === 'GET' &&
    (path === '/trackers' || path.endsWith('/trackers')) &&
    !pathParameters.projectId
  ) {
    return listTrackerConnections(response, userId);
  }

  // DELETE /trackers/{provider}/{instance}
  if (
    httpMethod === 'DELETE' &&
    pathParameters.provider &&
    pathParameters.instance &&
    !pathParameters.projectId
  ) {
    return disconnectTracker(response, userId, pathParameters.provider, pathParameters.instance);
  }

  // Everything below is /projects/{projectId}/trackers...
  const projectId = pathParameters.projectId;
  if (!projectId) return response(404, { error: 'Not found' });

  let conn;
  try {
    conn = await getConnection();
    const g = graphTraversal(conn);

    const bindingId = pathParameters.bindingId;

    // Fire role + binding lookup concurrently when a bindingId is present
    // (disjoint reads on different parts of the graph). Saves a round-trip
    // on the hot issue-list path.
    const [role, bindingOrNull] = await Promise.all([
      fetchMembershipRole(g, projectId, userId),
      bindingId ? fetchBinding(g, projectId, bindingId) : Promise.resolve(null),
    ]);
    if (!role) return response(403, { error: 'Access denied' });
    if (event.httpMethod !== 'GET' && !spacePermissions(role).write)
      return response(403, VIEWER_DENIED);

    // GET /projects/{id}/trackers
    if (httpMethod === 'GET' && !bindingId) {
      return await handleListProjectTrackers({
        queryStringParameters,
        role,
        response,
        projectId,
        g,
      });
    }

    // POST /projects/{id}/trackers
    if (httpMethod === 'POST' && !bindingId) {
      return await handleCreateProjectTracker({ role, response, body, g, projectId, userId });
    }

    if (!bindingId) return response(404, { error: 'Not found' });

    // DELETE /projects/{id}/trackers/{bindingId}
    if (httpMethod === 'DELETE' && bindingId && !path.includes('/issues')) {
      return await handleDeleteProjectTracker({
        role,
        response,
        bindingId,
        bindingOrNull,
        g,
        projectId,
      });
    }

    // /projects/{id}/trackers/{bindingId}/issues...
    const binding = bindingOrNull;
    if (!binding) return response(404, { error: 'Binding not found' });

    let provider;
    try {
      provider = getProvider(binding.provider, binding.instance);
    } catch (err) {
      return handleProviderError(response, err);
    }

    const ctx = bindingContext(g, projectId, binding);

    try {
      const resourceId = pathParameters.resourceId;

      // GET /projects/{id}/trackers/{bid}/issues/{rid}/comments[?page=N]
      // With page, one provider page comes back as { comments, nextPage }, so
      // no request waits on a whole long discussion; a provider that reads it
      // in one call answers with nextPage null.
      if (httpMethod === 'GET' && resourceId && path.endsWith('/comments')) {
        return await handleListIssueComments({
          queryStringParameters,
          response,
          provider,
          ctx,
          binding,
          resourceId,
        });
      }

      // POST /projects/{id}/trackers/{bid}/issues/{rid}/comments
      if (httpMethod === 'POST' && resourceId && path.endsWith('/comments')) {
        return await handleAddIssueComment({ provider, response, body, ctx, binding, resourceId });
      }

      // GET /projects/{id}/trackers/{bid}/issues/{rid}
      if (httpMethod === 'GET' && resourceId) {
        return await handleGetIssue({ provider, ctx, binding, resourceId, response });
      }

      // GET /projects/{id}/trackers/{bid}/issues
      if (httpMethod === 'GET' && path.endsWith('/issues')) {
        return await handleListIssues({ queryStringParameters, provider, ctx, binding, response });
      }
    } catch (err) {
      return handleProviderError(response, err);
    }

    return response(404, { error: 'Not found' });
  } catch (err) {
    logger.error('Error', err);
    return response(500, { error: 'Internal server error', message: err.message });
  } finally {
    if (conn) {
      try {
        await conn.close();
      } catch {}
    }
  }
};
