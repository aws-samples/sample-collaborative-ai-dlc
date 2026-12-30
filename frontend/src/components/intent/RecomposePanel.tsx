// Recompose panel — in-flight reshape of a parked (WAITING) or FAILED run.
// Two producers of the same validated change: the composer agent (in-flight
// mode, frozen progress enforced server-side) and a manual grid edit. Either
// way, applying goes through POST .../recompose — the engine re-validates the
// grid strictly and freezes the past. A parked run that supports it
// (intent.reshapeInPlace) keeps its open gate and takes the grid over after the
// current stage; any other run is retired and relaunched at the first
// not-yet-done stage, which the panel says before it is applied. Hidden while
// construction runs autonomously (the endpoint rejects it too — this just
// avoids a guaranteed 409).

import { useEffect, useMemo, useState } from 'react';
import {
  intentsService,
  type Intent,
  type IntentStage,
  type ComposeSession,
} from '@/services/intents';
import { workflowsService, type CompiledWorkflow, type PhaseNode } from '@/services/workflows';
import { StageGridEditor } from '@/components/intent/StageGridEditor';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { displayStageName } from '@/lib/displayNames';
import { AlertCircle, Loader2, Sparkles } from 'lucide-react';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  intentId: string;
  intent: Intent;
  stageRows: IntentStage[];
  mayControlStage: (id?: string) => boolean;
  workflowVersion?: number;
  /** Reload the intent detail after the change was applied. */
  onApplied: () => Promise<void> | void;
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
  workflowVersion,
  onApplied,
}: Props) {
  const [compiled, setCompiled] = useState<CompiledWorkflow | null>(null);
  const [phases, setPhases] = useState<PhaseNode[]>([]);
  const [grid, setGrid] = useState<Record<string, 'EXECUTE' | 'SKIP'> | null>(null);
  const [gridScope, setGridScope] = useState<string | null>(null);
  const [instructions, setInstructions] = useState('');
  const [sessions, setSessions] = useState<ComposeSession[]>([]);
  const [composing, setComposing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latest = sessions.length ? sessions[sessions.length - 1] : null;
  const latestInflight = latest?.mode === 'inflight' ? latest : null;
  const pending = latestInflight?.state === 'PENDING';

  const hasPinnedRelease = !!intent.methodologyRelease;
  useEffect(() => {
    // Reshape is not offered without a workflow (reshapeDisabledReason), which
    // a native intent does not have; nothing is requested for one.
    const workflowId = intent.workflowId;
    if (!open || compiled || !workflowId) return;
    let cancelled = false;
    workflowsService
      .compiled(
        workflowId,
        workflowVersion,
        intent.methodologyRelease?.releaseId,
        intent.methodologyRelease?.importerRevision,
        { projectId, intentId },
      )
      .then((c) => {
        if (!cancelled) {
          setCompiled(c);
          if (hasPinnedRelease) setPhases(c.phases ?? []);
        }
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load the workflow'));
    if (!hasPinnedRelease) {
      workflowsService
        .get(workflowId, workflowVersion)
        .then((wf) => {
          if (!cancelled) setPhases(wf.phases ?? []);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [
    open,
    compiled,
    intent.workflowId,
    intent.methodologyRelease?.releaseId,
    intent.methodologyRelease?.importerRevision,
    hasPinnedRelease,
    workflowVersion,
    projectId,
    intentId,
  ]);

  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(async () => {
      try {
        const { composes } = await intentsService.listComposes(projectId, intentId);
        setSessions(composes);
      } catch {
        /* best-effort poll */
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [pending, projectId, intentId]);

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

  // With stage skipping off for this run, POST /recompose refuses a grid that
  // drops a required stage: a node whose compiled skipBlockReason is set (the
  // server's stageSkipBlockReason). Lock the required stages the run
  // executes; a required stage outside the run stays free to add. Only an
  // explicit null unlocks, so a view without the field fails closed.
  const skippingDisabled = intent.stageSkipping !== 'enabled';
  const requiredStageIds = useMemo(
    () =>
      new Set(
        skippingDisabled
          ? orderedNodes
              .filter((n) => n.skipBlockReason !== null && baseline[n.stageId] === 'EXECUTE')
              .map((n) => n.stageId)
          : [],
      ),
    [baseline, orderedNodes, skippingDisabled],
  );
  const lockedStageIds = useMemo(
    () =>
      new Set([
        ...(compiled?.graph.nodes ?? [])
          .filter((n) => initPhasePath != null && n.phasePath === initPhasePath)
          .map((n) => n.stageId),
        ...frozen.keys(),
        ...orderedNodes.slice(0, Math.max(0, progressBoundaryIndex)).map((n) => n.stageId),
        ...requiredStageIds,
      ]),
    [compiled, frozen, initPhasePath, orderedNodes, progressBoundaryIndex, requiredStageIds],
  );
  // A proposal that drops a required stage is not applied with the stage
  // silently put back (preserveLockedStages): it would run what the proposal
  // left out. Proposals composed before the in-flight pin can still do it.
  // The required lock gets its own tooltip unless the stage is locked anyway.
  const lockReasons = useMemo(() => {
    const otherwiseLocked = new Set([
      ...frozen.keys(),
      ...orderedNodes.slice(0, Math.max(0, progressBoundaryIndex)).map((n) => n.stageId),
    ]);
    return Object.fromEntries(
      [...requiredStageIds]
        .filter((stageId) => !otherwiseLocked.has(stageId))
        .map((stageId) => [stageId, 'Required stage: stage skipping is off for this intent']),
    );
  }, [frozen, orderedNodes, progressBoundaryIndex, requiredStageIds]);
  const droppedRequired = (candidate: Record<string, 'EXECUTE' | 'SKIP'>) =>
    [...requiredStageIds].filter((stageId) => candidate[stageId] !== 'EXECUTE');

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
      setSessions((prev) => [...prev, session]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Compose failed');
    } finally {
      setComposing(false);
    }
  };

  const inPlace = intent.reshapeInPlace === true;
  const relaunchStageId = (candidate: Record<string, 'EXECUTE' | 'SKIP'>) => {
    const selected = preserveLockedStages(candidate);
    return orderedNodes.find(({ stageId }) => {
      if (selected[stageId] !== 'EXECUTE') return false;
      const rows = stageRows.filter((row) => row.stageId === stageId);
      return (
        !rows.length || rows.some((row) => row.state !== 'SUCCEEDED' && row.state !== 'SKIPPED')
      );
    })?.stageId;
  };
  const canApply = (candidate: Record<string, 'EXECUTE' | 'SKIP'>) => {
    if (inPlace) {
      const selected = preserveLockedStages(candidate);
      const changed = orderedNodes.filter(
        ({ stageId }) => (selected[stageId] === 'EXECUTE') !== (baseline[stageId] === 'EXECUTE'),
      );
      return changed.length > 0 && changed.every(({ stageId }) => mayControlStage(stageId));
    }
    const next = relaunchStageId(candidate);
    return !!next && mayControlStage(next);
  };
  // What applying does to the run, shown next to the button that does it.
  const applyEffect = (candidate: Record<string, 'EXECUTE' | 'SKIP'>) => {
    if (inPlace) {
      return 'Applies after the current stage, without a restart. Open questions and answers stay as they are.';
    }
    const next = relaunchStageId(candidate);
    if (!next) return null;
    return intent.status === 'WAITING'
      ? `This restarts the run at ${displayStageName(next)}. Open questions are withdrawn, and answers you have not submitted are not used.`
      : `This restarts the run at ${displayStageName(next)}.`;
  };
  const applyChanges = async (
    applyGrid: Record<string, 'EXECUTE' | 'SKIP'>,
    scopeLabel: string,
  ) => {
    setApplying(true);
    setError(null);
    try {
      await intentsService.recompose(projectId, intentId, {
        composedGrid: preserveLockedStages(applyGrid),
        ...(inPlace ? { inPlace: true } : { scope: scopeLabel }),
      });
      await onApplied();
      // The panel stays mounted for a run that keeps waiting.
      setGrid(null);
      setGridScope(null);
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Recompose failed');
    } finally {
      setApplying(false);
    }
  };

  const dirty = grid != null;

  return (
    <Dialog open={open} onOpenChange={(next) => !applying && onOpenChange(next)}>
      <DialogContent
        className="max-h-[85vh] gap-0 overflow-y-auto p-0 sm:max-w-3xl"
        data-testid="recompose-dialog"
      >
        <DialogHeader className="border-b px-6 py-5">
          <DialogTitle>Reshape remaining stages</DialogTitle>
          <DialogDescription>
            Completed and running stages stay locked.{' '}
            {skippingDisabled
              ? 'Stage skipping is off for this intent, so required stages stay on. Other pending stages can be added or removed.'
              : 'Pending stages can be added or removed.'}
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
              disabled={composing || pending || applying}
              data-testid="recompose-instructions"
            />
            <Button
              type="button"
              variant="secondary"
              onClick={askComposer}
              disabled={composing || pending || applying}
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
                  applyChanges(latestInflight.proposal!.grid!, latestInflight.proposal!.scope)
                }
                disabled={
                  applying ||
                  !canApply(latestInflight.proposal.grid) ||
                  droppedRequired(latestInflight.proposal.grid!).length > 0
                }
                aria-describedby={
                  droppedRequired(latestInflight.proposal.grid).length > 0
                    ? 'recompose-proposal-required'
                    : undefined
                }
                data-testid="recompose-apply-proposal"
              >
                {applying && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                {inPlace ? 'Apply' : 'Apply & relaunch'}
              </Button>
              <p className="text-xs text-muted-foreground">
                {applyEffect(latestInflight.proposal.grid)}
              </p>
              {droppedRequired(latestInflight.proposal.grid).length > 0 && (
                <p
                  id="recompose-proposal-required"
                  role="status"
                  className="text-xs text-destructive"
                  data-testid="recompose-proposal-required"
                >
                  Stage skipping is off for this intent, and this proposal drops required stages:{' '}
                  {droppedRequired(latestInflight.proposal.grid).join(', ')}. Ask the composer
                  again, or edit the grid below.
                </p>
              )}
            </div>
          )}

          {gridStages.length > 0 ? (
            <>
              <StageGridEditor
                stages={gridStages}
                phaseNames={Object.fromEntries(phases.map((p) => [p.path, p.name || p.phaseId]))}
                grid={effectiveGrid}
                lockedStageIds={lockedStageIds}
                lockReasons={lockReasons}
                disabled={applying}
                onToggle={toggleStage}
              />
              {dirty && (
                <p className="text-xs text-muted-foreground" data-testid="recompose-effect">
                  {applyEffect(effectiveGrid)}
                </p>
              )}
              {dirty && (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => applyChanges(grid!, gridScope ?? intent.scope ?? 'composed')}
                    disabled={applying || !canApply(effectiveGrid)}
                    data-testid="recompose-apply-manual"
                  >
                    {applying && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
                    {inPlace ? 'Apply changes' : 'Apply changes & relaunch'}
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
          ) : (
            <p className="text-xs text-muted-foreground">Loading the workflow grid…</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
