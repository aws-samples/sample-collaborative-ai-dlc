import { describe, it, expect } from 'vitest';
import {
  configuredModelAliases,
  resolveModelId,
  resolveStageModel,
  quorumCliModels,
  machineCliModels,
  CODEX_DEFAULT_MODEL,
} from '../model-resolver.js';
import { costForMetrics, makePriceResolver } from '../../shared/model-pricing.js';
import { getDriver } from '../cli/drivers.js';

describe('resolveModelId', () => {
  it('passes a full id through untouched', () => {
    expect(resolveModelId('us.anthropic.claude-sonnet-4-6')).toBe('us.anthropic.claude-sonnet-4-6');
    expect(resolveModelId('amazon-bedrock/eu.anthropic.claude-opus-4-6')).toBe(
      'amazon-bedrock/eu.anthropic.claude-opus-4-6',
    );
  });

  it('resolves bare tier aliases with the region geo prefix', () => {
    expect(resolveModelId('opus', { env: { AWS_REGION: 'us-east-1' } })).toBe(
      'us.anthropic.claude-opus-4-6-v1',
    );
    expect(resolveModelId('sonnet', { env: { AWS_REGION: 'eu-central-1' } })).toBe(
      'eu.anthropic.claude-sonnet-4-6',
    );
    expect(resolveModelId('haiku', { env: { AWS_REGION: 'ap-southeast-2' } })).toBe(
      'apac.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
  });

  it('resolves the haiku alias to the id form of the model card', () => {
    expect(resolveModelId('haiku', { env: { AWS_REGION: 'us-east-1' } })).toBe(
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
    expect(resolveModelId('HAIKU', { env: { AWS_REGION: 'eu-west-3' } })).toBe(
      'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
  });

  it('takes the geo prefix from BEDROCK_REGION over the deployment region', () => {
    const env = { AWS_REGION: 'eu-central-1', BEDROCK_REGION: 'us-east-1' };
    expect(resolveModelId('sonnet', { env })).toBe('us.anthropic.claude-sonnet-4-6');
  });

  it('defaults to the us geo when region is unknown/absent', () => {
    expect(resolveModelId('opus', { env: {} })).toBe('us.anthropic.claude-opus-4-6-v1');
  });

  it('takes the geo from the inference region the Bedrock CLIs are pointed at', () => {
    const env = { AWS_REGION: 'us-east-1', BEDROCK_REGION: 'eu-west-1' };
    expect(getDriver('claude').envForAuth(env).AWS_REGION).toBe('eu-west-1');
    expect(resolveModelId('sonnet', { env })).toBe('eu.anthropic.claude-sonnet-4-6');
    expect(resolveModelId('sonnet', { env: { ...env, BEDROCK_REGION: '' } })).toBe(
      'us.anthropic.claude-sonnet-4-6',
    );
  });

  it('passes an unknown bare token through (CLI decides)', () => {
    expect(resolveModelId('some-future-tier', { env: {} })).toBe('some-future-tier');
    // A name every object has is not an alias.
    expect(resolveModelId('constructor', { env: {} })).toBe('constructor');
    expect(resolveModelId('toString', { env: {} })).toBe('toString');
  });

  it.each([['not json'], ['[]'], ['"haiku"'], ['{"haiku":42}'], ['{"haiku":""}']])(
    'keeps the built-in target for the unusable override %s',
    (AIDLC_MODEL_ALIASES) => {
      const env = { AWS_REGION: 'us-east-1', AIDLC_MODEL_ALIASES };
      expect(resolveModelId('haiku', { env })).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
      expect(configuredModelAliases({ env })).toEqual({});
    },
  );

  it('honors an AIDLC_MODEL_ALIASES override', () => {
    const env = {
      AWS_REGION: 'us-east-1',
      AIDLC_MODEL_ALIASES: '{"opus":"anthropic.claude-opus-4-8"}',
    };
    expect(resolveModelId('opus', { env })).toBe('us.anthropic.claude-opus-4-8');
  });

  it('uses an alias target that already names where it runs as written', () => {
    const env = {
      BEDROCK_REGION: 'eu-central-1',
      AIDLC_MODEL_ALIASES: JSON.stringify({
        opus: 'global.anthropic.claude-opus-5-5',
        sonnet: 'jp.anthropic.claude-sonnet-5-5',
        haiku: 'eu.anthropic.claude-haiku-5-5',
      }),
    };
    expect(resolveModelId('opus', { env })).toBe('global.anthropic.claude-opus-5-5');
    expect(resolveModelId('sonnet', { env })).toBe('jp.anthropic.claude-sonnet-5-5');
    expect(resolveModelId('haiku', { env })).toBe('eu.anthropic.claude-haiku-5-5');
  });

  it('keeps the built-in target for an alias whose override is not a model id', () => {
    const env = { AWS_REGION: 'us-east-1', AIDLC_MODEL_ALIASES: '{"opus":7,"sonnet":""}' };
    expect(resolveModelId('opus', { env })).toBe('us.anthropic.claude-opus-4-6-v1');
    expect(resolveModelId('sonnet', { env })).toBe('us.anthropic.claude-sonnet-4-6');
  });

  it('returns undefined for empty input', () => {
    expect(resolveModelId('', { env: {} })).toBeUndefined();
    expect(resolveModelId(null, { env: {} })).toBeUndefined();
  });
});

describe('configuredModelAliases', () => {
  it('lists only the aliases the deployment configured, as full ids', () => {
    const env = {
      BEDROCK_REGION: 'eu-central-1',
      AIDLC_MODEL_ALIASES:
        '{"sonnet":"anthropic.claude-sonnet-5-5","opus":"eu.anthropic.claude-opus-5-5"}',
    };
    expect(configuredModelAliases({ env })).toEqual({
      sonnet: 'eu.anthropic.claude-sonnet-5-5',
      opus: 'eu.anthropic.claude-opus-5-5',
    });
  });

  it('is empty when nothing usable is configured, leaving the built-in table internal', () => {
    for (const AIDLC_MODEL_ALIASES of [undefined, '', '{', 'null', '[]', '{"opus":7}'])
      expect(configuredModelAliases({ env: { AIDLC_MODEL_ALIASES } })).toEqual({});
    // The built-in table still resolves for --model.
    expect(resolveModelId('opus', { env: { AWS_REGION: 'us-east-1' } })).toBe(
      'us.anthropic.claude-opus-4-6-v1',
    );
  });
});

describe('resolveStageModel — precedence (project cliModels wins)', () => {
  const agentBlock = { modelOverride: 'opus' };
  const env = { AWS_REGION: 'us-east-1', BEDROCK_MODEL: 'us.anthropic.claude-haiku-4-5-20251001' };

  it('project cliModels[cli] beats the agent override', () => {
    expect(
      resolveStageModel({
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        agentBlock,
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-sonnet-4-6');
  });

  it('agent override (alias-resolved) when no project model for the CLI', () => {
    expect(resolveStageModel({ cliModels: { kiro: 'x' }, agentBlock, cli: 'claude', env })).toBe(
      'us.anthropic.claude-opus-4-6-v1',
    );
  });

  it('env default when neither project nor agent set a model', () => {
    expect(resolveStageModel({ cliModels: {}, agentBlock: null, cli: 'claude', env })).toBe(
      'us.anthropic.claude-haiku-4-5-20251001',
    );
  });
});

describe('resolveStageModel — Kiro uses its OWN model namespace (not Bedrock)', () => {
  // BEDROCK_MODEL is a Bedrock inference profile the kiro CLI rejects; it must not
  // leak into a kiro run.
  const env = { AWS_REGION: 'us-east-1', BEDROCK_MODEL: 'us.anthropic.claude-sonnet-4-6' };

  it('passes a kiro-native model through verbatim (no alias/region resolution)', () => {
    expect(resolveStageModel({ cliModels: { kiro: 'claude-sonnet-4.6' }, cli: 'kiro', env })).toBe(
      'claude-sonnet-4.6',
    );
    expect(resolveStageModel({ cliModels: { kiro: 'auto' }, cli: 'kiro', env })).toBe('auto');
  });

  it('returns undefined when no kiro model is selected (driver omits --model → kiro default)', () => {
    // The Bedrock BEDROCK_MODEL env + a bare-alias agent override must NOT apply.
    expect(
      resolveStageModel({ cliModels: {}, agentBlock: { modelOverride: 'opus' }, cli: 'kiro', env }),
    ).toBeUndefined();
    expect(
      resolveStageModel({
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        cli: 'kiro',
        env,
      }),
    ).toBeUndefined();
  });

  it('applies an explicit configured kiro tier/fallback row (kiro-native values)', () => {
    const tierModels = {
      judgment: { kiro: 'claude-sonnet-4.5' },
      fallback: { kiro: 'auto' },
    };
    expect(
      resolveStageModel({ tierModels, agentBlock: { tier: 'judgment' }, cli: 'kiro', env }),
    ).toBe('claude-sonnet-4.5');
    expect(resolveStageModel({ tierModels, agentBlock: null, cli: 'kiro', env })).toBe('auto');
  });
});

describe('resolveStageModel — Codex uses its OWN model namespace (openai.*)', () => {
  // BEDROCK_MODEL is a Claude-shaped inference profile the Bedrock OpenAI
  // endpoint rejects; it must not leak into a codex run.
  const env = { AWS_REGION: 'eu-central-1', BEDROCK_MODEL: 'us.anthropic.claude-sonnet-4-6' };

  it('passes an openai.* id through verbatim (no alias/geo resolution)', () => {
    expect(resolveStageModel({ cliModels: { codex: 'openai.gpt-5.5' }, cli: 'codex', env })).toBe(
      'openai.gpt-5.5',
    );
  });

  it('resolves the pinned Codex default when no codex model is selected', () => {
    // The Claude-shaped agent override and BEDROCK_MODEL still must not apply.
    expect(
      resolveStageModel({
        cliModels: {},
        agentBlock: { modelOverride: 'opus' },
        cli: 'codex',
        env,
      }),
    ).toBe(CODEX_DEFAULT_MODEL);
    expect(
      resolveStageModel({
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        cli: 'codex',
        env,
      }),
    ).toBe('openai.gpt-6.1-sol');
  });

  it('records a model the price table can price when no Codex model is configured', () => {
    const model = resolveStageModel({ cliModels: {}, cli: 'codex', env });
    const priceFor = makePriceResolver({
      version: 2,
      region: 'us-east-1',
      prices: { 'openai.gpt-6.1-sol': { regional: { input: 2.2, output: 11 } } },
    });
    const cost = costForMetrics(
      { tokensInput: 1_000_000, tokensOutput: 1_000_000 },
      model,
      priceFor,
    );
    expect(cost.priced).toBe(true);
    expect(cost.totalCost).toBeCloseTo(2.2 + 11);
  });

  it('leaves an unset codex model to a non-Bedrock backend', () => {
    expect(
      resolveStageModel({ cliModels: {}, cli: 'codex', env, backend: { id: 'gateway' } }),
    ).toBeUndefined();
  });

  it('applies an explicit configured codex tier/fallback row', () => {
    const tierModels = {
      judgment: { codex: 'openai.gpt-5.6-sol' },
      fallback: { codex: 'openai.gpt-5.4' },
    };
    expect(
      resolveStageModel({ tierModels, agentBlock: { tier: 'judgment' }, cli: 'codex', env }),
    ).toBe('openai.gpt-5.6-sol');
    expect(resolveStageModel({ tierModels, agentBlock: null, cli: 'codex', env })).toBe(
      'openai.gpt-5.4',
    );
  });
});

describe('resolveStageModel — agent tiers', () => {
  const env = { AWS_REGION: 'us-east-1', BEDROCK_MODEL: 'us.anthropic.claude-haiku-4-5-20251001' };
  const tierModels = {
    judgment: { claude: 'us.anthropic.claude-opus-4-6' },
    balanced: { claude: 'us.anthropic.claude-sonnet-4-6' },
    fallback: { claude: 'us.anthropic.claude-haiku-4-5' },
  };

  it("resolves the agent's tier row when no flat selection exists", () => {
    expect(
      resolveStageModel({ tierModels, agentBlock: { tier: 'judgment' }, cli: 'claude', env }),
    ).toBe('us.anthropic.claude-opus-4-6');
    expect(
      resolveStageModel({ tierModels, agentBlock: { tier: 'balanced' }, cli: 'claude', env }),
    ).toBe('us.anthropic.claude-sonnet-4-6');
  });

  it('the tier row beats the flat default model (specific beats general)', () => {
    expect(
      resolveStageModel({
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6-flat' },
        tierModels,
        agentBlock: { tier: 'judgment' },
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-opus-4-6');
  });

  it('the flat default covers a tier the config has no row for', () => {
    expect(
      resolveStageModel({
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6-flat' },
        tierModels: { judgment: { claude: 'us.anthropic.claude-opus-4-6' } },
        agentBlock: { tier: 'templated' }, // no templated row configured
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-sonnet-4-6-flat');
  });

  it('the tier row beats a legacy raw agent pin', () => {
    expect(
      resolveStageModel({
        tierModels,
        agentBlock: { tier: 'judgment', modelOverride: 'sonnet' },
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-opus-4-6');
  });

  it('a tier-less agent falls to its legacy pin, then the fallback row, then env', () => {
    expect(
      resolveStageModel({
        tierModels,
        agentBlock: { modelOverride: 'opus' },
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-opus-4-6-v1'); // alias-resolved legacy pin
    expect(resolveStageModel({ tierModels, agentBlock: null, cli: 'claude', env })).toBe(
      'us.anthropic.claude-haiku-4-5',
    ); // fallback row
    expect(resolveStageModel({ tierModels: {}, agentBlock: null, cli: 'claude', env })).toBe(
      'us.anthropic.claude-haiku-4-5-20251001',
    ); // env default
  });

  it('an unknown/missing tier never resolves a row (falls through the chain)', () => {
    expect(
      resolveStageModel({
        tierModels,
        agentBlock: { tier: 'super-genius' },
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-haiku-4-5'); // fallback row, not a crash
  });

  it('a deployment with only the flat config behaves exactly as before', () => {
    expect(
      resolveStageModel({
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        tierModels: null,
        agentBlock: { modelOverride: 'opus' },
        cli: 'claude',
        env,
      }),
    ).toBe('us.anthropic.claude-sonnet-4-6');
  });
});

describe('quorumCliModels / machineCliModels — one-shot surface maps', () => {
  const tierModels = {
    quorum: { claude: 'us.anthropic.claude-sonnet-4-6-q' },
    fallback: { claude: 'us.anthropic.claude-haiku-4-5', kiro: 'auto' },
  };

  it('quorum row wins over the flat selection, which wins over the fallback row', () => {
    expect(quorumCliModels({ cliModels: { claude: 'flat', kiro: 'k-flat' }, tierModels })).toEqual({
      claude: 'us.anthropic.claude-sonnet-4-6-q',
      kiro: 'k-flat',
    });
  });

  it('machine one-shots use flat over fallback (never the quorum row)', () => {
    expect(machineCliModels({ cliModels: { claude: 'flat' }, tierModels })).toEqual({
      claude: 'flat',
      kiro: 'auto',
    });
  });

  it('returns null when nothing is configured (callers keep their defaults)', () => {
    expect(quorumCliModels({ cliModels: null, tierModels: null })).toBeNull();
    expect(machineCliModels({})).toBeNull();
  });
});
