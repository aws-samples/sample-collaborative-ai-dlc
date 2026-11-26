import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';

vi.mock('@/services/agents', () => ({ agentsService: { verifyMcpServers: vi.fn() } }));

import {
  CustomMcpServersSection,
  countMcpServers,
  formatArgs,
  mcpServersSummary,
  parseArgs,
  parseServerRows,
  serializeServerRows,
} from './CustomMcpServersSection';

const SERVERS = '{"docs":{"command":"npx","args":["docs-mcp"]}}';

describe('MCP server list editor', () => {
  it('round-trips a config through rows and keeps keys it does not render', () => {
    const json =
      '{"docs":{"command":"npx","args":["docs-mcp"],"env":{"TOKEN":"${TOKEN}"}},"wiki":{"type":"sse","url":"https://wiki.example/sse","headers":{"X":"1"}}}';
    const rows = parseServerRows(json);
    expect(rows?.map((row) => row.name)).toEqual(['docs', 'wiki']);
    expect(JSON.parse(serializeServerRows(rows!))).toEqual(JSON.parse(json));
    expect(parseServerRows('[]')).toBeNull();
    expect(parseServerRows('{"a":"nope"}')).toBeNull();
    expect(parseServerRows('{')).toBeNull();
    expect(serializeServerRows([])).toBe('{}');
  });

  it('parses and formats arguments, quoting values with spaces', () => {
    expect(parseArgs('-y my-mcp-server "a b" c')).toEqual(['-y', 'my-mcp-server', 'a b', 'c']);
    expect(formatArgs(['-y', 'a b'])).toBe('-y "a b"');
    expect(formatArgs(undefined)).toBe('');
  });

  it('edits servers as a list and writes the JSON for the parent', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <CustomMcpServersSection
        embedded
        value={SERVERS}
        savedValue={SERVERS}
        onChange={onChange}
        onSave={vi.fn()}
        canEdit
        description="Space servers."
      />,
    );

    const list = screen.getByRole('list', { name: 'MCP servers' });
    expect(within(list).getByRole('textbox', { name: 'Server 1 name' })).toHaveValue('docs');
    expect(within(list).getByRole('textbox', { name: 'Server 1 command' })).toHaveValue('npx');
    expect(within(list).getByRole('textbox', { name: 'Server 1 arguments' })).toHaveValue(
      'docs-mcp',
    );
    expect(within(list).getByRole('combobox', { name: 'Server 1 type' })).toHaveTextContent(
      'Local command',
    );
    // The JSON is one action away, not the default surface.
    expect(screen.queryByRole('textbox', { name: 'MCP servers JSON' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Add server' }));
    expect(onChange).toHaveBeenLastCalledWith(
      JSON.stringify(
        { docs: { command: 'npx', args: ['docs-mcp'] }, 'server-2': { command: 'npx', args: [] } },
        null,
        2,
      ),
    );

    await user.click(screen.getByRole('button', { name: 'Remove docs' }));
    expect(JSON.parse(onChange.mock.calls.at(-1)![0] as string)).toEqual({
      'server-2': { command: 'npx', args: [] },
    });
    expect(screen.getByRole('button', { name: 'Test MCP servers' })).toBeInTheDocument();
  });

  it('refuses to save two servers with the same name and keeps both rows', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <CustomMcpServersSection
        embedded
        value='{"a":{"command":"npx"},"b":{"command":"npx"}}'
        onChange={vi.fn()}
        onSave={onSave}
        canEdit
        description="Space servers."
      />,
    );
    const second = screen.getByRole('textbox', { name: 'Server 2 name' });
    await user.clear(second);
    await user.type(second, 'a');
    expect(screen.getByRole('alert')).toHaveTextContent(/Two servers are named “a”/);
    expect(screen.getAllByRole('textbox', { name: /^Server \d name$/ })).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Save MCP servers' }));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('falls back to the text editor when the JSON cannot be read as a list', async () => {
    render(
      <CustomMcpServersSection
        embedded
        value="{ not json"
        onChange={vi.fn()}
        onSave={vi.fn()}
        canEdit
        description="Space servers."
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/not a valid JSON object/);
    expect(screen.getByRole('textbox', { name: 'MCP servers JSON' })).toHaveValue('{ not json');
    expect(screen.queryByRole('list', { name: 'MCP servers' })).toBeNull();
  });
});

describe('CustomMcpServersSection', () => {
  it('summarises the configured servers for a collapsed header', () => {
    expect(mcpServersSummary(countMcpServers(undefined))).toBe('None');
    expect(mcpServersSummary(countMcpServers('{}'))).toBe('None');
    expect(mcpServersSummary(countMcpServers(SERVERS))).toBe('1 server');
    expect(mcpServersSummary(countMcpServers('{"a":{},"b":{}}'))).toBe('2 servers');
    expect(mcpServersSummary(countMcpServers('not json'))).toBe('Unreadable');
  });

  it('shows Save only once the config differs from the saved value, then reports the save', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onChange = vi.fn();
    const { rerender } = render(
      <CustomMcpServersSection
        embedded
        value={SERVERS}
        savedValue={SERVERS}
        onChange={onChange}
        onSave={onSave}
        canEdit
        description="Space servers."
      />,
    );

    expect(screen.queryByRole('button', { name: /^save/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test MCP servers' })).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();

    rerender(
      <CustomMcpServersSection
        embedded
        value="{}"
        savedValue={SERVERS}
        onChange={onChange}
        onSave={onSave}
        canEdit
        description="Space servers."
      />,
    );
    const save = screen.getByRole('button', { name: 'Save MCP servers' });
    expect(save).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save Mcp Servers' })).not.toBeInTheDocument();
    await user.click(save);
    expect(onSave).toHaveBeenCalledWith('{}');

    rerender(
      <CustomMcpServersSection
        embedded
        value="{}"
        savedValue="{}"
        onChange={onChange}
        onSave={onSave}
        canEdit
        description="Space servers."
      />,
    );
    expect(screen.queryByRole('button', { name: 'Save MCP servers' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('says which rows carry environment variables or headers, without counting them', () => {
    render(
      <CustomMcpServersSection
        embedded
        value='{"docs":{"command":"npx","env":{"A":"1","B":"2"}},"wiki":{"type":"sse","url":"https://wiki.example/sse","headers":{"X":"1"}}}'
        onChange={vi.fn()}
        onSave={vi.fn()}
        canEdit
        description="Space servers."
      />,
    );
    expect(screen.getByText('Has environment variables — edit them as text below.')).toBeVisible();
    expect(screen.getByText('Has headers — edit them as text below.')).toBeVisible();
  });

  it('still saves freely when no saved value is known (platform admin card)', () => {
    render(
      <CustomMcpServersSection
        value="{}"
        onChange={vi.fn()}
        onSave={vi.fn()}
        canEdit
        description="Platform servers."
      />,
    );
    expect(screen.getByRole('button', { name: 'Save MCP servers' })).toBeEnabled();
    expect(screen.getByRole('heading', { name: 'MCP servers' })).toBeInTheDocument();
  });

  it('explains the field in plain words and keeps the format rules behind a disclosure', async () => {
    const user = userEvent.setup();
    render(
      <CustomMcpServersSection
        embedded
        value={SERVERS}
        savedValue={SERVERS}
        onChange={vi.fn()}
        onSave={vi.fn()}
        canEdit
        description="Space servers."
      />,
    );

    expect(
      screen.getByText(
        'One entry per server, under the name agents will see it by. Agents get these servers in their own configuration.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/JSON object/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Bare commands must be one of/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Format reference' }));
    expect(screen.getByText(/Remote URLs must use/)).toBeInTheDocument();
    expect(screen.getByText(/Bare commands must be one of/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Model Context Protocol/ })).toHaveAttribute(
      'href',
      'https://modelcontextprotocol.io/',
    );
  });
});
