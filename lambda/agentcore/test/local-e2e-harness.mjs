#!/usr/bin/env node
// Internal harness for scripts/agent-e2e-testing.sh. It runs inside the AgentCore image
// against DynamoDB Local + Gremlin Server and exercises the real runStage/MCP
// lifecycle. The shell script is the supported entrypoint.

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { makeDdb, createV2Table } from './helpers/v2-table.js';
import { createProcessStore } from '../../shared/v2-process-store.js';
import { runStage } from '../commands/run-stage.js';
import {
  materializeStage,
  renderRulesDoc,
  materializeMcpConfig,
  materializeKiroAgent,
  materializeOpenCodeConfig,
} from '../stage-materializer.js';
import { ddb as runtimeDdb, openGraph } from '../clients.js';
import { closeGraphSource } from '../mcp/graph-writer.js';
import { ensureIntentVertex } from '../commands/init-ws.js';
import { ensureRuntimeExcludes } from '../git-engine.js';
import { LOCAL_E2E_CLIS, localE2eModelFor } from './local-e2e-config.js';
import { BEDROCK_GATEWAY_TOKEN_ENV } from '../cli/backend-adapters.js';
import { bedrockGatewayUrl } from '../../shared/agent-credential-lease.js';
import { installProcessGroupShutdown } from '../cli/spawn.js';

const execFileAsync = promisify(execFile);
const command = process.argv[2];
const cli = process.argv[3] || process.env.E2E_CLI;
const tableName = process.env.V2_PROCESS_TABLE || 'aidlc-local-e2e';
const workspaceDir = process.env.V2_WORKSPACE_DIR || '/mnt/workspace';
const mcpEntry = process.env.V2_MCP_ENTRY || '/opt/agentcore/mcp/index.js';
const copilotProof = cli === 'copilot';
const taskFile = copilotProof ? process.env.V2_COPILOT_TASK_FILE : null;
const task = taskFile ? JSON.parse(await readFile(taskFile, 'utf8')) : null;
const stageId = task ? 'local-task-stage' : 'local-e2e-stage';
const workflowId = task ? 'local-copilot-task' : 'local-e2e';
const artifactType = task ? 'implementation-result' : 'e2e-result';
let localDependencies = {};
let manualAnswerFor;
if (copilotProof) {
  const local = await import('./local-copilot.js');
  local.assertLocalCopilotEnvironment(process.env);
  localDependencies = taskFile
    ? local.taskCopilotDependencies({ taskFile, writable: command === 'resume' })
    : local.localCopilotDependencies;
  manualAnswerFor = (gate, input) =>
    local.manualCopilotAnswer(gate, input, task ? 'Approve plan' : 'Proceed');
  installProcessGroupShutdown();
}

const loadSecretFile = async () => {
  const filename = process.env.E2E_SECRET_FILE || '/run/secrets/aidlc-e2e.env';
  const body = await readFile(filename, 'utf8').catch(() => '');
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const split = line.indexOf('=');
    if (split <= 0) continue;
    process.env[line.slice(0, split)] = line.slice(split + 1);
  }
  if (!process.env.AWS_BEARER_TOKEN_BEDROCK && process.env.BEDROCK_API_KEY) {
    process.env.AWS_BEARER_TOKEN_BEDROCK = process.env.BEDROCK_API_KEY;
  }
  // No broker runs here, so the key is placed where the Keys adapter puts it: with a Bedrock
  // gateway (BEDROCK_GATEWAY_URL) it is the gateway token and never keeps the AWS name.
  if (bedrockGatewayUrl(process.env) && process.env.AWS_BEARER_TOKEN_BEDROCK) {
    process.env[BEDROCK_GATEWAY_TOKEN_ENV] = process.env.AWS_BEARER_TOKEN_BEDROCK;
    delete process.env.AWS_BEARER_TOKEN_BEDROCK;
  }
};

if (!copilotProof) await loadSecretFile();

const idsFor = (selectedCli) => {
  const suffix =
    copilotProof && process.env.V2_LOCAL_E2E_RUN_ID ? `-${process.env.V2_LOCAL_E2E_RUN_ID}` : '';
  return {
    projectId: `local-e2e-project-${selectedCli}${suffix}`,
    intentId: `local-e2e-intent-${selectedCli}${suffix}`,
    executionId: `local-e2e-execution-${selectedCli}${suffix}`,
    artifactId: `local-e2e-${selectedCli}-artifact${suffix}`,
    planId: `local-plan-${selectedCli}${suffix}`,
    outputFile: `agent-output-${selectedCli}.txt`,
  };
};

const assertCli = () => {
  if (!copilotProof && !LOCAL_E2E_CLIS.includes(cli)) {
    throw new Error(`expected CLI argument claude|kiro|opencode|codex, got ${cli || '(missing)'}`);
  }
};

const { client, doc } = makeDdb();
const store = createProcessStore({ ddb: doc, tableName });

const cleanupGraph = async (intentId) => {
  let g;
  try {
    g = await openGraph();
    // Gremlin-JS 3.8 implements iterate() with discard(), which is unavailable
    // on the pinned 3.7.3 test server. next() executes drop() compatibly.
    await g.V().has('intent_id', intentId).drop().next();
    await g.V().has('Intent', 'id', intentId).drop().next();
  } finally {
    await closeGraphSource(g);
  }
};

const ensureTable = async () => {
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
  } catch (error) {
    if (error?.name !== 'ResourceNotFoundException') throw error;
    await createV2Table(client, tableName);
  }
};

const verifyRuntimeDdb = async () => {
  try {
    await runtimeDdb.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: 'E2E#PREFLIGHT', sk: 'E2E#PREFLIGHT' },
      }),
    );
  } catch (error) {
    throw new Error(`MCP bridge DynamoDB preflight failed: ${error?.message ?? String(error)}`, {
      cause: error,
    });
  }
};

const git = async (args) =>
  execFileAsync('git', args, {
    cwd: workspaceDir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'AI-DLC E2E',
      GIT_AUTHOR_EMAIL: 'aidlc-e2e@example.invalid',
      GIT_COMMITTER_NAME: 'AI-DLC E2E',
      GIT_COMMITTER_EMAIL: 'aidlc-e2e@example.invalid',
    },
  });

const setupWorkspaceGit = async () => {
  await mkdir(workspaceDir, { recursive: true });
  await git(['init', '-q']);
  await git(['config', 'user.name', 'AI-DLC E2E']);
  await git(['config', 'user.email', 'aidlc-e2e@example.invalid']);
  const readme = `${workspaceDir}/README.md`;
  await writeFile(readme, 'local e2e\n', { flag: 'wx' }).catch((error) => {
    if (error?.code !== 'EEXIST') throw error;
  });
  await git(['add', 'README.md']);
  await git(['commit', '-q', '--allow-empty', '-m', 'local e2e fixture']);
  await ensureRuntimeExcludes({ dir: workspaceDir });
};

const stageBody = ({ selectedCli, artifactId, outputFile }) =>
  `
This is a controlled two-leg runtime lifecycle test for ${selectedCli}.

Before asking the question:
1. Read README.md with the CLI's native filesystem read tool.
2. Create "${outputFile}" with the CLI's native filesystem write or edit tool.
   Its content must be exactly: "agent output parser fixture for ${selectedCli}"
Do not use a shell command for either filesystem operation.

On the first turn, call ask_question exactly once with:
- text: "Should the local E2E continue?"
- type: "single"
- options: one option labeled "Proceed"

When ask_question returns parked:true, STOP IMMEDIATELY. Do not call another tool.

On the resumed turn, after receiving the human answer, do not ask another question.
Call these tools exactly once and in this order:
1. create_artifact with artifactType "e2e-result", id "${artifactId}", title
   "Local ${selectedCli} E2E", and content that states the cold resume succeeded.
2. send_output with content "Local ${selectedCli} cold resume completed."
Then end with a short non-empty final sentence.
`.trim();

const codingTaskBody = (ids) =>
  `
Work on this user-requested local coding task:
Title: ${task.title}
Source: committed HEAD ${task.baseSha}.${task.useCommittedHead ? ' Uncommitted source edits were explicitly excluded.' : ' A clean source checkout was required.'}
Goal:
${task.prompt}

The repository is available ONLY through the workspace MCP server. The CLI
directory is an engine control directory, not the repository. Never run shell,
Git, network, installation, or publishing operations.

First leg (before human approval):
1. Use workspace list_files/read_file to inspect the relevant source and tests.
2. Create a local-plan artifact with id "${ids.planId}" and title "Implementation plan".
   Its content MUST be a single JSON object (optionally fenced as json) with
   "summary": a concise implementation/testing plan, and "files": the exact
   relative paths you need to write (1-10 ordinary source-file paths).
   Do not weaken existing tests. Do not edit files yet.
3. Call ask_question exactly once: text "Approve this implementation plan?",
   type "single", options [{ "label": "Approve plan" }].
4. When parked:true is returned, STOP. End the turn with no further tool calls.

Resumed leg (only after the recorded human approval):
1. Implement the approved goal with workspace read_file/write_file. Writes are
   restricted to approved paths. Supply each file's read_file sha256 as
   expectedSha256; use null for a new file. Do not change the approved plan.
2. The engine will run ${task.checks === 'node-test' ? 'node --test in a network-isolated container' : 'no automatic checks, as selected by the user'} after you exit.
   Do not claim tests passed: you have not run them.
3. Create an "${artifactType}" artifact with id "${ids.artifactId}", title
   "Implementation result", and an honest summary of changes and limitations.
4. Call send_output with a concise completion summary and end the turn.
`.trim();

const libraryFor = (selectedCli) => {
  const ids = idsFor(selectedCli);
  return {
    workflow: {
      id: workflowId,
      version: 1,
      placements: [{ stageId, order: 0, scopeMembership: { feature: 'EXECUTE' } }],
      ruleRefs: [],
      scopeRefs: [{ scopeId: 'feature' }],
    },
    library: {
      stagesById: {
        [stageId]: {
          id: stageId,
          version: 1,
          phase: 'inception',
          mode: 'inline',
          leadAgent: 'local-e2e-agent',
          produces: [artifactType],
          consumes: [],
          sensors: [],
          humanValidation: 'none',
          bodyRef: { inline: 'stage' },
        },
      },
      agentsById: {
        'local-e2e-agent': {
          id: 'local-e2e-agent',
          tier: null,
          modelOverride: null,
          bodyRef: { inline: 'agent' },
        },
      },
      sensorsById: {},
      rulesById: {},
      artifactsById: { [artifactType]: { id: artifactType, terminal: true } },
      knowledgeById: {},
    },
    stageText: task
      ? codingTaskBody(ids)
      : stageBody({
          selectedCli,
          artifactId: ids.artifactId,
          outputFile: ids.outputFile,
        }),
  };
};

const modelFor = (selectedCli) => {
  if (selectedCli === 'copilot') return process.env.COPILOT_E2E_MODEL || 'auto';
  return localE2eModelFor({
    cli: selectedCli,
    bedrockModel: process.env.BEDROCK_MODEL,
    kiroModel: process.env.KIRO_MODEL,
    codexModel: process.env.CODEX_MODEL,
  });
};

const runLifecycleLeg = async ({ selectedCli, resumeFrom = null }) => {
  const ids = idsFor(selectedCli);
  const fixture = libraryFor(selectedCli);
  return runStage(
    {
      ...ids,
      stageId,
      workflowId,
      workflowVersion: 1,
      scope: 'feature',
      requestedCli: selectedCli,
      cliModels: { [selectedCli]: modelFor(selectedCli) },
      mcpServersByTier: { global: {}, project: {} },
      workspaceDir,
      repos: [],
      resumeFrom,
    },
    {
      store,
      loadLibrary: async () => ({
        workflow: fixture.workflow,
        library: fixture.library,
      }),
      loadBlockBody: async (block) =>
        block?.id === stageId
          ? fixture.stageText
          : 'You follow the scoped local workflow, respecting human approval and tool boundaries.',
      loadConductor: async () => '',
      materializeStage,
      materializeMcpConfig,
      materializeKiroAgent,
      materializeOpenCodeConfig,
      renderRulesDoc,
      mcpEntry,
      openGraph,
      availableClis: [selectedCli],
      env: process.env,
      broadcast: async () => {},
      ...localDependencies,
    },
  );
};

const latestGate = async (executionId, status) => {
  const records = await store.getExecutionRecords(executionId);
  return records.humanTasks
    .filter((row) => row.status === status)
    .toSorted((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
};

const snapshotKey = (executionId) => ({
  pk: `EXEC#${executionId}`,
  sk: 'E2E#SESSION_SNAPSHOT',
});

const listFiles = async (root) => {
  const files = [];
  const visit = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const target = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) files.push(target.slice(root.length + 1));
    }
  };
  await visit(root);
  return files.toSorted();
};

const handlers = {
  async bootstrap() {
    await ensureTable();
    await verifyRuntimeDdb();
    return { ok: true, tableName };
  },

  async setup() {
    assertCli();
    await ensureTable();
    const ids = idsFor(cli);
    await store.deleteExecution(ids.executionId);
    await cleanupGraph(ids.intentId);
    await setupWorkspaceGit();
    await store.createExecution({
      executionId: ids.executionId,
      projectId: ids.projectId,
      intentId: ids.intentId,
      status: 'CREATED',
      workflowId,
      workflowVersion: 1,
      scope: 'feature',
      startedBy: 'local-e2e',
      title: task?.title ?? `Local ${cli} E2E`,
      prompt:
        task?.prompt ??
        `Validate ${cli} park/resume across ${copilotProof ? 'worker processes' : 'containers'}.`,
      agentCli: cli,
      cliModels: { [cli]: modelFor(cli) },
      repos: [],
    });
    let g;
    try {
      g = await openGraph();
      await ensureIntentVertex({
        g,
        projectId: ids.projectId,
        intentId: ids.intentId,
        title: task?.title ?? `Local ${cli} E2E`,
        now: new Date().toISOString(),
      });
    } finally {
      await closeGraphSource(g);
    }
    return { ok: true, cli, ...ids };
  },

  async fresh() {
    assertCli();
    const result = await runLifecycleLeg({ selectedCli: cli });
    if (result.state !== 'WAITING_FOR_HUMAN' || !result.cliSessionId) {
      throw new Error(
        `fresh ${cli} did not park with a session id: ${JSON.stringify({
          state: result.state,
          reason: result.reason,
          hasSession: Boolean(result.cliSessionId),
        })}`,
      );
    }
    const gate = await latestGate(idsFor(cli).executionId, 'pending');
    if (!gate) throw new Error(`fresh ${cli} created no pending gate`);
    return {
      ok: true,
      cli,
      state: result.state,
      humanTaskId: gate.humanTaskId,
      hasSession: true,
      ...(copilotProof ? { workerPid: process.pid } : {}),
    };
  },

  async answer() {
    assertCli();
    const ids = idsFor(cli);
    const gate = await latestGate(ids.executionId, 'pending');
    if (!gate) throw new Error(`no pending ${cli} gate to answer`);
    let answer = { text: 'Should the local E2E continue?', answer: 'Proceed' };
    if (copilotProof && process.env.V2_COPILOT_MANUAL_GATE === '1') {
      let body = '';
      for await (const chunk of process.stdin) {
        body += chunk;
        if (body.length > 4096) throw new Error('Local gate answer is too large');
      }
      const input = JSON.parse(body);
      answer = manualAnswerFor(gate, input);
    }
    const stage = (await store.getExecutionRecords(ids.executionId)).stages[0];
    if (!stage?.cliSessionId) throw new Error(`${cli} stage has no session before answer`);
    await doc.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...snapshotKey(ids.executionId),
          type: 'E2ESnapshot',
          cli,
          cliSessionId: stage.cliSessionId,
        },
      }),
    );
    const answered = await store.answerHumanTask({
      executionId: ids.executionId,
      humanTaskId: gate.humanTaskId,
      status: 'answered',
      answer: {
        perQuestion: [answer],
      },
      answeredBy: process.env.V2_COPILOT_MANUAL_GATE === '1' ? 'local-browser' : 'local-e2e',
      answeredByName:
        process.env.V2_COPILOT_MANUAL_GATE === '1' ? 'Local browser user' : 'Local E2E',
    });
    if (!answered) throw new Error('The gate was already answered; refusing another resume');
    await store.updateExecution({
      executionId: ids.executionId,
      status: 'RUNNING',
      pendingHumanTaskId: null,
    });
    return { ok: true, cli, humanTaskId: gate.humanTaskId };
  },

  async resume() {
    assertCli();
    const ids = idsFor(cli);
    const gate = await latestGate(ids.executionId, 'answered');
    if (!gate) throw new Error(`no answered ${cli} gate to resume`);
    if (cli === 'codex') {
      const localFiles = await listFiles(
        process.env.V2_CODEX_HOME_ROOT || '/home/node/.codex-runs',
      );
      if (localFiles.length > 0) {
        throw new Error(`Codex resume container did not start with an empty local home`);
      }
    }
    const result = await runLifecycleLeg({
      selectedCli: cli,
      resumeFrom: gate.humanTaskId,
    });
    if (result.state !== 'SUCCEEDED') {
      throw new Error(
        `resume ${cli} failed: ${JSON.stringify({
          state: result.state,
          reason: result.reason,
          detail: result.detail,
        })}`,
      );
    }
    return {
      ok: true,
      cli,
      state: result.state,
      ...(copilotProof ? { workerPid: process.pid } : {}),
    };
  },

  async verify() {
    assertCli();
    const ids = idsFor(cli);
    const records = await store.getExecutionRecords(ids.executionId);
    const stage = records.stages[0];
    const { Item: snapshot } = await doc.send(
      new GetCommand({ TableName: tableName, Key: snapshotKey(ids.executionId) }),
    );
    if (stage?.state !== 'SUCCEEDED') throw new Error(`${cli} stage is ${stage?.state}`);
    if (stage.cli !== cli) throw new Error(`${cli} stage resumed with ${stage.cli}`);
    if (!snapshot?.cliSessionId || snapshot.cliSessionId !== stage.cliSessionId) {
      throw new Error(`${cli} did not preserve the same session id across containers`);
    }
    if (!records.outputs.some((row) => row.kind === 'text')) {
      throw new Error(`${cli} send_output row is missing`);
    }
    if (
      records.outputs.some(
        (row) => !row.timestamp || !Number.isFinite(new Date(row.timestamp).getTime()),
      )
    ) {
      throw new Error(`${cli} output row has no valid server timestamp`);
    }
    if (!records.outputs.some((row) => row.display?.type === 'edit')) {
      throw new Error(`${cli} native filesystem edit was not normalized as an edit event`);
    }
    if (
      records.outputs.some(
        (row) => row.display?.type === 'message' && /^\s*[+-]\s*\d+:\s?/.test(row.content ?? ''),
      )
    ) {
      throw new Error(`${cli} numbered patch line leaked through as a message event`);
    }
    if (
      !records.metrics.some(
        (row) =>
          (row.metrics?.tokensInput ?? 0) +
            (row.metrics?.tokensOutput ?? 0) +
            (row.metrics?.tokensCacheRead ?? 0) +
            (row.metrics?.tokensCacheWrite ?? 0) +
            (row.metrics?.credits ?? 0) >
          0,
      )
    ) {
      throw new Error(`${cli} measured CLI usage is missing`);
    }
    if (!task) {
      const outputFile = await readFile(`${workspaceDir}/${ids.outputFile}`, 'utf8');
      if (outputFile.trim() !== `agent output parser fixture for ${cli}`) {
        throw new Error(`${cli} native filesystem edit has unexpected content`);
      }
    }

    let g;
    let anchored = false;
    try {
      g = await openGraph();
      anchored = await g
        .V()
        .has('Intent', 'id', ids.intentId)
        .out('CONTAINS')
        .has('Artifact', 'id', ids.artifactId)
        .hasNext();
    } finally {
      await closeGraphSource(g);
    }
    if (!anchored) throw new Error(`${cli} artifact is not anchored to the Intent`);

    if (cli === 'codex') {
      const durableFiles = await listFiles(
        process.env.V2_CODEX_STORE_DIR || `${workspaceDir}/.aidlc/codex-home`,
      );
      if (
        durableFiles.length !== 1 ||
        !durableFiles[0].startsWith('sessions/') ||
        !durableFiles[0].endsWith(`-${stage.cliSessionId}.jsonl`)
      ) {
        throw new Error(
          `Codex durable store must contain only its rollout: ${durableFiles.join(', ')}`,
        );
      }
    }

    const { stdout } = await git([
      'ls-files',
      '.aidlc',
      '.claude',
      '.kiro',
      '.kiro-data',
      '.opencode-data',
    ]);
    if (stdout.trim()) throw new Error(`${cli} runtime state entered Git: ${stdout.trim()}`);
    return {
      ok: true,
      cli,
      state: stage.state,
      outputs: records.outputs.length,
      metrics: records.metrics.length,
      artifactAnchored: true,
      sessionPreserved: true,
    };
  },

  async report() {
    assertCli();
    const ids = idsFor(cli);
    const records = await store.getExecutionRecords(ids.executionId);
    return {
      cli,
      generatedAt: new Date().toISOString(),
      outputs: records.outputs.map((row) => ({
        seq: row.seq,
        stageInstanceId: row.stageInstanceId ?? null,
        unitSlug: row.unitSlug ?? null,
        sectionIndex: row.sectionIndex ?? null,
        kind: row.kind,
        content: row.content,
        timestamp: row.timestamp,
        ...(row.display ? { display: row.display } : {}),
      })),
    };
  },

  async cleanup() {
    assertCli();
    const ids = idsFor(cli);
    await store.deleteExecution(ids.executionId);
    await cleanupGraph(ids.intentId);
    return { ok: true, cli };
  },
};

try {
  if (!handlers[command]) throw new Error(`unknown command "${command || ''}"`);
  const result = await handlers[command]();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      command,
      cli: cli || null,
      error: error?.message ?? String(error),
    })}\n`,
  );
  process.exitCode = 1;
} finally {
  client.destroy();
}
