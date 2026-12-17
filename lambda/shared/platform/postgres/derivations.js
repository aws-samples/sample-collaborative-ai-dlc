import {
  extractArtifactStructure,
  extractCitations,
  derivedItemId,
} from '../../artifact-extractors.js';
import { DERIVED_ITEM_LABELS } from '../../graph-rows.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { PlatformError } from '../contracts.js';

const MAX_NODES = 10000;
const MAX_BYTES = 16 * 1024 * 1024;
const scopeKeys = (scope) => [scope.projectId, scope.intentId];
const failed = (code, message, status = 409) => {
  throw new PlatformError(code, message, status);
};

// Edit impact cannot wait for the optional projection worker. Resolve citations
// from the current authored text so an unprojected edit still invalidates dependants.
export function canonicalCitationEdges(artifacts) {
  const byType = new Map();
  for (const artifact of artifacts) {
    if (!byType.has(artifact.artifact_type)) byType.set(artifact.artifact_type, []);
    byType.get(artifact.artifact_type).push(artifact.vertexId);
  }
  const edges = [];
  for (const artifact of artifacts)
    for (const type of extractCitations(artifact.content))
      for (const target of byType.get(type) ?? []) {
        if (target === artifact.vertexId) continue;
        if (edges.length === MAX_NODES)
          failed('DERIVATION_SIZE_LIMIT', 'Citation topology exceeds 10000 edges', 413);
        edges.push({ source_id: artifact.vertexId, target_id: target, relation: 'CITES' });
      }
  return edges;
}

/** Deterministic projection only. Canonical Markdown and its immutable revision stay authoritative. */
export function artifactProjection(scope, artifact, now) {
  let extracted;
  try {
    extracted = extractArtifactStructure({
      artifactId: artifact.id,
      artifactType: artifact.artifactType,
      content: artifact.content,
    });
  } catch (error) {
    throw new PlatformError('extraction_failed', 'Artifact structure could not be extracted', 400, {
      cause: error,
    });
  }
  if (extracted.error) failed('extraction_failed', extracted.error, 400);
  if (extracted.contentHash !== artifact.contentHash)
    failed('ARTIFACT_INTEGRITY_FAILED', 'Artifact text does not match its stored checksum', 502);
  const stamp = {
    project_id: scope.projectId,
    intent_id: scope.intentId,
    artifact_id: artifact.id,
    artifact_logical_key: artifact.logicalKey,
    artifact_type: artifact.artifactType,
    created_by_execution_id: artifact.provenance?.executionId ?? '',
    created_by_stage_instance_id: artifact.provenance?.stageInstanceId ?? '',
    source_content_hash: artifact.contentHash,
    source_revision: artifact.revision,
    created_at: now,
    updated_at: now,
    superseded_at: '',
  };
  const nodes = [
    ...extracted.sections.map((section) => ({
      ...stamp,
      id: `section:${artifact.id}:${section.slug}`,
      label: 'Section',
      slug: section.slug,
      heading: section.heading,
      level: section.level,
      order: section.order,
      start_line: section.startLine,
      end_line: section.endLine,
      content: section.content,
      content_hash: section.contentHash,
    })),
    ...extracted.items.map((item) => {
      const label = DERIVED_ITEM_LABELS.includes(item.label) ? item.label : 'ArtifactItem';
      return {
        ...item.props,
        ...stamp,
        id: derivedItemId({ label, intentId: scope.intentId, slug: item.slug }),
        label,
        slug: item.slug,
        title: item.title,
        order: item.order,
        content_hash: artifact.contentHash,
      };
    }),
  ];
  if (
    nodes.length > MAX_NODES ||
    extracted.citations.length > MAX_NODES ||
    Buffer.byteLength(canonicalJson({ nodes, citations: extracted.citations })) > MAX_BYTES
  )
    failed('DERIVATION_SIZE_LIMIT', 'Artifact derivations exceed 10000 nodes or 16 MiB', 413);
  if (nodes.some((node) => Buffer.byteLength(node.id) > 2048))
    failed('DERIVATION_ID_LIMIT', 'Derived identifiers exceed 2048 UTF-8 bytes', 413);
  if (extracted.citations.some((type) => Buffer.byteLength(type) > 512))
    failed('DERIVATION_ID_LIMIT', 'Citation types exceed 512 UTF-8 bytes', 413);
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length)
    failed(
      'DERIVED_IDENTITY_CONFLICT',
      'Structured items must have distinct normalized IDs within an artifact',
    );
  return { nodes, citations: extracted.citations };
}

export function createArtifactDerivations({ clock }) {
  return Object.freeze({
    async mirror(db, scope, artifact) {
      const keys = [...scopeKeys(scope), artifact.storageId, artifact.revision];
      const old = (
        await db.query(
          'SELECT source_hash,data FROM artifact_derivations WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND source_revision=$4',
          keys,
        )
      ).rows[0];
      if (old) {
        if (old.source_hash !== artifact.contentHash)
          failed(
            'DERIVATION_INTEGRITY_FAILED',
            'An immutable projection has a different source hash',
            502,
          );
        return old.data.result;
      }
      const now = clock();
      const projection = artifactProjection(scope, artifact, now);
      const prior = (
        await db.query(
          `SELECT node_id FROM artifact_derived_nodes WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3
         AND source_revision=(SELECT max(source_revision) FROM artifact_derivations
           WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND source_revision<$4)`,
          keys,
        )
      ).rows;
      const current = new Set(projection.nodes.map((node) => node.id));
      const result = {
        artifactId: artifact.logicalKey,
        sections: projection.nodes.filter((node) => node.label === 'Section').length,
        items: projection.nodes.filter((node) => node.label !== 'Section').length,
        citations: projection.citations.length,
        superseded: prior.filter((node) => !current.has(node.node_id)).length,
      };
      await db.query(
        'INSERT INTO artifact_derivations(project_id,intent_id,artifact_id,source_revision,source_hash,data) VALUES($1,$2,$3,$4,$5,$6)',
        [...keys, artifact.contentHash, { formatVersion: 1, createdAt: now, result }],
      );
      for (const node of projection.nodes)
        await db.query(
          'INSERT INTO artifact_derived_nodes(project_id,intent_id,artifact_id,source_revision,node_id,label,slug,position,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [...keys, node.id, node.label, node.slug, node.order, node],
        );
      for (const type of projection.citations)
        await db.query(
          'INSERT INTO artifact_derived_citations(project_id,intent_id,artifact_id,source_revision,cited_type) VALUES($1,$2,$3,$4,$5)',
          [...keys, type],
        );
      return result;
    },
    async nodes(
      db,
      scope,
      activeIds,
      { label = null, sections = false, artifactType = null, limit = 100 } = {},
    ) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_NODES)
        failed('INVALID_LIMIT', 'Derived reads require a limit between 1 and 10000', 400);
      if (label && !DERIVED_ITEM_LABELS.includes(label) && label !== 'ArtifactItem')
        failed('INVALID_ITEM_TYPE', 'Unknown derived item type', 400);
      const missing = await db.query(
        `SELECT 1 FROM artifact_heads a LEFT JOIN artifact_derivations d
          ON d.project_id=a.project_id AND d.intent_id=a.intent_id AND d.artifact_id=a.artifact_id
            AND d.source_revision=a.revision AND d.source_hash=a.data->>'contentHash'
         WHERE a.project_id=$1 AND a.intent_id=$2 AND a.artifact_id=ANY($3::text[])
           AND ($4::text IS NULL OR a.data->>'artifactType'=$4) AND d.artifact_id IS NULL LIMIT 1`,
        [...scopeKeys(scope), activeIds, artifactType],
      );
      if (missing.rowCount)
        failed(
          'DERIVATION_REQUIRED',
          'Current artifact content has not been projected; rebuild it before consuming derived data',
        );
      const { rows } = await db.query(
        `WITH current_nodes AS (
          SELECT n.data,n.node_id,n.artifact_id,n.position FROM artifact_derived_nodes n
          JOIN artifact_derivations d USING(project_id,intent_id,artifact_id,source_revision)
          JOIN artifact_heads a ON a.project_id=n.project_id AND a.intent_id=n.intent_id AND a.artifact_id=n.artifact_id
            AND a.revision=n.source_revision AND a.data->>'contentHash'=d.source_hash
          WHERE n.project_id=$1 AND n.intent_id=$2 AND n.artifact_id=ANY($3::text[])
            AND ($4::text IS NULL OR n.label=$4)
            AND (($5 AND n.label='Section') OR (NOT $5 AND n.label<>'Section'))
            AND ($6::text IS NULL OR a.data->>'artifactType'=$6)
        ), bounded AS (
          SELECT *,count(*) OVER() AS count,sum(octet_length(data::text)) OVER() AS bytes FROM current_nodes
        ) SELECT CASE WHEN count<=${MAX_NODES} AND bytes<=${MAX_BYTES} THEN data END AS data,
          node_id,artifact_id,count,bytes FROM bounded ORDER BY artifact_id,position,node_id LIMIT ${MAX_NODES + 1}`,
        [...scopeKeys(scope), activeIds, label, sections, artifactType],
      );
      if (rows.length && (Number(rows[0].count) > MAX_NODES || Number(rows[0].bytes) > MAX_BYTES))
        failed('DERIVATION_SIZE_LIMIT', 'Derived reads exceed 10000 nodes or 16 MiB', 413);
      if (!sections && new Set(rows.map((row) => row.node_id)).size !== rows.length)
        failed(
          'AMBIGUOUS_DERIVED_ITEM',
          'Current artifacts define the same typed item ID; use distinct IDs before consuming this projection',
        );
      return rows.slice(0, limit).map((row) => row.data);
    },
    async citationTypes(db, scope, artifact) {
      const keys = [...scopeKeys(scope), artifact.storageId, artifact.revision];
      const snapshot = (
        await db.query(
          'SELECT source_hash FROM artifact_derivations WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND source_revision=$4',
          keys,
        )
      ).rows[0];
      if (snapshot?.source_hash !== artifact.contentHash)
        failed(
          'DERIVATION_REQUIRED',
          'Current artifact content has not been projected; rebuild it before consuming citations',
        );
      return (
        await db.query(
          'SELECT cited_type FROM artifact_derived_citations WHERE project_id=$1 AND intent_id=$2 AND artifact_id=$3 AND source_revision=$4 ORDER BY cited_type',
          keys,
        )
      ).rows.map((row) => row.cited_type);
    },
    async citationEdges(db, scope, activeIds) {
      const { rows } = await db.query(
        `SELECT c.artifact_id AS source_id,t.artifact_id AS target_id
         FROM artifact_derived_citations c
         JOIN artifact_derivations d USING(project_id,intent_id,artifact_id,source_revision)
         JOIN artifact_heads s ON s.project_id=c.project_id AND s.intent_id=c.intent_id
           AND s.artifact_id=c.artifact_id AND s.revision=c.source_revision
           AND s.data->>'contentHash'=d.source_hash
         JOIN artifact_heads t ON t.project_id=c.project_id AND t.intent_id=c.intent_id
           AND t.data->>'artifactType'=c.cited_type
         WHERE c.project_id=$1 AND c.intent_id=$2 AND c.artifact_id=ANY($3::text[])
           AND t.artifact_id=ANY($3::text[]) AND c.artifact_id<>t.artifact_id
         ORDER BY c.artifact_id,t.artifact_id LIMIT ${MAX_NODES + 1}`,
        [...scopeKeys(scope), activeIds],
      );
      if (rows.length > MAX_NODES)
        failed('DERIVATION_SIZE_LIMIT', 'Citation topology exceeds 10000 edges', 413);
      return rows.map((row) => ({ ...row, relation: 'CITES' }));
    },
  });
}
