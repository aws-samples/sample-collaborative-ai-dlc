import type { GateAnswer, IntentDetail, IntentGate } from '@/services/intents';
import { useIntentGraph } from '@/hooks/useIntentGraph';
import { orderReviewerRuns } from '@/components/intent/CrossUnitFindings';
import { PreviousRoundNote, StageReviewChecks } from '@/components/intent/StageReviewChecks';
import { StageReviewDecision } from '@/components/intent/StageReviewDecision';
import { StageReviewDocuments, reviewableItems } from '@/components/intent/StageReviewDocuments';
import { previousRound } from '@/components/intent/stageReviewModel';
import { displayStageName } from '@/lib/displayNames';

export interface StageReviewProps {
  /** The pending review of a stage (a `validation` gate). */
  gate: IntentGate;
  detail: IntentDetail;
  projectId: string;
  intentId: string;
  userName: string;
  onAnswer: (gate: IntentGate, input: GateAnswer) => Promise<void>;
  /** Called once the decision is recorded. */
  onDecided: () => void;
}

/**
 * The review of a stage, in the order a reviewer decides: what the previous
 * round asked for (on a second round), whether anything was flagged, what the
 * agent produced in summary, and the decision. Everything else about the
 * stage (full documents, items, discussion, the agent's output) is one step
 * away in the activity panel.
 */
export function StageReview({
  gate,
  detail,
  projectId,
  intentId,
  userName,
  onAnswer,
  onDecided,
}: StageReviewProps) {
  const graph = useIntentGraph(projectId, intentId);
  const stage = detail.stages.find((row) => row.stageInstanceId === gate.stageInstanceId) ?? null;
  const artifacts = detail.artifacts.filter(
    (artifact) => artifact.createdByStageInstanceId === gate.stageInstanceId,
  );
  const items = reviewableItems(
    artifacts.flatMap((artifact) => graph.itemsByArtifact.get(artifact.id) ?? []),
  );
  const reviewerRuns = orderReviewerRuns(
    detail.sensorRuns.filter(
      (run) => run.stageInstanceId === gate.stageInstanceId && run.sensorId.startsWith('reviewer:'),
    ),
  );
  const earlier = previousRound(gate, detail.gates);

  return (
    <div className="space-y-6">
      {earlier && <PreviousRoundNote round={earlier} />}
      <StageReviewChecks gate={gate} reviewerRuns={reviewerRuns} artifacts={artifacts} />
      <StageReviewDocuments
        stageName={displayStageName(stage?.stageId ?? gate.humanTaskId)}
        artifacts={artifacts}
        items={items}
        getNeighbors={graph.getNeighbors}
      />
      <StageReviewDecision
        gate={gate}
        projectId={projectId}
        intentId={intentId}
        userName={userName}
        attachmentsSupported={detail.intent?.gateAttachmentsSupported === true}
        nothingToReview={artifacts.length === 0 && items.length === 0}
        onAnswer={onAnswer}
        onDecided={onDecided}
      />
    </div>
  );
}
