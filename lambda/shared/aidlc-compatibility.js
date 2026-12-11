import { createHash } from 'node:crypto';
import {
  AIDLC_CAPABILITIES,
  FIELD_FIDELITY,
  FRONTMATTER_ENUMS,
  FRONTMATTER_ENUM_TYPES,
  resolveCapabilities,
} from './aidlc-capabilities.js';
import {
  AIDLC_COMPATIBILITY_PROFILES,
  CUSTOM_BASE_PROFILE_IDS,
  OFFICIAL_AIDLC_REPOSITORY,
  customProfile,
  isCustomProfile,
  profileFor,
} from './aidlc-compatibility-profiles.js';
import { buildFromFiles } from './block-mappers.js';
import { parseFrontmatterStrict, splitFrontmatter } from './frontmatter.js';
import { dependencyClosure } from './script-closure.js';
import { buildExecutionPlan } from './v2-execution-plan.js';
import { canonicalJson } from './workflow-checkpoint.js';

const COMPATIBILITY_REPORT_SCHEMA_VERSION = 1;
const COMPATIBILITY_FIXTURE_SCHEMA_VERSION = 1;
const MAX_COMPATIBILITY_FILES = 5_000;
const MAX_COMPATIBILITY_FILE_BYTES = 5 * 1024 * 1024;
const MAX_COMPATIBILITY_TOTAL_BYTES = 50 * 1024 * 1024;

const FRONTMATTER_PATHS = Object.freeze([
  ['STAGE', 'core/aidlc-common/stages/', (path) => path.endsWith('.md')],
  ['AGENT', 'core/agents/', (path) => path.endsWith('.md')],
  ['SCOPE', 'core/scopes/', (path) => path.endsWith('.md')],
  ['SENSOR', 'core/sensors/', (path) => path.endsWith('.md')],
  ['SKILL', 'core/skills/', (path) => path.endsWith('/SKILL.md')],
  ['TEMPLATE', 'core/templates/', (path) => path.endsWith('.md')],
]);

// Fields the current mapper consumes. Everything else is evidence requiring an
// explicit adapter decision; this analyzer never silently calls it compatible.
const MAPPED_FRONTMATTER_FIELDS = Object.freeze({
  STAGE: Object.freeze([
    'slug',
    'name',
    'phase',
    'condition',
    'lead_agent',
    'support_agents',
    'mode',
    'execution',
    'for_each',
    'produces',
    'optional_produces',
    'produces_kinds',
    'consumes',
    'requires_stage',
    'blocks_on',
    'inputs',
    'outputs',
    'sensors',
    'reviewer',
    'reviewer_max_iterations',
    'review_class',
    'review_artifact',
    'summary_confirmation',
    'number',
    'bundle',
    'when',
    'required_sections',
    'scopes',
  ]),
  AGENT: Object.freeze([
    'name',
    'display_name',
    'description',
    'tier',
    'modelOverride',
    'model',
    'disallowedTools',
    'examples',
    'maxTurns',
    'tools',
  ]),
  SCOPE: Object.freeze([
    'name',
    'depth',
    'testStrategy',
    'keywords',
    'description',
    'sensors',
    'review_cap',
    'summary_confirmation',
    'change_control',
    'guard_policy',
    'plan_approval',
    'collaborators',
    'existing_code',
    'learnings',
    'skeleton',
    'runner',
  ]),
  SENSOR: Object.freeze([
    'id',
    'kind',
    'command',
    'default_severity',
    'description',
    'category',
    'matches',
    'timeout_seconds',
    'fire_on',
    'input_schema',
    'output_schema',
  ]),
  SKILL: Object.freeze([
    'name',
    'description',
    'argument-hint',
    'user-invocable',
    'classification',
  ]),
  TEMPLATE: Object.freeze(['description']),
});

const REQUIRED_FRONTMATTER_FIELDS = Object.freeze({
  STAGE: Object.freeze(['slug', 'phase', 'execution']),
  AGENT: Object.freeze(['name']),
  SCOPE: Object.freeze(['name']),
  SENSOR: Object.freeze(['id', 'kind', 'command']),
  SKILL: Object.freeze(['name']),
  TEMPLATE: Object.freeze([]),
});

// Unmapped frontmatter keys default to EXECUTION-RELEVANT: an unrecognized key
// in a methodology catalog is evidence of a semantic this platform does not
// reproduce, and defaulting it to "harmless" is how a release gets certified
// while quietly dropping behaviour. Only keys on this explicit allowlist are
// treated as informational, each with the reason it is safe to ignore.
//
// `workspace_requires` (present since 2.3.3 on `code-generation`) asserts that
// the stage needs the code workspace. This runtime materializes and self-heals
// the repo checkout before EVERY stage (`run-stage.js` ensureWorkspaceSource), so
// the precondition is satisfied architecturally rather than by a per-field
// adapter — see the `STAGE:workspace_requires` fidelity entry for the residual.
const INFORMATIONAL_UNMAPPED_FIELDS = new Map([
  ['workspace_requires', 'satisfied architecturally: every stage runs on a restored checkout'],
]);

// The adapter vocabulary (FRONTMATTER_ENUMS) and the per-value fidelity
// classification (FIELD_FIDELITY) both come from the capability registry in
// `aidlc-capabilities.js`, which is also what `v2-execution-plan.js` derives its
// policy vocabulary from — one table, so the analyzer and the plan resolver can
// never disagree about which values exist or how faithfully each is honoured.

// `{{INVOKE}} engine <family>` command families, classified by what this runtime
// can actually do with them. Unsupported families have no platform equivalent;
// for the `annexed` ones the annex (agentcore/prompts/invoke-dialect-annex.md)
// still tells the agent what to do instead (for a state-mutating command, record
// a recommendation for the human), which is a different outcome from upstream,
// not a reproduction of it. Approximated families have a platform equivalent the
// annex names; the per-sensor commands are native (our own sensor runner).
//
// Each pattern matches exactly the subcommands the annex answers by name. The
// engine CLI has others (`state approve`, `worktree remove`, `graph compile`,
// `gen runners`, …); each of those stays its own unsupported family, so the
// promotion guard keeps refusing a release that invokes one.
// `annexed` marks the entries the annex answers by name; only a gap carrying it
// can be honoured, so a command no pattern matches can never pass under the name
// it happens to share. It is also what makes the answer's REACH checkable: an
// approximated family has a platform equivalent, but the agent only learns it
// from the annex ("skip, the data is already in the prompt", "the platform owns
// the worktree, read the branch from git"), so a prompt carrying one of these
// commands without the annex is a session holding an authored step and no
// substitute. Membership in this table is therefore never evidence on its own —
// `fidelityReport` raises an approximated family whose reach failed exactly like
// a refused command that went unanswered.
const INVOKE_FAMILY_FIDELITY = Object.freeze([
  Object.freeze({ pattern: /^sensor-[a-z0-9-]+$/, family: 'sensor-<id>', handling: 'native' }),
  Object.freeze({
    pattern: /^gen (?:scope-table|stage-table)$/,
    family: 'gen',
    handling: 'approximated',
    annexed: true,
    note: 'Read-only reporting; the scope, stage list, inputs and outputs are already in the prompt.',
  }),
  Object.freeze({
    pattern: /^workspace (?:detect|codekb|codekb-scope-diff)$/,
    family: 'workspace',
    handling: 'approximated',
    annexed: true,
    note: 'Read-only reporting; the compose prompt carries the workspace signals the platform detected, and code knowledge reaches a stage through the compiled context and the checked-out working tree. No scope-diff identifier is minted.',
  }),
  Object.freeze({
    pattern: /^worktree(?: (?:create|merge|info))?$/,
    family: 'worktree',
    handling: 'approximated',
    annexed: true,
    note: 'The platform performs the worktree lifecycle itself. A per-unit lane runs on a unit branch the platform creates from the intent branch and checks out before the stage starts (agentcore/commands/lane.js init-lane); any other stage runs on the intent branch. The platform merges each unit branch back into the intent branch with a --no-ff merge after the unit (merge-lane), and the intent branch reaches main through its pull request; that stands in for upstream merging the Bolt branch into main. The agent never creates, merges or inspects a worktree.',
  }),
  Object.freeze({
    pattern: /^graph validate-grid$/,
    family: 'graph validate-grid',
    handling: 'approximated',
    annexed: true,
    note: 'The platform validates every compose proposal with its plan resolver (strict for an in-flight proposal) before anything is applied, and rejects an invalid grid. Not reproduced: the validator summary the agent would copy, the nearest_stock ranking, and the keyword collision check.',
  }),
  Object.freeze({
    pattern: /^graph ars$/,
    family: 'graph ars',
    handling: 'unsupported',
    annexed: true,
    note: "Upstream's Autonomy Risk Score is an advisory composite of five component scores shown to the human at the compose gate. The platform computes no composite and shows none; the annex tells the agent to justify each EXECUTE/SKIP with evidence in the proposal rationale and never to present a composite score or band. Nothing routes on the score upstream either.",
  }),
  Object.freeze({
    pattern: /^orchestrate report$/,
    family: 'orchestrate',
    handling: 'unsupported',
    annexed: true,
  }),
  Object.freeze({
    pattern: /^recompose --add$/,
    family: 'recompose',
    handling: 'unsupported',
    annexed: true,
  }),
  Object.freeze({
    pattern: /^state (?:set-construction-iteration|practices-event|practices-promote)$/,
    family: 'state',
    handling: 'unsupported',
    annexed: true,
  }),
  // ── AI-DLC 2.11 ───────────────────────────────────────────────────────────
  //
  // Each new family below is its OWN entry, never folded into an existing one
  // that happens to share a first word: `orchestrate next` performs upstream's
  // project-type transition and `orchestrate report` does not, and the four
  // parked-attempt `worktree` verbs are nothing like `worktree create`. Sharing
  // a prefix would silently inherit the sibling's `annexed`, which is how a
  // command would stop blocking promotion without ever being answered.
  //
  // THREE are approximated — the platform has a real seam for them, named in
  // the annex, so they are not gaps for a release whose annex REACHES every
  // prompt that invokes them. `annexed` is what makes that reach checkable: the
  // seam is the annex's own answer rather than an always-available engine, so a
  // prompt carrying one of these commands without the annex is a session with no
  // answer, and the fidelity report raises it as a gap exactly like a refused
  // command that went unanswered.
  Object.freeze({
    pattern: /^audit append-raw$/,
    family: 'audit append-raw',
    handling: 'approximated',
    annexed: true,
    note: "Upstream appends a free-form Error / Recovery / Change Request note to its own audit shard with an engine-owned timestamp. The platform binds the note to `emit_stage_note`, which reaches the intent timeline with the platform's own stamp. Not reproduced: the upstream audit shard, its taxonomy events and their authority — the annex forbids claiming either was written.",
  }),
  Object.freeze({
    pattern: /^config get$/,
    family: 'config get',
    handling: 'approximated',
    annexed: true,
    note: "The effective per-intent settings and the source of each reach the agent IN the prompt (the compose grounding renders them), so the read is answered without any file access. Not reproduced: upstream's kill-switch provenance chain. The annex forbids opening a settings, environment or shell startup file to find a value, which upstream warns can hold credentials.",
  }),
  Object.freeze({
    pattern: /^now$/,
    family: 'now',
    handling: 'approximated',
    annexed: true,
    note: 'Upstream supplies an authoritative engine UTC timestamp for state, review and audit text. The platform stamps its own events and carries those stamps in the prompt; where a stage asks for a timestamp the platform cannot supply, the annex tells the agent to omit the field and say so rather than fabricate one. Reviewer and support knowledge invoke this too, and a refusal there is the same instruction, so no session is left without an answer.',
  }),
  // ELEVEN are refused, each with an answer the annex gives BY NAME. They stay
  // `unsupported` in the fidelity report, which is what keeps 2.11 promotable
  // as `selectable` and never as `certified`.
  // AI-DLC 2.11.1 adds a TWELFTH: build-and-test's cross-unit coverage gate
  // runs `sensor-traceability --stage build-and-test` from the stage prose,
  // asking for a sensor run on request. Its own entry, never the bare
  // `sensor-<id>` family above: that one is a sensor block's declared command,
  // which the platform's sensor plane runs at the stage's gate, while this one
  // asks the AGENT to run a sensor and read its output, which no seam here does.
  Object.freeze({
    pattern: /^sensor-[a-z0-9-]+ --stage$/,
    family: 'sensor-<id> --stage',
    handling: 'unsupported',
    annexed: true,
    note: 'The platform runs a stage’s declared sensors itself, at the stage’s gate, and offers no way to run one on request. The agent writes the report the step asks for from the record it can read, labels it agent-derived rather than sensor-verified, and treats every element it cannot confirm as uncovered.',
  }),
  Object.freeze({
    pattern: /^config set$/,
    family: 'config set',
    handling: 'unsupported',
    annexed: true,
    note: 'Settings belong to the intent and only a human changes them, before the run starts; a started intent refuses the change with `settings_locked`. The agent records the requested change and never reports it as applied.',
  }),
  Object.freeze({
    pattern: /^log answer$/,
    family: 'log answer',
    handling: 'unsupported',
    annexed: true,
    note: 'An ordinary question and a summary confirmation bind to `ask_question` and `confirm_summary`. The protected checkpoints — the plan-approval receipt and the verification-command approval — have no engine-owned question store, fingerprint or typed receipt here, and the annex names them as unavailable rather than letting the agent mint one.',
  }),
  Object.freeze({
    pattern: /^log decision$/,
    family: 'log decision',
    handling: 'unsupported',
    annexed: true,
    note: 'Opening an ordinary checkpoint-bound question binds to `ask_question`. The verification-command case needs durable approved-command state, which does not exist here: the proposed command is recorded as a recommendation, never as approved authority.',
  }),
  Object.freeze({
    pattern: /^orchestrate next$/,
    family: 'orchestrate next',
    handling: 'unsupported',
    annexed: true,
    note: 'In 2.11 this reclassifies the project type, rescans the workspace, reintroduces Reverse Engineering behind the cursor and returns to the interrupted stage. The platform owns stage routing and has no such transaction: the agent records a `RECOMMENDED PROJECT TYPE CHANGE` and a human rewinds and recomposes.',
  }),
  Object.freeze({
    pattern: /^state set-construction-execution$/,
    family: 'state set-construction-execution',
    handling: 'unsupported',
    annexed: true,
    note: 'Serial / swarm construction scheduling is platform state the agent cannot write. It records the intended value and does not claim it was set.',
  }),
  Object.freeze({
    pattern: /^state set-construction-verification-command$/,
    family: 'state set-construction-verification-command',
    handling: 'unsupported',
    annexed: true,
    note: 'Upstream stores a human-approved per-Unit verification command as executable authority. There is no approved-command store here, so the command is recorded as a recommendation and never presented as approved or executable.',
  }),
  Object.freeze({
    pattern: /^testing-posture restore$/,
    family: 'testing-posture restore',
    handling: 'unsupported',
    annexed: true,
    note: 'Upstream restores the exact plan, instructions and Testing Contract a person approved. The platform has no atomic approved-bundle restore: the agent says the restore is unavailable and names what was lost.',
  }),
  ...['discard', 'list', 'purge', 'restore'].map((verb) =>
    Object.freeze({
      pattern: new RegExp(`^worktree ${verb}$`),
      family: `worktree ${verb}`,
      handling: 'unsupported',
      annexed: true,
      note: "Upstream parks a stale attempt's working tree and can list, purge or byte-exactly restore it. This runtime has no parked-attempt store — lanes are branches the platform creates and merges — so the agent parks, deletes, restores and purges nothing, and never maps this onto git deletion.",
    }),
  ),
  // AI-DLC 2.11.3 adds repository changes and a one-off plan review. Keep
  // repository membership fixed and map the review onto a recorded human question.
  Object.freeze({
    pattern: /^intent add-checkout$/,
    family: 'intent add-checkout',
    handling: 'unsupported',
    annexed: true,
    note: 'The agent cannot add an arbitrary local checkout to the reviewed source manifest. Only the repositories already bound to this intent are in scope; ask a human to attach the repository before starting a new intent.',
  }),
  Object.freeze({
    pattern: /^intent add-repo$/,
    family: 'intent add-repo',
    handling: 'unsupported',
    annexed: true,
    note: 'Repository membership is snapshotted when the intent is created and credentials are limited to that snapshot. The agent cannot clone or add another repository mid-run; ask a human to add it to the project and start a new intent.',
  }),
  Object.freeze({
    pattern: /^plan first$/,
    family: 'plan first',
    handling: 'approximated',
    annexed: true,
    note: 'The lead uses request_plan_approval where configured, otherwise a recorded ask_question with the plan and test instructions. It waits for the human answer before coding; this does not change the configured plan-approval policy or reproduce the native one-off flag.',
  }),
]);

const sha256 = (value = '') => {
  const encoded =
    typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value ?? ''));
  return createHash('sha256').update(encoded).digest('hex');
};

const isCanonicalRepoPath = (path) => {
  if (
    typeof path !== 'string' ||
    !path.startsWith('core/') ||
    path.startsWith('/') ||
    path.includes('\\') ||
    /\p{Cc}/u.test(path)
  ) {
    return false;
  }
  const parts = path.split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
};

const sortDiagnostics = (items) =>
  items.toSorted(
    (left, right) =>
      String(left.path ?? '').localeCompare(String(right.path ?? '')) ||
      String(left.code ?? '').localeCompare(String(right.code ?? '')) ||
      String(left.field ?? '').localeCompare(String(right.field ?? '')),
  );

const sortNormalizations = (items) =>
  items.toSorted(
    (left, right) =>
      String(left.path ?? '').localeCompare(String(right.path ?? '')) ||
      String(left.code ?? '').localeCompare(String(right.code ?? '')),
  );

const inputDigest = (files) =>
  sha256(
    [...files]
      .toSorted(([left], [right]) => String(left).localeCompare(String(right)))
      .map(([path, content]) => [String(path), sha256(content)]),
  );

class CompatibilityFixtureError extends Error {
  constructor(code, message, { path = null } = {}) {
    super(message);
    this.name = 'CompatibilityFixtureError';
    this.code = code;
    this.path = path;
  }
}

const filesFromCompatibilityFixture = ({ profileId, fixture }) => {
  const profile = profileFor(profileId);
  if (!profile) {
    throw new CompatibilityFixtureError(
      'compatibility_profile_unknown',
      `Unknown AI-DLC compatibility profile "${profileId}"`,
    );
  }
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_invalid',
      'Compatibility fixture must be an object',
    );
  }
  if (fixture.schemaVersion !== COMPATIBILITY_FIXTURE_SCHEMA_VERSION) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_schema_unsupported',
      `Compatibility fixture schema ${fixture.schemaVersion ?? '<missing>'} is unsupported`,
    );
  }
  if (fixture.source?.repository !== OFFICIAL_AIDLC_REPOSITORY) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_repository_mismatch',
      `Compatibility fixture repository must be ${OFFICIAL_AIDLC_REPOSITORY}`,
    );
  }
  if (
    fixture.source?.id !== profile.id ||
    fixture.source?.releaseId !== profile.releaseId ||
    fixture.source?.sha !== profile.upstreamRef
  ) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_source_mismatch',
      `Compatibility fixture source does not match profile ${profile.id}`,
    );
  }
  if (!fixture.files || typeof fixture.files !== 'object' || Array.isArray(fixture.files)) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_files_invalid',
      'Compatibility fixture files must be an object',
    );
  }
  const fixtureEntries = Object.entries(fixture.files);
  if (fixtureEntries.length === 0 || fixtureEntries.length > MAX_COMPATIBILITY_FILES) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_files_invalid',
      `Compatibility fixture must contain 1-${MAX_COMPATIBILITY_FILES} files`,
    );
  }
  if (
    !fixture.originalFileHashes ||
    typeof fixture.originalFileHashes !== 'object' ||
    Array.isArray(fixture.originalFileHashes)
  ) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_hashes_invalid',
      'Compatibility fixture originalFileHashes must be an object',
    );
  }
  if (!Array.isArray(fixture.runtimeFiles) || fixture.runtimeFiles.length === 0) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_runtime_invalid',
      'Compatibility fixture runtimeFiles must be a non-empty array',
    );
  }

  const files = new Map();
  let totalBytes = 0;
  for (const [path, record] of fixtureEntries.toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (
      !isCanonicalRepoPath(path) ||
      !record ||
      typeof record !== 'object' ||
      typeof record.content !== 'string' ||
      !/^[0-9a-f]{64}$/.test(record.fixtureSha256 ?? '') ||
      !/^[0-9a-f]{64}$/.test(record.originalSha256 ?? '') ||
      sha256(record.content) !== record.fixtureSha256
    ) {
      throw new CompatibilityFixtureError(
        'compatibility_fixture_file_invalid',
        `Compatibility fixture file ${path} is invalid`,
        { path },
      );
    }
    const bytes = Buffer.byteLength(record.content);
    totalBytes += bytes;
    if (bytes > MAX_COMPATIBILITY_FILE_BYTES || totalBytes > MAX_COMPATIBILITY_TOTAL_BYTES) {
      throw new CompatibilityFixtureError(
        'compatibility_fixture_size_exceeded',
        `Compatibility fixture content exceeds the configured size limit at ${path}`,
        { path },
      );
    }
    if (fixture.originalFileHashes?.[path] !== record.originalSha256) {
      throw new CompatibilityFixtureError(
        'compatibility_fixture_hash_mismatch',
        `Compatibility fixture hash metadata disagrees for ${path}`,
        { path },
      );
    }
    files.set(path, record.content);
  }
  const runtimePaths = new Set();
  for (const runtimeFile of fixture.runtimeFiles) {
    const path = runtimeFile?.path;
    const record = files.has(path) ? fixture.files[path] : null;
    if (
      !isCanonicalRepoPath(path) ||
      !record ||
      !/^[0-9a-f]{64}$/.test(runtimeFile?.fixtureSha256 ?? '') ||
      !/^[0-9a-f]{64}$/.test(runtimeFile?.originalSha256 ?? '') ||
      runtimeFile.fixtureSha256 !== record.fixtureSha256 ||
      runtimeFile.originalSha256 !== record.originalSha256 ||
      fixture.originalFileHashes[path] !== runtimeFile.originalSha256 ||
      runtimePaths.has(path)
    ) {
      throw new CompatibilityFixtureError(
        'compatibility_fixture_runtime_file_invalid',
        `Compatibility fixture runtime file ${path ?? '<missing>'} is invalid`,
        { path: path ?? null },
      );
    }
    runtimePaths.add(path);
  }
  for (const [path, hash] of Object.entries(fixture.originalFileHashes)) {
    if (!isCanonicalRepoPath(path) || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new CompatibilityFixtureError(
        'compatibility_fixture_hash_invalid',
        `Compatibility fixture original hash entry ${path} is invalid`,
        { path },
      );
    }
  }
  if (
    !/^[0-9a-f]{64}$/.test(profile.fixtureDigest ?? '') ||
    sha256(canonicalJson(fixture)) !== profile.fixtureDigest
  ) {
    throw new CompatibilityFixtureError(
      'compatibility_fixture_digest_mismatch',
      `Compatibility fixture digest does not match profile ${profile.id}`,
    );
  }
  return files;
};

const blockTypeForPath = (path) => {
  for (const [type, prefix, matches] of FRONTMATTER_PATHS) {
    if (path.startsWith(prefix) && matches(path)) return type;
  }
  return null;
};

const quoteInvokeCommand = (source) =>
  source.replace(
    /^(command:\s*)(\{\{INVOKE\}\}[^\r\n]*)$/m,
    (_match, prefix, command) => `${prefix}${JSON.stringify(command.trim())}`,
  );

// AI-DLC 2.11.3 adds a colon followed by a space inside one plain-scalar
// `outputs` description, and 2.11.4, 2.11.5 and 2.12.0 keep it. YAML treats
// that as a nested mapping and rejects the whole stage. Quote the known upstream
// value while preserving its string content; this is an import normalization, not an execution capability.
const quoteRequirementsAnalysisOutputs = (source) =>
  source.replace(
    /^(outputs:\s*)(requirements\.md,\s*requirements-analysis-questions\.md,\s*traceability\.json \(Step 10:.*\))$/m,
    (_match, prefix, value) => `${prefix}${JSON.stringify(value.trim())}`,
  );

const REQUIREMENTS_OUTPUTS_PROFILES = new Set(['v2.11.3', 'v2.11.4', 'v2.11.5', 'v2.12.0']);

const normalizeAidlcFrontmatter = ({
  profileId,
  profile: explicitProfile = null,
  path,
  content,
}) => {
  const profile = explicitProfile ?? profileFor(profileId);
  if (!profile) {
    return {
      content,
      normalizations: [],
      error: {
        code: 'compatibility_profile_unknown',
        path,
        message: `Unknown AI-DLC compatibility profile "${profileId}"`,
      },
    };
  }
  const split = splitFrontmatter(content);
  if (!split.hasFrontmatter) return { content, normalizations: [], error: null };
  let normalizedSource = split.source;
  const normalizations = [];
  if (
    profile.frontmatterDialect === 'invoke-template-v1' &&
    path.startsWith('core/sensors/') &&
    path.endsWith('.md')
  ) {
    const quoted = quoteInvokeCommand(normalizedSource);
    if (quoted !== normalizedSource) {
      normalizedSource = quoted;
      normalizations.push({
        code: 'quote-invoke-command',
        path,
        detail: 'Quoted the 2.8+ {{INVOKE}} sensor command before YAML parsing',
      });
    }
  }
  if (
    (REQUIREMENTS_OUTPUTS_PROFILES.has(profile.id) ||
      REQUIREMENTS_OUTPUTS_PROFILES.has(profile.baseProfileId)) &&
    path === 'core/aidlc-common/stages/inception/requirements-analysis.md'
  ) {
    const quoted = quoteRequirementsAnalysisOutputs(normalizedSource);
    if (quoted !== normalizedSource) {
      normalizedSource = quoted;
      normalizations.push({
        code: 'quote-stage-output-description',
        path,
        detail:
          'Quoted the 2.11.3 requirements-analysis outputs description so its embedded colon remains part of the scalar',
      });
    }
  }
  if (normalizedSource === split.source) return { content, normalizations: [], error: null };
  return {
    content: `---\n${normalizedSource}\n---\n${split.body}`,
    normalizations,
    error: null,
  };
};

const errorHistogram = (items = []) => {
  const counts = new Map();
  for (const item of items) {
    const code = item?.code ?? 'unknown';
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return Object.fromEntries([...counts].toSorted(([left], [right]) => left.localeCompare(right)));
};

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sensorCommandContract = (sensor) => {
  const id = sensor.id;
  const command = typeof sensor.command === 'string' ? sensor.command.trim() : '';
  if (command === `{{INVOKE}} engine sensor-${id}`) {
    return { commandKind: 'native-engine', commandCompatible: true };
  }
  const legacy = new RegExp(
    `^(?:bun|node)\\s+\\{\\{HARNESS_DIR\\}\\}/tools/aidlc-sensor-${escapeRegExp(id)}\\.ts$`,
  );
  if (legacy.test(command)) {
    return { commandKind: 'legacy-script', commandCompatible: true };
  }
  return { commandKind: 'unsupported', commandCompatible: false };
};

const keyById = (items, profile) =>
  Object.fromEntries(
    items
      .filter((item) => item.id)
      .map((item) => [
        item.id,
        {
          ...item,
          version: 1,
          tenantId: 'SYSTEM',
          sourceRef: profile.upstreamRef,
        },
      ]),
  );

const FIDELITY_BY_KEY = new Map(
  FIELD_FIDELITY.map((entry) => [`${entry.blockType}:${entry.field}`, entry]),
);

// Worst-first severity order: a field row reports the WORST handling among the
// values the catalog actually authors, so a row can never read `native` while
// carrying an unsupported value.
const FIDELITY_RANK = Object.freeze(['native', 'packaging-only', 'approximated', 'unsupported']);
const worstHandling = (handlings) =>
  handlings.reduce(
    (worst, handling) =>
      FIDELITY_RANK.indexOf(handling) > FIDELITY_RANK.indexOf(worst) ? handling : worst,
    FIDELITY_RANK[0],
  );

const valueHandling = (entry, value) =>
  (typeof value === 'string' ? entry.values?.[value] : null) ?? entry.handling;

const invokeFamilyHandling = (command) => {
  const match = INVOKE_FAMILY_FIDELITY.find((entry) => entry.pattern.test(command));
  return match ?? { family: command, handling: 'unsupported' };
};

// Collect every `{{INVOKE}} engine <command>` a catalog carries, keyed by the
// command family, so the report can classify the engine dialect by what the
// release actually invokes instead of by the token's mere presence.
// The second word may be a `--flag`, so `recompose --add` and `recompose --remove`
// stay distinct commands.
const INVOKE_COMMAND_RE =
  /\{\{INVOKE\}\}\s+engine\s+([a-z][a-z0-9-]*(?:\s+(?:--)?[a-z][a-z0-9-]*)?)/g;

/**
 * Accumulates the same evidence one file at a time, so a caller that reads very
 * large bodies out of object storage can fold each body in and then drop it
 * instead of holding the whole closure in the heap (see `readReleaseFidelityGaps`).
 *
 * The result is independent of the order the bodies are folded in: every family,
 * command and path list is sorted on the way out, and a family's `handling` is a
 * property of the family rather than of the body it was first seen in.
 *
 * `annexReaches: false` says the prompt this body is rendered into does not carry
 * the engine-command annex, so a command found there is not answered even when
 * the annex names it. An approximated family is judged by the SAME reach as a
 * refused one: its substitute is named only in the annex, so a session that does
 * not receive it holds the authored step and no answer either way.
 */
const invokeCommandCollector = () => {
  const byFamily = new Map();
  return {
    add: (path, content, { annexReaches = true } = {}) => {
      if (typeof content !== 'string') return;
      for (const match of content.matchAll(INVOKE_COMMAND_RE)) {
        const { family, handling, note = null, annexed = false } = invokeFamilyHandling(match[1]);
        const entry = byFamily.get(family) ?? {
          family,
          handling,
          note,
          annexed,
          commands: new Set(),
          paths: new Set(),
        };
        // A family is answered only if every command filed under it is, and only
        // where the annex reaches the prompt.
        entry.annexed &&= annexed && annexReaches;
        entry.commands.add(match[1]);
        entry.paths.add(path);
        byFamily.set(family, entry);
      }
    },
    commands: () =>
      [...byFamily.values()]
        .map((entry) => ({
          family: entry.family,
          handling: entry.handling,
          ...(entry.note ? { note: entry.note } : {}),
          ...(entry.annexed ? { annexed: true } : {}),
          commands: [...entry.commands].toSorted(),
          paths: [...entry.paths].toSorted(),
        }))
        .toSorted((left, right) => left.family.localeCompare(right.family)),
  };
};

const collectInvokeCommands = (files) => {
  const collector = invokeCommandCollector();
  for (const [path, content] of files) collector.add(path, content);
  return collector.commands();
};

// Build the per-profile fidelity report. `adapterFieldValues` maps
// `TYPE:field` → Map<authored value, paths[]>, so each row reports the exact
// values this catalog carries and the handling each of them gets.
const fidelityReport = (adapterFieldValues, invokeCommands) => {
  const fields = [...adapterFieldValues]
    .map(([key, byValue]) => {
      const entry = FIDELITY_BY_KEY.get(key);
      const values = [...byValue]
        .map(([value, paths]) => ({
          value,
          handling: valueHandling(entry, value),
          paths: paths.toSorted(),
        }))
        .toSorted((left, right) => String(left.value).localeCompare(String(right.value)));
      return {
        blockType: entry.blockType,
        field: entry.field,
        handling: worstHandling(values.map((item) => item.handling)),
        note: entry.note,
        values,
        paths: [...new Set(values.flatMap((item) => item.paths))].toSorted(),
      };
    })
    .toSorted(
      (left, right) =>
        left.blockType.localeCompare(right.blockType) || left.field.localeCompare(right.field),
    );
  const by = (handling) =>
    fields
      .filter((entry) => entry.handling === handling)
      .map((entry) => `${entry.blockType}:${entry.field}`);
  const gaps = [
    ...fields.flatMap((field) =>
      field.values
        .filter((item) => item.handling === 'unsupported')
        .map((item) => ({
          kind: 'frontmatter-value',
          blockType: field.blockType,
          field: field.field,
          value: item.value,
          paths: item.paths,
          note: field.note,
        })),
    ),
    ...invokeCommands
      .filter((entry) => entry.handling === 'unsupported')
      .map((entry) => ({
        kind: 'engine-command',
        blockType: 'BODY',
        field: '{{INVOKE}}',
        value: `engine ${entry.family}`,
        ...(entry.annexed ? { annexed: true } : {}),
        paths: entry.paths,
        note:
          entry.note ??
          (entry.annexed
            ? 'State-mutating engine commands have no equivalent seam; the agent records a recommendation for the human instead of performing the action.'
            : 'The annex does not answer this command: the agent is told it is unavailable, so the authored step is not performed.'),
      })),
    // An APPROXIMATED family is honoured only where the annex that names its
    // platform equivalent arrives. `entry.annexed` is the folded reach — true
    // only when every prompt invoking the family carries the annex — so a family
    // the table answers by name whose reach failed is a gap, and promotion
    // refuses it exactly like an unanswered refusal. Without this a release
    // could move the invocation into a body no prompt builder annexes and keep
    // an empty unhonoured list.
    ...invokeCommands
      .filter(
        (entry) =>
          entry.handling === 'approximated' &&
          entry.annexed !== true &&
          invokeFamilyHandling(entry.commands[0]).annexed === true,
      )
      .map((entry) => ({
        kind: 'engine-command',
        blockType: 'BODY',
        field: '{{INVOKE}}',
        value: `engine ${entry.family}`,
        paths: entry.paths,
        note: `The platform's substitute for this command is named only in the dialect annex, and the annex does not reach every prompt that invokes it (${entry.paths.join(', ')}): that session would receive the command with no answer.`,
      })),
  ].toSorted((left, right) =>
    `${left.blockType}:${left.field}:${left.value}`.localeCompare(
      `${right.blockType}:${right.field}:${right.value}`,
    ),
  );
  return {
    fields,
    native: by('native'),
    approximated: by('approximated'),
    unsupported: by('unsupported'),
    packagingOnly: by('packaging-only'),
    invokeCommands,
    gaps,
  };
};

// Re-evaluates analyzer fidelity evidence from an immutable mapped catalog and
// its content-addressed bodies. The manifest predates this projection, so these
// values stay out of its bytes and closure digest. A caller that cannot afford to
// hold every body at once folds them through `invokeCommandCollector` instead and
// hands the collected `invokeCommands` in; the gaps are identical either way.
const fidelityGapsFromCatalog = ({
  catalog,
  bodies = [],
  invokeCommands = null,
  runtimeFilePaths = [],
}) => {
  const adapterFieldValues = new Map();
  for (const capability of AIDLC_CAPABILITIES) {
    const fidelity = FIDELITY_BY_KEY.get(`${capability.blockType}:${capability.field}`);
    if (!fidelity) continue;
    const catalogField =
      capability.planKey ??
      capability.field.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
    for (const block of catalog?.blocks?.[capability.blockType] ?? []) {
      const authoredValue = block[catalogField];
      if (authoredValue == null) continue;
      const value = typeof authoredValue === 'string' ? authoredValue : String(authoredValue);
      const key = `${fidelity.blockType}:${fidelity.field}`;
      const byValue = adapterFieldValues.get(key) ?? new Map();
      byValue.set(value, [...(byValue.get(value) ?? []), `closure/${block.blockId ?? block.id}`]);
      adapterFieldValues.set(key, byValue);
    }
  }
  const bodyFiles = new Map(bodies.map((body, index) => [`closure/body-${index}.md`, body]));
  const fieldGaps = fidelityReport(
    adapterFieldValues,
    invokeCommands ?? collectInvokeCommands(bodyFiles),
  ).gaps.map(({ blockType, field, value, annexed }) => ({
    blockType,
    field,
    value,
    ...(annexed ? { annexed } : {}),
  }));
  const presentCapabilities = resolveCapabilities({ runtimeFilePaths });
  const protocolGaps = AIDLC_CAPABILITIES.filter(
    (capability) =>
      capability.blockType === 'PROTOCOL' && presentCapabilities[capability.key] === true,
  ).map(({ blockType, field }) => ({ blockType, field, value: 'present' }));
  return [...fieldGaps, ...protocolGaps].toSorted((left, right) =>
    `${left.blockType}:${left.field}:${left.value}`.localeCompare(
      `${right.blockType}:${right.field}:${right.value}`,
    ),
  );
};

const protocolCertificationGaps = (runtimeFilePaths = []) => {
  const present = resolveCapabilities({ runtimeFilePaths });
  return AIDLC_CAPABILITIES.filter(
    (capability) =>
      capability.blockType === 'PROTOCOL' &&
      capability.handling === 'unsupported' &&
      present[capability.key] === true,
  ).map((capability) => ({
    kind: 'protocol',
    blockType: capability.blockType,
    field: capability.field,
    value: 'present',
    paths: [String(capability.capabilityPresentIf).replace(/^runtimeFilePresent:/, '')],
    note: capability.note,
  }));
};

// An explicit `profile` object is the custom-fork path: `profileFor` answers
// only from the closed official allowlist, so a fork must hand its synthesized
// profile in rather than be looked up by id.
const analyzeAidlcCompatibility = ({ profileId, profile: explicitProfile = null, files }) => {
  const profile = explicitProfile ?? profileFor(profileId);
  if (!profile) {
    return {
      schemaVersion: COMPATIBILITY_REPORT_SCHEMA_VERSION,
      profile: null,
      importable: false,
      structurallyValid: false,
      readyForCertification: false,
      currentPlatformBaseline: false,
      diagnostics: [
        {
          code: 'compatibility_profile_unknown',
          severity: 'error',
          message: `Unknown AI-DLC compatibility profile "${profileId}"`,
        },
      ],
    };
  }
  if (!(files instanceof Map)) {
    throw new TypeError('files must be a Map<repo-relative-path, content>');
  }

  const diagnostics = [];
  const normalizations = [];
  const unmapped = new Map();
  const adapterFieldValues = new Map();
  const sortedFiles = [...files].toSorted(([left], [right]) =>
    String(left).localeCompare(String(right)),
  );
  let totalBytes = 0;
  if (files.size === 0 || files.size > MAX_COMPATIBILITY_FILES) {
    diagnostics.push({
      code: 'compatibility_files_invalid',
      severity: 'error',
      message: `Compatibility analysis requires 1-${MAX_COMPATIBILITY_FILES} files`,
    });
  }
  for (const [path, content] of sortedFiles) {
    if (!isCanonicalRepoPath(path) || typeof content !== 'string') {
      diagnostics.push({
        code: 'compatibility_file_invalid',
        severity: 'error',
        path: typeof path === 'string' ? path : null,
        message: `Compatibility input path or content is invalid: ${String(path)}`,
      });
      continue;
    }
    const bytes = Buffer.byteLength(content);
    totalBytes += bytes;
    if (bytes > MAX_COMPATIBILITY_FILE_BYTES || totalBytes > MAX_COMPATIBILITY_TOTAL_BYTES) {
      diagnostics.push({
        code: 'compatibility_input_size_exceeded',
        severity: 'error',
        path,
        message: `Compatibility input exceeds the configured size limit at ${path}`,
      });
    }
  }
  if (diagnostics.length > 0) {
    return {
      schemaVersion: COMPATIBILITY_REPORT_SCHEMA_VERSION,
      profile,
      inputDigest: inputDigest(files),
      fileCount: files.size,
      importable: false,
      structurallyValid: false,
      readyForCertification: false,
      currentPlatformBaseline: profile.currentPlatformBaseline,
      diagnostics: sortDiagnostics(diagnostics),
      normalizations: [],
      unmappedFields: [],
    };
  }

  const normalizedFiles = new Map(sortedFiles);
  for (const [path, content] of sortedFiles) {
    const type = blockTypeForPath(path);
    if (!type) continue;
    const normalized = normalizeAidlcFrontmatter({ profileId: profile.id, profile, path, content });
    if (normalized.error) {
      diagnostics.push(normalized.error);
      continue;
    }
    normalizedFiles.set(path, normalized.content);
    normalizations.push(...normalized.normalizations);
    try {
      const split = splitFrontmatter(normalized.content);
      if (!split.hasFrontmatter && type !== 'TEMPLATE') {
        diagnostics.push({
          code: 'frontmatter_missing',
          severity: 'error',
          path,
          line: 1,
          column: 1,
          message: `${type} file ${path} has no frontmatter`,
        });
        continue;
      }
      const { data } = parseFrontmatterStrict(normalized.content, { path });
      for (const field of REQUIRED_FRONTMATTER_FIELDS[type] ?? []) {
        if (data[field] == null || data[field] === '') {
          diagnostics.push({
            code: 'frontmatter_required_field_missing',
            severity: 'error',
            path,
            field,
            line: null,
            column: null,
            message: `${type} file ${path} is missing required frontmatter field "${field}"`,
          });
        } else if (typeof data[field] !== 'string' || data[field].trim() === '') {
          diagnostics.push({
            code: 'frontmatter_required_field_invalid',
            severity: 'error',
            path,
            field,
            line: null,
            column: null,
            message: `${type} file ${path} requires frontmatter field "${field}" to be a non-empty string`,
          });
        }
      }
      const mapped = new Set(MAPPED_FRONTMATTER_FIELDS[type] ?? []);
      const enums = FRONTMATTER_ENUMS[type] ?? {};
      const enumTypes = FRONTMATTER_ENUM_TYPES[type] ?? {};
      for (const [field, allowed] of Object.entries(enums)) {
        const value = data[field];
        if (value == null) continue;
        // The enum keys are text, but not every authored value is: upstream
        // writes `existing_code: true`, which YAML parses as a boolean. The
        // registry declares the type it expects per field, so the real parsed
        // value is checked instead of assumed to be a string — and a boolean
        // field authored as the quoted string "true" stays a rejection, because
        // the mapper would carry that string to a consumer comparing with `true`.
        const expectedType = enumTypes[field] ?? 'string';
        if (typeof value !== expectedType || !allowed.includes(String(value))) {
          diagnostics.push({
            code: 'frontmatter_enum_invalid',
            severity: 'error',
            path,
            field,
            line: null,
            column: null,
            message: `${type} file ${path} declares ${field} "${String(value)}"; allowed: ${allowed.join(' | ')}`,
          });
        }
      }
      if (type === 'AGENT' && data.maxTurns != null) {
        const turns = typeof data.maxTurns === 'string' ? Number(data.maxTurns) : data.maxTurns;
        if (!Number.isInteger(turns) || turns < 1) {
          diagnostics.push({
            code: 'frontmatter_enum_invalid',
            severity: 'error',
            path,
            field: 'maxTurns',
            line: null,
            column: null,
            message: `AGENT file ${path} requires maxTurns to be a positive decimal integer`,
          });
        }
      }
      if (type === 'STAGE' && data.review_artifact != null) {
        const produces = Array.isArray(data.produces) ? data.produces : [];
        if (typeof data.review_artifact !== 'string' || !produces.includes(data.review_artifact)) {
          diagnostics.push({
            code: 'frontmatter_enum_invalid',
            severity: 'error',
            path,
            field: 'review_artifact',
            line: null,
            column: null,
            message: `STAGE file ${path} names review_artifact "${String(data.review_artifact)}", which is not one of its required produces`,
          });
        }
      }
      for (const field of Object.keys(data)) {
        if (FIDELITY_BY_KEY.has(`${type}:${field}`)) {
          const key = `${type}:${field}`;
          const byValue = adapterFieldValues.get(key) ?? new Map();
          const value = typeof data[field] === 'string' ? data[field] : String(data[field]);
          byValue.set(value, [...(byValue.get(value) ?? []), path]);
          adapterFieldValues.set(key, byValue);
        }
        if (mapped.has(field)) continue;
        const key = `${type}:${field}`;
        const entry = unmapped.get(key) ?? {
          blockType: type,
          field,
          // Fail closed: only the explicit informational allowlist is exempt.
          executionRelevant: !INFORMATIONAL_UNMAPPED_FIELDS.has(field),
          paths: [],
        };
        entry.paths.push(path);
        unmapped.set(key, entry);
      }
    } catch (error) {
      diagnostics.push({
        code: error.code ?? 'frontmatter_parse_failed',
        severity: 'error',
        path,
        line: error.line ?? null,
        column: error.column ?? null,
        message: error.message,
      });
    }
  }

  if (diagnostics.length > 0) {
    return {
      schemaVersion: COMPATIBILITY_REPORT_SCHEMA_VERSION,
      profile,
      inputDigest: inputDigest(files),
      fileCount: files.size,
      importable: false,
      structurallyValid: false,
      readyForCertification: false,
      currentPlatformBaseline: profile.currentPlatformBaseline,
      diagnostics: sortDiagnostics(diagnostics),
      normalizations: sortNormalizations(normalizations),
      unmappedFields: [...unmapped.values()]
        .map((entry) => ({ ...entry, paths: entry.paths.toSorted() }))
        .toSorted(
          (left, right) =>
            left.blockType.localeCompare(right.blockType) || left.field.localeCompare(right.field),
        ),
    };
  }

  let built;
  try {
    built = buildFromFiles(normalizedFiles);
  } catch (error) {
    return {
      schemaVersion: COMPATIBILITY_REPORT_SCHEMA_VERSION,
      profile,
      inputDigest: inputDigest(files),
      fileCount: files.size,
      importable: false,
      structurallyValid: false,
      readyForCertification: false,
      currentPlatformBaseline: profile.currentPlatformBaseline,
      diagnostics: [
        {
          code: 'compatibility_mapping_failed',
          severity: 'error',
          message: error.message,
        },
      ],
      normalizations: sortNormalizations(normalizations),
      unmappedFields: [...unmapped.values()]
        .map((entry) => ({ ...entry, paths: entry.paths.toSorted() }))
        .toSorted(
          (left, right) =>
            left.blockType.localeCompare(right.blockType) || left.field.localeCompare(right.field),
        ),
    };
  }
  const { blocks, workflow, sensorScripts, runtimeFiles } = built;
  const byType = new Map();
  const blockIdentities = new Map();
  for (const block of blocks) {
    const items = byType.get(block.type) ?? [];
    items.push(block);
    byType.set(block.type, items);
    const identity = `${block.type}:${block.id ?? '<missing>'}`;
    if (block.id == null) {
      diagnostics.push({
        code: 'block_identity_missing',
        severity: 'error',
        message: `${block.type} block has no identity`,
      });
    } else if (blockIdentities.has(identity)) {
      diagnostics.push({
        code: 'duplicate_block_identity',
        severity: 'error',
        field: identity,
        message: `Duplicate compatibility block identity ${identity}`,
      });
    } else {
      blockIdentities.set(identity, block);
    }
  }
  const library = {
    stagesById: keyById(byType.get('STAGE') ?? [], profile),
    agentsById: keyById(byType.get('AGENT') ?? [], profile),
    sensorsById: keyById(byType.get('SENSOR') ?? [], profile),
    rulesById: keyById(byType.get('RULE') ?? [], profile),
    artifactsById: keyById(byType.get('ARTIFACT') ?? [], profile),
    scopesById: keyById(byType.get('SCOPE') ?? [], profile),
    // A capability whose presence test is a runtime engine file (Plan Approval)
    // is answered from this list, so the analyzer classifies the same
    // capabilities a pinned run of this catalog would resolve.
    runtimeFilePaths: [...runtimeFiles.keys()].toSorted(),
  };
  const scopes = [
    ...new Set(
      (workflow.placements ?? []).flatMap((placement) =>
        Object.keys(placement.scopeMembership ?? {}),
      ),
    ),
  ].toSorted();
  const scopePlans = Object.fromEntries(
    scopes.map((scope) => {
      let result;
      try {
        result = buildExecutionPlan({
          workflow: { ...workflow, version: 1 },
          scope,
          library,
          // The analyzer's input IS a release catalog, so authored scope
          // policy is in force here — analysing it on the legacy path would
          // report a plan the runtime never builds for a pinned intent.
          releaseMode: true,
        });
      } catch (error) {
        diagnostics.push({
          code: 'execution_plan_analysis_failed',
          severity: 'error',
          field: scope,
          message: `Execution-plan analysis failed for scope "${scope}": ${error.message}`,
        });
        return [
          scope,
          {
            valid: false,
            errors: { execution_plan_analysis_failed: 1 },
            warnings: {},
          },
        ];
      }
      return [
        scope,
        {
          valid: result.valid,
          errors: errorHistogram(result.errors),
          warnings: errorHistogram(result.warnings),
        },
      ];
    }),
  );

  const sensors = (byType.get('SENSOR') ?? [])
    .map((sensor) => {
      const script = sensorScripts.get(sensor.id);
      const closure = script
        ? dependencyClosure(normalizedFiles, script.path)
        : { files: [], missing: [], external: [], cycles: [] };
      return {
        id: sensor.id,
        command: sensor.command,
        ...sensorCommandContract(sensor),
        runtime: sensor.runtime,
        scriptPath: script?.path ?? null,
        scriptPresent: Boolean(script),
        dependencyClosure: closure,
      };
    })
    .toSorted((left, right) => left.id.localeCompare(right.id));

  if ((workflow.placements ?? []).length === 0) {
    diagnostics.push({
      code: 'workflow_empty',
      severity: 'error',
      message: 'Compatibility workflow has no stage placements',
    });
  }
  if (scopes.length === 0) {
    diagnostics.push({
      code: 'workflow_scopes_missing',
      severity: 'error',
      message: 'Compatibility workflow offers no scopes',
    });
  }
  if (sensors.length === 0) {
    diagnostics.push({
      code: 'workflow_sensors_missing',
      severity: 'error',
      message: 'Compatibility catalog contains no sensors',
    });
  }
  const structurallyValid =
    diagnostics.length === 0 &&
    Object.values(scopePlans).length > 0 &&
    Object.values(scopePlans).every((plan) => plan.valid);
  const dependencyClosureComplete = sensors.every(
    (sensor) => sensor.scriptPresent && sensor.dependencyClosure.missing.length === 0,
  );
  const sensorCommandsCompatible = sensors.every((sensor) => sensor.commandCompatible);
  const unmappedFields = [...unmapped.values()]
    .map((entry) => ({ ...entry, paths: entry.paths.toSorted() }))
    .toSorted(
      (left, right) =>
        left.blockType.localeCompare(right.blockType) || left.field.localeCompare(right.field),
    );
  const fidelity = fidelityReport(adapterFieldValues, collectInvokeCommands(normalizedFiles));
  // An execution-relevant field this platform does not model at all, and an
  // authored VALUE it models as `unsupported`, are the same failure from a
  // reviewer's point of view: the release would run with semantics silently
  // missing. Both withhold certification, and `certificationGaps` names every
  // one so the answer is never just "false".
  const certificationGaps = [
    ...unmappedFields
      .filter((field) => field.executionRelevant)
      .map((field) => ({
        kind: 'unmapped-field',
        blockType: field.blockType,
        field: field.field,
        value: null,
        paths: field.paths,
        note: 'No adapter consumes this field; its semantics are unknown to this platform.',
      })),
    ...fidelity.gaps,
    // A protocol the release ships but this platform does not reproduce is the
    // same failure as an unsupported field value; promotion refuses it from the
    // release's runtime files, so the analyzer names it too.
    ...protocolCertificationGaps(library.runtimeFilePaths),
  ];

  return {
    schemaVersion: COMPATIBILITY_REPORT_SCHEMA_VERSION,
    profile,
    inputDigest: inputDigest(files),
    fileCount: files.size,
    readyForCertification:
      structurallyValid &&
      dependencyClosureComplete &&
      sensorCommandsCompatible &&
      certificationGaps.length === 0,
    importable: diagnostics.length === 0,
    structurallyValid,
    dependencyClosureComplete,
    sensorCommandsCompatible,
    currentPlatformBaseline: profile.currentPlatformBaseline,
    diagnostics: sortDiagnostics(diagnostics),
    normalizations: sortNormalizations(normalizations),
    unmappedFields,
    certificationGaps,
    blockCounts: Object.fromEntries(
      [...byType]
        .map(([type, items]) => [type, items.length])
        .toSorted(([left], [right]) => left.localeCompare(right)),
    ),
    runtimeFileCount: runtimeFiles.size,
    fidelity,
    scopes,
    scopePlans,
    sensors,
  };
};

export {
  AIDLC_COMPATIBILITY_PROFILES,
  CUSTOM_BASE_PROFILE_IDS,
  COMPATIBILITY_FIXTURE_SCHEMA_VERSION,
  COMPATIBILITY_REPORT_SCHEMA_VERSION,
  CompatibilityFixtureError,
  FIELD_FIDELITY,
  INFORMATIONAL_UNMAPPED_FIELDS,
  INVOKE_FAMILY_FIDELITY,
  FRONTMATTER_ENUMS,
  MAPPED_FRONTMATTER_FIELDS,
  OFFICIAL_AIDLC_REPOSITORY,
  REQUIRED_FRONTMATTER_FIELDS,
  analyzeAidlcCompatibility,
  fidelityGapsFromCatalog,
  invokeCommandCollector,
  blockTypeForPath,
  customProfile,
  filesFromCompatibilityFixture,
  isCustomProfile,
  normalizeAidlcFrontmatter,
  profileFor,
};

export default {
  AIDLC_COMPATIBILITY_PROFILES,
  CUSTOM_BASE_PROFILE_IDS,
  COMPATIBILITY_FIXTURE_SCHEMA_VERSION,
  COMPATIBILITY_REPORT_SCHEMA_VERSION,
  CompatibilityFixtureError,
  FIELD_FIDELITY,
  INFORMATIONAL_UNMAPPED_FIELDS,
  INVOKE_FAMILY_FIDELITY,
  FRONTMATTER_ENUMS,
  MAPPED_FRONTMATTER_FIELDS,
  OFFICIAL_AIDLC_REPOSITORY,
  REQUIRED_FRONTMATTER_FIELDS,
  analyzeAidlcCompatibility,
  fidelityGapsFromCatalog,
  invokeCommandCollector,
  blockTypeForPath,
  customProfile,
  filesFromCompatibilityFixture,
  isCustomProfile,
  normalizeAidlcFrontmatter,
  profileFor,
};
