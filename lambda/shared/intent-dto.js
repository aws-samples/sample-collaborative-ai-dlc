import { profileFor } from './aidlc-compatibility-profiles.js';
import { credentialBindingDisplay } from './agent-auth-contracts.js';
import { executionAttachments, supportsGateAttachments } from './intent-attachment-keys.js';

export const mapSteering = (s) => ({
  steerId: s.steerId,
  kind: s.kind,
  status: s.status,
  message: s.message ?? null,
  targetGateId: s.targetGateId ?? null,
  targetStageId: s.targetStageId ?? null,
  createdBy: s.createdBy ?? null,
  createdByName: s.createdByName ?? null,
  createdAt: s.createdAt ?? null,
  consumedAt: s.consumedAt ?? null,
  consumedByStageInstanceId: s.consumedByStageInstanceId ?? null,
});

const CREDENTIAL_FAILURE_CODES = [
  'credential_unavailable',
  'credential_invalid',
  'credential_quota_exhausted',
];

export const mapExecutionFailure = (meta) => {
  const structured = meta.failure;
  if (
    structured &&
    typeof structured === 'object' &&
    !Array.isArray(structured) &&
    typeof structured.code === 'string' &&
    structured.code &&
    typeof structured.message === 'string' &&
    structured.message
  ) {
    return { code: structured.code, message: structured.message };
  }
  const legacyReason =
    typeof meta.failureReason === 'string' && meta.failureReason ? meta.failureReason : null;
  if (!legacyReason) return null;
  for (const code of CREDENTIAL_FAILURE_CODES) {
    const marker = `${code}: `;
    const markerIndex = legacyReason.indexOf(marker);
    if (markerIndex >= 0) {
      return { code, message: legacyReason.slice(markerIndex + marker.length) };
    }
  }
  return {
    code: /^[a-z][a-z0-9_]*$/.test(legacyReason) ? legacyReason : 'execution_failed',
    message: legacyReason,
  };
};

// An explicit wire allowlist: callback authority, credential references and
// runtime grants must never escape with the internal execution record.
export const mapIntent = (meta) => ({
  id: meta.intentId,
  executionId: meta.executionId,
  projectId: meta.projectId,
  title: meta.title ?? null,
  prompt: meta.prompt ?? null,
  draftRevision: meta.draftRevision ?? 0,
  ...(meta.status === 'DRAFT' ? { draftCreatorId: meta.startedBy ?? null } : {}),
  ...(meta.configurationPending ? { configurationPending: true } : {}),
  ...(meta.configurationPending && meta.draftSetup ? { draftSetup: meta.draftSetup } : {}),
  status: meta.status,
  ...(meta.engine ? { engine: meta.engine } : {}),
  ...(meta.primaryRepo ? { primaryRepo: meta.primaryRepo } : {}),
  branch: meta.branch ?? null,
  baseBranch: meta.baseBranch ?? null,
  baseBranches: meta.baseBranches ?? null,
  sparseCheckout: meta.sparseCheckout ?? null,
  repos: meta.repos ?? null,
  repoProviders: meta.repoProviders ?? null,
  gitProvider: meta.gitProvider ?? null,
  workflowId: meta.workflowId,
  workflowVersion: meta.workflowVersion ?? null,
  aidlcRepoRef: meta.aidlcRepoRef ?? null,
  ...(meta.methodologyReleaseTest ? { methodologyReleaseTest: true } : {}),
  methodologyRelease: meta.methodologyRelease
    ? {
        ...meta.methodologyRelease,
        upstreamVersion: profileFor(meta.methodologyRelease.sourceSha)?.upstreamVersion ?? null,
      }
    : null,
  scope: meta.scope ?? null,
  currentPhase: meta.currentPhase ?? null,
  currentStage: meta.currentStage ?? null,
  pendingHumanTaskId: meta.pendingHumanTaskId ?? null,
  failureReason: meta.failureReason ?? null,
  failure: mapExecutionFailure(meta),
  rewindFromStageId: meta.rewindFromStageId ?? null,
  resumeRequired: meta.resumeRequired
    ? {
        humanTaskId: meta.resumeRequired.humanTaskId ?? null,
        answeredAt: meta.resumeRequired.answeredAt ?? null,
      }
    : null,
  agentCli: meta.agentCli ?? null,
  credentialSource: meta.credentialBinding?.source ?? null,
  credentialConnection:
    meta.status === 'DRAFT' && !meta.credentialBinding
      ? null
      : credentialBindingDisplay(meta.credentialBinding, meta.agentCli),
  cliModels: meta.cliModels ?? null,
  tierModels: meta.tierModels ?? null,
  environment: meta.environment ?? null,
  parkReleaseSeconds: meta.parkReleaseSeconds ?? null,
  maxParallelUnits: meta.maxParallelUnits ?? null,
  constructionAutonomyMode: meta.constructionAutonomyMode ?? null,
  constructionGateAutonomy: meta.constructionGateAutonomy ?? null,
  prStrategy: meta.prStrategy ?? null,
  stageSkipping: meta.stageSkipping ?? null,
  laneSyncPolicy: meta.laneSyncPolicy ?? null,
  skipStageIds: meta.skipStageIds ?? null,
  composedGrid: meta.composedGrid ?? null,
  ...(meta.policyScope ? { policyScope: meta.policyScope } : {}),
  ...(meta.aidlcSettings ? { aidlcSettings: meta.aidlcSettings } : {}),
  ...(meta.conversationLanguage ? { conversationLanguage: meta.conversationLanguage } : {}),
  source: meta.source ?? null,
  planWarnings: meta.planWarnings ?? null,
  attachments: executionAttachments(meta),
  attachmentRevision: Number(meta.attachmentRevision ?? 0),
  gateAttachmentsSupported: supportsGateAttachments(meta),
  createdAt: meta.startedAt ?? null,
  updatedAt: meta.updatedAt ?? null,
  completedAt: meta.completedAt ?? null,
  orchestratorStartedAt: meta.orchestratorStartedAt ?? null,
});
