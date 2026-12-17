import { envelopeBytes } from './artifact-content-page.js';

const OUTPUT_GAP_GRACE_MS = 5 * 60 * 1000;
const outputsCursor = (rows, afterSeq, nowMs) => {
  let cursor = Math.max(0, Math.floor(afterSeq));
  for (const row of rows) {
    const seq = Number(row.seq);
    if (seq <= cursor) continue;
    const written = Date.parse(row.timestamp);
    const abandoned = Number.isFinite(written) && nowMs - written > OUTPUT_GAP_GRACE_MS;
    if (seq !== cursor + 1 && !abandoned) break;
    cursor = seq;
  }
  return cursor;
};

const mapOutput = (output) => ({
  seq: output.seq,
  stageInstanceId: output.stageInstanceId ?? null,
  unitSlug: output.unitSlug ?? null,
  sectionIndex: output.sectionIndex ?? null,
  kind: output.kind,
  content: output.content,
  timestamp: output.timestamp,
  ...(output.display ? { display: output.display } : {}),
});

const fitOutputs = (rows, budget) => {
  let used = 0;
  for (let index = 0; index < rows.length; index++) {
    used += envelopeBytes(rows[index]);
    if (index > 0 && used > budget) return { rows: rows.slice(0, index), next: rows[index] };
  }
  return { rows, next: null };
};

/** Initial pane reads filter in storage; catch-up cursors cover every stage. */
export async function readIntentOutputs({
  store,
  executionId,
  query = {},
  budget = 4 * 1024 * 1024,
  nowMs = Date.now(),
}) {
  const rawStage = query.stageInstanceId ?? undefined;
  const afterSeq = query.afterSeq != null && query.afterSeq !== '' ? Number(query.afterSeq) : null;
  if (afterSeq != null && !Number.isFinite(afterSeq))
    throw Object.assign(new Error('afterSeq must be a number'), {
      code: 'INVALID_OUTPUT_CURSOR',
      statusCode: 400,
    });
  const stageFilter =
    rawStage !== undefined
      ? { stageInstanceId: rawStage === 'intent' ? null : rawStage, filterByStage: true }
      : {};
  let page, cursor, more;
  if (afterSeq == null) {
    const read = await store.getOutputsPage(executionId, { ...stageFilter, maxBytes: budget });
    page = fitOutputs(read.items.map(mapOutput), budget);
    more = read.more || page.next !== null;
    if (more) cursor = page.rows.at(-1).seq;
  } else {
    const read = await store.getOutputsPage(executionId, { afterSeq, maxBytes: budget });
    cursor = outputsCursor(read.items, afterSeq, nowMs);
    const rows = stageFilter.filterByStage
      ? read.items.filter(
          (output) => (output.stageInstanceId ?? null) === stageFilter.stageInstanceId,
        )
      : read.items;
    page = fitOutputs(rows.map(mapOutput), budget);
    if (page.next) cursor = Math.min(cursor, Number(page.next.seq) - 1);
    more = read.more || page.next !== null;
  }
  return {
    ...(cursor !== undefined ? { cursor } : {}),
    ...(more ? { more: true } : {}),
    outputs: page.rows,
  };
}
