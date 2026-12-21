import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import {
  aidlcReleasesService,
  isReleaseSelectable,
  releaseVersionLabel,
  type AidlcRelease,
} from '@/services/aidlcReleases';
import { intentsService, type Intent } from '@/services/intents';
import type { Project } from '@/services/projects';
import { ApiError } from '@/services/api';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

export function IntentInitialConfiguration({
  project,
  intent,
  disabled,
  requestedReleaseId,
  testReleaseMode,
  fromIntentId,
  beforeSave,
  onConfigured,
  onCancel,
}: {
  project: Project;
  intent: Intent;
  disabled: boolean;
  requestedReleaseId?: string | null;
  testReleaseMode?: boolean;
  fromIntentId?: string | null;
  beforeSave: () => Promise<unknown>;
  onConfigured: (intent: Intent, result?: { releaseSelectionFallback: boolean }) => void;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const editing = !intent.configurationPending;
  const currentReleaseId = intent.methodologyRelease?.releaseId ?? null;
  const { role, nativeExecution } = useSpacePermissions();
  const [engine, setEngine] = useState<'platform' | 'native'>('platform');
  const [primaryRepo, setPrimaryRepo] = useState(
    project.repos?.find((repo) => repo.role === 'primary')?.url ?? project.repos?.[0]?.url ?? '',
  );
  const [releases, setReleases] = useState<AidlcRelease[]>([]);
  const [stable, setStable] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(currentReleaseId);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [registryUnavailable, setRegistryUnavailable] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [autonomous, setAutonomous] = useState(intent.constructionGateAutonomy === 'autonomous');
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setRegistryUnavailable(false);
    aidlcReleasesService
      .sharedChannels()
      .then(async (channels) => {
        if (!channels.pinningEnabled) {
          if (requestedReleaseId || editing)
            throw new Error(
              uiI18n.t('intentInitialConfiguration.aiDLCVersionSelectionIsDisabledThe'),
            );
          return;
        }
        const result = await aidlcReleasesService.list();
        if (cancelled) return;
        const offered = result.releases.filter((release) =>
          isReleaseSelectable(testReleaseMode ? { ...release, visible: true } : release),
        );
        setReleases(offered);
        const defaultId = offered.some(
          (release) => release.releaseId === channels.stable?.releaseId,
        )
          ? channels.stable!.releaseId
          : null;
        setStable(defaultId);
        setSelected(editing ? currentReleaseId : (requestedReleaseId ?? defaultId));
        if (
          requestedReleaseId &&
          !offered.some((release) => release.releaseId === requestedReleaseId)
        )
          throw new Error(uiI18n.t('intentInitialConfiguration.theRequestedAIDLCVersionIsNo'));
      })
      .catch((cause) => {
        if (!cancelled) {
          setRegistryUnavailable(true);
          setLoadError(
            cause instanceof Error
              ? cause.message
              : uiI18n.t('intentInitialConfiguration.couldNotLoadAIDLCVersions'),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [requestedReleaseId, testReleaseMode, editing, currentReleaseId, loadAttempt]);
  const defaultFallback =
    registryUnavailable && !requestedReleaseId && !testReleaseMode && !editing;
  const effectiveSelected = defaultFallback ? null : selected;
  const supportsAutonomy =
    engine === 'platform' &&
    releases.find((release) => release.releaseId === effectiveSelected)?.constructionAutonomy;
  const offersAutonomy = role === 'owner' && supportsAutonomy;
  const save = async () => {
    if (
      editing &&
      selected === currentReleaseId &&
      autonomous === (intent.constructionGateAutonomy === 'autonomous')
    ) {
      if (onCancel) onCancel();
      else onConfigured(intent);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await beforeSave();
      const { draftRevision } = await intentsService.draftEditState(project.id, intent.id);
      const configuration =
        engine === 'native'
          ? { initial: true, kind: 'aidlc' as const, engine: 'native' as const, primaryRepo }
          : {
              ...(!editing ? { initial: true } : {}),
              kind: 'aidlc' as const,
              methodologyReleaseId:
                effectiveSelected && (editing || requestedReleaseId || effectiveSelected !== stable)
                  ? effectiveSelected
                  : undefined,
              methodologyReleaseTest: testReleaseMode || undefined,
              constructionGateAutonomy:
                supportsAutonomy &&
                (role === 'owner' ||
                  (editing &&
                    selected === currentReleaseId &&
                    Boolean(testReleaseMode) === Boolean(intent.methodologyReleaseTest))) &&
                autonomous
                  ? ('autonomous' as const)
                  : ('gated' as const),
            };
      let updated: Intent;
      let releaseSelectionFallback = false;
      try {
        updated = await intentsService.configure(
          project.id,
          intent.id,
          draftRevision,
          configuration,
        );
      } catch (cause) {
        if (
          !(cause instanceof ApiError) ||
          cause.body?.code !== 'release_selection_disabled' ||
          editing ||
          requestedReleaseId ||
          testReleaseMode ||
          engine === 'native'
        )
          throw cause;
        updated = await intentsService.configure(project.id, intent.id, draftRevision, {
          ...configuration,
          methodologyReleaseId: undefined,
          constructionGateAutonomy: 'gated',
        });
        releaseSelectionFallback = true;
      }
      onConfigured(updated, { releaseSelectionFallback });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t('intentInitialConfiguration.couldNotConfigureDraft'),
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="space-y-4 rounded-md border p-4">
      {!editing &&
        (nativeExecution || engine === 'native') &&
        !requestedReleaseId &&
        !testReleaseMode &&
        !fromIntentId && (
          <div>
            <Label htmlFor="intent-engine">{t('intentInitialConfiguration.engine')}</Label>
            <Select
              value={engine}
              onValueChange={(value) => setEngine(value as 'platform' | 'native')}
              disabled={disabled || saving}
            >
              <SelectTrigger id="intent-engine">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="platform">
                  {t('intentInitialConfiguration.platformWorkflow')}
                </SelectItem>
                <SelectItem value="native">
                  {t('intentInitialConfiguration.nativeAIDLC')}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}
      {engine === 'native' ? (
        <div>
          <Label htmlFor="intent-primary-repo">{t('wizard.primaryRepo')}</Label>
          <Select value={primaryRepo} onValueChange={setPrimaryRepo} disabled={disabled || saving}>
            <SelectTrigger id="intent-primary-repo">
              <SelectValue placeholder={t('intentInitialConfiguration.selectARepository')} />
            </SelectTrigger>
            <SelectContent>
              {(project.repos ?? []).map((repo) => (
                <SelectItem key={repo.url} value={repo.url}>
                  {repo.url}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : (
        <div className="space-y-2">
          {!defaultFallback && (
            <>
              <div className="flex items-center gap-1">
                <Label htmlFor="intent-methodology-release">
                  {t('intentInitialConfiguration.aiDLCVersion')}
                </Label>
                <span className="text-destructive" title={t('common.required')} aria-hidden="true">
                  *
                </span>
              </div>
              <Select
                required
                value={selected ?? '__default__'}
                disabled={loading || disabled || saving}
                onValueChange={(value) => {
                  setSelected(value === '__default__' ? null : value);
                  setLoadError(null);
                  setError(null);
                  if (!editing) setAutonomous(false);
                }}
              >
                <SelectTrigger id="intent-methodology-release">
                  <SelectValue placeholder={t('intentInitialConfiguration.loadingVersions')} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__default__">{t('wizard.default')}</SelectItem>
                  {currentReleaseId &&
                    !releases.some((release) => release.releaseId === currentReleaseId) && (
                      <SelectItem value={currentReleaseId} disabled>
                        {intent.methodologyRelease?.upstreamVersion ?? currentReleaseId}{' '}
                        {t('intentInitialConfiguration.current')}
                      </SelectItem>
                    )}
                  {releases.map((release) => (
                    <SelectItem key={release.releaseId} value={release.releaseId}>
                      {releaseVersionLabel(release)}
                      {release.releaseId === stable
                        ? uiI18n.t('intentInitialConfiguration.stableDefault')
                        : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
          {offersAutonomy && (
            <div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={autonomous}
                  disabled={disabled || saving}
                  onChange={(e) => setAutonomous(e.target.checked)}
                />
                {t('intentInitialConfiguration.autonomousConstruction')}
              </label>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('intentInitialConfiguration.continueAfterTheFirstConstructionApprovalQuestions')}
              </p>
            </div>
          )}
          {loadError && (
            <div className="space-y-2">
              <p
                role={defaultFallback ? 'status' : 'alert'}
                className={
                  defaultFallback ? 'text-sm text-muted-foreground' : 'text-sm text-destructive'
                }
              >
                {defaultFallback
                  ? uiI18n.t('intentInitialConfiguration.aiDLCVersionsCouldNotBeLoaded')
                  : loadError}
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={loading || disabled || saving}
                onClick={() => setLoadAttempt((attempt) => attempt + 1)}
              >
                {t('intentInitialConfiguration.retryVersionSelection')}
              </Button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {editing && (
        <p className="text-xs text-muted-foreground">
          {t('intentInitialConfiguration.yourScopeAndStagesWillBeChecked')}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button
          onClick={save}
          disabled={
            disabled ||
            saving ||
            (editing &&
              selected !== null &&
              !releases.some((release) => release.releaseId === selected)) ||
            (engine === 'native'
              ? !primaryRepo
              : loading || (Boolean(loadError) && !defaultFallback))
          }
        >
          {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {editing
            ? t('intentInitialConfiguration.saveVersion')
            : t('intentInitialConfiguration.useThisConfiguration')}
        </Button>
        {onCancel && (
          <Button variant="outline" disabled={saving} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
    </div>
  );
}
