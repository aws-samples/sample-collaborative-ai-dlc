// Trusted provenance and human edit/verification fields never come from a
// caller's open property bag.
const RESERVED_PROPS = new Set([
  'id',
  'artifact_type',
  'project_id',
  'intent_id',
  'created_by_execution_id',
  'created_by_stage_instance_id',
  'updated_by_stage_instance_id',
  'section_index',
  'unit_slug',
  'stage_attempt',
  'artifact_logical_key',
  'artifact_aliases',
  'generation',
  'collaboration_epoch',
  'edit_revision',
  'version_count',
  'created_at',
  'updated_at',
  'superseded_at',
  'superseded_by',
  'stale_since',
  'stale_reason',
  'edited_by',
  'edited_by_name',
  'edited_at',
  'edit_origin',
  'edit_ref',
  'verified_by',
  'verified_by_name',
  'verified_at',
  'verify_note',
]);

export const sanitizeProps = (properties = {}) =>
  Object.fromEntries(
    Object.entries(properties)
      .filter(([key, value]) => !RESERVED_PROPS.has(key) && value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]),
  );
