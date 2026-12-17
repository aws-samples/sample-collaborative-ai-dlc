import { createHash } from 'node:crypto';

export const ARTIFACT_VERSION_LABEL = 'ArtifactVersion';
export const HAS_VERSION_EDGE = 'HAS_VERSION';
export const HAS_CHECKPOINT_VERSION_EDGE = 'HAS_CHECKPOINT_VERSION';
export class CheckpointArtifactUnavailableError extends Error {
  constructor({ versionId, reason }) {
    super(`workflow-checkpoint: artifact version ${versionId} is unavailable (${reason})`);
    this.name = 'CheckpointArtifactUnavailableError';
    this.code = 'export_checkpoint_unavailable';
    this.versionId = versionId;
    this.reason = reason;
  }
}
const dimension = (value) => (value === undefined || value === null ? '' : String(value));

export const artifactLogicalKey = ({
  intentId,
  sectionIndex = null,
  unitSlug = null,
  stageInstanceId = null,
  artifactType = null,
  persona = null,
}) =>
  JSON.stringify([
    dimension(intentId),
    dimension(sectionIndex),
    dimension(unitSlug),
    dimension(stageInstanceId),
    dimension(artifactType),
    ...(artifactType === 'contribution' && persona ? [dimension(persona)] : []),
  ]);
export const artifactLogicalKeyFromRow = (row, intentId = row?.intent_id) =>
  row?.artifact_logical_key ||
  artifactLogicalKey({
    intentId,
    sectionIndex: row?.section_index,
    unitSlug: row?.unit_slug,
    stageInstanceId: row?.created_by_stage_instance_id,
    artifactType: row?.artifact_type,
    persona: row?.artifact_type === 'contribution' ? row?.collaborator : null,
  });
export const artifactAliases = (row) => {
  if (Array.isArray(row?.artifact_aliases)) return row.artifact_aliases.map(String);
  if (typeof row?.artifact_aliases !== 'string' || !row.artifact_aliases) return [];
  try {
    const parsed = JSON.parse(row.artifact_aliases);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};
export const resolveArtifactGroup = (rows, intentId, reference) => {
  const exact = rows.filter((row) => artifactLogicalKeyFromRow(row, intentId) === reference);
  if (exact.length) return exact;
  const keys = new Set(
    rows
      .filter((row) => row.id === reference || artifactAliases(row).includes(reference))
      .map((row) => artifactLogicalKeyFromRow(row, intentId)),
  );
  if (keys.size > 1) {
    const error = new Error(
      `Artifact "${reference}" is ambiguous across stage or unit outputs; use its contentKey`,
    );
    error.code = 'ambiguous_artifact';
    throw error;
  }
  return rows.filter((row) => keys.has(artifactLogicalKeyFromRow(row, intentId)));
};
const rowTimestamp = (row) =>
  String(row?.updated_at || row?.edited_at || row?.created_at || row?.archived_at || '');
const compareNewest = (a, b) => {
  const byTime = rowTimestamp(b).localeCompare(rowTimestamp(a));
  if (byTime) return byTime;
  const byId = String(b?.id ?? '').localeCompare(String(a?.id ?? ''));
  if (byId) return byId;
  return String(b?.vertexId ?? '').localeCompare(String(a?.vertexId ?? ''));
};
export const selectCanonicalArtifact = (rows = []) => {
  const sorted = rows.toSorted(compareNewest);
  return sorted.find((row) => !row?.superseded_at) ?? sorted[0] ?? null;
};
export const selectCurrentArtifactHeads = (rows = [], intentId = undefined) => {
  const groups = new Map();
  for (const row of rows) {
    const key = artifactLogicalKeyFromRow(row, intentId ?? row?.intent_id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()]
    .map(selectCanonicalArtifact)
    .filter((row) => row && !row.superseded_at);
};
export const sameLogicalArtifact = (row, identity) => {
  if (!row) return false;
  const expected = artifactLogicalKey(identity);
  if (row.artifact_logical_key) return row.artifact_logical_key === expected;
  if (
    dimension(row.created_by_stage_instance_id) !== dimension(identity.stageInstanceId) ||
    dimension(row.artifact_type) !== dimension(identity.artifactType)
  )
    return false;
  if (
    row.section_index !== undefined &&
    row.section_index !== null &&
    dimension(row.section_index) !== dimension(identity.sectionIndex)
  )
    return false;
  if (
    row.unit_slug !== undefined &&
    row.unit_slug !== null &&
    dimension(row.unit_slug) !== dimension(identity.unitSlug)
  )
    return false;
  if (
    identity.artifactType === 'contribution' &&
    identity.persona !== undefined &&
    identity.persona !== null &&
    dimension(row.collaborator) !== dimension(identity.persona)
  )
    return false;
  return true;
};

// One stage can intentionally publish same-type siblings. A rerun of a
// superseded head instead reuses its logical identity and records the new alias.
export function planArtifactHead({ rows, identity, id }) {
  const baseLogicalKey = artifactLogicalKey(identity);
  let logicalKey = baseLogicalKey;
  const logicalRows = rows.filter((row) => sameLogicalArtifact(row, identity));
  const requestedRows = rows.filter(
    (row) =>
      String(row.created_by_stage_instance_id ?? '') === String(identity.stageInstanceId ?? '') &&
      String(row.artifact_type ?? '') === identity.artifactType &&
      (row.section_index === undefined ||
        row.section_index === null ||
        String(row.section_index) === String(identity.sectionIndex ?? '')) &&
      (row.unit_slug === undefined ||
        row.unit_slug === null ||
        String(row.unit_slug) === String(identity.unitSlug ?? '')) &&
      (row.id === id || artifactAliases(row).includes(id)),
  );
  const requestedKeys = new Set(
    requestedRows.map((row) => artifactLogicalKeyFromRow(row, identity.intentId)),
  );
  let head = selectCanonicalArtifact(
    rows.filter((row) => requestedKeys.has(artifactLogicalKeyFromRow(row, identity.intentId))),
  );
  if (!head) {
    const baseHead = selectCanonicalArtifact(logicalRows);
    if (baseHead?.superseded_at) head = baseHead;
    else if (baseHead) {
      logicalKey = `${baseLogicalKey}#${id}`;
      head = selectCanonicalArtifact(rows.filter((row) => row.artifact_logical_key === logicalKey));
    }
  }
  return { head, logicalKey: head?.artifact_logical_key || logicalKey };
}

export const artifactCollaborationKey = (rows, intentId, head) => {
  const logicalKey = artifactLogicalKeyFromRow(head, intentId);
  try {
    const group = resolveArtifactGroup(rows, intentId, head.id);
    if (group.length && artifactLogicalKeyFromRow(group[0], intentId) === logicalKey)
      return head.id;
  } catch (error) {
    if (error?.code !== 'ambiguous_artifact') throw error;
  }
  return logicalKey;
};
export const legacyVersionId = (row) =>
  `legacy:${createHash('sha256')
    .update(
      JSON.stringify([
        row?.id ?? '',
        row?.created_at ?? '',
        row?.updated_at ?? '',
        row?.created_by_stage_instance_id ?? '',
        row?.content ?? '',
      ]),
    )
    .digest('hex')
    .slice(0, 20)}`;
const SNAPSHOT_FIELDS = [
  'id',
  'artifact_type',
  'title',
  'created_by_execution_id',
  'created_by_stage_instance_id',
  'section_index',
  'unit_slug',
  'repository',
  'stage_attempt',
  'generation',
  'artifact_aliases',
  'created_at',
  'updated_at',
  'stale_since',
  'stale_reason',
  'edited_by',
  'edited_by_name',
  'edited_at',
  'edit_origin',
  'verified_by',
  'verified_by_name',
  'verified_at',
  'summary_gist',
  'summary_claims',
  'enrichment_model',
  'content',
];
export const artifactSnapshot = (row) =>
  Object.fromEntries(
    SNAPSHOT_FIELDS.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]),
  );
export const artifactSnapshotHash = (row) =>
  createHash('sha256')
    .update(JSON.stringify(artifactSnapshot(row)))
    .digest('hex');

// Older provenance stamps use '' for an absent lane dimension.
const attribution = (value) => (value == null || value === '' ? null : value);

export const artifactHeadHashes = (rows, intentId) => {
  return selectCurrentArtifactHeads(rows, intentId)
    .map((canonical) => ({
      artifactId: canonical.id ?? null,
      artifactType: canonical.artifact_type ?? null,
      logicalKey: artifactLogicalKeyFromRow(canonical, intentId),
      snapshotHash: artifactSnapshotHash(canonical),
      stageInstanceId: attribution(canonical.created_by_stage_instance_id),
      sectionIndex: attribution(canonical.section_index),
      unitSlug: attribution(canonical.unit_slug),
    }))
    .toSorted((left, right) => left.logicalKey.localeCompare(right.logicalKey));
};
