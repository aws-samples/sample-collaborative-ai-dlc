// The Bedrock model ids of the deployment: which Claude inference profiles it
// can invoke (model discovery, for the project-settings model picker), and
// which model id a tier alias ('opus', 'sonnet', 'haiku') stands for.
//
// A bare Anthropic id is region-prefixed from the deployment geo (us./eu./apac.);
// a profile from the WRONG geo 400s at invoke time (exactly the eu-in-us-east-1
// bug). So the picker must only offer profiles whose geo matches the deployment —
// discovery filters ListInferenceProfiles to that set, and alias resolution adds
// the same prefix.
//
// Pure of the AWS SDK and of imports: the caller injects a `listInferenceProfiles`
// fn (returns the raw summaries array) so this is unit-tested without Bedrock,
// and a Lambda, the agent runtime and a plan-time program can all import it.

// Region → cross-region inference-profile geo prefix.
const regionPrefix = (region = '') => {
  if (region.startsWith('eu-')) return 'eu';
  if (region.startsWith('ap-')) return 'apac';
  return 'us';
};

// ── Model aliases ────────────────────────────────────────────────────────────
// The built-in targets, in the id form of the AWS model cards. The only copy:
// the agent runtime (agentcore/model-resolver.js), the branch type classifier
// and the deploy (scripts/branch-type-grant.mjs) all resolve through it.
const MODEL_ALIASES = Object.freeze({
  opus: 'anthropic.claude-opus-4-6-v1',
  sonnet: 'anthropic.claude-sonnet-4-6',
  haiku: 'anthropic.claude-haiku-4-5-20251001-v1:0',
});

const aliasTargets = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(([, target]) => typeof target === 'string' && target),
      )
    : {};

// The alias overrides of the deployment (Terraform bedrock_model_aliases, which
// reaches a process as the JSON text of AIDLC_MODEL_ALIASES), or {} when unset
// or unparseable. A target that is not a model id is dropped, so its alias
// keeps the built-in.
const modelAliasOverrides = (json) => {
  if (!json) return {};
  try {
    return aliasTargets(JSON.parse(json));
  } catch {
    return {};
  }
};

// The model id an alias stands for, or null for a name that is no alias. A
// bare Anthropic target gets the geo of the inference region, which makes it
// the id of a cross-region inference profile. Any other target already names
// where it runs (eu., global., jp., an inference profile ARN) and is used as
// written.
const resolveModelAlias = (alias, { region = '', overrides = {} } = {}) => {
  const name = String(alias ?? '')
    .trim()
    .toLowerCase();
  const table = { ...MODEL_ALIASES, ...aliasTargets(overrides) };
  const target = Object.hasOwn(table, name) ? table[name] : null;
  if (!target) return null;
  return target.startsWith('anthropic.') ? `${regionPrefix(region ?? '')}.${target}` : target;
};

// A geo prefix, a dot, and an Anthropic model id. The characters are those of
// a model id, so the two parts can be written into a permission as they are.
const GRANTABLE_PROFILE = /^[a-z]+(?:-[a-z]+)*\.(anthropic\.[A-Za-z0-9][A-Za-z0-9.:-]*)$/;

// What a role must be allowed to call to use an alias: the inference profile
// the alias resolves to, and the model behind it. Null when the resolved
// target has another form (an inference profile ARN, a provider slash form, a
// model that is not Anthropic's): the model behind it cannot be derived.
const modelGrantFor = (alias, options) => {
  const profileId = resolveModelAlias(alias, options);
  const match = profileId ? GRANTABLE_PROFILE.exec(profileId) : null;
  return match ? { profileId, modelId: match[1] } : null;
};

// Turn a raw ListInferenceProfiles summary into the compact shape the UI needs.
const toModel = (p) => ({
  id: p.inferenceProfileId,
  name: p.inferenceProfileName ?? p.inferenceProfileId,
  description: p.description ?? null,
});

// Which profiles are usable for a Claude/OpenCode run in THIS region:
//   - Anthropic Claude models only (the CLIs we drive are Claude-family),
//   - ACTIVE status,
//   - a geo the deployment can invoke: the region's own geo (us./eu./apac.) OR
//     `global.` (global profiles route from any region).
const isUsable = (p, geo) => {
  const id = p.inferenceProfileId ?? '';
  if (!/anthropic\.claude/.test(id)) return false;
  if (p.status && p.status !== 'ACTIVE') return false;
  return id.startsWith(`${geo}.`) || id.startsWith('global.');
};

// Resolve the usable Claude models for the inference region (BEDROCK_REGION when
// inference runs outside the deployment region). `listInferenceProfiles`
// returns the raw `inferenceProfileSummaries` array (all pages). Returns a compact,
// de-duplicated, sorted list; never throws (a failed lookup yields []).
const listClaudeModels = async ({
  listInferenceProfiles,
  region = process.env.BEDROCK_REGION || process.env.AWS_REGION,
}) => {
  const geo = regionPrefix(region);
  let summaries;
  try {
    summaries = await listInferenceProfiles();
  } catch {
    return [];
  }
  const seen = new Set();
  const models = [];
  for (const p of summaries ?? []) {
    if (!isUsable(p, geo)) continue;
    if (seen.has(p.inferenceProfileId)) continue;
    seen.add(p.inferenceProfileId);
    models.push(toModel(p));
  }
  // Region-own geo first (the default choice), then global; alpha within each.
  models.sort((a, b) => {
    const ag = a.id.startsWith('global.') ? 1 : 0;
    const bg = b.id.startsWith('global.') ? 1 : 0;
    return ag - bg || a.id.localeCompare(b.id);
  });
  return models;
};

// Codex drives the OpenAI models that bedrock-mantle serves through its
// OpenAI-compatible API, so the catalogue has to come from that endpoint: the
// IDs are not inference profiles (ListInferenceProfiles never lists them) and
// availability differs per inference region (#674). There is no built-in list:
// a lookup that fails reports `source: 'error'` and the caller says so.
const CODEX_ID = /^openai\./;
// GPT-OSS entries are listed by Mantle but their Responses-API compatibility is
// untested (see #674), so the picker does not offer them yet.
const CODEX_EXCLUDED_ID = /^openai\.gpt-oss-/;

const toCodexModel = (entry) => {
  const id = typeof entry === 'string' ? entry : entry?.id;
  if (typeof id !== 'string' || !id) return null;
  if (!CODEX_ID.test(id) || CODEX_EXCLUDED_ID.test(id)) return null;
  const name = (typeof entry === 'object' && typeof entry?.name === 'string' && entry.name) || id;
  return { id, name, description: null };
};

// Resolve the Codex models the configured inference region serves.
//   listModels(region) -> the raw `/v1/models` payload ({ data: [{ id }] }) or throws.
// A saved id the region no longer lists stays selectable, because a saved
// selection is configuration the user owns; a failed lookup reports
// `source: 'error'` so the caller can tell it from a region that lists nothing.
const listCodexModels = async ({ listModels, region, savedIds = [] }) => {
  const saved = [...new Set(savedIds.filter((id) => typeof id === 'string' && id))];
  const withSaved = (models) => {
    const seen = new Set(models.map((m) => m.id));
    return [
      ...saved.filter((id) => !seen.has(id)).map((id) => ({ id, name: id, description: null })),
      ...models,
    ];
  };
  let payload;
  try {
    payload = await listModels(region);
  } catch {
    return { models: withSaved([]), source: 'error' };
  }
  const seen = new Set();
  const models = [];
  for (const entry of payload?.data ?? []) {
    const model = toCodexModel(entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return { models: withSaved(models), source: 'catalog' };
};

const __test = { isUsable, toModel, toCodexModel };
export {
  listClaudeModels,
  listCodexModels,
  regionPrefix,
  MODEL_ALIASES,
  modelAliasOverrides,
  resolveModelAlias,
  modelGrantFor,
  __test,
};
export default {
  listClaudeModels,
  listCodexModels,
  regionPrefix,
  MODEL_ALIASES,
  modelAliasOverrides,
  resolveModelAlias,
  modelGrantFor,
  __test,
};
