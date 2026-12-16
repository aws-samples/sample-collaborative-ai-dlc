// The package registries of an execution, for the runtime that starts a stage
// or a native turn. The request names the execution only: the registries are
// the references the execution captured at its start, and each definition is
// read here with its secret, so a credential is only ever given with the URL
// it is stored with. The orchestrator never sees a URL or a secret.

import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { ACTIVE_EXECUTION_STATUSES, executionMetaKey } from '../shared/v2-process-keys.js';
import { createPackageRegistryStore } from '../shared/package-registry-store.js';
import { findRegistryConflicts, isRegistryReferenceList } from '../shared/package-registries.js';
import {
  assertGatewayExecution,
  authorizeGitGateway,
  gatewayScopeDenied,
  runtimeAuthorityRequired,
  verifyBrokerGatewayGrant,
} from './gateway-authority.js';

export const RESOLVE_PACKAGE_REGISTRIES = 'resolve-package-registries';

// Thrown: the request itself is refused.
export const PACKAGE_REGISTRY_ERROR_CODES = new Set(['PACKAGE_REGISTRY_REQUEST_INVALID']);

// Returned with the names of the definitions: the request was authorized, and
// the registries cannot be given as a whole. Nothing is given in part.
export const PACKAGE_REGISTRY_FAILURE_CODES = new Set([
  'PACKAGE_REGISTRY_NOT_FOUND',
  'PACKAGE_REGISTRY_SECRET_UNREADABLE',
  'PACKAGE_REGISTRY_CONFLICT',
  'PACKAGE_REGISTRY_READ_FAILED',
]);

const REQUEST_KEYS = ['action', 'executionId', 'projectId', 'gatewayGrant'];
// The grants under which an agent CLI is started: a stage of a workflow, and a
// native execution for its turns.
const GRANT_MODES = ['stage', 'execution'];

const coded = (code, message) => Object.assign(new Error(message), { code });
const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256;
const failure = (code, registries) => ({ ok: false, code, registries });

const authorizedExecution = async (request, { ddbClient, env, verifyGrant }) => {
  const { executionId, projectId, gatewayGrant } = request;
  const grant = runtimeAuthorityRequired(request, env, { action: RESOLVE_PACKAGE_REGISTRIES })
    ? await authorizeGitGateway({ executionId, projectId, gatewayGrant }, verifyGrant)
    : null;
  if (grant && !GRANT_MODES.includes(grant.mode)) throw gatewayScopeDenied();
  const { Item: execution } = await ddbClient.send(
    new GetCommand({
      TableName: env.V2_PROCESS_TABLE,
      Key: executionMetaKey(executionId),
      ConsistentRead: true,
    }),
  );
  if (grant) {
    // A grant stops acting when it expires or is retired (verifyGrant).
    assertGatewayExecution(grant, execution);
    return execution;
  }
  if (!execution || execution.projectId !== projectId) {
    throw coded('EXECUTION_NOT_FOUND', 'Execution was not found for this project');
  }
  if (!ACTIVE_EXECUTION_STATUSES.includes(execution.status)) {
    throw coded('EXECUTION_NOT_ACTIVE', 'Execution is not active');
  }
  return execution;
};

/**
 * `{ ok: true, registries }` with every captured definition as it is stored
 * now (`{ registryId, name, family, url, mode, scopes, auth, secret, caPem }`),
 * or `{ ok: false, code, registries }` with the names of the definitions the
 * failure is about. Throws a coded error for a request that is refused.
 */
export const resolvePackageRegistriesRequest = async (
  request,
  {
    ddbClient,
    ssmClient,
    env = process.env,
    verifyGrant = verifyBrokerGatewayGrant,
    logger = null,
    registryStore = createPackageRegistryStore({
      ddb: ddbClient,
      ssm: ssmClient,
      tableName: env.ENVIRONMENT_REGISTRY_TABLE,
      ssmBase: env.AGENT_SETTINGS_SSM_PREFIX,
    }),
  } = {},
) => {
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    request.action !== RESOLVE_PACKAGE_REGISTRIES ||
    Object.keys(request).some((key) => !REQUEST_KEYS.includes(key)) ||
    !isId(request.executionId) ||
    !isId(request.projectId)
  ) {
    throw coded('PACKAGE_REGISTRY_REQUEST_INVALID', 'The package registry request is invalid');
  }
  const execution = await authorizedExecution(request, { ddbClient, env, verifyGrant });

  // An execution that started before registries existed has no list.
  const captured = execution.packageRegistries ?? [];
  if (!isRegistryReferenceList(captured)) {
    return failure('PACKAGE_REGISTRY_READ_FAILED', []);
  }

  const registries = [];
  for (const reference of captured) {
    try {
      registries.push(await registryStore.resolveRegistry(reference));
    } catch (error) {
      if (PACKAGE_REGISTRY_FAILURE_CODES.has(error?.code)) {
        return failure(error.code, [reference.name]);
      }
      // The error of a client can hold request details; its name is enough.
      logger?.error('package registry could not be read', {
        registryName: reference.name,
        errorName: error?.name,
      });
      return failure('PACKAGE_REGISTRY_READ_FAILED', [reference.name]);
    }
  }

  // Definitions can be edited after the selection was saved. The platform does
  // not choose between two that now claim the same requests.
  const [conflict] = findRegistryConflicts(registries);
  if (conflict) return failure('PACKAGE_REGISTRY_CONFLICT', conflict.names);

  return { ok: true, registries };
};
