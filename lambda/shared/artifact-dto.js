import { artifactAliases, artifactLogicalKeyFromRow } from './artifact-identity.js';
import { createHash } from 'node:crypto';

const jsonValue = (value, fallback) => {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};
export const mapArtifactHead = (row, legacyVersionCount = 0, collaborationKey) => ({
  id: row.id,
  contentKey: artifactLogicalKeyFromRow(row),
  collaborationKey,
  artifactType: row.artifact_type ?? null,
  title: row.title ?? null,
  createdByExecutionId: row.created_by_execution_id ?? null,
  createdByStageInstanceId: row.created_by_stage_instance_id ?? null,
  sectionIndex:
    row.section_index === undefined || row.section_index === '' ? null : Number(row.section_index),
  unitSlug: row.unit_slug || null,
  repository: row.repository || null,
  stageAttempt: Number(row.stage_attempt) || 0,
  generation: Math.max(1, Number(row.generation) || 1),
  collaborationEpoch: row.collaboration_epoch ?? null,
  editRevision: row.edit_revision ?? null,
  versionCount: Math.max(0, Number(row.version_count) || 0) + legacyVersionCount,
  aliases: artifactAliases(row),
  createdAt: row.created_at ?? null,
  staleSince: row.stale_since ?? null,
  staleReason: row.stale_reason ?? null,
  editedBy: row.edited_by ?? null,
  editedByName: row.edited_by_name ?? null,
  editedAt: row.edited_at ?? null,
  editOrigin: row.edit_origin ?? null,
  verifiedBy: row.verified_by ?? null,
  verifiedByName: row.verified_by_name ?? null,
  verifiedAt: row.verified_at ?? null,
  summaryGist: row.summary_gist ?? null,
  summaryClaims: jsonValue(row.summary_claims, []),
  enrichmentModel: row.enrichment_model ?? null,
  content: row.content ?? null,
});
export const artifactVersionSummary = (row, { versionId = row.id, legacy = false } = {}) => ({
  versionId,
  artifactId: row.artifact_id ?? row.id,
  generation: Math.max(1, Number(row.generation) || 1),
  artifactType: row.artifact_type ?? null,
  title: row.title ?? null,
  stageInstanceId: row.created_by_stage_instance_id ?? null,
  stageAttempt: Number(row.stage_attempt) || 0,
  sectionIndex:
    row.section_index === undefined || row.section_index === '' ? null : Number(row.section_index),
  unitSlug: row.unit_slug || null,
  archivedAt: row.archived_at ?? row.updated_at ?? row.created_at ?? null,
  restartId: row.restart_id ?? null,
  restartReason: row.restart_reason ?? (legacy ? 'Legacy artifact record' : null),
  actor: row.archived_by ?? null,
  createdAt: row.created_at ?? null,
  editedAt: row.edited_at ?? null,
  editedByName: row.edited_by_name ?? null,
  contentLength: Number(row.content_length) || Buffer.byteLength(String(row.content ?? ''), 'utf8'),
  contentType: row.content_type ?? 'text/markdown',
  contentHash: row.content_hash ?? null,
  legacy,
});

export const artifactHistoryDto = (history) => {
  const current = mapArtifactHead(history.head);
  return {
    artifactId: history.head.id,
    current: history.head.superseded_at
      ? null
      : {
          versionId: 'current',
          artifactId: history.head.id,
          generation: current.generation,
          artifactType: current.artifactType,
          title: current.title,
          stageInstanceId: current.createdByStageInstanceId,
          stageAttempt: current.stageAttempt,
          sectionIndex: current.sectionIndex,
          unitSlug: current.unitSlug,
          archivedAt: null,
          restartId: null,
          restartReason: null,
          actor: null,
          createdAt: current.createdAt,
          editedAt: current.editedAt,
          editedByName: current.editedByName,
          contentLength: Buffer.byteLength(String(current.content ?? ''), 'utf8'),
          contentType: 'text/markdown',
          contentHash: createHash('sha256')
            .update(String(current.content ?? ''))
            .digest('hex'),
          legacy: false,
          current: true,
        },
    versions: history.versions.map(({ summary }) => ({ ...summary, current: false })),
  };
};
export const artifactVersionDto = ({ row, summary }) => ({
  ...summary,
  current: false,
  content: row.content ?? null,
  relationships: jsonValue(row.relationships, []),
  editedBy: row.edited_by ?? null,
  editOrigin: row.edit_origin ?? null,
  verifiedBy: row.verified_by ?? null,
  verifiedByName: row.verified_by_name ?? null,
  verifiedAt: row.verified_at ?? null,
});
