// V2 orchestrator — the durable function that drives one intent end to end.
//
// Triggered (async Invoke) by lambda/intents on Start. It walks the intent's
// plan as a durable execution: init-ws once, then the plan SEGMENTS
// (docs/v2-parallel.md WP4) — once-per-workflow stages in run order, and
// parallel sections (`forEach: unit-of-work`) as unit LANES over the promoted
// UNITPLAN (sequential in WP4; wavefront concurrency arrives with WP5). Every
// stage runs via ASYNC invocation (WP1): a durable callback is created per
// stage attempt, `run-stage-start` dispatches the stage as a background job in
// the AgentCore container (returns in ms), and the execution suspends at zero
// compute until the container completes the callback with the stage verdict.
// Human gates park the run on their own callbacks (lambda/intents sends
// SendDurableExecutionCallbackSuccess).
//
// The async path exists because a stage regularly outlives both the
// orchestrator Lambda timeout (900s) and AgentCore's hard 15-minute synchronous
// request window — a synchronous run-stage step would re-execute the whole
// agent stage on re-drive (RETRY_INTERRUPTED_STEP). Proven in
// test/poc/poc-c-interrupted-step.test.js / poc-d-async-stage.test.js.
//
// REPLAY DISCIPLINE: every side effect (agent invokes, provider operations,
// and all store writes) MUST be inside ctx.step(...) or it re-executes on replay.

import {
  currentAnswerAttachments,
  executionAttachments,
} from '../shared/intent-attachment-keys.js';
import { buildApprovalGuidance } from '../shared/approval-guidance.js';
import { randomUUID } from 'node:crypto';
import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { S3Client } from '@aws-sdk/client-s3';
import {
  LambdaClient,
  InvokeCommand,
  SendDurableExecutionCallbackSuccessCommand,
} from '@aws-sdk/client-lambda';
import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { parseLambdaPayload } from '../shared/lambda-payload.js';
import { issueAgentCredentialGrant } from '../shared/agent-credential-grants.js';
import { gatewayScopeForCommand } from '../shared/gateway-grant.js';
import { gatewayGrantIssuerFromEnv } from '../shared/gateway-grant-issuer.js';
import {
  gatewayGrantIssuanceGuardFromEnv,
  gatewayGrantRetirerFromEnv,
} from '../shared/gateway-grant-retirement.js';
import {
  GATEWAY_GRANT_RETIREMENT_FAILURE,
  GATEWAY_GRANT_RETIREMENT_RETRY,
  GatewayGrantRetirementExhaustedError,
  retireGrantDurably,
  retirePendingGrantsDurably,
} from './grant-retirement.js';
import {
  prepareAgentInvocation,
  executionCredentialBinding,
} from '../shared/agent-credential-service.js';
import { commandDefinition } from '../shared/agent-command-registry.js';
import { DEFAULT_SANDBOX_CONFIG } from '../shared/sandbox-settings.js';
import { createProcessStore } from '../shared/v2-process-store.js';
import { eventTypeOf } from '../shared/v2-process-keys.js';
import { loadExecutionPlan } from '../shared/v2-workflow-plan.js';
import { intentMethodologyOptions, planProjectionOptions } from '../shared/intent-methodology.js';
import { isNativeExecution, readNativeExecution } from '../shared/native-execution.js';
import { runNativeExecution } from './native.js';
import {
  planSegments,
  stageInstanceId as planStageInstanceId,
} from '../shared/v2-execution-plan.js';
import { isHumanTaskAnswerStatus } from '../shared/v2-process-keys.js';
import {
  evaluateGatePreconditions,
  mergeFindings,
  overridableFindings,
} from '../shared/gate-preconditions.js';
import { resolveSkipTo, skipTargetsFrom, resolveRecomposeSkips } from '../shared/stage-skip.js';
import { walkPosition } from '../shared/in-place-reshape.js';
import {
  LOOP_BACK_LIMIT,
  LOOP_BACK_OPTION,
  LOOP_BACK_RECORDED_EVENT,
  loopBackGateFields,
  loopBackNote,
  resolveLoopBackOffer,
} from '../shared/stage-loopback.js';
import {
  AUTONOMOUS_GATE_INPUT,
  AUTONOMY_MODE_SET_EVENT,
  GATE_AUTO_APPROVED_EVENT,
  GRANT_AUTONOMY_OPTION,
  autonomousGateApplies,
  autonomousLoopBackGate,
  grantAutonomyOffered,
} from '../shared/construction-autonomy.js';
import { broadcastToIntentChannel } from '../shared/ws-fanout.js';
import { notifyGatePending } from '../shared/notification-events.js';
import { publishGatePendingNotice } from '../shared/gate-pending-notice.js';
import { resolveRuntimeTarget } from '../shared/runtime-target.js';
import {
  skeletonProblem,
  finalizeUnitCompletion,
  completionSections,
  unitCompletion,
  completionMessage,
  unitPlanIdentity,
} from '../shared/unit-completion.js';
import { sdkTarget, stopSession as stopSharedSession } from '../shared/runtime-session.js';
import {
  awaitEngineGate,
  parseChoice,
  runParallelSection,
  validateFanoutOverrides,
  defaultSkeletonFor,
  fanoutGateAddendum,
} from './section.js';
import { runQuorumEdit } from './quorum-edit.js';
import { openIntentPrs } from '../shared/intent-pr.js';
import { publishFinalDelivery } from '../shared/final-delivery.js';
import { cleanupSummary, deleteUnusedIntentBranches } from '../shared/intent-branch-cleanup.js';
import { createIntentMethodologyLoader } from '../shared/intent-methodology.js';
import {
  bindGateCallback,
  ownsAnsweredGate,
  releaseUnusedGateCallback,
  unparkGate,
} from './gate-callback.js';
import { OVERRIDE_REASON_MAX } from '../shared/gate-answer.js';
import { intentSessionIdFor } from '../shared/runtime-session-ids.js';
import {
  RUNTIME_MCP_GATEWAY_ONLY,
  RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
  gatewayOnlyMcp,
  hasDirectMcpServers,
} from '../shared/runtime-mcp-policy.js';

// The capability-registry handler ids (aidlc-capabilities.js RUNTIME_HANDLERS)
// this module implements. Checked against the registry by a test, so a
// capability cannot be declared handled without the code that handles it.
export const IMPLEMENTED_RUNTIME_HANDLERS = Object.freeze([
  'policy.learnings.ritual@v1',
  'protocol.construction-autonomy.gate-waiver@v1',
  'protocol.loopback.gate-offered@v1',
]);

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ssm = new SSMClient({});
const s3 = new S3Client({});
const lambda = new LambdaClient({});
const agentcore = new BedrockAgentCoreClient({});
const defaultStore = createProcessStore({ ddb });
const gatewayGrantIssuer = gatewayGrantIssuerFromEnv();
const gatewayGrantRetirer = gatewayGrantRetirerFromEnv({ ddb });
const gatewayGrantIssuanceGuard = gatewayGrantIssuanceGuardFromEnv({ ddb });

export { GATEWAY_GRANT_RETIREMENT_FAILURE, GATEWAY_GRANT_RETIREMENT_RETRY };

const logger = new Logger({ persistentKeys: { component: 'v2-orchestrator' } });

// Keep the gate's answer set in one pure function so the orchestrator and the
// offline release matrix exercise the same three-outcome contract. A single
// non-overridable block withholds `override-and-approve` even when other
// blocking findings are overridable: offering it would let one answer waive a
// finding no human is allowed to waive.
export const buildGateOptions = ({
  findings = [],
  loopBackOffered = false,
  autonomyGrantOffered = false,
} = {}) => {
  const blocking = findings.filter((item) => item.severity === 'blocking');
  const everyBlockOverridable = blocking.every((item) => item.overridable);
  const blocked = blocking.length > 0;
  return [
    ...(blocking.length === 0
      ? ['approve', 'request-changes']
      : everyBlockOverridable && overridableFindings(findings).length > 0
        ? ['request-changes', 'override-and-approve']
        : ['request-changes']),
    ...(loopBackOffered ? [LOOP_BACK_OPTION] : []),
    // The autonomy escalation is an APPROVAL of this stage plus a grant for the
    // rest of construction, so a blocked gate never offers it: the grant would
    // waive gates the human is, right now, being told they must not waive.
    ...(autonomyGrantOffered && !blocked ? [GRANT_AUTONOMY_OPTION] : []),
  ];
};

const RUNTIME_ARN = () => process.env.AGENTCORE_RUNTIME_ARN;
const BLOCKS_TABLE = () => process.env.BLOCKS_TABLE;
const ARTIFACTS_BUCKET = () => process.env.ARTIFACTS_BUCKET || '';
const SOURCE_CONTROL_FN = () => process.env.SOURCE_CONTROL_FUNCTION;
const APPLICATION_URL = () => process.env.APPLICATION_URL;
// Add the intent's Jira issue key to intent pull request titles: at the end of a
// Conventional Commits title, otherwise at the start (intent-pr.js).
const PR_TITLE_TRACKER_KEY = () => process.env.PR_TITLE_TRACKER_KEY === 'true';
const DURABLE_EXECUTION_TIMEOUT_SECONDS = () =>
  Number(process.env.DURABLE_EXECUTION_TIMEOUT_SECONDS || 31622400);
const DURABLE_GATE_DEADLINE_MARGIN_SECONDS = () =>
  Number(process.env.DURABLE_GATE_DEADLINE_MARGIN_SECONDS || 300);
const MAX_STAGE_APPROVAL_DETAIL_BYTES = 300 * 1024;
// Statuses that mean this run is over, checked by a waived construction gate
// because it opens no gate row for `supersedeHumanTask` to reach. Cancel writes
// CANCELLED. Delete removes the whole EXEC# partition instead, so a missing META
// row is what catches a deleted intent, and the companion `orchestratorRunId`
// check catches a relaunched one.
const RETIRED_STATUSES = new Set(['CANCELLED', 'SUCCEEDED']);

// AgentCore requires a session id >= 33 chars; reuse ONE per intent so the
// checkout stays warm across init-ws + every run-stage (matches scripts/phaseb.sh).
const sessionIdFor = intentSessionIdFor;

// One AgentCore /invocations call. Returns the parsed JSON body the command
// handler returned (init-ws / run-stage). Throws on a non-2xx transport.
const defaultInvokeRuntime = async (
  payload,
  sessionId,
  target = { agentRuntimeArn: RUNTIME_ARN() },
) => {
  const res = await agentcore.send(
    new InvokeAgentRuntimeCommand({
      ...sdkTarget(target),
      runtimeSessionId: sessionId,
      contentType: 'application/json',
      accept: 'application/json',
      payload: Buffer.from(JSON.stringify(payload)),
    }),
  );
  const text = res.response ? await streamToString(res.response) : '';
  const parsed = text ? JSON.parse(text) : {};
  // The AgentCore transport succeeds even when the agentcore HTTP server returns
  // an error: only the response BODY reaches us here (the { statusCode } is the
  // HTTP status, not part of the payload). Every agentcore error body is shaped
  // { error: '...' } (missing/unknown command, invalid JSON, or a handler throw),
  // so surface that so a runtime error is diagnosable instead of silently
  // flowing downstream as an opaque failure.
  if (parsed?.error) {
    logger.error('runtime returned error', {
      command: payload?.command,
      error: parsed.error,
    });
  }
  return parsed;
};

// Free a parked stage's warm compute (D1 release-on-park). This is a STOP, not
// a release: the persistent workspace (session storage on microVMs, the EBS
// volume on Instances) survives and resume re-attaches it, so the parked CLI
// conversation is not lost — see the retention policy in
// shared/runtime-session.js. Best-effort: a failed/already-stopped session must
// not break resume.
const stopRuntimeSession = async (sessionId, target = { agentRuntimeArn: RUNTIME_ARN() }) =>
  stopSharedSession({ client: agentcore, target, sessionId });

const streamToString = async (body) => {
  if (typeof body.transformToString === 'function') return body.transformToString();
  const chunks = [];
  for await (const c of body) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
};

const defaultSourceControlOperation = async ({
  projectId,
  provider,
  repo,
  operation,
  args = {},
}) => {
  if (!SOURCE_CONTROL_FN()) throw new Error('SOURCE_CONTROL_FUNCTION is not configured');
  const response = await lambda.send(
    new InvokeCommand({
      FunctionName: SOURCE_CONTROL_FN(),
      InvocationType: 'RequestResponse',
      Payload: Buffer.from(
        JSON.stringify({
          action: 'operate',
          projectId,
          provider,
          repo,
          operation,
          args,
        }),
      ),
    }),
  );
  if (response.FunctionError) throw new Error('Source-control service invocation failed');
  const body = parseLambdaPayload(response.Payload);
  if (!body?.ok) {
    throw Object.assign(new Error('Source-control operation failed'), {
      code: body?.code || 'SOURCE_CONTROL_OPERATION_FAILED',
    });
  }
  return body.result;
};

// Map a timeline event type to the live broadcast payload the UI routes on
// (useIntentEvents → refetch on agent.workspace / agent.execution). The
// orchestrator is NOT VPC-attached and reaches the connections table over the
// public DDB endpoint, so it can fan out directly (unlike its Neptune access
// which must tunnel through the runtime).
const livePayloadFor = (type, summary) => {
  if (type.startsWith('v2.workspace.')) {
    return {
      action: 'agent.workspace',
      state: type === 'v2.workspace.initialized' ? 'INITIALIZED' : 'INITIALIZING',
      summary,
    };
  }
  if (type === 'v2.execution.failed')
    return { action: 'agent.execution', status: 'FAILED', summary };
  if (type === 'v2.execution.succeeded')
    return { action: 'agent.execution', status: 'SUCCEEDED', summary };
  // Unit-lane lifecycle (docs/v2-parallel.md WP4): its own action so the UI can
  // route lane transitions without string-matching note types. The caller's
  // `extra` merges unitSlug + the lane state into the payload.
  if (type.startsWith('v2.unit.')) return { action: 'agent.unit', noteType: type, summary };
  if (type.startsWith('v2.unit_pr.')) return { action: 'agent.unit-pr', noteType: type, summary };
  if (type.startsWith('v2.feedback.')) return { action: 'agent.feedback', noteType: type, summary };
  return { action: 'agent.note', noteType: type, summary };
};

// The orchestrator's collaborators, injectable for tests. Provider operations
// cross the source-control service boundary; credentials never enter this process.
const defaultDeps = () => ({
  store: defaultStore,
  publishDelivery: (args) =>
    publishFinalDelivery({
      ...args,
      operation: defaultSourceControlOperation,
      loadPlan: createIntentMethodologyLoader({
        ddb,
        s3,
        tableName: BLOCKS_TABLE,
        bucket: ARTIFACTS_BUCKET,
      }).loadPlan,
    }),
  loadPlan: (args) => loadExecutionPlan({ ddb, tableName: BLOCKS_TABLE(), ...args }),
  deleteUnusedBranches: (meta, { until } = {}) =>
    deleteUnusedIntentBranches({ meta, operation: defaultSourceControlOperation, logger, until }),
  invokeRuntime: defaultInvokeRuntime,
  // The flag of native execution, read before every turn of a native intent.
  // A read that fails counts as disabled, and says why in the log.
  readNativeExecution: () =>
    readNativeExecution(ssm, process.env.AGENT_SETTINGS_SSM_PREFIX, {
      onError: (error) =>
        logger.error('native execution flag could not be read', { error: error?.name ?? 'Error' }),
    }),
  issueAgentCredentialGrant: (claims) => issueAgentCredentialGrant(ssm, claims),
  issueGatewayGrant: gatewayGrantIssuer,
  // Execution grants are signed only when they have a reader: engine data.
  engineData: process.env.ENGINE_DATA_ENABLED === 'true',
  retireGatewayGrant: gatewayGrantRetirer,
  awaitGrantIssuance: gatewayGrantIssuanceGuard,
  stopSession: stopRuntimeSession,
  broadcast: broadcastToIntentChannel,
  // Completes this execution's own callback for a gate answered before its
  // wait began (gate-callback.js releaseUnusedGateCallback).
  releaseCallback: (callbackId, result) =>
    lambda.send(
      new SendDurableExecutionCallbackSuccessCommand({
        CallbackId: callbackId,
        Result: Buffer.from(JSON.stringify(result ?? null)),
      }),
    ),
  openPr: ({ projectId, gitProvider, repoId, branch, baseBranch, title, body, attemptKey }) =>
    defaultSourceControlOperation({
      projectId,
      provider: gitProvider,
      repo: repoId,
      operation: 'create-pr',
      args: { branch, baseBranch, title, body, attemptKey },
    }),
  // PR-time verification (2026-07 incident): compare base...head BEFORE the PR
  // call so a never-pushed or commit-less intent branch is a LOUD failure, not
  // a benign "no changes" skip. Injectable so tests never touch provider APIs.
  comparePrBranches: ({ projectId, gitProvider, repoId, base, head }) =>
    defaultSourceControlOperation({
      projectId,
      provider: gitProvider,
      repo: repoId,
      operation: 'compare',
      args: { base, head },
    }),
  applicationUrl: APPLICATION_URL(),
  prTitleTrackerKey: PR_TITLE_TRACKER_KEY(),
  unitPrProvider: {
    compare: ({ projectId, gitProvider, repoId, base, head }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'compare',
        args: { base, head },
      }),
    find: ({ projectId, gitProvider, repoId, sourceBranch, targetBranch, state = 'open' }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'find-pr',
        args: {
          sourceBranch,
          targetBranch,
          state: gitProvider === 'gitlab' && state === 'open' ? 'opened' : state,
        },
      }),
    createDraft: ({
      projectId,
      gitProvider,
      repoId,
      branch,
      baseBranch,
      title,
      body,
      attemptKey,
    }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'create-pr',
        args: { branch, baseBranch, title, body, draft: true, attemptKey },
      }),
    status: ({ projectId, gitProvider, repoId, number }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'pr-status',
        args: { number },
      }),
    setDraft: ({ projectId, gitProvider, repoId, number, draft }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'set-pr-draft',
        args: { number, draft },
      }),
    reopen: ({ projectId, gitProvider, repoId, number }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'reopen-pr',
        args: { number },
      }),
    isAncestor: ({ projectId, gitProvider, repoId, ancestorSha, descendantRef }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'is-ancestor',
        args: { ancestorSha, descendantRef },
      }),
    listComments: ({ projectId, gitProvider, repoId, number }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'list-review-comments',
        args: { number },
      }),
    addComment: ({ projectId, gitProvider, repoId, number, body }) =>
      defaultSourceControlOperation({
        projectId,
        provider: gitProvider,
        repo: repoId,
        operation: 'add-review-comment',
        args: { number, body },
      }),
  },
});

// The existing tracker handoff consumes the complete set of published PRs.
// Publication retry does not add another tracker/provider polling loop.
// Partial publication withholds the handoff; say so instead of staying silent.
const trackerDeferredSummary = (published, total) =>
  `Tracker synchronization waits until every repository's pull request is published (${published} of ${total} published). Check delivery for the remaining repositories.`;
const publishTrackerDelivery = (store, meta, pullRequests) =>
  store.putTrackerSync({
    executionId: meta.executionId,
    projectId: meta.projectId,
    intentId: meta.intentId ?? meta.executionId,
    source: meta.source,
    pullRequests,
    intentTitle: meta.title ?? null,
    workflowId: meta.workflowId,
    workflowVersion: meta.workflowVersion,
    scope: meta.scope,
    branch: meta.branch ?? null,
  });

// Delete an ended run's branches from repositories it never changed, and note
// it on the timeline. Best-effort: it never changes the run's outcome, and it
// does nothing once a relaunch owns the execution, whose init-ws may already
// have checked that the intent branch exists.
// Long enough for several repositories' provider calls; a run whose cleanup
// stopped is free to relaunch once it expires.
const BRANCH_CLEANUP_LEASE_MS = 10 * 60_000;
const cleanUpEndedRun = async ({
  store,
  broadcast,
  deleteUnusedBranches,
  ids: { executionId, intentId, projectId },
  runId,
  statuses,
}) => {
  let claimed = null;
  try {
    // The lease fences relaunches, rewinds, cancels and repairs (store
    // updateExecution) until it is released, so no new run can re-create a
    // branch while this one deletes it.
    claimed = await store.claimBranchCleanup({
      executionId,
      projectId,
      runId,
      statuses,
      leaseMs: BRANCH_CLEANUP_LEASE_MS,
    });
    if (!claimed) return { skipped: true };
    const results = await deleteUnusedBranches(
      { ...claimed, executionId },
      { until: Date.parse(claimed.branchCleanupLeaseUntil) },
    );
    const summary = cleanupSummary(results);
    if (summary) {
      try {
        await store.appendEvent?.({
          executionId,
          type: 'v2.branches.cleaned',
          actor: 'orchestrator',
          summary,
        });
        await broadcast?.(intentId, {
          intentId,
          projectId,
          ...livePayloadFor('v2.branches.cleaned', summary),
        });
      } catch {
        /* the timeline note is best-effort */
      }
    }
    return { repositories: results.length };
  } catch (error) {
    logger.error('unused intent branch cleanup failed', error);
    return { failed: true };
  } finally {
    if (claimed)
      await store
        .releaseBranchCleanup({
          executionId,
          runId,
          leaseUntil: claimed.branchCleanupLeaseUntil,
        })
        .catch((error) => logger.error('unused intent branch cleanup release failed', error));
  }
};

// The launch a native execution was invoked for, where Start named it.
const launchOf = (event) =>
  typeof event.durableExecutionName === 'string' ? event.durableExecutionName : null;

const handler = async (event, ctx, deps = defaultDeps()) => {
  const {
    store,
    loadPlan,
    invokeRuntime: rawInvokeRuntime,
    stopSession,
    broadcast,
    releaseCallback = null,
    openPr,
    comparePrBranches,
    unitPrProvider,
    applicationUrl,
    prTitleTrackerKey = false,
    deleteUnusedBranches = null,
  } = deps;
  const { intentId, executionId } = event;
  logger.resetKeys();
  logger.appendKeys({
    ...(intentId && { intentId }),
    ...(executionId && { executionId }),
  });
  // Quorum-supported artifact edit (post-hoc document editing): its own small
  // durable flow — plan → human approval → apply — fully independent of the
  // stage loop below (an edit is refused while a run is active anyway).
  if (event.action === 'quorum-edit') {
    return runQuorumEdit(event, ctx, deps);
  }
  // A run the intents API ended (cancel, durable-expiry repair) is cleaned up
  // here, after the API has answered: provider calls per repository could
  // outlast the request.
  if (event.action === 'cleanup-branches') {
    if (typeof deps.deleteUnusedBranches !== 'function')
      return { ok: false, reason: 'unavailable' };
    const result = await ctx.step('branches-clean', () =>
      cleanUpEndedRun({
        store,
        broadcast,
        deleteUnusedBranches: deps.deleteUnusedBranches,
        ids: { executionId, intentId, projectId: event.projectId },
        runId: event.runId ?? null,
        statuses: ['CANCELLED', 'FAILED'],
      }),
    );
    return { ok: true, ...result };
  }
  if (event.action === 'retry-delivery') {
    const retryMeta = await ctx.step('delivery-load', () =>
      store.getExecution(executionId, { consistentRead: true }),
    );
    if (
      !retryMeta ||
      retryMeta.projectId !== event.projectId ||
      retryMeta.orchestratorRunId !== event.runId
    )
      return { ok: false, reason: 'retired' };
    const results = await ctx.step('delivery-publish', () =>
      deps.publishDelivery({
        store,
        meta: retryMeta,
        applicationUrl,
        prTitleTrackerKey,
        claimed: { attemptId: event.attemptId },
      }),
    );
    const publishedPrs = results.map((result) => result.pr).filter(Boolean);
    const trackerBound = Boolean(retryMeta.source?.bindingId && retryMeta.source?.resourceId);
    const trackerDeferred =
      trackerBound &&
      publishedPrs.length > 0 &&
      results.some((result) => result.eventType === 'v2.pr.failed');
    if (publishedPrs.length && !trackerDeferred && trackerBound) {
      await ctx.step('delivery-tracker', async () => {
        try {
          await publishTrackerDelivery(store, retryMeta, publishedPrs);
        } catch {
          await store.appendEvent({
            executionId,
            type: 'v2.tracker.failed',
            summary: 'Tracker synchronization could not be scheduled after delivery retry',
          });
        }
      });
    }
    await ctx.step('delivery-notify', async () => {
      for (const result of results)
        await store.appendEvent({ executionId, type: result.eventType, summary: result.summary });
      if (trackerDeferred)
        await store.appendEvent({
          executionId,
          type: 'v2.tracker.blocked',
          summary: trackerDeferredSummary(publishedPrs.length, results.length),
        });
      await broadcast(intentId, { action: 'agent.pr', summary: 'Delivery status updated' });
    });
    return { ok: true };
  }
  if (event.action !== 'start') {
    // Resume is handled out-of-band via SendDurableExecutionCallbackSuccess
    // against the suspended callback — there is no separate resume invocation.
    logger.info('ignoring non-start invocation', { action: event.action });
    return { ok: false, reason: 'not_a_start' };
  }

  const meta = await ctx.step('load-meta', async () => {
    const loaded = await store.getExecution(executionId, {
      consistentRead: true,
    });
    // Version behavior in the existing first checkpoint. Old histories have no
    // marker and retain their operation sequence; repair creates a new history.
    // laneWaitPolicyVersion 1: lanes read their integration turn in durable
    // steps (section.js waitForIntegrationTurn).
    // unusedBranchCleanup: the run ends with a branch-cleanup step; older
    // histories have none and replay without it.
    // laneFailurePolicy 'ask': a failed lane stage asks at once whether to retry
    // it; older histories have none and keep halting (section.js runLaneBody).
    // inPlaceReshapeVersion 1: the stage selection is read again after each
    // stage, validation gate and section (adoptReshape).
    return loaded
      ? {
          ...loaded,
          completionPolicyVersion: 1,
          laneWaitPolicyVersion: 1,
          autonomousLoopBackVersion: 1,
          deliveryPolicyVersion: 1,
          ...(typeof deleteUnusedBranches === 'function' ? { unusedBranchCleanup: true } : {}),
          laneFailurePolicy: 'ask',
          inPlaceReshapeVersion: 1,
        }
      : null;
  });
  if (!meta) return { ok: false, reason: 'execution_not_found' };
  const runtimeTarget = resolveRuntimeTarget(meta, RUNTIME_ARN());
  const stopIntentSession = (sessionId) => stopSession(sessionId, runtimeTarget);

  const { projectId, workflowId, workflowVersion, scope } = meta;
  const credentialBinding = executionCredentialBinding(meta);
  // `gatewayGrantId` pins the grant's jti (runStage memoizes it per stage
  // attempt) so a re-driven dispatch re-signs the SAME jti the stage callback
  // later retires. `withGatewayGrant: false` sends a call that uses no
  // execution data (the init-ws-start probe) without a grant, so it leaves no
  // grant to retire.
  const invokeIntentRuntime = async (
    rawPayload,
    runtimeSessionId,
    { policy = null, gatewayGrantId = null, withGatewayGrant = true } = {},
  ) => {
    const gatewayScope =
      withGatewayGrant && typeof deps.issueGatewayGrant === 'function'
        ? gatewayScopeForCommand(rawPayload, {
            projectId,
            intentId: meta.intentId,
            executionId,
            policy,
            engineData: deps.engineData === true,
          })
        : null;
    const payload = gatewayScope
      ? {
          ...rawPayload,
          gatewayGrant: gatewayGrantId
            ? await deps.issueGatewayGrant(gatewayScope, { randomId: () => gatewayGrantId })
            : await deps.issueGatewayGrant(gatewayScope),
        }
      : rawPayload;
    const authMode = commandDefinition(payload.command)?.agentAuth;
    if (!authMode || !credentialBinding || typeof deps.issueAgentCredentialGrant !== 'function') {
      return rawInvokeRuntime(payload, runtimeSessionId, runtimeTarget);
    }
    const { agentCredentialGrant } = await prepareAgentInvocation(
      {
        purpose: authMode,
        projectId,
        executionId,
        credentialBinding,
        runtimeCapabilities: meta.environment,
      },
      {
        issueGrant: deps.issueAgentCredentialGrant,
        readSandbox: async () => meta.agentSandbox ?? DEFAULT_SANDBOX_CONFIG,
      },
    );
    return rawInvokeRuntime(
      {
        ...payload,
        agentCredentialGrant,
      },
      runtimeSessionId,
      runtimeTarget,
    );
  };
  const gitProvider = meta.gitProvider || 'github';
  // Rewind relaunch (docs/v2-steering.md): start the stage loop at this stage
  // instead of the beginning (upstream stages keep their SUCCEEDED rows).
  const startAtStageId = event.startAtStageId ?? null;
  // Ownership token: minted per orchestrator run and stamped on META (see
  // claim-run below). Terminal META writes CAS on it, so a run retired by a
  // cancel/rewind relaunch can never clobber the new run's state.
  let runId = null;
  let orchestratorExpiresAt = null;

  // Map a stored lifecycle event type to the live realtime payload the UI already
  // Append a timeline event AND fan it out live. Both are best-effort telemetry
  // (never break the run; tolerate a store/broadcast mock). Wrapped in a durable
  // step so a replay doesn't re-append — a replayed broadcast is harmless (the UI
  // just refetches). These back the activity feed + drive the live UI: they are
  // how init-ws / failure progress becomes visible to the user. `extra` carries
  // structured attribution (unitSlug, lane state) onto the event row + payload.
  // Parameterized on the durable context so lane child contexts (WP5) emit
  // under their own checkpoint identity.
  const emitEvent = (ctxArg, stepName, type, summary, extra = {}) =>
    ctxArg.step(stepName, async () => {
      try {
        await store.appendEvent?.({
          executionId,
          type,
          actor: 'orchestrator',
          summary,
          ...(extra.unitSlug !== undefined ? { unitSlug: extra.unitSlug } : {}),
          ...(extra.sectionIndex !== undefined ? { sectionIndex: extra.sectionIndex } : {}),
          // Structured evidence, persisted rather than only broadcast. No caller
          // passed either key before, so every existing event row is unchanged.
          ...(extra.stageInstanceId !== undefined
            ? { stageInstanceId: extra.stageInstanceId }
            : {}),
          ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
        });
      } catch {
        /* events are best-effort telemetry */
      }
      try {
        await broadcast?.(intentId, {
          intentId,
          projectId,
          ...livePayloadFor(type, summary),
          ...extra,
        });
      } catch {
        /* live fan-out is best-effort; the stored event + REST refetch are truth */
      }
    });

  // Record FAILED + a human-readable reason + a timeline event, all in idempotent
  // durable steps, so a failure surfaces in the UI (status badge + failureReason
  // banner + activity feed) instead of silently dying at the durable boundary.
  // Guarded by the ownership token: a retired run (cancel/rewind relaunched the
  // intent under a new runId) fails the CAS and exits quietly instead of
  // clobbering the new run's META.
  // A run retires each grant it issues, by jti, when that grant's use ends
  // (runtimeStep below, and runStage for stage grants); its terminal outcome
  // writes no execution-level retirement. That keeps grants issued after the
  // run ended by someone else (a discussion, an artifact-edit derive) valid,
  // and leaves nothing for a /start after FAILED to race.
  const grantRetirement =
    typeof deps.issueGatewayGrant === 'function' && typeof deps.retireGatewayGrant === 'function'
      ? { retireGatewayGrant: deps.retireGatewayGrant, store, executionId }
      : null;

  // A native intent is not run by this stage engine: it has no workflow and no
  // stage plan. Its own loop takes it from here (native.js), before the run is
  // claimed or anything is written, so no step of the stage engine below runs
  // for it. Everything above only defines how a command reaches the runtime.
  if (isNativeExecution(meta)) {
    return runNativeExecution({
      ctx,
      deps,
      meta,
      launch: launchOf(event),
      invokeRuntime: invokeIntentRuntime,
      stopSession: stopIntentSession,
      grantRetirement,
    });
  }

  // One synchronous engine command whose payload carries a Gateway grant: the
  // jti is memoized in its own step (a re-driven invoke re-signs the same jti),
  // the command runs in `stepName`, and once it returns — or throws — the jti
  // is retired, fail-closed with the durable retry strategy. `body(invoke)` is
  // the step body; `invoke` is invokeIntentRuntime pinned to that jti. An
  // exhausted retirement leaves the jti on META and throws, which fails the run.
  const runtimeStep = async (ctxArg, stepName, body, stepOptions) => {
    if (!grantRetirement)
      return ctxArg.step(stepName, () => body(invokeIntentRuntime), stepOptions);
    const gatewayGrantId = await ctxArg.step(`grant-id-sync-${stepName}`, async () => randomUUID());
    const invoke = (payload, session, options = {}) =>
      invokeIntentRuntime(payload, session, { ...options, gatewayGrantId });
    let result;
    let failure = null;
    try {
      result = await ctxArg.step(stepName, () => body(invoke), stepOptions);
    } catch (error) {
      failure = error;
    }
    const retired = await retireGrantDurably(ctxArg, grantRetirement, {
      stepKey: `sync-${stepName}`,
      grant: { grantId: gatewayGrantId, executionId, outcome: failure ? 'error' : 'returned' },
    });
    // An unretired grant takes priority over the command's own error, which
    // best-effort callers would otherwise swallow.
    if (!retired) {
      throw new GatewayGrantRetirementExhaustedError(
        gatewayGrantId,
        failure ? { cause: failure } : {},
      );
    }
    if (failure) throw failure;
    return result;
  };

  // End-of-run cleanup (lambda/shared/intent-branch-cleanup.js). Only
  // histories that pinned `unusedBranchCleanup` in load-meta take this step.
  const cleanUpUnusedBranches = async (stepName) => {
    if (!meta.unusedBranchCleanup || typeof deleteUnusedBranches !== 'function') return;
    await ctx.step(stepName, () =>
      cleanUpEndedRun({
        store,
        broadcast,
        deleteUnusedBranches,
        ids: { executionId, intentId, projectId },
        runId,
        statuses: ['SUCCEEDED', 'FAILED'],
      }),
    );
  };

  const fail = async (reason, detail, structuredFailure = null) => {
    const message = detail ? `${reason}: ${detail}` : reason;
    const failure = {
      code: structuredFailure?.code ?? reason,
      message: structuredFailure?.message ?? detail ?? reason,
    };
    // The ownership verdict is the STEP RESULT (not a closure flag) so a durable
    // replay — which skips the memoized step body — still sees it.
    const owned = await ctx.step(`fail-${reason}`, async () => {
      try {
        await store.updateExecution({
          executionId,
          projectId,
          status: 'FAILED',
          startedAt: meta.startedAt,
          completedAt: nowIso(),
          failureReason: message,
          failure,
          pendingHumanTaskId: null,
          ...(runId ? { ifOrchestratorRunId: runId } : {}),
        });
        return true;
      } catch (e) {
        if (e?.name === 'ConditionalCheckFailedException') return false;
        throw e;
      }
    });
    if (!owned) {
      logger.info('retired run skipped terminal write', { reason });
      return { ok: false, reason: 'retired', supersededBy: 'relaunch' };
    }
    await emitEvent(ctx, `fail-event-${reason}`, 'v2.execution.failed', message);
    await cleanUpUnusedBranches(`branch-cleanup-${reason}`);
    return { ok: false, reason, detail };
  };

  try {
    // Claim the run: stamp this run's ownership token on META before any other
    // write. A later relaunch (rewind/cancel+start) overwrites it; this run's
    // terminal writes then fail their CAS and exit quietly.
    const claim = await ctx.step('mint-run-id', async () => {
      const token = `run-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const startedAt = nowIso();
      const expiresAt = new Date(
        Date.parse(startedAt) + DURABLE_EXECUTION_TIMEOUT_SECONDS() * 1000,
      ).toISOString();
      const updated = await store.updateExecution({
        executionId,
        orchestratorRunId: token,
        orchestratorStartedAt: startedAt,
        orchestratorExpiresAt: expiresAt,
      });
      return {
        runId: updated?.orchestratorRunId ?? token,
        orchestratorExpiresAt: updated?.orchestratorExpiresAt ?? expiresAt,
        // Replay gate for the workspace initialization shape (see
        // initWorkspace). Memoized with the claim, so a run that checkpointed
        // before this field existed replays the legacy `init-ws` step.
        initWsMode: INIT_WS_MODE_CALLBACK,
      };
    });
    runId = claim.runId;
    orchestratorExpiresAt = claim.orchestratorExpiresAt;
    // A cancel/rewind/recompose/repair may have just retired this execution's
    // grants up to the current second. The claim above
    // replaced the run id, so no older writer can move that retirement later;
    // wait until this clock — the one that stamps `iat` — is past it, so this
    // run's first grant is not born retired. A failed read only risks such a
    // grant being refused (consumers fail closed), so the run proceeds.
    if (
      typeof deps.issueGatewayGrant === 'function' &&
      typeof deps.awaitGrantIssuance === 'function'
    ) {
      await ctx.step('await-grant-retirement', async () => {
        try {
          const { retiredAt, waitedMs, bounded } = await deps.awaitGrantIssuance(executionId);
          if (bounded) {
            logger.warn('gateway execution retirement is ahead of this clock', {
              retiredAt,
              waitedMs,
            });
          }
          return { waitedMs };
        } catch (error) {
          logger.warn('gateway execution retirement could not be read', {
            code: 'GATEWAY_GRANT_RETIREMENT_UNAVAILABLE',
            error: error?.name ?? 'Error',
          });
          return { waitedMs: 0 };
        }
      });
    }
    // init-ws — clone repos, create the Neptune Intent anchor, seed RUNNING state.
    // Idempotent in the runtime (ConditionalCheckFailed → already initialized), so
    // a replay of this step is safe.
    const gitAuthor =
      meta.starterName && meta.starterEmail
        ? { name: meta.starterName, email: meta.starterEmail }
        : null;
    const sessionId = sessionIdFor(intentId);
    const publishCheckpoint = async (stepName, sourceStageInstanceId = null) => {
      const result = await runtimeStep(ctx, stepName, async (invoke) => {
        try {
          return await invoke(
            {
              command: 'create-workflow-checkpoint',
              projectId,
              intentId,
              executionId,
              orchestratorRunId: runId,
              sourceStageInstanceId,
            },
            sessionId,
          );
        } catch (error) {
          logger.error('create-workflow-checkpoint failed', {
            stepName,
            sourceStageInstanceId,
            error: error?.message,
          });
          return { ok: false, reason: 'checkpoint_failed', detail: error.message };
        }
      });
      if (!result || result.ok === false) {
        await emitEvent(
          ctx,
          `${stepName}-failed`,
          'v2.checkpoint.failed',
          `Workflow checkpoint was not updated: ${result?.detail ?? result?.reason ?? 'no response'}`,
        );
      }
      return result;
    };
    await emitEvent(
      ctx,
      'init-ws-start',
      'v2.workspace.initializing',
      `Initializing workspace (${(meta.repos ?? []).length} repo(s))…`,
    );
    const initResult = await initWorkspace(ctx, invokeIntentRuntime, {
      mode: claim.initWsMode ?? null,
      runtimeStep,
      grantRetirement,
      sessionId,
      orchestratorRunId: runId,
      stopIntentSession,
      initPayload: {
        projectId,
        intentId,
        executionId,
        repos: meta.repos ?? [],
        branch: meta.branch,
        baseBranch: meta.baseBranch,
        baseBranches: meta.baseBranches,
        gitProvider,
        repoProviders: meta.repoProviders ?? null,
        sparseCheckout: meta.sparseCheckout ?? null,
        ...(gitAuthor ? { gitAuthor } : {}),
        title: meta.title,
        prompt: meta.prompt,
        workflowId,
        workflowVersion,
        scope,
        startedBy: meta.startedBy,
        attachments: meta.attachments ?? [],
      },
    });
    // The runtime returns {ok:false, reason} on checkout / vertex / seed failure;
    // it does NOT throw. Detect it here or the run would march on into stages
    // against an un-initialized workspace.
    if (initResult && initResult.ok === false) {
      return await fail('init_ws_failed', initResult.reason ?? initResult.detail);
    }
    await emitEvent(ctx, 'init-ws-done', 'v2.workspace.initialized', 'Workspace ready');

    await ctx.step('mark-running', () =>
      store.updateExecution({
        executionId,
        projectId,
        status: 'RUNNING',
        fromStatus: 'CREATED',
        startedAt: meta.startedAt,
        ifOrchestratorRunId: runId,
        gateAttachmentsRunId: initResult?.gateAttachments === true ? runId : null,
        ...(meta.inPlaceReshapeVersion >= 1 ? { reshapeRunId: runId } : {}),
      }),
    );
    // Flip the live status badge to RUNNING (the stage-level broadcasts come from
    // the runtime; this is the execution-level transition the orchestrator owns).
    await ctx.step('broadcast-running', async () => {
      try {
        await broadcast?.(intentId, {
          intentId,
          projectId,
          action: 'agent.execution',
          status: 'RUNNING',
        });
      } catch {
        /* live fan-out is best-effort */
      }
    });
    await publishCheckpoint('checkpoint-initial');

    // Resolve the ordered stage list once (pure read of pinned block metadata).
    // The per-intent skip overlay snapshotted at create rides along — every
    // recompute of this intent's plan (create check, this walk, rewinds, the
    // container's stage resolution) applies the same overlay or plans drift.
    let intentSkipIds = Array.isArray(meta.skipStageIds) ? meta.skipStageIds : [];
    // A construction autonomy grant is written at create, so it is already on this
    // snapshot, or by a `grant-autonomy` answer earlier in this run, which sets
    // this flag. A gate reads the grant only when one of the two happened.
    let constructionGrantPossible = meta.constructionGateAutonomy === 'autonomous';
    // Per-intent composed EXECUTE/SKIP grid (Adaptive Workflows): pinned on
    // META at create/start and threaded into every plan recompute exactly like
    // the skip overlay — the grid, not the scope name, is the projection.
    let composedGrid =
      meta.composedGrid && typeof meta.composedGrid === 'object' ? meta.composedGrid : null;
    // META as the plan projection reads it; an in-place reshape replaces its
    // stage selection.
    let projectionMeta = meta;
    // Gate-time skips ("skip to stage X", stage-skip.js) accumulate here as
    // the walk progresses (and are re-seeded from prior-run SKIPPED rows on a
    // rewind); together with the intent-level overlay they ride every
    // run-stage dispatch so the container resolves the SAME plan (downstream
    // prompts mark the skipped producers' artifacts expectedAbsent). Replay-
    // deterministic: the list is rebuilt from the same memoized gate answers.
    const dynamicSkipIds = [];
    let planResult = await ctx.step('load-plan', () =>
      loadPlan({
        workflowId,
        workflowVersion,
        // ONE projection contract with the intents API and the container (see
        // shared/intent-methodology.js): the scope, the skip overlay, the grid
        // and the per-intent AI-DLC settings all come from the same list, so a
        // recorded setting cannot be validated at create and then dropped here.
        ...planProjectionOptions(meta, {
          scope,
          ...(intentSkipIds.length ? { skipStageIds: intentSkipIds } : {}),
          ...(composedGrid ? { composedGrid } : {}),
        }),
        ...intentMethodologyOptions(meta, { s3, bucket: ARTIFACTS_BUCKET }),
      }),
    );
    if (!planResult.valid || !planResult.plan) {
      const out = await fail('plan_invalid', JSON.stringify(planResult.errors ?? []));
      return { ...out, errors: planResult.errors };
    }
    // Non-fatal scope-shortcut warnings (inputs whose producer is out of scope,
    // sections degraded to once-per-workflow) — visible on the timeline so a
    // degraded lean-scope run is attributable, never a blocker.
    if (planResult.warnings?.length) {
      await emitEvent(
        ctx,
        'plan-warnings',
        'v2.plan.warnings',
        `Plan resolved with ${planResult.warnings.length} scope warning(s): ${[
          ...new Set(planResult.warnings.map((w) => w.code)),
        ].join(', ')}`,
      );
    }

    let stages = planResult.plan.stages;
    // Instance-id namespace: exposed by the plan so per-unit instance ids here
    // match the ones run-stage computes (defensive fallback for stubbed plans).
    const namespace = planResult.plan.namespace ?? `${workflowId}@${workflowVersion}`;

    // Intent-level skips (deselected at create): write their SKIPPED audit rows
    // once so the timeline shows a deliberate skip, not a missing stage. The
    // rows are guarded per stage — a rewind relaunch re-walks this and must not
    // re-emit the event for a row that is already SKIPPED.
    for (const skipped of planResult.plan.skippedStages ?? []) {
      const marked = await ctx.step(`skip-intent-${skipped.stageId}`, async () => {
        try {
          const row = await store.getStage(executionId, skipped.stageInstanceId).catch(() => null);
          if (row?.state === 'SKIPPED') return false;
          await store.putStage({
            executionId,
            stageInstanceId: skipped.stageInstanceId,
            stageId: skipped.stageId,
            phase: skipped.phase ?? null,
            state: 'SKIPPED',
          });
          return true;
        } catch {
          return false; // the SKIPPED row is audit; never break the run over it
        }
      });
      if (marked) {
        await emitEvent(
          ctx,
          `skip-intent-event-${skipped.stageId}`,
          'v2.stage.skipped',
          `Stage ${skipped.stageId} skipped (deselected when the intent was created)`,
        );
      }
    }
    // Rewind relaunch: slice the loop to start at the rewound stage. Upstream
    // stages must hold SUCCEEDED rows from the prior run — a rewind past a
    // never-completed stage would run against missing upstream artifacts.
    let runStages = stages;
    if (startAtStageId) {
      const idx = stages.findIndex((s) => s.stageId === startAtStageId);
      if (idx < 0) {
        const out = await fail('rewind_stage_not_found', startAtStageId);
        return out;
      }
      const upstreamCheck = await ctx.step('rewind-upstream-check', async () => {
        // A `forEach: unit-of-work` upstream stage has one instance PER UNIT
        // (docs/v2-parallel.md WP4) — every lane's instance must be terminal
        // (SUCCEEDED, or SKIPPED per the approved skip matrix).
        // Linear upstream stages that hold a SKIPPED row (gate-time "skip to
        // stage X" from a prior run) are collected so the relaunch re-seeds
        // its dispatch overlay — downstream prompts must keep treating their
        // absent artifacts as by-design.
        const skippedUpstream = [];
        let unitSlugs = null; // lazy — only needed when a section precedes the rewind point
        for (const s of stages.slice(0, idx)) {
          if (s.parallelSection != null) {
            if (unitSlugs === null) {
              const up = await store.getUnitPlan?.(executionId).catch(() => null);
              unitSlugs = (up?.units ?? []).map((u) => u.slug);
              if (unitSlugs.length === 0) return { incomplete: s.stageId }; // section ran without a promoted plan → incomplete
            }
            for (const slug of unitSlugs) {
              const row = await store
                .getStage(
                  executionId,
                  planStageInstanceId(namespace, s.stageId, slug, s.parallelSection),
                )
                .catch(() => null);
              if (!row || (row.state !== 'SUCCEEDED' && row.state !== 'SKIPPED'))
                return { incomplete: `${s.stageId} [unit ${slug}]` };
            }
            continue;
          }
          const row = await store.getStage(executionId, s.stageInstanceId).catch(() => null);
          // SKIPPED is terminal for upstream completeness too: a stage skipped
          // at a validation gate ("skip to stage X") deliberately produced
          // nothing — rewinding past it must not demand a SUCCEEDED row it was
          // never meant to have. (Same rule the per-unit branch above applies.)
          if (!row || (row.state !== 'SUCCEEDED' && row.state !== 'SKIPPED'))
            return { incomplete: s.stageId };
          if (row.state === 'SKIPPED') skippedUpstream.push(s.stageId);
        }
        return { incomplete: null, skippedUpstream };
      });
      if (upstreamCheck?.incomplete) {
        return await fail('rewind_upstream_incomplete', upstreamCheck.incomplete);
      }
      for (const id of upstreamCheck?.skippedUpstream ?? []) {
        if (!intentSkipIds.includes(id) && !dynamicSkipIds.includes(id)) dynamicSkipIds.push(id);
      }
      runStages = stages.slice(idx);
    }
    // Per-CLI model selection was snapshotted onto META at create (intents lambda
    // reads the project vertex; the orchestrator is not VPC-attached for Neptune).
    // run-stage applies cliModels[cli] as the authoritative model knob.
    const cliModels = meta.cliModels ?? null;
    // Tier-model config (merged project-over-global, snapshotted alongside):
    // maps each agent's tier to a model per CLI + the fallback/quorum rows.
    const tierModels = meta.tierModels ?? null;
    // Conversation language (#784), pinned on META while the intent was a DRAFT.
    // Forwarded from this consistent read like the model settings, so every
    // attempt states it, resume legs included, and a failed runtime read can
    // never silently drop it.
    const conversationLanguage = meta.conversationLanguage ?? null;
    // The project's explicitly selected agent CLI; forwarded to run-stage as
    // `requestedCli` so the run uses the chosen CLI (selection depends on which
    // CLI is authed). null = let run-stage pick the first installed CLI.
    const requestedCli = meta.agentCli ?? null;
    // Custom MCP servers + custom agent rules snapshotted onto META at create.
    // MCP servers are carried as TWO SEPARATE tier maps (global + project),
    // holding only `${VAR}` references — the runtime resolves each tier's secrets
    // against its own SSM prefix and merges only AFTER resolution. Forwarded to
    // run-stage as `mcpServersByTier`. Back-compat: an OLD row carries a single
    // merged `customMcpServers` map (secrets inline) — treat it as the project
    // tier so it still resolves (its refs, if any, are legacy inline literals).
    const mcpServersByTier =
      meta.mcpServersByTier ??
      (meta.customMcpServers ? { global: {}, project: meta.customMcpServers } : null);
    const customRules = meta.customRules ?? null;
    // Lane sync policy (shared/lane-sync-policy.js), snapshotted onto META at
    // create; run-stage applies it to unit lanes. null = none.
    const laneSyncPolicy = meta.laneSyncPolicy ?? null;
    const attachments = Array.isArray(meta.attachments) ? meta.attachments : [];
    // Derive-time graph enrichment mode ('off'|'llm'), snapshotted onto META at
    // create from the Admin SSM setting; forwarded in the derive-artifacts
    // payload so the container needs no redeploy (and no SSM read) to honour it.
    const deriveEnrichment = meta.deriveEnrichment === 'llm' ? 'llm' : 'off';
    // Seconds a parked stage's warm microVM lingers before release (D1).
    const parkReleaseSeconds = meta.parkReleaseSeconds ?? null;

    // Clone inputs so run-stage can self-heal a wiped source checkout. These are
    // references only; AgentCore asks the credential broker at each git network
    // operation.
    const cloneInputs = {
      repos: meta.repos ?? [],
      branch: meta.branch,
      baseBranch: meta.baseBranch,
      baseBranches: meta.baseBranches,
      gitProvider,
      repoProviders: meta.repoProviders ?? null,
      sparseCheckout: meta.sparseCheckout ?? null,
      ...(gitAuthor ? { gitAuthor } : {}),
    };

    // ── One stage instance through its park loop (D3) ─────────────────────
    // Parameterized for unit lanes (docs/v2-parallel.md WP4/WP5):
    //   ctxArg       — the durable context to run under (a lane's child
    //                  context, or the root ctx for once-per-workflow stages)
    //   unitSlug     — null = once-per-workflow; set = one lane's instance
    //   sessionId    — the AgentCore session the stage dispatches to (a lane's
    //                  own session, or the intent session)
    //   cloneInputs  — branch inputs (a lane's unit branch, or the intent's)
    //   suffix       — durable-identity suffix for halt-and-ask / validation rounds
    //   initialResumeFrom — answered gate id to inject into the first attempt
    //   retry        — the failure and guidance a lane retry hands the first
    //                  attempt (section.js askLaneRetry; run-stage `retry`)
    // Every durable identity (callback names, step names) carries the unit
    // dimension + suffix so lanes and rounds never collide. Outcomes (the
    // caller owns terminal META writes + lane bookkeeping):
    //   { state:'SUCCEEDED' }
    //   { state:'FAILED', reason }        — stage verdict was FAILED
    //   { state:'TERMINAL', value }       — already-handled terminal handler
    //                                       return (retired / parked_without_gate)
    const executeStage = async (ctxArg, stage, opts = {}) => {
      const {
        unitSlug = null,
        sectionIndex = null,
        sessionId: stageSessionId = sessionId,
        cloneInputs: stageCloneInputs = cloneInputs,
        suffix = '',
        initialResumeFrom = null,
        retry = null,
        reviewFeedback = null,
        validationRound = 0,
        validationGateId = null,
      } = opts;
      const label = `${unitSlug ? `${stage.stageId}-u-${unitSlug}` : stage.stageId}${suffix}`;
      const allSkipIds = [...intentSkipIds, ...dynamicSkipIds];
      const stageOpts = {
        stage,
        unitSlug,
        sectionIndex,
        stageInstanceId: unitSlug
          ? planStageInstanceId(namespace, stage.stageId, unitSlug, sectionIndex)
          : (stage.stageInstanceId ??
            planStageInstanceId(namespace, stage.stageId, unitSlug, sectionIndex)),
        store,
        suffix,
        retireGatewayGrant:
          typeof deps.issueGatewayGrant === 'function' &&
          typeof deps.retireGatewayGrant === 'function'
            ? deps.retireGatewayGrant
            : null,
        ids: { projectId, intentId, executionId, orchestratorRunId: runId },
        workflowId,
        workflowVersion,
        ...(meta.aidlcRepoRef ? { aidlcRepoRef: meta.aidlcRepoRef } : {}),
        ...(meta.methodologyPins ? { methodologyPins: meta.methodologyPins } : {}),
        ...(meta.methodologyRelease ? { methodologyRelease: meta.methodologyRelease } : {}),
        // The container resolves its OWN plan, so the WHOLE projection rides
        // the dispatch — built from the same shared contract the walk and the
        // intents API use (shared/intent-methodology.js), not from a parallel
        // argument list. That list is how the base scope of a customized run,
        // and the settings before it, reached the walk and missed the stage.
        ...planProjectionOptions(projectionMeta, {
          scope,
          ...(allSkipIds.length ? { skipStageIds: allSkipIds } : {}),
          ...(composedGrid ? { composedGrid } : {}),
        }),
        cliModels,
        tierModels,
        conversationLanguage,
        requestedCli,
        mcpServersByTier,
        customRules,
        laneSyncPolicy,
        attachments,
        sessionId: stageSessionId,
        cloneInputs: stageCloneInputs,
        reviewFeedback,
        validationRound,
        // The gate whose "Request changes" opened this revision. Carried on EVERY
        // leg of the revision, including the ones resumed from a checkpoint or a
        // question, so the container never has to infer the feedback from the gate
        // it happens to be resuming.
        validationGateId,
      };
      let result = await runStage(ctxArg, invokeIntentRuntime, {
        ...stageOpts,
        resumeFrom: initialResumeFrom,
        ...(retry ? { retry } : {}),
      });

      // Park loop (D3): the stage may open more than one gate across resumes. Each
      // WAITING_FOR_HUMAN suspends on a durable callback until the gate is answered.
      while (result?.state === 'WAITING_FOR_HUMAN') {
        const fresh = await ctxArg.step(`gate-${label}-${result.humanTaskId ?? 'pending'}`, () =>
          store.getExecution(executionId),
        );
        // Parallel lanes (WP5): META's single pendingHumanTaskId pointer can
        // belong to ANOTHER lane — trust the stage's own verdict first.
        const humanTaskId = result.humanTaskId ?? fresh?.pendingHumanTaskId;
        if (!humanTaskId) {
          return { state: 'TERMINAL', value: await fail('parked_without_gate', label) };
        }

        const deadline = await ctxArg.step(`gate-deadline-${humanTaskId}`, async () => {
          const current = await store.getExecution(executionId);
          const expiresAt = current?.orchestratorExpiresAt ?? orchestratorExpiresAt;
          const expiryMs = Date.parse(expiresAt ?? '');
          const marginMs = DURABLE_GATE_DEADLINE_MARGIN_SECONDS() * 1000;
          return {
            expiresAt,
            tooClose:
              Number.isFinite(expiryMs) &&
              Date.now() >= expiryMs - (Number.isFinite(marginMs) ? marginMs : 300000),
          };
        });
        if (deadline.tooClose) {
          await ctxArg.step(`supersede-deadline-gate-${humanTaskId}`, () =>
            store.supersedeHumanTask({
              executionId,
              humanTaskId,
              supersededBy: 'durable_deadline_expired',
            }),
          );
          return {
            state: 'TERMINAL',
            value: await fail(
              'durable_deadline_expired',
              `refusing to wait on gate ${humanTaskId}; durable execution expires at ${deadline.expiresAt}`,
            ),
          };
        }

        // Create a durable callback and stamp it on the gate so the answer path
        // can resume THIS execution. Then suspend (zero compute) until answered.
        const [callbackPromise, callbackId] = await ctxArg.createCallback(`await-${humanTaskId}`);
        const expectedStageInstanceId = result.stageInstanceId ?? stage.stageInstanceId ?? null;
        const expectedCallbackOwner = `stage:${expectedStageInstanceId ?? label}`;
        const callbackBound = await ctxArg.step(`bind-callback-${humanTaskId}`, () =>
          bindGateCallback(store, {
            executionId,
            humanTaskId,
            callbackId,
            stageInstanceId: expectedStageInstanceId,
            callbackOwner: expectedCallbackOwner,
            unitSlug,
            sectionIndex,
          }),
        );
        let answeredEarly = false;
        if (!callbackBound) {
          // bindGateCallback returns an answered gate owned by this stage, so a
          // current bind is null only on a real conflict. Deployed versions
          // checkpointed null for an answer that won the pending-only bind and
          // then recorded this step; replaying those runs must find the same
          // step name at the same position.
          const gateAfterBindFailure = await ctxArg.step(
            `gate-after-bind-failure-${humanTaskId}`,
            () => store.getHumanTask(executionId, humanTaskId, { consistentRead: true }),
          );
          if (gateAfterBindFailure?.status === 'superseded') {
            logger.info('run retired before gate callback bind', { humanTaskId });
            return {
              state: 'TERMINAL',
              value: { ok: false, reason: 'retired', intentId, humanTaskId },
            };
          }
          answeredEarly = ownsAnsweredGate(gateAfterBindFailure, {
            callbackId,
            callbackOwner: expectedCallbackOwner,
            stageInstanceId: expectedStageInstanceId,
            unitSlug,
            sectionIndex,
          });
          if (!answeredEarly) {
            return {
              state: 'TERMINAL',
              value: await fail(
                'gate_callback_conflict',
                `gate ${humanTaskId} is already bound to a different stage callback`,
              ),
            };
          }
        }

        // Answer/bind race (field incident): a fast human can answer in the
        // window between the runtime parking the stage and the bind above —
        // the answer endpoint found NO callbackId to complete, so nothing
        // would wake this run until the park-release timer fired (a full
        // parkReleaseSeconds stall the human reads as "my answer was
        // ignored"). Re-read AFTER binding: an already-answered gate skips
        // the wait entirely and resumes now.
        if (callbackBound) {
          answeredEarly = await ctxArg.step(`gate-answered-early-${humanTaskId}`, async () => {
            const gate = await store.getHumanTask(executionId, humanTaskId, {
              consistentRead: true,
            });
            const answered = isHumanTaskAnswerStatus(gate?.status) || gate?.status === 'superseded';
            // A human is needed: the notification event of the outbound feed,
            // and the notice that gives the people who may answer their
            // notification. Inside this step, so the step sequence is unchanged
            // and a replayed history doesn't publish. Neither throws; each does
            // nothing without its bus.
            if (!answered) {
              await Promise.all([
                notifyGatePending(store, {
                  projectId,
                  intentId,
                  executionId,
                  humanTaskId,
                  stage: label,
                  gate,
                  meta: fresh ?? undefined,
                }),
                publishGatePendingNotice({ projectId, intentId, executionId, humanTaskId }),
              ]);
            }
            return answered;
          });
        }
        if (!answeredEarly) {
          // D1 release-on-park: if no human answers within parkReleaseSeconds, free
          // the warm microVM compute (StopRuntimeSession) while we keep waiting —
          // for a lane, ITS OWN session is released, never a sibling's. Resume
          // re-mounts the persistent session storage, so the parked CLI
          // conversation is not lost. parkReleaseSeconds <= 0 stops immediately;
          // null skips release (wait on the callback alone).
          if (Number.isFinite(parkReleaseSeconds) && parkReleaseSeconds >= 0) {
            // Race the human answer (callbackPromise) against the release deadline
            // (a durable wait). Both are DurablePromises so race is replay-safe. The
            // wait resolves to void; if the callback hasn't resolved by then the gate
            // is still pending — re-read to disambiguate the winner deterministically.
            await ctxArg.promise.race(`park-${humanTaskId}`, [
              callbackPromise,
              ctxArg.wait(`release-timer-${humanTaskId}`, { seconds: parkReleaseSeconds }),
            ]);
            const stillPending = await ctxArg.step(`gate-status-${humanTaskId}`, async () => {
              const gate = await store.getHumanTask(executionId, humanTaskId, {
                consistentRead: true,
              });
              return gate?.status === 'pending';
            });
            if (stillPending) {
              await ctxArg.step(`release-${humanTaskId}`, () => stopIntentSession(stageSessionId));
              await callbackPromise; // keep waiting; resume re-mounts persistent storage
            }
          } else {
            await callbackPromise; // resolved by SendDurableExecutionCallbackSuccess
          }
        }

        // Retired while parked? Cancel/rewind supersedes the pending gate and
        // wakes this callback with a cancel sentinel. The cancel/rewind path owns
        // META from here — exit WITHOUT any further write (docs/v2-steering.md).
        // An early answer's unused callback is released in this same step, so
        // the operation sequence of runs in progress is unchanged.
        const gateAfter = await ctxArg.step(`gate-after-${humanTaskId}`, async () => {
          const gate = await store.getHumanTask(executionId, humanTaskId, {
            consistentRead: true,
          });
          if (answeredEarly) {
            await releaseUnusedGateCallback(releaseCallback, {
              gate,
              callbackId,
              humanTaskId,
              logger,
            });
          }
          return gate;
        });
        if (gateAfter?.status === 'superseded') {
          logger.info('run retired while parked', { humanTaskId });
          return {
            state: 'TERMINAL',
            value: { ok: false, reason: 'retired', intentId, humanTaskId },
          };
        }
        // The gate may be ANSWERED yet the run retired anyway: a rewind/retry
        // relaunches under a NEW orchestratorRunId without superseding
        // already-answered gates. Without this ownership check the retired run
        // dispatched a resume against stage rows the rewind had just reset
        // (wiped CLI session → resume_no_session, and a stale FAILED write
        // over the fresh row — field incident). Verify we still own the run
        // BEFORE dispatching anything.
        const ownerRunId = await ctxArg.step(`run-owner-${humanTaskId}`, async () => {
          const currentMeta = await store.getExecution(executionId, { consistentRead: true });
          return currentMeta?.orchestratorRunId ?? null;
        });
        if (runId && ownerRunId && ownerRunId !== runId) {
          logger.info('run retired while parked (ownership lost)', {
            humanTaskId,
          });
          return {
            state: 'TERMINAL',
            value: { ok: false, reason: 'retired', intentId, humanTaskId },
          };
        }

        // Credential resolution only permits active executions. Unpark META
        // before AgentCore restores a released session's workspace, otherwise
        // the re-clone is rejected while the execution still reads WAITING.
        const ownedUnpark = await ctxArg.step(`gate-unpark-${humanTaskId}`, () =>
          unparkGate(store, { executionId, humanTaskId, runId, unitSlug }),
        );
        if (!ownedUnpark) {
          logger.info('run retired while unparking gate', { humanTaskId });
          return {
            state: 'TERMINAL',
            value: { ok: false, reason: 'retired', intentId, humanTaskId },
          };
        }

        result = await runStage(ctxArg, invokeIntentRuntime, {
          ...stageOpts,
          resumeFrom: humanTaskId,
        });
      }

      if (result?.reason === 'retired') {
        return { state: 'TERMINAL', value: { ok: false, reason: 'retired', intentId } };
      }
      if (result?.state === 'FAILED') {
        return {
          state: 'FAILED',
          reason: result?.reason ?? '',
          detail: result?.detail ?? null,
          result,
        };
      }
      return { state: 'SUCCEEDED', result };
    };

    // ── Parallel sections (docs/v2-parallel.md WP5) ────────────────────────
    // Skeleton-solo → skeleton gate → autonomy ladder → wavefront (or gated
    // batch barriers) over the promoted UNITPLAN, per-lane sessions/branches,
    // serialized merge-back, halt-and-ask on failure. See section.js.
    const sectionToolkit = {
      ctx,
      store,
      invokeRuntime: invokeIntentRuntime,
      runtimeStep,
      stopSession: stopIntentSession,
      broadcast,
      releaseCallback,
      emitEvent,
      fail,
      executeStage,
      publishCheckpoint,
      ids: { projectId, intentId, executionId },
      runId: null, // stamped below once minted
      completionPolicyVersion: meta.completionPolicyVersion ?? 0,
      laneWaitPolicyVersion: meta.laneWaitPolicyVersion ?? 0,
      laneFailurePolicy: meta.laneFailurePolicy === 'ask' ? 'ask' : 'halt',
      intentBranch: meta.branch,
      cloneBase: {
        repos: meta.repos ?? [],
        baseBranch: meta.baseBranch,
        baseBranches: meta.baseBranches,
        gitProvider,
        repoProviders: meta.repoProviders ?? null,
        sparseCheckout: meta.sparseCheckout ?? null,
        ...(gitAuthor ? { gitAuthor } : {}),
      },
      intentSessionId: sessionId,
      maxParallelUnits: meta.maxParallelUnits ?? 0,
      requestedCli,
      cliModels,
      tierModels,
      attachments,
      deriveEnrichment,
      prStrategy: meta.prStrategy ?? 'intent-pr',
      unitPrProvider,
      applicationUrl,
      stageInstanceIdFor: (stageId, slug, sectionIndex = null) =>
        planStageInstanceId(namespace, stageId, slug, sectionIndex),
    };
    sectionToolkit.runId = runId;

    // ── The plan walk: alternating once-per-workflow segments and parallel
    // sections (docs/v2-parallel.md A2; detection is structural via forEach).
    let segments = planSegments(runStages);

    // Take over a stage selection that was changed while the run was parked
    // (shared/in-place-reshape.js). Called where a gate may just have closed:
    // the API writes a selection only while the run is parked, so nothing can
    // change it between two calls. Returns the walk's position in the new plan,
    // null when nothing changed, or the run's terminal value.
    let reshapeId = meta.reshapeId ?? null;
    const adoptReshape = async (stepName, stageId) => {
      if (!(meta.inPlaceReshapeVersion >= 1)) return null;
      const reshaped = await ctx.step(stepName, async () => {
        const current = await store.getExecution(executionId, { consistentRead: true });
        // A run that no longer owns the execution is retired where it next
        // checks its ownership.
        if (
          !current ||
          (current.reshapeId ?? null) === reshapeId ||
          current.orchestratorRunId !== runId
        ) {
          return null;
        }
        const selection = {
          skipStageIds: current.skipStageIds ?? null,
          composedGrid: current.composedGrid ?? null,
        };
        return {
          reshapeId: current.reshapeId,
          selection,
          planResult: await loadPlan({
            workflowId,
            workflowVersion,
            ...planProjectionOptions({ ...meta, ...selection }, { scope }),
            ...intentMethodologyOptions(meta, { s3, bucket: ARTIFACTS_BUCKET }),
          }),
        };
      });
      if (!reshaped) return null;
      const position =
        reshaped.planResult.valid && reshaped.planResult.plan
          ? walkPosition({
              stages: reshaped.planResult.plan.stages,
              firstStageId: runStages[0].stageId,
              stageId,
            })
          : null;
      if (!position) {
        return {
          terminal: await fail(
            'reshape_invalid',
            JSON.stringify(reshaped.planResult.errors ?? [`"${stageId}" is not in the plan`]),
          ),
        };
      }
      reshapeId = reshaped.reshapeId;
      planResult = reshaped.planResult;
      stages = planResult.plan.stages;
      projectionMeta = { ...meta, ...reshaped.selection };
      composedGrid = reshaped.selection.composedGrid;
      intentSkipIds = reshaped.selection.skipStageIds ?? [];
      ({ runStages, segments } = position);
      // The plan resolver refuses a skip of a stage that is not in the grid.
      const planned = new Set(stages.map((s) => s.stageId));
      const stillPlanned = dynamicSkipIds.filter((id) => planned.has(id));
      dynamicSkipIds.splice(0, dynamicSkipIds.length, ...stillPlanned);
      return position;
    };

    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      let segment = segments[segIdx];
      if (segment.kind === 'section') {
        const sectionOut = await runParallelSection(segment, sectionToolkit);
        if (sectionOut) return sectionOut;
        const reshaped = await adoptReshape(
          `reshape-section-${segment.index}`,
          segment.stages.at(-1).stageId,
        );
        if (reshaped?.terminal) return reshaped.terminal;
        if (reshaped) ({ segIdx, segment } = reshaped);
        await publishCheckpoint(`checkpoint-section-${segment.index}`);
        continue;
      }
      // The parallel section (if any) that consumes this segment's unit DAG:
      // its validation gate doubles as the FAN-OUT approval (A2 rules 2/7/8) —
      // one gate approves the artifact AND the fan-out decisions, instead of a
      // second engine gate at section start.
      let nextSection = segments.slice(segIdx + 1).find((s) => s.kind === 'section') ?? null;
      // How many Build-and-Test loop-backs this segment has taken.
      // A backward jump RE-VISITS stages, and every durable step name in this walk
      // is memoized by name — so without this token the second pass of a revisited
      // stage would replay the first pass's memoized results instead of running.
      // It is 0 on every run that never loops back, which is what keeps all of
      // those step names, gate ids and checkpoint names byte-identical.
      let loopBackPass = 0;
      // The loop-back gate the target stage re-runs with (see the jump below).
      let loopBackResumeFrom = null;
      for (let stageIdx = 0; stageIdx < segment.stages.length; stageIdx += 1) {
        const stage = segment.stages[stageIdx];
        // A stage deselected by an earlier gate's recompose delta is passed
        // over here — its SKIPPED row + timeline event were written when the
        // flip was approved. Replay-deterministic: dynamicSkipIds is rebuilt
        // from the same memoized gate answers on every replay.
        if (dynamicSkipIds.includes(stage.stageId)) continue;
        // Gate-time "skip to stage X" (stage-skip.js, upstream stage-protocol
        // §0.5): set by an approved validation answer below, applied after the
        // stage's post-hooks — intermediates get SKIPPED rows, the TARGET
        // stage runs its full ritual.
        let skipToIndex = null;
        // Gate-time recompose delta ({ recompose: { skip: [...] } } riding the
        // approve answer): an ARBITRARY set of later, once-per-workflow,
        // CONDITIONAL stages to deselect — validated below, applied after the
        // post-hooks alongside skipTo.
        let recomposeSkips = [];
        // Gate-time "loop back to the code-generation stage": set
        // by an approved `loop-back` answer below, applied after the stage's
        // post-hooks — the BACKWARD twin of skipToIndex. Null on every run that
        // does not offer it, which is every run without a resolved release
        // policy.
        let jumpBackIndex = null;
        const outputArtifactTypes = (stage.outputArtifacts ?? [])
          .map((o) => o.artifact ?? o)
          .filter(Boolean);
        // Unit DAG promotion trigger (docs/v2-parallel.md WP3): this stage
        // produces `unit-of-work-dependency`. Promotion runs BEFORE the
        // validation gate (each revision round re-promotes the re-produced
        // artifact) so the gate can present the fan-out plan; when a parallel
        // section consumes the DAG, the gate is REQUIRED regardless of the
        // stage's humanValidation flag (A2 rule 2: fan-out needs a human gate).
        const producesUnitDag = outputArtifactTypes.includes('unit-of-work-dependency');
        let fanoutSection = producesUnitDag ? nextSection : null;
        let validationRound = 0;
        let resumeFromValidation = loopBackResumeFrom;
        // Set only by a "Request changes", so a loop-back's re-entry (round 0)
        // never hands its own gate to the personas as revision feedback.
        let validationGateId = null;
        loopBackResumeFrom = null;
        for (;;) {
          const passTag = loopBackPass ? `-loopback-${loopBackPass}` : '';
          const suffix = `${passTag}${validationRound ? `-validation-${validationRound}` : ''}`;
          // The gate/receipt/event step names are keyed on the validation round;
          // after a loop-back the same stage runs its round 0 again, so the pass
          // joins the key. Unchanged (`0`, `1`, …) until a loop-back happens.
          // A function because the revision event below names the round it is
          // about to enter, not the one this iteration opened its gate on.
          const roundToken = (forRound) =>
            loopBackPass ? `lb${loopBackPass}-${forRound}` : `${forRound}`;
          const round = roundToken(validationRound);
          const outcome = await executeStage(ctx, stage, {
            suffix,
            initialResumeFrom: resumeFromValidation,
            validationRound,
            validationGateId,
          });
          if (outcome.state === 'TERMINAL') return outcome.value;
          if (outcome.state === 'FAILED') {
            const stageFailure = outcome.detail
              ? `${outcome.reason}: ${outcome.detail}`
              : outcome.reason;
            const out = await fail('stage_failed', `${stage.stageId}: ${stageFailure}`, {
              code: outcome.reason || 'stage_failed',
              message: outcome.detail || `${stage.stageId}: ${outcome.reason || 'stage failed'}`,
            });
            return { ...out, stageId: stage.stageId };
          }

          // Before the post-hooks: unit promotion and the gate below read the
          // stages that follow.
          const reshaped = await adoptReshape(
            `reshape-stage-${stage.stageId}${suffix}`,
            stage.stageId,
          );
          if (reshaped?.terminal) return reshaped.terminal;
          if (reshaped) {
            ({ segIdx, segment, stageIdx, nextSection } = reshaped);
            fanoutSection = producesUnitDag ? nextSection : null;
          }

          if (outputArtifactTypes.length > 0) {
            const derived = await runtimeStep(
              ctx,
              `derive-artifacts-${stage.stageId}${suffix}`,
              (invoke) =>
                invoke(
                  {
                    command: 'derive-artifacts',
                    projectId,
                    intentId,
                    executionId,
                    stageInstanceId: stage.stageInstanceId ?? null,
                    sectionIndexes: segments
                      .filter((candidate) => candidate.kind === 'section')
                      .map((candidate) => candidate.index),
                    artifactTypes: outputArtifactTypes,
                    enrichment: deriveEnrichment,
                    ...(requestedCli ? { requestedCli } : {}),
                    ...(cliModels ? { cliModels } : {}),
                    ...(tierModels ? { tierModels } : {}),
                  },
                  sessionId,
                ),
            );
            if (!derived || derived.ok === false) {
              await emitEvent(
                ctx,
                `derive-artifacts-failed-${stage.stageId}${suffix}`,
                'v2.derive.failed',
                `${stage.stageId}: ${derived?.reason ?? 'no_response'}${
                  derived?.detail ? ` (${derived.detail})` : ''
                }`,
              );
            }
          }

          // Freeze the (re-)produced DAG into the UNITPLAN/UNIT scheduling
          // rows via the VPC-attached container (the orchestrator has no
          // Neptune access). A promotion failure fails the run HERE,
          // deterministically — discovering a missing UNITPLAN at fan-out
          // time would be far worse. (The hook only fires for once-per-workflow
          // stages; a per-unit DAG producer would be a pathological workflow
          // the plan validator already rejects for its own section.)
          let unitPlanForGate = null;
          if (producesUnitDag) {
            const promotion = await runtimeStep(
              ctx,
              `promote-units-${stage.stageId}${suffix}`,
              (invoke) =>
                invoke(
                  {
                    command: 'promote-units',
                    projectId,
                    intentId,
                    executionId,
                    stageInstanceId: stage.stageInstanceId ?? null,
                    sectionIndexes: segments
                      .filter((candidate) => candidate.kind === 'section')
                      .map((candidate) => candidate.index),
                  },
                  sessionId,
                ),
            );
            if (!promotion || promotion.ok === false) {
              const out = await fail(
                'units_promotion_failed',
                `${stage.stageId}: ${promotion?.reason ?? 'no_response'}${
                  promotion?.detail ? ` (${promotion.detail})` : ''
                }`,
              );
              return { ...out, stageId: stage.stageId };
            }
            await emitEvent(
              ctx,
              `units-promoted-${stage.stageId}${suffix}`,
              'v2.units.plan_ready',
              `Unit plan ready: ${promotion.unitCount} unit(s), ${promotion.batchCount} wave(s), skeleton ${promotion.walkingSkeleton ?? 'n/a'}`,
            );
            if (fanoutSection) {
              unitPlanForGate = await ctx.step(`load-unit-plan-${stage.stageId}${suffix}`, () =>
                // Read-after-write: promote-units saved this plan just now.
                store.getUnitPlan(executionId, { consistentRead: true }).catch(() => null),
              );
            }
          }

          // The fan-out approval rides THIS stage's validation gate (one gate,
          // not two) — so it is mandatory whenever a section consumes the DAG.
          const fanoutGateNeeded = Boolean(
            fanoutSection && unitPlanForGate && (unitPlanForGate.units ?? []).length > 0,
          );
          if (stage.humanValidation !== 'required' && !fanoutGateNeeded) break;

          // Valid forward-skip targets from THIS gate (empty when the feature
          // is disabled for the run, or no later stage qualifies). Advisory
          // for the UI; the answer is re-validated below — never trusted.
          const gateSkipTargets =
            meta.stageSkipping === 'enabled' ? skipTargetsFrom(segment.stages, stageIdx) : [];
          // Valid recompose-delta targets: every later once-per-workflow
          // CONDITIONAL stage the approve answer may flip to SKIP. Computed by
          // the SAME validator that judges the answer (resolveRecomposeSkips
          // with every plan stage as the candidate set), so the offer can
          // never drift from what the engine accepts. This powers the review
          // gate's "reshape upcoming stages" — decide right where you review,
          // in place, without retiring the parked run.
          const gateRecomposeTargets =
            meta.stageSkipping === 'enabled'
              ? resolveRecomposeSkips({
                  stages: runStages,
                  currentStageId: stage.stageId,
                  requested: runStages.map((s) => s.stageId),
                  alreadySkipped: [...intentSkipIds, ...dynamicSkipIds],
                }).applied
              : [];
          // The COMPUTED next stage in the overall run order (upstream 2.2.6:
          // gate options name it verbatim, never guess). Read from the flat
          // plan — not the segment — so the last stage before a parallel
          // section names the section's first stage. null = final stage; the
          // gate reads as "Complete workflow".
          const nextStageId = nextStageIdAfter(runStages, stage);
          // The intent's construction autonomy grant, RE-READ at the gate rather
          // than taken from the META snapshot this run started with: a
          // `grant-autonomy` answer at an earlier gate of this same run changes it.
          // Guarded so that only a construction gate of a release with the
          // protocol, on an intent that has or just received a grant, records the
          // extra durable operation. Every other gate keeps the history it had and
          // reads as gated. A failed read reads as gated, which is the fail-closed
          // direction: the human gate opens.
          //
          // The SAME read carries the ownership check. A waived gate opens no gate
          // row, so the live-ownership test every parked gate does (`run-owner-*`)
          // never runs for it: a deleted intent, a cancelled run or a rewind
          // relaunch is only noticed here, before anything is auto-approved.
          const autonomyRead =
            constructionGrantPossible &&
            stage.phase === 'construction' &&
            stage.policy?.constructionAutonomy === 'native'
              ? await ctx.step(
                  `autonomy-mode-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                  async () => {
                    try {
                      const execution = await store.getExecution(executionId, {
                        consistentRead: true,
                      });
                      const ownerRunId = execution?.orchestratorRunId ?? null;
                      return {
                        mode: execution?.constructionGateAutonomy ?? null,
                        retired:
                          !execution ||
                          (Boolean(runId) && Boolean(ownerRunId) && ownerRunId !== runId) ||
                          RETIRED_STATUSES.has(String(execution?.status ?? '')),
                      };
                    } catch (error) {
                      logger.error(
                        'Construction autonomy read failed; treating the gate as gated',
                        error,
                      );
                      return { mode: null, retired: false };
                    }
                  },
                )
              : { mode: null, retired: false };
          if (autonomyRead.retired) {
            logger.info('run retired while an autonomous gate was being decided', {
              executionId,
              stageId: stage.stageId,
            });
            return { ok: false, reason: 'retired', intentId };
          }
          const autonomyMode = autonomyRead.mode;
          // Whether the grant could waive THIS gate at all, computed before the
          // evidence is judged because it changes HOW the evidence is judged (a
          // waivable gate treats a terminal adversarial NOT-READY as blocking).
          const autonomyWaivable = (() => {
            try {
              return autonomousGateApplies({
                mode: autonomyMode,
                stage,
                stages,
                skippedStageIds: [...intentSkipIds, ...dynamicSkipIds],
                fanoutGateNeeded,
              });
            } catch (error) {
              logger.error('Construction autonomy decision failed; opening the human gate', error);
              return false;
            }
          })();
          // Gate preconditions. The stage result carries
          // what only the runner could observe (the workspace); the receipts and
          // stamps are RE-READ here rather than trusted from that result, so the
          // decision the gate presents is taken from durable state at the moment
          // the gate opens. Inert without a resolved release policy, which is
          // what keeps the prompt and the option list byte-identical for an
          // unpinned or 2.3.3-era run.
          // Guarded outside the step so an unpinned gate records no extra
          // durable operation and its history stays unchanged.
          const gateFindings = stage.policy
            ? await ctx.step(
                `gate-preconditions-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                async () => {
                  const row = await store.getStage(executionId, stage.stageInstanceId, {
                    consistentRead: true,
                  });
                  const attempt = Number(row?.attempt ?? 0);
                  const [receipts, events] = await Promise.all([
                    store.listReceipts(executionId, {
                      stageInstanceId: stage.stageInstanceId,
                      attempt,
                      consistentRead: true,
                    }),
                    store.listEvents(executionId, { consistentRead: true }),
                  ]);
                  const reread = evaluateGatePreconditions({
                    stage,
                    policy: stage.policy,
                    attempt,
                    validationRound,
                    receipts,
                    events: events.filter((e) => e.stageInstanceId === stage.stageInstanceId),
                    sensorVerdicts: outcome.result?.gateSensorVerdicts ?? [],
                    reviewVerdict: outcome.result?.reviewAdvisory ?? null,
                    ensembleEvidence: outcome.result?.ensembleEvidence ?? null,
                    changedInputs: outcome.result?.changedInputs ?? [],
                    // `required_artifact_missing` is the one check the orchestrator
                    // cannot derive from receipts: it needs what the stage actually
                    // LEFT BEHIND. `producedHeads` is that observation (the container's
                    // graph read of the artifact heads), and its artifact types are the
                    // produced set. An EMPTY array is a successful observation of
                    // nothing and is reported as missing outputs; `producedHeads`
                    // absent — an unpinned run — or an explicitly unavailable read
                    // leaves `producedArtifacts` null, which the evaluator treats as
                    // "not observed" and never reports as missing.
                    producedArtifacts:
                      outcome.result?.producedHeadsUnavailable === true
                        ? null
                        : producedArtifactTypes(outcome.result?.producedHeads),
                    // A gate this grant may waive is judged more strictly: see
                    // `autonomyGoverned` in gate-preconditions.js.
                    autonomyGoverned: autonomyWaivable,
                  });
                  const merged = mergeFindings(outcome.result?.findings ?? [], reread.findings);
                  // Logged inside the step so a durable replay does not repeat it: an
                  // operator reading the logs can see why a gate withheld `approve`
                  // without opening the intent.
                  if (merged.length > 0) {
                    logger.info('gate opened with findings', {
                      executionId,
                      stageId: stage.stageId,
                      stageInstanceId: stage.stageInstanceId ?? null,
                      findings: merged.map((item) => ({
                        code: item.code,
                        severity: item.severity,
                        overridable: item.overridable,
                      })),
                    });
                  }
                  return merged;
                },
              )
            : [];
          // Learnings ritual. Upstream asks "anything to add for
          // next time?" at every real human gate; we ask it INSIDE this gate
          // rather than adding a second mandatory turn per stage across 18-33
          // stages for a question with no decision content. Only release mode
          // with `learnings: on` runs it, and only a gated stage — a stage with
          // no human gate has nowhere to ask, which matches upstream.
          const learningsRitual = stage.policy?.learnings === 'on';
          // The candidate lookup reads CONSISTENTLY and reports a failed read as
          // such. An unread list is not an empty one: the waiver below halts on
          // a candidate, so a swallowed read error would waive the gate that was
          // supposed to put the candidate to the human, and a stale read could
          // miss one written moments earlier. A failed read opens the human
          // gate, which is where an unanswerable question belongs.
          const learningCandidateLookup = learningsRitual
            ? await ctx.step(
                `learning-candidates-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                async () => {
                  try {
                    const events = await store.listEvents(executionId, { consistentRead: true });
                    return {
                      candidates: events
                        .filter(
                          (row) =>
                            eventTypeOf(row) === 'v2.learning.candidate' &&
                            row.stageInstanceId === stage.stageInstanceId,
                        )
                        .map((row) => String(row.summary ?? '').slice(0, 300))
                        .filter(Boolean),
                      unavailable: false,
                    };
                  } catch (error) {
                    logger.error('Learning-candidate read failed; opening the human gate', error);
                    return { candidates: [], unavailable: true };
                  }
                },
              )
            : { candidates: [], unavailable: false };
          const learningCandidates = learningCandidateLookup.candidates;
          // Build-and-Test loop-back. The offer is computed from durable state
          // at the moment the gate opens: the recommendation the agent recorded
          // on this stage's row, the plan's own stage order, and the per-intent
          // tally on META. The step only reads: if the Lambda dies before its
          // result is checkpointed, the replayed step must find the same
          // recommendation. It is cleared in a later step, once the gate is open.
          // Guarded outside the step so a run without the release policy records
          // no extra durable step.
          const loopBackLookup =
            stage.policy?.loopBack === 'human-offered'
              ? await ctx.step(
                  `loop-back-offer-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                  async () => {
                    const [row, execution] = await Promise.all([
                      store.getStage(executionId, stage.stageInstanceId, { consistentRead: true }),
                      store.getExecution(executionId, { consistentRead: true }),
                    ]);
                    if (!execution) {
                      throw new Error('Execution metadata missing during loop-back lookup');
                    }
                    const offer = resolveLoopBackOffer({
                      stage,
                      segmentStages: segment.stages,
                      currentIndex: stageIdx,
                      // The same union the forward walk and the gate's skip
                      // targets read. Intent-level skips are no less skipped than
                      // the ones a gate flipped, and a target derivation that saw
                      // only the dynamic ones could name a stage this run never
                      // enters.
                      skippedStageIds: [...intentSkipIds, ...dynamicSkipIds],
                      recommendation: row?.loopBackRecommendation ?? null,
                      loopBackCount: Number(execution.loopBackCount ?? 0),
                    });
                    return { offer, recommended: Boolean(row?.loopBackRecommendation) };
                  },
                )
              : { offer: { offered: false }, recommended: false };
          const loopBack = loopBackLookup.offer;
          const overridable = overridableFindings(gateFindings);
          // Any finding that refuses gate entry on its own: a blocking gate sensor
          // that did not PASS (FAIL, INCONCLUSIVE, unavailable, timed out), a
          // missing required artifact, or a terminal adversarial NOT-READY.
          const blocked = gateFindings.some((item) => item.severity === 'blocking');
          // Whether this gate may be waived, and whether it may offer the
          // escalation. Both predicates are pure and both fail closed: anything
          // unexpected leaves `autoApprove` false, which opens the ordinary gate.
          let autoApprove = false;
          let autoLoopBack = false;
          let autonomyGrantOffered = false;
          try {
            // "No finding" only means clean when the outputs were OBSERVED: the
            // evaluator deliberately skips the required-output check for an
            // unobserved set, so an unobserved set halts here instead. A
            // candidate list that could not be READ halts for the same reason:
            // the jump and the waiver both need evidence, not its absence. A
            // candidate that WAS read is put to the human at the gate, and
            // neither the jump nor the waiver opens one, so it halts too.
            const evidenceClear =
              outcome.result?.producedHeadsUnavailable !== true &&
              Array.isArray(outcome.result?.producedHeads) &&
              !learningCandidateLookup.unavailable &&
              learningCandidates.length === 0;
            // Upstream takes the Build-and-Test jump itself under autonomy, so an
            // offered loop-back is TAKEN rather than approved — and it is decided
            // first, because a stage whose agent asked to go back to code
            // generation is not a stage to auto-approve.
            //
            // But the jump is the autonomous answer to ONE thing: the agent's typed
            // recommendation that the build-and-test results need a code fix. It is
            // not an answer to a blocking finding. A blocking gate sensor, a missing
            // required artifact, or an unresolved reviewer objection means the
            // evidence itself cannot be trusted — rewinding on that would discard
            // the finding and silently re-run the work, which is precisely the
            // halt-and-ask case upstream refuses to let autonomy override. Advisory
            // findings do NOT withhold the jump: failing tests routinely arrive
            // alongside advisory notes, and halting on those would make the
            // autonomous loop-back unreachable in practice.
            //
            // This is the one case where a recorded recommendation does not open
            // the human gate (see `autoApprove` below): the jump writes the gate
            // row itself, already answered, so the recommendation is still on the
            // record.
            //
            // An execution whose first checkpoint predates the jump has the
            // human gate's operations in its history at this point, so it keeps
            // opening the gate.
            autoLoopBack =
              meta.autonomousLoopBackVersion >= 1 &&
              autonomyWaivable &&
              evidenceClear &&
              loopBack.offered &&
              !blocked;
            // A loop-back recommendation is put to the human at the gate; a
            // waived gate would drop it unseen, so a gate with one halts. That
            // covers every recommendation: offered, at the cap (upstream halts
            // there too), or with no target.
            autoApprove =
              autonomyWaivable &&
              evidenceClear &&
              !loopBackLookup.recommended &&
              gateFindings.length === 0;
            autonomyGrantOffered = grantAutonomyOffered({
              mode: autonomyMode,
              stage,
              stages,
              skippedStageIds: [...intentSkipIds, ...dynamicSkipIds],
            });
          } catch (error) {
            logger.error('Construction autonomy decision failed; opening the human gate', error);
            autoApprove = false;
            autoLoopBack = false;
            autonomyGrantOffered = false;
          }
          // Blocking findings require an explicit override; the loop-back, when
          // offered, remains a third option on this same gate.
          const gateOptions = buildGateOptions({
            findings: gateFindings,
            loopBackOffered: loopBack.offered,
            autonomyGrantOffered,
          });
          // The waived gate. It is never OPENED: opening it would park the run on
          // a callback nobody is going to answer, which is the opposite of what the
          // grant asked for. Instead the approved answer is synthesized and the run
          // continues down the EXACT path a human `approve` takes — same validated
          // event, same attempt-scoped `stage-approval` receipt (whose durable step
          // makes a replay write it once), same advance. The receipt carries the
          // protocol's marker input so an audit reader can tell a waived gate from
          // a human one without correlating timestamps. The loop-back clear step
          // below still runs either way: it is keyed on a recommendation having
          // been READ, not on a gate having been opened.
          if (autoApprove) {
            await emitEvent(
              ctx,
              `gate-auto-approved-${stage.stageInstanceId ?? stage.stageId}-${round}`,
              GATE_AUTO_APPROVED_EVENT,
              `Stage ${stage.stageId} approved without a human gate (construction autonomy)`,
              {
                stageInstanceId: stage.stageInstanceId ?? null,
                detail: {
                  mode: 'autonomous',
                  stageId: stage.stageId,
                  attempt: Number(outcome.result?.attempt ?? 0),
                  userInput: AUTONOMOUS_GATE_INPUT,
                  evidence: {
                    producedArtifacts: producedArtifactTypes(outcome.result?.producedHeads),
                    gateSensorVerdicts: (outcome.result?.gateSensorVerdicts ?? []).map(
                      (verdict) => verdict?.sensorId ?? null,
                    ),
                    reviewVerdict: outcome.result?.reviewAdvisory?.verdict ?? null,
                  },
                },
              },
            );
          }
          const validation = autoApprove
            ? {
                gate: {
                  humanTaskId: null,
                  status: 'approved',
                  answer: { decision: 'approve', userInput: AUTONOMOUS_GATE_INPUT },
                  answeredBy: null,
                  answeredByName: AUTONOMOUS_GATE_INPUT,
                },
              }
            : autoLoopBack
              ? // The jump autonomy takes is STORED as the validation gate row a
                // human loop-back leaves, already answered, under the id this gate
                // would have had. The target's re-run resumes from that row (it
                // archives the rewound stages and reads the reason from it), the
                // stage resets are keyed on its id, and the id carries the run, so
                // a relaunch at the same stage and round is a new decision. From
                // here the run takes the human loop-back path unchanged. One step:
                // a replay finds the row answered and reads it back. A cancel that
                // superseded the row before it was answered retires the run, as it
                // does for any engine gate.
                asEngineGateResult(
                  await ctx.step(
                    `auto-loop-back-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                    async () => {
                      // A jump opens no gate, so this path never parks META and
                      // never un-parks it — and the un-park is where a human
                      // gate re-proves this run still owns a running intent. A
                      // cancel or a relaunch that lands before the jump has no
                      // row to supersede yet, so the proof is taken here, as an
                      // ownership-fenced META write, before anything is
                      // written: a lost fence rewinds no stage, spends no
                      // loop-back and records nothing. Same idiom the lane
                      // gates use (gate-callback.js): re-stamp the token under
                      // itself, which leaves the row otherwise untouched.
                      try {
                        await store.updateExecution({
                          executionId,
                          orchestratorRunId: runId,
                          fromStatus: 'RUNNING',
                          ...(runId ? { ifOrchestratorRunId: runId } : {}),
                        });
                      } catch (error) {
                        if (error?.name === 'ConditionalCheckFailedException') return null;
                        throw error;
                      }
                      const { open, answer } = autonomousLoopBackGate({
                        humanTaskId: `eg-validation-${stage.stageInstanceId ?? stage.stageId}-${round}-${runId}`,
                        stage,
                        loopBack,
                        findings: gateFindings,
                      });
                      await store
                        .createHumanTask({
                          executionId,
                          ...open,
                          ifOrchestratorRunId: runId,
                        })
                        .catch((error) => {
                          if (error?.name !== 'ConditionalCheckFailedException') throw error;
                        });
                      return (
                        (await store.answerHumanTask({
                          executionId,
                          humanTaskId: open.humanTaskId,
                          ...answer,
                          ifOrchestratorRunId: runId,
                        })) ??
                        (await store.getHumanTask(executionId, open.humanTaskId, {
                          consistentRead: true,
                        }))
                      );
                    },
                  ),
                )
              : await awaitEngineGate(ctx, sectionToolkit, {
                  name: `validation-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                  kind: 'validation',
                  stageLabel: stage.stageId,
                  stageInstanceId: stage.stageInstanceId ?? null,
                  prompt: [
                    validationPrompt({
                      stage,
                      outputArtifactTypes,
                      round: validationRound,
                      skipTargets: gateSkipTargets,
                      nextStageId,
                      recomposeTargets: gateRecomposeTargets,
                      findings: gateFindings,
                      learnings: learningsRitual ? { candidates: learningCandidates } : null,
                      loopBack,
                    }),
                    // A2 rules 2/7/8: the unit-DAG stage's gate presents the fan-out
                    // plan (units, waves, skeleton pick, skip matrix) and accepts
                    // structured overrides on the approve answer.
                    ...(fanoutGateNeeded
                      ? [
                          '',
                          fanoutGateAddendum({
                            sectionIndex: fanoutSection.index,
                            unitPlan: unitPlanForGate,
                            sectionStages: fanoutSection.stages,
                            skeleton: defaultSkeletonFor(unitPlanForGate, {
                              legacy: !meta.completionPolicyVersion,
                            }),
                          }),
                        ]
                      : []),
                  ].join('\n'),
                  options: gateOptions,
                  nextStageId,
                  ...(gateSkipTargets.length ? { skipTargets: gateSkipTargets } : {}),
                  ...(gateRecomposeTargets.length
                    ? { recomposeTargets: gateRecomposeTargets }
                    : {}),
                  ...(gateFindings.length ? { findings: gateFindings } : {}),
                  ...(learningsRitual ? { learningsRitual: true } : {}),
                  // The reason, the outcome and its one-sentence explanation, for every
                  // outcome the agent recommended — not only the one that offers the
                  // option. `loopBackTarget` stays offered-only: the answer endpoint and
                  // the container read it as the engine's offer.
                  ...loopBackGateFields({ loopBack, stageId: stage.stageId }),
                });
          // The gate holds the offer now, so the next validation round starts
          // without a recommendation unless the agent records a new one.
          if (loopBackLookup.recommended) {
            await ctx.step(
              `loop-back-clear-${stage.stageInstanceId ?? stage.stageId}-${round}`,
              () =>
                store.setLoopBackRecommendation({
                  executionId,
                  stageInstanceId: stage.stageInstanceId,
                  reason: null,
                }),
            );
          }
          if (validation.superseded) return { ok: false, reason: 'retired', intentId };

          const gateAnswer = validation.gate?.answer;
          const invalidOverrideReason =
            gateOptions.includes('override-and-approve') &&
            parseChoice(gateAnswer, ['override-and-approve']) === 'override-and-approve' &&
            !gateOverrideReason(gateAnswer);
          const answered =
            (invalidOverrideReason ? 'request-changes' : parseChoice(gateAnswer, gateOptions)) ??
            (validation.gate?.status === 'approved' && gateOptions.includes('approve')
              ? 'approve'
              : validation.gate?.status === 'rejected'
                ? 'request-changes'
                : // An unparseable answer falls back to the safest option the
                  // gate actually offered: approve when nothing blocks (today's
                  // behaviour), otherwise the re-run. A blocked gate NEVER
                  // degrades into an approval — the `approved` status of a gate
                  // whose option list has no `approve` is an answer the
                  // engine cannot interpret, and re-running the stage is the only
                  // safe reading of it.
                  (gateOptions.find((option) => option === 'approve') ?? 'request-changes'));
          // The loop-back is neither an approval nor a revision of THIS stage: it
          // sends the run back to the stage that produced the code. Handled before
          // either of those paths so nothing downstream of an approve/reject runs.
          if (answered === LOOP_BACK_OPTION && loopBack.offered) {
            const target = loopBack.target;
            const targetStage = segment.stages[target.index];
            // Reset this stage, then the target: both under this gate's id, which
            // is unique to the run, so each row is reset exactly once per decision
            // however often the step replays. Only the target's reset tallies the
            // loop-back on META — the cap counts decisions, not rows. Each attempt
            // bump makes the stage's earlier receipts unreachable without deleting
            // them, so the reset is the invalidation and a lost CAS must fail the
            // loop-back rather than leave a rejected pass's receipts in force.
            // A failed reset marks the stage whose OWN reset failed, never the
            // other one: the recommending stage's reset runs first, so attribution
            // starts there and moves to the target only once the target's reset is
            // the one in flight. Marking the untouched target FAILED would report a
            // stage that was never written.
            let resetFailureStage = stage;
            try {
              const recommenderReset = await ctx.step(
                `loop-back-reset-${stage.stageInstanceId}-${round}`,
                () =>
                  store.resetStageRow({
                    executionId,
                    stageInstanceId: stage.stageInstanceId,
                    loopBackId: validation.gate.humanTaskId,
                    countsAgainstCap: false,
                    ...(autoLoopBack && runId ? { ifOrchestratorRunId: runId } : {}),
                  }),
              );
              if (!recommenderReset) {
                throw new Error(
                  `recommending stage row was not reset; ${stage.stageId}'s receipts from the rejected pass would stay reachable`,
                );
              }
              resetFailureStage = targetStage;
              const reset = await ctx.step(
                `loop-back-reset-${targetStage.stageInstanceId}-${round}`,
                () =>
                  store.resetStageRow({
                    executionId,
                    stageInstanceId: targetStage.stageInstanceId,
                    loopBackId: validation.gate.humanTaskId,
                    ...(autoLoopBack && runId ? { ifOrchestratorRunId: runId } : {}),
                  }),
              );
              if (!reset) {
                throw new Error('target stage row was not reset; loop-back cap was not recorded');
              }
            } catch (error) {
              if (autoLoopBack && runId) {
                const live = await store.getExecution(executionId, { consistentRead: true });
                if (live?.orchestratorRunId !== runId || live.status !== 'RUNNING') {
                  return { ok: false, reason: 'retired', intentId };
                }
              }
              const detail = error?.message ?? String(error);
              logger.error('Loop-back stage reset failed', error);
              const failureWrite = await ctx.step(
                `loop-back-reset-failed-stage-${resetFailureStage.stageInstanceId}-${round}`,
                () =>
                  store
                    .updateStageState({
                      executionId,
                      stageInstanceId: resetFailureStage.stageInstanceId,
                      state: 'FAILED',
                      runtimeError: `loopback_reset_failed: ${detail}`,
                      completedAt: nowIso(),
                      ...(autoLoopBack && runId ? { ifOrchestratorRunId: runId } : {}),
                    })
                    .catch((writeError) => {
                      if (autoLoopBack && writeError?.name === 'ConditionalCheckFailedException') {
                        return null;
                      }
                      throw writeError;
                    }),
              );
              if (autoLoopBack && failureWrite === null) {
                return { ok: false, reason: 'retired', intentId };
              }
              return await fail('loopback_reset_failed', `${resetFailureStage.stageId}: ${detail}`);
            }
            await emitEvent(
              ctx,
              `loop-back-recorded-${stage.stageId}-${round}`,
              LOOP_BACK_RECORDED_EVENT,
              `${validation.gate?.answeredByName || 'Someone'} sent ${stage.stageId} back to ${
                target.stageId
              } (loop-back ${loopBack.spent + 1} of ${LOOP_BACK_LIMIT}): ${loopBack.reason}`,
            );
            // The target re-runs with this gate's answer, so code generation is
            // told why it was sent back and what the reviewer added.
            loopBackResumeFrom = validation.gate.humanTaskId;
            jumpBackIndex = target.index;
            loopBackPass += 1;
            break;
          }
          // Reshaped at this gate: the skips riding the answer below are judged
          // against the plan the reviewer saw. A loop-back takes the reshape
          // over after the stage it goes back to.
          const reshapedAtGate = await adoptReshape(
            `reshape-gate-${stage.stageId}-${round}`,
            stage.stageId,
          );
          if (reshapedAtGate?.terminal) return reshapedAtGate.terminal;
          if (reshapedAtGate) ({ segIdx, segment, stageIdx, nextSection } = reshapedAtGate);
          // Overriding IS approving, with the blocking findings and the human who
          // accepted them on the record. Recorded before the stage is marked
          // validated so the audit row exists even if a later step re-drives.
          let stageApprovalOverride = null;
          if (answered === 'override-and-approve') {
            stageApprovalOverride = await ctx.step(
              `gate-override-${stage.stageInstanceId ?? stage.stageId}-${round}`,
              async () => {
                // No catch on the reads and writes below: a failure retries the
                // durable step, so the receipt lands under the real attempt and
                // the stage is never approved without its audit row.
                const row = await store.getStage(executionId, stage.stageInstanceId, {
                  consistentRead: true,
                });
                const codes = overridable.map((item) => item.code);
                // The human's stated reason, on the receipt and the audit event.
                // Tolerant: an answer without one records null rather than
                // refusing the override (the review UI requires it).
                const reason = gateOverrideReason(validation.gate?.answer);
                // Keep sensor overrides in their own receipt; stage approval
                // records its override details alongside the approved inputs below.
                const codesByKind = new Map();
                for (const item of overridable) {
                  const itemKind = item.receiptKind ?? 'sensor-override';
                  codesByKind.set(itemKind, [...(codesByKind.get(itemKind) ?? []), item.code]);
                }
                const kind = [...codesByKind.keys()][0] ?? 'sensor-override';
                // Upstream records a dedicated audit row when a human overrides a
                // BLOCKING sensor verdict, naming the sensors, their results and
                // the reasons (upstream §2.6). Reproduced verbatim as a structured
                // sub-object rather than prose, so an auditor can query it. Absent
                // when the override was of something other than a sensor, which is
                // how "was a sensor overridden here?" stays answerable.
                const overriddenSensors = overridable
                  .filter((item) => item.code === 'sensor_gate_blocking')
                  .map((item) => ({
                    sensorId: item.detail?.sensorId ?? null,
                    result: item.detail?.result ?? null,
                    reason: item.detail?.reason ?? null,
                  }))
                  .filter((item) => item.sensorId);
                const blockingSensorOverride = overriddenSensors.length
                  ? {
                      blockingSensorOverride: true,
                      sensorIds: overriddenSensors.map((item) => item.sensorId),
                      sensors: overriddenSensors,
                    }
                  : {};
                stageApprovalOverride = codesByKind.has('stage-approval')
                  ? {
                      findingCodes: codesByKind.get('stage-approval'),
                      reason,
                    }
                  : null;
                for (const [receiptKind, kindCodes] of codesByKind) {
                  if (receiptKind === 'stage-approval') continue;
                  await store.putReceipt({
                    executionId,
                    kind: receiptKind,
                    stageInstanceId: stage.stageInstanceId,
                    attempt: Number(row?.attempt ?? 0),
                    choice: 'override-and-approve',
                    decidedBy: validation.gate?.answeredBy ?? null,
                    decidedByName: validation.gate?.answeredByName ?? null,
                    humanTaskId: validation.gate?.humanTaskId ?? null,
                    detail: {
                      findingCodes: kindCodes,
                      reason,
                      ...(receiptKind === 'sensor-override' ? blockingSensorOverride : {}),
                    },
                  });
                }
                await store.appendEvent({
                  executionId,
                  type: 'v2.gate.override',
                  stageInstanceId: stage.stageInstanceId ?? null,
                  actor: validation.gate?.answeredByName ?? validation.gate?.answeredBy ?? null,
                  summary: `${validation.gate?.answeredByName || 'Someone'} overrode ${codes.length} blocking finding(s) and approved ${stage.stageId}: ${codes.join(', ')}`,
                  detail: {
                    findingCodes: codes,
                    reason,
                    receiptKind: kind,
                    receiptKinds: [...codesByKind.keys()],
                    ...blockingSensorOverride,
                  },
                });
                return stageApprovalOverride;
              },
            );
          }
          // Granting autonomy IS approving this stage, plus a standing grant for
          // the rest of construction. Recorded BEFORE the stage is marked
          // validated, so a crash between the two leaves the grant on the record
          // rather than an approval whose grant was lost. The write is by value, so
          // a durable replay of this step converges on the same mode.
          //
          // `answered` is parsed against this gate's own options, so it can only be
          // `grant-autonomy` where the gate offered it. An answer naming an option
          // the gate never offered parses to nothing and takes the fallback above;
          // the answer endpoint refuses such an answer before it reaches the run.
          if (answered === GRANT_AUTONOMY_OPTION) {
            // The step returns the grant it wrote, so the event below repeats the
            // recorded timestamp instead of reading the clock a second time.
            const grant = await ctx.step(
              `autonomy-grant-${stage.stageInstanceId ?? stage.stageId}-${round}`,
              async () => {
                const recorded = {
                  source: 'gate',
                  stageId: stage.stageId,
                  grantedAt: nowIso(),
                  grantedBy: validation.gate?.answeredBy ?? null,
                  grantedByName: validation.gate?.answeredByName ?? null,
                };
                // The un-park proves ownership only at the moment it commits:
                // `unparkGate` now rethrows any write error that is not a lost
                // condition, so a throttled attempt no longer leaves META
                // reading WAITING while the walk continues — it either commits
                // under this run's token or the step retries and surfaces the
                // failure. What it cannot prove is that ownership still holds
                // later, when this separate step runs: a cancel or a takeover
                // can land after the un-park commits and before the grant
                // write. So the grant carries the same fence the terminal
                // writes carry — still RUNNING, still owned by this run — and a
                // lost fence writes nothing. `completedAt` is deliberately NOT
                // part of it: a retried intent carries a stale one and is owned.
                try {
                  await store.updateExecution({
                    executionId,
                    constructionGateAutonomy: 'autonomous',
                    constructionGateAutonomyGrant: recorded,
                    fromStatus: 'RUNNING',
                    ...(runId ? { ifOrchestratorRunId: runId } : {}),
                  });
                } catch (error) {
                  if (error?.name === 'ConditionalCheckFailedException') return null;
                  throw error;
                }
                return recorded;
              },
            );
            // No grant, no approval: the answer reached a run that no longer
            // owns the intent, so neither the standing grant nor the stage
            // approval it also carries may leave a mark.
            if (!grant) {
              logger.info('run retired before the autonomy grant was written', {
                executionId,
                stageId: stage.stageId,
              });
              return { ok: false, reason: 'retired', intentId };
            }
            constructionGrantPossible = true;
            await emitEvent(
              ctx,
              `autonomy-grant-event-${stage.stageInstanceId ?? stage.stageId}-${round}`,
              AUTONOMY_MODE_SET_EVENT,
              `${grant.grantedByName || 'Someone'} set construction autonomy to autonomous at ${stage.stageId}`,
              {
                stageInstanceId: stage.stageInstanceId ?? null,
                detail: {
                  mode: 'autonomous',
                  grantedAt: grant.grantedAt,
                  grantedBy: grant.grantedBy,
                  grantedByName: grant.grantedByName,
                  stageId: stage.stageId,
                },
              },
            );
          }
          const choice =
            answered === 'override-and-approve' || answered === GRANT_AUTONOMY_OPTION
              ? 'approve'
              : answered;
          if (choice === 'approve') {
            await emitEvent(
              ctx,
              `stage-validated-${stage.stageId}-${round}`,
              'v2.stage.validated',
              `Stage ${stage.stageId} approved by human validation`,
            );
            // Change control, recording half: the approval FREEZES
            // the fingerprints of what this stage produced. A later stage that
            // consumes one of them compares against this row to decide whether its
            // input moved since a human last looked at it. Written only in release
            // mode (`stage.policy`), and only with the fingerprints the container
            // could read — the orchestrator has no Neptune access of its own.
            //
            // The same row carries the learnings ritual's outcome, including the
            // explicit "nothing to add": an empty answer is a recorded decision,
            // not an absence of one.
            if (stage.policy) {
              await ctx.step(
                `stage-approval-receipt-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                async () => {
                  const row = await store.getStage(executionId, stage.stageInstanceId, {
                    consistentRead: true,
                  });
                  // `producedHeads` is an INTENT-WIDE observation (the container
                  // reads every current artifact head). A human approving THIS
                  // stage reviewed only what THIS stage produced, so the approval
                  // covers that subset alone — otherwise approving stage B would
                  // silently re-approve stage A's edited output and the next
                  // consumer's change control would never ask about it. A head with
                  // no recorded producer (legacy intents) stays in scope, because an
                  // unattributed artifact cannot be proven to belong elsewhere.
                  const observedHeads = outcome.result?.producedHeads ?? [];
                  const stageHeads = observedHeads.filter(
                    (head) =>
                      head?.stageInstanceId == null ||
                      head.stageInstanceId === '' ||
                      head.stageInstanceId === stage.stageInstanceId,
                  );
                  const approvedInputs = stageHeads.map((head) => ({
                    logicalKey: head.logicalKey,
                    snapshotHash: head.snapshotHash,
                  }));
                  const detail = {
                    ...stageApprovalOverride,
                    approvedInputs,
                    // Upstream mandates a marker string on an autonomous
                    // completion, so the receipt — not just the timeline — says
                    // which gates a human actually stood at.
                    ...(autoApprove ? { autonomous: true, userInput: AUTONOMOUS_GATE_INPUT } : {}),
                    // Producing-stage and lane attribution for everything the
                    // decision covers, recorded once rather than per entry.
                    approvedInputsScope: {
                      stageInstanceId: stage.stageInstanceId ?? null,
                      sectionIndex: stageHeads[0]?.sectionIndex ?? null,
                      unitSlug: stageHeads[0]?.unitSlug ?? null,
                    },
                    ...(observedHeads.length > stageHeads.length
                      ? { observedInputsOutOfScope: observedHeads.length - stageHeads.length }
                      : {}),
                    ...(learningsRitual
                      ? {
                          learnings: gateLearnings(validation.gate?.answer) ? 'offered' : 'none',
                        }
                      : {}),
                  };
                  let boundedDetail = detail;
                  if (
                    Buffer.byteLength(JSON.stringify(detail), 'utf8') >
                    MAX_STAGE_APPROVAL_DETAIL_BYTES
                  ) {
                    let low = 0;
                    let high = approvedInputs.length;
                    while (low <= high) {
                      const count = Math.floor((low + high) / 2);
                      const candidate = {
                        ...detail,
                        approvedInputs: approvedInputs.slice(0, count),
                        approvedInputsTruncated: true,
                        approvedInputsOmitted: approvedInputs.length - count,
                      };
                      if (
                        Buffer.byteLength(JSON.stringify(candidate), 'utf8') <=
                        MAX_STAGE_APPROVAL_DETAIL_BYTES
                      ) {
                        boundedDetail = candidate;
                        low = count + 1;
                      } else {
                        high = count - 1;
                      }
                    }
                    if (boundedDetail === detail) {
                      throw new Error('stage-approval receipt detail exceeds its safe size limit');
                    }
                  }
                  await store.putReceipt({
                    executionId,
                    kind: 'stage-approval',
                    stageInstanceId: stage.stageInstanceId,
                    attempt: Number(row?.attempt ?? 0),
                    choice: answered,
                    decidedBy: validation.gate?.answeredBy ?? null,
                    decidedByName: validation.gate?.answeredByName ?? null,
                    humanTaskId: validation.gate?.humanTaskId ?? null,
                    detail: boundedDetail,
                  });
                },
              );
            }
            // The learning itself is written by the container (no Neptune access
            // here). A failure is recorded there and NEVER fails the run — the
            // stage is already approved and the human's decision stands.
            const offeredLearning = learningsRitual ? gateLearnings(validation.gate?.answer) : '';
            if (offeredLearning) {
              await runtimeStep(
                ctx,
                `record-learning-${stage.stageInstanceId ?? stage.stageId}-${round}`,
                async (invoke) => {
                  try {
                    return await invoke(
                      {
                        command: 'record-learning',
                        projectId,
                        intentId,
                        executionId,
                        stageInstanceId: stage.stageInstanceId ?? null,
                        stageId: stage.stageId,
                        learnings: offeredLearning,
                        recordedBy: validation.gate?.answeredBy ?? null,
                        recordedByName: validation.gate?.answeredByName ?? null,
                      },
                      sessionId,
                    );
                  } catch (e) {
                    logger.error('record-learning dispatch failed', e);
                    return { ok: false, reason: 'dispatch_failed' };
                  }
                },
              );
            }
            // Fan-out approval (A2 rules 2/7/8): freeze the effective
            // decisions — defaults + validated overrides riding the approve
            // answer — onto the UNITPLAN so the section runner schedules
            // exactly what the human approved. Invalid entries are rejected
            // into a timeline event (never trusted, never silently dropped).
            if (fanoutGateNeeded) {
              const decisions = await ctx.step(
                `fanout-decisions-${stage.stageId}-${round}`,
                async () => {
                  const bySlug = new Map((unitPlanForGate.units ?? []).map((u) => [u.slug, u]));
                  const overrides = validateFanoutOverrides(validation.gate?.answer, {
                    slugs: new Set(bySlug.keys()),
                    sectionStages: fanoutSection.stages,
                    bySlug,
                  });
                  const effective = {
                    walkingSkeleton:
                      overrides.walkingSkeleton ??
                      defaultSkeletonFor(unitPlanForGate, {
                        legacy: !meta.completionPolicyVersion,
                      }),
                    skipMatrix: overrides.skipMatrix ?? unitPlanForGate.skipMatrix ?? {},
                  };
                  const problem = skeletonProblem(
                    unitPlanForGate,
                    effective.walkingSkeleton,
                    fanoutSection.stages,
                  );
                  if (meta.completionPolicyVersion && problem) return { ...effective, problem };
                  try {
                    await store.updateUnitPlanDecisions({
                      executionId,
                      ...effective,
                      ...(meta.completionPolicyVersion ? { ifOrchestratorRunId: runId } : {}),
                    });
                  } catch (error) {
                    if (meta.completionPolicyVersion) throw error;
                    /* promotion defaults stand when the patch write is lost */
                  }
                  if (overrides.rejected.length) {
                    try {
                      await store.appendEvent({
                        executionId,
                        type: 'v2.units.decisions_invalid',
                        actor: 'orchestrator',
                        summary: `Fan-out overrides partially rejected: ${overrides.rejected.join('; ')}`,
                      });
                    } catch {
                      /* audit is best-effort */
                    }
                  }
                  return effective;
                },
              );
              if (decisions.problem)
                return await fail('invalid_walking_skeleton', decisions.problem);
              await emitEvent(
                ctx,
                `fanout-approved-${stage.stageId}-${round}`,
                'v2.units.fanout_approved',
                `Fan-out approved for section ${fanoutSection.index}: skeleton ${decisions.walkingSkeleton}, ${(unitPlanForGate.units ?? []).length} unit(s)`,
              );
            }
            // A skip request rides the approve answer ({ decision: 'approve',
            // skipTo: '<stageId>' }). Re-validate against the segment + policy;
            // a rejected skip degrades to the plain approve (the run continues
            // normally) with the reason on the timeline — never trust, never
            // silently drop.
            const requestedSkipTo = validation.gate?.answer?.skipTo;
            if (requestedSkipTo != null) {
              if (meta.stageSkipping !== 'enabled') {
                await emitEvent(
                  ctx,
                  `skip-to-rejected-${stage.stageId}-${round}`,
                  'v2.stage.skip_rejected',
                  `Skip to "${requestedSkipTo}" ignored: stage skipping is disabled for this run`,
                );
              } else {
                const skip = resolveSkipTo({
                  skipTo: requestedSkipTo,
                  segmentStages: segment.stages,
                  currentIndex: stageIdx,
                });
                if (skip.error) {
                  await emitEvent(
                    ctx,
                    `skip-to-rejected-${stage.stageId}-${round}`,
                    'v2.stage.skip_rejected',
                    `Skip to "${requestedSkipTo}" ignored: ${skip.error}`,
                  );
                } else {
                  skipToIndex = skip.targetIndex;
                }
              }
            }
            // A recompose delta may also ride the approve answer
            // ({ recompose: { skip: [...] } }): arbitrary later stages to
            // deselect, not just a contiguous jump. Per-entry validation
            // (stage-skip.js resolveRecomposeSkips) against the FLAT plan;
            // rejected entries degrade to timeline events — never trusted,
            // never silently dropped.
            const requestedRecompose = validation.gate?.answer?.recompose?.skip;
            if (Array.isArray(requestedRecompose) && requestedRecompose.length > 0) {
              if (meta.stageSkipping !== 'enabled') {
                await emitEvent(
                  ctx,
                  `recompose-rejected-${stage.stageId}-${round}`,
                  'v2.stage.recompose_rejected',
                  `Recompose ignored: stage skipping is disabled for this run`,
                );
              } else {
                const verdict = resolveRecomposeSkips({
                  stages: runStages,
                  currentStageId: stage.stageId,
                  requested: requestedRecompose,
                  alreadySkipped: [...intentSkipIds, ...dynamicSkipIds],
                });
                recomposeSkips = verdict.applied;
                for (const rej of verdict.rejected) {
                  await emitEvent(
                    ctx,
                    `recompose-rejected-${stage.stageId}-${round}-${rej.stageId}`,
                    'v2.stage.recompose_rejected',
                    `Recompose skip of "${rej.stageId}" ignored: ${rej.reason}`,
                  );
                }
              }
            }
            break;
          }

          resumeFromValidation = validation.gate.humanTaskId;
          validationGateId = validation.gate.humanTaskId;
          validationRound += 1;
          await emitEvent(
            ctx,
            `stage-validation-revision-${stage.stageId}-${roundToken(validationRound)}`,
            'v2.stage.revision_requested',
            `Human requested changes for ${stage.stageId}; re-running stage with feedback`,
          );
        }

        // Apply an approved loop-back: the rows are already reset (attempt
        // bumped, receipts invalidated) and the decision is on the timeline, so
        // all that remains is to move the walk back. No checkpoint is published
        // for a stage the human just sent back — the next attempt publishes its
        // own.
        if (jumpBackIndex != null) {
          stageIdx = jumpBackIndex - 1; // the walk resumes AT the target stage
          continue;
        }

        // Apply an approved "skip to stage X": mark every intermediate SKIPPED
        // (audit row + timeline event, same shape as the fan-out skip matrix)
        // and jump the walk to the target. The skipped ids join the dispatch
        // overlay so downstream stages resolve their absent inputs as
        // expectedAbsent instead of hallucinating them. Applied AFTER the
        // post-hooks — the approved stage's own derive/promote work is done.
        if (skipToIndex != null) {
          const target = segment.stages[skipToIndex];
          for (let k = stageIdx + 1; k < skipToIndex; k += 1) {
            const skipped = segment.stages[k];
            await ctx.step(`skip-gate-${skipped.stageId}`, async () => {
              try {
                await store.putStage({
                  executionId,
                  stageInstanceId: skipped.stageInstanceId,
                  stageId: skipped.stageId,
                  phase: skipped.phase ?? null,
                  state: 'SKIPPED',
                });
              } catch {
                /* the SKIPPED row is audit; never break the run over it */
              }
            });
            await emitEvent(
              ctx,
              `skip-gate-event-${skipped.stageId}`,
              'v2.stage.skipped',
              `Stage ${skipped.stageId} skipped (skip to ${target.stageId} approved at the ${stage.stageId} gate)`,
            );
            dynamicSkipIds.push(skipped.stageId);
          }
          stageIdx = skipToIndex - 1; // the walk resumes AT the target stage
        }

        // Apply an approved recompose delta: SKIPPED rows + events for every
        // validated flip, then the ids join the dispatch overlay (downstream
        // prompts see the deselected producers' artifacts as expectedAbsent)
        // and the walk-level pass-over above. Deduplicated against skipTo's
        // intermediates, which may overlap the delta.
        for (const flippedId of recomposeSkips) {
          if (dynamicSkipIds.includes(flippedId)) continue;
          const flipped = runStages.find((s) => s.stageId === flippedId);
          if (!flipped) continue;
          await ctx.step(`recompose-skip-${flippedId}`, async () => {
            try {
              await store.putStage({
                executionId,
                stageInstanceId: flipped.stageInstanceId,
                stageId: flipped.stageId,
                phase: flipped.phase ?? null,
                state: 'SKIPPED',
              });
            } catch {
              /* the SKIPPED row is audit; never break the run over it */
            }
          });
          await emitEvent(
            ctx,
            `recompose-skip-event-${flippedId}`,
            'v2.stage.recomposed',
            `Stage ${flippedId} deselected (recompose approved at the ${stage.stageId} gate)`,
          );
          dynamicSkipIds.push(flippedId);
        }
        await publishCheckpoint(
          `checkpoint-stage-${stage.stageInstanceId ?? stage.stageId}${
            loopBackPass ? `-loopback-${loopBackPass}` : ''
          }`,
          stage.stageInstanceId ?? null,
        );
      }
    }

    // A grant whose retirement exhausted its retries in a lane that was later
    // retried or skipped is still on META: retire it before the run reports
    // success, or fail the run (the jti stays recorded for the next relaunch).
    if (grantRetirement) {
      const pendingRetired = await retirePendingGrantsDurably(ctx, grantRetirement);
      if (!pendingRetired) {
        return await fail(
          GATEWAY_GRANT_RETIREMENT_FAILURE,
          'gateway grants of the run could not be retired',
        );
      }
    }

    // Terminal success — CAS on the ownership token: a retired run (relaunched
    // under a new runId while this one was still unwinding) exits quietly. The
    // verdict is the step result so a durable replay sees it too.
    let ownedFinish;
    if (meta.completionPolicyVersion >= 1) {
      let completion;
      try {
        completion = await ctx.step('finish-completion-v1', () =>
          finalizeUnitCompletion({
            store,
            executionId,
            runId,
            plan: planResult.plan,
            expectedUnitPlanIdentity: sectionToolkit.completionUnitPlan
              ? unitPlanIdentity(sectionToolkit.completionUnitPlan)
              : null,
          }),
        );
      } catch {
        return fail(
          'completion_unverified',
          'Completion state could not be read or committed. Work is preserved; review diagnostics before retrying.',
          null,
          { fromStatus: 'RUNNING' },
        );
      }
      if (completion.state === 'retired') return { ok: false, reason: 'retired', intentId };
      if (!['complete', 'partial'].includes(completion.state)) {
        await emitEvent(
          ctx,
          'completion-failed-event-v2',
          'v2.execution.failed',
          completion.message,
        );
        await cleanUpUnusedBranches('branch-cleanup-completion');
        return {
          ok: false,
          reason:
            completion.state === 'unknown' ? 'completion_unverified' : 'completion_inconsistent',
          intentId,
        };
      }
      ownedFinish = true;
    } else
      ownedFinish = await ctx.step('finish-succeeded', async () => {
        try {
          await store.updateExecution({
            executionId,
            projectId,
            status: 'SUCCEEDED',
            startedAt: meta.startedAt,
            completedAt: nowIso(),
            failureReason: null,
            failure: null,
            ...(runId ? { ifOrchestratorRunId: runId } : {}),
          });
          return true;
        } catch (e) {
          if (e?.name === 'ConditionalCheckFailedException') return false;
          throw e;
        }
      });
    if (!ownedFinish) {
      logger.info('retired run skipped terminal success write');
      return { ok: false, reason: 'retired', intentId };
    }
    await emitEvent(ctx, 'succeeded-event', 'v2.execution.succeeded', 'All stages completed');

    // ── PR at fan-in (docs/v2-parallel.md WP6, A3: "execution SUCCEEDED →
    // PR(s) per project prStrategy"). intent-pr: ONE PR per repo from the
    // intent branch onto the base branch, via the source-control service (the
    // v1 unmerged-branch guard lives inside createPullRequest). PR problems
    // never un-succeed the run — every outcome is a loud timeline event. A
    const prResults = await ctx.step('open-pr', async () => {
      if (meta.deliveryPolicyVersion) {
        try {
          return await deps.publishDelivery({
            store,
            meta: { ...meta, orchestratorRunId: runId },
            applicationUrl,
            prTitleTrackerKey,
          });
        } catch {
          // Store/provider uncertainty is delivery uncertainty, never a stage failure.
          return [
            {
              eventType: 'v2.pr.failed',
              summary:
                'Delivery could not be verified. Check delivery to reconcile provider state before retrying.',
            },
          ];
        }
      }

      const verifyCompletion = async () => {
        const records = await store.getCompletionRecords(executionId);
        const receipt = records.meta?.completionValidation;
        if (
          records.meta?.orchestratorRunId !== runId ||
          records.meta?.status !== 'SUCCEEDED' ||
          receipt?.runId !== runId ||
          !['complete', 'partial'].includes(receipt?.state) ||
          receipt?.unitPlanIdentity !== unitPlanIdentity(records.unitPlan)
        )
          throw new Error(
            'Execution ownership, plan or completion decision changed before publication',
          );
        const completion = unitCompletion(records, completionSections(planResult.plan));
        if (!['complete', 'partial'].includes(completion.state))
          throw new Error(completionMessage(completion));
      };
      if (meta.completionPolicyVersion >= 1) {
        try {
          await verifyCompletion();
        } catch {
          return [
            {
              eventType: 'v2.pr.failed',
              summary:
                'Final publication withheld: completion evidence is incomplete or unavailable. Work is preserved; review completion diagnostics.',
            },
          ];
        }
      }
      return openIntentPrs({
        openPr:
          meta.completionPolicyVersion >= 1
            ? async (input) => {
                await verifyCompletion();
                return openPr(input);
              }
            : openPr,
        comparePrBranches,
        store,
        meta,
        executionId,
        runId,
        applicationUrl,
        prTitleTrackerKey,
        log: (m) => logger.info(m),
      });
    });
    for (let i = 0; i < prResults.length; i++) {
      const r = prResults[i];
      await emitEvent(ctx, `pr-event-${i}`, r.eventType, r.summary);
    }
    // Write the opened PR(s) into the graph via the VPC-attached runtime (the
    // orchestrator has no Neptune access). Best-effort: a failure here never
    // un-succeeds a run whose PR already exists on the remote.
    const openedPrs = prResults.map((r) => r.pr).filter(Boolean);
    if (openedPrs.length > 0) {
      if (
        meta.source?.bindingId &&
        meta.source?.resourceId &&
        (!meta.deliveryPolicyVersion ||
          !prResults.some((result) => result.eventType === 'v2.pr.failed'))
      ) {
        const published = await ctx.step('publish-tracker-sync', async () => {
          try {
            await publishTrackerDelivery(store, meta, openedPrs);
            return true;
          } catch (error) {
            logger.error('tracker sync publication failed', error);
            return false;
          }
        });
        if (!published) {
          await emitEvent(
            ctx,
            'tracker-sync-publish-failed',
            'v2.tracker.failed',
            'Tracker synchronization could not be scheduled',
          );
        }
      } else if (meta.source?.bindingId && meta.source?.resourceId) {
        // Only reachable with deliveryPolicyVersion: new histories, new step.
        await emitEvent(
          ctx,
          'tracker-sync-deferred',
          'v2.tracker.blocked',
          trackerDeferredSummary(openedPrs.length, prResults.length),
        );
      }
      const recordResult = await runtimeStep(ctx, 'record-pr', async (invoke) => {
        try {
          return await invoke(
            { command: 'record-pr', projectId, intentId, executionId, prs: openedPrs },
            sessionId,
          );
        } catch (e) {
          logger.error('record-pr dispatch failed', e);
          return { ok: false, reason: 'dispatch_failed' };
        }
      });
      // Trigger the UI refetch AFTER the vertex is written (the runtime's own
      // agent.pr broadcast can be missed if its session was cold at fan-in).
      // This orchestrator event always broadcasts, so the PR appears live.
      if (recordResult?.ok !== false) {
        await emitEvent(
          ctx,
          'pr-recorded',
          'v2.pr.recorded',
          `Recorded ${openedPrs.length} pull request(s)`,
        );
      }
    }
    await cleanUpUnusedBranches('branch-cleanup-succeeded');
    return { ok: true, intentId, stages: runStages.length };
  } catch (err) {
    // Any unexpected throw (runtime transport error, store write failure) — record
    // it so the UI shows FAILED + the message rather than the run silently dying
    // at the durable-function boundary (module INIT crashes used to fail with
    // zero user-visible feedback).
    logger.error('orchestrator failed', err);
    if (err instanceof GatewayGrantRetirementExhaustedError) {
      return await fail(GATEWAY_GRANT_RETIREMENT_FAILURE, err.message);
    }
    return await fail('orchestrator_error', err?.message ?? String(err));
  }
};

// One async stage attempt (docs/v2-parallel.md WP1):
//   1. create a durable callback for the stage verdict (named per attempt so a
//      resume leg is a fresh durable identity),
//   2. dispatch `run-stage-start` to the container in a short durable step —
//      the container runs the stage as a background job and holds HealthyBusy,
//   3. suspend at zero compute until the container completes the callback with
//      the run-stage return contract (state always present — the container
//      normalizes), or the callback times out / stops being heartbeaten.
//
// Every outcome is returned as a value (never thrown): the stage loop has one
// decode path over `result.state`.
//
// Callback guards: `timeout` matches AgentCore's 8h async-job ceiling — a
// stage cannot legitimately outlive it. `heartbeatTimeout` is the
// dead-container detector: the background job beats every ~60s, so a container
// that dies mid-stage surfaces here in minutes instead of hours.
const STAGE_CALLBACK_TIMEOUT = { hours: 8 };
const STAGE_CALLBACK_HEARTBEAT_TIMEOUT = { minutes: 15 };

// Workspace initialization (clone, intent-branch publish, Intent anchor, state
// seed). The synchronous `init-ws` step holds the whole clone inside one
// orchestrator Lambda invocation, so a large repository outlives the 900 s
// function timeout and the durable retry lands on a half-written checkout.
// Runs whose claim carries INIT_WS_MODE_CALLBACK instead dispatch
// `init-ws-start` and suspend on a durable callback, mirroring runStage.
//
// Replay compatibility: the mode rides the memoized `mint-run-id` result, so a
// run that checkpointed under the old code replays exactly `init-ws`; only new
// runs use the probe/callback operation names.
//
// Older environment images: a published environment revision pins the
// AgentCore container it was built from, and one built before init-ws-start
// answers `unknown command`. The side-effect-free probe (no callbackId, so a
// current container refuses with missing_callback_id) detects that BEFORE a
// callback exists, and such runs keep the synchronous step.
//
// Every outcome is returned in init-ws's own {ok, reason, detail} shape so the
// caller's single decode path is unchanged.
export const INIT_WS_MODE_CALLBACK = 'callback';
// Bounds a clone that is still heartbeating but never finishes; generous
// because a repository's size is not known up front.
const INIT_WS_CALLBACK_TIMEOUT = { hours: 2 };
const INIT_WS_CALLBACK_HEARTBEAT_TIMEOUT = { minutes: 15 };

// The container answers an unregistered command with HTTP 400, which AgentCore
// raises as RuntimeClientError ("Received error (400) from runtime") rather
// than returning the body. The probe sends a command and valid JSON, so a 400
// from the runtime can only mean the command is unknown. A body-shaped
// `unknown command` error is accepted too (direct/local transports).
const isUnknownCommandResponse = (res) =>
  typeof res?.error === 'string' && res.error.startsWith('unknown command');
const isUnknownCommandError = (err) =>
  err?.name === 'RuntimeClientError' && /\(400\)/.test(err?.message ?? '');

const initWorkspace = async (
  ctx,
  invokeRuntime,
  {
    mode,
    runtimeStep,
    grantRetirement,
    sessionId,
    orchestratorRunId,
    initPayload,
    stopIntentSession,
  },
) => {
  const runSynchronously = () =>
    runtimeStep(ctx, 'init-ws', (invoke) =>
      invoke({ command: 'init-ws', ...initPayload }, sessionId),
    );
  if (mode !== INIT_WS_MODE_CALLBACK) return runSynchronously();

  // The probe is refused before the runtime reads any execution data, so it
  // carries no grant.
  const support = await ctx.step('init-ws-probe', async () => {
    try {
      const res = await invokeRuntime(
        { command: 'init-ws-start', executionId: initPayload.executionId },
        sessionId,
        { withGatewayGrant: false },
      );
      return { callback: !isUnknownCommandResponse(res) };
    } catch (err) {
      if (isUnknownCommandError(err)) return { callback: false };
      // Transport failures (cold-start timeout, throttling) keep the durable
      // step's retry behavior, exactly as the synchronous init-ws step does.
      throw err;
    }
  });
  if (!support?.callback) return runSynchronously();

  const [initDone, callbackId] = await ctx.createCallback('init-ws-cb', {
    timeout: INIT_WS_CALLBACK_TIMEOUT,
    heartbeatTimeout: INIT_WS_CALLBACK_HEARTBEAT_TIMEOUT,
  });
  // The background job uses the dispatch's grant until it completes the
  // callback, so the jti is memoized for the dispatch (a re-driven dispatch
  // re-signs the same jti) and retired once the callback is in, as runStage
  // does for a stage attempt.
  const gatewayGrantId = grantRetirement
    ? await ctx.step('grant-id-async-init-ws', async () => randomUUID())
    : null;
  const retireGrant = (outcome) =>
    gatewayGrantId
      ? retireGrantDurably(ctx, grantRetirement, {
          stepKey: 'async-init-ws',
          grant: { grantId: gatewayGrantId, executionId: grantRetirement.executionId, outcome },
        })
      : true;
  const settle = async (result) => {
    if (!(await retireGrant(result.ok === false ? 'error' : 'returned'))) {
      throw new GatewayGrantRetirementExhaustedError(gatewayGrantId);
    }
    return result;
  };
  let dispatch;
  try {
    dispatch = await ctx.step('init-ws-dispatch', () =>
      invokeRuntime(
        { command: 'init-ws-start', ...initPayload, orchestratorRunId, callbackId },
        sessionId,
        { gatewayGrantId },
      ),
    );
  } catch (error) {
    if (!(await retireGrant('error'))) {
      throw new GatewayGrantRetirementExhaustedError(gatewayGrantId, { cause: error });
    }
    throw error;
  }
  // The accept only says "job started"; a refusal (a concurrent init job,
  // heartbeat channel unavailable) fails initialization here.
  if (!dispatch || dispatch.ok === false || dispatch.error) {
    return settle({
      ok: false,
      reason: dispatch?.reason ?? 'init_ws_dispatch_failed',
      detail: dispatch?.detail ?? dispatch?.error ?? null,
    });
  }
  try {
    // Callback serdes is pass-through: the container's body arrives as the raw
    // JSON string (see runStage).
    const raw = await initDone;
    const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!result || typeof result !== 'object') {
      return settle({ ok: false, reason: 'init_ws_bad_callback_result' });
    }
    return settle(result);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return settle({ ok: false, reason: 'init_ws_bad_callback_result', detail: err.message });
    }
    // Callback timeout / heartbeat expiry (dead container) / explicit failure.
    // The container job has no deadline of its own, so a clone that outlived
    // the callback would keep the session busy and its activeJobs reservation
    // would refuse a retry. Stop the session before the run is marked FAILED.
    await ctx.step('init-ws-stop', () => stopIntentSession(sessionId));
    return settle({
      ok: false,
      reason: 'init_ws_callback_failed',
      detail: err?.message ?? String(err),
    });
  }
};

const runStage = async (
  ctx,
  invokeRuntime,
  {
    stage,
    unitSlug = null,
    sectionIndex = null,
    suffix = '',
    ids,
    workflowId,
    workflowVersion,
    aidlcRepoRef = null,
    methodologyPins = null,
    methodologyRelease = null,
    scope,
    // Per-run skip overlay (intent-level + accumulated gate-time skips) —
    // forwarded so the container's plan resolution matches the walk's.
    skipStageIds = null,
    // Per-intent composed grid — forwarded for the same plan-parity reason.
    composedGrid = null,
    // Per-intent AI-DLC settings — forwarded for the same plan-parity reason:
    // the container resolves its own plan and must resolve the same policy.
    intentSettings = null,
    // The stock scope a composed grid runs on — forwarded for the same reason.
    // A grid's `scope` names no SCOPE block, so a dispatch without this
    // resolves no policy at all in the container while the walk resolved the
    // base scope's.
    policyScope = null,
    cliModels,
    tierModels = null,
    conversationLanguage = null,
    requestedCli,
    mcpServersByTier,
    customRules,
    laneSyncPolicy = null,
    attachments,
    sessionId,
    cloneInputs,
    resumeFrom,
    retry = null,
    reviewFeedback = null,
    validationRound = 0,
    validationGateId = null,
    // Expected process-row identity for this attempt. The orchestrator already
    // has the resolved plan, so it can reconcile a dead worker even when no
    // callback result arrives to report the id.
    stageInstanceId,
    store,
    // Records the attempt's grant jti as retired once its callback arrives.
    // Null when the deployment issues no grant or has no retirement table.
    retireGatewayGrant = null,
  },
) => {
  // The attempt key names every durable identity for this stage attempt. It
  // carries the unit dimension (docs/v2-parallel.md WP4) and the halt-and-ask
  // round suffix (WP5) so N lanes' instances — and a lane's retry rounds —
  // are distinct callbacks/steps: a collision would make the durable engine
  // memoize one attempt's verdict as another's.
  const attemptKey = `${stage.stageId}${
    unitSlug ? `-s${sectionIndex ?? 'legacy'}-u-${unitSlug}` : ''
  }${suffix}${
    resumeFrom ? `-resume-${resumeFrom}` : ''
  }${reviewFeedback ? `-feedback-${reviewFeedback.batchId ?? 'batch'}` : ''}`;
  const [stageDone, stageCallbackId] = await ctx.createCallback(`stage-cb-${attemptKey}`, {
    timeout: STAGE_CALLBACK_TIMEOUT,
    heartbeatTimeout: STAGE_CALLBACK_HEARTBEAT_TIMEOUT,
  });

  // The grant's jti, memoized per attempt: a re-driven dispatch step re-signs
  // the same jti, so the one retirement below covers every token this attempt
  // handed the runtime. A resume leg is a new attempt and gets a new jti.
  const gatewayGrantId = retireGatewayGrant
    ? await ctx.step(`grant-id-${attemptKey}`, async () => randomUUID())
    : null;

  // End-of-stage retirement: once the callback (or its timeout/failure) is in,
  // the runtime has no more legitimate use for the grant. Fail-closed: the
  // step throws on a write failure and is retried; the attempt does not
  // settle until the jti is retired. Returns false once retries are exhausted
  // (the jti is then recorded on META by retireGrantDurably).
  const retireGrant = async (result) => {
    if (!gatewayGrantId) return true;
    return retireGrantDurably(
      ctx,
      { retireGatewayGrant, store, executionId: ids.executionId },
      {
        stepKey: attemptKey,
        grant: {
          grantId: gatewayGrantId,
          executionId: ids.executionId,
          stageId: stage.stageId,
          stageCallbackId,
          outcome: typeof result?.state === 'string' ? result.state : null,
        },
      },
    );
  };

  const reconcileFailure = async (result) => {
    if (result?.state !== 'FAILED' || !stageInstanceId) return result;
    await ctx.step(`reconcile-stage-${attemptKey}`, () =>
      store.failRunningStageAttempt({
        executionId: ids.executionId,
        stageInstanceId,
        stageCallbackId,
        runtimeError: result.reason ?? 'stage_failed',
      }),
    );
    return result;
  };

  // Every outcome of the attempt — verdict, refusal, bad body, callback
  // timeout or failure — ends the grant's legitimate use.
  // An unretired grant fails the attempt whatever its verdict. The worker may
  // already have written its own verdict (SUCCEEDED, WAITING_FOR_HUMAN) to the
  // attempt row, which failRunningStageAttempt would leave alone, so the row is
  // failed by the retirement-specific reconciliation, fenced by this attempt's
  // callback id and run.
  const settle = async (result) => {
    if (!(await retireGrant(result))) {
      if (stageInstanceId) {
        await ctx.step(`reconcile-stage-grant-${attemptKey}`, () =>
          store.failStageAttemptForGrantRetirement({
            executionId: ids.executionId,
            stageInstanceId,
            stageCallbackId,
            orchestratorRunId: ids.orchestratorRunId ?? null,
            runtimeError: GATEWAY_GRANT_RETIREMENT_FAILURE,
          }),
        );
      }
      return {
        ok: false,
        state: 'FAILED',
        reason: GATEWAY_GRANT_RETIREMENT_FAILURE,
        detail: `stage verdict ${typeof result?.state === 'string' ? result.state : 'unknown'}`,
      };
    }
    return reconcileFailure(result);
  };

  // A dispatch that throws (transport error after the runtime may have
  // accepted the job) still handed the grant out: retire it before the error
  // reaches the run's failure path.
  let dispatch;
  try {
    dispatch = await ctx.step(`run-${attemptKey}`, async () => {
      // gateway_only: a pinned (or legacy inline) config with direct MCP
      // servers never reaches the runtime. Decided inside the existing
      // dispatch step, so step names and order are unchanged for replay; the
      // refusal settles like any other dispatch refusal below.
      if (gatewayOnlyMcp() && hasDirectMcpServers(mcpServersByTier)) {
        return {
          ok: false,
          reason: RUNTIME_MCP_GATEWAY_ONLY,
          detail: RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
        };
      }
      // Answers can add inputs after the initial execution snapshot. Capture
      // them inside this existing durable dispatch step, including on resume,
      // so replay reuses the same invocation and no operation names change.
      const attachmentMeta = await store.getExecution(ids.executionId, { consistentRead: true });
      const answerRecords = await store.getApprovalGuidanceRecords(ids.executionId);
      const currentAttachments = attachmentMeta
        ? executionAttachments({
            attachments: attachmentMeta.attachments,
            answerAttachments: currentAnswerAttachments(attachmentMeta, answerRecords),
          })
        : attachments;
      // The approval may have just committed; an eventually consistent read
      // could omit its guidance from this durably captured invocation.
      const approvalGuidance = buildApprovalGuidance(answerRecords, { stageInstanceId, unitSlug });
      return invokeRuntime(
        {
          command: 'run-stage-start',
          // Launch-latency anchor (cold start metric): stamped at dispatch,
          // INSIDE the step so a memoized replay never re-stamps it. The
          // container computes agentLaunchMs = accept − dispatchedAt, covering
          // the InvokeAgentRuntime hop + any microVM cold start.
          dispatchedAt: nowIso(),
          ...ids,
          stageId: stage.stageId,
          // Unit lane (WP4): run-stage derives the per-unit instance id, stamps
          // the slug on every row/event/broadcast, and scopes the prompt.
          unitSlug,
          sectionIndex,
          workflowId,
          workflowVersion,
          ...(aidlcRepoRef ? { aidlcRepoRef } : {}),
          ...(methodologyPins ? { methodologyPins } : {}),
          ...(methodologyRelease ? { methodologyRelease } : {}),
          scope,
          ...(skipStageIds?.length ? { skipStageIds } : {}),
          ...(composedGrid ? { composedGrid } : {}),
          ...(policyScope ? { policyScope } : {}),
          ...(intentSettings ? { intentSettings } : {}),
          ...(cliModels ? { cliModels } : {}),
          ...(tierModels ? { tierModels } : {}),
          ...(conversationLanguage ? { conversationLanguage } : {}),
          ...(requestedCli ? { requestedCli } : {}),
          ...(mcpServersByTier ? { mcpServersByTier } : {}),
          ...(customRules ? { customRules } : {}),
          ...(laneSyncPolicy && laneSyncPolicy !== 'none' ? { laneSyncPolicy } : {}),
          ...(currentAttachments ? { attachments: currentAttachments } : {}),
          ...(approvalGuidance.length ? { approvalGuidance } : {}),
          // Repository and branch references for source self-heal. AgentCore
          // resolves a short-lived credential directly from the broker.
          ...cloneInputs,
          resumeFrom: resumeFrom ?? null,
          // The validation revision the checkpoint receipts are scoped to. Sent
          // only for a stage with a resolved release policy and only after a
          // "Request changes", so every other payload is unchanged.
          ...(stage.policy && validationRound ? { validationRound } : {}),
          // The gate the revision's feedback lives on, sent under the same
          // condition. A later leg of the revision resumes from whatever gate
          // parked it, so the gate it resumes is not the one that asked for
          // changes; naming the validation gate is what keeps the personas on the
          // real feedback.
          ...(stage.policy && validationRound && validationGateId ? { validationGateId } : {}),
          ...(retry ? { retry } : {}),
          reviewFeedback: reviewFeedback
            ? {
                batchId: reviewFeedback.batchId ?? null,
                prompt: reviewFeedback.prompt,
                targets: reviewFeedback.targets ?? [],
              }
            : null,
          stageCallbackId,
        },
        sessionId,
        { policy: stage.policy ?? null, gatewayGrantId },
      );
    });
  } catch (error) {
    if (!(await retireGrant({ state: 'FAILED' }))) {
      throw new GatewayGrantRetirementExhaustedError(gatewayGrantId, { cause: error });
    }
    throw error;
  }
  // The accept response only says "job started" — a refusal (unknown command on
  // an old container, duplicate job, missing fields) fails the stage HERE; the
  // verdict for an accepted job always travels through the callback.
  if (!dispatch || dispatch.ok === false || dispatch.error) {
    return settle({
      ok: false,
      state: 'FAILED',
      reason: dispatch?.reason ?? 'stage_dispatch_failed',
      detail: dispatch?.detail ?? dispatch?.error ?? null,
    });
  }

  try {
    // createCallback's default serdes is PASS-THROUGH (unlike steps): the
    // container's SendDurableExecutionCallbackSuccess body arrives as the raw
    // JSON string. Decode defensively — a malformed body is a stage failure,
    // not an orchestrator crash.
    const raw = await stageDone;
    const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!result || typeof result !== 'object') {
      return settle({
        ok: false,
        state: 'FAILED',
        reason: 'stage_bad_callback_result',
      });
    }
    return settle(result);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return settle({
        ok: false,
        state: 'FAILED',
        reason: 'stage_bad_callback_result',
        detail: err.message,
      });
    }
    // Callback timeout / heartbeat expiry (dead container) / explicit failure.
    return settle({
      ok: false,
      state: 'FAILED',
      reason: 'stage_callback_failed',
      detail: err?.message ?? String(err),
    });
  }
};

const nowIso = () => new Date().toISOString();

// The stage that runs after `stage` in the FLAT plan order, or null when this
// is the run's final stage (upstream 2.2.6: `next_stage: string | null`, the
// gate names it verbatim — "Complete workflow" when null). Matched by
// stageInstanceId (unique per plan) with a stageId fallback for the degenerate
// no-instance-id case; a stage not in the plan yields null rather than a guess.
const nextStageIdAfter = (runStages = [], stage = {}) => {
  const ix = runStages.findIndex((s) =>
    stage.stageInstanceId != null
      ? s.stageInstanceId === stage.stageInstanceId
      : s.stageId === stage.stageId,
  );
  if (ix < 0) return null;
  return runStages[ix + 1]?.stageId ?? null;
};

// The learnings ritual's payload on an approve answer. Tolerant of
// the shapes the answer endpoint writes, and deliberately strict about emptiness:
// whitespace is "nothing to add", which is a recorded decision, not a learning.
// The reason a human gave for `override-and-approve`, bounded like every other
// free text the engine persists from a gate answer. `null` when absent.
const gateOverrideReason = (answer) => {
  const raw = typeof answer === 'string' ? null : (answer?.reason ?? null);
  const text = String(raw ?? '')
    .trim()
    .slice(0, OVERRIDE_REASON_MAX);
  return text || null;
};

const gateLearnings = (answer) => {
  const raw = typeof answer === 'string' ? null : (answer?.learnings ?? answer?.learning ?? null);
  return String(raw ?? '').trim();
};

// The artifact TYPES a stage left behind, taken from the container's graph read
// of the artifact heads. `null` in ⇒ `null` out: "not observed" must never be
// mistaken for "produced nothing".
const producedArtifactTypes = (producedHeads) =>
  Array.isArray(producedHeads)
    ? [...new Set(producedHeads.map((head) => head?.artifactType).filter(Boolean))]
    : null;

// The `awaitEngineGate` result shape for a gate row read directly.
const asEngineGateResult = (gate) =>
  !gate || gate.status === 'superseded' || !gate.answer ? { superseded: true } : { gate };

const findingLine = (item) =>
  [
    item.severity === 'blocking' ? `- ⛔ BLOCKING — ${item.title}` : `- ⚠️ ${item.title}`,
    item.remediation ? `: ${item.remediation}` : '',
    // The verbatim words, on their own indented quote line. A maintained dissent
    // whose text is only in `detail` never reaches the human reading the gate,
    // and a paraphrase of an objection is a different objection.
    item.quote ? `\n    > ${String(item.quote).replaceAll('\n', '\n    > ')}` : '',
  ].join('');

const validationPrompt = ({
  stage,
  outputArtifactTypes = [],
  round = 0,
  skipTargets = [],
  nextStageId = null,
  recomposeTargets = [],
  // Gate preconditions. Empty on every run without a
  // resolved release policy, and an empty list renders NOTHING — the prompt is
  // then byte-identical to the pre-findings one.
  findings = [],
  // The learnings ritual, or null when the scope does not run it.
  // `null` renders NOTHING, which is what keeps every other run's prompt
  // byte-identical.
  learnings = null,
  // The Build-and-Test loop-back offer (resolveLoopBackOffer). Without a
  // recommendation it renders NOTHING, which is what keeps every other run's
  // prompt byte-identical. A recommendation the gate cannot offer (cap spent, or
  // no linear target) is still SHOWN with its reason: a withheld option the human
  // cannot see the reason for is exactly the silent block §8.1 invariant 5
  // forbids.
  loopBack = null,
}) => {
  const artifacts = outputArtifactTypes.length
    ? outputArtifactTypes.join(', ')
    : 'no declared artifacts';
  const blocking = findings.filter((item) => item.severity === 'blocking');
  const overridable = blocking.filter((item) => item.overridable);
  return [
    `Review stage ${stage.stageId}${round ? ` (revision ${round})` : ''}.`,
    '',
    `Produced artifacts: ${artifacts}.`,
    '',
    // Name the COMPUTED next stage (upstream 2.2.6) — never a guessed one.
    nextStageId
      ? `Choose approve to continue to ${nextStageId}, or request-changes with feedback to send this stage back to the agent.`
      : 'This is the final stage — choose approve to complete the workflow, or request-changes with feedback to send this stage back to the agent.',
    ...(skipTargets.length
      ? [
          '',
          `Skip ahead (optional): approve may carry { "skipTo": "<stageId>" } to jump to one of [${skipTargets.join(
            ', ',
          )}] — every stage in between is CONDITIONAL and will be marked SKIPPED; the target stage runs in full.`,
        ]
      : []),
    ...(recomposeTargets.length
      ? [
          '',
          `Reshape (optional): approve may carry { "recompose": { "skip": ["<stageId>", …] } } to drop any of [${recomposeTargets.join(
            ', ',
          )}] — an arbitrary selection of later CONDITIONAL stages, marked SKIPPED in place; downstream stages treat their outputs as absent by design.`,
        ]
      : []),
    ...(findings.length
      ? [
          '',
          '## Findings for your decision',
          '',
          ...findings.map(findingLine),
          ...(overridable.length > 0
            ? [
                '',
                `Choose override-and-approve to accept ${overridable.length} blocking finding(s) on the record — your name and the finding codes are stored with the approval.`,
              ]
            : []),
          ...(blocking.length > 0 && overridable.length === 0
            ? [
                '',
                'A blocking finding cannot be overridden here: request-changes re-runs the stage so it can be resolved.',
              ]
            : []),
        ]
      : []),
    ...(learnings
      ? [
          '',
          '## Anything to add for next time?',
          '',
          // Upstream asks even with zero candidates, so the section is
          // unconditional once the ritual is on — the empty case is the answer
          // "nothing", which is itself recorded.
          ...(learnings.candidates?.length
            ? ['Candidates this stage surfaced:', ...learnings.candidates.map((c) => `  - ${c}`)]
            : ['This stage surfaced no candidates.']),
          'Your approve answer may carry { "learnings": "<text>" } to record a project guardrail for future intents — or leave it empty.',
        ]
      : []),
    ...(loopBack?.reason
      ? [
          '',
          loopBack.atCap
            ? '## The agent recommends going back to the code, but the loop-back limit is spent'
            : '## The agent recommends going back to the code',
          '',
          `Reason: ${loopBack.reason}`,
          // The same sentence the gate row carries, so the prompt and the review
          // UI cannot drift apart.
          loopBackNote({ loopBack, stageId: stage.stageId }),
        ]
      : []),
  ].join('\n');
};

export const lambdaHandler = withDurableExecution(handler);
// Exported for unit tests that drive the control flow with a fake DurableContext.
export const __durableHandler = handler;
