import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { CheckCircle2, Database } from 'lucide-react';
import { projectsService, type TrackerMigrationResult } from '@/services/projects';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { useSettingsQuery } from '@/components/settings/useSettingsQuery';
import { trackerMigrationQuery } from '@/lib/settingsQueries';

// Operator-facing card for the tracker provider abstraction migration
// (#194 phase #198). Surfaces "X projects on the legacy data model" and
// promotes the bulk migration from the CLI-only `migrate-tracker-fields`
// Lambda into the Admin UI. The Lambda stays deployed permanently for
// users who prefer the shell path; both routes share the same shared core
// so they cannot drift.
const MIGRATION_STATUS = trackerMigrationQuery();

export function TrackerMigrationCard() {
  const query = useSettingsQuery(MIGRATION_STATUS);
  const status = query.data ?? null;
  const loading = query.loading;
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<TrackerMigrationResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const loadError =
    status === null && query.error
      ? query.error instanceof Error
        ? query.error.message
        : 'Failed to load migration status'
      : null;
  const error = runError ?? loadError;

  const onMigrate = async () => {
    setRunning(true);
    setRunError(null);
    try {
      const result = await projectsService.runTrackerMigration();
      setLastRun(result);
      await query.reload();
    } catch (e) {
      setRunError(e instanceof Error ? e.message : 'Migration failed');
    } finally {
      setRunning(false);
    }
  };

  const projectCandidates = status?.projects.candidates ?? 0;
  const sprintCandidates = status?.sprints.candidates ?? 0;
  const allMigrated = !loading && !error && projectCandidates === 0 && sprintCandidates === 0;

  // Nothing to do: the card disappears. The one-line confirmation stays only
  // right after a migration ran in this session, so the admin sees its result.
  if (allMigrated) {
    if (!lastRun) return null;
    return (
      <p role="status" className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
        <CheckCircle2 className="h-3.5 w-3.5 text-agent-success-fg" />
        {`Migrated ${lastRun.projects.applied} space binding${
          lastRun.projects.applied === 1 ? '' : 's'
        } and ${lastRun.sprints.applied} sprint${
          lastRun.sprints.applied === 1 ? '' : 's'
        } — all spaces are now on the current tracker model.`}
      </p>
    );
  }

  return (
    <SettingsCard
      icon={<Database />}
      title="Tracker Migration"
      description={
        <>
          Backfills the tracker provider abstraction for spaces still on the legacy{' '}
          <code className="rounded bg-muted px-1 text-2xs">issue_integration_enabled</code> shape.
          Idempotent — only converts what hasn't been converted yet.
        </>
      }
    >
      <div className="space-y-4">
        {loading ? (
          <div className="space-y-2">
            <Skeleton label="Loading migration status" className="h-4 w-2/3" />
            <Skeleton className="h-9 w-32" />
          </div>
        ) : status ? (
          <>
            <Alert tone="warning" title="Legacy tracker data detected">
              <ul className="list-inside list-disc space-y-0.5 text-xs text-muted-foreground">
                <li>
                  <span className="tabular-nums text-foreground">{projectCandidates}</span> space
                  {projectCandidates === 1 ? '' : 's'} on the legacy tracker model
                </li>
                <li>
                  <span className="tabular-nums text-foreground">{sprintCandidates}</span> sprint
                  {sprintCandidates === 1 ? '' : 's'} with un-backfilled tracker links
                </li>
              </ul>
            </Alert>
            <div className="flex items-center gap-3">
              <Button size="sm" onClick={onMigrate} loading={running}>
                Migrate all
              </Button>
              {lastRun && !running && (
                <span className="text-xs text-agent-success-fg flex items-center gap-1">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Migrated {lastRun.projects.applied} space binding
                  {lastRun.projects.applied === 1 ? '' : 's'}, {lastRun.sprints.applied} sprint
                  {lastRun.sprints.applied === 1 ? '' : 's'}
                </span>
              )}
            </div>
          </>
        ) : null}
        {error && (
          <Alert tone="danger" live>
            {error}
          </Alert>
        )}
      </div>
    </SettingsCard>
  );
}
