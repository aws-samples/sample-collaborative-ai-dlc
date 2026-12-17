import { useEffect, useState } from 'react';
import type { Intent } from '@/services/intents';
import type { Project } from '@/services/projects';
import { ApiError } from '@/services/api';
import { Button } from '@/components/ui/button';

/**
 * The repositories of the space a draft intent works on. A draft without a
 * saved selection works on every repository of the space. The primary
 * repository is always included. Once the intent starts the list is read-only.
 */
export function IntentRepositorySelection({
  project,
  intent,
  disabled,
  onSave,
}: {
  project: Project;
  intent: Intent;
  /** True while a save is in flight or the viewer cannot edit. */
  disabled: boolean;
  onSave: (repositories: string[]) => Promise<void>;
}) {
  const spaceRepos = project.repos ?? [];
  const spaceUrls = spaceRepos.map((repo) => repo.url);
  const saved = intent.repos?.length
    ? spaceUrls.filter((url) => intent.repos?.includes(url))
    : spaceUrls;
  const savedKey = saved.join('\n');
  const [unselected, setUnselected] = useState<string[]>(() =>
    spaceUrls.filter((url) => !saved.includes(url)),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Follow the saved selection when the intent is reloaded.
  useEffect(() => {
    setUnselected(spaceUrls.filter((url) => !savedKey.split('\n').includes(url)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);
  if (spaceRepos.length < 2) return null;
  const started = intent.status !== 'DRAFT';
  const locked =
    intent.engine === 'native'
      ? (intent.primaryRepo ?? '')
      : (spaceRepos.find((repo) => repo.role === 'primary')?.url ?? '');
  const isSelected = (url: string) =>
    started ? saved.includes(url) : url === locked || !unselected.includes(url);
  const selected = spaceUrls.filter(isSelected);
  const changed = selected.join('\n') !== savedKey;
  const shown = started ? spaceRepos.filter((repo) => saved.includes(repo.url)) : spaceRepos;
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(selected);
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.body?.code === 'settings_locked'
          ? 'The repositories are fixed once the intent starts.'
          : cause instanceof Error
            ? cause.message
            : 'Could not save the repositories',
      );
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">Intent repositories</h2>
      <p className="text-xs text-muted-foreground">
        {started
          ? 'The repositories this intent works on. They are fixed once the intent starts.'
          : 'The intent works on the selected repositories only. The primary repository is always included.'}
      </p>
      <fieldset className="space-y-1" disabled={disabled || saving || started}>
        <legend className="sr-only">Intent repositories</legend>
        {shown.map((repo) => (
          <label key={repo.url} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={isSelected(repo.url)}
              disabled={repo.url === locked}
              onChange={(e) =>
                setUnselected((current) =>
                  e.target.checked
                    ? current.filter((url) => url !== repo.url)
                    : [...current, repo.url],
                )
              }
            />
            <span className="break-all font-mono text-xs">{repo.url}</span>
            {repo.url === locked && (
              <span className="text-xs text-muted-foreground">(primary)</span>
            )}
          </label>
        ))}
      </fieldset>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {!started && (
        <Button type="button" size="sm" disabled={disabled || saving || !changed} onClick={save}>
          Save repositories
        </Button>
      )}
    </section>
  );
}
