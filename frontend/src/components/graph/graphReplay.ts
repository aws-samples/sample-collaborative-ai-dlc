import { type GraphNode } from '@/services/sprintGraph';

// ---------------------------------------------------------------------------
// Replay: the order in which the records of a graph were created, grouped
// into steps, so the canvas can rebuild the map the way the work produced it.
// ---------------------------------------------------------------------------

export interface ReplayStep {
  /** Creation time (ms since epoch) of the last record in the step. */
  time: number;
  /** Records that appear with this step. */
  ids: string[];
}

export interface ReplayPlan {
  steps: ReplayStep[];
  /** Records without a creation time: on the map from the start. */
  undated: string[];
}

/** Records created within this many ms of each other appear together. */
const BURST_GAP_MS = 60_000;
/** A replay stays watchable: more bursts than this are merged, neighbors together. */
const MAX_STEPS = 48;

function createdTime(node: GraphNode): number {
  const raw = node.createdAt;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : Number.NaN;
  if (typeof raw !== 'string' || !raw) return Number.NaN;
  return Date.parse(raw);
}

function groupBursts(dated: Array<{ id: string; time: number }>): ReplayStep[] {
  const steps: ReplayStep[] = [];
  for (const record of dated) {
    const last = steps.at(-1);
    if (last && record.time - last.time <= BURST_GAP_MS) {
      last.ids.push(record.id);
      last.time = record.time;
    } else {
      steps.push({ time: record.time, ids: [record.id] });
    }
  }
  return steps;
}

/**
 * The replay of `nodes`, or null when there is nothing to replay: fewer than
 * two moments in time (a graph without creation times, or one made at once).
 */
export function buildReplayPlan(nodes: readonly GraphNode[]): ReplayPlan | null {
  const undated: string[] = [];
  const dated: Array<{ id: string; time: number }> = [];
  for (const node of nodes) {
    const time = createdTime(node);
    if (Number.isNaN(time)) undated.push(node.id);
    else dated.push({ id: node.id, time });
  }
  dated.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));

  let steps = groupBursts(dated);
  if (steps.length > MAX_STEPS) {
    const perStep = Math.ceil(steps.length / MAX_STEPS);
    const merged: ReplayStep[] = [];
    for (let index = 0; index < steps.length; index += perStep) {
      const bursts = steps.slice(index, index + perStep);
      merged.push({ time: bursts.at(-1)!.time, ids: bursts.flatMap((burst) => burst.ids) });
    }
    steps = merged;
  }
  return steps.length >= 2 ? { steps, undated } : null;
}

/** Records on the map once the first `stepCount` steps have played. */
export function revealedIds(plan: ReplayPlan, stepCount: number): Set<string> {
  const ids = new Set(plan.undated);
  for (const step of plan.steps.slice(0, Math.max(0, stepCount))) {
    for (const id of step.ids) ids.add(id);
  }
  return ids;
}

/** Pause between two steps: a replay lasts about 20 seconds at most. */
export function replayStepDelay(plan: ReplayPlan): number {
  return Math.round(Math.min(900, Math.max(260, 20_000 / plan.steps.length)));
}

const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** "14 Dec 2026, 10:12" for the moment a step stands for. */
export function formatReplayTime(time: number): string {
  return DATE_TIME.format(new Date(time));
}
