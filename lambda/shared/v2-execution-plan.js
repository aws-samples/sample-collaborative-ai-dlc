// V2 runnable-plan resolver — turns a pinned workflow version + a selected scope
// into an immutable, validated, runnable execution plan.
//
// This is the seam between AUTHORING (the block library + `compile.js`'s derived
// views, which are editor-facing) and RUNTIME (the AgentCore container that
// executes one stage at a time). `compile.js` answers "what does this workflow
// look like in the editor"; this module answers "is this workflow runnable for
// this scope, and what is the ordered list of stage instances to run".
//
// It is a PURE function — no DynamoDB, S3, Neptune, or network. The caller (the
// container's init path, or a future trigger lambda) loads the workflow + the
// referenced library blocks, calls this, and MUST check `valid` before using
// `plan`. Errors are returned as structured objects, never thrown.
//
// It reuses `compileStageGraph` / `compileRules` from compile.js over the
// IN-SCOPE placement subset (SKIP stages never enter the plan), so cycle and
// dangling-consume detection have a single source of truth.
//
// NOTE — model: this reads the flat-frontmatter stage shape
// (produces/consumes/sensors/reviewer/humanValidation); see `block-mappers.js`
// `mapStage` for the seeded shape it consumes.

import { createHash } from 'node:crypto';
import {
  POLICY_ENUMS,
  SCOPE_POLICY_KEYS,
  SCOPE_RUNTIME_POLICY_KEYS,
  STAGE_POLICY_KEYS,
  STAGE_RUNTIME_POLICY_KEYS,
  defaultWhenAbsent,
  planApprovalApplies,
  resolveCapabilities,
  unhandledCapabilities,
} from './aidlc-capabilities.js';
import { compileStageGraph, compileRules } from './compile.js';
import { isLoopBackRecommenderStage, loopBackApplies } from './stage-loopback.js';
import { constructionAutonomyApplies } from './construction-autonomy.js';
import { stageSkipBlockReason } from './stage-skip.js';
import {
  FILE_PATH_FLAG,
  recordSensorsCoverRunRecords,
  sensorDeclaresDispatcherExitCodes,
  sensorKind,
  sensorPathFlag,
  validateSensorContractFields,
} from './v2-sensor-contract.js';
import { SYSTEM_TENANT } from './tenant.js';
import { DEPTHS } from './blocks.js';
import { scopeAidlcSettings } from './intent-aidlc-settings.js';

// Whether a pinned catalog AUTHORS the per-intent settings at all, from its
// SCOPE blocks. This is the ONE question that decides whether a recorded base
// scope means anything: the base exists so a member who customizes the stages
// keeps the switches the scope offers, so a catalog that offers none has no
// base to honour, and no caller may be refused for sending one.
const catalogAuthorsAidlcSettings = (scopesById) =>
  Object.values(scopesById ?? {}).some(
    (block) => Object.keys(scopeAidlcSettings(block)).length > 0,
  );

// The capability-registry handler ids (aidlc-capabilities.js RUNTIME_HANDLERS)
// this module implements. Checked against the registry by a test, so a
// capability cannot be declared handled without the code that handles it.
export const IMPLEMENTED_RUNTIME_HANDLERS = Object.freeze([
  'policy.guard-policy.off@v1',
  'policy.plan-approval.switch@v1',
  'policy.review-cap@v1',
  'policy.sensors@v1',
  'policy.summary-confirmation.off@v1',
  'review.artifact-focus@v1',
]);

// Stage modes the runtime can execute. Pipeline and mob run as serial,
// persona-scoped sessions, which exist only for a release-pinned plan; an
// unpinned plan fails them fast as before. agent-team remains unrunnable because
// it requires real concurrent sessions.
const RUNNABLE_MODES = ['inline', 'subagent'];
const RELEASE_RUNNABLE_MODES = [...RUNNABLE_MODES, 'pipeline', 'mob'];

// The stage modes that can get a real session per support persona: `pipeline`
// and `mob` always, a `subagent` only when it declares supports. Exported
// because the ensemble runner's topology gate and the plan's record of what the
// collaborators switch withdrew must be the SAME mode set — otherwise the plan
// would claim a downgrade on a stage that never had support sessions, or stay
// silent about one that did.
export const SUPPORT_SESSION_MODES = Object.freeze(['pipeline', 'mob', 'subagent']);

// The closure's protocol file distinguishes a delegated single-session subagent
// from hub-and-spoke support sessions without relying on a release version.
export const ENSEMBLE_PROTOCOL_FILE = 'core/aidlc-common/protocols/stage-protocol-ensemble.md';

const hasRuntimeFile = (library, path) => {
  const paths = library?.runtimeFilePaths;
  // A library that carries no runtime-file list cannot say; only a release
  // closure is ever resolved here, and the resolver always stamps the list.
  if (paths == null) return true;
  return Array.isArray(paths)
    ? paths.includes(path)
    : typeof paths.has === 'function' && paths.has(path);
};

/**
 * The support personas a stage would ACTUALLY get their own session for: the
 * complete eligibility test, mode set and ref filter in one place.
 *
 * The ensemble runner's topology gate and the plan's record of what the
 * collaborators switch withdrew must ask exactly this question. A mode-only test
 * claims a withdrawal on a stage whose sessions never existed — a `subagent`
 * without the hub-and-spoke protocol, or a stage whose support refs resolve to no
 * AGENT block — and that false audit then reaches `v2.policy.applied`.
 */
export const supportSessionRefs = ({ stage, library }) => {
  if (!SUPPORT_SESSION_MODES.includes(stage?.mode)) return [];
  if (stage.mode === 'subagent' && !hasRuntimeFile(library, ENSEMBLE_PROTOCOL_FILE)) return [];
  const leadRef = stage.agentRef ?? stage.leadAgent ?? null;
  return (stage.supportAgentRefs ?? stage.supportAgents ?? []).filter(
    (ref) => ref && ref !== leadRef && library?.agentsById?.[ref],
  );
};

// Reserved lead-agent refs that are NOT domain AGENT blocks and therefore have no
// library entry to resolve against. Upstream's initialization stages declare
// `lead_agent: orchestrator`, where "orchestrator" is the conductor / forwarding
// loop itself (its persona is conductor.md, not an AGENT file). Treat it as a
// built-in: skip the unresolved-agent check, and the runtime runs the stage with
// no injected persona (the conductor IS the default voice).
const RESERVED_AGENT_REFS = new Set(['orchestrator']);

// The only fan-out grain the engine schedules (docs/v2-parallel.md A2): a stage
// marked `forEach: unit-of-work` runs once per unit of the execution's unit DAG,
// which an upstream in-scope stage must produce as this artifact. Any OTHER
// forEach value is authorable upstream but not schedulable here — the plan
// fails loudly (`unsupported_for_each`) instead of silently running the stage
// once (which would break the stage's own contract).
const UNIT_FOR_EACH = 'unit-of-work';
const UNIT_DAG_ARTIFACT = 'unit-of-work-dependency';

// Every validation failure is a plain object (never thrown) so the caller can
// surface all reasons at once and reject cleanly. Warnings share the shape:
// non-fatal, informational, returned alongside `errors` without affecting
// `valid` (the "required when in scope" pattern — see the dangling-consume
// classification below).
const err = (code, message, extra = {}) => ({ code, message, ...extra });

// Deterministic stage-instance id: stable for a given (namespace, stageId), with
// no time/random input, so the same execution re-resolves to identical ids
// (re-entrancy + reproducible tests). The execution id namespaces instances;
// absent one (a dry plan), the immutable workflow pin is the namespace.
// A `forEach: unit-of-work` stage gains the unit dimension: one instance per
// unit slug (`namespace:stageId:unit-<slug>`), equally deterministic so lanes
// re-resolve to identical ids across replays (docs/v2-parallel.md A2 rule 3).
const stageInstanceId = (namespace, stageId, unitSlug = null, sectionIndex = null) =>
  `si-${createHash('sha256')
    .update(
      unitSlug
        ? `${namespace}:${stageId}:${sectionIndex == null ? '' : `section-${sectionIndex}:`}unit-${unitSlug}`
        : `${namespace}:${stageId}`,
    )
    .digest('hex')
    .slice(0, 16)}`;

// The scopes a workflow offers. Prefer explicit scope refs; fall back to the
// union of every placement's scopeMembership keys (the seeded default workflow
// puts membership on placements without separate scope-ref rows).
const workflowScopes = (workflow) => {
  const refs = (workflow.scopeRefs ?? []).map((r) => r.scopeId).filter(Boolean);
  if (refs.length > 0) return new Set(refs);
  const fromMembership = new Set();
  for (const p of workflow.placements ?? []) {
    for (const key of Object.keys(p.scopeMembership ?? {})) fromMembership.add(key);
  }
  return fromMembership;
};

// A placement is in scope when its membership for the selected scope is EXECUTE.
const isInScope = (placement, scope) => placement.scopeMembership?.[scope] === 'EXECUTE';

// ── Composed grid ────────────────────────────────────────────────────────────
// A per-intent EXECUTE/SKIP grid over the workflow's stages (upstream Adaptive
// Workflows: the composer proposes, this validates). When supplied it REPLACES
// the named-scope projection: the grid is the single source of which placements
// run; the `scope` argument degrades to a provenance label. Grid semantics are
// SCOPE semantics (any stage may be SKIP, subject to the starvation analysis
// below), NOT the narrower per-intent skip-overlay policy — with one hard
// policy floor: initialization stages always EXECUTE (they scaffold the
// workspace/state and stamp the greenfield/brownfield mode that conditionalOn
// consume edges evaluate against; a grid without them is never runnable).
//
// The grid is data proposed by a human or an LLM — validation here is the ONLY
// gate, so every violation is a structured error, never a throw:
//   composed_grid_invalid        — not a {stageId: 'EXECUTE'|'SKIP'} object
//   composed_grid_unknown_stage  — a key naming no authored placement
//   composed_grid_initialization_skip — the policy floor above
//   composed_grid_empty          — no EXECUTE stage survives
const GRID_EXECUTE = 'EXECUTE';
const GRID_SKIP = 'SKIP';
const validateComposedGrid = (composedGrid, workflow, stagesById, errors) => {
  if (
    typeof composedGrid !== 'object' ||
    composedGrid === null ||
    Array.isArray(composedGrid) ||
    Object.keys(composedGrid).length === 0
  ) {
    errors.push(
      err('composed_grid_invalid', 'composedGrid must be a non-empty {stageId: EXECUTE|SKIP} map'),
    );
    return null;
  }
  const placementIds = new Set((workflow.placements ?? []).map((p) => p.stageId));
  let bad = false;
  for (const [stageId, value] of Object.entries(composedGrid)) {
    if (value !== GRID_EXECUTE && value !== GRID_SKIP) {
      errors.push(
        err(
          'composed_grid_invalid',
          `composedGrid["${stageId}"] must be "${GRID_EXECUTE}" or "${GRID_SKIP}", got "${value}"`,
          { stageId, ref: stageId },
        ),
      );
      bad = true;
      continue;
    }
    if (!placementIds.has(stageId)) {
      errors.push(
        err(
          'composed_grid_unknown_stage',
          `composedGrid names stage "${stageId}", which is not placed in this workflow`,
          { stageId, ref: stageId },
        ),
      );
      bad = true;
    }
  }
  // Policy floor: every initialization placement must be EXECUTE. An UNLISTED
  // placement defaults to SKIP (grids are total by convention but tolerate
  // omission), so an omitted initialization stage violates the floor too.
  for (const p of workflow.placements ?? []) {
    if ((stagesById[p.stageId]?.phase ?? null) !== 'initialization') continue;
    if (composedGrid[p.stageId] !== GRID_EXECUTE) {
      errors.push(
        err(
          'composed_grid_initialization_skip',
          `composedGrid must keep initialization stage "${p.stageId}" EXECUTE — initialization stages are runtime prerequisites and always run`,
          { stageId: p.stageId, ref: p.stageId },
        ),
      );
      bad = true;
    }
  }
  if (bad) return null;
  const executeIds = new Set(
    Object.entries(composedGrid)
      .filter(([, v]) => v === GRID_EXECUTE)
      .map(([id]) => id),
  );
  if (executeIds.size === 0) {
    errors.push(err('composed_grid_empty', 'composedGrid marks no stage EXECUTE'));
    return null;
  }
  return executeIds;
};

// Normalize a stage's consume edges to { artifact, required, conditionalOn }.
// The mapper already emits this shape; tolerate a bare string for safety.
const stageInputs = (stage) =>
  (stage?.consumes ?? []).map((c) =>
    typeof c === 'object'
      ? {
          artifact: c.artifact,
          required: c.required !== false,
          conditionalOn: c.conditionalOn ?? null,
        }
      : { artifact: c, required: true, conditionalOn: null },
  );

// Resolve + validate the deterministic sensors a stage runs. The reviewer is a
// SEPARATE axis (stage.reviewer), handled below — it is NOT a sensor here.
const resolveSensors = (
  stage,
  stageId,
  sensorsById,
  errors,
  { policyEnabled = false, recordTimestampExempt = false } = {},
) =>
  (stage?.sensors ?? [])
    .map((sid) => {
      const sensor = sensorsById[sid];
      if (!sensor) {
        errors.push(
          err('unresolved_sensor', `stage "${stageId}" references unknown sensor "${sid}"`, {
            stageId,
            ref: sid,
          }),
        );
        return null;
      }
      // Current model: sensors are deterministic-only (the llm-judged half is the
      // stage reviewer). A sensor needs a runnable command.
      if (typeof sensor.command !== 'string' || !sensor.command) {
        errors.push(
          err('sensor_missing_command', `sensor "${sid}" has no command`, { stageId, ref: sid }),
        );
      }
      const contract = validateSensorContractFields({ ...sensor, sensorId: sid });
      for (const issue of contract.errors) {
        errors.push(
          err(issue.code, `sensor "${sid}" ${issue.message}`, {
            stageId,
            ref: sid,
            field: issue.field,
          }),
        );
      }
      const pathFlag =
        sensorKind({ sensorId: sid, runtime: sensor.runtime }) === 'script'
          ? sensorPathFlag(sensor.inputSchema)
          : FILE_PATH_FLAG;
      return {
        sensorId: sid,
        severity: sensor.severity ?? 'advisory',
        runtime: sensor.runtime ?? 'bun',
        command: sensor.command ?? null,
        timeoutSeconds: sensor.timeoutSeconds ?? null,
        category: sensor.category ?? null,
        matches: sensor.matches ?? null,
        scriptRef: sensor.scriptRef ?? null,
        // The path flag a script sensor's `input_schema` asks for, resolved here
        // so the runtime never has to guess it from the sensor's id. Emitted
        // ONLY when the authored contract moves the flag off the default, so a
        // catalog that authors no contract — and a graph sensor, which takes no
        // path at all — keeps its plan byte-identical.
        ...(pathFlag === FILE_PATH_FLAG ? {} : { pathFlag }),
        // Preserve legacy plan byte identity. The runner applies defaults for
        // absent fields; authored values still cross this validated boundary.
        ...Object.fromEntries(
          Object.entries(contract.fields).filter(([field]) => sensor[field] != null),
        ),
        // `fire_on` (≥2.7.0) decides which candidate set the runner sweeps, so it
        // has to reach the runtime on the plan — without it the whole plane was
        // inert. Emitted ONLY when authored AND in release mode: an unpinned run
        // has no gate plane and runs every sensor in its one pass, so a SYSTEM
        // seed or a user block that authors the field must not change its plan.
        ...(policyEnabled && sensor.fireOn ? { fireOn: sensor.fireOn } : {}),
        // The exit-code contract this catalog authors for the script behind the
        // sensor, read from the invocation it declares. Emitted ONLY when the
        // catalog routes the sensor through its own engine dispatcher AND the
        // run is release-pinned, so an unpinned run — which has no release
        // dispatcher to stand in for — and every catalog that invokes its
        // scripts directly keep a byte-identical plan.
        ...(policyEnabled && sensorDeclaresDispatcherExitCodes(sensor)
          ? { dispatcherExitCodes: true }
          : {}),
        // Whether this catalog's record sensors cover run records. Emitted only
        // when they claim that coverage, so a catalog that does not keeps a
        // byte-identical plan and keeps the heading floor.
        ...(recordTimestampExempt ? { recordTimestampExempt: true } : {}),
      };
    })
    .filter(Boolean);

// Resolve the reviewer axis (the clean-room LLM judge). Returns null when the
// stage declares none. A declared reviewer must resolve to an AGENT block and
// carry a positive iteration budget.
const resolveReviewer = (stage, stageId, agentsById, errors) => {
  if (!stage?.reviewer) return null;
  if (!agentsById[stage.reviewer]) {
    errors.push(
      err('unresolved_agent', `stage "${stageId}" reviewer "${stage.reviewer}" does not resolve`, {
        stageId,
        ref: stage.reviewer,
      }),
    );
  }
  const max = stage.reviewerMaxIterations;
  if (max != null && (!Number.isInteger(max) || max < 1)) {
    errors.push(
      err(
        'reviewer_bad_iterations',
        `stage "${stageId}" reviewerMaxIterations must be a positive integer`,
        { stageId },
      ),
    );
  }
  return { reviewerAgent: stage.reviewer, maxIterations: max ?? 1 };
};

// Linearize resolved plan stages so every stage follows the ones it depends on.
// Kahn's algorithm over `dependencyStageIds` (the union of data/requires/blocksOn
// edges resolved for the in-scope subset), with the authored `order` (then
// stageId) as a deterministic tiebreak among ready stages — keeping the sequence
// as close to the authored order as the dependencies permit. Dependencies on
// stages outside this set (e.g. filtered out of scope) are ignored so they can't
// stall the sort. A cycle leaves stages unemitted; they are appended in tiebreak
// order (the resolver has already flagged the cycle as invalid).
const runOrderTiebreak = (a, b) => a.order - b.order || a.stageId.localeCompare(b.stageId);
const topologicalRunOrder = (stages) => {
  const tiebreak = runOrderTiebreak;
  const present = new Set(stages.map((s) => s.stageId));
  const deps = new Map(
    stages.map((s) => [s.stageId, (s.dependencyStageIds ?? []).filter((d) => present.has(d))]),
  );
  const remaining = new Set(stages.map((s) => s.stageId));
  const emitted = new Set();
  const byId = new Map(stages.map((s) => [s.stageId, s]));
  const ordered = [];
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((id) => deps.get(id).every((d) => emitted.has(d)))
      .map((id) => byId.get(id))
      .toSorted(tiebreak);
    if (ready.length === 0) break; // cycle — append remainder below
    const next = ready[0];
    ordered.push(next);
    emitted.add(next.stageId);
    remaining.delete(next.stageId);
  }
  const leftover = [...remaining].map((id) => byId.get(id)).toSorted(tiebreak);
  return [...ordered, ...leftover];
};

// ── Per-release scope/stage policy ─────────────────────────────────────────
// Releases ≥2.6.18 add execution policy on the SCOPE block and the STAGE block.
// A resolved `stage.policy` is attached ONLY when at least one of those fields
// is actually present on the resolved blocks, so a 2.3.3-era catalog produces a
// byte-identical plan.
//
// PROVENANCE GATE: the policy is applied ONLY when the library came from a
// verified release closure — callers say so explicitly (`releaseMode: true`, or
// `library.fromRelease` stamped by the loader that resolved the closure), never
// inferred from the presence of a policy field. Inference would let an
// UNPINNED, user-edited SCOPE row in DynamoDB retroactively disable reviewers
// and sensors for a legacy intent (`sensors: off` / `review_cap: none` are
// silent, plan-shaped downgrades). In legacy mode no policy is resolved and no
// policy error is raised.
//
// Review class is a LATTICE: none < advisory < adversarial. The stage declares
// its class, the scope declares a CAP, and the effective class is the minimum —
// a scope may only ever lower a stage's review strength, never raise it.
const REVIEW_CLASS_RANK = Object.freeze({ none: 0, advisory: 1, adversarial: 2 });

const hasAnyKey = (block, keys) => keys.some((key) => block?.[key] != null);

// A scope's `depth` / `testStrategy` as one of the three AI-DLC levels, or null.
// Upstream compares the levels case-insensitively. An unknown value resolves to
// null instead of failing the plan: the level only shapes the prompt, and a plan
// that resolved before these keys existed must still resolve.
const scopeLevel = (value) =>
  DEPTHS.find((level) => level.toLowerCase() === String(value ?? '').toLowerCase()) ?? null;

// How much detail the artifacts carry and how many tests to write. Upstream
// hands both to each stage on its run-stage directive, and the stage bodies tell
// the agent to consult them. Test strategy defaults to depth, as the mapper
// does, for a verbatim overlay row that authors depth alone.
const scopeLevelsFor = (scopeBlock) => ({
  depth: scopeLevel(scopeBlock?.depth),
  testStrategy: scopeLevel(scopeBlock?.testStrategy ?? scopeBlock?.depth),
});

// A block the import analyzer never judged and the promotion guard never held.
// Release catalog blocks carry no tenant — they are the verified closure's own
// rows — and `loadUserOverlay` refuses a SYSTEM pin outright, so a tenant other
// than SYSTEM is exactly the verbatim user-authored overlay row.
const isUserAuthored = (block) => block?.tenantId != null && block.tenantId !== SYSTEM_TENANT;

// Reject an out-of-vocabulary policy value instead of guessing a default: an
// unrecognized value means the release drifted from what this adapter models,
// and running it as "probably the default" is exactly the silent-divergence
// failure the release contract exists to prevent.
const validatePolicyEnums = ({ scopeBlock, stage, stageId, errors }) => {
  let ok = true;
  for (const [owner, key, field, allowed, authoredType, uninterpreted] of POLICY_ENUMS) {
    const block = owner === 'scope' ? scopeBlock : stage;
    const value = block?.[key];
    if (value == null) continue;
    const where = owner === 'scope' ? (scopeBlock?.id ?? 'unknown') : stageId;
    const at = { ...(owner === 'stage' ? { stageId } : {}), ref: field };
    // The parsed TYPE first. A singleton array stringifies to its only element
    // and a quoted boolean to the same text as a real one, so comparing text
    // alone accepts values no consumer can act on: the runtime compares with
    // `===`, so `['strict']` matches no branch and `'true'` is not `true`. The
    // import analyzer checks this for a closure, but a user SCOPE overlay never
    // passes through it — the plan is that block's first and only judge.
    if (typeof value !== authoredType) {
      ok = false;
      errors.push(
        err(
          'policy_enum_invalid',
          `${owner} ${where} declares ${field} as ${Array.isArray(value) ? 'a list' : typeof value}; it must be authored as ${authoredType === 'boolean' ? 'a YAML boolean' : 'text'}`,
          at,
        ),
      );
      continue;
    }
    // A registry enum is a list of authored value TEXT, and one authored value
    // is a YAML boolean (`existing_code: true`), so the comparison is on its
    // text once the type is known to be the authored one.
    if (!allowed.includes(String(value))) {
      ok = false;
      errors.push(
        err(
          'policy_enum_invalid',
          `${owner} ${where} declares ${field} "${value}"; allowed: ${allowed.join(' | ')}`,
          at,
        ),
      );
      continue;
    }
    // Legal, and still not runnable. The ACTIVATION gate below reads the FIELD's
    // handling, so a field with a consumer switches the policy on for every one
    // of its legal values — including a value that consumer implements no branch
    // for, which would then reach runtime as neither of the outcomes it does
    // implement. A RELEASE authoring such a value is held by the promotion
    // guard and stays importable and inspectable; a user overlay row is stored
    // verbatim and meets no guard at all, so this is the only boundary that can
    // refuse it. Fail closed here until the value's interpretation ships.
    if (uninterpreted.includes(String(value)) && isUserAuthored(block)) {
      ok = false;
      errors.push(
        err(
          'policy_value_uninterpreted',
          `${owner} ${where} declares ${field} "${value}"; this platform has no runtime interpretation for it`,
          at,
        ),
      );
    }
  }
  if (stage?.reviewArtifact != null && typeof stage.reviewArtifact !== 'string') {
    ok = false;
    errors.push(
      err('policy_enum_invalid', `stage ${stageId} review_artifact must be an artifact slug`, {
        stageId,
        ref: 'review_artifact',
      }),
    );
  }
  return ok;
};

// The effective per-stage policy. `null` when neither the scope nor the stage
// carries a policy field (the legacy path). `capabilities` is the plan-level
// capability map (see resolveCapabilities): it decides whether a field the
// catalog OMITS gets its release default or stays inert.
//
// `intentSettings` is the per-intent overlay (shared/intent-aidlc-settings.js):
// a plain `{ settingKey: scalar }` map of the OVERRIDES a project member chose
// for THIS intent, already validated against the same registry enums. Precedence
// is intent -> scope -> defaultWhenAbsent, so the human's recorded choice wins
// over a scope default. A value equal to the scope's own default is never
// stored, so an entry here always means a real delta.
const resolveStagePolicy = ({
  scopeBlock,
  stage,
  stageId,
  errors,
  capabilities = {},
  intentSettings = null,
}) => {
  // KNOWN first: every registry-named policy field is type- and enum-checked,
  // whether or not a handler exists for it yet.
  if (
    !hasAnyKey(scopeBlock, SCOPE_POLICY_KEYS) &&
    !hasAnyKey(stage, STAGE_POLICY_KEYS) &&
    !hasAnyKey(intentSettings, SCOPE_POLICY_KEYS)
  )
    return null;
  if (!validatePolicyEnums({ scopeBlock, stage, stageId, errors })) return null;
  // ACTIVATED second: only a field with a consumer may switch the policy on.
  // Otherwise mapping a field for validation alone would hand its neighbours'
  // defaults — and the ensemble topology's enablement gate — to a release whose
  // own setting the platform still drops.
  const scopeHas = hasAnyKey(scopeBlock, SCOPE_RUNTIME_POLICY_KEYS);
  const stageHas = hasAnyKey(stage, STAGE_RUNTIME_POLICY_KEYS);
  const intentHas = hasAnyKey(intentSettings, SCOPE_RUNTIME_POLICY_KEYS);
  if (!scopeHas && !stageHas && !intentHas) return null;

  // One read per setting, in precedence order. `??` and not `||` so an authored
  // `false` project type is a value, not an absence.
  const chosen = (key) => intentSettings?.[key];
  const guardPolicy = chosen('guardPolicy') ?? scopeBlock?.guardPolicy ?? null;
  // ONE effective Guard Policy, resolved new-name-first. `guard_policy` is
  // 2.11's rename of `change_control`, and the two can disagree on a block the
  // mapper never saw: a user SCOPE overlay is stored verbatim
  // (`release-resolver.js` `loadUserOverlay`) and the building-block API keeps
  // both intrinsic attributes, so a forked scope may carry the new name alone or
  // both with different values. Resolving it here, once, is what stops a caller
  // from having to know and synchronize an internal alias — and Guard Policy IS
  // the change-control switch under its 2.11 name, so an intent that chose one
  // chose the other. `off` is translated to "no change control" below, at the
  // single place that consumes it.
  const effectiveGuardPolicy =
    guardPolicy ??
    scopeBlock?.changeControl ??
    defaultWhenAbsent('SCOPE:change_control', capabilities);

  const declaredClass = stage?.reviewClass ?? (stage?.reviewer ? 'adversarial' : 'none');
  const cap = scopeBlock?.reviewCap ?? 'adversarial';
  const reviewClass =
    REVIEW_CLASS_RANK[declaredClass] <= REVIEW_CLASS_RANK[cap] ? declaredClass : cap;
  // A stage-level `summary_confirmation` requirement is bypassed wholesale by a
  // scope that turns the ritual off (2.9.0 SCOPE.summary_confirmation).
  const summaryConfirmation =
    scopeBlock?.summaryConfirmation === 'off' ? 'none' : (stage?.summaryConfirmation ?? 'none');
  const planApprovalSetting = chosen('planApproval') ?? scopeBlock?.planApproval;
  const planApprovalDeclared = planApprovalApplies({ stage, capabilities });
  const existingCode = chosen('existingCode') ?? scopeBlock?.existingCode ?? null;
  return {
    sensorsEnabled: scopeBlock?.sensorsPolicy !== 'off',
    reviewClass,
    reviewArtifact: stage?.reviewArtifact ?? null,
    summaryConfirmation,
    // `change_control` is the one switch whose 'strict' value carries an ACTIVE
    // prompt instruction, so defaulting it whenever any unrelated policy key is
    // present would inject a change-control ritual into a release that never
    // authored one. It stays null unless the scope declares it — OR the catalog
    // proves it has change control at all (some SCOPE authors the field), which
    // is upstream's "absent means strict" rule made version-agnostic.
    // The AUTHORED new-name value, kept so a scope that chose `off` stays
    // distinguishable from one that never had the switch. The chosen value
    // lands here too, so a run that chose `off` stays distinguishable from one
    // that never had the switch without a third value anywhere.
    guardPolicy,
    changeControl: effectiveGuardPolicy === 'off' ? null : (effectiveGuardPolicy ?? null),
    learnings: scopeBlock?.learnings ?? defaultWhenAbsent('SCOPE:learnings', capabilities),
    skeleton: scopeBlock?.skeleton ?? null,
    // Plan Approval is protocol prose plus a PreToolUse guard upstream, not a
    // frontmatter field, so it is keyed on the CATALOG's runtime files and the
    // stage's own declaration instead of on a (field, value) pair.
    // 2.11 lets a scope turn the plan gate off. It withdraws THIS key and
    // nothing else: `humanValidation` is untouched, which is the invariant the
    // plan suite asserts for every scope and stage.
    planApproval: planApprovalSetting !== 'off' && planApprovalDeclared ? 'required' : null,
    // Set ONLY on a stage that would have had the plan gate and lost it, so the
    // gate can say so once, where it mattered, instead of on every gate of the
    // run. Two mutually exclusive, exhaustive cases — exhaustive BECAUSE a
    // stored value equal to the authored default is impossible, so `intent`
    // means the intent really differs from the scope and `scope-default` means
    // the scope really turns the gate off. No actor: a name frozen into a
    // pinned plan is what made a historical default misattributable, and the
    // append-only timeline is attribution's home.
    ...(planApprovalSetting === 'off' && planApprovalDeclared
      ? {
          planApprovalWithheld: {
            source: chosen('planApproval') === 'off' ? 'intent' : 'scope-default',
            scope: scopeBlock?.id ?? null,
          },
        }
      : {}),
    // The project type the scope authors, or the one a member chose for this
    // intent. `true` and `false` are both decisions and reach the prompt
    // distinctly; only absence leaves the classification to the workspace scan.
    existingCode,
    // Where the decided type came from, for the same reason and in the same two
    // cases as `planApprovalWithheld`: the classification stage records a
    // decided type instead of scanning, and has to be able to say why.
    ...(existingCode !== null
      ? {
          existingCodeChoice: {
            source: chosen('existingCode') != null ? 'intent' : 'scope-default',
          },
        }
      : {}),
    // The collaborator switch. `off` withdraws the support roster: the runtime
    // resolves NO ensemble topology, which is its existing single-session
    // contract, so the lead produces every declared output itself. The authored
    // `mode` and `supportAgentRefs` stay on the stage — the filter is a policy
    // effect, not a topology rewrite.
    collaborators: chosen('collaborators') ?? scopeBlock?.collaborators ?? null,
    // The Build-and-Test loop-back is construction-protocol prose upstream, so
    // like Plan Approval it is keyed on the CATALOG rather than on a (field,
    // value) pair. The catalog key says only "this release has a loop-back to
    // reproduce", so the RECOMMENDING stage's own declaration is required too:
    // this policy key is what opens the gate option AND what puts
    // `loopBackRecommended` on the stage agent's `emit_stage_note`, and neither
    // belongs to a stage that merely runs after code generation. The TARGET is
    // still derived from the plan's stage order at the gate (stage-loopback.js).
    loopBack:
      loopBackApplies({ capabilities }) && isLoopBackRecommenderStage(stage)
        ? 'human-offered'
        : null,
    // Construction Autonomy Mode shares the loop-back's protocol module, so it is
    // keyed the same way: the key says only "this release has an autonomy grant to
    // reproduce". WHETHER a given gate is waived depends on the intent's own
    // grant and on the stage's position in the plan, both resolved at the gate
    // (construction-autonomy.js).
    constructionAutonomy: constructionAutonomyApplies({ capabilities }) ? 'native' : null,
  };
};

// Apply the resolved policy to the stage instance: the plan is the ONE place
// the effect is decided, so run-stage never re-derives it from frontmatter.
// Every reviewer, sensor and support persona the policy REMOVES is recorded on
// `effects` so the runtime can emit an audit event instead of the downgrade
// being invisible.
const applyStagePolicy = (instance, policy, effects = null, library = null) => {
  if (!policy) return instance;
  instance.policy = policy;
  const removedSensors = !policy.sensorsEnabled
    ? (instance.sensors ?? []).map((sensor) => sensor.sensorId)
    : [];
  const removedReviewer =
    policy.reviewClass === 'none' ? (instance.reviewer?.reviewerAgent ?? null) : null;
  // `collaborators: off` withdraws the support sessions of a support-bearing
  // stage. The refs stay on the instance (the authored topology is still what
  // the plan document shows); this list is what the withdrawal costs, named so
  // the runtime can say which personas did not review the lead's draft. It is
  // the SAME eligibility question the topology resolver asks — mode, protocol
  // presence and resolvable refs — or the audit would claim a cost on a stage
  // that was already a single session.
  const withdrawnSupportAgents =
    policy.collaborators === 'off' ? supportSessionRefs({ stage: instance, library }) : [];
  if (!policy.sensorsEnabled) instance.sensors = [];
  if (policy.reviewClass === 'none') {
    instance.reviewer = null;
  } else if (instance.reviewer) {
    if (policy.reviewClass === 'advisory') {
      instance.reviewer = { ...instance.reviewer, maxIterations: 1, advisory: true };
    }
    if (policy.reviewArtifact) {
      instance.reviewer = { ...instance.reviewer, artifact: policy.reviewArtifact };
    }
  }
  if (
    effects &&
    (removedSensors.length > 0 || removedReviewer || withdrawnSupportAgents.length > 0)
  ) {
    effects.push({
      stageId: instance.stageId,
      stageInstanceId: instance.stageInstanceId,
      removedReviewer,
      removedSensors,
      ...(withdrawnSupportAgents.length > 0 ? { withdrawnSupportAgents } : {}),
      reviewClass: policy.reviewClass,
    });
  }
  return instance;
};

// `library` is the resolved block bag: { stagesById, agentsById, sensorsById,
// rulesById, artifactsById }. `compiled` (optional) is a prior compileWorkflow
// output whose per-stage rules we can reuse; the dependency graph is always
// recomputed over the IN-SCOPE subset.
const buildExecutionPlan = ({
  workflow,
  scope,
  settings = {},
  library = {},
  compiled = null,
  // Per-intent skip overlay (stage-skip.js): stage ids deselected at intent
  // create, applied ON TOP of the scope projection. Skipped placements never
  // become stage instances, but they stay in the authored workflow for the
  // producer analysis — so their consumers degrade to the designed
  // `scope_absent_consume` / `expectedAbsent` path, never a fatal
  // dangling_consume. Policy violations (ALWAYS / initialization stages) are
  // plan ERRORS: the create endpoint validated them, so a violation here means
  // the snapshot and the pinned workflow disagree — fail loudly.
  skipStageIds = null,
  // Per-intent composed EXECUTE/SKIP grid (see validateComposedGrid above).
  // Replaces the named-scope projection when present; `scope` becomes a
  // provenance label. `skipStageIds` still applies ON TOP of the grid — the
  // grid is the pinned create-time selection, the overlay is the runtime one.
  composedGrid = null,
  // Strict mode (upstream validate-grid --strict, used by in-flight
  // recompose): a starved required input — one whose producer exists in the
  // workflow but not in this projection — is promoted from the advisory
  // scope-shortcut warning to a hard `starved_consume` error. A front-compose
  // dry run stays lenient (stock scopes legitimately shortcut); a mid-run
  // reshape must never park a stage waiting for an input nothing will write.
  strict = false,
  // The STOCK scope a composed grid was built from, when the caller recorded
  // one. A grid's `scope` is a display label (`bugfix-custom`, a composer's
  // proposal name) that names no SCOPE block, so without this the whole
  // per-scope policy — and the settings a member may choose — silently vanished
  // the moment a run was customized. Absent for every selection that names its
  // scope directly, which keeps those plans byte-for-byte unchanged.
  policyScope = null,
  // The per-intent AI-DLC settings a project member recorded on this intent
  // (shared/intent-aidlc-settings.js), as a plain `{ settingKey: scalar }` map
  // of OVERRIDES. They override the pinned scope's defaults for the four 2.11
  // switches and nothing else; `null` is every pre-2.11 intent and is the path
  // that keeps those plans unchanged.
  intentSettings = null,
  // Provenance flag for the release-authored scope/stage policy (see the PROVENANCE GATE
  // note above). `null` defers to `library.fromRelease`.
  releaseMode = null,
  // The capability handlers THIS build implements. `null` uses the registry's own
  // set; an explicit set exists so the capability_unhandled guard can be proven
  // without shipping a deliberately broken registry.
  capabilityHandlers = null,
} = {}) => {
  const errors = [];
  const warnings = [];
  const {
    stagesById = {},
    agentsById = {},
    sensorsById = {},
    rulesById = {},
    artifactsById = {},
    scopesById = {},
    fromRelease = false,
  } = library;
  const policyEnabled = releaseMode ?? fromRelease === true;

  if (!workflow || typeof workflow !== 'object') {
    return {
      valid: false,
      errors: [err('workflow_missing', 'workflow composition is required')],
      warnings,
      plan: null,
    };
  }

  const workflowId = workflow.workflowId ?? workflow.id ?? null;
  const workflowVersion = workflow.workflowVersion ?? workflow.version ?? null;

  // A runnable plan must pin to an immutable, numbered workflow version — never
  // a mutable "latest". A positive integer is the pin.
  if (!Number.isInteger(workflowVersion) || workflowVersion < 1) {
    errors.push(
      err('workflow_version_missing', 'workflow must pin an immutable positive-integer version'),
    );
  }

  // Project the workflow onto the composed grid (when supplied) or the named
  // scope: only EXECUTE placements become stage instances. Cycle/dangling
  // analysis runs over this subset, not the whole authored workflow. With a
  // grid, `scope` is not required to name a workflow scope — it is kept as the
  // provenance label of whatever base the grid was composed from.
  let inScopePlacements;
  if (composedGrid != null) {
    const executeIds = validateComposedGrid(composedGrid, workflow, stagesById, errors);
    if (!executeIds) return { valid: false, errors, warnings, plan: null };
    inScopePlacements = (workflow.placements ?? []).filter((p) => executeIds.has(p.stageId));
  } else {
    // The selected scope must be one the workflow actually offers.
    const scopes = workflowScopes(workflow);
    if (!scope || !scopes.has(scope)) {
      errors.push(
        err('scope_not_found', `scope "${scope}" is not defined in workflow "${workflowId}"`, {
          ref: scope,
        }),
      );
      // Without a resolvable scope there is nothing meaningful to build.
      return { valid: false, errors, warnings, plan: null };
    }
    inScopePlacements = (workflow.placements ?? []).filter((p) => isInScope(p, scope));
  }

  // Per-intent skip overlay: validate each requested skip against the scope
  // projection + the skip policy, then drop the surviving placements. The
  // skipped stages are reported on the plan (`skippedStages`) so the
  // orchestrator can write their SKIPPED rows and the UI can show them.
  const requestedSkips = [...new Set(skipStageIds ?? [])];
  const skippedStages = [];
  const skipSet = new Set();
  for (const stageId of requestedSkips) {
    const placement = inScopePlacements.find((p) => p.stageId === stageId);
    if (!placement) {
      errors.push(
        err(
          'skip_stage_not_in_scope',
          `cannot skip stage "${stageId}": it is not executed in scope "${scope}"`,
          { stageId, ref: stageId },
        ),
      );
      continue;
    }
    const blockReason = stageSkipBlockReason(stagesById[stageId]);
    if (blockReason) {
      errors.push(
        err('skip_not_allowed', `cannot skip stage "${stageId}": ${blockReason}`, {
          stageId,
          ref: stageId,
        }),
      );
      continue;
    }
    skipSet.add(stageId);
    skippedStages.push({
      stageId,
      phase: stagesById[stageId]?.phase ?? null,
      // Deterministic instance id (same namespace rule as live instances) so
      // the SKIPPED audit row lines up with what a later un-skip run resolves.
      stageInstanceId: null, // stamped below once the namespace is known
    });
  }
  const placements = inScopePlacements.filter((p) => !skipSet.has(p.stageId));
  const inScopeIds = new Set(placements.map((p) => p.stageId));

  // A placement wired to EXECUTE in NO scope can never run in ANY run of this
  // workflow — almost always an authoring accident (the composer used to store
  // scopeMembership {} on add; field incident: reverse-engineering silently
  // un-wired for every scope). Non-fatal: an intentionally parked stage stays
  // legal, but the advisory reaches the timeline via the warnings pipeline.
  for (const p of workflow.placements ?? []) {
    const wired = Object.values(p.scopeMembership ?? {}).some((v) => v === 'EXECUTE');
    if (!wired) {
      warnings.push(
        err(
          'zero_scope_placement',
          `stage "${p.stageId}" is not wired to EXECUTE in any scope — it will never run in this workflow`,
          { stageId: p.stageId, ref: p.stageId },
        ),
      );
    }
  }

  // Scope-agnostic producer map over the WHOLE authored workflow (every
  // placement, any scope). This is what tells a deliberate scope shortcut
  // (producer exists, but is SKIP for this scope — upstream's documented
  // "required when in scope" semantics) apart from a genuine authoring bug
  // (no stage anywhere produces the artifact — a typo / missing placement).
  // Optional produces count: an optionally-written artifact still HAS a
  // producer; its runtime absence is the consume edge's concern.
  const workflowProducers = new Set();
  for (const p of workflow.placements ?? []) {
    const st = stagesById[p.stageId];
    for (const artifact of [...(st?.produces ?? []), ...(st?.optionalProduces ?? [])]) {
      workflowProducers.add(artifact);
    }
  }

  // Reuse the authoring graph compiler over the in-scope subset (single source
  // of truth for cycle + dangling detection).
  const graph = compileStageGraph(placements, stagesById, artifactsById);
  if (!graph.acyclic) {
    errors.push(
      err('graph_cycle', `stage dependency cycle: ${graph.cycles.join(' → ')}`, {
        ref: graph.cycles,
      }),
    );
  }

  // A dangling consume (consumed but produced by no in-scope stage) follows the
  // "required when in scope" pattern (upstream stage-definition.md: required
  // means "if the producing stage runs, this consume must be satisfied", never
  // a global existence assertion). Classification:
  //   - optional (required:false) or gated (conditionalOn) → allowed, silent.
  //   - required + unconditional, but SOME stage in the authored workflow
  //     produces it (just not in this scope) → the designed scope-shortcut:
  //     non-fatal `scope_absent_consume` warning; the input is annotated
  //     `expectedAbsent` below so the prompt/sensors treat it as by-design.
  //   - required + unconditional, produced NOWHERE in the workflow → a genuine
  //     authoring bug (typo / missing placement): fatal `dangling_consume`.
  const expectedAbsentByStage = new Map(); // stageId → Set(artifact)
  for (const { stageId, artifact } of graph.danglingConsumes) {
    const input = stageInputs(stagesById[stageId]).find((i) => i.artifact === artifact);
    const allowed = input && (input.required === false || input.conditionalOn != null);
    if (allowed) continue;
    if (workflowProducers.has(artifact)) {
      // Strict mode: a mid-run reshape must not create a stage that parks
      // waiting for an input nothing in the projection will ever write.
      if (strict) {
        errors.push(
          err(
            'starved_consume',
            `stage "${stageId}" requires "${artifact}", whose producer is not selected — the composed projection starves it`,
            { stageId, ref: artifact },
          ),
        );
        continue;
      }
      warnings.push(
        err(
          'scope_absent_consume',
          `stage "${stageId}" consumes "${artifact}", whose producer is not in scope "${scope}" — expected absent (scope shortcut)`,
          { stageId, ref: artifact },
        ),
      );
      if (!expectedAbsentByStage.has(stageId)) expectedAbsentByStage.set(stageId, new Set());
      expectedAbsentByStage.get(stageId).add(artifact);
    } else {
      errors.push(
        err(
          'dangling_consume',
          `stage "${stageId}" consumes "${artifact}", which no stage in the workflow produces`,
          { stageId, ref: artifact },
        ),
      );
    }
  }

  // Per-stage rule resolution: reuse the compiled view when supplied, else run
  // the authoring rule compiler over the in-scope placements.
  const rulesView =
    compiled?.rules ?? compileRules(placements, workflow.ruleRefs ?? [], rulesById, stagesById);

  // Namespace for deterministic instance ids: the execution when known, else the
  // immutable workflow pin.
  const namespace = settings.executionId ?? `${workflowId}@${workflowVersion}`;

  // The SCOPE block backing this run: the source of the per-scope execution
  // policy. A composed grid's own `scope` is a provenance label, so the base
  // scope the caller recorded is what carries the policy; everything else reads
  // its own scope. Only consulted in release mode (PROVENANCE GATE); absent (an
  // older catalog, or a customized run with no recorded base scope) leaves
  // every stage on the legacy path.
  //
  // The recorded base is honoured ONLY on a catalog that authors the per-intent
  // settings. The base exists so a member who customizes the stages keeps the
  // switches the scope offers; a catalog that offers none has no reason to
  // resolve a policy for a customized grid that resolved none before, and
  // honouring it there would change what an existing 2.8.2 or 2.9.0 custom grid
  // runs.
  const settingsAwareCatalog = catalogAuthorsAidlcSettings(scopesById);
  const policyScopeId = (settingsAwareCatalog ? policyScope : null) ?? scope;
  const scopeBlock = policyEnabled && policyScopeId ? (scopesById[policyScopeId] ?? null) : null;
  const authoredAidlcSettings = scopeAidlcSettings(scopeBlock);
  const policyEffects = [];
  // Resolved ONCE per plan (release mode only): the version-agnostic capability
  // tests over this catalog. Recorded on the plan below so the runtime consumes
  // the answer instead of re-deriving it — and so nothing downstream ever reads
  // a version string. Empty on every legacy plan, which keeps the plan document
  // shape-stable.
  const capabilities = policyEnabled ? resolveCapabilities(library) : {};
  for (const key of unhandledCapabilities({
    capabilities,
    ...(capabilityHandlers ? { handlers: capabilityHandlers } : {}),
  })) {
    errors.push(
      err(
        'capability_unhandled',
        `release capability "${key}" is resolved by this catalog but no runtime handler in this build implements it`,
        { ref: key },
      ),
    );
  }

  // Stamp deterministic instance ids on the overlay-skipped stages so their
  // SKIPPED audit rows use the exact id a later un-skip run resolves to.
  for (const s of skippedStages) {
    s.stageInstanceId = stageInstanceId(namespace, s.stageId);
  }

  const stages = placements
    .map((placement) => {
      const stageId = placement.stageId;
      const stage = stagesById[stageId];
      if (!stage) {
        errors.push(
          err('unresolved_stage', `placement "${stageId}" does not resolve to a stage block`, {
            stageId,
            ref: stageId,
          }),
        );
        return null;
      }
      const stageVersion = stage.version ?? null;
      if (stageVersion == null) {
        errors.push(
          err('unresolved_stage', `stage "${stageId}" resolves to no block version`, {
            stageId,
            ref: stageId,
          }),
        );
      }

      // Lead + support agents must resolve — except reserved built-in refs
      // (e.g. "orchestrator" = the conductor itself, which has no AGENT block).
      const agentRef = stage.leadAgent ?? null;
      const supportAgentRefs = stage.supportAgents ?? [];
      for (const ref of [agentRef, ...supportAgentRefs].filter(Boolean)) {
        if (!RESERVED_AGENT_REFS.has(ref) && !agentsById[ref]) {
          errors.push(
            err('unresolved_agent', `stage "${stageId}" references unknown agent "${ref}"`, {
              stageId,
              ref,
            }),
          );
        }
      }

      const sensors = resolveSensors(stage, stageId, sensorsById, errors, {
        policyEnabled,
        recordTimestampExempt: policyEnabled && recordSensorsCoverRunRecords(sensorsById),
      });
      const reviewer = resolveReviewer(stage, stageId, agentsById, errors);

      // Dependencies: every in-scope stage that must run before this one — the
      // union of data producers, `requires`, and `blocksOn`, read off the
      // in-scope graph edges (which already exclude out-of-scope stages).
      const dependencyStageIds = [
        ...new Set(graph.edges.filter((e) => e.to === stageId).map((e) => e.from)),
      ].filter((id) => inScopeIds.has(id));

      // Input artifacts, annotated with the in-scope stages that produce each.
      // `expectedAbsent` marks a required input whose producer exists in the
      // workflow but is out of scope (the scope-shortcut warning above): the
      // artifact will NOT exist at runtime and downstream consumers (prompt
      // rendering, sensors) must treat its absence as by-design, never invent
      // it. Mirrors upstream PR #482's `consumes_absent` / `expected: true`.
      const inputArtifacts = stageInputs(stage).map((i) => ({
        artifact: i.artifact,
        required: i.required,
        conditionalOn: i.conditionalOn,
        ...(expectedAbsentByStage.get(stageId)?.has(i.artifact) ? { expectedAbsent: true } : {}),
        producedBy: [
          ...new Set(
            graph.edges
              .filter((e) => e.kind === 'data' && e.to === stageId && e.artifact === i.artifact)
              .map((e) => e.from),
          ),
        ],
      }));

      // Output contract: required produces first, then `optionalProduces`
      // flagged `optional: true` — the runtime resolves paths for BOTH (the
      // agent may write an optional artifact) but the completion/coverage
      // check only demands the required ones.
      const outputArtifacts = [
        ...(stage.produces ?? []).map((artifact) => ({
          artifact,
          terminal: artifactsById[artifact] ? Boolean(artifactsById[artifact].terminal) : null,
        })),
        ...(stage.optionalProduces ?? []).map((artifact) => ({
          artifact,
          terminal: artifactsById[artifact] ? Boolean(artifactsById[artifact].terminal) : null,
          optional: true,
        })),
      ];

      const instance = {
        stageInstanceId: stageInstanceId(namespace, stageId),
        stageId,
        stageVersion,
        stageTenant: placement.stageTenant ?? null,
        pinnedVersion: placement.pinnedVersion ?? null,
        ...(placement.permissions != null ? { permissions: placement.permissions } : {}),
        phase: stage.phase ?? null,
        order: placement.order ?? 0,
        mode: stage.mode ?? 'inline',
        agentRef,
        supportAgentRefs,
        dependencyStageIds,
        inputArtifacts,
        outputArtifacts,
        rules: rulesView.perStage?.[stageId] ?? { universal: [], phase: [] },
        sensors,
        reviewer,
        // V2 gates every non-initialization stage on human approval; the mapper
        // already encodes this as the flat humanValidation field.
        humanValidation: stage.humanValidation ?? 'none',
        // Fan-out marker (upstream `for_each`) + execution policy (ALWAYS /
        // CONDITIONAL — per-unit skippability, docs/v2-parallel.md A2 rule 7).
        // `parallelSection` is stamped after the topological sort below.
        // `forEachDegraded` flips true when the stage's section is degraded to
        // once-per-workflow because the unit-DAG producer is out of scope.
        forEach: stage.forEach ?? null,
        execution: stage.execution ?? null,
        // Unit-kind narrowing (V2 ≥2.2.18): artifact → the unit kinds it
        // applies to. Per-unit dispatch prunes non-matching artifacts from
        // both the directive's produce paths and the coverage set; null means
        // every artifact applies to every unit.
        producesKinds: stage.producesKinds ?? null,
        parallelSection: null,
        forEachDegraded: false,
      };

      // `agent-team` is the one known-but-unrunnable mode. Flag, don't crash.
      if (!(policyEnabled ? RELEASE_RUNNABLE_MODES : RUNNABLE_MODES).includes(instance.mode)) {
        instance.notImplemented = true;
        instance.runtimeError = 'not_implemented';
      }
      const policy = policyEnabled
        ? resolveStagePolicy({ scopeBlock, stage, stageId, errors, capabilities, intentSettings })
        : null;
      // Beside the policy, not in it: the gateway grant pins a digest of
      // `stage.policy`, and the orchestrator and an older runtime image must keep
      // computing the same one. Only a stage with a policy carries the levels, so
      // a plan without one stays unchanged.
      if (policy) instance.scopeLevels = scopeLevelsFor(scopeBlock);
      return applyStagePolicy(instance, policy, policyEffects, library);
    })
    .filter(Boolean);

  // Final run order is a dependency-respecting linearization, NOT raw `order`.
  // The orchestrator executes stages in this exact sequence with no run-time
  // re-sort, so a stage must never precede one it depends on. The seed builds a
  // topological `order` for the default workflow, but a forked/edited workflow
  // can carry a hand-authored `order` that violates its dependency edges — this
  // is the last gate before execution, so we enforce the invariant here for
  // EVERY workflow. `dependencyStageIds` (already resolved above from the
  // in-scope graph: data producers + requires + blocksOn) are the edges; the
  // authored `order` (then stageId) is the tiebreak among ready stages, so the
  // linearization stays as close to the authored intent as the dependencies
  // allow. A cycle (already flagged `graph_cycle` above) leaves stages stuck;
  // we append them in tiebreak order so the plan document is still complete.
  const orderedStages = topologicalRunOrder(stages);

  // ── Parallel sections (docs/v2-parallel.md A2) ────────────────────────────
  // A section is a maximal contiguous run (w.r.t. the topological run order
  // above) of `forEach: unit-of-work` stages. Sections are 1-based (`s<k>` in
  // branch/session naming). Detection is purely structural — no stage names —
  // so forked workflows get identical semantics. Two validations:
  //   unsupported_for_each — a forEach value the engine cannot schedule; fail
  //     loudly rather than run the stage once and break its own contract.
  //   no_unit_dag_producer — every section needs an in-scope stage EARLIER in
  //     the run order producing `unit-of-work-dependency` (the scheduling
  //     truth); mirrors upstream's Doctor rule, same style as dangling_consume.
  //     Like dangling_consume, this follows the "required when in scope"
  //     split: a producer that exists in the authored workflow but is SKIP for
  //     this scope DEGRADES the section (its stages run once per workflow —
  //     upstream's linear-walk behavior for lean scopes) with a
  //     `scope_absent_unit_dag` warning; only a producer that exists NOWHERE
  //     stays fatal.
  const sections = [];
  {
    const producesUnitDag = (s) =>
      (s.outputArtifacts ?? []).some((o) => (o.artifact ?? o) === UNIT_DAG_ARTIFACT);
    // Scope-agnostic: does any once-per-workflow placement in the authored
    // workflow produce the unit DAG? Same qualifier as the in-scope gate (a
    // forEach producer can never gate a fan-out — not even its own), applied
    // workflow-wide to tell a scope shortcut from a genuine authoring gap.
    // The in-scope variant tells an ORDERING bug (producer in scope but after
    // the section — stays fatal) apart from the out-of-scope shortcut.
    const unitDagProducerPlacements = (workflow.placements ?? []).filter((p) => {
      const st = stagesById[p.stageId];
      return st && st.forEach !== UNIT_FOR_EACH && (st.produces ?? []).includes(UNIT_DAG_ARTIFACT);
    });
    const workflowHasUnitDagProducer = unitDagProducerPlacements.length > 0;
    const inScopeHasUnitDagProducer = unitDagProducerPlacements.some((p) =>
      inScopeIds.has(p.stageId),
    );
    let dagProducerSeen = false;
    let current = null;
    for (const s of orderedStages) {
      if (s.forEach != null && s.forEach !== UNIT_FOR_EACH) {
        errors.push(
          err(
            'unsupported_for_each',
            `stage "${s.stageId}" declares forEach "${s.forEach}"; only "${UNIT_FOR_EACH}" is schedulable`,
            { stageId: s.stageId, ref: s.forEach },
          ),
        );
      }
      if (s.forEach === UNIT_FOR_EACH) {
        if (!current) {
          current = {
            index: sections.length + 1,
            stageIds: [],
            hasUnitDagProducer: dagProducerSeen,
          };
          sections.push(current);
        }
        s.parallelSection = current.index;
        current.stageIds.push(s.stageId);
      } else {
        current = null;
      }
      // A producer inside a section could not gate its own section's fan-out,
      // so only non-forEach producers count — checked after section membership.
      if (s.forEach !== UNIT_FOR_EACH && producesUnitDag(s)) dagProducerSeen = true;
    }
    const degradedIndexes = new Set();
    for (const section of sections) {
      if (!section.hasUnitDagProducer) {
        // Degrade ONLY when the producer is genuinely out of scope (the lean-
        // scope shortcut). A producer that IS in scope but sits after the
        // section (an ordering bug) — or exists nowhere — stays fatal.
        if (workflowHasUnitDagProducer && !inScopeHasUnitDagProducer) {
          warnings.push(
            err(
              'scope_absent_unit_dag',
              `parallel section ${section.index} (${section.stageIds.join(', ')}) has no in-scope producer of "${UNIT_DAG_ARTIFACT}"; its stages run once per workflow (degraded)`,
              { ref: section.stageIds },
            ),
          );
          degradedIndexes.add(section.index);
        } else {
          errors.push(
            err(
              'no_unit_dag_producer',
              `parallel section ${section.index} (${section.stageIds.join(', ')}) has no in-scope upstream stage producing "${UNIT_DAG_ARTIFACT}"`,
              { ref: section.stageIds },
            ),
          );
        }
      }
      delete section.hasUnitDagProducer;
    }
    // Degrade: clear the section stamp so planSegments routes these stages
    // through the plain once-per-workflow loop, and mark each instance so the
    // runtime's unit-lane invariants (run-stage's unit_required) stand down.
    if (degradedIndexes.size > 0) {
      for (const s of orderedStages) {
        if (s.parallelSection != null && degradedIndexes.has(s.parallelSection)) {
          s.parallelSection = null;
          s.forEachDegraded = true;
        }
      }
      for (let i = sections.length - 1; i >= 0; i -= 1) {
        if (degradedIndexes.has(sections[i].index)) sections.splice(i, 1);
      }
    }
  }

  // Authored placements the scope projection dropped (SKIP or un-wired) — the
  // rewind endpoint uses this to tell "stage exists but is out of scope for
  // this run" (409, actionable) apart from a genuinely unknown stage id (400).
  // Intent-level skips are reported separately (`skippedStages`): they are
  // deliberately skipped for THIS run, not scope-excluded — un-skipping is a
  // rewind concern, not a composer-wiring one.
  const outOfScopeStageIds = (workflow.placements ?? [])
    .map((p) => p.stageId)
    .filter((id) => !inScopeIds.has(id) && !skipSet.has(id));

  const plan = {
    ...(workflow.cedarPolicies != null ? { cedarPolicies: workflow.cedarPolicies } : {}),
    workflowId,
    workflowVersion,
    scope: scope ?? (composedGrid != null ? 'composed' : null),
    // True when this plan was projected from a per-intent composed grid rather
    // than a named workflow scope — consumers that reason about scope
    // membership (rewind, previews) must consult the grid, not the scope name.
    composed: composedGrid != null,
    namespace,
    stages: orderedStages,
    sections,
    outOfScopeStageIds,
    // Per-intent skip overlay applied to this plan (empty when none): the
    // orchestrator writes one SKIPPED row per entry at run start.
    skippedStages,
    // Reviewer/sensor removals the release scope policy performed, so the
    // runtime can emit a `v2.policy.applied` audit event. Empty (and therefore
    // shape-stable) on every legacy plan.
    ...(policyEffects.length > 0 ? { policyEffects } : {}),
    // The per-intent AI-DLC settings this scope AUTHORS, with the authored
    // value. The draft API offers a member exactly these and drops a setting
    // the pinned release never had; the compose UI renders its rows from them.
    // Absent when the scope authors none, so the plan document of a release
    // without the 2.11 switches is unchanged.
    ...(Object.keys(authoredAidlcSettings).length > 0
      ? { aidlcSettingsAuthored: authoredAidlcSettings }
      : {}),
    // Capabilities this pinned catalog proves it has (registry keys). Absent on
    // every legacy plan, so the plan document's shape is unchanged for an
    // unpinned or 2.3.3-era run.
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    // Exact run-shape counts (upstream validate-grid `summary`, 2.2.12): the
    // scope-confirmation UI reads these VERBATIM instead of re-deriving them —
    // "N of T stages, G approval gates" plus the per-unit fan-out clause. T is
    // every authored placement (executed + scope-excluded + intent-skipped);
    // gates are the human-validation stages that will actually run; perUnit
    // counts the stages that fan out per unit of work (degraded ones run once
    // and are not counted).
    summary: {
      executedStages: orderedStages.length,
      totalStages: orderedStages.length + outOfScopeStageIds.length + skippedStages.length,
      approvalGates: orderedStages.filter((s) => s.humanValidation === 'required').length,
      perUnitStages: orderedStages.filter((s) => s.forEach === UNIT_FOR_EACH && !s.forEachDegraded)
        .length,
      skippedStages: skippedStages.length,
      outOfScopeStages: outOfScopeStageIds.length,
    },
  };
  // Beside the plan, never inside it: the plan document's shape stays exactly
  // what it was, and a caller that has to decide what to do with a recorded
  // base scope (the draft API, validate-grid) reads the catalog's answer from
  // the resolution it already paid for instead of re-deriving it.
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    plan,
    ...(settingsAwareCatalog ? { aidlcSettingsAware: true } : {}),
  };
};

// Split an ordered plan-stage list into an alternating sequence of segments the
// orchestrator walks: `{ kind: 'stages', stages }` (once-per-workflow, run as
// today) and `{ kind: 'section', index, stages }` (a parallel section — fan-out
// over the execution's unit plan; WP4 runs its lanes sequentially, WP5 in
// parallel). Pure + deterministic; consumes the `parallelSection` stamps.
const planSegments = (stages) => {
  const segments = [];
  for (const s of stages ?? []) {
    const last = segments[segments.length - 1];
    if (s.parallelSection != null) {
      if (last?.kind === 'section' && last.index === s.parallelSection) last.stages.push(s);
      else segments.push({ kind: 'section', index: s.parallelSection, stages: [s] });
    } else {
      if (last?.kind === 'stages') last.stages.push(s);
      else segments.push({ kind: 'stages', stages: [s] });
    }
  }
  return segments;
};

export {
  buildExecutionPlan,
  catalogAuthorsAidlcSettings,
  planSegments,
  stageInstanceId,
  workflowScopes,
  resolveStagePolicy,
  RUNNABLE_MODES,
  REVIEW_CLASS_RANK,
  UNIT_FOR_EACH,
  UNIT_DAG_ARTIFACT,
};
export default {
  buildExecutionPlan,
  catalogAuthorsAidlcSettings,
  planSegments,
  stageInstanceId,
  workflowScopes,
  resolveStagePolicy,
  RUNNABLE_MODES,
  REVIEW_CLASS_RANK,
  UNIT_FOR_EACH,
  UNIT_DAG_ARTIFACT,
};
