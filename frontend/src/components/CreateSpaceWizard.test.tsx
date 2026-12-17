import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render as renderWithQuery, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from './ui/tooltip';
import { MemoryRouter } from 'react-router';
import NewSpacePage from '@/pages/NewSpacePage';

const render = (ui: React.ReactElement) =>
  renderWithQuery(<TooltipProvider delayDuration={0}>{ui}</TooltipProvider>);

// Stub the git-provider status hook + heavy child widgets so the wizard renders
// in jsdom without network or Radix portal complexity. The GitRepoSelect stub
// exposes a button that selects one repo, standing in for the provider-backed
// picker.
// Per-test switch: the "App path without OAuth" test flips this to false.
let oauthConnected = true;
let useRealRepoPicker = false;
let oauthConfigured = true;
let legacyOAuthStatus = false;
// CodeCommit's "connection" is the one platform role an admin configures; the
// wizard reads it through the same status hook. Its own switch so a test can be
// "not configured" without touching the OAuth providers.
let codecommitConfigured = true;
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectsCache: () => ({ refresh: vi.fn() }),
}));
vi.mock('../hooks/useGitProviderStatus', () => ({
  useGitProviderStatus: vi.fn((provider: string) => ({
    instances: provider === 'gitlab' ? ['git.example.org'] : [],
    status: {
      connected: provider === 'codecommit' ? codecommitConfigured : oauthConnected,
      configured:
        provider === 'codecommit'
          ? codecommitConfigured
          : legacyOAuthStatus
            ? undefined
            : oauthConfigured,
    },
    loading: false,
    error: null,
    refresh: () => {},
  })),
}));
// Keep authorization local while exercising the wizard's save/restore callback.
vi.mock('./GitConnectButton', () => ({
  GitConnectButton: ({
    provider,
    connected,
    reauthorizationRequired,
    beforeConnect,
  }: {
    provider: GitProvider;
    connected: boolean;
    reauthorizationRequired?: boolean;
    beforeConnect?: () => void;
  }) => (
    <div>
      {connected && <span>{gitProviderTerminology(provider).label} connected</span>}
      <button type="button" onClick={beforeConnect}>
        {reauthorizationRequired ? 'reauthorize' : connected ? 'reconnect' : 'connect'}-{provider}
      </button>
    </div>
  ),
}));
const CODECOMMIT_ARN = 'arn:aws:codecommit:eu-west-1:123456789012:widgets';
const AZURE_REPO = 'azure-devops:acme/Example/widgets';
// The repo picker is stubbed to a single "select" button. CodeCommit now lists
// through the generic provider path (no pre-fetched list prop), so the stub
// returns an ARN id for codecommit and an owner/repo id otherwise.
vi.mock('./GitRepoSelect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./GitRepoSelect')>();
  return {
    GitRepoSelect: ({
      provider,
      instance,
      repoSource,
      value,
      onChange,
      onAuthorizationRequired,
      onReviewConnection,
    }: {
      provider: string;
      instance?: string;
      repoSource?: 'github-app' | 'oauth';
      value: string[];
      onChange: (repos: { fullName: string }[]) => void;
      onAuthorizationRequired?: (required: boolean) => void;
      onReviewConnection?: () => void;
    }) =>
      useRealRepoPicker ? (
        <actual.GitRepoSelect
          provider={provider as GitProvider}
          instance={instance}
          repoSource={repoSource}
          value={value}
          multiple
          onChange={onChange}
          onAuthorizationRequired={onAuthorizationRequired}
          onReviewConnection={onReviewConnection}
        />
      ) : (
        <div>
          <output aria-label="Selected repositories">{value.join(', ')}</output>
          <button type="button" onClick={() => onAuthorizationRequired?.(true)}>
            simulate-expired-connection
          </button>
          <button type="button" onClick={onReviewConnection}>
            Review connection
          </button>
          <button
            type="button"
            onClick={() =>
              onChange(
                provider === 'codecommit'
                  ? [{ fullName: CODECOMMIT_ARN }]
                  : [
                      {
                        fullName:
                          provider === 'azure-devops'
                            ? AZURE_REPO
                            : instance
                              ? `${provider}:${instance}/acme/widgets`
                              : 'acme/widgets',
                      },
                    ],
              )
            }
          >
            select-repo
          </button>
          <button
            type="button"
            onClick={() =>
              onChange([...value.map((fullName) => ({ fullName })), { fullName: 'acme/docs' }])
            }
          >
            add-repo
          </button>
        </div>
      ),
  };
});
vi.mock('../services/projects', () => ({
  projectsService: {
    create: vi.fn().mockResolvedValue({ id: 'p1' }),
    delete: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('../services/workflows', () => ({
  workflowsService: {
    list: vi.fn().mockResolvedValue({
      workflows: [
        { workflowId: 'aidlc-v2', name: 'AI-DLC v2' },
        { workflowId: 'custom-flow', name: 'Custom Flow' },
      ],
    }),
  },
}));
vi.mock('../services/environments', () => ({
  environmentsService: {
    list: vi.fn().mockResolvedValue([
      { environmentId: 'standard', name: 'Standard' },
      { environmentId: 'java', name: 'Java', description: 'Java toolchain' },
    ]),
    getDefault: vi.fn().mockResolvedValue({ environmentId: 'java' }),
  },
}));
vi.mock('../services/trackers', () => ({
  trackersService: {
    addToProject: vi.fn(),
    getAzureBoardsProjectForRepo: vi.fn(),
    listExternalProjects: vi.fn(),
    getAuthUrl: vi.fn(),
    listProviders: vi.fn(),
  },
}));
vi.mock('../services/gitProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/gitProvider')>();
  return {
    ...actual,
    githubAppService: {
      getStatus: vi.fn().mockResolvedValue({ configured: true }),
      listRepos: vi.fn().mockResolvedValue([]),
      discoverRepos: (...args: unknown[]) => githubAppService.listRepos(...(args as [])),
    },
    codecommitStatus: vi.fn().mockImplementation(async () => ({
      configured: codecommitConfigured,
      region: 'eu-west-1',
    })),
  };
});
vi.mock('../services/sourceControl', async (importOriginal) => {
  // Keep the real auth-option metadata (SOURCE_CONTROL_AUTH_OPTIONS +
  // defaultAuthTypeFor — pure data, no side effects) that CreateSpaceWizard
  // reads on mount; mock only the network service.
  const actual = await importOriginal<typeof import('../services/sourceControl')>();
  return {
    ...actual,
    sourceControlService: {
      bind: vi.fn().mockResolvedValue({ ready: true, repositories: [] }),
    },
  };
});

import { CreateSpaceWizard } from './CreateSpaceWizard';
import { trackersService } from '../services/trackers';
import { projectsService } from '../services/projects';
import { sourceControlService } from '../services/sourceControl';
import { workflowsService } from '../services/workflows';
import { environmentsService } from '../services/environments';
import {
  codecommitStatus,
  githubAppService,
  gitProviderTerminology,
} from '../services/gitProvider';
import { api, ApiError } from '../services/api';
import { useGitProviderStatus } from '../hooks/useGitProviderStatus';
import type { GitProvider } from '../services/gitProvider';
import type { CreateSpaceDraft } from './space/createSpaceDraft';

describe('CreateSpaceWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    oauthConnected = true;
    useRealRepoPicker = false;
    oauthConfigured = true;
    legacyOAuthStatus = false;
    codecommitConfigured = true;
    vi.mocked(projectsService.create).mockResolvedValue({ id: 'p1' } as never);
    vi.mocked(projectsService.delete).mockResolvedValue(undefined as never);
    vi.mocked(sourceControlService.bind).mockResolvedValue({
      ready: true,
      repositories: [],
    });
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: true,
    });
    vi.mocked(codecommitStatus).mockImplementation(async () => ({
      configured: codecommitConfigured,
      region: 'eu-west-1',
    }));
    vi.mocked(trackersService.listProviders).mockImplementation(async () =>
      [
        'github-issues',
        'gitlab-issues',
        'bitbucket-issues',
        'azure-devops',
        'azure-boards',
        'jira-cloud',
      ].map((id) => ({
        id,
        label: id,
        configured: id === 'jira-cloud' || oauthConfigured,
        instances: id === 'gitlab-issues' ? ['public', 'git.example.org'] : ['public'],
      })),
    );
    vi.mocked(trackersService.listExternalProjects).mockResolvedValue([
      { key: 'ROAD', name: 'Roadmap', id: '10001' },
    ]);
    vi.mocked(trackersService.getAzureBoardsProjectForRepo).mockResolvedValue({
      boards: null,
    });
  });

  // The workflow catalog loads on mount; flush that promise inside act so the
  // resulting state updates don't warn after each test's assertions.
  const renderWizard = async (ui: React.ReactElement) => {
    render(ui);
    await act(async () => {});
  };

  const reachDetails = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(screen.getByLabelText('Selected repositories')).toHaveTextContent('acme/widgets');
    expect(screen.getByRole('region', { name: 'Access' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Connect to Jira project (optional)' })).toBeNull();
    expect(screen.queryByLabelText('Space name')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    expect(projectsService.create).not.toHaveBeenCalled();
  };

  const configureProviders = (...ids: string[]) => {
    vi.mocked(trackersService.listProviders).mockResolvedValue(
      ids.map((id) => ({ id, label: id, configured: true, instances: ['public'] })),
    );
  };

  it('only lists configured Git providers and clears an unavailable restored selection', async () => {
    configureProviders('bitbucket-issues');
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: false });
    codecommitConfigured = false;
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="azure-devops" />,
    );
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'Git provider' }));
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: /Bitbucket/ })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: /Bitbucket/ }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('keeps GitHub Enterprise Server available without offering an unconfigured github.com host', async () => {
    legacyOAuthStatus = true;
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: false });
    vi.mocked(trackersService.listProviders).mockResolvedValue([
      {
        id: 'github-issues',
        label: 'GitHub',
        configured: false,
        instances: ['public', 'git.example.org'],
      },
    ]);
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    const select = screen.getByRole('combobox', { name: 'GitHub instance' });
    expect(select).toHaveTextContent('git.example.org');
    await user.click(select);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.queryByRole('option', { name: 'github.com' })).toBeNull();
    await user.click(screen.getByRole('option', { name: 'git.example.org' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(screen.getByLabelText('Selected repositories')).toHaveTextContent(
      'github:git.example.org/acme/widgets',
    );
  });

  it('binds the repository and its issue tracker to the selected GitHub instance', async () => {
    vi.mocked(trackersService.listProviders).mockResolvedValue([
      {
        id: 'github-issues',
        label: 'GitHub',
        configured: true,
        instances: ['public', 'git.example.org'],
      },
    ]);
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    // jsdom lacks the browser APIs used when opening a Radix Select.
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'GitHub instance' }));
    await user.click(screen.getByRole('option', { name: 'git.example.org' }));
    expect(screen.queryByRole('radio', { name: /^GitHub App/ })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^My GitHub OAuth identity/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('checkbox', { name: /Enable GitHub issue integration/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    const repo = 'github:git.example.org/acme/widgets';
    await waitFor(() =>
      expect(projectsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ gitProvider: 'github', gitRepo: repo }),
      ),
    );
    expect(trackersService.addToProject).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        provider: 'github-issues',
        instance: 'git.example.org',
        externalProjectKey: repo,
      }),
    );
  });

  it('creates an App-only GHES space without public GitHub or personal OAuth configuration', async () => {
    oauthConfigured = false;
    oauthConnected = false;
    vi.mocked(trackersService.listProviders).mockResolvedValue([
      { id: 'github-issues', label: 'GitHub', configured: false, instances: ['public'] },
    ]);
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: false,
      instances: { 'git.example.org': true },
    });
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    expect(screen.getByRole('combobox', { name: 'GitHub instance' })).toHaveTextContent(
      'git.example.org',
    );
    expect(screen.getByRole('radio', { name: /^GitHub App/ })).toBeChecked();
    expect(screen.queryByRole('radio', { name: /^My GitHub OAuth identity/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'connect-github' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(
      screen.queryByRole('checkbox', { name: /I confirm that this space may use/ }),
    ).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('checkbox', { name: /Enable GitHub issue integration/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() =>
      expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
        github: { authType: 'github-app' },
      }),
    );
    expect(projectsService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        gitRepo: 'github:git.example.org/acme/widgets',
      }),
    );
    expect(trackersService.addToProject).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        provider: 'github-issues',
        instance: 'git.example.org',
        externalProjectKey: 'github:git.example.org/acme/widgets',
      }),
    );
  });

  it('keeps both public and private GitHub authentication choices available when switching hosts', async () => {
    // Successful OAuth status responses predate the `configured` field.
    legacyOAuthStatus = true;
    vi.mocked(trackersService.listProviders).mockResolvedValue([
      {
        id: 'github-issues',
        label: 'GitHub',
        configured: true,
        instances: ['public', 'git.example.org'],
      },
    ]);
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: true,
      instances: { 'git.example.org': true },
    });
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    for (const host of ['git.example.org', 'github.com']) {
      await user.click(screen.getByRole('combobox', { name: 'GitHub instance' }));
      expect(screen.getByRole('option', { name: 'github.com' })).toBeInTheDocument();
      await user.click(screen.getByRole('option', { name: host }));
      const oauth = screen.getByRole('radio', { name: /^My GitHub OAuth identity/ });
      const app = screen.getByRole('radio', { name: /^GitHub App/ });
      await user.click(oauth);
      expect(oauth).toBeChecked();
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
      await user.click(app);
      expect(app).toBeChecked();
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    }
  });

  it('preserves a resumed GHES OAuth selection while its connection status loads alongside an App', async () => {
    const host = 'git.example.org';
    const repo = `github:${host}/acme/widgets`;
    vi.mocked(trackersService.listProviders).mockResolvedValue([
      { id: 'github-issues', label: 'GitHub', configured: true, instances: ['public', host] },
    ]);
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: true,
      instances: { [host]: true },
    });
    const { useGitProviderStatus: realStatus } = await vi.importActual<
      typeof import('../hooks/useGitProviderStatus')
    >('../hooks/useGitProviderStatus');
    const originalStatus = vi.mocked(useGitProviderStatus).getMockImplementation()!;
    let resolveStatus!: (value: { connected: boolean }) => void;
    const get = vi.spyOn(api, 'get').mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    try {
      await vi.mocked(useGitProviderStatus).withImplementation(realStatus, async () => {
        await renderWizard(
          <CreateSpaceWizard
            onClose={vi.fn()}
            onCreated={vi.fn()}
            resumeDraft={{
              ...resumeDraft,
              provider: 'github',
              instance: host,
              repos: [repo],
              primaryRepo: repo,
              authType: 'github-oauth',
              oauthTarget: 'git',
            }}
          />,
        );
        expect(screen.getByLabelText('Selected repositories')).toHaveTextContent(repo);
        await act(async () => resolveStatus({ connected: true }));
        expect(screen.getByLabelText('Selected repositories')).toHaveTextContent(repo);
        expect(
          screen.getByRole('checkbox', { name: /I confirm that this space may use/ }),
        ).toBeInTheDocument();
      });
    } finally {
      vi.mocked(useGitProviderStatus).mockImplementation(originalStatus);
      get.mockRestore();
    }
  });

  it('keeps self-managed GitLab available without offering an unconfigured gitlab.com host', async () => {
    configureProviders();
    vi.mocked(trackersService.listProviders).mockResolvedValue([
      {
        id: 'gitlab-issues',
        label: 'GitLab',
        configured: false,
        instances: ['public', 'git.example.org'],
      },
    ]);
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="gitlab" />,
    );
    const select = screen.getByRole('combobox', { name: 'GitLab instance' });
    expect(select).toHaveTextContent('git.example.org');
    await user.click(select);
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.queryByRole('option', { name: 'gitlab.com' })).toBeNull();
    await user.click(screen.getByRole('option', { name: 'git.example.org' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(screen.getByLabelText('Selected repositories')).toHaveTextContent(
      'gitlab:git.example.org/acme/widgets',
    );
  });

  it('explains an empty configuration instead of offering unusable providers', async () => {
    configureProviders();
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: false });
    codecommitConfigured = false;
    await renderWizard(<CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} />);
    expect(screen.getByText(/No Git providers are configured/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /connect-/ })).toBeNull();
  });

  it('retries configuration discovery without showing unconfigured choices after a failure', async () => {
    const user = userEvent.setup();
    vi.mocked(trackersService.listProviders).mockRejectedValueOnce(new Error('offline'));
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    expect(screen.getByText(/Could not load integration configuration/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Git provider' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['bitbucket', 'codecommit'] as const)(
    'creates a %s space in three steps when Jira is not configured, preserving back navigation',
    async (provider) => {
      configureProviders('bitbucket-issues');
      const user = userEvent.setup();
      const onCreated = vi.fn();
      await renderWizard(
        <CreateSpaceWizard onClose={vi.fn()} onCreated={onCreated} initialProvider={provider} />,
      );
      expect(
        within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem'),
      ).toHaveLength(3);
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'select-repo' }));
      if (provider === 'bitbucket') {
        await user.click(screen.getByRole('checkbox', { name: /I confirm that this space/ }));
      }
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByRole('heading', { name: 'Step 3 of 3: Details' })).toHaveFocus();
      expect(screen.queryByRole('checkbox', { name: /Enable Jira/ })).toBeNull();
      await user.clear(screen.getByLabelText('Space name'));
      await user.type(screen.getByLabelText('Space name'), 'Three steps');
      await user.click(screen.getByRole('button', { name: 'Back' }));
      expect(screen.getByRole('heading', { name: 'Step 2 of 3: Git Repositories' })).toHaveFocus();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByLabelText('Space name')).toHaveValue('Three steps');
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled(),
      );
      await user.click(screen.getByRole('button', { name: 'Create space' }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
      expect(trackersService.addToProject).not.toHaveBeenCalled();
    },
  );

  it('keeps GitHub Issues in step 3 while hiding unconfigured Jira', async () => {
    configureProviders('github-issues');
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Step 3 of 4: Issue Trackers' })).toHaveFocus();
    expect(
      screen.getByRole('checkbox', { name: /Enable GitHub issue integration/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Connect to Jira project')).toBeNull();
    expect(trackersService.listExternalProjects).not.toHaveBeenCalled();
  });

  it('waits for Azure Boards availability before skipping an empty trackers step', async () => {
    configureProviders('azure-devops', 'azure-boards');
    let resolveBoards!: (value: { boards: null }) => void;
    vi.mocked(trackersService.getAzureBoardsProjectForRepo).mockReturnValue(
      new Promise((resolve) => {
        resolveBoards = resolve;
      }),
    );
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="azure-devops" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('checkbox', { name: /I confirm that this space/ }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await act(async () => resolveBoards({ boards: null }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Step 3 of 3: Details' })).toHaveFocus();
  });

  it('reuses repository discovery when returning to step 2 and refreshes on demand', async () => {
    useRealRepoPicker = true;
    const user = userEvent.setup();
    const widgets = {
      id: 1,
      name: 'widgets',
      fullName: 'acme/widgets',
      private: true,
      defaultBranch: 'main',
    };
    vi.mocked(githubAppService.listRepos).mockResolvedValue([widgets]);
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(await screen.findByRole('checkbox', { name: /acme\/widgets/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('checkbox', { name: /acme\/widgets/ })).toBeChecked();
    expect(screen.queryByRole('status', { name: 'Loading repositories' })).toBeNull();
    expect(githubAppService.listRepos).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Refresh repositories' }));
    expect(githubAppService.listRepos).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('checkbox', { name: /acme\/widgets/ })).toBeChecked();
  });

  it('keeps the platform default unless the user explicitly selects an environment', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await reachDetails(user);
    expect(environmentsService.list).toHaveBeenCalledWith(true);
    expect(screen.getByRole('combobox', { name: 'Environment' })).toHaveTextContent(
      'Java (default)',
    );
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'Environment' }));
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getByRole('option', { name: /^Java \(default\)$/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /^Java$/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: /^Standard$/ }));
    await user.click(screen.getByRole('combobox', { name: 'Environment' }));
    await user.click(screen.getByRole('option', { name: /^Java \(default\)$/ }));
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    expect(projectsService.create).toHaveBeenCalledWith(
      expect.not.objectContaining({ environmentId: expect.anything() }),
    );
  });

  it('preserves details, workflow, environment and repository selection when navigating back through step labels and circles', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await reachDetails(user);
    await user.clear(screen.getByLabelText('Space name'));
    await user.type(screen.getByLabelText('Space name'), 'Payments');
    await user.type(screen.getByLabelText('Description (optional)'), 'Our payment service');
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'Environment' }));
    await user.click(screen.getByRole('option', { name: /^Standard$/ }));
    await user.click(screen.getByRole('combobox', { name: 'Workflow' }));
    await user.click(screen.getByRole('option', { name: 'Custom Flow' }));
    const repoStep = screen.getByRole('button', {
      name: /Completed:\s*Git Repositories/,
    });
    await user.click(within(repoStep).getByText('Git Repositories'));
    expect(screen.getByRole('heading', { name: 'Step 2 of 4: Git Repositories' })).toHaveFocus();
    const providerStep = screen.getByRole('button', {
      name: /Completed:\s*Git Provider/,
    });
    await user.click(providerStep.querySelector('[aria-hidden="true"]')!);
    expect(screen.getByRole('heading', { name: 'Step 1 of 4: Git Provider' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(screen.getByLabelText('Selected repositories')).toHaveTextContent('acme/widgets');
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByLabelText('Space name')).toHaveValue('Payments');
    expect(screen.getByLabelText('Description (optional)')).toHaveValue('Our payment service');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Custom Flow'),
    );
    expect(screen.getByRole('combobox', { name: 'Environment' })).toHaveTextContent('Standard');
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    expect(projectsService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Payments',
        description: 'Our payment service',
        workflowId: 'custom-flow',
        environmentId: 'standard',
        gitRepo: 'acme/widgets',
      }),
    );
  });

  it.each([1, 2, 3, 4])(
    'can cancel directly from step %s without creating a space',
    async (step) => {
      const user = userEvent.setup();
      const close = vi.fn();
      await renderWizard(
        <CreateSpaceWizard onClose={close} onCreated={vi.fn()} initialProvider="github" />,
      );
      if (step > 1) await user.click(screen.getByRole('button', { name: 'Next' }));
      if (step > 2) {
        await user.click(screen.getByRole('button', { name: 'select-repo' }));
        await user.click(screen.getByRole('button', { name: 'Next' }));
      }
      if (step > 3) await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(close).toHaveBeenCalledOnce();
      expect(projectsService.create).not.toHaveBeenCalled();
    },
  );

  it('keeps the form after creation fails and allows a retry', async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    vi.mocked(projectsService.create).mockRejectedValueOnce(
      new Error('Selected environment was retired'),
    );
    await renderWizard(
      <CreateSpaceWizard onClose={close} onCreated={vi.fn()} initialProvider="github" />,
    );
    await reachDetails(user);
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Selected environment was retired');
    expect(screen.getByLabelText('Space name')).toHaveValue('widgets');
    expect(close).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(projectsService.create).toHaveBeenCalledTimes(2);
  });

  it('allows the default environment when the catalog fails and can retry loading choices', async () => {
    const user = userEvent.setup();
    vi.mocked(environmentsService.list).mockRejectedValueOnce(new Error('offline'));
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await reachDetails(user);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load environments');
    expect(screen.getByRole('combobox', { name: 'Environment' })).toHaveTextContent(
      'Platform default',
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByRole('combobox', { name: 'Environment' })).toHaveTextContent(
      'Java (default)',
    );
  });

  it('renders no project-type picker — v2 is the only creatable kind', async () => {
    await renderWizard(<CreateSpaceWizard onClose={() => {}} onCreated={() => {}} />);
    expect(screen.queryByText('Project Type')).not.toBeInTheDocument();
    expect(screen.queryByText('Sprint lifecycle')).not.toBeInTheDocument();
    expect(screen.queryByText('AI-DLC v2 workflow')).not.toBeInTheDocument();
    // Step 1 goes straight to the git-provider choice.
    expect(screen.getByText('Git provider')).toBeInTheDocument();
  });

  it('is a page with a labelled four-step progress list', async () => {
    const onClose = vi.fn();
    await renderWizard(<CreateSpaceWizard onClose={onClose} onCreated={() => {}} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New space', level: 1 })).toBeInTheDocument();
    const steps = screen.getByRole('list', { name: 'Steps' });
    const items = within(steps).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Git Provider'),
      expect.stringContaining('Git Repositories'),
      expect.stringContaining('Issue Trackers'),
      expect.stringContaining('Details'),
    ]);
    expect(items[0]).toHaveAttribute('aria-current', 'step');
    expect(items[1]).not.toHaveAttribute('aria-current');

    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('offers reconnect beside the connected status on the provider step', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    await user.click(screen.getByRole('radio', { name: /My GitHub OAuth identity/ }));
    expect(screen.getByText('GitHub connected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'reconnect-github' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /disconnect/i })).not.toBeInTheDocument();
  });

  it('offers the connect action only while the caller is not connected', async () => {
    oauthConnected = false;
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: false,
    });
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    expect(await screen.findByRole('button', { name: 'connect-github' })).toBeInTheDocument();
    expect(screen.queryByText('GitHub connected')).not.toBeInTheDocument();
  });

  it('groups the final-step workflow and environment fields under Workflow settings', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Space details' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Workflow settings' })).toBeInTheDocument();
    expect(screen.queryByText(/AI-DLC v2 settings/i)).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Details');
    expect(screen.getByRole('textbox', { name: 'Space name' })).toHaveValue('widgets');
  });

  it('defers the workflow catalog until the details step', async () => {
    await renderWizard(<CreateSpaceWizard onClose={() => {}} onCreated={() => {}} />);
    expect(workflowsService.list).not.toHaveBeenCalled();
  });

  it('always submits kind v2 with the selected workflow', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await renderWizard(
      <CreateSpaceWizard onClose={onClose} onCreated={onCreated} initialProvider="github" />,
    );

    // Step 1: provider preselected + connected → proceed.
    await user.click(screen.getByRole('button', { name: 'Next' }));
    // Step 2: pick a repo via the stubbed selector → proceed.
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    // Step 3: the canonical aidlc-v2 workflow is auto-selected once loaded.
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const createBtn = await screen.findByRole('button', {
      name: 'Create space',
    });
    await waitFor(() => expect(createBtn).toBeEnabled());
    await user.click(createBtn);

    await waitFor(() => expect(projectsService.create).toHaveBeenCalledTimes(1));
    expect(projectsService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'v2',
        workflowId: 'aidlc-v2',
        gitProvider: 'github',
        gitRepo: 'acme/widgets',
        repos: [{ url: 'acme/widgets', role: 'primary' }],
      }),
    );
    expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
      github: { authType: 'github-app' },
    });
    expect(onCreated).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('adds Azure Boards by project after source-control delegation', async () => {
    const boards = {
      key: 'acme/3995b4a0-f3f1-44fb-ae30-8eea17888710',
      name: 'acme/Example',
    };
    vi.mocked(trackersService.getAzureBoardsProjectForRepo)
      .mockResolvedValueOnce({ boards })
      .mockRejectedValue(new Error('Temporary discovery failure'));
    const user = userEvent.setup();
    await renderWizard(<CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} />);
    // jsdom lacks the browser APIs used when opening a Radix Select.
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'Git provider' }));
    await user.click(screen.getByRole('option', { name: /Azure Repos/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(
      await screen.findByRole('checkbox', {
        name: /Enable Azure Boards issues/,
      }),
    );
    // Entering Details retains the confirmed tracker choice without rediscovery.
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));

    expect(trackersService.getAzureBoardsProjectForRepo).toHaveBeenCalledWith(AZURE_REPO);
    expect(trackersService.getAzureBoardsProjectForRepo).toHaveBeenCalledTimes(1);
    expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
      'azure-devops': {
        authType: 'azure-devops-oauth',
        confirmDelegation: true,
      },
    });
    expect(trackersService.addToProject).toHaveBeenCalledWith('p1', {
      provider: 'azure-boards',
      instance: 'public',
      externalProjectKey: boards.key,
    });
    expect(vi.mocked(sourceControlService.bind).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(trackersService.addToProject).mock.invocationCallOrder[0],
    );
  });

  it('sends an optional description, trimmed, and leaves a blank one out', async () => {
    const user = userEvent.setup();
    const create = async (description: string) => {
      const view = render(
        <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
      );
      await act(async () => {});
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'select-repo' }));
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'Next' }));
      const field = await screen.findByLabelText('Description (optional)');
      expect(field).toHaveAttribute('maxlength', '500');
      if (description) await user.type(field, description);
      const createBtn = await screen.findByRole('button', {
        name: 'Create space',
      });
      await waitFor(() => expect(createBtn).toBeEnabled());
      await user.click(createBtn);
      await waitFor(() => expect(projectsService.create).toHaveBeenCalledTimes(1));
      const input = vi.mocked(projectsService.create).mock.calls[0][0];
      view.unmount();
      vi.mocked(projectsService.create).mockClear();
      return input;
    };

    expect((await create('  Card payments team  ')).description).toBe('Card payments team');
    expect((await create('   ')).description).toBeUndefined();
  });

  it('replaces an unavailable requested GitLab hostname with a configured instance', async () => {
    await renderWizard(
      <CreateSpaceWizard
        onClose={() => {}}
        onCreated={() => {}}
        initialProvider="gitlab"
        initialInstance="retired.example.org"
      />,
    );
    expect(screen.getByRole('combobox', { name: 'GitLab instance' })).toHaveTextContent(
      'gitlab.com',
    );
  });

  it('retries a failed status check for the same GitLab instance', async () => {
    const user = userEvent.setup();
    const host = 'git.example.org';
    const { useGitProviderStatus: realStatus } = await vi.importActual<
      typeof import('../hooks/useGitProviderStatus')
    >('../hooks/useGitProviderStatus');
    const get = vi
      .spyOn(api, 'get')
      .mockRejectedValueOnce(new ApiError(503, 'Service unavailable'))
      .mockResolvedValueOnce({ connected: true, instances: [host] });
    try {
      await vi.mocked(useGitProviderStatus).withImplementation(realStatus, async () => {
        await renderWizard(
          <CreateSpaceWizard
            onClose={() => {}}
            onCreated={() => {}}
            initialProvider="gitlab"
            initialInstance={host}
          />,
        );
        const next = screen.getByRole('button', { name: 'Next' });
        expect(next).toBeDisabled();
        await user.click(await screen.findByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(next).toBeEnabled());
        expect(get.mock.calls).toEqual([
          [`/gitlab/status?instance=${host}`],
          [`/gitlab/status?instance=${host}`],
        ]);
      });
    } finally {
      get.mockRestore();
    }
  });

  it('binds the repository and its issue tracker to the selected GitLab instance', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="gitlab" />,
    );
    // jsdom lacks the browser APIs used when opening a Radix Select.
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'GitLab instance' }));
    await user.click(screen.getByRole('option', { name: 'git.example.org' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('checkbox', { name: /Enable GitLab issue integration/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    const repo = 'gitlab:git.example.org/acme/widgets';
    await waitFor(() =>
      expect(projectsService.create).toHaveBeenCalledWith(
        expect.objectContaining({ gitProvider: 'gitlab', gitRepo: repo }),
      ),
    );
    expect(trackersService.addToProject).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        provider: 'gitlab-issues',
        instance: 'git.example.org',
        externalProjectKey: repo,
      }),
    );
  });

  it('binds GitLab as the platform identity by default, with no delegation step (#1210)', async () => {
    const user = userEvent.setup();
    const originalStatus = vi.mocked(useGitProviderStatus).getMockImplementation()!;
    vi.mocked(useGitProviderStatus).mockImplementation((provider, instance) => {
      const base = originalStatus(provider, instance);
      return provider === 'gitlab'
        ? {
            ...base,
            status: {
              ...base.status!,
              platformIdentity: { configured: true, defaultAuthType: 'gitlab-platform' },
            },
          }
        : base;
    });
    try {
      await renderWizard(
        <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="gitlab" />,
      );
      expect(await screen.findByRole('radio', { name: /GitLab platform identity/ })).toBeChecked();
      // The member still connects their own account to choose repositories.
      expect(screen.getByRole('button', { name: /connect-gitlab/ })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'select-repo' }));
      expect(
        screen.queryByRole('checkbox', {
          name: /I confirm that this space may use my connected identity/,
        }),
      ).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'Next' }));
      const createButton = screen.getByRole('button', { name: 'Create space' });
      await waitFor(() => expect(createButton).toBeEnabled());
      await user.click(createButton);
      await waitFor(() =>
        expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
          gitlab: { authType: 'gitlab-platform' },
        }),
      );
    } finally {
      vi.mocked(useGitProviderStatus).mockImplementation(originalStatus);
    }
  });

  it('saves the GitLab platform identity choice when an unconnected member connects (#1210)', async () => {
    // Same cache user as the resume test below; ending the cache here would
    // end it for the rest of the file.
    const { bindUserCache } = await import('@/lib/persistentCache');
    const { readCreateSpaceDraft, clearCreateSpaceDraft } =
      await import('./space/createSpaceDraft');
    bindUserCache('wizard-user');
    oauthConnected = false;
    const user = userEvent.setup();
    const originalStatus = vi.mocked(useGitProviderStatus).getMockImplementation()!;
    vi.mocked(useGitProviderStatus).mockImplementation((provider, instance) => {
      const base = originalStatus(provider, instance);
      return provider === 'gitlab'
        ? {
            ...base,
            status: {
              ...base.status!,
              platformIdentity: { configured: true, defaultAuthType: 'gitlab-platform' },
            },
          }
        : base;
    });
    try {
      await renderWizard(
        <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="gitlab" />,
      );
      expect(await screen.findByRole('radio', { name: /GitLab platform identity/ })).toBeChecked();
      await user.click(screen.getByRole('button', { name: 'connect-gitlab' }));
      expect(screen.queryByText(/Could not save invalid space choices/)).toBeNull();
      expect(readCreateSpaceDraft()).toMatchObject({
        provider: 'gitlab',
        authType: 'gitlab-platform',
        oauthTarget: 'git',
      });
    } finally {
      vi.mocked(useGitProviderStatus).mockImplementation(originalStatus);
      clearCreateSpaceDraft();
      sessionStorage.removeItem('oauth_return_to');
    }
  });

  it('requires explicit confirmation before delegating OAuth', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );

    // Step 1: switch from the default App path to OAuth delegation.
    await user.click(screen.getByRole('radio', { name: /My GitHub OAuth identity/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));

    const nextButton = screen.getByRole('button', { name: 'Next' });
    expect(nextButton).toBeDisabled();
    expect(screen.queryByText('Confirm repository access to continue')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Change (access|repositories)/ })).toBeNull();
    const trigger = nextButton.parentElement!;
    act(() => trigger.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Confirm repository access to continue',
    );
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    expect(nextButton).toBeEnabled();
    await user.click(nextButton);
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const createButton = screen.getByRole('button', { name: 'Create space' });
    await waitFor(() => expect(createButton).toBeEnabled());
    await user.click(createButton);

    await waitFor(() =>
      expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
        github: { authType: 'github-oauth', confirmDelegation: true },
      }),
    );
  });

  it.each<GitProvider>(['github', 'gitlab', 'bitbucket', 'azure-devops', 'codecommit'])(
    'adds Jira with explicit consent for %s, without creating a space before Details',
    async (provider) => {
      const user = userEvent.setup();
      await renderWizard(
        <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider={provider} />,
      );
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'select-repo' }));
      const consent = screen.queryByRole('checkbox', {
        name: /I confirm that this space/,
      });
      if (consent) await user.click(consent);
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByRole('heading', { name: 'Step 3 of 4: Issue Trackers' })).toHaveFocus();
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
      const jiraIntegration = screen.getByRole('checkbox', {
        name: /Enable Jira issue integration/,
      });
      expect(jiraIntegration).not.toBeChecked();
      await user.click(jiraIntegration);
      expect(jiraIntegration).toBeChecked();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      const jiraSection = within(
        screen.getByRole('region', { name: 'Connect to Jira project (optional)' }),
      );
      expect(jiraSection.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();
      expect(jiraSection.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('checkbox', { name: /Allow all space members/ }));
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
      expect(jiraIntegration).toBeChecked();
      expect(trackersService.addToProject).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled(),
      );
      expect(projectsService.create).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Create space' }));
      await waitFor(() =>
        expect(trackersService.addToProject).toHaveBeenCalledWith('p1', {
          provider: 'jira-cloud',
          instance: 'cloud',
          externalProjectKey: 'ROAD',
          displayName: 'Roadmap',
          confirmDelegation: true,
        }),
      );
    },
  );

  const resumeDraft: CreateSpaceDraft = {
    provider: 'bitbucket',
    repos: ['acme/widgets'],
    primaryRepo: 'acme/widgets',
    name: 'Payments',
    description: 'Team services',
    authType: 'bitbucket-oauth',
    delegationConfirmed: true,
    issueIntegrationEnabled: false,
    enableAzureBoards: false,
    workflowId: 'custom-flow',
    environmentId: 'java',
  };

  it('resumes at Details step 3 when Jira was disabled during authorization and creates no Jira binding', async () => {
    configureProviders('bitbucket-issues');
    const user = userEvent.setup();
    const onCreated = vi.fn();
    await renderWizard(
      <CreateSpaceWizard
        onClose={vi.fn()}
        onCreated={onCreated}
        resumeDraft={{
          ...resumeDraft,
          oauthTarget: 'jira',
          jiraProject: { key: 'ROAD', name: 'Roadmap', id: '10001' },
        }}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Step 3 of 3: Details' })).toBeInTheDocument();
    expect(screen.getByLabelText('Space name')).toHaveValue('Payments');
    expect(trackersService.listExternalProjects).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(trackersService.addToProject).not.toHaveBeenCalled();
  });

  it('resumes Git authorization at repositories in a three-step wizard', async () => {
    configureProviders('bitbucket-issues');
    await renderWizard(
      <CreateSpaceWizard
        onClose={vi.fn()}
        onCreated={vi.fn()}
        resumeDraft={{ ...resumeDraft, oauthTarget: 'git' }}
      />,
    );
    expect(
      screen.getByRole('heading', { name: 'Step 2 of 3: Git Repositories' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Selected repositories')).toHaveTextContent('acme/widgets');
    expect(screen.getByRole('checkbox', { name: /I confirm that this space/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('returns an OAuth draft to step 1 when its provider is no longer configured', async () => {
    configureProviders('github-issues');
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} resumeDraft={resumeDraft} />,
    );
    expect(screen.getByRole('heading', { name: 'Step 1 of 3: Git Provider' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Git provider' })).toHaveTextContent(
      'Select a git provider',
    );
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it.each([true, false])(
    'clears a removed GitLab instance and its repository delegation (public configured: %s)',
    async (publicConfigured) => {
      vi.mocked(trackersService.listProviders).mockResolvedValue([
        {
          id: 'gitlab-issues',
          label: 'GitLab',
          configured: publicConfigured,
          instances: ['public', 'current.example.org'],
        },
      ]);
      const user = userEvent.setup();
      await renderWizard(
        <CreateSpaceWizard
          onClose={vi.fn()}
          onCreated={vi.fn()}
          resumeDraft={{
            ...resumeDraft,
            provider: 'gitlab',
            authType: 'gitlab-oauth',
            instance: 'removed.example.org',
            repos: ['gitlab:removed.example.org/acme/widgets'],
            primaryRepo: 'gitlab:removed.example.org/acme/widgets',
          }}
        />,
      );
      expect(
        screen.getByRole('heading', { name: 'Step 1 of 4: Git Provider' }),
      ).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: 'GitLab instance' })).toHaveTextContent(
        publicConfigured ? 'gitlab.com' : 'current.example.org',
      );
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByLabelText('Selected repositories')).toBeEmptyDOMElement();
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    },
  );

  it.each(['unselected', 'selected without consent', 'authorization required'])(
    'can disable Jira and create a space without a Jira binding: %s',
    async (state) => {
      const user = userEvent.setup();
      const onCreated = vi.fn();
      if (state === 'authorization required') {
        vi.mocked(trackersService.listExternalProjects).mockRejectedValueOnce(
          new ApiError(401, 'Reconnect Jira', { reconnect: true }),
        );
      }
      await renderWizard(
        <CreateSpaceWizard onClose={vi.fn()} onCreated={onCreated} resumeDraft={resumeDraft} />,
      );
      if (state === 'selected without consent') {
        await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
      }
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      await user.click(screen.getByRole('checkbox', { name: /Enable Jira issue integration/ }));
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
      expect(
        screen.getByRole('checkbox', { name: /Enable Jira issue integration/ }),
      ).not.toBeChecked();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled(),
      );
      await user.click(screen.getByRole('button', { name: 'Create space' }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
      expect(projectsService.create).toHaveBeenCalledOnce();
      expect(trackersService.addToProject).not.toHaveBeenCalled();
    },
  );

  it('keeps the Jira list, search and consent when GitHub issue integration changes', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('checkbox', { name: /Enable Jira issue integration/ }));
    await user.type(await screen.findByRole('textbox', { name: 'Search Jira projects' }), 'road');
    await user.click(screen.getByRole('radio', { name: /Roadmap/ }));
    await user.click(screen.getByRole('checkbox', { name: /Allow all space members/ }));

    const githubIntegration = screen.getByRole('checkbox', {
      name: /Enable GitHub issue integration/,
    });
    for (const checked of [true, false]) {
      await user.click(githubIntegration);
      expect(githubIntegration).toHaveProperty('checked', checked);
      expect(trackersService.listExternalProjects).toHaveBeenCalledOnce();
      expect(screen.queryByText('Loading projects…')).not.toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Search Jira projects' })).toHaveValue('road');
      expect(screen.getByRole('radio', { name: /Roadmap/ })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: /Allow all space members/ })).toBeChecked();
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    }
  });

  it('can disable Jira without disabling GitLab issues, and requires fresh consent when enabled again', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    await renderWizard(
      <CreateSpaceWizard
        onClose={vi.fn()}
        onCreated={onCreated}
        resumeDraft={{ ...resumeDraft, provider: 'gitlab', authType: 'gitlab-oauth' }}
      />,
    );
    const jiraIntegration = screen.getByRole('checkbox', {
      name: /Enable Jira issue integration/,
    });
    const gitlabIntegration = screen.getByRole('checkbox', {
      name: /Enable GitLab issue integration/,
    });
    await user.click(gitlabIntegration);
    await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
    await user.click(screen.getByRole('checkbox', { name: /Allow all space members/ }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(jiraIntegration).toBeChecked();
    expect(screen.getByText('Roadmap')).toBeInTheDocument();

    await user.click(jiraIntegration);
    expect(jiraIntegration).not.toBeChecked();
    expect(screen.queryByText('Roadmap')).not.toBeInTheDocument();
    expect(gitlabIntegration).toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();

    await user.click(jiraIntegration);
    await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
    expect(screen.getByRole('checkbox', { name: /Allow all space members/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await user.click(jiraIntegration);
    expect(screen.queryByRole('radio', { name: /Roadmap/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(trackersService.addToProject).toHaveBeenCalledExactlyOnceWith('p1', {
      provider: 'gitlab-issues',
      instance: 'public',
      externalProjectKey: 'acme/widgets',
      displayName: 'acme/widgets',
    });
  });

  it('reviews a repository authorization error on step 1 and resumes step 2 with all choices', async () => {
    const { bindUserCache, endUserCache } = await import('@/lib/persistentCache');
    const { readCreateSpaceDraft } = await import('./space/createSpaceDraft');
    bindUserCache('wizard-user');
    const user = userEvent.setup();
    const original: CreateSpaceDraft = {
      ...resumeDraft,
      oauthTarget: 'git',
      jiraProject: { key: 'ROAD', name: 'Roadmap' },
    };
    const view = render(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} resumeDraft={original} />,
    );
    try {
      expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent(
        'Git Repositories',
      );
      expect(
        await screen.findByRole('checkbox', { name: /I confirm that this space/ }),
      ).not.toBeChecked();
      await user.click(screen.getByRole('button', { name: 'simulate-expired-connection' }));
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: /reauthorize-bitbucket/ })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Review connection' }));
      expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Git Provider');
      expect(screen.queryByText('Bitbucket connected')).toBeNull();
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      await user.click(screen.getByRole('button', { name: 'reauthorize-bitbucket' }));
      expect(sessionStorage.getItem('oauth_return_to')).toBe('/spaces/new?resumeGit=1');
      const saved = readCreateSpaceDraft();
      expect(saved).toEqual({ ...original, delegationConfirmed: false });
      view.unmount();
      await renderWizard(
        <MemoryRouter initialEntries={['/spaces/new?resumeGit=1']}>
          <NewSpacePage />
        </MemoryRouter>,
      );
      expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent(
        'Git Repositories',
      );
      expect(screen.getByLabelText('Selected repositories')).toHaveTextContent('acme/widgets');
      await user.click(screen.getByRole('checkbox', { name: /I confirm that this space/ }));
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(await screen.findByRole('radio', { name: /Roadmap/ })).toBeChecked();
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByLabelText('Space name')).toHaveValue('Payments');
      expect(screen.getByLabelText('Description (optional)')).toHaveValue('Team services');
      await waitFor(() =>
        expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Custom Flow'),
      );
      expect(screen.getByRole('combobox', { name: 'Environment' })).toHaveTextContent('Java');
    } finally {
      endUserCache();
      sessionStorage.removeItem('oauth_return_to');
    }
  });

  it('keeps a cancelled Git authorization on the provider step with the saved choices', async () => {
    await renderWizard(
      <CreateSpaceWizard
        onClose={vi.fn()}
        onCreated={vi.fn()}
        resumeDraft={{ ...resumeDraft, oauthTarget: 'git' }}
        gitAuthorizationFailed
      />,
    );
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Git Provider');
    expect(screen.getByRole('button', { name: 'reauthorize-bitbucket' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.queryByText('Bitbucket connected')).toBeNull();
  });

  it('restores choices after Jira authorization while requiring fresh Jira consent', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} resumeDraft={resumeDraft} />,
    );
    await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
    expect(screen.getByRole('checkbox', { name: /Allow all space members/ })).not.toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: /Allow all space members/ }));
    await user.click(screen.getByRole('button', { name: /Completed:\s*Git Repositories/ }));
    expect(screen.getByLabelText('Selected repositories')).toHaveTextContent('acme/widgets');
    expect(screen.getByRole('checkbox', { name: /I confirm that this space/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.queryByText(/Payments/)).not.toBeInTheDocument();
    expect(await screen.findByRole('radio', { name: /Roadmap/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Allow all space members/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByLabelText('Space name')).toHaveValue('Payments');
    expect(screen.getByLabelText('Description (optional)')).toHaveValue('Team services');
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveTextContent('Custom Flow'),
    );
    expect(screen.getByRole('combobox', { name: 'Environment' })).toHaveTextContent('Java');
  });

  it('does not loop Jira authorization when the returned connection still needs authorization', async () => {
    vi.mocked(trackersService.listExternalProjects).mockRejectedValueOnce(
      new ApiError(401, 'Reconnect Jira', { reconnect: true }),
    );
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} resumeDraft={resumeDraft} />,
    );
    expect(await screen.findByText('Reconnect Jira')).toBeInTheDocument();
    expect(trackersService.getAuthUrl).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Connect Jira' })).toBeEnabled();
  });

  it('opens the created space settings to retry when Jira binding fails', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const assign = vi.fn();
    vi.mocked(trackersService.addToProject).mockRejectedValueOnce(new Error('Jira unavailable'));
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={onCreated} resumeDraft={resumeDraft} />,
    );
    await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
    await user.click(screen.getByRole('checkbox', { name: /Allow all space members/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    // jsdom cannot navigate; retain its real DOM and capture only the redirect.
    vi.stubGlobal(
      'window',
      new Proxy(window, {
        get: (target, key) => (key === 'location' ? { assign } : Reflect.get(target, key)),
      }),
    );
    try {
      await user.click(screen.getByRole('button', { name: 'Create space' }));
      await waitFor(() =>
        expect(assign).toHaveBeenCalledWith('/space/p1/settings?tab=trackers&addJiraProject=1'),
      );
      expect(projectsService.create).toHaveBeenCalledTimes(1);
      expect(projectsService.delete).not.toHaveBeenCalled();
      expect(onCreated).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('enables Next directly from Jira consent, preserves it on Back, and invalidates it when the selection changes', async () => {
    const user = userEvent.setup();
    vi.mocked(trackersService.listExternalProjects).mockResolvedValue([
      { key: 'ROAD', name: 'Roadmap' },
      { key: 'SUP', name: 'Support' },
    ]);
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} resumeDraft={resumeDraft} />,
    );
    const consent = () => screen.getByRole('checkbox', { name: /Allow all space members/ });
    const next = () => screen.getByRole('button', { name: 'Next' });
    await user.click(await screen.findByRole('radio', { name: /Roadmap/ }));
    expect(next()).toBeDisabled();
    await user.click(consent());
    expect(next()).toBeEnabled();
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('radio', { name: /Roadmap/ })).toBeChecked();
    expect(consent()).toBeChecked();
    expect(next()).toBeEnabled();

    await user.click(consent());
    expect(next()).toBeDisabled();
    await user.click(consent());
    await user.click(screen.getByRole('radio', { name: /Support/ }));
    expect(consent()).not.toBeChecked();
    expect(next()).toBeDisabled();
    await user.click(consent());
    expect(next()).toBeEnabled();
    await user.type(screen.getByRole('textbox', { name: 'Search Jira projects' }), 'road');
    expect(next()).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: /Roadmap/ }));
    expect(consent()).not.toBeChecked();
    await user.click(consent());
    await user.click(next());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() =>
      expect(trackersService.addToProject).toHaveBeenCalledWith('p1', {
        provider: 'jira-cloud',
        instance: 'cloud',
        externalProjectKey: 'ROAD',
        displayName: 'Roadmap',
        confirmDelegation: true,
      }),
    );
  });

  it('preserves access and tracker choices on Back, but requires confirmation again when repositories change', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="gitlab" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const consent = () =>
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      });
    const tracker = () => screen.getByRole('checkbox', { name: /Enable GitLab issue integration/ });
    expect(consent()).toBeDisabled();
    expect(
      screen.queryByRole('checkbox', {
        name: /Enable GitLab issue integration/,
      }),
    ).toBeNull();
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await user.click(consent());
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(tracker());
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    expect(projectsService.create).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(tracker()).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(consent()).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'add-repo' }));
    expect(consent()).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    const primary = screen.getByRole('group', { name: 'Primary repository' });
    expect(within(primary).getByRole('radio', { name: /acme\/widgets/ })).toBeChecked();
    expect(within(primary).queryByTitle('Required')).toBeNull();
    await user.click(consent());
    // Changing only the primary leaves the confirmed repository set unchanged.
    await user.click(within(primary).getByRole('radio', { name: /acme\/docs/ }));
    expect(consent()).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));
    expect(projectsService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        gitRepo: 'acme/docs',
        repos: [
          { url: 'acme/widgets', role: 'secondary' },
          { url: 'acme/docs', role: 'primary' },
        ],
      }),
    );
    expect(trackersService.addToProject).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        provider: 'gitlab-issues',
        externalProjectKey: 'acme/docs',
      }),
    );
  });

  it('lets an unconnected user create a space via the GitHub App path', async () => {
    oauthConnected = false;
    const user = userEvent.setup();
    const onCreated = vi.fn();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={onCreated} initialProvider="github" />,
    );

    // App is configured, so Next is enabled despite connected=false.
    const nextButton = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(nextButton).toBeEnabled());
    await user.click(nextButton);
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const createBtn = await screen.findByRole('button', {
      name: 'Create space',
    });
    await waitFor(() => expect(createBtn).toBeEnabled());
    await user.click(createBtn);

    await waitFor(() =>
      expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
        github: { authType: 'github-app' },
      }),
    );
    expect(onCreated).toHaveBeenCalled();
  });

  it('keeps the unselected provider guidance in the Next tooltip', async () => {
    const user = userEvent.setup();
    await renderWizard(<CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} />);
    expect(screen.queryByText('Select a git provider to continue.')).not.toBeInTheDocument();
    expect(screen.queryByText('Select a git provider', { selector: 'p' })).not.toBeInTheDocument();
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    await user.hover(next.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Select a git provider');
  });

  it('blocks an old Bitbucket connection when platform credentials are missing', async () => {
    oauthConfigured = false;
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="bitbucket" />,
    );
    expect(screen.getByRole('combobox', { name: 'Git provider' })).toHaveTextContent(
      'Select a git provider',
    );
    expect(screen.queryByText('Bitbucket connected')).toBeNull();
    expect(screen.queryByRole('button', { name: 'connect-bitbucket' })).toBeNull();
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    await user.hover(next.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Select a git provider');
  });

  it('keeps the GitHub App path available when personal OAuth is not configured', async () => {
    oauthConfigured = false;
    await renderWizard(
      <CreateSpaceWizard onClose={vi.fn()} onCreated={vi.fn()} initialProvider="github" />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    expect(screen.getByRole('radio', { name: /^GitHub App/ })).toBeChecked();
    expect(
      screen.queryByRole('radio', { name: /^My GitHub OAuth identity/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('GitHub is not set up yet.')).toBeNull();
  });

  it('explains the missing connection in the disabled Next tooltip on step 1', async () => {
    const user = userEvent.setup();
    oauthConnected = false;
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: false,
    });
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toBeDisabled());
    await user.hover(next.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Connect GitHub to continue');
  });

  it('explains a disabled Next in a keyboard-accessible tooltip until a repository is selected', async () => {
    const user = userEvent.setup();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    const stepOneNext = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(stepOneNext).toBeEnabled());
    expect(stepOneNext).not.toHaveAttribute('aria-describedby');
    await user.click(stepOneNext);
    const stepTwoNext = screen.getByRole('button', { name: 'Next' });
    expect(stepTwoNext).toBeDisabled();
    expect(screen.queryByText('Select at least one repository')).not.toBeInTheDocument();
    const trigger = stepTwoNext.parentElement!;
    expect(trigger).toHaveAttribute('tabindex', '0');
    act(() => trigger.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Select at least one repository');
    expect(trigger).toHaveAccessibleDescription('Select at least one repository');
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(stepTwoNext).toBeEnabled();
    expect(trigger).not.toHaveAttribute('tabindex');
    expect(screen.queryByText('Select at least one repository')).not.toBeInTheDocument();
  });

  it('keeps step 2 and its selection on Escape or a click outside; Cancel still closes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    await renderWizard(
      <CreateSpaceWizard onClose={onClose} onCreated={() => {}} initialProvider="github" />,
    );
    const stepOneNext = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(stepOneNext).toBeEnabled());
    await user.click(stepOneNext);
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    const stepTwoNext = screen.getByRole('button', { name: 'Next' });
    expect(stepTwoNext).toBeEnabled();

    await user.keyboard('{Escape}');
    // Clicking outside the form must not discard the page's draft.
    fireEvent.pointerDown(document.body);
    expect(onClose).not.toHaveBeenCalled();
    const steps = within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem');
    expect(steps[1]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('blocks the App path and falls back to OAuth when the App is unconfigured', async () => {
    vi.mocked(githubAppService.getStatus).mockResolvedValue({
      configured: false,
    });
    oauthConnected = false;
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );

    // App option hidden; selection fell back to OAuth, which is not
    // connected — so Next stays disabled.
    expect(screen.queryByRole('radio', { name: /GitHub App/ })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /My GitHub OAuth identity/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('waits for GitHub App configuration before enabling Next even when OAuth is connected', async () => {
    let finishCheck!: (result: { configured: boolean }) => void;
    const appStatus = new Promise<{ configured: boolean }>((resolve) => {
      finishCheck = resolve;
    });
    vi.mocked(githubAppService.getStatus).mockReturnValueOnce(appStatus);
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );

    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Loading integrations…');

    await act(async () => finishCheck({ configured: true }));
    expect(next).toBeEnabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('keeps a newly created project (unbound) when binding verification fails', async () => {
    vi.mocked(sourceControlService.bind).mockRejectedValueOnce(
      new Error('GitHub App is not installed for acme/widgets'),
    );
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await renderWizard(
      <CreateSpaceWizard onClose={onClose} onCreated={onCreated} initialProvider="github" />,
    );

    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create space' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Create space' }));

    // The project survives unbound; the launch guard blocks repository-backed
    // starts until an owner rebinds it in project settings.
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(projectsService.delete).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
  it('clears an old CodeCommit choice when the platform connection is not configured', async () => {
    oauthConnected = false;
    codecommitConfigured = false;
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={() => {}} initialProvider="codecommit" />,
    );

    // No per-user IAM form; a platform admin must set up the connection first,
    // so Next stays blocked (same pattern as the GitHub App path).
    expect(screen.queryByRole('button', { name: 'verify-codecommit' })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Git provider' })).toHaveTextContent(
      'Select a git provider',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled());
  });

  it('creates a CodeCommit space via the platform connection, binding without a role', async () => {
    oauthConnected = false;
    codecommitConfigured = true;
    const user = userEvent.setup();
    const onCreated = vi.fn();
    await renderWizard(
      <CreateSpaceWizard onClose={() => {}} onCreated={onCreated} initialProvider="codecommit" />,
    );

    // Connection configured by an admin → Next is enabled with no IAM form.
    const nextButton = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(nextButton).toBeEnabled());
    await user.click(nextButton);

    // Step 2 lists repositories through the generic path (ARN ids).
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const createBtn = await screen.findByRole('button', {
      name: 'Create space',
    });
    await waitFor(() => expect(createBtn).toBeEnabled());
    await user.click(createBtn);

    await waitFor(() => expect(projectsService.create).toHaveBeenCalledTimes(1));
    expect(projectsService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        gitProvider: 'codecommit',
        gitRepo: CODECOMMIT_ARN,
        // Space name derives from the repository name, not the ARN.
        name: 'widgets',
        repos: [{ url: CODECOMMIT_ARN, role: 'primary' }],
      }),
    );
    // No roleArn and no external id: the backend resolves the platform
    // connection server-side.
    expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
      codecommit: { authType: 'codecommit-role' },
    });
    expect(onCreated).toHaveBeenCalled();
  });
});
