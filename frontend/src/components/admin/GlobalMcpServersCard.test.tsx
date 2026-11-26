import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@/services/api';
import type { AgentSettings } from '@/services/agents';

const getSettings = vi.fn();
const updateSettings = vi.fn();

vi.mock('@/services/agents', () => ({
  agentsService: {
    getSettings: (...args: unknown[]) => getSettings(...args),
    updateSettings: (...args: unknown[]) => updateSettings(...args),
    verifyMcpServers: vi.fn(),
  },
}));

import { GlobalMcpServersCard } from './GlobalMcpServersCard';

const GATEWAY_ONLY_ERROR =
  'This deployment serves custom MCP servers only through the AgentCore Gateway (runtime_mcp_credentials = "gateway_only").';

const settings = (overrides: Partial<AgentSettings> = {}): AgentSettings => ({
  bedrockBearerTokenSet: false,
  kiroApiKeySet: false,
  customMcpServers: '{}',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GlobalMcpServersCard', () => {
  it('shows the Gateway-only notice and the API refusal when saving a server', async () => {
    updateSettings.mockRejectedValue(
      new ApiError(400, GATEWAY_ONLY_ERROR, {
        error: GATEWAY_ONLY_ERROR,
        code: 'runtime_mcp_gateway_only',
      }),
    );
    const user = userEvent.setup();
    render(
      <GlobalMcpServersCard
        settings={settings({ runtimeMcpCredentials: 'gateway_only' })}
        onSettingsChange={vi.fn()}
        defaultOpen
      />,
    );

    expect(
      await screen.findByText(/serves custom MCP servers only through the AgentCore Gateway\./),
    ).toBeInTheDocument();
    // Gateway-only deployments cannot add servers from the list; the text editor still exists.
    expect(screen.queryByRole('button', { name: 'Add server' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit as text' }));
    const editor = screen.getByRole('textbox', { name: 'MCP servers JSON' });
    await user.clear(editor);
    await user.click(editor);
    await user.paste('{"wiki":{"command":"npx"}}');
    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        customMcpServers: '{"wiki":{"command":"npx"}}',
      }),
    );
    expect(await screen.findByText(GATEWAY_ONLY_ERROR)).toBeInTheDocument();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('shows the editor without repeating the card header', () => {
    render(<GlobalMcpServersCard settings={settings()} onSettingsChange={vi.fn()} defaultOpen />);
    expect(screen.getAllByRole('heading', { name: 'MCP servers' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Edit as text' })).toBeInTheDocument();
  });

  it('shows no notice under the default profile', async () => {
    render(<GlobalMcpServersCard settings={settings()} onSettingsChange={vi.fn()} defaultOpen />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('summarizes the stored server count while collapsed and never fetches on its own', () => {
    render(
      <GlobalMcpServersCard
        settings={settings({
          customMcpServers: '{"wiki":{"command":"npx"},"jira":{"command":"npx"}}',
        })}
        onSettingsChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'MCP servers' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger.closest('[data-slot="disclosure-header"]')).toHaveTextContent('2 servers');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('hands the re-read settings back to its owner after a save', async () => {
    updateSettings.mockResolvedValue({ saved: true });
    const fresh = settings({ customMcpServers: '{"wiki":{"command":"npx"}}' });
    getSettings.mockResolvedValue(fresh);
    const onSettingsChange = vi.fn();
    const user = userEvent.setup();
    render(
      <GlobalMcpServersCard
        settings={settings()}
        onSettingsChange={onSettingsChange}
        defaultOpen
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit as text' }));
    const editor = screen.getByRole('textbox', { name: 'MCP servers JSON' });
    await user.clear(editor);
    await user.click(editor);
    await user.paste('{"wiki":{"command":"npx"}}');
    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(onSettingsChange).toHaveBeenCalledWith(fresh));
  });
});
