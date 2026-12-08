import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { executionMetaKey, isNativeExecution, stageKey } from '../shared/v2-process-keys.js';
import { stageInstanceId } from '../shared/v2-execution-plan.js';
import { mcpSecretsBase } from '../shared/mcp-secrets-store.js';
import { loadAgentCredentialGrantSecret } from '../shared/agent-credential-grants.js';
import { verifyMcpSecretVerificationGrant } from '../shared/mcp-secret-verification-grant.js';
import {
  isMcpProjectId,
  isMcpRecord,
  mcpSecretConfigAuthority,
  mcpSecretError,
} from '../shared/mcp-secret-config.js';
import {
  assertGatewayExecution,
  engineDataEnabled,
  gatewayScopeDenied,
  verifyBrokerGatewayGrant,
} from './gateway-authority.js';
import { gatewayOnlyMcp, hasDirectMcpServers } from '../shared/runtime-mcp-policy.js';

export const MCP_SECRET_ERROR_CODES = new Set([
  'MCP_SECRET_REQUEST_INVALID',
  'MCP_SECRET_AUTHORITY_REQUIRED',
  'MCP_SECRETS_DISABLED',
  'MCP_SECRETS_GATEWAY_ONLY',
  'MCP_SECRET_CONFIG_INVALID',
  'MCP_SECRET_SCOPE_MISMATCH',
  'MCP_SECRET_NOT_CONFIGURED',
  'MCP_VERIFICATION_GRANT_INVALID',
  'MCP_VERIFICATION_GRANT_EXPIRED',
  'MCP_SECRET_RESERVED',
  'MCP_SECRET_COLLISION',
  'MCP_SECRET_MISSING',
  'MCP_SECRET_READ_FAILED',
]);
const REQUEST_KEYS = [
  'action',
  'gatewayGrant',
  'verificationGrant',
  'projectId',
  'mcpServersByTier',
  'unsavedSecrets',
];
const failure = (code) => ({
  ok: false,
  code,
  error: {
    MCP_SECRET_RESERVED: 'A secret reference uses a reserved runtime variable. Rename it.',
    MCP_SECRET_COLLISION:
      'A secret reference is used in both tiers. Rename it or override the server by name.',
    MCP_SECRET_MISSING: 'A referenced secret is not set in its tier. Enter or save it, then retry.',
    MCP_SECRET_READ_FAILED: 'MCP secrets could not be read. Retry the verification.',
  }[code],
});

// A stage grant stands for a stage of a workflow: the execution carries the
// workflow pin, and the STAGE row the grant names exists.
const assertWorkflowStage = async ({ grant, meta, ddbClient, env }) => {
  if (
    typeof meta.workflowId !== 'string' ||
    !meta.workflowId ||
    !Number.isSafeInteger(meta.workflowVersion) ||
    meta.workflowVersion < 1
  )
    throw gatewayScopeDenied();
  // run-stage builds its plan without settings.executionId, hence the workflow-pin namespace.
  const instanceId = stageInstanceId(
    `${meta.workflowId}@${meta.workflowVersion}`,
    grant.stageId,
    grant.unitSlug,
    grant.sectionIndex,
  );
  const { Item: stage } = await ddbClient.send(
    new GetCommand({
      TableName: env.V2_PROCESS_TABLE,
      Key: stageKey(grant.executionId, instanceId),
      ConsistentRead: true,
    }),
  );
  if (
    !stage ||
    stage.executionId !== grant.executionId ||
    stage.stageId !== grant.stageId ||
    stage.stageInstanceId !== instanceId
  )
    throw gatewayScopeDenied();
};

// An execution grant stands for a native intent, which has no workflow and no
// stages: its coding CLI runs in turns under the grant of the execution, and a
// turn gets the space's MCP servers as a stage does. A turn runs only once
// prepare has installed the methodology, which the row records as
// `nativeInstall`. Until then nothing of the intent gets a secret. The grant
// names no command, so it is the execution that is served and not the turn:
// any command of a prepared native execution may ask under its grant. A
// platform execution is refused under this grant: it gets MCP secrets for its
// stages, under their stage grants, and nowhere else.
const assertPreparedNativeExecution = ({ meta }) => {
  if (!isNativeExecution(meta) || !isMcpRecord(meta.nativeInstall)) throw gatewayScopeDenied();
};

// Which check of the execution applies to a grant. A grant of any other mode
// (the resolution of a conflict, a discussion) gets no secret, and neither
// does a stage grant that names no stage.
const executionCheckFor = (grant) => {
  if (grant.mode === 'stage') return grant.stageId ? assertWorkflowStage : null;
  if (grant.mode === 'execution') return assertPreparedNativeExecution;
  return null;
};

// The authority of a runtime request is its Gateway grant. The grant names the
// execution, the check of its mode says whether that execution is served, and
// the references that may be read are those of the configuration the execution
// row captured: a request brings no secret of its own, and a configuration it
// sends only has to equal the captured one. The row's status is not looked at:
// a grant stops acting when it expires or is retired (verifyGrant).
const runtimeAuthority = async (request, { ddbClient, env, verifyGrant }) => {
  if (Object.hasOwn(request, 'unsavedSecrets')) throw mcpSecretError('MCP_SECRET_REQUEST_INVALID');
  const grant = await verifyGrant(request.gatewayGrant);
  const assertExecution = executionCheckFor(grant);
  if (
    !assertExecution ||
    !isMcpProjectId(grant.projectId) ||
    (Object.hasOwn(request, 'projectId') && request.projectId !== grant.projectId)
  )
    throw gatewayScopeDenied();
  const { Item: meta } = await ddbClient.send(
    new GetCommand({
      TableName: env.V2_PROCESS_TABLE,
      Key: executionMetaKey(grant.executionId),
      ConsistentRead: true,
    }),
  );
  assertGatewayExecution(grant, meta);
  if (meta.executionId !== undefined && meta.executionId !== grant.executionId)
    throw gatewayScopeDenied();
  await assertExecution({ grant, meta, ddbClient, env });
  const authority = mcpSecretConfigAuthority(
    meta.mcpServersByTier ??
      (meta.customMcpServers ? { global: {}, project: meta.customMcpServers } : null),
  );
  if (
    Object.hasOwn(request, 'mcpServersByTier') &&
    mcpSecretConfigAuthority(request.mcpServersByTier).configDigest !== authority.configDigest
  )
    throw mcpSecretError('MCP_SECRET_SCOPE_MISMATCH');
  return { ...authority, projectId: grant.projectId, overrides: {}, verification: false };
};

const verificationAuthority = async (request, { ssmClient, env, now }) => {
  const claims = verifyMcpSecretVerificationGrant(
    request.verificationGrant,
    await loadAgentCredentialGrantSecret(ssmClient, { env, now }),
    { now },
  );
  if (
    !Object.hasOwn(request, 'mcpServersByTier') ||
    (Object.hasOwn(request, 'projectId') && request.projectId !== claims.projectId)
  )
    throw mcpSecretError('MCP_SECRET_SCOPE_MISMATCH');
  const authority = mcpSecretConfigAuthority(request.mcpServersByTier);
  if (
    authority.configDigest !== claims.configDigest ||
    ['global', 'project'].some(
      (tier) =>
        JSON.stringify(authority.allowedRefs[tier]) !== JSON.stringify(claims.allowedRefs[tier]),
    ) ||
    (claims.projectId === null && Object.keys(authority.config.project).length)
  )
    throw mcpSecretError('MCP_SECRET_SCOPE_MISMATCH');
  const unsaved = request.unsavedSecrets ?? {};
  if (
    !isMcpRecord(unsaved) ||
    Object.keys(unsaved).some(
      (ref) =>
        !claims.allowedRefs[claims.overrideTier].includes(ref) ||
        typeof unsaved[ref] !== 'string' ||
        Buffer.byteLength(unsaved[ref]) > 8192,
    ) ||
    Buffer.byteLength(JSON.stringify(unsaved)) > 128 * 1024
  )
    throw mcpSecretError('MCP_SECRET_SCOPE_MISMATCH');
  return {
    ...authority,
    projectId: claims.projectId,
    overrides: { [claims.overrideTier]: unsaved },
    verification: true,
  };
};

export const authorizeMcpSecretRequest = async (
  request,
  {
    ddbClient,
    ssmClient,
    env = process.env,
    now = Date.now,
    verifyGrant = verifyBrokerGatewayGrant,
  } = {},
) => {
  if (
    !isMcpRecord(request) ||
    request.action !== 'resolve-mcp-secrets' ||
    Object.keys(request).some((key) => !REQUEST_KEYS.includes(key))
  )
    throw mcpSecretError('MCP_SECRET_REQUEST_INVALID');
  if (Object.hasOwn(request, 'gatewayGrant') === Object.hasOwn(request, 'verificationGrant'))
    throw mcpSecretError('MCP_SECRET_AUTHORITY_REQUIRED');
  if (!engineDataEnabled(env)) throw mcpSecretError('MCP_SECRETS_DISABLED');
  // runtime_mcp_credentials = gateway_only: no MCP secret is ever resolved for
  // the runtime, under either authority: not for a stage or a native turn, and
  // not for a verification. A config naming servers (or typed secrets) is
  // refused before any read; the pinned config is checked again once the
  // authority resolved it. An empty config resolves nothing.
  const gatewayOnly = gatewayOnlyMcp(env);
  if (
    gatewayOnly &&
    (hasDirectMcpServers(request.mcpServersByTier) ||
      (isMcpRecord(request.unsavedSecrets) && Object.keys(request.unsavedSecrets).length > 0))
  )
    throw mcpSecretError('MCP_SECRETS_GATEWAY_ONLY');
  const authority = Object.hasOwn(request, 'gatewayGrant')
    ? await runtimeAuthority(request, { ddbClient, env, verifyGrant })
    : await verificationAuthority(request, { ssmClient, env, now });
  if (gatewayOnly && hasDirectMcpServers(authority.config))
    throw mcpSecretError('MCP_SECRETS_GATEWAY_ONLY');
  const { policy, survivingGlobal, survivingProject, projectId, overrides, verification } =
    authority;
  const base = env.AGENT_SETTINGS_SSM_PREFIX;
  if (
    typeof base !== 'string' ||
    !/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(base) ||
    base.split('/').some((part) => part === '.' || part === '..')
  )
    throw mcpSecretError('MCP_SECRET_NOT_CONFIGURED');

  // For the runtime (a stage, a native turn) a failure must precede all reads;
  // verification keeps unrelated servers usable.
  if (!verification && policy.reservedRefs.size) throw mcpSecretError('MCP_SECRET_RESERVED');
  if (!verification && policy.collidingRefs.size) throw mcpSecretError('MCP_SECRET_COLLISION');
  const secretEnv = {};
  const results = {};
  for (const [tier, servers] of [
    ['global', survivingGlobal],
    ['project', survivingProject],
  ]) {
    const values = new Map();
    for (const name of Object.keys(servers)) {
      const refs = policy.refsByServer[name];
      let code = refs.some((ref) => policy.reservedRefs.has(ref))
        ? 'MCP_SECRET_RESERVED'
        : refs.some((ref) => policy.collidingRefs.has(ref))
          ? 'MCP_SECRET_COLLISION'
          : null;
      if (!code) {
        for (const ref of refs) {
          if (!values.has(ref)) {
            if (Object.hasOwn(overrides[tier] ?? {}, ref)) {
              values.set(ref, { value: overrides[tier][ref] });
            } else {
              try {
                const res = await ssmClient.send(
                  new GetParameterCommand({
                    Name: `${mcpSecretsBase({ base, projectId: tier === 'project' ? projectId : null })}/${ref}`,
                    WithDecryption: true,
                  }),
                );
                values.set(
                  ref,
                  typeof res.Parameter?.Value === 'string'
                    ? { value: res.Parameter.Value }
                    : { code: 'MCP_SECRET_MISSING' },
                );
              } catch (error) {
                values.set(ref, {
                  code:
                    error?.name === 'ParameterNotFound'
                      ? 'MCP_SECRET_MISSING'
                      : 'MCP_SECRET_READ_FAILED',
                });
              }
            }
          }
          if (values.get(ref).code) {
            code = values.get(ref).code;
            break;
          }
        }
      }
      if (code) {
        if (!verification) throw mcpSecretError(code);
        results[name] = failure(code);
      } else {
        results[name] = { ok: true };
        for (const ref of refs) secretEnv[ref] = values.get(ref).value;
      }
    }
  }
  return verification ? { ok: true, secretEnv, results } : { ok: true, secretEnv };
};
