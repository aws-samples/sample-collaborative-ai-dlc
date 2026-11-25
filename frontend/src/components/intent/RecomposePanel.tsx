// Recompose panel — in-flight reshape of a parked (WAITING) or FAILED run.
// Two producers of the same validated change: the composer agent (in-flight
// mode, frozen progress enforced server-side) and a manual grid edit. Either
// way, applying goes through POST .../recompose — the engine re-validates the
// grid strictly, freezes the past, retires the parked run and relaunches at
// the first not-yet-done stage. Hidden while construction runs autonomously
// (the endpoint rejects it too — this just avoids a guaranteed 409).

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useIntent } from '@/contexts/IntentContext';
import { composeSessionsQuery, intentCompiledQuery } from '@/lib/intentEntry';
import { queryClient } from '@/lib/queryClient';
import { intentsService, type Intent, type IntentStage } from '@/services/intents';
import type { PhaseNode } from '@/services/workflows';
import { StageGridEditor } from '@/components/intent/StageGridEditor';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ErrorState } from '@/components/ui/empty-state';
import { displayPhase } from '@/lib/displayNames';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { AlertCircle, Loader2, Sparkles } from 'lucide-react';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  intentId: string;
  intent: Intent;
  stageRows: IntentStage[];
  mayControlStage: (id?: string) => boolean;
  /** Reload the intent detail after a successful relaunch. */
  onRelaunched: () => Promise<void> | void;
}

const POLL_MS = 2500;
const RAN_STATES = new Set(['SUCCEEDED', 'RUNNING', 'WAITING_FOR_HUMAN', 'FAILED']);

export function RecomposePanel({
  open,
  onOpenChange,
  projectId,
  intentId,
  intent,
  stageRows,
  mayControlStage,
  onRelaunched,
}: Props) {
  // The intent page's own compile and phase tree: opening the dialog reads the
  // shared entry instead of compiling again.
  const { detail, workflowPhases } = useIntent();
  const compiledRead = useQuery({ ...intentCompiledQuery(detail), enabled: open });
  const compiled = compiledRead.data ?? null;
  const phases = workflowPhases ?? [];
  const loadError = compiledRead.error
    ? compiledRead.error instanceof Error
      ? compiledRead.error.message
      : 'Failed to load the workflow'
    : null;
  const [grid, setGrid] = useState<Record<string, 'EXECUTE' | 'SKIP'> | null>(null);
  const [gridScope, setGridScope] = useState<string | null>(null);
  const [instructions, setInstructions] = useState('');
  const options = composeSessionsQuery(projectId, intentId);
  const sessionRead = useQuery({
    ...options,
    enabled: ({ state }) =>
      open && state.data?.at(-1)?.mode === 'inflight' && state.data?.at(-1)?.state === 'PENDING',
    refetchInterval: ({ state }) =>
      state.data?.at(-1)?.mode === 'inflight' && state.data?.at(-1)?.state === 'PENDING'
        ? POLL_MS
        : false,
    refetchOnWindowFocus: true,
  });
  const sessions = sessionRead.data ?? [];
  const [composing, setComposing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latest = sessions.length ? sessions[sessions.length - 1] : null;
  const latestInflight = latest?.mode === 'inflight' ? latest : null;
  const pending = latestInflight?.state === 'PENDING';

  // The run's frozen progress: any stage that ran stays EXECUTE, an
  // already-skipped stage stays SKIP — the editor locks them.
  const frozen = useMemo(() => {
    const map = new Map<string, 'EXECUTE' | 'SKIP'>();
    for (const row of stageRows) {
      if (!row.stageId) continue;
      if (RAN_STATES.has(row.state)) map.set(row.stageId, 'EXECUTE');
      else if (row.state === 'SKIPPED' && !map.has(row.stageId)) map.set(row.stageId, 'SKIP');
    }
    return map;
  }, [stageRows]);

  const initPhasePath = phases.find((p) => p.phaseId === 'initialization')?.path ?? null;
  const gridStages = useMemo(
    () =>
      (compiled?.graph.nodes ?? []).map((n) => ({
        stageId: n.stageId,
        phasePath: n.phasePath,
        order: n.order,
      })),
    [compiled],
  );
  const orderedNodes = useMemo(
    () =>
      (compiled?.graph.nodes ?? []).toSorted(
        (a, b) =>
          (a.phasePath ?? '').localeCompare(b.phasePath ?? '') ||
          a.order - b.order ||
          a.stageId.localeCompare(b.stageId),
      ),
    [compiled],
  );
  const progressBoundaryIndex = useMemo(() => {
    const currentStageIndex = intent.currentStage
      ? orderedNodes.findIndex((node) => node.stageId === intent.currentStage)
      : -1;
    if (currentStageIndex >= 0) return currentStageIndex;

    const currentPhasePath =
      phases.find(
        (phase) => phase.phaseId === intent.currentPhase || phase.path === intent.currentPhase,
      )?.path ?? null;
    const currentPhaseIndex = currentPhasePath
      ? orderedNodes.findIndex((node) => node.phasePath === currentPhasePath)
      : -1;
    if (currentPhaseIndex >= 0) return currentPhaseIndex;

    let latestRanIndex = -1;
    orderedNodes.forEach((node, index) => {
      if (frozen.get(node.stageId) === 'EXECUTE') latestRanIndex = index;
    });
    return latestRanIndex;
  }, [frozen, intent.currentPhase, intent.currentStage, orderedNodes, phases]);
  const lockedStageIds = useMemo(
    () =>
      new Set([
        ...(compiled?.graph.nodes ?? [])
          .filter((n) => initPhasePath != null && n.phasePath === initPhasePath)
          .map((n) => n.stageId),
        ...frozen.keys(),
        ...orderedNodes.slice(0, Math.max(0, progressBoundaryIndex)).map((n) => n.stageId),
      ]),
    [compiled, frozen, initPhasePath, orderedNodes, progressBoundaryIndex],
  );

  // Baseline: the intent's composed grid, else the run scope's projection,
  // always overlaid with the frozen truth.
  const baseline = useMemo(() => {
    const scopeGrid =
      (intent.scope && compiled?.scopeGrid?.[intent.scope]) ||
      compiled?.scopeGrid?.[Object.keys(compiled?.scopeGrid ?? {})[0] ?? ''] ||
      {};
    const base: Record<string, 'EXECUTE' | 'SKIP'> = {
      ...scopeGrid,
      ...intent.composedGrid,
    };
    for (const [stageId, value] of frozen) base[stageId] = value;
    return base;
  }, [intent.scope, intent.composedGrid, compiled, frozen]);

  const effectiveGrid = grid ?? baseline;

  const preserveLockedStages = (candidate: Record<string, 'EXECUTE' | 'SKIP'>) => {
    const next = { ...candidate };
    for (const stageId of lockedStageIds) {
      next[stageId] = baseline[stageId] === 'EXECUTE' ? 'EXECUTE' : 'SKIP';
    }
    return next;
  };

  const toggleStage = (stageId: string) => {
    if (lockedStageIds.has(stageId)) return;
    const next = { ...effectiveGrid };
    next[stageId] = next[stageId] === 'EXECUTE' ? 'SKIP' : 'EXECUTE';
    setGrid(next);
    if (!gridScope) setGridScope(`${intent.scope ?? 'run'}-recomposed`);
  };

  const askComposer = async () => {
    setComposing(true);
    setError(null);
    try {
      const session = await intentsService.compose(projectId, intentId, {
        mode: 'inflight',
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      });
      void queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
      queryClient.setQueryData(options.queryKey, (previous) => [...(previous ?? []), session]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Compose failed');
    } finally {
      setComposing(false);
    }
  };

  const canRelaunch = (candidate: Record<string, 'EXECUTE' | 'SKIP'>) => {
    const selected = preserveLockedStages(candidate);
    const next = orderedNodes.find(({ stageId }) => {
      if (selected[stageId] !== 'EXECUTE') return false;
      const rows = stageRows.filter((row) => row.stageId === stageId);
      return (
        !rows.length || rows.some((row) => row.state !== 'SUCCEEDED' && row.state !== 'SKIPPED')
      );
    });
    return !!next && mayControlStage(next.stageId);
  };
  const applyAndRelaunch = async (
    applyGrid: Record<string, 'EXECUTE' | 'SKIP'>,
    scopeLabel: string,
  ) => {
    setApplying(true);
    setError(null);
    try {
      await intentsService.recompose(projectId, intentId, {
        composedGrid: preserveLockedStages(applyGrid),
        scope: scopeLabel,
      });
      await onRelaunched();
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Recompose failed');
    } finally {
      setApplying(false);
    }
  };

  const dirty = grid != null;
  const gridReady = gridStages.length > 0;
  const composerBlocked = composing || pending || applying || !gridReady;
  const composerReason = !gridReady ? 'Available once the workflow grid has loaded' : undefined;

  return (
    <Dialog open={open} onOpenChange={(next) => !applying && onOpenChange(next)}>
      <DialogContent
        className="max-h-[85vh] gap-0 overflow-y-auto p-0 sm:max-w-3xl"
        data-testid="recompose-dialog"
      >
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>Reshape remaining stages</DialogTitle>
          <DialogDescription>
            Completed and running stages stay locked. Pending stages can be added or removed.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 py-5">
          {error && (
            <p className="flex items-start gap-1.5 text-xs text-destructive">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {error}
            </p>
          )}

          <div className="flex gap-2">
            <Input
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Optional steering for the composer, e.g. skip the NFR work…"
              className="text-sm"
              disabled={composerBlocked}
              data-testid="recompose-instructions"
            />
            <Button
              type="button"
              variant="secondary"
              onClick={askComposer}
              disabled={composerBlocked}
              aria-describedby={composerReason ? 'recompose-composer-reason' : undefined}
              data-testid="recompose-ask-composer"
            >
              {composing || pending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="mr-1.5 h-3.5 w-3.5" />
              )}
              {pending ? 'Composing…' : 'Ask composer'}
            </Button>
          </div>
          {composerReason && (
            <p id="recompose-composer-reason" className="-mt-2 text-xs text-muted-foreground">
              {composerReason}
            </p>
          )}

          {latestInflight?.state === 'FAILED' && (
            <p className="text-xs text-destructive" data-testid="recompose-compose-failed">
              Compose failed: {latestInflight.failureReason ?? 'unknown reason'}
            </p>
          )}

          {latestInflight?.state === 'COMPLETED' && latestInflight.proposal?.grid && (
            <div
              className="space-y-2 rounded-md border bg-muted/30 px-3 py-2.5"
              data-testid="recompose-proposal"
            >
              <p className="text-sm font-medium">
                Composer proposal: {latestInflight.proposal.scope}
              </p>
              {latestInflight.validation?.summary && (
                <p className="text-xs text-foreground">
                  Runs {latestInflight.validation.summary.executedStages} of{' '}
                  {latestInflight.validation.summary.totalStages} stages ·{' '}
                  {latestInflight.validation.summary.approvalGates} approval gates
                </p>
              )}
              {latestInflight.proposal.rationale.length > 0 && (
                <ul className="text-xs text-muted-foreground list-disc pl-4 space-y-0.5">
                  {latestInflight.proposal.rationale.slice(0, 6).map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              )}
              <Button
                type="button"
                size="sm"
                onClick={() =>
                  applyAndRelaunch(latestInflight.proposal!.grid!, latestInflight.proposal!.scope)
                }
                disabled={applying || !canRelaunch(latestInflight.proposal.grid!)}
                data-testid="recompose-apply-proposal"
              >
                {applying && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                Apply &amp; relaunch
              </Button>
            </div>
          )}

          {gridStages.length > 0 ? (
            <>
              <StageGridEditor
                stages={gridStages}
                phaseNames={Object.fromEntries(phases.map((p) => [p.path, p.name || p.phaseId]))}
                grid={effectiveGrid}
                lockedStageIds={lockedStageIds}
                disabled={applying}
                onToggle={toggleStage}
              />
              {dirty && (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => applyAndRelaunch(grid!, gridScope ?? intent.scope ?? 'composed')}
                    disabled={applying || !canRelaunch(effectiveGrid)}
                    data-testid="recompose-apply-manual"
                  >
                    {applying && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                    Apply changes &amp; relaunch
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setGrid(null);
                      setGridScope(null);
                    }}
                    disabled={applying}
                  >
                    Discard
                  </Button>
                </div>
              )}
            </>
          ) : loadError ? (
            <ErrorState
              size="section"
              live
              title="The workflow could not be loaded"
              description={loadError}
              onRetry={() => void compiledRead.refetch()}
              retrying={compiledRead.isFetching}
            />
          ) : (
            <WorkflowGridSkeleton phases={phases} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

const SKELETON_PHASES = 4;
const SKELETON_ROWS_PER_PHASE = 4;

function WorkflowGridSkeleton({ phases }: { phases: PhaseNode[] }) {
  const names = phases.length ? phases.map((p) => displayPhase(p.name || p.phaseId)) : null;
  const count = names?.length ?? SKELETON_PHASES;
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Compiling the workflow"
      className="space-y-4"
      data-testid="recompose-grid-loading"
    >
      <p className="text-xs text-muted-foreground">Compiling the workflow — usually under 30 s</p>
      {Array.from({ length: count }, (_, phaseIndex) => (
        <div key={names?.[phaseIndex] ?? phaseIndex} className="min-w-0">
          {names ? (
            <p className="text-xs font-semibold text-foreground">{names[phaseIndex]}</p>
          ) : (
            <Skeleton className="h-4 w-28" />
          )}
          <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2">
            {Array.from({ length: SKELETON_ROWS_PER_PHASE }, (_row, rowIndex) => (
              <Skeleton key={rowIndex} className="h-9 rounded-md" />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
