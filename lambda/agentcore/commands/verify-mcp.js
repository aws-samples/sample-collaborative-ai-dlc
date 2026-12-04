// verify-mcp — probe custom MCP servers INSIDE the AgentCore container so the
// project-settings UI can confirm a config actually works before it's saved:
// same image (uvx/npx/python3 on PATH), same network egress, same env the real
// agent gets. Runs as a stateless /invocations command (like `capabilities`) —
// no workspace/repo/microVM-session machinery.
//
// The handshake is delegated to the official @modelcontextprotocol/sdk Client +
// its transports (Stdio / StreamableHTTP / SSE) so we get spec-correct behavior
// for free: initialize → notifications/initialized, protocol negotiation, and
// the Mcp-Session-Id echo that stateful Streamable-HTTP servers require. A
// hand-rolled JSON-RPC flow gets those wrong and false-fails compliant servers.
//
// Pure of ambient I/O: `probeServer` is injected so it unit-tests without a real
// process/network; the default implementation uses the SDK.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import mcpValidatorPkg from '../../shared/mcp-validator.js';
import {
  computeSurvivors,
  resolveMcpSecrets as defaultResolveMcpSecrets,
  isReservedMcpEnvKey,
} from '../mcp-secret-resolver.js';
import { mcpSecretPaths } from '../mcp-secret-paths.js';
import { fileURLToPath } from 'node:url';
import { captureChild } from '../cli/spawn.js';
import { currentSandbox } from '../sandbox/launcher.js';
import { scopedCommand } from '../sandbox/workspace-scope.js';
import { resolveVerificationMcpSecrets } from '../mcp-secret-broker.js';
import {
  RUNTIME_MCP_GATEWAY_ONLY,
  RUNTIME_MCP_GATEWAY_ONLY_MESSAGE,
  gatewayOnlyMcp,
} from '../../shared/runtime-mcp-policy.js';

const { validateMcpServers, toMcpServerMap, extractSecretRefs } = mcpValidatorPkg;

const DEFAULT_TIMEOUT_MS = 25_000;
const CLIENT_INFO = { name: 'aidlc-verify', version: '1.0.0' };

// Global (non-anchored) `${VAR}` matcher — expand a resolved value into a string.
const REF_TOKEN = /\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}/g;
const expandRefs = (str, secretEnv) =>
  typeof str === 'string'
    ? str.replace(REF_TOKEN, (whole, name) =>
        Object.prototype.hasOwnProperty.call(secretEnv, name) ? secretEnv[name] : whole,
      )
    : str;

// Expand `${VAR}` refs in a (transformed) server spec's env/headers values using
// the resolved secretEnv — refs are only allowed there (url is rejected at
// validation). Returns a NEW spec; the input is not mutated.
const expandServerSecrets = (server, secretEnv) => {
  const out = { ...server };
  if (out.env && typeof out.env === 'object') {
    out.env = Object.fromEntries(
      Object.entries(out.env).map(([k, v]) => [k, expandRefs(v, secretEnv)]),
    );
  }
  if (out.headers && typeof out.headers === 'object') {
    out.headers = Object.fromEntries(
      Object.entries(out.headers).map(([k, v]) => [k, expandRefs(v, secretEnv)]),
    );
  }
  return out;
};

// Build the SDK transport for a (transformed) server spec.
//   stdio  → StdioClientTransport (spawns command+args; env merged over the
//            SDK's safe default so uvx/npx/etc. on the image PATH resolve)
//   http   → StreamableHTTPClientTransport (handles session id + init notif)
//   sse    → SSEClientTransport
const makeTransport = (server, launch) => {
  if (typeof server.url === 'string') {
    const url = new URL(server.url);
    const requestInit = server.headers ? { headers: server.headers } : undefined;
    return server.type === 'sse'
      ? new SSEClientTransport(url, requestInit ? { requestInit } : undefined)
      : new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
  }
  // The SDK starts the server itself, so the command gets the workspace scope here.
  const [command, args] = launch(server.command, server.args ?? []);
  return new StdioClientTransport({
    command,
    args,
    env: {
      ...getDefaultEnvironment(),
      ...Object.fromEntries(
        [
          'HTTP_PROXY',
          'HTTPS_PROXY',
          'ALL_PROXY',
          'NO_PROXY',
          'http_proxy',
          'https_proxy',
          'all_proxy',
          'no_proxy',
          'NODE_USE_ENV_PROXY',
        ]
          .filter((key) => process.env[key] !== undefined)
          .map((key) => [key, process.env[key]]),
      ),
      ...server.env,
    },
  });
};

// Default probe: connect (runs the full MCP handshake), list tools, close.
// Resolves { ok:true, tools } | { ok:false, error }. Never throws.
const defaultProbeServer = async (server, { timeoutMs, launch = scopedCommand }) => {
  if (currentSandbox().enabled) {
    // The SDK owns both its child processes and HTTP transports. Run the whole
    // handshake inside SRT so neither transport can bypass the selected policy.
    const result = await captureChild({
      command: process.execPath,
      args: [fileURLToPath(import.meta.url), '--sandbox-probe'],
      env: { NODE_USE_ENV_PROXY: '1' },
      promptViaStdin: true,
      prompt: JSON.stringify({ server, timeoutMs }),
      captureStderr: true,
      inheritCredentialEnvironment: false,
      timeoutMs: timeoutMs + 5_000,
    });
    if (result.exitCode !== 0) {
      return { ok: false, error: result.sandboxError ?? 'Sandboxed MCP connection check failed' };
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      return { ok: false, error: 'Invalid MCP connection check response' };
    }
  }
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  let transport;
  try {
    transport = makeTransport(server, launch);
  } catch (e) {
    return { ok: false, error: `bad server config: ${e?.message ?? e}` };
  }
  // Hard wall-clock guard around connect+list (a hung server / slow first-run
  // uvx download must not wedge the probe).
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs),
  );
  try {
    await Promise.race([client.connect(transport, { timeout: timeoutMs }), timeout]);
    const { tools } = await Promise.race([client.listTools(), timeout]);
    return { ok: true, tools: (tools ?? []).map((t) => t.name).filter(Boolean) };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  } finally {
    try {
      await client.close();
    } catch {
      /* transport may already be down */
    }
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--sandbox-probe') {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { server, timeoutMs } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  // This process is inside the sandbox, and so inside the workspace scope: the
  // server starts as it is. A second namespace cannot be made in here.
  const result = await defaultProbeServer(server, {
    timeoutMs,
    launch: (command, args) => [command, args],
  });
  process.stdout.write(JSON.stringify(result));
  process.exit(0);
}

/**
 * Verify a set of custom MCP servers. Payload:
 *   {
 *     mcpServers: { "<name>": {...} },       // legacy: single tier (treated as project when projectId set, else global)
 *     mcpServersByTier: { global, project }, // preferred: the two tiers to verify
 *     projectId?: string,                    // present → project verify
 *     unsavedSecrets?: { VAR: value },       // just-typed, tier-scoped to the caller
 *   }
 * Returns { results: { "<name>": { ok, tools?, error? } } }, or { error, issues }
 * when a tier's config fails validation (caller maps to 400).
 *
 * Secret `${VAR}` refs are resolved (survivors-first, tier-bound, fail-closed per
 * server) and expanded into the probed spec's env/headers just before makeTransport
 * — the same values the real agent would get. A ref with no value in either source
 * yields a per-server "secret not set" result WITHOUT blocking the other servers.
 */
export const verifyMcp = async (payload, deps = {}) => {
  const {
    probeServer = defaultProbeServer,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    resolveMcpSecrets = defaultResolveMcpSecrets,
  } = deps;

  // gateway_only: the agents Lambda refuses verification before dispatch; the
  // runtime refuses it too, before resolving or connecting to anything.
  if (gatewayOnlyMcp()) {
    return { error: RUNTIME_MCP_GATEWAY_ONLY_MESSAGE, code: RUNTIME_MCP_GATEWAY_ONLY };
  }

  const projectId = payload?.projectId || null;
  // Normalize input into the two-tier shape. Legacy single-map payloads (older
  // frontends) map to the caller's own tier; the other tier is empty.
  const byTier = payload?.mcpServersByTier ?? {
    global: projectId ? {} : (payload?.mcpServers ?? {}),
    project: projectId ? (payload?.mcpServers ?? {}) : {},
  };
  const global = byTier.global ?? {};
  const project = byTier.project ?? {};

  // Validate each tier's config; surface the first failing tier's issues.
  for (const tier of [global, project]) {
    const validation = validateMcpServers(tier ?? {});
    if (!validation.valid) {
      return { error: 'Invalid MCP servers configuration', issues: validation.issues };
    }
  }

  // 1. Survivors (project overrides global by name).
  const { survivingGlobal, survivingProject } = computeSurvivors(global, project);

  // Cross-tier flat-env collision set: `${VAR}` names referenced by BOTH a
  // surviving global server AND a surviving project server. The child env is one
  // flat namespace, so such a name cannot carry two tier values — the runtime
  // fails the stage closed; verify must fail those servers closed too (never
  // silently probe both with one value). Computed independently of resolution.
  const globalRefSet = extractSecretRefs(survivingGlobal).refs;
  const projectRefSet = extractSecretRefs(survivingProject).refs;
  const collidingRefs = new Set([...globalRefSet].filter((v) => projectRefSet.has(v)));

  // 2/3/4. Resolve refs, tier-bound, with tier-scoped just-typed overrides.
  //   - a PROJECT verify may override only project refs;
  //   - a GLOBAL verify may override only global refs.
  // A collision or an unset ref does NOT abort the whole verify — we resolve
  // best-effort and mark the individual servers whose refs are unmet/colliding.
  const { globalPath, projectPath } = mcpSecretPaths({ projectId });
  const unsaved = payload?.unsavedSecrets ?? {};
  const overrides = projectId ? { project: unsaved } : { global: unsaved };

  let secretEnv = {};
  let brokerResults = null;
  const remote = Boolean(process.env.ENGINE_DATA_FUNCTION);
  if (remote) {
    if (globalRefSet.size || projectRefSet.size) {
      try {
        ({ secretEnv, results: brokerResults } = await resolveVerificationMcpSecrets({
          projectId,
          mcpServersByTier: { global, project },
          verificationGrant: payload?.verificationGrant,
          unsavedSecrets: payload?.unsavedSecrets,
        }));
      } catch {
        return { error: 'MCP secret broker resolution failed' };
      }
    }
  } else
    try {
      ({ secretEnv } = await resolveMcpSecrets({
        survivingGlobal,
        survivingProject,
        globalPath,
        projectPath,
        overrides,
      }));
    } catch {
      // A collision, reserved-name, or unresolved ref threw. Fall back to per-server
      // reporting: resolve whatever we can (best-effort, no throw) so servers WITHOUT
      // an offending ref still probe. Collisions/reserved/missing are reported per
      // server below — never masked by the merge.
      secretEnv = await resolveBestEffort({
        survivingGlobal,
        survivingProject,
        globalPath,
        projectPath,
        overrides,
        resolveMcpSecrets,
      });
    }

  // Build the merged survivor map (same as the runtime) and probe each entry.
  const survivorMap = {
    ...toMcpServerMap(survivingGlobal),
    ...toMcpServerMap(survivingProject),
  };
  // Per-server ref map so we can report the FIRST offending ref precisely.
  const refsByServer = serverRefMap(survivingGlobal, survivingProject);

  const names = Object.keys(survivorMap);
  const entries = await Promise.all(
    names.map(async (name) => {
      if (brokerResults?.[name]?.ok === false) return [name, brokerResults[name]];
      const refs = refsByServer[name] ?? [];
      // Reserved-name guard (same hard boundary the resolver enforces): a ref may
      // not shadow a runtime env key (auth / AWS creds / cache). Report it as a
      // distinct, actionable per-server error rather than a generic "not set".
      const reservedRef = refs.find((v) => isReservedMcpEnvKey(v));
      if (reservedRef) {
        return [
          name,
          {
            ok: false,
            error: `references \`\${${reservedRef}}\`, a reserved runtime variable name that can't be used — rename it to something server-specific`,
          },
        ];
      }
      // Cross-tier collision guard: report closed (do NOT probe) — the resolved
      // value would be ambiguous across tiers. Distinct from a missing ref.
      const collidingRef = refs.find((v) => collidingRefs.has(v));
      if (collidingRef) {
        return [
          name,
          {
            ok: false,
            error: `references \`\${${collidingRef}}\` which is also used by a server in the other tier — the same variable name can't carry two tier values; rename one or override that server by name`,
          },
        ];
      }
      const unmet = refs.find((v) => !Object.prototype.hasOwnProperty.call(secretEnv, v));
      if (unmet) {
        return [
          name,
          {
            ok: false,
            error: `references secret "${unmet}" which is not set — enter it in the field above (or Save it), then Test`,
          },
        ];
      }
      const expanded = expandServerSecrets(survivorMap[name], secretEnv);
      if (remote) {
        try {
          const result = await probeServer(expanded, { timeoutMs });
          return [
            name,
            result?.ok === true ? result : { ok: false, error: 'MCP server probe failed' },
          ];
        } catch {
          return [name, { ok: false, error: 'MCP server probe failed' }];
        }
      }
      return [name, await probeServer(expanded, { timeoutMs })];
    }),
  );

  return { results: Object.fromEntries(entries) };
};

// Map each surviving server name → the list of `${VAR}` names it references
// (env/headers only). Used to report the precise unmet ref per server.
const serverRefMap = (survivingGlobal, survivingProject) => {
  const map = {};
  for (const tier of [survivingGlobal, survivingProject]) {
    for (const [name, server] of Object.entries(tier ?? {})) {
      const { refs } = extractSecretRefs({ [name]: server });
      map[name] = [...refs];
    }
  }
  return map;
};

// Resolve each tier's refs one-by-one, tolerating misses (unresolved refs are
// simply absent from the returned map — the caller reports them per server).
const resolveBestEffort = async ({
  survivingGlobal,
  survivingProject,
  globalPath,
  projectPath,
  overrides,
  resolveMcpSecrets,
}) => {
  const out = {};
  const each = async (tierKey, tierMap) => {
    for (const [name, server] of Object.entries(tierMap ?? {})) {
      try {
        const { secretEnv } = await resolveMcpSecrets({
          survivingGlobal: tierKey === 'global' ? { [name]: server } : {},
          survivingProject: tierKey === 'project' ? { [name]: server } : {},
          globalPath,
          projectPath,
          overrides:
            tierKey === 'global' ? { global: overrides.global } : { project: overrides.project },
        });
        Object.assign(out, secretEnv);
      } catch {
        // leave this server's refs unresolved → reported per server
      }
    }
  };
  await each('global', survivingGlobal);
  await each('project', survivingProject);
  return out;
};
