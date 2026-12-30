import { describe, it, expect, vi } from 'vitest';
import bedrockModels from '../bedrock-models.js';

const {
  listClaudeModels,
  listCodexModels,
  regionPrefix,
  MODEL_ALIASES,
  modelAliasOverrides,
  resolveModelAlias,
  modelGrantFor,
} = bedrockModels;

const P = (id, extra = {}) => ({
  inferenceProfileId: id,
  inferenceProfileName: id,
  status: 'ACTIVE',
  ...extra,
});

// A trimmed real ListInferenceProfiles payload (mixed geos + a non-Claude + an
// inactive profile) to prove the filtering.
const SUMMARIES = [
  P('us.anthropic.claude-sonnet-4-6'),
  P('us.anthropic.claude-opus-4-8'),
  P('eu.anthropic.claude-sonnet-4-6'),
  P('apac.anthropic.claude-sonnet-4-6'),
  P('global.anthropic.claude-opus-4-6-v1'),
  P('us.anthropic.claude-3-sonnet-20240229-v1:0', { status: 'LEGACY' }),
  P('us.amazon.nova-pro-v1:0'), // non-Claude
];

describe('regionPrefix', () => {
  it('maps region to geo prefix', () => {
    expect(regionPrefix('us-east-1')).toBe('us');
    expect(regionPrefix('eu-west-1')).toBe('eu');
    expect(regionPrefix('ap-southeast-2')).toBe('apac');
    expect(regionPrefix('')).toBe('us');
  });
});

describe('model aliases', () => {
  const HAIKU = 'anthropic.claude-haiku-4-5-20251001-v1:0';

  it('holds the built-in targets, haiku in the id form of the model card', () => {
    expect(MODEL_ALIASES).toEqual({
      opus: 'anthropic.claude-opus-4-6-v1',
      sonnet: 'anthropic.claude-sonnet-4-6',
      haiku: HAIKU,
    });
    expect(Object.isFrozen(MODEL_ALIASES)).toBe(true);
  });

  it.each([
    ['us-east-1', 'us'],
    ['us-west-2', 'us'],
    ['ca-central-1', 'us'],
    ['eu-west-3', 'eu'],
    ['eu-central-1', 'eu'],
    ['ap-southeast-2', 'apac'],
    ['', 'us'],
    [undefined, 'us'],
    [null, 'us'],
  ])('gives the built-in haiku target the geo of the region %j', (region, geo) => {
    expect(resolveModelAlias('haiku', { region })).toBe(`${geo}.${HAIKU}`);
    expect(modelGrantFor('haiku', { region })).toEqual({
      profileId: `${geo}.${HAIKU}`,
      modelId: HAIKU,
    });
  });

  it('resolves without options, and whatever the case of the alias', () => {
    expect(resolveModelAlias('haiku')).toBe(`us.${HAIKU}`);
    expect(resolveModelAlias(' Haiku ', { region: 'eu-west-1' })).toBe(`eu.${HAIKU}`);
    expect(resolveModelAlias('opus', { region: 'eu-west-1' })).toBe(
      'eu.anthropic.claude-opus-4-6-v1',
    );
  });

  it.each([['fast'], [''], [null], [undefined], ['constructor'], ['__proto__'], ['toString']])(
    'knows no alias %j',
    (alias) => {
      expect(resolveModelAlias(alias, { region: 'us-east-1' })).toBeNull();
      expect(modelGrantFor(alias, { region: 'us-east-1' })).toBeNull();
    },
  );

  // One row per form an operator can write into bedrock_model_aliases.
  it.each([
    [
      'a bare Anthropic id: the geo of the region is added',
      'anthropic.claude-haiku-5-v1:0',
      'eu.anthropic.claude-haiku-5-v1:0',
      { profileId: 'eu.anthropic.claude-haiku-5-v1:0', modelId: 'anthropic.claude-haiku-5-v1:0' },
    ],
    [
      'a prefixed profile id: used as written',
      `us.${HAIKU}`,
      `us.${HAIKU}`,
      { profileId: `us.${HAIKU}`, modelId: HAIKU },
    ],
    [
      'a global profile id',
      `global.${HAIKU}`,
      `global.${HAIKU}`,
      { profileId: `global.${HAIKU}`, modelId: HAIKU },
    ],
    [
      'a profile id of one country',
      `jp.${HAIKU}`,
      `jp.${HAIKU}`,
      { profileId: `jp.${HAIKU}`, modelId: HAIKU },
    ],
    [
      'a profile id with a two-part prefix',
      `us-gov.${HAIKU}`,
      `us-gov.${HAIKU}`,
      { profileId: `us-gov.${HAIKU}`, modelId: HAIKU },
    ],
    [
      'an inference profile ARN: nothing can be derived',
      `arn:aws:bedrock:eu-west-3:123456789012:inference-profile/eu.${HAIKU}`,
      `arn:aws:bedrock:eu-west-3:123456789012:inference-profile/eu.${HAIKU}`,
      null,
    ],
    [
      'an application inference profile ARN',
      'arn:aws:bedrock:eu-west-3:123456789012:application-inference-profile/abc123',
      'arn:aws:bedrock:eu-west-3:123456789012:application-inference-profile/abc123',
      null,
    ],
    ['a provider slash form', `amazon-bedrock/eu.${HAIKU}`, `amazon-bedrock/eu.${HAIKU}`, null],
    ['a model that is not Anthropic', 'eu.amazon.nova-lite-v1:0', 'eu.amazon.nova-lite-v1:0', null],
    ['a bare name', 'claude-haiku', 'claude-haiku', null],
    [
      'an id with a wildcard: never written into a permission',
      'eu.anthropic.*',
      'eu.anthropic.*',
      null,
    ],
    ['an id with a path', 'eu.anthropic.claude/../x', 'eu.anthropic.claude/../x', null],
    ['an id with a space', 'eu.anthropic.claude haiku', 'eu.anthropic.claude haiku', null],
    ['a prefix in capitals', `EU.${HAIKU}`, `EU.${HAIKU}`, null],
  ])('override with %s', (_form, target, resolved, grant) => {
    const options = { region: 'eu-west-3', overrides: { haiku: target } };
    expect(resolveModelAlias('haiku', options)).toBe(resolved);
    expect(modelGrantFor('haiku', options)).toEqual(grant);
  });

  it('leaves the other aliases on their built-in target', () => {
    const options = { region: 'us-east-1', overrides: { haiku: 'global.anthropic.claude-x' } };
    expect(resolveModelAlias('sonnet', options)).toBe('us.anthropic.claude-sonnet-4-6');
  });

  it.each([[null], [undefined], ['haiku'], [[['haiku', 'x']]], [{ haiku: 42 }], [{ haiku: '' }]])(
    'ignores the unusable overrides %j',
    (overrides) => {
      expect(resolveModelAlias('haiku', { region: 'us-east-1', overrides })).toBe(`us.${HAIKU}`);
    },
  );

  it('reads the overrides from the JSON text of the setting', () => {
    expect(
      modelAliasOverrides('{"haiku":"global.anthropic.claude-x","fast":"us.anthropic.y"}'),
    ).toEqual({
      haiku: 'global.anthropic.claude-x',
      fast: 'us.anthropic.y',
    });
    expect(modelAliasOverrides('{"haiku":42,"opus":"","sonnet":null,"fast":"a.b"}')).toEqual({
      fast: 'a.b',
    });
  });

  it.each([[undefined], [null], [''], ['not json'], ['[]'], ['"text"'], ['42'], ['null']])(
    'reads no overrides from %j',
    (json) => {
      expect(modelAliasOverrides(json)).toEqual({});
    },
  );
});

describe('listClaudeModels', () => {
  it('returns only region-geo + global ACTIVE Claude profiles (us-east-1)', async () => {
    const models = await listClaudeModels({
      listInferenceProfiles: async () => SUMMARIES,
      region: 'us-east-1',
    });
    const ids = models.map((m) => m.id);
    expect(ids).toContain('us.anthropic.claude-sonnet-4-6');
    expect(ids).toContain('us.anthropic.claude-opus-4-8');
    expect(ids).toContain('global.anthropic.claude-opus-4-6-v1');
    // Wrong geo, non-Claude, and inactive are all excluded.
    expect(ids).not.toContain('eu.anthropic.claude-sonnet-4-6');
    expect(ids).not.toContain('apac.anthropic.claude-sonnet-4-6');
    expect(ids).not.toContain('us.amazon.nova-pro-v1:0');
    expect(ids).not.toContain('us.anthropic.claude-3-sonnet-20240229-v1:0');
  });

  it('picks the eu geo in an eu region', async () => {
    const models = await listClaudeModels({
      listInferenceProfiles: async () => SUMMARIES,
      region: 'eu-west-1',
    });
    const ids = models.map((m) => m.id);
    expect(ids).toContain('eu.anthropic.claude-sonnet-4-6');
    expect(ids).toContain('global.anthropic.claude-opus-4-6-v1');
    expect(ids).not.toContain('us.anthropic.claude-sonnet-4-6');
  });

  it('defaults to BEDROCK_REGION over the deployment region', async () => {
    vi.stubEnv('AWS_REGION', 'eu-central-1');
    vi.stubEnv('BEDROCK_REGION', 'us-east-1');
    try {
      const models = await listClaudeModels({ listInferenceProfiles: async () => SUMMARIES });
      const ids = models.map((m) => m.id);
      expect(ids).toContain('us.anthropic.claude-sonnet-4-6');
      expect(ids).not.toContain('eu.anthropic.claude-sonnet-4-6');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('sorts region-own geo before global', async () => {
    const models = await listClaudeModels({
      listInferenceProfiles: async () => SUMMARIES,
      region: 'us-east-1',
    });
    const lastOwn = models.findLastIndex((m) => !m.id.startsWith('global.'));
    const firstGlobal = models.findIndex((m) => m.id.startsWith('global.'));
    expect(lastOwn).toBeLessThan(firstGlobal);
  });

  it('returns [] when the lookup throws (never crashes the endpoint)', async () => {
    const models = await listClaudeModels({
      listInferenceProfiles: async () => {
        throw new Error('AccessDenied');
      },
      region: 'us-east-1',
    });
    expect(models).toEqual([]);
  });
});

describe('listCodexModels (Mantle catalogue for the inference region)', () => {
  const catalog = (...ids) => ({
    object: 'list',
    data: ids.map((id) => ({ id, object: 'model' })),
  });

  // Trimmed 2026-11-03 responses from the issue: us-east-1 serves GPT-6/5,
  // eu-central-1 serves only the GPT-OSS entries.
  const US_EAST = catalog(
    'openai.gpt-6.1-sol',
    'openai.gpt-6-sol',
    'openai.gpt-oss-120b-1:0',
    'anthropic.claude-sonnet-4-6',
    'google.gemma-3-27b-it',
  );
  const EU_CENTRAL = catalog('openai.gpt-oss-120b-1:0', 'anthropic.claude-sonnet-4-6');

  it('keeps only the openai namespace and leaves GPT-OSS out', async () => {
    const { models } = await listCodexModels({
      region: 'us-east-1',
      listModels: async () => US_EAST,
    });
    expect(models.map((m) => m.id)).toEqual(['openai.gpt-6-sol', 'openai.gpt-6.1-sol']);
  });

  it('reports a different catalogue for a region that serves different models', async () => {
    const byRegion = { 'us-east-1': US_EAST, 'eu-central-1': EU_CENTRAL };
    const listModels = async (region) => byRegion[region];
    const us = await listCodexModels({ region: 'us-east-1', listModels });
    const eu = await listCodexModels({ region: 'eu-central-1', listModels });
    expect(us.models.map((m) => m.id)).toContain('openai.gpt-6.1-sol');
    expect(eu.models).toEqual([]);
  });

  it('asks the loader for the region it was given', async () => {
    const seen = [];
    await listCodexModels({
      region: 'eu-central-1',
      listModels: async (region) => {
        seen.push(region);
        return EU_CENTRAL;
      },
    });
    expect(seen).toEqual(['eu-central-1']);
  });

  it('keeps a saved id the region no longer lists, ahead of the catalogue', async () => {
    const { models, source } = await listCodexModels({
      region: 'eu-central-1',
      listModels: async () => catalog('openai.gpt-6-sol'),
      savedIds: ['openai.gpt-7-preview'],
    });
    expect(source).toBe('catalog');
    expect(models.map((m) => m.id)).toEqual(['openai.gpt-7-preview', 'openai.gpt-6-sol']);
  });

  it('reports a failed lookup instead of an empty catalogue', async () => {
    const { models, source } = await listCodexModels({
      region: 'us-east-1',
      listModels: async () => {
        throw new Error('403');
      },
      savedIds: ['openai.gpt-5.5'],
    });
    expect(source).toBe('error');
    expect(models.map((m) => m.id)).toEqual(['openai.gpt-5.5']);
  });
});
