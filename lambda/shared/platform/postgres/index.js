import { createDatabase, verifyDatabase } from './database.js';
import { createPostgresExecutionRepository } from './execution.js';
import { createIdentityRepository, createPostgresMembershipRepository } from './membership.js';
import { createPostgresKnowledgeRepository, createPostgresCatalogRepository } from './knowledge.js';
import { createWorkflowOutbox } from './outbox.js';
import { createPostgresGrantRetirement } from './grant-retirement.js';
import { createPostgresLibrary } from './catalog.js';
import { createPostgresDiscussionRepository } from './discussions.js';
import { createApplicationEvents } from './application-events.js';
import { createPostgresRoleResolver } from './roles.js';
import { createPlatformAuthorization } from '../authorization.js';
import { createPostgresDiscussionFiles } from './discussion-files.js';
import { createPostgresAdminUsers } from './admin-users.js';
import { PlatformError, validatePlatformBinding } from '../contracts.js';

export async function createPostgresPlatform({
  provider,
  database,
  pool: providedPool,
  binding,
  clock,
  ids,
  blobs,
  businessRoles,
} = {}) {
  if (!['azure', 'local'].includes(provider) || !binding || binding.provider !== provider)
    throw new PlatformError(
      'PLATFORM_CONFIGURATION_REQUIRED',
      'PostgreSQL requires an explicit matching platform binding',
    );
  const pinned = validatePlatformBinding(binding);
  if (!providedPool && !database?.connectionString)
    throw new PlatformError(
      'PLATFORM_CONFIGURATION_REQUIRED',
      'A PostgreSQL connection is required',
    );
  const pool = providedPool ?? createDatabase({ ...database, provider });
  let roles;
  try {
    roles = businessRoles ? createPostgresRoleResolver(pool, businessRoles) : undefined;
    await verifyDatabase(pool);
  } catch (error) {
    if (!providedPool) await pool.end();
    throw error;
  }
  const fileStore = blobs
    ? createPostgresDiscussionFiles(pool, {
        blobs,
        ids,
        ...(clock ? { clock: () => Date.parse(clock()) } : {}),
      })
    : null;
  const library = blobs ? createPostgresLibrary(pool, { blobs, clock }) : undefined;
  const platform = {
    provider,
    binding: pinned,
    capabilities: Object.freeze([
      'execution.core-v1',
      'execution.steering-consumption-v1',
      'membership.core-v1',
      'identity.mapping-v1',
      'identity.signed-in-directory-v1',
      'membership.role-http-v1',
      'membership.stage-policy-v1',
      'membership.access-requests-v1',
      'membership.removal-v1',
      'membership.realtime-audience-v1',
      'identity.application-retirement-v1',
      'project.directory-v1',
      'project.atomic-creation-v1',
      'knowledge.artifacts-v1',
      'knowledge.artifact-human-edits-v1',
      'knowledge.artifact-projections-v1',
      'knowledge.artifact-unit-graph-v1',
      'knowledge.project-corpus-v1',
      'knowledge.discussion-graph-v1',
      'knowledge.question-steering-graph-v1',
      'knowledge.delivery-graph-v1',
      'knowledge.code-file-traceability-v1',
      'knowledge.recorded-influence-v1',
      'knowledge.engine-reads-v1',
      'knowledge.engine-file-writes-v1',
      'knowledge.engine-steering-influence-v1',
      'knowledge.engine-loopback-archive-v1',
      'intent.stored-detail-v1',
      'intent.transcript-read-v1',
      'intent.audit-read-v1',
      'intent.composer-history-v1',
      'knowledge.bounded-closure-v1',
      'project.repository-metadata-v1',
      'catalog.versions-v1',
      'workflow.outbox-v1',
      'grants.retirement-v1',
      'discussion.text-v1',
      'discussion.artifact-references-v1',
      'discussion.engine-context-v1',
      'realtime.outbox-v1',
      ...(businessRoles ? ['identity.business-roles-v1'] : []),
      ...(businessRoles && blobs ? ['membership.stage-responsibilities-v1'] : []),
      ...(blobs
        ? [
            'catalog.pinned-library-v1',
            'catalog.engine-read-v1',
            'catalog.http-read-v1',
            'catalog.block-authoring-v1',
            'catalog.workflow-authoring-v1',
            'catalog.release-registry-v1',
            'catalog.release-read-v1',
            'catalog.release-preview-v1',
            'catalog.release-rule-authoring-v1',
            'blob.immutable-v1',
            'discussion.files-v1',
          ]
        : []),
    ]),
    execution: createPostgresExecutionRepository(pool, { binding: pinned, clock, ids }),
    membership: createPostgresMembershipRepository(pool, { clock, ids }),
    identities: createIdentityRepository(pool, ids),
    adminUsers: createPostgresAdminUsers(pool, { clock, ids }),
    knowledge: createPostgresKnowledgeRepository(pool, {
      clock,
      ids,
      binding: pinned,
      library,
      roles,
    }),
    catalog: createPostgresCatalogRepository(pool),
    discussions: createPostgresDiscussionRepository(pool, {
      clock,
      ids,
      messageFiles: fileStore?.messageFiles,
    }),
    files: fileStore?.repository,
    applicationEvents: createApplicationEvents(pool),
    roles,
    library,
    releases: library?.releases,
    blobs,
    outbox: createWorkflowOutbox(pool),
    grants: createPostgresGrantRetirement(pool),
    close: () => (providedPool ? Promise.resolve() : pool.end()),
  };
  return Object.freeze({ ...platform, authorization: createPlatformAuthorization(platform) });
}
