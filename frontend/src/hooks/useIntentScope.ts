import { useState, useEffect, useMemo } from 'react';
import type { Intent, ComposeSession } from '@/services/intents';
import type { Project } from '@/services/projects';
import { workflowsService, type CompiledWorkflow, type PhaseNode } from '@/services/workflows';
import type { useCollaborativeIntentDraft } from '@/hooks/useCollaborativeIntentDraft';
import {
  aidlcSettingsFromComposeProposal,
  AIDLC_SETTING_LABELS,
  normalizeAidlcSettings,
  type AidlcSettingValue,
} from '@/lib/aidlcSettings';

export type ScopeSummary = {
  executedStages: number;
  totalStages: number;
  approvalGates: number;
  perUnitStages: number;
  skippedStages: number;
  outOfScopeStages: number;
};

interface Props {
  projectId: string | undefined;
  intentId: string | undefined;
  project: Project | null;
  intent: Intent | null;
  draft: ReturnType<typeof useCollaborativeIntentDraft>;
  draftReady: boolean;
  setError: (error: string) => void;
}

// Keep scope preparation mounted throughout the wizard, including version changes.
export function useIntentScope({
  projectId,
  intentId,
  project,
  intent,
  draft,
  draftReady,
  setError,
}: Props) {
  // A native intent has no workflow. Without an id, none of the compiled views
  // below is requested.
  const workflowId =
    intent?.engine === 'native' || intent?.configurationPending === true
      ? null
      : (intent?.workflowId ?? (project ? (project.workflowId ?? 'aidlc-v2') : null));
  const workflowVersion = intent
    ? (intent.workflowVersion ?? undefined)
    : (project?.workflowVersion ?? undefined);
  // A release-pinned intent runs its immutable closure, so every compiled view
  // on this page must be resolved from that release rather than from the live
  // SYSTEM rows — otherwise the scope options and the stage grid describe
  // methodology this intent will never execute. Null for unpinned intents, which
  // keeps their behaviour unchanged.
  const releaseId = intent?.methodologyRelease?.releaseId ?? null;
  // The pin's own importer revision: after an admin upgrades the release's
  // closure, this intent still runs the closure it was created on.
  const releaseImporterRevision = intent?.methodologyRelease?.importerRevision ?? null;
  const intentReady = intent !== null;

  // Compiled views: the scope grid (options + per-scope projections for the
  // grid editor's baseline) and the stage-node list (phase grouping); the
  // workflow's phase tree supplies the display names + which phase is
  // initialization (those stages are locked EXECUTE in the editor).
  const [compiled, setCompiled] = useState<CompiledWorkflow | null>(null);
  const [phases, setPhases] = useState<PhaseNode[]>([]);
  const [compiledLoading, setCompiledLoading] = useState(true);
  // A pinned intent whose release-backed compile fails must SAY so. Falling back
  // to the live SYSTEM rows would render a preview of methodology this intent
  // will never execute, which is worse than rendering nothing.
  const [releaseViewUnavailable, setReleaseViewUnavailable] = useState(false);
  useEffect(() => {
    // Wait for the intent before compiling: loading the live workflow first and
    // correcting it afterwards would let a user pick a scope the release does
    // not offer.
    if (!intentReady) return;
    if (!workflowId) {
      setCompiledLoading(false);
      return;
    }
    let cancelled = false;
    setCompiledLoading(true);
    setReleaseViewUnavailable(false);
    workflowsService
      .compiled(
        workflowId,
        workflowVersion,
        releaseId,
        releaseImporterRevision,
        releaseId && projectId && intentId ? { projectId, intentId } : undefined,
      )
      .then((c) => {
        if (cancelled) return;
        setCompiled(c);
        // The release response carries the closure's own phase tree; the live
        // workflow read below cannot be used for a pinned intent.
        if (releaseId) setPhases(c.phases ?? []);
      })
      .catch((e) => {
        if (cancelled) return;
        if (releaseId) {
          setReleaseViewUnavailable(true);
          return;
        }
        setError(e instanceof Error ? e.message : 'Failed to load scopes');
      })
      .finally(() => {
        if (!cancelled) setCompiledLoading(false);
      });
    if (!releaseId) {
      workflowsService
        .get(workflowId, workflowVersion)
        .then((wf) => {
          if (!cancelled) setPhases(wf.phases ?? []);
        })
        .catch(() => {
          /* phase names are display sugar — the editor degrades to raw paths */
        });
    }
    return () => {
      cancelled = true;
    };
  }, [
    workflowId,
    workflowVersion,
    releaseId,
    releaseImporterRevision,
    projectId,
    intentId,
    intentReady,
    setError,
  ]);
  const scopeOptions = useMemo(() => Object.keys(compiled?.scopeGrid ?? {}), [compiled]);

  const scope = draft.scope ?? intent?.scope ?? null;
  // Legacy deselections (the per-intent skip overlay, e.g. on drafts created
  // through the API): rendered as SKIP in the grid editor and ABSORBED into
  // the composed grid on the first edit — the grid is the ONLY stage-selection
  // surface on this page. The overlay itself remains a runtime mechanism
  // (gate-time "skip to stage X", rewind un-skip).
  const skipSelections = useMemo(() => new Set(draft.skipStageIds ?? []), [draft.skipStageIds]);

  // Grid editor plumbing: nodes/phase names from the compiled workflow; the
  // initialization phase's stages are locked EXECUTE (the resolver rejects
  // grids without them). The editor's effective grid is the composed grid, or
  // the selected scope's projection as a read-through baseline.
  const phaseNames = useMemo(
    () => Object.fromEntries(phases.map((p) => [p.path, p.name || p.phaseId])),
    [phases],
  );
  const initPhasePath = useMemo(
    () => phases.find((p) => p.phaseId === 'initialization')?.path ?? null,
    [phases],
  );
  const gridStages = useMemo(
    () =>
      (compiled?.graph.nodes ?? []).map((n) => ({
        stageId: n.stageId,
        phasePath: n.phasePath,
        order: n.order,
      })),
    [compiled],
  );
  const lockedStageIds = useMemo(
    () =>
      new Set(
        (compiled?.graph.nodes ?? [])
          .filter((n) => initPhasePath != null && n.phasePath === initPhasePath)
          .map((n) => n.stageId),
      ),
    [compiled, initPhasePath],
  );
  const scopeBaselineGrid = useMemo(
    () => (scope && compiled?.scopeGrid?.[scope]) || null,
    [scope, compiled],
  );
  // What the editor shows: the composed grid (or the scope's projection),
  // with any legacy deselections rendered as SKIP on top.
  const effectiveGrid = useMemo(() => {
    const base: Record<string, 'EXECUTE' | 'SKIP'> = {
      ...(draft.composedGrid ?? scopeBaselineGrid),
    };
    for (const id of skipSelections) base[id] = 'SKIP';
    return base;
  }, [draft.composedGrid, scopeBaselineGrid, skipSelections]);
  // The stage grid is a collapsible, optional refinement — collapsed by default
  // (the selected scope already fully describes the run).
  const [showGridEditor, setShowGridEditor] = useState(false);

  // The AI-DLC settings the previewed scope AUTHORS. Null for an unpinned intent
  // and for every release before 2.11, which is what keeps the chooser hidden
  // for them rather than showing an empty box. Declared here because the
  // selection handlers below read it.
  const [authoredSettings, setAuthoredSettings] = useState<Record<
    string,
    AidlcSettingValue
  > | null>(null);
  // Whether the pinned catalog authors the per-intent settings at all, which is
  // also the only case in which a base scope resolves a policy.
  //
  // This is the PREVIEWED SELECTION's answer, so it is null while a preview is
  // in flight, after a preview error, and for any stock scope whose plan
  // authors nothing. It may therefore gate what the page SHOWS, but never what
  // it RECORDS: the server and the compose job answer the same question from
  // the catalog, so a selection-shaped answer would drop a base — and with it
  // the whole policy — in exactly those three windows.
  const settingsAware = authoredSettings !== null;

  // The base scope a customization of the CURRENT selection runs on.
  //
  // A selection that already has a grid keeps the base recorded with it: the
  // base belongs to the grid, and reading `policyScope` without one would adopt
  // a value an older bundle left in the shared document after clearing the grid
  // — a feature-derived grid would then run Classic's policy.
  //
  // A stock selection records its own scope, on EVERY release: the plan,
  // validate-grid and the save all ignore a base on a catalog that authors no
  // scope policy, so there is nothing to lose by recording it and a whole
  // policy to lose by waiting for a preview to say whether it matters. A
  // selection that is already a customization has a display LABEL for a scope,
  // not a scope, and recording that would record a base no catalog can resolve.
  const customizationBaseScope =
    (draft.composedGrid
      ? draft.policyScope
      : scope && scopeOptions.includes(scope)
        ? scope
        : null) ?? null;

  const toggleGridStage = (stageId: string) => {
    if (!draftReady || lockedStageIds.has(stageId)) return;
    // First customization materializes the scope's projection into a composed
    // grid (initialization pinned EXECUTE) so the flip has a total baseline.
    // Legacy deselections are folded into the grid at the same moment — after
    // this, the grid alone describes the run.
    const base: Record<string, 'EXECUTE' | 'SKIP'> = { ...effectiveGrid };
    for (const id of lockedStageIds) base[id] = 'EXECUTE';
    base[stageId] = base[stageId] === 'EXECUTE' ? 'SKIP' : 'EXECUTE';
    // Customizing the stages does not change the methodology the run follows,
    // so the scope the grid was built from stays its policy context — the
    // display label alone names no scope block, which would withdraw the whole
    // policy and every settable switch on the first stage toggle.
    draft.setComposedGrid(base, customizationBaseScope);
    if (skipSelections.size) draft.setSkipStageIds(null);
    if (!draft.composedGrid && scope) {
      // Label the customization after its origin so provenance stays readable.
      draft.setScope(`${scope}-custom`);
    }
  };

  const resetGridToScope = (nextScope: string) => {
    if (!draftReady) return;
    draft.setScope(nextScope);
    draft.setComposedGrid(null);
    draft.setSkipStageIds(null);
  };

  // Accepting a composed plan is ONE local transaction: the scope, the grid,
  // the base scope its policy comes from and the settings it proposed all land
  // together, and the whole selection reaches the server in one body under one
  // CAS. There is no asynchronous result to inspect and nothing partial to
  // recover from.
  const applyProposal = (
    proposal: NonNullable<ComposeSession['proposal']>,
    settingsScope: string | null,
    settingsAuthored: Record<string, AidlcSettingValue> | null,
  ) => {
    if (!draftReady) return;
    // Only a catalog that authors these settings can store one, so a value a
    // model volunteered on an older pin is not written into the selection — it
    // would be dropped by the save and would change the request shape of a
    // draft that has no settings at all.
    //
    // A settings scope on the proposal PROVES the catalog is settings-aware:
    // the compose job records one only there. That is the catalog's own answer,
    // so it stands in for a preview that has not landed, failed, or described a
    // scope that authors nothing — without it, accepting a proposal in any of
    // those windows dropped every value the job had already validated.
    const catalogSettingsAware = settingsAware || settingsScope !== null;
    const proposed = catalogSettingsAware ? aidlcSettingsFromComposeProposal(proposal) : {};
    // Only overrides are stored. The proposal was validated against the
    // authored defaults of its settings scope, recorded beside it, so its
    // values are normalized against exactly those before they enter the shared
    // document: a value equal to that scope's default is not kept as a choice
    // that would become an override of a later scope's own default, and a real
    // override of it is kept whatever selection the page is previewing, or
    // whether a preview has landed at all.
    //
    // A proposal recorded before those defaults were carries only its settings
    // scope. For it, the current preview's defaults are used when they describe
    // the same selection and base scope; otherwise its values are written as
    // proposed and the preview of the new selection prunes them.
    const selectionUnchanged =
      proposal.mode === 'matched'
        ? proposal.scope === scope && !draft.composedGrid
        : proposal.scope === scope &&
          (settingsScope ?? proposal.baseScope ?? customizationBaseScope) === draft.policyScope &&
          JSON.stringify(proposal.grid ?? null) === JSON.stringify(draft.composedGrid ?? null);
    const authoredForApply = settingsAuthored ?? (selectionUnchanged ? authoredSettings : null);
    const aidlcSettings = authoredForApply
      ? normalizeAidlcSettings({
          settings: proposed,
          authored: authoredForApply,
        }).value
      : Object.keys(proposed).length > 0
        ? proposed
        : null;
    if (proposal.mode === 'matched') {
      draft.applyComposedSelection({ scope: proposal.scope, aidlcSettings });
      return;
    }
    if (!proposal.grid) return;
    // The composer names the stock scope its grid runs on and the proposal was
    // validated against it. A proposal that omits the optional member keeps the
    // base scope this selection ALREADY runs on, or the stock scope it is
    // replacing — never a display label, which names no scope block and would
    // resolve nothing.
    draft.applyComposedSelection({
      scope: proposal.scope,
      composedGrid: proposal.grid,
      policyScope: catalogSettingsAware
        ? (settingsScope ?? proposal.baseScope ?? customizationBaseScope)
        : null,
      aidlcSettings,
    });
    setShowGridEditor(true);
  };

  // Run-shape preview: authoritative counts for the current selection,
  // re-fetched whenever the shared selection changes (keyed on the serialized
  // selection so a peer's grid edit re-previews too).
  const [summary, setSummary] = useState<ScopeSummary | null>(null);
  // The settings the new selection does not offer, named so the team is told
  // which choice it withdrew rather than seeing a control quietly disappear.
  const [withdrawnSettings, setWithdrawnSettings] = useState<string[]>([]);
  const [previewNote, setPreviewNote] = useState<string | null>(null);
  const [previewErrors, setPreviewErrors] = useState<string[]>([]);
  const gridKey = JSON.stringify([draft.composedGrid ?? null, draft.policyScope ?? null]);
  const skipsKey = JSON.stringify([...skipSelections].toSorted());
  useEffect(() => {
    if (!workflowId || !scope || !intentReady) return;
    let cancelled = false;
    const skips = [...skipSelections];
    const request = draft.composedGrid
      ? workflowsService.validateGrid(workflowId, {
          composedGrid: draft.composedGrid,
          scope,
          ...(draft.policyScope ? { policyScope: draft.policyScope } : {}),
          skipStageIds: skips.length ? skips : undefined,
          version: workflowVersion,
          release: releaseId,
          releaseImporterRevision,
          ...(releaseId && projectId && intentId ? { projectId, intentId } : {}),
        })
      : workflowsService.executionPreview(
          workflowId,
          scope,
          workflowVersion,
          skips.length ? skips : undefined,
          releaseId,
          releaseImporterRevision,
          releaseId && projectId && intentId ? { projectId, intentId } : undefined,
        );
    request
      .then((preview) => {
        if (cancelled) return;
        setSummary(preview.plan?.summary ?? null);
        const authored = preview.plan?.aidlcSettingsAuthored ?? null;
        setAuthoredSettings(authored);
        // The selection decides which settings EXIST, so the overrides are
        // pruned against the authored map of the selection now in force,
        // through the same rule the API runs on the saved payload. Done here
        // because this is where the authored map for the current selection
        // arrives; a selection that authors the same settings prunes nothing
        // and writes nothing to the document.
        if (draftReady) {
          const dropped = draft.pruneAidlcSettings(authored);
          setWithdrawnSettings(dropped.map((key) => AIDLC_SETTING_LABELS[key] ?? key));
        }
        setPreviewErrors(
          preview.valid ? [] : (preview.errors ?? []).map((e) => e.message).slice(0, 6),
        );
        const excluded =
          (preview.plan?.summary?.totalStages ?? 0) - (preview.plan?.summary?.executedStages ?? 0);
        setPreviewNote(
          excluded > 0
            ? `${excluded} stage${excluded === 1 ? ' is' : 's are'} intentionally excluded from this scope (${scope}) and their outputs won't exist.`
            : null,
        );
      })
      .catch(() => {
        if (!cancelled) {
          setSummary(null);
          setAuthoredSettings(null);
          setPreviewNote(null);
          setPreviewErrors([]);
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the serialized selection
  }, [
    workflowId,
    workflowVersion,
    scope,
    gridKey,
    skipsKey,
    releaseId,
    releaseImporterRevision,
    intentReady,
    projectId,
    intentId,
  ]);

  return {
    scope,
    scopeOptions,
    compiledLoading,
    releaseViewUnavailable,
    gridStages,
    phaseNames,
    effectiveGrid,
    lockedStageIds,
    showGridEditor,
    setShowGridEditor,
    authoredSettings,
    resetGridToScope,
    toggleGridStage,
    applyProposal,
    summary,
    withdrawnSettings,
    previewNote,
    previewErrors,
  };
}
