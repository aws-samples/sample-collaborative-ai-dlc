import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

// Stub the git-provider status hook + heavy child widgets so the modal renders
// in jsdom without network or Radix portal complexity. The GitRepoSelect stub
// exposes a button that selects one repo, standing in for the provider-backed
// picker.
// Per-test switch: the "App path without OAuth" test flips this to false.
let oauthConnected = true;
// CodeCommit's "connection" is the one platform role an admin configures; the
// modal reads it through the same status hook. Its own switch so a test can be
// "not configured" without touching the OAuth providers.
let codecommitConfigured = true;
vi.mock('../hooks/useGitProviderStatus', () => ({
  useGitProviderStatus: vi.fn((provider: string) => ({
    instances: provider === 'gitlab' ? ['git.example.org'] : [],
    status: {
      connected: provider === 'codecommit' ? codecommitConfigured : oauthConnected,
    },
    loading: false,
    error: null,
    refresh: () => {},
  })),
}));
// Marker for the connect affordance: the modal must only mount it while the
// caller is NOT connected (the real button also carries a Disconnect action,
// which has no place inside a creation flow).
vi.mock('./GitConnectButton', () => ({
  GitConnectButton: ({ provider }: { provider: string }) => (
    <button type="button">connect-{provider}</button>
  ),
}));
const CODECOMMIT_ARN = 'arn:aws:codecommit:eu-west-1:123456789012:widgets';
const AZURE_REPO = 'azure-devops:acme/Example/widgets';
// The repo picker is stubbed to a single "select" button. CodeCommit now lists
// through the generic provider path (no pre-fetched list prop), so the stub
// returns an ARN id for codecommit and an owner/repo id otherwise.
vi.mock('./GitRepoSelect', () => ({
  GitRepoSelect: ({
    provider,
    instance,
    onChange,
  }: {
    provider: string;
    instance?: string;
    onChange: (repos: { fullName: string }[]) => void;
  }) => (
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
                        ? `gitlab:${instance}/acme/widgets`
                        : 'acme/widgets',
                },
              ],
        )
      }
    >
      select-repo
    </button>
  ),
}));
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
vi.mock('../services/trackers', () => ({
  trackersService: {
    addToProject: vi.fn(),
    getAzureBoardsProjectForRepo: vi.fn(),
  },
}));
vi.mock('../services/gitProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/gitProvider')>();
  return {
    ...actual,
    githubAppService: {
      getStatus: vi.fn().mockResolvedValue({ configured: true }),
      listRepos: vi.fn().mockResolvedValue([]),
    },
    codecommitStatus: vi.fn().mockResolvedValue({ configured: true, region: 'eu-west-1' }),
  };
});
vi.mock('../services/sourceControl', async (importOriginal) => {
  // Keep the real auth-option metadata (SOURCE_CONTROL_AUTH_OPTIONS +
  // defaultAuthTypeFor — pure data, no side effects) that CreateProjectModal
  // reads on mount; mock only the network service.
  const actual = await importOriginal<typeof import('../services/sourceControl')>();
  return {
    ...actual,
    sourceControlService: {
      bind: vi.fn().mockResolvedValue({ ready: true, repositories: [] }),
    },
  };
});

import { CreateProjectModal } from './CreateProjectModal';
import { trackersService } from '../services/trackers';
import { projectsService } from '../services/projects';
import { sourceControlService } from '../services/sourceControl';
import { workflowsService } from '../services/workflows';
import { githubAppService } from '../services/gitProvider';
import { api, ApiError } from '../services/api';
import { useGitProviderStatus } from '../hooks/useGitProviderStatus';

describe('CreateProjectModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    oauthConnected = true;
    codecommitConfigured = true;
    vi.mocked(projectsService.create).mockResolvedValue({ id: 'p1' } as never);
    vi.mocked(projectsService.delete).mockResolvedValue(undefined as never);
    vi.mocked(sourceControlService.bind).mockResolvedValue({
      ready: true,
      repositories: [],
    });
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: true });
  });

  // The workflow catalog loads on mount; flush that promise inside act so the
  // resulting state updates don't warn after each test's assertions.
  const renderModal = async (ui: React.ReactElement) => {
    render(ui);
    await act(async () => {});
  };

  it('renders no project-type picker — v2 is the only creatable kind', async () => {
    await renderModal(<CreateProjectModal onClose={() => {}} onCreated={() => {}} />);
    expect(screen.queryByText('Project Type')).not.toBeInTheDocument();
    expect(screen.queryByText('Sprint lifecycle')).not.toBeInTheDocument();
    expect(screen.queryByText('AI-DLC v2 workflow')).not.toBeInTheDocument();
    // Step 1 goes straight to the git-provider choice.
    expect(screen.getByText('Git provider')).toBeInTheDocument();
  });

  it('is an accessible dialog with a labelled three-step progress list', async () => {
    const onClose = vi.fn();
    await renderModal(<CreateProjectModal onClose={onClose} onCreated={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: 'Create space' });
    const steps = within(dialog).getByRole('list', { name: 'Steps' });
    const items = within(steps).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Provider'),
      expect.stringContaining('Repositories'),
      expect.stringContaining('Details'),
    ]);
    expect(items[0]).toHaveAttribute('aria-current', 'step');
    expect(items[1]).not.toHaveAttribute('aria-current');

    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('shows a connected provider as a status line, never a Disconnect action', async () => {
    const user = userEvent.setup();
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    await user.click(screen.getByRole('radio', { name: /My GitHub OAuth identity/ }));
    expect(screen.getByText('GitHub connected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connect-github/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /disconnect/i })).not.toBeInTheDocument();
  });

  it('offers the connect action only while the caller is not connected', async () => {
    oauthConnected = false;
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: false });
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    expect(await screen.findByRole('button', { name: 'connect-github' })).toBeInTheDocument();
    expect(screen.queryByText('GitHub connected')).not.toBeInTheDocument();
  });

  it('labels the step-3 workflow panel "Workflow" without product jargon', async () => {
    const user = userEvent.setup();
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));

    expect(screen.getByRole('heading', { name: 'Space details' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Workflow' })).toBeInTheDocument();
    expect(screen.queryByText(/AI-DLC v2 settings/i)).not.toBeInTheDocument();
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Details');
    expect(screen.getByRole('textbox', { name: 'Space name' })).toHaveValue('widgets');
  });

  it('loads the workflow catalog on mount (no v2 opt-in needed)', async () => {
    await renderModal(<CreateProjectModal onClose={() => {}} onCreated={() => {}} />);
    expect(workflowsService.list).toHaveBeenCalledTimes(1);
  });

  it('always submits kind v2 with the selected workflow', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const onClose = vi.fn();
    await renderModal(
      <CreateProjectModal onClose={onClose} onCreated={onCreated} initialProvider="github" />,
    );

    // Step 1: provider preselected + connected → proceed.
    await user.click(screen.getByRole('button', { name: 'Next' }));
    // Step 2: pick a repo via the stubbed selector → proceed.
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    // Step 3: the canonical aidlc-v2 workflow is auto-selected once loaded.
    const createBtn = await screen.findByRole('button', { name: 'Create space' });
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
    const boards = { key: 'acme/3995b4a0-f3f1-44fb-ae30-8eea17888710', name: 'acme/Example' };
    vi.mocked(trackersService.getAzureBoardsProjectForRepo).mockResolvedValue({ boards });
    const user = userEvent.setup();
    await renderModal(<CreateProjectModal onClose={vi.fn()} onCreated={vi.fn()} />);
    // jsdom lacks the browser APIs used when opening a Radix Select.
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'Git provider' }));
    await user.click(screen.getByRole('option', { name: /Azure Repos/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(await screen.findByRole('checkbox', { name: /Enable Azure Boards issues/ }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Create space' }));

    expect(trackersService.getAzureBoardsProjectForRepo).toHaveBeenCalledWith(AZURE_REPO);
    expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
      'azure-devops': { authType: 'azure-devops-oauth', confirmDelegation: true },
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
        <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
      );
      await act(async () => {});
      await user.click(screen.getByRole('button', { name: 'Next' }));
      await user.click(screen.getByRole('button', { name: 'select-repo' }));
      await user.click(screen.getByRole('button', { name: 'Next' }));
      const field = await screen.findByLabelText('Description (optional)');
      expect(field).toHaveAttribute('maxlength', '500');
      if (description) await user.type(field, description);
      const createBtn = await screen.findByRole('button', { name: 'Create space' });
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

  it('shows the requested GitLab hostname even when it is absent from the registry', async () => {
    await renderModal(
      <CreateProjectModal
        onClose={() => {}}
        onCreated={() => {}}
        initialProvider="gitlab"
        initialInstance="retired.example.org"
      />,
    );
    expect(screen.getByRole('combobox', { name: 'GitLab instance' })).toHaveTextContent(
      'retired.example.org',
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
        await renderModal(
          <CreateProjectModal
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
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="gitlab" />,
    );
    // jsdom lacks the browser APIs used when opening a Radix Select.
    HTMLElement.prototype.hasPointerCapture = () => false;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(screen.getByRole('combobox', { name: 'GitLab instance' }));
    await user.click(screen.getByRole('option', { name: 'git.example.org' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    await user.click(screen.getByRole('checkbox', { name: /Enable GitLab issue integration/ }));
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

  it('requires explicit confirmation before delegating OAuth', async () => {
    const user = userEvent.setup();
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );

    // Step 1: switch from the default App path to OAuth delegation.
    await user.click(screen.getByRole('radio', { name: /My GitHub OAuth identity/ }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));

    const createButton = screen.getByRole('button', { name: 'Create space' });
    expect(createButton).toBeDisabled();
    await user.click(
      screen.getByRole('checkbox', {
        name: /I confirm that this space may use my connected identity/,
      }),
    );
    expect(createButton).toBeEnabled();
    await user.click(createButton);

    await waitFor(() =>
      expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
        github: { authType: 'github-oauth', confirmDelegation: true },
      }),
    );
  });

  it('lets an unconnected user create a space via the GitHub App path', async () => {
    oauthConnected = false;
    const user = userEvent.setup();
    const onCreated = vi.fn();
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={onCreated} initialProvider="github" />,
    );

    // App is configured, so Next is enabled despite connected=false.
    const nextButton = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(nextButton).toBeEnabled());
    await user.click(nextButton);
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const createBtn = await screen.findByRole('button', { name: 'Create space' });
    await waitFor(() => expect(createBtn).toBeEnabled());
    await user.click(createBtn);

    await waitFor(() =>
      expect(sourceControlService.bind).toHaveBeenCalledWith('p1', {
        github: { authType: 'github-app' },
      }),
    );
    expect(onCreated).toHaveBeenCalled();
  });

  it('explains a disabled Next next to the button on step 1', async () => {
    oauthConnected = false;
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: false });
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toBeDisabled());
    expect(next).toHaveAccessibleDescription('Connect GitHub to continue');
  });

  it('explains a disabled Next next to the button on step 2 until a repository is selected', async () => {
    const user = userEvent.setup();
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );
    const stepOneNext = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(stepOneNext).toBeEnabled());
    expect(stepOneNext).not.toHaveAttribute('aria-describedby');
    await user.click(stepOneNext);
    const stepTwoNext = screen.getByRole('button', { name: 'Next' });
    expect(stepTwoNext).toBeDisabled();
    expect(stepTwoNext).toHaveAccessibleDescription('Select at least one repository');
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    expect(stepTwoNext).toBeEnabled();
    expect(screen.queryByText('Select at least one repository')).not.toBeInTheDocument();
  });

  it('keeps step 2 and its selection on Escape or a click outside; Cancel still closes', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    await renderModal(
      <CreateProjectModal onClose={onClose} onCreated={() => {}} initialProvider="github" />,
    );
    const stepOneNext = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(stepOneNext).toBeEnabled());
    await user.click(stepOneNext);
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    const stepTwoNext = screen.getByRole('button', { name: 'Next' });
    expect(stepTwoNext).toBeEnabled();

    await user.keyboard('{Escape}');
    // The overlay sits outside the content: a pointer down there is an outside click.
    fireEvent.pointerDown(document.body);
    expect(onClose).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: 'Create space' });
    const steps = within(dialog).getAllByRole('listitem');
    expect(steps[1]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('blocks the App path and falls back to OAuth when the App is unconfigured', async () => {
    vi.mocked(githubAppService.getStatus).mockResolvedValue({ configured: false });
    oauthConnected = false;
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );

    // App option disabled; selection fell back to OAuth, which is not
    // connected — so Next stays disabled.
    await waitFor(() => expect(screen.getByRole('radio', { name: /GitHub App/ })).toBeDisabled());
    expect(screen.getByRole('radio', { name: /My GitHub OAuth identity/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('waits for GitHub App configuration before enabling Next even when OAuth is connected', async () => {
    let finishCheck!: (result: { configured: boolean }) => void;
    const appStatus = new Promise<{ configured: boolean }>((resolve) => {
      finishCheck = resolve;
    });
    vi.mocked(githubAppService.getStatus).mockReturnValueOnce(appStatus);
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="github" />,
    );

    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Checking GitHub App configuration…');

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
    await renderModal(
      <CreateProjectModal onClose={onClose} onCreated={onCreated} initialProvider="github" />,
    );

    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(await screen.findByRole('button', { name: 'Create space' }));

    // The project survives unbound; the launch guard blocks repository-backed
    // starts until an owner rebinds it in project settings.
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(projectsService.delete).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
  it('blocks Next and shows an admin message when CodeCommit is not configured', async () => {
    oauthConnected = false;
    codecommitConfigured = false;
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={() => {}} initialProvider="codecommit" />,
    );

    // No per-user IAM form; a platform admin must set up the connection first,
    // so Next stays blocked (same pattern as the GitHub App path).
    expect(screen.queryByRole('button', { name: 'verify-codecommit' })).not.toBeInTheDocument();
    expect(screen.getByText('CodeCommit is not set up yet.')).toBeInTheDocument();
    expect(screen.getByText(/Ask a platform admin to set up CodeCommit/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled());
  });

  it('creates a CodeCommit space via the platform connection, binding without a role', async () => {
    oauthConnected = false;
    codecommitConfigured = true;
    const user = userEvent.setup();
    const onCreated = vi.fn();
    await renderModal(
      <CreateProjectModal onClose={() => {}} onCreated={onCreated} initialProvider="codecommit" />,
    );

    // Connection configured by an admin → Next is enabled with no IAM form.
    const nextButton = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(nextButton).toBeEnabled());
    await user.click(nextButton);

    // Step 2 lists repositories through the generic path (ARN ids).
    await user.click(screen.getByRole('button', { name: 'select-repo' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    const createBtn = await screen.findByRole('button', { name: 'Create space' });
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
