import { useState, useEffect, useCallback, useMemo, useRef, useId } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router';
import {
  workflowsService,
  type Workflow,
  type WorkflowSummary,
  type PhaseNodeInput,
  type CompiledWorkflow,
  type ExecutionPreview,
  type ExecutionPreviewIssue,
} from '@/services/workflows';
import { blocksService, type Block } from '@/services/blocks';
import { WorkflowInsights } from '@/components/blocks/WorkflowInsights';
import { WorkflowScopeGraph } from '@/components/v2';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { TechnicalDetails } from '@/components/ui/technical-details';
import { PageHeader } from '@/components/ui/page-header';
import { Disclosure } from '@/components/ui/disclosure';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Skeleton } from '@/components/ui/skeleton';
import { LoadingState } from '@/components/ui/empty-state';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { CheckCircle2, X, Lock, Loader2, Plus, GitBranch } from 'lucide-react';
import { BlockPalette } from './composer/BlockPalette';
import { PhaseLanes } from './composer/PhaseLanes';
import { StageEditModal } from './composer/StageEditModal';
import { DEFAULT_PHASE_NODES } from './composer/defaultPhases';
import { ScopeBuilder } from './composer/ScopeBuilder';
import {
  displayPhasePathForPlacement,
  stageLabel,
  visibleWorkflowPhases,
} from './composer/phaseDisplay';
import { mergeReleaseLibraryBlocks } from '@/components/blocks/stageReferenceOptions';
import {
  loadWorkflowLibraryRelease,
  type WorkflowLibraryRelease,
} from './composer/workflowLibraryRelease';
import type { ReleaseBlock } from '@/services/aidlcReleases';
import { useUnsavedChangesGuard } from '@/components/UnsavedChangesGuard';
import { queryClient } from '@/lib/queryClient';
import {
  blocksQuery,
  workflowCompiledQuery,
  workflowDetailQuery,
  workflowPreviewQuery,
} from '@/lib/authoringQueries';
import { useQueryData } from '@/hooks/useQueryData';
import { qk } from '@/lib/queryKeys';
import { commonPrefix, humanizeSlug, stripCommonPrefix } from '@/lib/displayNames';
import { cn } from '@/lib/utils';
import {
  countedPlacements,
  describePlanIssue,
  formatIssueCounts,
  formatPlanCounts,
  formatPlanShape,
  issueStageIds,
  planSummary,
  type DescribedPlanIssue,
  type PlanIssueNames,
} from '@/lib/planSummary';

// The compiled view is cached per workflow + library release
// (workflowCompiledQuery): within its window a reopened composer reuses the
// ~2 s compile. A release that cannot be read falls back to the live library
// unless it was explicitly selected.
type ReleaseRef = Pick<WorkflowLibraryRelease, 'releaseId' | 'explicit'> | null;
const compiledQuery = (workflowId: string, release: ReleaseRef) =>
  workflowCompiledQuery(workflowId, release?.releaseId ?? null, {
    explicit: release?.explicit ?? false,
  });

// What the cache already holds for this workflow: the detail and the stage
// and scope libraries.
const cachedDetail = (workflowId: string | undefined) =>
  workflowId
    ? queryClient.getQueryState<Workflow>(workflowDetailQuery(workflowId).queryKey)?.data
    : undefined;
const cachedBlocks = (type: 'stage' | 'scope') =>
  queryClient.getQueryState<Block[]>(blocksQuery(type).queryKey)?.data;

// The release a merged library entry came from, or null for a library block.
const releaseOrigin = (block: Block | undefined): string | null =>
  block?.source === 'release' && typeof block.releaseId === 'string' ? block.releaseId : null;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

// The board's caption when the plan check could not use the release new
// intents run, or names the version the author selected.
function WorkflowReleaseStatus({
  release,
  compiled,
  preview,
  previewSettled,
  previewFailed,
  activeScope,
  className,
}: {
  release: { releaseId: string; label: string; explicit: boolean } | null;
  compiled: CompiledWorkflow | null;
  preview: ExecutionPreview | null;
  previewSettled: boolean;
  // No preview could be read at all, so there was no plan check to report.
  previewFailed: boolean;
  activeScope: string | null;
  className?: string;
}) {
  if (!release) return null;
  if (activeScope && previewSettled && previewFailed)
    return (
      <p
        className={cn('text-xs text-warning-fg', className)}
        data-testid="composer-plan-check-unavailable"
        title={release.releaseId}
      >
        Plan check unavailable: the execution preview couldn&apos;t be loaded
      </p>
    );
  const checked =
    compiled?.libraryRelease === release.releaseId &&
    previewSettled &&
    (!activeScope || preview?.libraryRelease === release.releaseId);
  // An explicitly chosen version is named once it checked; the stable default needs no caption.
  if (checked)
    return release.explicit ? (
      <p
        className={cn('text-xs text-muted-foreground', className)}
        data-testid="composer-library-release"
        title={release.releaseId}
      >
        Checked against {release.label} (selected version)
      </p>
    ) : null;
  if (!compiled || !previewSettled) return null;
  return (
    <p
      className={cn('text-xs text-warning-fg', className)}
      data-testid="composer-library-release-unavailable"
      title={release.releaseId}
    >
      {release.label}
      {release.explicit
        ? ' could not be checked. The selected version was not substituted.'
        : " (stable) couldn't be read: checked against the library only, which new intents don't run"}
    </p>
  );
}

export default function WorkflowComposer() {
  const navigate = useNavigate();
  const { workflowId } = useParams<{ workflowId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedLibraryRelease = searchParams.get('libraryRelease') || null;
  const requestedView = searchParams.get('view');
  const normalizeView = (view: string | null): 'compose' | 'scopes' | 'validate' =>
    view === 'scopes' || view === 'validate' ? view : 'compose';
  const libraryReleaseQuery = requestedLibraryRelease
    ? `?libraryRelease=${encodeURIComponent(requestedLibraryRelease)}`
    : '';

  // Seeded from the cache so a warm open paints the header and lanes in the
  // first frame; the load below revalidates.
  const [workflow, setWorkflow] = useState<Workflow | null>(() => cachedDetail(workflowId) ?? null);
  const [stageLib, setStageLib] = useState<Block[]>(() => cachedBlocks('stage') ?? []);
  const [scopeLib, setScopeLib] = useState<Block[]>(() => cachedBlocks('scope') ?? []);
  // The stage library has arrived, so the lanes can name stages.
  const [libraryReady, setLibraryReady] = useState(() => cachedBlocks('stage') !== undefined);
  // The scope library has arrived, so the Scopes panel can name and reuse scopes.
  const [scopesReady, setScopesReady] = useState(() => cachedBlocks('scope') !== undefined);
  const [compiled, setCompiled] = useState<CompiledWorkflow | null>(null);
  // The compiled view has answered (or failed) for the current load.
  const [compiledSettled, setCompiledSettled] = useState(false);
  const [preview, setPreview] = useState<ExecutionPreview | null>(null);
  const [previewSettled, setPreviewSettled] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  // The selected version's plan check failed. Kept apart from load and save
  // errors so the next check, failed or not, replaces it.
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [workbenchMode, setWorkbenchMode] = useState<'compose' | 'scopes' | 'validate'>(() =>
    normalizeView(requestedView),
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [diagramOpen, setDiagramOpen] = useState(false);
  const [loading, setLoading] = useState(() => cachedDetail(workflowId) === undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  useEffect(() => {
    if (!success) return;
    const timer = window.setTimeout(() => setSuccess(null), 5000);
    return () => window.clearTimeout(timer);
  }, [success]);
  const [editingStageId, setEditingStageId] = useState<string | null>(null);
  const [editingPhasePath, setEditingPhasePath] = useState<string | null>(null);
  const [activeScope, setActiveScope] = useState<string | null>(null);
  // With release pinning on, a new intent runs the stable release's library
  // in place of the SYSTEM rows, so the plan check previews the live workflow
  // over it (issue #607). Null for a SYSTEM workflow, whose pinned intents run
  // the release's own copy, and whenever no stable release is in force.
  const [libraryRelease, setLibraryRelease] = useState<{
    releaseId: string;
    label: string;
    explicit: boolean;
  } | null>(null);

  // The release's scope blocks from the last load, merged under the library's
  // own scopes on every refresh.
  const releaseScopesRef = useRef<ReleaseBlock[] | null>(null);

  const readOnly = workflow?.readOnly ?? false;

  // The workflow and release the loaded state belongs to. Until the current
  // request key has resolved its release, nothing from a previous key may be
  // shown, edited or refreshed: a failed switch must not leave the old version
  // in charge. The compiled view and the preview follow, in parallel.
  const requestKey = `${workflowId ?? ''}\n${requestedLibraryRelease ?? ''}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const contextReady = loadedKey === requestKey;
  // Nothing is editable until the (workflow, version) pair has loaded: the
  // palette, lanes and scopes would otherwise act on the raw library.
  const locked = readOnly || !contextReady;

  const loadGeneration = useRef(0);
  // A route or release change owns a new load; stale responses cannot retarget it.
  // Order: the workflow alone renders the header; the stage library the
  // lanes (the scope library only the Scopes panel); the release then starts
  // the compiled view and the preview together. Each read is served from the
  // cache when fresh, so a warm open makes no request until the release.
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    const current = () => generation === loadGeneration.current;
    loadedKeyRef.current = null;
    setLoadedKey(null);
    const seeded = cachedDetail(workflowId);
    const seededStages = cachedBlocks('stage');
    const seededScopes = cachedBlocks('scope');
    setWorkflow(seeded ?? null);
    setCompiled(null);
    setCompiledSettled(false);
    setLibraryRelease(null);
    setStageLib(seededStages ?? []);
    setScopeLib(seededScopes ?? []);
    setLibraryReady(seededStages !== undefined);
    setScopesReady(seededScopes !== undefined);
    setSuccess(null);
    releaseScopesRef.current = null;
    if (!workflowId) return;
    setLoading(seeded === undefined);
    setError(null);
    let release: WorkflowLibraryRelease | null = null;
    try {
      const stagesRequest = queryClient.fetchQuery(blocksQuery('stage'));
      const scopesRequest = queryClient.fetchQuery(blocksQuery('scope'));
      stagesRequest
        .then((stages) => {
          if (!current()) return;
          setStageLib(stages);
          setLibraryReady(true);
        })
        .catch(() => undefined);
      scopesRequest
        .then((scopes) => {
          if (!current()) return;
          setScopeLib(scopes);
          setScopesReady(true);
        })
        .catch(() => undefined);
      const nextWorkflow = await queryClient.fetchQuery(workflowDetailQuery(workflowId));
      if (!current()) return;
      setWorkflow(nextWorkflow);
      setLoading(false);
      const releaseRequest = loadWorkflowLibraryRelease(
        nextWorkflow.readOnly,
        requestedLibraryRelease,
      );
      releaseRequest.catch(() => undefined);
      const [stages, scopes] = await Promise.all([stagesRequest, scopesRequest]);
      if (!current()) return;
      release = await releaseRequest;
      if (!current()) return;
      setLibraryRelease(release);
      setStageLib(mergeReleaseLibraryBlocks(stages, release?.stages ?? null));
      setLibraryReady(true);
      releaseScopesRef.current = release?.scopes ?? null;
      setScopeLib(mergeReleaseLibraryBlocks(scopes, release?.scopes ?? null));
      setScopesReady(true);
      loadedKeyRef.current = requestKey;
      setLoadedKey(requestKey);
    } catch (e) {
      if (current()) {
        setWorkflow(null);
        setError(e instanceof Error ? e.message : 'Failed to load workflow');
        setLoading(false);
        setCompiledSettled(true);
      }
      return;
    }
    // The compiled view is derived: when it fails the editor stays usable and
    // the error says why the plan check is missing.
    try {
      const view = await queryClient.fetchQuery(compiledQuery(workflowId, release));
      if (current()) setCompiled(view);
    } catch (e) {
      if (current()) setError(e instanceof Error ? e.message : 'Failed to compile workflow');
    } finally {
      if (current()) setCompiledSettled(true);
    }
  }, [workflowId, requestedLibraryRelease, requestKey]);

  // Silent refresh — re-fetches workflow + compiled without touching loading.
  // Only for the context this callback was created with, and only once loaded.
  const refresh = useCallback(async () => {
    const generation = loadGeneration.current;
    if (!workflowId || loadedKeyRef.current !== requestKey) return;
    try {
      const [wf, comp, scopes] = await Promise.all([
        queryClient.fetchQuery({ ...workflowDetailQuery(workflowId), staleTime: 0 }),
        queryClient.fetchQuery({ ...compiledQuery(workflowId, libraryRelease), staleTime: 0 }),
        queryClient.fetchQuery({ ...blocksQuery('scope'), staleTime: 0 }),
      ]);
      if (generation !== loadGeneration.current || loadedKeyRef.current !== requestKey) return;
      setWorkflow(wf);
      setCompiled(comp);
      // Same precedence as the load: the member's library scopes over the
      // release's. A scope created since the load is in the library now, so a
      // later add reuses it instead of creating it again.
      setScopeLib(mergeReleaseLibraryBlocks(scopes, releaseScopesRef.current));
    } catch (e) {
      setError(
        `The latest workflow state could not be refreshed. ${
          e instanceof Error ? e.message : 'Try reloading this workflow.'
        }`,
      );
    }
  }, [workflowId, libraryRelease, requestKey]);

  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current += 1;
    };
  }, [load]);

  const flash = (msg: string) => {
    setSuccess(msg);
    setError(null);
  };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : 'Action failed');

  // ── META ──
  const [name, setName] = useState(() => workflow?.name ?? '');
  const [objective, setObjective] = useState(() => workflow?.objective ?? '');
  const metaDirty = Boolean(
    workflow && (name !== workflow.name || objective !== workflow.objective),
  );
  useUnsavedChangesGuard(metaDirty);
  // The fields follow the workflow while they are untouched: a cached detail
  // revalidated by the load re-seeds them; an edit in progress is kept.
  const seededMeta = useRef<{ id: string; name: string; objective: string } | null>(
    workflow ? { id: workflow.id, name: workflow.name, objective: workflow.objective } : null,
  );
  useEffect(() => {
    if (!workflow) return;
    const previous = seededMeta.current;
    seededMeta.current = { id: workflow.id, name: workflow.name, objective: workflow.objective };
    const pristine =
      previous === null ||
      previous.id !== workflow.id ||
      (name === previous.name && objective === previous.objective);
    if (!pristine) return;
    setName(workflow.name);
    setObjective(workflow.objective);
    // Only the workflow's own fields re-seed; typing must not re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflow?.id, workflow?.name, workflow?.objective]);
  useEffect(() => {
    setWorkbenchMode(normalizeView(requestedView));
  }, [requestedView]);
  useEffect(() => {
    if (!metaDirty) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [metaDirty]);

  const changeWorkbenchMode = (mode: string) => {
    const nextMode = normalizeView(mode);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (nextMode === 'compose') next.delete('view');
      else next.set('view', nextMode);
      return next;
    });
  };
  const saveMeta = async () => {
    if (!workflowId) return;
    setSaving(true);
    try {
      await workflowsService.update(workflowId, { name, objective });
      flash('Saved.');
      await refresh();
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };

  // ── Phases ──
  const existingPhases = () =>
    (workflow?.phases ?? []).map((p) => ({
      phaseId: p.phaseId,
      name: p.name,
      path: p.path,
      kind: p.kind,
    }));

  const replacePhases = async (nodes: PhaseNodeInput[]) => {
    if (!workflowId) return;
    setSaving(true);
    try {
      const updated = await workflowsService.putPhases(workflowId, nodes);
      setWorkflow(updated);
      flash('Phase tree updated.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const createPhase = async () => {
    const topPaths = existingPhases()
      .filter((phase) => !phase.path.includes('.'))
      .map((phase) => phase.path);
    let max = 0;
    for (const path of topPaths) {
      const parsed = Number.parseInt(path.split('.')[0], 10);
      if (Number.isFinite(parsed) && parsed > max) max = parsed;
    }
    const path = String(max + 1).padStart(2, '0');
    setEditingPhasePath(path);
    await replacePhases([
      ...existingPhases(),
      { phaseId: `phase-${path.replaceAll('.', '-')}`, name: 'New phase', path, kind: 'phase' },
    ]);
  };

  const renamePhase = async (path: string, rawName: string) => {
    const nextName = rawName.trim();
    setEditingPhasePath(null);
    if (!nextName) return;
    await replacePhases(
      existingPhases().map((phase) => (phase.path === path ? { ...phase, name: nextName } : phase)),
    );
  };

  const removePhase = (path: string) => {
    replacePhases(
      existingPhases().filter((p) => p.path !== path && !p.path.startsWith(`${path}.`)),
    );
  };

  const applySkeleton = () => replacePhases(DEFAULT_PHASE_NODES);

  // ── Placements ──
  const addPlacement = async (stageId: string, phasePath?: string | null) => {
    if (!workflowId || !workflow) return;
    // Optimistic: add placement locally
    setWorkflow((prev) => {
      if (!prev) return prev;
      const already = prev.placements.find((p) => p.stageId === stageId);
      if (already) return prev;
      return {
        ...prev,
        placements: [
          ...prev.placements,
          {
            stageId,
            stageTenant: 'default',
            pinnedVersion: null,
            phasePath: phasePath ?? null,
            order: prev.placements.length,
            scopeMembership: {},
          },
        ],
      };
    });
    setSaving(true);
    try {
      await workflowsService.addPlacement(workflowId, { stageId, phasePath: phasePath ?? null });
      flash('Stage placed.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const onDropStage = async (stageId: string, phasePath: string | null) => {
    if (!workflowId || !workflow) return;
    // Optimistic: move placement locally
    setWorkflow((prev) => {
      if (!prev) return prev;
      const existing = prev.placements.find((p) => p.stageId === stageId);
      if (existing) {
        return {
          ...prev,
          placements: prev.placements.map((p) => (p.stageId === stageId ? { ...p, phasePath } : p)),
        };
      }
      // New placement
      return {
        ...prev,
        placements: [
          ...prev.placements,
          {
            stageId,
            stageTenant: 'default',
            pinnedVersion: null,
            phasePath,
            order: prev.placements.length,
            scopeMembership: {},
          },
        ],
      };
    });
    setSaving(true);
    try {
      const existing = workflow.placements.find((p) => p.stageId === stageId);
      if (existing) {
        await workflowsService.updatePlacement(workflowId, stageId, { phasePath });
      } else {
        await workflowsService.addPlacement(workflowId, { stageId, phasePath });
      }
      flash(existing ? 'Stage moved.' : 'Stage placed.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const onReorderPlacement = async (
    stageId: string,
    targetPhasePath: string | null,
    targetIndex: number,
  ) => {
    if (!workflowId || !workflow) return;

    const dragged = workflow.placements.find((p) => p.stageId === stageId);
    if (!dragged) return;

    const sourcePhasePath = dragged.phasePath;

    const targetLane = workflow.placements
      .filter((p) => (targetPhasePath === null ? !p.phasePath : p.phasePath === targetPhasePath))
      .toSorted((a, b) => a.order - b.order);

    const targetLaneWithoutDragged = targetLane.filter((p) => p.stageId !== stageId);

    const sourceIndex = targetLane.findIndex((p) => p.stageId === stageId);
    const adjustedIndex =
      sourceIndex !== -1 && sourceIndex < targetIndex ? targetIndex - 1 : targetIndex;
    const clampedIndex = Math.min(adjustedIndex, targetLaneWithoutDragged.length);
    const newTargetLane = [
      ...targetLaneWithoutDragged.slice(0, clampedIndex),
      { ...dragged, phasePath: targetPhasePath },
      ...targetLaneWithoutDragged.slice(clampedIndex),
    ];

    const targetUpdates: { stageId: string; order: number; phasePath: string | null }[] = [];
    newTargetLane.forEach((p, i) => {
      if (p.order !== i || p.stageId === stageId) {
        targetUpdates.push({ stageId: p.stageId, order: i, phasePath: targetPhasePath });
      }
    });

    const sourceUpdates: { stageId: string; order: number }[] = [];
    if (
      sourcePhasePath !== targetPhasePath ||
      (sourcePhasePath === null && targetPhasePath !== null) ||
      (sourcePhasePath !== null && targetPhasePath === null)
    ) {
      const sourceLane = workflow.placements
        .filter((p) => (sourcePhasePath === null ? !p.phasePath : p.phasePath === sourcePhasePath))
        .filter((p) => p.stageId !== stageId)
        .toSorted((a, b) => a.order - b.order);
      sourceLane.forEach((p, i) => {
        if (p.order !== i) {
          sourceUpdates.push({ stageId: p.stageId, order: i });
        }
      });
    }

    setWorkflow((prev) => {
      if (!prev) return prev;
      const updatesMap = new Map<string, { order: number; phasePath?: string | null }>();
      for (const u of targetUpdates) {
        updatesMap.set(u.stageId, { order: u.order, phasePath: u.phasePath });
      }
      for (const u of sourceUpdates) {
        const existing = updatesMap.get(u.stageId);
        if (existing) {
          existing.order = u.order;
        } else {
          updatesMap.set(u.stageId, { order: u.order });
        }
      }
      return {
        ...prev,
        placements: prev.placements.map((p) => {
          const upd = updatesMap.get(p.stageId);
          if (!upd) return p;
          return {
            ...p,
            order: upd.order,
            ...(upd.phasePath !== undefined ? { phasePath: upd.phasePath } : {}),
          };
        }),
      };
    });

    setSaving(true);
    try {
      // Each placement update publishes a new workflow version, and the backend
      // rejects a save that computed a version another save already published.
      // Sending the updates one at a time keeps a reorder from conflicting with
      // its own requests.
      for (const u of targetUpdates) {
        await workflowsService.updatePlacement(workflowId, u.stageId, {
          phasePath: u.phasePath,
          order: u.order,
        });
      }
      for (const u of sourceUpdates) {
        if (!targetUpdates.some((t) => t.stageId === u.stageId)) {
          await workflowsService.updatePlacement(workflowId, u.stageId, { order: u.order });
        }
      }
      flash('Stage order saved.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const removePlacement = async (stageId: string) => {
    if (!workflowId) return;
    // Optimistic: remove locally
    setWorkflow((prev) => {
      if (!prev) return prev;
      return { ...prev, placements: prev.placements.filter((p) => p.stageId !== stageId) };
    });
    setSaving(true);
    try {
      await workflowsService.removePlacement(workflowId, stageId);
      flash('Placement removed.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  // ── Scopes ──
  const removeScope = async (scopeId: string) => {
    if (!workflowId || !workflow) return;
    // Optimistic
    setWorkflow((prev) => {
      if (!prev) return prev;
      return { ...prev, scopeRefs: prev.scopeRefs.filter((r) => r.scopeId !== scopeId) };
    });
    setSaving(true);
    try {
      await workflowsService.removeScopeRef(workflowId, scopeId);
      flash('Scope removed.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const saveScopeMembership = async ({
    scopeId,
    name: scopeName,
    stageIds,
    createBlock,
    setDefault,
  }: {
    scopeId: string;
    name: string;
    stageIds: string[];
    createBlock: boolean;
    setDefault: boolean;
  }) => {
    if (!workflowId || !workflow) return;
    setSaving(true);
    try {
      if (createBlock) {
        await blocksService.create('scope', {
          id: scopeId,
          name: scopeName,
          description: '',
        });
      }
      const scopeTenant =
        (createBlock ? 'default' : scopeLib.find((scope) => scope.id === scopeId)?.tenantId) ??
        'SYSTEM';
      const updated = await workflowsService.putScopeMembership(
        workflowId,
        scopeId,
        stageIds,
        scopeTenant,
      );
      setWorkflow(updated);
      if (setDefault && updated.defaultScope !== scopeId) {
        await workflowsService.update(workflowId, { defaultScope: scopeId });
      }
      setActiveScope(scopeId);
      flash('Scope saved.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  // Per-cell in-flight tracking for race-safe toggle coalescing.
  const toggleInFlightRef = useRef<Map<string, boolean>>(new Map());
  const togglePendingRef = useRef<Map<string, 'EXECUTE' | 'SKIP'>>(new Map());
  const computedMembershipRef = useRef<Record<string, 'EXECUTE' | 'SKIP'> | null>(null);

  const toggleCell = async (stageId: string, scopeId: string, next: 'EXECUTE' | 'SKIP') => {
    if (!workflowId || !workflow) return;
    const key = `${stageId}:${scopeId}`;

    // Always optimistic — UI updates instantly on every click.
    setWorkflow((prev) => {
      if (!prev) return prev;
      const updated = prev.placements.map((p) =>
        p.stageId === stageId
          ? { ...p, scopeMembership: { ...p.scopeMembership, [scopeId]: next } }
          : p,
      );
      const target = updated.find((p) => p.stageId === stageId);
      computedMembershipRef.current = target ? { ...target.scopeMembership } : null;
      return { ...prev, placements: updated };
    });

    const membership = computedMembershipRef.current ?? { [scopeId]: next };

    // If a request for this cell is already in-flight, store as pending and return.
    // The in-flight request's completion handler will fire the follow-up.
    if (toggleInFlightRef.current.get(key)) {
      togglePendingRef.current.set(key, next);
      return;
    }

    // Mark in-flight and fire the network write.
    toggleInFlightRef.current.set(key, true);
    setSaving(true);
    try {
      await workflowsService.updatePlacement(workflowId, stageId, { scopeMembership: membership });
    } catch (e) {
      fail(e);
    }

    // Drain any pending clicks that arrived during in-flight PUTs.
    while (togglePendingRef.current.has(key)) {
      const pending = togglePendingRef.current.get(key)!;
      togglePendingRef.current.delete(key);
      setWorkflow((prev) => {
        if (!prev) return prev;
        const target = prev.placements.find((p) => p.stageId === stageId);
        computedMembershipRef.current = target ? { ...target.scopeMembership } : null;
        return prev;
      });
      const freshMembership = computedMembershipRef.current ?? { [scopeId]: pending };
      try {
        await workflowsService.updatePlacement(workflowId, stageId, {
          scopeMembership: freshMembership,
        });
      } catch (e) {
        fail(e);
      }
    }

    toggleInFlightRef.current.delete(key);
    await refresh();
    setSaving(false);
  };

  const listedWorkflows = useQueryData<WorkflowSummary[]>(loading ? qk.workflows() : null);
  const listSummary = listedWorkflows?.find((summary) => summary.id === workflowId);

  const stagesById = useMemo(
    () => Object.fromEntries(stageLib.map((s) => [s.id, s])) as Record<string, Block>,
    [stageLib],
  );

  const visibleStageLib = useMemo(
    // Offered to add: not initialization, and resolvable on the selected release.
    () => stageLib.filter((stage) => stage.phase !== 'initialization' && !stage.notInRelease),
    [stageLib],
  );

  const scopeIds = useMemo(
    () => (workflow ? workflow.scopeRefs.map((scopeRef) => scopeRef.scopeId) : []),
    [workflow],
  );

  useEffect(() => {
    if (scopeIds.length === 0) {
      setActiveScope(null);
      return;
    }
    setActiveScope((prev) => {
      if (prev && scopeIds.includes(prev)) return prev;
      if (workflow?.defaultScope && scopeIds.includes(workflow.defaultScope)) {
        return workflow.defaultScope;
      }
      return scopeIds[0] ?? null;
    });
  }, [scopeIds, workflow?.defaultScope]);

  useEffect(() => {
    if (!workflowId || !activeScope || !contextReady) {
      setPreview(null);
      setPreviewFailed(false);
      setPreviewError(null);
      setPreviewSettled(true);
      return;
    }
    let cancelled = false;
    setPreviewSettled(false);
    setPreviewFailed(false);
    setPreviewError(null);
    // Same fallback as the compiled view; the label then says the release was
    // not used. An explicit selection never changes versions.
    queryClient
      .fetchQuery(
        workflowPreviewQuery(
          workflowId,
          activeScope,
          workflow?.version,
          libraryRelease?.releaseId ?? null,
          { explicit: libraryRelease?.explicit },
        ),
      )
      .then((next) => {
        if (!cancelled) setPreview(next);
      })
      .catch(() => {
        if (!cancelled) {
          setPreview(null);
          setPreviewFailed(true);
          if (libraryRelease?.explicit) {
            setPreviewError(
              `${libraryRelease.label} could not be checked for this scope. The selected version was not substituted.`,
            );
          }
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [activeScope, workflowId, workflow?.version, libraryRelease, contextReady]);

  // The placements on the board: the one denominator every count uses.
  const boardPlacements = useMemo(
    () => (workflow ? countedPlacements(workflow.placements, workflow.phases, stagesById) : []),
    [workflow, stagesById],
  );

  const stageMeta = useMemo(() => {
    const meta: Record<string, { number: string; name: string; phase: string }> = {};
    if (workflow) {
      boardPlacements
        .toSorted((a, b) => {
          const ap = displayPhasePathForPlacement(a, workflow.phases, stagesById) ?? '';
          const bp = displayPhasePathForPlacement(b, workflow.phases, stagesById) ?? '';
          return ap === bp ? a.order - b.order : ap.localeCompare(bp);
        })
        .forEach((p, i) => {
          const block = stagesById[p.stageId];
          const phase = displayPhasePathForPlacement(p, workflow.phases, stagesById);
          meta[p.stageId] = {
            number: String(i + 1),
            name: block?.name ?? p.stageId,
            phase: phase ?? '00',
          };
        });
    }
    return meta;
  }, [boardPlacements, stagesById, workflow]);

  // Source of truth for scope membership is placement.scopeMembership. The
  // backend's compiled.scopeGrid is the same data transposed (scope→stage), but
  // the SYSTEM seed ships it empty, so we transpose from the source ourselves.
  const compiledView = useMemo(() => {
    if (!compiled || !workflow) return compiled;
    const grid: Record<string, Record<string, 'EXECUTE' | 'SKIP'>> = {};
    for (const p of workflow.placements) {
      for (const [scope, value] of Object.entries(p.scopeMembership ?? {})) {
        (grid[scope] ??= {})[p.stageId] = value;
      }
    }
    return Object.keys(grid).length > 0 ? { ...compiled, scopeGrid: grid } : compiled;
  }, [compiled, workflow]);

  const graphCompiled = useMemo(() => {
    if (!compiledView || !workflow) return compiledView;
    const visiblePhasePaths = new Set(
      visibleWorkflowPhases(workflow.phases).map((phase) => phase.path),
    );
    const displayPathByStage = new Map(
      workflow.placements.map((placement) => [
        placement.stageId,
        displayPhasePathForPlacement(placement, workflow.phases, stagesById),
      ]),
    );
    const visibleGraphStageIds = new Set(
      workflow.placements
        .filter(
          (placement) =>
            stagesById[placement.stageId]?.phase !== 'initialization' &&
            (displayPathByStage.get(placement.stageId) === null ||
              visiblePhasePaths.has(displayPathByStage.get(placement.stageId) ?? '')),
        )
        .map((placement) => placement.stageId),
    );
    return {
      ...compiledView,
      graph: {
        ...compiledView.graph,
        nodes: compiledView.graph.nodes
          .filter((node) => visibleGraphStageIds.has(node.stageId))
          .map((node) => ({
            ...node,
            phasePath: displayPathByStage.get(node.stageId) ?? node.phasePath,
          })),
        edges: compiledView.graph.edges.filter(
          (edge) => visibleGraphStageIds.has(edge.from) && visibleGraphStageIds.has(edge.to),
        ),
      },
    };
  }, [compiledView, workflow, stagesById]);

  // One sentence for the whole page: which scope, how much of the
  // workflow it runs, and whether the plan has issues. Every count on the page
  // comes from planSummary over the board's placements.
  const scopeName = useCallback(
    (scopeId: string) =>
      scopeLib.find((block) => block.id === scopeId)?.name ?? humanizeSlug(scopeId),
    [scopeLib],
  );
  const stageName = useCallback(
    (stageId: string) => {
      const label = stageLabel(stageId, stagesById[stageId]);
      return label.variant ? `${label.name} (${label.variant})` : label.name;
    },
    [stagesById],
  );
  // The Validate scope picker drops the prefix every scope shares ("Collab-dev")
  // and shows it once, like the Scopes panel does.
  const scopePicker = useMemo(() => {
    const fullNames = scopeIds.map(scopeName);
    const short = stripCommonPrefix(fullNames);
    return {
      prefix: commonPrefix(fullNames),
      shortName: new Map(scopeIds.map((scopeId, index) => [scopeId, short[index]])),
    };
  }, [scopeIds, scopeName]);
  const summary = useMemo(() => planSummary(preview, boardPlacements), [preview, boardPlacements]);
  const boardStageIds = useMemo(
    () => new Set(boardPlacements.map((placement) => placement.stageId)),
    [boardPlacements],
  );
  const issueCount = summary.errors + summary.warnings;
  const issueNames = useMemo<PlanIssueNames>(
    () => ({ stageName, scopeName, scope: activeScope ? scopeName(activeScope) : null }),
    [stageName, scopeName, activeScope],
  );
  const planIssues = useMemo(
    () => [
      ...(preview?.errors ?? []).map((issue) => ({
        severity: 'error' as const,
        issue,
        described: describePlanIssue(issue, issueNames),
      })),
      ...(preview?.warnings ?? []).map((issue) => ({
        severity: 'warning' as const,
        issue,
        described: describePlanIssue(issue, issueNames),
      })),
    ],
    [preview, issueNames],
  );
  const branchIssuesByStage = useMemo(() => {
    const issues: Record<string, string[]> = {};
    for (const { described } of planIssues) {
      for (const stageId of described.stageIds) {
        (issues[stageId] ??= []).push(described.sentence);
      }
    }
    return issues;
  }, [planIssues]);

  if (loading && listSummary) {
    // The list row already names the workflow: its header paints at once and
    // only the board waits for the detail.
    return (
      <div className="h-full overflow-y-auto">
        <div className="flex flex-col gap-4">
          <PageHeader
            title={listSummary.name}
            backTo={{ href: `/workflows${libraryReleaseQuery}`, label: 'Back to workflows' }}
            subtitle={
              listSummary.objective && listSummary.objective.trim() !== listSummary.name.trim()
                ? listSummary.objective
                : undefined
            }
          />
          <LoadingState label="Loading workflow" lines={4} />
        </div>
      </div>
    );
  }
  if (loading) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading workflow"
        className="flex flex-col gap-4"
      >
        <span className="sr-only">Loading workflow</span>
        <Skeleton className="h-8 w-28" />
        <Skeleton className="h-7 w-72" />
        <Skeleton className="h-4 w-96 max-w-full" />
        <Skeleton className="h-9 w-64" />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-72" />
          ))}
        </div>
      </div>
    );
  }
  if (!workflow) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
        <span>{error ?? 'Workflow not found.'}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  }

  const placedStageIds = new Set(workflow.placements.map((p) => p.stageId));
  const scopeDescriptions =
    scopeIds.length > 0
      ? Object.fromEntries(
          scopeIds
            .map((scopeId) => scopeLib.find((block) => block.id === scopeId))
            .filter((block): block is Block => !!block)
            .map((block) => [block.id, block.description ?? block.name]),
        )
      : undefined;
  const visiblePhases = visibleWorkflowPhases(workflow.phases).map((p) => ({
    path: p.path,
    name: p.name,
  }));
  const validateHref = `/workflows/${workflow.id}?${new URLSearchParams({
    ...(requestedLibraryRelease ? { libraryRelease: requestedLibraryRelease } : {}),
    view: 'validate',
  }).toString()}`;
  const scopesHref = `/workflows/${workflow.id}?${new URLSearchParams({
    ...(requestedLibraryRelease ? { libraryRelease: requestedLibraryRelease } : {}),
    view: 'scopes',
  }).toString()}`;
  const hasGraph = Boolean(graphCompiled && graphCompiled.graph.nodes.length > 0);

  return (
    <div className="h-full overflow-y-auto">
      <div className="flex flex-col gap-4">
        <PageHeader
          title={workflow.name}
          backTo={{ href: `/workflows${libraryReleaseQuery}`, label: 'Back to workflows' }}
          subtitle={
            workflow.objective && workflow.objective.trim() !== workflow.name.trim()
              ? workflow.objective
              : undefined
          }
          meta={
            <>
              {metaDirty && (
                <Badge variant="warning" size="sm">
                  Unsaved changes
                </Badge>
              )}
              {saving && (
                <Badge variant="secondary" size="sm" aria-live="polite">
                  <Loader2 aria-hidden="true" className="animate-spin" />
                  Saving…
                </Badge>
              )}
            </>
          }
          primaryAction={
            !readOnly && metaDirty ? (
              <Button size="sm" onClick={saveMeta} loading={saving} disabled={!contextReady}>
                Save details
              </Button>
            ) : undefined
          }
        />

        {readOnly && (
          <SystemWorkflowCallout
            onFork={() =>
              navigate(
                `/workflows?${new URLSearchParams({
                  fork: workflow.id,
                  ...(requestedLibraryRelease ? { libraryRelease: requestedLibraryRelease } : {}),
                }).toString()}`,
              )
            }
          />
        )}

        {!readOnly && (
          <Disclosure
            title="Workflow details"
            variant="section"
            open={detailsOpen || metaDirty}
            onOpenChange={setDetailsOpen}
          >
            <WorkflowDetailsForm
              name={name}
              objective={objective}
              onNameChange={setName}
              onObjectiveChange={setObjective}
            />
          </Disclosure>
        )}

        {previewError && (
          <Alert tone="danger" live>
            <AlertDescription className="text-foreground">{previewError}</AlertDescription>
          </Alert>
        )}

        {error && (
          <Alert
            tone="danger"
            live
            action={
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                aria-label="Dismiss error"
                onClick={() => setError(null)}
              >
                <X aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            }
          >
            <AlertDescription className="text-foreground">{error}</AlertDescription>
          </Alert>
        )}
        {success && (
          <div
            role="status"
            className="flex items-start justify-between gap-3 rounded-md border border-agent-success/20 bg-agent-success/10 px-4 py-3 text-sm text-agent-success-fg"
          >
            <div className="flex items-start gap-2">
              <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{success}</span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              aria-label="Dismiss confirmation"
              onClick={() => setSuccess(null)}
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}

        <p className="text-sm text-muted-foreground" data-testid="composer-plan-sentence">
          {activeScope ? (
            <>
              {activeScope === workflow.defaultScope ? 'Default scope ' : 'Scope '}
              <span className="font-medium text-foreground">{scopeName(activeScope)}</span>
              {summary.stagesInScope !== null && (
                <>
                  {' runs '}
                  <span
                    className="font-medium tabular-nums text-foreground"
                    data-testid="composer-plan-counts"
                  >
                    {formatPlanCounts(summary)}
                  </span>
                </>
              )}
              {' · '}
              {!previewSettled ? (
                <span>Checking the plan…</span>
              ) : previewFailed ? (
                <span className="text-warning-fg">Plan check unavailable</span>
              ) : issueCount > 0 ? (
                <span className={summary.errors ? 'text-destructive' : 'text-warning-fg'}>
                  {formatIssueCounts(summary)}
                </span>
              ) : preview?.valid ? (
                <span className="text-agent-success-fg">Plan valid</span>
              ) : (
                <span className="text-destructive">Plan blocked</span>
              )}
              {' · '}
              <Link
                to={validateHref}
                className="underline underline-offset-4 hover:text-foreground"
              >
                {issueCount > 0 ? 'View issues' : 'View plan'}
              </Link>
            </>
          ) : (
            <>
              No scope yet, so nothing can run.{' '}
              <Link to={scopesHref} className="underline underline-offset-4 hover:text-foreground">
                Add a scope
              </Link>
            </>
          )}
        </p>

        {!readOnly && workflow.needsDefaultResponsibilities && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
            <p className="text-sm text-muted-foreground">
              Published workflow versions retain their stage role mappings and policies.
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={saving || !contextReady}
              onClick={async () => {
                if (!workflowId) return;
                setSaving(true);
                try {
                  const updated = await workflowsService.update(workflowId, {
                    applyDefaultPermissions: true,
                  });
                  setWorkflow((current) =>
                    current
                      ? { ...current, ...updated, needsDefaultResponsibilities: false }
                      : current,
                  );
                  await refresh();
                  flash(
                    'Default responsibilities saved in a new workflow version. Custom stages remain unmapped.',
                  );
                } catch (err) {
                  fail(err);
                } finally {
                  setSaving(false);
                }
              }}
            >
              Add default responsibilities
            </Button>
          </div>
        )}

        <Tabs
          value={workbenchMode}
          onValueChange={changeWorkbenchMode}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-wrap items-center gap-3">
            <TabsList className="h-9">
              <TabsTrigger value="compose">Compose</TabsTrigger>
              <TabsTrigger value="scopes">Scopes</TabsTrigger>
              <TabsTrigger value="validate">Validate</TabsTrigger>
            </TabsList>

            {!readOnly && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Popover open={paletteOpen} onOpenChange={setPaletteOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 gap-1.5 text-xs"
                      disabled={!contextReady}
                    >
                      <Plus aria-hidden="true" className="h-3.5 w-3.5" />
                      Add existing stage
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-[28rem] max-w-[calc(100vw-2rem)] p-2">
                    <BlockPalette
                      stages={visibleStageLib}
                      placedStageIds={placedStageIds}
                      readOnly={locked}
                      onAdd={(stageId) => addPlacement(stageId)}
                    />
                  </PopoverContent>
                </Popover>
              </div>
            )}
          </div>

          <TabsContent value={workbenchMode} asChild>
            <section
              aria-label="Workflow stages"
              className="mt-0 min-h-[calc(100vh-18rem)] min-w-0 rounded-md border bg-card/40 p-3 focus-visible:ring-inset focus-visible:ring-offset-0"
            >
              <WorkflowReleaseStatus
                release={libraryRelease}
                compiled={compiled}
                preview={preview}
                previewSettled={previewSettled}
                previewFailed={previewFailed}
                activeScope={activeScope}
                className="mb-3 border-b pb-2"
              />
              {!libraryReady ? (
                <LoadingState label="Loading stages" lines={4} className="border-0" />
              ) : (
                <>
                  {workbenchMode === 'compose' && (
                    <PhaseLanes
                      phases={workflow.phases}
                      placements={workflow.placements}
                      stagesById={stagesById}
                      readOnly={locked}
                      compiled={compiled}
                      branchIssues={branchIssuesByStage}
                      onDropStage={onDropStage}
                      onReorderPlacement={onReorderPlacement}
                      onRemovePlacement={removePlacement}
                      onAddPhase={createPhase}
                      editingPhasePath={editingPhasePath}
                      onStartPhaseRename={setEditingPhasePath}
                      onCancelPhaseRename={() => setEditingPhasePath(null)}
                      onRenamePhase={renamePhase}
                      onRemovePhase={removePhase}
                      onApplySkeleton={applySkeleton}
                      onOpenStage={setEditingStageId}
                    />
                  )}

                  {workbenchMode === 'scopes' && !scopesReady && (
                    <LoadingState label="Loading scopes" lines={3} className="border-0" />
                  )}
                  {workbenchMode === 'scopes' && scopesReady && (
                    <ScopeBuilder
                      workflow={workflow}
                      scopeLib={scopeLib}
                      stagesById={stagesById}
                      activeScope={activeScope}
                      readOnly={locked}
                      busy={saving}
                      preview={preview}
                      summary={summary}
                      onSelectScope={setActiveScope}
                      onRemoveScope={removeScope}
                      onSaveScope={saveScopeMembership}
                    />
                  )}

                  {workbenchMode === 'validate' && (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        {scopeIds.length > 1 ? (
                          <div
                            role="group"
                            aria-label="Scope to check"
                            className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
                          >
                            {scopePicker.prefix && (
                              <span className="mr-1 text-xs text-muted-foreground">
                                {scopePicker.prefix} scopes
                              </span>
                            )}
                            {scopeIds.map((scopeId) => (
                              <Button
                                key={scopeId}
                                type="button"
                                variant={scopeId === activeScope ? 'secondary' : 'ghost'}
                                size="sm"
                                className="h-7 px-2.5 text-xs"
                                aria-pressed={scopeId === activeScope}
                                aria-label={scopeName(scopeId)}
                                title={scopePicker.prefix ? scopeName(scopeId) : undefined}
                                onClick={() => setActiveScope(scopeId)}
                              >
                                {scopePicker.shortName.get(scopeId)}
                              </Button>
                            ))}
                          </div>
                        ) : (
                          <span />
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!hasGraph}
                          onClick={() => setDiagramOpen(true)}
                        >
                          <GitBranch aria-hidden="true" className="h-3.5 w-3.5" />
                          View dependency diagram
                        </Button>
                      </div>

                      {activeScope && (
                        <p
                          className="text-sm text-muted-foreground"
                          data-testid="composer-validate-summary"
                        >
                          <span className="font-medium text-foreground">
                            {scopeName(activeScope)}
                          </span>
                          {summary.stagesInScope !== null && (
                            <>
                              {' runs '}
                              <span
                                className="font-medium tabular-nums text-foreground"
                                data-testid="validate-plan-counts"
                              >
                                {formatPlanCounts(summary)}
                              </span>
                            </>
                          )}
                          {previewSettled && !previewFailed && (
                            <>
                              {' · '}
                              {issueCount > 0 ? (
                                <span
                                  className={
                                    summary.errors ? 'text-destructive' : 'text-warning-fg'
                                  }
                                >
                                  {formatIssueCounts(summary)}
                                </span>
                              ) : (
                                <span className="text-agent-success-fg">No issues</span>
                              )}
                              {summary.missingInputs > 0 && (
                                <>
                                  {' · '}
                                  {plural(summary.missingInputs, 'input')} produced outside this
                                  scope
                                </>
                              )}
                            </>
                          )}
                        </p>
                      )}

                      <PlanIssuesTable
                        issues={planIssues}
                        settled={previewSettled}
                        failed={previewFailed}
                        scopeLabel={activeScope ? scopeName(activeScope) : null}
                        stageName={stageName}
                        onOpenStage={setEditingStageId}
                      />

                      {preview?.plan && <PlanSummary preview={preview} />}

                      <WorkflowInsights
                        compiled={compiled}
                        loading={!compiledSettled}
                        stageName={stageName}
                        countedStageIds={boardStageIds}
                      />
                    </div>
                  )}
                </>
              )}
            </section>
          </TabsContent>
        </Tabs>

        <Sheet open={diagramOpen} onOpenChange={setDiagramOpen}>
          <SheetContent
            side="bottom"
            className="flex h-[85vh] flex-col gap-4 overflow-hidden"
            aria-describedby={undefined}
          >
            <SheetHeader className="pr-8 text-left">
              <SheetTitle>Stage dependencies</SheetTitle>
              <SheetDescription>
                {activeScope ? scopeName(activeScope) : 'All stages'}
                {summary.stagesInScope !== null ? ` · ${formatPlanCounts(summary)} run` : ''}
                {!readOnly && activeScope
                  ? ' · Use the EXEC/SKIP switch on a stage to change its membership.'
                  : ''}
              </SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-auto">
              {hasGraph && graphCompiled && (
                <WorkflowScopeGraph
                  compiled={graphCompiled}
                  scopes={scopeIds.length > 0 ? scopeIds : undefined}
                  defaultScope={workflow.defaultScope ?? undefined}
                  activeScope={activeScope}
                  onActiveScopeChange={setActiveScope}
                  hideScopeSelector
                  hideSummary
                  scopeDescriptions={scopeDescriptions}
                  stageMeta={stageMeta}
                  phases={visiblePhases}
                  readOnly={locked}
                  onToggleScope={toggleCell}
                />
              )}
            </div>
          </SheetContent>
        </Sheet>

        <StageEditModal
          stageId={editingStageId}
          stageReleaseId={releaseOrigin(editingStageId ? stagesById[editingStageId] : undefined)}
          libraryReleaseId={libraryRelease?.explicit ? libraryRelease.releaseId : null}
          responsibilities={
            workflow.placements.some((placement) => placement.stageId === editingStageId)
              ? {
                  permissions:
                    workflow.placements.find((placement) => placement.stageId === editingStageId)
                      ?.permissions ?? null,
                  roles: workflow.businessRoles ?? [],
                  readOnly: workflow.readOnly,
                  onSave: async (permissions) => {
                    await workflowsService.updatePlacement(workflowId!, editingStageId!, {
                      permissions,
                    });
                  },
                }
              : undefined
          }
          onClose={() => setEditingStageId(null)}
          onSaved={refresh}
        />
      </div>
    </div>
  );
}

// The one place a system workflow says it cannot be edited; its action
// is the way out.
function SystemWorkflowCallout({ onFork }: { onFork: () => void }) {
  const titleId = useId();
  return (
    <Alert
      tone="neutral"
      icon={<Lock />}
      aria-labelledby={titleId}
      title={<span id={titleId}>This is the shipped AI-DLC workflow and can&apos;t be edited</span>}
    >
      <AlertDescription>
        Fork it to get an editable copy with the same phases, stages and scopes.
      </AlertDescription>
      <Button type="button" size="sm" className="mt-2" onClick={onFork}>
        Fork workflow
      </Button>
    </Alert>
  );
}

function WorkflowDetailsForm({
  name,
  objective,
  onNameChange,
  onObjectiveChange,
}: {
  name: string;
  objective: string;
  onNameChange: (name: string) => void;
  onObjectiveChange: (objective: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-3 sm:grid-cols-[minmax(12rem,1fr)_minmax(18rem,2fr)]">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-name`} className="text-xs">
          Name
        </Label>
        <Input
          id={`${id}-name`}
          className="h-9"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-objective`} className="text-xs">
          Objective
        </Label>
        <Input
          id={`${id}-objective`}
          className="h-9"
          value={objective}
          onChange={(e) => onObjectiveChange(e.target.value)}
          placeholder="The end-to-end outcome this workflow delivers"
        />
      </div>
    </div>
  );
}

type PlanIssueRow = {
  severity: 'error' | 'warning';
  issue: ExecutionPreviewIssue;
  described: DescribedPlanIssue;
};

type PlanIssueTableRow = PlanIssueRow & { id: string };

function planIssueColumns(
  stageName: (stageId: string) => string,
  onOpenStage: (stageId: string) => void,
): DataTableColumn<PlanIssueTableRow>[] {
  return [
    {
      id: 'stage',
      header: 'Stage',
      width: '16rem',
      cell: (row) => {
        const stageIds = issueStageIds(row.issue);
        if (stageIds.length === 0) return <span className="font-normal">Workflow</span>;
        return (
          <span className="flex flex-wrap gap-x-2">
            {stageIds.map((stageId) => (
              <Button
                key={stageId}
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-sm font-medium"
                onClick={() => onOpenStage(stageId)}
              >
                {stageName(stageId)}
              </Button>
            ))}
          </span>
        );
      },
    },
    {
      id: 'severity',
      header: 'Severity',
      width: '7rem',
      cell: (row) =>
        row.severity === 'error' ? (
          <Badge variant="destructive" size="sm">
            Error
          </Badge>
        ) : (
          <Badge variant="warning" size="sm">
            Warning
          </Badge>
        ),
    },
    {
      id: 'message',
      header: 'Message',
      cell: (row) => (
        <span className="break-words">
          {row.described.sentence}
          <span className="sr-only"> ({row.issue.code})</span>
        </span>
      ),
    },
  ];
}

// Validate: the plan's issues as a readable list; the diagram is a Sheet.
function PlanIssuesTable({
  issues,
  settled,
  failed,
  scopeLabel,
  stageName,
  onOpenStage,
}: {
  issues: PlanIssueRow[];
  settled: boolean;
  failed: boolean;
  scopeLabel: string | null;
  stageName: (stageId: string) => string;
  onOpenStage: (stageId: string) => void;
}) {
  const columns = useMemo(() => planIssueColumns(stageName, onOpenStage), [stageName, onOpenStage]);
  const rows = issues.map((row, index) => ({ ...row, id: `${row.issue.code}-${index}` }));
  const empty = !settled ? (
    <LoadingState label="Checking the plan" lines={2} className="border-0" />
  ) : failed ? (
    <p className="px-4 py-6 text-sm text-warning-fg">
      Plan check unavailable: the execution preview couldn&apos;t be loaded.
    </p>
  ) : (
    <p className="px-4 py-6 text-sm text-muted-foreground">
      No issues{scopeLabel ? ` for ${scopeLabel}` : ''}: every stage in scope has its inputs.
    </p>
  );
  return (
    <div className="space-y-2">
      <DataTable
        aria-label="Plan issues"
        caption="Execution plan issues for the selected scope"
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        empty={empty}
      />
      {rows.length > 0 && (
        <TechnicalDetails
          title="Engine messages"
          items={rows.map((row, index) => ({
            label: `${index + 1} · ${row.issue.code}`,
            value: row.issue.message,
            copy: true,
          }))}
        />
      )}
    </div>
  );
}

// The plan's shape in a few words (was "Plan details" badges).
function PlanSummary({ preview }: { preview: ExecutionPreview }) {
  const shape = formatPlanShape(preview.plan);
  if (!shape) return null;
  return (
    <p className="text-xs text-muted-foreground">
      <span className="font-medium text-foreground">Plan</span> · {shape}
    </p>
  );
}
