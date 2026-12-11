import type { IntentGate, IntentStage } from '@/services/intents';

export interface LaneWaitStatus {
  kind: 'input' | 'resuming' | 'recovery';
  stageId: string;
  stageInstanceId: string;
  humanTaskId: string | null;
  since: string | null;
  blocker: string;
}

export const laneWaitKey = (sectionIndex: number | null | undefined, unitSlug: string) =>
  `s${sectionIndex ?? 'legacy'}:${unitSlug}`;

//: Long enough to say what the unit is waiting on, short enough that one unit
//: card stays one card. The full, formatted copy lives in Questions for you.
export const LANE_PREVIEW_MAX = 120;

/** One plain line from gate text: markdown stripped, whitespace collapsed, long text cut. */
export const lanePreview = (text: string, max = LANE_PREVIEW_MAX): string => {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*[#>]+[ \t]*/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) {
    return plain;
  }
  const cut = plain.slice(0, max);
  const boundary = cut.lastIndexOf(' ');
  return `${(boundary > max / 2 ? cut.slice(0, boundary) : cut).trimEnd()}\u2026`;
};

const questionPreview = (gate: IntentGate): string | null => {
  if (gate.prompt) return lanePreview(gate.prompt);
  if (gate.kind !== 'question' || !gate.questions) return null;
  try {
    const questions = JSON.parse(gate.questions) as { text?: string }[];
    const first = Array.isArray(questions) ? (questions[0]?.text ?? null) : null;
    return first === null ? null : lanePreview(first);
  } catch {
    return null;
  }
};

export function deriveLaneWaits(
  stages: IntentStage[],
  gates: IntentGate[],
): Record<string, LaneWaitStatus> {
  const pending = gates.filter((gate) => gate.status === 'pending');
  const result: Record<string, LaneWaitStatus> = {};

  for (const stage of stages) {
    if (
      stage.state !== 'WAITING_FOR_HUMAN' ||
      !stage.unitSlug ||
      !stage.stageId ||
      !stage.stageInstanceId
    ) {
      continue;
    }
    const ownedGate = pending.find(
      (gate) =>
        gate.stageInstanceId === stage.stageInstanceId &&
        (gate.unitSlug ?? null) === stage.unitSlug &&
        (gate.sectionIndex == null ||
          stage.sectionIndex == null ||
          Number(gate.sectionIndex) === Number(stage.sectionIndex)) &&
        (!stage.pendingHumanTaskId || gate.humanTaskId === stage.pendingHumanTaskId),
    );
    const key = laneWaitKey(stage.sectionIndex, stage.unitSlug);
    if (ownedGate) {
      const preview = questionPreview(ownedGate);
      result[key] = {
        kind: 'input',
        stageId: stage.stageId,
        stageInstanceId: stage.stageInstanceId,
        humanTaskId: ownedGate.humanTaskId,
        since: ownedGate.createdAt ?? stage.parkedAt ?? null,
        blocker: preview
          ? `${stage.stageId}: ${preview}`
          : `${stage.stageId} is waiting on question ${ownedGate.humanTaskId}.`,
      };
    } else if (stage.laneResuming) {
      // The answer is reaching the run; the stage stays parked only until its
      // runtime resumes, which can include a cold start.
      result[key] = {
        kind: 'resuming',
        stageId: stage.stageId,
        stageInstanceId: stage.stageInstanceId,
        humanTaskId: stage.pendingHumanTaskId ?? null,
        since: stage.parkedAt ?? null,
        blocker: `${stage.stageId} is resuming after the answer.`,
      };
    } else {
      result[key] = {
        kind: 'recovery',
        stageId: stage.stageId,
        stageInstanceId: stage.stageInstanceId,
        humanTaskId: null,
        since: stage.parkedAt ?? null,
        blocker: `${stage.stageId} is parked without a pending question. Repair is required.`,
      };
    }
  }

  return result;
}
