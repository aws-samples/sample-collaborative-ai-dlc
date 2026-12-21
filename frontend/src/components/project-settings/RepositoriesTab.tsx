import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
// Project Settings → Source Control tab: the repositories linked to this
// project (add / remove / set primary). Self-contained — owns the add dialog
// and the remove confirmation; the page provides the project and a reload.

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import { GitBranch, Loader2, Plus, Star, Trash2, XCircle } from 'lucide-react';
import { cn } from '@/lib/utils';
import { projectsService, type Project } from '@/services/projects';
import {
  gitInstanceForRepo,
  gitProviderTerminology,
  repoDisplayName,
  type GitProvider,
  type GitRepo,
} from '@/services/gitProvider';
import { GitRepoSelect } from '@/components/GitRepoSelect';
import { SettingsCard } from '@/components/settings/SettingsCard';
import { SourceControlBindingSection } from './SourceControlBindingSection';
import { repoListSource, type ProjectSourceControlStatus } from '@/services/sourceControl';

const REPO_ROLE_COLORS: Record<string, string> = {
  primary: 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300',
  secondary: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
  frontend: 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/40 dark:text-cyan-300',
  backend: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  api: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  infra: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
  shared: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300',
  docs: 'bg-gray-100 text-gray-600 dark:bg-gray-800/60 dark:text-gray-400',
  unknown: 'bg-gray-100 text-gray-500 dark:bg-gray-800/60 dark:text-gray-400',
};

interface Props {
  project: Project;
  canEdit: boolean;
  reload: () => Promise<void>;
}

export function RepositoriesTab({ project, canEdit, reload }: Props) {
  const { t } = useTranslation();
  const repos = project.repos ?? [];
  const provider = (project.gitProvider ?? 'github') as GitProvider;
  const providerLabel = gitProviderTerminology(provider).label;
  const [error, setError] = useState<string | null>(null);
  const [sourceControlStatus, setSourceControlStatus] = useState<ProjectSourceControlStatus | null>(
    null,
  );

  // Add dialog
  const [showAddRepo, setShowAddRepo] = useState(false);
  const [selectedNewRepos, setSelectedNewRepos] = useState<string[]>([]);
  const [addingRepo, setAddingRepo] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  // Row actions
  const [removingRepo, setRemovingRepo] = useState<string | null>(null);
  const [settingPrimary, setSettingPrimary] = useState<string | null>(null);
  const [confirmRemoveRepo, setConfirmRemoveRepo] = useState<string | null>(null);

  // CodeCommit lists through the generic provider path like every other
  // provider; only the GitHub App has its own installation-scoped list.
  const repoSource = repoListSource(
    sourceControlStatus,
    provider,
    gitInstanceForRepo(provider, project.gitRepo),
  );

  const handleAddRepos = async () => {
    if (selectedNewRepos.length === 0) return;
    setAddError(null);
    setAddingRepo(true);
    const results = await Promise.allSettled(
      selectedNewRepos.map((url) =>
        projectsService.addRepo(project.id, { url, provider: project.gitProvider }),
      ),
    );
    const succeeded = results.filter((r) => r.status === 'fulfilled').length;
    const failedRepos = results
      .map((r, i) => (r.status === 'rejected' ? selectedNewRepos[i] : null))
      .filter((n): n is string => n !== null);
    await reload();
    setAddingRepo(false);
    if (failedRepos.length === 0) {
      setSelectedNewRepos([]);
      setShowAddRepo(false);
    } else {
      // Keep the dialog open with only the failed repos still selected so the
      // user can retry or deselect them.
      setSelectedNewRepos(failedRepos);
      setAddError(
        succeeded > 0
          ? uiI18n.t('repositoriesTab.succeededAddedFailedToAddValue', {
              succeeded,
              value: failedRepos.join(', '),
            })
          : t('repositoriesTab.failedToAddValue', { value: failedRepos.join(', ') }),
      );
    }
  };

  const handleRemoveRepo = async (repoUrl: string) => {
    setConfirmRemoveRepo(null);
    setError(null);
    setRemovingRepo(repoUrl);
    try {
      await projectsService.removeRepo(project.id, repoUrl);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('repositoriesTab.failedToRemoveRepository'));
    } finally {
      setRemovingRepo(null);
    }
  };

  const handleSetPrimaryRepo = async (repoUrl: string) => {
    setError(null);
    setSettingPrimary(repoUrl);
    try {
      await projectsService.update(project.id, { gitRepo: repoUrl });
      await reload();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t('repositoriesTab.failedToSetPrimaryRepository'),
      );
    } finally {
      setSettingPrimary(null);
    }
  };

  return (
    <div className="space-y-6">
      <SourceControlBindingSection
        project={project}
        canEdit={canEdit}
        onStatusChange={setSourceControlStatus}
      />

      <SettingsCard
        icon={<GitBranch />}
        title={t('intentGitConfiguration.repositories')}
        badge={
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
            {repos.length} {t('repositoriesTab.linked')} {providerLabel}
          </span>
        }
        description={t('repositoriesTab.reposThisSpaceSAgentsCanWork')}
        headerAction={
          canEdit && (
            <Button size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setShowAddRepo(true)}>
              <Plus className="h-3.5 w-3.5" /> {t('jira.addAction')}
            </Button>
          )
        }
      >
        <div className="space-y-3">
          {error && (
            <p className="text-xs text-destructive flex items-center gap-1">
              <XCircle className="h-3.5 w-3.5 shrink-0" /> {error}
            </p>
          )}
          {repos.length === 0 ? (
            <div className="rounded-lg border border-dashed px-3.5 py-6 text-center text-xs text-muted-foreground">
              {t('repositoriesTab.noRepositoriesLinkedYetAgentsNeedAt')}
            </div>
          ) : (
            <div className="divide-y rounded-lg border">
              {repos.map((repo) => (
                <div key={repo.url} className="flex items-center gap-3 px-3.5 py-3">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border bg-muted/50">
                    <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                  </div>
                  <div className="min-w-0 flex-1 flex items-center gap-2">
                    <span className="truncate font-mono text-sm">
                      {repoDisplayName(repo.provider ?? provider, repo.url)}
                    </span>
                    <Badge
                      variant="outline"
                      className={cn(
                        'h-4 shrink-0 text-[10px]',
                        REPO_ROLE_COLORS[repo.role] || REPO_ROLE_COLORS.unknown,
                      )}
                    >
                      {uiI18n.resolvedLanguage === 'ja'
                        ? t(
                            (
                              {
                                primary: 'repositoriesTab.rolePrimary',
                                secondary: 'repositoriesTab.roleSecondary',
                                frontend: 'repositoriesTab.roleFrontend',
                                backend: 'repositoriesTab.roleBackend',
                                api: 'repositoriesTab.roleApi',
                                infra: 'repositoriesTab.roleInfra',
                                shared: 'repositoriesTab.roleShared',
                                docs: 'repositoriesTab.roleDocs',
                                unknown: 'common.unknownLower',
                              } as const
                            )[repo.role],
                          )
                        : repo.role}
                    </Badge>
                    {repo.detectedStack && (
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {repo.detectedStack}
                      </span>
                    )}
                  </div>
                  {canEdit && (
                    <div className="flex shrink-0 items-center gap-1">
                      {repo.role !== 'primary' && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 px-2 text-[11px]"
                          onClick={() => handleSetPrimaryRepo(repo.url)}
                          disabled={removingRepo === repo.url || settingPrimary !== null}
                        >
                          {settingPrimary === repo.url ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Star className="h-3 w-3" />
                          )}
                          {t('repositoriesTab.setPrimary')}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-destructive"
                        onClick={() => setConfirmRemoveRepo(repo.url)}
                        disabled={removingRepo === repo.url || settingPrimary !== null}
                        title={t('repositoriesTab.removeRepository')}
                      >
                        {removingRepo === repo.url ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </SettingsCard>

      {/* Add Repos Dialog */}
      <Dialog
        open={showAddRepo}
        onOpenChange={(open) => {
          if (!addingRepo) {
            setShowAddRepo(open);
            if (!open) {
              setSelectedNewRepos([]);
              setAddError(null);
            }
          }
        }}
      >
        <DialogContent className="sm:max-w-2xl">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAddRepos();
            }}
          >
            <DialogHeader>
              <DialogTitle>{t('repositoriesTab.addRepositories')}</DialogTitle>
              <DialogDescription>
                {t('repositoriesTab.selectRepositoriesToLinkToThisSpace')}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-4">
              <GitRepoSelect
                provider={project.gitProvider ?? 'github'}
                instance={gitInstanceForRepo(project.gitProvider ?? 'github', project.gitRepo)}
                multiple
                value={selectedNewRepos}
                onChange={(selected: GitRepo[]) => {
                  setSelectedNewRepos(selected.map((r) => r.fullName));
                }}
                exclude={repos.map((r) => r.url)}
                repoSource={repoSource}
                beforeConnect={() =>
                  sessionStorage.setItem(
                    'oauth_return_to',
                    `/space/${project.id}/settings?tab=source-control`,
                  )
                }
              />
              {addError && <p className="text-sm text-destructive">{addError}</p>}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setShowAddRepo(false);
                  setSelectedNewRepos([]);
                  setAddError(null);
                }}
                disabled={addingRepo}
              >
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={addingRepo || selectedNewRepos.length === 0}>
                {addingRepo
                  ? t('membersTab.adding')
                  : selectedNewRepos.length > 0
                    ? uiI18n.t('quantities.addRepos', { count: selectedNewRepos.length })
                    : t('repositoriesTab.addRepositories')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Confirm Remove Repo */}
      <AlertDialog open={!!confirmRemoveRepo} onOpenChange={() => setConfirmRemoveRepo(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('repositoriesTab.removeRepository2')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('account.remove')} <span className="font-mono">{confirmRemoveRepo}</span>{' '}
              {t('repositoriesTab.fromThisSpace')}
              {repos.find((r) => r.url === confirmRemoveRepo)?.role === 'primary' &&
                repos.length > 1 &&
                uiI18n.t('repositoriesTab.primaryRemoval')}
              {repos.length === 1 && uiI18n.t('repositoriesTab.lastRemoval')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => confirmRemoveRepo && handleRemoveRepo(confirmRemoveRepo)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t('account.remove')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
