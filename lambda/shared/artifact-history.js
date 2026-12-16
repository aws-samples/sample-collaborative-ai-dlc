import gremlin from 'gremlin';
import {
  artifactAliases,
  artifactLogicalKeyFromRow,
  legacyVersionId,
  readArtifactContents,
  readIntentArtifactEntries,
  resolveArtifactGroup,
  selectCanonicalArtifact,
} from './artifact-versioning.js';
import { flattenVertexMap } from './graph-rows.js';

const versionSummary = (row, { versionId = row.id, legacy = false } = {}) => ({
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

export const fetchArtifactHistory = async (
  g,
  intentId,
  artifactId,
  { versionId, logicalKey } = {},
) => {
  const rows = await readIntentArtifactEntries(g, intentId, { withContent: false });
  // Public history routes accept logical keys and reject ambiguous authored ids.
  // Older discussion references can still use a version to identify their lane.
  if (!logicalKey && !versionId) {
    const group = resolveArtifactGroup(rows, intentId, artifactId);
    if (!group.length) return null;
    logicalKey = artifactLogicalKeyFromRow(group[0], intentId);
  }
  const groups = new Map();
  for (const row of rows) {
    const key = artifactLogicalKeyFromRow(row, intentId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let candidates = [...groups.entries()]
    .filter(
      ([key, group]) =>
        (!logicalKey || key === logicalKey) &&
        (key === artifactId ||
          group.some((row) => row.id === artifactId || artifactAliases(row).includes(artifactId))),
    )
    .map(([key, group]) => ({ logicalKey: key, group, head: selectCanonicalArtifact(group) }));
  // Older discussion references name only the public id and immutable version.
  // When parallel units reuse that id, the selected version identifies its lane.
  if (!logicalKey && versionId && candidates.length > 1) {
    if (versionId.startsWith('legacy:')) {
      const siblings = candidates.flatMap(({ group, head }) =>
        group.filter((row) => row.vertexId !== head.vertexId),
      );
      const contents = await readArtifactContents(
        g,
        siblings.map((row) => row.vertexId),
      );
      for (const row of siblings) row.content = contents.get(row.vertexId) ?? '';
      candidates = candidates.filter(({ group, head }) =>
        group.some((row) => row.vertexId !== head.vertexId && legacyVersionId(row) === versionId),
      );
    } else {
      const heads = await g
        .V(...candidates.map(({ head }) => head.vertexId))
        .where(gremlin.process.statics.out('HAS_VERSION').has('id', versionId))
        .id()
        .toList();
      candidates = candidates.filter(({ head }) => heads.includes(head.vertexId));
    }
  }
  const selected = selectCanonicalArtifact(candidates.map(({ head }) => head).filter(Boolean));
  const entry = candidates.find(({ head }) => head?.vertexId === selected?.vertexId);
  if (!entry?.head) return null;

  // Legacy version ids include the body hash, so resolving one still needs the
  // legacy siblings of this logical artifact, never the rest of the intent.
  const legacyRows =
    !versionId || versionId.startsWith('legacy:')
      ? entry.group.filter((row) => row.vertexId !== entry.head.vertexId)
      : [];
  // Read the head's metadata and body together so its fingerprint cannot mix
  // properties from before and after a concurrent edit.
  const headResult = await g.V(entry.head.vertexId).valueMap(true).next();
  if (headResult.done) return null;
  const head = { vertexId: entry.head.vertexId, ...flattenVertexMap(headResult.value) };
  const contents = await readArtifactContents(
    g,
    legacyRows.map((row) => row.vertexId),
  );
  for (const row of legacyRows) {
    const content = contents.get(row.vertexId);
    if (content !== null) row.content = content;
  }
  let versionsQuery = g.V(entry.head.vertexId).out('HAS_VERSION');
  if (versionId) versionsQuery = versionsQuery.has('id', versionId);
  const versionRows = (await versionsQuery.valueMap(true).toList()).map((row) => {
    const flat = {};
    for (const [key, value] of row.entries()) {
      if (typeof key === 'string') flat[key] = Array.isArray(value) ? value[0] : value;
    }
    return flat;
  });
  const versions = [
    ...versionRows.map((row) => ({
      summary: versionSummary(row),
      row,
    })),
    ...legacyRows.map((row) => {
      const legacyId = legacyVersionId(row);
      return {
        summary: versionSummary(row, { versionId: legacyId, legacy: true }),
        row: { ...row, id: legacyId, artifact_id: head.id },
      };
    }),
  ]
    .filter((version) => !versionId || version.summary.versionId === versionId)
    .toSorted((a, b) => {
      const byGeneration = b.summary.generation - a.summary.generation;
      return (
        byGeneration || String(b.summary.archivedAt).localeCompare(String(a.summary.archivedAt))
      );
    });
  return { head, versions, logicalKey: entry.logicalKey };
};
