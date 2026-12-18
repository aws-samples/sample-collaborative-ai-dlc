import { useState, useEffect, useRef, useCallback } from 'react';
import { projectsService, type CreateProjectInput } from '../services/projects';
import { trackersService, type ExternalProject } from '../services/trackers';
import { getTrackerProvider } from '@/lib/trackerProviders';
import type { JiraProjectSelection } from './JiraProjectPickerDialog';
import {
  clearCreateSpaceDraft,
  saveCreateSpaceDraft,
  type CreateSpaceDraft,
} from './space/createSpaceDraft';
import { useGitProviderStatus } from '../hooks/useGitProviderStatus';
import { useSpaceIntegrations } from '../hooks/useSpaceIntegrations';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { PageHeader } from './ui/page-header';
import { StepProgress } from './ui/step-progress';
import {
  repoDisplayName,
  trackerIdForGitProvider,
  type GitProvider,
  type GitRepo,
} from '../services/gitProvider';
import {
  sourceControlService,
  defaultAuthTypeFor,
  type SourceControlAuthType,
} from '../services/sourceControl';

import { SpaceGitProviderStep, providerStepNavigation } from './space/SpaceGitProviderStep';
import { SpaceRepositoriesStep } from './space/SpaceRepositoriesStep';
import { SpaceTrackersStep } from './space/SpaceTrackersStep';
import { SpaceDetailsStep } from './space/SpaceDetailsStep';
import {
  SpaceWizardNavigation,
  repositoryStepNavigation,
  currentStepNavigation,
} from './space/SpaceWizardNavigation';

interface Props {
  onClose: () => void;
  onCreated: () => void;
  // Provider to preselect — used to restore the user's choice after an OAuth
  // round-trip (the redirect to the provider and back resets in-memory state).
  // Empty string (the default) leaves the provider UNSELECTED so opening the
  // wizard does not trigger a connection check / OAuth login until the user picks.
  initialProvider?: GitProvider | '';
  initialInstance?: string;
  resumeDraft?: CreateSpaceDraft | null;
  gitAuthorizationFailed?: boolean;
}

const STEP_LABELS = ['Git Provider', 'Git Repositories', 'Issue Trackers', 'Details'] as const;

// Short name for space naming: the last path segment for owner/repo ids, the
// repository name for a CodeCommit ARN (whose last ':' segment is the name).
const repoShortName = (id: string) => {
  const fullName = id.startsWith('azure-devops:') ? repoDisplayName('azure-devops', id) : id;
  return (
    (fullName.startsWith('arn:') ? fullName.split(':').pop() : fullName.split('/').pop()) || ''
  );
};

// Local form shape: gitProvider may be '' before the user selects one.
type ProjectForm = Omit<CreateProjectInput, 'gitProvider'> & {
  gitProvider: GitProvider | '';
};

export function CreateSpaceWizard({
  onClose,
  onCreated,
  initialProvider = '',
  initialInstance,
  resumeDraft,
  gitAuthorizationFailed = false,
}: Props) {
  const resumingGit = resumeDraft?.oauthTarget === 'git';
  const [requestedStep, setStep] = useState(
    resumingGit ? (gitAuthorizationFailed ? 1 : 2) : resumeDraft ? 3 : 1,
  );
  const [authorizationRequired, setAuthorizationRequired] = useState(
    resumingGit && gitAuthorizationFailed,
  );
  const provider = resumeDraft?.provider ?? initialProvider;
  const [instance, setInstance] = useState(
    provider === 'gitlab' || provider === 'github'
      ? (resumeDraft?.instance ?? initialInstance)
      : undefined,
  );
  const [selectedRepos, setSelectedRepos] = useState<string[]>(resumeDraft?.repos ?? []);
  const [boardsAvailability, setBoardsAvailability] = useState<{
    repos: string[];
    projectKeys: string[];
  } | null>(null);
  const [enableAzureBoards, setEnableAzureBoards] = useState(
    resumeDraft?.enableAzureBoards ?? false,
  );
  const [primaryRepo, setPrimaryRepo] = useState(resumeDraft?.primaryRepo ?? '');
  const [formData, setFormData] = useState<ProjectForm>({
    name: resumeDraft?.name ?? '',
    description: resumeDraft?.description,
    gitProvider: provider,
    gitRepo: resumeDraft?.primaryRepo ?? '',
    issueIntegrationEnabled: resumeDraft?.issueIntegrationEnabled ?? false,
  });
  // Personal OAuth is needed only for the OAuth-delegation path; the GitHub
  // App path discovers repositories with platform App credentials.
  const gitConnection = useGitProviderStatus(formData.gitProvider, instance);
  const [sourceControlAuthType, setSourceControlAuthType] = useState<SourceControlAuthType>(
    resumeDraft?.authType ?? defaultAuthTypeFor(provider),
  );
  const usesGitHubApp = sourceControlAuthType === 'github-app';
  // GitLab: the host's platform identity, if it has one, and whether the
  // member picked a way themselves (otherwise the deployment default applies).
  const gitlabPlatform =
    formData.gitProvider === 'gitlab' ? gitConnection.status?.platformIdentity : undefined;
  const gitlabPlatformConfigured = gitlabPlatform?.configured === true;
  const [authTypeChosen, setAuthTypeChosen] = useState(Boolean(resumeDraft));
  const integrations = useSpaceIntegrations();
  const { codecommitRegion, jiraConfigured } = integrations;
  const appConfigured = integrations.appConfiguredFor(instance);
  const integrationsReady = !integrations.loading && !integrations.failed;
  const providerAvailable = integrations.availableProviders.includes(
    formData.gitProvider as GitProvider,
  );
  const githubOAuthConfigured = integrations.oauthConfigured('github', instance);
  const publicGithubConfigured =
    integrations.oauthConfigured('github') || integrations.appConfigured === true;
  const publicGitlabConfigured = integrations.oauthConfigured('gitlab');
  const [delegationConfirmed, setDelegationConfirmed] = useState(
    !resumingGit && (resumeDraft?.delegationConfirmed ?? false),
  );
  const [jiraSelection, setJiraSelection] = useState<JiraProjectSelection>({
    project: resumingGit ? (resumeDraft?.jiraProject ?? null) : null,
    confirmed: resumingGit && !!resumeDraft?.jiraProject,
  });
  const [jiraEnabled, setJiraEnabled] = useState(
    !!resumeDraft && (!resumingGit || !!resumeDraft.jiraProject),
  );
  const jiraProject =
    jiraConfigured && jiraEnabled && jiraSelection.confirmed ? jiraSelection.project : null;
  const canProceedTrackers = !jiraConfigured || !jiraEnabled || jiraProject !== null;
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const needsBoardsAvailability =
    requestedStep >= 2 && formData.gitProvider === 'azure-devops' && selectedRepos.length > 0;

  useEffect(() => {
    if (!needsBoardsAvailability) return;
    const byProject = new Map(
      selectedRepos.map((repo) => [repo.slice(0, repo.lastIndexOf('/')).toLowerCase(), repo]),
    );
    let cancelled = false;
    Promise.allSettled(
      [...byProject.values()].map((repo) => trackersService.getAzureBoardsProjectForRepo(repo)),
    ).then((results) => {
      if (cancelled) return;
      const projectKeys = new Set(
        results.flatMap((result) =>
          result.status === 'fulfilled' && result.value.boards ? [result.value.boards.key] : [],
        ),
      );
      setBoardsAvailability({
        repos: selectedRepos,
        projectKeys: [...projectKeys],
      });
    });
    return () => {
      cancelled = true;
    };
  }, [needsBoardsAvailability, selectedRepos]);
  const boardsProjectKeys =
    formData.gitProvider === 'azure-devops' && boardsAvailability?.repos === selectedRepos
      ? boardsAvailability.projectKeys
      : [];
  const canEnableBoards = boardsProjectKeys.length > 0;
  const boardsLoading = needsBoardsAvailability && boardsAvailability?.repos !== selectedRepos;
  const hasTrackers =
    jiraConfigured ||
    formData.gitProvider === 'github' ||
    formData.gitProvider === 'gitlab' ||
    canEnableBoards;
  const stepIds = hasTrackers ? [1, 2, 3, 4] : [1, 2, 4];
  // Stored OAuth drafts identify their purpose, so removing an unavailable
  // tracker never turns the resumed tracker's step number into a different page.
  const step = requestedStep === 3 && !hasTrackers ? 4 : requestedStep;
  const stepIndex = stepIds.indexOf(step);
  const steps = stepIds.map((id) => STEP_LABELS[id - 1]);

  useEffect(() => {
    if (integrationsReady && formData.gitProvider && !providerAvailable) {
      setFormData((prev) => ({ ...prev, gitProvider: '', gitRepo: '' }));
      setSelectedRepos([]);
      setPrimaryRepo('');
      setDelegationConfirmed(false);
      setStep(1);
    }
  }, [integrationsReady, formData.gitProvider, providerAvailable]);

  // A deployment may configure only one of GitHub's two authentication options.
  useEffect(() => {
    if (!integrationsReady || formData.gitProvider !== 'github' || !providerAvailable) return;
    const next = appConfigured ? 'github-app' : 'github-oauth';
    if (
      (usesGitHubApp && !appConfigured && githubOAuthConfigured) ||
      (!usesGitHubApp && !githubOAuthConfigured && appConfigured)
    ) {
      setSourceControlAuthType(next);
      setSelectedRepos([]);
      setPrimaryRepo('');
      setDelegationConfirmed(false);
      setFormData((prev) => ({ ...prev, gitRepo: '' }));
    }
  }, [
    integrationsReady,
    formData.gitProvider,
    providerAvailable,
    appConfigured,
    usesGitHubApp,
    githubOAuthConfigured,
    instance,
  ]);

  // A GitLab host offers its platform identity only when one is configured,
  // and preselects the deployment's default until the member picks.
  useEffect(() => {
    if (formData.gitProvider !== 'gitlab' || gitConnection.loading || !gitConnection.status) return;
    let next: SourceControlAuthType = 'gitlab-oauth';
    if (gitlabPlatformConfigured) {
      next = authTypeChosen
        ? sourceControlAuthType
        : (gitlabPlatform?.defaultAuthType ?? 'gitlab-oauth');
    }
    if (next !== sourceControlAuthType) {
      setSourceControlAuthType(next);
      setDelegationConfirmed(false);
    }
  }, [
    formData.gitProvider,
    gitConnection.loading,
    gitConnection.status,
    gitlabPlatformConfigured,
    gitlabPlatform?.defaultAuthType,
    authTypeChosen,
    sourceControlAuthType,
  ]);

  const instanceHosts =
    formData.gitProvider === 'github' ? integrations.githubInstances : integrations.gitlabInstances;
  const publicInstanceConfigured =
    formData.gitProvider === 'github' ? publicGithubConfigured : publicGitlabConfigured;
  const defaultInstance = instanceHosts[0];
  const instanceAvailable = instance ? instanceHosts.includes(instance) : publicInstanceConfigured;
  useEffect(() => {
    if (
      integrationsReady &&
      (formData.gitProvider === 'gitlab' || formData.gitProvider === 'github') &&
      providerAvailable &&
      !instanceAvailable
    ) {
      setInstance(publicInstanceConfigured ? undefined : defaultInstance);
      setSelectedRepos([]);
      setPrimaryRepo('');
      setDelegationConfirmed(false);
      setFormData((prev) => ({ ...prev, gitRepo: '' }));
      setStep(1);
    }
  }, [
    integrationsReady,
    formData.gitProvider,
    providerAvailable,
    instanceAvailable,
    publicInstanceConfigured,
    defaultInstance,
  ]);

  const [workflowId, setWorkflowId] = useState(resumeDraft?.workflowId ?? '');
  const [environmentId, setEnvironmentId] = useState(resumeDraft?.environmentId ?? '');
  const close = () => {
    clearCreateSpaceDraft();
    onClose();
  };
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  const applyPrimaryRepo = (nextPrimary: string) => {
    const prevPrimaryName = repoShortName(primaryRepo);
    const nextPrimaryName = repoShortName(nextPrimary);
    setPrimaryRepo(nextPrimary);
    setFormData((prev) => ({
      ...prev,
      gitRepo: nextPrimary,
      name: prev.name === '' || prev.name === prevPrimaryName ? nextPrimaryName : prev.name,
    }));
  };

  const handleReposChange = (repos: GitRepo[]) => {
    const fullNames = repos.map((r) => r.fullName);
    setSelectedRepos(fullNames);
    setDelegationConfirmed(false);
    applyPrimaryRepo(
      fullNames.length === 0 ? '' : fullNames.includes(primaryRepo) ? primaryRepo : fullNames[0],
    );
  };

  const handleProviderChange = (provider: GitProvider) => {
    setAuthorizationRequired(false);
    setInstance(undefined);
    setFormData((prev) => ({ ...prev, gitProvider: provider, gitRepo: '' }));
    setSourceControlAuthType(defaultAuthTypeFor(provider));
    setAuthTypeChosen(false);
    setSelectedRepos([]);
    setPrimaryRepo('');
    setDelegationConfirmed(false);
  };

  // App vs OAuth discover different repo sets, so switching resets the picks.
  const handleAuthTypeChange = (authType: SourceControlAuthType) => {
    setAuthorizationRequired(false);
    setSourceControlAuthType(authType);
    setAuthTypeChosen(true);
    setDelegationConfirmed(false);
    setSelectedRepos([]);
    setPrimaryRepo('');
    setFormData((prev) => ({ ...prev, gitRepo: '' }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      step !== 4 ||
      submittingRef.current ||
      !formData.name.trim() ||
      !canProceedStep2 ||
      !canProceedTrackers ||
      !workflowId
    )
      return;
    if (selectedRepos.length > 0 && !selectedRepos.includes(primaryRepo)) {
      setError('Select exactly one primary repository.');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const gitProvider = formData.gitProvider;
      if (!gitProvider) {
        setError('Select a git provider.');
        setSubmitting(false);
        return;
      }
      if (!workflowId) {
        setError('Select a workflow for the space.');
        setSubmitting(false);
        return;
      }
      const repos = selectedRepos.map((url) => ({
        url,
        role: url === primaryRepo ? ('primary' as const) : ('secondary' as const),
      }));
      const input: CreateProjectInput = {
        ...formData,
        name: formData.name.trim(),
        ...(environmentId ? { environmentId } : {}),
        description: formData.description?.trim() || undefined,
        gitProvider,
        repos,
        kind: 'v2',
        workflowId,
        ...(gitProvider === 'azure-devops' && {
          issueIntegrationEnabled: false,
        }),
      };
      const project = await projectsService.create(input);
      // A failed bind leaves the project unbound rather than deleting it — the
      // launch guard blocks repository-backed starts until an owner rebinds in
      // project settings, which is also where an interrupted create lands.
      try {
        await sourceControlService.bind(project.id, {
          [gitProvider]: {
            authType: sourceControlAuthType,
            ...(sourceControlAuthType.endsWith('-oauth') ? { confirmDelegation: true } : {}),
          },
        });
      } catch (bindingError) {
        console.error('Source-control binding failed; project created unbound:', bindingError);
        onCreated();
        close();
        return;
      }
      // Source-control trackers use the space's newly delegated connection.
      const trackerProvider = trackerIdForGitProvider(gitProvider);
      if (enableAzureBoards && canEnableBoards) {
        const results = await Promise.allSettled(
          boardsProjectKeys.map((key) =>
            trackersService.addToProject(project.id, {
              provider: 'azure-boards',
              instance: 'public',
              externalProjectKey: key,
            }),
          ),
        );
        for (const result of results) {
          if (result.status === 'rejected')
            console.error('Failed to add Azure Boards tracker:', result.reason);
        }
      } else if (
        formData.issueIntegrationEnabled &&
        formData.gitRepo &&
        (trackerProvider === 'github-issues' || trackerProvider === 'gitlab-issues')
      ) {
        try {
          await trackersService.addToProject(project.id, {
            provider: trackerProvider,
            instance: instance ?? 'public',
            externalProjectKey: formData.gitRepo,
            displayName: formData.gitRepo,
          });
        } catch (err) {
          console.error(`Failed to add ${trackerProvider} tracker:`, err);
        }
      }
      if (jiraProject) {
        const jira = getTrackerProvider('jira-cloud');
        try {
          await trackersService.addToProject(project.id, {
            provider: jira.id,
            instance: jira.instance,
            externalProjectKey: jiraProject.key,
            displayName: jiraProject.name,
            confirmDelegation: true,
          });
        } catch {
          // The space already exists; send the owner to settings to retry
          // rather than leaving Create enabled and creating a duplicate.
          onCreated();
          clearCreateSpaceDraft();
          window.location.assign(`/space/${project.id}/settings?tab=trackers&addJiraProject=1`);
          return;
        }
      }
      onCreated();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create space');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const providerNavigation = providerStepNavigation(
    formData.gitProvider,
    usesGitHubApp,
    appConfigured,
    gitConnection,
    authorizationRequired,
  );
  const hasRepositories = selectedRepos.length > 0 && selectedRepos.includes(primaryRepo);
  const repositoryNavigation = repositoryStepNavigation({
    integrationsReady,
    providerAvailable:
      providerAvailable &&
      ((formData.gitProvider !== 'github' && formData.gitProvider !== 'gitlab') ||
        !!instanceAvailable),
    boardsLoading,
    authorizationRequired,
    hasRepositories,
    requiresDelegation: sourceControlAuthType.endsWith('-oauth'),
    delegationConfirmed,
  });
  const canProceedStep2 = repositoryNavigation.canProceed;
  const { canProceed, hint: nextHint } = currentStepNavigation({
    step,
    integrationsReady,
    providerAvailable,
    providerNavigation,
    repositoryNavigation,
    canProceedTrackers,
    jiraProjectSelected: jiraSelection.project !== null,
  });

  const saveAuthorizationDraft = useCallback(
    (oauthTarget: 'git' | 'jira', savedJiraProject?: ExternalProject) => {
      if (!formData.gitProvider) return;
      saveCreateSpaceDraft({
        oauthTarget,
        provider: formData.gitProvider,
        instance,
        repos: selectedRepos,
        primaryRepo,
        name: formData.name,
        description: formData.description ?? '',
        authType: sourceControlAuthType,
        delegationConfirmed: oauthTarget === 'git' ? false : delegationConfirmed,
        issueIntegrationEnabled: formData.issueIntegrationEnabled ?? false,
        enableAzureBoards,
        workflowId,
        environmentId,
        ...(savedJiraProject ? { jiraProject: savedJiraProject } : {}),
      });
      sessionStorage.setItem(
        'oauth_return_to',
        oauthTarget === 'git' ? '/spaces/new?resumeGit=1' : '/spaces/new?resumeJira=1',
      );
    },
    [
      formData,
      instance,
      selectedRepos,
      primaryRepo,
      sourceControlAuthType,
      delegationConfirmed,
      enableAzureBoards,
      workflowId,
      environmentId,
    ],
  );
  const authorizeJira = useCallback(
    async (signal: AbortSignal) => {
      const { url } = await trackersService.getAuthUrl(getTrackerProvider('jira-cloud').id);
      if (signal.aborted) return;
      saveAuthorizationDraft('jira');
      window.location.assign(url);
    },
    [saveAuthorizationDraft],
  );

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <PageHeader title="New space" />
      <div className="flex justify-center">
        <h2 ref={headingRef} tabIndex={-1} className="sr-only">
          Step {stepIndex + 1} of {steps.length}: {STEP_LABELS[step - 1]}
        </h2>
        <StepProgress
          step={stepIndex + 1}
          steps={steps}
          onStepClick={(index) => setStep(stepIds[index - 1])}
          disabled={submitting || !integrationsReady}
        />
      </div>
      {error && (
        <Alert tone="danger" live>
          {error}
        </Alert>
      )}

      {integrations.loading && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading integrations…
        </p>
      )}
      {integrations.failed && (
        <Alert
          tone="danger"
          action={
            <Button type="button" variant="outline" size="sm" onClick={integrations.refresh}>
              Retry
            </Button>
          }
        >
          Could not load integration configuration. Retry to see the available providers.
        </Alert>
      )}
      {integrationsReady && integrations.availableProviders.length === 0 && (
        <Alert tone="warning">
          No Git providers are configured. Ask a platform admin to configure one in Platform Admin ›
          Source Control.
        </Alert>
      )}
      {step === 1 && integrationsReady && (
        <SpaceGitProviderStep
          provider={formData.gitProvider}
          instance={instance}
          authType={sourceControlAuthType}
          appConfigured={appConfigured}
          gitlabPlatformConfigured={gitlabPlatformConfigured}
          availableProviders={integrations.availableProviders}
          gitlabInstances={integrations.gitlabInstances}
          githubInstances={integrations.githubInstances}
          publicGitlabConfigured={publicGitlabConfigured}
          githubOAuthConfigured={githubOAuthConfigured}
          publicGithubConfigured={publicGithubConfigured}
          connection={gitConnection}
          authorizationRequired={authorizationRequired}
          onProviderChange={handleProviderChange}
          onInstanceChange={(nextInstance) => {
            setInstance(nextInstance);
            setAuthorizationRequired(false);
            handleReposChange([]);
            setDelegationConfirmed(false);
          }}
          onAuthTypeChange={handleAuthTypeChange}
          beforeConnect={() => saveAuthorizationDraft('git', jiraProject ?? undefined)}
        />
      )}
      {step === 2 && integrationsReady && formData.gitProvider && (
        <SpaceRepositoriesStep
          provider={formData.gitProvider}
          instance={instance}
          repos={selectedRepos}
          primaryRepo={primaryRepo}
          authType={sourceControlAuthType}
          codecommitRegion={codecommitRegion}
          delegationConfirmed={delegationConfirmed}
          disabled={submitting}
          onReposChange={handleReposChange}
          onPrimaryRepoChange={applyPrimaryRepo}
          onDelegationChange={setDelegationConfirmed}
          onAuthorizationRequired={setAuthorizationRequired}
          onReviewConnection={() => setStep(1)}
        />
      )}
      {step === 3 && integrationsReady && (
        <SpaceTrackersStep
          provider={formData.gitProvider}
          hasRepositories={hasRepositories}
          repoCount={selectedRepos.length}
          canEnableBoards={canEnableBoards}
          jiraConfigured={jiraConfigured}
          enableAzureBoards={enableAzureBoards}
          issueIntegrationEnabled={formData.issueIntegrationEnabled ?? false}
          jiraEnabled={jiraEnabled}
          jiraSelection={jiraSelection}
          autoAuthorizeJira={!resumeDraft}
          disabled={submitting}
          onAzureBoardsChange={setEnableAzureBoards}
          onIssueIntegrationChange={(enabled) =>
            setFormData({ ...formData, issueIntegrationEnabled: enabled })
          }
          onJiraEnabledChange={(enabled) => {
            setJiraEnabled(enabled);
            if (!enabled) setJiraSelection({ project: null, confirmed: false });
          }}
          onJiraSelectionChange={setJiraSelection}
          onAuthorizeJira={authorizeJira}
        />
      )}
      {step === 4 && integrationsReady && (
        <SpaceDetailsStep
          name={formData.name}
          description={formData.description}
          workflowId={workflowId}
          environmentId={environmentId}
          disabled={submitting}
          onNameChange={(name) => setFormData({ ...formData, name })}
          onDescriptionChange={(description) => setFormData({ ...formData, description })}
          onWorkflowChange={setWorkflowId}
          onEnvironmentChange={setEnvironmentId}
          onSubmit={handleSubmit}
        />
      )}
      <SpaceWizardNavigation
        step={stepIndex + 1}
        stepCount={steps.length}
        submitting={submitting}
        canProceed={canProceed}
        canCreate={!!workflowId && !!formData.name.trim() && canProceedStep2 && canProceedTrackers}
        nextHint={nextHint}
        onCancel={close}
        onBack={() => setStep(stepIds[stepIndex - 1])}
        onNext={() => setStep(stepIds[stepIndex + 1])}
      />
    </div>
  );
}
