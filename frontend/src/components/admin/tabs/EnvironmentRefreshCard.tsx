// Scheduled refresh: when the platform prepares OS-refresh builds of Standard
// and the environments with Apply OS updates on. Saving changes the EventBridge
// Scheduler schedule straight away; Run now submits the same builds at once.
// The builds go through the normal build, scan, verification and review, and
// an administrator publishes each replacement.

import { useEffect, useState } from 'react';
import { CalendarClock, Loader2, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SaveStatusButton, type SaveResult } from '@/components/settings/SaveStatusButton';
import {
  environmentsService,
  type RefreshFrequency,
  type RefreshRun,
  type RefreshSettings,
  type RefreshSettingsInput,
  type RefreshTarget,
} from '@/services/environments';

// IANA names for the time zone list; the API refuses abbreviations such as
// BST, which do not name the zone people mean.
const TIME_ZONES = ['UTC', ...Intl.supportedValuesOf('timeZone').filter((zone) => zone !== 'UTC')];
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const inputFrom = (settings: RefreshSettings): RefreshSettingsInput => ({
  enabled: settings.enabled,
  frequency: settings.frequency,
  day: settings.day,
  time: settings.time,
  timeZone: settings.timeZone,
  patchStandard: settings.patchStandard,
});

const formatTime = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString() : null;

const OUTCOMES: Record<RefreshTarget['outcome'], string> = {
  started: 'build started',
  resumed: 'interrupted build carried on',
  reused: 'already requested',
  busy: 'kept its current work',
  failed: 'not rebuilt',
};

function TargetLine({ target }: { target: RefreshTarget }) {
  return (
    <li className={target.outcome === 'failed' ? 'text-destructive' : undefined}>
      {target.environmentId}: {OUTCOMES[target.outcome]}
      {target.outcome === 'failed' && target.error ? `, ${target.error}` : ''}
      {target.revisionId && target.outcome !== 'failed' ? ` (${target.revisionId})` : ''}
      {target.buildLogUrl && (
        <>
          {' '}
          <a
            href={target.buildLogUrl}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            build log
          </a>
        </>
      )}
    </li>
  );
}

function LastRun({ run }: { run: RefreshRun | null }) {
  if (!run) return <p>Last run: none yet</p>;
  return (
    <div className="space-y-0.5">
      <p>
        Last run: {formatTime(run.startedAt)} ({run.trigger === 'manual' ? 'Run now' : 'schedule'})
        {run.targets.length === 0 ? ', no environment to rebuild' : ''}
      </p>
      {run.targets.length > 0 && (
        <ul className="list-inside list-disc">
          {run.targets.map((target) => (
            <TargetLine key={target.environmentId} target={target} />
          ))}
        </ul>
      )}
    </div>
  );
}

export function EnvironmentRefreshCard() {
  const [saved, setSaved] = useState<RefreshSettings | null>(null);
  const [draft, setDraft] = useState<RefreshSettingsInput | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    environmentsService
      .getRefresh()
      .then((value) => {
        setSaved(value);
        // A first schedule starts in the administrator's own zone rather than
        // the UTC default.
        setDraft({
          ...inputFrom(value),
          ...(value.updatedAt ? {} : { timeZone: browserTimeZone() }),
        });
      })
      .catch((reason) =>
        setError(reason instanceof Error ? reason.message : 'Failed to load refresh settings'),
      );
  }, []);

  const dirty =
    saved !== null && draft !== null && JSON.stringify(inputFrom(saved)) !== JSON.stringify(draft);
  const update = (patch: Partial<RefreshSettingsInput>) =>
    setDraft((current) => (current ? { ...current, ...patch } : current));

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setSaveResult(null);
    setError(null);
    try {
      const value = await environmentsService.saveRefresh(draft);
      setSaved(value);
      setDraft(inputFrom(value));
      setSaveResult('saved');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to save refresh settings');
      setSaveResult('error');
    } finally {
      setSaving(false);
      setTimeout(() => setSaveResult((prev) => (prev === 'saved' ? null : prev)), 4000);
    }
  };

  const runNow = async () => {
    setRunning(true);
    setError(null);
    try {
      const lastRun = await environmentsService.runRefresh();
      setSaved((current) => (current ? { ...current, lastRun } : current));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to start a refresh');
    } finally {
      setRunning(false);
    }
  };

  return (
    <SettingsCard
      icon={<CalendarClock />}
      title="Scheduled Refresh"
      description="Prepare rebuilds of Standard and the environments with Apply OS updates on, so OS updates are ready to publish without a deployment. Each build is scanned, verified and reviewed as usual; the published revision keeps serving until you publish its replacement."
      headerAction={
        <Button
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={!saved || running || dirty}
          title={dirty ? 'Save the settings before running a refresh' : undefined}
          onClick={() => void runNow()}
        >
          {running ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Play className="h-3.5 w-3.5" />
          )}
          Run now
        </Button>
      }
    >
      {error && <p className="mb-3 text-xs text-destructive">{error}</p>}
      {!saved || !draft ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="refresh-enabled" className="text-xs font-medium">
                Refresh on a schedule
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Off keeps the schedule below but runs nothing until it is turned on again.
              </p>
            </div>
            <Switch
              id="refresh-enabled"
              checked={draft.enabled}
              onCheckedChange={(enabled) => update({ enabled })}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="refresh-frequency" className="text-xs">
                Repeat
              </Label>
              <Select
                value={draft.frequency}
                onValueChange={(frequency) => update({ frequency: frequency as RefreshFrequency })}
              >
                <SelectTrigger id="refresh-frequency" className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="daily">Daily</SelectItem>
                  <SelectItem value="weekly">Weekly</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {draft.frequency === 'weekly' && (
              <div className="space-y-1">
                <Label htmlFor="refresh-day" className="text-xs">
                  Day
                </Label>
                <Select
                  value={String(draft.day)}
                  onValueChange={(day) => update({ day: Number(day) })}
                >
                  <SelectTrigger id="refresh-day" className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {DAYS.map((name, index) => (
                      <SelectItem key={name} value={String(index)}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="refresh-time" className="text-xs">
                Time
              </Label>
              <Input
                id="refresh-time"
                type="time"
                value={draft.time}
                onChange={(event) => update({ time: event.target.value })}
                className="h-8 text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="refresh-time-zone" className="text-xs">
                Time zone
              </Label>
              <Input
                id="refresh-time-zone"
                list="refresh-time-zones"
                value={draft.timeZone}
                onChange={(event) => update({ timeZone: event.target.value })}
                placeholder={browserTimeZone()}
                autoComplete="off"
                className="h-8 text-xs"
              />
              <datalist id="refresh-time-zones">
                {TIME_ZONES.map((zone) => (
                  <option key={zone} value={zone} />
                ))}
              </datalist>
            </div>
          </div>

          <div className="flex items-start justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="refresh-patch-standard" className="text-xs font-medium">
                Patch Standard
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Each run also builds a Standard revision with the OS updates applied to the deployed
                core image. Environments built on Standard pick it up once it is published and they
                are rebuilt.
              </p>
            </div>
            <Switch
              id="refresh-patch-standard"
              checked={draft.patchStandard}
              onCheckedChange={(patchStandard) => update({ patchStandard })}
            />
          </div>

          <div className="text-[11px] text-muted-foreground">
            <LastRun run={saved.lastRun} />
          </div>

          <SaveStatusButton
            onClick={() => void save()}
            disabled={!dirty}
            saving={saving}
            label="Save schedule"
            result={saveResult}
          />
        </div>
      )}
    </SettingsCard>
  );
}
