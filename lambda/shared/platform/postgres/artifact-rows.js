import { PlatformError, requireIdentifier } from '../contracts.js';
import { artifactLogicalKeyFromRow } from '../../artifact-identity.js';

export const artifactRow = (scope, data, storageId = data.storageId ?? data.id) => ({
  vertexId: storageId,
  id: data.id,
  intent_id: scope.intentId,
  artifact_type: data.artifactType,
  artifact_logical_key: data.logicalKey,
  artifact_aliases: data.aliases === undefined ? undefined : JSON.stringify(data.aliases),
  title: data.title,
  content: data.content,
  created_by_execution_id: data.provenance?.executionId,
  created_by_stage_instance_id: data.provenance?.stageInstanceId,
  section_index: data.provenance?.sectionIndex,
  unit_slug: data.provenance?.unitSlug,
  collaborator: data.provenance?.persona,
  repository: data.provenance?.repository,
  stage_attempt: data.provenance?.stageAttempt,
  generation: data.generation ?? 1,
  collaboration_epoch: data.collaborationEpoch,
  edit_revision: data.editRevision,
  version_count: Math.max(0, data.revision - 1),
  created_at: data.createdAt,
  updated_at: data.updatedAt,
  archived_at: data.archivedAt,
  superseded_at: data.supersededAt,
  stale_since: data.staleSince,
  stale_reason: data.staleReason,
  edited_by: data.editedBy,
  edited_by_name: data.editedByName,
  edited_at: data.editedAt,
  edit_origin: data.editOrigin,
  verified_by: data.verifiedBy,
  verified_by_name: data.verifiedByName,
  verified_at: data.verifiedAt,
  restart_id: data.restartId,
  restart_reason: data.restartReason,
  archived_by: data.archivedBy,
  content_hash: data.contentHash,
  content_length: data.contentLength,
  relationships: data.relationships === undefined ? undefined : JSON.stringify(data.relationships),
});

export const engineArtifactRow = (scope, data) => {
  const { vertexId: _storageId, ...row } = artifactRow(scope, data);
  return {
    ...row,
    label: 'Artifact',
    artifact_logical_key: artifactLogicalKeyFromRow(row, scope.intentId),
  };
};

export async function readArtifactEntries(db, scope, withContent = false) {
  const keys = [
    requireIdentifier(scope.projectId, 'projectId'),
    requireIdentifier(scope.intentId, 'intentId'),
  ];
  const total = (
    await db.query(
      `SELECT COALESCE(sum(octet_length((data-'content')::text)),0) AS metadata,
     COALESCE(sum(octet_length(data->>'content')),0) AS bytes
     FROM artifact_heads WHERE project_id=$1 AND intent_id=$2`,
      keys,
    )
  ).rows[0];
  if (
    Number(total.metadata) > 32 * 1024 * 1024 ||
    (withContent && Number(total.bytes) > 32 * 1024 * 1024)
  )
    throw new PlatformError(
      'ARTIFACT_RESULT_LIMIT',
      'Artifact data exceeds the bounded read limit',
      413,
    );
  const { rows } = await db.query(
    `SELECT artifact_id,${withContent ? 'data' : "data-'content'"} AS data,
     octet_length(data->>'content') AS content_bytes
     FROM artifact_heads WHERE project_id=$1 AND intent_id=$2 ORDER BY artifact_id LIMIT 10001`,
    keys,
  );
  if (rows.length > 10000)
    throw new PlatformError(
      'ARTIFACT_RESULT_LIMIT',
      'Artifact identity resolution exceeds 10000 heads',
      413,
    );
  return rows.map((row) => ({ ...row, view: artifactRow(scope, row.data, row.artifact_id) }));
}
