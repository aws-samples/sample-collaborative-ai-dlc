// One source of truth for the numbers a workflow page shows about a plan (the
// status sentence, the scope panel, Validate) and for turning the engine's
// plan issues into sentences. Counts are taken over the
// stages shown on the board — placed, non-initialization — so every surface
// shares one denominator.

import type {
  ExecutionPreview,
  ExecutionPreviewIssue,
  PhaseNode,
  Placement,
} from '@/services/workflows';
import { displayStageName, humanizeSlug } from './displayNames';

export interface PlanSummary {
  /** Stages placed in the workflow and shown on the board (the denominator). */
  stagesPlaced: number;
  /** Of those, the stages the checked scope runs; null until a plan exists. */
  stagesInScope: number | null;
  errors: number;
  warnings: number;
  /** Inputs a stage in scope needs that nothing in the plan produces. */
  missingInputs: number;
}

const INITIALIZATION = 'initialization';

/**
 * The placements the board shows: initialization stages are hidden whether
 * they sit on the initialization phase or are typed as such in the library.
 * Same rule as the composer's lanes and stage numbering.
 */
export function countedPlacements(
  placements: readonly Placement[],
  phases: readonly PhaseNode[] = [],
  stagesById: Record<string, Record<string, unknown> | undefined> = {},
): Placement[] {
  const initializationPaths = new Set(
    phases.filter((phase) => phase.phaseId === INITIALIZATION).map((phase) => phase.path),
  );
  return placements.filter(
    (placement) =>
      !initializationPaths.has(placement.phasePath ?? '') &&
      stagesById[placement.stageId]?.phase !== INITIALIZATION,
  );
}

const MISSING_INPUT_CODES = new Set([
  'dangling_consume',
  'scope_absent_consume',
  'starved_consume',
]);

export function planSummary(
  preview: ExecutionPreview | null | undefined,
  placements: readonly Placement[],
): PlanSummary {
  const placed = new Set(placements.map((placement) => placement.stageId));
  const plan = preview?.plan ?? null;
  const stagesInScope = plan
    ? new Set(plan.stages.map((stage) => stage.stageId).filter((id) => placed.has(id))).size
    : null;
  const issues = [...(preview?.errors ?? []), ...(preview?.warnings ?? [])];
  return {
    stagesPlaced: placed.size,
    stagesInScope,
    errors: preview?.errors.length ?? 0,
    warnings: preview?.warnings.length ?? 0,
    missingInputs: issues.filter((issue) => MISSING_INPUT_CODES.has(issue.code.toLowerCase()))
      .length,
  };
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** "4 of 30 stages", or "30 stages" while no plan has been read. */
export function formatPlanCounts(summary: Pick<PlanSummary, 'stagesInScope' | 'stagesPlaced'>) {
  return summary.stagesInScope === null
    ? plural(summary.stagesPlaced, 'stage')
    : `${summary.stagesInScope} of ${plural(summary.stagesPlaced, 'stage')}`;
}

/**
 * The plan's shape in a few words: "4 approval gates · 2 parallel sections ·
 * 1 stage per unit of work · 1 stage runs once instead of per unit", or null
 * when there is nothing to say.
 */
export function formatPlanShape(plan: ExecutionPreview['plan'] | null | undefined): string | null {
  if (!plan) return null;
  const branchStages = plan.stages.filter((stage) => stage.forEach === 'unit-of-work');
  const degraded = branchStages.filter((stage) => stage.forEachDegraded).length;
  const parts = [
    plan.summary ? plural(plan.summary.approvalGates, 'approval gate') : null,
    plan.sections.length > 1 ? `${plan.sections.length} parallel sections` : null,
    branchStages.length > 0 ? `${plural(branchStages.length, 'stage')} per unit of work` : null,
    degraded > 0
      ? `${plural(degraded, 'stage')} ${degraded === 1 ? 'runs' : 'run'} once instead of per unit`
      : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** "2 warnings" / "1 error, 2 warnings" / null when clean. */
export function formatIssueCounts(summary: Pick<PlanSummary, 'errors' | 'warnings'>) {
  const parts = [
    summary.errors ? plural(summary.errors, 'error') : null,
    summary.warnings ? plural(summary.warnings, 'warning') : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

export interface DescribedPlanIssue {
  sentence: string;
  /** The engine's code and message, for Technical details. */
  technical: string;
  code: string;
  stageIds: string[];
}

export interface PlanIssueNames {
  stageName?: (stageId: string) => string;
  artifactName?: (artifactId: string) => string;
  scopeName?: (scopeId: string) => string;
  /** Display name of the scope the plan was checked for. */
  scope?: string | null;
}

export const issueStageIds = (issue: ExecutionPreviewIssue): string[] =>
  issue.stageId
    ? [issue.stageId]
    : (Array.isArray(issue.ref) ? issue.ref : []).filter(
        (ref): ref is string => typeof ref === 'string',
      );

const joinNames = (names: string[]) =>
  names.length <= 1
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

const refString = (issue: ExecutionPreviewIssue) =>
  typeof issue.ref === 'string' ? issue.ref : null;

// Messages built by lambda/shared/v2-execution-plan.js; the artifact and scope
// are read from `ref`/`stageId` first and from the quoted message otherwise.
const quoted = (message: string, label: string) =>
  new RegExp(`${label} "([^"]+)"`).exec(message)?.[1] ?? null;

/**
 * One plain sentence per plan issue (like describeFailure), with stage,
 * artifact and scope names instead of ids. Unknown codes keep the engine's
 * message, with the quoted stage ids replaced by names.
 */
export function describePlanIssue(
  issue: ExecutionPreviewIssue,
  names: PlanIssueNames = {},
): DescribedPlanIssue {
  const stageName = names.stageName ?? ((id: string) => displayStageName(id));
  const artifactName = names.artifactName ?? humanizeSlug;
  const scopeName = names.scopeName ?? humanizeSlug;
  const stageIds = issueStageIds(issue);
  const stages = joinNames(stageIds.map(stageName));
  const many = stageIds.length > 1;
  const artifact =
    refString(issue) ?? quoted(issue.message, 'consumes') ?? quoted(issue.message, 'requires');
  const scopeId = quoted(issue.message, 'scope');
  const scope = names.scope ?? (scopeId ? scopeName(scopeId) : 'this scope');
  const technical = `${issue.code}: ${issue.message}`;
  const fallback = issue.message.replace(/stage "([a-z0-9-]+)"/g, (_match, stageId: string) =>
    stageName(stageId),
  );
  const done = (sentence: string) => ({ sentence, technical, code: issue.code, stageIds });

  switch (issue.code.toLowerCase()) {
    case 'dangling_consume':
      return done(
        `${stages} needs ${artifactName(artifact ?? 'an input')}, which no stage in this workflow produces.`,
      );
    case 'scope_absent_consume':
      return done(
        `${stages} needs ${artifactName(artifact ?? 'an input')}, which nothing in ${scope} produces; it runs without it.`,
      );
    case 'starved_consume':
      return done(
        `${stages} needs ${artifactName(artifact ?? 'an input')}, whose producer is not selected to run.`,
      );
    case 'scope_absent_unit_dag': {
      const produced = quoted(issue.message, 'producer of') ?? 'unit-of-work-dependency';
      return done(
        `${stages} ${many ? 'run' : 'runs'} once instead of once per unit of work: nothing in ${scope} produces ${artifactName(produced)}.`,
      );
    }
    case 'no_unit_dag_producer': {
      const produced = quoted(issue.message, 'producing') ?? 'unit-of-work-dependency';
      return done(
        `${stages} ${many ? 'run' : 'runs'} once per unit of work, but no earlier stage in ${scope} produces ${artifactName(produced)}.`,
      );
    }
    case 'zero_scope_placement':
      return done(
        `${stages} ${many ? 'are' : 'is'} not in any scope, so ${many ? 'they' : 'it'} never ${many ? 'run' : 'runs'}.`,
      );
    case 'graph_cycle': {
      const cycle = Array.isArray(issue.ref)
        ? (issue.ref as unknown[]).filter((ref): ref is string => typeof ref === 'string')
        : [];
      return done(
        `Stages depend on each other in a loop${cycle.length ? `: ${cycle.map(stageName).join(' → ')}` : ''}.`,
      );
    }
    case 'unresolved_stage':
      return done(`${stages} does not match any stage in the library.`);
    case 'unresolved_agent': {
      const agent = quoted(issue.message, 'agent') ?? quoted(issue.message, 'reviewer');
      return done(
        `${stages} names an agent that does not exist${agent ? ` (${humanizeSlug(agent)})` : ''}.`,
      );
    }
    case 'unresolved_sensor': {
      const sensor = quoted(issue.message, 'sensor');
      return done(
        `${stages} names a sensor that does not exist${sensor ? ` (${humanizeSlug(sensor)})` : ''}.`,
      );
    }
    case 'unsupported_for_each':
      return done(`${stages} uses a branching mode this platform version cannot run.`);
    case 'scope_not_found':
      return done(
        `Scope ${scopeName(refString(issue) ?? scopeId ?? '')} is not defined in this workflow, so nothing can run in it.`,
      );
    case 'workflow_empty':
      return done('No stage is placed, so nothing can run.');
    case 'workflow_scopes_missing':
      return done('No scope is defined, so nothing can run.');
    default:
      return done(fallback);
  }
}
