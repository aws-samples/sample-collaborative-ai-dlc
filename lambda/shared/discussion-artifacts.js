import { createHash } from 'node:crypto';
import { fetchArtifactHistory } from './artifact-history.js';
import {
  artifactLogicalKeyFromRow,
  artifactSnapshotHash,
  readCheckpointArtifactVersions,
  readIntentArtifactEntries,
  selectCurrentArtifactHeads,
  snapshotCurrentArtifactHeads,
} from './artifact-versioning.js';
import { flattenVertexMap } from './graph-rows.js';
import { DiscussionAttachmentError } from './discussion-attachments.js';

const hash = (content) =>
  createHash('sha256')
    .update(String(content ?? ''))
    .digest('hex');
const descriptor = (row, versionId, logicalKey = artifactLogicalKeyFromRow(row)) => ({
  kind: 'artifact',
  artifactId: row.artifact_id ?? row.id,
  logicalKey,
  versionId,
  title: row.title || row.artifact_id || row.id,
  filename: `${row.title || 'artifact'}.md`,
  mimeType: 'text/markdown',
  size: Buffer.byteLength(String(row.content ?? ''), 'utf8'),
  generation: Math.max(1, Number(row.generation) || 1),
  contentHash: hash(row.content),
});

export const listDiscussionArtifacts = async (g, intentId, artifactId, { logicalKey } = {}) => {
  if (!artifactId) {
    const heads = selectCurrentArtifactHeads(
      await readIntentArtifactEntries(g, intentId, { withContent: false }),
      intentId,
    );
    return heads.map((row) => ({
      artifactId: row.id,
      logicalKey: artifactLogicalKeyFromRow(row, intentId),
      title: row.title || row.id,
    }));
  }
  const history = await fetchArtifactHistory(g, intentId, artifactId, { logicalKey });
  if (!history) throw new DiscussionAttachmentError(404, 'Artifact not found');
  return [
    ...(!history.head.superseded_at
      ? [{ ...descriptor(history.head, 'current', history.logicalKey), current: true }]
      : []),
    ...history.versions.map(({ row, summary }) =>
      descriptor(row, summary.versionId, history.logicalKey),
    ),
  ];
};

export const readDiscussionArtifact = async (g, intentId, reference) => {
  const checkpoint = await g
    .V()
    .has('Intent', 'id', intentId)
    .out('HAS_CHECKPOINT_VERSION')
    .has('ArtifactVersion', 'id', reference.versionId)
    .has('intent_id', intentId)
    .valueMap()
    .next();
  const checkpointRow = checkpoint.done ? null : flattenVertexMap(checkpoint.value);
  const checkpointKey = checkpointRow && artifactLogicalKeyFromRow(checkpointRow, intentId);
  if (reference.logicalKey && checkpointKey && reference.logicalKey !== checkpointKey) {
    return { available: false, hasNewerVersion: false };
  }
  const history = await fetchArtifactHistory(g, intentId, reference.artifactId, {
    versionId: reference.versionId,
    logicalKey: reference.logicalKey || checkpointKey || undefined,
  });
  if (!history) return { available: false, hasNewerVersion: false };
  const row =
    checkpointRow ??
    history.versions.find(({ summary }) => summary.versionId === reference.versionId)?.row;
  if (!row) return { available: false, hasNewerVersion: false };
  const hasNewerVersion =
    !history.head.superseded_at &&
    (row.snapshot_hash
      ? row.snapshot_hash !== artifactSnapshotHash(history.head)
      : Number(row.generation || 1) !== Number(history.head.generation || 1) ||
        hash(row.content) !== hash(history.head.content));
  return {
    ...descriptor(row, reference.versionId, history.logicalKey),
    available: true,
    hasNewerVersion,
    sourceAvailable: !history.head.superseded_at,
    content: String(row.content ?? ''),
  };
};

export const pinDiscussionArtifact = async (g, intentId, reference) => {
  if (reference.versionId === 'current') {
    const refs = await snapshotCurrentArtifactHeads({
      g,
      intentId,
      artifactIds: [reference.artifactId],
      ...(reference.logicalKey ? { logicalKeys: [reference.logicalKey] } : {}),
    });
    if (refs.length !== 1) throw new DiscussionAttachmentError(404, 'Current artifact not found');
    const [row] = await readCheckpointArtifactVersions({ g, intentId, refs });
    return descriptor(row, refs[0].versionId, refs[0].logicalKey);
  }
  const result = await readDiscussionArtifact(g, intentId, reference);
  if (!result.available) throw new DiscussionAttachmentError(404, 'Artifact version not found');
  const {
    available: _available,
    hasNewerVersion: _newer,
    sourceAvailable: _source,
    content: _content,
    ...pinned
  } = result;
  return pinned;
};
