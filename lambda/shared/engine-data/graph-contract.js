import { DERIVED_ITEM_LABELS } from '../graph-rows.js';
import { isLoopBackAnswer } from '../gate-answer.js';
import { isHumanTaskAnswerStatus } from '../v2-process-keys.js';

export const ITEM_TYPES = Object.freeze([...DERIVED_ITEM_LABELS, 'ArtifactItem']);

export const loopBackGateId = (restartId) => /^loopback-(.+)$/.exec(restartId)?.[1] ?? null;

export const loopBackArchiveStages = (gate, { stageId, stageInstanceId }) =>
  isHumanTaskAnswerStatus(gate?.status) && isLoopBackAnswer(gate, stageId)
    ? new Set([stageInstanceId, gate.stageInstanceId].filter(Boolean))
    : null;

export const inspectEngineGraph = async (
  reader,
  intentId,
  { artifactType = null, artifactId = null } = {},
) => {
  const artifacts = await reader.getIntentGraph({ includeContent: true });
  const result = {
    ok: true,
    intentId,
    artifactCount: artifacts.length,
    artifacts: artifacts.map((artifact) => ({
      id: artifact.id,
      artifact_type: artifact.artifact_type,
      title: artifact.title ?? null,
      created_by_execution_id: artifact.created_by_execution_id ?? null,
      created_by_stage_instance_id: artifact.created_by_stage_instance_id ?? null,
      created_at: artifact.created_at ?? null,
      contentBytes: typeof artifact.content === 'string' ? artifact.content.length : 0,
    })),
  };
  if (artifactType)
    result.ofType = await reader.lookupArtifacts({ artifactType, includeContent: true });
  if (artifactId) result.artifact = await reader.getArtifact({ id: artifactId });
  return result;
};

export class EngineGraphScopeError extends Error {
  constructor(reason) {
    super('Graph reference is outside the granted scope');
    this.name = 'EngineGraphScopeError';
    this.code = reason;
  }
}

export class EngineGraphError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'EngineGraphError';
    this.code = code;
  }
}
