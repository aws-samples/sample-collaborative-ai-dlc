import { describe, expect, it } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { AgentCli } from '@/services/projects';

import { AgentClisCard } from './AgentClisCard';

function Harness({ initial = [] as AgentCli[] }: { initial?: AgentCli[] }) {
  const [disabled, setDisabled] = useState<AgentCli[]>(initial);
  return (
    <>
      <AgentClisCard disabled={disabled} onChange={setDisabled} />
      <output data-testid="disabled">{disabled.join(',')}</output>
    </>
  );
}

describe('AgentClisCard', () => {
  it('summarizes enabled CLIs while keeping the switches collapsed initially', async () => {
    const user = userEvent.setup();
    render(<Harness initial={['claude']} />);

    expect(screen.getByText('3 of 4 enabled')).toBeInTheDocument();
    // Sits directly under the page h1 on Platform settings → Agents.
    expect(screen.getByRole('heading', { level: 2, name: /Agent CLIs/ })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Codex' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Agent CLIs' }));
    expect(await screen.findByRole('switch', { name: 'Codex' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Claude Code' })).not.toBeChecked();
  });

  it('shows every CLI enabled by default and reports a disabled CLI to its owner', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Agent CLIs' }));

    for (const name of ['Kiro', 'Claude Code', 'OpenCode', 'Codex']) {
      expect(screen.getByRole('switch', { name })).toBeChecked();
    }
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();

    // All enabled is the default and needs no word; a restriction does.
    expect(screen.queryByText(/of 4 enabled/)).toBeNull();
    await user.click(screen.getByRole('switch', { name: 'Codex' }));
    expect(screen.getByTestId('disabled')).toHaveTextContent('codex');
    expect(screen.getByText('3 of 4 enabled')).toBeInTheDocument();
  });

  it('keeps the last enabled CLI on', async () => {
    const user = userEvent.setup();
    render(<Harness initial={['claude', 'opencode', 'codex']} />);
    await user.click(screen.getByRole('button', { name: 'Agent CLIs' }));

    const kiro = screen.getByRole('switch', { name: 'Kiro' });
    expect(kiro).toBeChecked();
    expect(kiro).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Codex' })).not.toBeChecked();
    expect(screen.getByText(/at least one CLI must stay enabled/)).toBeInTheDocument();
  });
});
