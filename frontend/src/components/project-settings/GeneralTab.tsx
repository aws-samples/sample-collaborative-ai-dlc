import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation();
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
      setGeneralError(err instanceof Error ? err.message : t('settings.saveError'));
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
      setRuntimeError(err instanceof Error ? err.message : t('settings.saveError'));
      setRuntimeResult('error');
    } finally {
      setSavingRuntime(false);
      setTimeout(() => setRuntimeResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  return (
    <div className="space-y-6">
      <SettingsCard
        icon={<Settings2 />}
        title={t('settings.general')}
        description={t('settings.basic')}
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="proj-name" className="text-xs">
              {t('settings.name')}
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
              {t('common.description')}
            </Label>
            <Textarea
              id="proj-description"
              value={editDescription}
              onChange={(e) => setDescriptionDraft(e.target.value)}
              maxLength={MAX_DESCRIPTION_LENGTH}
              rows={3}
              placeholder={t('space.descriptionPlaceholder')}
              disabled={!canEdit || savingGeneral}
              className="text-sm disabled:cursor-default"
              aria-describedby="proj-description-help"
            />
            <p id="proj-description-help" className="text-[11px] text-muted-foreground">
              {t('settings.descriptionHint')} {editDescription.length}/{MAX_DESCRIPTION_LENGTH}
            </p>
          </div>
          {canEdit && (
            <SaveStatusButton
              onClick={saveGeneral}
              disabled={!canSaveGeneral}
              saving={savingGeneral}
              label={t('settings.save')}
              result={generalResult}
              errorMessage={generalError}
            />
          )}
        </div>
      </SettingsCard>

      <SpaceDiscoveryCard project={project} canEdit={canEdit} onProjectUpdated={onProjectUpdated} />

      <SettingsCard
        icon={<SlidersHorizontal />}
        title={t('settings.runtime')}
        badge={
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] font-medium leading-4 text-muted-foreground">
            {project.workflowId ?? 'aidlc-v2'}
          </span>
        }
        description={t('settings.runtimeHint')}
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="park-release" className="text-xs">
                {t('settings.release')}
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
              <p className="text-[11px] text-muted-foreground">{t('settings.releaseHint')}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="max-parallel-units" className="text-xs">
                {t('settings.maxUnits')}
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
              <p className="text-[11px] text-muted-foreground">{t('settings.maxHint')}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="stage-skipping" className="text-xs">
                {t('settings.skipping')}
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
                  <SelectItem value="default">{t('wizard.default')}</SelectItem>
                  <SelectItem value="enabled">{t('settings.enabled')}</SelectItem>
                  <SelectItem value="disabled">{t('settings.disabled')}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">{t('settings.skippingHint')}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pr-strategy" className="text-xs">
                {t('settings.delivery')}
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
                  <SelectItem value="default">{t('wizard.default')}</SelectItem>
                  <SelectItem value="intent-pr">{t('settings.intentPr')}</SelectItem>
                  <SelectItem value="pr-per-unit">{t('settings.unitPr')}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">{t('settings.deliveryHint')}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="lane-sync" className="text-xs">
                {t('settings.sync')}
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
                  <SelectItem value="default">{t('wizard.default')}</SelectItem>
                  <SelectItem value="none">{t('settings.mergeOnly')}</SelectItem>
                  <SelectItem value="before-stage">{t('settings.eachStage')}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">{t('settings.syncHint')}</p>
            </div>
          </div>
          {canEdit && (
            <SaveStatusButton
              onClick={saveRuntime}
              disabled={!runtimeChanged}
              saving={savingRuntime}
              label={t('settings.saveRuntime')}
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
