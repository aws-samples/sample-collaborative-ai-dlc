import { authorizeAgentCredentialRequest } from './agent-authentication-entry.js';
import { activePrReview } from '../shared/pr-review.js';
import { createProcessStore } from '../shared/v2-process-store.js';
import { authorizeMcpSecretRequest, MCP_SECRET_ERROR_CODES } from './mcp-secrets.js';
import {
  authorizeInvocationAccountingRequest,
  isInvocationAccountingAction,
  INVOCATION_ACCOUNTING_ERROR_CODES,
} from './invocation-accounting.js';
import {
  isAgentCredentialAction,
  loggableAgentCredentialErrorCode,
} from './agent-provider-registry.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { STSClient } from '@aws-sdk/client-sts';
import {
  executionMetaKey,
  humanTaskKey,
  isHumanTaskAnswerStatus,
  isNativeExecution,
} from '../shared/v2-process-keys.js';
import {
  ACTIVE,
  METHODOLOGY,
  canonicalRepo,
  getBinding,
  invalidateBindingsForError,
  loggableErrorCode,
} from '../shared/source-control-bindings.js';
import { resolveBindingCredential } from '../shared/source-control-credentials.js';
import { executionIncludesRepository } from '../shared/execution-repository-authority.js';
import {
  nativeMethodologyRepositories,
  parseCapturedNativeMethodology,
} from '../shared/native-methodology.js';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  assertGatewayExecution,
  authorizeGitGateway,
  gatewayScopeDenied,
  runtimeAuthorityRequired,
  verifyBrokerGatewayGrant,
} from './gateway-authority.js';

const logger = new Logger({ persistentKeys: { component: 'credential-broker' } });

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});
const secrets = new SecretsManagerClient({});
const sts = new STSClient({});

const CREDENTIAL_ACTIVE_EXECUTION_STATUSES = new Set(['CREATED', 'RUNNING']);
const RESOLVE_AGENT_CREDENTIALS = 'resolve-agent-credentials';
const AUTHORITY_ERROR_CODES = new Set([
  'INVALID_ACTION',
  'GATEWAY_GRANT_INVALID',
  'GATEWAY_GRANT_EXPIRED',
  'GATEWAY_GRANT_NOT_CONFIGURED',
  'GATEWAY_GRANT_SCOPE_MISMATCH',
  'GATEWAY_GRANT_RETIRED',
  'GATEWAY_GRANT_RETIREMENT_UNAVAILABLE',
]);

// The engine commits and pushes at EVERY stage exit, including park: a gate on
// a non-lane stage flips META to WAITING before the CLI exits, so the park-exit
// push (and its committer-identity resolve) arrives while the execution is
// already parked. Serve exactly that window: identity or write access for the
// attempt that owns the very gate the execution is parked on, while that gate
// is pending or already answered. An answer can land after the park polling
// grace but before the CLI exits; META stays WAITING and keeps pointing at the
// gate until the orchestrator unparks it after the stage callback, and the
// stage-exit path still treats that answered gate as its own park
// (run-stage `ownedGateAtExit`), so its commit and push must be served too.
// Anything else — another attempt, an engine gate, a superseded gate, a
// cleared pointer, a read, or any non-WAITING status — keeps the strict rule.
const PARK_EXIT_ACCESS = new Set(['identity', 'write']);

// Which attempt is asking. A verified grant names it, and only a stage grant
// names one. A grant-less request (no engine data, or a pre-engine-data
// runtime) can only declare it: that runtime role reads and writes process
// state directly, so the declaration is no proof of identity, but it keeps a
// stale attempt (rewound, superseded) from pushing into a parked execution.
const requestingAttempt = (grant, request) => {
  if (grant) return grant.mode === 'stage' ? grant.stageCallbackId || null : null;
  return typeof request.stageCallbackId === 'string' && request.stageCallbackId
    ? request.stageCallbackId
    : null;
};

const parkedStageWindowAllows = async ({
  attempt,
  requiredAccess,
  execution,
  executionId,
  ddbClient,
  env,
}) => {
  if (!attempt || !PARK_EXIT_ACCESS.has(requiredAccess)) return false;
  if (execution.status !== 'WAITING' || !execution.pendingHumanTaskId) return false;
  const { Item: gate } = await ddbClient.send(
    new GetCommand({
      TableName: env.V2_PROCESS_TABLE,
      Key: humanTaskKey(executionId, execution.pendingHumanTaskId),
      ConsistentRead: true,
    }),
  );
  return (
    Boolean(gate) &&
    (gate.status === 'pending' || isHumanTaskAnswerStatus(gate.status)) &&
    gate.stageCallbackId === attempt
  );
};

const invalidRequest = (message) => Object.assign(new Error(message), { code: 'INVALID_REQUEST' });

// Whether the methodology setting a native execution was started with names
// this repository as one reached through a provider. The comparison is the one
// executionIncludesRepository makes. The captured setting is checked again
// here, and an invalid one names nothing. An entry without a provider is a
// public URL: it is fetched without a credential and never matches.
const methodologyNamesRepository = (execution, provider, repository) => {
  if (!isNativeExecution(execution)) return false;
  const { value, invalid } = parseCapturedNativeMethodology(execution.nativeMethodology);
  if (invalid) return false;
  let requested;
  try {
    requested = canonicalRepo(provider, repository);
  } catch {
    return false;
  }
  return nativeMethodologyRepositories(value).some((named) => {
    if (!named.provider || named.provider !== provider) return false;
    try {
      return canonicalRepo(provider, named.repository) === requested;
    } catch {
      return false;
    }
  });
};

const EXECUTION_REPOSITORY = Object.freeze({
  permits: executionIncludesRepository,
  code: 'REPOSITORY_NOT_ON_EXECUTION',
  message: 'Repository is not part of this execution',
});
// Prepare installs the methodology, and prepare runs under the grant of its
// execution. A stage or the resolution of a conflict has no part in it.
const METHODOLOGY_REPOSITORY = Object.freeze({
  grantModes: Object.freeze(['execution']),
  // The connection the space holds for the methodology, and no other: the
  // binding of a repository of the space is made for delivery, possibly with
  // another member's identity, and is never read for a methodology (D133).
  bindingPurpose: METHODOLOGY,
  permits: methodologyNamesRepository,
  code: 'REPOSITORY_NOT_IN_METHODOLOGY',
  message: 'Repository is not part of the methodology of this execution',
});

// Which repository check applies to a request. The prepare step of a native
// intent installs the methodology from the repositories its captured setting
// names. Such a repository may be private and need not be one of the
// execution's own, which is all the first check allows. A request that says
// `purpose: 'methodology'` is checked against that setting instead, for read
// access only.
//
// A request without `purpose` is not widened by this: it gets the check it
// always got, and any value but the exact one is refused. The two checks do
// not combine either: a methodology request is refused for a repository that
// is only on the execution.
const repositoryCheckFor = (request, requiredAccess) => {
  if (!Object.hasOwn(request, 'purpose')) return EXECUTION_REPOSITORY;
  if (request.purpose !== 'methodology') throw invalidRequest('purpose is not supported');
  if (requiredAccess !== 'read') {
    throw invalidRequest('A methodology repository is only given read access');
  }
  return METHODOLOGY_REPOSITORY;
};

const authorizeCredentialRequest = async (
  request,
  {
    ddbClient = ddb,
    ssmClient = ssm,
    secretsClient = secrets,
    stsClient = sts,
    env = process.env,
    verifyGrant = verifyBrokerGatewayGrant,
  } = {},
) => {
  const {
    executionId,
    projectId,
    provider,
    repository,
    requiredAccess = 'write',
    gatewayGrant,
  } = request;
  if (!executionId || !projectId || !provider || !repository) {
    throw Object.assign(
      new Error('executionId, projectId, provider, and repository are required'),
      {
        code: 'INVALID_REQUEST',
      },
    );
  }
  if (!['identity', 'read', 'write'].includes(requiredAccess)) {
    throw Object.assign(new Error('requiredAccess must be identity, read, or write'), {
      code: 'INVALID_REQUEST',
    });
  }
  const repositoryCheck = repositoryCheckFor(request, requiredAccess);
  // Pre-engine-data runtimes send neither an action nor a grant, and none of
  // them sends a purpose: such a request is never served the legacy way.
  const grant = runtimeAuthorityRequired(request, env, {
    action: 'source-control',
    markers: ['action', 'purpose', 'prReview'],
  })
    ? await authorizeGitGateway({ executionId, projectId, gatewayGrant }, verifyGrant)
    : null;
  if (grant && repositoryCheck.grantModes && !repositoryCheck.grantModes.includes(grant.mode)) {
    throw gatewayScopeDenied();
  }
  const { Item: execution } = await ddbClient.send(
    new GetCommand({
      TableName: env.V2_PROCESS_TABLE,
      Key: executionMetaKey(executionId),
      ConsistentRead: true,
    }),
  );
  if (grant) assertGatewayExecution(grant, execution);
  if (!execution || execution.projectId !== projectId) {
    throw Object.assign(new Error('Execution was not found for this project'), {
      code: 'EXECUTION_NOT_FOUND',
    });
  }
  const reviewScope = grant?.mode === 'pr-review' ? grant : !grant ? request.prReview : null;
  if (request.prReview && grant && grant.mode !== 'pr-review') throw gatewayScopeDenied();
  if (reviewScope) {
    if (
      requiredAccess !== 'read' ||
      request.purpose ||
      reviewScope.projectId !== projectId ||
      reviewScope.executionId !== executionId
    )
      throw gatewayScopeDenied();
    const review = await activePrReview(
      createProcessStore({ ddb: ddbClient, tableName: env.V2_PROCESS_TABLE }),
      reviewScope,
    );
    if (
      review.pullRequest?.provider !== provider ||
      canonicalRepo(provider, review.pullRequest?.repository) !==
        canonicalRepo(provider, repository)
    )
      throw gatewayScopeDenied();
  }
  if (
    !reviewScope &&
    !CREDENTIAL_ACTIVE_EXECUTION_STATUSES.has(execution.status) &&
    !(await parkedStageWindowAllows({
      attempt: requestingAttempt(grant, request),
      requiredAccess,
      execution,
      executionId,
      ddbClient,
      env,
    }))
  ) {
    throw Object.assign(new Error('Execution is not active'), {
      code: 'EXECUTION_NOT_ACTIVE',
    });
  }
  if (!repositoryCheck.permits(execution, provider, repository)) {
    throw Object.assign(new Error(repositoryCheck.message), { code: repositoryCheck.code });
  }
  const binding = await getBinding(ddbClient, projectId, provider, repository, {
    purpose: repositoryCheck.bindingPurpose,
  });
  if (!binding || binding.status !== ACTIVE) {
    throw Object.assign(new Error('Project source-control binding is not active'), {
      code: 'SOURCE_CONTROL_NOT_READY',
    });
  }
  if (requiredAccess === 'write' && !binding.capabilities?.repositoryWrite) {
    throw Object.assign(new Error('Project source-control binding is not writable'), {
      code: 'WRITE_ACCESS_REQUIRED',
    });
  }
  if (requiredAccess === 'identity') {
    return {
      committer:
        binding.actorName && binding.actorEmail
          ? { name: binding.actorName, email: binding.actorEmail }
          : null,
    };
  }
  try {
    return await resolveBindingCredential({
      ddb: ddbClient,
      ssm: ssmClient,
      secrets: secretsClient,
      sts: stsClient,
      binding,
      requiredAccess,
      executionId,
    });
  } catch (error) {
    await invalidateBindingsForError(ddbClient, binding, error).catch(() => {});
    throw error;
  }
};

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  // Only omission keeps the legacy request shape; malformed explicit actions deny.
  const action = Object.hasOwn(event ?? {}, 'action') ? event.action : 'source-control';
  try {
    if (action === 'resolve-mcp-secrets') {
      return await authorizeMcpSecretRequest(event, { ddbClient: ddb, ssmClient: ssm });
    }
    if (isInvocationAccountingAction(action)) {
      return await authorizeInvocationAccountingRequest(event, { ddbClient: ddb, ssmClient: ssm });
    }
    if (isAgentCredentialAction(action)) {
      return {
        ok: true,
        ...(await authorizeAgentCredentialRequest(event || {})),
      };
    }
    if (action !== 'source-control') {
      throw Object.assign(new Error('Broker action is not supported'), { code: 'INVALID_ACTION' });
    }
    const credential = await authorizeCredentialRequest(event || {});
    if (event?.requiredAccess === 'identity') {
      return { ok: true, committer: credential.committer };
    }
    return {
      ok: true,
      username: credential.username,
      // Providers whose git password is not the API token (CodeCommit: a
      // SigV4 signature) return it explicitly; the rest reuse the token.
      password: credential.password ?? credential.token,
      committer: credential.committer,
    };
  } catch (error) {
    // Both code helpers return only allowlisted constants — never provider-
    // derived error text, which can carry credential material.
    const code =
      AUTHORITY_ERROR_CODES.has(error?.code) ||
      INVOCATION_ACCOUNTING_ERROR_CODES.has(error?.code) ||
      MCP_SECRET_ERROR_CODES.has(error?.code)
        ? error.code
        : isAgentCredentialAction(action)
          ? loggableAgentCredentialErrorCode(error)
          : loggableErrorCode(error, 'CREDENTIAL_BROKER_FAILED');
    logger.error('request denied', {
      code,
      action:
        isAgentCredentialAction(action) ||
        isInvocationAccountingAction(action) ||
        action === 'resolve-mcp-secrets' ||
        action === 'source-control'
          ? action
          : 'unknown',
    });
    return { ok: false, code };
  }
};

export {
  RESOLVE_AGENT_CREDENTIALS,
  CREDENTIAL_ACTIVE_EXECUTION_STATUSES,
  authorizeAgentCredentialRequest,
  executionIncludesRepository,
  loggableAgentCredentialErrorCode,
  authorizeCredentialRequest,
};
