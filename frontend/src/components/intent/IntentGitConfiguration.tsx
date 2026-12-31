import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Pencil, Save } from 'lucide-react';
import type { Intent } from '@/services/intents';
import type { Project } from '@/services/projects';
import { sourceControlService } from '@/services/sourceControl';
import { gitProviderForRepo, isGitProvider } from '@/services/gitProvider';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

export interface IntentGitSelection {
  baseBranches: Record<string, string>;
  sparseCheckout: Record<string, string[]>;
}
export function normalizedGitSelection(value: IntentGitSelection): IntentGitSelection {
  return {
    baseBranches: Object.fromEntries(
      Object.entries(value.baseBranches)
        .filter(([, branch]) => branch)
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ),
    sparseCheckout: Object.fromEntries(
      Object.entries(value.sparseCheckout)
        .map(
          ([url, directories]) =>
            [url, directories.map((directory) => directory.trim()).filter(Boolean)] as const,
        )
        .filter(([, directories]) => directories.length)
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

export function IntentGitConfiguration({
  project,
  intent,
  value,
  onChange,
  onSave,
  disabled,
}: {
  project: Project;
  intent: Intent;
  value: IntentGitSelection;
  onChange: (value: IntentGitSelection) => void;
  onSave: () => Promise<boolean>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<
    Record<string, { branches: string[]; defaultBranch?: string }>
  >({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [editingRepo, setEditingRepo] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    for (const url of intent.repos ?? []) {
      const provider = gitProviderForRepo(
        url,
        intent.gitProvider ?? project.gitProvider,
        intent.repoProviders,
      );
      if (!isGitProvider(provider)) {
        setErrors((previous) => ({
          ...previous,
          [url]: uiI18n.t('intentGitConfiguration.theRepositoryProviderIsUnavailable'),
        }));
        continue;
      }
      sourceControlService
        .listBranches(project.id, provider, url)
        .then((result) => {
          if (!cancelled) setOptions((previous) => ({ ...previous, [url]: result }));
        })
        .catch((cause) => {
          if (!cancelled)
            setErrors((previous) => ({
              ...previous,
              [url]:
                cause instanceof Error
                  ? cause.message
                  : uiI18n.t('intentGitConfiguration.couldNotLoadBranches'),
            }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [project.id, project.gitProvider, intent.gitProvider, intent.repos, intent.repoProviders]);
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">{t('intentGitConfiguration.repositories')}</h2>
      <ul
        aria-label={t('intentGitConfiguration.repositories')}
        className="divide-y rounded-md border text-xs"
      >
        {(intent.repos ?? []).map((url) => {
          const editing = editingRepo === url;
          const defaultBranch = intent.baseBranch || options[url]?.defaultBranch;
          const defaultLabel = t('intentGitConfiguration.defaultValue', {
            value: defaultBranch ? ` (${defaultBranch})` : '',
          });
          const directories = (value.sparseCheckout[url] ?? [])
            .map((directory) => directory.trim())
            .filter(Boolean);
          const directoriesLabel =
            directories.length === 0
              ? t('intentGitConfiguration.wholeRepository')
              : directories.length <= 2
                ? directories.join(', ')
                : uiI18n.t('intentGitConfiguration.lengthDirectories', {
                    length: directories.length,
                  });
          return (
            <li key={url} className={`px-3 py-2 ${editing ? 'bg-accent/40' : ''}`}>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <span className="break-all font-mono">{url}</span>
                  <span className="mt-0.5 block text-muted-foreground">
                    {value.baseBranches[url] || defaultLabel}
                    {intent.engine !== 'native' && <> · {directoriesLabel}</>}
                  </span>
                </div>
                <Button
                  type="button"
                  variant={editing ? 'secondary' : 'ghost'}
                  size="xs"
                  disabled={disabled}
                  aria-label={`${editing ? t('artifactCard.save') : t('codeCommitSourceControlCard.change')} ${url}`}
                  aria-expanded={editing}
                  aria-controls={`repo-fields-${url}`}
                  onClick={async () => {
                    if (!editing) setEditingRepo(url);
                    else if (await onSave()) setEditingRepo(null);
                  }}
                >
                  {editing ? <Save aria-hidden="true" /> : <Pencil aria-hidden="true" />}
                  {editing ? t('artifactCard.save') : t('codeCommitSourceControlCard.change')}
                </Button>
              </div>
              {errors[url] && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {errors[url]}
                </p>
              )}
              {editing && (
                <div id={`repo-fields-${url}`} className="mt-2 grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`branch-${url}`} className="text-xs">
                      {t('intentGitConfiguration.baseBranch')}
                    </Label>
                    <Select
                      value={value.baseBranches[url] || '__default__'}
                      disabled={disabled}
                      onValueChange={(branch) =>
                        onChange({
                          ...value,
                          baseBranches: {
                            ...value.baseBranches,
                            [url]: branch === '__default__' ? '' : branch,
                          },
                        })
                      }
                    >
                      <SelectTrigger
                        id={`branch-${url}`}
                        aria-label={t('intentGitConfiguration.baseBranchForUrl', { url })}
                        className="bg-card"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__default__">{defaultLabel}</SelectItem>
                        {[
                          ...new Set([
                            ...(options[url]?.branches ?? []),
                            ...(value.baseBranches[url] ? [value.baseBranches[url]] : []),
                          ]),
                        ].map((branch) => (
                          <SelectItem key={branch} value={branch}>
                            {branch}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {intent.engine !== 'native' && (
                    <div className="space-y-1.5">
                      <Label htmlFor={`directories-${url}`} className="text-xs">
                        {t('intentGitConfiguration.directories')}
                      </Label>
                      <Textarea
                        id={`directories-${url}`}
                        aria-label={t('intentGitConfiguration.directoriesForUrl', { url })}
                        rows={2}
                        className="min-h-9 bg-card text-xs"
                        disabled={disabled}
                        placeholder={t('intentGitConfiguration.wholeRepository')}
                        value={(value.sparseCheckout[url] ?? []).join('\n')}
                        onChange={(e) =>
                          onChange({
                            ...value,
                            sparseCheckout: {
                              ...value.sparseCheckout,
                              [url]: e.target.value.split('\n'),
                            },
                          })
                        }
                      />
                      <p className="text-xs text-muted-foreground">
                        {t('intentGitConfiguration.onePerLineForExample')} <code>services/api</code>
                        {uiI18n.t('intentGitConfiguration.rootFilesAndTheParentsOfA')}
                      </p>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
