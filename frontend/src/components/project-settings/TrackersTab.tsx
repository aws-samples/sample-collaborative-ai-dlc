// Project Settings → Trackers tab: issue trackers wired to this project.
// Manages the git-issues tracker matching the project's git provider
// (github-issues / gitlab-issues), Jira Cloud connect + project binding, and
// the legacy-data migration banner.

import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { ClipboardList, Loader2, Plus, XCircle } from 'lucide-react';
import { projectsService, type Project, type TrackerBinding } from '@/services/projects';
import {
  trackersService,
  type AddTrackerInput,
  type ExternalProject,
  type TrackerConnection,
} from '@/services/trackers';
import {
  getGitProviderService,
  gitInstanceForRepo,
  trackerIdForGitProvider,
} from '@/services/gitProvider';
import { sourceControlService, type ProjectSourceControlStatus } from '@/services/sourceControl';
import { getTrackerProvider, TRACKER_PROVIDERS } from '@/lib/trackerProviders';
import { useTrackerProviders } from '@/hooks/useTrackerProviders';
import { MigrateTrackerCard } from '@/components/MigrateTrackerCard';
import { JiraConnectButton } from '@/components/JiraConnectButton';
import { JiraProjectPickerDialog } from '@/components/JiraProjectPickerDialog';
import { SettingsCard } from '@/components/settings/SettingsCard';

interface Props {
  project: Project;
  canEdit: boolean;
  reload: () => Promise<void>;
}

export function TrackersTab({ project, canEdit, reload }: Props) {
  const [searchParams, setSearchParams] = useSearchParams();
  const resumeJiraBinding = searchParams.get('reconnectJiraBinding');
  const resumeJiraPicker = searchParams.get('addJiraProject') === '1' || !!resumeJiraBinding;
  const [reconnectingBindingId, setReconnectingBindingId] = useState<string | null>(
    resumeJiraBinding,
  );
  const [error, setError] = useState<string | null>(null);
  const [togglingTracker, setTogglingTracker] = useState(false);

  // Cross-project tracker connections (Jira Cloud, GitHub, …). Drives the
  // "Connect Jira Cloud" CTA and downstream picker flows.
  const [trackerConnections, setTrackerConnections] = useState<TrackerConnection[]>([]);
  // Operator OAuth-app config — flips the Connect CTA to disabled with a
  // helper hint when the deployment hasn't populated the secret yet.
  const { providers: trackerProviders } = useTrackerProviders();
  const [connectingJira, setConnectingJira] = useState(false);
  const [showJiraProjectPicker, setShowJiraProjectPicker] = useState(canEdit && resumeJiraPicker);
  const [jiraAuthorizationAttempted, setJiraAuthorizationAttempted] = useState(resumeJiraPicker);
  const [sourceControl, setSourceControl] = useState<ProjectSourceControlStatus | null>(null);
  const [boardsProjects, setBoardsProjects] = useState<{
    spaceId: string;
    projects: ExternalProject[];
  } | null>(null);

  useEffect(() => {
    if (!resumeJiraPicker || !canEdit) return;
    setShowJiraProjectPicker(true);
    setJiraAuthorizationAttempted(true);
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete('addJiraProject');
        next.delete('reconnectJiraBinding');
        return next;
      },
      { replace: true },
    );
  }, [resumeJiraPicker, canEdit, setSearchParams]);

  // Tracker-abstraction migration (#194 Phase 1).
  const [migrating, setMigrating] = useState(false);
  const [migrationResult, setMigrationResult] = useState<{
    sprintsApplied: number;
    projectsApplied: number;
  } | null>(null);

  useEffect(() => {
    trackersService
      .listConnections()
      .then((conns) => setTrackerConnections(Array.isArray(conns) ? conns : []))
      .catch(() => setTrackerConnections([]));
  }, []);

  const bindings = project.trackers ?? [];
  const hasAzureRepos =
    project.repos?.some(({ provider }) => provider === 'azure-devops') ||
    (project.gitProvider === 'azure-devops' && Boolean(project.gitRepo));
  useEffect(() => {
    if (!canEdit || !hasAzureRepos) return;
    let cancelled = false;
    trackersService
      .listAvailableAzureBoardsProjects(project.id)
      .then((projects) => {
        if (!cancelled) setBoardsProjects({ spaceId: project.id, projects });
      })
      .catch((err) => {
        if (!cancelled)
          setError(err instanceof Error ? err.message : 'Failed to load Azure Boards projects');
      });
    return () => {
      cancelled = true;
    };
  }, [canEdit, hasAzureRepos, project.id, project.repos]);
  const availableBoardsProjects =
    canEdit && hasAzureRepos && boardsProjects?.spaceId === project.id
      ? boardsProjects.projects.filter(
          ({ key }) =>
            !bindings.some(
              (binding) =>
                binding.provider === 'azure-boards' && binding.externalProjectKey === key,
            ),
        )
      : [];
  const reconnectingBinding = bindings.find(
    (b) => b.id === reconnectingBindingId && b.provider === 'jira-cloud',
  );
  const hasJiraBinding = bindings.some((b) => b.provider === 'jira-cloud');
  const needsSourceControlStatus =
    canEdit &&
    bindings.some(
      (binding) =>
        (binding.provider === 'github-issues' || binding.provider === 'gitlab-issues') &&
        binding.id !== 'legacy-github',
    );

  useEffect(() => {
    if (!needsSourceControlStatus) return;

    sourceControlService
      .getStatus(project.id)
      .then(setSourceControl)
      .catch(() => setSourceControl(null));
  }, [needsSourceControlStatus, project.id]);

  // Issues on a repository bound through the GitHub App or the GitLab platform
  // identity are read and written as that identity: there is no OAuth
  // identity of the member's to reconnect.
  const canReconnect = (binding: TrackerBinding) => {
    if (binding.provider === 'azure-boards') return false;
    const sourceProvider =
      binding.provider === 'github-issues'
        ? 'github'
        : binding.provider === 'gitlab-issues'
          ? 'gitlab'
          : null;
    if (!sourceProvider) return true;
    const repository = sourceControl?.repositories.find(
      (repo) => repo.provider === sourceProvider && repo.repo === binding.externalProjectKey,
    );
    return repository?.authType !== 'github-app' && repository?.authType !== 'gitlab-platform';
  };

  const handleAddGitTracker = async (input: AddTrackerInput) => {
    setError(null);
    setTogglingTracker(true);
    try {
      await trackersService.addToProject(project.id, input);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to enable tracker');
    } finally {
      setTogglingTracker(false);
    }
  };

  const startJiraAuthorization = useCallback(
    async (signal?: AbortSignal) => {
      const { url } = await trackersService.getAuthUrl(TRACKER_PROVIDERS['jira-cloud'].id);
      if (signal?.aborted) return;
      sessionStorage.setItem(
        'oauth_return_to',
        `/space/${project.id}/settings?tab=trackers&${reconnectingBindingId ? `reconnectJiraBinding=${encodeURIComponent(reconnectingBindingId)}` : 'addJiraProject=1'}`,
      );
      window.location.href = url;
    },
    [project.id, reconnectingBindingId],
  );

  const handleConnectJira = async () => {
    setError(null);
    setConnectingJira(true);
    try {
      await startJiraAuthorization();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start Jira Cloud OAuth');
      setConnectingJira(false);
    }
  };

  // Triggered by the picker dialog once the user confirms a Jira project.
  const handleAddJiraBinding = async (chosen: { key: string; name: string }) => {
    setError(null);
    const jira = TRACKER_PROVIDERS['jira-cloud'];
    await trackersService.addToProject(project.id, {
      bindingId: reconnectingBinding?.id,
      confirmDelegation: true,
      provider: jira.id,
      instance: jira.instance,
      externalProjectKey: chosen.key,
      displayName: chosen.name || chosen.key,
    });
    await reload();
  };

  const handleRemoveTracker = async (binding: TrackerBinding) => {
    setError(null);
    setTogglingTracker(true);
    try {
      await trackersService.removeFromProject(project.id, binding.id);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove tracker');
    } finally {
      setTogglingTracker(false);
    }
  };

  const handleReconnectTracker = async (binding: TrackerBinding) => {
    setError(null);
    if (binding.provider === 'jira-cloud') {
      setReconnectingBindingId(binding.id);
      setJiraAuthorizationAttempted(false);
      setShowJiraProjectPicker(true);
      return;
    }
    try {
      // Store the return path so the OAuth callback redirects back here instead
      // of the create-project flow.
      sessionStorage.setItem('oauth_return_to', `/space/${project.id}/settings?tab=trackers`);
      // Git-based trackers (github-issues / gitlab-issues) share the git
      // provider's OAuth connection — reconnect via the git auth flow.
      if (binding.provider === 'github-issues' || binding.provider === 'gitlab-issues') {
        const gitProvider = binding.provider === 'gitlab-issues' ? 'gitlab' : 'github';
        const { url } = await getGitProviderService(
          gitProvider,
          gitInstanceForRepo(gitProvider, binding.externalProjectKey),
        ).getAuthUrl();
        window.location.href = url;
        return;
      }
      // Standalone tracker providers (Jira) use the trackers auth endpoint.
      const { url } = await trackersService.getAuthUrl(binding.provider);
      window.location.href = url;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start reconnection');
    }
  };

  const handleMigrateTracker = async () => {
    setError(null);
    setMigrating(true);
    try {
      const result = await projectsService.migrateTracker(project.id);
      setMigrationResult({
        sprintsApplied: result.sprints.applied,
        projectsApplied: result.projects.applied,
      });
      // Reload so the project's `trackers` array reflects the new binding,
      // which dismisses the card on next render.
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to migrate');
    } finally {
      setMigrating(false);
    }
  };

  const azureBoards = TRACKER_PROVIDERS['azure-boards'];
  const gitTrackerOptions = availableBoardsProjects.map<{ name: string; input: AddTrackerInput }>(
    ({ key, name }) => ({
      name,
      input: { provider: azureBoards.id, instance: azureBoards.instance, externalProjectKey: key },
    }),
  );

  // GitHub and GitLab issues are scoped to the primary repository.
  const { gitProvider, gitRepo } = project;
  if (canEdit && gitRepo && (gitProvider === 'github' || gitProvider === 'gitlab')) {
    const trackerId = trackerIdForGitProvider(gitProvider);
    if (
      trackerId &&
      !bindings.some((b) => b.provider === trackerId && b.externalProjectKey === gitRepo)
    ) {
      const { id, instance } = TRACKER_PROVIDERS[trackerId];
      gitTrackerOptions.unshift({
        name: gitRepo,
        input: {
          provider: id,
          instance: gitInstanceForRepo(gitProvider, gitRepo) ?? instance,
          externalProjectKey: gitRepo,
          displayName: gitRepo,
        },
      });
    }
  }

  return (
    <div className="space-y-6">
      <MigrateTrackerCard
        project={project}
        canEditProject={canEdit}
        migrating={migrating}
        migrationResult={migrationResult}
        onMigrate={handleMigrateTracker}
      />

      <SettingsCard
        icon={<ClipboardList />}
        title="Trackers"
        badge={
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
            {bindings.length} configured
          </span>
        }
        description="Issue trackers wired to this space — sprints can start straight from their issues."
      >
        <div className="space-y-4">
          {error && (
            <p className="text-xs text-destructive flex items-center gap-1">
              <XCircle className="h-3.5 w-3.5 shrink-0" /> {error}
            </p>
          )}

          {bindings.length === 0 ? (
            <div className="rounded-lg border border-dashed px-3.5 py-6 text-center text-xs text-muted-foreground">
              No trackers connected to this space yet.
            </div>
          ) : (
            <div className="divide-y rounded-lg border">
              {bindings.map((b) => {
                const isLegacy = b.id === 'legacy-github';
                const meta = getTrackerProvider(b.provider);
                const Icon = meta.icon;
                return (
                  <div key={b.id} className="flex items-center gap-3 px-3.5 py-3">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border bg-muted/50">
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">
                        {meta.displayName}
                        {isLegacy && (
                          <span className="ml-2 rounded-full bg-agent-warning/15 px-2 py-0.5 text-[10px] font-normal text-amber-600 dark:text-amber-400">
                            legacy — migrate to manage
                          </span>
                        )}
                      </p>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {b.displayName || b.externalProjectKey}
                      </p>
                      {b.provider === 'jira-cloud' && (
                        <p className="text-xs text-muted-foreground">
                          {b.status === 'active'
                            ? 'Shared with all space members'
                            : 'Needs reconnection by a Space Owner'}
                        </p>
                      )}
                    </div>
                    {canEdit && !isLegacy && (
                      <div className="flex shrink-0 items-center gap-1">
                        {canReconnect(b) && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-[11px]"
                            onClick={() => handleReconnectTracker(b)}
                            disabled={togglingTracker}
                          >
                            Reconnect
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2.5 text-[11px] text-muted-foreground hover:text-destructive"
                          onClick={() => handleRemoveTracker(b)}
                          disabled={togglingTracker}
                        >
                          Remove
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {gitTrackerOptions.map(({ name, input }) => {
            const { displayName } = getTrackerProvider(input.provider);
            return (
              <div
                key={`${input.provider}:${input.externalProjectKey}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-3.5 py-2.5"
              >
                <p className="text-xs text-muted-foreground">
                  Start sprints from {displayName} on{' '}
                  <span className="font-mono break-all">{name}</span>
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto h-7 max-w-full shrink-0 gap-1.5 px-2.5 text-xs"
                  onClick={() => handleAddGitTracker(input)}
                  disabled={togglingTracker}
                >
                  {togglingTracker ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  <span className="truncate">Add {displayName}</span>
                </Button>
              </div>
            );
          })}

          {canEdit &&
            hasAzureRepos &&
            boardsProjects?.spaceId === project.id &&
            boardsProjects.projects.length === 0 &&
            !bindings.some((binding) => binding.provider === 'azure-boards') && (
              <p className="text-xs text-muted-foreground">
                No Azure Boards projects are available. Check the Azure Repos connection in{' '}
                <Link to="?tab=source-control" className="underline">
                  Source Control
                </Link>{' '}
                and confirm that the connected account can read work items in Azure Boards.
              </p>
            )}

          {canEdit && (
            <JiraConnectButton
              jiraConnected={
                hasJiraBinding ||
                trackerConnections.some((c) => c.provider === TRACKER_PROVIDERS['jira-cloud'].id)
              }
              jiraConfigured={
                trackerProviders.find((p) => p.id === TRACKER_PROVIDERS['jira-cloud'].id)
                  ?.configured ?? false
              }
              togglingTracker={togglingTracker}
              connectingJira={connectingJira}
              onConnect={handleConnectJira}
              onPickProject={() => {
                setError(null);
                setReconnectingBindingId(null);
                setJiraAuthorizationAttempted(false);
                setShowJiraProjectPicker(true);
              }}
            />
          )}
        </div>
      </SettingsCard>

      <JiraProjectPickerDialog
        projectKey={reconnectingBinding?.externalProjectKey ?? undefined}
        projectId={reconnectingBinding?.externalProjectId ?? undefined}
        open={showJiraProjectPicker}
        onOpenChange={setShowJiraProjectPicker}
        onConfirm={handleAddJiraBinding}
        onAuthorize={jiraAuthorizationAttempted ? undefined : startJiraAuthorization}
      />
    </div>
  );
}
