import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';

// Admin tabs against the real services and query cache, with only the API
// client mocked: a return to a tab within the freshness window renders its
// values in the first frame with no request; after it, the values stay on
// screen while one background read refreshes them; a background refresh never
// overwrites an unsaved draft; slow sections never hold back the others.

const routes = new Map<string, () => Promise<unknown>>();
const get = vi.fn((path: string) => {
  const answer = routes.get(path);
  return answer ? answer() : Promise.reject(new Error(`Unexpected GET ${path}`));
});
vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return {
    ...actual,
    api: { ...actual.api, get: (path: string) => get(path), put: vi.fn(), post: vi.fn() },
  };
});
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { username: 'admin' } }),
}));
vi.mock('@/components/admin/AgentCredentialsCard', () => ({
  AgentCredentialsCard: () => <div data-testid="agent-credentials-card" />,
}));
vi.mock('@/components/admin/DefaultModelsCard', () => ({
  DefaultModelsCard: () => <div data-testid="default-models-card" />,
}));

import { queryClient } from '@/lib/queryClient';
import { setQueryClock } from '@/test/query';
import { qk } from '@/lib/queryKeys';
import { UserManagementCard } from './UserManagementCard';
import { AgentGeneralSettings } from './AgentGeneralSettings';
import { AidlcReleasesTab } from './AidlcReleasesTab';
import { SourceControlPanel } from './tabs/SourceControlTab';

let clock = 1_000_000;
const calls = (path: string) => get.mock.calls.filter(([p]) => p === path).length;
const reply = (path: string, value: unknown) => routes.set(path, () => Promise.resolve(value));
const inRouter = (ui: React.ReactElement) => <MemoryRouter>{ui}</MemoryRouter>;

const adminUser = (username: string, displayName: string) => ({
  userId: username,
  username,
  email: `${username}@example.com`,
  displayName,
  enabled: true,
  status: 'CONFIRMED',
  platformAdmin: false,
  identitySource: 'cognito',
  mappedRoles: [],
  roleManagedExternally: false,
  accessGranted: true,
});

const SETTINGS = { bedrockBearerTokenSet: false, kiroApiKeySet: false, customMcpServers: '{}' };

beforeEach(() => {
  clock = 1_000_000;
  setQueryClock(() => clock);
  queryClient.clear();
  routes.clear();
  get.mockClear();
  Element.prototype.scrollIntoView ??= vi.fn();
});

afterEach(() => {
  queryClient.clear();
  setQueryClock();
});

describe('admin settings read through the query cache', () => {
  it('renders a returning tab from the cache in the first frame without a request', async () => {
    reply('/admin/users', [adminUser('ada', 'Ada Lovelace')]);
    const first = render(<UserManagementCard />);
    expect(screen.getByRole('status', { name: 'Loading users' })).toBeInTheDocument();
    expect(await screen.findByText('Ada Lovelace')).toBeInTheDocument();
    first.unmount();

    clock += 10_000;
    render(<UserManagementCard />);
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await act(async () => {});
    expect(calls('/admin/users')).toBe(1);
  });

  it('keeps stale values on screen while one background read refreshes them', async () => {
    reply('/admin/users', [adminUser('ada', 'Ada Lovelace')]);
    const first = render(<UserManagementCard />);
    await screen.findByText('Ada Lovelace');
    first.unmount();

    clock += 31_000;
    let resolve!: (value: unknown) => void;
    routes.set('/admin/users', () => new Promise((r) => (resolve = r)));
    render(<UserManagementCard />);
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading users' })).not.toBeInTheDocument();
    expect(await screen.findByRole('status')).toHaveTextContent('Refreshing…');
    expect(calls('/admin/users')).toBe(2);

    await act(async () => resolve([adminUser('grace', 'Grace Hopper')]));
    expect(await screen.findByText('Grace Hopper')).toBeInTheDocument();
    expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('keeps a dirty draft through a background refresh', async () => {
    const user = userEvent.setup();
    reply('/agents/settings', SETTINGS);
    render(inRouter(<AgentGeneralSettings />));
    await user.click(await screen.findByRole('button', { name: 'Agent CLIs' }));
    await user.click(screen.getByRole('switch', { name: 'Codex' }));
    expect(screen.getByRole('switch', { name: 'Codex' })).not.toBeChecked();

    // Another admin disabled Kiro; the refresh lands while Codex is edited.
    reply('/agents/settings', { ...SETTINGS, disabledClis: ['kiro'] });
    act(() => {
      void queryClient.invalidateQueries({ queryKey: qk.agentsSettings() });
    });
    await waitFor(() => expect(calls('/agents/settings')).toBe(2));
    await act(async () => {});

    expect(screen.getByRole('switch', { name: 'Codex' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'Kiro' })).toBeChecked();
    expect(screen.getByRole('region', { name: 'Unsaved changes' })).toBeInTheDocument();
  });

  it('re-seeds a clean form from a background refresh', async () => {
    const user = userEvent.setup();
    reply('/agents/settings', SETTINGS);
    render(inRouter(<AgentGeneralSettings />));
    await user.click(await screen.findByRole('button', { name: 'Agent CLIs' }));
    expect(screen.getByRole('switch', { name: 'Codex' })).toBeChecked();

    reply('/agents/settings', { ...SETTINGS, disabledClis: ['codex'] });
    act(() => {
      void queryClient.invalidateQueries({ queryKey: qk.agentsSettings() });
    });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Codex' })).not.toBeChecked());
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).not.toBeInTheDocument();
  });

  it('shows channels and releases while the slow profile read is still pending', async () => {
    const user = userEvent.setup();
    reply('/aidlc-releases', { releases: [] });
    reply('/aidlc-release-channels', {
      stable: null,
      candidate: null,
      preview: null,
      pinningEnabled: true,
    });
    routes.set('/aidlc-release-profiles', () => new Promise(() => {}));
    render(<AidlcReleasesTab />);

    expect(await screen.findByRole('heading', { name: 'Supported versions' })).toBeInTheDocument();
    expect(screen.queryByTestId('aidlc-releases-skeleton')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Add version/ }));
    expect(screen.getByRole('status', { name: 'Loading supported versions' })).toBeInTheDocument();
  });

  it('renders a returning Source Control tab from the cache with no status skeleton', async () => {
    reply('/trackers/providers', [
      { id: 'github-issues', label: 'GitHub Issues', instances: ['public'], configured: true },
    ]);
    reply('/github/admin/config', {
      oauthConfigured: true,
      appId: null,
      privateKeySet: false,
      appConfigured: false,
      appIdentity: null,
    });
    reply('/codecommit/admin/config', {
      principals: [],
      externalId: 'aidlc:test',
      trustPolicy: {},
      permissionsPolicy: {},
      regions: ['eu-west-1'],
      roleArn: null,
      region: null,
    });
    reply('/agents/settings', { ...SETTINGS, prStrategy: 'pr-per-unit' });

    const first = render(inRouter(<SourceControlPanel />));
    // The page around the statuses never waits for them.
    expect(screen.getByRole('heading', { name: 'Delivery defaults' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading code host statuses' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'GitHub OAuth app' })).toBeInTheDocument();
    await screen.findByRole('combobox', { name: 'Platform PR strategy' });
    first.unmount();

    clock += 10_000;
    render(inRouter(<SourceControlPanel />));
    expect(screen.getByRole('button', { name: 'GitHub OAuth app' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Platform PR strategy' })).toHaveTextContent(
      'PR per unit',
    );
    // Skeletons are busy statuses; the deployment hostname notice is not one.
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.queryByText('Refreshing…')).not.toBeInTheDocument();
    await act(async () => {});
    for (const path of [
      '/trackers/providers',
      '/github/admin/config',
      '/codecommit/admin/config',
      '/agents/settings',
    ]) {
      expect(calls(path)).toBe(1);
    }
  });
});
