// MCP secret resolver — sibling of auth-resolver.js. The custom-MCP config the
// runtime receives holds only `${VAR}` REFERENCES (no secret values); the actual
// values live in SSM SecureString, one parameter per referenced var, scoped by
// tier:
//   global  → /{project}/{env}/mcp-secrets/{VAR}
//   project → /{project}/{env}/projects/{projectId}/mcp-secrets/{VAR}
//
// At stage start (and at verify time) we resolve the referenced vars from SSM and
// hand back a flat `secretEnv = { VAR: value }` map. The runtime injects that into
// the CHILD process env; the CLI natively expands `${VAR}` in its MCP config,
// reading from that env — so the literal secret never touches the on-disk config.
//
// The two tiers are carried as SEPARATE maps until AFTER resolution. The tier IS
// the provenance: a server in the global map resolves from the global prefix, a
// server in the project map from the project prefix. There is NO cross-tier
// fallback — a project ref that names a global-only secret resolves to NOTHING and
// fails closed. This prevents a project admin from pulling a platform-wide secret
// into their session by guessing its name (confused-deputy / cross-tenant leak).
//
// Authoritative order of operations (mirrored by run-stage AND verify-mcp):
//   1. Survivors      — global servers whose name the project does NOT override.
//   2. Refs           — extractSecretRefs over survivors ONLY (an overridden
//                       global server never drives a read or a fail-closed).
//   3. Collision guard — a `${VAR}` name in BOTH tiers' refs is a hard error (the
//                       child env is one flat namespace; "project wins" would make
//                       a surviving global server silently expand to a project val).
//   4. Resolve         — each tier's refs from its OWN prefix; a referenced var
//                       with no value in its tier is a hard error (fail closed).
//
// ── THREAT MODEL: what this DOES and does NOT protect ──────────────────────────
// What you get:
//   • Encryption at rest — values live only in SSM SecureString (KMS), never in
//     Neptune, the DynamoDB process META, run-stage payloads, or the on-disk CLI
//     config (which keeps the literal `${VAR}` token).
//   • No cleartext in the graph / config file / UI — GET returns set-state only;
//     verify returns { ok, tools?, error? }; values are never echoed back.
//   • Tier isolation — a project ref can only resolve from its own project prefix;
//     no cross-tier fallback, and a name used by both a surviving global and a
//     surviving project server fails closed.
//   • Agent-auth isolation — generated custom stdio server configs explicitly
//     override every selected model credential with an empty value. The CLI can
//     authenticate, but its custom MCP children cannot inherit that credential.
//   • Per-secret rotate / clear / audit; least-privilege IAM per path family.
//
// What you do NOT get — runtime confidentiality FROM the agent process itself:
//   • (a) The agent can read the values. They live in the agent CLI's process
//     env, so a shell/tool call the agent makes (e.g. `echo $CONTEXT7_API_KEY`)
//     can observe them. The agent is inside the trust boundary here.
//   • (b) No per-server scoping for custom MCP secrets. The CLI env is ONE flat
//     namespace, so every custom stdio MCP server can inherit EVERY resolved MCP
//     secret — not just its own. Server A can read server B's key. Selected model
//     credentials are different: stage-materializer scrubs those per server.
//   This is inherent to CLI-native `${VAR}` expansion: the only way to scope a
//   secret per-server would be to substitute the literal value back INTO the
//   config file (or per-process env we control), which would defeat the
//   never-on-disk property we chose as the stronger guarantee. So (a)/(b) are an
//   accepted trade-off, not an oversight. If runtime confidentiality from the
//   agent is ever required, that needs a different mechanism (e.g. a broker the
//   MCP server calls, not env injection).
//
// Pure-ish: the SSM getter is injected for tests.

import mcpValidatorPkg from './mcp-validator.js';
import { APPLICATION_CREDENTIAL_ENV, INFERENCE_CREDENTIAL_ENV } from './runtime-credential-env.js';
import { AGENT_CREDENTIAL_ENV_NAMES } from './agent-auth-contracts.js';

const { extractSecretRefs } = mcpValidatorPkg;

// Reserved child-process env-var names an MCP `${VAR}` ref may NOT shadow.
//
// The resolved secret values are injected into the SAME flat child env the CLI
// drivers use for auth (see run-stage.js childEnv + drivers.js envForAuth). If a
// user could name a ref `KIRO_API_KEY` / `AWS_BEARER_TOKEN_BEDROCK` / an AWS
// credential var, the CLI's `${VAR}` expansion would resolve it from that env —
// and depending on merge order either the platform's real token leaks into the
// custom MCP server, or the tier's SSM value silently loses to the platform one.
// Either way the "every `${VAR}` resolves ONLY from its tier's SSM value"
// invariant breaks. We therefore FAIL CLOSED on any ref whose name is reserved,
// rather than rely on env merge ordering. The var name is fully attacker-chosen,
// so this is a hard security boundary, not a convenience check.
export const RESERVED_MCP_ENV_KEYS = new Set([
  // Agent CLI auth (the tokens that must never reach a custom MCP server).
  ...AGENT_CREDENTIAL_ENV_NAMES,
  ...APPLICATION_CREDENTIAL_ENV,
  ...INFERENCE_CREDENTIAL_ENV,
  'AIDLC_MCP_SOCKET',
  'AIDLC_MCP_CONTEXT_ID',
  'ANTHROPIC_BASE_URL',
  // Bedrock / region control the drivers set.
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  // Bedrock gateway routing and model pins the Claude driver sets. A ref named like the
  // routing ones could also send the run's key to another endpoint.
  'ANTHROPIC_BEDROCK_BASE_URL',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_DISABLE_BEDROCK_CONTENT_TYPE_GUARD',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_DISABLE_AUTOUPDATE',
  'IS_SANDBOX',
  'AWS_REGION',
  'BEDROCK_REGION',
  // AWS credential env (defense-in-depth: the container/task role).
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  // Runtime-owned local integration endpoint.
  'DYNAMODB_LOCAL_ENDPOINT',
  // Package-manager / system env the runtime controls (OFF_MOUNT_CACHE_ENV, the
  // pnpm store locations of the node_modules redirect + the process essentials
  // a hijack could weaponize). The lowercase entries are the npm env-config
  // family, which npm and pnpm read CASE-INSENSITIVELY (pnpm prefers
  // NPM_CONFIG_STORE_DIR over npm_config_store_dir) — isReservedMcpEnvKey
  // matches every case variant of these; uppercase entries stay exact-match.
  'npm_config_cache',
  'npm_config_store_dir',
  'npm_config_virtual_store_dir',
  'YARN_CACHE_FOLDER',
  'PNPM_HOME',
  'PIP_CACHE_DIR',
  'UV_CACHE_DIR',
  'TMPDIR',
  'PATH',
  'HOME',
  'XDG_DATA_HOME',
  'OPENCODE_XDG_DATA_HOME',
  'V2_OPENCODE_STORE_DIR',
  'V2_CODEX_HOME_ROOT',
  'V2_CODEX_STORE_DIR',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_OPTIONS',
  // The CA bundle of the intent's package registries (the agent runtime's
  // package-registry-setup.js): a stage sets them with a private CA.
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

// Whether an MCP `${VAR}` name shadows a reserved child-env key. An entry
// stored in LOWERCASE (the `npm_config_*` family) matches case-insensitively:
// npm-family CLIs read that env configuration in any case, and pnpm prefers the
// uppercase form, so `${NPM_CONFIG_STORE_DIR}` (or any case mix — ref names
// allow both cases) would out-rank the runtime's npm_config_store_dir in the
// flat child env. Entries stored in uppercase stay exact-match: their consumers
// (AWS SDK, yarn, pip, the CLI drivers) read only the exact name.
export const isReservedMcpEnvKey = (name, reserved = RESERVED_MCP_ENV_KEYS) =>
  reserved.has(name) || reserved.has(String(name).toLowerCase());

/**
 * Compute the surviving servers for a merge where the PROJECT tier overrides the
 * GLOBAL tier by name.
 *   survivingGlobal  = global entries whose name is NOT present in project
 *   survivingProject = all project entries
 * Inputs/outputs are name-keyed OBJECTS (the author format). Non-objects → {}.
 */
export const computeSurvivors = (global = {}, project = {}) => {
  const g = global && typeof global === 'object' && !Array.isArray(global) ? global : {};
  const p = project && typeof project === 'object' && !Array.isArray(project) ? project : {};
  const survivingGlobal = {};
  for (const [name, server] of Object.entries(g)) {
    if (!(name in p)) survivingGlobal[name] = server;
  }
  return { survivingGlobal, survivingProject: { ...p } };
};

export const inspectMcpSecretRefs = (survivingGlobal, survivingProject, reservedEnvKeys = []) => {
  const globalRefs = extractSecretRefs(survivingGlobal).refs;
  const projectRefs = extractSecretRefs(survivingProject).refs;
  const reserved = new Set([...RESERVED_MCP_ENV_KEYS, ...reservedEnvKeys]);
  return {
    globalRefs,
    projectRefs,
    reservedRefs: new Set(
      [...globalRefs, ...projectRefs].filter((ref) => isReservedMcpEnvKey(ref, reserved)),
    ),
    collidingRefs: new Set([...globalRefs].filter((ref) => projectRefs.has(ref))),
    refsByServer: Object.fromEntries(
      [survivingGlobal, survivingProject].flatMap((tier) =>
        Object.entries(tier ?? {}).map(([name, server]) => [
          name,
          [...extractSecretRefs({ [name]: server }).refs],
        ]),
      ),
    ),
  };
};

/**
 * Resolve MCP secret references for the SURVIVING servers of both tiers.
 *
 * @param {object}   args
 * @param {object}   args.survivingGlobal   name-keyed map of surviving global servers
 * @param {object}   args.survivingProject  name-keyed map of surviving project servers
 * @param {function} args.globalPath        (VAR) => SSM parameter name (global prefix)
 * @param {function} args.projectPath       (VAR) => SSM parameter name (project prefix)
 * @param {function} [args.getParam]        injected SSM getter (test seam)
 * @param {object}   [args.overrides]       tier-scoped just-typed values (verify only):
 *                                          { global?: {VAR:val}, project?: {VAR:val} }
 * @returns {Promise<{ secretEnv: Record<string,string> }>}
 * @throws  on a flat-env collision (step 3) or an unresolved ref (step 4).
 */
export const resolveMcpSecrets = async ({
  survivingGlobal = {},
  survivingProject = {},
  globalPath,
  projectPath,
  getParam,
  overrides = {},
  reservedEnvKeys = [],
} = {}) => {
  const get = getParam;
  const { globalRefs, projectRefs, reservedRefs, collidingRefs } = inspectMcpSecretRefs(
    survivingGlobal,
    survivingProject,
    reservedEnvKeys,
  );

  // 2b. Reserved-name guard (fail closed). A ref may NOT shadow a reserved child
  // env key — otherwise the CLI's `${VAR}` expansion could resolve a platform
  // auth token (or the injection order could clobber the tier's SSM value). This
  // is independent of env merge ordering ON PURPOSE.
  for (const name of [...globalRefs, ...projectRefs]) {
    if (reservedRefs.has(name)) {
      throw new Error(
        `MCP secret reference \`\${${name}}\` uses a reserved runtime variable name and is not ` +
          `allowed — it would collide with the agent's own environment (e.g. platform auth). ` +
          `Rename the variable to something server-specific (e.g. \`\${MYSERVER_API_KEY}\`).`,
      );
    }
  }

  // 3. Flat-env collision guard. The overridden-same-name case is naturally
  // excluded: the overridden global server is not in survivingGlobal, so its refs
  // are not in globalRefs.
  for (const name of globalRefs) {
    if (collidingRefs.has(name)) {
      throw new Error(
        `MCP secret reference \`\${${name}}\` is used by BOTH a platform-wide server and a ` +
          `project server. The same variable name cannot carry two tier values — rename one, ` +
          `or override the platform server by name.`,
      );
    }
  }

  const secretEnv = {};
  const overrideGlobal = overrides.global ?? {};
  const overrideProject = overrides.project ?? {};

  // 4. Resolve, tier-bound. No cross-tier fallback. Override (just-typed) value
  // for the tier takes precedence over the saved SSM value; a missing value in the
  // ref's own tier is a hard error.
  const resolveTier = async (refs, pathFor, override, tierLabel) => {
    for (const name of refs) {
      if (Object.prototype.hasOwnProperty.call(override, name)) {
        secretEnv[name] = override[name];
        continue;
      }
      const value = await get(pathFor(name));
      if (value === null || value === undefined) {
        throw new Error(
          `MCP secret \`\${${name}}\` referenced by a ${tierLabel} server is not set. ` +
            `Enter it in the field above (or Save it), then retry.`,
        );
      }
      secretEnv[name] = value;
    }
  };

  await resolveTier(globalRefs, globalPath, overrideGlobal, 'platform-wide');
  await resolveTier(projectRefs, projectPath, overrideProject, 'project');

  return { secretEnv };
};

export default { computeSurvivors, resolveMcpSecrets, RESERVED_MCP_ENV_KEYS, isReservedMcpEnvKey };
