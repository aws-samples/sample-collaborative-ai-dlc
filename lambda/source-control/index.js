import { spacePermissions, VIEWER_DENIED } from '../shared/space-permissions.js';
import { fetchMembershipRole } from '../shared/space-membership.js';
import gremlin from 'gremlin';
import { inspectDelivery } from '../shared/delivery-provider.js';
import { deleteUnusedBranches } from '../shared/unused-branch-cleanup.js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { getUrlAndHeaders } from 'gremlin-aws-sigv4/lib/utils.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { STSClient } from '@aws-sdk/client-sts';
import { KMSClient, GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { Logger } from '@aws-lambda-powertools/logger';
import { buildResponse } from '../shared/response.js';
import { getProvider } from '../shared/git-providers.js';
import {
  ACTIVE,
  AUTH_TYPE_PROVIDER,
  canonicalRepo,
  deleteProjectBindings,
  getBinding,
  invalidateBindingsForError,
  listProjectBindings,
  loggableErrorCode,
  replaceProjectBindings,
  sanitizeBinding,
} from '../shared/source-control-bindings.js';
import {
  resolveBindingCredential,
  verifyBindingCredential,
} from '../shared/source-control-credentials.js';
import { kmsPublicKeyResolver } from '../shared/gateway-grant.js';
import { gatewayGrantRetirementCheckFromEnv } from '../shared/gateway-grant-retirement.js';
import {
  RUNTIME_ALIAS_ERROR_CODES,
  gatewayGrantVerifier,
  handleRuntimeOperation,
  isRuntimeAliasInvocation,
} from './runtime-alias.js';
import { INVALID_PAGE_ERROR, parsePageParam } from '../shared/list-page.js';
import { mapWithConcurrency } from '../shared/concurrency.js';
import { parseAzureBoardsProject } from '../shared/git-providers/azure-boards-project.js';
import { parseAzureRepo } from '../shared/git-providers/azure-devops-repo.js';
import { isAzureBoardsOperation, operateAzureBoards } from './azure-boards.js';
import { serveMethodologyEntry } from './methodology-connections.js';
import {
  GITLAB_PLATFORM_AUTH_TYPE,
  GITLAB_PLATFORM_FAULT_CODES,
  gitlabPlatformFault,
  platformAccountChanged,
  platformIdentityError,
} from '../shared/gitlab-platform-identity.js';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});
const secrets = new SecretsManagerClient({});
const sts = new STSClient({});
const logger = new Logger({ persistentKeys: { component: 'source-control' } });
const verifyRuntimeGrant = gatewayGrantVerifier(
  kmsPublicKeyResolver({
    kms: new KMSClient({}),
    GetPublicKeyCommand,
    allowedKeyIds: (process.env.GATEWAY_GRANT_KEY_IDS ?? '').split(',').map((id) => id.trim()),
  }),
  gatewayGrantRetirementCheckFromEnv({ ddb }),
);
const traversal = gremlin.process.AnonymousTraversalSource.traversal;
const __ = gremlin.process.statics;

const SOURCE_CONTROL_OPERATIONS = Object.freeze({
  branches: 'read',
  tree: 'read',
  contents: 'read',
  'default-branch': 'read',
  'branch-head': 'read',
  compare: 'read',
  'find-pr': 'read',
  'create-pr': 'write',
  'delivery-inspect': 'read',
  'pr-status': 'read',
  'set-pr-draft': 'write',
  'reopen-pr': 'write',
  'is-ancestor': 'read',
  'list-review-comments': 'read',
  'add-review-comment': 'write',
  'list-issues': 'read',
  'get-issue': 'read',
  'list-issue-comments': 'read',
  'issue-attachments': 'read',
  'add-issue-comment': 'write',
  'close-issue': 'write',
  'azure-boards-project': 'read',
  'merge-branch': 'write',
  'delete-unused-branches': 'write',
});

const getConnection = async () => {
  const host = process.env.NEPTUNE_ENDPOINT;
  const port = process.env.GREMLIN_PORT ?? '8182';
  const protocol = process.env.GREMLIN_PROTOCOL ?? 'wss';
  const credentials = await fromNodeProviderChain()();
  credentials.region = process.env.AWS_REGION ?? 'us-east-1';
  const { url, headers } = getUrlAndHeaders(host, port, credentials, '/gremlin', protocol);
  return new gremlin.driver.DriverRemoteConnection(url, { headers });
};

const graphValue = (row, key) => {
  const value = row instanceof Map ? row.get(key) : row?.[key];
  return Array.isArray(value) ? value[0] : value;
};

const fetchProjectRepositories = async (g, projectId) => {
  const rows = await g
    .V()
    .has('Project', 'id', projectId)
    .out('HAS_REPO')
    .hasLabel('Repository')
    .project('repo', 'provider')
    .by('url')
    .by(__.coalesce(__.values('provider'), __.constant('github')))
    .toList();
  return rows.map((row) => ({
    repo: graphValue(row, 'repo'),
    provider: graphValue(row, 'provider') || 'github',
  }));
};

const sameRepository = (a, b) => {
  try {
    return (
      a.provider === b.provider &&
      canonicalRepo(a.provider, a.repo) === canonicalRepo(b.provider, b.repo)
    );
  } catch {
    return false;
  }
};

// A provider is bindable iff the binding contract knows an auth type for it
// (AUTH_TYPE_PROVIDER). Derived, never hard-coded, so a newly added provider
// (e.g. bitbucket) can't be silently rejected here while being wired
// everywhere else. Exported for direct test coverage.
const isSupportedProvider = (provider) => Object.values(AUTH_TYPE_PROVIDER).includes(provider);

const normalizeProviderSelections = (data = {}) => {
  if (data.providers && typeof data.providers === 'object' && !Array.isArray(data.providers)) {
    return Object.fromEntries(
      Object.entries(data.providers).map(([provider, selection]) => [
        provider,
        typeof selection === 'string' ? { authType: selection } : selection,
      ]),
    );
  }
  if (Array.isArray(data.bindings)) {
    const selections = {};
    for (const item of data.bindings) {
      if (!item?.provider || !item?.authType) {
        throw new Error('Each binding selection requires provider and authType');
      }
      if (
        selections[item.provider]?.authType !== undefined &&
        selections[item.provider].authType !== item.authType
      ) {
        throw new Error(`A project may use only one ${item.provider} authentication type`);
      }
      selections[item.provider] = {
        authType: item.authType,
        confirmDelegation: item.confirmDelegation,
        // codecommit-role: only the committer identity. The role and external
        // ID come from the one platform connection, not the selection (#531).
        ...(item.committerName ? { committerName: item.committerName } : {}),
        ...(item.committerEmail ? { committerEmail: item.committerEmail } : {}),
      };
    }
    return selections;
  }
  throw new Error('providers is required');
};

const bindingStatusForProject = (repos, bindings, { privileged = false } = {}) => {
  const rows = repos.map((repo) => {
    const binding = bindings.find((candidate) => sameRepository(candidate, repo));
    return binding
      ? sanitizeBinding(binding, { privileged })
      : {
          provider: repo.provider,
          repo: repo.repo,
          authType: null,
          status: 'unbound',
          invalidReason: 'binding_required',
          capabilities: {},
          verifiedAt: null,
          updatedAt: null,
        };
  });
  return {
    ready: rows.every((row) => row.status === ACTIVE && row.capabilities?.repositoryWrite),
    repositories: rows,
  };
};

// Readiness of a GitLab platform identity binding: the probe also checks the
// token still belongs to the account the binding was verified as, and reads
// the identity's own faults (see platformIdentityError) so a rejected token
// says a platform administrator must act, and losing a private project
// invalidates the binding as losing access to a visible one does.
const platformIdentityReadiness = async (adapter, ctx, binding, repo) => {
  let access;
  let identity;
  try {
    [access, identity] = await Promise.all([
      adapter.getRepositoryAccess(ctx, repo),
      adapter.getAuthenticatedUser(ctx),
    ]);
  } catch (error) {
    throw platformIdentityError(error, ctx.instance, { repositoryProbe: true });
  }
  if (platformAccountChanged(binding, identity)) {
    throw gitlabPlatformFault('GITLAB_PLATFORM_ACCOUNT_CHANGED', ctx.instance);
  }
  return access;
};

const validateProjectBindings = async ({
  projectId,
  repos,
  ddbClient = ddb,
  ssmClient = ssm,
  secretsClient = secrets,
  stsClient = sts,
  live = true,
}) => {
  if (repos.length === 0) return { ready: true, repositories: [] };
  const bindings = await listProjectBindings(ddbClient, projectId);
  const results = [];
  for (const repo of repos) {
    const binding = bindings.find((candidate) => sameRepository(candidate, repo));
    if (!binding) {
      results.push({
        provider: repo.provider,
        repo: repo.repo,
        authType: null,
        ready: false,
        code: 'UNBOUND',
        reason: 'Source control setup is required',
      });
      continue;
    }
    if (binding.status !== ACTIVE) {
      results.push({
        provider: repo.provider,
        repo: repo.repo,
        authType: binding.authType,
        ready: false,
        code: 'BINDING_INVALID',
        reason: binding.invalidReason || 'The project binding is invalid',
      });
      continue;
    }
    if (!binding.capabilities?.repositoryWrite) {
      results.push({
        provider: repo.provider,
        repo: repo.repo,
        authType: binding.authType,
        ready: false,
        code: 'WRITE_ACCESS_REQUIRED',
        reason: 'Repository write access is required',
      });
      continue;
    }
    if (!live) {
      results.push({
        provider: repo.provider,
        repo: repo.repo,
        authType: binding.authType,
        ready: true,
      });
      continue;
    }
    try {
      const credential = await resolveBindingCredential({
        ddb: ddbClient,
        ssm: ssmClient,
        secrets: secretsClient,
        sts: stsClient,
        binding,
        requiredAccess: 'write',
      });
      const adapter = getProvider(repo.provider);
      const ctx = {
        instance: adapter.instanceFor(binding.repo),
        token: credential.token,
        ...(credential.refresh ? { onRefresh: credential.refresh } : {}),
      };
      const access =
        binding.authType === GITLAB_PLATFORM_AUTH_TYPE
          ? await platformIdentityReadiness(adapter, ctx, binding, repo.repo)
          : await adapter.getRepositoryAccess(ctx, repo.repo);
      // App bindings: the probe reaching the repo is the whole check. GET
      // /repos `permissions` is user-authority shaped and unreliable for
      // installation tokens; write authority was proven when the repo-scoped
      // contents:write token minted (resolveBindingCredential above).
      if (binding.authType !== 'github-app' && !access.canWrite) {
        throw Object.assign(new Error('Repository write access is no longer available'), {
          code: 'INSUFFICIENT_REPOSITORY_ACCESS',
        });
      }
      results.push({
        provider: repo.provider,
        repo: repo.repo,
        authType: binding.authType,
        ready: true,
      });
    } catch (error) {
      await invalidateBindingsForError(ddbClient, binding, error).catch(() => {});
      results.push({
        provider: repo.provider,
        repo: repo.repo,
        authType: binding.authType,
        ready: false,
        code: error.code || 'CREDENTIAL_UNAVAILABLE',
        reason:
          error.code === 'MISSING_SCOPES'
            ? 'The delegated connection is missing required scopes'
            : GITLAB_PLATFORM_FAULT_CODES.includes(error.code)
              ? error.message
              : 'The project credential could not access this repository',
      });
    }
  }
  const ready = results.every((result) => result.ready);
  if (!ready) {
    logger.error('project validation failed', {
      projectId,
      reasonCodes: [
        ...new Set(results.filter((result) => !result.ready).map((result) => result.code)),
      ]
        .filter(Boolean)
        .join(','),
    });
  }
  return { ready, repositories: results };
};

// With a page, one provider page comes back with nextPage; a provider that
// lists everything in one call answers with nextPage null. Only page 1 looks
// up the default branch, which the picker preselects.
const invalidPage = () =>
  Object.assign(new Error(INVALID_PAGE_ERROR), { status: 400, code: 'INVALID_PAGE' });

const listBranchesResult = async (provider, ctx, repo, page) => {
  if (page === null) throw invalidPage();
  const [listing, defaultBranch] = await Promise.all([
    page !== undefined && provider.listBranchesPage
      ? provider.listBranchesPage(ctx, repo, page)
      : provider.listBranches(ctx, repo).then((branches) => ({
          branches,
          ...(page === undefined ? {} : { nextPage: null }),
        })),
    page === undefined || page === 1
      ? provider.getDefaultBranch(ctx, repo).catch(() => null)
      : null,
  ]);
  return { ...listing, ...(defaultBranch ? { defaultBranch } : {}) };
};

// The head of a branch, or null when the repository has no such branch. GitHub
// answers 409 for a repository without commits, which has no branch at all;
// the adapter keeps that an error for the delivery reads that rely on it.
const branchHeadResult = async (provider, ctx, repo, branch) => {
  try {
    return await provider.getBranchHead(ctx, repo, branch);
  } catch (error) {
    if (Number(error?.status) === 409) return null;
    throw error;
  }
};

const listIssueCommentsResult = async (provider, ctx, repo, number, page) => {
  if (page === null) throw invalidPage();
  if (page === undefined) return provider.listIssueComments(ctx, repo, number);
  if (provider.listIssueCommentsPage) {
    return provider.listIssueCommentsPage(ctx, repo, number, page);
  }
  return { comments: await provider.listIssueComments(ctx, repo, number), nextPage: null };
};

const callProvider = async (provider, operation, ctx, repo, args = {}) => {
  switch (operation) {
    case 'branches':
      return listBranchesResult(provider, ctx, repo, parsePageParam(args.page));
    case 'tree':
      return provider.getTree(ctx, repo, args.branch);
    case 'contents':
      return provider.getFileContents(ctx, repo, args.path, args.branch);
    case 'default-branch':
      return provider.getDefaultBranch(ctx, repo);
    case 'branch-head':
      return branchHeadResult(provider, ctx, repo, args.branch);
    case 'compare':
      return provider.compareBranches(ctx, repo, { base: args.base, head: args.head });
    case 'find-pr':
      return provider.findPullRequest(ctx, repo, {
        sourceBranch: args.sourceBranch,
        targetBranch: args.targetBranch,
        state: args.state,
      });
    case 'delivery-inspect':
      return inspectDelivery(provider, ctx, repo, args);
    case 'create-pr':
      if (args.expectedHeadSha) {
        const head = await provider.getBranchHead(ctx, repo, args.branch);
        if (head !== args.expectedHeadSha) return { failed: true, reason: 'branch_changed' };
        if (!args.baseBranch || !(await provider.getBranchHead(ctx, repo, args.baseBranch)))
          return { failed: true, reason: 'missing_base' };
      }
      return provider.createPullRequest(ctx, repo, args);
    case 'pr-status':
      return provider.getPullRequestStatus(ctx, repo, args.number);
    case 'set-pr-draft':
      return provider.setPullRequestDraft(ctx, repo, args.number, Boolean(args.draft));
    case 'reopen-pr':
      return provider.reopenPullRequest(ctx, repo, args.number);
    case 'is-ancestor':
      return provider.isCommitAncestor(ctx, repo, args.ancestorSha, args.descendantRef);
    case 'list-review-comments':
      return provider.listPRComments(ctx, repo, args.number);
    case 'add-review-comment':
      return provider.addPRComment(ctx, repo, args.number, args.comment || { body: args.body });
    case 'list-issues':
      return provider.listIssues(ctx, repo, args);
    case 'get-issue':
      return provider.getIssue(ctx, repo, args.number);
    case 'list-issue-comments':
      return listIssueCommentsResult(provider, ctx, repo, args.number, parsePageParam(args.page));
    case 'issue-attachments':
      return provider.issueAttachments(ctx, repo, args);
    case 'add-issue-comment':
      return provider.addIssueComment(ctx, repo, args.number, args.body);
    case 'close-issue':
      return provider.closeIssue(ctx, repo, args.number);
    case 'merge-branch':
      return provider.mergeBranch(ctx, repo, args);
    case 'delete-unused-branches':
      return deleteUnusedBranches(provider, ctx, repo, {
        branch: args.branch,
        baseBranch: args.baseBranch,
        deadline: args.deadline ?? null,
      });
    default:
      throw Object.assign(new Error('Unsupported source-control operation'), {
        code: 'OPERATION_NOT_ALLOWED',
      });
  }
};

const executeSourceControlOperation = async ({
  projectId,
  provider,
  repo,
  operation,
  args = {},
  repos,
  probeBoardsProject = false,
  ddbClient = ddb,
  ssmClient = ssm,
  secretsClient = secrets,
  stsClient = sts,
}) => {
  if (!SOURCE_CONTROL_OPERATIONS[operation]) {
    throw Object.assign(new Error('Unsupported source-control operation'), {
      code: 'OPERATION_NOT_ALLOWED',
    });
  }
  if (!repos.some((projectRepo) => sameRepository(projectRepo, { provider, repo }))) {
    throw Object.assign(new Error('Repository is not attached to this project'), {
      code: 'REPOSITORY_NOT_ON_PROJECT',
    });
  }
  const binding = await getBinding(ddbClient, projectId, provider, repo);
  if (!binding || binding.status !== ACTIVE) {
    throw Object.assign(new Error('Source-control binding is not active'), {
      code: 'SOURCE_CONTROL_NOT_READY',
    });
  }
  try {
    const credential = await resolveBindingCredential({
      ddb: ddbClient,
      ssm: ssmClient,
      secrets: secretsClient,
      sts: stsClient,
      binding,
      requiredAccess: SOURCE_CONTROL_OPERATIONS[operation],
    });
    // onRefresh restores the personal git handler's 401 refresh-and-retry on
    // this project-bound path: without it a transiently-rejected GitLab token
    // (clock skew, near-expiry) invalidates the binding as provider_unauthorized.
    const adapter = getProvider(provider);
    const ctx = {
      instance: adapter.instanceFor(binding.repo),
      token: credential.token,
      ...(credential.refresh ? { onRefresh: credential.refresh } : {}),
    };
    if (provider === 'azure-devops' && isAzureBoardsOperation(operation)) {
      return await operateAzureBoards(ctx, binding.repo, operation, args);
    }
    return await callProvider(adapter, operation, ctx, repo, args);
  } catch (error) {
    // Repository searches expect other Azure projects in the same organization.
    if (probeBoardsProject && error.code === 'BOARDS_PROJECT_MISMATCH') throw error;
    await invalidateBindingsForError(ddbClient, binding, error).catch(() => {});
    logger.error('provider operation failed', {
      provider,
      operation,
      code: loggableErrorCode(error),
      status: Number(error?.status ?? error?.statusCode ?? 0) || null,
    });
    throw error;
  }
};

const unavailableBoardsRepository = (error) =>
  ['SOURCE_CONTROL_NOT_READY', 'BOARDS_REPOSITORY_UNAVAILABLE', 'BOARDS_PROJECT_MISMATCH'].includes(
    error.code,
  ) || [401, 403].includes(error.status);

async function operateForProject(event, repos) {
  if (event.provider !== 'azure-devops' || event.repo) {
    return executeSourceControlOperation({ ...event, repos });
  }
  const repositories = repos.filter(({ provider }) => provider === 'azure-devops');

  if (event.operation === 'list-azure-boards-projects') {
    const projects = await mapWithConcurrency(repositories, 4, async ({ repo }) => {
      try {
        return await executeSourceControlOperation({
          ...event,
          repos,
          repo,
          operation: 'azure-boards-project',
        });
      } catch (error) {
        if (unavailableBoardsRepository(error) || error.code === 'BOARDS_DISABLED') return null;
        throw error;
      }
    });
    return [...new Map(projects.filter(Boolean).map((project) => [project.key, project])).values()];
  }

  if (!isAzureBoardsOperation(event.operation)) {
    return executeSourceControlOperation({ ...event, repos });
  }
  const [organization] = parseAzureBoardsProject(event.args?.projectKey);
  let accessError;
  for (const { repo } of repositories) {
    if (parseAzureRepo(repo)[0].toLowerCase() !== organization) continue;
    try {
      return await executeSourceControlOperation({
        ...event,
        repos,
        repo,
        probeBoardsProject: true,
      });
    } catch (error) {
      if (!unavailableBoardsRepository(error)) throw error;
      if (error.code === 'BOARDS_ACCESS_DENIED') accessError = error;
    }
  }
  throw (
    accessError ??
    Object.assign(new Error('No attached repository can access this Boards project'), {
      code: 'BOARDS_PROJECT_MISMATCH',
    })
  );
}

const apiOperation = (path) => {
  if (path.endsWith('/source-control/branches')) return 'branches';
  if (path.endsWith('/source-control/tree')) return 'tree';
  if (path.endsWith('/source-control/contents')) return 'contents';
  if (/\/source-control\/reviews\/[^/]+\/comments$/.test(path)) return null;
  return undefined;
};

const reviewNumberFromPath = (path) =>
  path.match(/\/source-control\/reviews\/([^/]+)\/comments$/)?.[1] || null;

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  if (isRuntimeAliasInvocation(context)) {
    try {
      const result = await handleRuntimeOperation(event, {
        ddbClient: ddb,
        verifyGrant: verifyRuntimeGrant,
        execute: executeSourceControlOperation,
      });
      return { ok: true, result };
    } catch (error) {
      const code = RUNTIME_ALIAS_ERROR_CODES.has(error?.code)
        ? error.code
        : loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED');
      logger.error('runtime operation denied', { code });
      return { ok: false, code };
    }
  }
  // The connections of a space's methodology: made and removed for the
  // projects service when the methodology setting is saved, and reported to
  // the intents service before a native intent starts. They have an entry of
  // their own (methodology-connections.js), and open no graph connection.
  const methodology = await serveMethodologyEntry(event, context, {
    clients: { ddb, ssm, secrets, sts },
    logger,
  });
  if (methodology) return methodology;
  // Internal Lambda-only API. IAM is the authentication boundary.
  if (event?.action === 'validate-project' || event?.action === 'operate') {
    let conn;
    try {
      conn = await getConnection();
      const g = traversal().withRemote(conn);
      const repos = await fetchProjectRepositories(g, event.projectId);
      if (event.action === 'validate-project') {
        return await validateProjectBindings({ projectId: event.projectId, repos });
      }
      const result = await operateForProject(event, repos);
      return { ok: true, result };
    } catch (error) {
      const code = loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED');
      logger.error('internal operation failed', {
        action: event.action === 'validate-project' ? 'validate-project' : 'operate',
        code,
      });
      return { ok: false, code };
    } finally {
      await conn?.close().catch(() => {});
    }
  }

  const response = buildResponse(event, { methods: 'GET,PUT,POST,DELETE,OPTIONS' });
  if (event.httpMethod === 'OPTIONS') return response(200, {});
  const userId = event.requestContext?.authorizer?.claims?.sub;
  const projectId = event.pathParameters?.projectId;
  const path = event.path || '';
  if (!userId) return response(401, { error: 'Unauthorized' });
  if (!projectId) {
    return response(400, { error: 'projectId is required' });
  }

  let conn;
  try {
    conn = await getConnection();
    const g = traversal().withRemote(conn);
    const [role, repos] = await Promise.all([
      fetchMembershipRole(g, projectId, userId),
      fetchProjectRepositories(g, projectId),
    ]);
    if (!role) return response(403, { error: 'Access denied' });
    if (event.httpMethod !== 'GET' && !spacePermissions(role).write)
      return response(403, VIEWER_DENIED);
    const privileged = role === 'owner';
    if (path.endsWith('/source-control')) {
      if (event.httpMethod === 'GET') {
        const bindings = await listProjectBindings(ddb, projectId);
        return response(200, bindingStatusForProject(repos, bindings, { privileged }));
      }
      if (!privileged) {
        return response(403, {
          error: 'Only project owners can configure source control',
        });
      }
      if (event.httpMethod === 'DELETE') {
        await deleteProjectBindings(ddb, projectId);
        return response(204, null);
      }
      if (event.httpMethod !== 'PUT') return response(405, { error: 'Method not allowed' });

      const data = event.body ? JSON.parse(event.body) : {};
      let selections;
      try {
        selections = normalizeProviderSelections(data);
      } catch (error) {
        return response(400, { error: error.message });
      }
      if (repos.length > 50) {
        return response(400, { error: 'Projects may bind at most 50 repositories' });
      }
      for (const [provider, selection] of Object.entries(selections)) {
        if (!isSupportedProvider(provider) || !selection?.authType) {
          return response(400, { error: `Invalid source-control selection for ${provider}` });
        }
        if (AUTH_TYPE_PROVIDER[selection.authType] !== provider) {
          return response(400, { error: `${selection.authType} cannot be used for ${provider}` });
        }
      }
      const missingProviders = [...new Set(repos.map((repo) => repo.provider))].filter(
        (provider) => !selections[provider],
      );
      if (missingProviders.length) {
        return response(400, {
          error: `Authentication type required for: ${missingProviders.join(', ')}`,
        });
      }

      const existing = await listProjectBindings(ddb, projectId);
      const verified = [];
      const failures = [];
      for (const repo of repos) {
        const selection = selections[repo.provider];
        try {
          const credential = await verifyBindingCredential({
            ddb,
            ssm,
            secrets,
            sts,
            provider: repo.provider,
            repo: repo.repo,
            authType: selection.authType,
            userId,
            selection,
            confirmDelegation:
              selection.confirmDelegation === true || data.confirmDelegation === true,
            actorName:
              event.requestContext?.authorizer?.claims?.name ||
              event.requestContext?.authorizer?.claims?.email ||
              null,
          });
          const prior = existing.find((binding) => sameRepository(binding, repo));
          verified.push({
            ...credential,
            projectId,
            provider: repo.provider,
            repo: repo.repo,
            status: ACTIVE,
            invalidReason: null,
            createdAt: prior?.createdAt,
            createdBy: prior?.createdBy,
          });
        } catch (error) {
          // A platform fault (SSM read) is not a repository verdict: let the
          // outer handler return its safe 5xx instead of a 409.
          if (
            error.code === 'CODECOMMIT_CONNECTION_UNAVAILABLE' ||
            error.code === 'GITLAB_PLATFORM_UNAVAILABLE'
          )
            throw error;
          failures.push({
            provider: repo.provider,
            repo: repo.repo,
            code: error.code || 'VERIFICATION_FAILED',
            reason:
              error.code === 'MISSING_SCOPES' ? 'Required OAuth scopes are missing' : error.message,
          });
        }
      }
      if (failures.length) {
        logger.error('binding verification failed', {
          projectId,
          reasonCodes: [...new Set(failures.map((failure) => failure.code))]
            .filter(Boolean)
            .join(','),
        });
        return response(409, {
          error: 'Every repository must pass verification before bindings are changed',
          code: 'SOURCE_CONTROL_VERIFICATION_FAILED',
          repositories: failures,
        });
      }
      const saved = await replaceProjectBindings(ddb, projectId, verified, { actor: userId });
      return response(200, bindingStatusForProject(repos, saved, { privileged: true }));
    }

    const operation = apiOperation(path);
    const reviewNumber = reviewNumberFromPath(path);
    if (operation === undefined && !reviewNumber) return response(404, { error: 'Not found' });
    const provider = event.queryStringParameters?.provider;
    const repo = event.queryStringParameters?.repository;
    if (!provider || !repo) {
      return response(400, { error: 'provider and repository query parameters are required' });
    }
    if (parsePageParam(event.queryStringParameters?.page) === null) {
      return response(400, { error: INVALID_PAGE_ERROR });
    }
    let resolvedOperation = operation;
    const args = { ...event.queryStringParameters };
    if (reviewNumber) {
      args.number = reviewNumber;
      if (event.httpMethod === 'GET') resolvedOperation = 'list-review-comments';
      else if (event.httpMethod === 'POST') {
        resolvedOperation = 'add-review-comment';
        args.comment = event.body ? JSON.parse(event.body) : {};
      } else return response(405, { error: 'Method not allowed' });
    } else if (event.httpMethod !== 'GET') {
      return response(405, { error: 'Method not allowed' });
    }
    const result = await executeSourceControlOperation({
      projectId,
      provider,
      repo,
      operation: resolvedOperation,
      args,
      repos,
    });
    return response(200, result);
  } catch (error) {
    const code = loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED');
    logger.error('request failed', { code });
    const status =
      error.code === 'REPOSITORY_NOT_ON_PROJECT'
        ? 403
        : error.code === 'SOURCE_CONTROL_NOT_READY'
          ? 409
          : 502;
    return response(status, {
      error: status === 502 ? 'Source-control provider operation failed' : error.message,
      code,
    });
  } finally {
    await conn?.close().catch(() => {});
  }
};

export {
  SOURCE_CONTROL_OPERATIONS,
  fetchProjectRepositories,
  normalizeProviderSelections,
  isSupportedProvider,
  bindingStatusForProject,
  validateProjectBindings,
  executeSourceControlOperation,
  operateForProject,
};
