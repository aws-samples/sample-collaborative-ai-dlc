export const DEFAULT_ARTIFACT_CONTENT_PAGE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ARTIFACT_CONTENT_ENTRY_BYTES = 5.75 * 1024 * 1024;
export const ARTIFACT_CONTENT_BATCH = 25;

// Preserve the AWS proxy-envelope budget even on hosts with larger limits.
export const envelopeBytes = (value) => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));

export async function readArtifactContentPage({
  heads,
  readContents,
  after = null,
  budget = DEFAULT_ARTIFACT_CONTENT_PAGE_BYTES,
  entryLimit = DEFAULT_ARTIFACT_CONTENT_ENTRY_BYTES,
  batchSize = ARTIFACT_CONTENT_BATCH,
}) {
  const ordered = heads
    .filter(({ logicalKey }) => after === null || logicalKey > after)
    .toSorted((a, b) => (a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0));
  const artifacts = [];
  let used = 0,
    last = null,
    full = false;
  for (let start = 0; start < ordered.length && !full; start += batchSize) {
    const batch = ordered.slice(start, start + batchSize);
    const contents = await readContents(batch.map(({ head }) => head.vertexId));
    for (const { logicalKey, head } of batch) {
      let entry = {
        id: head.id,
        contentKey: logicalKey,
        content: contents.get(head.vertexId) ?? null,
      };
      let size = envelopeBytes(entry);
      if (size > entryLimit) {
        entry = { id: head.id, contentKey: logicalKey, content: null, contentOmitted: 'too_large' };
        size = envelopeBytes(entry);
      }
      const alone = size > budget;
      if (artifacts.length > 0 && (alone || used + size > budget)) {
        full = true;
        break;
      }
      artifacts.push(entry);
      used += size;
      last = logicalKey;
      if (alone) {
        full = true;
        break;
      }
    }
  }
  const more = last !== null && ordered.at(-1)?.logicalKey !== last;
  return { artifacts, nextCursor: more ? Buffer.from(last, 'utf8').toString('base64url') : null };
}
