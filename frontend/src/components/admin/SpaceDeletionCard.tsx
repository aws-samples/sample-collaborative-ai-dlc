import { useEffect, useState } from 'react';
import { Archive } from 'lucide-react';
import { agentsService } from '@/services/agents';
import { projectsService, type ArchivedSpace } from '@/services/projects';
import { invalidateProjects } from '@/hooks/useProjectsCache';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { Button } from '@/components/ui/button';
import { RelativeTime } from '@/components/ui/relative-time';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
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

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

function ArchiveSwitch() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    agentsService.getArchiveDeletedSpaces().then(
      (settings) => {
        if (active) setEnabled(settings.archiveDeletedSpaces);
      },
      () => {
        if (active) setError('Could not load the space deletion setting.');
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const save = async (checked: boolean) => {
    setSaving(true);
    setError('');
    try {
      await agentsService.updateSettings({ archiveDeletedSpaces: checked });
      setEnabled(checked);
    } catch {
      setError('Could not save the space deletion setting.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      {enabled === null ? (
        !error && <Skeleton className="h-6 w-full" />
      ) : (
        <div className="flex items-start justify-between gap-4">
          <div>
            <label htmlFor="archive-deleted-spaces" className="text-sm font-medium">
              Archive spaces instead of deleting them
            </label>
            <p
              id="archive-deleted-spaces-description"
              className="mt-1 text-xs text-muted-foreground"
            >
              When a Space Owner deletes a space, it is hidden from everyone and kept here until a
              platform admin restores it or deletes it permanently.
            </p>
          </div>
          <Switch
            id="archive-deleted-spaces"
            aria-describedby="archive-deleted-spaces-description"
            checked={enabled}
            disabled={saving}
            onCheckedChange={save}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function ArchivedSpaces() {
  const [spaces, setSpaces] = useState<ArchivedSpace[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ArchivedSpace | null>(null);
  const [deleteError, setDeleteError] = useState('');

  useEffect(() => {
    let active = true;
    projectsService.listArchived().then(
      (list) => {
        if (active) setSpaces(list);
      },
      () => {
        if (active) setError('Could not load archived spaces.');
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const remove = (id: string) =>
    setSpaces((previous) => previous?.filter((space) => space.id !== id) ?? null);

  const restore = async (space: ArchivedSpace) => {
    setBusy(space.id);
    setError('');
    try {
      await projectsService.restore(space.id);
      remove(space.id);
      invalidateProjects();
    } catch (err) {
      setError(messageOf(err, 'Could not restore the space.'));
    } finally {
      setBusy(null);
    }
  };

  const deletePermanently = async () => {
    if (!confirm) return;
    setBusy(confirm.id);
    setDeleteError('');
    try {
      await projectsService.deletePermanently(confirm.id);
      remove(confirm.id);
      setConfirm(null);
    } catch (err) {
      setDeleteError(messageOf(err, 'Could not delete the space.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">Archived spaces</h3>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {spaces === null ? (
        !error && <Skeleton className="h-12 w-full" />
      ) : spaces.length === 0 ? (
        <p className="text-xs text-muted-foreground">No archived spaces.</p>
      ) : (
        <ul aria-label="Archived spaces" className="divide-y rounded-lg border">
          {spaces.map((space) => (
            <li key={space.id} className="flex flex-wrap items-center gap-3 px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium">{space.name || space.id}</p>
                <p className="break-words text-xs text-muted-foreground">
                  <RelativeTime prefix="Archived" value={space.archivedAt} />
                  {space.archivedBy && ` by ${space.archivedBy}`}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                aria-label={`Restore ${space.name || space.id}`}
                disabled={busy !== null}
                onClick={() => void restore(space)}
              >
                Restore
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                aria-label={`Delete ${space.name || space.id} permanently`}
                disabled={busy !== null}
                onClick={() => {
                  setDeleteError('');
                  setConfirm(space);
                }}
              >
                Delete permanently
              </Button>
            </li>
          ))}
        </ul>
      )}
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirm(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {confirm?.name || confirm?.id} permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              Every intent in this space, with all of its artifacts, questions, discussions, run
              history and usage metrics, will be permanently removed. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <p role="alert" className="text-sm text-destructive">
              {deleteError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy !== null}
              onClick={(event) => {
                event.preventDefault();
                void deletePermanently();
              }}
            >
              {busy ? 'Deleting…' : 'Delete permanently'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export function SpaceDeletionCard() {
  return (
    <SettingsCard
      icon={<Archive />}
      title="Space deletion"
      description="What happens when a Space Owner deletes a space, and the spaces that can still be restored."
    >
      <div className="space-y-5">
        <ArchiveSwitch />
        <ArchivedSpaces />
      </div>
    </SettingsCard>
  );
}
