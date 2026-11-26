import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link, Route, RouterProvider, Routes } from 'react-router';
import { UnsavedChangesGuard } from '@/components/UnsavedChangesGuard';

// The General sub-tab of Admin › Agents: one shared settings load, each
// advanced card summarizes its stored value while collapsed, and the
// toggle-style settings share ONE save action in a sticky footer.

const getSettings = vi.fn();
const updateSettings = vi.fn();

vi.mock('@/services/agents', () => ({
  agentsService: {
    getSettings: (...args: unknown[]) => getSettings(...args),
    updateSettings: (...args: unknown[]) => updateSettings(...args),
    verifyMcpServers: vi.fn(),
  },
}));
vi.mock('@/components/admin/AgentCredentialsCard', () => ({
  AgentCredentialsCard: () => <div data-testid="agent-credentials-card" />,
}));
vi.mock('@/components/admin/DefaultModelsCard', () => ({
  DefaultModelsCard: () => <div data-testid="default-models-card" />,
}));

vi.mock('@/lib/settingsQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settingsQueries')>();
  return {
    ...actual,
    agentsSettingsQuery: () => ({ ...actual.agentsSettingsQuery(), queryFn: () => getSettings() }),
  };
});

import { AgentGeneralSettings } from './AgentGeneralSettings';

const DEFAULT_SETTINGS = {
  bedrockBearerTokenSet: false,
  kiroApiKeySet: false,
  customMcpServers: '{}',
};

const renderTab = () => {
  const router = createMemoryRouter([{ path: '*', element: <AgentGeneralSettings /> }], {
    initialEntries: ['/admin?tab=agents'],
  });
  return render(<RouterProvider router={router} />);
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('AgentGeneralSettings', () => {
  it('loads agent settings once for every card', async () => {
    getSettings.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      deriveEnrichment: 'llm',
      customMcpServers: '{"wiki":{"command":"npx"},"jira":{"command":"npx"}}',
    });
    renderTab();
    expect(await screen.findByRole('button', { name: 'Agent CLIs' })).toBeInTheDocument();
    await screen.findByRole('button', { name: 'Graph enrichment' });
    expect(getSettings).toHaveBeenCalledTimes(1);
  });

  it('shows each advanced value in its collapsed summary and opens only the non-default ones', async () => {
    getSettings.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      deriveEnrichment: 'llm',
      stageSkipping: 'disabled',
      composeLlmBypass: 'enabled',
      customMcpServers: '{"wiki":{"command":"npx"},"jira":{"command":"npx"}}',
    });
    renderTab();

    // The section itself is open because something differs from the defaults,
    // and its own summary names what differs.
    const advanced = await screen.findByRole('button', { name: 'Advanced agent settings' });
    expect(advanced).toHaveAttribute('aria-expanded', 'true');
    expect(advanced.closest('[data-slot="disclosure-header"]')).toHaveTextContent(
      'Graph enrichment on · 2 MCP servers',
    );

    const header = (name: string) =>
      screen.getByRole('button', { name }).closest('[data-slot="disclosure-header"]')!;
    expect(header('Graph enrichment')).toHaveTextContent('On');
    expect(header('MCP servers')).toHaveTextContent('2 servers');
    expect(header('Stage skipping')).toHaveTextContent('Off');
    expect(header('Composer')).toHaveTextContent('Keywords first');

    expect(screen.getByRole('button', { name: 'Graph enrichment' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('button', { name: 'MCP servers' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Stage skipping' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.getByRole('button', { name: 'Composer' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    // Collapsed cards mount their controls on open only.
    expect(screen.queryByRole('switch', { name: 'Allow mid-run stage skipping' })).toBeNull();
  });

  it('keeps the advanced section collapsed with an "all defaults" summary', async () => {
    getSettings.mockResolvedValue(DEFAULT_SETTINGS);
    renderTab();
    const advanced = await screen.findByRole('button', { name: 'Advanced agent settings' });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    expect(advanced.closest('[data-slot="disclosure-header"]')).toHaveTextContent('All defaults');
    expect(screen.queryByRole('button', { name: 'Graph enrichment' })).toBeNull();
  });

  it('saves every changed toggle with one footer action and reports the result', async () => {
    getSettings.mockResolvedValue(DEFAULT_SETTINGS);
    updateSettings.mockResolvedValue({ saved: true });
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Advanced agent settings' }));
    await user.click(screen.getByRole('button', { name: 'Graph enrichment' }));
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();

    await user.click(screen.getByRole('switch', { name: 'LLM summaries on derived artifacts' }));
    await user.click(screen.getByRole('button', { name: 'Agent CLIs' }));
    await user.click(screen.getByRole('switch', { name: 'Codex' }));

    const footer = screen.getByRole('region', { name: 'Unsaved changes' });
    expect(footer).toHaveTextContent('Unsaved changes');
    // Exactly one save action for the whole tab's toggles.
    expect(within(footer).getAllByRole('button', { name: /save/i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^save/i })).toHaveLength(1);

    await user.click(within(footer).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        deriveEnrichment: 'llm',
        disabledClis: ['codex'],
      }),
    );
    expect(await screen.findByRole('status')).toHaveTextContent('Saved');
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();
    expect(
      screen
        .getByRole('button', { name: 'Graph enrichment' })
        .closest('[data-slot="disclosure-header"]'),
    ).toHaveTextContent('On');
  });

  it('discards the draft and keeps failed saves editable', async () => {
    getSettings.mockResolvedValue(DEFAULT_SETTINGS);
    updateSettings.mockRejectedValueOnce(new Error('Settings are being reviewed'));
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Agent CLIs' }));
    const codex = screen.getByRole('switch', { name: 'Codex' });
    await user.click(codex);
    expect(codex).not.toBeChecked();

    const footer = screen.getByRole('region', { name: 'Unsaved changes' });
    await user.click(within(footer).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Settings are being reviewed');
    // The draft survives a failed save.
    expect(screen.getByRole('switch', { name: 'Codex' })).not.toBeChecked();

    await user.click(within(footer).getByRole('button', { name: 'Discard' }));
    expect(screen.getByRole('switch', { name: 'Codex' })).toBeChecked();
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();
  });

  it('loads the saved disabled set and keeps the last enabled CLI on', async () => {
    getSettings.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      disabledClis: ['claude', 'opencode', 'codex'],
    });
    const user = userEvent.setup();
    renderTab();

    await user.click(await screen.findByRole('button', { name: 'Agent CLIs' }));
    expect(screen.getByText('1 of 4 enabled')).toBeInTheDocument();
    const kiro = screen.getByRole('switch', { name: 'Kiro' });
    expect(kiro).toBeChecked();
    expect(kiro).toBeDisabled();
    for (const name of ['Claude Code', 'OpenCode', 'Codex']) {
      expect(screen.getByRole('switch', { name })).not.toBeChecked();
    }
    expect(screen.getByText(/at least one CLI must stay enabled/)).toBeInTheDocument();
    // The loaded set is the saved baseline, not an unsaved change.
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();
  });

  it('blocks saving when the stored settings fail to load', async () => {
    getSettings.mockRejectedValue(new Error('network'));
    renderTab();

    expect(await screen.findByText('Agent settings could not be loaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agent CLIs' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Advanced agent settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('never saves over settings it could not load, and retries', async () => {
    getSettings.mockRejectedValueOnce(new Error('network'));
    getSettings.mockResolvedValue(DEFAULT_SETTINGS);
    const user = userEvent.setup();
    renderTab();

    expect(await screen.findByText('Agent settings could not be loaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agent CLIs' })).toBeNull();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    expect(screen.getByTestId('agent-credentials-card')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Agent CLIs' })).toBeInTheDocument();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('asks before leaving the tab with unsaved toggles', async () => {
    getSettings.mockResolvedValue(DEFAULT_SETTINGS);
    const user = userEvent.setup();
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: (
            <UnsavedChangesGuard>
              <Routes>
                <Route
                  path="/admin"
                  element={
                    <>
                      <Link to="/admin?tab=users">Users</Link>
                      <AgentGeneralSettings />
                    </>
                  }
                />
              </Routes>
            </UnsavedChangesGuard>
          ),
        },
      ],
      { initialEntries: ['/admin?tab=agents'] },
    );
    render(<RouterProvider router={router} />);

    await user.click(await screen.findByRole('button', { name: 'Agent CLIs' }));
    await user.click(screen.getByRole('switch', { name: 'Codex' }));
    await user.click(screen.getByRole('link', { name: 'Users' }));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(router.state.location.search).toBe('?tab=agents');
  });
});
