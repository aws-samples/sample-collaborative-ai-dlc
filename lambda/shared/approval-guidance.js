// Derive guidance from authoritative records on every dispatch. Keeping only
// the latest validation gate per stage makes a reset/re-run supersede old text.
export const APPROVAL_GUIDANCE_ENTRY_LIMIT = 6000;
export const APPROVAL_GUIDANCE_TOTAL_LIMIT = 24000;

export const buildApprovalGuidance = (
  { stages = [], humanTasks = [] },
  { stageInstanceId, unitSlug = null } = {},
) => {
  const stageById = new Map(stages.map((stage) => [stage.stageInstanceId, stage]));
  const latest = new Map();
  for (const gate of humanTasks) {
    if (gate.kind !== 'validation' || !gate.stageInstanceId || !gate.createdAt) continue;
    const createdAt = Date.parse(gate.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    const prior = latest.get(gate.stageInstanceId);
    if (
      !prior ||
      createdAt > Date.parse(prior.createdAt) ||
      (createdAt === Date.parse(prior.createdAt) &&
        String(gate.humanTaskId) > String(prior.humanTaskId))
    ) {
      latest.set(gate.stageInstanceId, gate);
    }
  }
  const entries = [];
  let size = 2; // JSON array brackets.
  for (const gate of [...latest.values()].toSorted(
    (a, b) => (Date.parse(a.answeredAt) || 0) - (Date.parse(b.answeredAt) || 0),
  )) {
    const stage = stageById.get(gate.stageInstanceId);
    if (
      !Number.isFinite(Date.parse(stage?.startedAt)) ||
      Date.parse(gate.createdAt) < Date.parse(stage.startedAt) ||
      gate.stageInstanceId === stageInstanceId ||
      gate.status !== 'approved' ||
      (gate.unitSlug && gate.unitSlug !== unitSlug)
    )
      continue;
    const feedback = typeof gate.answer?.feedback === 'string' ? gate.answer.feedback.trim() : '';
    const filenames = (gate.attachments ?? [])
      .map((file) => file.filename)
      .filter((name) => typeof name === 'string');
    if (!feedback && !filenames.length) continue;
    let truncated = false;
    const clip = (text, limit) => {
      const value = String(text ?? '');
      if (value.length <= limit) return value;
      truncated = true;
      return value.slice(0, limit);
    };
    let filenameSize = 0;
    const boundedNames = [];
    for (const filename of filenames) {
      const name = clip(filename, 256);
      if (filenameSize + name.length > 1024) {
        truncated = true;
        break;
      }
      boundedNames.push(name);
      filenameSize += name.length;
    }
    const entry = {
      stageInstanceId: clip(gate.stageInstanceId, 160),
      stageId: clip(stage.stageId ?? gate.stageInstanceId, 160),
      approvedBy: clip(gate.answeredByName || gate.answeredBy || 'Unknown reviewer', 160),
      answeredAt: clip(gate.answeredAt, 64),
      feedback: clip(feedback, 4096),
      filenames: boundedNames,
      truncated,
    };
    // Account for JSON structure and the marker if later entries are omitted.
    while (JSON.stringify(entry).length > APPROVAL_GUIDANCE_ENTRY_LIMIT) {
      entry.truncated = true;
      if (entry.filenames.length) entry.filenames.pop();
      else entry.feedback = entry.feedback.slice(0, Math.floor(entry.feedback.length / 2));
    }
    const entrySize = JSON.stringify(entry).length + (entries.length ? 1 : 0);
    if (size + entrySize > APPROVAL_GUIDANCE_TOTAL_LIMIT - 32) {
      if (entries.length) entries.at(-1).truncated = true;
      break;
    }
    entries.push(entry);
    size += entrySize;
  }
  return entries;
};
