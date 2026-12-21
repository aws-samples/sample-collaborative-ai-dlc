import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { AlertCircle, CheckCircle2, Database, Loader2, XCircle } from 'lucide-react';
import {
  projectsService,
  type TrackerMigrationResult,
  type TrackerMigrationStatus,
} from '@/services/projects';
import { SettingsCard } from '@/components/settings/SettingsCard';

// Operator-facing card for the tracker provider abstraction migration
// (#194 phase #198). Surfaces "X projects on the legacy data model" and
// promotes the bulk migration from the CLI-only `migrate-tracker-fields`
// Lambda into the Admin UI. The Lambda stays deployed permanently for
// users who prefer the shell path; both routes share the same shared core
// so they cannot drift.
export function TrackerMigrationCard() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<TrackerMigrationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<TrackerMigrationResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await projectsService.getTrackerMigrationStatus();
      setStatus(next);
      setError(null);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : uiI18n.t('trackerMigrationCard.failedToLoadMigrationStatus'),
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const onMigrate = async () => {
    setRunning(true);
    setError(null);
    try {
      const result = await projectsService.runTrackerMigration();
      setLastRun(result);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('trackerMigrationCard.migrationFailed'));
    } finally {
      setRunning(false);
    }
  };

  const projectCandidates = status?.projects.candidates ?? 0;
  const sprintCandidates = status?.sprints.candidates ?? 0;
  const allMigrated = !loading && !error && projectCandidates === 0 && sprintCandidates === 0;

  // Nothing to do: collapse to a one-line note instead of a full card so the
  // Trackers tab stays clean for the common case.
  if (allMigrated) {
    return (
      <p className="text-xs text-muted-foreground flex items-center gap-1.5 px-1">
        <CheckCircle2 className="h-3.5 w-3.5 text-agent-success" />
        {lastRun
          ? uiI18n.t('trackerMigrationCard.completedMigration', {
              bindings: uiI18n.t('quantities.spaceBinding', { count: lastRun.projects.applied }),
              sprints: uiI18n.t('quantities.sprint', { count: lastRun.sprints.applied }),
            })
          : t('trackerMigrationCard.trackerDataMigrationAllSpacesAreOn')}
      </p>
    );
  }

  return (
    <SettingsCard
      icon={<Database />}
      title={t('trackerMigrationCard.trackerMigration')}
      description={
        <>
          {t('trackerMigrationCard.backfillsTheTrackerProviderAbstractionForSpaces')}{' '}
          <code className="rounded bg-muted px-1 text-[10px]">issue_integration_enabled</code>{' '}
          {t('trackerMigrationCard.shapeIdempotentOnlyConvertsWhatHasnT')}
        </>
      }
    >
      <div className="space-y-4">
        {loading ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-9 w-32" />
          </div>
        ) : status ? (
          <>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3.5 py-2.5">
              <p className="text-xs flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-400">
                <AlertCircle className="h-3.5 w-3.5" />
                {t('trackerMigrationCard.legacyTrackerDataDetected')}
              </p>
              <ul className="mt-1.5 text-xs text-muted-foreground space-y-0.5 list-disc list-inside">
                <li>
                  <span className="font-mono tabular-nums text-foreground">
                    {projectCandidates}
                  </span>{' '}
                  {uiI18n.t('quantities.spaceLabel', { count: projectCandidates })}{' '}
                  {t('trackerMigrationCard.onTheLegacyTrackerModel')}
                </li>
                <li>
                  <span className="font-mono tabular-nums text-foreground">{sprintCandidates}</span>{' '}
                  {uiI18n.t('quantities.sprintLabel', { count: sprintCandidates })}{' '}
                  {t('trackerMigrationCard.withUnBackfilledTrackerLinks')}
                </li>
              </ul>
            </div>
            <div className="flex items-center gap-3">
              <Button size="sm" onClick={onMigrate} disabled={running} className="gap-1.5">
                {running && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {running ? t('migrateTrackerCard.migrating') : t('trackerMigrationCard.migrateAll')}
              </Button>
              {lastRun && !running && (
                <span className="text-xs text-agent-success flex items-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {t('trackerMigrationCard.migrated')} {lastRun.projects.applied}{' '}
                  {uiI18n.t('quantities.spaceBindingLabel', { count: lastRun.projects.applied })},{' '}
                  {lastRun.sprints.applied}{' '}
                  {uiI18n.t('quantities.sprintLabel', { count: lastRun.sprints.applied })}
                </span>
              )}
            </div>
          </>
        ) : null}
        {error && (
          <p className="text-xs text-destructive flex items-center gap-1">
            <XCircle className="h-3.5 w-3.5 shrink-0" /> {error}
          </p>
        )}
      </div>
    </SettingsCard>
  );
}
