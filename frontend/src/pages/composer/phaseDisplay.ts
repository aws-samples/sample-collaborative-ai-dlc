import type { Block } from '@/services/blocks';
import type { PhaseNode, Placement } from '@/services/workflows';
import { displayBlockLabel, type BlockLabel } from '@/lib/displayNames';

const LEGACY_VISIBLE_PHASES = ['ideation', 'inception', 'construction', 'operation'];

export type StageLabel = BlockLabel;

/**
 * Primary label for a stage card: the block's display name when it has one,
 * else the humanized slug, with a trailing "(variant)" split off for a badge.
 */
export const stageLabel = (stageId: string, block: Block | undefined): StageLabel =>
  displayBlockLabel(stageId, block?.name);

export const visibleWorkflowPhases = (phases: PhaseNode[]) =>
  phases
    .filter((phase) => phase.phaseId !== 'initialization')
    .toSorted((a, b) => a.path.localeCompare(b.path));

const isLegacyHiddenInitializationSkeleton = (phases: PhaseNode[]) => {
  const byId = new Map(phases.map((phase) => [phase.phaseId, phase.path]));
  if (byId.has('initialization')) return false;
  const visibleLegacyPhases = phases.filter((phase) =>
    LEGACY_VISIBLE_PHASES.includes(phase.phaseId),
  );
  if (visibleLegacyPhases.length === 0) return false;
  return visibleLegacyPhases.every((phase) => {
    const legacyIndex = LEGACY_VISIBLE_PHASES.indexOf(phase.phaseId);
    return phase.path === String(legacyIndex + 1).padStart(2, '0');
  });
};

// The lane a placement shows in. A path no phase holds any more (its phase was
// removed; PUT /phases keeps the placements) shows as Unphased (null), the
// same rule for the lanes and the scope builder.
export const displayPhasePathForPlacement = (
  placement: Placement,
  phases: PhaseNode[],
  stagesById: Record<string, Block>,
) => {
  const path = semanticPhasePath(placement, phases, stagesById);
  return path !== null && phases.some((phase) => phase.path === path) ? path : null;
};

const semanticPhasePath = (
  placement: Placement,
  phases: PhaseNode[],
  stagesById: Record<string, Block>,
) => {
  if (!isLegacyHiddenInitializationSkeleton(phases)) return placement.phasePath ?? null;
  const semanticPhase = stagesById[placement.stageId]?.phase;
  if (typeof semanticPhase !== 'string' || semanticPhase === 'initialization') {
    return placement.phasePath ?? null;
  }
  return (
    phases.find((phase) => phase.phaseId === semanticPhase)?.path ?? placement.phasePath ?? null
  );
};
