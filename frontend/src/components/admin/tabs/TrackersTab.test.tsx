import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { TrackerProviderStatus } from '@/services/trackers';

vi.mock('../TrackerMigrationCard', () => ({
  TrackerMigrationCard: () => <div data-testid="tracker-migration-card" />,
}));

const getConfig = vi.fn();
vi.mock('@/services/gitProvider', () => ({
  githubAdminService: { getConfig: (...args: unknown[]) => getConfig(...args) },
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    githubAdminConfigQuery: () => ({
      ...actual.githubAdminConfigQuery(),
      queryFn: () => getConfig(),
    }),
  };
});

import { TrackersTab } from './TrackersTab';

const providers: TrackerProviderStatus[] = [
  { id: 'jira-cloud', label: 'Jira Cloud', instances: [], configured: false },
  { id: 'github-issues', label: 'GitHub Issues', instances: [], configured: false },
  { id: 'gitlab-issues', label: 'GitLab Issues', instances: [], configured: true },
];

const appConfig = (appConfigured: boolean) => ({
  oauthConfigured: false,
  appId: appConfigured ? '123' : null,
  privateKeySet: appConfigured,
  appConfigured,
});

const withJira = (configured: boolean) =>
  providers.map((provider) =>
    provider.id === 'jira-cloud' ? { ...provider, configured } : provider,
  );

const renderTrackersTab = (items = providers) =>
  render(
    <MemoryRouter>
      <TrackersTab providers={items} providersLoading={false} onProvidersChanged={vi.fn()} />
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  getConfig.mockResolvedValue(appConfig(false));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('admin TrackersTab', () => {
  it('keeps an unconfigured Jira collapsed and neutral, with its form one action away', async () => {
    const user = userEvent.setup();
    renderTrackersTab();

    expect(await screen.findByRole('button', { name: 'GitLab Issues' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.queryByLabelText('Client Secret')).not.toBeInTheDocument();

    const others = screen.getByRole('button', { name: 'Other trackers' });
    expect(others).toHaveAttribute('aria-expanded', 'false');
    await user.click(others);

    const jira = screen.getByRole('button', { name: 'Jira Cloud' });
    expect(jira).toHaveAttribute('aria-expanded', 'false');
    expect(jira.closest('[data-slot=disclosure]')).not.toHaveTextContent(
      /Setup incomplete|Needs attention/,
    );

    await user.click(jira);
    expect(screen.getByLabelText('Client ID')).toBeInTheDocument();
    expect(screen.getByLabelText('Client Secret')).toBeInTheDocument();
    expect(screen.getByTestId('tracker-migration-card')).toBeInTheDocument();
  });

  it('shows one empty state with one action when no tracker is set up', async () => {
    getConfig.mockResolvedValue(appConfig(false));
    renderTrackersTab(providers.map((provider) => ({ ...provider, configured: false })));

    expect(await screen.findByText('No issue tracker is set up yet')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Set up a code host' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Other trackers' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Client Secret')).not.toBeInTheDocument();
  });

  it('keeps configured Jira credentials summarized with rotation available', async () => {
    renderTrackersTab(withJira(true));

    expect(await screen.findByText('Credentials stored securely')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Rotate/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('Client ID')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Client Secret')).not.toBeInTheDocument();
  });

  it('warns beside the Jira callback URL during setup on a non-canonical hostname', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    renderTrackersTab();

    await user.click(await screen.findByRole('button', { name: 'Other trackers' }));
    await user.click(screen.getByRole('button', { name: 'Jira Cloud' }));

    expect(screen.getByText(/not this deployment.s canonical hostname/)).toBeVisible();
    expect(
      screen.getByText('https://aidlc.example.com/trackers/callback/jira-cloud'),
    ).toBeVisible();
  });

  it('shows no hostname warning for stored tracker credentials', async () => {
    vi.stubEnv('VITE_APP_ORIGIN', 'https://aidlc.example.com');
    renderTrackersTab(withJira(true));

    expect(await screen.findByText('Credentials stored securely')).toBeVisible();
    expect(screen.queryByText(/not this deployment.s canonical hostname/)).not.toBeInTheDocument();
  });

  it('derives GitHub Issues from the combined OAuth-or-App status and links each code host to Source Control', async () => {
    const user = userEvent.setup();
    getConfig.mockResolvedValue(appConfig(true));
    renderTrackersTab();

    const github = await screen.findByRole('button', { name: 'GitHub Issues' });
    expect(github).toHaveAttribute('aria-expanded', 'true');
    expect(github.closest('[data-slot=disclosure]')).toHaveTextContent('Configured');

    const links = screen.getAllByRole('link', { name: 'Manage in Source Control' });
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/admin?tab=source-control',
      '/admin?tab=source-control',
    ]);

    await user.click(screen.getByRole('button', { name: 'Other trackers' }));
    expect(screen.getByRole('button', { name: 'Jira Cloud' })).toBeInTheDocument();
  });

  it('offers Configure in Source Control for a code host without credentials', async () => {
    const user = userEvent.setup();
    renderTrackersTab();

    await user.click(await screen.findByRole('button', { name: 'Other trackers' }));
    await user.click(screen.getByRole('button', { name: 'GitHub Issues' }));

    expect(screen.getByRole('link', { name: 'Configure in Source Control' })).toHaveAttribute(
      'href',
      '/admin?tab=source-control',
    );
  });

  it('marks GitHub Issues unavailable with a Retry when the App status cannot be loaded', async () => {
    const user = userEvent.setup();
    getConfig.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(appConfig(true));
    renderTrackersTab();

    const github = await screen.findByRole('button', { name: 'GitHub Issues' });
    expect(github.closest('[data-slot=disclosure]')).toHaveTextContent('Status unavailable');

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'GitHub Issues' }).closest('[data-slot=disclosure]'),
      ).toHaveTextContent('Configured'),
    );
    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  it('does not ask for the GitHub App status when GitHub Issues is not offered', () => {
    renderTrackersTab(providers.filter((provider) => provider.id !== 'github-issues'));
    expect(getConfig).not.toHaveBeenCalled();
  });
});
