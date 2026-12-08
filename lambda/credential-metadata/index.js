// Metadata-only agent credential broker.
//
// This Lambda shares the dedicated credential-broker execution role, which is
// the only IAM principal allowed to read agent credential SecureStrings. Unlike
// the AgentCore redemption broker, this function has no value-returning action:
// trusted API Lambdas can ask only for set-state or effective source bindings.

import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createAgentConnectionRepository } from '../shared/agent-connection-repository.js';
import { resolvePolicyBindings } from '../shared/agent-binding-selection.js';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  AGENT_CREDENTIAL_METADATA_ACTIONS,
  readCredentialScopeStatus,
  resolveEffectiveCredentials,
  listCredentialScopes,
} from '../shared/agent-credentials.js';

const ssm = new SSMClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const logger = new Logger({ persistentKeys: { component: 'credential-metadata' } });

export const inspectAgentCredentialMetadata = async (
  event = {},
  { ssmClient = ssm, ddbClient = ddb, env = process.env } = {},
) => {
  const base = env.AGENT_SETTINGS_SSM_PREFIX || '';
  switch (event.action) {
    case AGENT_CREDENTIAL_METADATA_ACTIONS.LIST_SCOPES:
      return { scopes: await listCredentialScopes(ssmClient, { base }) };
    case AGENT_CREDENTIAL_METADATA_ACTIONS.READ_SCOPE_STATUS:
      return {
        status: await readCredentialScopeStatus(ssmClient, {
          base,
          source: event.source,
          projectId: event.projectId ?? null,
          userId: event.userId ?? null,
        }),
      };
    case AGENT_CREDENTIAL_METADATA_ACTIONS.RESOLVE_EFFECTIVE_BINDINGS: {
      // Revisions of the stored keys behind the legacy bindings, so a caller can
      // tell one value of a key from the next without reading it. A binding that
      // names a connection carries its own revisions and has none here.
      let keyRevisions = {};
      const bindings = await resolvePolicyBindings({
        repository: createAgentConnectionRepository({
          ddb: ddbClient,
          tableName: env.V2_PROCESS_TABLE,
          base,
        }),
        projectId: event.projectId,
        userId: event.userId,
        reserve: event.reserve === true,
        providers: event.providers,
        resolveLegacy: async (providers) => {
          const legacy = await resolveEffectiveCredentials(ssmClient, {
            base,
            providers,
            projectId: event.projectId,
            userId: event.userId,
          });
          keyRevisions = legacy.revisions;
          return legacy.bindings;
        },
      });
      return {
        bindings,
        revisions: Object.fromEntries(
          Object.entries(keyRevisions).filter(
            ([provider]) => bindings[provider] && bindings[provider].version !== 2,
          ),
        ),
      };
    }
    default:
      throw Object.assign(new Error('Unsupported agent credential metadata action'), {
        code: 'INVALID_REQUEST',
      });
  }
};

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  try {
    return { ok: true, ...(await inspectAgentCredentialMetadata(event)) };
  } catch (error) {
    const code = [
      'INVALID_REQUEST',
      'AGENT_AUTH_INVALID',
      'AGENT_AUTH_CHANGE_IN_PROGRESS',
      'AGENT_AUTH_POLICY_CHANGED',
      'AGENT_AUTH_MODE_UNAVAILABLE',
      'AGENT_AUTH_MODE_MISMATCH',
      'AGENT_AUTH_CONNECTION_UNAVAILABLE',
    ].includes(error?.code)
      ? error.code
      : 'CREDENTIAL_METADATA_FAILED';
    logger.error('request denied', {
      code,
      action: event?.action || null,
      source: event?.source || null,
      projectId: event?.projectId || null,
    });
    return { ok: false, code };
  }
};
