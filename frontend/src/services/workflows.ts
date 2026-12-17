import { api, type ApiGetOptions } from './api';
import type { BusinessRole } from './projects';
import { afterWrite } from '../lib/afterWrite';
import { qk } from '../lib/queryKeys';

// Workflows — the composition roots that reference and arrange library blocks.
// A workflow has a phase tree (define-your-own, nestable, inline) and stage
// placements (the workflow × stage join). Mirrors lambda/workflows.

export interface WorkflowSummary {
  id: string;
  workflowId: string;
  name: string;
  objective: string;
  cedarPolicies?: string | null;
  owner: string;
  basedOn: string | null;
  defaultScope: string | null;
  status: string;
  version: number;
  readOnly: boolean;
  authoringSupported?: boolean;
  createdAt: string;
  updatedAt: string;
}

// A node in the phase tree, defined inline (no library reference). Ordering and
// nesting are encoded in `path` (e.g. "01", "01.02"); `parentPath`/`order` are
// derived from it server-side.
export interface PhaseNode {
  phaseId: string;
  name: string;
  kind: string;
  path: string;
  parentPath: string | null;
  order: number;
}

// A node as posted to PUT /phases — only phaseId + path are required.
export interface PhaseNodeInput {
  phaseId: string;
  path: string;
  name?: string;
  kind?: string;
}

export interface StagePermissions {
  decisionMakerRoles: string[];
  contributorRoles: string[];
  automatic?: boolean;
}

export interface Placement {
  stageId: string;
  stageTenant: string;
  pinnedVersion: number | string | null;
  phasePath: string | null;
  order: number;
  scopeMembership: Record<string, 'EXECUTE' | 'SKIP'>;
  permissions?: StagePermissions | null;
}

export interface PlacementInput {
  stageId: string;
  stageTenant?: string;
  pinnedVersion?: number | string | null;
  phasePath?: string | null;
  order?: number;
  scopeMembership?: Record<string, 'EXECUTE' | 'SKIP'>;
  permissions?: StagePermissions | null;
}

export interface ScopeRef {
  scopeId: string;
  scopeTenant: string;
}

// A rule layered into the workflow. `layer` is V2's resolution chain
// (org → team → team-learnings → project → project-learnings → phase → stage);
// the compiler resolves which stages it applies to (universal layers — incl. the
// two learnings tiers — everywhere, phase rules by matching phase). The
// learnings tiers are accrued by the runtime learning loop and ship empty.
export type RuleLayer =
  | 'org'
  | 'team'
  | 'team-learnings'
  | 'project'
  | 'project-learnings'
  | 'phase'
  | 'stage';

export interface RuleRef {
  ruleId: string;
  layer: RuleLayer;
  ruleTenant: string;
}

// The full composition returned by GET /workflows/{id}.
export interface Workflow extends WorkflowSummary {
  businessRoles?: BusinessRole[];
  /** Whether default mappings or a saved responsibilities policy still need initialization. */
  needsDefaultResponsibilities?: boolean;
  phases: PhaseNode[];
  placements: Placement[];
  scopeRefs: ScopeRef[];
  ruleRefs: RuleRef[];
}

export type AutonomyLevel = 'self-halting' | 'mixed' | 'human-gated';

// The derived views returned by GET /workflows/{id}/compiled.
export interface CompiledWorkflow {
  phases?: PhaseNode[];
  // Set when the view was compiled over that release's library (?libraryRelease=).
  libraryRelease?: string;
  scopeGrid: Record<string, Record<string, 'EXECUTE' | 'SKIP'>>;
  autonomy: {
    perStage: Record<string, AutonomyLevel>;
    rollup: { selfHalting: number; mixed: number; humanGated: number; total: number };
  };
  graph: {
    nodes: {
      stageId: string;
      phasePath: string | null;
      order: number;
      forEach?: string | null;
      execution?: string | null;
      // stageSkipBlockReason (null = skippable); recompose enforces it only
      // when the run's stage skipping is off.
      skipBlockReason?: string | null;
      branch?: { forEach: string; supported: boolean; section: number | null } | null;
      section?: number | null;
    }[];
    edges: { from: string; to: string; artifact?: string; kind: 'data' | 'requires' | 'blocks' }[];
    cycles: string[];
    danglingConsumes: { stageId: string; artifact: string }[];
    // `terminal` tags a deliberate end-of-flow output (registered terminal
    // artifact) vs a genuine unwired producer; null when no registry was used.
    orphanProduces: { artifact: string; producedBy: string[]; terminal: boolean | null }[];
    unknownArtifacts: { artifact: string; stageId: string; role: 'produces' | 'consumes' }[];
    acyclic: boolean;
  };
  rules: {
    universal: { ruleId: string; layer: RuleLayer }[];
    phaseRules: Record<string, string[]>;
    pairings: { ruleId: string; sensor: string }[];
    perStage: Record<string, { universal: string[]; phase: string[] }>;
    unresolved: string[];
    // Refs whose block exists but that no run applies. Absent from older backends.
    inapplicable?: RuleInapplicable[];
    // Phase rules whose phase no placed stage has, so no run loads them yet.
    unplaced?: RuleUnplaced[];
  };
}

// A phase rule that applies, but to a phase no stage of the workflow is placed in.
export interface RuleUnplaced {
  ruleId: string;
  layer: RuleLayer;
  phase: string;
}

// A ref that resolves to a rule runs never load, and why (shared/compile.js).
export interface RuleInapplicable {
  ruleId: string;
  layer: RuleLayer;
  reason: 'stage_layer' | 'layer_unset' | 'phase_unset' | 'layer_unsupported';
}

export interface ExecutionPreviewIssue {
  code: string;
  message: string;
  stageId?: string;
  ref?: unknown;
}

export interface ExecutionPreview {
  // Set when the preview resolved over that release's library (?libraryRelease=).
  libraryRelease?: string;
  valid: boolean;
  errors: ExecutionPreviewIssue[];
  warnings: ExecutionPreviewIssue[];
  plan: {
    workflowId: string;
    workflowVersion: number;
    scope: string;
    // True when the plan was projected from a composed EXECUTE/SKIP grid
    // rather than a named scope (scope is then just the provenance label).
    composed?: boolean;
    namespace: string;
    sections: { index: number; stageIds: string[] }[];
    outOfScopeStageIds: string[];
    // Per-intent skip overlay applied to this preview (empty when none).
    skippedStages?: { stageId: string; phase: string | null; stageInstanceId: string }[];
    // The AI-DLC settings the previewed scope AUTHORS, with the authored value.
    // Absent for a release that has none, which is what hides the settings
    // chooser entirely for an unpinned or pre-2.11 intent.
    aidlcSettingsAuthored?: Record<string, string | boolean> | null;
    // Exact run-shape counts (upstream validate-grid `summary`, 2.2.12) — the
    // scope-confirmation UI renders these verbatim ("N of T stages, G approval
    // gates" + per-unit fan-out clause) instead of re-deriving them.
    summary?: {
      executedStages: number;
      totalStages: number;
      approvalGates: number;
      perUnitStages: number;
      skippedStages: number;
      outOfScopeStages: number;
    };
    stages: {
      stageId: string;
      phase?: string | null;
      forEach?: string | null;
      execution?: string | null;
      humanValidation?: string | null;
      parallelSection?: number | null;
      forEachDegraded?: boolean;
      inputArtifacts?: { artifact: string; producedBy?: string[]; expectedAbsent?: boolean }[];
      outputArtifacts?: { artifact: string; terminal?: boolean | null }[];
    }[];
  } | null;
}

export interface CreateWorkflowInput {
  id: string;
  name: string;
  objective?: string;
  basedOn?: string;
  defaultScope?: string;
}

export interface UpdateWorkflowInput {
  applyDefaultPermissions?: boolean;
  name?: string;
  objective?: string;
  defaultScope?: string;
  status?: string;
}

export interface ExistingIntentContext {
  projectId: string;
  intentId: string;
}

const setReleaseParams = (
  params: URLSearchParams,
  release: string | null | undefined,
  releaseImporterRevision: number | null | undefined,
) => {
  if (!release) return;
  params.set('release', release);
  if (releaseImporterRevision != null) {
    params.set('releaseImporterRevision', String(releaseImporterRevision));
  }
};

// `libraryRelease` (issue #607) previews the LIVE workflow over that release's
// library, the way an intent created now and pinned to it would resolve it:
// the closure replaces the SYSTEM rows and the user library overlays it. The
// composer passes the stable release so a custom stage naming a release-only
// agent checks clean. It cannot be combined with `release`.
const setLibraryReleaseParam = (params: URLSearchParams, libraryRelease?: string | null) => {
  if (libraryRelease) params.set('libraryRelease', libraryRelease);
};

const setIntentParams = (params: URLSearchParams, intent?: ExistingIntentContext) => {
  if (!intent) return;
  params.set('projectId', intent.projectId);
  params.set('intentId', intent.intentId);
};

// Unpinned compiled views (qk.compiled with no version) follow the live draft,
// so every workflow write drops that workflow's cached views (detail, compiled,
// phases) and the list, whose summaries carry name, status and updatedAt.
const workflowWrite = <T>(id: string, request: Promise<T>): Promise<T> =>
  afterWrite(request, ['workflow', id], qk.workflows());

export const workflowsService = {
  // Raw reads: cached callers go through lib/authoringQueries.ts, which uses
  // these as fetchers (a cached read here would deadlock a same-key fetcher).
  list: (options?: ApiGetOptions) =>
    api.get<{ workflows: WorkflowSummary[]; authoringSupported?: boolean }>('/workflows', options),
  get: (id: string, version?: number, options?: ApiGetOptions) =>
    api.get<Workflow>(`/workflows/${id}${version ? `?version=${version}` : ''}`, options),
  create: (input: CreateWorkflowInput) =>
    workflowWrite(input.id, api.post<WorkflowSummary>('/workflows', input)),
  update: (id: string, input: UpdateWorkflowInput) =>
    workflowWrite(id, api.put<WorkflowSummary>(`/workflows/${id}`, input)),
  delete: (id: string) => workflowWrite(id, api.delete(`/workflows/${id}`)),

  // Whole-tree replace — send the full ordered, nestable node list.
  putPhases: (id: string, phases: PhaseNodeInput[]) =>
    workflowWrite(id, api.put<Workflow>(`/workflows/${id}/phases`, { phases })),

  addPlacement: (id: string, input: PlacementInput) =>
    workflowWrite(id, api.post<Placement>(`/workflows/${id}/placements`, input)),
  updatePlacement: (id: string, stageId: string, input: Partial<PlacementInput>) =>
    workflowWrite(id, api.put<Placement>(`/workflows/${id}/placements/${stageId}`, input)),
  removePlacement: (id: string, stageId: string) =>
    workflowWrite(id, api.delete(`/workflows/${id}/placements/${stageId}`)),

  addScopeRef: (id: string, scopeId: string, scopeTenant?: string) =>
    workflowWrite(id, api.post<ScopeRef>(`/workflows/${id}/scopes`, { scopeId, scopeTenant })),
  removeScopeRef: (id: string, scopeId: string) =>
    workflowWrite(id, api.delete(`/workflows/${id}/scopes/${scopeId}`)),
  putScopeMembership: (id: string, scopeId: string, stageIds: string[], scopeTenant?: string) =>
    workflowWrite(
      id,
      api.put<Workflow>(`/workflows/${id}/scopes/${scopeId}/membership`, {
        stageIds,
        scopeTenant,
      }),
    ),

  // `libraryRelease` checks the rule against that release's library, the one
  // the composer previews and new intents run (see `compiled`).
  addRuleRef: (
    id: string,
    ruleId: string,
    layer: RuleLayer,
    ruleTenant?: string,
    libraryRelease?: string | null,
  ) => {
    const params = new URLSearchParams();
    setLibraryReleaseParam(params, libraryRelease);
    const qs = params.toString();
    return workflowWrite(
      id,
      api.post<RuleRef>(`/workflows/${id}/rules${qs ? `?${qs}` : ''}`, {
        ruleId,
        layer,
        ruleTenant,
      }),
    );
  },
  removeRuleRef: (id: string, layer: RuleLayer, ruleId: string) =>
    workflowWrite(id, api.delete(`/workflows/${id}/rules/${layer}/${ruleId}`)),

  // The derived scope-grid + autonomy + stage-graph for this workflow.
  //
  // `release` (issue #482) compiles the view from that AI-DLC release's
  // immutable closure instead of the live SYSTEM rows. A release-pinned intent
  // MUST pass it: without it the page shows the scopes and stage grid of
  // whatever methodology is currently seeded, not the ones the intent runs. The
  // release response also carries the workflow's `phases`, so a pinned caller
  // needs no second request.
  //
  // `releaseImporterRevision` names WHICH of the release's closures to compile:
  // an intent pinned before an admin upgraded the release's closure still runs
  // its original one, so it must pass its pin's importer revision. Omitted, the
  // record's current closure is used.
  compiled: (
    id: string,
    version?: number,
    release?: string | null,
    releaseImporterRevision?: number | null,
    intent?: ExistingIntentContext,
    libraryRelease?: string | null,
    options?: ApiGetOptions,
  ) => {
    const params = new URLSearchParams();
    if (version) params.set('version', String(version));
    setReleaseParams(params, release, releaseImporterRevision);
    setIntentParams(params, intent);
    setLibraryReleaseParam(params, libraryRelease);
    const qs = params.toString();
    const path = `/workflows/${id}/compiled${qs ? `?${qs}` : ''}`;
    return options
      ? api.get<CompiledWorkflow & { phases?: PhaseNode[] }>(path, options)
      : api.get<CompiledWorkflow & { phases?: PhaseNode[] }>(path);
  },
  executionPreview: (
    id: string,
    scope: string,
    version?: number,
    skipStageIds?: string[],
    release?: string | null,
    releaseImporterRevision?: number | null,
    intent?: ExistingIntentContext,
    libraryRelease?: string | null,
  ) => {
    const params = new URLSearchParams({ scope });
    if (version) params.set('version', String(version));
    // Dry-run a per-intent stage deselection: the preview applies the skip
    // overlay and returns the resulting warnings (expected-absent inputs,
    // degraded sections) before any intent exists.
    if (skipStageIds?.length) params.set('skip', skipStageIds.join(','));
    setReleaseParams(params, release, releaseImporterRevision);
    setIntentParams(params, intent);
    setLibraryReleaseParam(params, libraryRelease);
    return api.get<ExecutionPreview>(`/workflows/${id}/execution-preview?${params.toString()}`);
  },
  // Dry-run a composed EXECUTE/SKIP grid (POST — a grid over 30+ stages does
  // not fit a query string; read-only despite the verb). Returns the same
  // shape as the execution preview; `strict` promotes starved required inputs
  // to errors (the in-flight recompose rule).
  validateGrid: (
    id: string,
    input: {
      composedGrid: Record<string, 'EXECUTE' | 'SKIP'>;
      scope?: string;
      // The stock scope the grid was built from, so the preview resolves the
      // same policy and settings context the save and the run will.
      policyScope?: string;
      skipStageIds?: string[];
      strict?: boolean;
      version?: number;
      release?: string | null;
      releaseImporterRevision?: number | null;
      libraryRelease?: string | null;
      projectId?: string;
      intentId?: string;
    },
  ) => {
    const {
      version,
      release,
      releaseImporterRevision,
      libraryRelease,
      projectId,
      intentId,
      ...body
    } = input;
    const params = new URLSearchParams();
    if (version) params.set('version', String(version));
    setReleaseParams(params, release, releaseImporterRevision);
    setLibraryReleaseParam(params, libraryRelease);
    if (projectId && intentId) setIntentParams(params, { projectId, intentId });
    const qs = params.toString();
    return api.post<ExecutionPreview>(`/workflows/${id}/validate-grid${qs ? `?${qs}` : ''}`, body);
  },
};
