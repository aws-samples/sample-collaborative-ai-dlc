import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { stageRowKey, useIntent, type IntentStageRow } from '@/contexts/IntentContext';
import { displayStageName } from '@/lib/displayNames';
import { getIntentStageSelection } from '@/lib/intentStageSelection';
import { getStatus } from '@/lib/statusModel';
import {
  EDGE_STYLES,
  groupDependencies,
  STATUS_NODE_STYLE,
} from '@/components/v2/scope-graph-utils';
import { cn } from '@/lib/utils';
import type { StageState } from '@/services/intents';
import type { CompiledWorkflow } from '@/services/workflows';
import { GitBranch } from 'lucide-react';

const WorkflowScopeGraph = lazy(() =>
  import('@/components/v2/WorkflowScopeGraph').then((m) => ({ default: m.WorkflowScopeGraph })),
);

const STAGE_STATE_ORDER: StageState[] = [
  'PENDING',
  'RUNNING',
  'WAITING_FOR_HUMAN',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
];

// The unit chooser lists the units that need attention first: failed, then
// waiting, then running, then finished.
const CHOOSER_ORDER: StageState[] = [
  'FAILED',
  'WAITING_FOR_HUMAN',
  'RUNNING',
  'SUCCEEDED',
  'SKIPPED',
  'PENDING',
];

const DONE_STATES = new Set<StageState>(['SUCCEEDED', 'SKIPPED']);

const DEPENDENCY_LEGEND = [
  {
    kind: 'requires',
    get label() {
      return uiI18n.t('intentPhaseDiagram.prerequisite');
    },
    get description() {
      return uiI18n.t('intentPhaseDiagram.theArrowPointsFromAPrerequisiteTo');
    },
  },
  {
    kind: 'data',
    get label() {
      return uiI18n.t('intentPhaseDiagram.documentInput');
    },
    get description() {
      return uiI18n.t('intentPhaseDiagram.theArrowPointsToTheStageThat');
    },
  },
  {
    kind: 'blocks',
    get label() {
      return uiI18n.t('intentPhaseDiagram.blockingDependency');
    },
    get description() {
      return uiI18n.t('intentPhaseDiagram.theSourceBlocksTheStageTheArrow');
    },
  },
];

function DependencyStageStatus({ state }: { state: StageState }) {
  const nodeStyle = STATUS_NODE_STYLE[state];
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
      <svg
        aria-hidden="true"
        width={26}
        height={16}
        viewBox="0 0 26 16"
        className={cn('shrink-0', nodeStyle.pulse && 'animate-pulse-subtle')}
        opacity={nodeStyle.opacity ?? 1}
      >
        <rect
          x={1}
          y={1}
          width={24}
          height={14}
          rx={3}
          fill={nodeStyle.fill}
          stroke={nodeStyle.stroke ?? 'none'}
          strokeWidth={nodeStyle.strokeWidth ?? 0}
          strokeDasharray={nodeStyle.strokeDash}
        />
      </svg>
      <span>{getStatus('stage', state).label}</span>
    </span>
  );
}

export interface StageDependenciesSheetProps {
  /** The dependency graph (WorkflowScopeGraph), rendered only while open. */
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerLabel?: string;
  className?: string;
  /** Individual statuses currently visible in the unit chooser. */
  unitStates?: StageState[];
  /** Dependency types present anywhere in this run's graph. */
  edgeKinds?: string[];
}

// Full-width, bottom-anchored sheet for the stage dependency graph. The
// summary counts only the stages in this run's plan — the same denominator as
// the "Stages run" stat — and the legend names only the states actually
// present, with swatches matching the graph's nodes.
export function StageDependenciesSheet({
  children,
  open: openProp,
  onOpenChange,
  triggerLabel = uiI18n.t('intentPhaseDiagram.viewStageDependencies'),
  className,
  unitStates,
  edgeKinds,
}: StageDependenciesSheetProps) {
  const { t } = useTranslation();
  const { stageRows, compiled, detail, initializationPhasePaths } = useIntent();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = openProp ?? uncontrolledOpen;
  const handleOpenChange = (next: boolean) => {
    if (openProp === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const { done, skipped, total, outOfScope, presentStates } = useMemo(() => {
    const inRun = new Set(stageRows.map((r) => r.stageId));
    const outOfScope =
      detail && compiled
        ? getIntentStageSelection(
            detail.intent,
            compiled,
            initializationPhasePaths,
          ).available.filter((n) => !inRun.has(n.stageId)).length
        : 0;
    const planned = stageRows.filter(
      (r) => r.planned && !initializationPhasePaths.has(r.phase ?? ''),
    );
    const visibleStageIds = new Set(
      (compiled?.graph.nodes ?? [])
        .filter((node) => !initializationPhasePaths.has(node.phasePath ?? ''))
        .map((node) => node.stageId),
    );
    const present = new Set(
      Object.values(
        aggregateStageStatus(stageRows.filter((row) => visibleStageIds.has(row.stageId))),
      ),
    );
    return {
      done: planned.filter((r) => r.state === 'SUCCEEDED').length,
      skipped: planned.filter((r) => r.state === 'SKIPPED').length,
      total: planned.length,
      outOfScope,
      presentStates: STAGE_STATE_ORDER.filter((state) => present.has(state)),
    };
  }, [compiled, detail, initializationPhasePaths, stageRows]);

  const summary = [
    total > 0
      ? uiI18n.t('intentPhaseDiagram.doneOfValueCompleted', {
          done,
          value: uiI18n.t('quantities.stage', { count: total }),
        })
      : null,
    skipped > 0
      ? uiI18n.t('intentPhaseDiagram.valueSkipped', {
          value: uiI18n.t('quantities.stage', { count: skipped }),
        })
      : null,
    outOfScope > 0
      ? uiI18n.t('intentPhaseDiagram.valueNotSelected', {
          value: uiI18n.t('quantities.stage', { count: outOfScope }),
        })
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const legendStates = STAGE_STATE_ORDER.filter(
    (state) => presentStates.includes(state) || unitStates?.includes(state),
  );

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetTrigger asChild>
        <Button type="button" variant="outline" size="sm" className={className}>
          <GitBranch aria-hidden="true" className="h-3.5 w-3.5" />
          {triggerLabel}
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="flex max-h-[85vh] flex-col gap-4 overflow-hidden">
        <SheetHeader className="pr-8 text-left">
          <SheetTitle>{t('intentPhaseDiagram.stageDependencies')}</SheetTitle>
          <SheetDescription>
            {summary || t('intentPhaseDiagram.noStagesResolvedYet')}
          </SheetDescription>
        </SheetHeader>
        {(legendStates.length > 0 || (edgeKinds?.length ?? 0) > 0) && (
          <ul
            aria-label={t('graphLegend.legend')}
            className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs"
          >
            {legendStates.map((state) => (
              <li key={state}>
                <DependencyStageStatus state={state} />
              </li>
            ))}
            {DEPENDENCY_LEGEND.filter(({ kind }) => edgeKinds?.includes(kind)).map(
              ({ kind, label, description }) => (
                <li
                  key={kind}
                  className="inline-flex items-center gap-1.5 text-muted-foreground"
                  title={description}
                >
                  <svg
                    aria-hidden="true"
                    width={32}
                    height={16}
                    viewBox="0 0 32 16"
                    className="shrink-0"
                    color={kind === 'blocks' ? 'var(--destructive)' : 'var(--muted-foreground)'}
                  >
                    <path
                      d="M 1 8 H 25"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={EDGE_STYLES[kind].width}
                      strokeDasharray={EDGE_STYLES[kind].dash}
                    />
                    <path d="M 25 5 L 31 8 L 25 11 Z" fill="currentColor" />
                  </svg>
                  <span>{label}</span>
                </li>
              ),
            )}
          </ul>
        )}
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </SheetContent>
    </Sheet>
  );
}

// One status per stage node: a fan-out stage has one row per unit lane, and
// the graph shows the worst of them.
function aggregateStageStatus(rows: IntentStageRow[]): Record<string, StageState> {
  const byStage = new Map<string, StageState[]>();
  for (const row of rows) {
    const list = byStage.get(row.stageId) ?? [];
    list.push(row.state);
    byStage.set(row.stageId, list);
  }
  const result: Record<string, StageState> = {};
  for (const [stageId, states] of byStage) {
    if (states.includes('FAILED')) result[stageId] = 'FAILED';
    else if (states.includes('RUNNING')) result[stageId] = 'RUNNING';
    else if (states.includes('WAITING_FOR_HUMAN')) result[stageId] = 'WAITING_FOR_HUMAN';
    else if (states.every((s) => s === 'SKIPPED')) result[stageId] = 'SKIPPED';
    else if (states.every((s) => DONE_STATES.has(s))) result[stageId] = 'SUCCEEDED';
    else result[stageId] = 'PENDING';
  }
  return result;
}

function scopeCompiledToRun(
  compiled: CompiledWorkflow,
  stageRows: IntentStageRow[],
  hidden: Set<string>,
): CompiledWorkflow {
  const ids = new Set(stageRows.map((r) => r.stageId));
  const keep = (id: string) => ids.has(id) && !hidden.has(id);
  return {
    ...compiled,
    graph: {
      ...compiled.graph,
      nodes: compiled.graph.nodes.filter((n) => keep(n.stageId)),
      edges: compiled.graph.edges.filter((e) => keep(e.from) && keep(e.to)),
    },
  };
}

// The Overview's dependency view: the compiled graph restricted to this run's
// stages (workspace initialization left out — it is plumbing, not method),
// coloured by live status, labelled with human stage names. Clicking a node
// pins its dependencies; a separate action opens its stage detail. Open state lives per
// intent, so it never leaks from one intent to the next.
export function IntentStageDependencies({ className }: { className?: string }) {
  const { t } = useTranslation();
  const {
    intentId,
    compiled,
    detail,
    stageRows,
    workflowPhases,
    initializationPhasePaths,
    phaseNameOf,
    openStageDetails,
  } = useIntent();
  const [open, setOpen] = useState(false);
  // A fan-out stage is one node for every unit lane: clicking it asks which
  // unit to open instead of guessing, since the lanes can differ (one failed).
  const [choiceStageId, setChoiceStageId] = useState<string | null>(null);
  // Keep status and instance identity current while a reader inspects dependencies.
  const choiceRows = useMemo(
    () =>
      stageRows
        .filter((row) => row.stageId === choiceStageId)
        .toSorted((a, b) => CHOOSER_ORDER.indexOf(a.state) - CHOOSER_ORDER.indexOf(b.state)),
    [stageRows, choiceStageId],
  );
  const choiceUnitCount = new Set(choiceRows.flatMap((row) => (row.unitSlug ? [row.unitSlug] : [])))
    .size;
  const changeOpen = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) {
      setChoiceStageId(null);
    }
  }, []);

  const initStageIds = useMemo(
    () =>
      new Set(
        (compiled?.graph.nodes ?? [])
          .filter((n) => n.phasePath && initializationPhasePaths.has(n.phasePath))
          .map((n) => n.stageId),
      ),
    [compiled, initializationPhasePaths],
  );

  const scoped = useMemo(
    () => (compiled ? scopeCompiledToRun(compiled, stageRows, initStageIds) : null),
    [compiled, stageRows, initStageIds],
  );
  const edgeKinds = useMemo(
    () => [...new Set(groupDependencies(scoped?.graph.edges ?? []).map((edge) => edge.kind))],
    [scoped],
  );

  const stageStatus = useMemo(() => {
    const all = aggregateStageStatus(stageRows);
    for (const id of initStageIds) delete all[id];
    return all;
  }, [stageRows, initStageIds]);

  const phases = useMemo(() => {
    if (!workflowPhases) return undefined;
    const phaseByStage = new Map((scoped?.graph.nodes ?? []).map((n) => [n.stageId, n.phasePath]));
    const used = new Set(phaseByStage.values());
    const unitsByPhase = new Map<string, Set<string>>();
    for (const row of stageRows) {
      const phase = phaseByStage.get(row.stageId);
      if (!phase || !row.unitSlug) continue;
      const units = unitsByPhase.get(phase) ?? new Set<string>();
      units.add(row.unitSlug);
      unitsByPhase.set(phase, units);
    }
    return workflowPhases
      .filter((p) => used.has(p.path))
      .map((p) => {
        const count = unitsByPhase.get(p.path)?.size ?? 0;
        return {
          path: p.path,
          name: `${phaseNameOf(p.path)}${count > 0 ? ` (${uiI18n.t('quantities.unit', { count })})` : ''}`,
        };
      });
  }, [workflowPhases, scoped, phaseNameOf, stageRows]);

  const stageMeta = useMemo(() => {
    const meta: Record<string, { number: string; name: string; phase: string }> = {};
    for (const node of scoped?.graph.nodes ?? []) {
      meta[node.stageId] = {
        number: '',
        name: displayStageName(node.stageId),
        phase: node.phasePath ? phaseNameOf(node.phasePath) : '',
      };
    }
    return meta;
  }, [scoped, phaseNameOf]);

  const openRow = useCallback(
    (row: IntentStageRow) => {
      openStageDetails(stageRowKey(row));
      changeOpen(false);
    },
    [openStageDetails, changeOpen],
  );

  // The chooser opens above a possibly tall graph: move focus to its first
  // option so the click visibly did something (and a screen reader hears it).
  const chooserRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (choiceStageId) chooserRef.current?.querySelector('button')?.focus();
  }, [choiceStageId]);

  return (
    <StageDependenciesSheet
      key={intentId}
      open={open}
      onOpenChange={changeOpen}
      className={className}
      unitStates={choiceRows.map((row) => row.state)}
      edgeKinds={edgeKinds}
    >
      {choiceStageId && choiceRows.length > 0 && (
        <div
          ref={chooserRef}
          role="group"
          aria-label={
            choiceRows.length > 1
              ? t('intentPhaseDiagram.chooseAUnitForValue', {
                  value: displayStageName(choiceStageId),
                })
              : t('intentPhaseDiagram.selectedStageValue', {
                  value: displayStageName(choiceStageId),
                })
          }
          className="mb-3 rounded-md border bg-muted/30 p-3"
        >
          <p className="text-sm">
            {choiceUnitCount > 0
              ? uiI18n.t('intentPhaseDiagram.valueRunsOncePerUnitValueNextChoose', {
                  value: displayStageName(choiceStageId),
                  valueNext: uiI18n.t('quantities.unit', { count: choiceUnitCount }),
                })
              : displayStageName(choiceStageId)}
          </p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {choiceRows.map((row, index) => (
              <li key={stageRowKey(row)}>
                <Button type="button" variant="outline" size="sm" onClick={() => openRow(row)}>
                  {choiceRows.length === 1
                    ? t('intentPhaseDiagram.openStageDetail')
                    : row.unitSlug
                      ? displayStageName(row.unitSlug)
                      : t('intentPhaseDiagram.runValue', { value: index + 1 })}
                  <DependencyStageStatus state={row.state} />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {scoped && scoped.graph.nodes.length > 0 ? (
        <Suspense
          fallback={
            <p role="status" className="text-sm text-muted-foreground">
              {t('intentPhaseDiagram.loadingDependencies')}
            </p>
          }
        >
          <WorkflowScopeGraph
            compiled={scoped}
            activeScope={detail?.intent.scope ?? undefined}
            phases={phases}
            stageMeta={stageMeta}
            stageStatus={stageStatus}
            onStageClick={setChoiceStageId}
            edgesOnFocus
            hideScopeSelector
            hideLegend
            hideSummary
            readOnly
          />
        </Suspense>
      ) : (
        <p className="text-sm text-muted-foreground">{t('intentPhaseDiagram.noGraphDataYet')}</p>
      )}
    </StageDependenciesSheet>
  );
}
