import { uiI18n } from '@/lib/i18n';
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

const questionPreview = (gate: IntentGate): string | null => {
  if (gate.prompt) return gate.prompt;
  if (gate.kind !== 'question' || !gate.questions) return null;
  try {
    const questions = JSON.parse(gate.questions) as { text?: string }[];
    return Array.isArray(questions) ? (questions[0]?.text ?? null) : null;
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
          : uiI18n.t('intentRecovery.stageidIsWaitingOnQuestionHumanTaskId', {
              stageId: stage.stageId,
              humanTaskId: ownedGate.humanTaskId,
            }),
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
        blocker: uiI18n.t('intentRecovery.stageidIsResumingAfterTheAnswer', {
          stageId: stage.stageId,
        }),
      };
    } else {
      result[key] = {
        kind: 'recovery',
        stageId: stage.stageId,
        stageInstanceId: stage.stageInstanceId,
        humanTaskId: null,
        since: stage.parkedAt ?? null,
        blocker: uiI18n.t('intentRecovery.stageidIsParkedWithoutAPendingQuestion', {
          stageId: stage.stageId,
        }),
      };
    }
  }

  return result;
}
