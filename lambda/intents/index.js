import {
  currentAnswerAttachments,
  executionAttachments,
  supportsGateAttachments,
} from '../shared/intent-attachment-keys.js';
import { readSpaceStageRoleEnforcement } from '../shared/stage-role-enforcement.js';
import { spacePermissions, VIEWER_DENIED } from '../shared/space-permissions.js';
import { reconcileYjsDeletion } from '../shared/yjs-revocation.js';
import { validateSparseCheckout } from '../shared/sparse-checkout.js';
import { GIT_REF_PATTERN } from '../shared/repo-validation.js';
import { mergedUnitPrDelivered } from '../shared/unit-pr-delivery.js';
import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { getUrlAndHeaders } from 'gremlin-aws-sigv4/lib/utils.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  LambdaClient,
  GetDurableExecutionCommand,
  InvokeCommand,
  ListDurableExecutionsByFunctionCommand,
  SendDurableExecutionCallbackSuccessCommand,
  StopDurableExecutionCommand,
} from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { Logger } from '@aws-lambda-powertools/logger';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { isPlatformAdmin, requirePlatformAdmin } from '../shared/authz.js';
import { COMPOSE_GRANT_TTL_SECONDS } from '../shared/gateway-grant.js';
import { gatewayGrantIssuerFromEnv } from '../shared/gateway-grant-issuer.js';
import { GatewayGrantRetirementError } from '../shared/gateway-grant-retirement.js';
import {
  createGrantRetirement,
  grantRetirementUnavailable,
  grantRetirementUnrecorded,
  StaleRunRequestError,
  staleRunRequest,
} from './grant-retirement.js';
import {
  isEnvironmentResolutionError,
  resolveEnvironmentSnapshot,
} from '../shared/environment-snapshot.js';
import {
  previewDelivery,
  deliveryView,
  recordedPullRequests,
  usesLegacyPrRecords,
} from '../shared/final-delivery.js';
import { runtimeTargetInput } from '../shared/runtime-target.js';
import {
  GRANT_AUTONOMY_OPTION,
  constructionAutonomyApplies,
} from '../shared/construction-autonomy.js';
import {
  unitCompletion,
  assessExecutionCompletion,
  activePlanUnits,
  hasUnitSkipDecision,
} from '../shared/unit-completion.js';
import { SessionReleaseHandoffError, stopSessions } from '../shared/runtime-session.js';
import {
  composeSessionIdFor,
  intentSessionIdFor,
  laneSessionIdFor,
} from '../shared/runtime-session-ids.js';
import { createSessionCleanupStore } from '../shared/session-cleanup-store.js';
import {
  createProcessStore,
  isTransactionConflict,
  DRAFT_CONFIGURATION_FIELDS,
} from '../shared/v2-process-store.js';
import {
  CONSTRUCTION_AUTONOMY_MODES,
  isHumanTaskAnswerStatus,
  isLaneResumeInFlight,
  humanTaskKey,
} from '../shared/v2-process-keys.js';
import { deleteIntentCascade, IntentRunningError } from '../shared/intent-deletion.js';
import { buildResponse } from '../shared/response.js';
import { logSafeEventIfEnabled } from '../shared/safe-event-logger.js';
import { projectTrackersFoldStep, mapBinding } from '../shared/trackers.js';
import { fetchMembershipRole } from '../shared/space-membership.js';
import { parseStageDocument, signRealtimeToken } from '../shared/realtime-token.js';
import {
  parseCliModels,
  mergeCliModels,
  patchCliModels,
  describeCliModelsChange,
} from '../shared/cli-models.js';
import { parseTierModels, mergeTierModels } from '../shared/tier-models.js';
import { validateMcpServers, validateMcpServersJson } from '../shared/mcp-validator.js';
import {
  RUNTIME_MCP_GATEWAY_ONLY,
  RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
  gatewayOnlyMcp,
  hasDirectMcpServers,
} from '../shared/runtime-mcp-policy.js';
import {
  loadWorkflowScopes,
  loadExecutionPlan,
  listMergedBlocks,
} from '../shared/v2-workflow-plan.js';
import { stageInstanceId as planStageInstanceId } from '../shared/v2-execution-plan.js';
import { isSectionGate } from '../shared/stage-responsibilities.js';
import { mayActOnStages } from '../shared/intent-stage-permissions.js';
import { isGatePendingNotice } from '../shared/gate-pending-notice.js';
import { createNotificationPublisher } from '../shared/notification-publisher.js';
import { createGateAccess } from './gate-access.js';
import { createGateNotifications } from './gate-notifications.js';
import { createIntentMethodologyLoader } from '../shared/intent-methodology.js';
import {
  effectiveStageSkipping,
  normalizeSkipStageIds,
  stageSkipBlockReason,
} from '../shared/stage-skip.js';
import {
  NATIVE_AGENT_CLIS,
  NATIVE_ENGINE,
  isNativeExecution,
  nativeUnsupportedInputError,
  normalizeEngine,
  notSupportedForNative,
  readNativeExecution,
} from '../shared/native-execution.js';
import { nativeGateAnswerIssue, storedNativeGateAnswer } from '../shared/native-gate.js';
import {
  DEFAULT_NATIVE_METHODOLOGY,
  parseStoredNativeMethodology,
} from '../shared/native-methodology.js';
import {
  connectedRepositoryFields,
  methodologyConnectionIssues,
} from '../shared/methodology-connections.js';
import {
  describeAidlcSettingsChange,
  normalizeAidlcSettings,
} from '../shared/intent-aidlc-settings.js';
import {
  describeConversationLanguageChange,
  normalizeConversationLanguage,
  parseStoredConversationLanguage,
} from '../shared/conversation-language.js';
import {
  assertPrStrategySupported,
  draftlessProviders,
  effectivePrStrategy,
  normalizePlatformPrStrategy,
} from '../shared/pr-strategy.js';
import {
  effectiveLaneSyncPolicy,
  normalizePlatformLaneSyncPolicy,
} from '../shared/lane-sync-policy.js';
import { repoProvider as sharedRepoProvider } from '../shared/repo-provider.js';
import { normalizeComposedGrid, pruneSkipsForGrid } from '../shared/composed-grid.js';
import { matchScopeByKeywords } from '../shared/compose-match.js';
import {
  makePriceResolver,
  costForMetrics,
  modelFamily,
  parsePriceTable,
} from '../shared/model-pricing.js';
import { aggregateMetrics, rollupAggregates } from '../shared/metric-classification.js';
import { qualifyAgentAuthRuntime } from '../shared/agent-auth-runtime-capabilities.js';
import { broadcastToIntentChannel } from '../shared/ws-fanout.js';
import {
  applyArtifactEdit,
  verifyArtifact,
  markArtifactsStale,
  fetchDownstreamClosure,
} from '../shared/artifact-edit.js';
import {
  archiveArtifactsForStages,
  artifactAliases,
  artifactLogicalKeyFromRow,
  readCheckpointArtifactVersions,
  readArtifactContents,
  resolveArtifactGroup,
  readIntentArtifactEntries,
  selectCanonicalArtifact,
} from '../shared/artifact-versioning.js';
import { fetchArtifactHistory } from '../shared/artifact-history.js';
import { htmlArtifactRefusal } from '../shared/html-artifact.js';
import { flattenVertexMap } from '../shared/graph-rows.js';
import { pinCustomRuleVersions } from '../shared/custom-rule-versions.js';
import { canonicalJson, checkpointProjection } from '../shared/workflow-checkpoint.js';
import { resolveAidlcRepoRef } from '../shared/aidlc-ref.js';
import {
  assignNativeRepositoryDirectories,
  repositoryCloneUrl,
  repositoryId,
} from '../shared/native-repositories.js';
import {
  executionPlanFromMethodologyCatalog,
  loadOrCreateMethodologyCatalog,
} from '../shared/methodology-catalog.js';
import { AIDLC_RELEASE_IMPORTER_REVISION, readReleaseManifest } from '../shared/aidlc-release.js';
import { blockPk, versionSk } from '../shared/blocks.js';
import { profileFor } from '../shared/aidlc-compatibility-profiles.js';
import { resolveNativeExportSource } from './native-export-source.js';
import { renamedFromRelease, sameMethodologyContent } from '../shared/native-export-blocks.js';
import {
  loadReleaseClosure,
  methodologyReleasePinFromManifest,
  resolveMethodologyLibrary,
} from '../shared/release-resolver.js';
import {
  ReleaseRegistryError,
  assertReleaseCapabilitiesHonoured,
  isReleaseRegistryError,
  releasePinFromRecord,
  resolveSelectableRelease,
} from '../shared/release-registry.js';
import { parseLambdaPayload } from '../shared/lambda-payload.js';
import { mapWithConcurrency } from '../shared/concurrency.js';
import {
  resolveSelectedAgentCredential,
  prepareAgentInvocation,
} from '../shared/agent-credential-service.js';
import { credentialBindingDisplay } from '../shared/agent-auth-contracts.js';
import { captureSandboxSettings, readSandboxSettings } from '../shared/sandbox-settings.js';
import { SYSTEM_TENANT } from '../shared/tenant.js';
import { fetchKnowledgeGraph } from './knowledge-graph.js';
import { buildIntentAudit } from './audit.js';
import {
  buildArtifactImpact,
  editBlockReason,
  activeQuorumEdit,
  isExecutionActive,
} from './impact.js';
import {
  createNativeExport,
  EXPORT_MISCONFIGURED,
  EXPORT_SOURCE_UNAVAILABLE,
  loadReleaseDistribution,
} from './native-export.js';
import {
  ATTACHMENT_UPLOAD_TTL_SECONDS,
  activePendingAttachments,
  attachmentCapacityError,
  attachmentQuestionIndexError,
  attachmentCommittedKey,
  attachmentStagingKey,
  createAttachmentCleanupService,
  pendingAttachmentDeletions,
  resolveGateAttachments,
  GATE_ATTACHMENT_TTL_MS,
  GATE_ATTACHMENTS_UNSUPPORTED,
  validateAttachmentDescriptor,
} from './attachments.js';
import {
  createTrackerAttachmentImporter,
  createTrackerUploadSigner,
} from './tracker-attachment-import.js';
import {
  GATE_ANSWER_MAX_BYTES,
  GATE_CHOICES,
  LOOP_BACK_OPTION,
  OVERRIDE_REASON_MAX,
  gateAnswerBytes,
  parseChoice,
} from '../shared/gate-answer.js';

const DriverRemoteConnection = gremlin.driver.DriverRemoteConnection;
const traversal = gremlin.process.AnonymousTraversalSource.traversal;
const __ = gremlin.process.statics;
const { cardinality } = gremlin.process;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});
const s3 = new S3Client({});
const lambdaClient = new LambdaClient({});
const eventBridge = new EventBridgeClient({});
const agentcore = new BedrockAgentCoreClient({});
// Failed workspace releases on intent deletion are queued here and retried by
// the environments status poller (shared/runtime-session.js).
const sessionCleanupStore = createSessionCleanupStore({
  ddb,
  tableName: process.env.ENVIRONMENT_REGISTRY_TABLE,
});
const store = createProcessStore({ ddb });
const logger = new Logger({ persistentKeys: { component: 'intents' } });

// The only registry answers that mean "this deployment ref has no release a new
// intent may auto-pin". A capability record that could not be verified is not
// one of them: it is a failed lookup, not a negative answer.
const isAutoPinIneligible = (error) =>
  isReleaseRegistryError(error) &&
  error.details?.verificationError !== true &&
  ['release_not_found', 'release_not_selectable', 'release_capability_unhandled'].includes(
    error.code,
  );

const BLOCKS_TABLE = () => process.env.BLOCKS_TABLE;
const ORCHESTRATOR_FN = () => process.env.V2_ORCHESTRATOR_FUNCTION;
const DURABLE_EXECUTION_TIMEOUT_SECONDS = () =>
  Number(process.env.DURABLE_EXECUTION_TIMEOUT_SECONDS || 31622400);
// The AgentCore stage-executor runtime — used for the manual derive backfill
// (POST .../derive). Same ARN + session-id convention as the orchestrator.
const AGENTCORE_RUNTIME_ARN = () => process.env.AGENTCORE_RUNTIME_ARN || '';
const SOURCE_CONTROL_FN = () => process.env.SOURCE_CONTROL_FUNCTION || '';
// Compose report uploads land here (presigned PUT) and are read back at
// compose dispatch. Key shape: compose-reports/<intentId>/<uuid>.json.
const ARTIFACTS_BUCKET = () => process.env.ARTIFACTS_BUCKET || '';
const AIDLC_REPO_REF = () => process.env.AIDLC_REPO_REF || '';
// Write switch for issue #482 release pinning. Off by default: new intents keep
// resolving methodology from the SYSTEM rows until an operator opts in. Reading
// an already-stamped intent is NOT gated — an existing pin must stay honoured
// even if the switch is turned back off.
const AIDLC_RELEASE_PINNING = () => process.env.AIDLC_RELEASE_PINNING || 'off';
const attachmentCleanup = createAttachmentCleanupService({
  s3,
  store,
  bucket: ARTIFACTS_BUCKET(),
});
const attachmentEventKey = /^intent-attachments\/staging\/([^/]+)\/([^.]+)(\.[a-z0-9]+)$/i;
const ATTACHMENT_PROMOTION_CAS_ATTEMPTS = 4;

// The grant plus the sandbox policy the runtime applies to a DRAFT.
const prepareInvocationAgentAuth = (request) =>
  prepareAgentInvocation({ ...request, legacyExecution: true }, { ssm });

// Null unless the deployment enabled engine data: Terraform wires this
// Lambda's GATEWAY_GRANT_KEY_ID only then.
const gatewayGrantIssuer = gatewayGrantIssuerFromEnv();
const {
  issueSyncGatewayGrant,
  relaunchWithoutPendingGrants,
  retireExecutionGrants,
  retireExecutionGrantsOrRefuse,
  retirePendingGrantsOrRefuse,
} = createGrantRetirement({ ddb, store, logger, issueGatewayGrant: gatewayGrantIssuer });

const withCurrentAnswerAttachments = async (meta) =>
  meta.answerAttachments?.length
    ? {
        ...meta,
        answerAttachments: currentAnswerAttachments(
          meta,
          await store.getApprovalGuidanceRecords(meta.executionId),
        ),
      }
    : meta;

const loadAttachmentPromotion = async (intentId, attachmentId, key) => {
  let meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta) return null;
  meta = await attachmentCleanup.retryPendingDeletions(meta);
  meta = await withCurrentAnswerAttachments(meta);

  // Delayed S3 events must still be able to consume their reservation. Expiry
  // limits allocation and Start, not the backend's durable upload record.
  const pending = Array.isArray(meta.pendingAttachmentUploads) ? meta.pendingAttachmentUploads : [];
  const allocation = pending.find(
    (attachment) => attachment.attachmentId === attachmentId && attachment.s3Key === key,
  );
  if (!allocation) return null;
  const gate = allocation.humanTaskId
    ? await store.getHumanTask(intentId, allocation.humanTaskId, { consistentRead: true })
    : null;
  if (allocation.humanTaskId) {
    if (
      gate?.status !== 'pending' ||
      (gate.orchestratorRunId ?? null) !== allocation.orchestratorRunId
    )
      return null;
  } else if (meta.status !== 'DRAFT') {
    throw new Error(`Attachment upload arrived after intent ${intentId} left DRAFT`);
  }
  const descriptor = validateAttachmentDescriptor(allocation);
  if (!descriptor.value) return null;
  const current = Array.isArray(meta.attachments) ? meta.attachments : [];
  return { meta, pending, allocation, gate, descriptor: descriptor.value, current };
};

const verifyAttachmentUpload = async (allocation, eventVersionId) => {
  const head = await s3.send(
    new HeadObjectCommand({
      Bucket: ARTIFACTS_BUCKET(),
      Key: allocation.s3Key,
      ...(eventVersionId ? { VersionId: eventVersionId } : {}),
    }),
  );
  if (
    head.ContentType?.toLowerCase().split(';')[0] !== allocation.mimeType ||
    head.ContentLength !== allocation.size ||
    !head.VersionId
  ) {
    throw new Error(`Attachment upload did not match reservation: ${allocation.s3Key}`);
  }
  return { versionId: head.VersionId };
};

const validateAttachmentPromotionCapacity = ({ meta, pending, allocation, gate }) => {
  if (!gate) return;
  // A delayed event can outlive its reservation and the user can have
  // allocated more files meanwhile. Recheck before committing its bytes.
  const capacityError = attachmentCapacityError(
    {
      ...meta,
      pendingAttachmentUploads: pending.filter(
        (entry) => entry.attachmentId !== allocation.attachmentId,
      ),
    },
    [allocation],
  );
  if (capacityError) throw new Error(capacityError);
};

const copyAttachmentUpload = async (intentId, { allocation, descriptor, gate }, source) => {
  const committedKey = attachmentCommittedKey(
    intentId,
    allocation.attachmentId,
    descriptor.extension,
  );
  const copy = await s3.send(
    new CopyObjectCommand({
      Bucket: ARTIFACTS_BUCKET(),
      Key: committedKey,
      CopySource: `${ARTIFACTS_BUCKET()}/${allocation.s3Key}?versionId=${encodeURIComponent(source.versionId)}`,
    }),
  );
  if (!copy.VersionId)
    throw new Error(`Attachment promotion was not versioned: ${allocation.s3Key}`);
  return {
    attachmentId: allocation.attachmentId,
    filename: allocation.filename,
    mimeType: allocation.mimeType,
    size: allocation.size,
    s3Key: committedKey,
    s3VersionId: copy.VersionId,
    uploadedBy: allocation.uploadedBy ?? null,
    uploadedByName: allocation.uploadedByName ?? null,
    uploadedAt: new Date().toISOString(),
    ...(allocation.source ? { source: allocation.source } : {}),
    ...(gate
      ? { humanTaskId: gate.humanTaskId, questionIndex: allocation.questionIndex ?? null }
      : {}),
  };
};

const saveAttachmentPromotion = (
  intentId,
  { meta, allocation, gate, current, pending },
  committed,
) =>
  store.updateExecution({
    executionId: intentId,
    ...(gate
      ? {
          ifOrchestratorRunId: allocation.orchestratorRunId,
          answerAttachments: meta.answerAttachments ?? [],
          pendingGateAttachments: [...(meta.pendingGateAttachments ?? []), committed],
          additionalWrites: [pendingGateCheck(intentId, gate.humanTaskId)],
        }
      : { fromStatus: 'DRAFT', attachments: [...current, committed] }),
    ifAttachmentRevision: Number(meta.attachmentRevision ?? 0),
    pendingAttachmentUploads: pending.filter(
      (attachment) => attachment.attachmentId !== allocation.attachmentId,
    ),
  });

const deleteAttachmentStagingVersion = (key, versionId) =>
  s3
    .send(
      new DeleteObjectCommand({
        Bucket: ARTIFACTS_BUCKET(),
        Key: key,
        VersionId: versionId,
      }),
    )
    .catch((error) => logger.error('Attachment staging cleanup failed', error, { key }));

// Finalizes a browser upload after S3 emits Object Created. Each retry reloads
// the reservation and gate; every copy uses the same verified staging version.
// A revision conflict rolls back only the losing copy before retrying.
const ingestAttachmentUpload = async (event) => {
  const key = event.detail.object.key;
  const match = attachmentEventKey.exec(key);
  if (!match) return;
  const [, intentId, attachmentId] = match;
  const eventVersionId = event.detail.object['version-id'];
  let source;

  for (let attempt = 0; attempt < ATTACHMENT_PROMOTION_CAS_ATTEMPTS; attempt += 1) {
    const promotion = await loadAttachmentPromotion(intentId, attachmentId, key);
    if (!promotion) return;
    source ??= await verifyAttachmentUpload(promotion.allocation, eventVersionId);
    validateAttachmentPromotionCapacity(promotion);
    if (promotion.current.some((attachment) => attachment.attachmentId === attachmentId)) {
      await deleteAttachmentStagingVersion(key, source.versionId);
      return;
    }

    const committed = await copyAttachmentUpload(intentId, promotion, source);
    try {
      await saveAttachmentPromotion(intentId, promotion, committed);
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      await s3.send(
        new DeleteObjectCommand({
          Bucket: ARTIFACTS_BUCKET(),
          Key: committed.s3Key,
          VersionId: committed.s3VersionId,
        }),
      );
      if (attempt + 1 === ATTACHMENT_PROMOTION_CAS_ATTEMPTS) throw error;
      continue;
    }
    await broadcastToIntentChannel(intentId, {
      action: 'intent.attachments',
      intentId,
      projectId: promotion.meta.projectId,
    }).catch(() => {});
    await deleteAttachmentStagingVersion(key, source.versionId);
    return;
  }
};
const composeReportPrefix = (intentId) => `compose-reports/${intentId}/`;
const signTrackerUpload = createTrackerUploadSigner();
const trackerAttachmentImporter = createTrackerAttachmentImporter({
  store,
  s3,
  bucket: ARTIFACTS_BUCKET(),
  ingest: ingestAttachmentUpload,
  uploadUrl: (key) => signTrackerUpload(ARTIFACTS_BUCKET(), key),
  invokeTracker: async (input) => {
    if (!process.env.TRACKERS_FUNCTION) throw new Error('Tracker import is not configured');
    const result = await lambdaClient.send(
      new InvokeCommand({
        FunctionName: process.env.TRACKERS_FUNCTION,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify(input)),
      }),
    );
    if (result.FunctionError) throw new Error('Tracker import failed');
    return parseLambdaPayload(result.Payload);
  },
});
// Session ids (main, compose, lane) come from shared/runtime-session-ids.js.
// Composer one-shots run in a THROWAWAY session keyed by the compose id — see
// the compose dispatch below for the field incident this avoids.
const runtimeSessionIdFor = intentSessionIdFor;

// The stock scope a compose should be grounded in: the recorded base of a
// composed grid, or the scope of a selection that names one directly. A
// customization with NO recorded base has none — its `scope` is a display label
// that names no SCOPE block, so grounding the composer in it would describe a
// scope that does not exist and invite a proposal the draft write then refuses.
const composePolicyScope = (meta) => meta.policyScope ?? (meta.composedGrid ? null : meta.scope);
// `signal` ends the wait for the answer; the invoked function is not stopped.
const invokeSourceControl = async (input, { signal } = {}) => {
  if (!SOURCE_CONTROL_FN()) {
    throw Object.assign(new Error('Source-control service is not configured'), {
      code: 'SOURCE_CONTROL_NOT_CONFIGURED',
    });
  }
  const result = await lambdaClient.send(
    new InvokeCommand({
      FunctionName: SOURCE_CONTROL_FN(),
      InvocationType: 'RequestResponse',
      Payload: Buffer.from(JSON.stringify(input)),
    }),
    { abortSignal: signal },
  );
  if (result.FunctionError) {
    throw Object.assign(new Error('Source-control service invocation failed'), {
      code: 'SOURCE_CONTROL_SERVICE_FAILED',
    });
  }
  return parseLambdaPayload(result.Payload);
};

const sourceControlOperation = async ({
  projectId,
  provider,
  repo,
  operation,
  args = {},
  signal,
}) => {
  const response = await invokeSourceControl(
    { action: 'operate', projectId, provider, repo, operation, args },
    { signal },
  );
  if (!response?.ok) {
    throw Object.assign(new Error('Source-control operation failed'), {
      code: response?.code || 'SOURCE_CONTROL_OPERATION_FAILED',
    });
  }
  return response.result;
};

const validateSourceControlForLaunch = async (meta) => {
  if ((meta.repos ?? []).length === 0) return { ready: true, repositories: [] };
  const result = await invokeSourceControl({
    action: 'validate-project',
    projectId: meta.projectId,
  });
  if (!result || result.ok === false) {
    throw Object.assign(new Error('Source-control validation failed'), {
      code: result?.code || 'SOURCE_CONTROL_SERVICE_FAILED',
    });
  }
  return result;
};

const sourceControlNotReadyResponse = (response, validation, projectId) => {
  const blocked = (validation?.repositories ?? []).filter((repo) => !repo.ready);
  logger.error('source control not ready', {
    projectId,
    reasonCodes: [...new Set(blocked.map((repo) => repo.code).filter(Boolean))].join(','),
  });
  return response(409, {
    error: 'Source control setup required',
    code: 'SOURCE_CONTROL_NOT_READY',
    repositories: blocked,
  });
};

const sourceControlLaunchGuard = async (meta, response) => {
  try {
    const validation = await validateSourceControlForLaunch(meta);
    return validation.ready
      ? null
      : sourceControlNotReadyResponse(response, validation, meta.projectId);
  } catch (error) {
    logger.error('Source-control launch validation failed', error);
    return response(503, {
      error: 'Source-control validation is temporarily unavailable',
      code: 'SOURCE_CONTROL_VALIDATION_FAILED',
    });
  }
};

const isSelectableReviewComment = (comment) => {
  const author = String(comment?.user?.login ?? '').toLowerCase();
  return (
    comment &&
    !comment.bot &&
    !comment.system &&
    !author.includes('ai-dlc') &&
    typeof comment.body === 'string' &&
    comment.body.trim().length > 0
  );
};

const reviewCommentKey = (comment) =>
  `${comment.repository}\u0000${comment.id}\u0000${comment.version}`;

const feedbackBatchId = (comments) =>
  createHash('sha256')
    .update(comments.map(reviewCommentKey).toSorted().join('\n'))
    .digest('hex')
    .slice(0, 24);

// Best-effort: stop the intent's live AgentCore session(s) so a relaunch
// (rewind) starts a FRESH microVM instead of re-attaching a live one. Field
// incident: an image redeploy does NOT kill/migrate a live session — the
// rewound run kept executing on the pre-fix image ("zombie session") until it
// idled out. The persistent /mnt/workspace mount survives the stop and is
// re-attached by session id, so no checkout/conversation state is lost.
// Never throws: an already-stopped/never-started session must not block the
// caller (same tolerance as the orchestrator's stopRuntimeSession).
const stopRuntimeSessions = async (
  intentId,
  meta,
  { sectionIndexes = [], unitSlugs = [] } = {},
) => {
  const target = runtimeTargetInput(meta, AGENTCORE_RUNTIME_ARN());
  if (!target.agentRuntimeArn) return;
  const ids = [runtimeSessionIdFor(intentId)];
  for (const idx of sectionIndexes) {
    for (const slug of unitSlugs) ids.push(laneSessionIdFor(intentId, idx, slug));
  }
  // stop, not release: cancel/rewind/relaunch keep the workspace so the next
  // launch re-attaches it — see the retention policy in shared/runtime-session.js.
  await stopSessions({ client: agentcore, target, sessionIds: ids });
};
// SSM path of the Admin GLOBAL per-CLI model defaults (written by the agents
// lambda's PUT /agents/settings). Merged UNDER the project selection at create so
// the model precedence is project > global(admin) > agentBlock > env, matching
// what the project-settings UI advertises. Empty prefix disables the merge.
const AGENT_SETTINGS_SSM_PREFIX = () => process.env.AGENT_SETTINGS_SSM_PREFIX || '';
const DEFAULT_WORKFLOW_ID = 'aidlc-v2';
// Branch a started intent runs on: aidlc/<title-slug> — derived from the human
// title (falling back to the prompt) so the branch is recognizable in git and
// PR UIs instead of an opaque UUID. Only single hyphens are emitted: `--` is
// reserved as the unit-lane separator (v2-orchestrator/section.js appends
// `--s<k>-unit-<slug>`, and the git providers list `<branch>--task-*` refs).
const slugForBranch = (text) =>
  String(text || '')
    .slice(0, 200) // slug is cut to 60 anyway; don't regex a whole prompt
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip diacritics: "café" -> "cafe"
    .replace(/[^a-z0-9]+/g, '-') // any other run becomes a single hyphen
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');

// `taken` = branch names already claimed by the project's other intents. On a
// slug collision a short id suffix keeps the branch unique; a title that
// yields no slug (e.g. all emoji) falls back to the short id alone.
const branchForIntent = ({ title, prompt, intentId, taken = new Set() }) => {
  const shortId = String(intentId).replace(/-/g, '').slice(0, 8);
  const slug = slugForBranch(title) || slugForBranch(prompt) || shortId;
  const candidate = `aidlc/${slug}`;
  return taken.has(candidate) ? `${candidate}-${shortId}` : candidate;
};

// The single base branch and the per-repository map go through the same
// normalization: surrounding whitespace is not part of a branch name.
const normalizeBaseBranch = (value) => (typeof value === 'string' ? value.trim() : value);

// Per-repo base-branch override, e.g. { "acme/api": "develop" }. A project can
// hold multiple repos (primary + secondaries), and each may want to branch off
// a DIFFERENT ref (a hotfix repo tracking `release`, a docs repo tracking
// `main`, …) — so this is a map, not a single string. Any repo omitted from
// the map falls back to the legacy single `baseBranch` (if the caller sent
// one), then to that repo's own actual default branch (resolved lazily by the
// checkout/PR steps — never hardcoded here). Returns `{ value: null }` when
// there is nothing to override; `{ error }` on a malformed or out-of-scope
// input so the caller gets a 400 instead of a silently-ignored typo.
const validateBaseBranches = (input, repos) => {
  if (input === undefined || input === null) return { value: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'baseBranches must be an object of { repoUrl: branchName }' };
  }
  const repoSet = new Set(repos ?? []);
  const out = {};
  for (const [repoUrl, branchName] of Object.entries(input)) {
    if (!repoSet.has(repoUrl)) {
      return { error: `baseBranches references a repo not on this project: ${repoUrl}` };
    }
    if (typeof branchName !== 'string' || !branchName.trim()) {
      return { error: `baseBranches.${repoUrl} must be a non-empty branch name` };
    }
    if (!isGitBranchName(branchName.trim())) {
      return { error: `baseBranches.${repoUrl} is not a valid branch name` };
    }
    out[repoUrl] = branchName.trim();
  }
  return { value: Object.keys(out).length ? out : null };
};

// A name `git check-ref-format --branch` accepts, capped at 200 characters.
// Base branches come from the code host's branch list, so any name git allows
// must pass (`feature/#42`, `release+1.2`, non-ASCII); what git refuses is
// also what would reach it as an option or revision: a leading `-`, `..`,
// `@{`, whitespace, control characters and `~^:?*[\`, plus the path rules
// (no empty component, no component that starts with `.` or ends with
// `.lock`, no trailing `.`). Stricter than git only for `@` alone (read as
// HEAD) and non-ASCII whitespace.
const isGitBranchName = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 200 &&
  value !== '@' &&
  value !== 'HEAD' &&
  !value.startsWith('-') &&
  !value.includes('..') &&
  !value.includes('@{') &&
  !/[\p{Cc}\s~^:?*[\\]/u.test(value) &&
  !value.endsWith('.') &&
  value.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));

// A caller-chosen working branch is also pushed and used as the prefix of the
// unit-lane branches `<branch>--s<k>-unit-<slug>`, so it is held to a plain
// charset (`[A-Za-z0-9._/-]`), no `refs/` spelling, and no `--` or trailing
// `-`, which would collide with those lane branches.
const isSafeIntentBranch = (value) =>
  isGitBranchName(value) &&
  GIT_REF_PATTERN.test(value) &&
  !value.startsWith('refs/') &&
  !value.includes('--') &&
  !value.endsWith('-');

// The 400 body for a create request whose working branch or single base
// branch is not usable, or null. Both create paths (platform and native) call
// it before anything is written; per-repository bases are checked by
// validateBaseBranches.
const newIntentBranchError = (data) => {
  if (data.baseBranch && !isGitBranchName(normalizeBaseBranch(data.baseBranch))) {
    return { error: 'baseBranch is not a valid branch name' };
  }
  if (data.branch && !isSafeIntentBranch(data.branch)) {
    return { error: 'branch is not a valid branch name' };
  }
  return null;
};

const getConnection = async () => {
  const host = process.env.NEPTUNE_ENDPOINT;
  const port = process.env.GREMLIN_PORT ?? '8182';
  const protocol = process.env.GREMLIN_PROTOCOL ?? 'wss';
  const credentials = await fromNodeProviderChain()();
  credentials.region = process.env.AWS_REGION ?? 'us-east-1';
  const { url, headers } = getUrlAndHeaders(host, port, credentials, '/gremlin', protocol);
  return new DriverRemoteConnection(url, { headers });
};

// Model pricing (READ path). Prices live in SSM (`${prefix}/model-pricing`, the
// table the agents lambda builds from the AWS Price List API — this lambda
// never calls Pricing, so it needs no extra SDK client). There is no built-in
// price: until the table exists cost is reported as unavailable (`priced:
// false`), and the next read picks the table up. Best-effort: a failure never
// breaks the intent GET.
const MODEL_PRICING_SSM_PREFIX = () => process.env.AGENT_SETTINGS_SSM_PREFIX || '';
const PRICING_TTL_MS = 15 * 60 * 1000; // re-read SSM at most every 15 minutes
const PRICING_RETRY_MS = 60 * 1000; // wait this long after a failed read
let cachedPricing = null; // { resolver, nextReadAt }

// The stored table, or null when the parameter is missing or does not hold a
// table of the current format. Throws when SSM could not be read.
const loadPricingTable = async () => {
  const prefix = MODEL_PRICING_SSM_PREFIX();
  if (!prefix) return null;
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: `${prefix}/model-pricing` }));
    return parsePriceTable(res.Parameter?.Value ?? '');
  } catch (error) {
    if (error?.name === 'ParameterNotFound') return null;
    throw error;
  }
};

// A read that succeeds is the truth: a table prices, and a missing, unreadable
// or old-format parameter prices nothing (it is not cached, so the first
// refresh after a deployment shows up on the next read). A read that FAILS says
// nothing about the table: the resolver of the last successful read keeps being
// used, the read is retried after PRICING_RETRY_MS, and with nothing read yet
// cost is unavailable.
const getPriceResolver = async () => {
  if (cachedPricing && Date.now() < cachedPricing.nextReadAt) return cachedPricing.resolver;
  let table;
  try {
    table = await loadPricingTable();
  } catch (error) {
    logger.warn('[pricing] price table read failed; keeping the last one read', {
      error: error?.message,
    });
    cachedPricing = {
      resolver: cachedPricing?.resolver ?? makePriceResolver(null),
      nextReadAt: Date.now() + PRICING_RETRY_MS,
    };
    return cachedPricing.resolver;
  }
  const resolver = makePriceResolver(table);
  cachedPricing = table ? { resolver, nextReadAt: Date.now() + PRICING_TTL_MS } : null;
  return resolver;
};

// Realtime scope-token secret (shared with the discussions lambda + Yjs server).
let cachedSecret;
const getSecret = async () => {
  if (process.env.REALTIME_DOC_SECRET) return process.env.REALTIME_DOC_SECRET;
  if (cachedSecret) return cachedSecret;
  const paramName = process.env.REALTIME_SECRET_PARAM;
  if (!paramName) throw new Error('REALTIME_SECRET_PARAM is not configured');
  const result = await ssm.send(new GetParameterCommand({ Name: paramName, WithDecryption: true }));
  cachedSecret = result.Parameter?.Value;
  if (!cachedSecret) throw new Error('Realtime secret SSM parameter is empty');
  return cachedSecret;
};

const getVal = (vertexMap, key) => {
  const v = vertexMap?.get?.(key) ?? vertexMap?.[key];
  return Array.isArray(v) ? v[0] : v;
};

const safeJsonParse = (value, fallback = null) => {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const getResponder = (event) => {
  const claims = event?.requestContext?.authorizer?.claims || {};
  return {
    sub: claims.sub || '',
    displayName: claims['custom:display_name'] || claims.name || claims.email || claims.sub || '',
    email: claims.email || null,
  };
};

const answerText = (answer) => {
  if (answer == null) return 'answered';
  if (typeof answer === 'string') return answer;
  if (Array.isArray(answer?.answers)) {
    const parts = answer.answers
      .map(
        (a) => a.freeText || (Array.isArray(a.selectedOptions) ? a.selectedOptions.join(', ') : ''),
      )
      .filter(Boolean);
    return parts.join('; ') || 'answered';
  }
  return 'answered';
};

const questionText = (questionsJson) => {
  try {
    const parsed = JSON.parse(questionsJson ?? '[]');
    const first = Array.isArray(parsed) ? parsed[0]?.text : null;
    return first ? String(first) : 'question';
  } catch {
    return 'question';
  }
};

// ── Project / repo reads (mirror lambda/projects shapes) ──

// Read the Admin GLOBAL per-CLI model defaults from SSM (written by the agents
// lambda). Best-effort: a missing prefix / param / parse error yields {} so an
// intent still starts (the agent-block override + env default still steer it).
const fetchGlobalCliModels = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return {};
  try {
    const res = await ssm.send(
      new GetParameterCommand({ Name: `${prefix}/cli-models`, WithDecryption: true }),
    );
    return parseCliModels(res.Parameter?.Value || '{}');
  } catch {
    return {};
  }
};

// Read the Admin GLOBAL tier-model config from SSM (written by the agents
// lambda): per-agent-tier model rows + the fallback/quorum rows. Same
// best-effort contract as the flat map above.
const fetchGlobalTierModels = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return {};
  try {
    const res = await ssm.send(
      new GetParameterCommand({ Name: `${prefix}/tier-models`, WithDecryption: true }),
    );
    return parseTierModels(res.Parameter?.Value || '{}');
  } catch {
    return {};
  }
};

// Read the Admin global custom MCP servers (raw JSON string) from SSM (written
// by the agents lambda). Merged UNDER the project's custom MCP servers at
// intent create (project wins by name). Creation is best-effort; launch preflight
// fails on read errors so an outage cannot silently remove global servers.
const fetchGlobalCustomMcpServers = async ({ failOnReadError = false } = {}) => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return '{}';
  try {
    const res = await ssm.send(
      new GetParameterCommand({ Name: `${prefix}/custom-mcp-servers`, WithDecryption: true }),
    );
    if (failOnReadError && typeof res?.Parameter?.Value !== 'string') {
      throw new Error('Global MCP settings response is missing its value');
    }
    return res.Parameter?.Value || '{}';
  } catch (error) {
    if (failOnReadError && error?.name !== 'ParameterNotFound') throw error;
    return '{}';
  }
};

// Check before starting/stopping sessions or resetting work. A first start uses
// current settings; a relaunch keeps its pinned config unless it is no longer
// valid. Repair an invalid snapshot from current settings so "correct and retry"
// works for existing intents too. Only the launch CAS persists the replacement.
const prepareMcpLaunch = async (g, meta) => {
  const pinned = meta.mcpServersByTier ?? {
    global: {},
    project: meta.customMcpServers ?? {},
  };
  // gateway_only: a snapshot with direct MCP servers can never be dispatched.
  // It is re-read like an invalid one, so removing the servers and retrying
  // repairs the intent; servers that are still configured refuse the launch.
  const gatewayOnly = gatewayOnlyMcp();
  if (
    meta.status !== 'DRAFT' &&
    !(gatewayOnly && hasDirectMcpServers(pinned)) &&
    ['global', 'project'].every((tier) => validateMcpServers(pinned[tier] ?? {}).valid)
  ) {
    return { update: {} };
  }
  let rawGlobal;
  let project;
  try {
    [rawGlobal, project] = await Promise.all([
      fetchGlobalCustomMcpServers({ failOnReadError: true }),
      g.V().has('Project', 'id', meta.projectId).valueMap('custom_mcp_servers').next(),
    ]);
    if (project.done) throw new Error('Project not found');
  } catch (error) {
    logger.error(error);
    return {
      statusCode: 503,
      error: {
        code: 'mcp_settings_unavailable',
        error: 'Cannot start the runtime: MCP settings could not be loaded. Retry later.',
      },
    };
  }
  const mcpServersByTier = {};
  for (const [tier, raw] of Object.entries({
    global: rawGlobal,
    project: getVal(project.value, 'custom_mcp_servers') || '{}',
  })) {
    const validation = validateMcpServersJson(raw);
    if (!validation.valid) {
      const fields = validation.issues.map(({ path }) => path || '<root>').join(', ');
      const httpsHint = validation.issues.some(({ code }) => code === 'https_required')
        ? ' Remote MCP URLs must use https://.'
        : '';
      const settings = tier === 'global' ? 'Platform Admin settings' : 'Space Settings';
      return {
        statusCode: 400,
        error: {
          code: 'mcp_config_error',
          error:
            `Cannot start the runtime: invalid ${tier} MCP configuration at ${fields}.${httpsHint} ` +
            `Correct your MCP servers in ${settings}, then retry.`,
        },
      };
    }
    mcpServersByTier[tier] = JSON.parse(raw);
  }
  if (gatewayOnly && hasDirectMcpServers(mcpServersByTier)) {
    return {
      statusCode: 400,
      error: {
        code: RUNTIME_MCP_GATEWAY_ONLY,
        error: `Cannot start the runtime: ${RUNTIME_MCP_GATEWAY_ONLY_MESSAGE}`,
      },
    };
  }
  // Keep explicit empty maps: null would reactivate legacy customMcpServers in
  // the orchestrator when the user removed every server to repair the intent.
  return { update: { mcpServersByTier } };
};

// Read the Admin derive-time graph enrichment mode ('off'|'llm') from SSM
// (written by the agents lambda). Snapshotted onto the execution META row at
// intent create so a toggle flip needs no redeploy and never changes a run
// mid-flight. Best-effort: any failure or unknown value yields 'off'.
const fetchDeriveEnrichment = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return 'off';
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: `${prefix}/derive-enrichment` }));
    return res.Parameter?.Value === 'llm' ? 'llm' : 'off';
  } catch {
    return 'off';
  }
};

// Read the Admin platform stage-skipping toggle ('enabled'|'disabled') from
// SSM (written by the agents lambda). The project vertex may override it
// ('stage_skipping': default|enabled|disabled); the EFFECTIVE value (see
// shared/stage-skip.js) is snapshotted onto the execution META row at create.
// Fail-safe: any failure or unknown value yields 'disabled'.
const fetchPlatformStageSkipping = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return 'disabled';
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: `${prefix}/stage-skipping` }));
    return res.Parameter?.Value === 'enabled' ? 'enabled' : 'disabled';
  } catch {
    return 'disabled';
  }
};

// Read the platform PR strategy. Fail-safe to intent-pr: an unavailable or
// malformed setting must never expose the more complex integration workflow.
const fetchPlatformPrStrategy = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return 'intent-pr';
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: `${prefix}/pr-strategy` }));
    return normalizePlatformPrStrategy(res.Parameter?.Value);
  } catch {
    return 'intent-pr';
  }
};

// Read the platform lane sync policy (shared/lane-sync-policy.js). Fail-safe
// to none: an unavailable setting leaves lanes as they are until merge-back.
const fetchPlatformLaneSyncPolicy = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return 'none';
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: `${prefix}/lane-sync-policy` }));
    return normalizePlatformLaneSyncPolicy(res.Parameter?.Value);
  } catch (error) {
    logger.warn('lane sync policy unreadable; snapshotting none', { error: error?.message });
    return 'none';
  }
};

// Read the Admin compose-LLM-bypass toggle. When 'enabled' (the default), a
// CLEAN deterministic keyword match answers a front compose without any LLM
// call; 'disabled' forces every compose through the composer agent. Fail-open
// to 'enabled' — the bypass is the cheap, deterministic path.
const fetchComposeLlmBypass = async () => {
  const prefix = AGENT_SETTINGS_SSM_PREFIX();
  if (!prefix) return 'enabled';
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: `${prefix}/compose-llm-bypass` }));
    return res.Parameter?.Value === 'disabled' ? 'disabled' : 'enabled';
  } catch {
    return 'enabled';
  }
};

// Map a COMPOSE# row (composer session) to the wire shape.
const mapCompose = (c) => ({
  composeId: c.composeId,
  mode: c.mode,
  state: c.state,
  source: c.source ?? null,
  requestedBy: c.requestedBy ?? null,
  requestedByName: c.requestedByName ?? null,
  instructions: c.instructions ?? null,
  reportKey: c.reportKey ?? null,
  proposal: c.proposal ?? null,
  validation: c.validation ?? null,
  // The scope whose authored settings this proposal was validated against, and
  // that scope's authored defaults, so Apply normalises the accepted values
  // against the same authored map the validation used. Omitted for a proposal
  // that resolved none.
  ...(c.settingsScope ? { settingsScope: c.settingsScope } : {}),
  ...(c.settingsAuthored ? { settingsAuthored: c.settingsAuthored } : {}),
  failureReason: c.failureReason ?? null,
  createdAt: c.createdAt ?? null,
  updatedAt: c.updatedAt ?? null,
  completedAt: c.completedAt ?? null,
});

// Parse a raw JSON string into a name-keyed server OBJECT (refs-only). Non-object
// / unparseable input → {}. Used to snapshot each MCP tier separately.
const parseServerMap = (raw) => {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

// Read the v2 project's run config (workflow pin, repos, park-release). Scope is
// NOT a project property — it is chosen per-intent at create time.
// Returns null when the project doesn't exist or isn't a v2 project.
const fetchProjectConfig = async (g, projectId) => {
  const res = await g.V().has('Project', 'id', projectId).valueMap(true).next();
  if (res.done) return null;
  const v = res.value;
  if ((getVal(v, 'kind') || 'v1') !== 'v2') return null;
  const repoRows = await g
    .V()
    .has('Project', 'id', projectId)
    .out('HAS_REPO')
    .hasLabel('Repository')
    .order()
    .by(__.coalesce(__.values('added_at'), __.constant('')))
    .project('url', 'role', 'provider')
    .by('url')
    .by(__.coalesce(__.values('role'), __.constant('unknown')))
    .by(__.coalesce(__.values('provider'), __.constant('github')))
    .toList();
  const repos = repoRows.map((r) => r.get('url'));
  // Primary first so init-ws clones it as the working repo.
  const primary = repoRows.find((r) => r.get('role') === 'primary')?.get('url');
  const ordered = primary ? [primary, ...repos.filter((u) => u !== primary)] : repos;
  const repoProviders = Object.fromEntries(
    repoRows.map((row) => [row.get('url'), row.get('provider') || 'github']),
  );
  // Tracker bindings — used to validate an optional kick-off source (the intent
  // can only cite a tracker the project is actually bound to).
  const trackerRes = await g
    .V()
    .has('Project', 'id', projectId)
    .flatMap(projectTrackersFoldStep())
    .next();
  const trackers = (trackerRes.value ?? []).map(mapBinding);
  const rawVersion = getVal(v, 'workflow_version');
  // Snapshot the EFFECTIVE per-CLI model selection onto the intent so the run is
  // reproducible: the project's choice wins per CLI, the Admin global default
  // fills the gaps (project > global). run-stage's resolver then applies
  // cliModels[cli] first, so the runtime precedence is project > global >
  // agentBlock override > env default — matching what the settings UI advertises.
  const globalCliModels = await fetchGlobalCliModels();
  const cliModels = mergeCliModels(getVal(v, 'cli_models'), globalCliModels);
  // Tier-model config, merged the same way (project row/CLI wins, global fills
  // the gaps) and snapshotted alongside: maps each agent's tier to a model per
  // CLI plus the fallback and Quorum rows. See shared/tier-models.js.
  const globalTierModels = await fetchGlobalTierModels();
  const tierModels = mergeTierModels(getVal(v, 'tier_models'), globalTierModels);
  // Custom MCP servers: keep the Admin GLOBAL set and the PROJECT set as TWO
  // SEPARATE name-keyed maps (do NOT pre-merge). Each holds only `${VAR}`
  // references (no secret values). Carrying the tiers apart lets the runtime
  // resolve each tier's secrets against its own SSM prefix (tenant isolation) and
  // merge only AFTER resolution (project wins by name). Custom rules are
  // project-scope only (metadata carries the s3Key the runtime fetches).
  const globalCustomMcp = await fetchGlobalCustomMcpServers();
  const mcpServersByTier = {
    global: parseServerMap(globalCustomMcp),
    project: parseServerMap(getVal(v, 'custom_mcp_servers')),
  };
  const hasMcpServers =
    Object.keys(mcpServersByTier.global).length > 0 ||
    Object.keys(mcpServersByTier.project).length > 0;
  let customRules = [];
  try {
    const parsed = JSON.parse(getVal(v, 'custom_rules') || '[]');
    if (Array.isArray(parsed)) customRules = parsed;
  } catch {
    customRules = [];
  }
  return {
    workflowId: getVal(v, 'workflow_id') || DEFAULT_WORKFLOW_ID,
    workflowVersion: rawVersion ? Number(rawVersion) : null,
    parkReleaseSeconds: Number(getVal(v, 'park_release_seconds') || 300),
    // Concurrency cap for parallel unit lanes (docs/v2-parallel.md WP5);
    // 0 = unbounded. `|| 0` is safe: 0 IS the default.
    maxParallelUnits: Number(getVal(v, 'max_parallel_units') || 0),
    // Project override. Missing is a legacy project and remains intent-pr;
    // new projects persist `default` explicitly.
    prStrategy: getVal(v, 'pr_strategy') || 'intent-pr',
    // Per-project stage-skipping override ('default'|'enabled'|'disabled');
    // 'default' inherits the platform SSM setting (shared/stage-skip.js).
    stageSkipping: getVal(v, 'stage_skipping') || 'default',
    // Per-project lane sync override ('default'|'none'|'before-stage').
    laneSyncPolicy: getVal(v, 'lane_sync_policy') || 'default',
    cliModels: Object.keys(cliModels).length ? cliModels : null,
    tierModels: Object.keys(tierModels).length ? tierModels : null,
    mcpServersByTier: hasMcpServers ? mcpServersByTier : null,
    customRules: customRules.length ? customRules : null,
    // Conversation language for agent prose (#784): the resolved
    // { tag, englishName, nativeName } the projects lambda stored, or null
    // (unset — no language instruction). Snapshotted onto the intent META at
    // create; later space edits do not retarget existing intents.
    conversationLanguage: parseStoredConversationLanguage(getVal(v, 'conversation_language')),
    environmentId: getVal(v, 'environment_id') || 'standard',
    repos: ordered,
    repoProviders,
    trackers,
    gitProvider: getVal(v, 'git_provider') || 'github',
    // null = each repo's actual default branch (resolved lazily downstream by
    // the checkout and PR/MR steps via the provider's getDefaultBranch — see
    // git-providers/{github,gitlab}.js). Do NOT hardcode 'main': a repo whose
    // default is `master`/`develop`/… must clone/PR against its own HEAD.
    baseBranch: null,
  };
};

// Resolve a workflow's current (latest) version from the blocks table META row.
// A `default`-tenant fork shadows the SYSTEM baseline; fall back to SYSTEM.
const resolveWorkflowVersion = async (workflowId) => {
  for (const tenant of ['default', 'SYSTEM']) {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: BLOCKS_TABLE(),
        Key: { pk: `WF#${tenant}#${workflowId}`, sk: 'META' },
      }),
    );
    if (Item?.version) return Number(Item.version);
  }
  return null;
};

// Read the intent's artifact subgraph (Intent --CONTAINS--> Artifact). Returns a
// compact snapshot for the IntentView. Empty when the intent hasn't started.
const readArtifactHeads = async (g, intentId, options) => {
  const rows = await readIntentArtifactEntries(g, intentId, options);
  const groups = new Map();
  for (const row of rows) {
    const key = artifactLogicalKeyFromRow(row, intentId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()]
    .map(([logicalKey, group]) => ({ logicalKey, group, head: selectCanonicalArtifact(group) }))
    .filter(({ head }) => head && !head.superseded_at)
    .map((entry) => ({
      ...entry,
      collaborationKey: artifactCollaborationKey(rows, intentId, entry.head),
    }));
};

const fetchArtifacts = async (g, intentId) =>
  (await readArtifactHeads(g, intentId)).map(({ group, head, collaborationKey }) =>
    mapArtifactHead(head, group.length - 1, collaborationKey),
  );

// Keep old and refreshed tabs in one room. Aliases and historical heads count
// toward ambiguity just as they do for API requests.
const artifactCollaborationKey = (rows, intentId, head) => {
  const logicalKey = artifactLogicalKeyFromRow(head, intentId);
  try {
    const group = resolveArtifactGroup(rows, intentId, head.id);
    if (group.length && artifactLogicalKeyFromRow(group[0], intentId) === logicalKey)
      return head.id;
  } catch (error) {
    if (error?.code !== 'ambiguous_artifact') throw error;
  }
  return logicalKey;
};

const mapArtifactHead = (row, legacyVersionCount = 0, collaborationKey) => ({
  id: row.id,
  contentKey: artifactLogicalKeyFromRow(row),
  collaborationKey,
  artifactType: row.artifact_type ?? null,
  title: row.title ?? null,
  createdByExecutionId: row.created_by_execution_id ?? null,
  createdByStageInstanceId: row.created_by_stage_instance_id ?? null,
  sectionIndex:
    row.section_index === undefined || row.section_index === '' ? null : Number(row.section_index),
  unitSlug: row.unit_slug || null,
  repository: row.repository || null,
  stageAttempt: Number(row.stage_attempt) || 0,
  generation: Math.max(1, Number(row.generation) || 1),
  collaborationEpoch: row.collaboration_epoch ?? null,
  editRevision: row.edit_revision ?? null,
  versionCount: Math.max(0, Number(row.version_count) || 0) + legacyVersionCount,
  aliases: artifactAliases(row),
  createdAt: row.created_at ?? null,
  staleSince: row.stale_since ?? null,
  staleReason: row.stale_reason ?? null,
  editedBy: row.edited_by ?? null,
  editedByName: row.edited_by_name ?? null,
  editedAt: row.edited_at ?? null,
  editOrigin: row.edit_origin ?? null,
  verifiedBy: row.verified_by ?? null,
  verifiedByName: row.verified_by_name ?? null,
  verifiedAt: row.verified_at ?? null,
  summaryGist: row.summary_gist ?? null,
  summaryClaims: safeJsonParse(row.summary_claims, []),
  enrichmentModel: row.enrichment_model ?? null,
  content: row.content ?? null,
});

const mapCheckpointArtifact = (row) =>
  mapArtifactHead(
    {
      ...row,
      id: row.artifact_id,
    },
    0,
  );

// The fan-in PR record(s), anchored Intent --HAS_PR--> PullRequest.
const fetchPullRequests = async (g, intentId) => {
  const rows = await g
    .V()
    .has('Intent', 'id', intentId)
    .out('HAS_PR')
    .hasLabel('PullRequest')
    .valueMap(true)
    .toList();
  return rows.map((vm) => ({
    id: getVal(vm, 'id'),
    repository: getVal(vm, 'repository') ?? null,
    prUrl: getVal(vm, 'pr_url') ?? null,
    prNumber: getVal(vm, 'pr_number') ?? null,
    branch: getVal(vm, 'branch') ?? null,
    baseBranch: getVal(vm, 'base_branch') ?? null,
    createdAt: getVal(vm, 'created_at') ?? null,
  }));
};

const fetchArtifactRow = async (g, intentId, artifactId) =>
  artifactRowFromEntries(
    await readIntentArtifactEntries(g, intentId, { withContent: false }),
    intentId,
    artifactId,
  );

// Resolve a logical address (or unambiguous authored id/alias) within the
// intent. Every edit response and job uses the canonical logical address,
// including requests from older tabs that still send authored ids.
const artifactRowFromEntries = (rows, intentId, artifactId) => {
  const row = selectCanonicalArtifact(resolveArtifactGroup(rows, intentId, artifactId));
  if (!row) return null;
  return {
    id: row.id,
    vertexId: row.vertexId,
    stageInstanceId: row.created_by_stage_instance_id ?? null,
    reference: artifactLogicalKeyFromRow(row, intentId),
    collaborationKey: artifactCollaborationKey(rows, intentId, row),
    artifactType: row.artifact_type ?? null,
    title: row.title ?? null,
    supersededAt: row.superseded_at ?? null,
    collaborationEpoch: row.collaboration_epoch ?? null,
    editRevision: row.edit_revision ?? null,
  };
};

const fetchInfluencedArtifacts = async (g, questionId) => {
  const rows = await g
    .V()
    .has('Question', 'id', questionId)
    .out('INFLUENCES')
    .hasLabel('Artifact')
    .valueMap(
      'id',
      'title',
      'intent_id',
      'artifact_logical_key',
      'section_index',
      'unit_slug',
      'created_by_stage_instance_id',
      'artifact_type',
      'collaborator',
    )
    .toList();
  return rows.map((r) => {
    const row = flattenVertexMap(r);
    return { id: row.id, title: row.title || row.id, contentKey: artifactLogicalKeyFromRow(row) };
  });
};

const syncAnsweredQuestionVertex = async ({ g, intentId, gate, answer, responder, answeredAt }) => {
  const exists = await g.V().has('Question', 'id', gate.humanTaskId).hasNext();
  if (!exists) return;
  await g
    .V()
    .has('Question', 'id', gate.humanTaskId)
    .property(cardinality.single, 'intent_id', intentId)
    .property(cardinality.single, 'stage_instance_id', gate.stageInstanceId ?? '')
    .property(cardinality.single, 'structured_answer', JSON.stringify(answer ?? null))
    .property(cardinality.single, 'answered_by', responder.sub)
    .property(cardinality.single, 'answered_by_name', responder.displayName)
    .property(cardinality.single, 'answered_at', answeredAt)
    .next();
};

const linkQuestionToStageArtifacts = async (g, intentId, gate) => {
  if (!gate.stageInstanceId) return;
  const artifactVertexIds = await g
    .V()
    .has('Intent', 'id', intentId)
    .out('CONTAINS')
    .hasLabel('Artifact')
    .has('created_by_stage_instance_id', gate.stageInstanceId)
    .has('intent_id', intentId)
    .id()
    .toList();
  for (const artifactVertexId of artifactVertexIds) {
    const exists = await g
      .V()
      .has('Question', 'id', gate.humanTaskId)
      .outE('INFLUENCES')
      .where(__.inV().hasId(artifactVertexId))
      .hasNext();
    if (!exists) {
      await g
        .V()
        .has('Question', 'id', gate.humanTaskId)
        .addE('INFLUENCES')
        .to(__.V(artifactVertexId))
        .next();
    }
  }
};

// Mirror a steering (course-correction) row as a Steering vertex hanging off the
// Intent anchor, so the knowledge graph shows WHY the run changed direction. A
// revision additionally gets a REVISES edge to the Question it corrects.
// Best-effort by design: the STEER row is the source of truth; a DRAFT-era
// intent (no Neptune anchor yet) simply skips the mirror.
const mirrorSteeringVertex = async ({ g, intentId, steer }) => {
  const anchored = await g.V().has('Intent', 'id', intentId).hasNext();
  if (!anchored) return;
  const exists = await g.V().has('Steering', 'id', steer.steerId).hasNext();
  if (!exists) {
    await g
      .addV('Steering')
      .property('id', steer.steerId)
      .property('intent_id', intentId)
      .property('kind', steer.kind)
      .property('message', steer.message ?? '')
      .property('target_gate_id', steer.targetGateId ?? '')
      .property('target_stage_id', steer.targetStageId ?? '')
      .property('created_by', steer.createdBy ?? '')
      .property('created_by_name', steer.createdByName ?? '')
      .property('created_at', steer.createdAt)
      .next();
    await g
      .V()
      .has('Intent', 'id', intentId)
      .addE('CONTAINS')
      .to(__.V().has('Steering', 'id', steer.steerId))
      .next();
  }
  if (steer.kind === 'revision' && steer.targetGateId) {
    const question = await g.V().has('Question', 'id', steer.targetGateId).hasNext();
    if (question) {
      const linked = await g
        .V()
        .has('Steering', 'id', steer.steerId)
        .outE('REVISES')
        .where(__.inV().has('Question', 'id', steer.targetGateId))
        .hasNext();
      if (!linked) {
        await g
          .V()
          .has('Steering', 'id', steer.steerId)
          .addE('REVISES')
          .to(__.V().has('Question', 'id', steer.targetGateId))
          .next();
      }
    }
  }
};

// The only `detail` fields a durable timeline event forwards to the browser.
// Round counters and a document reference: the rest of `detail` is verbatim
// agent text, authorization ids and sensor internals the feed must not leak.
const TIMELINE_DETAIL_NUMBERS = ['round', 'maxRounds'];

const timelineEventDetail = (detail) => {
  if (!detail || typeof detail !== 'object') return {};
  const picked = {};
  for (const key of TIMELINE_DETAIL_NUMBERS) {
    const value = Number(detail[key]);
    if (Number.isFinite(value)) picked[key] = value;
  }
  if (typeof detail.artifactId === 'string' && detail.artifactId.trim()) {
    picked.artifactId = detail.artifactId;
  }
  return Object.keys(picked).length > 0 ? { detail: picked } : {};
};

// Sensor `detail` as the detail DTO carries it. Coverage sensors record every
// artifact they checked (headings, consumes, counts) and script sensors their
// file provenance: megabytes on a long run, none of it rendered. Keep only the
// artifact entries that explain a failure (`reason`), in the fields the UI reads.
const sensorRunDetail = (detail) => {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return detail ?? null;
  const { artifacts, provenance: _provenance, ...rest } = detail;
  if (!Array.isArray(artifacts)) return artifacts === undefined ? rest : { ...rest, artifacts };
  return {
    ...rest,
    artifacts: artifacts
      .filter((a) => a && typeof a === 'object' && a.reason)
      .map((a) => ({ artifact: a.artifact, reason: a.reason, id: a.id ?? null })),
  };
};

const buildGateAnswerEvents = async (g, gates) => {
  const answered = gates.filter((gate) => gate.kind === 'question' && gate.answeredAt);
  const events = [];
  for (const gate of answered) {
    const artifacts = await fetchInfluencedArtifacts(g, gate.humanTaskId).catch(() => []);
    const who = gate.answeredByName || gate.answeredBy || 'Someone';
    const q = questionText(gate.questions);
    const a = answerText(gate.answer);
    events.push({
      eventId: `human-answer-${gate.humanTaskId}`,
      type: 'v2.question.answered',
      stageInstanceId: gate.stageInstanceId ?? null,
      actor: gate.answeredByName || gate.answeredBy || null,
      summary: `${who} answered "${q}" with "${a}"`,
      timestamp: gate.answeredAt,
      humanTaskId: gate.humanTaskId,
      questions: gate.questions ?? null,
      answer: gate.answer ?? null,
      attachments: gate.attachments ?? [],
      answeredBy: gate.answeredBy ?? null,
      answeredByName: gate.answeredByName ?? null,
      artifacts,
    });
  }
  return events;
};

// Normalize the optional tracker source the intent was kicked off from. Keeps
// only the provenance fields (the imported text already lives in `prompt`) and
// validates the binding against the project's actual tracker bindings so a
// client can't pin a fabricated source. Returns null when absent/invalid-shaped.
const normalizeSource = (raw, trackers) => {
  if (!raw || typeof raw !== 'object') return null;
  const bindingId = raw.bindingId;
  const resourceId = raw.resourceId;
  if (!bindingId || !resourceId) return null;
  const binding = (trackers ?? []).find((t) => t.id === bindingId);
  if (!binding) return null;
  return {
    bindingId,
    provider: binding.provider,
    instance: binding.instance ?? null,
    resourceType: raw.resourceType || 'issue',
    resourceId: String(resourceId),
    resourceUrl: raw.resourceUrl || null,
  };
};

// ── DTO assembly ──

const CREDENTIAL_FAILURE_CODES = [
  'credential_unavailable',
  'credential_invalid',
  'credential_quota_exhausted',
];

// New execution rows persist a structured failure. Older rows only have the
// concatenated failureReason string, so normalize those once at the API
// boundary instead of making every client parse backend wording.
const mapExecutionFailure = (meta) => {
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
      return {
        code,
        message: legacyReason.slice(markerIndex + marker.length),
      };
    }
  }
  return {
    code: /^[a-z][a-z0-9_]*$/.test(legacyReason) ? legacyReason : 'execution_failed',
    message: legacyReason,
  };
};

// Map a process-store META row to the wire shape the frontend consumes.
const mapIntent = (meta) => ({
  id: meta.intentId,
  executionId: meta.executionId,
  projectId: meta.projectId,
  title: meta.title ?? null,
  prompt: meta.prompt ?? null,
  draftRevision: meta.draftRevision ?? 0,
  // startedBy is the creator until Start replaces it with the run's starter.
  ...(meta.status === 'DRAFT' ? { draftCreatorId: meta.startedBy ?? null } : {}),
  ...(meta.configurationPending ? { configurationPending: true } : {}),
  ...(meta.configurationPending && meta.draftSetup ? { draftSetup: meta.draftSetup } : {}),
  status: meta.status,
  // Only a native intent carries `engine` and `primaryRepo`. OMITTED, not
  // nulled, for a platform intent, so its DTO stays byte-identical.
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
        // Display-only label from the allowlist; never persisted in the pin.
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
  // Set only while a recorded gate answer still needs its durable callback
  // completed — the frontend renders the Resume run action off this. The
  // callback id is run-control authority (whoever holds it can complete or fail
  // the parked run), so it stays in META and is never part of the DTO.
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
  // The stock scope a composed grid runs on, so a reopened draft resolves the
  // same policy and settings context the save verified. OMITTED, not nulled,
  // for every selection that names its scope directly — which is every intent
  // created before this field existed.
  ...(meta.policyScope ? { policyScope: meta.policyScope } : {}),
  // The per-intent AI-DLC settings: the OVERRIDES recorded for this intent, as
  // plain values. OMITTED, not nulled, for an intent that has none: every
  // unpinned, 2.3.3, 2.8.2 and 2.9.0 intent falls in that case, and their DTOs
  // stay byte-identical to what a deployed client already parses.
  ...(meta.aidlcSettings ? { aidlcSettings: meta.aidlcSettings } : {}),
  // Conversation language for agent prose (#784). OMITTED, not nulled, for an
  // intent that has none, so existing DTOs stay byte-identical.
  ...(meta.conversationLanguage ? { conversationLanguage: meta.conversationLanguage } : {}),
  source: meta.source ?? null,
  planWarnings: meta.planWarnings ?? null,
  attachments: executionAttachments(meta),
  attachmentRevision: Number(meta.attachmentRevision ?? 0),
  gateAttachmentsSupported: supportsGateAttachments(meta),
  createdAt: meta.startedAt ?? null,
  updatedAt: meta.updatedAt ?? null,
  completedAt: meta.completedAt ?? null,
  // Set when an orchestrator run claims the execution (cleared on relaunch).
  // Lets the client tell a long workspace initialization from a hand-off that
  // never reached an orchestrator.
  orchestratorStartedAt: meta.orchestratorStartedAt ?? null,
});

const NATIVE_EXPORT_HARNESSES = new Set(['claude', 'codex', 'kiro', 'kiro-ide', 'opencode']);
const NATIVE_EXPORT_BLOCKED_STATUSES = new Set(['DRAFT', 'CREATED']);
const NATIVE_EXPORT_REF_REQUIRED_STAGE_STATES = new Set([
  'SUCCEEDED',
  'FAILED',
  'RUNNING',
  'WAITING_FOR_HUMAN',
]);
const ACTIVE_UNIT_STATES = new Set([
  'RUNNING',
  'MERGING',
  'PR_DRAFT',
  'RECONCILING',
  'PR_READY',
  'ADDRESSING_FEEDBACK',
]);

// Parallel lane questions do not park execution-level META. Treat RUNNING as
// safely parked only when every active lane is waiting on a persisted human
// task and no sibling stage can still mutate the snapshot.
const isGloballyParkedForExport = (records) => {
  if (records?.meta?.status !== 'RUNNING') return true;
  const pendingStageIds = new Set(
    (records.humanTasks ?? [])
      .filter((task) => task.status === 'pending' && task.stageInstanceId)
      .map((task) => task.stageInstanceId),
  );
  const parkedStages = (records.stages ?? []).filter(
    (stage) => stage.state === 'WAITING_FOR_HUMAN' && pendingStageIds.has(stage.stageInstanceId),
  );
  if (parkedStages.length === 0) return false;
  if ((records.stages ?? []).some((stage) => stage.state === 'RUNNING')) return false;

  return (records.units ?? [])
    .filter((unit) => ACTIVE_UNIT_STATES.has(unit.state))
    .every(
      (unit) =>
        unit.state === 'RUNNING' &&
        parkedStages.some(
          (stage) =>
            stage.unitSlug === unit.slug &&
            Number(stage.sectionIndex) === Number(unit.sectionIndex),
        ),
    );
};

const exportRepositories = (meta) =>
  assignNativeRepositoryDirectories(
    (meta.repos ?? []).map((repository) => {
      const provider = meta.repoProviders?.[repository] || meta.gitProvider || 'github';
      return {
        id: repositoryId(repository),
        url: repositoryCloneUrl(repository, provider),
        branch: meta.branch || meta.baseBranches?.[repository] || meta.baseBranch || '',
      };
    }),
  );

const exportSnapshotToken = (projection) =>
  createHash('sha256')
    .update(
      canonicalJson({
        ...projection,
        artifacts: [...(projection.artifacts ?? [])].toSorted((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        ),
        stageRows: [...(projection.stageRows ?? [])].toSorted((a, b) =>
          String(a.stageInstanceId).localeCompare(String(b.stageInstanceId)),
        ),
        humanTasks: [...(projection.humanTasks ?? [])].toSorted((a, b) =>
          String(a.humanTaskId).localeCompare(String(b.humanTaskId)),
        ),
        unitRows: [...(projection.unitRows ?? [])].toSorted((a, b) =>
          String(a.slug).localeCompare(String(b.slug)),
        ),
      }),
    )
    .digest('hex');

/**
 * Which blocks in a resolved plan are user-edited methodology that native export
 * cannot reproduce.
 *
 * The library to classify against is whatever the intent actually resolves. For
 * a RELEASE-pinned intent that is the closure plus its explicit user-tenant
 * overlay pins — `listMergedBlocks` would instead read the live SYSTEM+default
 * catalogs, which the intent never touches. That mismatch is not cosmetic in
 * either direction: a user block in the live catalog that the release does not
 * use would be reported as a blocker for an export that is perfectly fine, and a
 * genuine overlay pin would be missed whenever the live `default` row was since
 * deleted.
 *
 * `releaseBlocksByType` maps each type (STAGE included) to the release's own
 * blocks by id, so a user block can be compared with the block it shadows. It
 * is null for an unpinned intent: the live SYSTEM rows are reseedable and are
 * not evidence of what the exported distribution contains.
 */
const loadClassificationBlocks = async (meta, types) => {
  if (!meta?.methodologyRelease) {
    return {
      blocksByType: Object.fromEntries(
        await Promise.all(
          types.map(async (type) => [type, await listMergedBlocks(ddb, BLOCKS_TABLE(), type)]),
        ),
      ),
      releaseBlocksByType: null,
    };
  }
  const closure = await loadReleaseClosure({
    s3,
    bucket: ARTIFACTS_BUCKET(),
    methodologyRelease: meta.methodologyRelease,
    ddb,
    tableName: BLOCKS_TABLE(),
  });
  const overlay = meta.methodologyPins ?? {};
  const blocksByType = Object.fromEntries(
    await Promise.all(
      types.map(async (type) => {
        const pins = Object.entries(overlay[type] ?? {}).filter(
          ([, pin]) => pin?.tenantId && pin.tenantId !== SYSTEM_TENANT,
        );
        const overlayBlocks = await Promise.all(
          pins.map(async ([blockId, pin]) => {
            const { Item } = await ddb.send(
              new GetCommand({
                TableName: BLOCKS_TABLE(),
                Key: {
                  pk: blockPk(pin.tenantId, type, blockId),
                  sk: versionSk(Number(pin.version)),
                },
              }),
            );
            // A pinned overlay row that has since been deleted is still
            // user-edited methodology as far as export compatibility goes, so it
            // must be reported rather than dropped.
            return Item ?? { blockId, id: blockId, tenantId: pin.tenantId, missing: true };
          }),
        );
        const byId = new Map(
          (closure.blocksByType?.[type] ?? []).map((block) => [block.blockId ?? block.id, block]),
        );
        for (const block of overlayBlocks) byId.set(block.blockId ?? block.id, block);
        return [type, [...byId.values()]];
      }),
    ),
  );
  const releaseBlocksByType = Object.fromEntries(
    [...new Set([...types, 'STAGE'])].map((type) => [
      type,
      new Map(
        (closure.blocksByType?.[type] ?? []).map((block) => [block.blockId ?? block.id, block]),
      ),
    ]),
  );
  return { blocksByType, releaseBlocksByType };
};

// The pinned row of a user-tenant stage a plan resolved, or a placeholder that
// never matches its release block when the row is gone or unversioned. The
// tenant is the placement's and the version is that of the stage block the plan
// resolved (`stageVersion`), so this reads the exact row the intent ran.
const loadPlanStageBlock = async (stage) => {
  const placeholder = {
    blockId: stage.stageId,
    id: stage.stageId,
    tenantId: stage.stageTenant,
    missing: true,
  };
  if (stage.stageVersion == null) return placeholder;
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: BLOCKS_TABLE(),
      Key: {
        pk: blockPk(stage.stageTenant, 'STAGE', stage.stageId),
        sk: versionSk(Number(stage.stageVersion)),
      },
    }),
  );
  return Item ?? placeholder;
};

const blockKey = (block) => block.blockId ?? block.id;
const isUserBlock = (block) => block.tenantId !== SYSTEM_TENANT;

/**
 * Classifies the user-tenant blocks of a resolved plan for native export.
 *
 * `incompatibleBlocks` is user-edited methodology the exported distribution
 * cannot reproduce. A user block that shadows a block of the intent's pinned
 * release with the same content is not edited (native-export-blocks.js); when
 * only its name differs it is listed in `renamedBlocks`, because the workspace
 * carries the release's name. An unpinned intent has no release to compare
 * with, so every user-tenant block it uses stays incompatible.
 */
const classifyNativeExportBlocks = async (plan, meta = null) => {
  const agentIds = new Set();
  const sensorIds = new Set();
  const ruleIds = new Set();
  for (const stage of plan.stages) {
    for (const id of [
      stage.agentRef,
      ...(stage.supportAgentRefs ?? []),
      stage.reviewer?.reviewerAgent,
    ]) {
      if (id && id !== 'orchestrator') agentIds.add(id);
    }
    for (const sensor of stage.sensors ?? []) sensorIds.add(sensor.sensorId);
    for (const id of [...(stage.rules?.universal ?? []), ...(stage.rules?.phase ?? [])]) {
      ruleIds.add(id);
    }
  }
  const {
    blocksByType: { AGENT: agents, SENSOR: sensors, RULE: rules, KNOWLEDGE: knowledge },
    releaseBlocksByType,
  } = await loadClassificationBlocks(meta, ['AGENT', 'SENSOR', 'RULE', 'KNOWLEDGE']);
  const userStages = [
    ...new Map(
      plan.stages
        .filter((stage) => stage.stageTenant && stage.stageTenant !== SYSTEM_TENANT)
        .map((stage) => [stage.stageId, stage]),
    ).values(),
  ];
  const stageBlocks = await Promise.all(
    userStages.map((stage) =>
      releaseBlocksByType
        ? loadPlanStageBlock(stage)
        : { blockId: stage.stageId, id: stage.stageId, tenantId: stage.stageTenant },
    ),
  );
  const candidates = [
    ...stageBlocks.map((block) => ['STAGE', block]),
    ...agents
      .filter((block) => isUserBlock(block) && agentIds.has(blockKey(block)))
      .map((block) => ['AGENT', block]),
    ...sensors
      .filter((block) => isUserBlock(block) && sensorIds.has(blockKey(block)))
      .map((block) => ['SENSOR', block]),
    ...rules
      .filter((block) => isUserBlock(block) && ruleIds.has(blockKey(block)))
      .map((block) => ['RULE', block]),
    ...knowledge
      .filter(
        (block) =>
          isUserBlock(block) && (block.agentRef === 'shared' || agentIds.has(block.agentRef)),
      )
      .map((block) => ['KNOWLEDGE', block]),
  ];
  const incompatibleBlocks = new Set();
  const renamedBlocks = new Set();
  for (const [type, block] of candidates) {
    const label = `${type}:${blockKey(block)}`;
    const releaseBlock = releaseBlocksByType?.[type]?.get(blockKey(block));
    if (!sameMethodologyContent(block, releaseBlock)) incompatibleBlocks.add(label);
    else if (renamedFromRelease(block, releaseBlock)) renamedBlocks.add(label);
  }
  return {
    incompatibleBlocks: [...incompatibleBlocks].toSorted(),
    renamedBlocks: [...renamedBlocks].toSorted(),
  };
};

const hasNonSystemMethodologyPins = (methodologyPins) =>
  Object.values(methodologyPins ?? {}).some((pins) =>
    Object.values(pins ?? {}).some((pin) => pin?.tenantId !== SYSTEM_TENANT),
  );

const userMethodologyPins = (methodologyPins) => {
  const pins = Object.fromEntries(
    Object.entries(methodologyPins ?? {})
      .map(([type, blocks]) => [
        type,
        Object.fromEntries(
          Object.entries(blocks ?? {}).filter(
            ([, pin]) => pin?.tenantId && pin.tenantId !== SYSTEM_TENANT,
          ),
        ),
      ])
      .filter(([, blocks]) => Object.keys(blocks).length > 0),
  );
  return Object.keys(pins).length ? pins : null;
};

const snapshotUserMethodologyPins = async (methodologyPins) => {
  const pins = userMethodologyPins(methodologyPins) ?? {};
  const scopePins = Object.fromEntries(
    (await listMergedBlocks(ddb, BLOCKS_TABLE(), 'SCOPE'))
      .filter(
        (block) =>
          block?.tenantId &&
          block.tenantId !== SYSTEM_TENANT &&
          Number.isInteger(Number(block.version)) &&
          Number(block.version) > 0,
      )
      .map((block) => [
        block.id ?? block.blockId,
        { tenantId: block.tenantId, version: Number(block.version) },
      ]),
  );
  if (Object.keys(scopePins).length) pins.SCOPE = scopePins;
  return Object.keys(pins).length ? pins : null;
};

// All reads for a created intent derive methodology from its stored snapshot.
const intentMethodology = createIntentMethodologyLoader({
  ddb,
  tableName: BLOCKS_TABLE,
  s3,
  bucket: ARTIFACTS_BUCKET,
});

const enforceStageRoles = async (projectId) =>
  (await readSpaceStageRoleEnforcement(ddb, projectId)).enforceStageRoles;

const stageForbidden = () =>
  Object.assign(new Error('You do not have permission for this stage.'), {
    code: 'STAGE_PERMISSION_DENIED',
  });

const requireStageIds = async (event, meta, stageIds) => {
  if (
    !(await mayActOnStages({
      ddb,
      s3,
      meta,
      stageIds,
      userId: getResponder(event).sub,
      action: 'decide',
    }))
  )
    throw stageForbidden();
};

const requireStageDecision = async (event, meta, intentId, stageInstances) => {
  const stages = await Promise.all(
    [...new Set(stageInstances)].map((id) =>
      id ? store.getStage(intentId, id, { consistentRead: true }) : null,
    ),
  );
  await requireStageIds(
    event,
    meta,
    stages.map((stage) => stage?.stageId),
  );
};

const requireArtifactStageDecision = async (event, meta, intentId, artifact) => {
  if (await enforceStageRoles(meta.projectId))
    await requireStageDecision(event, meta, intentId, [artifact.stageInstanceId]);
};

// Who may act on a gate: one member (the answer and edit routes), and every
// member the answer route would accept (the notifications of a pending gate).
const { mayActOnGate, whoMayActOnGate } = createGateAccess({
  ddb,
  s3,
  store,
  loadPlan: (meta) => intentMethodology.loadPlan(meta),
});

// The notifications of a gate a run parked on. The orchestrator publishes a
// notice to the event bus of the platform, and a rule of the bus hands it to
// this function (lambda/shared/gate-pending-notice.js).
let gateNotificationPublisher;
const gateNotifications = createGateNotifications({
  store,
  whoMayActOnGate,
  publish: (requests) => {
    gateNotificationPublisher ??= createNotificationPublisher({ eventBridge });
    return gateNotificationPublisher.publish(requests);
  },
});

// A restart retires the run and resets its stages: it must not happen under an
// open Quorum edit session (the session would stay attached to a run that no
// longer exists) nor while a stage is executing. Same answer, same codes, as
// the document edit routes.
const restartEditBlocked = async (intentId, meta, response) => {
  const reason = editBlockReason({ meta, quorumEdits: await store.listQuorumEdits(intentId) });
  if (!reason) return null;
  return response(409, {
    error:
      reason === 'execution_active'
        ? `Intent is ${meta.status} — wait for the stage to park or finish`
        : 'A Quorum edit is in progress for this intent — wait for it to finish (or reject its plan) first',
    code: reason,
  });
};

// A restart (rewind, recompose) retires the parked run: it supersedes every
// pending gate and discards the work in flight, besides resetting the stages it
// names. With stage roles enforced the caller must therefore be allowed to
// decide every stage it destroys, not only the stage it names: the stages
// being reset or reshaped (`stageIds`), the stages the run is executing or
// parked on, and the stage behind each pending gate. Records are read
// consistently so a gate raised a moment ago is not missed. When none of
// these names a stage, `fallbackStageIds` (resolved lazily) is checked
// instead, so the caller still needs a decision on some stage.
const requireRestartStageDecisions = async ({
  event,
  meta,
  intentId,
  role,
  stageIds = [],
  fallbackStageIds,
  gatesOnly = false,
}) => {
  const records = await store.getExecutionRecords(intentId, {
    includeOutputs: false,
    consistentRead: true,
  });
  if (!gatesOnly) {
    const live = (records.stages ?? [])
      .filter((row) => ['RUNNING', 'WAITING_FOR_HUMAN'].includes(row.state))
      .map((row) => row.stageId);
    let ids = [...new Set([...stageIds, ...live, meta.currentStage])].filter(Boolean);
    if (!ids.length && fallbackStageIds) ids = (await fallbackStageIds()).filter(Boolean);
    await requireStageIds(event, meta, ids);
  }
  const userId = getResponder(event).sub;
  for (const gate of records.humanTasks ?? []) {
    if (gate.status !== 'pending') continue;
    if (!(await mayActOnGate({ meta, intentId, gate, userId, role, action: 'decide' })))
      throw stageForbidden();
  }
};

// Internal Yjs invocation: the service supplies the verified subject, token scope and room name.
const stageDocumentPermissions = async (g, { sub, scope, docName }) => {
  const denied = { read: false, write: false, manage: false };
  const doc = parseStageDocument(docName);
  if (!doc?.target || scope !== `intent:${doc.intentId}` || !sub) return denied;
  const { kind, intentId } = doc;
  // The browser encodes the room into the WebSocket path; the Yjs service
  // forwards that encoded name unchanged.
  const target = decodeRoomTarget(doc.target);
  if (target === null) return denied;
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta) return denied;
  const role = await fetchMembershipRole(g, meta.projectId, sub);
  const permissions = spacePermissions(role);
  if (!permissions.read) return denied;
  const access = { ...permissions, spaceId: meta.projectId, write: false };
  let stageInstance;
  if (kind === 'artifact') {
    const epochMatch = /^(.+)-epoch-(legacy|[\da-f-]{36})$/i.exec(target);
    if (!epochMatch) return denied;
    const [, artifactId, epoch] = epochMatch;
    let artifact;
    try {
      artifact = await fetchArtifactRow(g, intentId, artifactId);
    } catch (error) {
      if (error?.code === 'ambiguous_artifact') return denied;
      throw error;
    }
    if (
      !artifact ||
      artifact.collaborationKey !== artifactId ||
      (artifact.collaborationEpoch ?? 'legacy') !== epoch
    )
      return denied;
    if (
      artifact.supersededAt ||
      editBlockReason({ meta, quorumEdits: await store.listQuorumEdits(intentId) })
    )
      return access;
    stageInstance = artifact.stageInstanceId;
  } else {
    const gate = await store.getHumanTask(intentId, target, { consistentRead: true });
    if (!gate) return denied;
    if (gate.status !== 'pending') return access;
    access.write =
      permissions.write &&
      (await mayActOnGate({ meta, intentId, gate, userId: sub, role, action: 'edit' }));
    return access;
  }
  if (!permissions.write) return access;
  if (!(await enforceStageRoles(meta.projectId))) return { ...access, write: true };
  const stage = stageInstance
    ? await store.getStage(intentId, stageInstance, { consistentRead: true })
    : null;
  access.write = await mayActOnStages({
    ddb,
    s3,
    meta,
    stageIds: [stage?.stageId],
    userId: sub,
    action: 'decide',
    membershipRole: role,
  });
  return access;
};

// Alternate encodings are different persisted rooms, so accept only the
// canonical spelling produced by encodeURIComponent.
const decodeRoomTarget = (value) => {
  try {
    const decoded = decodeURIComponent(value);
    return encodeURIComponent(decoded) === value ? decoded : null;
  } catch {
    return null;
  }
};

// API Gateway decodes query strings but hands a path parameter over exactly as
// the client sent it. A malformed escape addresses nothing, so the raw value
// is left for the lookup to answer 404.
const decodePathParameter = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const methodologyRefsMatch = (planResult, expectedRef) => {
  const refs = planResult?.methodologySourceRefs ?? [];
  return refs.length === 1 && refs[0] === expectedRef;
};

// Prefer the normal DynamoDB workflow snapshot. If a SYSTEM reseed replaced
// those version keys, reconstruct the same plan from the intent's commit-pinned
// S3 catalog instead. Customer-edited methodology remains intentionally
// unsupported by native export and never falls back to the SYSTEM catalog.
const loadNativeExportPlan = async (meta) => {
  const options = {
    workflowId: meta.workflowId,
    workflowVersion: meta.workflowVersion,
    scope: meta.scope,
    ...(Array.isArray(meta.skipStageIds) && meta.skipStageIds.length
      ? { skipStageIds: meta.skipStageIds }
      : {}),
    ...(meta.composedGrid ? { composedGrid: meta.composedGrid } : {}),
    ...(meta.methodologyPins ? { methodologyPins: meta.methodologyPins } : {}),
  };
  let currentResult = null;
  let currentError = null;
  // A release-pinned intent already carries its complete immutable methodology,
  // so export resolves it directly and never touches the reseedable SYSTEM rows
  // or the legacy catalog rebuild below.
  if (meta.methodologyRelease) {
    return intentMethodology.loadPlan(meta);
  }
  try {
    currentResult = await loadExecutionPlan({
      ddb,
      tableName: BLOCKS_TABLE(),
      ...options,
    });
  } catch (error) {
    currentError = error;
  }

  const canUseCatalog = meta.aidlcRepoRef && !hasNonSystemMethodologyPins(meta.methodologyPins);
  if (
    currentResult?.valid &&
    currentResult.plan &&
    (!canUseCatalog || methodologyRefsMatch(currentResult, meta.aidlcRepoRef))
  ) {
    return currentResult;
  }
  if (!canUseCatalog) {
    if (currentError) throw currentError;
    return currentResult;
  }

  const catalog = await loadOrCreateMethodologyCatalog({
    s3,
    bucket: ARTIFACTS_BUCKET(),
    ref: meta.aidlcRepoRef,
  });
  return executionPlanFromMethodologyCatalog({
    catalog,
    workflowId: meta.workflowId,
    workflowVersion: meta.workflowVersion,
    scope: meta.scope,
    skipStageIds: options.skipStageIds,
    composedGrid: options.composedGrid,
  });
};

// Map a QEDIT# row (Quorum-supported artifact edit session) to the wire shape.
const mapQuorumEdit = (q) => ({
  editId: q.editId,
  artifactId: q.artifactId,
  artifactType: q.artifactType ?? null,
  artifactTitle: q.artifactTitle ?? null,
  changeDescription: q.changeDescription ?? null,
  state: q.state,
  plan: q.plan ?? null,
  requestedBy: q.requestedBy ?? null,
  requestedByName: q.requestedByName ?? null,
  decidedBy: q.decidedBy ?? null,
  decidedByName: q.decidedByName ?? null,
  decidedAt: q.decidedAt ?? null,
  approvedArtifactIds: q.approvedArtifactIds ?? null,
  updatedArtifactIds: q.updatedArtifactIds ?? null,
  verifiedArtifactIds: q.verifiedArtifactIds ?? null,
  failedArtifactIds: q.failedArtifactIds ?? null,
  failureReason: q.failureReason ?? null,
  createdAt: q.createdAt ?? null,
  updatedAt: q.updatedAt ?? null,
  completedAt: q.completedAt ?? null,
});

// ── Routes of the stage engine ──
// What only a platform intent has: the stage actions, the correction of an
// answer, the edits of an artifact, the composer, the export of a workflow and
// its delivery. Each entry is a route of the handler below, by its method and
// its path below the intent as the API names it, with the words its refusal
// starts with, and whether the route is for platform admins alone. A route that
// a later change builds for a native intent leaves this list
// (docs/development/native-execution-plan.md).
const platformOnly = (method, path, action, { adminOnly = false } = {}) => ({
  method,
  path: new RegExp(`/intents/[^/]+${path.replaceAll(/\{\w+\}/g, '[^/]+')}$`),
  action,
  adminOnly,
});
const PLATFORM_ONLY_ROUTES = [
  platformOnly('POST', '/rewind', 'Restarting from a stage'),
  platformOnly('POST', '/repair', 'Repairing an execution'),
  platformOnly('POST', '/recompose', 'Reshaping the remaining stages'),
  platformOnly('POST', '/compose', 'Composing a workflow'),
  platformOnly('POST', '/compose-report-upload', 'Composing a workflow'),
  platformOnly('POST', '/gates/{humanTaskId}/revise', 'Revising an answer'),
  platformOnly('PUT', '/artifacts/{artifactId}/content', 'Editing an artifact'),
  platformOnly('POST', '/artifacts/{artifactId}/verify', 'Verifying an artifact'),
  platformOnly('POST', '/artifacts/{artifactId}/quorum-edit', 'A Quorum edit'),
  platformOnly('POST', '/quorum-edits/{editId}/decision', 'A Quorum edit'),
  platformOnly('GET', '/units/{sectionIndex}/{unitSlug}/feedback', 'Unit review feedback'),
  platformOnly('POST', '/units/{sectionIndex}/{unitSlug}/feedback', 'Unit review feedback'),
  platformOnly('POST', '/export', 'Exporting the workspace'),
  platformOnly('POST', '/derive', 'Deriving the knowledge graph', { adminOnly: true }),
  platformOnly('POST', '/delivery', 'Checking the delivery'),
];

// A native intent has no stage plan these routes could act on, and nothing
// would carry what they record into a turn of the coding CLI. It is refused
// before the route is entered, so the request is not read, nothing is written
// and neither a model nor the runtime is called for it, whatever the flag says.
// A platform intent passes, and so does an intent that is not there or belongs
// to another space: its route answers as it did.
const refusedForNative = async ({ event, projectId, intentId, response }) => {
  const route = PLATFORM_ONLY_ROUTES.find(
    ({ method, path }) => method === event.httpMethod && path.test(event.path ?? ''),
  );
  if (!route) return null;
  // A route for platform admins answers everybody else itself, as it did.
  if (route.adminOnly && requirePlatformAdmin(event)) return null;
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (meta?.projectId !== projectId || !isNativeExecution(meta)) return null;
  return response(409, notSupportedForNative(route.action));
};

// A route that starts, ends or deletes a run is refused while a lease holds the
// execution: a delivery in progress, or the cleanup of the branches of a run
// that ended.
const heldByLease = async ({ event, projectId, intentId, response }) => {
  const { httpMethod, path } = event;
  if (
    intentId &&
    (httpMethod === 'DELETE' ||
      (httpMethod === 'POST' && /\/(start|rewind|recompose|cancel|repair)$/.test(path ?? '')))
  ) {
    const current = await store.getExecution(intentId, { consistentRead: true });
    const held = (until) => current?.projectId === projectId && Date.parse(until) > Date.now();
    if (!path?.endsWith('/start') && held(current?.deliveryLeaseUntil)) {
      return response(409, {
        error: 'Delivery is in progress. Wait for it to finish before changing this execution.',
        code: 'delivery_in_progress',
      });
    }
    // The ended run's unused-branch cleanup holds it (store claimBranchCleanup):
    // a relaunch now could have a branch it re-created deleted.
    if (held(current?.branchCleanupLeaseUntil)) {
      return response(409, {
        error: "The run's unused branches are being cleaned up. Try again in a moment.",
        code: 'branch_cleanup_in_progress',
      });
    }
  }
  return null;
};

// ── Authorization ──
const authorize = async (g, projectId, sub, response) => {
  if (!sub) return { res: response(401, { error: 'Unauthorized' }) };
  const role = await fetchMembershipRole(g, projectId, sub);
  if (!role) return { res: response(403, { error: 'Not a project member' }) };
  return { role };
};

const authorizeUnitFeedback = async (event, meta, sectionIndex, unitSlug, response) => {
  if (!(await enforceStageRoles(meta.projectId))) return;
  const plan = await intentMethodology.loadPlan(meta);
  if (!plan.valid) return response(409, { error: 'The pinned workflow plan is unavailable' });
  const namespace = plan.plan.namespace ?? `${meta.workflowId}@${meta.workflowVersion}`;
  // The unit addresses comments in its last successfully completed stage.
  for (const stage of plan.plan.stages.toReversed()) {
    if (stage.parallelSection !== sectionIndex) continue;
    const id = planStageInstanceId(namespace, stage.stageId, unitSlug, sectionIndex);
    const row = await store.getStage(meta.executionId, id, { consistentRead: true });
    if (row?.state !== 'SUCCEEDED') continue;
    await requireStageIds(event, meta, [stage.stageId]);
    return;
  }
  return response(409, { error: 'No completed stage can address this feedback' });
};

// Authenticated unit-review selection. Provider comments are data only:
// no webhook/comment can launch an agent. GET refreshes selectable
// comments; POST persists a replay-safe batch that the durable lane claims.
const handleUnitReviewFeedback = async ({
  event,
  body,
  httpMethod,
  projectId,
  intentId,
  unitSlug,
  rawSectionIndex,
  response,
}) => {
  const sectionIndex = Number(rawSectionIndex);
  if (!Number.isInteger(sectionIndex) || sectionIndex < 0) {
    return response(400, { error: 'sectionIndex must be a non-negative integer' });
  }
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (meta.prStrategy !== 'pr-per-unit') {
    return response(409, { error: 'This intent does not use PR per unit' });
  }
  // A feedback revision rewrites the unit branch under a PR that must stay
  // unmergeable meanwhile (a draft). Refused durably, before any provider
  // call, for providers that have no drafts.
  const draftless = draftlessProviders(
    (meta.repos ?? []).map((repo) =>
      sharedRepoProvider(repo, meta.gitProvider, meta.repoProviders),
    ),
  );
  if (draftless.length) {
    return response(409, {
      error: `Feedback revisions need draft pull requests, which ${draftless.join(', ')} does not support`,
      code: 'PR_STRATEGY_UNSUPPORTED',
    });
  }
  const unit = await store.getUnit(intentId, sectionIndex, unitSlug);
  const activeUnitStates = new Set(['PR_DRAFT', 'RECONCILING', 'PR_READY', 'ADDRESSING_FEEDBACK']);
  if (!unit || !activeUnitStates.has(unit.state)) {
    return response(409, { error: 'The unit lane is not in active review' });
  }
  const prs = (await store.listUnitPrs(intentId, { sectionIndex, slug: unitSlug })).filter(
    (pr) => pr.state !== 'UNCHANGED' && pr.number != null,
  );
  if (prs.length === 0) {
    return response(409, { error: 'The unit lane has no review pull requests' });
  }
  if (httpMethod === 'POST') {
    const denied = await authorizeUnitFeedback(event, meta, sectionIndex, unitSlug, response);
    if (denied) return denied;
  }
  const fetched = [];
  for (const pr of prs) {
    const provider =
      pr.provider || meta.repoProviders?.[pr.repository] || meta.gitProvider || 'github';
    let comments;
    try {
      comments = await sourceControlOperation({
        projectId,
        provider,
        repo: pr.repository,
        operation: 'list-review-comments',
        args: { number: pr.number },
      });
    } catch (error) {
      logger.error('Review comment refresh failed', error);
      return response(error.code === 'SOURCE_CONTROL_NOT_READY' ? 409 : 502, {
        error:
          error.code === 'SOURCE_CONTROL_NOT_READY'
            ? 'Project source control setup is required'
            : 'Could not refresh review comments',
        code: error.code,
      });
    }
    const selectable = comments.filter(isSelectableReviewComment).map((comment) => ({
      ...comment,
      id: String(comment.id),
      repository: pr.repository,
      prNumber: pr.number,
    }));
    fetched.push(...selectable);
    await store
      .updateUnitPr({
        executionId: intentId,
        sectionIndex,
        slug: unitSlug,
        repository: pr.repository,
        fields: { commentCount: selectable.length },
      })
      .catch(() => {});
  }
  const comments = fetched.toSorted((a, b) =>
    String(a.createdAt).localeCompare(String(b.createdAt)),
  );
  if (httpMethod === 'GET') {
    const history = await store.listFeedbackBatches(intentId, {
      sectionIndex,
      slug: unitSlug,
    });
    const handled = new Set(
      history.flatMap((batch) => (batch.comments ?? []).map(reviewCommentKey)),
    );
    return response(200, {
      comments: comments.map((comment) => ({
        ...comment,
        previouslySelected: handled.has(reviewCommentKey(comment)),
      })),
    });
  }
  if (httpMethod === 'POST') {
    const data = body ? JSON.parse(body) : {};
    const selections = Array.isArray(data.comments) ? data.comments : [];
    if (selections.length < 1 || selections.length > 20) {
      return response(400, { error: 'Select between 1 and 20 comments' });
    }
    const requested = new Map(
      selections.map((selection) => [
        `${selection.repository}\u0000${String(selection.commentId)}`,
        selection,
      ]),
    );
    if (requested.size !== selections.length) {
      return response(400, { error: 'Duplicate comment selections are not allowed' });
    }
    const selected = comments.filter((comment) =>
      requested.has(`${comment.repository}\u0000${String(comment.id)}`),
    );
    if (selected.length !== requested.size) {
      return response(400, {
        error: 'One or more selected comments no longer exist or cannot be addressed',
      });
    }
    const bytes = Buffer.byteLength(JSON.stringify(selected), 'utf8');
    if (bytes > 32 * 1024) {
      return response(413, { error: 'Selected feedback exceeds 32 KiB' });
    }
    const history = await store.listFeedbackBatches(intentId, {
      sectionIndex,
      slug: unitSlug,
    });
    const prior = new Set(history.flatMap((batch) => (batch.comments ?? []).map(reviewCommentKey)));
    const repeated = selected.filter((comment) => prior.has(reviewCommentKey(comment)));
    if (repeated.length > 0) {
      return response(409, {
        error: 'Selected feedback has already been queued or handled',
        commentIds: repeated.map((comment) => comment.id),
      });
    }
    const responder = getResponder(event);
    const batchId = feedbackBatchId(selected);
    const created = await store.createFeedbackBatch({
      executionId: intentId,
      sectionIndex,
      slug: unitSlug,
      batchId,
      comments: selected,
      requestedBy: responder.sub,
      requestedByName: responder.displayName,
    });
    if (created.conflict) {
      return response(409, {
        error: 'Selected feedback has already been queued or handled',
      });
    }
    if (created.created) {
      const summary = `${responder.displayName || 'A project member'} queued ${selected.length} review comment(s) for unit ${unitSlug}`;
      await store
        .appendEvent({
          executionId: intentId,
          type: 'v2.feedback.queued',
          unitSlug,
          sectionIndex,
          actor: responder.displayName || responder.sub,
          summary,
        })
        .catch(() => {});
      await broadcastToIntentChannel(intentId, {
        action: 'agent.feedback',
        intentId,
        projectId,
        unitSlug,
        sectionIndex,
        state: 'QUEUED',
        summary,
      }).catch(() => {});
      const wait = await store.getUnit(intentId, sectionIndex, unitSlug).catch(() => null);
      if (wait?.prWaitCallbackId) {
        await wakeUnitPrWait(wait, {
          reason: 'queued_feedback',
          detail: { batchId, commentCount: selected.length },
        }).catch((error) => logger.error('Queued feedback PR-wait wake failed', error));
      }
    }
    return response(created.created ? 202 : 200, mapFeedbackBatch(created.item));
  }
  return response(405, { error: 'Method not allowed' });
};

// POST /projects/{projectId}/intents/{intentId}/export — materialize a
// native AI-DLC workspace snapshot and return a short-lived S3 download.
// RUNNING executions export their latest completed immutable checkpoint.
// Parked and terminal executions export current live state with a final
// consistency recheck so post-stage human edits are preserved.
const handleExportIntent = async ({ event, body, projectId, intentId, g, response }) => {
  const liveRecords = await store.getExecutionRecords(intentId, { includeOutputs: false });
  const liveMeta = liveRecords.meta;
  if (!liveMeta || liveMeta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (NATIVE_EXPORT_BLOCKED_STATUSES.has(liveMeta.status)) {
    return response(409, {
      error: 'The intent is not in an exportable state',
    });
  }
  const useLiveSnapshot = isGloballyParkedForExport(liveRecords);
  const checkpoint = useLiveSnapshot ? null : await store.getWorkflowCheckpoint(intentId);
  if (!useLiveSnapshot && !checkpoint) {
    return response(409, {
      error: 'No completed workflow checkpoint is available yet',
      code: 'export_checkpoint_unavailable',
    });
  }
  const records = checkpoint ? checkpointProjection(checkpoint) : liveRecords;
  const meta = records.meta;
  const data = body ? JSON.parse(body) : {};
  const harness = data.harness || meta.agentCli || 'kiro';
  if (!NATIVE_EXPORT_HARNESSES.has(harness)) {
    return response(400, { error: `Unsupported native AI-DLC harness: ${harness}` });
  }
  const refRequiredStages = (records.stages ?? []).filter((stage) =>
    NATIVE_EXPORT_REF_REQUIRED_STAGE_STATES.has(stage.state),
  );
  const executionRefsMatch = meta.aidlcRepoRef
    ? refRequiredStages.every((stage) => stage.aidlcRepoRef === meta.aidlcRepoRef)
    : new Set(refRequiredStages.map((stage) => stage.aidlcRepoRef).filter(Boolean)).size <= 1;
  if (!executionRefsMatch) {
    return response(409, {
      error:
        'This workflow has incomplete or mixed AI-DLC revision attribution and cannot be exported',
      code: 'export_mixed_aidlc_refs',
    });
  }
  const planResult = await loadNativeExportPlan(meta);
  if (!planResult.valid || !planResult.plan) {
    return response(409, {
      error: 'The workflow snapshot cannot be resolved for native export',
      errors: planResult.errors ?? [],
    });
  }
  const { incompatibleBlocks, renamedBlocks } = await classifyNativeExportBlocks(
    planResult.plan,
    meta,
  );
  if (incompatibleBlocks.length > 0) {
    return response(409, {
      error: 'The workflow uses edited methodology blocks that cannot yet be exported',
      code: 'export_edited_blocks',
      incompatibleBlocks,
    });
  }
  const stages = [
    ...planResult.plan.stages,
    ...(planResult.plan.skippedStages ?? []).map((stage) => ({ ...stage, excluded: true })),
  ];
  try {
    const artifactRows = checkpoint
      ? (
          await readCheckpointArtifactVersions({
            g,
            intentId,
            refs: checkpoint.artifactRefs ?? [],
          })
        ).map(mapCheckpointArtifact)
      : await fetchArtifacts(g, intentId);
    const customRules = checkpoint
      ? (checkpoint.customRuleRefs ?? [])
      : await pinCustomRuleVersions({
          s3,
          bucket: ARTIFACTS_BUCKET(),
          rules: meta.customRules ?? [],
        });
    const buildProjection = (projectionRecords, projectionArtifacts, projectionRules) => {
      const projectionMeta = projectionRecords.meta;
      const projectionStagesByInstance = new Map(
        (projectionRecords.stages ?? []).map((stage) => [stage.stageInstanceId, stage]),
      );
      return {
        intent: {
          intentId,
          projectId,
          title: projectionMeta.title,
          prompt: projectionMeta.prompt,
          scope: projectionMeta.scope,
          workflowId: projectionMeta.workflowId,
          workflowVersion: projectionMeta.workflowVersion,
          createdAt: projectionMeta.startedAt,
          branch: projectionMeta.branch,
          projectType: projectionMeta.projectType,
          customRules: projectionRules,
        },
        stages,
        stageRows: projectionRecords.stages ?? [],
        artifacts: projectionArtifacts.map((artifact) => {
          const producer = projectionStagesByInstance.get(artifact.createdByStageInstanceId);
          return {
            ...artifact,
            stageId: producer?.stageId ?? null,
            phase: producer?.phase ?? null,
            repository: artifact.repository ?? producer?.repository ?? null,
          };
        }),
        humanTasks: projectionRecords.humanTasks ?? [],
        repositories: exportRepositories(projectionMeta),
        unitPlan: projectionRecords.unitPlan,
        unitRows: projectionRecords.units ?? [],
      };
    };
    const projection = buildProjection(records, artifactRows, customRules);
    const initialSnapshotToken = checkpoint ? null : exportSnapshotToken(projection);
    const exportSource = await resolveNativeExportSource({
      meta,
      harness,
      deploymentRef: () => resolveAidlcRepoRef(AIDLC_REPO_REF()),
      readManifest: (args) => readReleaseManifest({ s3, bucket: ARTIFACTS_BUCKET(), ...args }),
      loadReleaseDistribution: (args) =>
        loadReleaseDistribution({ s3, bucket: ARTIFACTS_BUCKET(), ...args }),
    });
    if (!exportSource) {
      return response(409, {
        error:
          'This intent runs a custom AI-DLC release that ships no distribution for this harness and whose base AI-DLC version is unknown, so it cannot be exported',
        code: 'export_custom_release_base_unknown',
      });
    }
    const exported = await createNativeExport({
      s3,
      bucket: ARTIFACTS_BUCKET(),
      upstreamRef: exportSource.upstreamRef,
      harness,
      warnings: [
        ...exportSource.warnings,
        ...(renamedBlocks.length
          ? [
              `These library blocks match the AI-DLC release except for their names, so the workspace uses the release names: ${renamedBlocks.join(', ')}.`,
            ]
          : []),
      ],
      omitStagesNotInDistribution: exportSource.omitStagesNotInDistribution,
      preloadedDistribution: exportSource.preloadedDistribution,
      frontmatterProfile: exportSource.frontmatterProfile,
      projection,
      sourceCheckpoint: checkpoint
        ? {
            checkpointId: checkpoint.checkpointId,
            createdAt: checkpoint.createdAt,
            sourceStageInstanceId: checkpoint.sourceStageInstanceId ?? null,
          }
        : null,
      validateSnapshot: checkpoint
        ? null
        : async () => {
            const latestRecords = await store.getExecutionRecords(intentId, {
              includeOutputs: false,
            });
            if (
              !latestRecords.meta ||
              latestRecords.meta.projectId !== projectId ||
              NATIVE_EXPORT_BLOCKED_STATUSES.has(latestRecords.meta.status) ||
              !isGloballyParkedForExport(latestRecords)
            ) {
              return false;
            }
            const latestArtifacts = await fetchArtifacts(g, intentId);
            const latestRules = await pinCustomRuleVersions({
              s3,
              bucket: ARTIFACTS_BUCKET(),
              rules: latestRecords.meta.customRules ?? [],
            });
            return (
              exportSnapshotToken(buildProjection(latestRecords, latestArtifacts, latestRules)) ===
              initialSnapshotToken
            );
          },
    });
    const exporter = getResponder(event);
    await store
      .appendEvent({
        executionId: intentId,
        type: 'v2.execution.exported',
        actor: exporter.displayName || exporter.sub,
        summary: `${exporter.displayName || 'Someone'} exported the ${harness} native workspace (export ${exported.exportId})`,
      })
      .catch((err) => logger.error('Export event append failed', err));
    return response(201, exported);
  } catch (error) {
    logger.error('Native workflow export failed', error);
    if (error.code === 'export_snapshot_changed') {
      return response(409, {
        error: error.message,
        code: error.code,
      });
    }
    if (error.code === 'export_checkpoint_unavailable') {
      return response(409, {
        error: 'The latest completed checkpoint is incomplete or unavailable',
        code: error.code,
      });
    }
    // A configured AI-DLC ref that cannot be resolved is a deployment
    // misconfiguration; name it rather than blaming the workflow snapshot.
    if (/AI-DLC repository ref/.test(String(error.message ?? ''))) {
      return response(409, {
        error: 'The deployment AI-DLC repository ref is misconfigured',
        detail: error.message,
      });
    }
    // A transient upstream fetch failure is retryable and not the caller's
    // fault, so surface it as 502 rather than an un-exportable workflow.
    if (error.code === EXPORT_SOURCE_UNAVAILABLE) {
      return response(502, {
        error: 'The AI-DLC distribution source is temporarily unavailable',
        code: error.code,
        detail: error.message,
      });
    }
    // A server-side invariant violation (unset bucket/ref) is a deployment
    // bug the caller cannot fix -- surface it as 500.
    if (error.code === EXPORT_MISCONFIGURED) {
      return response(500, {
        error: 'The native workspace export is misconfigured',
        code: error.code,
        detail: error.message,
      });
    }
    // `native-export:`-prefixed errors are deterministic snapshot/distribution
    // incompatibilities the caller cannot retry away (409). Anything else is an
    // unexpected runtime failure (S3, bug) and must surface as 500 so it is not
    // mistaken for an un-exportable workflow.
    if (String(error.message ?? '').startsWith('native-export:')) {
      return response(409, {
        error: 'This workflow snapshot is not compatible with native AI-DLC export',
        code: 'export_snapshot_incompatible',
        detail: error.message,
      });
    }
    return response(500, {
      error: 'The native workspace export failed unexpectedly',
      detail: error.message,
    });
  }
};

// POST /projects/{projectId}/intents/{intentId}/realtime-token
const handleRealtimeToken = async ({ projectId, intentId, sub, response }) => {
  // Confirm the intent belongs to this project before minting an intent
  // scope (the caller is already a verified member of projectId).
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const scopes = [`intent:${intentId}`, `project:${projectId}`];
  const secret = await getSecret();
  const { token, exp } = signRealtimeToken({ sub, scopes }, secret);
  return response(200, { token, exp, scopes });
};

// ── Post-hoc artifact (document) editing ─────────────────────────────────
// Documents in Neptune stay editable after the stages that produced /
// consumed them ran. Every mutation records drift bookkeeping
// (shared/artifact-edit.js) and broadcasts a payload-blind reload hint on
// the intent channel (handlers refetch the detail DTO).

// Read-only artifact history. Archived versions are never returned by the
// normal intent DTO and never receive collaborative document ids.
const handleArtifactVersions = async ({ projectId, intentId, artifactId, g, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const history = await fetchArtifactHistory(g, intentId, artifactId);
  if (!history) return response(404, { error: 'Artifact not found' });
  const current = mapArtifactHead(history.head);
  return response(200, {
    artifactId: history.head.id,
    current: history.head.superseded_at
      ? null
      : {
          versionId: 'current',
          artifactId: history.head.id,
          generation: current.generation,
          artifactType: current.artifactType,
          title: current.title,
          stageInstanceId: current.createdByStageInstanceId,
          stageAttempt: current.stageAttempt,
          sectionIndex: current.sectionIndex,
          unitSlug: current.unitSlug,
          archivedAt: null,
          restartId: null,
          restartReason: null,
          actor: null,
          createdAt: current.createdAt,
          editedAt: current.editedAt,
          editedByName: current.editedByName,
          contentLength: Buffer.byteLength(String(current.content ?? ''), 'utf8'),
          contentType: 'text/markdown',
          contentHash: createHash('sha256')
            .update(String(current.content ?? ''))
            .digest('hex'),
          legacy: false,
          current: true,
        },
    versions: history.versions.map(({ summary }) => ({ ...summary, current: false })),
  });
};

const handleArtifactVersion = async ({
  projectId,
  intentId,
  artifactId,
  versionId,
  g,
  response,
}) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const history = await fetchArtifactHistory(g, intentId, artifactId);
  const archived = history?.versions.find(({ summary }) => summary.versionId === versionId);
  if (!archived) return response(404, { error: 'Artifact version not found' });
  return response(200, {
    ...archived.summary,
    current: false,
    content: archived.row.content ?? null,
    relationships: safeJsonParse(archived.row.relationships, []),
    editedBy: archived.row.edited_by ?? null,
    editOrigin: archived.row.edit_origin ?? null,
    verifiedBy: archived.row.verified_by ?? null,
    verifiedByName: archived.row.verified_by_name ?? null,
    verifiedAt: archived.row.verified_at ?? null,
  });
};

// GET .../artifacts/{artifactId}/impact — the pre-edit drift warning data:
// consuming stages (declared + actual reads), the transitive downstream
// closure, and whether editing is currently blocked.
const handleArtifactImpact = async ({ projectId, intentId, artifactId, g, response }) => {
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  if (!records.meta || records.meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const artifact = await fetchArtifactRow(g, intentId, artifactId);
  if (!artifact) return response(404, { error: 'Artifact not found' });
  // Declared-consumes evidence needs the resolved plan; degrade to graph +
  // read evidence when it cannot be resolved (never block the warning).
  let plan = null;
  try {
    const planResult = await intentMethodology.loadPlan(records.meta);
    plan = planResult.valid ? planResult.plan : null;
  } catch {
    plan = null;
  }
  return response(200, await buildArtifactImpact({ g, intentId, artifact, plan, records }));
};

// PUT .../artifacts/{artifactId}/content — the human "simple edit". Writes
// the new content + server-stamped edit provenance, marks the transitive
// downstream closure stale (drift), re-derives the graph projection for
// the edited document, and broadcasts a reload hint. Refused while an
// execution is active or a Quorum edit is in flight (racing the agent's
// own update_artifact — or a parked conversation resuming over stale
// in-memory context — is never safe).
const handleArtifactContentUpdate = async ({
  event,
  body,
  projectId,
  intentId,
  artifactId,
  g,
  response,
}) => {
  const data = body ? JSON.parse(body) : {};
  if (typeof data.content !== 'string' || !data.content.trim()) {
    return response(400, { error: 'content is required' });
  }
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  if (!records.meta || records.meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const blockReason = editBlockReason({
    meta: records.meta,
    quorumEdits: records.quorumEdits ?? [],
  });
  if (blockReason) {
    return response(409, {
      error:
        blockReason === 'execution_active'
          ? `Intent is ${records.meta.status} — wait for the stage to park or finish before editing artifacts`
          : 'A Quorum edit is in progress for this intent — wait for it to finish',
      code: blockReason,
    });
  }
  const artifact = await fetchArtifactRow(g, intentId, artifactId);
  if (!artifact) return response(404, { error: 'Artifact not found' });
  if (artifact.supersededAt) {
    return response(409, { error: 'Artifact is superseded — edit its replacement instead' });
  }
  if (
    data.collaborationEpoch !== undefined &&
    data.collaborationEpoch !== artifact.collaborationEpoch
  ) {
    return response(409, {
      error: 'Artifact content was replaced — reload before editing',
      code: 'artifact_replaced',
    });
  }
  await requireArtifactStageDecision(event, records.meta, intentId, artifact);
  const htmlRefusal = htmlArtifactRefusal(artifact.artifactType, data.content);
  if (htmlRefusal) return response(400, { error: htmlRefusal, code: 'html_not_allowed' });
  if (
    !Object.hasOwn(data, 'ifEditRevision') ||
    (data.ifEditRevision !== null && typeof data.ifEditRevision !== 'string') ||
    !Object.hasOwn(data, 'collaborationEpoch')
  ) {
    return response(428, {
      error: 'Read the edit state before saving',
      code: 'edit_precondition_required',
    });
  }
  const canonicalArtifactId = artifact.reference;
  const responder = getResponder(event);
  // Closure BEFORE the write (root is excluded by construction either way).
  const downstream = await fetchDownstreamClosure({
    g,
    intentId,
    artifactId: canonicalArtifactId,
  }).catch((err) => {
    logger.error('Downstream closure failed', err);
    return [];
  });
  let edit;
  try {
    edit = await applyArtifactEdit({
      g,
      intentId,
      artifactId: canonicalArtifactId,
      content: data.content,
      editedBy: responder.sub,
      editedByName: responder.displayName,
      origin: 'human',
      editRef: `human:${responder.sub}`,
      ifEditRevision: data.ifEditRevision,
      ifCollaborationEpoch: data.collaborationEpoch,
    });
  } catch (error) {
    if (error.code === 'edit_conflict')
      return response(409, { error: error.message, code: 'edit_conflict' });
    throw error;
  }
  const staleMarked = await markArtifactsStale({
    g,
    intentId,
    artifactIds: downstream.map((d) => d.id),
    reason: `edit:${canonicalArtifactId}:${edit.editedAt}`,
  }).catch((err) => {
    logger.error('Stale marking failed', err);
    return [];
  });
  // Mid-run edit (the run is parked WAITING on a gate): the parked CLI
  // conversation still holds the OLD document content. Record a steering
  // row so the next deterministic injection point (this gate's resume or
  // the next fresh stage start — docs/v2-steering.md) tells the agent to
  // re-read the edited document instead of trusting stale context.
  let steer = null;
  if (records.meta.status === 'WAITING') {
    steer = await store
      .createSteering({
        executionId: intentId,
        kind: 'artifact-edit',
        message: `The document "${artifact.title || canonicalArtifactId}" (artifact id: ${canonicalArtifactId}) was edited while this run was parked. Re-read it with get_artifact before continuing — its CURRENT content overrides anything you read earlier in this conversation.`,
        createdBy: responder.sub,
        createdByName: responder.displayName,
      })
      .catch((err) => {
        logger.error('Artifact-edit steering record failed', err);
        return null;
      });
    if (steer) {
      await mirrorSteeringVertex({ g, intentId, steer }).catch((err) =>
        logger.error('Steering graph mirror failed', err),
      );
    }
  }
  const summary = `${responder.displayName || 'Someone'} edited "${artifact.title || canonicalArtifactId}"${
    staleMarked.length
      ? ` — ${staleMarked.length} downstream artifact(s) marked possibly stale`
      : ''
  }`;
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.artifact.edited',
      actor: responder.displayName || responder.sub,
      summary,
    })
    .catch((err) => logger.error('Edit event append failed', err));
  await broadcastToIntentChannel(intentId, {
    action: 'agent.note',
    intentId,
    projectId,
    noteType: 'v2.artifact.edited',
    summary,
  });
  // Re-derive the fine-grained projection for the edited document so
  // sections/items/citations stay truthful. Best-effort — the canonical
  // content is already saved; a failed derive is picked up by the next
  // stage-exit derive or the admin backfill.
  let derived = false;
  let deriveGrantRetirement = 'retired';
  if (
    runtimeTargetInput(records.meta, AGENTCORE_RUNTIME_ARN()).agentRuntimeArn &&
    artifact.artifactType
  ) {
    // The edit is already saved; the derive's grant is retired once it
    // returns. A failed retirement that is recorded on META only logs (the
    // response stands); one that cannot even be recorded answers 503.
    let deriveGrant = null;
    try {
      const { agentCredentialGrant, agentSandbox } = await prepareInvocationAgentAuth({
        purpose: 'execution',
        projectId,
        executionId: intentId,
        credentialBinding: records.meta.credentialBinding,
        agentCli: records.meta.agentCli,
        runtimeCapabilities: records.meta.environment,
      });
      deriveGrant = await issueSyncGatewayGrant('derive-artifacts', { projectId, intentId });
      const res = await agentcore.send(
        new InvokeAgentRuntimeCommand({
          ...runtimeTargetInput(records.meta, AGENTCORE_RUNTIME_ARN()),
          runtimeSessionId: runtimeSessionIdFor(intentId),
          contentType: 'application/json',
          accept: 'application/json',
          payload: Buffer.from(
            JSON.stringify({
              command: 'derive-artifacts',
              projectId,
              intentId,
              executionId: intentId,
              artifactTypes: [artifact.artifactType],
              agentSandbox,
              enrichment: records.meta.deriveEnrichment === 'llm' ? 'llm' : 'off',
              ...(records.meta.agentCli ? { requestedCli: records.meta.agentCli } : {}),
              ...(records.meta.cliModels ? { cliModels: records.meta.cliModels } : {}),
              ...(records.meta.tierModels ? { tierModels: records.meta.tierModels } : {}),
              ...(agentCredentialGrant ? { agentCredentialGrant } : {}),
              ...deriveGrant.fields,
            }),
          ),
        }),
      );
      const text = res.response ? await res.response.transformToString() : '';
      derived = text ? JSON.parse(text).ok !== false : false;
    } catch (err) {
      logger.error('[artifact-edit] derive dispatch failed', err);
    } finally {
      if (deriveGrant) deriveGrantRetirement = await deriveGrant.retire();
    }
  }
  if (deriveGrantRetirement === 'unrecorded') return grantRetirementUnrecorded(response);
  return response(200, {
    artifactId: canonicalArtifactId,
    editedAt: edit.editedAt,
    staleMarked,
    derived,
    // Set when the run was parked: the correction the resumed agent will
    // receive at the next deterministic injection point.
    steering: steer ? mapSteering(steer) : null,
  });
};

// POST .../artifacts/{artifactId}/verify — clear the drift marker: a human
// reviewed the artifact against the upstream edit and judged it still
// valid. Metadata-only, so it is allowed regardless of run state.
const handleArtifactVerify = async ({
  event,
  body,
  projectId,
  intentId,
  artifactId,
  g,
  response,
}) => {
  const data = body ? JSON.parse(body) : {};
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const artifact = await fetchArtifactRow(g, intentId, artifactId);
  if (!artifact) return response(404, { error: 'Artifact not found' });
  await requireArtifactStageDecision(event, meta, intentId, artifact);
  if (artifact.supersededAt) {
    return response(409, { error: 'Artifact is superseded — verify its replacement instead' });
  }
  const responder = getResponder(event);
  const result = await verifyArtifact({
    g,
    intentId,
    artifactId: artifact.reference,
    verifiedBy: responder.sub,
    verifiedByName: responder.displayName,
    note: typeof data.note === 'string' ? data.note : '',
  });
  const summary = `${responder.displayName || 'Someone'} verified "${artifact.title || artifact.id}" against the upstream edit`;
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.artifact.verified',
      actor: responder.displayName || responder.sub,
      summary,
    })
    .catch((err) => logger.error('Verify event append failed', err));
  await broadcastToIntentChannel(intentId, {
    action: 'agent.note',
    intentId,
    projectId,
    noteType: 'v2.artifact.verified',
    summary,
  });
  return response(200, { artifactId: artifact.id, verifiedAt: result.verifiedAt });
};

// POST .../artifacts/{artifactId}/quorum-edit — start a Quorum-supported
// edit: the user describes the change; Quorum analyzes the downstream
// impact, proposes a per-artifact update plan (human-approved), then
// applies it. Driven by a durable orchestrator flow; this endpoint only
// records the request and hands off.
const handleArtifactQuorumEdit = async ({
  event,
  body,
  projectId,
  intentId,
  artifactId,
  g,
  response,
}) => {
  const data = body ? JSON.parse(body) : {};
  const changeDescription =
    typeof data.changeDescription === 'string' ? data.changeDescription.trim() : '';
  if (!changeDescription) {
    return response(400, { error: 'changeDescription is required' });
  }
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  if (!records.meta || records.meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const blockReason = editBlockReason({
    meta: records.meta,
    quorumEdits: records.quorumEdits ?? [],
  });
  if (blockReason) {
    return response(409, {
      error:
        blockReason === 'execution_active'
          ? `Intent is ${records.meta.status} — wait for the stage to park or finish before editing artifacts`
          : 'A Quorum edit is already in progress for this intent',
      code: blockReason,
    });
  }
  const artifact = await fetchArtifactRow(g, intentId, artifactId);
  if (!artifact) return response(404, { error: 'Artifact not found' });
  if (artifact.supersededAt) {
    return response(409, { error: 'Artifact is superseded — edit its replacement instead' });
  }
  await requireArtifactStageDecision(event, records.meta, intentId, artifact);
  if (!ORCHESTRATOR_FN()) {
    return response(500, { error: 'V2_ORCHESTRATOR_FUNCTION not configured' });
  }
  const responder = getResponder(event);
  const newEditId = `qe-${randomUUID()}`;
  const row = await store.createQuorumEdit({
    executionId: intentId,
    editId: newEditId,
    artifactId: artifact.reference,
    artifactType: artifact.artifactType,
    artifactTitle: artifact.title,
    changeDescription,
    requestedBy: responder.sub,
    requestedByName: responder.displayName,
  });
  const summary = `${responder.displayName || 'Someone'} asked Quorum to edit "${artifact.title || artifact.id}"`;
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.quorum_edit.requested',
      actor: responder.displayName || responder.sub,
      summary,
    })
    .catch((err) => logger.error('Quorum edit event append failed', err));
  await broadcastToIntentChannel(intentId, {
    action: 'agent.note',
    intentId,
    projectId,
    noteType: 'v2.quorum_edit.updated',
    summary,
  });
  try {
    await invokeOrchestrator({
      action: 'quorum-edit',
      intentId,
      executionId: intentId,
      editId: newEditId,
    });
  } catch (err) {
    // The hand-off never reached a live orchestrator — fail the session so
    // it doesn't strand in PLANNING (which would block future edits).
    await store
      .updateQuorumEdit({
        executionId: intentId,
        editId: newEditId,
        state: 'FAILED',
        fields: { failureReason: 'orchestrator_dispatch_failed', completedAt: true },
      })
      .catch(() => {});
    throw err;
  }
  return response(202, mapQuorumEdit(row));
};

// POST .../quorum-edits/{editId}/decision — approve or reject Quorum's
// update plan. Approve optionally narrows the plan to a subset of
// artifacts. CAS on AWAITING_APPROVAL (a double decision loses), then the
// suspended durable callback is completed — the same resume-by-callback
// pattern as gate answers.
const handleQuorumEditDecision = async ({
  event,
  body,
  projectId,
  intentId,
  editId,
  g,
  response,
}) => {
  const data = body ? JSON.parse(body) : {};
  const decision =
    data.decision === 'approve' ? 'approve' : data.decision === 'reject' ? 'reject' : null;
  if (!decision) {
    return response(400, { error: 'decision must be "approve" or "reject"' });
  }
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const edit = await store.getQuorumEdit(intentId, editId);
  if (!edit) return response(404, { error: 'Quorum edit not found' });
  if (edit.state !== 'AWAITING_APPROVAL' || !edit.callbackId) {
    return response(409, { error: `Quorum edit is ${edit.state}, not awaiting approval` });
  }
  // Applying the plan rewrites documents: never underneath a stage that is
  // executing (the document PUT is refused then too). Rejecting stays allowed
  // so an edit left open by an older relaunch can always be closed.
  if (decision === 'approve' && isExecutionActive(meta)) {
    return response(409, {
      error: `Intent is ${meta.status} — wait for the stage to park before approving the edit`,
      code: 'execution_active',
    });
  }
  const responder = getResponder(event);
  // Only plan items can be approved — a fabricated id is dropped, never
  // forwarded to the apply step.
  const planIds = (edit.plan?.items ?? []).map((i) => i.artifactId);
  const planIdSet = new Set(planIds);
  const approvedArtifactIds =
    decision === 'approve'
      ? Array.isArray(data.approvedArtifactIds)
        ? data.approvedArtifactIds.filter((id) => planIdSet.has(id))
        : planIds
      : [];
  if (await enforceStageRoles(projectId)) {
    const entries = await readIntentArtifactEntries(g, intentId);
    const targets = [...new Set([edit.artifactId, ...approvedArtifactIds])].map((id) =>
      artifactRowFromEntries(entries, intentId, id),
    );
    if (targets.some((artifact) => !artifact))
      return response(404, { error: 'A Quorum document was not found in this intent' });
    await requireStageDecision(
      event,
      meta,
      intentId,
      targets.map((artifact) => artifact?.stageInstanceId),
    );
  }
  const updated = await store.updateQuorumEdit({
    executionId: intentId,
    editId,
    state: decision === 'approve' ? 'APPLYING' : 'REJECTED',
    fromStates: ['AWAITING_APPROVAL'],
    fields: {
      decidedBy: responder.sub,
      decidedByName: responder.displayName,
      decidedAt: true,
      approvedArtifactIds,
      ...(decision === 'reject' ? { completedAt: true } : {}),
    },
  });
  if (!updated) {
    return response(409, { error: 'Quorum edit was already decided' });
  }
  // Wake the suspended orchestrator with the decision.
  await resumeDurableCallback(edit.callbackId, {
    decision,
    approvedArtifactIds,
    decidedBy: responder.sub,
    decidedByName: responder.displayName,
  });
  const summary = `${responder.displayName || 'Someone'} ${decision === 'approve' ? `approved Quorum's update plan (${approvedArtifactIds.length} artifact(s))` : "rejected Quorum's update plan"}`;
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.quorum_edit.decided',
      actor: responder.displayName || responder.sub,
      summary,
    })
    .catch((err) => logger.error('Quorum decision event append failed', err));
  await broadcastToIntentChannel(intentId, {
    action: 'agent.note',
    intentId,
    projectId,
    noteType: 'v2.quorum_edit.updated',
    summary,
  });
  return response(200, mapQuorumEdit(updated));
};

// Upper bounds on a saved draft: each text field, and the whole draft, which
// keeps the gate row well inside DynamoDB's item size limit.
const GATE_DRAFT_TEXT_MAX = 20_000;
const GATE_DRAFT_TOTAL_MAX = 100_000;
// Validate a draft against the gate's own questions. Like a submitted answer, an
// entry may carry text fields besides `selectedOptions` (`freeText` today); each
// is kept if it is text within the bound. Returns the draft to store, or an error.
const validGateDraft = (data, questionCount) => {
  const answers = data?.answers;
  if (!Array.isArray(answers) || answers.length !== questionCount) {
    return { error: `answers must list one entry for each of the ${questionCount} questions` };
  }
  const stored = [];
  for (const entry of answers) {
    const { selectedOptions, ...texts } = entry ?? {};
    if (
      !Array.isArray(selectedOptions) ||
      !selectedOptions.every((i) => Number.isInteger(i) && i >= 0)
    ) {
      return { error: 'selectedOptions must be a list of option indexes' };
    }
    const kept = { selectedOptions };
    for (const [field, value] of Object.entries(texts)) {
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string' || value.length > GATE_DRAFT_TEXT_MAX) {
        return { error: `${field} must be text of at most ${GATE_DRAFT_TEXT_MAX} characters` };
      }
      kept[field] = value;
    }
    stored.push(kept);
  }
  const agentNote = data.agentNote ?? '';
  if (typeof agentNote !== 'string' || agentNote.length > GATE_DRAFT_TEXT_MAX) {
    return { error: `agentNote must be text of at most ${GATE_DRAFT_TEXT_MAX} characters` };
  }
  const draft = { answers: stored, ...(agentNote ? { agentNote } : {}) };
  if (JSON.stringify(draft).length > GATE_DRAFT_TOTAL_MAX) {
    return { error: `The draft must be at most ${GATE_DRAFT_TOTAL_MAX} characters in total` };
  }
  return { draft };
};

// PUT /projects/{projectId}/intents/{intentId}/gates/{humanTaskId}/draft
// Saves the shared, unsubmitted answer to a pending question, so it is restored
// when the collaboration document is no longer held in memory. Anyone who may
// edit the answer may save it; submitting still needs the decision.
const handleGateDraft = async ({
  event,
  body,
  projectId,
  intentId,
  humanTaskId,
  role,
  response,
}) => {
  let data;
  try {
    data = body ? JSON.parse(body) : {};
  } catch {
    return response(400, { error: 'Invalid JSON body' });
  }
  const gate = await store.getHumanTask(intentId, humanTaskId);
  if (!gate) return response(404, { error: 'Gate not found' });
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  let questions;
  try {
    questions = gate.questions ? JSON.parse(gate.questions) : null;
  } catch {
    questions = null;
  }
  if (gate.kind !== 'question' || !Array.isArray(questions) || questions.length === 0) {
    return response(400, { error: 'Only questions have draft answers', code: 'gate_not_question' });
  }
  if (gate.status !== 'pending') {
    return response(409, { error: 'Gate already answered or not pending' });
  }
  const responder = getResponder(event);
  if (
    !(await mayActOnGate({
      meta,
      intentId,
      gate,
      userId: responder.sub,
      role,
      action: 'edit',
    }))
  )
    throw stageForbidden();
  const { draft, error } = validGateDraft(data, questions.length);
  if (error) return response(400, { error, code: 'invalid_gate_draft' });
  const saved = await store.saveHumanTaskDraft({
    executionId: intentId,
    humanTaskId,
    draft,
    savedBy: responder.sub,
    savedByName: responder.displayName,
  });
  if (!saved) return response(409, { error: 'Gate already answered or not pending' });
  return response(200, mapHumanTask(saved));
};

// The files an answer names: committed uploads of its gate, for an execution
// whose runtime takes them. `{ refusal }` for an answer that names any other.
const answerFiles = ({ meta, humanTaskId, attachmentIds, response }) => {
  let files;
  try {
    files = resolveGateAttachments(meta, humanTaskId, attachmentIds);
  } catch (error) {
    return { refusal: response(error.statusCode, { error: error.message }) };
  }
  return files.length && !supportsGateAttachments(meta)
    ? { refusal: response(409, GATE_ATTACHMENTS_UNSUPPORTED) }
    : { files };
};

// The gate of a native intent holds the questions a turn of the coding CLI
// ended with, and its answer starts the next turn (shared/native-gate.js).
// What the answer route refuses for it, once it has checked who answers and
// before it records anything: the gate stays pending. An answer is a new turn,
// so none is taken while native execution is off. A note to the agent beside
// an answer is a course correction for a stage, which a native intent does not
// have. The answer has to be one a turn can be given, and the gate keeps what
// was read of it and nothing else. A file can be the answer to a question, so
// the answer is read with the files it names. `{ refusal }`, or `{ answer }`
// with the answer to record: for every gate of a platform intent the one that
// was sent.
const nativeGateAnswer = async ({
  meta,
  gate,
  answer,
  attachmentIds,
  answerStatus,
  steeringMessage,
  response,
}) => {
  if (!isNativeExecution(meta)) return { answer };
  if (!(await nativeExecutionEnabled())) return { refusal: nativeExecutionDisabled(response) };
  if (steeringMessage) {
    return { refusal: response(409, notSupportedForNative('A note to the agent')) };
  }
  if (answerStatus !== 'answered') {
    return {
      refusal: response(400, {
        error: 'status must be answered for the question of a native intent',
        code: 'invalid_gate_status',
      }),
    };
  }
  const named = answerFiles({ meta, humanTaskId: gate.humanTaskId, attachmentIds, response });
  if (named.refusal) return named;
  const issue = nativeGateAnswerIssue(gate, answer, named.files);
  return issue
    ? { refusal: response(400, issue) }
    : { answer: storedNativeGateAnswer(gate, answer, named.files) };
};

// POST /projects/{projectId}/intents/{intentId}/gates/{humanTaskId}/answer
const handleGateAnswer = async ({
  event,
  body,
  projectId,
  intentId,
  humanTaskId,
  g,
  role,
  response,
}) => {
  const data = body ? JSON.parse(body) : {};
  const gate = await store.getHumanTask(intentId, humanTaskId, { consistentRead: true });
  if (!gate) return response(404, { error: 'Gate not found' });
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const answerStatus = data.status ?? 'answered';
  if (!isHumanTaskAnswerStatus(answerStatus)) {
    return response(400, {
      error: 'status must be answered, approved, or rejected',
      code: 'invalid_gate_status',
    });
  }
  if (gateAnswerBytes(data.answer) > GATE_ANSWER_MAX_BYTES) {
    return response(400, {
      error: `The answer must be at most ${GATE_ANSWER_MAX_BYTES / 1024} KB`,
      code: 'gate_answer_too_large',
    });
  }
  // A validation gate that withheld an option (a blocking finding withholds
  // `approve`) must not record that option: the engine would re-run the
  // stage while the gate row and its badge said "approved".
  const offered =
    gate.kind === 'validation' && Array.isArray(gate.options) && gate.options.length > 0
      ? gate.options
      : null;
  if (offered) {
    const choice = parseChoice(data.answer, GATE_CHOICES);
    const chosen = choice ?? (answerStatus === 'approved' ? 'approve' : null);
    if (chosen && !offered.includes(chosen)) {
      return response(400, {
        error: `This gate offers ${offered.join(', ')}; "${chosen}" is not one of them`,
        code: 'gate_choice_not_offered',
      });
    }
    // Orchestrator code that predates the loop-back reads a rejected answer
    // as request-changes; any other status would be misread on a rollback.
    if (chosen === LOOP_BACK_OPTION && answerStatus !== 'rejected') {
      return response(400, {
        error: 'A loop-back answer must be recorded with status "rejected"',
        code: 'loop_back_status_invalid',
      });
    }
    // The engine applies a grant on the parsed decision alone, so a row whose
    // status says it was not approved must not carry one.
    if (chosen === GRANT_AUTONOMY_OPTION && answerStatus !== 'approved') {
      return response(400, {
        error: 'A grant-autonomy answer must be recorded with status "approved"',
        code: 'grant_autonomy_status_invalid',
      });
    }
  }
  // A loop-back is recordable ONLY on the gate the ENGINE offered it on, and
  // `loopBackTarget` is the only proof of that offer: `awaitEngineGate` writes it
  // when, and only when, the walk resolved a target. The branch above covers
  // validation gates with a stored option list; this covers every other gate,
  // because `loop-back` in a `question` gate's `freeText` is read as the choice
  // by the same parser the orchestrator and the stage runner use, and would
  // otherwise re-enter a stage as a fresh run on nothing but typed text.
  if (parseChoice(data.answer, [LOOP_BACK_OPTION]) === LOOP_BACK_OPTION && !gate.loopBackTarget) {
    return response(400, {
      error: 'This gate did not offer a loop-back',
      code: 'loop_back_not_offered',
    });
  }
  // The same parser the orchestrator reads the answer with, so an answer the
  // engine treats as an override is held to the override's requirements here.
  const overrideChosen =
    parseChoice(data.answer, ['override-and-approve']) === 'override-and-approve' ||
    (Array.isArray(data.answer?.perQuestion) &&
      data.answer.perQuestion.some(
        (entry) =>
          typeof entry?.answer === 'string' &&
          entry.answer.trim().toLowerCase() === 'override-and-approve',
      ));
  if (overrideChosen) {
    const reason = typeof data.answer?.reason === 'string' ? data.answer.reason.trim() : '';
    if (!reason) {
      return response(400, {
        error: 'A non-blank reason is required to override blocking findings',
        code: 'override_reason_required',
      });
    }
    if (reason.length > OVERRIDE_REASON_MAX) {
      return response(400, {
        error: `Override reason must be at most ${OVERRIDE_REASON_MAX} characters`,
        code: 'override_reason_too_long',
      });
    }
    data.answer = { ...data.answer, reason };
  }
  const grantsSectionAutonomy =
    isSectionGate(gate) &&
    gate.kind === 'approval' &&
    Array.isArray(gate.options) &&
    gate.options.includes('autonomous') &&
    parseChoice(data.answer, CONSTRUCTION_AUTONOMY_MODES) === 'autonomous';
  // Use the choice Collab actually applies. A secondary answer field must not
  // turn an ordinary stage decision into an Owner-only workflow option.
  const appliedChoice = offered && parseChoice(data.answer, offered);
  const ownerDecision =
    grantsSectionAutonomy ||
    appliedChoice === 'override-and-approve' ||
    appliedChoice === GRANT_AUTONOMY_OPTION;
  const steeringMessage = typeof data.steering === 'string' ? data.steering.trim() : '';
  if (
    overrideChosen &&
    (!Array.isArray(gate.options) || !gate.options.includes('override-and-approve'))
  )
    return response(400, { error: 'This gate did not offer that option' });
  if (ownerDecision && role !== 'owner') throw stageForbidden();
  // Recovery: any writer may choose plain Retry on the engine's failed-unit
  // questions (section halt, unit lane retry). Every other choice keeps its
  // decision permission.
  const recoveryRetry =
    !steeringMessage &&
    gate.humanTaskId?.startsWith('eg-') &&
    Array.isArray(gate.options) &&
    gate.options.includes('retry') &&
    parseChoice(data.answer, gate.options) === 'retry';
  if ((!ownerDecision || steeringMessage) && !recoveryRetry) {
    if (
      !(await mayActOnGate({
        meta,
        intentId,
        gate,
        userId: getResponder(event).sub,
        role,
        action: 'decide',
      }))
    )
      throw stageForbidden();
  }
  const native = await nativeGateAnswer({
    meta,
    gate,
    answer: data.answer,
    attachmentIds: data.attachmentIds,
    answerStatus,
    steeringMessage,
    response,
  });
  if (native.refusal) return native.refusal;
  data.answer = native.answer;
  // A live Quorum edit is mutating this intent's artifacts; answering the
  // gate would resume the parked stage RIGHT INTO those writes. The run is
  // already parked — waiting for the edit to finish costs nothing (mirror
  // of the /start guard).
  const answerBlockingEdit = activeQuorumEdit(
    await store.listQuorumEdits(intentId).catch(() => []),
  );
  if (answerBlockingEdit) {
    return response(409, {
      error:
        'A Quorum artifact edit is in progress — wait for it to finish (or reject its plan) before answering, so the resumed stage sees the final documents',
      code: 'quorum_edit_active',
    });
  }
  // Answer THIS specific gate (CAS on pending). D3: a stage can leave more
  // than one pending gate; answer the one addressed by the URL, never blindly
  // META.pendingHumanTaskId.
  const responder = getResponder(event);
  const named = answerFiles({ meta, humanTaskId, attachmentIds: data.attachmentIds, response });
  if (named.refusal) return named.refusal;
  let { files } = named;
  let ifStageAttempt;
  if (files.length && gate.stageInstanceId) {
    const stage = await store.getStage(intentId, gate.stageInstanceId, { consistentRead: true });
    if (!stage) return response(409, { error: 'The stage for this answer is no longer available' });
    ifStageAttempt = Number(stage.attempt ?? 0);
    files = files.map((file) => ({ ...file, stageAttempt: ifStageAttempt }));
  }
  const gateFiles = (meta.pendingGateAttachments ?? []).filter(
    (file) => file.humanTaskId === humanTaskId,
  );
  const leftoverFiles = gateFiles.filter(
    (file) => !files.some((selected) => selected.attachmentId === file.attachmentId),
  );
  const answerInput = {
    executionId: intentId,
    humanTaskId,
    status: answerStatus,
    answer: data.answer ?? null,
    answeredBy: responder.sub,
    answeredByName: responder.displayName,
    ...(gateFiles.length
      ? {
          attachments: files,
          attachmentUpdate: {
            ifAttachmentRevision: Number(meta.attachmentRevision ?? 0),
            answerAttachments: [
              ...((await withCurrentAnswerAttachments(meta)).answerAttachments ?? []),
              ...files,
            ],
            pendingGateAttachments: (meta.pendingGateAttachments ?? []).filter(
              (file) => file.humanTaskId !== humanTaskId,
            ),
            pendingAttachmentDeletions: [...pendingAttachmentDeletions(meta), ...leftoverFiles],
          },
        }
      : {}),
    ifOrchestratorRunId: gate.orchestratorRunId ?? null,
    ifStageCallbackId: gate.stageCallbackId ?? null,
    ifStageAttempt,
    stageInstanceId: gate.stageInstanceId ?? null,
  };
  const answerConflict = () =>
    response(409, {
      error: 'The intent was busy saving other changes. Send the answer again.',
      code: 'gate_answer_conflict',
      retryable: true,
    });
  let answerResult;
  try {
    answerResult = steeringMessage
      ? await store.answerHumanTaskWithSteering({
          ...answerInput,
          steering: {
            kind: 'gate-steer',
            message: steeringMessage,
            targetGateId: humanTaskId,
            createdBy: responder.sub,
            createdByName: responder.displayName,
          },
        })
      : await store.answerHumanTask(answerInput);
  } catch (error) {
    // The answer transaction also checks META, which running workers write
    // constantly. A conflict that outlasts the store's retries committed
    // nothing, so the same answer can simply be sent again.
    if (!isTransactionConflict(error)) throw error;
    return answerConflict();
  }
  const answered = steeringMessage ? answerResult?.answered : answerResult;
  if (!answered) {
    // The store returns null for any failed condition, including an attachment
    // revision race. Only a fresh gate read can tell it from a competing answer.
    const currentGate = await store.getHumanTask(intentId, humanTaskId, { consistentRead: true });
    if (currentGate?.status === 'pending') return answerConflict();
    return response(409, { error: 'Gate already answered or not pending' });
  }
  // Optional course correction riding on the answer (docs/v2-steering.md):
  // its STEER row and HUMAN decision were committed atomically above, so an
  // early orchestrator recovery cannot observe one without the other.
  const steer = steeringMessage ? answerResult.steering : null;
  if (steeringMessage) {
    await store
      .appendEvent({
        executionId: intentId,
        type: 'v2.steering.recorded',
        stageInstanceId: gate.stageInstanceId ?? null,
        actor: responder.displayName || responder.sub,
        summary: `${responder.displayName || 'Someone'} added a course correction with their answer`,
      })
      .catch((err) => logger.error('Steering event append failed', err));
    await mirrorSteeringVertex({ g, intentId, steer }).catch((err) =>
      logger.error('Steering graph mirror failed', err),
    );
  }
  await syncAnsweredQuestionVertex({
    g,
    intentId,
    gate,
    answer: answered.answer,
    responder,
    answeredAt: answered.answeredAt,
  }).catch((err) => logger.error('Question graph sync failed', err));
  await linkQuestionToStageArtifacts(g, intentId, gate).catch((err) =>
    logger.error('Question artifact link sync failed', err),
  );
  // Resume the suspended orchestrator ONLY if this gate is the one the
  // durable run actually parked on (it carries the callbackId). Answering an
  // older sibling gate just records the durable Q&A — the run is parked on a
  // different callback. SendDurableExecutionCallbackSuccess resumes the
  // EXISTING execution; a fresh Invoke would start a new one.
  // Binding can finish after the initial GET. ALL_NEW from the answer CAS
  // is the authoritative callback owner at the instant the answer commits.
  if (answered.callbackId) {
    try {
      await resumeDurableCallback(answered.callbackId, answered.answer);
      await (
        store.markGateCallbackConsumed?.({
          executionId: intentId,
          humanTaskId,
          callbackId: answered.callbackId,
        }) ?? Promise.resolve()
      ).catch((markErr) => logger.error('Gate callback consumption marker write failed', markErr));
    } catch (err) {
      if (isCallbackTimeoutError(err)) {
        await repairExpiredDurableExecution({
          executionId: intentId,
          projectId,
          meta,
          actor: responder.displayName || responder.sub,
          summary: `${responder.displayName || 'Someone'} answered after the durable execution expired; the run was marked failed and can be restarted`,
        }).catch((repairErr) => logger.error('Durable callback expiry repair failed', repairErr));
        return response(409, {
          error: 'Durable execution expired before this answer could resume the run',
          code: 'durable_execution_expired',
        });
      }
      await store
        .appendEvent({
          executionId: intentId,
          type: 'v2.gate.resume_failed',
          stageInstanceId: gate.stageInstanceId ?? null,
          actor: responder.displayName || responder.sub,
          summary: `Gate answer was recorded, but the durable callback could not be completed: ${err?.message ?? 'unknown error'}`,
        })
        .catch((eventErr) => logger.error('Gate resume failure event append failed', eventErr));
      // The answer is already durable; this makes the NEED TO RESUME durable
      // too. Without it the run sits WAITING with no pending gate and no
      // action able to wake it — the one known indefinite-wait path.
      await store
        .updateExecution({
          executionId: intentId,
          resumeRequired: {
            humanTaskId,
            callbackId: answered.callbackId,
            answeredAt: answered.answeredAt ?? null,
          },
        })
        .catch((metaErr) => logger.error('Gate resume marker write failed', metaErr));
      return response(503, {
        error:
          'Gate answer was recorded, but the durable callback could not be completed. Use Resume run to retry.',
        code: 'durable_callback_resume_failed',
        retryable: true,
      });
    }
  }
  return response(200, {
    ...mapHumanTask(answered),
    steering: steer ? mapSteering(steer) : null,
  });
};

// POST /projects/{projectId}/intents/{intentId}/resume
// Re-attempt the durable callback for an answer that was recorded but whose
// resume failed (META.resumeRequired, set by the answer path above). This is
// the one-click recovery for the only known indefinite-WAITING path: the
// answer is already durable, so resuming never needs new human input.
//
// IDEMPOTENT: nothing to resume is a 200, not an error, so a double click or
// a retried request is harmless. An expired callback runs the same repair the
// answer path runs, which lands the intent in FAILED — recoverable by the
// existing rewind API — instead of leaving it parked forever.
const handleResumeIntent = async ({ event, projectId, intentId, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  // Every gate is judged with the rule the intent detail uses for the banner
  // (resumeOwed), so the button and this route always agree: concurrent
  // lanes can each owe a resume, and the marker only records the latest one
  // (or none, when its own write failed).
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  const stagesByInstance = new Map(
    (records.stages ?? []).map((stage) => [stage.stageInstanceId, stage]),
  );
  const owed = (records.humanTasks ?? [])
    .filter((gate) =>
      resumeOwed({
        meta,
        gate,
        stageRow: stagesByInstance.get(gate.stageInstanceId) ?? null,
      }),
    )
    .toSorted((a, b) => String(a.answeredAt ?? '').localeCompare(String(b.answeredAt ?? '')));
  const marker = meta.resumeRequired ?? null;
  const responder = getResponder(event);
  const markConsumed = (gate) =>
    (
      store.markGateCallbackConsumed?.({
        executionId: intentId,
        humanTaskId: gate.humanTaskId,
        callbackId: gate.callbackId,
      }) ?? Promise.resolve()
    ).catch((markErr) => logger.error('Gate callback consumption marker write failed', markErr));
  // Recovery: re-sending an already saved answer needs no decision permission.
  let resumed = 0;
  let retryable = null;
  for (const gate of owed) {
    try {
      await resumeDurableCallback(gate.callbackId, gate.answer ?? null);
    } catch (err) {
      if (isCallbackTimeoutError(err)) {
        const failed = await repairExpiredDurableExecution({
          executionId: intentId,
          projectId,
          meta,
          actor: responder.displayName || responder.sub,
          summary: `${responder.displayName || 'Someone'} retried the resume after the durable execution expired; the run was marked failed and can be rewound`,
        }).catch((repairErr) => {
          logger.error('Durable callback expiry repair failed', repairErr);
          return null;
        });
        // The marker is cleared either way: the resume can never succeed now,
        // and leaving it set would offer the human a button that cannot work.
        await store
          .updateExecution({ executionId: intentId, resumeRequired: null })
          .catch((metaErr) => logger.error('Resume marker clear failed', metaErr));
        return response(409, {
          error: 'Durable execution expired before this answer could resume the run',
          code: 'durable_execution_expired',
          intent: mapIntent(failed ?? { ...meta, status: 'FAILED' }),
        });
      }
      // The callback is gone or already completed: the first send was
      // delivered even though it reported an error. Nothing is owed.
      if (isMissingDurableCallbackError(err)) {
        await markConsumed(gate);
        continue;
      }
      logger.error('Gate resume retry failed', err);
      retryable ??= gate;
      continue;
    }
    await markConsumed(gate);
    resumed += 1;
    await store
      .appendEvent({
        executionId: intentId,
        type: 'v2.gate.resumed',
        stageInstanceId: gate.stageInstanceId ?? null,
        actor: responder.displayName || responder.sub,
        summary: `${responder.displayName || 'Someone'} resumed the run after a failed gate callback`,
      })
      .catch((eventErr) => logger.error('Gate resumed event append failed', eventErr));
  }
  // The marker is cleared once nothing it could stand for is still owed;
  // the conditional write keeps a marker a concurrent answer just set.
  const current =
    marker && !retryable
      ? await store
          .updateExecution({
            executionId: intentId,
            resumeRequired: null,
            ifResumeRequiredFor: marker.humanTaskId,
          })
          .catch((metaErr) => {
            if (metaErr?.name !== 'ConditionalCheckFailedException') {
              logger.error('Resume marker clear failed', metaErr);
            }
            return meta;
          })
      : meta;
  if (retryable) {
    return response(503, {
      error: 'The durable callback could not be completed. Try again in a moment.',
      code: 'durable_callback_resume_failed',
      retryable: true,
    });
  }
  return response(200, { intent: mapIntent(current ?? meta), resumed: resumed > 0 });
};

// POST /projects/{projectId}/intents/{intentId}/gates/{humanTaskId}/revise
// Correct an already-given answer (docs/v2-steering.md). The original answer
// is immutable — the correction is a STEER row delivered at the next
// deterministic injection point (gate resume or fresh stage start).
const handleGateRevise = async ({
  event,
  body,
  projectId,
  intentId,
  humanTaskId,
  role,
  g,
  response,
}) => {
  const data = body ? JSON.parse(body) : {};
  const message = typeof data.message === 'string' ? data.message.trim() : '';
  if (!message) return response(400, { error: 'message is required' });
  const gate = await store.getHumanTask(intentId, humanTaskId);
  if (!gate) return response(404, { error: 'Gate not found' });
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (gate.status === 'pending') {
    return response(409, { error: 'Gate is still pending — answer it instead of revising' });
  }
  if (['SUCCEEDED', 'CANCELLED'].includes(meta.status)) {
    return response(409, { error: `Intent is ${meta.status}; nothing left to steer` });
  }
  if (
    !(await mayActOnGate({
      meta,
      intentId,
      gate,
      userId: getResponder(event).sub,
      role,
      action: 'decide',
    }))
  )
    throw stageForbidden();
  const responder = getResponder(event);
  const steer = await store.createSteering({
    executionId: intentId,
    kind: 'revision',
    message,
    targetGateId: humanTaskId,
    createdBy: responder.sub,
    createdByName: responder.displayName,
  });
  await store.markGateRevised({ executionId: intentId, humanTaskId, steerId: steer.steerId });
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.gate.revised',
      stageInstanceId: gate.stageInstanceId ?? null,
      actor: responder.displayName || responder.sub,
      summary: `${responder.displayName || 'Someone'} revised their answer to "${questionText(gate.questions)}"`,
    })
    .catch((err) => logger.error('Revise event append failed', err));
  await mirrorSteeringVertex({ g, intentId, steer }).catch((err) =>
    logger.error('Steering graph mirror failed', err),
  );
  // Tell the caller when the correction will reach the agent: a WAITING run
  // delivers on the pending gate's resume; otherwise at the next stage start.
  const delivery = meta.status === 'WAITING' ? 'next-resume' : 'next-stage-start';
  return response(201, { ...mapSteering(steer), delivery });
};

// POST /projects/{projectId}/intents/{intentId}/start
// Optional body { skipStageIds } (DRAFT only): replace the intent's skip
// overlay at the moment of launch — the DRAFT screen is where the user
// reviews the run before starting, so it is the natural last chance to
// (de)select CONDITIONAL stages. Same validation as create: only accepted
// when the run's snapshotted stageSkipping is 'enabled', and the plan must
// resolve with the overlay applied. FAILED/CREATED restarts never touch
// the overlay (the prior run's plan holds).
// A validation intent runs a release nobody else can select yet, so every route
// that launches or relaunches its orchestrator (start, rewind, recompose,
// repair) is a platform-admin action. Checked right after the intent is loaded,
// before any side effect.
const validationIntentDenied = (event, meta, response) => {
  if (!meta?.methodologyReleaseTest) return null;
  const denied = requirePlatformAdmin(event);
  return denied ? response(denied.statusCode, { error: denied.error, code: denied.code }) : null;
};

// A human Abort fails the run on purpose; undoing it is a decision, not recovery.
const explicitlyAborted = (meta) => meta?.failure?.code === 'section_aborted';

// What a draft is refused for before it starts, whatever runs the intent.
const START_UPLOADS_PENDING = {
  error: 'Attachment uploads are still being processed — retry when they appear in the list',
};
const START_PROMPT_MISSING = { error: 'Intent has no prompt; define it before starting' };
const START_AGENT_CLI_REQUIRED = {
  error: 'Select an agent CLI before starting the intent',
  code: 'agent_cli_required',
};

const handleStartIntent = async ({ event, body, projectId, intentId, sub, g, response, role }) => {
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (meta.configurationPending) {
    return response(409, {
      error: 'Configure the intent before starting it',
      code: 'intent_configuration_required',
    });
  }
  const validationDenied = validationIntentDenied(event, meta, response);
  if (validationDenied) return validationDenied;
  // A native intent has no workflow and no stage plan: what it needs before
  // it starts, and what its start captures, is its own (below).
  if (isNativeExecution(meta)) {
    return handleStartNativeIntent({ event, body, meta, projectId, intentId, sub, g, response });
  }
  // Startable states: a fresh DRAFT, a FAILED run the user wants to retry, or
  // a CREATED run whose hand-off never reached a live orchestrator (stranded —
  // see the rollback below). init-ws is idempotent in the runtime, so a restart
  // re-runs cleanly. RUNNING/WAITING/SUCCEEDED are rejected (already live/done).
  const STARTABLE = new Set(['DRAFT', 'FAILED', 'CREATED']);
  if (!STARTABLE.has(meta.status)) {
    return response(409, { error: `Intent is ${meta.status}, cannot start` });
  }
  if (meta.status === 'DRAFT' && activePendingAttachments(meta).length > 0) {
    return response(409, START_UPLOADS_PENDING);
  }
  // A live Quorum artifact edit is mutating this intent's artifacts —
  // starting a run underneath it would race the apply step.
  const liveQuorumEdit = activeQuorumEdit(await store.listQuorumEdits(intentId).catch(() => []));
  if (liveQuorumEdit) {
    return response(409, {
      error: 'A Quorum artifact edit is in progress — wait for it to finish before starting',
      code: 'quorum_edit_active',
    });
  }
  if (!meta.prompt) {
    return response(400, START_PROMPT_MISSING);
  }
  // Skip-overlay / composed-grid override at launch (DRAFT only — a restart
  // re-enters the prior run's pinned plan). `skipStageIds: []` explicitly
  // clears skips picked at create; `composedGrid: null` reverts to the
  // named-scope projection; an absent field leaves the create-time
  // snapshot. Both overrides are validated TOGETHER against the pinned
  // plan below — a grid and an overlay that are individually fine can
  // still starve each other's stages.
  const startData = body ? JSON.parse(body) : {};
  let selectedAgentCli = meta.agentCli ?? null;
  let selectedCredentialBinding = meta.credentialBinding ?? null;
  if (meta.status === 'DRAFT') {
    selectedAgentCli = typeof startData.agentCli === 'string' ? startData.agentCli.trim() : '';
    if (!selectedAgentCli) {
      return response(400, START_AGENT_CLI_REQUIRED);
    }
    const resolved = await resolveSelectedAgentCredential(
      {
        projectId,
        userId: sub,
        agentCli: selectedAgentCli,
        runtimeCapabilities: meta.environment,
      },
      { ssm },
    );
    if (resolved.error) {
      return response(resolved.error.statusCode, resolved.error.body);
    }
    selectedCredentialBinding = resolved.credentialBinding;
  }
  let skipOverride; // undefined = untouched
  let gridOverride; // undefined = untouched
  if (startData.composedGrid !== undefined) {
    if (meta.status !== 'DRAFT') {
      return response(409, {
        error: 'composedGrid can only be changed before the first start (DRAFT)',
      });
    }
    const { value, error: gridError } = normalizeComposedGrid(startData.composedGrid);
    if (gridError) {
      return response(400, { error: gridError });
    }
    gridOverride = value; // null clears, object replaces
  }
  if (startData.skipStageIds !== undefined) {
    if (meta.status !== 'DRAFT') {
      return response(409, {
        error: 'skipStageIds can only be changed before the first start (DRAFT)',
      });
    }
    if (!Array.isArray(startData.skipStageIds)) {
      return response(400, { error: 'skipStageIds must be an array of stage ids' });
    }
    const normalized = normalizeSkipStageIds(startData.skipStageIds);
    if (normalized && meta.stageSkipping !== 'enabled') {
      return response(400, {
        error: 'Stage skipping is disabled for this intent — skipStageIds is not accepted',
      });
    }
    skipOverride = normalized; // null clears, array replaces
  }
  // Recovery: any writer may restart a FAILED run, except one a human aborted.
  if (
    explicitlyAborted(meta) &&
    meta.currentStage &&
    role !== 'owner' &&
    (await enforceStageRoles(projectId))
  ) {
    await requireStageIds(event, meta, [meta.currentStage]);
  }
  if (skipOverride !== undefined || gridOverride !== undefined) {
    const effectiveGrid = gridOverride !== undefined ? gridOverride : meta.composedGrid;
    // The grid absorbs redundant overlay skips (composed-grid.js) — the
    // pruned overlay is what launches, so the pinned combination always
    // resolves for the orchestrator and the container alike.
    const effectiveSkips = pruneSkipsForGrid(
      skipOverride !== undefined ? skipOverride : meta.skipStageIds,
      effectiveGrid,
    );
    if (effectiveGrid) skipOverride = effectiveSkips;
    const startPlan = await intentMethodology.loadPlan(meta, {
      skipStageIds: effectiveSkips ?? null,
      composedGrid: effectiveGrid ?? null,
    });
    if (!startPlan.valid) {
      return response(400, {
        error:
          gridOverride !== undefined
            ? `The composed stage grid is not runnable for workflow "${meta.workflowId}"`
            : `The requested stage skips are not runnable for workflow "${meta.workflowId}"`,
        errors: startPlan.errors ?? [],
      });
    }
  }
  const sourceControlBlocked = await sourceControlLaunchGuard(meta, response);
  if (sourceControlBlocked) return sourceControlBlocked;
  const mcpLaunch = await prepareMcpLaunch(g, meta);
  if (mcpLaunch.error) return response(mcpLaunch.statusCode, mcpLaunch.error);
  const agentSandbox =
    meta.status === 'DRAFT'
      ? captureSandboxSettings(
          await readSandboxSettings({ ddb, tableName: process.env.V2_PROCESS_TABLE }),
        )
      : meta.agentSandbox;
  const sandboxRefused = await sandboxRuntimeRefusal(meta, agentSandbox, response);
  if (sandboxRefused) return sandboxRefused;
  // A FAILED run may have ended on a grant it could not retire (recorded on
  // META before it reported FAILED). The relaunch writes no execution-level
  // retirement, so those jtis are retired first, or the start is refused.
  const pendingRetirementRefused = await retirePendingGrantsOrRefuse(meta, response);
  if (pendingRetirementRefused) return pendingRetirementRefused;
  const firstStart = meta.status === 'DRAFT';
  return launchIntent({
    event,
    meta,
    intentId,
    projectId,
    response,
    captured: {
      ...mcpLaunch.update,
      ...(firstStart
        ? {
            agentCli: selectedAgentCli,
            credentialBinding: selectedCredentialBinding,
            agentSandbox,
          }
        : {}),
      // Launch-time skip override (validated above; undefined = untouched).
      ...(skipOverride !== undefined ? { skipStageIds: skipOverride } : {}),
      ...(gridOverride !== undefined ? { composedGrid: gridOverride } : {}),
    },
    restored: firstStart
      ? {
          agentCli: meta.agentCli ?? null,
          credentialBinding: meta.credentialBinding ?? null,
          agentSandbox: meta.agentSandbox ?? null,
        }
      : {},
  });
};

// The launch of a start, whatever runs the intent. Flip <current> → CREATED
// (CAS on the observed status) so a double-start can't launch two runs, then
// hand off to the orchestrator. If the hand-off throws, roll back to the prior
// status — otherwise the intent strands in CREATED (the orchestrator never
// ran) and never retries. `captured` is what this start writes beside the
// status, and `restored` is what the rollback puts back in its place. `guard`
// holds further conditions of the launch write, and `restoredIf` those of the
// rollback of a native intent. `action` is what the orchestrator is asked for.
const launchIntent = async ({
  event,
  meta,
  intentId,
  projectId,
  response,
  captured,
  restored,
  guard = {},
  restoredIf = {},
  action = 'start',
}) => {
  const priorStatus = meta.status;
  const starter = getResponder(event);
  const durableExecutionName = durableExecutionNameForIntent(intentId);
  let updated;
  try {
    const launched = await relaunchWithoutPendingGrants(
      intentId,
      () =>
        store.updateExecution({
          executionId: intentId,
          projectId,
          status: 'CREATED',
          fromStatus: priorStatus,
          ...(priorStatus === 'DRAFT' ? { ifDraftRevision: meta.draftRevision ?? 0 } : {}),
          ifAttachmentRevision: Number(meta.attachmentRevision ?? 0),
          ifNoPendingGrantRetirements: true,
          repairRelaunch: null,
          startedAt: meta.startedAt,
          durableExecutionName,
          durableExecutionArn: null,
          orchestratorStartedAt: null,
          orchestratorExpiresAt: null,
          // Clear any stale failure from a prior attempt as we re-enter the pipeline.
          failureReason: null,
          failure: null,
          startedBy: starter.sub,
          starterName: starter.displayName,
          starterEmail: starter.email,
          ...captured,
          ...guard,
        }),
      response,
    );
    if (launched.refused) return launched.refused;
    updated = launched.updated;
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') {
      return response(409, { error: 'Intent changed while starting — refresh and retry' });
    }
    throw error;
  }
  try {
    // The loop of a native intent claims only the launch that names it: an
    // intent can be launched again while the loop of an earlier launch is
    // still on its way.
    const invoked = await invokeOrchestrator(
      {
        action,
        intentId,
        executionId: intentId,
        ...(isNativeExecution(meta) ? { durableExecutionName } : {}),
      },
      { durableExecutionName },
    );
    if (invoked?.durableExecutionArn) {
      await store
        .updateExecution({
          executionId: intentId,
          durableExecutionArn: invoked.durableExecutionArn,
          // The answer of a hand-off can come late, when a native intent was
          // launched again meanwhile. The ARN is the one of this launch, and
          // the watchdog reads the execution of a row by it.
          ...(isNativeExecution(meta) ? { ifDurableExecutionName: durableExecutionName } : {}),
        })
        .catch((err) => logger.error('Durable execution ARN stamp failed', err));
    }
  } catch (err) {
    const rollback = {
      executionId: intentId,
      projectId,
      status: priorStatus,
      fromStatus: 'CREATED',
      startedAt: meta.startedAt,
      startedBy: meta.startedBy ?? null,
      starterName: meta.starterName ?? null,
      starterEmail: meta.starterEmail ?? null,
      ...restored,
    };
    if (isNativeExecution(meta)) {
      // A native intent can be launched again while this hand-off is in doubt.
      // Only the launch of this request is taken back: once the row names
      // another one, or has moved on, it is left as it is.
      await store
        .updateExecution({
          ...rollback,
          ifDurableExecutionName: durableExecutionName,
          ...restoredIf,
        })
        .catch((rollbackError) => {
          if (rollbackError?.name !== 'ConditionalCheckFailedException') throw rollbackError;
        });
    } else {
      await store.updateExecution(rollback);
    }
    throw err;
  }
  return response(202, mapIntent(updated));
};

// The runtime of the intent has to enforce a sandbox policy that is switched
// on: the response that refuses a start otherwise, or null.
const sandboxRuntimeRefusal = async (meta, agentSandbox, response) => {
  if (!agentSandbox?.enabled) return null;
  try {
    await qualifyAgentAuthRuntime(meta.environment, {
      requireSandbox: true,
      sandbox: agentSandbox,
    });
    return null;
  } catch (error) {
    return response(409, { error: error.message, code: error.code });
  }
};

// ── Start of a native intent (docs/development/native-execution-plan.md) ──
// A native draft starts once: the orchestrator loop prepares its workspace and
// runs turns of the coding CLI. An intent that failed is started again by the
// same route, which is its resume: a new loop finds the workspace and goes on
// from what the methodology recorded. A request that says `startOver` starts
// an intent over that failed or was cancelled: its workspace is set up anew,
// and the first turn runs again with the request of the intent. The row is
// marked for it until a loop has claimed the launch, so a start over that no
// loop picked up and that is started again is still one. Every check
// below reads and refuses; nothing is written and nothing is handed off before
// the last one has passed.

// The platform flag, read for every request that starts native work: a create,
// a start, and an answer that starts the next turn. Never cached here, so a
// switch of the flag holds for the next request.
const nativeExecutionEnabled = async () =>
  (await readNativeExecution(ssm, AGENT_SETTINGS_SSM_PREFIX(), {
    onError: (error) =>
      logger.warn('native-execution flag could not be read; treating it as disabled', {
        error: error?.name,
      }),
  })) === 'enabled';

const nativeExecutionDisabled = (response) =>
  response(409, {
    error: 'Native execution is disabled',
    code: 'native_execution_disabled',
  });

// A loop claims the intent it is handed within seconds. An intent that no loop
// has claimed for this long was never picked up; before that, a second start
// would hand the same launch to a second loop. The pages call such an intent
// stalled after two minutes (statusModel.ts), which is later than this.
const NATIVE_NEVER_PICKED_UP_MS = 60 * 1000;
const nativeNeverPickedUp = (meta) =>
  meta.status === 'CREATED' &&
  !meta.orchestratorStartedAt &&
  Date.now() - Date.parse(meta.updatedAt ?? '') > NATIVE_NEVER_PICKED_UP_MS;

// What a start of a native intent is: the first start of a draft, the resume
// of an intent that failed, the resume of one that was started and never
// picked up, or the start over of one that failed or was cancelled. `null` for
// an intent that cannot be started that way: one that is running, waiting,
// being prepared or done, and for a start that names no start over a cancelled
// one as well.
const NATIVE_FIRST_START = 'first';
const NATIVE_RESUME = 'resume';
const NATIVE_START_OVER = 'start-over';
// No run of these is alive, and a member has seen that it ended. An intent
// that was never picked up is resumed, which sets up what is missing.
const NATIVE_STARTED_OVER_FROM = new Set(['FAILED', 'CANCELLED']);
const nativeStartKind = (meta, startOver) => {
  if (startOver) return NATIVE_STARTED_OVER_FROM.has(meta.status) ? NATIVE_START_OVER : null;
  if (meta.status === 'DRAFT') return NATIVE_FIRST_START;
  if (meta.status === 'FAILED' || nativeNeverPickedUp(meta)) return NATIVE_RESUME;
  return null;
};

// Whether a start asks to start the intent over. The body is read here for
// this one word, before the status and the flag are looked at; a body that
// cannot be read says nothing here, and fails where the request is read.
const asksToStartOver = (body) => {
  try {
    return (body ? JSON.parse(body) : {})?.startOver === true;
  } catch {
    return false;
  }
};

// What stands against the start of a native intent before the request is
// looked at: its status, native execution switched off, or a draft that is
// not complete, as for a platform draft.
const nativeStartRefusal = async (meta, kind, startOver, response) => {
  if (!kind) {
    return response(
      409,
      startOver
        ? {
            error: `Intent is ${meta.status}, cannot start over`,
            code: 'native_start_over_unavailable',
          }
        : {
            error: `Intent is ${meta.status}, cannot start`,
            code: 'native_restart_unavailable',
          },
    );
  }
  if (!(await nativeExecutionEnabled())) return nativeExecutionDisabled(response);
  if (kind !== NATIVE_FIRST_START) return null;
  if (activePendingAttachments(meta).length > 0) return response(409, START_UPLOADS_PENDING);
  if (!meta.prompt) return response(400, START_PROMPT_MISSING);
  return null;
};

// The coding CLI of a native start and the credential it runs with:
// `{ agentCli, credentialBinding }`, or `{ refused }`. A native start takes no
// input that shapes a stage plan, and runs only the CLIs a native turn runs.
// A CLI the Admin disabled and a missing credential are refused where a
// platform start refuses them.
const resolveNativeStartAgent = async ({ startData, meta, projectId, sub, response }) => {
  const unsupported = nativeUnsupportedInputError(startData);
  if (unsupported) return { refused: response(400, unsupported) };
  const agentCli = typeof startData?.agentCli === 'string' ? startData.agentCli.trim() : '';
  if (!agentCli) return { refused: response(400, START_AGENT_CLI_REQUIRED) };
  if (!NATIVE_AGENT_CLIS.includes(agentCli)) {
    return {
      refused: response(400, {
        error: `A native intent does not run the CLI "${agentCli}"`,
        code: 'native_cli_unsupported',
      }),
    };
  }
  const resolved = await resolveSelectedAgentCredential(
    { projectId, userId: sub, agentCli, runtimeCapabilities: meta.environment },
    { ssm },
  );
  if (resolved.error) {
    return { refused: response(resolved.error.statusCode, resolved.error.body) };
  }
  return { agentCli, credentialBinding: resolved.credentialBinding };
};

// The methodology a native intent is started with: the setting of its space
// as it is now, in the form the execution row holds it (`{ id, settings }`,
// with `settings: null` for the default of the methodology). A draft follows
// its space until it starts. Returns `{ captured }`, or `{ refused }` for a
// stored setting that no longer passes the rules: the space asked for
// something, so its intent does not start on the default instead.
const captureNativeMethodology = async (g, projectId, response) => {
  const project = await g.V().has('Project', 'id', projectId).valueMap('native_methodology').next();
  if (project.done) throw new Error('Project not found');
  const { value, invalid } = parseStoredNativeMethodology(
    getVal(project.value, 'native_methodology'),
  );
  if (invalid) {
    return {
      refused: response(409, {
        error:
          'The methodology setting of this space is not valid. An Owner has to save it again in the space settings.',
        code: 'native_methodology_setting_invalid',
      }),
    };
  }
  return {
    captured: {
      id: value?.id ?? DEFAULT_NATIVE_METHODOLOGY,
      settings: value?.settings ?? null,
    },
  };
};

// The connections of the methodology that are not valid, as the failures
// methodologyConnectionIssues takes: the reason a connection reports is its
// code.
const invalidMethodologyConnections = (connections) =>
  connections
    .filter((connection) => connection?.status !== 'active')
    .map((connection) => ({
      provider: connection?.provider,
      repository: connection?.repository,
      code: connection?.invalidReason || 'credential_invalid',
    }));

// Every repository that the methodology names with a provider is fetched with
// a connection of the space when the intent is prepared. A start is refused
// while one of them has none or one that is no longer valid, as it is for a
// repository of the space that is not ready. The source-control service reads
// the connections; a setting without such a repository asks nothing. Returns
// the response that refuses, or null.
const methodologyConnectionRefusal = async (projectId, captured, response) => {
  const fields = connectedRepositoryFields(captured);
  if (fields.length === 0) return null;
  let result = null;
  try {
    result = await invokeSourceControl({
      action: 'methodology-status',
      projectId,
      setting: captured,
    });
  } catch (error) {
    logger.error('methodology connection status could not be read', error);
  }
  const connections =
    result?.ok === true && Array.isArray(result.connections) ? result.connections : null;
  // One entry per repository, or the answer is no verdict on any of them.
  if (connections?.length !== fields.length) {
    if (result) {
      logger.error('methodology connection status answered without a result', {
        projectId,
        code: typeof result.code === 'string' ? result.code : null,
      });
    }
    return response(503, {
      error: 'The connections of the methodology could not be checked',
      code: 'native_methodology_connection_unavailable',
    });
  }
  const failures = invalidMethodologyConnections(connections);
  if (failures.length === 0) return null;
  logger.warn('native start refused: a repository of the methodology is not connected', {
    projectId,
    reasonCodes: [...new Set(failures.map((failure) => failure.code))].join(','),
  });
  return response(409, {
    error:
      'A repository of the methodology has no valid connection. An Owner has to save the methodology setting of the space again.',
    code: 'native_methodology_source_not_connected',
    issues: methodologyConnectionIssues(captured, failures),
  });
};

// A run can end while it waits at a gate: its durable execution expired, or
// the watchdog found it gone. Nothing answers that gate any more, and the run
// that follows asks again, so a resume closes the gate as Cancel closes one.
// Only the gates of the run this request read on the row: a loop that came
// after all meanwhile may have opened one of its own.
//
// A gate that is left pending would stay on the page beside the question of
// the run that follows, and no answer to it is taken. So a write that fails
// refuses the start, before anything is launched: the gates that were closed
// stay closed, and the next request closes the rest. A gate that was answered
// or closed meanwhile needs no write. `how` is the word for what the member
// asked for, "resumed" or "started over". Returns that response, or null.
const closeGatesOfRunBefore = async (event, meta, intentId, response, how = 'resumed') => {
  if (!meta.orchestratorRunId) return null;
  const starter = getResponder(event);
  const { unretired } = await retireParkedRun(
    intentId,
    `${how} by ${starter.displayName || starter.sub}`,
    { ofRun: meta.orchestratorRunId },
  );
  if (unretired === 0) return null;
  return response(503, {
    error: `A question of the run before could not be closed; the intent was not ${how}. Try again.`,
    code: 'native_resume_gate_not_closed',
  });
};

// What the run before left behind and the run that follows must not find:
// grants that could not be retired, and gates that nothing answers any more.
// Both are put away before the launch is written, the grants first, and a
// start that cannot do so launches nothing and takes nothing off the row.
// Returns that response, or null.
const runBeforeLeftOpen = async (event, meta, intentId, response, how) =>
  (await retirePendingGrantsOrRefuse(meta, response)) ??
  (await closeGatesOfRunBefore(event, meta, intentId, response, how));

// What the launch write of a native intent that is started again is
// conditional on, beside the status. The row still names the launch this
// request read: every launch names a new durable execution, so an intent that
// was started again meanwhile is not launched from what this request read of
// it, also when it has ended again by then, in the status that was read. Two
// starts of one intent so do not take it from each other, and a hand-off that
// fails puts back what the row held and not what an earlier run left. One loop
// for an intent: an intent that was never picked up is started again only
// while no loop has claimed it meanwhile.
const relaunchGuard = (meta) => ({
  ...(meta.status === 'CREATED' ? { ifOrchestratorUnclaimed: true } : {}),
  ...(meta.durableExecutionName ? { ifDurableExecutionName: meta.durableExecutionName } : {}),
});

// What a start over adds to the launch of a native intent that is started
// again. The launch write takes the records of the workspace off the row, so
// that the runtime sets it up anew (native-prepare.js), and marks the row, so
// that the loop knows the launch for a start over until it has claimed it
// (shared/v2-process-store.js). It takes the files of the answers so far out
// of the inputs of the intent: the attempt that follows begins with the
// request and the attachments of the intent, and the files stay with their
// answers in the history. A hand-off that fails puts all of it back, while no
// loop has claimed the launch: a loop that began all the same has the
// workspace emptied by then, and goes on. An intent without such files keeps
// its list and the revision of its attachments as they are.
const startOverLaunch = (meta) => {
  const filesOfAnswers = meta.answerAttachments ?? [];
  // The launch moves the revision of the attachments on by one when it writes
  // the list, and the rollback writes on the revision the launch left.
  const files =
    filesOfAnswers.length > 0
      ? {
          emptied: { answerAttachments: [] },
          restored: { answerAttachments: filesOfAnswers },
          restoredIf: { ifAttachmentRevision: Number(meta.attachmentRevision ?? 0) + 1 },
        }
      : {};
  return {
    captured: { nativeRecords: null, ...files.emptied },
    restored: {
      nativeRecords: {
        nativeWorkspace: meta.nativeWorkspace ?? null,
        nativeInstall: meta.nativeInstall ?? null,
        nativeConversation: meta.nativeConversation ?? null,
        nativeBegun: meta.nativeBegun ?? null,
        // A start over of before that no loop began is still to be begun.
        nativeStartOver: meta.nativeStartOver ?? null,
      },
      ...files.restored,
    },
    restoredIf: { ifOrchestratorUnclaimed: true, ...files.restoredIf },
  };
};

// What the rollback of a launch is conditional on, beside the launch itself.
// A launch of a marked row is a start over, whoever asked for it: once a loop
// has claimed it, the mark is off the row, the session is stopped and the
// workspace may be emptied. A rollback that landed then would take that loop
// off the intent and leave a row that says nothing of it: without the mark,
// and for a cancelled intent without a run, so that the next start would run
// as a first start. The row is left to the loop that claimed.
const relaunchRollbackGuard = (meta, startOver) => ({
  ...(meta.nativeStartOver === true ? { ifOrchestratorUnclaimed: true } : {}),
  ...startOver?.restoredIf,
});

// What the orchestrator is asked for when a native intent is started again.
// A launch of a row that is marked for a start over, by this request or by one
// before it that no loop began, is handed over as a start over. The loop reads
// the mark from the row; the word is for an orchestrator from before this
// change, which does not know it and leaves the launch alone, where it would
// run it as a resume or as a first start. The intent then reads as never
// picked up, and is started again once the orchestrator knows the word.
const relaunchAction = (meta, startOver) =>
  startOver || meta.nativeStartOver === true ? 'start-over' : 'start';

// A native intent that is started again: the resume of one that failed or was
// started and never picked up, or the start over of one that failed or was
// cancelled. The intent keeps what its first start captured: the CLI with its
// credential and the sandbox policy. Its MCP servers are kept as well, unless
// they are no longer valid, as for a platform intent that is started again.
// The request brings nothing but the word that starts the intent over, so the
// checks that are left are those of the moment: the repositories of the space,
// the methodology while its install is due, and the runtime for a sandbox
// policy that is on. The loop that follows prepares the workspace and runs a
// turn. A resume finds the workspace as it is; a start over finds a row
// without its records, sets the workspace up anew, and runs the first turn.
const startNativeIntentAgain = async ({
  event,
  body,
  meta,
  kind,
  projectId,
  intentId,
  g,
  response,
}) => {
  const unsupported = nativeUnsupportedInputError(body ? JSON.parse(body) : {});
  if (unsupported) return response(400, unsupported);
  const startOver = kind === NATIVE_START_OVER ? startOverLaunch(meta) : null;
  // An intent follows its space until its methodology is installed: while the
  // install is due, the setting of the space as it is now is captured and the
  // connections of its sources are checked, in the order of a first start. So
  // a setting that made the install fail can be put right and the intent
  // resumed. An install that is recorded fetches nothing again, and its
  // methodology stays the one of the intent. A start over installs again, so
  // its install is due whatever the row records.
  const methodology =
    meta.nativeInstall && !startOver
      ? null
      : await captureNativeMethodology(g, projectId, response);
  if (methodology?.refused) return methodology.refused;
  const sourceControlBlocked = await sourceControlLaunchGuard(meta, response);
  if (sourceControlBlocked) return sourceControlBlocked;
  const connectionRefused = methodology
    ? await methodologyConnectionRefusal(projectId, methodology.captured, response)
    : null;
  if (connectionRefused) return connectionRefused;
  const mcpLaunch = await prepareMcpLaunch(g, meta);
  if (mcpLaunch.error) return response(mcpLaunch.statusCode, mcpLaunch.error);
  const sandboxRefused = await sandboxRuntimeRefusal(meta, meta.agentSandbox, response);
  if (sandboxRefused) return sandboxRefused;
  const leftOpen = await runBeforeLeftOpen(
    event,
    meta,
    intentId,
    response,
    startOver ? 'started over' : 'resumed',
  );
  if (leftOpen) return leftOpen;
  // The run that ended stays named on the row: the loop of a resume reads from
  // it that a run came before, and a hand-off that fails puts the row back as
  // it was, with the failure a member read and the launch it was in. A loop
  // that began all the same finds a run and a launch that are not its own.
  return launchIntent({
    event,
    meta,
    intentId,
    projectId,
    response,
    captured: {
      ...mcpLaunch.update,
      ...(methodology ? { nativeMethodology: methodology.captured } : {}),
      ...startOver?.captured,
    },
    restored: {
      failureReason: meta.failureReason ?? null,
      failure: meta.failure ?? null,
      orchestratorRunId: meta.orchestratorRunId ?? null,
      durableExecutionName: meta.durableExecutionName ?? null,
      durableExecutionArn: meta.durableExecutionArn ?? null,
      orchestratorStartedAt: meta.orchestratorStartedAt ?? null,
      orchestratorExpiresAt: meta.orchestratorExpiresAt ?? null,
      ...(methodology ? { nativeMethodology: meta.nativeMethodology ?? null } : {}),
      ...startOver?.restored,
    },
    guard: relaunchGuard(meta),
    restoredIf: relaunchRollbackGuard(meta, startOver),
    action: relaunchAction(meta, startOver),
  });
};

const handleStartNativeIntent = async ({
  event,
  body,
  meta,
  projectId,
  intentId,
  sub,
  g,
  response,
}) => {
  const startOver = asksToStartOver(body);
  const kind = nativeStartKind(meta, startOver);
  const refused = await nativeStartRefusal(meta, kind, startOver, response);
  if (refused) return refused;
  if (kind !== NATIVE_FIRST_START) {
    return startNativeIntentAgain({ event, body, meta, kind, projectId, intentId, g, response });
  }
  const agent = await resolveNativeStartAgent({
    startData: body ? JSON.parse(body) : {},
    meta,
    projectId,
    sub,
    response,
  });
  if (agent.refused) return agent.refused;
  const methodology = await captureNativeMethodology(g, projectId, response);
  if (methodology.refused) return methodology.refused;
  const sourceControlBlocked = await sourceControlLaunchGuard(meta, response);
  if (sourceControlBlocked) return sourceControlBlocked;
  const connectionRefused = await methodologyConnectionRefusal(
    projectId,
    methodology.captured,
    response,
  );
  if (connectionRefused) return connectionRefused;
  const mcpLaunch = await prepareMcpLaunch(g, meta);
  if (mcpLaunch.error) return response(mcpLaunch.statusCode, mcpLaunch.error);
  const agentSandbox = captureSandboxSettings(
    await readSandboxSettings({ ddb, tableName: process.env.V2_PROCESS_TABLE }),
  );
  const sandboxRefused = await sandboxRuntimeRefusal(meta, agentSandbox, response);
  if (sandboxRefused) return sandboxRefused;
  const pendingRetirementRefused = await retirePendingGrantsOrRefuse(meta, response);
  if (pendingRetirementRefused) return pendingRetirementRefused;
  // The credential broker gives a Git credential only for an execution that
  // is CREATED or RUNNING, so the status is set before the loop prepares the
  // workspace. The rollback leaves a draft that follows its space again. It
  // also takes the run id off the row: a hand-off can throw although the
  // orchestrator took it, and a loop that began would otherwise fail the
  // draft it finds, which nothing starts again yet.
  return launchIntent({
    event,
    meta,
    intentId,
    projectId,
    response,
    captured: {
      ...mcpLaunch.update,
      agentCli: agent.agentCli,
      credentialBinding: agent.credentialBinding,
      agentSandbox,
      nativeMethodology: methodology.captured,
    },
    restored: {
      agentCli: meta.agentCli ?? null,
      credentialBinding: meta.credentialBinding ?? null,
      agentSandbox: meta.agentSandbox ?? null,
      nativeMethodology: null,
      orchestratorRunId: null,
    },
  });
};

// POST /projects/{projectId}/intents/{intentId}/cancel
// Retire a run that is parked (WAITING), stranded (CREATED) or FAILED. A
// RUNNING stage cannot be cancelled mid-turn (steering is deterministic —
// docs/v2-steering.md); wait for it to park or finish. Supersedes every
// pending gate, wakes the suspended orchestrator with a cancel sentinel
// (it sees the superseded gate and exits without touching META), then
// flips META → CANCELLED.
//
// A native intent is cancelled while it is RUNNING as well: a turn of its
// coding CLI is in flight then, and stopping the runtime session below is what
// stops the CLI. Its orchestrator loop can be awake at that moment, which a
// platform run never is when it is cancelled. Every write of the loop is
// conditional on its run id, so the CANCELLED write clears the id on the row:
// the loop then writes nothing more. That write comes before the session is
// stopped. Stopping takes seconds, and what dies with the session still
// reports: the CLI that was ended, or a turn that was dispatched meanwhile and
// found no workspace. The loop would record that as the failure of the run.
const CANCELLABLE = new Set(['WAITING', 'CREATED', 'FAILED']);
const mayBeCancelled = (meta) =>
  CANCELLABLE.has(meta.status) || (isNativeExecution(meta) && meta.status === 'RUNNING');
// What the CANCELLED write of a native intent adds: a row without a run id.
const cancelledRunFence = (meta) => (isNativeExecution(meta) ? { orchestratorRunId: null } : {});
// The CANCELLED write of a cancel lost against another write of the row.
// Returns `{ updated }` when the cancel could be finished all the same, and
// `{ refused }` with the response otherwise.
// Waking the parked orchestrator ends its durable execution, so the watchdog
// can repair the same run to FAILED between the read and the write. FAILED is
// itself cancellable; any other change (a relaunch, a resume) is a conflict.
// The loop of a native intent is awake, so the same run can also have moved
// between waiting and running meanwhile: an answer started a turn, or a turn
// ended at a question. Its grants are retired by now, so the cancel is
// finished from the status the run has reached, and its session is stopped
// after that.
const cancelAfterConflict = async ({ meta, intentId, responder, cancelFrom, response }) => {
  const current = await store.getExecution(intentId, { consistentRead: true });
  const cancellableNow =
    current?.status === 'FAILED' || (isNativeExecution(current) && mayBeCancelled(current));
  if (
    !cancellableNow ||
    current.status === meta.status ||
    (current.orchestratorRunId ?? null) !== (meta.orchestratorRunId ?? null)
  ) {
    return { refused: response(409, { error: `Intent is ${current?.status}, cannot cancel` }) };
  }
  try {
    // A gate the loop opened in between is retired as the first ones were.
    if (current.status === 'WAITING') {
      await retireParkedRun(intentId, `cancelled by ${responder.displayName || responder.sub}`);
    }
    const updated = await cancelFrom(
      current.status,
      meta.orchestratorRunId ? { ifOrchestratorRunId: meta.orchestratorRunId } : {},
    );
    return { updated };
  } catch (retryErr) {
    if (retryErr?.name !== 'ConditionalCheckFailedException') throw retryErr;
    return { refused: response(409, { error: 'Intent changed while cancelling; retry' }) };
  }
};

const handleCancelIntent = async ({ event, projectId, intentId, response, role }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (!mayBeCancelled(meta)) {
    return response(409, { error: `Intent is ${meta.status}, cannot cancel` });
  }
  // An open Quorum edit belongs to the member who asked for it. Others wait
  // for it to finish; its owner, a space owner and a platform admin can still
  // stop the run (a CREATED run must stay cancellable, so only the edit lock
  // applies, not the execution lock).
  const cancelBlockingEdit = activeQuorumEdit(await store.listQuorumEdits(intentId));
  if (
    cancelBlockingEdit &&
    cancelBlockingEdit.requestedBy !== getResponder(event).sub &&
    role !== 'owner' &&
    !isPlatformAdmin(event)
  ) {
    return response(409, {
      error: 'A Quorum edit is in progress for this intent — wait for it to finish first',
      code: 'quorum_edit_active',
    });
  }
  // Cancel supersedes every pending gate, like a restart: the same fence
  // applies. A run that names no stage at all still needs a decision on its
  // first non-automatic stage.
  if (role !== 'owner' && (await enforceStageRoles(projectId)))
    await requireRestartStageDecisions({
      event,
      meta,
      intentId,
      role,
      fallbackStageIds: async () => [
        (await intentMethodology.loadPlan(meta)).plan?.stages.find(
          (stage) => !stage.permissions?.automatic,
        )?.stageId,
      ],
    });
  const responder = getResponder(event);
  const retirementRefused = await retireExecutionGrantsOrRefuse(intentId, 'cancelled', response, {
    ifOrchestratorRunId: meta.orchestratorRunId ?? null,
  });
  if (retirementRefused) return retirementRefused;
  await retireParkedRun(intentId, `cancelled by ${responder.displayName || responder.sub}`);
  // The run is over — free the warm microVM now instead of waiting for the
  // idle reap (the persistent mount survives for a later rewind relaunch).
  // The session of a native intent is stopped once its row is cancelled.
  const native = isNativeExecution(meta);
  if (!native) await stopRuntimeSessions(intentId, meta);
  // Cancelling withdraws a construction autonomy grant, so a later rewind
  // relaunches the intent gated. The grant's provenance keeps who gave it and
  // gains who withdrew it. An intent without a grant writes nothing extra.
  const revokesAutonomy = meta.constructionGateAutonomy === 'autonomous';
  const cancelFrom = (fromStatus, guard = {}) =>
    store.updateExecution({
      executionId: intentId,
      projectId,
      status: 'CANCELLED',
      fromStatus,
      ...guard,
      repairRelaunch: null,
      startedAt: meta.startedAt,
      pendingHumanTaskId: null,
      // A recorded answer whose callback failed is moot once the run ends.
      resumeRequired: null,
      completedAt: new Date().toISOString(),
      ...cancelledRunFence(meta),
      ...(revokesAutonomy
        ? {
            constructionGateAutonomy: null,
            constructionGateAutonomyGrant: {
              ...meta.constructionGateAutonomyGrant,
              revokedAt: new Date().toISOString(),
              revokedBy: responder.sub,
              revokedByName: responder.displayName || null,
              revokedSource: 'cancel',
            },
          }
        : {}),
    });
  let updated;
  try {
    updated = await cancelFrom(meta.status);
  } catch (err) {
    if (err?.name !== 'ConditionalCheckFailedException') throw err;
    const retried = await cancelAfterConflict({ meta, intentId, responder, cancelFrom, response });
    if (retried.refused) return retried.refused;
    updated = retried.updated;
  }
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.execution.cancelled',
      actor: responder.displayName || responder.sub,
      summary: `Run cancelled by ${responder.displayName || 'a project member'}`,
    })
    .catch((err) => logger.error('Cancel event append failed', err));
  if (native) await stopRuntimeSessions(intentId, meta);
  await cleanUpUnusedIntentBranches({ ...meta, ...updated, executionId: intentId });
  return response(200, mapIntent(updated));
};
// A cancelled or repaired-to-FAILED run
// deletes its branches from repositories it never changed. The orchestrator
// does it, as for runs it ends itself, in its own invocation so a cancel or a
// repair never waits for provider calls. Never throws.
// Not for a native intent: preparing its workspace pushes no branch, and the
// orchestrator's cleanup reads the records of a platform run.
const cleanUpUnusedIntentBranches = async (meta) => {
  if (!meta?.executionId || isNativeExecution(meta)) return;
  try {
    await invokeOrchestrator(
      {
        action: 'cleanup-branches',
        projectId: meta.projectId,
        intentId: meta.intentId ?? meta.executionId,
        executionId: meta.executionId,
        runId: meta.orchestratorRunId ?? null,
      },
      { durableExecutionName: `branches-${randomBytes(16).toString('hex')}` },
    );
  } catch (err) {
    logger.error('Unused intent branch cleanup could not be requested', err);
  }
};
// ── Composer (Adaptive Workflows) ────────────────────────────────────────
// "LLM proposes, engine disposes": a compose request only ever produces a
// COMPOSE row carrying a proposal + the plan resolver's authoritative
// verdict. Applying a proposal is a SEPARATE human action (the DRAFT PATCH
// above / the recompose path), which validates again.

// POST .../compose-report-upload — presigned PUT for an external analysis
// report (report-mode compose input). DRAFT only; the key is namespaced
// under this intent so a report can never be smuggled across intents.
const handleComposeReportUpload = async ({ projectId, intentId, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (meta.status !== 'DRAFT') {
    return response(409, { error: `Intent is ${meta.status}, compose applies to DRAFT only` });
  }
  if (!ARTIFACTS_BUCKET()) {
    return response(503, { error: 'Report uploads are not configured' });
  }
  const key = `${composeReportPrefix(intentId)}${randomUUID()}.json`;
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: ARTIFACTS_BUCKET(),
      Key: key,
      ContentType: 'application/json',
    }),
    { expiresIn: 300 },
  );
  return response(200, { uploadUrl, key, expiresIn: 300 });
};

const handleTrackerAttachmentImport = async ({
  body,
  httpMethod,
  projectId,
  intentId,
  sub,
  response,
}) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  if (meta.status !== 'DRAFT')
    return response(409, { error: 'Attachments can only be changed while DRAFT' });
  if (!meta.source) return response(400, { error: 'This intent has no tracker source' });
  if (!ARTIFACTS_BUCKET() || !process.env.TRACKERS_FUNCTION) {
    return response(503, { error: 'Tracker attachment import is not configured' });
  }
  if (httpMethod === 'GET') {
    return response(200, await trackerAttachmentImporter.list(meta, sub));
  }
  const data = body ? JSON.parse(body) : {};
  if (
    typeof data.attachmentId !== 'string' ||
    !data.attachmentId ||
    data.attachmentId.length > 128
  ) {
    return response(400, { error: 'An attachment ID is required' });
  }
  return response(200, await trackerAttachmentImporter.importOne(meta, sub, data.attachmentId));
};

const pendingGateCheck = (intentId, humanTaskId) => ({
  ConditionCheck: {
    TableName: process.env.V2_PROCESS_TABLE,
    Key: humanTaskKey(intentId, humanTaskId),
    ConditionExpression: '#status = :pending',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':pending': 'pending' },
  },
});

const attachmentMutationAccess = async ({ meta, intentId, humanTaskId, sub, role, response }) => {
  if (humanTaskId === undefined) {
    if (meta.status !== 'DRAFT')
      return { error: response(409, { error: 'Attachments can only be changed while DRAFT' }) };
    return { gate: null };
  }
  const gate =
    typeof humanTaskId === 'string'
      ? await store.getHumanTask(intentId, humanTaskId, { consistentRead: true })
      : null;
  if (gate?.status !== 'pending')
    return { error: response(409, { error: 'Gate is no longer pending' }) };
  if (!(await mayActOnGate({ meta, intentId, gate, userId: sub, role, action: 'decide' })))
    throw stageForbidden();
  return { gate };
};

const handleAttachmentUpload = async ({
  event,
  body,
  projectId,
  intentId,
  sub,
  role,
  response,
}) => {
  let meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  const data = body ? JSON.parse(body) : {};
  const { gate, error: accessError } = await attachmentMutationAccess({
    meta,
    intentId,
    humanTaskId: data.humanTaskId,
    sub,
    role,
    response,
  });
  if (accessError) return accessError;
  const questionIndexError = attachmentQuestionIndexError(gate, data.questionIndex);
  if (questionIndexError) return response(400, { error: questionIndexError });
  if (gate && !supportsGateAttachments(meta)) return response(409, GATE_ATTACHMENTS_UNSUPPORTED);
  if (!ARTIFACTS_BUCKET()) return response(503, { error: 'Attachment uploads are not configured' });
  meta = await attachmentCleanup.retryPendingDeletions(meta);
  meta = await withCurrentAnswerAttachments(meta);
  const descriptors = Array.isArray(data.attachments) ? data.attachments : [];
  const current = Array.isArray(meta.attachments) ? meta.attachments : [];
  const pending = activePendingAttachments(meta);
  if (!descriptors.length) return response(400, { error: 'Provide at least one attachment' });
  const validated = descriptors.map(validateAttachmentDescriptor);
  const invalid = validated.find((entry) => entry.error);
  if (invalid) return response(400, { error: invalid.error });
  const capacityError = attachmentCapacityError(
    meta,
    validated.map((entry) => entry.value),
  );
  if (capacityError) return response(400, { error: capacityError });
  const expiresAt = new Date(Date.now() + ATTACHMENT_UPLOAD_TTL_SECONDS * 1000).toISOString();
  const allocated = validated.map(({ value }) => {
    const attachmentId = randomUUID();
    return {
      attachmentId,
      filename: value.filename,
      mimeType: value.mimeType,
      size: value.size,
      s3Key: attachmentStagingKey(intentId, attachmentId, value.extension),
      expiresAt,
      uploadedBy: sub,
      uploadedByName: getResponder(event).displayName,
      ...(gate
        ? {
            humanTaskId: gate.humanTaskId,
            orchestratorRunId: gate.orchestratorRunId ?? null,
            questionIndex: data.questionIndex ?? null,
          }
        : {}),
    };
  });
  try {
    await store.updateExecution({
      executionId: intentId,
      ...(gate
        ? {
            ifOrchestratorRunId: gate.orchestratorRunId,
            additionalWrites: [pendingGateCheck(intentId, gate.humanTaskId)],
            answerAttachments: meta.answerAttachments ?? [],
            pendingGateAttachments: meta.pendingGateAttachments ?? [],
          }
        : { fromStatus: 'DRAFT', attachments: current }),
      ifAttachmentRevision: Number(meta.attachmentRevision ?? 0),
      pendingAttachmentUploads: [...pending, ...allocated],
    });
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') {
      return response(409, {
        error: 'Attachments changed by another collaborator — refresh and retry',
      });
    }
    throw error;
  }
  const uploads = await Promise.all(
    allocated.map(async (attachment) => {
      const post = await createPresignedPost(s3, {
        Bucket: ARTIFACTS_BUCKET(),
        Key: attachment.s3Key,
        Expires: ATTACHMENT_UPLOAD_TTL_SECONDS,
        Fields: { 'Content-Type': attachment.mimeType },
        Conditions: [
          ['eq', '$Content-Type', attachment.mimeType],
          ['content-length-range', attachment.size, attachment.size],
        ],
      });
      return { ...attachment, ...post, expiresIn: ATTACHMENT_UPLOAD_TTL_SECONDS };
    }),
  );
  return response(200, { uploads });
};

const handleListAttachments = async ({ event, projectId, intentId, response }) => {
  let meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  meta = await attachmentCleanup.retryPendingDeletions(meta);
  const { humanTaskId, download } = event.queryStringParameters ?? {};
  if (download) {
    let file = [
      ...executionAttachments(meta),
      ...(meta.pendingGateAttachments ?? []).filter(
        (entry) =>
          entry.s3VersionId && Date.parse(entry.uploadedAt) + GATE_ATTACHMENT_TTL_MS > Date.now(),
      ),
    ].find((entry) => entry.attachmentId === download);
    if (!file) {
      // Superseded files leave META's active list but remain on their saved answer.
      const { humanTasks } = await store.getApprovalGuidanceRecords(intentId);
      file = humanTasks
        .flatMap((task) => task.attachments ?? [])
        .find((entry) => entry.attachmentId === download);
    }
    if (!file) return response(404, { error: 'Attachment not found' });
    const preview =
      event.queryStringParameters?.preview === 'true' &&
      ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(file.mimeType);
    // SVG is inert in an <img>, but direct navigation must download the document.
    const inline = preview && file.mimeType !== 'image/svg+xml';
    const filename = encodeURIComponent(file.filename).replace(
      /['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16)}`,
    );
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: ARTIFACTS_BUCKET(),
        Key: file.s3Key,
        VersionId: file.s3VersionId,
        ResponseContentType: preview ? file.mimeType : 'application/octet-stream',
        ResponseContentDisposition: `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`,
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: ATTACHMENT_UPLOAD_TTL_SECONDS },
    );
    return response(200, { url });
  }
  if (humanTaskId)
    return response(200, {
      attachments: (meta.pendingGateAttachments ?? []).filter(
        (file) => file.humanTaskId === humanTaskId,
      ),
      attachmentRevision: Number(meta.attachmentRevision ?? 0),
    });
  return response(200, {
    attachments: mapIntent(await withCurrentAnswerAttachments(meta)).attachments,
    attachmentRevision: Number(meta.attachmentRevision ?? 0),
  });
};

// Drops the upload reservation of a browser upload that failed, so it stops
// counting against the limits and blocking Start until it expires. The
// reservation took a revision the browser never saw, so this compares against
// the stored revision. An upload that reached S3 anyway is not ingested, and
// the staging lifecycle rule removes it. Returns null when there is none.
const releaseAttachmentUpload = async (intentId, meta, attachmentId) => {
  let current = meta;
  for (let attempt = 0; attempt < ATTACHMENT_PROMOTION_CAS_ATTEMPTS; attempt += 1) {
    const pending = Array.isArray(current.pendingAttachmentUploads)
      ? current.pendingAttachmentUploads
      : [];
    if (!pending.some((entry) => entry.attachmentId === attachmentId)) return null;
    try {
      return await store.updateExecution({
        executionId: intentId,
        fromStatus: 'DRAFT',
        ifAttachmentRevision: Number(current.attachmentRevision ?? 0),
        attachments: Array.isArray(current.attachments) ? current.attachments : [],
        pendingAttachmentUploads: pending.filter((entry) => entry.attachmentId !== attachmentId),
      });
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      if (attempt + 1 === ATTACHMENT_PROMOTION_CAS_ATTEMPTS) throw error;
      current = await store.getExecution(intentId);
      if (!current || current.status !== 'DRAFT') return null;
    }
  }
  return null;
};

const retryAttachmentDeletion = async (intentId, meta, attachmentId, humanTaskId, response) => {
  const retry = pendingAttachmentDeletions(meta).find(
    (entry) =>
      entry.attachmentId === attachmentId && (!humanTaskId || entry.humanTaskId === humanTaskId),
  );
  if (!retry) {
    const released = !humanTaskId && (await releaseAttachmentUpload(intentId, meta, attachmentId));
    if (!released) return response(404, { error: 'Attachment not found' });
    return response(200, {
      attachments: mapIntent(released).attachments,
      attachmentRevision: released.attachmentRevision,
    });
  }
  const cleaned = await attachmentCleanup.retryPendingDeletions(meta);
  return response(200, {
    attachments: mapIntent(cleaned).attachments,
    attachmentRevision: cleaned.attachmentRevision,
  });
};

const handleDeleteAttachment = async ({
  event,
  path,
  projectId,
  intentId,
  sub,
  role,
  response,
}) => {
  // Consistent read: the list below is written back whole.
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  const humanTaskId = event.queryStringParameters?.humanTaskId;
  const { gate, error: accessError } = await attachmentMutationAccess({
    meta,
    intentId,
    humanTaskId: humanTaskId || undefined,
    sub,
    role,
    response,
  });
  if (accessError) return accessError;
  const attachmentId = path.split('/').at(-1);
  const attachmentRevision = Number(event.queryStringParameters?.attachmentRevision);
  if (!Number.isInteger(attachmentRevision) || attachmentRevision < 0) {
    return response(400, { error: 'attachmentRevision must be a non-negative integer' });
  }
  const current = humanTaskId ? (meta.pendingGateAttachments ?? []) : (meta.attachments ?? []);
  if (
    humanTaskId &&
    current.some(
      (entry) => entry.attachmentId === attachmentId && entry.humanTaskId !== humanTaskId,
    )
  ) {
    return response(404, { error: 'Attachment not found on this gate' });
  }
  const pending = activePendingAttachments(meta);
  const pendingDeletions = pendingAttachmentDeletions(meta);
  const attachment = current.find((entry) => entry.attachmentId === attachmentId);
  if (!attachment)
    return retryAttachmentDeletion(intentId, meta, attachmentId, humanTaskId, response);
  // Refuse a caller revision that differs from the one just read: a caller
  // ahead of the read could match a removal that lands before the write and
  // bring its file back.
  const storedRevision = Number(meta.attachmentRevision ?? 0);
  if (attachmentRevision !== storedRevision) {
    return response(409, {
      error: 'Attachments changed by another collaborator — refresh and retry',
    });
  }
  let updated;
  try {
    updated = await store.updateExecution({
      executionId: intentId,
      ...(humanTaskId
        ? {
            ifOrchestratorRunId: gate.orchestratorRunId,
            additionalWrites: [pendingGateCheck(intentId, humanTaskId)],
          }
        : { fromStatus: 'DRAFT' }),
      ifAttachmentRevision: storedRevision,
      [humanTaskId ? 'pendingGateAttachments' : 'attachments']: current.filter(
        (entry) => entry.attachmentId !== attachmentId,
      ),
      pendingAttachmentUploads: pending,
      pendingAttachmentDeletions: [...pendingDeletions, attachment],
    });
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') {
      return response(409, {
        error: 'Attachments changed by another collaborator — refresh and retry',
      });
    }
    throw error;
  }
  updated = await attachmentCleanup.retryPendingDeletions(updated);
  await broadcastToIntentChannel(intentId, {
    action: 'intent.attachments',
    intentId,
    projectId,
  }).catch(() => {});
  return response(200, {
    attachments: mapIntent(updated).attachments,
    attachmentRevision: updated.attachmentRevision,
  });
};

// POST .../compose — start a composer session for this intent.
// Body: { instructions?, reportKey?, repoSignals?, mode? }. Modes:
//   front  (default) — DRAFT only, composed from the draft text;
//   report           — DRAFT only, derived when a reportKey rides along;
//   inflight         — a parked (WAITING) or FAILED run: propose
//                      EXECUTE/SKIP flips for pending stages, with the
//                      run's frozen progress enforced by the compose job.
//                      The proposal applies via POST .../recompose.
// Deterministic-first: when the Admin bypass is enabled and exactly one
// stock scope's keywords match the draft text, a front compose completes
// WITHOUT any LLM call.
const handleComposeIntent = async ({ event, body, projectId, intentId, sub, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (meta.configurationPending) {
    return response(409, {
      error: 'Choose the AI-DLC configuration before composing',
      code: 'intent_configuration_required',
    });
  }
  const data = body ? JSON.parse(body) : {};
  const reportKey = typeof data.reportKey === 'string' && data.reportKey ? data.reportKey : null;
  const mode = data.mode === 'inflight' ? 'inflight' : reportKey ? 'report' : 'front';
  let requestedCli = meta.agentCli ?? null;
  let credentialBinding = meta.credentialBinding ?? null;
  if (mode === 'inflight') {
    if (!['WAITING', 'FAILED'].includes(meta.status)) {
      return response(409, {
        error: `Intent is ${meta.status} — in-flight compose needs a parked or failed run`,
      });
    }
    if (meta.constructionAutonomyMode === 'autonomous') {
      return response(409, {
        error:
          'Construction is running autonomously — recompose is disabled until the swarm finishes or autonomy drops back to gated',
        code: 'autonomous_construction',
      });
    }
    if (!requestedCli) {
      return response(409, {
        error: 'This intent has no pinned agent CLI',
        code: 'agent_cli_required',
      });
    }
  } else if (meta.status !== 'DRAFT') {
    return response(409, { error: `Intent is ${meta.status}, compose applies to DRAFT only` });
  } else {
    requestedCli = typeof data.agentCli === 'string' ? data.agentCli.trim() : '';
    if (!requestedCli) {
      return response(400, {
        error: 'Select an agent CLI before composing with AI',
        code: 'agent_cli_required',
      });
    }
    const resolved = await resolveSelectedAgentCredential(
      {
        projectId,
        userId: sub,
        agentCli: requestedCli,
        runtimeCapabilities: meta.environment,
      },
      { ssm },
    );
    if (resolved.error) {
      return response(resolved.error.statusCode, resolved.error.body);
    }
    credentialBinding = resolved.credentialBinding;
  }
  if (!meta.prompt && !meta.title) {
    return response(400, { error: 'Give the intent a prompt (or title) before composing' });
  }
  const instructions =
    typeof data.instructions === 'string' && data.instructions.trim()
      ? data.instructions.trim().slice(0, 4000)
      : null;
  if (reportKey && !reportKey.startsWith(composeReportPrefix(intentId))) {
    return response(400, { error: 'reportKey does not belong to this intent' });
  }
  // Advisory workspace signals, gathered client-side through the existing
  // authenticated git-provider routes (branch lists, trees). Bounded and
  // shape-checked only — runtime workspace-detection stays authoritative.
  const repoSignals =
    data.repoSignals && typeof data.repoSignals === 'object' && !Array.isArray(data.repoSignals)
      ? JSON.parse(JSON.stringify(data.repoSignals).slice(0, 8192))
      : null;
  const responder = getResponder(event);
  const composeId = randomUUID();
  const intentText = [meta.title, meta.prompt].filter(Boolean).join('\n\n');

  // Deterministic pre-pass: a CLEAN single-scope keyword match (front mode,
  // no steering instructions) resolves without the LLM — unless the Admin
  // switch forces every compose through the composer agent.
  if (mode === 'front' && !instructions && (await fetchComposeLlmBypass()) === 'enabled') {
    const scopeBlocks = meta.methodologyRelease
      ? await loadReleaseClosure({
          s3,
          bucket: ARTIFACTS_BUCKET(),
          methodologyRelease: meta.methodologyRelease,
          ddb,
          tableName: BLOCKS_TABLE(),
        })
          .then((closure) =>
            resolveMethodologyLibrary({
              closure,
              ddb,
              tableName: BLOCKS_TABLE(),
              workflowId: meta.workflowId,
              workflowVersion: meta.workflowVersion,
              methodologyPins: meta.methodologyPins,
            }),
          )
          .then((resolved) => resolved.blocksByType.SCOPE ?? [])
          .catch(() => [])
      : await listMergedBlocks(ddb, BLOCKS_TABLE(), 'SCOPE').catch(() => []);
    const match = matchScopeByKeywords({ text: intentText, scopes: scopeBlocks });
    if (match) {
      const planCheck = await intentMethodology.loadPlan(meta, {
        scope: match.scopeId,
        skipStageIds: null,
        composedGrid: null,
      });
      if (planCheck.valid) {
        const row = await store.createCompose({
          executionId: intentId,
          composeId,
          mode,
          state: 'PENDING',
          source: 'match',
          requestedBy: responder.sub,
          requestedByName: responder.displayName,
          instructions,
        });
        const completed = await store.updateCompose({
          executionId: intentId,
          composeId,
          state: 'COMPLETED',
          fromStates: ['PENDING'],
          fields: {
            proposal: {
              mode: 'matched',
              scope: match.scopeId,
              grid: null,
              rationale: [`keyword match: ${match.matched.join(', ')}`],
              confidence: 1,
            },
            validation: {
              valid: true,
              errors: [],
              warnings: planCheck.warnings ?? [],
              summary: planCheck.plan?.summary ?? null,
            },
          },
        });
        await store
          .appendEvent({
            executionId: intentId,
            type: 'v2.compose.completed',
            actor: 'composer',
            summary: `Deterministic keyword match proposed scope "${match.scopeId}"`,
          })
          .catch(() => {});
        await broadcastToIntentChannel(intentId, {
          action: 'compose.updated',
          intentId,
          projectId,
          compose: mapCompose(completed ?? row),
        });
        return response(201, mapCompose(completed ?? row));
      }
      // A matched-but-unrunnable scope falls through to the composer.
    }
  }

  const composeRuntimeTarget = runtimeTargetInput(meta, AGENTCORE_RUNTIME_ARN());
  if (!composeRuntimeTarget.agentRuntimeArn) {
    return response(503, { error: 'Composer runtime is not configured' });
  }
  // Report excerpt: read + bound the uploaded report server-side so the
  // container payload stays small and the container needs no S3 grant.
  let reportExcerpt = null;
  if (reportKey) {
    try {
      const obj = await s3.send(
        new GetObjectCommand({ Bucket: ARTIFACTS_BUCKET(), Key: reportKey }),
      );
      const text = await obj.Body.transformToString();
      reportExcerpt = text.slice(0, 24 * 1024);
    } catch {
      return response(400, { error: 'Report not found — upload it first' });
    }
  }
  // In-flight context: the run's frozen progress, computed from its own
  // stage rows. `frozenGrid` pins what already happened (the compose job
  // rejects any proposal flipping it); `progressContext` grounds the
  // composer in the live state instead of letting it guess.
  let frozenGrid = null;
  let requiredStageIds = null;
  let progressContext = null;
  if (mode === 'inflight') {
    const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
    const byStage = new Map();
    for (const stageRow of records.stages ?? []) {
      if (!stageRow.stageId) continue;
      if (!byStage.has(stageRow.stageId)) byStage.set(stageRow.stageId, new Set());
      byStage.get(stageRow.stageId).add(stageRow.state);
    }
    frozenGrid = {};
    const lines = [];
    for (const [stageId, states] of byStage) {
      const ran = ['SUCCEEDED', 'RUNNING', 'WAITING_FOR_HUMAN', 'FAILED'].some((s) =>
        states.has(s),
      );
      // Frozen = what POST /recompose refuses to change: a stage that ran, or
      // one skipped earlier. A row that is only PENDING or QUEUED (a reset,
      // a fan-out) has not happened yet and stays the composer's to flip.
      if (ran) frozenGrid[stageId] = 'EXECUTE';
      else if (states.has('SKIPPED')) frozenGrid[stageId] = 'SKIP';
      lines.push(`- ${stageId}: ${[...states].join('/')}`);
    }
    // With stage skipping off, POST /recompose refuses a grid that drops a
    // required stage of the current plan (stageSkipBlockReason): pin those as
    // EXECUTE too, so the composer is told and a proposal dropping one fails
    // in the compose job (pinFrozenStages), not at Apply.
    if (meta.stageSkipping !== 'enabled') {
      const currentPlan = await intentMethodology.loadPlan(meta);
      if (!currentPlan.valid || !currentPlan.plan) {
        return response(409, {
          error: 'Execution plan cannot be resolved',
          errors: currentPlan.errors,
        });
      }
      const pinned = currentPlan.plan.stages.filter(
        (stage) => !frozenGrid[stage.stageId] && stageSkipBlockReason(stage) !== null,
      );
      if (pinned.length > 0) {
        lines.push(
          'Stage skipping is off for this intent: every stage marked "required" below must stay EXECUTE.',
        );
      }
      if (pinned.length > 0) requiredStageIds = pinned.map((stage) => stage.stageId);
      for (const stage of pinned) {
        frozenGrid[stage.stageId] = 'EXECUTE';
        lines.push(`- ${stage.stageId}: required, keep EXECUTE`);
      }
    }
    progressContext = lines.length ? lines.join('\n') : '(no stage has run yet)';
  }
  const row = await store.createCompose({
    executionId: intentId,
    composeId,
    mode,
    state: 'PENDING',
    source: 'llm',
    requestedBy: responder.sub,
    requestedByName: responder.displayName,
    instructions,
    reportKey,
  });
  // The compose job runs in the background after the runtime accepts it, and
  // nothing here learns when it ends: its grant lives no longer than the job
  // can (COMPOSE_GRANT_TTL_SECONDS), or with the execution on a cancel,
  // rewind, recompose, repair or delete. A dispatch that fails or is refused
  // never started a job, so its grant is retired at once.
  let composeGrant = null;
  try {
    composeGrant = await issueSyncGatewayGrant(
      'compose-plan-start',
      { projectId, intentId },
      { ttlSeconds: COMPOSE_GRANT_TTL_SECONDS },
    );
    const { agentCredentialGrant, agentSandbox } = await prepareInvocationAgentAuth({
      purpose: 'compose',
      projectId,
      executionId: intentId,
      credentialBinding,
      agentCli: requestedCli,
      runtimeCapabilities: meta.environment,
    });
    const res = await agentcore.send(
      new InvokeAgentRuntimeCommand({
        ...composeRuntimeTarget,
        // A FRESH throwaway session per compose, never the intent's own
        // session. Compose is stateless (no workspace/conversation to
        // preserve), and dispatching it to `aidlc-intent-<id>` had two
        // failure modes: an EXISTING intent microVM kept serving the
        // image it was booted with (zombie-session field incident — a
        // redeploy never reached composes for drafts that had composed
        // once), and it spawned the intent's long-lived session early,
        // pinning the future RUN to compose-time code.
        runtimeSessionId: composeSessionIdFor(composeId),
        contentType: 'application/json',
        accept: 'application/json',
        payload: Buffer.from(
          JSON.stringify({
            command: 'compose-plan-start',
            projectId,
            intentId,
            executionId: intentId,
            composeId,
            mode,
            workflowId: meta.workflowId,
            workflowVersion: meta.workflowVersion,
            prompt: intentText,
            requestedCli,
            agentSandbox,
            ...(credentialBinding ? { credentialBinding } : {}),
            ...(agentCredentialGrant ? { agentCredentialGrant } : {}),
            ...(instructions ? { instructions } : {}),
            ...(repoSignals ? { repoSignals } : {}),
            ...(reportExcerpt ? { reportExcerpt } : {}),
            ...(frozenGrid && Object.keys(frozenGrid).length ? { frozenGrid } : {}),
            ...(requiredStageIds ? { requiredStageIds } : {}),
            ...(progressContext ? { progressContext } : {}),
            ...(meta.methodologyRelease ? { methodologyRelease: meta.methodologyRelease } : {}),
            // The settings this intent already runs with, and the scope
            // whose own values they override. The composer is grounded in
            // the EFFECTIVE values rather than the subset a member changed,
            // which is what lets the annex forbid it reading them off disk.
            ...(meta.aidlcSettings ? { aidlcSettings: meta.aidlcSettings } : {}),
            ...(composePolicyScope(meta) ? { policyScope: composePolicyScope(meta) } : {}),
            ...(meta.methodologyRelease && meta.methodologyPins
              ? { methodologyPins: meta.methodologyPins }
              : {}),
            ...composeGrant.fields,
          }),
        ),
      }),
    );
    const text = res.response ? await res.response.transformToString() : '';
    const accepted = text ? JSON.parse(text) : {};
    if (accepted.ok === false) {
      throw new Error(accepted.reason ?? 'compose dispatch refused');
    }
  } catch (err) {
    await composeGrant?.retire();
    // The accept failed — terminalize the row so the UI never spins on a
    // compose no container is running.
    await store
      .updateCompose({
        executionId: intentId,
        composeId,
        state: 'FAILED',
        fromStates: ['PENDING'],
        fields: { failureReason: `dispatch failed: ${err.message}` },
      })
      .catch(() => {});
    return response(503, { error: `Compose dispatch failed: ${err.message}` });
  }
  return response(202, mapCompose(row));
};

// GET .../composes — the intent's composer sessions (the compose page
// seeds from this, then follows compose.updated broadcasts).
const handleListComposes = async ({ projectId, intentId, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const rows = await store.listComposes(intentId);
  return response(200, { composes: rows.map(mapCompose) });
};

// PATCH /projects/{projectId}/intents/{intentId} — DRAFT-only header edit.
// The collaborative draft page auto-saves the shared prompt/title and the
// scope / composed-grid / skip selections here (the Yjs doc is transport;
// this row is durability — Yjs docs evaporate ~60s after the last client).
// Everything is re-validated exactly like create; a non-DRAFT intent is
// immutable through this route (its plan is pinned by the running/finished
// execution).
const handleUpdateIntent = async ({ event, body, projectId, intentId, response, sub, g, role }) => {
  let meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const data = body ? JSON.parse(body) : {};
  if (data.configuration !== undefined) {
    return handleConfigureIntent({ event, data, projectId, intentId, response, sub, g, role });
  }
  if (meta.configurationPending) {
    const unexpected = Object.keys(data).filter(
      (key) => !['title', 'prompt', 'source', 'ifDraftRevision'].includes(key),
    );
    if (unexpected.length)
      return response(400, {
        error: 'Configure the intent before editing execution settings',
        fields: unexpected,
      });
  }
  // The engine is fixed when the intent is created. Refused by name rather
  // than ignored, so a caller never believes it switched engines.
  if (data.engine !== undefined) {
    return response(400, {
      error: 'engine cannot be changed after creation',
      code: 'engine_immutable',
    });
  }
  // A native draft has no stage plan to select, so the plan inputs are refused
  // before any of them reaches the plan resolution below.
  if (isNativeExecution(meta)) {
    const unsupported = nativeUnsupportedInputError(data);
    if (unsupported) return response(400, unsupported);
  }
  // The body's conversation language as a raw tag (#784). The object form is a
  // reopened draft echoing a stored value; it is accepted ONLY with a string
  // tag, so a malformed object cannot masquerade as an explicit clear — it
  // falls through to normalization, which rejects a non-string.
  const rawConversationLanguage =
    typeof data.conversationLanguage === 'object' &&
    data.conversationLanguage !== null &&
    typeof data.conversationLanguage.tag === 'string'
      ? data.conversationLanguage.tag
      : data.conversationLanguage;
  // The settings path normalises against this row and diffs the timeline
  // against it, so on that path the row has to be the exact pre-image this
  // write replaces — it is re-read CONSISTENTLY rather than letting a
  // replication lag become a refusal. A body that MENTIONS the field pays
  // for that read whatever it carries: whether `aidlcSettings: null` clears
  // a recorded override or asks for nothing (see `settingsRequested` below)
  // is decided by the row, so a lagging read must not be what decides it.
  // Only this path pays: a save that neither mentions settings nor finds any
  // recorded keeps the single eventually consistent read it has always made,
  // which is the save every unpinned, 2.3.3, 2.8.2 and 2.9.0 draft makes.
  //
  // The conversation-language diff decides whether the save writes the field
  // at all, so it needs the same exact pre-image whenever the body mentions the
  // language. A stale row that already shows the requested tag would otherwise
  // drop a real change: the draft revision is read consistently elsewhere, so
  // the CAS below does not catch a stale language value.
  //
  // A native draft's model change is merged into the stored per-CLI map and
  // diffed against it, so it needs that pre-image for the same reason.
  const cliModelsRequested = isNativeExecution(meta) && data.cliModels !== undefined;
  if (
    data.aidlcSettings !== undefined ||
    meta.aidlcSettings ||
    data.conversationLanguage !== undefined ||
    cliModelsRequested
  ) {
    meta = (await store.getExecution(intentId, { consistentRead: true })) ?? meta;
  }
  // A body that carries `aidlcSettings: null` for an intent that has none
  // asks for nothing: it is not a settings change, and treating it as one
  // is what would put every draft that has no settings — every unpinned,
  // 2.3.3, 2.8.2 and 2.9.0 draft — on the settings path, with its extra
  // plan resolution, its revision pre-check and an `aidlcSettings`
  // attribute on a META row that never had one.
  const settingsRequested =
    data.aidlcSettings !== undefined && !(data.aidlcSettings === null && !meta.aidlcSettings);
  if (meta.status !== 'DRAFT') {
    // A settings change after the run started is refused by name: the
    // dialect annex tells the agent a human changes settings on the intent,
    // and this is the endpoint saying a human cannot either, once it is
    // running. Its own code, because "the draft is closed" and "this
    // setting is now part of a running plan" are different refusals.
    if (settingsRequested) {
      return response(409, {
        error: `Intent is ${meta.status}; its AI-DLC settings were locked when the run started`,
        code: 'settings_locked',
      });
    }
    return response(409, {
      error: `Intent is ${meta.status}, only DRAFT intents are editable`,
    });
  }
  const patch = {};
  let authoredSettings = null;
  let settingsDropped = [];
  let settingsScope = null;
  let settingsChanged = false;
  if (data.title !== undefined) {
    if (data.title !== null && typeof data.title !== 'string') {
      return response(400, { error: 'title must be a string or null' });
    }
    patch.title = data.title === null ? null : data.title.trim() || null;
  }
  if (data.prompt !== undefined) {
    if (data.prompt !== null && typeof data.prompt !== 'string') {
      return response(400, { error: 'prompt must be a string or null' });
    }
    patch.prompt = data.prompt === null ? null : data.prompt.trim() || null;
  }
  if (data.source !== undefined) {
    patch.source = await readDraftSource(g, projectId, data.source);
    if (!patch.source)
      return response(400, { error: 'Choose an issue from a tracker connected to this space' });
  }
  if (data.composedGrid !== undefined) {
    const { value, error: gridError } = normalizeComposedGrid(data.composedGrid);
    if (gridError) return response(400, { error: gridError });
    patch.composedGrid = value; // null clears
  }
  // The stock scope a composed grid runs on. Verified against the pinned
  // workflow's own scope vocabulary below, together with the grid itself.
  if (data.policyScope !== undefined) {
    if (data.policyScope !== null && (typeof data.policyScope !== 'string' || !data.policyScope)) {
      return response(400, { error: 'policyScope must be a non-empty scope name or null' });
    }
    patch.policyScope = data.policyScope || null; // null clears
  }
  if (data.skipStageIds !== undefined) {
    if (data.skipStageIds !== null && !Array.isArray(data.skipStageIds)) {
      return response(400, { error: 'skipStageIds must be an array of stage ids or null' });
    }
    const normalized = normalizeSkipStageIds(data.skipStageIds ?? []);
    if (normalized && meta.stageSkipping !== 'enabled') {
      return response(400, {
        error: 'Stage skipping is disabled for this intent — skipStageIds is not accepted',
      });
    }
    patch.skipStageIds = normalized; // null clears
  }
  if (data.scope !== undefined) {
    if (typeof data.scope !== 'string' || !data.scope) {
      return response(400, { error: 'scope must be a non-empty string' });
    }
    patch.scope = data.scope;
  }
  // Conversation language override (#784): re-resolved from the tag here, like
  // the space PUT, so the stored display names can never disagree with the
  // stored tag. `null` clears — the run then states no language at all, which
  // is deliberately different from "the space's current value" (the intent is
  // a snapshot; the space is not re-read after create).
  //
  // An invalid value in a body that also carries other fields is DROPPED (the
  // stored language is kept) and named in the response, never a 400: the
  // collaborative autosave sends the language beside the title and prompt, so
  // refusing the body would stop every member's draft from persisting over
  // one bad tag — for example one the browser's newer ICU names but this
  // runtime's does not. A body that carries ONLY the language keeps the 400,
  // the answer a direct caller can act on.
  let conversationLanguageChanged = false;
  let conversationLanguageDropped = null;
  if (data.conversationLanguage !== undefined) {
    const normalized = normalizeConversationLanguage(rawConversationLanguage);
    if (normalized.error) {
      if (Object.keys(data).filter((key) => key !== 'ifDraftRevision').length === 1) {
        return response(400, { error: normalized.error.message, code: normalized.error.code });
      }
      conversationLanguageDropped = normalized.error.message;
    } else {
      conversationLanguageChanged =
        (meta.conversationLanguage?.tag ?? null) !== (normalized.value?.tag ?? null);
      if (conversationLanguageChanged) patch.conversationLanguage = normalized.value; // null clears
    }
  }
  // The model a native draft runs a CLI with. A native intent has no stage plan
  // whose agents could name a model, so the member picks it on the draft. The
  // change lands on the per-CLI snapshot the draft took from the space, which
  // is where a run reads its model from: a model id sets that CLI's model, null
  // removes it, and a CLI the body does not name keeps its value. A platform
  // draft does not read the field, as before.
  let cliModelsChanged = false;
  if (cliModelsRequested) {
    const next = patchCliModels(meta.cliModels, data.cliModels);
    if (!next.valid) {
      return response(400, { error: 'Invalid cliModels configuration', issues: next.issues });
    }
    cliModelsChanged = next.changed;
    if (cliModelsChanged) patch.cliModels = next.value;
  }
  // Per-intent AI-DLC settings travel with the selection they belong to, in
  // this one body, under this one CAS — which is what makes them
  // unorderable against it. A caller that sends settings WITHOUT the
  // selection is refused by name rather than having them validated against
  // a snapshot that may describe a different selection: that is the whole
  // mechanism by which a stale read could silently authorise a setting the
  // current scope does not offer. The collaborative page always sends the
  // full selection, so this is invisible in normal use.
  if (settingsRequested && data.scope === undefined && data.composedGrid === undefined) {
    return response(400, {
      error:
        'Send the scope or the composed grid in the same request as aidlcSettings — settings are validated against the selection they belong to',
      code: 'selection_required_with_settings',
    });
  }
  if (Object.keys(patch).length === 0) {
    return response(400, { error: 'Nothing to update' });
  }
  // Plan re-validation when the projection inputs change. The effective
  // combination (patched value where supplied, current META otherwise) must
  // resolve — mirrors create so a broken draft can never reach Start.
  if (
    patch.scope !== undefined ||
    patch.composedGrid !== undefined ||
    patch.policyScope !== undefined ||
    patch.skipStageIds !== undefined ||
    settingsRequested
  ) {
    const effScope = patch.scope ?? meta.scope;
    const effGrid =
      patch.composedGrid !== undefined ? patch.composedGrid : (meta.composedGrid ?? null);
    // The grid absorbs redundant overlay skips (composed-grid.js): a
    // shared-draft flow can legitimately pair "deselect X" with a grid
    // that later flips X to SKIP — persist the pruned overlay so the
    // pinned combination always resolves.
    const effSkips = pruneSkipsForGrid(
      patch.skipStageIds !== undefined ? patch.skipStageIds : (meta.skipStageIds ?? null),
      effGrid,
    );
    if (effGrid && (patch.skipStageIds !== undefined || patch.composedGrid !== undefined)) {
      patch.skipStageIds = effSkips;
    }
    if (!effGrid) {
      const scopes = await intentMethodology.loadScopes(meta);
      if (!scopes.includes(effScope)) {
        return response(400, {
          error: `Unknown scope "${effScope}" for workflow "${meta.workflowId}"`,
          scopes,
        });
      }
    }
    // A base scope belongs to a GRID, so clearing the grid clears it in the
    // SAME write. A row that kept the previous base would apply it to no
    // grid: every later save and Start would be refused, and no client
    // could repair it, because the field only travels with a grid. An
    // explicitly sent base scope without a grid is still a 400, because
    // that is a caller describing a selection that names its scope
    // directly.
    let effPolicyScope =
      patch.policyScope !== undefined ? patch.policyScope : (meta.policyScope ?? null);
    if (!effGrid && effPolicyScope) {
      if (patch.policyScope) {
        return response(400, {
          error: 'policyScope applies to a composed stage grid; send the scope itself instead',
        });
      }
      effPolicyScope = null;
      patch.policyScope = null;
    }
    // Which settings EXIST is decided by the selection, so the authored map
    // is resolved from the selection in THIS body — never from a stored
    // snapshot that may describe a different one — and the settings are
    // normalised against it before anything is stored or re-validated.
    //
    // A selection change that carries NO settings normalises the recorded
    // ones too, in the same write: the run honours whatever META holds, so
    // a scope that does not author a recorded override must not leave it
    // there to be honoured. The withdrawal is recorded by the same write.
    const selectionChanged =
      patch.scope !== undefined ||
      patch.composedGrid !== undefined ||
      patch.policyScope !== undefined;
    settingsChanged = settingsRequested || (selectionChanged && Boolean(meta.aidlcSettings));
    if (settingsChanged) {
      const authoredCheck = await intentMethodology.loadPlan(meta, {
        scope: effScope,
        skipStageIds: effSkips ?? null,
        composedGrid: effGrid ?? null,
        policyScope: effPolicyScope,
        intentSettings: null,
      });
      if (!authoredCheck.valid) {
        return response(400, {
          error: `The requested draft changes are not runnable for workflow "${meta.workflowId}"`,
          errors: authoredCheck.errors ?? [],
        });
      }
      authoredSettings = authoredCheck.plan?.aidlcSettingsAuthored ?? {};
      const normalized = normalizeAidlcSettings({
        settings: settingsRequested ? data.aidlcSettings : meta.aidlcSettings,
        authored: authoredSettings,
      });
      if (normalized.error) return response(400, normalized.error);
      patch.aidlcSettings = normalized.value;
      settingsDropped = normalized.dropped ?? [];
    }
    const planCheck = await intentMethodology.loadPlan(meta, {
      scope: effScope,
      skipStageIds: effSkips ?? null,
      composedGrid: effGrid ?? null,
      policyScope: effPolicyScope,
      ...(patch.aidlcSettings !== undefined ? { intentSettings: patch.aidlcSettings } : {}),
    });
    if (!planCheck.valid) {
      return response(400, {
        error: `The requested draft changes are not runnable for workflow "${meta.workflowId}"`,
        errors: planCheck.errors ?? [],
      });
    }
    // The base is honoured ONLY on a catalog that authors the per-intent
    // settings, so the catalog's own answer — carried beside the plan this
    // resolution already produced — decides what happens to it here.
    //
    // On any other library the base resolves nothing the run reads, so it
    // is DROPPED rather than refused and rather than stored: the page
    // records the base for every stock scope, and an unpinned, 2.3.3,
    // 2.8.2 or 2.9.0 draft must keep both the save it always made and the
    // row it always had. Dropping it also repairs a row an older bundle
    // left behind. Where the base IS honoured it has to name a real scope
    // block, or a customized grid would quietly run with no policy at all.
    if (effPolicyScope && !planCheck.aidlcSettingsAware) {
      effPolicyScope = null;
      patch.policyScope = null;
    } else if (effPolicyScope) {
      const scopes = await intentMethodology.loadScopes(meta);
      if (!scopes.includes(effPolicyScope)) {
        return response(400, {
          error: `Unknown policyScope "${effPolicyScope}" for workflow "${meta.workflowId}"`,
          scopes,
        });
      }
    }
    patch.planWarnings = planCheck.warnings?.length ? planCheck.warnings : null;
    settingsScope = effPolicyScope ?? effScope;
  }
  if (!Number.isSafeInteger(data.ifDraftRevision) || data.ifDraftRevision < 0) {
    return response(428, {
      error: 'Read the edit state before saving',
      code: 'edit_precondition_required',
    });
  }
  // The settings were normalised against the selection in this body and the
  // timeline diff is taken from the row read above, so that row has to be
  // the exact pre-image this CAS replaces. The read is consistent on this
  // path, so this is a real concurrent edit rather than a replication lag,
  // and it is refused here rather than producing a correct write with a
  // timeline entry describing a change nobody made.
  if (settingsChanged && (meta.draftRevision ?? 0) !== data.ifDraftRevision) {
    return response(409, {
      error: 'Draft changed while saving — retry from the current document',
      code: 'edit_conflict',
    });
  }
  let updated;
  try {
    updated = await store.updateExecution({
      executionId: intentId,
      // CAS on DRAFT so a concurrent Start can never race a header edit
      // into a launched run.
      fromStatus: 'DRAFT',
      ifDraftRevision: data.ifDraftRevision,
      ...patch,
    });
  } catch (err) {
    if (err?.name === 'ConditionalCheckFailedException') {
      return response(409, {
        error: 'Draft changed while saving — retry from the current document',
        code: 'edit_conflict',
      });
    }
    throw err;
  }
  // One timeline event per changed key, from the pre-image this write
  // replaced, with the authenticated caller of THIS request as the actor.
  // Because the diff comes from the row the CAS condition bound, the audit
  // cannot attribute a change this write did not make. Appended after the
  // successful write, best-effort with a logged failure — the same contract
  // the existing event appends have, and not a transactional-durability
  // claim.
  if (settingsChanged) {
    const editor = getResponder(event);
    for (const summary of describeAidlcSettingsChange({
      previous: meta.aidlcSettings ?? null,
      next: patch.aidlcSettings ?? null,
      authored: authoredSettings,
      dropped: settingsDropped,
      scope: settingsScope,
    })) {
      await store
        .appendEvent({
          executionId: intentId,
          type: 'v2.intent.settings.changed',
          actor: editor.displayName || editor.sub,
          summary,
        })
        .catch((err) => logger.error('AI-DLC settings event append failed', err));
    }
  }
  if (conversationLanguageChanged) {
    const editor = getResponder(event);
    for (const summary of describeConversationLanguageChange({
      previous: meta.conversationLanguage ?? null,
      next: patch.conversationLanguage ?? null,
    })) {
      await store
        .appendEvent({
          executionId: intentId,
          type: 'v2.intent.settings.changed',
          actor: editor.displayName || editor.sub,
          summary,
        })
        .catch((err) => logger.error('Conversation language event append failed', err));
    }
  }
  if (cliModelsChanged) {
    const editor = getResponder(event);
    for (const summary of describeCliModelsChange({
      previous: meta.cliModels ?? null,
      next: patch.cliModels,
    })) {
      await store
        .appendEvent({
          executionId: intentId,
          type: 'v2.intent.settings.changed',
          actor: editor.displayName || editor.sub,
          summary,
        })
        .catch((err) => logger.error('CLI model event append failed', err));
    }
  }
  return response(200, {
    ...mapIntent(updated),
    // The settings this selection does not author, so the page can say
    // which choice the scope change withdrew. Omitted when nothing was
    // dropped, which is every save of every intent that has no settings.
    ...(settingsDropped.length
      ? { aidlcSettingsDropped: settingsDropped.map(({ key }) => key) }
      : {}),
    // The invalid language this save carried and did not apply (see above).
    ...(conversationLanguageDropped
      ? { conversationLanguageDropped: conversationLanguageDropped }
      : {}),
  });
};

// DELETE /projects/{projectId}/intents/{intentId}
// Permanently remove an intent: the Neptune subgraph (anchor + everything
// it CONTAINS + discussion threads), the entire EXEC#<id> DynamoDB
// partition, and the intent-scoped realtime Yjs documents. Owner/admin
// only (destructive, matches repo removal). A RUNNING intent is refused —
// its durable orchestrator + AgentCore session are live and would write
// into the deleted partition; any other non-terminal status is first
// retired exactly like cancel (supersede pending gates, wake the parked
// orchestrator with a cancel sentinel) so nothing resumes afterwards.
// Deletion order is deliberate: Yjs docs → Neptune → DynamoDB (META last),
// so a partial failure leaves the intent listed and the delete retryable.
const handleDeleteIntent = async ({
  event,
  projectId,
  intentId,
  auth,
  g,
  response,
  cleanupDeadline,
}) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  if (auth.role !== 'owner') {
    return response(403, { error: 'Only project owners can delete intents' });
  }
  // The two-pass, intent_id-guarded cascade (Yjs → Neptune → DynamoDB) lives
  // in shared/intent-deletion so the projects lambda reuses it verbatim on a
  // project delete. force:false → a RUNNING run is refused (IntentRunningError
  // → 409) instead of deleted out from under its live orchestrator.
  const responder = getResponder(event);
  try {
    await deleteIntentCascade({
      cleanupDeadline,
      g,
      store,
      ddb,
      agentcore,
      lambdaClient,
      intentId,
      meta,
      yjsTable: process.env.YJS_DOCUMENTS_TABLE,
      agentcoreRuntimeTarget: runtimeTargetInput(meta, AGENTCORE_RUNTIME_ARN()),
      sessionCleanupStore,
      artifactsBucket: ARTIFACTS_BUCKET(),
      actor: responder.displayName || responder.sub,
      retireExecutionGrants: async (reason) => {
        const retired = await retireExecutionGrants(intentId, reason, {
          ifOrchestratorRunId: meta.orchestratorRunId ?? null,
        });
        if (retired?.superseded) throw new StaleRunRequestError(intentId);
      },
      force: false,
    });
  } catch (err) {
    if (err instanceof IntentRunningError) {
      return response(409, {
        error:
          'Intent is RUNNING, cannot delete — wait for it to park or finish, or cancel it first',
      });
    }
    if (err instanceof GatewayGrantRetirementError) return grantRetirementUnavailable(response);
    if (err instanceof StaleRunRequestError) return staleRunRequest(response);
    if (err instanceof SessionReleaseHandoffError) {
      // Nothing was removed: the intent still owns its workspace sessions.
      logger.error('Intent delete: workspace release could not be handed off', err, {
        intentId,
        sessionIds: err.sessionIds,
      });
      return response(503, {
        error: 'Could not release the intent workspaces right now; nothing was deleted. Retry.',
        code: err.code,
      });
    }
    throw err;
  }

  logger.info('Intent deleted', {
    intentId,
    deletedBy: responder.sub,
    projectId,
    priorStatus: meta.status,
  });
  return response(204, {});
};

// POST /projects/{projectId}/intents/{intentId}/derive
// Manual graph-projection backfill (platform admin): re-run the
// derive-artifacts command over ALL of the intent's current artifacts —
// e.g. to project intents that predate the derivation feature, or to apply
// enrichment after flipping the Admin toggle. Idempotent (the command
// upserts by deterministic ids and supersedes stale rows) and safe to run
// repeatedly; refused while RUNNING to keep out of a live stage's way.
const handleDeriveIntent = async ({ event, projectId, intentId, response }) => {
  const denied = requirePlatformAdmin(event);
  if (denied) return response(denied.statusCode, { error: denied.error, code: denied.code });
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const deriveRuntimeTarget = runtimeTargetInput(meta, AGENTCORE_RUNTIME_ARN());
  if (!deriveRuntimeTarget.agentRuntimeArn) {
    return response(500, { error: 'Agent runtime is not configured' });
  }
  if (meta.status === 'RUNNING') {
    return response(409, { error: 'Intent is RUNNING — the run derives after each stage' });
  }
  const payload = {
    command: 'derive-artifacts',
    projectId,
    intentId,
    executionId: intentId,
    // No stageInstanceId / artifactTypes: the whole intent is the target.
    enrichment: meta.deriveEnrichment === 'llm' ? 'llm' : 'off',
    ...(meta.agentCli ? { requestedCli: meta.agentCli } : {}),
    ...(meta.cliModels ? { cliModels: meta.cliModels } : {}),
    ...(meta.tierModels ? { tierModels: meta.tierModels } : {}),
  };
  // The derive mutates the projection, so its result is returned even when
  // the grant's retirement afterwards fails (logged, jti kept on META) —
  // unless the jti could not be recorded either: then 503.
  let deriveGrant = null;
  try {
    const { agentCredentialGrant, agentSandbox } = await prepareInvocationAgentAuth({
      purpose: 'execution',
      projectId,
      executionId: intentId,
      credentialBinding: meta.credentialBinding,
      agentCli: meta.agentCli,
      runtimeCapabilities: meta.environment,
    });
    deriveGrant = await issueSyncGatewayGrant(payload.command, { projectId, intentId });
    const res = await agentcore.send(
      new InvokeAgentRuntimeCommand({
        ...deriveRuntimeTarget,
        runtimeSessionId: runtimeSessionIdFor(intentId),
        contentType: 'application/json',
        accept: 'application/json',
        payload: Buffer.from(
          JSON.stringify({
            ...payload,
            agentSandbox,
            ...(agentCredentialGrant ? { agentCredentialGrant } : {}),
            ...deriveGrant.fields,
          }),
        ),
      }),
    );
    // The command is over once its whole response body has arrived.
    const text = res.response ? await res.response.transformToString() : '';
    const deriveGrantRetirement = await deriveGrant.retire();
    deriveGrant = null;
    if (deriveGrantRetirement === 'unrecorded') return grantRetirementUnrecorded(response);
    const out = text ? JSON.parse(text) : {};
    if (out.ok === false) {
      return response(422, {
        error: out.reason ?? 'derive_failed',
        detail: out.detail ?? null,
      });
    }
    return response(200, {
      ok: true,
      artifacts: out.artifacts ?? [],
      sections: out.sections ?? 0,
      items: out.items ?? 0,
      citations: out.citations ?? 0,
      enrichment: out.enrichment ?? 'off',
      enriched: out.enriched ?? 0,
    });
  } catch (err) {
    logger.error('[derive] runtime invoke failed', err);
    if (deriveGrant && (await deriveGrant.retire()) === 'unrecorded') {
      return grantRetirementUnrecorded(response);
    }
    return response(502, { error: 'Failed to invoke the derive runtime' });
  }
};

// POST /projects/{projectId}/intents/{intentId}/delivery
// Publication recovery is independent of stage recovery and always scoped
// to the current run. Preview performs reads only, including old executions.
const handleRetryDelivery = async ({ g, body, projectId, intentId, sub, response }) => {
  const records = await store.getExecutionRecords(intentId, {
    includeOutputs: false,
    consistentRead: true,
  });
  const meta = records.meta;
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  const input = body ? JSON.parse(body) : {};
  try {
    const resolved = await intentMethodology.loadPlan(meta);
    if (!resolved.valid || !resolved.plan)
      return response(409, { error: 'Couldn’t check the workflow used for this run.' });
    const preview = await previewDelivery({
      meta,
      records,
      plan: resolved.plan,
      graphPrs: usesLegacyPrRecords(records) ? await fetchPullRequests(g, intentId) : [],
      operation: sourceControlOperation,
    });
    if (input.preview)
      return response(200, { ...preview, delivery: deliveryView(meta, preview.delivery) });
    if (!input.previewToken || input.previewToken !== preview.previewToken)
      return response(409, {
        error: 'The branch or pull request changed. Check again.',
        code: 'delivery_preview_changed',
      });
    const claimed = await store.claimDelivery({
      meta,
      delivery: { ...preview.delivery, requestedBy: sub },
      attemptId: randomUUID(),
      ifUnitPlan: records.unitPlan,
    });
    try {
      await lambdaClient.send(
        new InvokeCommand({
          FunctionName: ORCHESTRATOR_FN(),
          InvocationType: 'Event',
          DurableExecutionName: `delivery-${randomBytes(16).toString('hex')}`,
          Payload: Buffer.from(
            JSON.stringify({
              action: 'retry-delivery',
              projectId,
              intentId,
              executionId: intentId,
              runId: meta.orchestratorRunId,
              attemptId: claimed.attemptId,
            }),
          ),
        }),
      );
    } catch {
      // An invocation timeout can mean accepted. Keep the bounded lease:
      // immediately releasing it could overlap an already running publisher.
      return response(202, {
        delivery: deliveryView(meta, claimed),
        message: 'Refresh the page to check whether a pull request was opened.',
      });
    }
    return response(202, { delivery: deliveryView(meta, claimed) });
  } catch (error) {
    if (
      error.statusCode === 409 ||
      ['ConditionalCheckFailedException', 'TransactionCanceledException'].includes(error.name)
    )
      return response(409, {
        error:
          error.statusCode === 409
            ? error.message
            : 'The run changed. Refresh the page and check for pull requests again.',
        code: error.code ?? 'delivery_changed',
      });
    throw error;
  }
};

// POST /projects/{projectId}/intents/{intentId}/repair
// Recover a parallel section whose stage callbacks became orphaned. This is
// intentionally narrower than rewind: merged units remain merged, pending
// dependents remain pending, and every active lane in the affected section
// is replayed from the section start so a sibling that consumed the wrong
// gate answer cannot be integrated.
const handleRepairIntent = async ({ event, projectId, intentId, g, response, role }) => {
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const validationDenied = validationIntentDenied(event, meta, response);
  if (validationDenied) return validationDenied;
  if (!['RUNNING', 'WAITING', 'FAILED'].includes(meta.status)) {
    return response(409, { error: `Intent is ${meta.status}; no active run can be repaired` });
  }

  // The relaunch of a repair whose cleanup is done: guarded on the retired
  // run id the repair wrote and on META owing no grant retirement. Shared
  // by a fresh repair and by a retry that resumes a recorded relaunch
  // (META.repairRelaunch) whose guarded write was refused.
  const relaunchRepair = async ({
    repairId,
    retiredRunId,
    sectionIndex,
    fromStageId,
    laneSlugs,
    archivedArtifactCount,
    mcpLaunchUpdate,
  }) => {
    const relauncher = getResponder(event);
    const durableExecutionName = durableExecutionNameForIntent(intentId);
    // Fenced on the retired run id and on META owing no grant retirement (a
    // derive may have recorded a jti since the pending ones were retired);
    // on a refusal the old run is already retired and META keeps the
    // recorded relaunch, so the repair can simply be retried. The recorded
    // relaunch is cleared only once the orchestrator is invoked, so a
    // failed invoke (rolled back to FAILED) is resumable too.
    let relaunched;
    try {
      relaunched = await relaunchWithoutPendingGrants(
        intentId,
        () =>
          store.updateExecution({
            ifNoPendingGrantRetirements: true,
            ifOrchestratorRunId: retiredRunId,
            executionId: intentId,
            projectId,
            status: 'CREATED',
            fromStatus: 'FAILED',
            startedAt: meta.startedAt,
            durableExecutionName,
            durableExecutionArn: null,
            orchestratorStartedAt: null,
            orchestratorExpiresAt: null,
            pendingHumanTaskId: null,
            resumeRequired: null,
            failureReason: null,
            failure: null,
            completedAt: null,
            rewindFromStageId: fromStageId,
            startedBy: relauncher.sub,
            starterName: relauncher.displayName,
            starterEmail: relauncher.email,
            ...mcpLaunchUpdate,
          }),
        response,
      );
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return staleRunRequest(response);
      throw error;
    }
    if (relaunched.refused) return relaunched.refused;
    const { updated } = relaunched;
    try {
      // Only after this request won the fenced write: a stale retry must
      // never delete the checkpoint of a run another request launched.
      await store.deleteWorkflowCheckpoint(intentId);
      const invoked = await invokeOrchestrator(
        {
          action: 'start',
          intentId,
          executionId: intentId,
          startAtStageId: fromStageId,
        },
        { durableExecutionName },
      );
      if (invoked?.durableExecutionArn) {
        await store
          .updateExecution({
            executionId: intentId,
            durableExecutionArn: invoked.durableExecutionArn,
          })
          .catch((error) => logger.error('Repair durable execution ARN stamp failed', error));
      }
      await store
        .updateExecution({ executionId: intentId, repairRelaunch: null })
        .catch((error) => logger.warn('Repair relaunch record could not be cleared', { error }));
    } catch (error) {
      await store.updateExecution({
        executionId: intentId,
        projectId,
        status: 'FAILED',
        fromStatus: 'CREATED',
        startedAt: meta.startedAt,
        pendingHumanTaskId: null,
        failureReason: 'lane_repair_relaunch_failed',
        durableExecutionArn: null,
      });
      throw error;
    }
    return response(202, {
      intent: mapIntent(updated),
      repair: {
        repairId,
        sectionIndex,
        laneSlugs,
        archivedArtifactCount,
        fromStageId,
      },
    });
  };

  // A repair that this intent's META still records (its retired run was
  // never replaced): `phase: 'relaunch'` once every cleanup step landed,
  // `phase: 'cleanup'` before that. A relaunch-phase record is resumed
  // directly; a cleanup-phase record redoes the (idempotent) cleanup for
  // the recorded section and lanes instead of re-scanning eligibility,
  // which the half-done cleanup may already have erased.
  const recorded =
    meta.status === 'FAILED' &&
    meta.repairRelaunch?.retiredRunId &&
    meta.orchestratorRunId === meta.repairRelaunch.retiredRunId
      ? meta.repairRelaunch
      : null;
  if (recorded?.phase === 'relaunch') {
    const resumeBlocked = await sourceControlLaunchGuard(meta, response);
    if (resumeBlocked) return resumeBlocked;
    const resumeMcpLaunch = await prepareMcpLaunch(g, meta);
    if (resumeMcpLaunch.error) {
      return response(resumeMcpLaunch.statusCode, resumeMcpLaunch.error);
    }
    return relaunchRepair({
      ...recorded,
      archivedArtifactCount: 0,
      mcpLaunchUpdate: resumeMcpLaunch.update,
    });
  }

  // Consistent: an answer committed just before this read must be seen.
  const records = await store.getExecutionRecords(intentId, {
    includeOutputs: false,
    consistentRead: true,
  });
  const pendingByStage = new Map(
    (records.humanTasks ?? [])
      .filter((gate) => gate.status === 'pending' && gate.stageInstanceId)
      .map((gate) => [gate.stageInstanceId, gate]),
  );
  // A lane whose answer is reaching the run is still WAITING_FOR_HUMAN until
  // its runtime resumes. Repair would stop that run and discard the answer, so
  // refuse while any lane is mid-resume and the run is alive.
  const resumeBlocked = await laneResumeBlocksRepair(meta, records);
  if (resumeBlocked) return response(409, resumeBlocked);
  const orphaned = (records.stages ?? []).filter(
    (stage) =>
      stage.state === 'WAITING_FOR_HUMAN' &&
      stage.unitSlug &&
      !pendingByStage.has(stage.stageInstanceId),
  );
  const activeReviewStates = new Set([
    'PR_DRAFT',
    'RECONCILING',
    'PR_READY',
    'ADDRESSING_FEEDBACK',
    'MERGING',
  ]);
  const activeUnits = records.unitPlan?.units?.length
    ? activePlanUnits(records.unitPlan, records.units)
    : (records.units ?? []);
  const prUnits = activeUnits.filter(
    (unit) =>
      !hasUnitSkipDecision(unit, records.unitPlan) &&
      activeReviewStates.has(unit.state) &&
      (records.unitPrs ?? []).some(
        (pr) =>
          Number(pr.sectionIndex) === Number(unit.sectionIndex) &&
          pr.unitSlug === unit.slug &&
          pr.number != null,
      ),
  );
  if (!recorded && orphaned.length === 0 && prUnits.length === 0) {
    return response(409, {
      error: 'No orphaned parallel lane waits or recoverable PR reviews were detected',
      code: 'repair_not_needed',
    });
  }
  // Recovery: Members repair a failed run or an orphaned wait. Repairing a
  // healthy PR review, or a run a human aborted, stays an Owner decision.
  if (
    role !== 'owner' &&
    (explicitlyAborted(meta) || (!recorded && orphaned.length === 0 && meta.status !== 'FAILED'))
  )
    return response(403, {
      error: 'Only project owners can repair a healthy or aborted run',
    });
  const sectionIndexes = [
    ...new Set(
      [
        ...orphaned.map((stage) => stage.sectionIndex),
        ...prUnits.map((unit) => unit.sectionIndex),
      ].filter((index) => index !== null && index !== undefined && Number.isInteger(Number(index))),
    ),
  ];
  if (!recorded && sectionIndexes.length !== 1) {
    return response(409, {
      error: 'Repair currently requires all orphaned lanes to belong to one section',
      sections: sectionIndexes,
    });
  }
  const sectionIndex = Number(recorded ? recorded.sectionIndex : sectionIndexes[0]);
  const repairableStates = new Set([
    'READY',
    'RUNNING',
    'PR_DRAFT',
    'RECONCILING',
    'PR_READY',
    'ADDRESSING_FEEDBACK',
    'MERGING',
    'FAILED',
    'BLOCKED',
  ]);
  const repairUnits = activeUnits.filter(
    (unit) =>
      Number(unit.sectionIndex) === sectionIndex &&
      !hasUnitSkipDecision(unit, records.unitPlan) &&
      repairableStates.has(unit.state),
  );
  const repairSlugs = recorded
    ? [...recorded.laneSlugs]
    : [...new Set(repairUnits.map((unit) => unit.slug))];
  if (repairSlugs.length === 0) {
    return response(409, { error: 'No active lanes are available to repair' });
  }

  const planResult = await intentMethodology.loadPlan(meta);
  if (!planResult.valid || !planResult.plan) {
    return response(409, {
      error: 'Execution plan cannot be resolved for repair',
      errors: planResult.errors ?? [],
    });
  }
  const sectionStages = planResult.plan.stages.filter(
    (stage) => Number(stage.parallelSection) === sectionIndex,
  );
  if (sectionStages.length === 0) {
    return response(409, { error: `Parallel section ${sectionIndex} is not in the plan` });
  }
  const planNamespace = planResult.plan.namespace ?? `${meta.workflowId}@${meta.workflowVersion}`;
  const sectionInstances = sectionStages.flatMap((stage) =>
    repairSlugs.map((slug) => ({
      stage,
      slug,
      stageInstanceId: planStageInstanceId(planNamespace, stage.stageId, slug, sectionIndex),
    })),
  );
  const stagesByInstance = new Map(
    (records.stages ?? []).map((stage) => [stage.stageInstanceId, stage]),
  );
  const completedStageStates = new Set(['SUCCEEDED', 'SKIPPED']);
  const resetInstances = sectionInstances.filter((instance) => {
    const row = stagesByInstance.get(instance.stageInstanceId);
    return row && !completedStageStates.has(row.state);
  });
  const responder = getResponder(event);
  const repairId = recorded?.repairId ?? `repair-${randomUUID()}`;
  const repairReason = `Recover durable parallel work in section ${sectionIndex}`;
  const sourceControlBlocked = await sourceControlLaunchGuard(meta, response);
  if (sourceControlBlocked) return sourceControlBlocked;

  // Reconcile provider truth before retiring the old execution. A merged PR
  // is accepted only when the exact reviewed head, or the merge result of a
  // squash or rebase merge of it, is reachable from the intent branch; open
  // drafts are retained for the resumed lane.
  const repairPrs = (records.unitPrs ?? []).filter(
    (pr) => Number(pr.sectionIndex) === sectionIndex && repairSlugs.includes(pr.unitSlug),
  );
  const remotePrs = new Map();
  try {
    for (const pr of repairPrs) {
      if (pr.state === 'UNCHANGED' || pr.number == null) continue;
      const provider =
        pr.provider || meta.repoProviders?.[pr.repository] || meta.gitProvider || 'github';
      const status = await sourceControlOperation({
        projectId,
        provider,
        repo: pr.repository,
        operation: 'pr-status',
        args: { number: pr.number },
      });
      if (!status?.state) {
        throw new Error(`${pr.repository}#${pr.number}: provider status unavailable`);
      }
      let mergedHeadDelivered = null;
      if (status.state === 'merged') {
        mergedHeadDelivered = await mergedUnitPrDelivered({
          acceptedHeadSha: pr.readyHeadSha ?? pr.headSha ?? status.headSha,
          status,
          targetRef: pr.targetBranch ?? meta.branch,
          isAncestor: async (ancestorSha, descendantRef) =>
            Boolean(
              await sourceControlOperation({
                projectId,
                provider,
                repo: pr.repository,
                operation: 'is-ancestor',
                args: { ancestorSha, descendantRef },
              }),
            ),
        });
      }
      remotePrs.set(pr.sk, { status, mergedHeadDelivered });
    }
  } catch (error) {
    logger.error('Repair provider reconciliation failed', error);
    return response(502, {
      error: 'Pull request state could not be reconciled; repair made no changes',
      code: 'provider_reconciliation_failed',
    });
  }

  const mcpLaunch = await prepareMcpLaunch(g, meta);
  if (mcpLaunch.error) return response(mcpLaunch.statusCode, mcpLaunch.error);
  let priorDurableExecutionArn = meta.durableExecutionArn ?? null;
  if (!priorDurableExecutionArn && meta.durableExecutionName && ORCHESTRATOR_FN()) {
    const listed = await lambdaClient.send(
      new ListDurableExecutionsByFunctionCommand({
        ...parseFunctionAndQualifier(ORCHESTRATOR_FN()),
        DurableExecutionName: meta.durableExecutionName,
        MaxItems: 1,
      }),
    );
    priorDurableExecutionArn = listed.DurableExecutions?.[0]?.DurableExecutionArn ?? null;
  }
  // The provider calls above leave time for a lane gate to be answered after
  // the first read. Check again, consistently, immediately before stopping the
  // run, so that answer isn't discarded.
  const latest = await store.getExecutionRecords(intentId, {
    includeOutputs: false,
    consistentRead: true,
  });
  const resumeBlockedLate = await laneResumeBlocksRepair(latest.meta ?? meta, latest);
  if (resumeBlockedLate) return response(409, resumeBlockedLate);

  // Fail-closed, before the first write: nothing changes if it fails, and a
  // request that lost a race with another relaunch (META names another
  // run) is refused as stale.
  const repairPendingRefused = await retirePendingGrantsOrRefuse(meta, response);
  if (repairPendingRefused) return repairPendingRefused;
  const repairRetirementRefused = await retireExecutionGrantsOrRefuse(
    intentId,
    'lane_repair',
    response,
    { ifOrchestratorRunId: meta.orchestratorRunId ?? null },
  );
  if (repairRetirementRefused) return repairRetirementRefused;
  const repairRelaunchRecord = {
    repairId,
    retiredRunId: recorded?.retiredRunId ?? `retired-${randomBytes(8).toString('hex')}`,
    sectionIndex,
    fromStageId: sectionStages[0].stageId,
    laneSlugs: repairSlugs,
  };
  const repairRetiredRunId = repairRelaunchRecord.retiredRunId;
  if (!recorded) {
    await store.updateExecution({
      executionId: intentId,
      projectId,
      status: 'FAILED',
      fromStatus: meta.status,
      startedAt: meta.startedAt,
      pendingHumanTaskId: null,
      resumeRequired: null,
      failureReason: 'lane_repair_in_progress',
      completedAt: null,
      orchestratorRunId: repairRetiredRunId,
      // Recorded before any destructive cleanup, in the cleanup phase: a
      // request that dies mid-cleanup is finished by a retried repair.
      repairRelaunch: { ...repairRelaunchRecord, phase: 'cleanup' },
    });
  }
  if (priorDurableExecutionArn) {
    try {
      await lambdaClient.send(
        new StopDurableExecutionCommand({
          DurableExecutionArn: priorDurableExecutionArn,
          Error: {
            ErrorType: 'LaneRepair',
            ErrorMessage: repairReason,
            ErrorData: JSON.stringify({ repairId, sectionIndex, repairSlugs }),
          },
        }),
      );
    } catch (error) {
      if (!['ResourceNotFoundException', 'ConflictException'].includes(error?.name)) {
        await store
          .updateExecution({
            executionId: intentId,
            projectId,
            failureReason: 'lane_repair_durable_stop_failed',
          })
          .catch(() => {});
        await store
          .appendEvent({
            executionId: intentId,
            type: 'v2.execution.repair_failed',
            actor: responder.displayName || responder.sub,
            summary: `Could not stop the prior durable execution: ${error?.message ?? 'unknown error'}`,
          })
          .catch(() => {});
        return response(502, {
          error: 'The old durable execution could not be stopped; repair did not relaunch',
          code: 'durable_stop_failed',
        });
      }
    }
    // A RUNNING old run could still sign grants until the stop above
    // landed; retire again now that it can sign no more. A failure leaves
    // META FAILED/repairable (like a failed stop), so the repair is retried.
    // Fenced on the retired run id this repair wrote: if another request
    // replaced it meanwhile, that request owns the run and this one stops.
    const postStopRetirementRefused = await retireExecutionGrantsOrRefuse(
      intentId,
      'lane_repair',
      response,
      { ifOrchestratorRunId: repairRetiredRunId },
    );
    if (postStopRetirementRefused) {
      if (postStopRetirementRefused.statusCode === 503) {
        await store
          .updateExecution({
            executionId: intentId,
            projectId,
            failureReason: 'lane_repair_grant_retirement_failed',
            ifOrchestratorRunId: repairRetiredRunId,
          })
          .catch(() => {});
      }
      return postStopRetirementRefused;
    }
  }

  const archivedArtifacts = await archiveArtifactsForStages({
    g,
    intentId,
    stageInstanceIds: resetInstances.map((instance) => instance.stageInstanceId),
    restartId: repairId,
    reason: repairReason,
    actor: responder.displayName || responder.sub,
  });
  await retireParkedRun(intentId, repairReason);
  await stopRuntimeSessions(intentId, meta, {
    sectionIndexes: [sectionIndex],
    unitSlugs: repairSlugs,
  });

  await mapWithConcurrency(resetInstances, 12, async ({ stage, slug, stageInstanceId }) => {
    const reset = await store.resetStageRow({
      executionId: intentId,
      stageInstanceId,
      preservePendingCodeCommitRefs: true,
    });
    if (!reset) return;
    await store
      .appendEvent({
        executionId: intentId,
        type: 'v2.stage.reset',
        stageInstanceId,
        unitSlug: slug,
        sectionIndex,
        actor: responder.displayName || responder.sub,
        summary: `Stage ${stage.stageId} [unit ${slug}] reset by lane repair`,
      })
      .catch(() => {});
  });
  const reconciledPrs = await mapWithConcurrency(repairPrs, 8, async (pr) => {
    if (pr.state === 'UNCHANGED' || pr.number == null) return pr;
    const remote = remotePrs.get(pr.sk);
    const status = remote.status;
    let state;
    let repositoryOutcome = null;
    if (status.state === 'merged') {
      state = remote.mergedHeadDelivered ? 'MERGED' : 'FAILED';
      repositoryOutcome = remote.mergedHeadDelivered ? 'merged' : 'ready_head_not_on_intent';
    } else if (status.state === 'closed') {
      state = 'CLOSED';
      repositoryOutcome = 'closed_without_merge';
    } else {
      const stillReady =
        !status.draft &&
        pr.readyHeadSha &&
        status.headSha === pr.readyHeadSha &&
        (!pr.targetSha || !status.targetSha || status.targetSha === pr.targetSha);
      state = stillReady ? 'READY' : 'DRAFT';
    }
    return store.updateUnitPr({
      executionId: intentId,
      sectionIndex,
      slug: pr.unitSlug,
      repository: pr.repository,
      state,
      fields: {
        providerId: status.providerId ?? pr.providerId ?? null,
        number: status.number ?? pr.number,
        url: status.url ?? pr.url,
        sourceBranch: status.sourceBranch ?? pr.sourceBranch,
        targetBranch: status.targetBranch ?? pr.targetBranch,
        headSha: status.headSha ?? pr.headSha ?? null,
        targetSha: status.targetSha ?? pr.targetSha ?? null,
        readyHeadSha: state === 'READY' || state === 'MERGED' ? pr.readyHeadSha : null,
        mergeable: status.mergeable ?? null,
        repositoryOutcome,
      },
    });
  });
  const prsByUnit = new Map();
  for (const pr of reconciledPrs.filter(Boolean)) {
    const rows = prsByUnit.get(pr.unitSlug) ?? [];
    rows.push(pr);
    prsByUnit.set(pr.unitSlug, rows);
  }
  await mapWithConcurrency(repairSlugs, 8, async (slug) => {
    const prs = prsByUnit.get(slug) ?? [];
    const changed = prs.filter((pr) => pr.state !== 'UNCHANGED');
    const constructionComplete = sectionStages.every((stage) => {
      const stageInstanceId = planStageInstanceId(planNamespace, stage.stageId, slug, sectionIndex);
      return completedStageStates.has(stagesByInstance.get(stageInstanceId)?.state);
    });
    const fullyMerged =
      changed.length > 0 &&
      changed.every((pr) => pr.state === 'MERGED') &&
      prs.every((pr) => pr.state === 'MERGED' || pr.state === 'UNCHANGED');
    const resumeReview =
      constructionComplete &&
      changed.some((pr) => pr.state === 'DRAFT' || pr.state === 'READY') &&
      !changed.some((pr) => pr.state === 'CLOSED' || pr.state === 'FAILED');
    return store.updateUnitState({
      executionId: intentId,
      sectionIndex,
      slug,
      state: fullyMerged ? 'MERGED' : resumeReview ? 'PR_DRAFT' : 'PENDING',
      fields: {
        failureReason: null,
        blockedOn: null,
        integrationOwner: false,
        recoveryPreserveCompleted: true,
        blockedReason: fullyMerged
          ? null
          : resumeReview
            ? 'Resuming existing pull request after durable recovery'
            : 'Replaying unfinished work after durable recovery',
        ...(fullyMerged ? { mergedAt: true } : {}),
      },
    });
  });
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.execution.lanes_repaired',
      actor: responder.displayName || responder.sub,
      summary: `${responder.displayName || 'Someone'} recovered section ${sectionIndex}; reconciled ${repairPrs.length} pull request(s), preserved completed stages, and relaunched unfinished lanes [${repairSlugs.join(', ')}] (${archivedArtifacts.length} artifact version(s) archived)`,
    })
    .catch(() => {});

  // Every cleanup step landed (stage resets, PR reconciliation, unit rows
  // with recoveryPreserveCompleted): from here a retry only relaunches.
  try {
    await store.updateExecution({
      executionId: intentId,
      repairRelaunch: { ...repairRelaunchRecord, phase: 'relaunch' },
      ifOrchestratorRunId: repairRetiredRunId,
    });
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') return staleRunRequest(response);
    throw error;
  }

  return relaunchRepair({
    repairId,
    retiredRunId: repairRetiredRunId,
    sectionIndex,
    fromStageId: sectionStages[0].stageId,
    laneSlugs: repairSlugs,
    archivedArtifactCount: archivedArtifacts.length,
    mcpLaunchUpdate: mcpLaunch.update,
  });
};

// POST /projects/{projectId}/intents/{intentId}/rewind
// Restart the run from an earlier stage with corrective guidance
// (docs/v2-steering.md). Rejected while RUNNING (409) — steering is only
// applied at deterministic points, so wait for the stage to park or finish.
// Resets the target stage + everything after it in run order (attempt+1),
// supersedes the artifacts those stages produced (kept for lineage), records
// the guidance as a rewind STEER row (injected into the restarted stage's
// prompt), and relaunches the orchestrator at that stage.
const handleRewindIntent = async ({ event, body, projectId, intentId, g, response, role }) => {
  const data = body ? JSON.parse(body) : {};
  const requestedFromStageId = typeof data.fromStageId === 'string' ? data.fromStageId : '';
  // Guidance is OPTIONAL: with guidance this is a steering rewind (a
  // correction the restarted stage consumes at entry); without it, a plain
  // retry — same reset + relaunch mechanics, no steering row.
  const guidance = typeof data.guidance === 'string' ? data.guidance.trim() : '';
  if (!requestedFromStageId) return response(400, { error: 'fromStageId is required' });
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const validationDenied = validationIntentDenied(event, meta, response);
  if (validationDenied) return validationDenied;
  const REWINDABLE = new Set(['SUCCEEDED', 'FAILED', 'WAITING', 'CANCELLED']);
  if (!REWINDABLE.has(meta.status)) {
    return response(409, {
      error: `Intent is ${meta.status}, cannot rewind — wait for the stage to park or finish`,
    });
  }
  const rewindBlocked = await restartEditBlocked(intentId, meta, response);
  if (rewindBlocked) return rewindBlocked;
  // Resolve the pinned plan to find the rewind point + the downstream set.
  // The intent's skip overlay rides along — EXCEPT the rewind target
  // itself: rewinding TO a stage that was deselected at create UN-skips it
  // (the shrunken overlay is persisted on META below, so every later
  // recompute agrees). Upstream calls this "Add [Skipped Stage]".
  const priorSkipIds = Array.isArray(meta.skipStageIds) ? meta.skipStageIds : [];
  const unskipping = priorSkipIds.includes(requestedFromStageId);
  const rewindSkipIds = priorSkipIds.filter((id) => id !== requestedFromStageId);
  const planResult = await intentMethodology.loadPlan(meta, { skipStageIds: rewindSkipIds });
  if (!planResult.valid || !planResult.plan) {
    return response(409, {
      error: 'Execution plan cannot be resolved',
      errors: planResult.errors,
    });
  }
  const stages = planResult.plan.stages;
  let idx = stages.findIndex((s) => s.stageId === requestedFromStageId);
  if (idx < 0) {
    // The plan is scope-projected: a stage the workflow places but the
    // run's scope does not EXECUTE is not a rewind target — running it
    // would execute a stage the scope deliberately (or accidentally, see
    // zero_scope_placement) excludes. 409 with the wiring hint instead of
    // pretending the stage does not exist.
    if ((planResult.plan.outOfScopeStageIds ?? []).includes(requestedFromStageId)) {
      return response(409, {
        error: planResult.plan.composed
          ? `Stage "${requestedFromStageId}" is SKIP in this intent's composed grid — recompose it to EXECUTE before rewinding to it`
          : `Stage "${requestedFromStageId}" is not executed in scope "${meta.scope}" — wire it to EXECUTE for this scope in the workflow composer before rewinding to it`,
      });
    }
    return response(400, {
      error: `Unknown stage "${requestedFromStageId}"`,
      stages: stages.map((s) => s.stageId),
    });
  }
  const planNamespace = planResult.plan.namespace ?? `${meta.workflowId}@${meta.workflowVersion}`;
  let unitPlan = null;
  let fromStageId = requestedFromStageId;

  // A partial parallel section cannot be relaunched in its middle when the
  // walking skeleton is the only lane that reached the requested stage.
  // The orchestrator's rewind guard correctly requires every earlier
  // per-unit instance to be terminal, so normalize such retries to the
  // section's first stage instead of launching a run that immediately
  // fails rewind_upstream_incomplete.
  const requestedStage = stages[idx];
  if (requestedStage.parallelSection != null) {
    const firstSectionIdx = stages.findIndex(
      (stage) => stage.parallelSection === requestedStage.parallelSection,
    );
    const priorSectionStages = firstSectionIdx >= 0 ? stages.slice(firstSectionIdx, idx) : [];
    if (priorSectionStages.length > 0) {
      unitPlan = await store.getUnitPlan(intentId).catch(() => null);
      const unitSlugs = (unitPlan?.units ?? []).map((unit) => unit.slug);
      let incomplete = unitSlugs.length === 0;
      for (const stage of priorSectionStages) {
        if (incomplete) break;
        for (const laneSlug of unitSlugs) {
          const row = await store
            .getStage(
              intentId,
              planStageInstanceId(planNamespace, stage.stageId, laneSlug, stage.parallelSection),
            )
            .catch(() => null);
          if (!row || (row.state !== 'SUCCEEDED' && row.state !== 'SKIPPED')) {
            incomplete = true;
            break;
          }
        }
      }
      if (incomplete && firstSectionIdx >= 0) {
        idx = firstSectionIdx;
        fromStageId = stages[firstSectionIdx].stageId;
      }
    }
  }
  // Recovery: any writer may retry the failed stage of a FAILED run without
  // guidance. An Abort, guidance, un-skipping, or rewinding an earlier (or any
  // non-failed) stage keeps decision permission.
  const recoveryRetry =
    meta.status === 'FAILED' &&
    !explicitlyAborted(meta) &&
    !guidance &&
    !unskipping &&
    (
      await store.getExecutionRecords(intentId, { includeOutputs: false, consistentRead: true })
    ).stages.some((stage) => stage.stageId === requestedFromStageId && stage.state === 'FAILED');
  const resetStages = stages.slice(idx);
  // The recovery retry skips the stage fence but not the pending gates: the
  // relaunch supersedes them, so another role's open question still needs
  // its decider.
  if (role !== 'owner' && (await enforceStageRoles(projectId)))
    await requireRestartStageDecisions({
      event,
      meta,
      intentId,
      role,
      stageIds: resetStages.map((stage) => stage.stageId),
      gatesOnly: recoveryRetry,
    });
  // Per-unit instance expansion (docs/v2-parallel.md WP4): a `forEach:
  // unit-of-work` stage has one STAGE row (and one artifact provenance id)
  // PER UNIT — a rewind must reset every lane's instance, and the touched
  // lanes themselves, or the relaunch would see stale terminal rows.
  const sectionStages = resetStages.filter((s) => s.parallelSection != null);
  if (sectionStages.length && !unitPlan) {
    unitPlan = await store.getUnitPlan(intentId).catch(() => null);
  }
  const unitSlugs = (unitPlan?.units ?? []).map((u) => u.slug);
  const resetInstances = resetStages.flatMap((stage) =>
    stage.parallelSection != null
      ? unitSlugs.map((laneSlug) => ({
          stage,
          unitSlug: laneSlug,
          sectionIndex: stage.parallelSection,
          stageInstanceId: planStageInstanceId(
            planNamespace,
            stage.stageId,
            laneSlug,
            stage.parallelSection,
          ),
        }))
      : [
          {
            stage,
            unitSlug: null,
            sectionIndex: null,
            stageInstanceId: stage.stageInstanceId,
          },
        ],
  );
  const responder = getResponder(event);
  const priorStatus = meta.status;
  const restartId = `restart-${randomUUID()}`;
  const restartReason = guidance
    ? `Rewind to ${fromStageId}: ${guidance}`
    : `Retry from ${fromStageId}`;
  const sourceControlBlocked = await sourceControlLaunchGuard(meta, response);
  if (sourceControlBlocked) return sourceControlBlocked;

  const mcpLaunch = await prepareMcpLaunch(g, meta);
  if (mcpLaunch.error) return response(mcpLaunch.statusCode, mcpLaunch.error);
  // Grants first, fail-closed, before any write — the artifact archive
  // below is not additive (it stamps superseded_at on the live artifacts),
  // so a refused retirement must come before it: a 503 or a stale 409
  // leaves the run, its artifacts and its rows exactly where they were.
  // Conditional on the run this request validated, so a delayed duplicate
  // rewind cannot retire the grants of the run the first one relaunched.
  const rewindPendingRefused = await retirePendingGrantsOrRefuse(meta, response);
  if (rewindPendingRefused) return rewindPendingRefused;
  const rewindRetirementRefused = await retireExecutionGrantsOrRefuse(
    intentId,
    'rewound',
    response,
    { ifOrchestratorRunId: meta.orchestratorRunId ?? null },
  );
  if (rewindRetirementRefused) return rewindRetirementRefused;
  // Artifact history is a hard precondition for a restart. Snapshot before
  // META, gates, stage rows, lanes, or sessions are touched; a Neptune
  // failure leaves the run where it was (its grants already retired) and
  // no relaunch occurs.
  const archivedArtifacts = await archiveArtifactsForStages({
    g,
    intentId,
    stageInstanceIds: resetInstances.map((instance) => instance.stageInstanceId),
    restartId,
    reason: restartReason,
    actor: responder.displayName || responder.sub,
  });

  // Make interrupted cleanup recoverable before touching gates, sessions,
  // or stage rows. A Lambda timeout used to leave META WAITING on a gate
  // already superseded by the first cleanup step, with no action capable
  // of waking it. FAILED remains rewindable, so a repeated request can
  // safely finish an interrupted reset.
  const rewindRetiredRunId = `retired-${randomBytes(8).toString('hex')}`;
  try {
    await store.updateExecution({
      executionId: intentId,
      projectId,
      status: 'FAILED',
      fromStatus: priorStatus,
      startedAt: meta.startedAt,
      pendingHumanTaskId: null,
      resumeRequired: null,
      failureReason: 'rewind_in_progress',
      completedAt: null,
      ifOrchestratorRunId: meta.orchestratorRunId,
      orchestratorRunId: rewindRetiredRunId,
    });
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') {
      return response(409, {
        error:
          'Execution changed while preparing rewind. Refresh and review the restart point again.',
        code: 'execution_changed',
      });
    }
    throw error;
  }
  // Retire a parked run first so the woken orchestrator exits quietly (its
  // gate is superseded) instead of racing the relaunch.
  await retireParkedRun(intentId, `rewound to ${fromStageId}`);
  // Stop the live session(s) so the relaunch gets a fresh microVM on the
  // CURRENT runtime image (zombie-session field incident) — the persistent
  // workspace mount survives and is re-attached by session id.
  await stopRuntimeSessions(intentId, meta, {
    sectionIndexes: [...new Set(sectionStages.map((s) => s.parallelSection))],
    unitSlugs,
  });
  // The old run kept its run id until the write above, so a concurrent gate
  // answer could still resume it and have a grant issued after the first
  // retirement. Retire again now that it is retired and stopped, fenced on
  // the retired run id this rewind wrote (as lane repair does). A failure
  // leaves META FAILED, so the rewind is simply retried.
  const rewindPostStopRefused = await retireExecutionGrantsOrRefuse(intentId, 'rewound', response, {
    ifOrchestratorRunId: rewindRetiredRunId,
  });
  if (rewindPostStopRefused) {
    if (rewindPostStopRefused.statusCode === 503) {
      await store
        .updateExecution({
          executionId: intentId,
          projectId,
          failureReason: 'rewind_grant_retirement_failed',
          ifOrchestratorRunId: rewindRetiredRunId,
        })
        .catch(() => {});
    }
    return rewindPostStopRefused;
  }
  // Record the guidance BEFORE resetting/relaunching: the restarted stage
  // reads pending steering at entry, so the correction can never be missed.
  // A guidance-less retry records no steering row — there is nothing to
  // inject; the stage simply re-runs.
  const steer = guidance
    ? await store.createSteering({
        executionId: intentId,
        kind: 'rewind',
        message: guidance,
        targetStageId: fromStageId,
        createdBy: responder.sub,
        createdByName: responder.displayName,
      })
    : null;
  await mapWithConcurrency(
    resetInstances,
    12,
    async ({ stage, unitSlug: laneSlug, sectionIndex, stageInstanceId }) => {
      const reset = await store.resetStageRow({
        executionId: intentId,
        stageInstanceId,
        // A guidance-less restart is a retry of the same work. Preserve any
        // commits made before failure so the clean retry can still project
        // their CodeFiles. Guided rewinds intentionally replace prior work.
        preservePendingCodeCommitRefs: !guidance,
      });
      if (reset) {
        await store
          .appendEvent({
            executionId: intentId,
            type: 'v2.stage.reset',
            stageInstanceId,
            unitSlug: laneSlug,
            sectionIndex,
            actor: responder.displayName || responder.sub,
            summary: `Stage ${stage.stageId}${laneSlug ? ` [unit ${laneSlug}]` : ''} reset for rewind (attempt ${reset.attempt + 1})`,
          })
          .catch(() => {});
      }
    },
  );
  // Reset the touched lanes so the relaunch re-walks them (state PENDING,
  // stale verdict fields cleared). Unconditional — a rewind overrides any
  // lane state; the UNIT rows are the lane-level view, never audit (the
  // per-instance STAGE rows + EVENT feed keep the history).
  if (sectionStages.length && unitSlugs.length) {
    const sectionIndexes = [...new Set(sectionStages.map((stage) => stage.parallelSection))];
    const lanes = sectionIndexes.flatMap((sectionIndex) =>
      unitSlugs.map((slug) => ({ sectionIndex, slug })),
    );
    await mapWithConcurrency(lanes, 12, ({ sectionIndex, slug }) =>
      store
        .updateUnitState({
          executionId: intentId,
          sectionIndex,
          slug,
          state: 'PENDING',
          fields: { failureReason: null, blockedOn: null, completionSkip: null },
        })
        .catch((err) => logger.error('Unit lane reset failed', err, { sectionIndex, slug })),
    );
  }
  if (steer) {
    await mirrorSteeringVertex({ g, intentId, steer }).catch((err) =>
      logger.error('Steering graph mirror failed', err),
    );
  }
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.execution.rewound',
      actor: responder.displayName || responder.sub,
      summary: `${responder.displayName || 'Someone'} ${steer ? 'rewound the run to' : 'retried the run from'} ${fromStageId}${fromStageId !== requestedFromStageId ? ` (requested ${requestedFromStageId}; restarted the incomplete unit section from its first stage)` : ''}${unskipping ? ' (un-skipped: it was deselected at creation)' : ''} (${resetInstances.length} stage instance(s) reset, ${archivedArtifacts.length} artifact(s) archived)`,
    })
    .catch((err) => logger.error('Rewind event append failed', err));
  // Relaunch at the rewind point. Same CAS + rollback discipline as /start.
  const durableExecutionName = durableExecutionNameForIntent(intentId);
  await store.deleteWorkflowCheckpoint(intentId);
  // Fenced on META owing no grant retirement (a derive may have recorded a
  // jti since the pending ones were retired above); on a refusal the old
  // run is already retired and the request can simply be retried.
  const relaunched = await relaunchWithoutPendingGrants(
    intentId,
    () =>
      store.updateExecution({
        ifNoPendingGrantRetirements: true,
        repairRelaunch: null,
        executionId: intentId,
        projectId,
        status: 'CREATED',
        fromStatus: 'FAILED',
        startedAt: meta.startedAt,
        durableExecutionName,
        durableExecutionArn: null,
        orchestratorStartedAt: null,
        orchestratorExpiresAt: null,
        pendingHumanTaskId: null,
        resumeRequired: null,
        failureReason: null,
        failure: null,
        completedAt: null,
        rewindFromStageId: fromStageId,
        startedBy: responder.sub,
        starterName: responder.displayName,
        starterEmail: responder.email,
        // Un-skip: the rewind target leaves the intent's skip overlay so the
        // relaunch (and every later plan recompute) actually runs it.
        ...(unskipping ? { skipStageIds: rewindSkipIds.length ? rewindSkipIds : null } : {}),
        ...mcpLaunch.update,
      }),
    response,
  );
  if (relaunched.refused) return relaunched.refused;
  const { updated } = relaunched;
  try {
    const invoked = await invokeOrchestrator(
      {
        action: 'start',
        intentId,
        executionId: intentId,
        startAtStageId: fromStageId,
      },
      { durableExecutionName },
    );
    if (invoked?.durableExecutionArn) {
      await store
        .updateExecution({
          executionId: intentId,
          durableExecutionArn: invoked.durableExecutionArn,
        })
        .catch((err) => logger.error('Durable execution ARN stamp failed', err));
    }
  } catch (err) {
    await store.updateExecution({
      executionId: intentId,
      projectId,
      status: 'FAILED',
      fromStatus: 'CREATED',
      startedAt: meta.startedAt,
      pendingHumanTaskId: null,
      failureReason: 'rewind_relaunch_failed',
      durableExecutionArn: null,
    });
    throw err;
  }
  return response(202, {
    intent: mapIntent(updated),
    steering: steer ? mapSteering(steer) : null,
    restart: {
      requestedFromStageId,
      fromStageId,
      sectionRestarted: fromStageId !== requestedFromStageId,
    },
  });
};

// POST /projects/{projectId}/intents/{intentId}/recompose
// In-flight reshape (Adaptive Workflows): replace the run's projection
// with a new composed EXECUTE/SKIP grid and relaunch at the first
// not-yet-done stage — the retire-and-relaunch path (rewind mechanics)
// that handles BOTH directions (skip and un-skip of pending stages).
// Guardrails, mirroring upstream:
//   - only a parked (WAITING) or FAILED run — never mid-turn;
//   - never while construction runs autonomously (finish the swarm or
//     drop back to gated first);
//   - the PAST is frozen: completed/skipped stages must keep their fate
//     in the new grid (reshaping the past is rewind's job);
//   - unit-lane stages are frozen once the unit plan is promoted (lanes
//     are reshaped at the fan-out approval's skip matrix);
//   - the new grid must resolve STRICTLY (no starved required inputs).
const handleRecomposeIntent = async ({ event, body, projectId, intentId, g, response, role }) => {
  const data = body ? JSON.parse(body) : {};
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const validationDenied = validationIntentDenied(event, meta, response);
  if (validationDenied) return validationDenied;
  const RECOMPOSABLE = new Set(['WAITING', 'FAILED']);
  if (!RECOMPOSABLE.has(meta.status)) {
    return response(409, {
      error: `Intent is ${meta.status}, cannot recompose — wait for the run to park or fail`,
    });
  }
  const recomposeBlocked = await restartEditBlocked(intentId, meta, response);
  if (recomposeBlocked) return recomposeBlocked;
  if (meta.constructionAutonomyMode === 'autonomous') {
    return response(409, {
      error:
        'Construction is running autonomously — recompose is disabled until the swarm finishes or autonomy drops back to gated',
      code: 'autonomous_construction',
    });
  }
  const { value: newGrid, error: gridError } = normalizeComposedGrid(data.composedGrid);
  if (gridError) return response(400, { error: gridError });
  if (!newGrid) return response(400, { error: 'composedGrid is required' });
  const newScope =
    typeof data.scope === 'string' && data.scope ? data.scope : (meta.scope ?? 'composed');
  // The grid absorbs redundant overlay skips (composed-grid.js): entries
  // the new grid already excludes leave the standing overlay — persisted
  // below with the grid so every later recompute of this run resolves.
  const priorSkipIds =
    pruneSkipsForGrid(Array.isArray(meta.skipStageIds) ? meta.skipStageIds : [], newGrid) ?? [];
  // The stages the new projection would run: EXECUTE entries minus the
  // intent's standing skip overlay. Computed straight off the grid so the
  // frozen-past check below can answer BEFORE plan resolution (a frozen
  // violation is a clearer verdict than the starvation error it causes).
  const skipOverlay = new Set(priorSkipIds);
  const newStageIds = new Set(
    Object.entries(newGrid)
      .filter(([id, v]) => v === 'EXECUTE' && !skipOverlay.has(id))
      .map(([id]) => id),
  );
  // Stage decisions come before any check that answers with detail about the
  // run's rows or plan (frozen violations, plan errors, the skipping policy):
  // a member who may not decide the stages this grid changes, or the ones the
  // run is executing or parked on, gets the 403 first. The changed stages come
  // straight off the grid here; the relaunch stage is checked below, once the
  // new plan resolves.
  const stageRolesEnforced = role !== 'owner' && (await enforceStageRoles(projectId));
  const currentPlanResult = await intentMethodology.loadPlan(meta);
  // A grid that changes no stage leaves nothing to check here (and an empty
  // list would deny); the check below covers the relaunch stage.
  if (stageRolesEnforced) {
    const currentIds = new Set(
      (currentPlanResult.valid ? (currentPlanResult.plan?.stages ?? []) : []).map(
        (stage) => stage.stageId,
      ),
    );
    const changedIds = [
      ...[...currentIds].filter((id) => !newStageIds.has(id)),
      ...[...newStageIds].filter((id) => !currentIds.has(id)),
    ];
    if (changedIds.length > 0)
      await requireRestartStageDecisions({ event, meta, intentId, role, stageIds: changedIds });
  }

  // Frozen-past enforcement, from the run's own stage rows: a stage that
  // ran (or is running/parked) must stay EXECUTE; a stage the run already
  // SKIPPED must stay out of the projection. Per-unit rows collapse onto
  // their stageId — any unit having run the stage freezes it.
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  const rowsByStageId = new Map();
  for (const row of records.stages ?? []) {
    if (!row.stageId) continue;
    if (!rowsByStageId.has(row.stageId)) rowsByStageId.set(row.stageId, []);
    rowsByStageId.get(row.stageId).push(row);
  }
  const violations = [];
  for (const [stageId, rows] of rowsByStageId) {
    const states = new Set(rows.map((r) => r.state));
    const ran = ['SUCCEEDED', 'RUNNING', 'WAITING_FOR_HUMAN', 'FAILED'].some((s) => states.has(s));
    if (ran && !newStageIds.has(stageId)) {
      violations.push(`"${stageId}" already ran — it cannot flip to SKIP (rewind instead)`);
    }
    if (!ran && states.has('SKIPPED') && newStageIds.has(stageId)) {
      violations.push(`"${stageId}" was skipped earlier in this run — rewind to it to un-skip`);
    }
  }
  // Unit lanes: once the unit plan is promoted the per-unit stages are
  // scheduled state — their membership can only change via rewind.
  const unitPlan = await store.getUnitPlan(intentId).catch(() => null);
  if (unitPlan) {
    const prunedPlanResult = await intentMethodology.loadPlan(meta, {
      skipStageIds: priorSkipIds,
    });
    const currentSectionIds = new Set(
      (prunedPlanResult.plan?.stages ?? [])
        .filter((s) => s.parallelSection != null)
        .map((s) => s.stageId),
    );
    for (const stageId of currentSectionIds) {
      if (!newStageIds.has(stageId)) {
        violations.push(
          `"${stageId}" fans out per unit and the unit plan is already promoted — reshape units at the fan-out approval`,
        );
      }
    }
  }
  if (violations.length > 0) {
    return response(409, {
      error: 'Recompose violates the run\u2019s frozen state',
      violations,
    });
  }

  // Strict resolution of the NEW projection (starved required inputs are
  // hard errors mid-run — a stage must never park waiting for an input
  // nothing will write).
  const planResult = await intentMethodology.loadPlan(meta, {
    scope: newScope,
    composedGrid: newGrid,
    skipStageIds: priorSkipIds,
    strict: true,
  });
  if (!planResult.valid || !planResult.plan) {
    return response(400, {
      error: 'The recomposed grid is not runnable',
      errors: planResult.errors ?? [],
    });
  }
  const newPlan = planResult.plan;

  // Relaunch point: the first stage of the NEW plan that has neither
  // succeeded nor been skipped. Nothing pending = nothing to relaunch.
  const doneStates = new Set(['SUCCEEDED', 'SKIPPED']);
  const fromStage = newPlan.stages.find((s) => {
    const rows = rowsByStageId.get(s.stageId) ?? [];
    return rows.length === 0 || rows.some((r) => !doneStates.has(r.state));
  });
  if (!fromStage) {
    return response(409, {
      error: 'Nothing left to run under the recomposed grid — every remaining stage is done',
    });
  }
  // The stages whose membership the new grid changes, the relaunch point, and
  // (inside the helper) everything the run is executing or parked on.
  if (!currentPlanResult.valid || !currentPlanResult.plan) {
    return response(409, {
      error: 'Execution plan cannot be resolved',
      errors: currentPlanResult.errors,
    });
  }
  const newPlanIds = new Set(newPlan.stages.map((stage) => stage.stageId));
  const currentPlanIds = new Set(currentPlanResult.plan.stages.map((stage) => stage.stageId));
  const reshapedStageIds = [
    ...[...currentPlanIds].filter((id) => !newPlanIds.has(id)),
    ...[...newPlanIds].filter((id) => !currentPlanIds.has(id)),
  ];
  if (stageRolesEnforced)
    await requireRestartStageDecisions({
      event,
      meta,
      intentId,
      role,
      stageIds: [fromStage.stageId, ...reshapedStageIds],
    });
  // Mid-run stage skipping is the run's snapshotted policy (shared/stage-skip.js):
  // with it off, the grid may not drop a stage the methodology requires. A run
  // without the snapshot (created before the setting) counts as off, like the
  // other skip routes. With it on, the grid may drop a required stage, as the
  // composed grid at creation can (validateComposedGrid only keeps
  // initialization); the gate-time skips stay CONDITIONAL-only either way.
  // Checked after the stage decisions, so a member who may not decide the
  // reshaped stages gets the 403 rather than the policy 400.
  if (meta.stageSkipping !== 'enabled') {
    const dropped = currentPlanResult.plan.stages.filter(
      (stage) => !newPlanIds.has(stage.stageId) && stageSkipBlockReason(stage) !== null,
    );
    if (dropped.length > 0) {
      return response(400, {
        error: `Stage skipping is disabled for this intent — required stages cannot be skipped: ${dropped.map((stage) => stage.stageId).join(', ')}`,
        code: 'stage_skipping_disabled',
      });
    }
  }
  const responder = getResponder(event);
  const sourceControlBlocked = await sourceControlLaunchGuard(meta, response);
  if (sourceControlBlocked) return sourceControlBlocked;
  const mcpLaunch = await prepareMcpLaunch(g, meta);
  if (mcpLaunch.error) return response(mcpLaunch.statusCode, mcpLaunch.error);
  // Reset the relaunch stage's non-terminal instances (a parked/failed
  // stage re-runs from scratch, attempt+1).
  const resetIds = (rowsByStageId.get(fromStage.stageId) ?? [])
    .filter((r) => !doneStates.has(r.state))
    .map((r) => r.stageInstanceId)
    .filter(Boolean);
  const recomposeRestartId = `restart-${randomUUID()}`;
  // Grants first, fail-closed and fenced on the validated run, before the
  // archive (which supersedes the live artifacts): a 503 or a stale 409
  // leaves the run and its artifacts untouched.
  const recomposePendingRefused = await retirePendingGrantsOrRefuse(meta, response);
  if (recomposePendingRefused) return recomposePendingRefused;
  const recomposeRetirementRefused = await retireExecutionGrantsOrRefuse(
    intentId,
    'recomposed',
    response,
    { ifOrchestratorRunId: meta.orchestratorRunId ?? null },
  );
  if (recomposeRetirementRefused) return recomposeRetirementRefused;
  await archiveArtifactsForStages({
    g,
    intentId,
    stageInstanceIds: resetIds,
    restartId: recomposeRestartId,
    reason: `Recompose from ${fromStage.stageId}`,
    actor: responder.displayName || responder.sub,
  });

  // Retire only after every affected artifact was durably snapshotted.
  const recomposeRetiredRunId = `retired-${randomBytes(8).toString('hex')}`;
  try {
    await store.updateExecution({
      executionId: intentId,
      fromStatus: meta.status,
      ifOrchestratorRunId: meta.orchestratorRunId,
      orchestratorRunId: recomposeRetiredRunId,
    });
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') {
      return response(409, {
        error:
          'Execution changed while preparing recompose. Refresh and review the stage selection again.',
        code: 'execution_changed',
      });
    }
    throw error;
  }
  await retireParkedRun(intentId, `recomposed from ${fromStage.stageId}`);
  await stopRuntimeSessions(intentId, meta);
  // Retire again now that the old run is retired and stopped (see rewind),
  // fenced on the retired run id written above. A failure leaves META in its
  // recomposable status with nothing relaunched, so the recompose is retried.
  const recomposePostStopRefused = await retireExecutionGrantsOrRefuse(
    intentId,
    'recomposed',
    response,
    { ifOrchestratorRunId: recomposeRetiredRunId },
  );
  if (recomposePostStopRefused) return recomposePostStopRefused;
  for (const stageInstanceId of resetIds) {
    await store.resetStageRow({ executionId: intentId, stageInstanceId }).catch(() => {});
  }
  await store
    .appendEvent({
      executionId: intentId,
      type: 'v2.execution.recomposed',
      actor: responder.displayName || responder.sub,
      summary: `${responder.displayName || 'Someone'} recomposed the run (${newPlan.summary.executedStages} of ${newPlan.summary.totalStages} stages, scope label "${newScope}") — relaunching at ${fromStage.stageId}`,
    })
    .catch((err) => logger.error('Recompose event append failed', err));
  const priorStatus = meta.status;
  const durableExecutionName = durableExecutionNameForIntent(intentId);
  await store.deleteWorkflowCheckpoint(intentId);
  // Fenced on META owing no grant retirement (a derive may have recorded a
  // jti since the pending ones were retired above); on a refusal the old
  // run is already retired and the request can simply be retried.
  const relaunched = await relaunchWithoutPendingGrants(
    intentId,
    () =>
      store.updateExecution({
        ifNoPendingGrantRetirements: true,
        repairRelaunch: null,
        executionId: intentId,
        projectId,
        status: 'CREATED',
        fromStatus: priorStatus,
        startedAt: meta.startedAt,
        durableExecutionName,
        durableExecutionArn: null,
        orchestratorStartedAt: null,
        orchestratorExpiresAt: null,
        pendingHumanTaskId: null,
        failureReason: null,
        failure: null,
        completedAt: null,
        rewindFromStageId: fromStage.stageId,
        scope: newScope,
        composedGrid: newGrid,
        // Persist the pruned overlay (see priorSkipIds above) so META never
        // pins a skip the new grid already excludes.
        skipStageIds: priorSkipIds.length ? priorSkipIds : null,
        planWarnings: planResult.warnings?.length ? planResult.warnings : null,
        startedBy: responder.sub,
        starterName: responder.displayName,
        starterEmail: responder.email,
        ...mcpLaunch.update,
      }),
    response,
  );
  if (relaunched.refused) return relaunched.refused;
  const { updated } = relaunched;
  try {
    const invoked = await invokeOrchestrator(
      {
        action: 'start',
        intentId,
        executionId: intentId,
        startAtStageId: fromStage.stageId,
      },
      { durableExecutionName },
    );
    if (invoked?.durableExecutionArn) {
      await store
        .updateExecution({
          executionId: intentId,
          durableExecutionArn: invoked.durableExecutionArn,
        })
        .catch((err) => logger.error('Durable execution ARN stamp failed', err));
    }
  } catch (err) {
    await store.updateExecution({
      executionId: intentId,
      projectId,
      status: priorStatus,
      fromStatus: 'CREATED',
      startedAt: meta.startedAt,
    });
    throw err;
  }
  return response(202, mapIntent(updated));
};

// Lightweight preflight for autosaves: no graph projection or workflow reads.
// Membership was checked above; an artifact is always looked up within this intent.
const handleIntentEditState = async ({ event, projectId, intentId, g, response }) => {
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  const requested = event.queryStringParameters.editState;
  if (requested === 'draft')
    return response(200, { draftRevision: meta.draftRevision ?? 0, status: meta.status });
  const artifact = await fetchArtifactRow(g, intentId, requested);
  if (!artifact) return response(404, { error: 'Artifact not found' });
  return response(200, {
    editRevision: artifact.editRevision,
    collaborationEpoch: artifact.collaborationEpoch,
  });
};

// GET /projects/{projectId}/intents/{intentId}/graph — the intent's
// Neptune knowledge subgraph (artifacts + typed relations + questions +
// discussions + the project knowledge corpus) for the KnowledgeGraph
// view. Same membership check as the detail DTO.
const handleIntentGraph = async ({ projectId, intentId, g, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  return response(200, await fetchKnowledgeGraph(g, { projectId, intentId, store }));
};

// GET /projects/{projectId}/intents/{intentId}/audit — aggregated process
// and graph-read evidence for improving future runs.
const handleIntentAudit = async ({ projectId, intentId, response }) => {
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  if (!records.meta || records.meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  return response(200, {
    ...buildIntentAudit({ records }),
    completion: ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(records.meta.status)
      ? await assessExecutionCompletion({ records, loadPlan: intentMethodology.loadPlan })
      : null,
  });
};

// GET /projects/{projectId}/intents/{intentId}/outputs — the agent
// transcript, fetched lazily per activity pane instead of riding the
// detail DTO (a long run's transcript is megabytes; the DTO is polled).
// Query params:
//   stageInstanceId — that stage's chunks; the literal "intent" selects
//     the stage-less workspace/init bucket; absent = ALL chunks.
//   afterSeq — only chunks with seq > afterSeq (incremental catch-up
//     after a websocket-live pane is seeded). The response then also carries
//     `cursor`: the next afterSeq to send, which may be past the pane's own
//     last chunk.

// A writer allocates a sequence (ADD on META) before it puts the row, so a
// read can see seq N+1 while N is still in flight. The cursor therefore only
// advances over a contiguous run of sequences, and skips a gap only once a
// later chunk is older than this grace period (its writer died between the
// two writes, so that sequence will never be written).
// The put normally lands milliseconds after the ADD; under throttling the SDK's
// retries and backoff can delay it by tens of seconds, and writer and reader
// clocks can differ by seconds. Five minutes is well beyond both, so a slow
// put is not skipped. Do not shorten it to that range: a chunk whose put
// lands after the grace period is missed by catch-up until a reload. A longer
// period only means more re-reads behind a gap that will never fill.
const OUTPUT_GAP_GRACE_MS = 5 * 60 * 1000;
const outputsCursor = (rows, afterSeq, nowMs) => {
  let cursor = Math.max(0, Math.floor(afterSeq));
  for (const row of rows) {
    const seq = Number(row.seq);
    if (seq <= cursor) continue;
    const written = Date.parse(row.timestamp);
    const gapAbandoned = Number.isFinite(written) && nowMs - written > OUTPUT_GAP_GRACE_MS;
    if (seq !== cursor + 1 && !gapAbandoned) break;
    cursor = seq;
  }
  return cursor;
};

// A long run's transcript is tens of MB, so /outputs pages: a response holds
// about OUTPUTS_PAGE_BYTES (as encoded in the Lambda response) and, when it
// stops short, `more: true` with the `cursor` to send as the next afterSeq.
const DEFAULT_OUTPUTS_PAGE_BYTES = 4 * 1024 * 1024;

const outputsPageBytes = () => {
  const configured = Number(process.env.OUTPUTS_PAGE_BYTES);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_OUTPUTS_PAGE_BYTES;
};

const mapOutput = (o) => ({
  seq: o.seq,
  stageInstanceId: o.stageInstanceId ?? null,
  unitSlug: o.unitSlug ?? null,
  sectionIndex: o.sectionIndex ?? null,
  kind: o.kind,
  content: o.content,
  timestamp: o.timestamp,
  ...(o.display ? { display: o.display } : {}),
});

// The leading rows that fit `budget` (at least one); `next` is the first row left out.
const fitOutputs = (rows, budget) => {
  let used = 0;
  for (let i = 0; i < rows.length; i += 1) {
    used += envelopeBytes(rows[i]);
    if (i > 0 && used > budget) return { rows: rows.slice(0, i), next: rows[i] };
  }
  return { rows, next: null };
};

const handleIntentOutputs = async ({ event, projectId, intentId, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const qs = event.queryStringParameters ?? {};
  const rawStage = qs.stageInstanceId ?? undefined;
  const afterSeq = qs.afterSeq != null && qs.afterSeq !== '' ? Number(qs.afterSeq) : null;
  if (afterSeq != null && !Number.isFinite(afterSeq)) {
    return response(400, { error: 'afterSeq must be a number' });
  }
  // "intent" is the UI's bucket key for stage-less (init-ws) output.
  const stageFilter =
    rawStage !== undefined
      ? { stageInstanceId: rawStage === 'intent' ? null : rawStage, filterByStage: true }
      : {};
  const budget = outputsPageBytes();
  let page;
  let cursor;
  let more;
  if (afterSeq == null) {
    const read = await store.getOutputsPage(intentId, { ...stageFilter, maxBytes: budget });
    page = fitOutputs(read.items.map(mapOutput), budget);
    more = read.more || page.next !== null;
    // Rows of other stages are not this pane's, so the last row returned is
    // a complete cursor for it. (A read that found no rows drained the range.)
    if (more) cursor = page.rows.at(-1).seq;
  } else {
    // Catch-up reads every chunk after the cursor (the stage filter is applied
    // here, not in DynamoDB) so the response can carry a `cursor` covering
    // other stages' chunks too. Without it a pane for a finished stage would
    // re-read every later chunk of the run on each poll.
    const read = await store.getOutputsPage(intentId, { afterSeq, maxBytes: budget });
    cursor = outputsCursor(read.items, afterSeq, Date.now());
    const rows = stageFilter.filterByStage
      ? read.items.filter((o) => (o.stageInstanceId ?? null) === stageFilter.stageInstanceId)
      : read.items;
    page = fitOutputs(rows.map(mapOutput), budget);
    // Never move the cursor past a row left out of this page.
    if (page.next) cursor = Math.min(cursor, Number(page.next.seq) - 1);
    more = read.more || page.next !== null;
  }
  return response(200, {
    ...(cursor !== undefined ? { cursor } : {}),
    ...(more ? { more: true } : {}),
    outputs: page.rows,
  });
};

// GET /projects/{projectId}/intents/{intentId}/artifacts — current artifact
// bodies, paged so no response nears the 6 MB Lambda limit. Ordered by logical
// key (unique per head; ids may repeat across lanes), returned as
// `contentKey` to match the detail's artifacts; `cursor` is opaque. A body over
// the page budget gets a page to itself; only one too large for any response is
// returned as `content: null, contentOmitted`.
const DEFAULT_ARTIFACT_CONTENT_PAGE_BYTES = 4 * 1024 * 1024;
// Below the 6 MB Lambda response limit, with room for the envelope's headers.
const DEFAULT_ARTIFACT_CONTENT_ENTRY_BYTES = 5.75 * 1024 * 1024;
const ARTIFACT_CONTENT_BATCH = 25;

const positiveEnvNumber = (name, fallback) => {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
};
const artifactContentPageBytes = () =>
  positiveEnvNumber('ARTIFACT_CONTENT_PAGE_BYTES', DEFAULT_ARTIFACT_CONTENT_PAGE_BYTES);
const artifactContentEntryBytes = () =>
  Math.max(
    artifactContentPageBytes(),
    positiveEnvNumber('ARTIFACT_CONTENT_ENTRY_BYTES', DEFAULT_ARTIFACT_CONTENT_ENTRY_BYTES),
  );

// Bytes an entry adds to the proxy envelope: the body is JSON inside a JSON
// string, so its escapes are escaped again.
const envelopeBytes = (value) => Buffer.byteLength(JSON.stringify(JSON.stringify(value)));

const handleIntentArtifactContents = async ({ event, projectId, intentId, g, response }) => {
  const meta = await store.getExecution(intentId);
  if (!meta || meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const rawCursor = event.queryStringParameters?.cursor;
  let after = null;
  if (rawCursor) {
    after = Buffer.from(String(rawCursor), 'base64url').toString('utf8');
    if (!after) return response(400, { error: 'cursor is invalid' });
  }
  const budget = artifactContentPageBytes();
  const entryLimit = artifactContentEntryBytes();
  // Heads come without bodies; bodies are read in small batches, so a page
  // reads only (about) the bodies it returns.
  const heads = (await readArtifactHeads(g, intentId, { withContent: false }))
    .filter(({ logicalKey }) => after === null || logicalKey > after)
    .toSorted((a, b) => (a.logicalKey < b.logicalKey ? -1 : a.logicalKey > b.logicalKey ? 1 : 0));
  const artifacts = [];
  let used = 0;
  let last = null;
  let full = false;
  for (let start = 0; start < heads.length && !full; start += ARTIFACT_CONTENT_BATCH) {
    const batch = heads.slice(start, start + ARTIFACT_CONTENT_BATCH);
    const contents = await readArtifactContents(
      g,
      batch.map(({ head }) => head.vertexId),
    );
    for (const { logicalKey, head } of batch) {
      const content = contents.get(head.vertexId) ?? null;
      let entry = { id: head.id, contentKey: logicalKey, content };
      let size = envelopeBytes(entry);
      if (size > entryLimit) {
        entry = { id: head.id, contentKey: logicalKey, content: null, contentOmitted: 'too_large' };
        size = envelopeBytes(entry);
      }
      const alone = size > budget;
      if (artifacts.length > 0 && (alone || used + size > budget)) {
        full = true;
        break;
      }
      artifacts.push(entry);
      used += size;
      last = logicalKey;
      if (alone) {
        full = true;
        break;
      }
    }
  }
  const more = last !== null && heads.at(-1)?.logicalKey !== last;
  return response(200, {
    artifacts,
    nextCursor: more ? Buffer.from(last, 'utf8').toString('base64url') : null,
  });
};

const DETAIL_RESPONSE_WARN_BYTES = 4 * 1024 * 1024;

const handleGetIntent = async ({ event, projectId, intentId, g, response }) => {
  // GET single — assembled detail DTO. Outputs are deliberately EXCLUDED: they
  // dominate the payload; the UI fetches them lazily per pane (/outputs).
  // `outputs: []` keeps the DTO shape stable. Artifact bodies are included
  // unless the caller asks for `artifactContent=separate` and pages them from
  // /artifacts instead, which keeps a large intent under the Lambda response
  // limit. The default stays inline so a client that predates /artifacts never
  // sees (and saves over) an empty body.
  const separateContent = event?.queryStringParameters?.artifactContent === 'separate';
  const records = await store.getExecutionRecords(intentId, { includeOutputs: false });
  if (!records.meta || records.meta.projectId !== projectId) {
    return response(404, { error: 'Intent not found' });
  }
  const completion = ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(records.meta.status)
    ? await assessExecutionCompletion({ records, loadPlan: intentMethodology.loadPlan })
    : unitCompletion(records);
  // `contentKey` pairs each head with its body from /artifacts: ids can repeat
  // across lanes, logical keys cannot.
  const heads = await readArtifactHeads(g, intentId, { withContent: !separateContent });
  const artifacts = heads.map(({ group, head, collaborationKey }) => {
    const { content, ...rest } = mapArtifactHead(head, group.length - 1, collaborationKey);
    return separateContent ? rest : { ...rest, content };
  });
  const pullRequests = await fetchPullRequests(g, intentId);
  const stagesByInstance = new Map(
    (records.stages ?? []).map((stage) => [stage.stageInstanceId, stage]),
  );
  const gates = records.humanTasks.map((task) => ({
    ...mapHumanTask(task),
    resumeAvailable: resumeOwed({
      meta: records.meta,
      gate: task,
      stageRow: stagesByInstance.get(task.stageInstanceId) ?? null,
    }),
  }));
  const answerEvents = await buildGateAnswerEvents(g, gates);
  const priceFor = await getPriceResolver();
  const dto = {
    intent: mapIntent({
      ...records.meta,
      answerAttachments: currentAnswerAttachments(records.meta, records),
    }),
    stages: records.stages.map((stage) => ({
      ...mapStage(stage),
      // Judged here, on the server's clock, with the rule /repair uses.
      laneResuming: isLaneResumeInFlight({
        stage,
        gates: records.humanTasks ?? [],
        executionStatus: records.meta.status,
        resumeRequired: records.meta.resumeRequired ?? null,
      }),
    })),
    // Activity feed: lifecycle events (workspace init, failures, completion)
    // newest-last in emit order, so the UI can show what's happening — init-ws
    // is otherwise invisible (it creates no stage row).
    events: [
      ...(records.events ?? []).map((e) => ({
        eventId: e.eventId,
        type: e.eventType,
        stageInstanceId: e.stageInstanceId ?? null,
        unitSlug: e.unitSlug ?? null,
        sectionIndex: e.sectionIndex ?? null,
        actor: e.actor ?? null,
        summary: e.summary ?? null,
        timestamp: e.timestamp,
        // A WHITELIST of `detail` fields the timeline renders — never the
        // whole object, which carries verbatim agent text and internal ids.
        // Dissent round counters and the document id for a direct preview.
        ...timelineEventDetail(e.detail),
      })),
      ...answerEvents,
    ].toSorted((a, b) => String(a.timestamp).localeCompare(String(b.timestamp))),
    gates,
    steering: (records.steering ?? []).map(mapSteering),
    metrics: mapMetricsWithCost(records.metrics, records.stages, priceFor),
    outputs: [],
    sensorRuns: records.sensorRuns.map((s) => ({
      sensorRunId: s.sensorRunId,
      stageInstanceId: s.stageInstanceId ?? null,
      unitSlug: s.unitSlug ?? null,
      sectionIndex: s.sectionIndex ?? null,
      sensorId: s.sensorId,
      result: s.result,
      severity: s.severity,
      held: s.held,
      // The sensor's structured verdict (missing artifacts, unreferenced
      // upstreams, violations …). Surfaced so the UI can explain WHY a
      // non-PASS verdict fired — an advisory INCONCLUSIVE still matters even
      // though it did not hold the stage.
      detail: sensorRunDetail(s.detail),
      timestamp: s.timestamp,
    })),
    artifacts,
    // Fan-in PR record(s) — a run-level output, surfaced as a work product.
    pullRequests,
    // Quorum-supported artifact edit sessions (post-hoc document editing):
    // plan approval + progress render from these rows.
    quorumEdits: (records.quorumEdits ?? []).map(mapQuorumEdit),
    // Composer sessions (proposal + authoritative validation) — the
    // compose page renders these; compose.updated broadcasts keep it live.
    composes: (records.composes ?? []).map(mapCompose),
    // Unit lanes (docs/v2-parallel.md WP4): the promoted UNITPLAN snapshot
    // + the live UNIT lane rows, so the UI can render the lane board and
    // attribute per-unit stage instances. Both null/empty pre-promotion.
    unitCompletion: completion,
    unitPlan: mapUnitPlan(records.unitPlan),
    delivery: deliveryView(records.meta, recordedPullRequests(records, pullRequests)),
    units: (records.units ?? []).map(mapUnit),
    unitPrs: (records.unitPrs ?? []).map(mapUnitPr),
    feedbackBatches: (records.feedbackBatches ?? []).map(mapFeedbackBatch),
  };
  // The DTO still grows with the run (events, gates, sensor runs); say so
  // before it reaches the Lambda response limit and the intent stops opening.
  const bytes = envelopeBytes(dto);
  if (bytes > DETAIL_RESPONSE_WARN_BYTES) {
    logger.warn('Intent detail response is nearing the Lambda response limit', { bytes });
  }
  return response(200, dto);
};

// GET /projects/{projectId}/metrics — usage + cost rolled up across every
// intent in the project. Reads each execution's METRIC#/STAGE# rows (bounded,
// fanned out concurrently), aggregates per intent, then rolls up: token
// counts + cost summed, gauges (context %) peaked. `anyUnpriced` flags that a
// model (newer / Kiro) couldn't be priced so the UI can caveat the total.
const handleProjectMetrics = async ({ projectId, response }) => {
  const metas = await store.listProjectExecutions({ projectId });
  const priceFor = await getPriceResolver();
  const perIntent = await Promise.all(
    metas.map(async (meta) => {
      const records = await store.getExecutionRecords(meta.executionId ?? meta.intentId, {
        includeOutputs: false,
      });
      const summary = summarizeExecutionMetrics(records.metrics, records.stages, priceFor);
      return {
        intentId: meta.intentId ?? meta.executionId,
        title: meta.title ?? null,
        status: meta.status ?? null,
        metrics: summary.metrics,
        cost: summary.cost,
      };
    }),
  );
  const withUsage = perIntent.filter(
    (p) => Object.keys(p.metrics).length > 0 || p.cost.hasCostedSamples,
  );
  const projectMetrics = rollupAggregates(withUsage.map((p) => p.metrics));
  const totalCost = withUsage.reduce((s, p) => s + p.cost.totalCost, 0);
  const anyUnpriced = withUsage.some((p) => p.cost.hasCostedSamples && !p.cost.priced);
  // Kiro credit-priced dollars are estimates (overage rate) — flag them so
  // the UI can caveat the project total instead of presenting it as billing.
  const anyEstimated = withUsage.some((p) => p.cost.estimated);
  return response(200, {
    perIntent: withUsage,
    project: {
      metrics: projectMetrics,
      cost: { totalCost, currency: 'USD', anyUnpriced, anyEstimated },
    },
  });
};

const INTENT_LIST_PAGE_SIZE = 50;

const decodeIntentListToken = (token) => {
  try {
    const cursor = JSON.parse(Buffer.from(token, 'base64url').toString());
    if (cursor && typeof cursor === 'object' && !Array.isArray(cursor)) return cursor;
  } catch {
    // Reported below as an invalid token.
  }
  return null;
};

const handleListIntents = async ({ event, projectId, response }) => {
  // GET list — META rows for the project, in GSI1 order (grouped by status).
  const query = event.queryStringParameters ?? {};
  const sourceFields = ['sourceBindingId', 'sourceResourceType', 'sourceResourceId'];
  if (sourceFields.some((field) => query[field] !== undefined)) {
    if (sourceFields.some((field) => typeof query[field] !== 'string' || !query[field].trim())) {
      return response(400, { error: 'Source binding, resource type and resource ID are required' });
    }
    const { items, complete } = await store.listRecentProjectExecutionSummaries({
      projectId,
      limit: 200,
    });
    if (!complete) logger.warn('Issue duplicate lookup returned partial results', { projectId });
    const matches = items.filter(
      (meta) =>
        meta.status !== 'CANCELLED' &&
        meta.status !== 'FAILED' &&
        meta.source?.bindingId === query.sourceBindingId &&
        meta.source.resourceType === query.sourceResourceType &&
        meta.source.resourceId === query.sourceResourceId,
    );
    const summaryFields = [
      'id',
      'title',
      'status',
      'createdAt',
      'updatedAt',
      'completedAt',
      'currentStage',
      'pendingHumanTaskId',
      'resumeRequired',
    ];
    return response(200, {
      items: matches.map((meta) => {
        // Reuse the DTO mapper, including its removal of resume callback IDs.
        const intent = mapIntent(meta);
        return Object.fromEntries(summaryFields.map((field) => [field, intent[field]]));
      }),
      complete,
    });
  }
  const status = query.status || null;
  // Without paged=1 the response stays the first 100 rows as a bare array,
  // for clients deployed before the paged contract.
  if (query.paged !== '1') {
    const metas = await store.listProjectExecutions({ projectId, status });
    return response(200, metas.map(mapIntent));
  }
  let cursor;
  if (query.nextToken) {
    cursor = decodeIntentListToken(query.nextToken);
    if (!cursor) return response(400, { error: 'Invalid continuation token' });
  }
  let page;
  try {
    page = await store.listProjectExecutionsPage({
      projectId,
      status,
      limit: INTENT_LIST_PAGE_SIZE,
      cursor,
    });
  } catch (err) {
    if (err.statusCode === 400) return response(400, { error: 'Invalid continuation token' });
    throw err;
  }
  return response(200, {
    items: page.items.map(mapIntent),
    nextToken: page.cursor ? Buffer.from(JSON.stringify(page.cursor)).toString('base64url') : null,
  });
};

const validateAdminReleaseTest = (event, data) => {
  const requested = data.methodologyReleaseTest;
  if (requested === undefined || requested === false) return { enabled: false };
  if (typeof requested !== 'boolean') {
    return {
      error: {
        status: 400,
        body: {
          error: 'methodologyReleaseTest must be a boolean',
          code: 'release_selection_invalid',
        },
      },
    };
  }
  const denied = requirePlatformAdmin(event);
  if (denied) {
    return {
      error: { status: denied.statusCode, body: { error: denied.error, code: denied.code } },
    };
  }
  if (typeof data.methodologyReleaseId !== 'string' || !data.methodologyReleaseId) {
    return {
      error: {
        status: 400,
        body: {
          error: 'A version test requires an explicit release',
          code: 'release_selection_invalid',
        },
      },
    };
  }
  return { enabled: true };
};

const resolveIntentRelease = async ({ requestedReleaseId, forAdminTest }) => {
  const pinningEnabled = AIDLC_RELEASE_PINNING() === 'on';
  if (requestedReleaseId && !pinningEnabled) {
    return {
      error: {
        error: 'Per-intent AI-DLC release selection is disabled',
        code: 'release_selection_disabled',
      },
    };
  }
  if (!pinningEnabled) return { release: null };

  try {
    return {
      release: await resolveSelectableRelease({
        ddb,
        tableName: BLOCKS_TABLE(),
        releaseId: requestedReleaseId,
        forAdminTest,
      }),
    };
  } catch (error) {
    if (isReleaseRegistryError(error)) {
      return { error: { error: error.message, code: error.code } };
    }
    throw error;
  }
};

// How long a new intent waits for its repositories to answer the branch lookup.
// API Gateway ends the create request after 29 seconds; a lookup that outlasts
// it leaves the client with a timeout and an intent that is saved afterwards.
const BRANCH_LOOKUP_TIMEOUT_MS = 5000;

// True when `branch` exists in one of the repositories. Workspace init checks
// out an existing remote branch as it is, which is right for a rewind of the
// same intent but would start a new intent on the old base, or on the commits,
// of a branch that an intent no longer in the space left behind. A lookup that
// fails, or has no answer when the deadline passes, counts as a match: the
// suffixed name is always safe to use.
const branchExistsOnRemote = async ({ projectId, repos, repoProviders, gitProvider, branch }) => {
  // One deadline for all repositories.
  const signal = AbortSignal.timeout(BRANCH_LOOKUP_TIMEOUT_MS);
  const matches = await Promise.all(
    (repos ?? []).map(async (repo) => {
      try {
        const head = await sourceControlOperation({
          projectId,
          provider: repoProviders?.[repo] || gitProvider || 'github',
          repo,
          operation: 'branch-head',
          args: { branch },
          signal,
        });
        return Boolean(head);
      } catch (error) {
        logger.warn('Intent branch lookup failed; using a unique branch name', {
          code: error?.code ?? null,
          timedOut: signal.aborted,
        });
        return true;
      }
    }),
  );
  return matches.some(Boolean);
};

// Branch of a new intent: the caller's override wins; otherwise a readable
// slug from the title/prompt, de-duplicated against the project's existing
// intents (best-effort — the listing is capped, and a stale duplicate only
// means two intents share a branch name candidate, not data corruption) and
// against the branches already in the intent's repositories.
const resolveNewIntentBranch = async ({
  data,
  projectId,
  intentId,
  repos,
  repoProviders,
  gitProvider,
}) => {
  if (data.branch) return data.branch;
  const existing = await store.listProjectExecutions({ projectId, limit: 1000 });
  const taken = new Set(existing.map((m) => m.branch).filter(Boolean));
  const name = { title: data.title, prompt: data.prompt, intentId };
  const candidate = branchForIntent(name);
  if (
    !taken.has(candidate) &&
    (await branchExistsOnRemote({
      projectId,
      repos,
      repoProviders,
      gitProvider,
      branch: candidate,
    }))
  ) {
    taken.add(candidate);
  }
  return branchForIntent({ ...name, taken });
};

// The environment snapshot a new intent keeps for its whole lifetime. Returns
// `{ environment }`, or `{ error }` (a 409 body) when the space's environment
// cannot be resolved.
const resolveNewIntentEnvironment = async (cfg) => {
  try {
    return {
      environment: await resolveEnvironmentSnapshot({
        ddb,
        tableName: process.env.ENVIRONMENT_REGISTRY_TABLE,
        environmentId: cfg.environmentId,
        fallback: {
          revisionId: `core-${process.env.CORE_RUNTIME_VERSION || '1'}`,
          runtimeArn: AGENTCORE_RUNTIME_ARN(),
          runtimeVersion: process.env.CORE_RUNTIME_VERSION || '1',
          imageDigest: process.env.CORE_IMAGE_DIGEST || null,
          compatibilityVersion: process.env.RUNTIME_COMPATIBILITY_VERSION || '1',
          verification: { status: 'PASSED', source: 'core-runtime' },
        },
      }),
    };
  } catch (error) {
    if (isEnvironmentResolutionError(error)) {
      return { error: { error: error.message, code: error.code } };
    }
    throw error;
  }
};

// The PR strategy a new intent keeps: the space's override over the platform
// default. Returns `{ prStrategy }`, or `{ error }` (a 409 body) when one of the
// space's providers cannot honour it, so the refusal comes before the execution
// exists rather than at its first unit delivery.
const resolveNewIntentPrStrategy = async (cfg) => {
  const prStrategy = effectivePrStrategy(await fetchPlatformPrStrategy(), cfg.prStrategy);
  try {
    assertPrStrategySupported(
      prStrategy,
      (cfg.repos ?? []).map((repo) => sharedRepoProvider(repo, cfg.gitProvider, cfg.repoProviders)),
    );
  } catch (error) {
    if (error.code !== 'PR_STRATEGY_UNSUPPORTED') throw error;
    return { error: { error: error.message, code: error.code } };
  }
  return { prStrategy };
};

// The repositories of a native draft: every repository of the space, with the
// member's primary one first. The primary repository holds AI-DLC's framework
// files and records, so a space without a repository cannot hold a native
// intent, and a space with several needs the member's pick.
const resolveNativeRepositories = (requestedPrimary, spaceRepos) => {
  const repos = spaceRepos ?? [];
  if (repos.length === 0) {
    return {
      error: {
        error: 'A native intent needs a repository — add one to the space first',
        code: 'native_repository_required',
      },
    };
  }
  if (requestedPrimary === undefined || requestedPrimary === null) {
    if (repos.length > 1) {
      return {
        error: {
          error: 'primaryRepo is required when the space has several repositories',
          code: 'primary_repo_required',
          repos,
        },
      };
    }
    return { primaryRepo: repos[0], repos };
  }
  if (!repos.includes(requestedPrimary)) {
    return {
      error: {
        error: 'primaryRepo must be one of the repositories of this space',
        code: 'primary_repo_invalid',
        repos,
      },
    };
  }
  return {
    primaryRepo: requestedPrimary,
    repos: [requestedPrimary, ...repos.filter((repo) => repo !== requestedPrimary)],
  };
};

const readDraftSource = async (g, projectId, raw) => {
  if (!raw) return null;
  const bindings = await g
    .V()
    .has('Project', 'id', projectId)
    .flatMap(projectTrackersFoldStep())
    .next();
  return normalizeSource(raw, (bindings.value ?? []).map(mapBinding));
};

const handleCreateBusinessDraft = async ({ data, projectId, sub, g, response }) => {
  if (
    (data.title != null && typeof data.title !== 'string') ||
    (data.prompt != null && typeof data.prompt !== 'string') ||
    (!data.title?.trim() && !data.prompt?.trim())
  )
    return response(400, { error: 'A title or prompt is required' });
  const unexpected = Object.keys(data).filter(
    (key) => !['draftOnly', 'title', 'prompt', 'source', 'draftSetup'].includes(key),
  );
  if (unexpected.length)
    return response(400, { error: 'Configure the draft after creating it', fields: unexpected });
  if (data.draftSetup != null) {
    const setup = data.draftSetup;
    if (
      typeof setup !== 'object' ||
      Array.isArray(setup) ||
      Object.keys(setup).some(
        (key) => !['requestedReleaseId', 'testReleaseMode', 'fromIntentId'].includes(key),
      ) ||
      ['requestedReleaseId', 'fromIntentId'].some(
        (key) =>
          setup[key] !== undefined &&
          (typeof setup[key] !== 'string' || !setup[key].trim() || setup[key].length > 512),
      ) ||
      (setup.testReleaseMode !== undefined && typeof setup.testReleaseMode !== 'boolean')
    )
      return response(400, { error: 'draftSetup contains invalid setup choices' });
  }
  const project = await g.V().has('Project', 'id', projectId).valueMap(true).next();
  if (project.done || getVal(project.value, 'kind') !== 'v2')
    return response(400, { error: 'Project is not a v2 project' });
  const id = randomUUID();
  const meta = await store.createExecution({
    executionId: id,
    intentId: id,
    projectId,
    status: 'DRAFT',
    configurationPending: true,
    title: data.title?.trim() || null,
    prompt: data.prompt?.trim() || null,
    source: await readDraftSource(g, projectId, data.source),
    // Navigation choices only: configuration still validates and pins the release.
    ...(data.draftSetup ? { draftSetup: data.draftSetup } : {}),
    startedBy: sub,
  });
  return response(201, mapIntent(meta));
};

const handleConfigureIntent = async ({
  event,
  data,
  projectId,
  intentId,
  response,
  sub,
  g,
  role,
}) => {
  const meta = await store.getExecution(intentId, { consistentRead: true });
  if (!meta || meta.projectId !== projectId) return response(404, { error: 'Intent not found' });
  if (meta.status !== 'DRAFT')
    return response(409, {
      error: 'Configuration is locked after starting',
      code: 'settings_locked',
    });
  if (!Number.isSafeInteger(data.ifDraftRevision) || data.ifDraftRevision < 0)
    return response(428, {
      error: 'Read the draft before configuring it',
      code: 'edit_precondition_required',
    });
  if ((meta.draftRevision ?? 0) !== data.ifDraftRevision)
    return response(409, { error: 'Draft changed. Reload and retry.', code: 'edit_conflict' });
  const configuration = data.configuration;
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration))
    return response(400, { error: 'configuration must be an object' });
  const save = async (patch) =>
    store.updateExecution({
      executionId: intentId,
      fromStatus: 'DRAFT',
      ifDraftRevision: data.ifDraftRevision,
      draftConfiguration: patch,
    });
  try {
    if (configuration.kind === 'git') {
      if (meta.configurationPending)
        return response(409, { error: 'Choose the AI-DLC configuration first' });
      const branches = validateBaseBranches(configuration.baseBranches, meta.repos);
      if (branches.error) return response(400, { error: branches.error });
      if (isNativeExecution(meta) && configuration.sparseCheckout != null)
        return response(400, { error: 'Native intents do not support folder restrictions' });
      const folders = validateSparseCheckout(configuration.sparseCheckout, meta.repos);
      if (folders.error) return response(400, { error: folders.error });
      return response(
        200,
        mapIntent(
          await save({
            baseBranches: branches.value,
            sparseCheckout: folders.value,
          }),
        ),
      );
    }
    if (configuration.kind !== 'aidlc')
      return response(400, { error: 'Unknown configuration kind' });
    const changingVersion = !meta.configurationPending;
    if (configuration.initial === true && changingVersion)
      return response(409, {
        error: 'This draft was already configured. Reload before changing its version.',
        code: 'edit_conflict',
      });
    if (changingVersion && (isNativeExecution(meta) || configuration.engine === 'native'))
      return response(409, {
        error: 'The execution engine is already selected',
        code: 'settings_locked',
      });
    const input = {
      title: meta.title,
      prompt: meta.prompt,
      ...(changingVersion
        ? {
            scope: meta.scope,
            composedGrid: meta.composedGrid,
            policyScope: meta.policyScope,
            skipStageIds: meta.skipStageIds,
            aidlcSettings: meta.aidlcSettings,
          }
        : {}),
      ...(configuration.engine === 'native'
        ? { engine: 'native', primaryRepo: configuration.primaryRepo }
        : {
            methodologyReleaseId: configuration.methodologyReleaseId,
            methodologyReleaseTest:
              configuration.methodologyReleaseTest ?? meta.methodologyReleaseTest,
            constructionGateAutonomy:
              configuration.constructionGateAutonomy !== undefined
                ? configuration.constructionGateAutonomy
                : meta.constructionGateAutonomy,
          }),
      branch: meta.branch ?? undefined,
      baseBranch: meta.baseBranch ?? undefined,
      baseBranches: meta.baseBranches ?? undefined,
      ...(!isNativeExecution(meta) && configuration.engine !== 'native'
        ? { sparseCheckout: meta.sparseCheckout ?? undefined }
        : {}),
    };
    return await handleCreateIntent({
      event,
      body: JSON.stringify(input),
      projectId,
      sub,
      g,
      role,
      intentIdOverride: intentId,
      draftSnapshot: changingVersion ? meta : undefined,
      response: (status, result) => response(status === 201 ? 200 : status, result),
      save: async (prepared) => {
        // Editing a version must not recapture the space's runtime, repositories,
        // Git choices or language. Only methodology and its validated plan change.
        const fields = changingVersion
          ? new Set([
              'workflowVersion',
              'aidlcRepoRef',
              'methodologyPins',
              'methodologyRelease',
              'methodologyReleaseTest',
              'policyScope',
              'aidlcSettings',
              'planWarnings',
              'constructionGateAutonomy',
              'constructionGateAutonomyGrant',
            ])
          : DRAFT_CONFIGURATION_FIELDS;
        const patch = Object.fromEntries(
          Object.entries(prepared).filter(([field]) => fields.has(field)),
        );
        if (changingVersion)
          patch.methodologyReleaseTest = prepared.methodologyReleaseTest === true;
        patch.configurationPending = false;
        return save(patch);
      },
    });
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException')
      return response(409, { error: 'Draft changed. Reload and retry.', code: 'edit_conflict' });
    throw error;
  }
};

// Create a native DRAFT (`engine: "native"`, shared/native-execution.js). It
// has no workflow, scope, release or stage plan: AI-DLC itself decides what
// runs. Everything else a platform draft snapshots from the space is
// snapshotted here too, so later space edits do not retarget the intent.
const handleCreateNativeIntent = async ({
  data,
  projectId,
  sub,
  g,
  response,
  intentIdOverride,
  save = store.createExecution,
}) => {
  // The flag is checked before the request is looked at any further, so a
  // deployment with native execution off answers every native create the same
  // way and writes nothing.
  if (!(await nativeExecutionEnabled())) return nativeExecutionDisabled(response);
  const unsupported = nativeUnsupportedInputError(data);
  if (unsupported) return response(400, unsupported);
  if (!data.title && !data.prompt) {
    return response(400, { error: 'title or prompt is required' });
  }
  const cfg = await fetchProjectConfig(g, projectId);
  if (!cfg) {
    return response(400, { error: 'Project is not a v2 project' });
  }
  const repositories = resolveNativeRepositories(data.primaryRepo, cfg.repos);
  if (repositories.error) return response(400, repositories.error);
  const { value: baseBranches, error: baseBranchesError } = validateBaseBranches(
    data.baseBranches,
    repositories.repos,
  );
  if (baseBranchesError) {
    return response(400, { error: baseBranchesError });
  }
  const branchError = newIntentBranchError(data);
  if (branchError) return response(400, branchError);
  const source = normalizeSource(data.source, cfg.trackers);
  const newIntentId = intentIdOverride ?? randomUUID();
  const resolvedEnvironment = await resolveNewIntentEnvironment(cfg);
  if (resolvedEnvironment.error) return response(409, resolvedEnvironment.error);
  // A native intent delivers by this strategy as a platform intent does, so
  // it is refused here on the same terms.
  const resolvedPrStrategy = await resolveNewIntentPrStrategy(cfg);
  if (resolvedPrStrategy.error) return response(409, resolvedPrStrategy.error);
  // Resolved last: it may ask the repositories, which a refused request must not.
  const branch = await resolveNewIntentBranch({
    data,
    projectId,
    intentId: newIntentId,
    repos: repositories.repos,
    repoProviders: cfg.repoProviders,
    gitProvider: cfg.gitProvider,
  });
  const meta = await save({
    executionId: newIntentId,
    projectId,
    intentId: newIntentId,
    status: 'DRAFT',
    engine: NATIVE_ENGINE,
    workflowId: null,
    workflowVersion: null,
    startedBy: sub,
    title: data.title || null,
    prompt: data.prompt || null,
    branch,
    baseBranch: normalizeBaseBranch(data.baseBranch) || cfg.baseBranch,
    baseBranches,
    repos: repositories.repos,
    repoProviders: cfg.repoProviders,
    primaryRepo: repositories.primaryRepo,
    gitProvider: cfg.gitProvider,
    cliModels: cfg.cliModels,
    tierModels: cfg.tierModels,
    mcpServersByTier: cfg.mcpServersByTier,
    customRules: cfg.customRules,
    conversationLanguage: cfg.conversationLanguage,
    environment: resolvedEnvironment.environment,
    deriveEnrichment: await fetchDeriveEnrichment(),
    parkReleaseSeconds: cfg.parkReleaseSeconds,
    maxParallelUnits: cfg.maxParallelUnits,
    prStrategy: resolvedPrStrategy.prStrategy,
    laneSyncPolicy: effectiveLaneSyncPolicy(
      await fetchPlatformLaneSyncPolicy(),
      cfg.laneSyncPolicy,
    ),
    source,
  });
  return response(201, mapIntent(meta));
};

const handleCreateIntent = async ({
  event,
  body,
  projectId,
  sub,
  g,
  response,
  role,
  intentIdOverride,
  draftSnapshot,
  save = store.createExecution,
}) => {
  // Create a DRAFT intent (no Neptune anchor yet — init-ws makes it at Start).
  const data = body ? JSON.parse(body) : {};
  if (data.draftOnly === true) {
    return handleCreateBusinessDraft({ data, projectId, sub, g, response });
  }
  // A request without `engine` is a platform intent and runs the code below
  // exactly as before native execution existed.
  const engine = normalizeEngine(data.engine);
  if (engine.error) return response(400, engine.error);
  if (engine.value === NATIVE_ENGINE) {
    return handleCreateNativeIntent({ data, projectId, sub, g, response, intentIdOverride, save });
  }
  const releaseTest = validateAdminReleaseTest(event, data);
  if (releaseTest.error) return response(releaseTest.error.status, releaseTest.error.body);
  const methodologyReleaseTest = releaseTest.enabled;
  if (!data.title && !data.prompt) {
    return response(400, { error: 'title or prompt is required' });
  }
  const cfg = draftSnapshot ?? (await fetchProjectConfig(g, projectId));
  if (!cfg) {
    return response(400, { error: 'Project is not a v2 project' });
  }
  const newIntentId = intentIdOverride ?? randomUUID();
  // Pin the workflow version now (reproducibility) — project pin wins, else
  // resolve the workflow's current latest version.
  const workflowId = cfg.workflowId;
  let workflowVersion = cfg.workflowVersion ?? (await resolveWorkflowVersion(workflowId));
  if (!workflowVersion) {
    return response(400, { error: `Workflow "${workflowId}" has no published version` });
  }
  // Scope is chosen per-intent (a project can hold features, bugfixes, …).
  // It must be one of the pinned workflow's offered scopes — a free-typed
  // scope would be rejected by buildExecutionPlan when the orchestrator runs.
  // OPTIONAL at create: the DRAFT-first flow creates the intent as soon as
  // a title/prompt exists and picks the projection on the draft page, so an
  // absent scope defaults to the workflow's conventional default ("feature"
  // when offered, else the first offered scope). With a composed grid the
  // grid IS the projection and `scope` degrades to the provenance label of
  // whatever base it was composed from (possibly a custom name) — the
  // resolver validates the grid instead.
  const { value: composedGrid, error: composedGridError } = normalizeComposedGrid(
    data.composedGrid,
  );
  if (composedGridError) {
    return response(400, { error: composedGridError });
  }
  // The stock scope the grid was built from. A grid's own `scope` is a
  // provenance label that names no SCOPE block, so this is what carries the
  // per-scope policy and the settings a member may choose. Verified against
  // the pinned release's own scope vocabulary below, never taken on trust.
  let policyScope = null;
  if (data.policyScope !== undefined && data.policyScope !== null) {
    if (typeof data.policyScope !== 'string' || !data.policyScope) {
      return response(400, { error: 'policyScope must be a non-empty scope name or null' });
    }
    policyScope = data.policyScope;
  }
  // Per-intent release selection. The registry is the
  // ONLY selection gate; it is consulted here and nowhere in the execution
  // path, so demoting a release never changes what an existing intent runs.
  //
  // The flag is the hard boundary. While it is off no registry row is read
  // at all, so an unpinned create stays byte-identical to its pre-#482 form.
  // A non-string value is a client bug, not an opt-out: silently ignoring it
  // would create the intent on the stable channel (or unpinned) while the
  // caller believes it asked for a specific release.
  if (
    Object.hasOwn(data, 'methodologyReleaseId') &&
    data.methodologyReleaseId !== null &&
    typeof data.methodologyReleaseId !== 'string'
  ) {
    return response(400, {
      error: 'methodologyReleaseId must be a string or null',
      code: 'release_selection_invalid',
    });
  }
  const requestedReleaseId =
    typeof data.methodologyReleaseId === 'string' && data.methodologyReleaseId
      ? data.methodologyReleaseId
      : null;
  // Construction Autonomy Mode, frozen onto the intent at create. The human
  // typing this create request IS the grant, which is what upstream's
  // human-presence guard exists to prove — so the field is accepted here and
  // nowhere an unattended run could reach. Absent and null both leave the
  // intent gated; a malformed value is a client bug, not an opt-out, because
  // silently dropping it would run a gated intent while the caller believes
  // it asked for autonomy.
  if (
    Object.hasOwn(data, 'constructionGateAutonomy') &&
    data.constructionGateAutonomy !== null &&
    !CONSTRUCTION_AUTONOMY_MODES.includes(data.constructionGateAutonomy)
  ) {
    return response(400, {
      error: `constructionGateAutonomy must be one of ${CONSTRUCTION_AUTONOMY_MODES.join(', ')}, or null`,
      code: 'construction_autonomy_mode_invalid',
    });
  }
  // Only `autonomous` is a grant. `gated` is the default every intent already
  // has, so it is stored as no grant and accepted on any release.
  const requestedAutonomyMode =
    data.constructionGateAutonomy === 'autonomous' ? 'autonomous' : null;
  if (requestedAutonomyMode && role !== 'owner' && !draftSnapshot) throw stageForbidden();
  // A null id follows the stable channel; if pinning is off, the legacy path
  // remains unchanged and no registry lookup occurs.
  const releaseSelection = await resolveIntentRelease({
    requestedReleaseId,
    forAdminTest: methodologyReleaseTest,
  });
  if (releaseSelection.error) return response(400, releaseSelection.error);
  const selectedRelease = releaseSelection.release;
  let selectedReleasePin = selectedRelease ? releasePinFromRecord(selectedRelease) : null;
  // Allowed, but loud: the intent pins a closure an older importer produced,
  // so it misses every field later mappers learned until an admin upgrades
  // the record (PATCH /aidlc-releases/{releaseId} {importerRevision}).
  if (selectedRelease?.importerStale === true) {
    logger.warn('AI-DLC release selected for a new intent has a stale importer closure', {
      releaseId: selectedRelease.releaseId,
      importerRevision: selectedRelease.importerRevision,
      currentImporterRevision: AIDLC_RELEASE_IMPORTER_REVISION,
    });
  }
  // Every create-time resolution (scope vocabulary AND the plan check) runs
  // against the selected release, so an intent is validated against exactly
  // the methodology it will run rather than the current SYSTEM catalog.
  let selectedReleaseOptions = selectedReleasePin
    ? { methodologyRelease: selectedReleasePin, s3, bucket: ARTIFACTS_BUCKET() }
    : {};
  let scope = data.scope;
  if (!composedGrid) {
    const scopes = await loadWorkflowScopes({
      ddb,
      tableName: BLOCKS_TABLE(),
      workflowId,
      workflowVersion,
      ...selectedReleaseOptions,
    });
    if (!scope) {
      scope = scopes.includes('feature') ? 'feature' : (scopes[0] ?? null);
      if (!scope) {
        return response(400, {
          error: `Workflow "${workflowId}" offers no scopes — cannot default one`,
        });
      }
    } else if (!scopes.includes(scope)) {
      return response(400, {
        error: `Unknown scope "${scope}" for workflow "${workflowId}"`,
        scopes,
      });
    }
  } else if (!scope) {
    scope = 'composed';
  }
  // A base scope describes a GRID, so a caller that names its scope directly
  // is describing a selection that has no base — refused here, before any
  // catalog is consulted, because that is the body being wrong rather than
  // the library having nothing to resolve. Whether the base means anything
  // at all is the catalog's answer, so it is decided after the plan below.
  if (policyScope && !composedGrid) {
    return response(400, {
      error: 'policyScope applies to a composed stage grid; send the scope itself instead',
    });
  }
  // Per-intent stage deselection (shared/stage-skip.js): only accepted when
  // stage skipping is EFFECTIVELY enabled (project override over platform
  // setting), and validated structurally by the plan resolver below
  // (CONDITIONAL-only, in-scope, never initialization). The effective mode
  // is snapshotted onto META either way — it also gates the run's
  // gate-time "skip to stage X" options.
  const stageSkipping =
    draftSnapshot?.stageSkipping ??
    effectiveStageSkipping(await fetchPlatformStageSkipping(), cfg.stageSkipping);
  const rawSkipStageIds = normalizeSkipStageIds(data.skipStageIds);
  if (rawSkipStageIds && stageSkipping !== 'enabled') {
    return response(400, {
      error: 'Stage skipping is disabled for this project — skipStageIds is not accepted',
    });
  }
  // The grid absorbs redundant overlay skips (composed-grid.js): an
  // overlay entry the grid already excludes would otherwise fail the
  // resolver's skip_stage_not_in_scope guard on every later recompute.
  const skipStageIds = pruneSkipsForGrid(rawSkipStageIds, composedGrid);
  if (selectedReleasePin) {
    // Capture the current user forks before release mode replaces the
    // mutable SYSTEM library with the immutable closure. SYSTEM coordinates
    // are intentionally discarded; only user-tenant versions can overlay it.
    const currentPlan = draftSnapshot
      ? { methodologyPins: draftSnapshot.methodologyPins }
      : await loadExecutionPlan({
          ddb,
          tableName: BLOCKS_TABLE(),
          workflowId,
          workflowVersion,
          scope,
          ...(skipStageIds ? { skipStageIds } : {}),
          ...(composedGrid ? { composedGrid } : {}),
        });
    const methodologyPins = draftSnapshot
      ? userMethodologyPins(currentPlan.methodologyPins)
      : await snapshotUserMethodologyPins(currentPlan.methodologyPins);
    if (methodologyPins) {
      selectedReleaseOptions = { ...selectedReleaseOptions, methodologyPins };
    }
  }
  // Resolve the full execution plan NOW, before any row is written. The
  // plan is a pure function of (workflow@pinnedVersion, scope, skip
  // overlay), so a pass here holds for the whole intent lifetime — this
  // turns a structurally broken scope (or an illegal skip) into a
  // synchronous 400 instead of a post-init-ws `plan_invalid` failure
  // (after a git clone + Neptune anchor were burnt).
  // Non-fatal `warnings` (scope-shortcut degradations: inputs whose
  // producer is out of scope, sections downgraded to once-per-workflow)
  // are persisted on the intent so the UI can surface the degraded run.
  let planCheck = await loadExecutionPlan({
    ddb,
    tableName: BLOCKS_TABLE(),
    workflowId,
    workflowVersion,
    scope,
    ...(skipStageIds ? { skipStageIds } : {}),
    ...(composedGrid ? { composedGrid } : {}),
    ...(policyScope ? { policyScope } : {}),
    ...selectedReleaseOptions,
  });
  // A stable channel is an implicit default, so an overlay it cannot apply
  // must degrade the way the no-channel path degrades rather than blocking
  // every create in the space: the intent continues as if no channel were
  // set, so it may still auto-pin the deployment-ref release below. An
  // explicitly requested release stays strict. The base release is
  // verified first, so a corrupt closure is never mistaken for an
  // incompatible user fork.
  let skippedStableReleaseId = null;
  if (
    !planCheck.valid &&
    selectedReleasePin &&
    !requestedReleaseId &&
    selectedReleaseOptions.methodologyPins
  ) {
    const baseReleasePlan = await loadExecutionPlan({
      ddb,
      tableName: BLOCKS_TABLE(),
      workflowId,
      workflowVersion,
      scope,
      ...(skipStageIds ? { skipStageIds } : {}),
      ...(composedGrid ? { composedGrid } : {}),
      methodologyRelease: selectedReleasePin,
      s3,
      bucket: ARTIFACTS_BUCKET(),
    });
    if (baseReleasePlan.valid) {
      logger.warn(
        'Stable AI-DLC release is incompatible with the user overlay; falling back to the deployment ref',
        {
          releaseId: selectedReleasePin.releaseId,
          errors: planCheck.errors ?? [],
        },
      );
      skippedStableReleaseId = selectedReleasePin.releaseId;
      selectedReleasePin = null;
      selectedReleaseOptions = {};
      planCheck = await loadExecutionPlan({
        ddb,
        tableName: BLOCKS_TABLE(),
        workflowId,
        workflowVersion,
        scope,
        ...(skipStageIds ? { skipStageIds } : {}),
        ...(composedGrid ? { composedGrid } : {}),
      });
    }
  }
  if (!planCheck.valid) {
    return response(400, {
      error: composedGrid
        ? `The composed stage grid is not runnable for workflow "${workflowId}"`
        : skipStageIds
          ? `Scope "${scope}" with the requested stage skips is not runnable for workflow "${workflowId}"`
          : `Scope "${scope}" is not runnable for workflow "${workflowId}"`,
      errors: planCheck.errors ?? [],
    });
  }
  workflowVersion = planCheck.workflowVersion ?? workflowVersion;
  // The base is honoured ONLY on a catalog that authors the per-intent
  // settings, and that catalog's own answer travels beside the plan this
  // resolution already produced — the same gate the save and `validate-grid`
  // apply, read from the resolution rather than re-derived.
  //
  // On any other library the base resolves nothing the run reads, so it is
  // DROPPED rather than refused and rather than stored: the page records a
  // base for every stock scope, and an unpinned, 2.3.3, 2.8.2 or 2.9.0
  // intent must be created with the row it always had. Where the base IS
  // honoured it has to name a real scope block, or a customized grid would
  // quietly run with no policy at all.
  if (policyScope && !planCheck.aidlcSettingsAware) {
    policyScope = null;
  } else if (policyScope) {
    const scopes = await loadWorkflowScopes({
      ddb,
      tableName: BLOCKS_TABLE(),
      workflowId,
      workflowVersion,
      ...selectedReleaseOptions,
    });
    if (!scopes.includes(policyScope)) {
      return response(400, {
        error: `Unknown policyScope "${policyScope}" for workflow "${workflowId}"`,
        scopes,
      });
    }
  }
  // Per-intent AI-DLC settings at create. The selection they are validated
  // against is in this same body, so they are normalised against the plan
  // just resolved from it: a setting the pinned release's chosen scope does
  // not author is dropped, and a value outside the registry's own value set
  // is refused by name.
  const createdSettings = normalizeAidlcSettings({
    settings: data.aidlcSettings ?? null,
    authored: planCheck.plan?.aidlcSettingsAuthored ?? {},
  });
  if (createdSettings.error) return response(400, createdSettings.error);
  const aidlcSettings = createdSettings.value;
  let planWarnings = planCheck.warnings?.length ? planCheck.warnings : null;
  if (aidlcSettings) {
    const settingsCheck = await loadExecutionPlan({
      ddb,
      tableName: BLOCKS_TABLE(),
      workflowId,
      workflowVersion,
      scope,
      ...(skipStageIds ? { skipStageIds } : {}),
      ...(composedGrid ? { composedGrid } : {}),
      ...(policyScope ? { policyScope } : {}),
      intentSettings: aidlcSettings,
      ...selectedReleaseOptions,
    });
    if (!settingsCheck.valid) {
      return response(400, {
        error: `The requested AI-DLC settings are not runnable for workflow "${workflowId}"`,
        errors: settingsCheck.errors ?? [],
      });
    }
    planWarnings = settingsCheck.warnings?.length ? settingsCheck.warnings : null;
  }
  // The capability map of the plan the intent will actually run. Only a
  // release-mode plan resolves one, which is exactly the boundary the autonomy
  // grant needs: an unpinned intent has no authored protocol to honour.
  // Re-stamped below if the deployment-ref auto-pin replaces this plan.
  let resolvedCapabilities = planCheck.plan?.capabilities ?? null;
  let aidlcRepoRef = null;
  // A selected release IS the source of truth for the ref, so the network
  // lookup of the deployment ref is skipped: resolving an unrelated ref
  // could 503 a create that does not depend on it.
  if (!selectedReleasePin && AIDLC_REPO_REF()) {
    try {
      aidlcRepoRef = await resolveAidlcRepoRef(AIDLC_REPO_REF());
    } catch (error) {
      return response(503, {
        error: 'The configured AI-DLC repository ref could not be resolved',
        detail: error.message,
      });
    }
  }
  if ((planCheck.methodologySourceRefs ?? []).length > 1) {
    return response(409, {
      error: 'The selected workflow combines blocks from multiple AI-DLC revisions',
      refs: planCheck.methodologySourceRefs,
    });
  }
  aidlcRepoRef = planCheck.methodologySourceRefs?.[0] ?? aidlcRepoRef;
  // Issue #482: bind the intent to the immutable release published for the
  // resolved SHA, so a later SYSTEM reseed cannot change what it runs. A
  // ref with no published manifest is NOT an error — the intent stays on
  // the legacy DynamoDB path exactly as before.
  let methodologyRelease = null;
  // The pin set to persist. In release mode it is recomputed from the
  // release-mode plan, so it never carries the SYSTEM-tenant pins the
  // DynamoDB resolver produces (see v2-workflow-plan.js).
  let methodologyPins = planCheck.methodologyPins;
  if (selectedReleasePin) {
    // An explicitly selected (or stable-channel) release. Its SHA
    // is the intent's ref, and the pin is stamped from the registry record
    // the plan was just validated against.
    methodologyRelease = selectedReleasePin;
    aidlcRepoRef = selectedRelease.sourceSha;
  } else if (AIDLC_RELEASE_PINNING() === 'on' && aidlcRepoRef && ARTIFACTS_BUCKET()) {
    // The registry decides eligibility, so it is asked first. The manifest is
    // read only once a row exists: the role has no s3:ListBucket, so a GET
    // for a ref that was never imported answers 403 AccessDenied, which is
    // indistinguishable from a real permissions failure.
    let eligibleRelease = null;
    let ineligibleCode = null;
    try {
      const deploymentProfile = profileFor(aidlcRepoRef);
      if (deploymentProfile?.upstreamRef === aidlcRepoRef) {
        // A published closure is evidence, not authorization. Only pin it
        // when the registry has explicitly made this exact closure visible
        // and selectable and its recorded authored behavior is still
        // honoured by this runtime.
        eligibleRelease = await resolveSelectableRelease({
          ddb,
          tableName: BLOCKS_TABLE(),
          releaseId: deploymentProfile.releaseId,
        });
        await assertReleaseCapabilitiesHonoured({
          release: eligibleRelease,
          s3,
          bucket: ARTIFACTS_BUCKET(),
        });
      }
    } catch (error) {
      // Only a genuine "not registered / not eligible" answer may fall back
      // to an unpinned intent. A throttled registry read or an unverifiable
      // capability record means the lookup could not be completed, and
      // downgrading that to "does not exist" would silently unpin intents.
      if (!isAutoPinIneligible(error)) {
        logger.error('AI-DLC release lookup failed', error, { aidlcRepoRef });
        return response(503, {
          error: 'The published AI-DLC release could not be resolved',
          code: 'release_resolution_failed',
        });
      }
      ineligibleCode = error.code;
      eligibleRelease = null;
    }
    if (eligibleRelease) {
      try {
        // The manifest is addressed by this runtime's importer revision. After
        // a revision bump the eligible row still describes the previous
        // revision until the release is re-imported, and the new-revision
        // manifest does not exist yet (a 403 without s3:ListBucket). That is
        // the same half-finished re-import as a closure mismatch below, so it
        // is detected from the row alone, before S3 is touched.
        if (Number(eligibleRelease.importerRevision) !== AIDLC_RELEASE_IMPORTER_REVISION) {
          throw new ReleaseRegistryError(
            'release_registry_skew',
            'The eligible registry row was imported under a different importer revision',
            {
              details: {
                releaseId: eligibleRelease.releaseId,
                fields: ['importerRevision'],
                registeredImporterRevision: eligibleRelease.importerRevision,
                currentImporterRevision: AIDLC_RELEASE_IMPORTER_REVISION,
              },
            },
          );
        }
        const manifest = await readReleaseManifest({
          s3,
          bucket: ARTIFACTS_BUCKET(),
          sha: aidlcRepoRef,
          importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
        });
        if (!manifest) {
          throw new ReleaseRegistryError(
            'release_not_published',
            `The registered release ${eligibleRelease.releaseId} has no published manifest`,
          );
        }
        // AUTO-PIN. Everything above was validated against the SYSTEM
        // DynamoDB library, which is NOT what a pinned intent will run.
        // Re-resolve the scope vocabulary and the plan against the closure
        // before committing to the pin: if the release cannot reproduce
        // them, the intent is created UNPINNED (today's behaviour) rather
        // than stamped with a pin that would fail on its first run. A 201
        // followed by a permanent 409 at execution time is the one outcome
        // this path must never produce.
        const candidatePin = methodologyReleasePinFromManifest(manifest);
        const registeredPin = releasePinFromRecord(eligibleRelease);
        const skewedFields = Object.keys(candidatePin).filter(
          (key) => candidatePin[key] !== registeredPin[key],
        );
        if (skewedFields.length > 0) {
          throw new ReleaseRegistryError(
            'release_registry_skew',
            'The deployment-ref closure does not match its eligible registry row',
            { details: { releaseId: eligibleRelease.releaseId, fields: skewedFields } },
          );
        }
        // Scope discovery maps a permanent resolution failure to an empty
        // vocabulary, so read the closure first: without this an unreadable
        // closure is indistinguishable from an incompatible scope.
        await loadReleaseClosure({
          s3,
          bucket: ARTIFACTS_BUCKET(),
          methodologyRelease: candidatePin,
          ddb,
          tableName: BLOCKS_TABLE(),
        });
        const candidateMethodologyPins = await snapshotUserMethodologyPins(
          planCheck.methodologyPins,
        );
        const candidateOptions = {
          methodologyRelease: candidatePin,
          s3,
          bucket: ARTIFACTS_BUCKET(),
          ...(candidateMethodologyPins ? { methodologyPins: candidateMethodologyPins } : {}),
        };
        const releaseScopes = composedGrid
          ? null
          : await loadWorkflowScopes({
              ddb,
              tableName: BLOCKS_TABLE(),
              workflowId,
              workflowVersion,
              ...candidateOptions,
            });
        const releasePlan =
          releaseScopes && !releaseScopes.includes(scope)
            ? { valid: false, errors: [{ code: 'scope_not_in_release', scope }] }
            : await loadExecutionPlan({
                ddb,
                tableName: BLOCKS_TABLE(),
                workflowId,
                workflowVersion,
                scope,
                ...(skipStageIds ? { skipStageIds } : {}),
                ...(composedGrid ? { composedGrid } : {}),
                ...candidateOptions,
              });
        if (releasePlan.valid) {
          methodologyRelease = candidatePin;
          methodologyPins = releasePlan.methodologyPins;
          resolvedCapabilities = releasePlan.plan?.capabilities ?? null;
          workflowVersion = releasePlan.workflowVersion ?? workflowVersion;
          if (skippedStableReleaseId) {
            logger.info(
              'Stable AI-DLC release was skipped; intent auto-pinned to the deployment-ref release',
              { releaseId: candidatePin.releaseId, skippedReleaseId: skippedStableReleaseId },
            );
          }
        } else if (
          (releasePlan.errors ?? []).some((error) =>
            String(error.code ?? '').startsWith('release_'),
          )
        ) {
          return response(503, {
            error: 'The published AI-DLC release could not be verified',
            code: 'release_resolution_failed',
          });
        } else {
          logger.warn(
            'The published AI-DLC release cannot reproduce this plan; intent stays unpinned',
            {
              aidlcRepoRef,
              releaseId: manifest.releaseId,
              scope,
              errors: releasePlan.errors ?? [],
            },
          );
        }
      } catch (error) {
        // A row and a manifest that describe different closures of the same
        // release, or a row at another importer revision, mean a re-import
        // under a new importer revision is only half done. Both closures are readable, so this is not an integrity
        // failure: the intent stays unpinned until the registry catches up.
        if (isReleaseRegistryError(error) && error.code === 'release_registry_skew') {
          logger.warn(
            'Deployment-ref AI-DLC release does not match its registry row; intent stays unpinned',
            { aidlcRepoRef, code: error.code, ...error.details },
          );
        } else {
          // Otherwise the registry says this closure is eligible, so any
          // failure to read or verify it (a denied or corrupt manifest, a
          // missing catalog) is an integrity problem, never a reason to
          // quietly unpin the intent.
          logger.error('AI-DLC release lookup failed', error, { aidlcRepoRef });
          return response(503, {
            error: 'The published AI-DLC release could not be resolved',
            code: 'release_resolution_failed',
          });
        }
      }
    } else {
      logger.warn('No eligible AI-DLC release for the resolved ref; intent stays unpinned', {
        aidlcRepoRef,
        importerRevision: AIDLC_RELEASE_IMPORTER_REVISION,
        code: ineligibleCode,
      });
    }
  }
  // Optional per-repo base-branch override (see validateBaseBranches) —
  // validated against THIS intent's repo set before anything is written.
  const { value: baseBranches, error: baseBranchesError } = validateBaseBranches(
    data.baseBranches,
    cfg.repos,
  );
  if (baseBranchesError) {
    return response(400, { error: baseBranchesError });
  }
  const branchError = newIntentBranchError(data);
  if (branchError) return response(400, branchError);
  const { value: sparseCheckout, error: sparseCheckoutError } = validateSparseCheckout(
    data.sparseCheckout,
    cfg.repos,
  );
  if (sparseCheckoutError) return response(400, { error: sparseCheckoutError });
  // Optional provenance — when the intent is kicked off from a tracker
  // issue, record which one. The imported text rides in `prompt`; this is
  // only the back-link. Validated against the project's actual bindings.
  const source = normalizeSource(data.source, cfg.trackers);
  const resolvedEnvironment = draftSnapshot
    ? { environment: draftSnapshot.environment }
    : await resolveNewIntentEnvironment(cfg);
  if (resolvedEnvironment.error) return response(409, resolvedEnvironment.error);
  const { environment } = resolvedEnvironment;
  const resolvedPrStrategy = draftSnapshot
    ? { prStrategy: draftSnapshot.prStrategy }
    : await resolveNewIntentPrStrategy(cfg);
  if (resolvedPrStrategy.error) return response(409, resolvedPrStrategy.error);
  const { prStrategy } = resolvedPrStrategy;
  const sameRelease =
    draftSnapshot &&
    draftSnapshot.aidlcRepoRef === aidlcRepoRef &&
    draftSnapshot.methodologyRelease?.releaseId === methodologyRelease?.releaseId &&
    draftSnapshot.methodologyRelease?.closureDigest === methodologyRelease?.closureDigest &&
    Boolean(draftSnapshot.methodologyReleaseTest) === methodologyReleaseTest;
  const retainedAutonomyGrant =
    sameRelease &&
    draftSnapshot.constructionGateAutonomy === requestedAutonomyMode &&
    draftSnapshot.constructionGateAutonomyGrant;
  // A grant applies to the selected methodology. Changing that methodology
  // needs a fresh owner decision, even when the prior draft was autonomous.
  if (requestedAutonomyMode && role !== 'owner' && !retainedAutonomyGrant) throw stageForbidden();
  // Refuse the grant the resolved methodology cannot honour, before the
  // execution exists. An unpinned intent, or a release whose closure ships no
  // construction protocol, has no authored autonomy to reproduce — accepting
  // the field there would persist a grant the gate walk ignores, which reads
  // to the operator as autonomy that silently never happened.
  if (
    requestedAutonomyMode &&
    !constructionAutonomyApplies({ capabilities: resolvedCapabilities ?? {} })
  ) {
    return response(400, {
      error:
        'constructionGateAutonomy needs an AI-DLC release whose methodology authors the construction autonomy protocol',
      code: 'construction_autonomy_unavailable',
    });
  }
  // Resolved last: it may ask the repositories, which a refused request must not.
  const branch = await resolveNewIntentBranch({
    data,
    projectId,
    intentId: newIntentId,
    repos: cfg.repos,
    repoProviders: cfg.repoProviders,
    gitProvider: cfg.gitProvider,
  });
  const meta = await save({
    executionId: newIntentId,
    projectId,
    intentId: newIntentId,
    status: 'DRAFT',
    workflowId,
    workflowVersion,
    aidlcRepoRef,
    methodologyPins,
    methodologyRelease,
    ...(methodologyReleaseTest ? { methodologyReleaseTest: true } : {}),
    scope,
    startedBy: sub,
    title: data.title || null,
    prompt: data.prompt || null,
    branch,
    baseBranch: normalizeBaseBranch(data.baseBranch) || cfg.baseBranch,
    baseBranches,
    sparseCheckout,
    repos: cfg.repos,
    repoProviders: cfg.repoProviders,
    gitProvider: cfg.gitProvider,
    cliModels: cfg.cliModels,
    tierModels: cfg.tierModels,
    mcpServersByTier: cfg.mcpServersByTier,
    customRules: cfg.customRules,
    conversationLanguage: cfg.conversationLanguage,
    environment,
    deriveEnrichment: await fetchDeriveEnrichment(),
    parkReleaseSeconds: cfg.parkReleaseSeconds,
    maxParallelUnits: cfg.maxParallelUnits,
    prStrategy,
    laneSyncPolicy: effectiveLaneSyncPolicy(
      await fetchPlatformLaneSyncPolicy(),
      cfg.laneSyncPolicy,
    ),
    constructionGateAutonomy: requestedAutonomyMode,
    constructionGateAutonomyGrant: requestedAutonomyMode
      ? retainedAutonomyGrant
        ? retainedAutonomyGrant
        : {
            source: draftSnapshot ? 'configure' : 'create',
            grantedAt: new Date().toISOString(),
            grantedBy: sub,
            grantedByName: getResponder(event).displayName || null,
          }
      : null,
    stageSkipping,
    skipStageIds,
    composedGrid,
    policyScope,
    aidlcSettings,
    source,
    planWarnings,
  });
  if (draftSnapshot && !sameRelease) {
    const previous = draftSnapshot.methodologyRelease?.releaseId ?? draftSnapshot.aidlcRepoRef;
    const next = methodologyRelease?.releaseId ?? aidlcRepoRef;
    await store
      .appendEvent({
        executionId: newIntentId,
        type: 'v2.intent.settings.changed',
        actor: getResponder(event).displayName || sub,
        summary: `AI-DLC version changed from ${previous} to ${next}`,
      })
      .catch((err) => logger.error('AI-DLC version event append failed', err));
  }
  if (aidlcSettings || draftSnapshot?.aidlcSettings) {
    const creator = getResponder(event);
    for (const summary of describeAidlcSettingsChange({
      previous: draftSnapshot?.aidlcSettings ?? null,
      next: aidlcSettings,
      authored: planCheck.plan?.aidlcSettingsAuthored ?? {},
      scope,
    })) {
      await store
        .appendEvent({
          executionId: newIntentId,
          type: 'v2.intent.settings.changed',
          actor: creator.displayName || creator.sub,
          summary,
        })
        // Non-fatal, but NOT silent: the event is the audit record of who
        // changed a setting, so losing it must leave a trace.
        .catch((err) => logger.error('AI-DLC settings event append failed', err));
    }
  }
  return response(201, mapIntent(meta));
};

export const handler = async (event, context) => {
  const cleanupDeadline = Date.now() + 10_000;
  if (context) logger.addContext(context);
  logger.resetKeys();
  logSafeEventIfEnabled(logger, event);
  const response = buildResponse(event);
  if (event?.action === 'cleanup-yjs-deletions')
    return reconcileYjsDeletion({
      ddb,
      table: process.env.YJS_DOCUMENTS_TABLE,
      bucket: ARTIFACTS_BUCKET(),
    });
  if (event?.source === 'aws.s3') {
    await ingestAttachmentUpload(event);
    return { ok: true };
  }
  if (isGatePendingNotice(event)) return gateNotifications.handle(event);
  if (event?.action === 'repair-durable-executions') {
    return runDurableExecutionWatchdog({
      ...event,
      budgetMs: sweepBudgetMs(context, 0.8, MANUAL_REPAIR_BUDGET_CAP_MS),
      trigger: 'manual',
    });
  }
  if (
    event?.action === 'reconcile-provider-state' ||
    (event?.source === 'aws.events' && event?.['detail-type'] === 'Scheduled Event')
  ) {
    return runScheduledMaintenance(event, context);
  }
  if (event.httpMethod === 'OPTIONS') return response(200, {});

  const { httpMethod, pathParameters, path, body } = event;
  const projectId = pathParameters?.projectId;
  const intentId = pathParameters?.intentId;
  const humanTaskId = pathParameters?.humanTaskId;
  const unitSlug = pathParameters?.unitSlug;
  const rawSectionIndex = pathParameters?.sectionIndex;
  // Post-hoc artifact editing routes. Logical keys and version ids always
  // need percent-encoding in a URL.
  const artifactId = decodePathParameter(pathParameters?.artifactId);
  const versionId = decodePathParameter(pathParameters?.versionId);
  const editId = pathParameters?.editId;
  const sub = event.requestContext?.authorizer?.claims?.sub;

  // Correlation context for all subsequent logs in this request.
  logger.appendKeys({
    ...(projectId && { projectId }),
    ...(intentId && { intentId }),
    ...(sub && { userId: sub }),
  });

  let conn;
  try {
    conn = await getConnection();
    let g = traversal().withRemote(conn);
    if (process.env.GREMLIN_PARTITION) {
      g = g.withStrategies(
        new PartitionStrategy({
          partitionKey: '_partition',
          writePartition: process.env.GREMLIN_PARTITION,
          readPartitions: [process.env.GREMLIN_PARTITION],
        }),
      );
    }

    if (event.action === 'realtime-permissions' && !event.requestContext && !event.httpMethod)
      return await stageDocumentPermissions(g, event);
    const auth = await authorize(g, projectId, sub, response);
    if (auth.res) return auth.res;
    // Token issuance is a read capability; every other non-GET route mutates
    // intent state or invokes an agent (including workspace export).
    if (
      httpMethod !== 'GET' &&
      !(httpMethod === 'POST' && path?.endsWith('/realtime-token')) &&
      !spacePermissions(auth.role).write
    ) {
      return response(403, VIEWER_DENIED);
    }
    const refused =
      (await refusedForNative({ event, projectId, intentId, response })) ??
      (await heldByLease({ event, projectId, intentId, response }));
    if (refused) return refused;

    // Await each route so failures reach catch and finally closes the graph
    // connection only after the route has finished using it.
    if (intentId && unitSlug && rawSectionIndex !== undefined && path?.endsWith('/feedback')) {
      return await handleUnitReviewFeedback({
        event,
        body,
        httpMethod,
        projectId,
        intentId,
        unitSlug,
        rawSectionIndex,
        response,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/export')) {
      return await handleExportIntent({ event, body, projectId, intentId, g, response });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/realtime-token')) {
      return await handleRealtimeToken({ projectId, intentId, sub, response });
    }

    if (intentId && artifactId && httpMethod === 'GET' && path?.endsWith('/versions')) {
      return await handleArtifactVersions({ projectId, intentId, artifactId, g, response });
    }

    if (
      intentId &&
      artifactId &&
      versionId &&
      httpMethod === 'GET' &&
      path?.includes('/versions/')
    ) {
      return await handleArtifactVersion({
        projectId,
        intentId,
        artifactId,
        versionId,
        g,
        response,
      });
    }

    if (intentId && artifactId && httpMethod === 'GET' && path?.endsWith('/impact')) {
      return await handleArtifactImpact({ projectId, intentId, artifactId, g, response });
    }

    if (intentId && artifactId && httpMethod === 'PUT' && path?.endsWith('/content')) {
      return await handleArtifactContentUpdate({
        event,
        body,
        projectId,
        intentId,
        artifactId,
        g,
        response,
      });
    }

    if (intentId && artifactId && httpMethod === 'POST' && path?.endsWith('/verify')) {
      return await handleArtifactVerify({
        event,
        body,
        projectId,
        intentId,
        artifactId,
        g,
        response,
      });
    }

    if (intentId && artifactId && httpMethod === 'POST' && path?.endsWith('/quorum-edit')) {
      return await handleArtifactQuorumEdit({
        event,
        body,
        projectId,
        intentId,
        artifactId,
        g,
        response,
      });
    }

    if (intentId && editId && httpMethod === 'POST' && path?.endsWith('/decision')) {
      return await handleQuorumEditDecision({
        event,
        body,
        projectId,
        intentId,
        editId,
        g,
        response,
      });
    }

    if (intentId && humanTaskId && httpMethod === 'POST' && path?.endsWith('/answer')) {
      return await handleGateAnswer({
        event,
        body,
        projectId,
        intentId,
        humanTaskId,
        g,
        role: auth.role,
        response,
      });
    }

    if (intentId && humanTaskId && httpMethod === 'PUT' && path?.endsWith('/draft')) {
      return await handleGateDraft({
        event,
        body,
        projectId,
        intentId,
        humanTaskId,
        role: auth.role,
        response,
      });
    }
    if (intentId && !humanTaskId && httpMethod === 'POST' && path?.endsWith('/resume')) {
      return await handleResumeIntent({ event, projectId, intentId, response });
    }

    if (intentId && humanTaskId && httpMethod === 'POST' && path?.endsWith('/revise')) {
      return await handleGateRevise({
        event,
        body,
        projectId,
        intentId,
        humanTaskId,
        role: auth.role,
        g,
        response,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/start')) {
      return await handleStartIntent({
        event,
        body,
        projectId,
        intentId,
        sub,
        g,
        response,
        role: auth.role,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/cancel')) {
      return await handleCancelIntent({ event, projectId, intentId, response, role: auth.role });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/compose-report-upload')) {
      return await handleComposeReportUpload({ projectId, intentId, response });
    }

    if (intentId && ['GET', 'POST'].includes(httpMethod) && path?.endsWith('/attachments/import')) {
      return await handleTrackerAttachmentImport({
        body,
        httpMethod,
        projectId,
        intentId,
        sub,
        response,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/attachments/upload')) {
      return await handleAttachmentUpload({
        event,
        body,
        projectId,
        intentId,
        sub,
        role: auth.role,
        response,
      });
    }

    if (intentId && httpMethod === 'GET' && path?.endsWith('/attachments')) {
      return await handleListAttachments({ event, projectId, intentId, sub, response });
    }

    if (intentId && httpMethod === 'DELETE' && path?.match(/\/attachments\/[^/]+$/)) {
      return await handleDeleteAttachment({
        event,
        path,
        projectId,
        intentId,
        sub,
        role: auth.role,
        response,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/compose')) {
      return await handleComposeIntent({ event, body, projectId, intentId, sub, response });
    }

    if (intentId && httpMethod === 'GET' && path?.endsWith('/composes')) {
      return await handleListComposes({ projectId, intentId, response });
    }

    if (intentId && httpMethod === 'PATCH') {
      return await handleUpdateIntent({
        event,
        body,
        projectId,
        intentId,
        response,
        sub,
        g,
        role: auth.role,
      });
    }

    if (intentId && httpMethod === 'DELETE' && path?.endsWith(`/intents/${intentId}`)) {
      return await handleDeleteIntent({
        event,
        projectId,
        intentId,
        auth,
        g,
        response,
        cleanupDeadline,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/derive')) {
      return await handleDeriveIntent({ event, projectId, intentId, response });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/delivery')) {
      return await handleRetryDelivery({ g, body, projectId, intentId, sub, response });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/repair')) {
      return await handleRepairIntent({ event, projectId, intentId, g, response, role: auth.role });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/rewind')) {
      return await handleRewindIntent({
        event,
        body,
        projectId,
        intentId,
        g,
        response,
        role: auth.role,
      });
    }

    if (intentId && httpMethod === 'POST' && path?.endsWith('/recompose')) {
      return await handleRecomposeIntent({
        event,
        body,
        projectId,
        intentId,
        g,
        response,
        role: auth.role,
      });
    }

    if (intentId && httpMethod === 'GET') {
      if (event.queryStringParameters?.editState) {
        return await handleIntentEditState({ event, projectId, intentId, g, response });
      }
      if (path?.endsWith('/graph')) {
        return await handleIntentGraph({ projectId, intentId, g, response });
      }
      if (path?.endsWith('/audit')) {
        return await handleIntentAudit({ projectId, intentId, response });
      }
      if (path?.endsWith('/outputs')) {
        return await handleIntentOutputs({ event, projectId, intentId, response });
      }
      if (path?.endsWith('/artifacts')) {
        return await handleIntentArtifactContents({ event, projectId, intentId, g, response });
      }
      return await handleGetIntent({ event, projectId, intentId, g, response });
    }

    if (httpMethod === 'GET' && !intentId && path?.endsWith('/intents/metrics')) {
      return await handleProjectMetrics({ projectId, response });
    }

    if (httpMethod === 'GET') {
      return await handleListIntents({ event, projectId, response });
    }

    if (httpMethod === 'POST') {
      return await handleCreateIntent({
        event,
        body,
        projectId,
        sub,
        g,
        response,
        role: auth.role,
      });
    }

    return response(405, { error: 'Method not allowed' });
  } catch (error) {
    if (error?.code === 'STAGE_PERMISSION_DENIED')
      return response(403, { error: error.message, code: error.code });
    if (error?.code === 'ambiguous_artifact')
      return response(409, { error: error.message, code: error.code });
    if (error?.code === 'YJS_CLEANUP_PENDING')
      return response(409, {
        error: 'Collaboration cleanup is in progress. Retry deletion shortly.',
        code: 'deletion_pending',
      });
    // Bind the caught exception and log it with request context. Prior form
    // was `catch {}` + a static `console.error('intents handler error')`, so
    // every 500 in CloudWatch was an identical opaque string with no stack
    // and no way to distinguish the offending path. The 500 response
    // contract is preserved — the body still exposes only a generic message.
    // The Error is passed as the second arg so Powertools serializes its
    // name/message/stack into a structured `error` field (the `message` key is
    // reserved by the logger and would be dropped if set on the context bag).
    logger.error('intents handler error', error, {
      code: error?.code,
      resource: event?.resource,
      httpMethod: event?.httpMethod,
      projectId: event?.pathParameters?.projectId,
      intentId: event?.pathParameters?.intentId,
    });
    return response(500, { error: 'Internal server error' });
  } finally {
    if (conn) {
      try {
        await conn.close();
      } catch {
        /* best-effort */
      }
    }
  }
};

// Start the orchestrator durable execution. Async (Event) — the orchestrator
// runs the long stage loop; the HTTP caller returns immediately (202).
const invokeOrchestrator = async (payload, { durableExecutionName = null } = {}) => {
  const fn = ORCHESTRATOR_FN();
  if (!fn) {
    logger.error('V2_ORCHESTRATOR_FUNCTION not configured — cannot start');
    return;
  }
  const res = await lambdaClient.send(
    new InvokeCommand({
      FunctionName: fn,
      InvocationType: 'Event',
      ...(durableExecutionName ? { DurableExecutionName: durableExecutionName } : {}),
      Payload: Buffer.from(JSON.stringify(payload)),
    }),
  );
  return {
    durableExecutionArn: res?.DurableExecutionArn ?? null,
  };
};

// Resume the suspended durable execution by completing the callback it parked on.
// Resumes the SAME execution (unlike Invoke, which starts a new one).
const resumeDurableCallback = async (callbackId, answer) => {
  await lambdaClient.send(
    new SendDurableExecutionCallbackSuccessCommand({
      CallbackId: callbackId,
      Result: Buffer.from(JSON.stringify({ answer: answer ?? null })),
    }),
  );
};

const isMissingDurableCallbackError = (error) =>
  isCallbackTimeoutError(error) ||
  [
    'ResourceNotFoundException',
    'CallbackNotFoundException',
    'InvalidParameterValueException',
  ].includes(error?.name);

// A provider scheduler and a feedback request can observe the same transition.
// Claim the persisted wait before sending so only one caller completes the
// one-shot durable callback. A transient send failure releases the claim; a
// callback that is already gone clears the sparse wait instead of retrying it
// forever.
const wakeUnitPrWait = async (wait, { reason, detail = null } = {}) => {
  if (!wait?.prWaitCallbackId || !wait?.prWaitRunId) return { woken: false };
  const claimId = `wake-${randomUUID()}`;
  const claimExpiresAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  const identity = {
    executionId: wait.executionId,
    sectionIndex: Number(wait.sectionIndex),
    slug: wait.slug,
    callbackId: wait.prWaitCallbackId,
    runId: wait.prWaitRunId,
  };
  const claimed = await store.claimUnitPrWait({
    ...identity,
    claimId,
    claimExpiresAt,
  });
  if (!claimed) return { woken: false, duplicate: true };

  try {
    await resumeDurableCallback(wait.prWaitCallbackId, {
      type: 'unit-pr-transition',
      reason,
      detail,
    });
  } catch (error) {
    if (!isMissingDurableCallbackError(error)) {
      await store.releaseUnitPrWaitClaim({ ...identity, claimId }).catch(() => {});
      throw error;
    }
  }
  await store
    .completeUnitPrWait({
      ...identity,
      claimId,
      reason,
    })
    .catch((error) => logger.error('PR-wait completion cleanup failed', error));
  return { woken: true };
};

// A UNIQUE durable execution name per launch: durable executions are
// idempotent by name, so every start/rewind/recompose relaunch needs a fresh
// one. The service caps DurableExecutionName at 64 chars — `intent-` (7) +
// intent UUID (36) + `-` + suffix must fit, so the launch suffix is a 16-char
// random hex (60 total), never a full UUID (80 total — field incident: every
// Start failed the API's length validation).
const durableExecutionNameForIntent = (intentId) =>
  `intent-${String(intentId).replace(/[^A-Za-z0-9_-]/g, '-')}-${randomBytes(8).toString('hex')}`;

const isCallbackTimeoutError = (err) =>
  err?.name === 'CallbackTimeoutException' ||
  err?.Code === 'CallbackTimeoutException' ||
  err?.code === 'CallbackTimeoutException';

const parseFunctionAndQualifier = (functionName) => {
  if (!functionName) return { FunctionName: functionName };
  const idx = functionName.lastIndexOf(':');
  if (idx <= 0) return { FunctionName: functionName };
  const qualifier = functionName.slice(idx + 1);
  if (!qualifier || qualifier.includes('/')) return { FunctionName: functionName };
  return { FunctionName: functionName.slice(0, idx), Qualifier: qualifier };
};

const lookupDurableExecutionStatus = async (meta) => {
  if (meta?.durableExecutionArn) {
    const res = await lambdaClient.send(
      new GetDurableExecutionCommand({
        DurableExecutionArn: meta.durableExecutionArn,
        IncludeExecutionData: false,
      }),
    );
    return res.Status ?? null;
  }
  if (meta?.durableExecutionName && ORCHESTRATOR_FN()) {
    const res = await lambdaClient.send(
      new ListDurableExecutionsByFunctionCommand({
        ...parseFunctionAndQualifier(ORCHESTRATOR_FN()),
        DurableExecutionName: meta.durableExecutionName,
        MaxItems: 1,
      }),
    );
    return res.DurableExecutions?.[0]?.Status ?? null;
  }
  return null;
};

const DURABLE_TERMINAL_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'STOPPED']);
// The 409 body when repair must wait for a lane that is resuming after its
// answer, or null. Fails closed: a durable status that can't be read counts as
// live, and the grace window in isLaneResumeInFlight bounds how long that holds.
const laneResumeBlocksRepair = async (meta, records) => {
  const pendingStages = new Set(
    (records.humanTasks ?? [])
      .filter((gate) => gate.status === 'pending' && gate.stageInstanceId)
      .map((gate) => gate.stageInstanceId),
  );
  const resuming = (records.stages ?? []).filter(
    (stage) =>
      !pendingStages.has(stage.stageInstanceId) &&
      isLaneResumeInFlight({
        stage,
        gates: records.humanTasks ?? [],
        executionStatus: meta.status,
        resumeRequired: meta.resumeRequired ?? null,
      }),
  );
  if (resuming.length === 0) return null;
  const durableStatus = await lookupDurableExecutionStatus(meta).catch((error) =>
    error?.name === 'ResourceNotFoundException' ? 'NOT_FOUND' : 'UNKNOWN',
  );
  if (!durableStatus || durableStatus === 'NOT_FOUND') return null;
  if (DURABLE_TERMINAL_STATUSES.has(durableStatus)) return null;
  return {
    error: 'A lane is resuming after an answer. Wait for it to restart before repairing the run.',
    code: 'lane_resuming',
    lanes: resuming.map((stage) => ({
      stageInstanceId: stage.stageInstanceId,
      unitSlug: stage.unitSlug,
      sectionIndex: stage.sectionIndex ?? null,
    })),
  };
};

const repairExpiredDurableExecution = async ({
  executionId,
  projectId,
  meta,
  actor = 'system',
  eventType = 'v2.execution.repaired',
  summary = 'Durable execution expired while the intent was waiting',
  failureReason = 'durable_callback_expired',
}) => {
  // The durable run is already gone. Retire its grants first, conditional on
  // that run still owning the execution (a relaunch's grants are never
  // retired); a failed write throws before the status changes, so the intent
  // stays active and the watchdog tries again on its next lap.
  await retireExecutionGrants(executionId, failureReason, {
    ifOrchestratorRunId: meta?.orchestratorRunId ?? null,
  });
  const updated = await store.updateExecution({
    executionId,
    projectId,
    status: 'FAILED',
    ...(meta?.status ? { fromStatus: meta.status } : {}),
    startedAt: meta?.startedAt,
    completedAt: new Date().toISOString(),
    failureReason,
    pendingHumanTaskId: null,
    resumeRequired: null,
    ...(meta?.orchestratorRunId ? { ifOrchestratorRunId: meta.orchestratorRunId } : {}),
  });
  await store
    .appendEvent({
      executionId,
      type: eventType,
      actor,
      summary,
    })
    .catch((err) => logger.error('Durable expiry event append failed', err));
  await cleanUpUnusedIntentBranches({ ...meta, ...updated, executionId });
  return updated;
};

const WATCHDOG_BUDGET_CAP_MS = 20_000;
const PR_WAIT_RECONCILER_BUDGET_CAP_MS = 30_000;
const MANUAL_REPAIR_BUDGET_CAP_MS = 50_000;

// A page is read whole into memory (an active-index row carries the full
// execution header), so an operator override is capped.
const MAX_SWEEP_PAGE_SIZE = 500;

const pageSizeFromEnv = (value) => {
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? Math.min(size, MAX_SWEEP_PAGE_SIZE) : 100;
};

// Time a sweep may spend on its rows: `share` of what is left of the
// invocation, and never more than `capMs`. The caps keep every sweep inside the
// one-minute schedule interval, so the next tick does not claim the next page
// while this one is still working through its own.
const sweepBudgetMs = (context, share, capMs) => {
  const remaining = context?.getRemainingTimeInMillis?.();
  return Math.min(capMs, Math.floor((Number.isFinite(remaining) ? remaining : 60_000) * share));
};

const SWEEP_BUDGET_EXHAUSTED = 'SWEEP_BUDGET_EXHAUSTED';

// A sweep's remote read, bounded by the sweep deadline, so one slow provider
// call cannot hold the tick past its budget. The call is left to settle on its
// own; its late result is ignored.
const beforeDeadline = (promise, deadline) => {
  let timer;
  const exhausted = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(new Error('Sweep time budget ran out during a provider call'), {
            code: SWEEP_BUDGET_EXHAUSTED,
          }),
        ),
      Math.max(0, deadline - Date.now()),
    );
  });
  promise.catch(() => {});
  return Promise.race([promise, exhausted]).finally(() => clearTimeout(timer));
};

// A row whose provider call ran past the deadline goes back to the next tick
// with the rest of the page, unless it was the first row of this tick: a call
// that never answers would then hold the lap on that row forever, so it is
// reported as an error and the lap moves past it.
const deferRowAtDeadline = (error, previous) =>
  error?.code === SWEEP_BUDGET_EXHAUSTED && previous !== null;

// A warning, so a provider that hangs stands apart from a budget too small for
// one call (which would skip the first row of every tick).
const warnRowSkippedAtDeadline = (sweep, executionId) =>
  logger.warn('Sweep moved past a row whose provider call outlasted the budget', {
    sweep,
    executionId,
  });

// A scheduled sweep checks the next page of its sparse GSI3 partition, not the
// first page every time: the durable cursor survives between ticks and wraps
// at the end, so every row is reached within ceil(rows / page) ticks however
// many there are. The page is claimed (the cursor moved past it, conditional
// on the version just read) before any row is touched, so an overlapping tick
// takes the next page or nothing. Null when another tick claimed first.
// A claimed page is checked at most once per lap: if the invocation dies after
// the claim, its rows wait for the next lap.
const claimSweepPage = async ({ sweep, list, limit, nowIso }) => {
  const cursor = await store.getMaintenanceCursor(sweep);
  if (cursor.invalid) {
    logger.error('Maintenance cursor was invalid; starting a new lap', { sweep });
  }
  let after = cursor.after;
  let rows = await list({ limit, after });
  // An empty page after a full last page: the previous lap ended there.
  let previousLapStartedAt = null;
  if (rows.length === 0 && after) {
    previousLapStartedAt = cursor.lapStartedAt;
    after = null;
    rows = await list({ limit, after });
  }
  const lapStartedAt = after ? (cursor.lapStartedAt ?? nowIso) : nowIso;
  const next = rows.length < limit ? null : (rows.at(-1)?.GSI3SK ?? null);
  const claimed = await store.moveMaintenanceCursor({
    sweep,
    after: next,
    version: cursor.version,
    lapStartedAt,
    replaceInvalid: cursor.invalid === true,
  });
  if (!claimed) return null;
  return {
    rows,
    after,
    lapStartedAt,
    lapCompleted: next === null,
    previousLapStartedAt,
    version: cursor.version + 1,
  };
};

// Rows of a claimed page left unchecked when the budget ran out go back to the
// next tick: the cursor returns to the last checked row, unless another tick
// already moved it (then they wait for the next lap).
const releaseSweepRemainder = async ({ sweep, claim, lastChecked }) =>
  store
    .moveMaintenanceCursor({
      sweep,
      after: lastChecked?.GSI3SK ?? claim.after,
      version: claim.version,
      lapStartedAt: claim.lapStartedAt,
    })
    .catch((error) => logger.error(`Maintenance cursor release failed (${sweep})`, error));

// The lap that ended in this tick: this page reached the end of the partition,
// or the tick wrapped after a full last page.
const endedLapStartedAt = (claim, deferred) => {
  if (claim?.lapCompleted && !deferred) return claim.lapStartedAt;
  return claim?.previousLapStartedAt ?? null;
};

// Logs one line per sweep and returns the progress fields the caller adds to
// its result. `lapAgeMs` grows every tick of an unfinished lap, so a stuck lap
// shows up before it ends; `trigger` tells a manual repair from the schedule.
const reportSweep = ({ sweep, trigger, out, claim, deferred, startedMs, nowIso }) => {
  const endedLap = endedLapStartedAt(claim, deferred);
  const progress = {
    deferred,
    contended: claim === null,
    lapCompleted: Boolean(endedLap),
  };
  logger.info('Scheduled maintenance sweep', {
    sweep,
    trigger,
    ...out,
    errors: out.errors.length,
    ...progress,
    elapsedMs: Date.now() - startedMs,
    ...(claim ? { lapAgeMs: Date.parse(nowIso) - Date.parse(claim.lapStartedAt) } : {}),
    ...(endedLap ? { lapMs: Date.parse(nowIso) - Date.parse(endedLap) } : {}),
  });
  return progress;
};

const runDurableExecutionWatchdog = async ({
  candidates: injectedCandidates = null,
  budgetMs = 60_000,
  trigger = 'manual',
} = {}) => {
  const startedMs = Date.now();
  const deadline = startedMs + budgetMs;
  const nowIso = new Date(startedMs).toISOString();
  const sweep = 'durable-watchdog';
  const claim = injectedCandidates
    ? null
    : await claimSweepPage({
        sweep,
        list: store.listActiveExecutions,
        limit: pageSizeFromEnv(process.env.DURABLE_WATCHDOG_LIMIT),
        nowIso,
      });
  const candidates = injectedCandidates ?? claim?.rows ?? [];
  const out = { checked: 0, repaired: 0, skipped: 0, errors: [] };
  let lastChecked = null;
  for (const meta of candidates) {
    if (Date.now() >= deadline) break;
    out.checked += 1;
    const previous = lastChecked;
    lastChecked = meta;
    try {
      const durableStatus = await beforeDeadline(
        lookupDurableExecutionStatus(meta),
        deadline,
      ).catch((err) => {
        if (err?.name === 'ResourceNotFoundException') return 'NOT_FOUND';
        throw err;
      });
      const terminal =
        DURABLE_TERMINAL_STATUSES.has(durableStatus) || durableStatus === 'NOT_FOUND';
      const expiry = Date.parse(meta.orchestratorExpiresAt ?? '');
      // Legacy rows may not carry an explicit durable expiry. Prefer the most
      // recent process write over the intent's original start time so a rewind
      // or repair cannot be declared stale in the narrow launch-before-claim
      // window.
      const legacyStart = Date.parse(
        meta.orchestratorStartedAt ?? meta.updatedAt ?? meta.startedAt ?? '',
      );
      const legacyExpiry =
        Number.isFinite(legacyStart) &&
        legacyStart + DURABLE_EXECUTION_TIMEOUT_SECONDS() * 1000 <= Date.parse(nowIso);
      const expired = Number.isFinite(expiry) ? expiry <= Date.parse(nowIso) : legacyExpiry;
      if (!terminal && (durableStatus || !expired)) {
        out.skipped += 1;
        continue;
      }
      const failureReason = terminal
        ? `durable_execution_${String(durableStatus).toLowerCase()}`
        : 'durable_callback_expired';
      await repairExpiredDurableExecution({
        executionId: meta.executionId,
        projectId: meta.projectId,
        meta,
        actor: 'durable-watchdog',
        failureReason,
        summary: `Watchdog repaired active ${meta.status} intent after durable execution ${durableStatus ?? 'exceeded local timeout'}`,
      });
      out.repaired += 1;
    } catch (err) {
      // The execution can finish locally after the sparse-index read but
      // before this repair write. The status CAS deliberately loses that race.
      if (err?.name === 'ConditionalCheckFailedException') {
        out.skipped += 1;
        continue;
      }
      if (deferRowAtDeadline(err, previous)) {
        out.checked -= 1;
        lastChecked = previous;
        break;
      }
      out.errors.push({ executionId: meta.executionId, error: err?.message ?? String(err) });
      if (err?.code === SWEEP_BUDGET_EXHAUSTED) {
        warnRowSkippedAtDeadline(sweep, meta.executionId);
        break;
      }
    }
  }
  const deferred = candidates.length - out.checked;
  if (claim && deferred > 0) await releaseSweepRemainder({ sweep, claim, lastChecked });
  if (injectedCandidates) return out;
  return {
    ...out,
    ...reportSweep({ sweep, trigger, out, claim, deferred, startedMs, nowIso }),
  };
};

const normalizePrSnapshot = (pr, status) => ({
  repository: pr.repository,
  number: pr.number,
  state: status.state,
  headSha: status.headSha ?? null,
  targetSha: status.targetSha ?? null,
});

const providerTransitionFor = (before, after) => {
  if (!before) return null;
  if (after.state === 'merged' && before.state !== 'merged') return 'merged';
  if (after.state === 'closed' && before.state !== 'closed') return 'closed';
  if (after.state !== 'open') return null;
  if (before.headSha && after.headSha && before.headSha !== after.headSha) return 'head_moved';
  if (before.targetSha && after.targetSha && before.targetSha !== after.targetSha) {
    return 'target_moved';
  }
  return null;
};

const runPrWaitReconciler = async ({
  waits: injectedWaits = null,
  budgetMs = 40_000,
  trigger = 'manual',
} = {}) => {
  const startedMs = Date.now();
  const deadline = startedMs + budgetMs;
  const nowIso = new Date(startedMs).toISOString();
  const sweep = 'pr-wait-reconciler';
  const claim = injectedWaits
    ? null
    : await claimSweepPage({
        sweep,
        list: store.listUnitPrWaits,
        limit: pageSizeFromEnv(process.env.PR_WAIT_RECONCILER_LIMIT),
        nowIso,
      });
  const waits = injectedWaits ?? claim?.rows ?? [];
  const out = {
    checked: 0,
    woken: 0,
    unchanged: 0,
    stale: 0,
    duplicates: 0,
    errors: [],
  };
  let lastChecked = null;
  for (const wait of waits) {
    if (Date.now() >= deadline) break;
    out.checked += 1;
    const previous = lastChecked;
    lastChecked = wait;
    try {
      const meta = await store.getExecution(wait.executionId);
      if (
        !meta ||
        !['CREATED', 'RUNNING', 'WAITING'].includes(meta.status) ||
        !wait.prWaitRunId ||
        meta.orchestratorRunId !== wait.prWaitRunId
      ) {
        await store
          .clearUnitPrWait({
            executionId: wait.executionId,
            sectionIndex: Number(wait.sectionIndex),
            slug: wait.slug,
            callbackId: wait.prWaitCallbackId,
            runId: wait.prWaitRunId,
          })
          .catch(() => {});
        out.stale += 1;
        continue;
      }

      const queued = await store.listFeedbackBatches(wait.executionId, {
        sectionIndex: Number(wait.sectionIndex),
        slug: wait.slug,
        state: 'QUEUED',
      });
      let reason = queued.length > 0 ? 'queued_feedback' : null;
      let detail = queued.length > 0 ? { batchId: queued[0].batchId } : null;

      if (!reason) {
        const prior = new Map(
          (Array.isArray(wait.prWaitSnapshot) ? wait.prWaitSnapshot : []).map((entry) => [
            entry.repository,
            entry,
          ]),
        );
        const prs = (
          await store.listUnitPrs(wait.executionId, {
            sectionIndex: Number(wait.sectionIndex),
            slug: wait.slug,
          })
        ).filter((pr) => pr.number != null && prior.has(pr.repository));
        const observations = [];
        for (const pr of prs) {
          const provider =
            pr.provider || meta.repoProviders?.[pr.repository] || meta.gitProvider || 'github';
          const status = await beforeDeadline(
            sourceControlOperation({
              projectId: meta.projectId,
              provider,
              repo: pr.repository,
              operation: 'pr-status',
              args: { number: pr.number },
            }),
            deadline,
          );
          if (!status?.state) {
            throw new Error(`PR status unavailable for ${pr.repository}#${pr.number}`);
          }
          const observation = normalizePrSnapshot(pr, status);
          observations.push(observation);
          reason ??= providerTransitionFor(prior.get(pr.repository), observation);
        }
        if (reason) detail = { observations };
      }

      if (!reason) {
        out.unchanged += 1;
        continue;
      }
      const wake = await wakeUnitPrWait(wait, { reason, detail });
      if (wake.woken) out.woken += 1;
      else if (wake.duplicate) out.duplicates += 1;
    } catch (error) {
      if (deferRowAtDeadline(error, previous)) {
        out.checked -= 1;
        lastChecked = previous;
        break;
      }
      out.errors.push({
        executionId: wait.executionId,
        unitSlug: wait.slug,
        error: error?.message ?? String(error),
      });
      if (error?.code === SWEEP_BUDGET_EXHAUSTED) {
        warnRowSkippedAtDeadline(sweep, wait.executionId);
        break;
      }
    }
  }
  const deferred = waits.length - out.checked;
  if (claim && deferred > 0) await releaseSweepRemainder({ sweep, claim, lastChecked });
  if (injectedWaits) return out;
  return {
    ...out,
    ...reportSweep({ sweep, trigger, out, claim, deferred, startedMs, nowIso }),
  };
};

// Runs one sweep; a failure is logged and reported in the result, so the other
// sweep still runs in this tick.
const settleSweep = async (sweep, run) => {
  try {
    return await run();
  } catch (error) {
    logger.error('Scheduled maintenance sweep failed', { sweep, error });
    return { failed: true, error: error?.message ?? String(error) };
  }
};

// The watchdog runs first: one status lookup per intent keeps it bounded, and it
// is the safety net for live grants, so a slow Git provider in the reconciler
// cannot keep it from running. Together the two caps stay under the one-minute
// schedule interval. The invocation succeeds even when a sweep failed: the
// next tick is the retry, and an asynchronous retry would run both sweeps again
// and end in the function's on-failure destination.
const runScheduledMaintenance = async (event = {}, context = null) => {
  const durableExecutions = await settleSweep('durable-watchdog', () =>
    runDurableExecutionWatchdog({
      ...event,
      budgetMs: sweepBudgetMs(context, 0.4, WATCHDOG_BUDGET_CAP_MS),
      trigger: 'schedule',
    }),
  );
  const prWaits = await settleSweep('pr-wait-reconciler', () =>
    runPrWaitReconciler({
      ...event,
      budgetMs: sweepBudgetMs(context, 0.6, PR_WAIT_RECONCILER_BUDGET_CAP_MS),
      trigger: 'schedule',
    }),
  );
  return { prWaits, durableExecutions };
};

// Retire a parked run for cancel/rewind: supersede every still-pending gate
// (CAS — answered gates stay as the Q&A record), then wake any suspended
// callback with a cancel sentinel. The woken orchestrator re-reads its gate,
// sees `superseded`, and exits WITHOUT touching META (docs/v2-steering.md), so
// the retire can never race the relaunch. Best-effort per gate: a gate answered
// concurrently is simply left alone.
// `ofRun` narrows it to the gates that one run opened: the resume of a native
// intent closes those of the run that ended, and no gate of a run that began
// meanwhile.
// Returns `{ unretired }`, the number of gates whose write failed and that are
// pending still, for a caller that must not go on with one left open.
const retireParkedRun = async (executionId, reason, { ofRun = null } = {}) => {
  const records = await store.getExecutionRecords(executionId, { includeOutputs: false });
  const pending = (records.humanTasks ?? []).filter(
    (h) => h.status === 'pending' && (!ofRun || h.orchestratorRunId === ofRun),
  );
  let unretired = 0;
  for (const gate of pending) {
    const superseded = await store
      .supersedeHumanTask({
        executionId,
        humanTaskId: gate.humanTaskId,
        supersededBy: reason,
      })
      .catch((err) => {
        logger.error('Gate supersede failed', err);
        unretired += 1;
        return null;
      });
    if (superseded && gate.callbackId) {
      await lambdaClient
        .send(
          new SendDurableExecutionCallbackSuccessCommand({
            CallbackId: gate.callbackId,
            Result: Buffer.from(JSON.stringify({ cancelled: true, reason })),
          }),
        )
        .catch((err) => logger.error('Cancel callback send failed', err));
    }
  }
  for (const wait of (records.units ?? []).filter((unit) => unit.prWaitCallbackId)) {
    await wakeUnitPrWait(wait, {
      reason: 'retired',
      detail: { reason },
    }).catch((error) => logger.error('Retired PR-wait callback send failed', error));
  }
  return { unretired };
};

const mapStage = (s) => ({
  stageInstanceId: s.stageInstanceId,
  stageId: s.stageId ?? null,
  unitSlug: s.unitSlug ?? null,
  sectionIndex: s.sectionIndex ?? null,
  phase: s.phase ?? null,
  state: s.state,
  attempt: s.attempt ?? 0,
  cli: s.cli ?? null,
  resolvedModel: s.resolvedModel ?? null,
  runtimeError: s.runtimeError ?? null,
  startedAt: s.startedAt ?? null,
  completedAt: s.completedAt ?? null,
  updatedAt: s.updatedAt ?? null,
  // Human-wait accounting: accumulated parked ms + the open park's start (null
  // unless currently WAITING_FOR_HUMAN). The UI derives agent-active duration
  // as (completedAt ?? now) − startedAt − waitMs − any open park window.
  waitMs: s.waitMs ?? 0,
  parkedAt: s.parkedAt ?? null,
  pendingHumanTaskId: s.pendingHumanTaskId ?? null,
});

// Unit lanes (docs/v2-parallel.md WP4): the promoted scheduling snapshot and
// the per-lane rows, in wire shape. Null/[] before promotion.
const mapUnitPlan = (p) =>
  p
    ? {
        units: p.units ?? [],
        batches: p.batches ?? [],
        unitCount: p.unitCount ?? (p.units ?? []).length,
        skipMatrix: p.skipMatrix ?? {},
        walkingSkeleton: p.walkingSkeleton ?? null,
        autonomyMode: p.autonomyMode ?? null,
        promotedAt: p.promotedAt ?? null,
      }
    : null;

const mapUnit = (u) => ({
  sectionIndex: u.sectionIndex ?? null,
  slug: u.slug,
  dependsOn: u.dependsOn ?? [],
  state: u.state,
  batchIndex: u.batchIndex ?? 0,
  branch: u.branch ?? null,
  startedAt: u.startedAt ?? null,
  mergedAt: u.mergedAt ?? null,
  failureReason: u.failureReason ?? null,
  blockedOn: u.blockedOn ?? null,
  integrationOwner: Boolean(u.integrationOwner),
  blockedReason: u.blockedReason ?? null,
  updatedAt: u.updatedAt ?? null,
});

const mapUnitPr = (pr) => ({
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

const mapFeedbackBatch = (batch) => ({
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

// Map metric rows to the DTO shape, attaching the model in effect and its cost.
// The model comes from the metric row's own stamp (trusted, set by the bridge),
// falling back to the resolvedModel joined from its stage row. Cost is computed
// server-side so intent + project views agree; an unpriced model (newer / Kiro)
// yields `cost.priced: false` rather than a misleading $0. A Kiro `credits`
// sample carries its own stamped $/credit rate and prices as an ESTIMATE
// (`cost.estimated: true`). A sample recorded after the CLI ended without its
// usage report is a lower bound (`incomplete: true`).
const mapMetricsWithCost = (metrics = [], stages = [], priceFor) => {
  const modelByStage = new Map(stages.map((s) => [s.stageInstanceId, s.resolvedModel ?? null]));
  return metrics.map((m) => {
    const model = m.resolvedModel ?? modelByStage.get(m.stageInstanceId) ?? null;
    const cacheInput = (m.metrics?.tokensCacheRead ?? 0) + (m.metrics?.tokensCacheWrite ?? 0);
    return {
      metricId: m.metricId,
      stageInstanceId: m.stageInstanceId ?? null,
      // Claude's stored input count excludes cache tokens. The UI's input and
      // total counts include them; cost below still uses the billing categories.
      // Codex already includes cached tokens in its input count.
      metrics:
        cacheInput > 0 && modelFamily(model)?.startsWith('claude-')
          ? { ...m.metrics, tokensInput: (m.metrics?.tokensInput ?? 0) + cacheInput }
          : (m.metrics ?? {}),
      timestamp: m.timestamp,
      model,
      ...(m.measured ? { measured: true } : {}),
      ...(m.incomplete ? { incomplete: true } : {}),
      cost: costForMetrics(m.metrics ?? {}, model, priceFor, m.creditRate ?? null),
    };
  });
};

// Fold one execution's metric samples into an aggregated bag (tokens summed,
// gauges peaked) + a total cost. Used per-intent for the project rollup.
// `priced` is true only if every sample that carried spend (tokens or credits)
// was priceable — EXCEPT that an unpriced Kiro token sample counts as covered
// when the same stage also has a credit-priced sample (the credits ARE that
// stage's spend; its token counts are usage detail). `estimated` marks that
// credit-priced (Kiro overage-rate) dollars, or an incomplete sample's lower
// bound, contributed to the total.
const summarizeExecutionMetrics = (metrics = [], stages = [], priceFor) => {
  const mapped = mapMetricsWithCost(metrics, stages, priceFor);
  const aggregated = aggregateMetrics(
    mapped.map((m) => ({ metrics: m.metrics, timestamp: m.timestamp })),
  );
  // Only samples with spend contribute to the priced/unpriced verdict; a pure
  // context-window sample has no cost and shouldn't mark the intent unpriced.
  const costed = mapped.filter(
    (m) =>
      (m.metrics?.tokensInput ?? 0) + (m.metrics?.tokensOutput ?? 0) > 0 ||
      (m.metrics?.tokensCacheRead ?? 0) + (m.metrics?.tokensCacheWrite ?? 0) > 0 ||
      (m.metrics?.credits ?? 0) > 0,
  );
  const creditPricedStages = new Set(
    costed.filter((m) => m.cost?.priced && m.cost?.estimated).map((m) => m.stageInstanceId),
  );
  const totalCost = costed.reduce((s, m) => s + (m.cost?.totalCost ?? 0), 0);
  const priced =
    costed.length > 0 &&
    costed.every((m) => m.cost?.priced || creditPricedStages.has(m.stageInstanceId));
  const estimated = costed.some((m) => m.cost?.estimated || m.incomplete);
  return {
    metrics: aggregated,
    cost: { totalCost, currency: 'USD', priced, estimated, hasCostedSamples: costed.length > 0 },
  };
};

// Whether a recorded answer still needs its durable callback re-sent. The gate
// must hold an answer whose callback was never consumed, the run must be live
// (RUNNING or WAITING: not finished, cancelled, failed, or relaunching after a
// rewind), and the run must still be parked on that gate: either META points
// at it (an engine gate or a once-per-workflow question) or the stage that
// asked it is WAITING_FOR_HUMAN on it (a unit-lane question parks only its own
// stage, while META stays RUNNING for the sibling lanes), or it is a lane gate
// of the current run (it parks only its unit).
const resumeOwed = ({ meta, gate, stageRow = null }) =>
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

const mapHumanTask = (h) => ({
  humanTaskId: h.humanTaskId,
  stageInstanceId: h.stageInstanceId ?? null,
  unitSlug: h.unitSlug ?? null,
  sectionIndex: h.sectionIndex ?? null,
  kind: h.kind,
  status: h.status,
  resumeAvailable:
    isHumanTaskAnswerStatus(h.status) && Boolean(h.callbackId) && !h.callbackConsumedAt,
  prompt: h.prompt ?? null,
  options: h.options ?? null,
  skipTargets: h.skipTargets ?? null,
  recomposeTargets: h.recomposeTargets ?? null,
  findings: h.findings ?? null,
  // The learnings ritual rides this gate: the review UI offers the
  // optional "anything to add for next time?" field only when the flag is set.
  // Absent (not false) on every gate that does not run it, so the UI's own
  // default decides rather than a value the backend never computed.
  ...('learningsRitual' in h ? { learningsRitual: h.learningsRitual ?? false } : {}),
  // The stage a `loop-back` answer sends the run back to. Absent
  // (not null) on every gate that does not offer the option, so the review panel
  // renders no third button rather than one with an empty target.
  ...('loopBackTarget' in h ? { loopBackTarget: h.loopBackTarget ?? null } : {}),
  // The agent's reason, the offer rule's outcome, and that outcome in one
  // sentence. Present whenever the agent recommended a loop-back, INCLUDING the
  // outcomes that offer no option — those are the ones the reviewer was shown
  // nothing about. Absent (not null) on every other gate.
  ...('loopBackReason' in h ? { loopBackReason: h.loopBackReason ?? null } : {}),
  ...('loopBackStatus' in h ? { loopBackStatus: h.loopBackStatus ?? null } : {}),
  ...('loopBackNote' in h ? { loopBackNote: h.loopBackNote ?? null } : {}),
  // The computed next stage a plain approve continues to (upstream 2.2.6):
  // string = stageId, null = approving completes the workflow. Omitted (not
  // null) on legacy rows / gates where it was never computed, so the UI can
  // keep its generic labels instead of falsely claiming "Complete workflow".
  ...('nextStageId' in h ? { nextStageId: h.nextStageId ?? null } : {}),
  questions: h.questions ?? null,
  // The shared, unsubmitted answer (and note), only while it can still be used.
  draftAnswer: h.status === 'pending' ? (h.draftAnswer ?? null) : null,
  // What the agent said when it asked, on a gate whose questions hold the
  // questions alone (the gate of a native intent). Absent on every other gate.
  ...('message' in h ? { message: h.message ?? null } : {}),
  answer: h.answer ?? null,
  attachments: h.attachments ?? [],
  answeredBy: h.answeredBy ?? null,
  answeredByName: h.answeredByName ?? null,
  answeredAt: h.answeredAt ?? null,
  createdAt: h.createdAt ?? null,
  // Steering (docs/v2-steering.md): a revised answer keeps its original payload
  // and points at the correction; a superseded gate was retired by cancel/rewind.
  revisedAt: h.revisedAt ?? null,
  revisionSteerId: h.revisionSteerId ?? null,
  supersededAt: h.supersededAt ?? null,
  supersededBy: h.supersededBy ?? null,
});

// Map a STEER row to the wire shape (docs/v2-steering.md).
const mapSteering = (s) => ({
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
