// native-turn — the host's part of one turn of a native intent
// (docs/development/native-execution-plan.md, D83 and D87).
//
// A turn is one run of the intent's coding CLI in its workspace, or more than
// one where the adapter asks for it. The host knows no methodology. It reads
// which one the intent has installed, and hands that methodology's adapter
// three operations:
//
//   - `cli` runs the coding CLI once: in a directory of the workspace, with
//     the input the adapter gives it, in the intent's conversation or in a new
//     one.
//   - `read` and `list` read what the CLI left in the workspace.
//
// The adapter says where the CLI runs, what it is given and how the turn
// ended. What the operations keep is the platform's:
//
//   - The CLI is a process of the intent. It runs in the intent's workspace
//     scope and is sandboxed, under the policy the execution captured (the
//     dispatcher enters it, as for every agent command). The sandbox starts in
//     the workspace, beside the repositories, and the CLI runs in the directory
//     the adapter names: the sandbox runtime guards files where it starts and
//     puts placeholders there, which have no place in a repository.
//   - The CLI and its model are the ones the intent pinned, with the
//     invocation's credentials, as for a platform stage. The member's model is
//     the one of the draft; no agent tier replaces it.
//   - The CLI gets the custom MCP servers of the space under the policy of a
//     platform stage, and nothing of the platform's own: no stage prompt, no
//     question or artifact tools.
//   - The conversation is kept in the workspace, so it outlives the runtime
//     session, and its id is kept on the execution row, where no process of
//     the intent can change it.
//   - What the CLI prints goes to the intent's output, and what it reports as
//     usage to the usage recorder.
//   - The runtime reads the workspace itself, so it follows no link there.
//
// Nothing here pushes, commits or runs Git: a native intent reaches its remote
// at delivery only, and a commit the CLI makes stays in the checkout.

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Logger } from '@aws-lambda-powertools/logger';
import { inspectMcpSecretRefs } from '../shared/mcp-secret-policy.js';
import { toMcpServerMap, validateMcpServers } from '../shared/mcp-validator.js';
import { readNativeQuestions } from '../shared/native-gate.js';
import { AIDLC_METHODOLOGY } from '../shared/native-methodology.js';
import {
  gatewayOnlyMcp,
  hasDirectMcpServers,
  RUNTIME_MCP_GATEWAY_ONLY,
  RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
} from '../shared/runtime-mcp-policy.js';
import { NATIVE_AGENT_CLIS } from '../shared/v2-process-keys.js';
import { turnAidlc } from './aidlc-adapter.js';
import { isCredentialFailure, isCreditExhaustion } from './cli/credential-errors.js';
import { getDriver, selectCli } from './cli/drivers.js';
import { runChild } from './cli/spawn.js';
import { createUsageRecorder } from './cli/usage-recorder.js';
import { STAGE_BUDGET_MS, stageDeadline } from './ensemble-runner.js';
import { resolveStageMcpSecrets } from './mcp-secret-broker.js';
import { mcpSecretPaths } from './mcp-secret-paths.js';
import { computeSurvivors, resolveMcpSecrets } from './mcp-secret-resolver.js';
import { resolveStageModel } from './model-resolver.js';
import { listWorkspaceDirectory, readWorkspaceFile } from './native-workspace.js';
import { createCliOutputSink, stripTerminalControls } from './output-normalizer.js';
import { preparePackageRegistries } from './package-registry-setup.js';
import { OFF_MOUNT_CACHE_ENV } from './persona-dispatch.js';
import { scrubCustomMcpAuth } from './stage-materializer.js';

const logger = new Logger({ persistentKeys: { component: 'agentcore', module: 'native-turn' } });

// How a turn ends when the CLI ran to its end (D87). The adapter answers one
// of them; a turn that did not get that far is `failed`.
export const TURN_RESULTS = Object.freeze(['waiting', 'continue', 'done', 'needs-attention']);
export const TURN_FAILED = 'failed';

// Why a turn failed. The names of a platform stage where the cause is the
// same one, and names of their own otherwise. None carries a methodology.
export const TURN_REASONS = Object.freeze({
  // The execution names no CLI, or one a native turn does not run.
  cliUnsupported: 'native_cli_unsupported',
  // The CLI is not installed or has no credential in this invocation.
  noCli: 'no_cli',
  credentialUnavailable: 'credential_unavailable',
  credentialInvalid: 'credential_invalid',
  credentialExhausted: 'credential_quota_exhausted',
  mcpConfig: 'mcp_config_error',
  mcpSecret: 'mcp_secret_error',
  // A package registry of the intent could not be prepared for the tools.
  packageRegistry: 'package_registry_error',
  // The CLI could not be started, or ended without saying how.
  cliError: 'cli_error',
  cliExit: 'cli_nonzero_exit',
  timeout: 'native_turn_timeout',
  // The adapter of the methodology could not run or read the turn.
  turn: 'native_turn_failed',
});

// A turn ends when the methodology waits for a member, so it has no limit of
// its own below that of a platform stage. The runtime session has one: a turn
// that could not end before it is not started.
const SHORTEST_TURN_MS = 60 * 1000;
// What a member is shown of the CLI's last message, and of a failure.
const MESSAGE_CHARACTERS = 30_000;
const DETAIL_CHARACTERS = 2000;
// The directory of the conversation store in a workspace (the plan's layout).
const CONVERSATION_STORE = '.aidlc';

// AI-DLC is the only methodology (shared/native-methodology.js). A second one
// adds its adapter here.
const adapterOf = (id) => (id === AIDLC_METHODOLOGY ? turnAidlc : null);

const turnFailure = (reason, detail) => Object.assign(new Error(detail), { turnReason: reason });
const failed = (reason, detail) => ({
  ok: false,
  result: TURN_FAILED,
  reason,
  ...(detail ? { detail: String(detail).slice(-DETAIL_CHARACTERS) } : {}),
});

// What a run said is shown to a member, so no terminal control stays in it:
// not in its last message, and not in a text of the answer it was held to.
const withoutControls = (value) => {
  if (typeof value === 'string') return stripTerminalControls(value);
  if (Array.isArray(value)) return value.map(withoutControls);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, held]) => [name, withoutControls(held)]),
  );
};
// What a message ends with when it is longer than a turn may say: a member
// has to know that more was said, and can ask for it.
const MESSAGE_CUT = '\n\n_The message ends here: it was too long to be shown in full._';
const shownMessage = (text) => {
  const whole = withoutControls(String(text ?? ''));
  return whole.length > MESSAGE_CHARACTERS
    ? `${whole.slice(0, MESSAGE_CHARACTERS - MESSAGE_CUT.length)}${MESSAGE_CUT}`
    : whole;
};

// What a turn waits for, as an adapter found it. The questions and what was
// said beside them are the adapter's to report; their bounds are the host's,
// which are those of the gate that shows them. Questions a gate cannot hold
// are not passed on, and neither is what was said beside them: the message of
// the turn holds all of it.
const shownWait = (wait) => {
  if (!wait || typeof wait !== 'object') return {};
  const { questions: asked, message: beside, ...rest } = wait;
  const questions = readNativeQuestions(withoutControls(asked));
  if (!questions) {
    if (asked !== undefined) {
      logger.warn('the questions of a native turn do not fit a gate and are left out');
    }
    return { wait: rest };
  }
  const said = shownMessage(beside).trim();
  return { wait: { ...rest, questions, ...(said ? { message: said } : {}) } };
};

const isInside = (directory, target) => {
  const relative = path.relative(directory, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

// The custom MCP servers of the space, as a platform stage gets them: both
// tiers checked, a direct server refused under `gateway_only`, the project's
// server over the platform's of the same name, the secrets a server names
// resolved into the CLI's environment and never into the file. The servers
// are those the execution captured (`mcpServersByTier` on its row).
const spaceMcpServers = async ({ meta, projectId, resolveSecrets }) => {
  const tiers = meta.mcpServersByTier ?? null;
  for (const tier of ['global', 'project']) {
    const validation = validateMcpServers(tiers?.[tier] ?? {});
    if (!validation.valid) {
      // Field paths only: a value could hold a secret.
      const fields = validation.issues.map((issue) => issue.path || '<root>').join(', ');
      throw turnFailure(
        TURN_REASONS.mcpConfig,
        `Invalid ${tier} MCP configuration at ${fields}. Correct the MCP settings and start a new intent.`,
      );
    }
  }
  if (gatewayOnlyMcp() && hasDirectMcpServers(tiers)) {
    throw turnFailure(RUNTIME_MCP_GATEWAY_ONLY, RUNTIME_MCP_GATEWAY_ONLY_MESSAGE);
  }
  const { survivingGlobal, survivingProject } = computeSurvivors(
    tiers?.global ?? {},
    tiers?.project ?? {},
  );
  let secretEnv = {};
  try {
    ({ secretEnv } = await resolveSecrets({ projectId, tiers, survivingGlobal, survivingProject }));
  } catch (error) {
    logger.error('mcp secret resolution failed', error);
    throw turnFailure(TURN_REASONS.mcpSecret, error.message);
  }
  return {
    servers: { ...toMcpServerMap(survivingGlobal), ...toMcpServerMap(survivingProject) },
    secretEnv,
  };
};

// The secrets the servers name. With engine data the credential broker gives
// them: to a stage under its stage grant, and to a native execution under its
// execution grant, which is the grant of this invocation. Servers that name no
// secret need none, and nobody is asked.
const defaultResolveSecrets = async ({ projectId, tiers, survivingGlobal, survivingProject }) => {
  const { globalRefs, projectRefs } = inspectMcpSecretRefs(survivingGlobal, survivingProject);
  if (globalRefs.size + projectRefs.size === 0) return { secretEnv: {} };
  if (process.env.ENGINE_DATA_FUNCTION) {
    return resolveStageMcpSecrets({ projectId, mcpServersByTier: tiers });
  }
  const { globalPath, projectPath } = mcpSecretPaths({ projectId });
  return resolveMcpSecrets({ survivingGlobal, survivingProject, globalPath, projectPath });
};

// How a Claude Code stream ended: its last `result` event, and the last text
// of the main loop before it. The output sink reads the same stream for what a
// member sees and for the usage; it keeps neither.
const createEnding = () => {
  let pending = '';
  let ending = null;
  let lastText = '';
  const consume = (line) => {
    if (!line.includes('"result"') && !line.includes('"assistant"')) return;
    try {
      const event = JSON.parse(line);
      if (event?.type === 'result') ending = event;
      // A helper the main loop started speaks under the id of its tool call.
      if (event?.type === 'assistant' && !event.parent_tool_use_id) {
        for (const part of event.message?.content ?? []) {
          if (part?.type === 'text' && part.text) lastText = part.text;
        }
      }
    } catch {
      // No event; the output sink shows such a line as it is.
    }
  };
  return {
    write(chunk) {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) consume(line);
    },
    read() {
      if (pending) consume(pending);
      pending = '';
      return { ending, lastText };
    },
  };
};

// The CLI of a turn: the one the execution pinned, when a native turn runs it
// and this invocation has it. `{ cli }`, or `{ refusal }` with the failed turn.
const pinnedCli = ({ meta, availableClis, missingCredentialBindings }) => {
  const requested = meta.agentCli ?? null;
  if (!NATIVE_AGENT_CLIS.includes(requested)) {
    return {
      refusal: failed(
        TURN_REASONS.cliUnsupported,
        requested
          ? `a native turn does not run the CLI "${requested}"`
          : 'the intent names no coding CLI',
      ),
    };
  }
  const cli = selectCli({ requested, availableClis });
  if (cli) return { cli };
  return {
    refusal:
      missingCredentialBindings.length > 0
        ? failed(
            TURN_REASONS.credentialUnavailable,
            'The credential of the pinned coding CLI is not available in this invocation.',
          )
        : failed(
            TURN_REASONS.noCli,
            `requested CLI "${requested}" not available (have: ${availableClis.join(', ') || 'none'})`,
          ),
  };
};

// The directory a run of the CLI starts in: one that is there, in the workspace.
const runDirectory = async (workspace, directory) => {
  const cwd = path.resolve(workspace, directory ?? '');
  const entries =
    typeof directory === 'string' && isInside(workspace, cwd)
      ? await listWorkspaceDirectory(workspace, path.relative(workspace, cwd) || '.')
      : null;
  if (!entries) {
    throw turnFailure(TURN_REASONS.turn, 'the directory of the turn is not in the workspace');
  }
  return cwd;
};

// What the CLI prints, as output of the intent under no stage: stored and
// published in the order it came. `settled` resolves when all of it is.
const createOutput = ({ store, scope, publish }) => {
  let queue = Promise.resolve();
  const emit = ({ content, display }) => {
    if (!content) return;
    queue = queue
      .then(async () => {
        const row = await store.appendOutput({ ...scope, kind: 'stdout', content, display });
        await publish({
          action: 'agent.output',
          stageInstanceId: null,
          seq: row.seq,
          kind: 'stdout',
          content,
          timestamp: row.timestamp,
          ...(display ? { display } : {}),
        });
      })
      .catch(() => {});
  };
  return { emit, settled: () => queue };
};

// Why a CLI that was started has no end to read: its credential ran out under
// it, it took too long, or it did not exit by itself. `null` for one that did.
const cutShort = (result) => {
  if (result.credentialError) {
    return turnFailure(
      TURN_REASONS.credentialUnavailable,
      'The invocation credential expired or could not be renewed. Repair the pinned connection before resuming.',
    );
  }
  if (result.timedOut) {
    return turnFailure(TURN_REASONS.timeout, 'the CLI did not end within the time of a turn');
  }
  if (result.exitCode == null) {
    return turnFailure(
      TURN_REASONS.cliError,
      result.sandboxError ?? 'the CLI ended without an exit code',
    );
  }
  return null;
};

// Why a CLI that exited did not do its work, from what it printed of it.
const exitFailure = ({ exitCode, said, failureOutput }) => {
  if (isCreditExhaustion(failureOutput)) {
    return turnFailure(
      TURN_REASONS.credentialExhausted,
      'The provider credit allowance is exhausted. Replenish it or rotate the pinned credential, then resume the intent.',
    );
  }
  if (isCredentialFailure(failureOutput)) {
    return turnFailure(
      TURN_REASONS.credentialInvalid,
      'The pinned agent credential was rejected; rotate it at the selected credential scope',
    );
  }
  return turnFailure(
    TURN_REASONS.cliExit,
    `exit code ${exitCode}${said?.subtype ? `, ${said.subtype}` : ''}`,
  );
};

// What a CLI that exited says of its run: `said` is the last `result` event of
// its stream and `lastText` the last message of the main loop. Answers
// `{ message, report }`, or `{ lost: true }` for a run that was to continue a
// conversation the CLI does not have. Throws the failure of any other end.
const readExit = ({ exitCode, said, lastText, failureOutput, schema, resumed, driver }) => {
  // A run that did its work and could not put its last answer into the
  // schema has still ended: the adapter reads the turn without that answer.
  const unanswered =
    Boolean(schema) && String(said?.subtype ?? '').startsWith('error_max_structured_output');
  if ((exitCode !== 0 || said?.is_error === true) && !unanswered) {
    if (resumed && driver.conversationNotFound?.(failureOutput)) return { lost: true };
    throw exitFailure({ exitCode, said, failureOutput });
  }
  if (said?.subtype !== 'success' && !unanswered) {
    throw turnFailure(TURN_REASONS.cliError, 'the CLI ended without a result');
  }
  if (!schema) return { message: shownMessage(said.result), report: null };
  // With a schema the result is the answer held to it, and the last message
  // is what the main loop said before it.
  const report = unanswered ? null : said.structured_output;
  return {
    message: shownMessage(lastText),
    report:
      report !== null && typeof report === 'object' && !Array.isArray(report)
        ? withoutControls(report)
        : null,
  };
};

// One turn of a native intent. The caller has checked the execution and has
// entered its workspace scope. `project` is the primary repository and
// `references` the intent's attachments, both as paths below the workspace.
//
// Answers `{ ok: true, result, message, ... }` with what the adapter found, or
// `{ ok: false, result: 'failed', reason, detail }`.
export const runTurn = async (
  { meta, projectId, intentId, executionId, workspace, project, references = [], turn },
  {
    store,
    env = process.env,
    availableClis = [],
    missingCredentialBindings = [],
    broadcast = async () => {},
    adapter = adapterOf,
    run = runChild,
    resolveSecrets = defaultResolveSecrets,
    prepareRegistries = preparePackageRegistries,
    ids = randomUUID,
    nowMs = Date.now,
    uptimeMs = () => process.uptime() * 1000,
    temporary = tmpdir(),
  },
) => {
  const methodology = meta.nativeInstall?.id;
  const runAdapter = adapter(methodology);
  if (!runAdapter) return failed(TURN_REASONS.turn, `no methodology '${methodology}' is known`);

  const { cli, refusal } = pinnedCli({ meta, availableClis, missingCredentialBindings });
  if (refusal) return refusal;
  const driver = getDriver(cli);
  // The member's model for this CLI (`cliModels` of the draft). A native turn
  // has no agent, so no tier of the space's tier models applies.
  const model = resolveStageModel({ cliModels: meta.cliModels ?? {}, cli, env });

  const startedAtMs = nowMs();
  const deadlineMs = stageDeadline({
    startedAtMs,
    budgetMs: STAGE_BUDGET_MS,
    containerStartedAtMs: startedAtMs - uptimeMs(),
  });

  let mcp;
  let scratch;
  let mcpConfigPath;
  try {
    mcp = await spaceMcpServers({ meta, projectId, resolveSecrets });
    // Outside the workspace: the runtime writes nothing into a directory that
    // a process of the intent may have filled with links. The CLI is told the
    // path, and the starter settings let a process write there. So the file is
    // written once, before the first process of the turn starts, and not again
    // for a second run: a link put in its place meanwhile would be followed.
    scratch = await mkdtemp(path.join(temporary, 'aidlc-turn-'));
    mcpConfigPath = path.join(scratch, 'mcp.json');
    await writeFile(
      mcpConfigPath,
      JSON.stringify({ mcpServers: scrubCustomMcpAuth(mcp.servers) }, null, 2),
      { mode: 0o600, flag: 'wx' },
    );
  } catch (error) {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    if (error.turnReason) return failed(error.turnReason, error.message);
    throw error;
  }

  const publish = (payload) =>
    Promise.resolve(broadcast({ executionId, intentId, projectId, ...payload })).catch(() => {});
  const scope = { executionId, stageInstanceId: null, unitSlug: null, sectionIndex: null };

  // The conversation a later run continues. The row holds it for this CLI;
  // a run that starts a new one replaces it.
  const saved = meta.nativeConversation?.cli === cli ? meta.nativeConversation : null;
  let conversation = saved
    ? { sessionId: saved.sessionId, usageTotals: saved.usageTotals ?? {} }
    : null;

  // The usage recorder keeps a Claude conversation's totals with its samples
  // in one write, on the row of a stage. A native turn has no stage: the same
  // write goes to the execution row.
  const usageStore = {
    recordMetric: (metric) => store.recordMetric(metric),
    recordStageUsage: ({ samples, cliUsageTotals, requestId, recordedAt }) =>
      store.recordNativeConversation({
        executionId,
        conversation: {
          cli,
          sessionId: cliUsageTotals.sessionId,
          usageTotals: cliUsageTotals.totals,
        },
        samples,
        requestId,
        recordedAt,
      }),
    getStage: async () => {
      const row = await store.getExecution(executionId, { consistentRead: true });
      const kept = row?.nativeConversation;
      return kept
        ? {
            cliSessionId: kept.sessionId,
            cliUsageTotals: { sessionId: kept.sessionId, totals: kept.usageTotals },
          }
        : null;
    },
  };

  // One recorder for the turn, also when the adapter runs the CLI twice: a
  // write that failed is kept by its recorder and sent again before the next.
  const claudeSession = { totals: conversation?.usageTotals ?? {}, known: true };
  const usage = createUsageRecorder({
    store: usageStore,
    scope,
    model,
    publish,
    env,
    workspaceDir: workspace,
    claudeSession,
    sessionId: () => conversation?.sessionId ?? null,
  });

  // Run the CLI once. Answers `{ message, report }` when it ran to its end:
  // its last message, and with a `schema` the answer the CLI held the model to,
  // or null where it gave none. Answers `{ lost: true }` when it was to
  // continue a conversation that is not there: nothing has run then, and the
  // adapter says what a new one is given. Any other end is a failure of the
  // turn.
  const runCli = async ({
    directory,
    input,
    instructions = null,
    schema = null,
    conversation: wanted = 'continue',
    environment = {},
  }) => {
    if (!['continue', 'new'].includes(wanted) || typeof input !== 'string' || input === '') {
      throw new TypeError('A CLI run has an input and continues the conversation or starts one');
    }
    const cwd = await runDirectory(workspace, directory);
    if (wanted === 'continue' && !conversation) return { lost: true };
    const remainingMs = deadlineMs - nowMs();
    if (remainingMs < SHORTEST_TURN_MS) {
      throw turnFailure(
        TURN_REASONS.timeout,
        'the runtime session has no time left for a turn; resume the intent',
      );
    }

    const resumed = wanted === 'continue';
    if (!resumed) {
      conversation = { sessionId: ids(), usageTotals: {} };
      claudeSession.totals = conversation.usageTotals;
      // Before the CLI starts, so that a turn that is cut off can be continued.
      await store.recordNativeConversation({
        executionId,
        conversation: { cli, sessionId: conversation.sessionId, usageTotals: {} },
      });
    }
    const { sessionId } = conversation;
    const asked = {
      mcpConfigPath,
      model,
      systemPrompt: instructions || null,
      jsonSchema: schema,
    };
    const invocation = resumed
      ? driver.buildResumeInvocation({ ...asked, sessionId, answerMessage: input })
      : driver.buildInvocation({ ...asked, sessionId, prompt: input });

    const shownOutput = createOutput({ store, scope, publish });
    const reportedErrors = [];
    const output = createCliOutputSink({
      cli,
      emit: shownOutput.emit,
      onUsage: usage.onUsage,
      claudeSession,
      onSessionTotals: usage.onSessionTotals,
      claudeModel: model,
      onError: (message) => {
        reportedErrors.push(message);
        if (reportedErrors.length > 8) reportedErrors.shift();
      },
    });
    const ending = createEnding();

    logger.info('starting the cli of a native turn', {
      cli,
      executionId,
      conversation: wanted,
      inputBytes: Buffer.byteLength(input, 'utf8'),
    });
    let result;
    let spawnError = null;
    try {
      result = await run({
        command: invocation.command,
        args: invocation.args,
        env: {
          ...OFF_MOUNT_CACHE_ENV,
          ...registries.env,
          ...mcp.secretEnv,
          ...environment,
          ...invocation.env,
          // Last: nothing above replaces the credential or the place of the
          // conversation store.
          ...driver.envForAuth({
            ...env,
            CLAUDE_CONFIG_DIR: path.join(workspace, CONVERSATION_STORE, cli),
          }),
        },
        cwd,
        startIn: workspace,
        prompt: invocation.prompt,
        promptViaStdin: invocation.promptViaStdin,
        captureStderrTail: 16_384,
        logContext: { executionId, intentId, projectId },
        onStdout: (chunk) => {
          output.write(chunk);
          ending.write(chunk);
        },
        timeoutMs: remainingMs,
      });
    } catch (error) {
      spawnError = error;
    }
    output.flush({ cliExited: result?.exitCode != null });
    await usage.flush();
    await shownOutput.settled();
    conversation = { sessionId, usageTotals: claudeSession.totals };

    if (spawnError) {
      logger.error('the cli of a native turn could not be started', spawnError, { cli });
      throw turnFailure(TURN_REASONS.cliError, spawnError.code ?? spawnError.name);
    }
    const cut = cutShort(result);
    if (cut) throw cut;
    const { ending: said, lastText } = ending.read();
    logger[result.exitCode === 0 ? 'info' : 'error']('the cli of a native turn ended', {
      cli,
      executionId,
      exitCode: result.exitCode,
      subtype: said?.subtype ?? null,
    });
    const end = readExit({
      exitCode: result.exitCode,
      said,
      lastText,
      failureOutput: [result.stderrTail, ...reportedErrors].filter(Boolean).join('\n'),
      schema,
      resumed,
      driver,
    });
    if (end.lost) conversation = null;
    return end;
  };

  // The package registries the intent captured at its start: user-level files
  // of the package tools for the time of the turn (package-registry-setup.js).
  // A registry that cannot be prepared fails the turn with its name.
  let registries = null;
  try {
    registries = await prepareRegistries({
      packageRegistries: meta.packageRegistries,
      executionId,
      projectId,
    }).catch((error) => {
      logger.error('package registry setup failed', {
        code: error?.code ?? error?.name,
        registries: error?.registries,
      });
      throw Array.isArray(error?.registries)
        ? turnFailure(TURN_REASONS.packageRegistry, error.message)
        : error;
    });
    const found = await runAdapter(
      { ...turn, title: meta.title ?? null, prompt: meta.prompt ?? null, project, references },
      {
        // A run that fails rejects with the reason of the turn (`turnReason`).
        cli: runCli,
        read: (file, options) => readWorkspaceFile(workspace, file, options),
        list: (directory) => listWorkspaceDirectory(workspace, directory),
        // The adapter's words can hold what a methodology's tool answered.
        fail: (detail) => {
          throw turnFailure(TURN_REASONS.turn, stripTerminalControls(String(detail ?? '')));
        },
      },
    );
    if (!TURN_RESULTS.includes(found?.result) || typeof found.message !== 'string') {
      throw new TypeError('An adapter answers with how the turn ended and a message');
    }
    // The message is the adapter's to put together; its bounds are the host's.
    const { wait, ...ended } = found;
    return {
      ok: true,
      methodology,
      ...ended,
      message: shownMessage(found.message),
      ...shownWait(wait),
    };
  } catch (error) {
    if (error.turnReason) return failed(error.turnReason, error.message);
    logger.error('the turn of a native intent failed', error);
    return failed(TURN_REASONS.turn, error.code ?? error.name);
  } finally {
    await registries?.release();
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
};
