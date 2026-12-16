import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchArtifactHistory } from '../artifact-history.js';
import {
  readCheckpointArtifactVersions,
  snapshotCurrentArtifactHeads,
} from '../artifact-versioning.js';
import { pinDiscussionArtifact, readDiscussionArtifact } from '../discussion-artifacts.js';

vi.mock('../artifact-history.js', () => ({ fetchArtifactHistory: vi.fn() }));
vi.mock('../artifact-versioning.js', async (original) => ({
  ...(await original()),
  readCheckpointArtifactVersions: vi.fn(),
  snapshotCurrentArtifactHeads: vi.fn(),
}));

const archived = {
  id: 'requirements:v1',
  artifact_id: 'requirements',
  title: 'Requirements',
  content: '# Original requirements',
  generation: 1,
};
const graph = () => {
  const traversal = {
    V: vi.fn(() => traversal),
    has: vi.fn(() => traversal),
    out: vi.fn(() => traversal),
    valueMap: vi.fn(() => traversal),
    next: vi.fn().mockResolvedValue({ done: true }),
  };
  return traversal;
};
const reference = { artifactId: 'requirements', versionId: archived.id };

describe('shared discussion artifact versions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchArtifactHistory.mockResolvedValue({
      head: { ...archived, id: 'requirements', content: '# Updated requirements', generation: 2 },
      versions: [{ row: archived, summary: { versionId: archived.id } }],
    });
  });

  it('pins the selected current artifact to an immutable checkpoint', async () => {
    snapshotCurrentArtifactHeads.mockResolvedValue([
      { versionId: 'requirements:sha256:original', snapshotHash: 'original' },
    ]);
    readCheckpointArtifactVersions.mockResolvedValue([archived]);
    const g = graph();
    const pinned = await pinDiscussionArtifact(g, 'intent-1', {
      artifactId: 'requirements',
      versionId: 'current',
    });
    expect(snapshotCurrentArtifactHeads).toHaveBeenCalledWith({
      g,
      intentId: 'intent-1',
      artifactIds: ['requirements'],
    });
    expect(pinned).toMatchObject({
      kind: 'artifact',
      artifactId: 'requirements',
      versionId: 'requirements:sha256:original',
      size: Buffer.byteLength(archived.content),
    });
    expect(pinned).not.toHaveProperty('content');
    expect(pinned).not.toHaveProperty('available');
  });

  it('reads the shared historical content when the current head has changed', async () => {
    const result = await readDiscussionArtifact(graph(), 'intent-1', reference);
    expect(result).toMatchObject({
      content: archived.content,
      generation: 1,
      available: true,
      hasNewerVersion: true,
      sourceAvailable: true,
    });
  });

  it('keeps a historical version readable after its current head is superseded', async () => {
    const history = await fetchArtifactHistory();
    fetchArtifactHistory.mockResolvedValue({
      ...history,
      head: { ...history.head, superseded_at: '2026-12-01T00:00:00.000Z' },
    });
    expect(await readDiscussionArtifact(graph(), 'intent-1', reference)).toMatchObject({
      content: archived.content,
      available: true,
      sourceAvailable: false,
      hasNewerVersion: false,
    });
  });

  it('reports a missing pinned version without substituting the current content', async () => {
    const missing = { ...reference, versionId: 'missing-version' };
    expect(await readDiscussionArtifact(graph(), 'intent-1', missing)).toEqual({
      available: false,
      hasNewerVersion: false,
    });
    await expect(pinDiscussionArtifact(graph(), 'intent-1', missing)).rejects.toMatchObject({
      status: 404,
    });
  });
});
