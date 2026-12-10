import { isLoopBackAnswer } from './gate-answer.js';
import { isNativeExecution } from './v2-process-keys.js';

// Attachment limits and committed-object keys shared by the intents Lambda,
// which writes them, and the runtime and engine-data, which read them back.
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5MB

// Creation inputs stay pinned. Human answers explicitly add versioned inputs.
export const executionAttachments = (meta) => [
  ...(Array.isArray(meta?.attachments) ? meta.attachments : []),
  ...(Array.isArray(meta?.answerAttachments) ? meta.answerAttachments : []),
];

// A reset increments the stage attempt. A recovered conversation keeps it.
// Older files have no attempt snapshot, so use their gate's date as a fallback.
export const currentAnswerAttachments = (meta, { stages = [], humanTasks = [] }) => {
  const stageById = new Map(stages.map((stage) => [stage.stageInstanceId, stage]));
  const fromCurrentRun = (gate) =>
    typeof meta.orchestratorRunId === 'string' &&
    meta.orchestratorRunId.length > 0 &&
    gate.orchestratorRunId === meta.orchestratorRunId;
  const latestLoopBack = new Map();
  for (const gate of humanTasks) {
    if (
      gate.status === 'superseded' ||
      !fromCurrentRun(gate) ||
      !isLoopBackAnswer(gate, gate.loopBackTarget)
    )
      continue;
    const prior = latestLoopBack.get(gate.stageInstanceId);
    if (
      !prior ||
      Date.parse(gate.createdAt) > Date.parse(prior.createdAt) ||
      (gate.createdAt === prior.createdAt && gate.humanTaskId > prior.humanTaskId)
    )
      latestLoopBack.set(gate.stageInstanceId, gate);
  }
  const gateById = new Map(humanTasks.map((gate) => [gate.humanTaskId, gate]));
  return (meta.answerAttachments ?? []).filter((file) => {
    const gate = gateById.get(file.humanTaskId);
    if (!gate || gate.status === 'superseded') return false;
    // The latest loop-back instruction accompanies its target's new run.
    // Section-wide decisions have no stage lifetime; they belong to their run.
    if (isLoopBackAnswer(gate, gate.loopBackTarget))
      return latestLoopBack.get(gate.stageInstanceId) === gate;
    // A native intent has no stage and no run that starts its work again: a
    // resume carries the same conversation on in the same workspace under a
    // new run. The files of an answer stay its inputs for as long as it lives.
    if (!gate.stageInstanceId) return isNativeExecution(meta) || fromCurrentRun(gate);
    const stage = stageById.get(gate.stageInstanceId);
    if (!stage) return false;
    if (Number.isInteger(file.stageAttempt))
      return file.stageAttempt === Number(stage.attempt ?? 0);
    const startedAt = Date.parse(stage.startedAt);
    const createdAt = Date.parse(gate.createdAt);
    return Number.isFinite(startedAt) && Number.isFinite(createdAt) && createdAt >= startedAt;
  });
};

// Only a current orchestrator that confirmed runtime support can enable gate files.
// A relaunch changes the owner, invalidating the previous run's confirmation.
export const supportsGateAttachments = (meta) =>
  Boolean(meta?.orchestratorRunId) && meta.gateAttachmentsRunId === meta.orchestratorRunId;

// Builds the immutable committed object's intent-scoped key.
export const attachmentCommittedKey = (intentId, attachmentId, extension) =>
  `intent-attachments/committed/${intentId}/${attachmentId}${extension}`;
