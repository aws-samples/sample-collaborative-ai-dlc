// Scheduled refresh: when the platform rebuilds managed environments so OS
// updates reach them without a deployment, and what it may do on its own. The
// schedule is platform data read by a fixed-rate tick, so a change here takes
// effect without a deployment. Shown only when the deployment enables it.

import { useCallback, useEffect, useState } from 'react';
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
  type RefreshPublishMode,
  type RefreshRun,
  type RefreshSettings,
  type RefreshSettingsInput,
} from '@/services/environments';

// IANA names for the time zone list; the API refuses abbreviations such as
// BST, which do not name the zone people mean.
const TIME_ZONES = ['UTC', ...Intl.supportedValuesOf('timeZone').filter((zone) => zone !== 'UTC')];
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const FLAGS: {
  key: 'patchStandard' | 'rebuildDependents';
  label: string;
  help: string;
}[] = [
  {
    key: 'patchStandard',
    label: 'Patch Standard',
    help: 'Each run builds a Standard revision with the OS updates applied to the deployed core image.',
  },
  {
    key: 'rebuildDependents',
    label: 'Rebuild dependents',
    help: 'Environments with Auto rebuild on are rebuilt when their base publishes a new revision.',
  },
];

const PUBLISH_MODES: { value: RefreshPublishMode; label: string; help: string }[] = [
  {
    value: 'off',
    label: 'Never',
    help: 'Every refresh revision waits for an administrator to publish it.',
  },
  {
    value: 'clean',
    label: 'When clean',
    help: 'Publish a refresh revision with no Critical or High findings to review.',
  },
  {
    value: 'known-findings',
    label: 'When no new findings',
    help: 'Also publish one whose Critical and High findings are all in the published revision already, matched by CVE and package. Any new finding waits for an administrator, including one fixed earlier that comes back.',
  },
];

const inputFrom = (settings: RefreshSettings): RefreshSettingsInput => ({
  schedule: settings.schedule,
  patchStandard: settings.patchStandard,
  rebuildDependents: settings.rebuildDependents,
  publishMode: settings.publishMode,
});

const formatTime = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString() : null;

const runSummary = (run: RefreshRun) => {
  // A deployment builds nothing: it stages its core image as a Standard revision.
  if (run.trigger === 'deployment') {
    const staged = run.started[0]?.revisionId;
    return staged ? `core update ${staged} staged` : 'core update staged';
  }
  const started = run.started.length;
  const skipped = run.skipped.length;
  return `${started} build${started === 1 ? '' : 's'} started${
    skipped ? `, ${skipped} skipped` : ''
  }`;
};

export function EnvironmentRefreshCard() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saved, setSaved] = useState<RefreshSettings | null>(null);
  const [draft, setDraft] = useState<RefreshSettingsInput | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveResult>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      environmentsService.getRefresh().then((value) => {
        setSaved(value);
        setDraft(inputFrom(value));
      }),
    [],
  );

  useEffect(() => {
    environmentsService
      .capabilities()
      .then((capabilities) => {
        const on = capabilities.refresh === true;
        setEnabled(on);
        if (on) return load();
        return undefined;
      })
      .catch(() => setEnabled(false));
  }, [load]);

  if (enabled === false) return null;

  // Settings never saved can be saved as shown: until then nothing follows
  // base updates.
  const unsaved = saved !== null && !saved.updatedAt;
  const dirty =
    saved !== null &&
    draft !== null &&
    (unsaved || JSON.stringify(inputFrom(saved)) !== JSON.stringify(draft));
  const setSchedule = (patch: Partial<RefreshSettingsInput['schedule']>) =>
    setDraft((current) =>
      current ? { ...current, schedule: { ...current.schedule, ...patch } } : current,
    );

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
      const value = await environmentsService.runRefresh();
      setSaved(value);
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
      description="Rebuild environments on a schedule so OS updates reach them without a deployment. The schedule is checked every five minutes, so a run starts up to five minutes after its time."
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
      {!saved || !draft ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <div className="space-y-4">
          {error && <p className="text-xs text-destructive">{error}</p>}
          {unsaved && (
            <p className="text-xs text-muted-foreground">
              Not saved yet. Nothing is rebuilt or published automatically until these settings are
              saved.
            </p>
          )}
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="refresh-frequency" className="text-xs">
                Schedule
              </Label>
              <Select
                value={draft.schedule.frequency}
                onValueChange={(frequency) =>
                  setSchedule({
                    frequency: frequency as RefreshFrequency,
                    // A first schedule starts in the administrator's own zone
                    // rather than the stored UTC default.
                    ...(draft.schedule.frequency === 'off' &&
                    saved.schedule.frequency === 'off' &&
                    draft.schedule.timeZone === 'UTC'
                      ? { timeZone: browserTimeZone() }
                      : {}),
                  })
                }
              >
                <SelectTrigger id="refresh-frequency" className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">Off</SelectItem>
                  <SelectItem value="daily">Daily</SelectItem>
                  <SelectItem value="weekly">Weekly</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {draft.schedule.frequency === 'weekly' && (
              <div className="space-y-1">
                <Label htmlFor="refresh-day" className="text-xs">
                  Day
                </Label>
                <Select
                  value={String(draft.schedule.day)}
                  onValueChange={(day) => setSchedule({ day: Number(day) })}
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
            {draft.schedule.frequency !== 'off' && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="refresh-time" className="text-xs">
                    Time
                  </Label>
                  <Input
                    id="refresh-time"
                    type="time"
                    value={draft.schedule.time}
                    onChange={(event) => setSchedule({ time: event.target.value })}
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
                    value={draft.schedule.timeZone}
                    onChange={(event) => setSchedule({ timeZone: event.target.value })}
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
              </>
            )}
          </div>

          <div className="space-y-3">
            {FLAGS.map((flag) => (
              <div key={flag.key} className="flex items-start justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor={`refresh-${flag.key}`} className="text-xs font-medium">
                    {flag.label}
                  </Label>
                  <p className="text-[11px] text-muted-foreground">{flag.help}</p>
                </div>
                <Switch
                  id={`refresh-${flag.key}`}
                  checked={draft[flag.key]}
                  onCheckedChange={(checked) =>
                    setDraft((current) => (current ? { ...current, [flag.key]: checked } : current))
                  }
                />
              </div>
            ))}
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-0.5">
                <Label htmlFor="refresh-publish-mode" className="text-xs font-medium">
                  Publish automatically
                </Label>
                <p className="text-[11px] text-muted-foreground">
                  {PUBLISH_MODES.find((mode) => mode.value === draft.publishMode)?.help}
                </p>
              </div>
              <Select
                value={draft.publishMode}
                onValueChange={(publishMode) =>
                  setDraft((current) =>
                    current
                      ? { ...current, publishMode: publishMode as RefreshPublishMode }
                      : current,
                  )
                }
              >
                <SelectTrigger id="refresh-publish-mode" className="h-8 w-48 shrink-0 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PUBLISH_MODES.map((mode) => (
                    <SelectItem key={mode.value} value={mode.value}>
                      {mode.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-0.5 text-[11px] text-muted-foreground">
            <p>
              Next run:{' '}
              {saved.pendingRun
                ? `requested ${formatTime(saved.pendingRun.requestedAt)}, starts within five minutes`
                : (formatTime(saved.nextRunAt) ?? 'not scheduled')}
            </p>
            <p>
              Last run:{' '}
              {saved.lastRun
                ? `${formatTime(saved.lastRun.startedAt)} (${saved.lastRun.trigger}), ${runSummary(saved.lastRun)}`
                : 'none yet'}
            </p>
            {saved.lastFollow && (
              <p>
                Base updates: {formatTime(saved.lastFollow.completedAt)},{' '}
                {saved.lastFollow.started.length} rebuild
                {saved.lastFollow.started.length === 1 ? '' : 's'} started
              </p>
            )}
            {saved.lastFollow?.skipped.map((entry) => (
              <p key={entry.environmentId} className="text-destructive">
                {entry.environmentId} could not be rebuilt on its base: {entry.error ?? entry.code}.
                It is tried again when its base publishes a new revision.
              </p>
            ))}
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
