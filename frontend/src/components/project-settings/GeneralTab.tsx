// Project Settings → General tab: project name and description + v2 runtime knobs.
// Self-contained: owns its form state and saves; the page only provides the
// project and a callback to sync the updated fields upward.

import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Settings2, SlidersHorizontal } from 'lucide-react';
import {
  projectsService,
  type Project,
  type LaneSyncPolicyOverride,
  type PrStrategy,
  type StageSkippingOverride,
} from '@/services/projects';
import { invalidateProjects } from '@/hooks/useProjectsCache';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import { AidlcSourceCard } from './AidlcSourceCard';
import { SpaceDiscoveryCard } from './SpaceDiscoveryCard';

export const MAX_DESCRIPTION_LENGTH = 500;

interface Props {
  project: Project;
  canEdit: boolean;
  onProjectUpdated: (updates: Partial<Project>) => void;
}

export function GeneralTab({ project, canEdit, onProjectUpdated }: Props) {
  // The methodology setting belongs to native execution: without the
  // platform's flag its card is not rendered. Nor is it for a backend that
  // predates the setting and reports none. The card is the one of the space's
  // methodology; AI-DLC is the only methodology, and its settings are the
  // AI-DLC source.
  const { nativeExecution } = useSpacePermissions();

  // --- Name and description ------------------------------------------------
  // A field shows the space's current value until the Owner edits it, so a
  // fresh copy of the space arriving after the page opened is never hidden
  // behind (or saved over by) the value the form started with.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [descriptionDraft, setDescriptionDraft] = useState<string | null>(null);
  const [savingGeneral, setSavingGeneral] = useState(false);
  const [generalResult, setGeneralResult] = useState<SaveResult>(null);
  const [generalError, setGeneralError] = useState<string | null>(null);

  const editName = nameDraft ?? project.name;
  const editDescription = descriptionDraft ?? project.description ?? '';
  const nameChanged = nameDraft !== null && nameDraft !== project.name;
  const descriptionChanged =
    descriptionDraft !== null && descriptionDraft.trim() !== (project.description ?? '');
  const canSaveGeneral = (nameChanged || descriptionChanged) && editName.trim() !== '';

  const saveGeneral = async () => {
    if (!canSaveGeneral) return;
    setSavingGeneral(true);
    setGeneralResult(null);
    try {
      // Only what the Owner changed is sent.
      const saved = await projectsService.update(project.id, {
        ...(nameChanged ? { name: editName } : {}),
        ...(descriptionChanged ? { description: editDescription } : {}),
      });
      onProjectUpdated({
        ...(nameChanged ? { name: editName } : {}),
        ...(descriptionChanged ? { description: saved.description ?? editDescription.trim() } : {}),
      });
      setNameDraft(null);
      setDescriptionDraft(null);
      invalidateProjects();
      setGeneralResult('saved');
    } catch (err) {
      setGeneralError(err instanceof Error ? err.message : 'Failed to save');
      setGeneralResult('error');
    } finally {
      setSavingGeneral(false);
      setTimeout(() => setGeneralResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  // --- v2 runtime settings ----------------------------------------------------
  const [parkReleaseSeconds, setParkReleaseSeconds] = useState(project.parkReleaseSeconds ?? 300);
  const [maxParallelUnits, setMaxParallelUnits] = useState(project.maxParallelUnits ?? 0);
  const [stageSkipping, setStageSkipping] = useState<StageSkippingOverride>(
    project.stageSkipping ?? 'default',
  );
  const [prStrategy, setPrStrategy] = useState<PrStrategy>(project.prStrategy ?? 'intent-pr');
  const [laneSyncPolicy, setLaneSyncPolicy] = useState<LaneSyncPolicyOverride>(
    project.laneSyncPolicy ?? 'default',
  );
  const [savingRuntime, setSavingRuntime] = useState(false);
  const [runtimeResult, setRuntimeResult] = useState<SaveResult>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const runtimeChanged =
    parkReleaseSeconds !== (project.parkReleaseSeconds ?? 300) ||
    maxParallelUnits !== (project.maxParallelUnits ?? 0) ||
    stageSkipping !== (project.stageSkipping ?? 'default') ||
    prStrategy !== (project.prStrategy ?? 'intent-pr') ||
    laneSyncPolicy !== (project.laneSyncPolicy ?? 'default');

  const saveRuntime = async () => {
    setSavingRuntime(true);
    setRuntimeResult(null);
    try {
      const saved = await projectsService.update(project.id, {
        parkReleaseSeconds,
        maxParallelUnits,
        prStrategy,
        stageSkipping,
        laneSyncPolicy,
      });
      const next = saved.parkReleaseSeconds ?? parkReleaseSeconds;
      const nextParallel = saved.maxParallelUnits ?? maxParallelUnits;
      const nextSkipping = saved.stageSkipping ?? stageSkipping;
      const nextPrStrategy = saved.prStrategy ?? prStrategy;
      const nextLaneSync = saved.laneSyncPolicy ?? laneSyncPolicy;
      setParkReleaseSeconds(next);
      setMaxParallelUnits(nextParallel);
      setStageSkipping(nextSkipping);
      setPrStrategy(nextPrStrategy);
      setLaneSyncPolicy(nextLaneSync);
      onProjectUpdated({
        parkReleaseSeconds: next,
        maxParallelUnits: nextParallel,
        prStrategy: nextPrStrategy,
        stageSkipping: nextSkipping,
        laneSyncPolicy: nextLaneSync,
      });
      setRuntimeResult('saved');
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : 'Failed to save');
      setRuntimeResult('error');
    } finally {
      setSavingRuntime(false);
      setTimeout(() => setRuntimeResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <div className="space-y-6">
      <SettingsCard icon={<Settings2 />} title="General" description="Basic space information.">
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="proj-name" className="text-xs">
              Space Name
            </Label>
            <Input
              id="proj-name"
              value={editName}
              onChange={(e) => setNameDraft(e.target.value)}
              disabled={!canEdit || savingGeneral}
              className="text-sm h-9 disabled:cursor-default"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="proj-description" className="text-xs">
              Description
            </Label>
            <Textarea
              id="proj-description"
              value={editDescription}
              onChange={(e) => setDescriptionDraft(e.target.value)}
              maxLength={MAX_DESCRIPTION_LENGTH}
              rows={3}
              placeholder="What this space is for."
              disabled={!canEdit || savingGeneral}
              className="text-sm disabled:cursor-default"
              aria-describedby="proj-description-help"
            />
            <p id="proj-description-help" className="text-[11px] text-muted-foreground">
              Optional. Shown with the space in Browse spaces when it is discoverable.{' '}
              {editDescription.length}/{MAX_DESCRIPTION_LENGTH}
            </p>
          </div>
          {canEdit && (
            <SaveStatusButton
              onClick={saveGeneral}
              disabled={!canSaveGeneral}
              saving={savingGeneral}
              label="Save Changes"
              result={generalResult}
              errorMessage={generalError}
            />
          )}
        </div>
      </SettingsCard>

      <SpaceDiscoveryCard project={project} canEdit={canEdit} onProjectUpdated={onProjectUpdated} />

      <SettingsCard
        icon={<SlidersHorizontal />}
        title="Runtime"
        badge={
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] font-medium leading-4 text-muted-foreground">
            {project.workflowId ?? 'aidlc-v2'}
          </span>
        }
        description="Execution knobs for this space — the workflow is pinned at creation; scope is chosen per-intent."
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="park-release" className="text-xs">
                Park release (seconds)
              </Label>
              <Input
                id="park-release"
                type="number"
                min={0}
                max={900}
                value={parkReleaseSeconds}
                onChange={(e) => setParkReleaseSeconds(Number(e.target.value))}
                className="font-mono text-sm h-9 disabled:cursor-default"
                disabled={!canEdit || savingRuntime}
              />
              <p className="text-[11px] text-muted-foreground">
                How long a stage waiting for a human keeps its compute before release (0–900).
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="max-parallel-units" className="text-xs">
                Max parallel units
              </Label>
              <Input
                id="max-parallel-units"
                type="number"
                min={0}
                max={64}
                value={maxParallelUnits}
                onChange={(e) => setMaxParallelUnits(Number(e.target.value))}
                className="font-mono text-sm h-9 disabled:cursor-default"
                disabled={!canEdit || savingRuntime}
              />
              <p className="text-[11px] text-muted-foreground">
                Concurrent unit-of-work lanes during construction (0 = unbounded).
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="stage-skipping" className="text-xs">
                Stage skipping
              </Label>
              <Select
                value={stageSkipping}
                onValueChange={(v) => setStageSkipping(v as StageSkippingOverride)}
                disabled={!canEdit || savingRuntime}
              >
                <SelectTrigger id="stage-skipping" className="h-9 text-sm disabled:cursor-default">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Platform default</SelectItem>
                  <SelectItem value="enabled">Enabled</SelectItem>
                  <SelectItem value="disabled">Disabled</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                Skip CONDITIONAL stages per intent — deselect at creation or jump ahead from
                approval gates; required stages are never skipped this way. With it on, reshaping a
                running intent can also drop required stages; with it off, reshaping keeps them.
                Applies to new intents.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pr-strategy" className="text-xs">
                Pull request delivery
              </Label>
              <Select
                value={prStrategy}
                onValueChange={(v) => setPrStrategy(v as PrStrategy)}
                disabled={!canEdit || savingRuntime}
              >
                <SelectTrigger id="pr-strategy" className="h-9 text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Platform default</SelectItem>
                  <SelectItem value="intent-pr">Intent PR</SelectItem>
                  <SelectItem value="pr-per-unit">PR per unit</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                Applies to new intents. Unit PRs merge into the intent branch before its final PR.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lane-sync" className="text-xs">
                Lane sync
              </Label>
              <Select
                value={laneSyncPolicy}
                onValueChange={(v) => setLaneSyncPolicy(v as LaneSyncPolicyOverride)}
                disabled={!canEdit || savingRuntime}
              >
                <SelectTrigger id="lane-sync" className="h-9 text-sm disabled:cursor-default">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Platform default</SelectItem>
                  <SelectItem value="none">At merge-back only</SelectItem>
                  <SelectItem value="before-stage">Before each stage</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                When a unit lane takes the latest changes on the intent branch. A conflict leaves
                the lane as it was until merge-back. Applies to new intents.
              </p>
            </div>
          </div>
          {canEdit && (
            <SaveStatusButton
              onClick={saveRuntime}
              disabled={!runtimeChanged}
              saving={savingRuntime}
              label="Save Runtime"
              result={runtimeResult}
              errorMessage={runtimeError}
            />
          )}
        </div>
      </SettingsCard>

      {nativeExecution && project.nativeMethodology?.id === 'aidlc' && (
        <AidlcSourceCard
          project={project}
          source={project.nativeMethodology.settings}
          connections={project.nativeMethodology.connections}
          canEdit={canEdit}
          onProjectUpdated={onProjectUpdated}
        />
      )}
    </div>
  );
}
