// The connections of a space's methodology, made and removed for the projects
// service when the methodology setting of a space is saved. The design is in
// docs/development/native-execution-plan.md (D116, D128 to D134).
//
// A connection is made with the identity of the member the caller names:
// `userId` is the member who saves, and with an OAuth way it is their
// identity, and nobody else's, that a new connection delegates. So the caller
// has to be the service that authenticated that member, checked that they are
// an Owner of the space, and validated the setting. IAM is the boundary, and
// it is drawn around an alias of this Lambda that only the role of the
// projects service may invoke (METHODOLOGY_ALIAS). The handler serves the two
// actions through that alias and through no other entry: other callers hold
// the unqualified function, among them, until runtime grants are enforced,
// the agent runtime.
//
// The intents service asks which connections a setting has before it starts a
// native intent (methodologyConnectionStatus). That names no member and reads
// stored state only, so it is served on the unqualified function.
import { mapWithConcurrency } from '../shared/concurrency.js';
import {
  connectedRepositoryFields,
  describeMethodologyConnections,
} from '../shared/methodology-connections.js';
import { parseCapturedNativeMethodology } from '../shared/native-methodology.js';
import {
  ACTIVE,
  AUTH_TYPE_PROVIDER,
  METHODOLOGY,
  bindingKeyFor,
  listProjectBindings,
  loggableErrorCode,
  pruneMethodologyBindings,
  putMethodologyBindings,
} from '../shared/source-control-bindings.js';
import { verifyBindingCredential } from '../shared/source-control-credentials.js';

const METHODOLOGY_ALIAS = 'methodology';
const METHODOLOGY_ACTIONS = Object.freeze(['connect-methodology', 'prune-methodology']);

// Whether the Lambda was invoked through the alias, by the qualified ARN the
// service puts into the context. It is read before the event is.
const isMethodologyAliasInvocation = (context) => {
  const parts =
    typeof context?.invokedFunctionArn === 'string' ? context.invokedFunctionArn.split(':') : [];
  return parts.length === 8 && parts[7] === METHODOLOGY_ALIAS;
};

// A setting names its own repository and at most 20 plugins.
const MAX_REPOSITORIES = 50;
const VERIFY_CONCURRENCY = 4;

const invalidRequest = (message) => Object.assign(new Error(message), { code: 'INVALID_REQUEST' });

const isText = (value) => typeof value === 'string' && value !== '';

const repositoriesOf = (event) => {
  const { repositories } = event;
  if (!Array.isArray(repositories) || repositories.length > MAX_REPOSITORIES) {
    throw invalidRequest('repositories must be a list of at most 50 repositories');
  }
  for (const entry of repositories) {
    if (!isText(entry?.provider) || !isText(entry?.repository)) {
      throw invalidRequest('Each repository requires provider and repository');
    }
    if (entry.authType !== undefined && AUTH_TYPE_PROVIDER[entry.authType] !== entry.provider) {
      throw invalidRequest('authType does not belong to the provider of its repository');
    }
  }
  return repositories;
};

// The way a provider is connected where it has only one. GitHub has two, the
// App and a member's identity, and the save has to name one of them. The
// GitLab platform identity is opt-in per deployment, so a save that names no
// way keeps GitLab's member identity, as before it existed.
const onlyWayOf = (provider) => {
  const ways = Object.keys(AUTH_TYPE_PROVIDER).filter(
    (authType) => AUTH_TYPE_PROVIDER[authType] === provider && authType !== 'gitlab-platform',
  );
  return ways.length === 1 ? ways[0] : null;
};

// Give every repository a connection that can read it. `repositories` are
// `{ provider, repository, authType? }`, each repository once.
//
// A repository that has an active connection made the same way keeps it, and
// is neither verified nor written again: not even when another member
// delegated it (D132). Every other one is verified for read access in the way
// named, or in the way of the connection it had, or in the one way of its
// provider. They are stored together, and only when every one of them passed.
// Nothing is removed here; that is pruneMethodologyConnections, once the
// setting itself is saved.
//
// Returns `{ ok: true }`, or `{ ok: false, failures }` with
// `{ provider, repository, code }` for each repository that got no connection.
export const connectMethodologyRepositories = async (
  event,
  { ddb, ssm, secrets, sts, verify = verifyBindingCredential },
) => {
  const { projectId, userId, actorName = null, confirmDelegation = false } = event;
  if (!isText(projectId) || !isText(userId)) {
    throw invalidRequest('projectId and userId are required');
  }
  const repositories = repositoriesOf(event);
  const existing = await listProjectBindings(ddb, projectId, {
    purpose: METHODOLOGY,
    consistent: true,
  });
  const failures = [];
  const pending = [];
  const seen = new Set();
  for (const { provider, repository, authType } of repositories) {
    let key;
    try {
      key = bindingKeyFor(provider, repository, METHODOLOGY);
    } catch {
      failures.push({ provider, repository, code: 'VERIFICATION_FAILED' });
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const prior = existing.find((binding) => binding.bindingKey === key);
    const way = authType ?? prior?.authType ?? onlyWayOf(provider);
    if (!way) {
      failures.push({ provider, repository, code: 'CONNECTION_WAY_REQUIRED' });
      continue;
    }
    if (prior?.status === ACTIVE && prior.authType === way) continue;
    pending.push({ provider, repository, way, prior });
  }
  const verified = [];
  await mapWithConcurrency(
    pending,
    VERIFY_CONCURRENCY,
    async ({ provider, repository, way, prior }) => {
      try {
        const credential = await verify({
          ddb,
          ssm,
          secrets,
          sts,
          provider,
          repo: repository,
          authType: way,
          userId,
          confirmDelegation: confirmDelegation === true,
          actorName,
          access: 'read',
        });
        verified.push({
          ...credential,
          provider,
          repo: repository,
          status: ACTIVE,
          invalidReason: null,
          createdAt: prior?.createdAt,
          createdBy: prior?.createdBy,
        });
      } catch (error) {
        // A platform fault (SSM read) is not a verdict on a repository.
        if (error.code === 'CODECOMMIT_CONNECTION_UNAVAILABLE') throw error;
        failures.push({
          provider,
          repository,
          code: loggableErrorCode(error, 'VERIFICATION_FAILED'),
        });
      }
    },
  );
  if (failures.length > 0) return { ok: false, failures };
  await putMethodologyBindings(ddb, projectId, verified, { actor: userId });
  return { ok: true, connected: verified.length };
};

// Remove the connections of the methodology for every repository but these:
// the ones the saved setting names, `{ provider, repository }`.
export const pruneMethodologyConnections = async (event, { ddb }) => {
  const { projectId } = event;
  if (!isText(projectId)) throw invalidRequest('projectId is required');
  const kept = repositoriesOf(event).flatMap(({ provider, repository }) => {
    try {
      bindingKeyFor(provider, repository, METHODOLOGY);
      return [{ provider, repo: repository }];
    } catch {
      return [];
    }
  });
  return { ok: true, removed: await pruneMethodologyBindings(ddb, projectId, kept) };
};

// The connections the space holds for the repositories of a methodology
// setting, as they are stored: one entry per repository the setting names with
// a provider, in the order of the setting. `setting` is a captured setting,
// `{ id, settings }`. The intents service asks before it starts a native
// intent, and refuses a start whose methodology has a repository without a
// valid connection.
//
// Nothing is verified and no provider is contacted: this reads what a save of
// the setting stored, and what an invalidation wrote since. It reports what
// every member of the space sees of a connection, and nothing that only an
// Owner sees. A setting without such a repository has none, and nothing is
// read for it.
export const methodologyConnectionStatus = async (event, { ddb }) => {
  const { projectId, setting } = event;
  if (!isText(projectId)) throw invalidRequest('projectId is required');
  const captured = parseCapturedNativeMethodology(setting);
  if (captured.invalid) throw invalidRequest('setting must be a captured methodology setting');
  if (connectedRepositoryFields(captured.value).length === 0) return { ok: true, connections: [] };
  const bindings = await listProjectBindings(ddb, projectId, {
    purpose: METHODOLOGY,
    consistent: true,
  });
  return {
    ok: true,
    connections: describeMethodologyConnections(captured.value, bindings, { privileged: false }),
  };
};

const METHODOLOGY_STATUS_ACTION = 'methodology-status';

// The answer to that question. It names no member and delegates no identity,
// so it is served where the other internal actions are: on the unqualified
// function, with IAM as the boundary.
const serveMethodologyStatus = async (event, { clients, logger }) => {
  try {
    return await methodologyConnectionStatus(event, clients);
  } catch (error) {
    const code = loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED');
    logger.error('methodology status failed', { code });
    return { ok: false, code };
  }
};

// The entry of the handler. Returns nothing for an invocation that is neither
// through the alias nor one of the actions of this module: the handler goes
// on. Every other invocation gets an answer here. The two actions that make
// and remove connections are served through the alias only, which nothing but
// the projects service may invoke, and the alias serves nothing else: anything
// else is refused, before anything is read or written. The status of the
// connections is served without the alias, and so not through it. `logger`
// gets codes and the id of the space, never what a provider said.
export const serveMethodologyEntry = async (event, context, { clients, logger }) => {
  const throughAlias = isMethodologyAliasInvocation(context);
  if (!throughAlias && event?.action === METHODOLOGY_STATUS_ACTION) {
    return serveMethodologyStatus(event, { clients, logger });
  }
  const known = METHODOLOGY_ACTIONS.includes(event?.action);
  if (!throughAlias && !known) return undefined;
  try {
    if (!throughAlias || !known) {
      throw Object.assign(new Error('Not an operation of this entry point'), {
        code: 'OPERATION_NOT_ALLOWED',
      });
    }
    const result =
      event.action === 'connect-methodology'
        ? await connectMethodologyRepositories(event, clients)
        : await pruneMethodologyConnections(event, clients);
    if (!result.ok) {
      logger.error('methodology connection refused', {
        projectId: event.projectId,
        reasonCodes: [...new Set(result.failures.map((failure) => failure.code))].join(','),
      });
    }
    return result;
  } catch (error) {
    const code = loggableErrorCode(error, 'SOURCE_CONTROL_OPERATION_FAILED');
    logger.error('methodology operation failed', { code });
    return { ok: false, code };
  }
};
