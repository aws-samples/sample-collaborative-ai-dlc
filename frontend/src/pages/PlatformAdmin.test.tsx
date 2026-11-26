import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import {
  MemoryRouter,
  Routes,
  Route,
  RouterProvider,
  createMemoryRouter,
  useLocation,
  useNavigate,
} from 'react-router';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';

// The page is exercised with mocked services and stubbed heavy cards — these
// tests cover PlatformAdmin's OWN logic: tab rendering, URL <-> tab sync, and
// the provider-status plumbing into the Source Control / Trackers tabs.

vi.mock('@/components/admin/UserManagementCard', () => ({
  UserManagementCard: () => <div data-testid="user-management-card" />,
}));
vi.mock('@/components/admin/BusinessRolesCard', () => ({
  BusinessRolesCard: () => <div data-testid="business-roles-card" />,
}));
vi.mock('@/components/admin/AgentCredentialsCard', () => ({
  AgentCredentialsCard: () => <div data-testid="agent-credentials-card" />,
}));
// Stands in for the real card's contract: an unsaved edit guards the tab and
// sub-tab switch (the panel unmounts when hidden).
vi.mock('@/components/admin/AgentSandboxingCard', async () => {
  const { useState } = await import('react');
  const { useUnsavedChangesGuard } = await import('@/components/UnsavedChangesGuard');
  return {
    AgentSandboxingCard: function SandboxStub() {
      const [value, setValue] = useState('');
      useUnsavedChangesGuard(value !== '', { guardSearchParams: ['tab', 'subtab'] });
      return (
        <textarea
          aria-label="Sandbox JSON"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      );
    },
  };
});
vi.mock('@/components/admin/DefaultModelsCard', () => ({
  DefaultModelsCard: () => <div data-testid="default-models-card" />,
}));
const getAgentSettings = vi.fn();
vi.mock('@/services/agents', () => ({
  agentsService: {
    getSettings: (...a: unknown[]) => getAgentSettings(...a),
    updateSettings: vi.fn(),
    verifyMcpServers: vi.fn(),
  },
}));
vi.mock('@/components/admin/tabs/EnvironmentsTab', () => ({
  EnvironmentsTab: ({
    activeTab,
    onTabChange,
  }: {
    activeTab: string;
    onTabChange: (value: string) => void;
  }) => (
    <div data-testid="environments-tab" data-active-tab={activeTab}>
      <button type="button" onClick={() => onTabChange('tools')}>
        Open tools
      </button>
    </div>
  ),
}));
vi.mock('@/components/admin/tabs/NotificationsTab', () => ({
  NotificationsTab: () => <div data-testid="notifications-tab" />,
}));
vi.mock('@/components/admin/GitHubSourceControlCard', () => ({
  GitHubSourceControlCard: () => <div data-testid="github-app-method" />,
}));
vi.mock('@/services/gitProvider', () => ({
  githubAdminService: {
    getConfig: vi.fn().mockResolvedValue({
      oauthConfigured: true,
      appId: null,
      privateKeySet: false,
      appConfigured: false,
      appIdentity: null,
    }),
  },
}));
vi.mock('@/services/codecommit', () => ({
  codecommitAdminService: {
    getConfig: vi.fn().mockResolvedValue({
      principals: [],
      externalId: 'aidlc:test',
      trustPolicy: {},
      permissionsPolicy: {},
      regions: ['eu-west-1'],
      roleArn: null,
      region: null,
    }),
  },
}));
vi.mock('@/components/admin/TrackerMigrationCard', () => ({
  TrackerMigrationCard: () => <div data-testid="tracker-migration-card" />,
}));

const listProviders = vi.fn();
vi.mock('@/services/trackers', () => ({
  trackersService: {
    listProviders: (...a: unknown[]) => listProviders(...a),
    setOAuthConfig: vi.fn(),
  },
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  const { githubAdminService } = await import('@/services/gitProvider');
  const { codecommitAdminService } = await import('@/services/codecommit');
  return {
    ...actual,
    agentsSettingsQuery: () => ({
      ...actual.agentsSettingsQuery(),
      queryFn: () => getAgentSettings(),
    }),
    trackerProvidersQuery: () => ({
      ...actual.trackerProvidersQuery(),
      queryFn: () => listProviders(),
    }),
    githubAdminConfigQuery: () => ({
      ...actual.githubAdminConfigQuery(),
      queryFn: () => githubAdminService.getConfig(),
    }),
    codecommitAdminConfigQuery: () => ({
      ...actual.codecommitAdminConfigQuery(),
      queryFn: () => codecommitAdminService.getConfig(),
    }),
  };
});

import PlatformAdmin from './PlatformAdmin';

function LocationControls() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="current-location">{location.pathname + location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>
        Back in history
      </button>
    </>
  );
}

const PROVIDERS = [
  { id: 'github-issues', label: 'GitHub Issues', instances: ['public'], configured: true },
  { id: 'gitlab-issues', label: 'GitLab Issues', instances: ['public'], configured: false },
  { id: 'jira-cloud', label: 'Jira Cloud', instances: ['cloud'], configured: false },
];

const renderAt = (initialEntry = '/admin') =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/admin" element={<PlatformAdmin />} />
      </Routes>
      <LocationControls />
    </MemoryRouter>,
  );

// Each tab is its own lazy chunk; importing them up front keeps the first
// test's dynamic import from racing the findBy timeout on a loaded machine.
beforeAll(async () => {
  await Promise.all([
    import('@/components/admin/UserManagementCard'),
    import('@/components/admin/tabs/AgentsTab'),
    import('@/components/admin/tabs/EnvironmentsTab'),
    import('@/components/admin/AidlcReleasesTab'),
    import('@/components/admin/tabs/SourceControlTab'),
    import('@/components/admin/tabs/TrackersTab'),
  ]);
});

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView ??= vi.fn();
  listProviders.mockResolvedValue(PROVIDERS);
  getAgentSettings.mockResolvedValue({
    bedrockBearerTokenSet: false,
    kiroApiKeySet: false,
    customMcpServers: '{}',
  });
});

describe('PlatformAdmin', () => {
  it('renders the header and all five tabs', async () => {
    renderAt();
    expect(screen.getByRole('heading', { name: 'Platform Admin' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Users' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Agents' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Environments' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Source Control' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Trackers' })).toBeInTheDocument();
    // Let the async provider load settle inside act().
    await screen.findByTestId('user-management-card');
  });

  it('shows the deployment chip in the header on every tab, not only Source Control and Trackers', async () => {
    vi.stubEnv('VITE_ENVIRONMENT', 'staging');
    vi.stubEnv('VITE_AWS_REGION', 'us-east-1');
    renderAt('/admin?tab=users');
    await screen.findByTestId('user-management-card');
    expect(screen.getByText('staging · us-east-1')).toBeInTheDocument();
    renderAt('/admin?tab=agents');
    await screen.findByTestId('agent-credentials-card');
    expect(screen.getAllByText('staging · us-east-1')).toHaveLength(2);
    vi.unstubAllEnvs();
  });

  it('shows the Users tab by default', async () => {
    renderAt();
    expect(await screen.findByTestId('user-management-card')).toBeInTheDocument();
    // The business role mappings sit under the user list on the same tab.
    expect(screen.getByTestId('business-roles-card')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-credentials-card')).not.toBeInTheDocument();
  });

  it('opens the tab from the ?tab= query param', async () => {
    renderAt('/admin?tab=agents');
    expect(await screen.findByTestId('agent-credentials-card')).toBeInTheDocument();
    expect(screen.getByTestId('default-models-card')).toBeInTheDocument();
    expect(screen.queryByTestId('user-management-card')).not.toBeInTheDocument();
  });

  it('shows a retry action when provider status cannot be loaded', async () => {
    const user = userEvent.setup();
    listProviders.mockRejectedValueOnce(new Error('temporary failure'));
    renderAt('/admin?tab=source-control');

    // The failure is reported above the tab; the tab itself stays usable.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Code host statuses could not be loaded',
    );
    expect(screen.getByRole('heading', { name: 'Repository access' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'GitHub OAuth app' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('progressively discloses secondary Agent settings', async () => {
    const user = userEvent.setup();
    renderAt('/admin?tab=agents');
    await screen.findByTestId('agent-credentials-card');

    const disclosure = await screen.findByRole('button', { name: 'Advanced agent settings' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Graph enrichment' })).toBeNull();
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Graph enrichment' })).toBeInTheDocument();
    expect(getAgentSettings).toHaveBeenCalledTimes(1);
  });

  it('deep-links to Sandboxing and restores nested tabs with browser history', async () => {
    const user = userEvent.setup();
    renderAt('/admin?tab=agents&subtab=sandboxing');
    expect(await screen.findByRole('textbox', { name: 'Sandbox JSON' })).toBeInTheDocument();
    expect(screen.getByTestId('current-location')).toHaveTextContent(
      '/admin?tab=agents&subtab=sandboxing',
    );

    await user.click(screen.getByRole('tab', { name: 'General' }));
    expect(screen.getByTestId('current-location')).toHaveTextContent('/admin?tab=agents');
    await user.click(screen.getByRole('button', { name: 'Back in history' }));
    expect(await screen.findByRole('textbox', { name: 'Sandbox JSON' })).toBeInTheDocument();
  });

  it('opens managed environments from the query parameter', async () => {
    renderAt('/admin?tab=environments');
    expect(await screen.findByTestId('environments-tab')).toBeInTheDocument();
  });

  it('offers the notification settings as a tab of their own', async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByTestId('user-management-card');
    expect(screen.queryByTestId('notifications-tab')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Notifications' }));

    expect(await screen.findByTestId('notifications-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('user-management-card')).not.toBeInTheDocument();
  });

  it('opens the notification settings from the query parameter', async () => {
    renderAt('/admin?tab=notifications');
    expect(await screen.findByTestId('notifications-tab')).toBeInTheDocument();
  });

  it('records nested environment navigation', async () => {
    const user = userEvent.setup();
    renderAt('/admin?tab=environments');
    const environmentTab = await screen.findByTestId('environments-tab');
    expect(environmentTab).toHaveAttribute('data-active-tab', 'environments');
    await user.click(screen.getByRole('button', { name: 'Open tools' }));
    expect(environmentTab).toHaveAttribute('data-active-tab', 'tools');
    expect(screen.getByTestId('current-location')).toHaveTextContent(
      '/admin?tab=environments&subtab=tools',
    );
  });

  it('opens Tools from the nested query parameter', async () => {
    const user = userEvent.setup();
    renderAt('/admin?tab=environments&subtab=tools');
    expect(await screen.findByTestId('environments-tab')).toHaveAttribute(
      'data-active-tab',
      'tools',
    );
    expect(screen.getByTestId('current-location')).toHaveTextContent(
      '/admin?tab=environments&subtab=tools',
    );

    await user.click(screen.getByRole('button', { name: 'Open tools' }));
    expect(screen.getByTestId('current-location')).toHaveTextContent(
      '/admin?tab=environments&subtab=tools',
    );
  });

  it('keeps sandbox edits when switching between General and Sandboxing', async () => {
    const user = userEvent.setup();
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <UnsavedChangesGuard>
              <Routes>
                <Route path="/admin" element={<PlatformAdmin />} />
              </Routes>
            </UnsavedChangesGuard>
          ),
        },
      ],
      { initialEntries: ['/admin?tab=agents'] },
    );
    render(<RouterProvider router={router} />);
    await user.click(await screen.findByRole('tab', { name: 'Sandboxing' }));
    await user.type(await screen.findByRole('textbox', { name: 'Sandbox JSON' }), 'draft');
    // The hidden panel is not kept mounted: the unsaved edit asks first.
    await user.click(screen.getByRole('tab', { name: 'General' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(router.state.location.search).toBe('?tab=agents&subtab=sandboxing');
    expect(screen.getByRole('textbox', { name: 'Sandbox JSON' })).toHaveValue('draft');
  });

  it('falls back to Users for an unknown ?tab= value', async () => {
    renderAt('/admin?tab=nonsense');
    expect(await screen.findByTestId('user-management-card')).toBeInTheDocument();
  });

  it('switches tabs on click and passes provider status to the Source Control tab', async () => {
    const user = userEvent.setup();
    renderAt();
    await user.click(screen.getByRole('tab', { name: 'Source Control' }));
    // github-issues is configured in the mocked provider list: open first.
    expect(await screen.findByRole('button', { name: 'GitHub OAuth app' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    // Bitbucket returned no status: collapsed, honest, never "not configured".
    expect(
      screen
        .getByRole('button', { name: 'Bitbucket OAuth app' })
        .closest('[data-slot="disclosure-header"]'),
    ).toHaveTextContent('Status unavailable');
    // GitLab reported no stored configuration; GitHub App and CodeCommit are
    // unused too: grouped under one collapsed disclosure.
    expect(screen.getByRole('button', { name: 'Other code hosts and methods' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.queryByText('Not configured')).not.toBeInTheDocument();
  });

  it('switches platform sections from the mobile picker, replacing the history entry', async () => {
    const user = userEvent.setup();
    renderAt('/admin');
    await screen.findByTestId('user-management-card');

    const picker = screen.getByRole('combobox', { name: 'Platform settings section' });
    picker.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('source');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: 'Repository access' })).toBeInTheDocument();
    expect(screen.getByTestId('current-location')).toHaveTextContent('/admin?tab=source-control');

    picker.focus();
    await user.keyboard('{Enter}');
    await user.keyboard('trackers');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('GitHub Issues')).toBeInTheDocument();
    // Each section replaced the entry, so there is no earlier section to go back to.
    await user.click(screen.getByRole('button', { name: 'Back in history' }));
    expect(screen.getByTestId('current-location')).toHaveTextContent('/admin?tab=trackers');
  });

  it('renders Jira and git-backed tracker rows on the Trackers tab', async () => {
    const user = userEvent.setup();
    renderAt();
    await user.click(screen.getByRole('tab', { name: 'Trackers' }));
    expect(await screen.findByText('GitHub Issues')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Manage in Source Control' })).toHaveAttribute(
      'href',
      '/admin?tab=source-control',
    );
    await user.click(screen.getByRole('button', { name: 'Other trackers' }));
    expect(screen.getByText('Jira Cloud')).toBeInTheDocument();
    expect(screen.getByText('GitLab Issues')).toBeInTheDocument();
    expect(screen.getByTestId('tracker-migration-card')).toBeInTheDocument();
  });

  it('warms a tab on trigger hover: its first-paint and secondary reads at intent priority', async () => {
    const prefetchScheduler = await import('@/lib/prefetch');
    const prefetch = vi
      .spyOn(prefetchScheduler, 'prefetchQuery')
      .mockImplementation(() => undefined);
    try {
      renderAt();
      await screen.findByTestId('user-management-card');
      prefetch.mockClear();
      await userEvent.hover(screen.getByRole('tab', { name: 'Trackers' }));
      expect(prefetch.mock.calls.map(([query, options]) => [query.queryKey, options])).toEqual([
        [['trackers', 'providers'], { priority: 'intent' }],
        [['admin', 'tracker-migration'], { priority: 'intent' }],
        [['admin', 'git', 'github'], { priority: 'intent' }],
      ]);
    } finally {
      prefetch.mockRestore();
    }
  });
});
