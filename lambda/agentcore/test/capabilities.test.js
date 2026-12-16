import { describe, it, expect, vi } from 'vitest';
import { capabilities } from '../commands/capabilities.js';
import { parseKiroModels } from '../cli/drivers.js';
import {
  RUNTIME_AGENT_AUTH_MODES,
  RUNTIME_VERIFICATION_MODES,
  composeRuntimeAuthProviders,
} from '../credential-material-registry.js';
import { KEYS_RUNTIME_PROVIDER } from '../keys-runtime-provider.js';
import { AGENT_AUTH_MODES_CATALOG, authModeDescriptor } from '../../shared/agent-auth-providers.js';
import { createBrokerProviderRegistry } from '../../credential-broker/agent-provider-registry.js';
import { AGENT_BROKER_PROVIDERS } from '../../credential-broker/agent-broker-providers.js';

// A trimmed real `kiro-cli chat --list-models --format json` payload.
const KIRO_LIST_JSON = JSON.stringify({
  models: [
    { model_name: 'auto', model_id: 'auto', description: 'Auto mode' },
    {
      model_name: 'claude-sonnet-4.6',
      model_id: 'claude-sonnet-4.6',
      description: 'Latest Sonnet',
    },
  ],
  default_model: 'auto',
});

describe('parseKiroModels', () => {
  it('maps the kiro list payload to {id,name,description} + default', () => {
    expect(parseKiroModels(KIRO_LIST_JSON)).toEqual({
      models: [
        { id: 'auto', name: 'auto', description: 'Auto mode' },
        { id: 'claude-sonnet-4.6', name: 'claude-sonnet-4.6', description: 'Latest Sonnet' },
      ],
      default: 'auto',
    });
  });
  it('returns an empty list for unparseable stdout', () => {
    expect(parseKiroModels('not json')).toEqual({ models: [], default: null });
  });
});

describe('capabilities command', () => {
  it('marks a CLI available only when installed AND authed', async () => {
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['claude', 'kiro', 'opencode'],
        captureChild: async () => ({ stdout: KIRO_LIST_JSON }),
        env: { KIRO_API_KEY: 'k' }, // claude has NO bearer token → not authed
      },
    );
    expect(res.ok).toBe(true);
    expect(res.sandboxEnforcement).toBe(true);
    const byCli = Object.fromEntries(res.clis.map((c) => [c.cli, c]));
    expect(byCli.claude).toMatchObject({ installed: true, authed: false, available: false });
    expect(byCli.kiro).toMatchObject({ installed: true, authed: true, available: true });
    expect(byCli.opencode).toMatchObject({ installed: true, authed: false, available: false });
    expect(res.kiroModels.models.map((m) => m.id)).toContain('claude-sonnet-4.6');
  });

  it('says whether the Kiro model list is an answer or a failed lookup', async () => {
    const probe = (captureChild) =>
      capabilities(
        {},
        {
          discoverInstalledClis: async () => ['kiro'],
          captureChild,
          env: { KIRO_API_KEY: 'k' },
        },
      );

    const listed = await probe(async () => ({ stdout: KIRO_LIST_JSON }));
    expect(listed.kiroModels.source).toBe('catalog');
    expect(listed.kiroModels.models.length).toBeGreaterThan(0);

    // The CLI answered with no model: an empty answer.
    expect((await probe(async () => ({ stdout: '{"models":[]}' }))).kiroModels).toEqual({
      models: [],
      default: null,
      source: 'catalog',
    });

    // The CLI could not be run, or printed something that is not a model list:
    // a failed lookup, not an empty catalogue.
    for (const captureChild of [
      async () => {
        throw new Error('kiro-cli exited 1');
      },
      async () => ({ stdout: 'error: not logged in' }),
      async () => ({ stdout: '' }),
    ]) {
      expect((await probe(captureChild)).kiroModels).toEqual({
        models: [],
        default: null,
        source: 'error',
      });
    }
  });

  it('uses the same Bedrock bearer token as Claude for OpenCode and Codex auth', async () => {
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['opencode', 'codex'],
        env: { AWS_BEARER_TOKEN_BEDROCK: 'token' },
      },
    );
    const byCli = Object.fromEntries(res.clis.map((c) => [c.cli, c]));
    expect(byCli.opencode).toMatchObject({ installed: true, authed: true, available: true });
    expect(byCli.codex).toMatchObject({ installed: true, authed: true, available: true });
  });

  it('does not probe kiro models when kiro is not installed', async () => {
    const capture = vi.fn(async () => ({ stdout: '' }));
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['claude'],
        captureChild: capture,
        env: { AWS_BEARER_TOKEN_BEDROCK: 't' },
      },
    );
    expect(capture).not.toHaveBeenCalled();
    // No lookup ran, so "no models" is an answer, not a failed lookup.
    expect(res.kiroModels).toEqual({ models: [], default: null, source: 'catalog' });
    const byCli = Object.fromEntries(res.clis.map((c) => [c.cli, c]));
    expect(byCli.claude).toMatchObject({ available: true });
    expect(byCli.kiro).toMatchObject({ installed: false, available: false });
  });

  it('does not start kiro-cli when Kiro has no credential for the invocation', async () => {
    const capture = vi.fn(async () => ({ stdout: KIRO_LIST_JSON }));
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['claude', 'kiro'],
        captureChild: capture,
        // The invocation leased a Bedrock credential only.
        authenticatedProviders: ['bedrock'],
        env: { AWS_BEARER_TOKEN_BEDROCK: 't' },
      },
    );
    // Without a credential the CLI only fails after trying to sign in.
    expect(capture).not.toHaveBeenCalled();
    // Nothing was looked up, so "no models" is an answer, not a failed lookup.
    expect(res.kiroModels).toEqual({ models: [], default: null, source: 'catalog' });
    const byCli = Object.fromEntries(res.clis.map((c) => [c.cli, c]));
    expect(byCli.kiro).toMatchObject({ installed: true, authed: false, available: false });
  });

  it('marks a CLI whose installed check failed, and gives no answer about its models', async () => {
    const capture = vi.fn(async () => ({ stdout: KIRO_LIST_JSON }));
    const probe = (authenticatedProviders) =>
      capabilities(
        {},
        {
          discoverInstalledClis: async () => ['claude'],
          // `kiro-cli --version` timed out; there is no codex binary.
          failedCliChecks: ['kiro'],
          captureChild: capture,
          authenticatedProviders,
          env: {},
        },
      );

    const res = await probe(['bedrock', 'kiro']);
    const byCli = Object.fromEntries(res.clis.map((c) => [c.cli, c]));
    expect(byCli.kiro).toEqual({
      cli: 'kiro',
      installed: false,
      authed: true,
      available: false,
      checkFailed: true,
    });
    // An absent binary is an answer about the image and carries no mark.
    expect(byCli.codex).toEqual({ cli: 'codex', installed: false, authed: true, available: false });
    expect(byCli.claude.checkFailed).toBeUndefined();
    // The CLI was not asked, and "no models" would be read as its answer.
    expect(capture).not.toHaveBeenCalled();
    expect(res.kiroModels).toEqual({ models: [], default: null, source: 'error' });

    // Without a Kiro credential there is nothing to list, whatever the check said.
    expect((await probe(['bedrock'])).kiroModels.source).toBe('catalog');
  });

  it("runs the Kiro listing and the providers' lookups together", async () => {
    // The Kiro listing only returns once the providers' lookup has started: a
    // probe that ran them one after the other would never finish.
    let contributionsStarted;
    const started = new Promise((resolve) => {
      contributionsStarted = resolve;
    });
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['kiro'],
        authenticatedProviders: ['kiro'],
        captureChild: async () => {
          await started;
          return { stdout: KIRO_LIST_JSON };
        },
        capabilityContributions: async () => {
          contributionsStarted();
          return { codexModels: { source: 'catalog', models: [] } };
        },
        env: { KIRO_API_KEY: 'k' },
      },
    );
    expect(res.kiroModels.source).toBe('catalog');
    expect(res.codexModels).toEqual({ source: 'catalog', models: [] });
  });

  it('degrades to no CLIs when discovery throws', async () => {
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => {
          throw new Error('probe failed');
        },
        env: {},
      },
    );
    expect(res.ok).toBe(true);
    expect(res.clis.every((c) => !c.installed && !c.available)).toBe(true);
  });
});

describe('capabilities authentication and advertisement', () => {
  const byCli = (res) => Object.fromEntries(res.clis.map((c) => [c.cli, c]));
  const ambient = {
    AWS_BEARER_TOKEN_BEDROCK: 'ambient',
    KIRO_API_KEY: 'ambient',
    BEDROCK_AUTH_MODE: 'iam',
  };

  it('authenticates CLIs from the invocation providers, not from env', async () => {
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['claude', 'kiro', 'opencode', 'codex'],
        captureChild: async () => ({ stdout: KIRO_LIST_JSON }),
        env: ambient,
        authenticatedProviders: ['kiro'],
      },
    );
    expect(byCli(res).kiro).toMatchObject({ authed: true, available: true });
    for (const cli of ['claude', 'opencode', 'codex'])
      expect(byCli(res)[cli]).toMatchObject({ installed: true, authed: false, available: false });
  });

  it('never falls back to env when the invocation resolved no provider', async () => {
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['claude', 'kiro'],
        captureChild: async () => ({ stdout: '' }),
        env: ambient,
        authenticatedProviders: [],
      },
    );
    expect(res.clis.every((c) => !c.authed && !c.available)).toBe(true);
  });

  it('preserves keys-only capabilities alongside sandbox support', async () => {
    const keysOnly = composeRuntimeAuthProviders([KEYS_RUNTIME_PROVIDER]);
    const res = await capabilities(
      {},
      {
        discoverInstalledClis: async () => ['claude', 'kiro'],
        captureChild: async () => ({ stdout: KIRO_LIST_JSON }),
        env: { AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key', KIRO_API_KEY: 'kiro-key' },
        authenticatedProviders: ['bedrock', 'kiro'],
        materialTypes: ['api-key'],
        agentAuthModes: keysOnly.modes,
        agentAuthVerification: keysOnly.verificationModes,
        capabilityContributions: keysOnly.capabilityContributions,
      },
    );
    expect(JSON.stringify(res)).toBe(
      JSON.stringify({
        ok: true,
        clis: [
          { cli: 'claude', installed: true, authed: true, available: true },
          { cli: 'kiro', installed: true, authed: true, available: true },
          { cli: 'opencode', installed: false, authed: true, available: false },
          { cli: 'codex', installed: false, authed: true, available: false },
        ],
        kiroModels: { ...parseKiroModels(KIRO_LIST_JSON), source: 'catalog' },
        agentAuthProtocol: 2,
        agentAuthModes: ['keys'],
        agentAuthVerification: [],
        invocationAccounting: true,
        sandboxEnforcement: true,
        packageRegistries: true,
        nativeWorkspace: false,
      }),
    );
  });

  it('reports the native workspace storage as the runtime finds it', async () => {
    const probe = (nativeWorkspaceAvailable) =>
      capabilities(
        {},
        { discoverInstalledClis: async () => [], env: {}, nativeWorkspaceAvailable },
      );
    expect((await probe(async () => true)).nativeWorkspace).toBe(true);
    expect((await probe(async () => false)).nativeWorkspace).toBe(false);
  });

  it('asks for the native workspace storage at every call, not once', async () => {
    // AgentCore attaches the mount with the invocation, so an answer from an
    // earlier call (or from boot) says nothing about this one.
    const answers = [false, true];
    const nativeWorkspaceAvailable = async () => answers.shift();
    const probe = () =>
      capabilities(
        {},
        { discoverInstalledClis: async () => [], env: {}, nativeWorkspaceAvailable },
      );
    expect((await probe()).nativeWorkspace).toBe(false);
    expect((await probe()).nativeWorkspace).toBe(true);
  });

  it('advertises the composed runtime modes, keys included', async () => {
    const res = await capabilities({}, { discoverInstalledClis: async () => [], env: {} });
    expect(res.agentAuthModes).toEqual([...RUNTIME_AGENT_AUTH_MODES]);
    expect(res.agentAuthModes).toContain('keys');
    expect(res.agentAuthVerification).toEqual([...RUNTIME_VERIFICATION_MODES]);
  });

  // The agents Lambda mints a verification grant only for a mode the runtime advertises, and
  // the broker redeems it only through a provider that declares verification.
  it('verifies a mode at the runtime exactly when its broker adapters declare verification (registration invariant)', () => {
    const registry = createBrokerProviderRegistry(AGENT_BROKER_PROVIDERS);
    const available = AGENT_AUTH_MODES_CATALOG.filter((mode) => mode.available);
    expect(available.length).toBeGreaterThan(0);
    for (const { id } of available) {
      const { backend, mechanisms } = authModeDescriptor(id);
      const runtimeVerifies = RUNTIME_VERIFICATION_MODES.includes(id);
      for (const mechanism of mechanisms)
        expect(
          registry.ownerOf({ version: 2, backend, mechanism })?.verification,
          `${id} ${mechanism}`,
        ).toBe(runtimeVerifies);
    }
  });

  it('advertises exactly the available shared modes (registration invariant)', () => {
    const available = AGENT_AUTH_MODES_CATALOG.filter((mode) => mode.available).map(({ id }) => id);
    expect(RUNTIME_AGENT_AUTH_MODES.filter((mode) => !available.includes(mode))).toEqual([]);
    expect(available.filter((mode) => !RUNTIME_AGENT_AUTH_MODES.includes(mode))).toEqual([]);
  });
});
