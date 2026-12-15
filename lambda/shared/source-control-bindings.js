import { azureRepoId, parseAzureRepo } from './git-providers/azure-devops-repo.js';
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

import { parseGithubRepo } from './github-instance.js';
import { parseGitlabRepo } from './gitlab-instance.js';
import { canonicalCodeCommitRepo } from './git-providers/codecommit-repo.js';

const CREDENTIAL_REF_INDEX = 'CredentialRefIndex';
const ACTIVE = 'active';
const INVALID = 'invalid';
const AUTH_TYPES = Object.freeze([
  'github-oauth',
  'github-app',
  'gitlab-oauth',
  'gitlab-platform',
  'bitbucket-oauth',
  'azure-devops-oauth',
  'codecommit-role',
]);
const AUTH_TYPE_PROVIDER = Object.freeze({
  'github-oauth': 'github',
  'github-app': 'github',
  'gitlab-oauth': 'gitlab',
  'gitlab-platform': 'gitlab',
  'bitbucket-oauth': 'bitbucket',
  'azure-devops-oauth': 'azure-devops',
  'codecommit-role': 'codecommit',
});

// What a binding is for. One without a purpose is the connection of a
// repository of the space: it is made on the Source Control tab, and the
// engine delivers through it. One with the purpose `methodology` is the read
// connection of a repository that the space's methodology setting names
// (docs/development/native-execution-plan.md, D116 and D129). The two are kept
// apart by their key, also for one and the same repository, so that neither is
// ever replaced, removed or used in place of the other.
const METHODOLOGY = 'methodology';

const tableName = () => process.env.SOURCE_CONTROL_BINDINGS_TABLE;

// Linear-time slash trim — a `/^\/+|\/+$/g` regex is quadratic on adversarial
// many-slash input (CodeQL js/polynomial-redos), and repo refs are caller data.
const trimSlashes = (value) => {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start += 1;
  while (end > start && value[end - 1] === '/') end -= 1;
  return value.slice(start, end);
};

const canonicalRepo = (provider, value) => {
  if (provider === 'azure-devops')
    return azureRepoId(...parseAzureRepo(value).map((part) => part.toLowerCase()));
  if (!['github', 'gitlab', 'bitbucket', 'codecommit'].includes(provider)) {
    throw new Error(`Unsupported source-control provider: ${provider}`);
  }
  // CodeCommit has no owner/name pair: the identity is the repository ARN
  // (partition, region, account, name) and names are case-sensitive.
  if (provider === 'codecommit') {
    try {
      return canonicalCodeCommitRepo(value);
    } catch {
      throw new Error('Invalid codecommit repository reference');
    }
  }
  const raw = trimSlashes(
    String(value || '')
      .trim()
      .replace(/^https?:\/\/[^/]+\//i, '')
      .replace(/\.git$/i, ''),
  );
  if (provider === 'github' && raw.toLowerCase().startsWith('github:')) {
    if (!parseGithubRepo(value).instance)
      throw new Error('Invalid GitHub Enterprise Server repository reference');
  }
  if (provider === 'gitlab' && raw.toLowerCase().startsWith('gitlab:')) {
    // Host-qualified identifiers are only valid in their explicit wire form.
    if (!parseGitlabRepo(value).instance)
      throw new Error('Invalid self-managed GitLab repository reference');
  }
  const parts = raw.split('/');
  if (parts.length < 2 || parts.some((part) => !part)) {
    throw new Error(`Invalid ${provider} repository reference`);
  }
  return raw.toLowerCase();
};

// No provider is called `methodology`, so the key of a repository of the space
// (`<provider>#<repository>`) never starts the way a methodology key does.
const purposePrefix = (purpose) => (purpose ? `${purpose}#` : '');

// What a stored binding is for, read from its key and not from its `purpose`:
// the key is what keeps the two apart, and a row always has one. An
// invalidation that arrives after its row was removed writes a row that holds
// little else (markBindingInvalid).
const purposeOf = (binding) =>
  String(binding?.bindingKey ?? '').startsWith(purposePrefix(METHODOLOGY)) ? METHODOLOGY : null;

const bindingKeyFor = (provider, repo, purpose = null) =>
  `${purposePrefix(purpose)}${provider}#${canonicalRepo(provider, repo)}`;

const credentialBindingKeyFor = (projectId, provider, repo, purpose = null) =>
  `${projectId}#${purposePrefix(purpose)}${provider}#${canonicalRepo(provider, repo)}`;

const oauthCredentialRef = (provider, userId, instance) =>
  `oauth#${provider}#${userId}${instance ? `#${instance}` : ''}`;
const appCredentialRef = (installationId, instance) =>
  `github-app#${instance ? `${instance}#` : ''}${installationId}`;
// The credential is the (tenant role, external ID) pair: STS accepts or refuses
// the pair, not the role, and the external ID is per user. A refusal fans out
// to every binding on the same pair, and only those. External IDs are
// `aidlc:<uuid>` (no `#`), and the ref is only ever compared, never parsed.
const roleCredentialRef = (roleArn, externalId) => {
  if (!roleArn || !externalId) {
    throw new Error('A CodeCommit credential ref needs both the role ARN and the external ID');
  }
  return `codecommit-role#${roleArn}#${externalId}`;
};

const assertBinding = (binding) => {
  if (!binding?.projectId || !binding?.provider || !binding?.repo || !binding?.authType) {
    throw new Error('Binding requires projectId, provider, repo, and authType');
  }
  if (!AUTH_TYPES.includes(binding.authType)) {
    throw new Error(`Unsupported source-control authType: ${binding.authType}`);
  }
  if (AUTH_TYPE_PROVIDER[binding.authType] !== binding.provider) {
    throw new Error(`${binding.authType} cannot be used for ${binding.provider}`);
  }
  if (!binding.credentialRef) throw new Error('Binding requires credentialRef');
  if (binding.purpose && binding.purpose !== METHODOLOGY) {
    throw new Error(`Unsupported source-control binding purpose: ${binding.purpose}`);
  }
};

const prepareBinding = (binding, { actor, now = new Date().toISOString() } = {}) => {
  assertBinding(binding);
  const canonical = canonicalRepo(binding.provider, binding.repo);
  const { purpose, ...fields } = binding;
  return {
    ...fields,
    ...(purpose ? { purpose } : {}),
    repo: String(binding.repo).trim(),
    canonicalRepo: canonical,
    bindingKey: bindingKeyFor(binding.provider, canonical, purpose),
    credentialBindingKey: credentialBindingKeyFor(
      binding.projectId,
      binding.provider,
      canonical,
      purpose,
    ),
    status: binding.status || ACTIVE,
    invalidReason:
      binding.status === INVALID ? binding.invalidReason || 'credential_invalid' : null,
    createdAt: binding.createdAt || now,
    createdBy: binding.createdBy || actor || null,
    updatedAt: now,
    updatedBy: actor || binding.updatedBy || null,
    verifiedAt: binding.verifiedAt || now,
    verifiedBy: binding.verifiedBy || actor || null,
  };
};

const getBinding = async (
  ddb,
  projectId,
  provider,
  repo,
  { consistent = true, purpose = null } = {},
) => {
  if (!projectId || !provider || !repo) return null;
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: tableName(),
      Key: { projectId, bindingKey: bindingKeyFor(provider, repo, purpose) },
      ConsistentRead: consistent,
    }),
  );
  return Item ?? null;
};

// Every binding of a space, whatever it is for.
const queryProjectBindings = async (ddb, projectId, { consistent = false } = {}) => {
  if (!projectId) return [];
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: tableName(),
        KeyConditionExpression: 'projectId = :projectId',
        ExpressionAttributeValues: { ':projectId': projectId },
        ...(consistent ? { ConsistentRead: true } : {}),
        ExclusiveStartKey,
      }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

// The bindings a space holds for one purpose: those of its repositories unless
// a purpose is named. A caller that works on the repositories of the space
// (status, launch validation, bind, remove) therefore never sees a connection
// of the methodology, and cannot replace or remove one.
const listProjectBindings = async (ddb, projectId, { purpose = null, consistent = false } = {}) =>
  (await queryProjectBindings(ddb, projectId, { consistent })).filter(
    (binding) => purposeOf(binding) === purpose,
  );

const listBindingsByCredentialRef = async (ddb, credentialRef) => {
  if (!credentialRef || !tableName()) return [];
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: tableName(),
        IndexName: CREDENTIAL_REF_INDEX,
        KeyConditionExpression: 'credentialRef = :credentialRef',
        ExpressionAttributeValues: { ':credentialRef': credentialRef },
        ExclusiveStartKey,
      }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const putBinding = async (ddb, binding, options = {}) => {
  const item = prepareBinding(binding, options);
  await ddb.send(new PutCommand({ TableName: tableName(), Item: item }));
  return item;
};

// Verify every candidate before calling this helper. The replacement itself is
// all-or-nothing, including deletion of bindings for repositories removed from
// the project. DynamoDB transactions allow 100 actions; project repository
// limits are kept below that by the API.
const replaceProjectBindings = async (ddb, projectId, bindings, options = {}) => {
  if (!projectId) throw new Error('projectId is required');
  if (!Array.isArray(bindings)) throw new Error('bindings must be an array');
  const existing = await listProjectBindings(ddb, projectId);
  const prepared = bindings.map((binding) => prepareBinding({ ...binding, projectId }, options));
  const desired = new Set(prepared.map((binding) => binding.bindingKey));
  const removed = existing.filter((binding) => !desired.has(binding.bindingKey));
  const actions = [
    ...prepared.map((Item) => ({ Put: { TableName: tableName(), Item } })),
    ...removed.map((binding) => ({
      Delete: {
        TableName: tableName(),
        Key: { projectId, bindingKey: binding.bindingKey },
      },
    })),
  ];
  if (actions.length > 100) {
    throw new Error('A project may not replace more than 100 source-control bindings at once');
  }
  if (actions.length) {
    await ddb.send(new TransactWriteCommand({ TransactItems: actions }));
  }
  return prepared;
};

// How often a batch of removals is sent again for what DynamoDB left of it,
// and the pause before the first of these; each further pause is twice as long.
const REMOVAL_RETRIES = 5;
const REMOVAL_RETRY_PAUSE_MS = 100;

// Remove these bindings of a space, in batches of 25 (the limit of the API).
// DynamoDB can carry out a batch in part, when it throttles or has a fault of
// its own. It then answers without an error and returns the rest as
// `UnprocessedItems`. That rest is sent again, a limited number of times.
// What is still there afterwards is an error, never a count: a binding that
// stays keeps its credential, and a caller that reported it as removed would
// hide that. Removing a key that is gone does nothing, so every retry is safe.
const deleteBindings = async (ddb, projectId, bindings) => {
  for (let i = 0; i < bindings.length; i += 25) {
    let requests = bindings.slice(i, i + 25).map((binding) => ({
      DeleteRequest: { Key: { projectId, bindingKey: binding.bindingKey } },
    }));
    for (let attempt = 0; requests.length > 0; attempt += 1) {
      if (attempt > REMOVAL_RETRIES) {
        throw Object.assign(new Error('Source-control bindings could not be removed'), {
          code: 'BINDING_REMOVAL_INCOMPLETE',
        });
      }
      if (attempt > 0) {
        const pause = REMOVAL_RETRY_PAUSE_MS * 2 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
      const { UnprocessedItems } = await ddb.send(
        new BatchWriteCommand({ RequestItems: { [tableName()]: requests } }),
      );
      requests = UnprocessedItems?.[tableName()] ?? [];
    }
  }
  return bindings.length;
};

// The bindings of the space's repositories. The connections of its methodology
// stay: they belong to the methodology setting, which removes them.
const deleteProjectBindings = async (ddb, projectId) =>
  deleteBindings(ddb, projectId, await listProjectBindings(ddb, projectId));

// Store verified connections of the space's methodology, all or none. Nothing
// is removed here, and a connection that is not among them is left exactly as
// it is: a save keeps a valid connection (D132), and writing it again from an
// earlier read could undo an invalidation that happened in between.
const putMethodologyBindings = async (ddb, projectId, bindings, options = {}) => {
  if (!projectId) throw new Error('projectId is required');
  if (!Array.isArray(bindings)) throw new Error('bindings must be an array');
  const prepared = bindings.map((binding) =>
    prepareBinding({ ...binding, projectId, purpose: METHODOLOGY }, options),
  );
  if (prepared.length > 100) {
    throw new Error('A project may not store more than 100 methodology bindings at once');
  }
  if (prepared.length) {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: prepared.map((Item) => ({ Put: { TableName: tableName(), Item } })),
      }),
    );
  }
  return prepared;
};

// Remove every connection of the space's methodology except those of the
// repositories given (`{ provider, repo }`): the ones its setting still names.
const pruneMethodologyBindings = async (ddb, projectId, repositories = []) => {
  const kept = new Set(
    repositories.map(({ provider, repo }) => bindingKeyFor(provider, repo, METHODOLOGY)),
  );
  const existing = await listProjectBindings(ddb, projectId, {
    purpose: METHODOLOGY,
    consistent: true,
  });
  return deleteBindings(
    ddb,
    projectId,
    existing.filter((binding) => !kept.has(binding.bindingKey)),
  );
};

const markBindingInvalid = async (
  ddb,
  binding,
  reason,
  { actor = 'system', now = new Date().toISOString() } = {},
) => {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName(),
      Key: { projectId: binding.projectId, bindingKey: binding.bindingKey },
      UpdateExpression:
        'SET #status = :invalid, invalidReason = :reason, invalidatedAt = :now, invalidatedBy = :actor, updatedAt = :now, updatedBy = :actor',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':invalid': INVALID,
        ':reason': reason || 'credential_invalid',
        ':now': now,
        ':actor': actor,
      },
    }),
  );
};

const invalidateBindingsByCredentialRef = async (ddb, credentialRef, reason, options = {}) => {
  const bindings = await listBindingsByCredentialRef(ddb, credentialRef);
  await Promise.all(bindings.map((binding) => markBindingInvalid(ddb, binding, reason, options)));
  return bindings.length;
};

// A credential-scoped failure invalidates every binding sharing that grant.
// The same applies to a refused legacy CodeCommit (role, external ID) pair.
// Repository-level failures affect only the binding that failed.
//
// A refused PLATFORM binding is the exception (issue #531): a broken platform
// trust is the admin's doing, not the space owner's, so it invalidates nothing
// and every space works again once the admin fixes the trust (no rebind). A
// platform binding is the one whose external ID is the per-deployment value in
// CODECOMMIT_EXTERNAL_ID; legacy per-user bindings carry another external ID.
const invalidateBindingsForError = async (ddb, binding, error, options = {}) => {
  const reason = invalidationReasonForError(error);
  if (!reason || !binding) return 0;
  // A GitLab platform identity is one deployment-wide credential, like the
  // platform CodeCommit role: a rejected or missing token is the operator's to
  // fix, and every space recovers once it is, without a rebind. Only losing a
  // repository is that binding's own problem.
  if (binding.authType === 'gitlab-platform' && reason !== 'repository_access_revoked') return 0;
  const roleDenied = error?.code === 'ROLE_ASSUMPTION_DENIED';
  if (roleDenied) {
    const platformExternalId = process.env.CODECOMMIT_EXTERNAL_ID;
    if (platformExternalId && binding.externalId === platformExternalId) return 0;
  }
  if (binding.credentialRef && (roleDenied || error?.extra?.scope === 'credential')) {
    return invalidateBindingsByCredentialRef(ddb, binding.credentialRef, reason, options);
  }
  await markBindingInvalid(ddb, binding, reason, options);
  return 1;
};

const invalidateProjectBindingsByDelegator = async (
  ddb,
  projectId,
  connectionUserId,
  reason = 'delegator_removed',
  options = {},
) => {
  if (!projectId || !connectionUserId) return 0;
  // Whatever a binding is for: a delegated identity leaves the space as a whole.
  const bindings = await queryProjectBindings(ddb, projectId);
  const dependent = bindings.filter(
    (binding) =>
      binding.authType?.endsWith('-oauth') && binding.connectionUserId === connectionUserId,
  );
  await Promise.all(dependent.map((binding) => markBindingInvalid(ddb, binding, reason, options)));
  return dependent.length;
};

// Error codes safe to log/emit. Codes are attached via Object.assign on
// errors that may also carry provider-derived text (scope lists, provider
// messages); logging sites must go through loggableErrorCode so only these
// exact constants — never tainted error strings — reach CloudWatch.
const KNOWN_ERROR_CODES = Object.freeze([
  'APP_CONFIG_INCOMPLETE',
  'APP_CREDENTIAL_FAILED',
  'APP_INSTALLATION_UNAVAILABLE',
  'BINDING_INVALID',
  'BINDING_REMOVAL_INCOMPLETE',
  'BOARDS_ACCESS_DENIED',
  'BOARDS_DISABLED',
  'BOARDS_PROJECT_MISMATCH',
  'BOARDS_REPOSITORY_UNAVAILABLE',
  'BOARDS_WORK_ITEM_NOT_FOUND',
  'CODECOMMIT_CONNECTION_UNAVAILABLE',
  'CODECOMMIT_NOT_CONFIGURED',
  'CODECOMMIT_REGION_MISMATCH',
  'CONNECTION_REQUIRED',
  'CREDENTIAL_REFRESH_FAILED',
  'DELEGATION_CONFIRMATION_REQUIRED',
  'DRAFT_UNSUPPORTED',
  'EXECUTION_NOT_ACTIVE',
  'EXECUTION_NOT_FOUND',
  'EXTERNAL_ID_NOT_OWNED',
  'GITLAB_INTERACTIVE_LOGIN',
  'GITLAB_PLATFORM_NOT_CONFIGURED',
  'GITLAB_UNREACHABLE',
  'INSUFFICIENT_REPOSITORY_ACCESS',
  'INVALID_BOARDS_PROJECT',
  'INVALID_BOARDS_QUERY',
  'INVALID_BOARDS_RESPONSE',
  'INVALID_REQUEST',
  'MERGE_STATUS_UNKNOWN',
  'MISSING_SCOPES',
  'OPERATION_NOT_ALLOWED',
  'PR_CREATE_REJECTED',
  'PR_LOOKUP_TRUNCATED',
  'PULL_REQUEST_REPLAYED',
  'REPOSITORY_NOT_IN_METHODOLOGY',
  'REPOSITORY_NOT_ON_EXECUTION',
  'REPOSITORY_NOT_ON_PROJECT',
  'REPOSITORY_PATH_COLLISION',
  'REVIEW_NOT_IN_EXECUTION',
  'ROLE_ASSUMPTION_DENIED',
  'ROLE_ASSUMPTION_FAILED',
  'SESSION_POLICY_INVALID',
  'SOURCE_CONTROL_NOT_READY',
  'SOURCE_CONTROL_OPERATION_FAILED',
  'SOURCE_CONTROL_VERIFICATION_FAILED',
  'WRITE_ACCESS_REQUIRED',
]);

// Returns the matching allowlist LITERAL (not the input string), so logged
// values are compile-time constants and carry no provider-derived data.
const loggableErrorCode = (error, fallback = 'UNKNOWN') => {
  const code = error?.code;
  for (const known of KNOWN_ERROR_CODES) {
    if (known === code) return known;
  }
  return fallback;
};

// Which bindings an error invalidates, if any:
//   - a provider denial scoped to one operation (a CodeCommit pull-request API
//     the role does not grant) invalidates nothing: repository access may be
//     intact, and the operation itself already failed;
//   - STS refusing a legacy per-user role (trust policy or external id
//     changed, role deleted) invalidates every binding on that role and
//     external ID: they share the credential, so none of them can work any
//     more. A refused platform role invalidates nothing: the admin fixes the
//     trust and every space recovers (invalidateBindingsForError, #531);
//   - a transient STS failure or a session policy the platform built wrongly
//     invalidates nothing: neither is the tenant's doing, and a retry (or a
//     platform fix) recovers without a rebind.
const invalidationReasonForError = (error) => {
  const code = error?.code;
  if (error?.extra?.scope === 'operation') return null;
  if (code === 'ROLE_ASSUMPTION_DENIED') return 'codecommit_role_denied';
  if (code === 'ROLE_ASSUMPTION_FAILED' || code === 'SESSION_POLICY_INVALID') return null;
  if (code === 'CONNECTION_REQUIRED') return 'oauth_connection_unavailable';
  if (code === 'MISSING_SCOPES') return 'oauth_scopes_missing';
  if (code === 'CREDENTIAL_REFRESH_FAILED') return 'oauth_refresh_failed';
  if (code === 'APP_INSTALLATION_UNAVAILABLE') return 'github_app_uninstalled';
  if (code === 'BINDING_INVALID') return 'credential_invalid';
  if (code === 'INSUFFICIENT_REPOSITORY_ACCESS') return 'repository_access_revoked';
  const status = Number(
    error?.status ?? error?.statusCode ?? error?.$metadata?.httpStatusCode ?? 0,
  );
  if (status === 401) return 'provider_unauthorized';
  if (status === 403) return 'provider_forbidden';
  return null;
};

// The committer identity of a binding's engine-made commits. A GitLab platform
// identity also authors them (#1210): the point of the identity is that the
// work is not attributed to one person, so the engine drops its "on behalf of"
// author for these bindings (agentcore/git-engine.js gitIdentity).
const bindingCommitter = (binding) =>
  binding?.actorName && binding?.actorEmail
    ? {
        name: binding.actorName,
        email: binding.actorEmail,
        ...(binding.authType === 'gitlab-platform' ? { asAuthor: true } : {}),
      }
    : null;

const sanitizeBinding = (binding, { privileged = false } = {}) => {
  if (!binding) return null;
  const out = {
    provider: binding.provider,
    repo: binding.repo,
    authType: binding.authType,
    status: binding.status,
    invalidReason: binding.invalidReason || null,
    capabilities: binding.capabilities || {},
    verifiedAt: binding.verifiedAt || null,
    updatedAt: binding.updatedAt || null,
  };
  if (privileged) {
    if (binding.authType?.endsWith('-oauth')) {
      out.delegatedBy = binding.connectionDisplayName || binding.connectionUserId || null;
    }
    if (binding.authType === 'github-app') {
      out.installationId = binding.installationId || null;
      out.installationAccount = binding.installationAccount || null;
    }
    if (binding.authType === 'gitlab-platform') {
      // Who bound it: their own access decided which repositories they could
      // bind. The identity that delivers is `actor`.
      out.boundBy = binding.boundByDisplayName || binding.boundByUserId || null;
    }
    if (binding.authType === 'codecommit-role') {
      // Role ARN, account and region identify the role the binding uses. The
      // external ID stays server-side: runtime reads it from the stored binding
      // and a rebind takes the platform one, so no caller needs to read it.
      out.roleArn = binding.roleArn || null;
      out.roleAccountId = binding.roleAccountId || null;
      out.region = binding.region || null;
    }
    out.actor = binding.actorLogin || binding.actorName || null;
  }
  return out;
};

export {
  ACTIVE,
  INVALID,
  METHODOLOGY,
  AUTH_TYPES,
  AUTH_TYPE_PROVIDER,
  CREDENTIAL_REF_INDEX,
  canonicalRepo,
  bindingKeyFor,
  credentialBindingKeyFor,
  oauthCredentialRef,
  appCredentialRef,
  roleCredentialRef,
  prepareBinding,
  getBinding,
  listProjectBindings,
  listBindingsByCredentialRef,
  putBinding,
  replaceProjectBindings,
  deleteProjectBindings,
  putMethodologyBindings,
  pruneMethodologyBindings,
  markBindingInvalid,
  invalidateBindingsByCredentialRef,
  invalidateBindingsForError,
  invalidateProjectBindingsByDelegator,
  invalidationReasonForError,
  loggableErrorCode,
  bindingCommitter,
  sanitizeBinding,
};

export default {
  canonicalRepo,
  bindingKeyFor,
  oauthCredentialRef,
  appCredentialRef,
  roleCredentialRef,
  prepareBinding,
  getBinding,
  listProjectBindings,
  replaceProjectBindings,
  deleteProjectBindings,
  invalidateBindingsByCredentialRef,
  invalidateBindingsForError,
  invalidateProjectBindingsByDelegator,
  invalidationReasonForError,
  loggableErrorCode,
  sanitizeBinding,
};
