import { useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Disclosure } from '@/components/ui/disclosure';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Trash2,
  Layers,
  Plus,
  AlertTriangle,
  GitBranch,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  ArrowRightLeft,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { AUTONOMY_STYLES } from '@/lib/autonomy';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { PhaseNode, Placement, CompiledWorkflow, AutonomyLevel } from '@/services/workflows';
import type { Block } from '@/services/blocks';
import { displayPhasePathForPlacement, stageLabel, visibleWorkflowPhases } from './phaseDisplay';

interface PhaseLanesProps {
  phases: PhaseNode[];
  placements: Placement[];
  stagesById: Record<string, Block>;
  readOnly: boolean;
  compiled: CompiledWorkflow | null;
  branchIssues?: Record<string, string[]>;
  onDropStage: (stageId: string, phasePath: string | null) => void;
  onReorderPlacement: (
    stageId: string,
    targetPhasePath: string | null,
    targetIndex: number,
  ) => void;
  onRemovePlacement: (stageId: string) => void;
  onAddPhase: () => void;
  editingPhasePath: string | null;
  onStartPhaseRename: (path: string) => void;
  onCancelPhaseRename: () => void;
  onRenamePhase: (path: string, name: string) => void;
  onRemovePhase: (path: string) => void;
  onApplySkeleton: () => void;
  onOpenStage: (stageId: string) => void;
}

const DRAG_KEY = 'application/x-aidlc-stage';

const LANE_COLUMN = 'minmax(240px, 1fr)';

const laneKey = (phasePath: string | null) => phasePath ?? '__unphased__';

// A placement wired to EXECUTE in no scope can never run in any scope.
const isUnwired = (p: Placement) =>
  !Object.values(p.scopeMembership ?? {}).some((v) => v === 'EXECUTE');

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

// Human approval is the default and goes unsaid; only the exceptions are named.
const LANE_POLICY: Partial<Record<AutonomyLevel, string>> = {
  'self-halting': 'All stages run autonomously',
  mixed: 'All stages use mixed autonomy',
};

export function PhaseLanes({
  phases,
  placements,
  stagesById,
  readOnly,
  compiled,
  branchIssues = {},
  onDropStage,
  onReorderPlacement,
  onRemovePlacement,
  onAddPhase,
  editingPhasePath,
  onStartPhaseRename,
  onCancelPhaseRename,
  onRenamePhase,
  onRemovePhase,
  onApplySkeleton,
  onOpenStage,
}: PhaseLanesProps) {
  const [dragOverPath, setDragOverPath] = useState<string | null>(null);
  const [phaseToRemove, setPhaseToRemove] = useState<PhaseNode | null>(null);
  const [stageToRemove, setStageToRemove] = useState<Placement | null>(null);
  const visiblePhases = visibleWorkflowPhases(phases);

  const visiblePlacements = placements.filter(
    (placement) => stagesById[placement.stageId]?.phase !== 'initialization',
  );

  const placementsByPhase = (phasePath: string | null) =>
    visiblePlacements
      .filter((p) => {
        const displayPath = displayPhasePathForPlacement(p, phases, stagesById);
        return phasePath === null ? !displayPath : displayPath === phasePath;
      })
      .toSorted((a, b) => a.order - b.order);

  const placedStageIdSet = new Set(visiblePlacements.map((p) => p.stageId));
  const phaseOptions = visiblePhases.map(({ path, name }) => ({ path, name }));
  const unphasedPlacements = placementsByPhase(null);
  const unphasedLane = unphasedPlacements.length > 0;
  const unphasedStrip = !readOnly && !unphasedLane;

  const scopesRunning = (placement: Placement) =>
    Object.values(placement.scopeMembership ?? {}).filter((value) => value === 'EXECUTE').length;
  const fullStageName = (placement: Placement) => {
    const label = stageLabel(placement.stageId, stagesById[placement.stageId]);
    return label.variant ? `${label.name} (${label.variant})` : label.name;
  };

  const stagesMovedByRemoval = (phase: PhaseNode) =>
    visiblePlacements.filter((p) => {
      const path = displayPhasePathForPlacement(p, phases, stagesById);
      return path === phase.path || path?.startsWith(`${phase.path}.`);
    }).length;

  const handleDragOver = (e: React.DragEvent, key: string) => {
    if (readOnly) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverPath(key);
  };

  const handleDragLeave = (e: React.DragEvent, key: string) => {
    if (dragOverPath === key) {
      const rect = e.currentTarget.getBoundingClientRect();
      const { clientX, clientY } = e;
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        setDragOverPath(null);
      }
    }
  };

  const handleDrop = (e: React.DragEvent, phasePath: string | null) => {
    if (readOnly) return;
    e.preventDefault();
    setDragOverPath(null);
    const stageId = e.dataTransfer.getData(DRAG_KEY);
    if (!stageId) return;
    if (placedStageIdSet.has(stageId)) {
      onReorderPlacement(stageId, phasePath, placementsByPhase(phasePath).length);
    } else {
      // New stage from palette → add
      onDropStage(stageId, phasePath);
    }
  };

  const renderChip = (
    p: Placement,
    idx: number,
    lanePhasePath: string | null,
    laneCount: number,
    laneLevel: AutonomyLevel | undefined,
  ) => {
    const stage = stagesById[p.stageId];
    const level = compiled?.autonomy.perStage[p.stageId];
    return (
      <PlacementChip
        key={p.stageId}
        stageId={p.stageId}
        label={stageLabel(p.stageId, stage)}
        readOnly={readOnly}
        autonomyLevel={laneLevel || level === 'human-gated' ? undefined : level}
        unwired={isUnwired(p)}
        forEach={typeof stage?.forEach === 'string' ? stage.forEach : null}
        execution={typeof stage?.execution === 'string' ? stage.execution : null}
        branchIssues={branchIssues[p.stageId] ?? []}
        onRemove={() => setStageToRemove(p)}
        onOpenStage={() => onOpenStage(p.stageId)}
        index={idx}
        lanePhasePath={lanePhasePath}
        lanePlacementCount={laneCount}
        phaseOptions={phaseOptions}
        placedStageIdSet={placedStageIdSet}
        onReorder={onReorderPlacement}
        onDropNewStage={onDropStage}
      />
    );
  };

  const phaseControls = !readOnly && (
    <span className="ml-auto flex items-center gap-1">
      {visiblePhases.length === 0 && (
        <Button variant="ghost" size="xs" onClick={onApplySkeleton}>
          <Layers aria-hidden="true" />
          Skeleton
        </Button>
      )}
      <Button variant="ghost" size="xs" onClick={() => void onAddPhase()}>
        <Plus aria-hidden="true" />
        Add phase
      </Button>
    </span>
  );

  const unphasedKey = laneKey(null);
  const unphasedOver = dragOverPath === unphasedKey;
  const laneColumns = [
    ...visiblePhases.map(() => LANE_COLUMN),
    ...(unphasedLane ? [LANE_COLUMN] : []),
  ].join(' ');

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div
        role="region"
        aria-label="Workflow phase lanes"
        className={cn(
          'grid snap-x snap-proximity gap-2 overflow-x-auto pb-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          // Room for the sticky Unphased bar: the last card row scrolls clear
          // of it instead of ending underneath.
          unphasedStrip && 'md:pb-14',
        )}
        data-unphased-strip={unphasedStrip || undefined}
        style={{ gridTemplateColumns: laneColumns, gridAutoColumns: LANE_COLUMN }}
      >
        {visiblePhases.map((phase, visibleIndex) => {
          const depth = phase.path.split('.').length - 1;
          const key = laneKey(phase.path);
          const lanePlacements = placementsByPhase(phase.path);
          const isOver = dragOverPath === key;
          const levels = lanePlacements.map((p) => compiled?.autonomy.perStage[p.stageId]);
          const commonLevel =
            levels.length > 1 && levels.every((level) => level === levels[0])
              ? levels[0]
              : undefined;

          return (
            <div
              key={phase.path}
              data-phase-id={phase.phaseId}
              data-phase-path={phase.path}
              className={cn(
                'flex min-w-0 snap-start flex-col rounded-lg border transition-colors',
                isOver ? 'border-primary bg-primary/5' : 'border-border bg-card',
              )}
              onDragOver={(e) => handleDragOver(e, key)}
              onDragLeave={(e) => handleDragLeave(e, key)}
              onDrop={(e) => handleDrop(e, phase.path)}
            >
              <div className="flex min-w-0 items-center gap-2 rounded-t-lg border-b bg-muted/40 p-2">
                {depth > 0 && (
                  <span className="select-none text-2xs text-muted-foreground" aria-hidden="true">
                    {'└'.repeat(depth)}
                  </span>
                )}
                <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                  {String(visibleIndex + 1).padStart(2, '0')}
                </span>
                <EditablePhaseName
                  phasePath={phase.path}
                  name={phase.name}
                  className="min-w-0 flex-1"
                  readOnly={readOnly}
                  editing={editingPhasePath === phase.path}
                  onStartEdit={onStartPhaseRename}
                  onCancelEdit={onCancelPhaseRename}
                  onCommitEdit={onRenamePhase}
                />
                {!readOnly && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 shrink-0"
                        aria-label={`Phase actions for ${phase.name}`}
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => onStartPhaseRename(phase.path)}>
                        <Pencil className="h-4 w-4" />
                        Rename phase
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        onSelect={() => setPhaseToRemove(phase)}
                      >
                        <Trash2 className="h-4 w-4" />
                        Remove phase
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
              {commonLevel && LANE_POLICY[commonLevel] && (
                <p className="px-2.5 pt-2 text-2xs text-muted-foreground">
                  {LANE_POLICY[commonLevel]}
                </p>
              )}
              <div className="flex min-h-[80px] flex-1 flex-col gap-1 rounded-b-lg p-1.5">
                {lanePlacements.length === 0 && (
                  <span className="py-4 text-center text-xs italic text-muted-foreground">
                    {readOnly ? 'No stages in this phase' : 'Drop stages here'}
                  </span>
                )}
                {lanePlacements.map((p, idx) =>
                  renderChip(p, idx, phase.path, lanePlacements.length, commonLevel),
                )}
              </div>
            </div>
          );
        })}

        {unphasedLane && (
          <div
            className={cn(
              'flex min-w-0 snap-start flex-col rounded-lg border border-dashed transition-colors',
              unphasedOver ? 'border-primary bg-primary/5' : 'border-border bg-muted/30',
            )}
            onDragOver={(e) => handleDragOver(e, unphasedKey)}
            onDragLeave={(e) => handleDragLeave(e, unphasedKey)}
            onDrop={(e) => handleDrop(e, null)}
          >
            <div className="flex items-center gap-1.5 rounded-t-lg border-b border-dashed bg-muted/40 p-2">
              <span className="text-sm font-semibold text-muted-foreground">Unphased</span>
              {phaseControls}
            </div>
            <div className="flex min-h-[80px] flex-1 flex-col gap-1 rounded-b-lg p-1.5">
              {unphasedPlacements.map((p, idx) =>
                renderChip(p, idx, null, unphasedPlacements.length, undefined),
              )}
            </div>
          </div>
        )}
      </div>

      {unphasedStrip && (
        <div
          className={cn(
            'z-10 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-dashed bg-background px-3 py-1.5 shadow-sm transition-colors md:sticky md:bottom-0',
            unphasedOver ? 'border-primary bg-primary/5' : 'border-border',
          )}
          onDragOver={(e) => handleDragOver(e, unphasedKey)}
          onDragLeave={(e) => handleDragLeave(e, unphasedKey)}
          onDrop={(e) => handleDrop(e, null)}
        >
          <span className="text-xs font-medium text-muted-foreground">Unphased</span>
          <span className="text-xs text-muted-foreground">
            Drop a stage here to take it out of its phase
          </span>
          {phaseControls}
        </div>
      )}

      <AlertDialog
        open={phaseToRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPhaseToRemove(null);
        }}
      >
        {phaseToRemove ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove phase “{phaseToRemove.name}”?</AlertDialogTitle>
              <AlertDialogDescription>
                {stagesMovedByRemoval(phaseToRemove) > 0
                  ? `${plural(stagesMovedByRemoval(phaseToRemove), 'stage')} will move to Unphased. They stay in the workflow and keep their scopes.`
                  : 'This phase has no stages. Nothing else changes.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep phase</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  onRemovePhase(phaseToRemove.path);
                  setPhaseToRemove(null);
                }}
              >
                Remove phase
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>

      <AlertDialog
        open={stageToRemove !== null}
        onOpenChange={(open) => {
          if (!open) setStageToRemove(null);
        }}
      >
        {stageToRemove ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Remove {fullStageName(stageToRemove)} from this workflow?
              </AlertDialogTitle>
              <AlertDialogDescription>
                {scopesRunning(stageToRemove) > 0
                  ? `It stops running in ${plural(scopesRunning(stageToRemove), 'scope')} and its scope memberships are dropped. `
                  : 'It runs in no scope today. '}
                The stage itself stays in the library and can be placed again.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep stage</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  onRemovePlacement(stageToRemove.stageId);
                  setStageToRemove(null);
                }}
              >
                Remove from workflow
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </div>
  );
}

function EditablePhaseName({
  phasePath,
  name,
  className,
  readOnly,
  editing,
  onStartEdit,
  onCancelEdit,
  onCommitEdit,
}: {
  phasePath: string;
  name: string;
  className?: string;
  readOnly: boolean;
  editing: boolean;
  onStartEdit: (path: string) => void;
  onCancelEdit: () => void;
  onCommitEdit: (path: string, name: string) => void;
}) {
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  // Escape unmounts the input, which fires a browser blur whose closure still
  // holds the pre-cancel draft — this ref stops that blur from committing it.
  const cancelledRef = useRef(false);

  useEffect(() => {
    setDraft(name);
  }, [name]);

  useEffect(() => {
    if (!editing) return;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [editing]);

  if (editing && !readOnly) {
    return (
      <Input
        ref={inputRef}
        value={draft}
        aria-label={`Rename phase ${name}`}
        onChange={(e) => setDraft(e.target.value)}
        className="h-7 min-w-0 text-xs font-medium"
        onBlur={() => {
          if (cancelledRef.current) {
            cancelledRef.current = false;
            return;
          }
          onCommitEdit(phasePath, draft.trim() || name);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            cancelledRef.current = true;
            setDraft(name);
            onCancelEdit();
          }
        }}
      />
    );
  }

  const titleClass = cn(
    'min-w-0 whitespace-normal break-words text-left text-sm font-semibold leading-snug',
    className,
  );
  if (readOnly) return <span className={titleClass}>{name}</span>;

  return (
    <button
      type="button"
      className={titleClass}
      onClick={() => onStartEdit(phasePath)}
      aria-label={`Rename phase ${name}`}
      title={name}
    >
      {name}
    </button>
  );
}

function PlacementChip({
  stageId,
  label,
  readOnly,
  autonomyLevel,
  unwired,
  forEach,
  execution,
  branchIssues = [],
  onRemove,
  onOpenStage,
  index,
  lanePhasePath,
  lanePlacementCount,
  phaseOptions,
  placedStageIdSet,
  onReorder,
  onDropNewStage,
}: {
  stageId: string;
  label: { name: string; variant: string | null };
  readOnly: boolean;
  autonomyLevel?: AutonomyLevel;
  unwired?: boolean;
  forEach?: string | null;
  execution?: string | null;
  branchIssues?: string[];
  onRemove: () => void;
  onOpenStage: () => void;
  index: number;
  lanePhasePath: string | null;
  lanePlacementCount: number;
  phaseOptions: { path: string; name: string }[];
  placedStageIdSet: Set<string>;
  onReorder: (stageId: string, targetPhasePath: string | null, targetIndex: number) => void;
  onDropNewStage: (stageId: string, phasePath: string | null) => void;
}) {
  const [dropEdge, setDropEdge] = useState<'top' | 'bottom' | null>(null);
  const fullName = label.variant ? `${label.name} (${label.variant})` : label.name;
  const autonomy = autonomyLevel ? AUTONOMY_STYLES[autonomyLevel] : null;

  const handleChipDragOver = (e: React.DragEvent) => {
    if (readOnly) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    setDropEdge(e.clientY < midY ? 'top' : 'bottom');
  };

  const handleChipDragLeave = (e: React.DragEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const { clientX, clientY } = e;
    if (
      clientX < rect.left ||
      clientX > rect.right ||
      clientY < rect.top ||
      clientY > rect.bottom
    ) {
      setDropEdge(null);
    }
  };

  const handleChipDrop = (e: React.DragEvent) => {
    if (readOnly) return;
    e.preventDefault();
    e.stopPropagation();
    setDropEdge(null);
    const draggedId = e.dataTransfer.getData(DRAG_KEY);
    if (!draggedId || draggedId === stageId) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    const insertIndex = e.clientY < midY ? index : index + 1;

    if (placedStageIdSet.has(draggedId)) {
      onReorder(draggedId, lanePhasePath, insertIndex);
    } else {
      onDropNewStage(draggedId, lanePhasePath);
    }
  };

  return (
    <div className="relative">
      {dropEdge === 'top' && (
        <div className="absolute left-0 right-0 top-0 z-10 h-0.5 -translate-y-0.5 rounded-full bg-primary" />
      )}
      <div
        className="group/stage flex items-start gap-1 rounded-md border bg-background py-1.5 pl-2.5 pr-1 transition-colors hover:border-foreground/30 hover:bg-accent/50"
        draggable={!readOnly}
        title={readOnly ? undefined : 'Drag to move this stage'}
        onDragStart={(e) => {
          if (readOnly) return;
          e.dataTransfer.setData(DRAG_KEY, stageId);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={handleChipDragOver}
        onDragLeave={handleChipDragLeave}
        onDrop={handleChipDrop}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5">
          <button
            type="button"
            className="flex min-h-6 w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 whitespace-normal break-words rounded-sm text-left text-sm font-medium leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onOpenStage}
            aria-label={`Open stage ${fullName}`}
          >
            <span>{label.name}</span>
            {label.variant && (
              <Badge variant="outline" size="sm" className="font-medium text-muted-foreground">
                {label.variant}
              </Badge>
            )}
          </button>
          {autonomy && (
            <span className="inline-flex shrink-0 items-center gap-1" title={autonomy.tooltip}>
              <span className={cn('h-1.5 w-1.5 rounded-full', autonomy.dot)} aria-hidden="true" />
              <span className="text-2xs text-muted-foreground">{autonomy.chipLabel}</span>
            </span>
          )}
          {unwired && (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-2xs text-warning-fg"
              title="Not wired to EXECUTE in any scope — this stage will never run. Enable it in the Scopes tab."
            >
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              <span>No scope — never runs</span>
            </span>
          )}
          {forEach === 'unit-of-work' && (
            <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-primary">
              <GitBranch className="h-3 w-3" aria-hidden="true" />
              <span>Unit branch{execution ? ` · ${execution.toLowerCase()}` : ''}</span>
            </span>
          )}
          {forEach && forEach !== 'unit-of-work' && (
            <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-warning-fg">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              <span>Unsupported branch: {forEach}</span>
            </span>
          )}
          {branchIssues.length > 0 && (
            <Disclosure
              variant="inline"
              className="max-w-full"
              title={
                <span className="inline-flex items-center gap-1 text-warning-fg">
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  {plural(branchIssues.length, 'validation issue')}
                </span>
              }
            >
              <ul className="space-y-1 pl-4 text-xs text-warning-fg">
                {branchIssues.map((issue) => (
                  <li key={issue} className="whitespace-normal break-words">
                    {issue}
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
        </div>

        {readOnly ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 text-muted-foreground"
            aria-label={`View stage ${fullName}`}
            onClick={onOpenStage}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/stage:opacity-100 group-focus-within/stage:opacity-100 data-[state=open]:opacity-100"
                aria-label={`Stage actions for ${fullName}`}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel className="max-w-64 truncate">{fullName}</DropdownMenuLabel>
              <DropdownMenuItem onSelect={onOpenStage}>
                <Pencil className="h-4 w-4" />
                Edit stage
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={index === 0}
                onSelect={() => onReorder(stageId, lanePhasePath, Math.max(0, index - 1))}
              >
                <ChevronUp className="h-4 w-4" />
                Move up
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={index >= lanePlacementCount - 1}
                onSelect={() => onReorder(stageId, lanePhasePath, index + 2)}
              >
                <ChevronDown className="h-4 w-4" />
                Move down
              </DropdownMenuItem>
              {lanePhasePath !== null && (
                <DropdownMenuItem onSelect={() => onReorder(stageId, null, 0)}>
                  <ArrowRightLeft className="h-4 w-4" />
                  Move to unphased
                </DropdownMenuItem>
              )}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <ArrowRightLeft className="h-4 w-4" />
                  Move to phase
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {phaseOptions.map((phase) => (
                    <DropdownMenuItem
                      key={phase.path}
                      disabled={lanePhasePath === phase.path}
                      // The end of the target lane; onReorderPlacement clamps the index.
                      onSelect={() => onReorder(stageId, phase.path, Number.MAX_SAFE_INTEGER)}
                    >
                      {phase.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onSelect={onRemove}
              >
                <Trash2 className="h-4 w-4" />
                Remove from workflow
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {dropEdge === 'bottom' && (
        <div className="absolute bottom-0 left-0 right-0 z-10 h-0.5 translate-y-0.5 rounded-full bg-primary" />
      )}
    </div>
  );
}
