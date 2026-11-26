import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { TechnicalDetails } from '@/components/ui/technical-details';
import { cn } from '@/lib/utils';
import { commonPrefix, humanizeSlug, stripCommonPrefix } from '@/lib/displayNames';
import { describePlanIssue, formatPlanCounts, type PlanSummary } from '@/lib/planSummary';
import type { Block } from '@/services/blocks';
import type { ExecutionPreview, Workflow } from '@/services/workflows';
import { displayPhasePathForPlacement, stageLabel, visibleWorkflowPhases } from './phaseDisplay';

interface ScopeBuilderProps {
  workflow: Workflow;
  scopeLib: Block[];
  stagesById: Record<string, Block>;
  activeScope: string | null;
  readOnly: boolean;
  busy: boolean;
  preview: ExecutionPreview | null;
  // The page's one set of plan counts, computed over the board's placements.
  summary: PlanSummary;
  onSelectScope: (scopeId: string) => void;
  onRemoveScope: (scopeId: string) => void;
  onSaveScope: (input: {
    scopeId: string;
    name: string;
    stageIds: string[];
    createBlock: boolean;
    setDefault: boolean;
  }) => Promise<void>;
}

const slugify = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');

const stageName = (stageId: string, stagesById: Record<string, Block>) => {
  const label = stageLabel(stageId, stagesById[stageId]);
  return label.variant ? `${label.name} (${label.variant})` : label.name;
};

const stageProduces = (stage: Block | undefined) =>
  Array.isArray(stage?.produces) ? (stage.produces as string[]) : [];

const stageConsumes = (stage: Block | undefined) =>
  Array.isArray(stage?.consumes)
    ? (stage.consumes as unknown[]).map((item) =>
        typeof item === 'object' && item && 'artifact' in item
          ? String((item as { artifact: unknown }).artifact)
          : String(item),
      )
    : [];

export function ScopeBuilder({
  workflow,
  scopeLib,
  stagesById,
  activeScope,
  readOnly,
  busy,
  preview,
  summary,
  onSelectScope,
  onRemoveScope,
  onSaveScope,
}: ScopeBuilderProps) {
  const [mode, setMode] = useState<'edit' | 'new'>('edit');
  const [scopeName, setScopeName] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [setDefault, setSetDefault] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scopeToRemove, setScopeToRemove] = useState<string | null>(null);
  const disabled = readOnly || busy || saving;
  const scopeNameId = useId();
  const scopeIdId = useId();
  const coverageId = useId();

  const scopeIds = workflow.scopeRefs.map((scope) => scope.scopeId);
  const displayScopeName = (scopeId: string) =>
    scopeLib.find((scope) => scope.id === scopeId)?.name ?? humanizeSlug(scopeId);
  // Inside one workflow the scopes often share a variant prefix ("Collab-dev
  // Bugfix", "Collab-dev UI/UX"): the list shows it once, as a caption.
  const scopeFullNames = scopeIds.map(displayScopeName);
  const scopeListPrefix = commonPrefix(scopeFullNames);
  const scopeListNames = new Map(
    scopeIds.map((scopeId, index) => [scopeId, stripCommonPrefix(scopeFullNames)[index]]),
  );
  const stagesInScope = (scopeId: string) =>
    workflow.placements.filter((placement) => placement.scopeMembership?.[scopeId] === 'EXECUTE')
      .length;
  const selectedScope = activeScope && scopeIds.includes(activeScope) ? activeScope : null;
  const scopeBlock = scopeLib.find((scope) => scope.id === selectedScope);
  const editingScopeId = mode === 'new' ? slugify(scopeName) : selectedScope;
  const createBlock = Boolean(
    mode === 'new' && editingScopeId && !scopeLib.some((scope) => scope.id === editingScopeId),
  );

  useEffect(() => {
    if (mode === 'new') {
      setSelected(new Set());
      setSetDefault(scopeIds.length === 0);
      return;
    }
    if (!selectedScope) {
      setSelected(new Set());
      return;
    }
    setScopeName(scopeBlock?.name ?? selectedScope);
    setSetDefault(workflow.defaultScope === selectedScope);
    setSelected(
      new Set(
        workflow.placements
          .filter((placement) => placement.scopeMembership?.[selectedScope] === 'EXECUTE')
          .map((placement) => placement.stageId),
      ),
    );
  }, [
    mode,
    scopeBlock?.name,
    scopeIds.length,
    selectedScope,
    workflow.defaultScope,
    workflow.placements,
  ]);

  const phaseGroups = useMemo(() => {
    const visiblePhases = visibleWorkflowPhases(workflow.phases);
    const groups = visiblePhases.map((phase) => ({
      key: phase.path,
      name: phase.name,
      placements: workflow.placements
        .filter(
          (placement) =>
            displayPhasePathForPlacement(placement, workflow.phases, stagesById) === phase.path,
        )
        .filter((placement) => stagesById[placement.stageId]?.phase !== 'initialization')
        .toSorted((a, b) => a.order - b.order),
    }));
    const unphased = workflow.placements
      .filter((placement) => !displayPhasePathForPlacement(placement, workflow.phases, stagesById))
      .filter((placement) => stagesById[placement.stageId]?.phase !== 'initialization')
      .toSorted((a, b) => a.order - b.order);
    if (unphased.length > 0)
      groups.push({ key: '__unphased__', name: 'Unphased', placements: unphased });
    return groups;
  }, [stagesById, workflow.phases, workflow.placements]);

  const allVisibleStageIds = phaseGroups.flatMap((group) =>
    group.placements.map((placement) => placement.stageId),
  );
  const visibleStageIdSet = new Set(allVisibleStageIds);
  const selectedVisibleCount = [...selected].filter((stageId) =>
    visibleStageIdSet.has(stageId),
  ).length;
  const savedVisibleSelection = new Set(
    selectedScope
      ? workflow.placements
          .filter(
            (placement) =>
              placement.scopeMembership?.[selectedScope] === 'EXECUTE' &&
              visibleStageIdSet.has(placement.stageId),
          )
          .map((placement) => placement.stageId)
      : [],
  );
  const selectionDirty =
    mode === 'new' ||
    savedVisibleSelection.size !== selectedVisibleCount ||
    [...savedVisibleSelection].some((stageId) => !selected.has(stageId));
  const defaultDirty = mode === 'edit' && setDefault !== (workflow.defaultScope === selectedScope);
  const dirty = selectionDirty || defaultDirty;
  const planForSelectedScope =
    mode === 'edit' && selectedScope !== null && preview?.plan?.scope === selectedScope;

  const missingProducerWarnings = useMemo(() => {
    const producerByArtifact = new Map<string, string[]>();
    for (const placement of workflow.placements) {
      for (const artifact of stageProduces(stagesById[placement.stageId])) {
        producerByArtifact.set(artifact, [
          ...(producerByArtifact.get(artifact) ?? []),
          placement.stageId,
        ]);
      }
    }
    const warnings: string[] = [];
    for (const stageId of selected) {
      const missing = stageConsumes(stagesById[stageId]).filter((artifact) => {
        const producers = producerByArtifact.get(artifact) ?? [];
        return producers.length > 0 && !producers.some((producer) => selected.has(producer));
      });
      if (missing.length === 0) continue;
      const artifacts = missing.map(humanizeSlug).join(', ');
      warnings.push(
        `${stageName(stageId, stagesById)} needs ${artifacts}, which ${missing.length === 1 ? 'is' : 'are'} produced outside this scope`,
      );
    }
    return warnings;
  }, [selected, stagesById, workflow.placements]);

  const unwiredStages = workflow.placements.filter(
    (placement) =>
      !Object.values(placement.scopeMembership ?? {}).some((value) => value === 'EXECUTE'),
  );
  const previewIssues = [...(preview?.errors ?? []), ...(preview?.warnings ?? [])].map((issue) =>
    describePlanIssue(issue, {
      stageName: (stageId) => stageName(stageId, stagesById),
      scopeName: displayScopeName,
      scope: selectedScope ? displayScopeName(selectedScope) : null,
    }),
  );

  // While the selection matches the saved scope, the engine's plan issues
  // describe it; the local producer check only fills in for unsaved edits.
  const localWarnings = planForSelectedScope && !selectionDirty ? [] : missingProducerWarnings;

  const toggleStage = (stageId: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(stageId);
      else next.delete(stageId);
      return next;
    });
  };

  const togglePhase = (stageIds: string[], checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const stageId of stageIds) {
        if (checked) next.add(stageId);
        else next.delete(stageId);
      }
      return next;
    });
  };

  const save = async () => {
    if (!editingScopeId || readOnly) return;
    setSaving(true);
    try {
      await onSaveScope({
        scopeId: editingScopeId,
        name: scopeName.trim() || editingScopeId,
        stageIds: [...selected],
        createBlock,
        setDefault,
      });
      setMode('edit');
      onSelectScope(editingScopeId);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <nav aria-label="Scopes" className="rounded-md border bg-background p-3">
        <div className="mb-3 flex items-start gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">Scopes</h2>
            {scopeListPrefix && (
              <p className="text-xs text-muted-foreground">{scopeListPrefix} scopes</p>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto h-7 gap-1 text-xs"
            onClick={() => {
              setMode('new');
              setScopeName('');
              setSelected(new Set());
            }}
            disabled={disabled}
          >
            <Plus className="h-3 w-3" />
            New
          </Button>
        </div>
        <div className="space-y-1">
          {scopeIds.map((scopeId) => (
            <div key={scopeId} className="group/scope flex items-center gap-1">
              <Button
                type="button"
                variant={mode === 'edit' && scopeId === selectedScope ? 'secondary' : 'ghost'}
                size="sm"
                className="h-8 min-w-0 flex-1 justify-start truncate text-xs"
                title={scopeListPrefix ? displayScopeName(scopeId) : undefined}
                onClick={() => {
                  setMode('edit');
                  onSelectScope(scopeId);
                }}
                disabled={disabled}
              >
                <span className="truncate">{scopeListNames.get(scopeId)}</span>
                {workflow.defaultScope === scopeId && (
                  <Badge variant="secondary" size="sm" className="ml-auto shrink-0 font-medium">
                    Default
                  </Badge>
                )}
              </Button>
              {!readOnly && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn(
                    'h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive',
                    '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/scope:opacity-100 group-focus-within/scope:opacity-100',
                  )}
                  aria-label={`Remove scope ${displayScopeName(scopeId)}`}
                  onClick={() => setScopeToRemove(scopeId)}
                  disabled={disabled}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          ))}
          {scopeIds.length === 0 && (
            <p className="px-1 py-3 text-xs text-muted-foreground">No workflow scopes yet.</p>
          )}
        </div>
      </nav>

      <div className="rounded-md border bg-background">
        <div className="border-b p-3">
          <div className="grid gap-2">
            {mode === 'new' ? (
              <>
                <Label htmlFor={scopeNameId}>Scope name</Label>
                <Input
                  id={scopeNameId}
                  value={scopeName}
                  onChange={(event) => setScopeName(event.target.value)}
                  disabled={disabled}
                  placeholder="Minimum viable product"
                  aria-describedby={scopeIdId}
                />
                <p id={scopeIdId} className="text-xs text-muted-foreground">
                  {editingScopeId ? (
                    <>
                      Saved as <code className="font-mono">{editingScopeId}</code>
                    </>
                  ) : (
                    'The id is taken from the name.'
                  )}
                </p>
              </>
            ) : (
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
                <div className="grid gap-1">
                  <span id={scopeNameId} className="text-sm font-medium leading-none">
                    Scope
                  </span>
                  <p aria-labelledby={scopeNameId} className="text-sm">
                    {selectedScope ? displayScopeName(selectedScope) : 'Pick a scope on the left'}
                  </p>
                </div>
                {selectedScope && (
                  <TechnicalDetails
                    items={[{ label: 'Scope id', value: selectedScope, copy: true }]}
                  />
                )}
              </div>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            {planForSelectedScope && !selectionDirty && (
              <Badge variant="secondary">
                <span>
                  <span data-testid="scope-plan-counts">{formatPlanCounts(summary)}</span>
                  {summary.stagesInScope !== null ? ' run' : ''}
                </span>
              </Badge>
            )}
            {planForSelectedScope && !selectionDirty && preview?.valid === false && (
              <Badge variant="destructive">Plan has errors</Badge>
            )}
            <label className="ml-auto inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={setDefault}
                onChange={(event) => setSetDefault(event.target.checked)}
                disabled={disabled}
              />
              Use as the default scope for new intents
            </label>
          </div>
        </div>

        <div className="grid gap-4 p-3 xl:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="space-y-3">
            {phaseGroups.map((group) => {
              const stageIds = group.placements.map((placement) => placement.stageId);
              const selectedCount = stageIds.filter((stageId) => selected.has(stageId)).length;
              const checked = selectedCount === stageIds.length && stageIds.length > 0;
              return (
                <section key={group.key} className="rounded-md border">
                  <div className="flex items-center gap-3 border-b bg-muted/30 px-3 py-2">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <input
                        type="checkbox"
                        checked={checked}
                        ref={(node) => {
                          if (node) node.indeterminate = selectedCount > 0 && !checked;
                        }}
                        onChange={(event) => togglePhase(stageIds, event.target.checked)}
                        disabled={disabled}
                      />
                      {group.name}
                    </label>
                  </div>
                  <div className="divide-y">
                    {group.placements.map((placement) => {
                      const stage = stagesById[placement.stageId];
                      const label = stageLabel(placement.stageId, stage);
                      return (
                        <label
                          key={placement.stageId}
                          className="flex items-center gap-3 px-3 py-2 text-sm"
                        >
                          <input
                            type="checkbox"
                            checked={selected.has(placement.stageId)}
                            onChange={(event) =>
                              toggleStage(placement.stageId, event.target.checked)
                            }
                            disabled={disabled}
                          />
                          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                            <span className="truncate">{label.name}</span>
                            {label.variant && (
                              <Badge
                                variant="outline"
                                size="sm"
                                className="font-medium text-muted-foreground"
                              >
                                {label.variant}
                              </Badge>
                            )}
                          </span>
                          {/* The few fan-out stages run once per unit of work. */}
                          {stage?.forEach === 'unit-of-work' && (
                            <Badge variant="outline" size="sm" className="font-medium">
                              Per unit of work
                            </Badge>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>

          <aside
            aria-labelledby={coverageId}
            className="space-y-3 rounded-md border bg-muted/20 p-3"
          >
            <h3 id={coverageId} className="text-sm font-semibold">
              Coverage
            </h3>
            {localWarnings.length === 0 &&
            previewIssues.length === 0 &&
            unwiredStages.length === 0 ? (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <CheckCircle2 className="h-3.5 w-3.5 text-agent-success" />
                No coverage warnings.
              </p>
            ) : (
              <div className="space-y-2">
                {localWarnings.map((warning) => (
                  <WarningLine key={warning}>{warning}</WarningLine>
                ))}
                {previewIssues.slice(0, 6).map((issue, index) => (
                  <WarningLine key={`${issue.code}-${index}`}>{issue.sentence}</WarningLine>
                ))}
                {unwiredStages.slice(0, 4).map((placement) => (
                  <WarningLine key={placement.stageId}>
                    {stageName(placement.stageId, stagesById)} is not in any scope, so it never
                    runs.
                  </WarningLine>
                ))}
              </div>
            )}
            {!readOnly && (
              <p className="text-xs text-muted-foreground" aria-live="polite">
                {mode === 'new'
                  ? editingScopeId
                    ? 'Ready to create'
                    : 'Name the scope to create it'
                  : dirty
                    ? 'Unsaved changes'
                    : 'No changes yet'}
              </p>
            )}
            <Button
              type="button"
              size="sm"
              className="w-full"
              onClick={save}
              disabled={disabled || !editingScopeId || !dirty}
            >
              {saving ? 'Saving...' : mode === 'new' ? 'Create scope' : 'Save membership'}
            </Button>
          </aside>
        </div>
      </div>

      <AlertDialog
        open={scopeToRemove !== null}
        onOpenChange={(open) => {
          if (!open) setScopeToRemove(null);
        }}
      >
        {scopeToRemove ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove scope “{displayScopeName(scopeToRemove)}”?</AlertDialogTitle>
              <AlertDialogDescription>
                {removalConsequence(
                  stagesInScope(scopeToRemove),
                  workflow.defaultScope === scopeToRemove,
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep scope</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  onRemoveScope(scopeToRemove);
                  setScopeToRemove(null);
                }}
              >
                Remove scope
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </div>
  );
}

const removalConsequence = (stageCount: number, isDefault: boolean) => {
  const stages =
    stageCount === 0
      ? 'No stage runs in it.'
      : `${stageCount} stage${stageCount === 1 ? '' : 's'} run in it; they stay in the workflow.`;
  const fallback = isDefault
    ? ' This is the default scope: new intents will need another default.'
    : '';
  return `Intents can no longer pick this scope. ${stages}${fallback} The scope block stays in the library.`;
};

function WarningLine({ children }: { children: ReactNode }) {
  return (
    <p className="flex gap-2 text-xs text-warning-fg">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}
