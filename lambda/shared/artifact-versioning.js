import { createHash } from 'node:crypto';
import gremlin from 'gremlin';
import { flattenVertexMap } from './graph-rows.js';
import { VERSIONED_RELATIONSHIP_EDGES } from './artifact-relations.js';
export { VERSIONED_RELATIONSHIP_EDGES } from './artifact-relations.js';
import {
  ARTIFACT_VERSION_LABEL,
  HAS_VERSION_EDGE,
  HAS_CHECKPOINT_VERSION_EDGE,
  CheckpointArtifactUnavailableError,
  artifactLogicalKey,
  artifactLogicalKeyFromRow,
  artifactAliases,
  resolveArtifactGroup,
  selectCanonicalArtifact,
  selectCurrentArtifactHeads,
  sameLogicalArtifact,
  legacyVersionId,
  artifactSnapshot,
  artifactSnapshotHash,
  artifactHeadHashes,
} from './artifact-identity.js';
export {
  ARTIFACT_VERSION_LABEL,
  HAS_VERSION_EDGE,
  HAS_CHECKPOINT_VERSION_EDGE,
  CheckpointArtifactUnavailableError,
  artifactLogicalKey,
  artifactLogicalKeyFromRow,
  artifactAliases,
  resolveArtifactGroup,
  selectCanonicalArtifact,
  selectCurrentArtifactHeads,
  sameLogicalArtifact,
  legacyVersionId,
  artifactSnapshot,
  artifactSnapshotHash,
} from './artifact-identity.js';

const __ = gremlin.process.statics;
const { cardinality, t: T, P } = gremlin.process;

export const readArtifactHead = async (g, intentId, reference, { withContent = true } = {}) => {
  const entries = await readIntentArtifactEntries(g, intentId, { withContent: false });
  const head = selectCanonicalArtifact(resolveArtifactGroup(entries, intentId, reference));
  if (!head || !withContent) return head;
  const [props] = await g
    .V(head.vertexId)
    .hasLabel('Artifact')
    .has('intent_id', intentId)
    .valueMap(true)
    .toList();
  return props ? { vertexId: head.vertexId, ...flattenVertexMap(props) } : null;
};

// `withContent: false` skips the bodies, for callers that only need metadata.
export const readIntentArtifactEntries = async (g, intentId, { withContent = true } = {}) => {
  const rows = await g
    .V()
    .has('Intent', 'id', intentId)
    .out('CONTAINS')
    .hasLabel('Artifact')
    // A CONTAINS edge alone is not ownership: only the intent's own rows count.
    .has('intent_id', intentId)
    .project('vertexId', 'props')
    .by(T.id)
    .by(
      withContent
        ? __.valueMap(true)
        : __.properties().not(__.hasKey('content')).group().by(__.key()).by(__.value()),
    )
    .toList();
  return rows.map((row) => ({
    vertexId: row.get('vertexId'),
    ...flattenVertexMap(row.get('props')),
  }));
};

// Every property artifactLogicalKeyFromRow, compareNewest and the supersession
// filter read, so heads can be selected without loading artifact bodies.
const ARTIFACT_HEAD_FIELDS = Object.freeze([
  'id',
  'intent_id',
  'artifact_logical_key',
  'section_index',
  'unit_slug',
  'created_by_stage_instance_id',
  'artifact_type',
  'collaborator',
  'created_at',
  'updated_at',
  'edited_at',
  'archived_at',
  'superseded_at',
]);

// Full rows, as getIntentGraph returns them, of the current heads named `artifactId`.
export const readCurrentArtifactHeads = async (g, intentId, artifactId) => {
  const entries = await g
    .V()
    .has('Intent', 'id', intentId)
    .out('CONTAINS')
    .hasLabel('Artifact')
    .has('intent_id', intentId)
    .project('vertexId', 'props')
    .by(T.id)
    .by(__.valueMap(...ARTIFACT_HEAD_FIELDS))
    .toList();
  const vertexIds = new Map();
  const rows = entries.map((entry) => {
    const row = flattenVertexMap(entry.get('props'));
    vertexIds.set(row, entry.get('vertexId'));
    return row;
  });
  const heads = selectCurrentArtifactHeads(rows, intentId).filter((row) => row.id === artifactId);
  const full = [];
  for (const head of heads) {
    const [props] = await g.V(vertexIds.get(head)).valueMap(true).toList();
    const row = props && flattenVertexMap(props);
    // Superseded between the two reads (a concurrent rewind or archive).
    if (row && !row.superseded_at) full.push(row);
  }
  return full;
};

// Bodies of the given Artifact vertices, keyed by vertex id (null when unset).
export const readArtifactContents = async (g, vertexIds) => {
  if (vertexIds.length === 0) return new Map();
  const rows = await g
    .V(...vertexIds)
    .project('vertexId', 'content')
    .by(T.id)
    .by(__.values('content').fold())
    .toList();
  return new Map(rows.map((row) => [row.get('vertexId'), row.get('content')[0] ?? null]));
};

const relationshipSnapshot = async (g, vertexId) => {
  const outgoing = await g
    .V(vertexId)
    .outE(...VERSIONED_RELATIONSHIP_EDGES)
    .project('edge', 'artifactId')
    .by(T.label)
    .by(__.inV().coalesce(__.values('id'), __.constant('')))
    .toList();
  const incoming = await g
    .V(vertexId)
    .inE(...VERSIONED_RELATIONSHIP_EDGES)
    .project('edge', 'artifactId')
    .by(T.label)
    .by(__.outV().coalesce(__.values('id'), __.constant('')))
    .toList();
  return [
    ...outgoing.map((row) => ({
      direction: 'out',
      edge: row.get('edge'),
      artifactId: row.get('artifactId'),
    })),
    ...incoming.map((row) => ({
      direction: 'in',
      edge: row.get('edge'),
      artifactId: row.get('artifactId'),
    })),
  ];
};

const setProperties = async (traversal, properties) => {
  let q = traversal;
  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined || value === null) continue;
    const stored =
      typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : JSON.stringify(value);
    q = q.property(cardinality.single, key, stored);
  }
  await q.next();
};

const ensureCheckpointVersion = async ({ g, intentId, canonical, logicalKey, checkpointedAt }) => {
  const snapshotHash = artifactSnapshotHash(canonical);
  const versionId = `${canonical.id}:sha256:${snapshotHash}`;
  let versionVertexId = (
    await g
      .V()
      .has(ARTIFACT_VERSION_LABEL, 'id', versionId)
      .has('intent_id', intentId)
      .limit(1)
      .id()
      .toList()
  )[0];
  if (versionVertexId === undefined) {
    const content = String(canonical.content ?? '');
    await setProperties(g.addV(ARTIFACT_VERSION_LABEL), {
      ...artifactSnapshot(canonical),
      id: versionId,
      artifact_id: canonical.id,
      intent_id: intentId,
      artifact_logical_key: logicalKey,
      checkpointed_at: checkpointedAt,
      content_length: Buffer.byteLength(content, 'utf8'),
      content_type: 'text/markdown',
      content_hash: createHash('sha256').update(content).digest('hex'),
      snapshot_hash: snapshotHash,
    });
    versionVertexId = (
      await g
        .V()
        .has(ARTIFACT_VERSION_LABEL, 'id', versionId)
        .has('intent_id', intentId)
        .limit(1)
        .id()
        .next()
    ).value;
  }
  const linked = await g
    .V()
    .has('Intent', 'id', intentId)
    .outE(HAS_CHECKPOINT_VERSION_EDGE)
    .where(__.inV().hasId(versionVertexId))
    .hasNext();
  if (!linked) {
    await g
      .V()
      .has('Intent', 'id', intentId)
      .addE(HAS_CHECKPOINT_VERSION_EDGE)
      .to(__.V(versionVertexId))
      .next();
  }
  return {
    artifactId: canonical.id,
    logicalKey,
    versionId,
    snapshotHash,
  };
};

// Materialize immutable versions for every current logical artifact head.
// Unchanged heads reuse their existing content-addressed version.
export const snapshotCurrentArtifactHeads = async ({
  g,
  intentId,
  artifactIds = null,
  logicalKeys = null,
  clock = () => new Date().toISOString(),
}) => {
  let heads = selectCurrentArtifactHeads(
    await readIntentArtifactEntries(g, intentId, { withContent: !artifactIds }),
    intentId,
  ).filter(
    (head) =>
      (!artifactIds || artifactIds.includes(head.id)) &&
      (!logicalKeys || logicalKeys.includes(artifactLogicalKeyFromRow(head, intentId))),
  );
  if (artifactIds) {
    const hydrated = [];
    for (const head of heads) {
      const row = await g.V(head.vertexId).valueMap(true).next();
      if (!row.done) hydrated.push(flattenVertexMap(row.value));
    }
    // A rewind may have superseded a head since metadata selection.
    heads = hydrated.filter((head) => !head.superseded_at);
  }
  const checkpointedAt = clock();
  const refs = [];
  for (const canonical of heads.toSorted((a, b) =>
    artifactLogicalKeyFromRow(a, intentId).localeCompare(artifactLogicalKeyFromRow(b, intentId)),
  )) {
    const logicalKey = artifactLogicalKeyFromRow(canonical, intentId);
    refs.push(
      await ensureCheckpointVersion({
        g,
        intentId,
        canonical,
        logicalKey,
        checkpointedAt,
      }),
    );
  }
  return refs;
};

// The content fingerprint of every current logical artifact head — READ ONLY.
//
// `snapshotCurrentArtifactHeads` is the checkpoint writer: it materializes an
// ArtifactVersion vertex per head. Change control needs the SAME fingerprint but
// must not write: it runs before an agent,
// on every pinned stage entry, and a side-effecting comparison would mint a
// checkpoint version for a stage nobody approved. Both therefore agree by
// construction — identical head selection, identical `artifactSnapshotHash` —
// and only this one skips `ensureCheckpointVersion`.
//
// Every head carries its PRODUCING stage and lane. The read is intent-wide, so
// that attribution is what lets a caller tell "everything in this intent" from
// "what this stage left behind" — a stage approval must only cover the latter.
//
export const readCurrentArtifactHeadHashes = async ({ g, intentId }) =>
  artifactHeadHashes(await readIntentArtifactEntries(g, intentId), intentId);

// Hydrate the exact immutable artifact versions named by a workflow checkpoint
// and reject missing or mismatched references instead of falling back to heads.
export const readCheckpointArtifactVersions = async ({ g, intentId, refs = [] }) => {
  if (refs.length === 0) return [];
  const ids = refs.map((ref) => ref.versionId);
  const rows = await g
    .V()
    .hasLabel(ARTIFACT_VERSION_LABEL)
    .has('intent_id', intentId)
    .has('id', P.within(...ids))
    .valueMap(true)
    .toList();
  const byId = new Map(
    rows.map((row) => {
      const flat = flattenVertexMap(row);
      return [flat.id, flat];
    }),
  );
  return refs.map((ref) => {
    const row = byId.get(ref.versionId);
    if (!row) {
      throw new CheckpointArtifactUnavailableError({
        versionId: ref.versionId,
        reason: 'missing',
      });
    }
    if (row.snapshot_hash !== ref.snapshotHash) {
      throw new CheckpointArtifactUnavailableError({
        versionId: ref.versionId,
        reason: 'hash_mismatch',
      });
    }
    return row;
  });
};

const archiveOne = async ({
  g,
  intentId,
  canonical,
  logicalKey,
  archivedAt,
  restartId,
  reason,
  actor,
}) => {
  const generation = Math.max(1, Number(canonical.generation) || 1);
  const versionId = `${canonical.id}:v${generation}`;
  let versionVertexId = (
    await g
      .V()
      .has(ARTIFACT_VERSION_LABEL, 'id', versionId)
      .has('intent_id', intentId)
      .has('artifact_logical_key', logicalKey)
      .limit(1)
      .id()
      .toList()
  )[0];

  if (versionVertexId === undefined) {
    const relationships = await relationshipSnapshot(g, canonical.vertexId);
    const content = String(canonical.content ?? '');
    const immutable = {
      ...canonical,
      vertexId: undefined,
      id: versionId,
      artifact_id: canonical.id,
      intent_id: intentId,
      artifact_logical_key: logicalKey,
      generation,
      archived_at: archivedAt,
      restart_id: restartId,
      restart_reason: reason,
      archived_by: actor,
      content_length: Buffer.byteLength(content, 'utf8'),
      content_type: 'text/markdown',
      content_hash: createHash('sha256').update(content).digest('hex'),
      relationships: JSON.stringify(relationships),
    };
    await setProperties(g.addV(ARTIFACT_VERSION_LABEL), immutable);
    versionVertexId = (
      await g
        .V()
        .has(ARTIFACT_VERSION_LABEL, 'id', versionId)
        .has('intent_id', intentId)
        .has('artifact_logical_key', logicalKey)
        .limit(1)
        .id()
        .next()
    ).value;
  }

  const linked = await g
    .V(canonical.vertexId)
    .outE(HAS_VERSION_EDGE)
    .where(__.inV().hasId(versionVertexId))
    .hasNext();
  if (!linked) {
    await g.V(canonical.vertexId).addE(HAS_VERSION_EDGE).to(__.V(versionVertexId)).next();
  }
  return { versionId, generation };
};

// Snapshot current logical heads before a restart mutates any process rows.
// Every write is replay-safe: the immutable version is keyed by
// (artifact id, generation, logical identity), and HAS_VERSION is idempotent.
export const archiveArtifactsForStages = async ({
  g,
  intentId,
  stageInstanceIds,
  restartId,
  reason,
  actor,
  clock = () => new Date().toISOString(),
}) => {
  if (!stageInstanceIds?.length) return [];
  const affected = new Set(stageInstanceIds.map(String));
  const rows = (await readIntentArtifactEntries(g, intentId)).filter((row) =>
    affected.has(String(row.created_by_stage_instance_id ?? '')),
  );
  const groups = new Map();
  for (const row of rows) {
    const key = artifactLogicalKeyFromRow(row, intentId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const archivedAt = clock();
  const archived = [];
  for (const [logicalKey, group] of groups) {
    const canonical = selectCanonicalArtifact(group);
    if (!canonical) continue;
    const version = await archiveOne({
      g,
      intentId,
      canonical,
      logicalKey,
      archivedAt,
      restartId,
      reason,
      actor,
    });

    // All legacy siblings in the logical group must stop participating in
    // current reads, otherwise the next-newest row would resurface as current.
    for (const row of group) {
      await setProperties(g.V(row.vertexId), {
        artifact_logical_key: logicalKey,
        superseded_at: archivedAt,
        superseded_by: restartId,
        restart_reason: reason,
      });
      await g
        .V(row.vertexId)
        .out('HAS_SECTION', 'HAS_ITEM')
        .has('intent_id', intentId)
        .property(cardinality.single, 'superseded_at', archivedAt)
        .toList();
    }
    const versionCount = Number(
      (await g.V(canonical.vertexId).out(HAS_VERSION_EDGE).count().next()).value,
    );
    await g
      .V(canonical.vertexId)
      .property(cardinality.single, 'version_count', versionCount)
      .next();
    archived.push({
      artifactId: canonical.id,
      logicalKey,
      versionId: version.versionId,
      generation: version.generation,
    });
  }
  return archived;
};

export default {
  ARTIFACT_VERSION_LABEL,
  CheckpointArtifactUnavailableError,
  HAS_VERSION_EDGE,
  HAS_CHECKPOINT_VERSION_EDGE,
  VERSIONED_RELATIONSHIP_EDGES,
  artifactLogicalKey,
  artifactLogicalKeyFromRow,
  artifactAliases,
  sameLogicalArtifact,
  selectCanonicalArtifact,
  selectCurrentArtifactHeads,
  readIntentArtifactEntries,
  legacyVersionId,
  artifactSnapshot,
  artifactSnapshotHash,
  snapshotCurrentArtifactHeads,
  readCurrentArtifactHeadHashes,
  readCheckpointArtifactVersions,
  archiveArtifactsForStages,
};
