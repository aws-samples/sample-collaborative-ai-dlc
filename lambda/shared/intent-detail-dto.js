import { mapIntent, mapSteering } from './intent-dto.js';
import { currentAnswerAttachments } from './intent-attachment-keys.js';
import { isHumanTaskAnswerStatus, isLaneResumeInFlight } from './v2-process-keys.js';
import { costForMetrics, modelFamily } from './model-pricing.js';

export const mapStage = (stage) => ({
  stageInstanceId: stage.stageInstanceId,
  stageId: stage.stageId ?? null,
  unitSlug: stage.unitSlug ?? null,
  sectionIndex: stage.sectionIndex ?? null,
  phase: stage.phase ?? null,
  state: stage.state,
  attempt: stage.attempt ?? 0,
  cli: stage.cli ?? null,
  resolvedModel: stage.resolvedModel ?? null,
  runtimeError: stage.runtimeError ?? null,
  startedAt: stage.startedAt ?? null,
  completedAt: stage.completedAt ?? null,
  updatedAt: stage.updatedAt ?? null,
  waitMs: stage.waitMs ?? 0,
  parkedAt: stage.parkedAt ?? null,
  pendingHumanTaskId: stage.pendingHumanTaskId ?? null,
});

export const mapUnitPlan = (plan) =>
  plan
    ? {
        units: plan.units ?? [],
        batches: plan.batches ?? [],
        unitCount: plan.unitCount ?? (plan.units ?? []).length,
        skipMatrix: plan.skipMatrix ?? {},
        walkingSkeleton: plan.walkingSkeleton ?? null,
        autonomyMode: plan.autonomyMode ?? null,
        promotedAt: plan.promotedAt ?? null,
      }
    : null;

export const mapUnit = (unit) => ({
  sectionIndex: unit.sectionIndex ?? null,
  slug: unit.slug,
  dependsOn: unit.dependsOn ?? [],
  state: unit.state,
  batchIndex: unit.batchIndex ?? 0,
  branch: unit.branch ?? null,
  startedAt: unit.startedAt ?? null,
  mergedAt: unit.mergedAt ?? null,
  failureReason: unit.failureReason ?? null,
  blockedOn: unit.blockedOn ?? null,
  integrationOwner: Boolean(unit.integrationOwner),
  blockedReason: unit.blockedReason ?? null,
  updatedAt: unit.updatedAt ?? null,
});

export const mapUnitPr = (pr) => ({
  sectionIndex: pr.sectionIndex,
  unitSlug: pr.unitSlug,
  repository: pr.repository,
  provider: pr.provider,
  providerId: pr.providerId ?? null,
  number: pr.number ?? null,
  url: pr.url ?? null,
  sourceBranch: pr.sourceBranch,
  targetBranch: pr.targetBranch,
  headSha: pr.headSha ?? null,
  readyHeadSha: pr.readyHeadSha ?? null,
  targetSha: pr.targetSha ?? null,
  state: pr.state,
  mergeable: pr.mergeable ?? null,
  commentCount: pr.commentCount ?? 0,
  repositoryOutcome: pr.repositoryOutcome ?? null,
  createdAt: pr.createdAt ?? null,
  updatedAt: pr.updatedAt ?? null,
  mergedAt: pr.mergedAt ?? null,
  closedAt: pr.closedAt ?? null,
});

export const mapFeedbackBatch = (batch) => ({
  sectionIndex: batch.sectionIndex,
  unitSlug: batch.unitSlug,
  batchId: batch.batchId,
  comments: batch.comments ?? [],
  state: batch.state,
  requestedBy: batch.requestedBy,
  requestedByName: batch.requestedByName ?? null,
  stageInstanceId: batch.stageInstanceId ?? null,
  output: batch.output ?? null,
  changedFileProvenance: batch.changedFileProvenance ?? null,
  changedFiles: batch.changedFiles ?? null,
  verification: batch.verification ?? null,
  commitSha: batch.commitSha ?? null,
  failureReason: batch.failureReason ?? null,
  createdAt: batch.createdAt ?? null,
  updatedAt: batch.updatedAt ?? null,
  completedAt: batch.completedAt ?? null,
});

export const mapCompose = (compose) => ({
  composeId: compose.composeId,
  mode: compose.mode,
  state: compose.state,
  source: compose.source ?? null,
  requestedBy: compose.requestedBy ?? null,
  requestedByName: compose.requestedByName ?? null,
  instructions: compose.instructions ?? null,
  reportKey: compose.reportKey ?? null,
  proposal: compose.proposal ?? null,
  validation: compose.validation ?? null,
  ...(compose.settingsScope ? { settingsScope: compose.settingsScope } : {}),
  ...(compose.settingsAuthored ? { settingsAuthored: compose.settingsAuthored } : {}),
  failureReason: compose.failureReason ?? null,
  createdAt: compose.createdAt ?? null,
  updatedAt: compose.updatedAt ?? null,
  completedAt: compose.completedAt ?? null,
});

export const mapQuorumEdit = (edit) => ({
  editId: edit.editId,
  artifactId: edit.artifactId,
  artifactType: edit.artifactType ?? null,
  artifactTitle: edit.artifactTitle ?? null,
  changeDescription: edit.changeDescription ?? null,
  state: edit.state,
  plan: edit.plan ?? null,
  requestedBy: edit.requestedBy ?? null,
  requestedByName: edit.requestedByName ?? null,
  decidedBy: edit.decidedBy ?? null,
  decidedByName: edit.decidedByName ?? null,
  decidedAt: edit.decidedAt ?? null,
  approvedArtifactIds: edit.approvedArtifactIds ?? null,
  updatedArtifactIds: edit.updatedArtifactIds ?? null,
  verifiedArtifactIds: edit.verifiedArtifactIds ?? null,
  failedArtifactIds: edit.failedArtifactIds ?? null,
  failureReason: edit.failureReason ?? null,
  createdAt: edit.createdAt ?? null,
  updatedAt: edit.updatedAt ?? null,
  completedAt: edit.completedAt ?? null,
});

export const mapHumanTask = (task) => ({
  humanTaskId: task.humanTaskId,
  stageInstanceId: task.stageInstanceId ?? null,
  unitSlug: task.unitSlug ?? null,
  sectionIndex: task.sectionIndex ?? null,
  kind: task.kind,
  status: task.status,
  resumeAvailable:
    isHumanTaskAnswerStatus(task.status) && Boolean(task.callbackId) && !task.callbackConsumedAt,
  prompt: task.prompt ?? null,
  options: task.options ?? null,
  skipTargets: task.skipTargets ?? null,
  recomposeTargets: task.recomposeTargets ?? null,
  findings: task.findings ?? null,
  // Absence differs from null/false for legacy gates and optional ceremonies.
  ...('learningsRitual' in task ? { learningsRitual: task.learningsRitual ?? false } : {}),
  ...('loopBackTarget' in task ? { loopBackTarget: task.loopBackTarget ?? null } : {}),
  ...('loopBackReason' in task ? { loopBackReason: task.loopBackReason ?? null } : {}),
  ...('loopBackStatus' in task ? { loopBackStatus: task.loopBackStatus ?? null } : {}),
  ...('loopBackNote' in task ? { loopBackNote: task.loopBackNote ?? null } : {}),
  ...('nextStageId' in task ? { nextStageId: task.nextStageId ?? null } : {}),
  questions: task.questions ?? null,
  draftAnswer: task.status === 'pending' ? (task.draftAnswer ?? null) : null,
  answer: task.answer ?? null,
  attachments: task.attachments ?? [],
  answeredBy: task.answeredBy ?? null,
  answeredByName: task.answeredByName ?? null,
  answeredAt: task.answeredAt ?? null,
  createdAt: task.createdAt ?? null,
  revisedAt: task.revisedAt ?? null,
  revisionSteerId: task.revisionSteerId ?? null,
  supersededAt: task.supersededAt ?? null,
  supersededBy: task.supersededBy ?? null,
});

export const mapMetricsWithCost = (metrics = [], stages = [], priceFor) => {
  const modelByStage = new Map(
    stages.map((stage) => [stage.stageInstanceId, stage.resolvedModel ?? null]),
  );
  return metrics.map((metric) => {
    const model = metric.resolvedModel ?? modelByStage.get(metric.stageInstanceId) ?? null;
    const cacheInput =
      (metric.metrics?.tokensCacheRead ?? 0) + (metric.metrics?.tokensCacheWrite ?? 0);
    return {
      metricId: metric.metricId,
      stageInstanceId: metric.stageInstanceId ?? null,
      metrics:
        cacheInput > 0 && modelFamily(model)?.startsWith('claude-')
          ? { ...metric.metrics, tokensInput: (metric.metrics?.tokensInput ?? 0) + cacheInput }
          : (metric.metrics ?? {}),
      timestamp: metric.timestamp,
      model,
      ...(metric.measured ? { measured: true } : {}),
      ...(metric.incomplete ? { incomplete: true } : {}),
      cost: costForMetrics(metric.metrics ?? {}, model, priceFor, metric.creditRate ?? null),
    };
  });
};

export const resumeOwed = ({ meta, gate, stageRow = null }) =>
  Boolean(
    gate &&
    isHumanTaskAnswerStatus(gate.status) &&
    gate.callbackId &&
    !gate.callbackConsumedAt &&
    ['RUNNING', 'WAITING'].includes(meta?.status) &&
    (meta.pendingHumanTaskId === gate.humanTaskId ||
      (gate.laneGate === true && gate.orchestratorRunId === meta.orchestratorRunId) ||
      (stageRow?.state === 'WAITING_FOR_HUMAN' &&
        stageRow.pendingHumanTaskId === gate.humanTaskId)),
  );

export const questionText = (questionsJson) => {
  try {
    const parsed = JSON.parse(questionsJson ?? '[]');
    const first = Array.isArray(parsed) ? parsed[0]?.text : null;
    return first ? String(first) : 'question';
  } catch {
    return 'question';
  }
};

const answerText = (answer) => {
  if (answer == null) return 'answered';
  if (typeof answer === 'string') return answer;
  if (Array.isArray(answer?.answers))
    return (
      answer.answers
        .map(
          (entry) =>
            entry.freeText ||
            (Array.isArray(entry.selectedOptions) ? entry.selectedOptions.join(', ') : ''),
        )
        .filter(Boolean)
        .join('; ') || 'answered'
    );
  return 'answered';
};

export const gateAnswerEvent = (gate, artifacts = []) => ({
  eventId: `human-answer-${gate.humanTaskId}`,
  type: 'v2.question.answered',
  stageInstanceId: gate.stageInstanceId ?? null,
  actor: gate.answeredByName || gate.answeredBy || null,
  summary: `${gate.answeredByName || gate.answeredBy || 'Someone'} answered "${questionText(gate.questions)}" with "${answerText(gate.answer)}"`,
  timestamp: gate.answeredAt,
  humanTaskId: gate.humanTaskId,
  questions: gate.questions ?? null,
  answer: gate.answer ?? null,
  attachments: gate.attachments ?? [],
  answeredBy: gate.answeredBy ?? null,
  answeredByName: gate.answeredByName ?? null,
  artifacts,
});

export const timelineEventDetail = (detail) => {
  if (!detail || typeof detail !== 'object') return {};
  const picked = {};
  for (const key of ['round', 'maxRounds']) {
    const value = Number(detail[key]);
    if (Number.isFinite(value)) picked[key] = value;
  }
  if (typeof detail.artifactId === 'string' && detail.artifactId.trim())
    picked.artifactId = detail.artifactId;
  return Object.keys(picked).length ? { detail: picked } : {};
};

export const sensorRunDetail = (detail) => {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return detail ?? null;
  const { artifacts, provenance: _provenance, ...rest } = detail;
  if (!Array.isArray(artifacts)) return artifacts === undefined ? rest : { ...rest, artifacts };
  return {
    ...rest,
    artifacts: artifacts
      .filter((artifact) => artifact && typeof artifact === 'object' && artifact.reason)
      .map((artifact) => ({
        artifact: artifact.artifact,
        reason: artifact.reason,
        id: artifact.id ?? null,
      })),
  };
};

export function storedIntentDetail({
  records,
  artifacts,
  pullRequests,
  completion,
  gates,
  answerEvents,
  priceFor,
  delivery,
  executionEnabled = true,
}) {
  return {
    intent: mapIntent({
      ...records.meta,
      answerAttachments: currentAnswerAttachments(records.meta, records),
    }),
    stages: records.stages.map((stage) => ({
      ...mapStage(stage),
      laneResuming:
        executionEnabled &&
        isLaneResumeInFlight({
          stage,
          gates: records.humanTasks ?? [],
          executionStatus: records.meta.status,
          resumeRequired: records.meta.resumeRequired ?? null,
        }),
    })),
    events: [
      ...(records.events ?? []).map((event) => ({
        eventId: event.eventId,
        type: event.eventType,
        stageInstanceId: event.stageInstanceId ?? null,
        unitSlug: event.unitSlug ?? null,
        sectionIndex: event.sectionIndex ?? null,
        actor: event.actor ?? null,
        summary: event.summary ?? null,
        timestamp: event.timestamp,
        ...timelineEventDetail(event.detail),
      })),
      ...answerEvents,
    ].toSorted((a, b) => String(a.timestamp).localeCompare(String(b.timestamp))),
    gates,
    steering: (records.steering ?? []).map(mapSteering),
    metrics: mapMetricsWithCost(records.metrics, records.stages, priceFor),
    outputs: [],
    sensorRuns: records.sensorRuns.map((sensor) => ({
      sensorRunId: sensor.sensorRunId,
      stageInstanceId: sensor.stageInstanceId ?? null,
      unitSlug: sensor.unitSlug ?? null,
      sectionIndex: sensor.sectionIndex ?? null,
      sensorId: sensor.sensorId,
      result: sensor.result,
      severity: sensor.severity,
      held: sensor.held,
      detail: sensorRunDetail(sensor.detail),
      timestamp: sensor.timestamp,
    })),
    artifacts,
    pullRequests,
    quorumEdits: (records.quorumEdits ?? []).map(mapQuorumEdit),
    composes: (records.composes ?? []).map(mapCompose),
    unitCompletion: completion,
    unitPlan: mapUnitPlan(records.unitPlan),
    delivery,
    units: (records.units ?? []).map(mapUnit),
    unitPrs: (records.unitPrs ?? []).map(mapUnitPr),
    feedbackBatches: (records.feedbackBatches ?? []).map(mapFeedbackBatch),
  };
}
