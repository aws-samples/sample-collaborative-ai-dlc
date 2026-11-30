// Stage grid editor — the per-intent EXECUTE/SKIP grid, phase-grouped. Every
// toggle flows through the SHARED draft selection (collaborative LWW state);
// the caller re-validates the resulting grid server-side (validate-grid) and
// renders the authoritative summary/errors. Initialization stages are locked
// EXECUTE — the resolver hard-rejects grids without them, so the UI never
// offers the footgun.

import { Lock } from 'lucide-react';
import { displayPhase, displayStageName } from '@/lib/displayNames';
import { cn } from '@/lib/utils';

export interface GridStage {
  stageId: string;
  /** Dotted-numeric phase path ('01', '02', …) — grouping + sort key. */
  phasePath: string | null;
  order: number;
}

interface Props {
  stages: GridStage[];
  /** phasePath → display name (from the workflow's phase tree). */
  phaseNames: Record<string, string>;
  /** The effective grid (composed grid, or the selected scope's projection). */
  grid: Record<string, 'EXECUTE' | 'SKIP'>;
  /** Stage ids whose current EXECUTE/SKIP value cannot be changed. */
  lockedStageIds: Set<string>;
  /** Why locked stages cannot change; defaults to the recompose wording. */
  lockedReason?: string;
  disabled?: boolean;
  onToggle: (stageId: string) => void;
}

function phaseLabel(phasePath: string, phaseNames: Record<string, string>): string {
  const name = phaseNames[phasePath]?.trim();
  if (name) return displayPhase(name);
  if (!phasePath) return 'Stages';
  return /^[\d.]+$/.test(phasePath) ? `Phase ${phasePath}` : displayPhase(phasePath);
}

export function StageGridEditor({
  stages,
  phaseNames,
  grid,
  lockedStageIds,
  lockedReason,
  disabled,
  onToggle,
}: Props) {
  const byPhase = new Map<string, GridStage[]>();
  for (const s of stages.toSorted(
    (a, b) =>
      (a.phasePath ?? '').localeCompare(b.phasePath ?? '') ||
      a.order - b.order ||
      a.stageId.localeCompare(b.stageId),
  )) {
    const key = s.phasePath ?? '';
    if (!byPhase.has(key)) byPhase.set(key, []);
    byPhase.get(key)!.push(s);
  }

  return (
    <div className="space-y-4" data-testid="stage-grid-editor">
      {[...byPhase.entries()].map(([phasePath, phaseStages]) => (
        <fieldset key={phasePath || 'unphased'} className="min-w-0">
          <legend className="text-xs font-semibold text-foreground">
            {phaseLabel(phasePath, phaseNames)}
          </legend>
          <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
            {phaseStages.map((s) => {
              const locked = lockedStageIds.has(s.stageId);
              const executed = grid[s.stageId] === 'EXECUTE';
              const lockReason = !locked
                ? null
                : lockedReason
                  ? lockedReason
                  : executed
                    ? 'Done or running — it stays in the run'
                    : 'The run already passed this stage without it — it cannot be added back';
              return (
                <label
                  key={s.stageId}
                  title={lockReason ?? undefined}
                  className={cn(
                    'flex min-h-9 items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm',
                    locked || disabled
                      ? 'text-muted-foreground'
                      : 'cursor-pointer hover:bg-muted/50',
                  )}
                  data-testid={`grid-stage-${s.stageId}`}
                  data-locked={locked || undefined}
                >
                  <input
                    type="checkbox"
                    checked={executed}
                    disabled={locked || disabled}
                    onChange={() => onToggle(s.stageId)}
                    className="h-4 w-4 shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate">{displayStageName(s.stageId)}</span>
                  {locked && (
                    <>
                      <Lock
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="sr-only">(locked: {lockReason})</span>
                    </>
                  )}
                </label>
              );
            })}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
