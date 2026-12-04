import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { randomUUID } from 'node:crypto';
import { resolveRuntimeTarget, runtimeSdkInput } from './runtime-target.js';
import { authError } from './agent-auth-catalog.js';
import { resolveInvocationSandbox } from './sandbox-settings.js';

const client = new BedrockAgentCoreClient({});
const sandboxUnsupported = () =>
  authError(
    'AGENT_SANDBOX_RUNTIME_UNSUPPORTED',
    'The selected runtime has not confirmed sandbox enforcement. Rebuild, verify and publish an updated environment before running with sandboxing enabled.',
  );
export const assertSandboxRuntime = (capabilities) => {
  if (capabilities?.sandboxEnforcement !== true) throw sandboxUnsupported();
};
// Legacy/default snapshots have no authentication qualification. Probe the
// actual target before issuing a versioned grant; never assume image support.
// The probe carries the current sandbox policy (`sandbox`, else read here): an
// engine-data runtime cannot read it and refuses a capabilities call without one.
export const qualifyAgentAuthRuntime = async (
  capabilities,
  {
    runtime = client,
    env = process.env,
    requiredModes = [],
    requireSandbox = false,
    sandbox = null,
    readSandbox = () => resolveInvocationSandbox({ payload: {} }),
  } = {},
) => {
  if (
    capabilities?.agentAuthProtocol &&
    requiredModes.every((mode) => capabilities.agentAuthModes?.includes(mode)) &&
    (!requireSandbox || capabilities.sandboxEnforcement === true)
  )
    return capabilities;
  const resolved = resolveRuntimeTarget(
    { environment: capabilities },
    env.AGENTCORE_RUNTIME_ARN || '',
  );
  if (!resolved.agentRuntimeArn) {
    if (requireSandbox) throw sandboxUnsupported();
    return capabilities ?? {};
  }
  // On the Instances compute type every probe session gets a persistent EBS
  // volume, and this shared helper has no cleanup owner for one. It does not
  // need a probe either: an Instances revision is published only after its
  // own validation, which recorded the image's authentication support on the
  // snapshot (checked above). Missing evidence means that image cannot be
  // qualified — republishing the environment re-validates it.
  if (resolved.capacityProviderArn) {
    if (requireSandbox && capabilities?.sandboxEnforcement !== true) throw sandboxUnsupported();
    throw authError(
      'AGENT_AUTH_RUNTIME_UNSUPPORTED',
      'The selected environment did not record authentication support; republish it to re-validate its runtime',
    );
  }
  const target = runtimeSdkInput(resolved);
  const agentSandbox = sandbox ?? (await readSandbox());
  try {
    const result = await runtime.send(
      new InvokeAgentRuntimeCommand({
        ...target,
        // Reusing a session would qualify its old image after a deployment.
        runtimeSessionId: randomUUID(),
        contentType: 'application/json',
        accept: 'application/json',
        payload: Buffer.from(JSON.stringify({ command: 'capabilities', agentSandbox })),
      }),
    );
    const value = JSON.parse(await result.response.transformToString());
    if (!value.ok) throw new Error('Runtime did not report capabilities');
    if (requireSandbox && value.sandboxEnforcement !== true) throw sandboxUnsupported();
    return {
      agentAuthProtocol: value.agentAuthProtocol,
      agentAuthModes: value.agentAuthModes,
      ...(value.sandboxEnforcement === true ? { sandboxEnforcement: true } : {}),
    };
  } catch {
    if (requireSandbox) throw sandboxUnsupported();
    throw authError(
      'AGENT_AUTH_RUNTIME_UNSUPPORTED',
      'Could not verify authentication support in the selected runtime',
    );
  }
};

// Whether the runtime of an environment has the workspace storage of native
// intents mounted (agentcore/native-workspace.js). Only the runtime knows: it
// reads the mount itself, and no environment snapshot records it. True only
// when the runtime answers `capabilities` with `ok` and `nativeWorkspace: true`.
//
// The call is made in the session the caller names, and not in a fresh one as
// the qualification above: a start probes in the intent's own session, which
// is the session the workspace is then prepared in. The probe carries the
// sandbox policy for the same reason as above.
//
// No runtime, and a runtime on the Instances compute type, have none: the
// storage is an EFS access point, which that compute type does not take. No
// call is made for either. A call that fails, or an answer that cannot be
// read, throws: that is no verdict on the runtime.
//
// The answer is waited for a bounded time. A cold session answers in about ten
// seconds, a mount that fails only after thirty, and the caller is a request
// of the API, which is answered within 29 seconds or not at all: a start that
// went on after its request had timed out would begin behind the member's back.
const NATIVE_WORKSPACE_PROBE_MS = 20_000;
export const probeNativeWorkspace = async (
  environment,
  {
    runtime = client,
    env = process.env,
    sandbox,
    sessionId,
    timeoutMs = NATIVE_WORKSPACE_PROBE_MS,
  },
) => {
  const resolved = resolveRuntimeTarget({ environment }, env.AGENTCORE_RUNTIME_ARN || '');
  if (!resolved.agentRuntimeArn || resolved.capacityProviderArn) return false;
  const result = await runtime.send(
    new InvokeAgentRuntimeCommand({
      ...runtimeSdkInput(resolved),
      runtimeSessionId: sessionId,
      contentType: 'application/json',
      accept: 'application/json',
      payload: Buffer.from(JSON.stringify({ command: 'capabilities', agentSandbox: sandbox })),
    }),
    { abortSignal: AbortSignal.timeout(timeoutMs) },
  );
  const value = JSON.parse(await result.response.transformToString());
  return value?.ok === true && value.nativeWorkspace === true;
};
