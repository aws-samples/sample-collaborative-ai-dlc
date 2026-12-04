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
  beforeSave,
  onConfigured,
  onCancel,
}: {
  project: Project;
  intent: Intent;
  disabled: boolean;
  requestedReleaseId?: string | null;
  testReleaseMode?: boolean;
  beforeSave: () => Promise<unknown>;
  onConfigured: (intent: Intent) => void;
  onCancel?: () => void;
}) {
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
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [autonomous, setAutonomous] = useState(intent.constructionGateAutonomy === 'autonomous');
  useEffect(() => {
    let cancelled = false;
    aidlcReleasesService
      .sharedChannels()
      .then(async (channels) => {
        if (!channels.pinningEnabled) {
          if (requestedReleaseId || editing)
            throw new Error(
              'AI-DLC version selection is disabled. The requested version cannot be selected.',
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
          throw new Error(
            'The requested AI-DLC version is no longer available. Choose an available version.',
          );
      })
      .catch((cause) => {
        if (!cancelled)
          setLoadError(cause instanceof Error ? cause.message : 'Could not load AI-DLC versions');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [requestedReleaseId, testReleaseMode, editing, currentReleaseId]);
  const supportsAutonomy =
    engine === 'platform' &&
    releases.find((release) => release.releaseId === selected)?.constructionAutonomy;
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
          ? { kind: 'aidlc' as const, engine: 'native' as const, primaryRepo }
          : {
              kind: 'aidlc' as const,
              methodologyReleaseId:
                selected && (editing || requestedReleaseId || selected !== stable)
                  ? selected
                  : undefined,
              methodologyReleaseTest: testReleaseMode || undefined,
              constructionGateAutonomy:
                supportsAutonomy && (role === 'owner' || editing) && autonomous
                  ? ('autonomous' as const)
                  : ('gated' as const),
            };
      let updated: Intent;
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
          engine === 'native'
        )
          throw cause;
        updated = await intentsService.configure(project.id, intent.id, draftRevision, {
          ...configuration,
          methodologyReleaseId: undefined,
        });
      }
      onConfigured(updated);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not configure draft');
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="space-y-4 rounded-md border p-4">
      {!editing &&
        (nativeExecution || engine === 'native') &&
        !requestedReleaseId &&
        !testReleaseMode && (
          <div>
            <Label htmlFor="intent-engine">Engine</Label>
            <Select
              value={engine}
              onValueChange={(value) => setEngine(value as 'platform' | 'native')}
              disabled={disabled || saving}
            >
              <SelectTrigger id="intent-engine">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="platform">Platform workflow</SelectItem>
                <SelectItem value="native">Native AI-DLC</SelectItem>
              </SelectContent>
            </Select>
          </div>
        )}
      {engine === 'native' ? (
        <div>
          <Label htmlFor="intent-primary-repo">Primary repository</Label>
          <Select value={primaryRepo} onValueChange={setPrimaryRepo} disabled={disabled || saving}>
            <SelectTrigger id="intent-primary-repo">
              <SelectValue placeholder="Select a repository" />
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
          <Label htmlFor="intent-methodology-release">AI-DLC version</Label>
          <Select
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
              <SelectValue placeholder="Loading versions…" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__default__">Platform default</SelectItem>
              {currentReleaseId &&
                !releases.some((release) => release.releaseId === currentReleaseId) && (
                  <SelectItem value={currentReleaseId} disabled>
                    {intent.methodologyRelease?.upstreamVersion ?? currentReleaseId} (current)
                  </SelectItem>
                )}
              {releases.map((release) => (
                <SelectItem key={release.releaseId} value={release.releaseId}>
                  {releaseVersionLabel(release)}
                  {release.releaseId === stable ? ' (stable, default)' : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {offersAutonomy && (
            <div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={autonomous}
                  disabled={disabled || saving}
                  onChange={(e) => setAutonomous(e.target.checked)}
                />
                Autonomous construction
              </label>
              <p className="mt-1 text-xs text-muted-foreground">
                Continue after the first construction approval. Questions, plan approvals and
                blocking failures still stop the run.
              </p>
            </div>
          )}
          {loadError && (
            <p role="alert" className="text-sm text-destructive">
              {loadError}
            </p>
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
          Your scope and stages will be checked against the selected version before saving.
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
            (engine === 'native' ? !primaryRepo : loading || Boolean(loadError))
          }
        >
          {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {editing ? 'Save version' : 'Use this configuration'}
        </Button>
        {onCancel && (
          <Button variant="outline" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
