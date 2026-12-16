import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';

// The page is exercised with mocked services and stubbed heavy cards — these
// tests cover PlatformAdmin's OWN logic: tab rendering, URL <-> tab sync, and
// the provider-status plumbing into the Source Control / Trackers tabs.

vi.mock('@/components/admin/UserManagementCard', () => ({
  UserManagementCard: () => <div data-testid="user-management-card" />,
}));
vi.mock('@/components/admin/AgentCredentialsCard', () => ({
  AgentCredentialsCard: () => <div data-testid="agent-credentials-card" />,
}));
vi.mock('@/components/admin/AgentClisCard', () => ({
  AgentClisCard: () => <div data-testid="agent-clis-card" />,
}));
vi.mock('@/components/admin/AgentSandboxingCard', () => ({
  AgentSandboxingCard: () => <textarea aria-label="Sandbox JSON" />,
}));
vi.mock('@/components/admin/DefaultModelsCard', () => ({
  DefaultModelsCard: () => <div data-testid="default-models-card" />,
}));
vi.mock('@/components/admin/tabs/EnvironmentsTab', () => ({
  EnvironmentsTab: () => <div data-testid="environments-tab" />,
}));
vi.mock('@/components/admin/tabs/PackageRegistriesTab', () => ({
  PackageRegistriesTab: () => <div data-testid="package-registries-tab" />,
}));
vi.mock('@/components/admin/tabs/NotificationsTab', () => ({
  NotificationsTab: () => <div data-testid="notifications-tab" />,
}));
vi.mock('@/components/admin/GitHubSourceControlCard', () => ({
  GitHubSourceControlCard: ({ oauthConfigured }: { oauthConfigured: boolean }) => (
    <div data-testid="github-card" data-oauth-configured={String(oauthConfigured)} />
  ),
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

import PlatformAdmin from './PlatformAdmin';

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
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  listProviders.mockResolvedValue(PROVIDERS);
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

  it('shows the Users tab by default', async () => {
    renderAt();
    expect(await screen.findByTestId('user-management-card')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-credentials-card')).not.toBeInTheDocument();
  });

  it('opens the tab from the ?tab= query param', async () => {
    renderAt('/admin?tab=agents');
    expect(await screen.findByTestId('agent-credentials-card')).toBeInTheDocument();
    expect(screen.getByTestId('default-models-card')).toBeInTheDocument();
    expect(screen.queryByTestId('user-management-card')).not.toBeInTheDocument();
  });

  it('opens managed environments from the query parameter', async () => {
    renderAt('/admin?tab=environments');
    expect(await screen.findByTestId('environments-tab')).toBeInTheDocument();
  });

  it('offers the package registries as a tab beside Environments', async () => {
    const user = userEvent.setup();
    renderAt();
    await screen.findByTestId('user-management-card');
    expect(screen.queryByTestId('package-registries-tab')).not.toBeInTheDocument();

    const tabs = screen.getAllByRole('tab');
    expect(tabs.indexOf(screen.getByRole('tab', { name: 'Package registries' }))).toBe(
      tabs.indexOf(screen.getByRole('tab', { name: 'Environments' })) + 1,
    );

    await user.click(screen.getByRole('tab', { name: 'Package registries' }));

    expect(await screen.findByTestId('package-registries-tab')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Package registries' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByTestId('user-management-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('environments-tab')).not.toBeInTheDocument();
  });

  it('opens the package registries from the query parameter', async () => {
    // The link an environment shows when the catalogue is empty.
    renderAt('/admin?tab=package-registries');
    expect(await screen.findByTestId('package-registries-tab')).toBeInTheDocument();
    expect(screen.queryByTestId('user-management-card')).not.toBeInTheDocument();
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

  it('keeps sandbox edits when switching between General and Sandboxing', async () => {
    const user = userEvent.setup();
    renderAt('/admin?tab=agents');
    await user.click(screen.getByRole('tab', { name: 'Sandboxing' }));
    await user.type(screen.getByRole('textbox', { name: 'Sandbox JSON' }), 'draft');
    await user.click(screen.getByRole('tab', { name: 'General' }));
    await user.click(screen.getByRole('tab', { name: 'Sandboxing' }));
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
    const githubCard = await screen.findByTestId('github-card');
    // github-issues is configured in the mocked provider list.
    expect(githubCard).toHaveAttribute('data-oauth-configured', 'true');
    // GitLab and Bitbucket cards each render with their not-configured badge
    // (neither gitlab-issues nor bitbucket-issues is configured in the mock);
    // the CodeCommit card reads /codecommit/status, unmocked here, so it also
    // shows not-configured.
    expect(screen.getByText('GitLab')).toBeInTheDocument();
    expect(screen.getByText('Bitbucket')).toBeInTheDocument();
    expect(screen.getByText('AWS CodeCommit')).toBeInTheDocument();
    expect(screen.getByText('Azure Repos')).toBeInTheDocument();
    expect(screen.getAllByText('Not configured')).toHaveLength(4);
  });

  it('renders Jira and git-backed tracker rows on the Trackers tab', async () => {
    const user = userEvent.setup();
    renderAt();
    await user.click(screen.getByRole('tab', { name: 'Trackers' }));
    expect(await screen.findByText('Jira Cloud')).toBeInTheDocument();
    // Git-backed trackers appear as status rows pointing at Source Control.
    expect(screen.getByText('GitHub Issues')).toBeInTheDocument();
    expect(screen.getByText('GitLab Issues')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Configure in Source Control/ })).toHaveLength(2);
    expect(screen.getByTestId('tracker-migration-card')).toBeInTheDocument();
  });
});
