import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { materializeMcpConfig, materializeStage } from '../stage-materializer.js';

const TOOLS = ['ask_question', 'create_artifact', 'send_output'];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const manualCopilotAnswer = (gate, input, allowedOption = 'Proceed') => {
  const questions = JSON.parse(gate.questions);
  const question = questions?.[0];
  if (
    input?.humanTaskId !== gate.humanTaskId ||
    !Array.isArray(questions) ||
    questions.length !== 1 ||
    question?.type !== 'single' ||
    input.answer !== allowedOption ||
    !question.options?.some((option) => option.label === input.answer)
  ) {
    throw new Error('The submitted answer does not match the current sample gate');
  }
  return { text: question.text, answer: input.answer };
};

export const assertLocalCopilotEnvironment = (env) => {
  const url = new URL(env.DYNAMODB_LOCAL_ENDPOINT);
  if (
    env.V2_COPILOT_PROOF !== '1' ||
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    env.AWS_ENDPOINT_URL !== env.DYNAMODB_LOCAL_ENDPOINT ||
    env.AWS_ENDPOINT_URL_DYNAMODB !== env.DYNAMODB_LOCAL_ENDPOINT ||
    env.AWS_ACCESS_KEY_ID !== 'localinert' ||
    env.AWS_SECRET_ACCESS_KEY !== 'localinert' ||
    env.AWS_SESSION_TOKEN ||
    env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS !== 'false' ||
    env.AWS_CONFIG_FILE !== '/dev/null' ||
    env.AWS_SHARED_CREDENTIALS_FILE !== '/dev/null' ||
    env.NEPTUNE_ENDPOINT !== '127.0.0.1' ||
    env.GREMLIN_PROTOCOL !== 'ws' ||
    !/^\d+$/.test(env.GREMLIN_PORT ?? '') ||
    (env.V2_LOCAL_E2E_RUN_ID && !UUID.test(env.V2_LOCAL_E2E_RUN_ID))
  ) {
    throw new Error('Copilot proof requires isolated loopback stores and inert AWS credentials');
  }
  const forbidden = Object.keys(env).filter(
    (key) =>
      /^(COPILOT_PROVIDER_|GH_TOKEN$|GITHUB_TOKEN$|COPILOT_GITHUB_TOKEN$)/.test(key) ||
      (key.startsWith('AWS_ENDPOINT_URL_') && key !== 'AWS_ENDPOINT_URL_DYNAMODB'),
  );
  if (forbidden.length)
    throw new Error(`Refusing inherited credential/provider overrides: ${forbidden.join(', ')}`);
};

const invocation = (
  { prompt, model, mcpConfigPath, sessionId },
  { taskFile, writable = false } = {},
) => {
  if (
    !mcpConfigPath ||
    !path.isAbsolute(mcpConfigPath) ||
    path.basename(path.dirname(mcpConfigPath)) !== '.aidlc'
  )
    throw new Error('The local Copilot proof requires scoped .aidlc MCP configuration');
  if (sessionId && !UUID.test(sessionId)) throw new Error('Invalid Copilot resume session ID');
  const args = [
    '--no-auto-update',
    '--no-custom-instructions',
    '--no-ask-user',
    '--no-remote',
    '--no-remote-export',
    '--disable-builtin-mcps',
    '--available-tools',
    ...(taskFile
      ? [
          'workspace-list_files',
          'workspace-read_file',
          ...(writable ? ['workspace-write_file'] : []),
        ]
      : ['view', 'apply_patch']),
    ...TOOLS.map((tool) => `aidlc-${tool}`),
    '--disallow-temp-dir',
    '--no-color',
    '--output-format=json',
    '--stream=on',
    '--max-ai-credits=30',
    '--max-autopilot-continues=0',
    `--additional-mcp-config=@${mcpConfigPath}`,
    '--deny-tool=shell',
    '--deny-tool=url',
    ...(taskFile
      ? [
          '--allow-tool=workspace(list_files)',
          '--allow-tool=workspace(read_file)',
          ...(writable ? ['--allow-tool=workspace(write_file)'] : []),
        ]
      : [
          `--allow-tool=write(${path.join(path.dirname(path.dirname(mcpConfigPath)), 'agent-output-copilot.txt')})`,
        ]),
    ...TOOLS.map((tool) => `--allow-tool=aidlc(${tool})`),
    ...(sessionId ? [`--resume=${sessionId}`] : ['--trust-folder']),
    '--model',
    model || 'auto',
    ...(!model || model === 'auto' ? ['--auto-tier=efficiency'] : []),
  ];
  return {
    command: fileURLToPath(new URL('../../../node_modules/.bin/copilot', import.meta.url)),
    args,
    env: {},
    prompt,
    promptViaStdin: true,
  };
};

// Deliberately absent from DRIVERS and the production authentication registry.
export const copilotDriver = {
  name: 'copilot',
  contextKey: 'mcpConfigPath',
  buildInvocation: (input) => invocation(input),
  buildResumeInvocation: ({ answerMessage, ...input }) =>
    invocation({ ...input, prompt: answerMessage }),
  envForAuth(env) {
    if (!env.COPILOT_HOME || !path.isAbsolute(env.COPILOT_HOME))
      throw new Error('An isolated absolute COPILOT_HOME is required');
    return {
      COPILOT_HOME: env.COPILOT_HOME,
      GH_CONFIG_DIR: path.join(env.COPILOT_HOME, 'gh'),
      XDG_CONFIG_HOME: path.join(env.COPILOT_HOME, 'xdg'),
      XDG_CACHE_HOME: path.join(env.COPILOT_HOME, 'cache'),
      npm_config_cache: path.join(env.COPILOT_HOME, 'npm-cache'),
      COPILOT_AUTO_UPDATE: 'false',
      USE_TGREP: 'false',
    };
  },
};

const restrictMcpTools = async (filename, { taskFile, writable = false } = {}) => {
  const config = JSON.parse(await readFile(filename, 'utf8'));
  if (!config.mcpServers?.aidlc || Object.keys(config.mcpServers).length !== 1)
    throw new Error('The local Copilot proof permits only the scoped aidlc MCP server');
  config.mcpServers.aidlc.tools = TOOLS;
  if (taskFile) {
    config.mcpServers.workspace = {
      command: process.execPath,
      args: [
        fileURLToPath(
          new URL('../../../scripts/local-copilot/workspace-tools.mjs', import.meta.url),
        ),
        taskFile,
      ],
      tools: ['list_files', 'read_file', ...(writable ? ['write_file'] : [])],
    };
  }
  await writeFile(filename, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return filename;
};

export const createCopilotOutputSink = ({
  emit,
  onSession = () => {},
  onUsage = () => {},
  onError = () => {},
  usageBaseline = null,
  saveUsageBaseline = () => {},
}) => {
  let pending = '';
  let sessionId = null;
  let checkpoint = null;
  const usageEvents = [];
  const calls = new Map();
  const observeSession = (id) => {
    if (!UUID.test(id) || (sessionId && sessionId !== id)) {
      onError('Copilot reported an invalid or changed session ID');
      return;
    }
    if (!sessionId) onSession(id);
    sessionId = id;
  };
  const tokensFrom = (data) => {
    const fields = {
      tokensInput: Number.isFinite(data.inputTokens)
        ? Math.max(
            0,
            data.inputTokens -
              (Number.isFinite(data.cacheReadTokens) ? data.cacheReadTokens : 0) -
              (Number.isFinite(data.cacheWriteTokens) ? data.cacheWriteTokens : 0),
          )
        : undefined,
      tokensOutput: data.outputTokens,
      tokensCacheRead: data.cacheReadTokens,
      tokensCacheWrite: data.cacheWriteTokens,
    };
    return Object.fromEntries(
      Object.entries(fields).filter(([, value]) => Number.isFinite(value) && value >= 0),
    );
  };
  const consume = (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      onError('Copilot emitted a non-JSON output line');
      return;
    }
    const data = event.data ?? {};
    if (['session.start', 'session.resume'].includes(event.type) && data.sessionId) {
      observeSession(data.sessionId);
    } else if (event.type === 'result') {
      if (event.sessionId) observeSession(event.sessionId);
      if (event.exitCode !== 0) onError(`Copilot exited with ${event.exitCode}`);
    } else if (event.type === 'session.usage_checkpoint') {
      checkpoint = data.accountingSnapshot?.modelMetrics ?? null;
    } else if (event.type === 'assistant.message' && typeof data.content === 'string') {
      emit({ content: data.content, display: { type: 'message' } });
    } else if (event.type === 'tool.execution_start') {
      calls.set(data.toolCallId, data);
    } else if (event.type === 'tool.execution_complete') {
      const call = calls.get(data.toolCallId);
      if (!call) return;
      calls.delete(data.toolCallId);
      const name = call.mcpToolName || call.toolName || 'tool';
      const edit = ['create', 'edit', 'apply_patch', 'write_file'].includes(name);
      const content = `${name}: ${data.success === false ? 'failed' : 'completed'}`;
      emit({
        content,
        display: {
          type: edit ? 'edit' : 'tool',
          title: name,
          summary: content,
          ...(data.success === false ? { level: 'error' } : {}),
        },
      });
      if (data.success === false) onError(data.error?.message || `${name} failed`);
    } else if (event.type === 'assistant.usage') {
      usageEvents.push({ metrics: tokensFrom(data), event, model: data.model });
    } else if (event.type === 'session.error') {
      onError(data.message || data.errorType || 'Copilot session failed');
    }
  };
  return {
    write(chunk) {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) consume(line);
    },
    flush() {
      if (pending) consume(pending);
      pending = '';
      if (!checkpoint) {
        for (const { metrics, event, model } of usageEvents) {
          if (Object.keys(metrics).length) onUsage(metrics, event, { model });
        }
        return;
      }
      if (!sessionId || (usageBaseline && usageBaseline.sessionId !== sessionId))
        throw new Error('Cannot account for Copilot usage without the same persisted session');
      const models = {};
      for (const [model, entry] of Object.entries(checkpoint)) {
        const total = tokensFrom(entry.usage ?? {});
        const previous = usageBaseline?.models?.[model] ?? {};
        const delta = Object.fromEntries(
          Object.entries(total).map(([key, value]) => [key, value - (previous[key] ?? 0)]),
        );
        if (Object.values(delta).some((value) => value < 0))
          throw new Error('Copilot session usage moved backwards; refusing guessed accounting');
        models[model] = total;
        if (Object.keys(delta).length) onUsage(delta, checkpoint, { model });
      }
      saveUsageBaseline({ sessionId, models });
    },
  };
};

const persistentOutputSink = (options) => {
  const filename = path.join(process.env.V2_WORKSPACE_DIR, '.aidlc', 'copilot-usage.json');
  let usageBaseline = null;
  try {
    usageBaseline = JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return createCopilotOutputSink({
    ...options,
    usageBaseline,
    saveUsageBaseline: (snapshot) =>
      writeFileSync(filename, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 }),
  });
};

export const localCopilotDependencies = {
  selectCli: ({ requested, availableClis }) =>
    requested === 'copilot' && availableClis.includes('copilot') ? 'copilot' : null,
  getDriver: (cli) => {
    if (cli !== 'copilot') throw new Error('The local proof cannot fall back to another CLI');
    return copilotDriver;
  },
  createCliOutputSink: persistentOutputSink,
  cliTimeoutMs: 180_000,
  materializeStage: async (input) => {
    const result = await materializeStage(input);
    await restrictMcpTools(result.mcpConfigPath);
    return result;
  },
  materializeMcpConfig: async (input) => restrictMcpTools(await materializeMcpConfig(input)),
};

export const taskCopilotDependencies = ({ taskFile, writable }) => {
  const options = { taskFile, writable };
  const driver = {
    ...copilotDriver,
    buildInvocation: (input) => invocation(input, options),
    buildResumeInvocation: ({ answerMessage, ...input }) =>
      invocation({ ...input, prompt: answerMessage }, options),
  };
  return {
    ...localCopilotDependencies,
    getDriver: (cli) => {
      if (cli !== 'copilot') throw new Error('Local tasks cannot fall back to another provider');
      return driver;
    },
    materializeStage: async (input) => {
      const result = await materializeStage(input);
      await restrictMcpTools(result.mcpConfigPath, options);
      return result;
    },
    materializeMcpConfig: async (input) =>
      restrictMcpTools(await materializeMcpConfig(input), options),
  };
};
