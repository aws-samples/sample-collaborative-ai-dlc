// capabilities — report what this runtime can actually run, for the project
// settings UI. Three facts the control plane can't get any other way:
//   1. which supported CLIs are INSTALLED in the image (discoverInstalledClis),
//   2. which of them are AUTHED for this invocation (a credential lease was
//      prepared for the CLI's provider: bedrock for claude/opencode/codex, kiro),
//   3. Kiro's available MODELS — Kiro uses its own model namespace (not Bedrock
//      inference profiles), so the only source is `kiro-cli --list-models`, which
//      must run inside this container where the binary lives.
//
// Claude/OpenCode models are Bedrock inference profiles and are listed by the
// control-plane lambda via ListInferenceProfiles, NOT here. A runtime auth
// provider whose material this invocation adapted may add its own fields.
//
// `nativeWorkspace` reports whether the workspace storage of native intents is
// mounted in this runtime (../native-workspace.js). It is read from the mount
// itself, so a runtime that was created without the storage reports false.
//
// Pure of process spawning: the CLI discovery + the Kiro model spawn are injected
// so the command is unit-tested without a real kiro-cli.

import { SUPPORTED_CLIS, buildKiroListModels, parseKiroModels } from '../cli/drivers.js';
import { blockedByBedrockGateway } from '../cli/backend-adapters.js';
import { discoverInstalledClis as defaultDiscover } from '../cli/discover.js';
import { captureChild as defaultCapture } from '../cli/spawn.js';
import { nativeWorkspaceAvailable as defaultNativeWorkspaceAvailable } from '../native-workspace.js';
import {
  AGENT_AUTH_PROTOCOL_VERSION,
  AGENT_CREDENTIAL_PROVIDERS,
  credentialEnvName,
  credentialProviderForCli,
} from '../../shared/agent-auth-contracts.js';
import {
  RUNTIME_AGENT_AUTH_MODES,
  RUNTIME_VERIFICATION_MODES,
  runtimeCapabilityContributions,
} from '../credential-material-registry.js';

// parseKiroModels turns any output into a list; this tells a model list (which
// may be empty) from output that is not one.
const isKiroModelList = (stdout) => {
  try {
    return Array.isArray(JSON.parse(stdout ?? '')?.models);
  } catch {
    return false;
  }
};

export const capabilities = async (_payload, deps = {}) => {
  const {
    discoverInstalledClis = defaultDiscover,
    captureChild = defaultCapture,
    env = process.env,
    // The invocation's resolvedProviders. Only direct and harness calls, which carry no
    // invocation context, fall back to key presence in env; an empty list never does.
    authenticatedProviders = AGENT_CREDENTIAL_PROVIDERS.filter(
      (provider) => env[credentialEnvName(provider)],
    ),
    materialTypes = [],
    // The CLIs whose installed check failed (cli/discover.js): this runtime
    // could not tell whether the image has them.
    failedCliChecks = [],
    agentAuthModes = RUNTIME_AGENT_AUTH_MODES,
    agentAuthVerification = RUNTIME_VERIFICATION_MODES,
    capabilityContributions = runtimeCapabilityContributions,
    nativeWorkspaceAvailable = defaultNativeWorkspaceAvailable,
  } = deps;

  let installed = [];
  try {
    installed = await discoverInstalledClis();
  } catch {
    installed = [];
  }

  // Per-CLI availability: installed AND authed. The UI uses `available` to gate
  // selection (running an un-authed CLI just fails), and surfaces `installed` /
  // `authed` so it can explain WHY a CLI is unavailable. A CLI whose key belongs
  // to a Bedrock gateway it cannot reach is authed but not available, and says so.
  // A CLI whose installed check failed cannot be run by this invocation either,
  // but `checkFailed` marks its entry as no statement about the image, so the
  // control plane does not keep it as one.
  const checkFailed = (cli) => !installed.includes(cli) && failedCliChecks.includes(cli);
  const clis = SUPPORTED_CLIS.map((cli) => {
    const isInstalled = installed.includes(cli);
    const provider = credentialProviderForCli(cli);
    const isAuthed = provider ? authenticatedProviders.includes(provider) : true;
    const gatewayBlocked = isAuthed && blockedByBedrockGateway(cli, env);
    return {
      cli,
      installed: isInstalled,
      authed: isAuthed,
      available: isInstalled && isAuthed && !gatewayBlocked,
      ...(gatewayBlocked ? { unavailableReason: 'bedrock-gateway' } : {}),
      ...(checkFailed(cli) ? { checkFailed: true } : {}),
    };
  });

  // Kiro models — only when kiro is installed (the binary must exist to ask it)
  // and has a credential for this invocation: without one the CLI cannot list
  // anything and only fails after trying to sign in, so it is not started.
  // `source` tells the control plane whether the list is an answer (`catalog`,
  // which includes "Kiro is not installed or has no credential, so there are no
  // models") or a failed lookup (`error`: the CLI could not be run, printed
  // something that is not a model list, or could not be checked for at all);
  // without it an empty list could mean either.
  const listKiroModels = async () => {
    if (!authenticatedProviders.includes(credentialProviderForCli('kiro'))) {
      return { models: [], default: null, source: 'catalog' };
    }
    if (!installed.includes('kiro')) {
      return { models: [], default: null, source: checkFailed('kiro') ? 'error' : 'catalog' };
    }
    try {
      const list = buildKiroListModels();
      const { stdout } = await captureChild({
        command: list.command,
        args: list.args,
        env: env.KIRO_API_KEY ? { KIRO_API_KEY: env.KIRO_API_KEY } : {},
      });
      return {
        ...parseKiroModels(stdout ?? ''),
        source: isKiroModelList(stdout) ? 'catalog' : 'error',
      };
    } catch {
      return { models: [], default: null, source: 'error' };
    }
  };

  // Independent lookups (a CLI process, the providers' network calls, a mount
  // check), so they run together.
  const [kiroModels, contributions, nativeWorkspace] = await Promise.all([
    listKiroModels(),
    capabilityContributions({ env, materialTypes }),
    nativeWorkspaceAvailable(),
  ]);
  return {
    ok: true,
    ...contributions,
    clis,
    kiroModels,
    agentAuthProtocol: AGENT_AUTH_PROTOCOL_VERSION,
    agentAuthModes: [...agentAuthModes],
    agentAuthVerification: [...agentAuthVerification],
    invocationAccounting: true,
    sandboxEnforcement: true,
    packageRegistries: true,
    nativeWorkspace,
  };
};
