import { act, fireEvent, render as renderComponent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { ApiError } from '@/services/api';
import { trackersService } from '@/services/trackers';
import type { Project, TrackerBinding } from '@/services/projects';
import type { ProjectSourceControlStatus } from '@/services/sourceControl';

// The tab reads tracker connections + operator OAuth-app config on mount. Stub
// both to empty so the component renders without network access — this test is
// only about whether the "Add <git tracker>" CTA appears for a given provider.
const listConnections = vi.hoisted(() => vi.fn());
vi.mock('@/services/trackers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/trackers')>();
  return {
    ...actual,
    trackersService: {
      listConnections: (...args: unknown[]) => listConnections(...args),
      addToProject: vi.fn(),
      removeFromProject: vi.fn(),
      getAuthUrl: vi.fn(),
      listExternalProjects: vi.fn(),
      listAvailableAzureBoardsProjects: vi.fn(),
    },
  };
});

vi.mock('@/hooks/useTrackerProviders', () => ({
  useTrackerProviders: () => ({ providers: [] }),
}));

const getSourceControlStatus = vi.hoisted(() => vi.fn());
vi.mock('@/services/sourceControl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/sourceControl')>();
  return {
    ...actual,
    sourceControlService: {
      ...actual.sourceControlService,
      getStatus: (...args: unknown[]) => getSourceControlStatus(...args),
    },
  };
});

import { TrackersTab } from './TrackersTab';

function CurrentLocation() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

const render = (ui: ReactElement, entry = '/space/project-1/settings?tab=trackers') =>
  renderComponent(
    <MemoryRouter initialEntries={[entry]}>
      {ui}
      <CurrentLocation />
    </MemoryRouter>,
  );

const makeProject = (overrides: Partial<Project>): Project =>
  ({
    id: 'project-1',
    gitRepo: 'acme/api',
    trackers: [],
    ...overrides,
  }) as Project;

const makeTracker = (overrides: Partial<TrackerBinding>): TrackerBinding => ({
  id: 'tracker-1',
  provider: 'github-issues',
  instance: null,
  externalProjectKey: 'acme/api',
  displayName: 'acme/api',
  createdAt: null,
  createdBy: null,
  ...overrides,
});

const sourceControlStatus = (
  authType: 'github-app' | 'github-oauth' | 'gitlab-oauth' | 'gitlab-platform',
): ProjectSourceControlStatus => ({
  ready: true,
  repositories: [
    {
      provider: authType.startsWith('github') ? 'github' : 'gitlab',
      repo: 'acme/api',
      authType,
      status: 'active',
      invalidReason: null,
      capabilities: { repositoryWrite: true },
      verifiedAt: null,
      updatedAt: null,
    },
  ],
});

beforeEach(() => {
  sessionStorage.clear();
  listConnections.mockReset().mockResolvedValue([]);
  getSourceControlStatus.mockReset().mockResolvedValue({ ready: false, repositories: [] });
  vi.mocked(trackersService.listExternalProjects).mockReset().mockResolvedValue([]);
  vi.mocked(trackersService.getAuthUrl).mockReset();
});

describe('TrackersTab — adding Jira projects', () => {
  it.each(['close', 'cancel', 'escape', 'unmount'])(
    'cancels the pending OAuth redirect when the user chooses to %s',
    async (action) => {
      listConnections.mockResolvedValue([{ provider: 'jira-cloud', instance: 'cloud' }]);
      vi.mocked(trackersService.listExternalProjects).mockRejectedValue(
        new ApiError(401, 'Jira account authorization required', {
          reconnect: true,
        }),
      );
      let resolveAuth!: (value: { url: string }) => void;
      vi.mocked(trackersService.getAuthUrl).mockReturnValue(
        new Promise((resolve) => {
          resolveAuth = resolve;
        }),
      );
      const view = render(
        <TrackersTab project={makeProject({ trackers: [] })} canEdit reload={vi.fn()} />,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Add Jira project' }));
      await screen.findByText('Connecting to Jira…');
      const originalUrl = window.location.href;
      if (action === 'unmount') {
        view.unmount();
      } else {
        if (action === 'close' || action === 'cancel') {
          fireEvent.click(
            screen.getByRole('button', {
              name: action === 'close' ? 'Close' : 'Cancel',
            }),
          );
        } else fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      }
      try {
        // A hash change exposes navigation in jsdom without an external page load.
        await act(async () =>
          resolveAuth({ url: `${originalUrl.split('#')[0]}#stale-jira-oauth` }),
        );
        expect(window.location.href).toBe(originalUrl);
        expect(sessionStorage.getItem('oauth_return_to')).toBeNull();
      } finally {
        window.history.replaceState(null, '', originalUrl);
      }
    },
  );

  it('starts authorization automatically for an old account in a new space', async () => {
    listConnections.mockResolvedValue([{ provider: 'jira-cloud', instance: 'cloud' }]);
    vi.mocked(trackersService.listExternalProjects).mockRejectedValue(
      new ApiError(401, 'Jira account authorization required', {
        reconnect: true,
      }),
    );
    // Keep the redirect on this page so jsdom does not need external navigation.
    vi.mocked(trackersService.getAuthUrl).mockResolvedValue({
      url: window.location.href,
    });
    render(<TrackersTab project={makeProject({ trackers: [] })} canEdit reload={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add Jira project' }));
    await screen.findByText('Connecting to Jira…');
    await waitFor(() =>
      expect(sessionStorage.getItem('oauth_return_to')).toBe(
        '/space/project-1/settings?tab=trackers&addJiraProject=1',
      ),
    );
    expect(trackersService.getAuthUrl).toHaveBeenCalledExactlyOnceWith('jira-cloud');
    expect(screen.queryByRole('button', { name: /Reconnect/ })).not.toBeInTheDocument();
  });

  it('automatically reopens the picker after authorization and consumes the return flag', async () => {
    vi.mocked(trackersService.listExternalProjects).mockResolvedValue([
      { key: 'CAREER', name: 'Career Compass' },
    ]);
    render(
      <TrackersTab project={makeProject({ trackers: [] })} canEdit reload={vi.fn()} />,
      '/space/project-1/settings?tab=trackers&addJiraProject=1',
    );
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(await screen.findByText('Career Compass')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(
        /^\/space\/project-1\/settings\?tab=trackers$/,
      ),
    );
    expect(trackersService.getAuthUrl).not.toHaveBeenCalled();
  });

  it('shows a persistent authorization error after returning instead of redirecting in a loop', async () => {
    vi.mocked(trackersService.listExternalProjects).mockRejectedValue(
      new ApiError(401, 'Jira authorization still unavailable', {
        reconnect: true,
      }),
    );
    render(
      <TrackersTab project={makeProject({ trackers: [] })} canEdit reload={vi.fn()} />,
      '/space/project-1/settings?tab=trackers&addJiraProject=1',
    );
    expect(await screen.findByText('Jira authorization still unavailable')).toBeInTheDocument();
    expect(trackersService.getAuthUrl).not.toHaveBeenCalled();
  });

  it('does not automatically open the picker for a read-only member', async () => {
    render(
      <TrackersTab project={makeProject({ trackers: [] })} canEdit={false} reload={vi.fn()} />,
      '/space/project-1/settings?tab=trackers&addJiraProject=1',
    );
    await waitFor(() => expect(listConnections).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trackersService.listExternalProjects).not.toHaveBeenCalled();
  });
});

describe('TrackersTab — git tracker CTA', () => {
  it('offers eligible, unbound Azure Boards projects from attached repositories', async () => {
    vi.mocked(trackersService.listAvailableAzureBoardsProjects).mockResolvedValue([
      { key: 'acme/existing', name: 'acme/Existing' },
      { key: 'acme/new', name: 'acme/New' },
    ]);
    const project = makeProject({
      gitProvider: 'github',
      repos: [
        {
          provider: 'azure-devops',
          url: 'azure-devops:acme/New/repo',
          role: 'secondary',
          detectedStack: '',
          addedAt: '',
        },
      ],
      trackers: [
        makeTracker({
          provider: 'azure-boards',
          externalProjectKey: 'acme/existing',
        }),
      ],
    });
    render(<TrackersTab project={project} canEdit reload={vi.fn()} />);
    const addBoards = await screen.findByRole('button', { name: 'Add Azure Boards' });
    expect(addBoards.parentElement).toHaveTextContent(
      'Start sprints from Azure Boards on acme/New',
    );
    fireEvent.click(addBoards);
    await waitFor(() =>
      expect(trackersService.addToProject).toHaveBeenCalledWith(project.id, {
        provider: 'azure-boards',
        instance: 'public',
        externalProjectKey: 'acme/new',
      }),
    );
  });

  it('links to Source Control when discovery finds no Azure Boards project', async () => {
    vi.mocked(trackersService.listAvailableAzureBoardsProjects).mockResolvedValue([]);
    const project = makeProject({
      gitProvider: 'azure-devops',
      gitRepo: 'azure-devops:acme/Project/repo',
    });
    render(<TrackersTab project={project} canEdit reload={vi.fn()} />);

    expect(await screen.findByRole('link', { name: 'Source Control' })).toHaveAttribute(
      'href',
      '/space/project-1/settings?tab=source-control',
    );
    expect(screen.queryByRole('button', { name: /^Add Azure Boards/ })).not.toBeInTheDocument();
  });

  // Bitbucket is code-host-only: there is no bitbucket-issues tracker provider,
  // so offering "Add Bitbucket" would 400 with "Unknown or missing provider".
  // Guard against a regression that re-adds Bitbucket to the CTA.
  it('does NOT offer an "Add" git-tracker CTA for a Bitbucket project', async () => {
    render(
      <TrackersTab project={makeProject({ gitProvider: 'bitbucket' })} canEdit reload={vi.fn()} />,
    );

    // Let the mount effect (listConnections) settle.
    expect(await screen.findByText('Trackers')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Add /i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Start sprints from/i)).not.toBeInTheDocument();
  });

  it.each([
    ['github', 'GitHub Issues'],
    ['gitlab', 'GitLab Issues'],
  ] as const)(
    'offers the issues tracker for the primary %s repository',
    async (gitProvider, name) => {
      render(<TrackersTab project={makeProject({ gitProvider })} canEdit reload={vi.fn()} />);

      const addIssues = await screen.findByRole('button', { name: `Add ${name}` });
      expect(addIssues.parentElement).toHaveTextContent(`Start sprints from ${name} on acme/api`);
      fireEvent.click(addIssues);
      await waitFor(() =>
        expect(trackersService.addToProject).toHaveBeenCalledWith('project-1', {
          provider: `${gitProvider}-issues`,
          instance: 'public',
          externalProjectKey: 'acme/api',
          displayName: 'acme/api',
        }),
      );
    },
  );
});

describe('TrackersTab — tracker reconnection', () => {
  it('hides OAuth reconnection for a tracker backed by a GitHub App binding', async () => {
    getSourceControlStatus.mockResolvedValue(sourceControlStatus('github-app'));

    render(
      <TrackersTab
        project={makeProject({ trackers: [makeTracker({})] })}
        canEdit
        reload={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getSourceControlStatus).toHaveBeenCalledWith('project-1');
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  it.each([
    ['a read-only GitHub Issues binding', makeProject({ trackers: [makeTracker({})] }), false],
    ['a tracker-free project', makeProject({ trackers: [] }), true],
    [
      'a legacy GitHub Issues binding',
      makeProject({ trackers: [makeTracker({ id: 'legacy-github' })] }),
      true,
    ],
    [
      'a read-only GitLab Issues binding',
      makeProject({
        gitProvider: 'gitlab',
        trackers: [makeTracker({ provider: 'gitlab-issues' })],
      }),
      false,
    ],
    [
      'a Jira binding',
      makeProject({
        trackers: [makeTracker({ provider: 'jira-cloud', externalProjectKey: 'AIDLC' })],
      }),
      true,
    ],
  ] as const)('does not load source-control status for %s', async (_, project, canEdit) => {
    render(<TrackersTab project={project} canEdit={canEdit} reload={vi.fn()} />);

    await waitFor(() => {
      expect(listConnections).toHaveBeenCalledOnce();
    });
    expect(getSourceControlStatus).not.toHaveBeenCalled();
  });

  it.each([
    ['GitHub OAuth', 'github', 'github-issues', 'github-oauth'],
    ['GitLab OAuth', 'gitlab', 'gitlab-issues', 'gitlab-oauth'],
  ] as const)(
    'offers reconnection for a tracker backed by %s',
    async (_, provider, tracker, auth) => {
      getSourceControlStatus.mockResolvedValue(sourceControlStatus(auth));

      render(
        <TrackersTab
          project={makeProject({
            gitProvider: provider,
            trackers: [makeTracker({ provider: tracker })],
          })}
          canEdit
          reload={vi.fn()}
        />,
      );

      expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    },
  );

  it('hides OAuth reconnection for a tracker backed by a GitLab platform identity binding', async () => {
    // #1210: GitLab Issues calls go through the space binding, so they run as
    // the platform identity; there is no member OAuth identity to reconnect.
    getSourceControlStatus.mockResolvedValue(sourceControlStatus('gitlab-platform'));

    render(
      <TrackersTab
        project={makeProject({
          gitProvider: 'gitlab',
          trackers: [makeTracker({ provider: 'gitlab-issues' })],
        })}
        canEdit
        reload={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(getSourceControlStatus).toHaveBeenCalledWith('project-1');
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  it('keeps reconnection available for Jira trackers', async () => {
    render(
      <TrackersTab
        project={makeProject({
          trackers: [
            makeTracker({
              provider: 'jira-cloud',
              externalProjectKey: 'AIDLC',
              displayName: 'AI-DLC',
            }),
          ],
        })}
        canEdit
        reload={vi.fn()}
      />,
    );

    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
  });

  it('keeps reconnection available when binding status cannot be loaded', async () => {
    getSourceControlStatus.mockRejectedValue(new Error('status unavailable'));

    render(
      <TrackersTab
        project={makeProject({ trackers: [makeTracker({})] })}
        canEdit
        reload={vi.fn()}
      />,
    );

    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
  });
});

describe('TrackersTab — shared Jira binding', () => {
  const jiraProject = () =>
    makeProject({
      trackers: [
        makeTracker({
          id: 'jira-binding',
          provider: 'jira-cloud',
          externalProjectKey: 'ENG',
          externalProjectId: '10000',
          displayName: 'Engineering',
          status: 'active',
          connectionUserId: 'another-admin',
          cloudId: 'site-1',
        }),
      ],
    });

  it('shows the shared binding to another admin without asking them to connect', async () => {
    render(<TrackersTab project={jiraProject()} canEdit reload={vi.fn()} />);
    expect(await screen.findByText('Shared with all space members')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Jira Cloud' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Jira project' })).toBeInTheDocument();
  });

  it('reconnects the same binding after explicit consent and limits selection to its project', async () => {
    vi.mocked(trackersService.listExternalProjects).mockResolvedValue([
      { id: '10000', key: 'RENAMED', name: 'Engineering' },
      { id: '20000', key: 'OTHER', name: 'Other project' },
    ]);
    const reload = vi.fn();
    render(<TrackersTab project={jiraProject()} canEdit reload={reload} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
    const radio = await screen.findByRole('radio', { name: /Engineering/ });
    expect(screen.queryByRole('radio', { name: /Other project/ })).not.toBeInTheDocument();
    fireEvent.click(radio);
    const dialog = screen.getByRole('dialog');
    const { within } = await import('@testing-library/react');
    const save = within(dialog).getByRole('button', { name: 'Reconnect' });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(save);
    await waitFor(() =>
      expect(trackersService.addToProject).toHaveBeenCalledWith('project-1', {
        bindingId: 'jira-binding',
        provider: 'jira-cloud',
        instance: 'cloud',
        externalProjectKey: 'RENAMED',
        displayName: 'Engineering',
        confirmDelegation: true,
      }),
    );
    expect(reload).toHaveBeenCalled();
  });

  it('restores the binding to reconnect after OAuth', async () => {
    vi.mocked(trackersService.listExternalProjects).mockResolvedValue([
      { id: '10000', key: 'ENG', name: 'Engineering' },
    ]);
    render(
      <TrackersTab project={jiraProject()} canEdit reload={vi.fn()} />,
      '/space/project-1/settings?tab=trackers&reconnectJiraBinding=jira-binding',
    );
    expect(
      await screen.findByRole('dialog', { name: 'Reconnect Jira project' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('radio', { name: /Engineering/ })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(
      /^\/space\/project-1\/settings\?tab=trackers$/,
    );
  });
});
