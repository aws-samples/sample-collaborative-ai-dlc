import {
  authenticationCommandFailure,
  authenticationCommandHandlers,
} from './authentication-command-registry.js';
// AgentCore Runtime HTTP server — the container contract.
//
// Bedrock AgentCore Runtime requires a container that listens on 0.0.0.0:8080
// (ARM64) and serves:
//   GET  /ping         → 200 { status: "Healthy" | "HealthyBusy" }
//                        HealthyBusy keeps the runtime SESSION alive while a stage
//                        runs (a stage can take many minutes).
//   POST /invocations  → run a command; JSON in, JSON out.
//
// The SAME session id routes to the SAME microVM, so the git checkout from
// init-ws persists across run-stage invocations — that's how we keep filesystem
// state between stages without our own pool/lease machinery.
//
// Invocation payloads:
//   { "command": "init-ws",  ...initWs args }
//   { "command": "init-ws-start", ...initWs args, callbackId }
//     → accepts in ms, runs init-ws as a background job (clone + branch
//       publish can outlive the orchestrator Lambda), completes the
//       orchestrator's durable callback with init-ws's {ok, reason, detail}.
//   { "command": "native-prepare-start", projectId, intentId, executionId, callbackId,
//     orchestratorRunId? }
//     → accepts in ms like init-ws-start; a background job prepares the
//       workspace of a NATIVE intent on the workspace storage (directory,
//       checkouts, attachments) and completes the orchestrator's durable
//       callback with {ok, reason, detail}. What belongs to the intent is read
//       from its execution row, not from the payload.
//   { "command": "native-turn-start", projectId, intentId, executionId, callbackId,
//     orchestratorRunId?,
//     turn: { kind: "start" | "answer" | "continue" | "resume", reply? } }
//     → accepts in ms; a background job runs the intent's coding CLI in its
//       workspace (once, or again where the conversation was lost) and
//       completes the durable callback with how the turn
//       ended: {ok, result: "waiting" | "continue" | "done" | "needs-attention",
//       message, ...} or {ok: false, result: "failed", reason, detail}. Only an
//       "answer" brings something, the reply of a member.
//   { "command": "run-stage", ...runStage args }
//   { "command": "run-stage-start", ...runStage args, stageCallbackId }
//     → accepts in ms, runs the stage as a background job, completes the
//       orchestrator's durable callback on exit (docs/v2-parallel.md WP1).
//       The busy tracker is held for the job's lifetime so /ping reports
//       HealthyBusy and AgentCore keeps the session alive while it runs.
//   { "command": "promote-units", projectId, intentId, executionId, stageInstanceId? }
//     → WP3: re-parse the approved unit-of-work-dependency artifact into the
//       UNITPLAN/UNIT scheduling rows + the Neptune traceability mirror.
//   { "command": "derive-artifacts", projectId, intentId, executionId, stageInstanceId?,
//     artifactTypes?, enrichment?, requestedCli?, cliModels? }
//     → rebuild the fine-grained graph projection from canonical artifact markdown.
//       `enrichment` ('off'|'llm') is the Admin toggle snapshotted on the execution;
//       'llm' adds bounded summary metadata via a one-shot agent-CLI call.
//   { "command": "create-workflow-checkpoint", projectId, intentId, executionId,
//     sourceStageInstanceId? }
//     → freeze the latest completed workflow boundary for native export.
//   { "command": "init-lane",  ...initLane args }   → WP5: prepare a unit
//       lane's session workspace (clone + unit branch off intent HEAD + push).
//   { "command": "merge-lane", ...mergeLane args }  → WP5: serialized --no-ff
//       merge of a finished lane's branch into the intent branch (runs in the
//       INTENT session; the orchestrator holds the merge lock).
//   { "command": "reconcile-lane", ...reconcileLane args } → merge the latest
//       intent head into a unit branch before making its draft PR ready.
//   { "command": "refresh-intent", ...refreshIntentWorkspace args } → reset the
//       intent session checkout to the remote after provider-side integration.
//   { "command": "resolve-conflict", ...resolveConflict args } → WP6: the
//       scoped conflict-resolution stage (lane session; engine merges +
//       verifies + concludes, the agent only edits the conflicted files).
//   { "command": "record-unit-pr", unitPrs:[...] } → best-effort Neptune
//       projection for unit review PRs; DDB remains scheduling truth.
//   { "command": "record-learning", projectId, intentId, executionId,
//     stageInstanceId?, stageId?, learnings, recordedBy?, recordedByName? }
//     → the learnings ritual: write a human-authored learning offered at an
//       approval gate into the project rule stack. Never fails the run.
//   { "command": "discussion-assist-start", ...discussion args }
//     → accepts in ms, runs Quorum's one-shot discussion answer in a background
//       job, then updates the pending DiscussionMessage and broadcasts it.
//   { "command": "quorum-edit-plan-start", ...quorum edit args, callbackId }
//     → accepts in ms; a background job analyzes the downstream impact of a
//       requested document edit, produces a structured update plan, and
//       completes the orchestrator's durable callback with it.
//   { "command": "quorum-edit-apply-start", ...quorum edit args, callbackId }
//     → accepts in ms; a background job applies the APPROVED plan (bounded
//       one-shot rewrites + drift bookkeeping + re-derive) and completes the
//       orchestrator's durable callback with the outcome.
//   { "command": "repair-structure", projectId, intentId, executionId,
//     artifactTypes?, requestedCli?, cliModels? }
//     → ops remediation: reconstruct LOST machine-parsed structured blocks
//       from each damaged artifact's own prose (validated through the real
//       extractor before any write), then re-derive the projection.
//
// The dispatcher is pure (handlers injected) so it is unit-tested without a
// socket; createServer wires the real commands + clients.

import { Logger } from '@aws-lambda-powertools/logger';
import http from 'node:http';
import { createProcessStore } from '../shared/v2-process-store.js';
import { commandDefinition } from './command-registry.js';
import { installProcessGroupShutdown } from './cli/spawn.js';
import { prepareCredentialInvocation } from './invocation-context.js';
import { currentGatewayGrant, runWithGatewayGrant } from './mcp/gateway-context.js';
import { resolveInvocationSandbox, withSandbox } from './sandbox/launcher.js';
import {
  captureSandboxSettings,
  dispatchedSandbox,
  readSandboxSettings,
} from '../shared/sandbox-settings.js';
import { validateSandboxConfig } from '../shared/sandbox-config.js';
import {
  blobAccessFor,
  createRemoteGraphAccess,
  createRemoteProcessStore,
  directGraphTripwire,
  misconfiguredGraphAccess,
  misconfiguredProcessStore,
} from './engine-data-client.js';
import { localEngineGraph } from './engine-graph.js';
import { pinCustomRuleVersions } from '../shared/custom-rule-versions.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore' } });

// Track whether a stage is currently running so /ping can report HealthyBusy.
export const createBusyTracker = () => {
  let busy = 0;
  return {
    enter() {
      busy += 1;
    },
    leave() {
      busy = Math.max(0, busy - 1);
    },
    get status() {
      return busy > 0 ? 'HealthyBusy' : 'Healthy';
    },
  };
};

export const createRecordLearningHandler =
  ({ recordLearning, store, openGraph, openEngineGraph, broadcast }) =>
  (payload) =>
    recordLearning(payload, { store, openGraph, openEngineGraph, broadcast });

// The run-stage-start handler of the server. The job maps live for the
// container, not the request, so a dispatch retry sees the running or
// finished job; the stage runs with the request's context. The command module
// is passed in because the server loads its commands lazily.
export const createRunStageStartHandler = ({ createRunStageStart, runStage, ...deps }) => {
  const activeJobs = new Map();
  const completedJobs = new Map();
  return (payload, context) =>
    createRunStageStart({
      ...deps,
      runStage: (stagePayload) => runStage(stagePayload, context),
      activeJobs,
      completedJobs,
    })(payload);
};

// Dispatch one parsed invocation to the right command handler. PURE of HTTP —
// returns { statusCode, body }. `handlers` = { initWs, runStage }; `busy` is the
// tracker so a long run-stage flips /ping to HealthyBusy.
export const dispatchInvocation = async ({
  payload,
  handlers,
  busy,
  prepareInvocation = null,
  prepareSandbox = null,
  now = () => new Date().toISOString(),
}) => {
  const command = payload?.command;
  if (!command) {
    logger.warn('dispatch rejected: missing command');
    return { statusCode: 400, body: { error: 'missing "command"' } };
  }
  const definition = commandDefinition(command);
  const handler = definition ? handlers[definition.handler] : null;
  if (!handler) {
    logger.warn('dispatch rejected: unknown command', { command });
    return { statusCode: 400, body: { error: `unknown command "${command}"` } };
  }

  busy?.enter();
  let credentialSession = null;
  try {
    // Credential preparation and the sandbox policy both read the execution's
    // META, so they run under the invocation's grant like the handler does.
    const result = await runWithGatewayGrant(payload.gatewayGrant ?? null, async () => {
      const context =
        prepareInvocation && definition.agentAuth
          ? await prepareInvocation(payload, definition.agentAuth)
          : {};
      const handlerPayload = { ...payload };
      delete handlerPayload.agentCredentialGrant;
      delete handlerPayload.gatewayGrant;
      credentialSession = context.credentialSession ?? null;
      delete handlerPayload.sandbox;
      delete handlerPayload.agentSandbox;
      const operation = () =>
        credentialSession
          ? credentialSession.run(() => handler(handlerPayload, context))
          : handler(handlerPayload, context);
      const sandbox =
        prepareSandbox && (definition.agentAuth || command === 'verify-mcp')
          ? await prepareSandbox(payload)
          : null;
      return sandbox ? withSandbox(sandbox, operation) : operation();
    });
    // Command-level failures are part of the application protocol. Keep them on
    // HTTP 200 so Bedrock AgentCore returns the JSON body to the orchestrator
    // instead of turning the response into an SDK transport exception. Log them
    // so a swallowed failure (e.g. a checkpoint that silently didn't apply) is
    // diagnosable from the container logs.
    if (result?.ok === false) {
      logger.warn('command returned failure', {
        command,
        reason: result.reason,
        detail: result.detail,
        error: result.error,
      });
    }
    return { statusCode: 200, body: { ...result, command, at: now() } };
  } catch (e) {
    const failure = authenticationCommandFailure(command, e);
    if (failure) {
      logger.warn('Authentication command failed', { command, code: failure.code });
      return { statusCode: 200, body: { ...failure, command, at: now() } };
    }
    logger.error('command threw', e, { command });
    return { statusCode: 500, body: { error: e.message, command } };
  } finally {
    await credentialSession?.release();
    busy?.leave();
  }
};

const readJsonBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });

// Build the HTTP server. `handlers` = { initWs, runStage } already bound to their
// deps; `busy` defaults to a fresh tracker.
export const createServer = ({
  handlers,
  busy = createBusyTracker(),
  prepareInvocation = null,
  prepareSandbox = null,
  now = () => new Date().toISOString(),
}) => {
  return http.createServer(async (req, res) => {
    const send = (statusCode, body) => {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && req.url === '/ping') {
      // No time_of_last_update: a value that advances on every ping reads as a
      // continuous status change, so AgentCore never applies the idle timeout
      // and every session lives until its maximum lifetime. Without the field
      // the platform tracks status changes itself.
      return send(200, { status: busy.status });
    }
    if (req.method === 'POST' && req.url === '/invocations') {
      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (e) {
        return send(400, { error: e.message });
      }
      const { statusCode, body } = await dispatchInvocation({
        payload,
        handlers,
        busy,
        prepareInvocation,
        prepareSandbox,
        now,
      });
      return send(statusCode, body);
    }
    return send(404, { error: 'not found' });
  });
};

// With engine-data enabled the engine's process state goes through the
// engine-data Lambda under each invocation's grant. That is only coherent when
// the built-in MCP also runs remotely; otherwise the store fails closed.
export const processStoreFor = ({
  env = process.env,
  ddb,
  createLocal = createProcessStore,
  createRemote = createRemoteProcessStore,
  misconfigured = misconfiguredProcessStore,
} = {}) => {
  if (!env.ENGINE_DATA_FUNCTION) return createLocal({ ddb, tableName: env.V2_PROCESS_TABLE });
  if (!env.AIDLC_MCP_GATEWAY_URL) {
    logger.error('engine data is enabled without the MCP Gateway; process store disabled');
    return misconfigured('Engine data requires the MCP Gateway');
  }
  return createRemote({ grant: currentGatewayGrant });
};

// The engine's Neptune access, chosen once with the process store. With engine
// data enabled every engine graph operation goes to engine-data under the
// invocation's grant and the direct opener handed to commands is a tripwire, so
// a path that still opens its own connection fails rather than using the
// runtime role. `engineData` lets commands refuse work no grant can authorize.
export const graphAccessFor = ({
  env = process.env,
  openGraph,
  createLocal = localEngineGraph,
  createRemote = createRemoteGraphAccess,
} = {}) => {
  if (!env.ENGINE_DATA_FUNCTION) {
    return { engineData: false, openGraph, openEngineGraph: createLocal({ openGraph }) };
  }
  const tripwire = directGraphTripwire();
  if (!env.AIDLC_MCP_GATEWAY_URL) {
    logger.error('engine data is enabled without the MCP Gateway; graph access disabled');
    return {
      engineData: true,
      openGraph: tripwire,
      openEngineGraph: misconfiguredGraphAccess('Engine data requires the MCP Gateway'),
    };
  }
  return {
    engineData: true,
    openGraph: tripwire,
    openEngineGraph: createRemote({ grant: currentGatewayGrant }),
  };
};

// The checkpoint's custom-rule pinning as a semantic operation. With engine
// data enabled engine-data pins the rules the execution META lists, under the
// invocation's grant; the runtime S3 client is not used.
export const customRulePinsFor = ({ env = process.env, s3, blobs } = {}) => {
  if (!env.ENGINE_DATA_FUNCTION) {
    return ({ rules }) => pinCustomRuleVersions({ s3, bucket: env.ARTIFACTS_BUCKET, rules });
  }
  const access = blobs ?? blobAccessFor({ env });
  return async ({ rules }) => (rules.length ? access.pinCustomRuleVersions() : []);
};

// The platform sandbox settings, read with the runtime role unless enforced
// runtime grants stripped its process-table access (RUNTIME_DATA_ACCESS, set by
// Terraform with that role). Until then an engine-data runtime still reads them,
// so a payload from a dispatcher not yet sending `agentSandbox` keeps working.
export const sandboxSettingsReaderFor = ({ env = process.env, ddb } = {}) =>
  env.RUNTIME_DATA_ACCESS === 'engine_data_only'
    ? null
    : () => readSandboxSettings({ ddb, tableName: env.V2_PROCESS_TABLE });

// The invocation's SRT policy: the execution's captured policy (read through the
// store, never from the payload), or the current settings for drafts and
// standalone operations. Those take the policy the dispatching control plane
// resolved (`agentSandbox`), else the settings read with the runtime role; with
// `readSettings` null (enforced grants) an invocation without one is refused.
export const createSandboxPreparation =
  ({ store, readSettings }) =>
  async (payload) => {
    const sandbox = await resolveInvocationSandbox({
      payload,
      store,
      readCurrent: async () => {
        const dispatched = dispatchedSandbox(payload.agentSandbox);
        if (dispatched) return dispatched;
        if (!readSettings) {
          throw new Error('This invocation carries no sandbox configuration');
        }
        return captureSandboxSettings(await readSettings());
      },
    });
    if (sandbox.enabled) sandbox.settings = validateSandboxConfig(sandbox.settings);
    logger.info('invocation sandbox configuration', {
      command: payload.command,
      executionId: payload.executionId || payload.intentId,
      sandboxEnabled: sandbox.enabled,
      sandboxVersion: sandbox.version ?? null,
    });
    return sandbox;
  };

// The `capabilities` handler of this server. `cliChecks` is the CLI check made
// once at start (cli/discover.js); the CLIs with a credential are the providers
// this invocation leased one for, so a call that carries no credential reports
// every CLI as not authed and starts none.
export const capabilitiesHandlerFor =
  ({ capabilities, cliChecks }) =>
  (payload, context) =>
    capabilities(payload, {
      env: context.env,
      discoverInstalledClis: async () => cliChecks.installed,
      failedCliChecks: cliChecks.failed,
      authenticatedProviders: context.resolvedProviders,
      materialTypes: context.materialTypes ?? [],
    });

// Container entry: wire the real commands + clients, then listen on 8080.
const main = async () => {
  const {
    ddb,
    s3,
    openGraph: openDirectGraph,
    broadcastToIntent,
    sendStageCallbackSuccess,
    sendStageCallbackHeartbeat,
  } = await import('./clients.js');
  const { initWs } = await import('./commands/init-ws.js');
  const { runStage } = await import('./commands/run-stage.js');
  const { createRunStageStart } = await import('./commands/run-stage-start.js');
  const { createInitWsStart } = await import('./commands/init-ws-start.js');
  const { createPrReviewStart, runPrReviewSession } = await import('./commands/pr-review.js');
  const { createNativePrepareStart, nativePrepare } = await import('./commands/native-prepare.js');
  const { createNativeTurnStart, nativeTurn } = await import('./commands/native-turn.js');
  const { createDiscussionAssistStart } = await import('./commands/discussion-assist-start.js');
  const { createComposePlanStart } = await import('./commands/compose-plan-start.js');
  const { createQuorumEditPlanStart } = await import('./commands/quorum-edit-plan-start.js');
  const { createQuorumEditApplyStart } = await import('./commands/quorum-edit-apply-start.js');
  const { repairStructure } = await import('./commands/repair-structure.js');
  const { promoteUnits } = await import('./commands/promote-units.js');
  const { deriveArtifacts } = await import('./commands/derive-artifacts.js');
  const { createWorkflowCheckpoint } = await import('./commands/create-workflow-checkpoint.js');
  const { recordPr } = await import('./commands/record-pr.js');
  const { recordLearning } = await import('./commands/record-learning.js');
  const { recordUnitPr } = await import('./commands/record-unit-pr.js');
  const { initLane, mergeLane, reconcileLane, refreshIntentWorkspace } =
    await import('./commands/lane.js');
  const { resolveConflict } = await import('./commands/resolve-conflict.js');
  const { inspect } = await import('./commands/inspect.js');
  const { capabilities } = await import('./commands/capabilities.js');
  const { managedRuntimeCheck } = await import('./commands/managed-runtime-check.js');
  const { verifyMcp } = await import('./commands/verify-mcp.js');
  const { catalogAccessFor } = await import('./block-loader.js');
  const { materializeStage, renderRulesDoc } = await import('./stage-materializer.js');
  const { checkoutRepos } = await import('./workspace.js');
  const { checkInstalledClis } = await import('./cli/discover.js');

  const workspaceDir = process.env.V2_WORKSPACE_DIR || '/mnt/workspace';
  const mcpEntry = process.env.V2_MCP_ENTRY || new URL('./mcp/index.js', import.meta.url).pathname;
  const store = processStoreFor({ env: process.env, ddb });
  const { engineData, openGraph, openEngineGraph } = graphAccessFor({
    env: process.env,
    openGraph: openDirectGraph,
  });
  const graphDeps = { openGraph, openEngineGraph };
  if (engineData && !process.env.AIDLC_MCP_GATEWAY_URL) {
    logger.error('engine data is enabled without the MCP Gateway; catalog access disabled');
  }
  const catalog = catalogAccessFor({ env: process.env });
  const customRulePins = customRulePinsFor({ env: process.env, s3 });
  const cliChecks = await checkInstalledClis();
  const installedClis = cliChecks.installed;
  const invocationContext = (payload, authMode) =>
    prepareCredentialInvocation({ payload, authMode, store, ddb, env: process.env, installedClis });

  // Publish a process-state payload on the intent's realtime channel. The
  // payload carries its own intentId (the command stamps it), so fan-out is keyed
  // off the payload rather than a closed-over id.
  const broadcast = (payload) => broadcastToIntent(payload?.intentId, payload);

  const handlers = {
    initWs: (p) => initWs(p, { store, ...graphDeps, checkoutRepos, workspaceDir, broadcast }),
    runStage: (p, context) =>
      runStage(
        { ...p, workspaceDir },
        {
          store,
          loadLibrary: catalog.loadLibrary,
          loadBlockBody: catalog.loadBlockBody,
          loadBlockScript: catalog.loadBlockScript,
          loadConductor: catalog.loadConductor,
          materializeStage,
          renderRulesDoc,
          mcpEntry,
          ...graphDeps,
          availableClis: context.availableClis,
          credentialBindings: context.credentialBindings,
          missingCredentialBindings: context.missingCredentialBindings,
          broadcast,
          env: context.env,
        },
      ),
    inspect: (p) =>
      inspect(p, {
        ...graphDeps,
        engineData,
        maintenance: process.env.AIDLC_RUNTIME_MAINTENANCE === 'true',
      }),
    capabilities: capabilitiesHandlerFor({ capabilities, cliChecks }),
    managedRuntimeCheck: (p) => managedRuntimeCheck(p, { workspaceDir }),
    verifyMcp: (p) => verifyMcp(p),
    ...authenticationCommandHandlers(),
    // WP3: freeze the approved unit DAG into UNITPLAN/UNIT rows + the graph
    // mirror. Dispatched by the orchestrator after the producing stage
    // succeeds (docs/v2-parallel.md).
    promoteUnits: (p) => promoteUnits(p, { store, ...graphDeps, broadcast }),
    deriveArtifacts: (p, context) =>
      deriveArtifacts(p, {
        store,
        ...graphDeps,
        broadcast,
        availableClis: context.availableClis,
        env: context.env,
      }),
    createWorkflowCheckpoint: (p) =>
      createWorkflowCheckpoint(p, {
        store,
        ...graphDeps,
        pinCustomRuleVersions: customRulePins,
      }),
    // Fan-in PR record: write the opened PR(s) into the graph (the orchestrator
    // has no Neptune access, so it forwards the structured PR data here).
    recordPr: (p) => recordPr(p, { store, ...graphDeps, broadcast }),
    // Learnings ritual: the human's gate answer becomes a durable
    // project learning here, because the orchestrator has no Neptune access.
    recordLearning: createRecordLearningHandler({
      recordLearning,
      store,
      ...graphDeps,
      broadcast,
    }),
    recordUnitPr: (p) => recordUnitPr(p, { store, ...graphDeps, broadcast }),
    // WP5 unit lanes: engine-owned lane git (docs/v2-parallel.md A3). init-lane
    // runs in the lane's own session; merge-lane in the intent session.
    initLane: (p) => initLane({ ...p, workspaceDir }, { store, broadcast }),
    mergeLane: (p) => mergeLane({ ...p, workspaceDir }, { store, broadcast }),
    reconcileLane: (p) => reconcileLane({ ...p, workspaceDir }, { store, broadcast }),
    refreshIntent: (p) => refreshIntentWorkspace({ ...p, workspaceDir }, {}),
    // WP6: the scoped conflict-resolution stage (lane session). The engine
    // merges/verifies/concludes; the agent CLI only edits conflicted files.
    resolveConflict: (p, context) =>
      resolveConflict(
        { ...p, workspaceDir },
        {
          store,
          availableClis: context.availableClis,
          mcpEntry,
          broadcast,
          env: context.env,
        },
      ),
  };
  // Async stage invocation (WP1): shares the sync handler's whole deps bag; the
  // background job holds the SAME busy tracker the server uses for /ping, so
  // the session stays HealthyBusy for the job's lifetime.
  const busy = createBusyTracker();
  const reviewJobs = new Map();
  const completedReviewJobs = new Map();
  handlers.prReviewStart = (p, context) =>
    createPrReviewStart({
      run: (q) =>
        runPrReviewSession(q, {
          store,
          workspaceDir,
          mcpEntry,
          env: context.env,
          availableClis: context.availableClis,
        }),
      sendCallbackSuccess: sendStageCallbackSuccess,
      sendCallbackHeartbeat: sendStageCallbackHeartbeat,
      busy,
      activeJobs: reviewJobs,
      completedJobs: completedReviewJobs,
    })(p);
  handlers.runStageStart = createRunStageStartHandler({
    createRunStageStart,
    runStage: (q, context) => handlers.runStage(q, context),
    sendCallbackSuccess: sendStageCallbackSuccess,
    sendCallbackHeartbeat: sendStageCallbackHeartbeat,
    busy,
  });
  // Async workspace initialization: init-ws as a background job so a large
  // clone is not bounded by the orchestrator Lambda's function timeout. The
  // job maps live for the container, not the request, so a dispatch retry
  // sees the running or finished job.
  const initJobs = new Map();
  const initCompletedJobs = new Map();
  handlers.initWsStart = (p) =>
    createInitWsStart({
      initWs: (q) => handlers.initWs(q),
      sendCallbackSuccess: sendStageCallbackSuccess,
      sendCallbackHeartbeat: sendStageCallbackHeartbeat,
      busy,
      activeJobs: initJobs,
      completedJobs: initCompletedJobs,
    })(p);
  // The workspace of a native intent. Its directory is on the workspace
  // storage and follows from the invocation's intent, where every platform
  // command works in the one `workspaceDir` of its session.
  // Prepare and a turn of one execution share a reservation, so neither runs
  // beside the other in this session; each remembers its own finished jobs.
  const nativeJobs = new Map();
  const nativePrepareCompletedJobs = new Map();
  handlers.nativePrepareStart = (p) =>
    createNativePrepareStart({
      nativePrepare: (q) => nativePrepare(q, { store, checkoutRepos }),
      sendCallbackSuccess: sendStageCallbackSuccess,
      sendCallbackHeartbeat: sendStageCallbackHeartbeat,
      busy,
      activeJobs: nativeJobs,
      completedJobs: nativePrepareCompletedJobs,
    })(p);
  // One turn of a native intent's coding CLI, with the invocation's agent
  // credentials and sandbox policy, as a stage run has them.
  const nativeTurnCompletedJobs = new Map();
  handlers.nativeTurnStart = (p, context) =>
    createNativeTurnStart({
      nativeTurn: (q) =>
        nativeTurn(q, {
          store,
          env: context.env,
          availableClis: context.availableClis,
          missingCredentialBindings: context.missingCredentialBindings,
          broadcast,
        }),
      sendCallbackSuccess: sendStageCallbackSuccess,
      sendCallbackHeartbeat: sendStageCallbackHeartbeat,
      busy,
      activeJobs: nativeJobs,
      completedJobs: nativeTurnCompletedJobs,
    })(p);
  const discussionJobs = new Map();
  handlers.discussionAssistStart = (p, context) =>
    createDiscussionAssistStart({
      ...graphDeps,
      engineData,
      store,
      broadcast,
      availableClis: context.availableClis,
      env: context.env,
      mcpEntry,
      busy,
      activeJobs: discussionJobs,
    })(p);
  // Composer proposals (Adaptive Workflows): grounded scope/grid proposals for
  // a DRAFT intent (front/report) or a parked run (inflight). Proposal-only —
  // applying it is the intents lambda's job, never this container's.
  const composeJobs = new Map();
  handlers.composePlanStart = (p, context) =>
    createComposePlanStart({
      ...graphDeps,
      store,
      loadLibraryFn: catalog.loadLibrary,
      loadBlockBodyFn: catalog.loadBlockBody,
      listMergedBlocksFn: catalog.listMergedBlocks,
      listReleaseBlocksFn: catalog.listReleaseBlocks,
      broadcast,
      availableClis: context.availableClis,
      env: context.env,
      busy,
      activeJobs: composeJobs,
    })(p);
  // Quorum-supported artifact edits: plan (impact analysis) + apply (approved
  // rewrites). Same accept-then-background contract as run-stage-start; the
  // apply job re-derives through the SAME deriveArtifacts handler stages use.
  const quorumPlanJobs = new Map();
  handlers.quorumEditPlanStart = (p, context) =>
    createQuorumEditPlanStart({
      ...graphDeps,
      store,
      broadcast,
      availableClis: context.availableClis,
      env: context.env,
      sendCallbackSuccess: sendStageCallbackSuccess,
      sendCallbackHeartbeat: sendStageCallbackHeartbeat,
      busy,
      activeJobs: quorumPlanJobs,
    })(p);
  const quorumApplyJobs = new Map();
  handlers.quorumEditApplyStart = (p, context) =>
    createQuorumEditApplyStart({
      ...graphDeps,
      store,
      broadcast,
      availableClis: context.availableClis,
      env: context.env,
      deriveArtifacts: (q) => handlers.deriveArtifacts(q, context),
      sendCallbackSuccess: sendStageCallbackSuccess,
      sendCallbackHeartbeat: sendStageCallbackHeartbeat,
      busy,
      activeJobs: quorumApplyJobs,
    })(p);
  // Ops remediation: reconstruct lost structured blocks (see command header).
  handlers.repairStructure = (p, context) =>
    repairStructure(p, {
      ...graphDeps,
      store,
      broadcast,
      availableClis: context.availableClis,
      deriveArtifacts: (q) => handlers.deriveArtifacts(q, context),
      env: context.env,
    });

  // Shutdown policy, installed once for the whole container rather than lazily by
  // the first persona session: a stop reaps the persona-session process groups
  // (their children are not group leaders and would otherwise be orphaned) and
  // then lets the signal take its default course. A container that never runs a
  // persona stage therefore keeps exactly the disposition it had before persona
  // sessions existed.
  installProcessGroupShutdown();

  const server = createServer({
    handlers,
    busy,
    prepareInvocation: invocationContext,
    prepareSandbox: createSandboxPreparation({
      store,
      readSettings: sandboxSettingsReaderFor({ env: process.env, ddb }),
    }),
  });
  server.listen(8080, '0.0.0.0', () => logger.info('listening on 0.0.0.0:8080'));
};

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    logger.error('fatal', e);
    process.exit(1);
  });
}
