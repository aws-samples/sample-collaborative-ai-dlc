import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router';
import {
  workflowsService,
  type Workflow,
  type PhaseNodeInput,
  type CompiledWorkflow,
  type ExecutionPreview,
  type RuleLayer,
} from '@/services/workflows';
import { blocksService, type Block } from '@/services/blocks';
import { WorkflowInsights } from '@/components/blocks/WorkflowInsights';
import { WorkflowScopeGraph } from '@/components/v2';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  ArrowLeft,
  AlertCircle,
  CheckCircle2,
  X,
  Lock,
  Loader2,
  Plus,
  GitBranch,
} from 'lucide-react';
import { BlockPalette } from './composer/BlockPalette';
import { PhaseLanes } from './composer/PhaseLanes';
import { StageEditModal } from './composer/StageEditModal';
import { DEFAULT_PHASE_NODES } from './composer/defaultPhases';
import { ScopeBuilder } from './composer/ScopeBuilder';
import { RuleStack } from './composer/RuleStack';
import { displayPhasePathForPlacement, visibleWorkflowPhases } from './composer/phaseDisplay';
import { mergeReleaseLibraryBlocks } from '@/components/blocks/stageReferenceOptions';
import { loadWorkflowLibraryRelease } from './composer/workflowLibraryRelease';
import type { ReleaseBlock } from '@/services/aidlcReleases';

// The compiled view over a release's library when one is in force. A release
// that cannot be read falls back to the live library rather than failing the
// page: the composer still works, its check is just the unpinned one.
const compiledOver = (workflowId: string, libraryRelease: string | null, allowFallback = true) =>
  libraryRelease
    ? (() => {
        const request = workflowsService.compiled(
          workflowId,
          undefined,
          undefined,
          undefined,
          undefined,
          libraryRelease,
        );
        return allowFallback ? request.catch(() => workflowsService.compiled(workflowId)) : request;
      })()
    : workflowsService.compiled(workflowId);

// The release a merged library entry came from, or null for a library block.
const releaseOrigin = (block: Block | undefined): string | null =>
  block?.source === 'release' && typeof block.releaseId === 'string' ? block.releaseId : null;

async function loadComposerState(workflowId: string, requestedLibraryRelease: string | null) {
  const [workflow, stages, scopes] = await Promise.all([
    workflowsService.get(workflowId),
    blocksService.list('stage'),
    blocksService.list('scope'),
  ]);
  const release = await loadWorkflowLibraryRelease(workflow.readOnly, requestedLibraryRelease);
  const compiled = await compiledOver(workflowId, release?.releaseId ?? null, !release?.explicit);
  return {
    workflow,
    stages: stages.blocks,
    scopes: scopes.blocks,
    release,
    compiled,
  };
}

function WorkflowReleaseStatus({
  release,
  compiled,
  preview,
  previewSettled,
  previewFailed,
  activeScope,
}: {
  release: { releaseId: string; label: string; explicit: boolean } | null;
  compiled: CompiledWorkflow | null;
  preview: ExecutionPreview | null;
  previewSettled: boolean;
  // No preview could be read at all, so there was no plan check to report.
  previewFailed: boolean;
  activeScope: string | null;
}) {
  if (!release) return null;
  if (activeScope && previewSettled && previewFailed)
    return (
      <span
        className="text-xs text-amber-600 dark:text-amber-400"
        data-testid="composer-plan-check-unavailable"
        title={release.releaseId}
      >
        Plan check unavailable: the execution preview couldn&apos;t be loaded
      </span>
    );
  const checked =
    compiled?.libraryRelease === release.releaseId &&
    previewSettled &&
    (!activeScope || preview?.libraryRelease === release.releaseId);
  if (checked)
    return (
      <span
        className="text-xs text-muted-foreground"
        data-testid="composer-library-release"
        title={release.releaseId}
      >
        Checked against {release.label}
        {release.explicit ? ' (selected version)' : ' (stable)'}, as new intents run it
      </span>
    );
  if (!compiled || !previewSettled) return null;
  return (
    <span
      className="text-xs text-amber-600 dark:text-amber-400"
      data-testid="composer-library-release-unavailable"
      title={release.releaseId}
    >
      {release.label}
      {release.explicit
        ? ' could not be checked. The selected version was not substituted.'
        : " (stable) couldn't be read: checked against the library only, which new intents don't run"}
    </span>
  );
}

export default function WorkflowComposer() {
  const navigate = useNavigate();
  const { workflowId } = useParams<{ workflowId: string }>();
  const [searchParams] = useSearchParams();
  const requestedLibraryRelease = searchParams.get('libraryRelease') || null;

  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [stageLib, setStageLib] = useState<Block[]>([]);
  const [scopeLib, setScopeLib] = useState<Block[]>([]);
  const [ruleLib, setRuleLib] = useState<Block[]>([]);
  const [ruleLibLoading, setRuleLibLoading] = useState(false);
  const [ruleLibError, setRuleLibError] = useState<string | null>(null);
  const [compiled, setCompiled] = useState<CompiledWorkflow | null>(null);
  const [preview, setPreview] = useState<ExecutionPreview | null>(null);
  const [previewSettled, setPreviewSettled] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  // The selected version's plan check failed. Kept apart from load and save
  // errors so the next check, failed or not, replaces it.
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [workbenchMode, setWorkbenchMode] = useState<'compose' | 'scopes' | 'rules' | 'validate'>(
    'compose',
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [loading, setLoading] = useState(true);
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
  const releaseRulesRef = useRef<ReleaseBlock[] | null>(null);

  const readOnly = workflow?.readOnly ?? false;

  // The workflow and release the loaded state belongs to. Until the current
  // request key has loaded, nothing from a previous key may be shown, edited
  // or refreshed: a failed switch must not leave the old version in charge.
  const requestKey = `${workflowId ?? ''}\n${requestedLibraryRelease ?? ''}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loadedKeyRef = useRef<string | null>(null);
  const contextReady = loadedKey === requestKey;

  const loadGeneration = useRef(0);
  // A route or release change owns a new load; stale responses cannot retarget it.
  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    loadedKeyRef.current = null;
    setLoadedKey(null);
    setWorkflow(null);
    setCompiled(null);
    setLibraryRelease(null);
    setStageLib([]);
    setScopeLib([]);
    setSuccess(null);
    setRuleLib([]);
    setRuleLibError(null);
    releaseScopesRef.current = null;
    releaseRulesRef.current = null;
    if (!workflowId) {
      setRuleLibLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setRuleLibLoading(true);
    const rulesPromise = blocksService.list('rule');
    const statePromise = loadComposerState(workflowId, requestedLibraryRelease);
    // Load the rule library apart from the rest so a slow or failing rule
    // request only affects the Rules tab instead of blocking the whole composer.
    void rulesPromise.then(
      async (rulesRes) => {
        let releaseRules: ReleaseBlock[] | null = null;
        try {
          const state = await statePromise;
          releaseRules = state.release?.rules ?? null;
        } catch {
          return;
        }
        if (generation !== loadGeneration.current) return;
        setRuleLib(mergeReleaseLibraryBlocks(rulesRes.blocks, releaseRules));
        setRuleLibError(null);
        setRuleLibLoading(false);
      },
      async (err) => {
        try {
          await statePromise;
        } catch {
          return;
        }
        if (generation !== loadGeneration.current) return;
        setRuleLibError(err instanceof Error ? err.message : 'Failed to load rule library');
        setRuleLibLoading(false);
      },
    );
    try {
      const result = await statePromise;
      if (generation !== loadGeneration.current) return;
      const { release } = result;
      setLibraryRelease(release);
      setWorkflow(result.workflow);
      setStageLib(mergeReleaseLibraryBlocks(result.stages, release?.stages ?? null));
      releaseScopesRef.current = release?.scopes ?? null;
      setScopeLib(mergeReleaseLibraryBlocks(result.scopes, release?.scopes ?? null));
      releaseRulesRef.current = release?.rules ?? null;
      if (release?.rules) {
        setRuleLib((prev) =>
          prev.length > 0 ? prev : mergeReleaseLibraryBlocks([], release.rules ?? null),
        );
      }
      setCompiled(result.compiled);
      loadedKeyRef.current = requestKey;
      setLoadedKey(requestKey);
    } catch (e) {
      if (generation === loadGeneration.current)
        setError(e instanceof Error ? e.message : 'Failed to load workflow');
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [workflowId, requestedLibraryRelease, requestKey]);

  // Silent refresh — re-fetches workflow + compiled without touching loading.
  // Only for the context this callback was created with, and only once loaded.
  const refresh = useCallback(async () => {
    const generation = loadGeneration.current;
    if (!workflowId || loadedKeyRef.current !== requestKey) return;
    try {
      const [wf, comp, scopes, rulesResult] = await Promise.all([
        workflowsService.get(workflowId),
        compiledOver(workflowId, libraryRelease?.releaseId ?? null, !libraryRelease?.explicit),
        blocksService.list('scope'),
        blocksService.list('rule').then(
          (res) => ({ ok: true as const, blocks: res.blocks }),
          (err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : 'Failed to load rule library',
          }),
        ),
      ]);
      if (generation !== loadGeneration.current || loadedKeyRef.current !== requestKey) return;
      setWorkflow(wf);
      setCompiled(comp);
      // Same precedence as the load: the member's library scopes over the
      // release's. A scope created since the load is in the library now, so a
      // later add reuses it instead of creating it again.
      setScopeLib(mergeReleaseLibraryBlocks(scopes.blocks, releaseScopesRef.current));
      if (rulesResult.ok) {
        setRuleLib(mergeReleaseLibraryBlocks(rulesResult.blocks, releaseRulesRef.current));
        setRuleLibError(null);
      } else {
        setRuleLibError(rulesResult.error);
      }
      setRuleLibLoading(false);
    } catch {
      // silent — the optimistic state is good enough for now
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
  const [name, setName] = useState('');
  const [objective, setObjective] = useState('');
  useEffect(() => {
    if (workflow) {
      setName(workflow.name);
      setObjective(workflow.objective);
    }
  }, [workflow]);

  const saveMeta = async () => {
    if (!workflowId) return;
    setSaving(true);
    try {
      await workflowsService.update(workflowId, { name, objective });
      flash('Saved.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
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
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  // ── Rules ──
  const addRule = async (ruleId: string, layer: RuleLayer, ruleTenant: string) => {
    if (!workflowId) return;
    setSaving(true);
    try {
      await workflowsService.addRuleRef(
        workflowId,
        ruleId,
        layer,
        ruleTenant,
        libraryRelease?.releaseId ?? null,
      );
      flash('Rule attached.');
      await refresh();
    } catch (e) {
      fail(e);
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const removeRule = async (layer: RuleLayer, ruleId: string) => {
    if (!workflowId) return;
    // Optimistic: remove locally
    setWorkflow((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        ruleRefs: prev.ruleRefs.filter((r) => !(r.layer === layer && r.ruleId === ruleId)),
      };
    });
    setSaving(true);
    try {
      await workflowsService.removeRuleRef(workflowId, layer, ruleId);
      flash('Rule removed.');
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
    workflowsService
      .executionPreview(
        workflowId,
        activeScope,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        libraryRelease?.releaseId ?? null,
      )
      // Same fallback as the compiled view; the label below then says the
      // release was not used. An explicit selection never changes versions.
      .catch((previewError) => {
        if (!libraryRelease || libraryRelease.explicit) throw previewError;
        return workflowsService.executionPreview(workflowId, activeScope);
      })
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

  const stageMeta = useMemo(() => {
    const meta: Record<string, { number: string; name: string; phase: string }> = {};
    if (workflow) {
      const initializationPaths = new Set(
        workflow.phases
          .filter((phase) => phase.phaseId === 'initialization')
          .map((phase) => phase.path),
      );
      const ordered = workflow.placements.toSorted((a, b) => {
        const ap = displayPhasePathForPlacement(a, workflow.phases, stagesById) ?? '';
        const bp = displayPhasePathForPlacement(b, workflow.phases, stagesById) ?? '';
        return ap === bp ? a.order - b.order : ap.localeCompare(bp);
      });
      ordered
        .filter(
          (placement) =>
            !initializationPaths.has(placement.phasePath ?? '') &&
            stagesById[placement.stageId]?.phase !== 'initialization',
        )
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
  }, [stagesById, workflow]);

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

  const branchIssuesByStage = useMemo(() => {
    const issues: Record<string, string[]> = {};
    for (const issue of [...(preview?.errors ?? []), ...(preview?.warnings ?? [])]) {
      const refs = Array.isArray(issue.ref) ? issue.ref : [];
      const stageIds = issue.stageId
        ? [issue.stageId]
        : refs.filter((ref): ref is string => typeof ref === 'string');
      for (const stageId of stageIds) {
        (issues[stageId] ??= []).push(issue.message);
      }
    }
    return issues;
  }, [preview]);

  if (loading) {
    return <div className="text-sm text-muted-foreground">Loading…</div>;
  }
  if (!workflow || !contextReady) {
    return <div className="text-sm text-destructive">{error ?? 'Not found'}</div>;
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

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5"
            onClick={() =>
              navigate(
                requestedLibraryRelease
                  ? `/workflows?libraryRelease=${encodeURIComponent(requestedLibraryRelease)}`
                  : '/workflows',
              )
            }
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </Button>
          <div className="h-5 w-px bg-border" />
          <h1 className="text-xl font-semibold tracking-tight">{workflow.name}</h1>
          {readOnly && (
            <Badge variant="outline" className="gap-1 text-[10px] ml-auto">
              <Lock className="h-2.5 w-2.5" />
              SYSTEM · read-only
            </Badge>
          )}
          {saving && (
            <Badge variant="secondary" className="gap-1.5 text-[10px] ml-auto animate-pulse">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Saving…
            </Badge>
          )}
        </div>

        {readOnly && (
          <p className="text-xs text-muted-foreground">
            This is a shipped baseline workflow and cannot be edited. Fork it from the Workflows
            list to customize.
          </p>
        )}

        {previewError && (
          <div className="bg-destructive/5 border border-destructive/20 text-destructive px-4 py-3 rounded-md flex items-start gap-2 text-sm">
            <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
            <span>{previewError}</span>
          </div>
        )}

        {error && (
          <div className="bg-destructive/5 border border-destructive/20 text-destructive px-4 py-3 rounded-md flex items-start justify-between gap-3 text-sm">
            <div className="flex items-start gap-2">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 text-destructive hover:text-destructive"
              onClick={() => setError(null)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
        {success && (
          <div
            role="status"
            className="bg-agent-success/10 border border-agent-success/20 text-agent-success px-4 py-3 rounded-md flex items-start justify-between gap-3 text-sm"
          >
            <div className="flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{success}</span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              aria-label="Dismiss confirmation"
              onClick={() => setSuccess(null)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}

        <WorkflowTopBar
          workflow={workflow}
          name={name}
          objective={objective}
          readOnly={readOnly}
          activeScope={activeScope}
          preview={preview}
          saving={saving}
          onNameChange={setName}
          onObjectiveChange={setObjective}
          onSaveMeta={saveMeta}
        />

        {!readOnly && workflow.needsDefaultResponsibilities && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
            <p className="text-sm text-muted-foreground">
              Published workflow versions retain their stage role mappings and policies.
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={saving}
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

        <div className="flex flex-wrap items-center gap-3">
          <Tabs
            value={workbenchMode}
            onValueChange={(value) =>
              setWorkbenchMode(value as 'compose' | 'scopes' | 'rules' | 'validate')
            }
          >
            <TabsList className="h-9">
              <TabsTrigger value="compose">Compose</TabsTrigger>
              <TabsTrigger value="scopes">Scopes</TabsTrigger>
              <TabsTrigger value="rules">Rules</TabsTrigger>
              <TabsTrigger value="validate">Validate</TabsTrigger>
            </TabsList>
          </Tabs>

          <WorkflowReleaseStatus
            release={libraryRelease}
            compiled={compiled}
            preview={preview}
            previewSettled={previewSettled}
            previewFailed={previewFailed}
            activeScope={activeScope}
          />

          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Popover open={paletteOpen} onOpenChange={setPaletteOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  disabled={readOnly}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add existing stage
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-[28rem] max-w-[calc(100vw-2rem)] p-2">
                <BlockPalette
                  stages={visibleStageLib}
                  placedStageIds={placedStageIds}
                  readOnly={readOnly}
                  onAdd={(stageId) => addPlacement(stageId)}
                />
              </PopoverContent>
            </Popover>
          </div>
        </div>

        <main className="min-h-[calc(100vh-18rem)] min-w-0 rounded-md border bg-card/40 p-3">
          {workbenchMode === 'compose' && (
            <PhaseLanes
              phases={workflow.phases}
              placements={workflow.placements}
              stagesById={stagesById}
              readOnly={readOnly}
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

          {workbenchMode === 'scopes' && (
            <ScopeBuilder
              workflow={workflow}
              scopeLib={scopeLib}
              stagesById={stagesById}
              activeScope={activeScope}
              readOnly={readOnly}
              preview={preview}
              onSelectScope={setActiveScope}
              onRemoveScope={removeScope}
              onSaveScope={saveScopeMembership}
            />
          )}

          {workbenchMode === 'rules' && (
            <RuleStack
              workflow={workflow}
              ruleLib={ruleLib}
              ruleLibLoading={ruleLibLoading}
              ruleLibError={ruleLibError}
              unresolved={compiled?.rules.unresolved ?? []}
              inapplicable={compiled?.rules.inapplicable ?? []}
              unplaced={compiled?.rules.unplaced ?? []}
              readOnly={readOnly}
              saving={saving}
              onAddRule={addRule}
              onRemoveRule={removeRule}
            />
          )}

          {workbenchMode === 'validate' && (
            <div className="space-y-4">
              {graphCompiled && graphCompiled.graph.nodes.length > 0 ? (
                <WorkflowScopeGraph
                  compiled={graphCompiled}
                  scopes={scopeIds.length > 0 ? scopeIds : undefined}
                  defaultScope={workflow.defaultScope ?? undefined}
                  activeScope={activeScope}
                  onActiveScopeChange={setActiveScope}
                  scopeDescriptions={scopeDescriptions}
                  stageMeta={stageMeta}
                  phases={visiblePhases}
                  readOnly={readOnly}
                  onToggleScope={toggleCell}
                />
              ) : (
                <p className="p-6 text-sm italic text-muted-foreground">
                  Place stages and compile the workflow to preview execution.
                </p>
              )}
              <WorkflowInsights
                compiled={compiled}
                notInReleaseRuleIds={ruleLib
                  .filter((block) => block.notInRelease)
                  .map((block) => block.id)}
              />
            </div>
          )}
        </main>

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

function WorkflowTopBar({
  workflow,
  name,
  objective,
  readOnly,
  activeScope,
  preview,
  saving,
  onNameChange,
  onObjectiveChange,
  onSaveMeta,
}: {
  workflow: Workflow;
  name: string;
  objective: string;
  readOnly: boolean;
  activeScope: string | null;
  preview: ExecutionPreview | null;
  saving: boolean;
  onNameChange: (name: string) => void;
  onObjectiveChange: (objective: string) => void;
  onSaveMeta: () => void;
}) {
  const branchStages =
    preview?.plan?.stages.filter((stage) => stage.forEach === 'unit-of-work') ?? [];
  const degraded = branchStages.filter((stage) => stage.forEachDegraded).length;
  const issueCount = (preview?.errors.length ?? 0) + (preview?.warnings.length ?? 0);
  const firstIssue = preview?.errors[0] ?? preview?.warnings[0] ?? null;

  return (
    <section className="rounded-md border bg-background p-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[12rem] flex-[1_1_14rem] space-y-1.5 xl:max-w-[18rem]">
          <Label className="text-[11px]">Name</Label>
          <Input
            className="h-8"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            disabled={readOnly}
          />
        </div>
        <div className="min-w-[18rem] flex-[999_1_24rem] space-y-1.5">
          <Label className="text-[11px]">Objective</Label>
          <Input
            className="h-8"
            value={objective}
            onChange={(e) => onObjectiveChange(e.target.value)}
            placeholder="The end-to-end outcome this workflow delivers"
            disabled={readOnly}
          />
        </div>
        <div className="flex min-w-[14rem] flex-[1_1_auto] flex-wrap items-center gap-2 sm:justify-end">
          <Badge variant="outline">v{workflow.version}</Badge>
          <Badge variant={workflow.status === 'PUBLISHED' ? 'default' : 'secondary'}>
            {workflow.status}
          </Badge>
          {workflow.defaultScope && (
            <Badge variant="outline">Default: {workflow.defaultScope}</Badge>
          )}
          <Button size="sm" className="h-8" onClick={onSaveMeta} disabled={readOnly || saving}>
            {saving ? 'Saving...' : 'Save workflow'}
          </Button>
        </div>
      </div>

      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2 border-t pt-3 text-xs">
        <Badge variant={preview?.valid ? 'default' : preview ? 'destructive' : 'outline'}>
          {preview ? (preview.valid ? 'Valid' : 'Blocked') : 'No scope'}
        </Badge>
        {activeScope && <Badge variant="outline">Scope: {activeScope}</Badge>}
        {preview?.plan && (
          <>
            <Metric label="Stages" value={String(preview.plan.stages.length)} />
            <Metric label="Sections" value={String(preview.plan.sections.length)} />
            <Metric label="Branches" value={String(branchStages.length)} icon="branch" />
            {degraded > 0 && <Metric label="Degraded" value={String(degraded)} />}
          </>
        )}
        {issueCount > 0 && (
          <div className="flex min-w-[12rem] flex-1 items-center gap-2 truncate text-muted-foreground">
            <Badge variant={preview?.errors.length ? 'destructive' : 'outline'}>
              {issueCount} issue{issueCount === 1 ? '' : 's'}
            </Badge>
            {firstIssue && (
              <span className="truncate">
                <span className="font-medium text-foreground">{firstIssue.code}</span>:{' '}
                {firstIssue.message}
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function Metric({ label, value, icon }: { label: string; value: string; icon?: 'branch' }) {
  return (
    <Badge variant="outline" className="gap-1.5">
      {icon === 'branch' && <GitBranch className="h-3 w-3" />}
      <span className="text-muted-foreground">{label}</span>
      <span>{value}</span>
    </Badge>
  );
}
