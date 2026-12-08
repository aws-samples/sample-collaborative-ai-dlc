// Headless CLI drivers — one consistent interface across agent CLIs.
//
// We run each CLI HEADLESS (one prompt, non-interactive, exit when done) with our
// MCP server wired in via the CLI's mcp-config flag. The agent's human-facing
// output flows through the MCP `send_output` tool (so streaming is identical
// across CLIs), not by parsing CLI stdout — the runner only cares about the exit
// code.
//
// Each driver exposes a SMALL surface:
//   contextKey — the kwarg name its materialized MCP context travels under
//     (mcpConfigPath / agentName / opencodeConfigContent / codexHome); callers
//     pick the right materializer output generically instead of per-CLI ternaries
//   buildInvocation({ prompt, mcpConfigPath, model, allowedTools }) ->
//     { command, args, env, promptViaStdin }
//   envForAuth(env) -> { ...auth env vars }   (Bedrock bearer / Kiro key)
// Pure of process spawning so argv construction is unit-tested directly. Auth
// secret loading is the caller's job (loadSecrets), kept out of argv.

// The capability-registry handler ids (aidlc-capabilities.js RUNTIME_HANDLERS)
// this module implements. Checked against the registry by a test, so a
// capability cannot be declared handled without the code that handles it.
export const IMPLEMENTED_RUNTIME_HANDLERS = Object.freeze([
  'agent.max-turns@v1',
  'agent.disallowed-tools@v1',
]);

// The MCP server name we register under in mcp-config (see stage-materializer).
import {
  BEDROCK_BACKEND,
  BEDROCK_GATEWAY_TOKEN_ENV,
  invocationBedrockGateway,
} from './backend-adapters.js';
import { gatewayOnlyMcp } from '../../shared/runtime-mcp-policy.js';
import { configuredModelAliases } from '../model-resolver.js';

export const MCP_SERVER_NAME = 'aidlc';
// The runtime-owned entry relaying the customer MCP targets behind the Gateway.
export const GATEWAY_TOOLS_SERVER_NAME = 'aidlc-gateway-tools';

// ── Claude Code (headless) ──
// `claude -p --mcp-config <file> --permission-mode bypassPermissions
//  --model <id> --output-format stream-json --verbose` — prompt piped on STDIN.
// Bedrock auth via env (CLAUDE_CODE_USE_BEDROCK + AWS_BEARER_TOKEN_BEDROCK),
// mirroring the v1 claude driver. Through a Bedrock gateway (backend-adapters.js)
// Claude Code keeps the Bedrock request format but sends it to the gateway URL,
// skips AWS authentication and presents the key as `Authorization: Bearer`.
//
// Prompt on STDIN, not argv: a large materialized prompt (graph context pack)
// overflows the OS ARG_MAX and makes spawn() throw `E2BIG` (the 2026-07 frontend
// nfr-design failure). `claude -p` with no prompt argument reads the prompt from
// stdin (verified: `echo … | claude -p`), so we pass `promptViaStdin: true` and
// the spawn shell pipes it in (see cli/spawn.js). --input-format defaults to
// "text", unaffected by the stream-json OUTPUT format.
const cliPersistenceEnvironment = (cli, env) => {
  if (cli === 'claude' && env.CLAUDE_CONFIG_DIR)
    return { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR };
  // Kiro's v2 sessions live under KIRO_HOME (default ~/.kiro), which
  // cli/kiro-store.js syncs; the child must resolve the same directory.
  if (cli === 'kiro') {
    return {
      ...(env.XDG_DATA_HOME ? { XDG_DATA_HOME: env.XDG_DATA_HOME } : {}),
      ...(env.KIRO_HOME ? { KIRO_HOME: env.KIRO_HOME } : {}),
    };
  }
  if (cli === 'opencode')
    return { XDG_DATA_HOME: env.OPENCODE_XDG_DATA_HOME || '/home/node/.opencode-data' };
  return {};
};

// Claude Code resolves `opus`, `sonnet` and `haiku` itself for its subagents and
// background calls, to models a deployment may not have access to (a region, or a
// gateway's model list). Aliases the deployment configured are pinned for those
// too, so they agree with the ids the model resolver hands to `--model`.
const CLAUDE_MODEL_ALIASES = ['opus', 'sonnet', 'haiku'];
const claudeModelPins = (env) => {
  const aliases = configuredModelAliases({ env });
  return Object.fromEntries(
    CLAUDE_MODEL_ALIASES.filter((alias) => aliases[alias]).map((alias) => [
      `ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`,
      aliases[alias],
    ]),
  );
};

// AGENT.disallowedTools (release catalogs only) as Claude's `--disallowedTools`
// list. Upstream authors it as a comma-separated string (`Task`) or a YAML list;
// `authoredToolNames` reads both, for this driver and the OpenCode config.
// Claude Code renamed its subagent tool from `Task` to `Agent` in 2.1.63; the
// old name is translated so the rule does not depend on an alias.
const CLAUDE_TOOL_RENAMES = Object.freeze({ Task: 'Agent' });
export const authoredToolNames = (value) => {
  if (Array.isArray(value)) return value.filter((name) => typeof name === 'string');
  if (typeof value === 'string') return value.split(',');
  return [];
};
const claudeDisallowedTools = (value) =>
  authoredToolNames(value)
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => CLAUDE_TOOL_RENAMES[name] ?? name);
const pushDisallowedTools = (args, value) => {
  const tools = claudeDisallowedTools(value);
  if (tools.length) args.push('--disallowedTools', tools.join(','));
};

const claudeDriver = {
  name: 'claude',
  contextKey: 'mcpConfigPath',
  buildInvocation({
    prompt,
    mcpConfigPath,
    model,
    allowedTools = [],
    sessionId = null,
    maxTurns = null,
    disallowedTools = null,
    exclusiveMcp = gatewayOnlyMcp(),
    systemPrompt = null,
    jsonSchema = null,
  }) {
    const args = ['-p'];
    // MCP config is optional: a plain one-shot prompt (e.g. derive-time
    // enrichment) runs without any tool surface.
    if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath);
    // gateway_only (cli/exclusive-mcp.js): no project, user or plugin server
    // loads beside `--mcp-config` — none at all without it.
    if (exclusiveMcp) args.push('--strict-mcp-config');
    args.push('--permission-mode', 'bypassPermissions');
    // Force the conversation id up front so the orchestrator persists it without
    // scraping it back. `--session-id` is NEW-session-only — resume uses --resume.
    if (sessionId) args.push('--session-id', sessionId);
    if (model) args.push('--model', model);
    if (allowedTools.length) args.push('--allowedTools', allowedTools.join(','));
    // AGENT.maxTurns (release catalogs only): Claude's own agentic-turn cap.
    if (Number.isInteger(maxTurns) && maxTurns > 0) args.push('--max-turns', String(maxTurns));
    // Text added to Claude Code's own system prompt. A native turn passes what
    // the platform has to say there, so the prompt holds the member's words only.
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    // A schema the last answer of the run has to follow. Claude Code holds the
    // model to it, and its result carries the answer as `structured_output`.
    if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
    pushDisallowedTools(args, disallowedTools);
    args.push('--output-format', 'stream-json', '--verbose');
    return { command: 'claude', args, env: {}, prompt, promptViaStdin: true };
  },
  // Resume the SAME conversation with the human's answer. Re-attach the MCP
  // servers (--mcp-config) so the parked tool surface is live again. Never reuse
  // --session-id here (it errors "already in use") — only --resume <uuid>.
  // Answer piped on STDIN too, for the same ARG_MAX reason as the fresh run.
  buildResumeInvocation({
    sessionId,
    answerMessage,
    mcpConfigPath,
    model,
    disallowedTools = null,
    exclusiveMcp = gatewayOnlyMcp(),
    systemPrompt = null,
    jsonSchema = null,
  }) {
    const args = ['--resume', sessionId, '-p', '--mcp-config', mcpConfigPath];
    if (exclusiveMcp) args.push('--strict-mcp-config');
    args.push('--permission-mode', 'bypassPermissions');
    if (model) args.push('--model', model);
    // Claude Code keeps neither an appended system prompt nor a schema with a
    // conversation, so a resumed one is given both again.
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
    if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
    // The resumed run denies the same tools as the fresh one.
    pushDisallowedTools(args, disallowedTools);
    args.push('--output-format', 'stream-json', '--verbose');
    return { command: 'claude', args, env: {}, prompt: answerMessage, promptViaStdin: true };
  },
  // Whether what a resumed run printed says that Claude Code does not have the
  // conversation. It says so before any model call: it exits with 1, with this
  // line on stderr and among the `errors` of its result.
  conversationNotFound(text) {
    return /No conversation found with session ID/i.test(String(text ?? ''));
  },
  envForAuth(env) {
    const region = env.BEDROCK_REGION || env.AWS_REGION || 'us-east-1';
    const out = {
      ...cliPersistenceEnvironment('claude', env),
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: region,
      IS_SANDBOX: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...claudeModelPins(env),
    };
    const gateway = invocationBedrockGateway(env);
    if (gateway) {
      // Never together with AWS_BEARER_TOKEN_BEDROCK: Claude Code would prefer the AWS name.
      out.ANTHROPIC_BEDROCK_BASE_URL = gateway;
      out.CLAUDE_CODE_SKIP_BEDROCK_AUTH = '1';
      out.ANTHROPIC_AUTH_TOKEN = env[BEDROCK_GATEWAY_TOKEN_ENV];
      // For a gateway that rewrites the stream's Content-Type (Terraform
      // bedrock_gateway_disable_content_type_guard).
      if (env.BEDROCK_GATEWAY_DISABLE_CONTENT_TYPE_GUARD === 'true')
        out.CLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_GUARD = '1';
    } else if (env.AWS_BEARER_TOKEN_BEDROCK) {
      out.AWS_BEARER_TOKEN_BEDROCK = env.AWS_BEARER_TOKEN_BEDROCK;
    }
    return out;
  },
};

// ── Kiro CLI (headless) ──
// `kiro-cli chat --no-interactive --trust-all-tools --agent-engine v2
//  --output-format stream-json --agent <name>` — prompt piped on STDIN. Kiro has
// NO `--mcp-config` flag (unlike Claude) — it discovers MCP servers from an AGENT
// config at <cwd>/.kiro/agents/<name>.json (written by the materializer) and is
// pointed at it with `--agent`. (Kiro reads the model via --model.) API-key auth
// via env (KIRO_API_KEY).
//
// The engine is pinned because a Kiro release can change the default (2.19 ran
// v1, 2.27 defaults to v2 and its help calls v2 "the pre-3.0 default"), and each
// engine has its own session store and output. stream-json emits the run's ACP
// events as JSONL (cli/kiro-parser.js): the session id, tool calls, errors and
// per-turn credits, none of which the v2 text output reports.
//
// Prompt on STDIN, not argv: `kiro-cli chat` takes the prompt as a POSITIONAL
// arg, and a large materialized prompt overflows ARG_MAX → spawn() throws
// `E2BIG` (the 2026-07 frontend nfr-design failure). With the positional
// omitted, Kiro reads the prompt from stdin (verified: `echo … | kiro-cli chat
// --no-interactive`), so we pass `promptViaStdin: true` and the spawn shell
// pipes it in (see cli/spawn.js).
const KIRO_CHAT_ARGS = [
  'chat',
  '--no-interactive',
  '--trust-all-tools',
  '--agent-engine',
  'v2',
  '--output-format',
  'stream-json',
];

const kiroDriver = {
  name: 'kiro',
  contextKey: 'agentName',
  buildInvocation({ prompt, agentName, model }) {
    const args = [...KIRO_CHAT_ARGS];
    if (agentName) args.push('--agent', agentName);
    if (model) args.push('--model', model);
    return { command: 'kiro-cli', args, env: {}, prompt, promptViaStdin: true };
  },
  // Kiro has NO start-time session-id flag; the runtime captures the id from the
  // stream's first metadata event and resumes by it. `--resume-id <id>` resolves
  // the session regardless of cwd (verified).
  // Answer piped on STDIN too, for the same ARG_MAX reason as the fresh run.
  buildResumeInvocation({ sessionId, answerMessage, agentName }) {
    const args = [...KIRO_CHAT_ARGS];
    if (agentName) args.push('--agent', agentName);
    args.push('--resume-id', sessionId);
    return { command: 'kiro-cli', args, env: {}, prompt: answerMessage, promptViaStdin: true };
  },
  envForAuth(env) {
    return {
      ...cliPersistenceEnvironment('kiro', env),
      ...(env.KIRO_API_KEY ? { KIRO_API_KEY: env.KIRO_API_KEY } : {}),
    };
  },
};

// ── OpenCode (headless) ──
// `opencode run --format json --auto --model amazon-bedrock/<id>` emits JSONL
// and reads the prompt from stdin. OpenCode chooses the session id; the runtime
// captures the first `sessionID` event and resumes it with `--session`.
// gateway_only (cli/exclusive-mcp.js): OPENCODE_PURE=1 loads no external plugin
// — neither `.opencode/plugin(s)/` files nor any config `plugin` entry — since a
// plugin's `config` hook could re-enable the servers the inline config disables.
// OpenCode's built-in plugins still load.
const opencodeEnvironment = (opencodeConfigContent, exclusiveMcp) => ({
  ...(opencodeConfigContent ? { OPENCODE_CONFIG_CONTENT: opencodeConfigContent } : {}),
  ...(exclusiveMcp ? { OPENCODE_PURE: '1' } : {}),
});

const opencodeDriver = {
  name: 'opencode',
  contextKey: 'opencodeConfigContent',
  buildInvocation({
    prompt,
    model,
    opencodeConfigContent = null,
    backend = BEDROCK_BACKEND,
    exclusiveMcp = gatewayOnlyMcp(),
  }) {
    const args = ['run', '--format', 'json', '--auto'];
    const resolvedModel = backend.model('opencode', model);
    if (resolvedModel) args.push('--model', resolvedModel);
    return {
      command: 'opencode',
      args,
      env: opencodeEnvironment(opencodeConfigContent, exclusiveMcp),
      prompt,
      promptViaStdin: true,
    };
  },
  buildResumeInvocation({
    sessionId,
    answerMessage,
    model,
    opencodeConfigContent = null,
    backend = BEDROCK_BACKEND,
    exclusiveMcp = gatewayOnlyMcp(),
  }) {
    const args = ['run', '--format', 'json', '--auto', '--session', sessionId];
    const resolvedModel = backend.model('opencode', model);
    if (resolvedModel) args.push('--model', resolvedModel);
    return {
      command: 'opencode',
      args,
      env: opencodeEnvironment(opencodeConfigContent, exclusiveMcp),
      prompt: answerMessage,
      promptViaStdin: true,
    };
  },
  envForAuth(env) {
    const out = {
      AWS_REGION: env.BEDROCK_REGION || env.AWS_REGION || 'us-east-1',
      XDG_DATA_HOME: env.OPENCODE_XDG_DATA_HOME || '/home/node/.opencode-data',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    };
    if (env.AWS_BEARER_TOKEN_BEDROCK) {
      out.AWS_BEARER_TOKEN_BEDROCK = env.AWS_BEARER_TOKEN_BEDROCK;
    }
    return out;
  },
};

// ── Codex CLI (headless, Bedrock) ──
// `codex exec --json -` emits JSONL on stdout (progress on stderr) and reads
// the prompt from stdin (the `-` sentinel — same ARG_MAX reason as the other
// drivers). All behavioral config (model_provider = "amazon-bedrock",
// approval_policy, sandbox_mode, MCP servers) lives in the materialized
// per-stage CODEX_HOME/config.toml (see stage-materializer), so argv stays
// minimal. Codex chooses the session id; the runtime captures the first
// `thread.started` event and resumes with `codex exec resume <id>`.
//
// Model namespace: Bedrock's OpenAI-compatible endpoint takes EXACT ids like
// "openai.gpt-5.5" — no geo prefix, no provider prefix. The resolver passes
// configured values through verbatim (codex is NOT in BEDROCK_CLIS).
// Argv config overrides pinned on EVERY codex invocation, materialized home or
// not: a one-shot (no CODEX_HOME) must still hit Bedrock — codex's built-in
// default provider is the OpenAI-hosted API, which this deployment has no
// credentials for — and headless exec must never wait on an approval prompt.
// With a materialized home these duplicate config.toml with the same values.
const codexDriver = {
  name: 'codex',
  contextKey: 'codexHome',
  buildInvocation({ prompt, model, codexHome = null, backend = BEDROCK_BACKEND }) {
    const args = ['exec', '--json', '--skip-git-repo-check', ...backend.codexOverrides];
    if (model) args.push('-m', model);
    args.push('-');
    return {
      command: 'codex',
      args,
      env: codexHome ? { CODEX_HOME: codexHome } : {},
      prompt,
      promptViaStdin: true,
    };
  },
  buildResumeInvocation({
    sessionId,
    answerMessage,
    model,
    codexHome = null,
    backend = BEDROCK_BACKEND,
  }) {
    const args = [
      'exec',
      'resume',
      sessionId,
      '--json',
      '--skip-git-repo-check',
      ...backend.codexOverrides,
    ];
    if (model) args.push('-m', model);
    args.push('-');
    return {
      command: 'codex',
      args,
      env: codexHome ? { CODEX_HOME: codexHome } : {},
      prompt: answerMessage,
      promptViaStdin: true,
    };
  },
  envForAuth(env) {
    const out = { AWS_REGION: env.BEDROCK_REGION || env.AWS_REGION || 'us-east-1' };
    if (env.AWS_BEARER_TOKEN_BEDROCK) out.AWS_BEARER_TOKEN_BEDROCK = env.AWS_BEARER_TOKEN_BEDROCK;
    return out;
  },
};

// The argv that lists Kiro's stored conversations as JSON. Run before a resume
// to check the parked session can be loaded by the pinned engine.
export const buildKiroListSessions = () => ({
  command: 'kiro-cli',
  args: ['chat', '--list-sessions', '--format', 'json'],
});

// The argv that lists Kiro's available models as JSON. Kiro uses its OWN model
// namespace (e.g. "auto", "claude-sonnet-4.6"), not Bedrock inference profiles, so
// its models can only be discovered by asking the CLI — there is no Bedrock list
// for them. Output shape: { models: [{ model_id, model_name, description, ... }],
// default_model }. Used by the `capabilities` command (runs inside the container).
export const buildKiroListModels = () => ({
  command: 'kiro-cli',
  args: ['chat', '--list-models', '--format', 'json'],
});

// The argv that prints Kiro's plan usage summary — the `/usage` slash command
// run headless. Its report (plan, credits used/limit, and the overage rate
// "billed at $X.XX per credit") goes to STDERR, so run it with captureStderr.
// It only calls Kiro's GetUsageLimits API — it does not spend credits itself.
export const buildKiroUsage = () => ({
  command: 'kiro-cli',
  args: ['chat', '--no-interactive', '/usage'],
});

// Parse the $/credit overage rate out of `/usage` output ("Overages: Enabled
// billed at $0.04 per credit"). Returns a positive number or null — a missing
// rate (plan without overages, or a wording change) degrades to "credits
// recorded, cost unpriced", never a guessed dollar figure.
export const parseKiroCreditRate = (usageText = '') => {
  const m = String(usageText).match(/\$\s*([\d.]+)\s+per\s+credit/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
};

// Parse `kiro-cli chat --list-models --format json` into a compact, UI-friendly
// list plus the CLI's default. Returns { models: [{ id, name, description }],
// default } — empty list when the stdout is unparseable.
export const parseKiroModels = (stdout) => {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { models: [], default: null };
  }
  const rows = Array.isArray(parsed?.models) ? parsed.models : [];
  const models = rows
    .filter((m) => m && m.model_id)
    .map((m) => ({
      id: m.model_id,
      name: m.model_name ?? m.model_id,
      description: m.description ?? null,
    }));
  return { models, default: parsed?.default_model ?? null };
};

// Parse `kiro-cli chat --list-sessions --format json` and return the store
// (`source`) holding `sessionId` under `cwd`. The output is keyed by cwd:
//   [{ cwd, sessions: [{ sessionId, source, updatedAt, ... }] }]
// `source` is "v2" for sessions the pinned v2 engine can resume and "classic"
// for sessions written by Kiro <= 2.19 (v1 engine). Returns null when the stdout
// is unparseable or the session is not listed.
export const parseKiroSessionSource = (stdout, cwd, sessionId) => {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const groups = Array.isArray(parsed) ? parsed : [];
  const group = cwd ? groups.find((g) => g?.cwd === cwd) : groups[0];
  const session = (group?.sessions ?? []).find((s) => s?.sessionId === sessionId);
  return session ? String(session.source ?? '') : null;
};

export const DRIVERS = {
  claude: claudeDriver,
  kiro: kiroDriver,
  opencode: opencodeDriver,
  codex: codexDriver,
};

// CLIs the runtime can drive, in stable preference order.
export const SUPPORTED_CLIS = ['claude', 'kiro', 'opencode', 'codex'];

export const getDriver = (cli, { backend = BEDROCK_BACKEND } = {}) => {
  const d = DRIVERS[cli];
  if (!d) throw new Error(`unsupported CLI "${cli}" (have: ${SUPPORTED_CLIS.join(', ')})`);
  if (backend === BEDROCK_BACKEND || cli === 'kiro') return d;
  const prepare = (input) => {
    if (cli !== 'opencode') return { ...input, backend };
    const configuration = input.opencodeConfigContent
      ? JSON.parse(input.opencodeConfigContent)
      : {};
    return {
      ...input,
      backend,
      opencodeConfigContent: JSON.stringify({
        ...configuration,
        provider: { ...configuration.provider, ...backend.opencodeConfiguration?.provider },
      }),
    };
  };
  return {
    ...d,
    buildInvocation: (input) => d.buildInvocation(prepare(input)),
    buildResumeInvocation: (input) => d.buildResumeInvocation(prepare(input)),
    envForAuth: (env) => ({
      ...cliPersistenceEnvironment(cli, env),
      ...backend.envForAuth(cli, env),
    }),
  };
};

// Pick the CLI to drive a stage. An EXPLICIT request is honoured strictly: if the
// requested CLI is not installed (e.g. its credentials aren't configured), return
// null rather than silently running a different CLI — the project's choice depends
// on which CLI is authed, so a quiet fallback would run the wrong agent. Only when
// NO CLI is requested (the test-harness path) do we pick the first installed CLI in
// preference order. Returns null when nothing usable is available.
export const selectCli = ({ requested, availableClis = [] } = {}) => {
  const installed = availableClis.filter((c) => SUPPORTED_CLIS.includes(c));
  if (requested) return installed.includes(requested) ? requested : null;
  for (const cli of SUPPORTED_CLIS) if (installed.includes(cli)) return cli;
  return null;
};

export { claudeDriver, kiroDriver, opencodeDriver, codexDriver };
