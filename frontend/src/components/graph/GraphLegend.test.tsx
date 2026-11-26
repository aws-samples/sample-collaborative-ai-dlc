import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { GraphLegend } from './GraphLegend';

const presentTypes = new Set(['Intent', 'Artifact', 'TeamKnowledge']);
const typeCounts = { Intent: 1, Artifact: 9, TeamKnowledge: 59 };

describe('GraphLegend', () => {
  it('renders inline chips without per-type counts that toggle a type filter', async () => {
    const user = userEvent.setup();
    const onToggleTypeFilter = vi.fn();
    const onClearAll = vi.fn();
    render(
      <GraphLegend
        variant="inline"
        presentTypes={presentTypes}
        typeCounts={typeCounts}
        typeFilters={new Set(['Artifact'])}
        onToggleTypeFilter={onToggleTypeFilter}
        onClearAll={onClearAll}
      />,
    );

    const group = screen.getByRole('group', { name: 'Record types' });
    const artifact = within(group).getByRole('button', { name: 'Artifact' });
    expect(artifact).toHaveAttribute('aria-pressed', 'true');
    expect(within(group).getByRole('button', { name: 'Intent' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await user.click(within(group).getByRole('button', { name: 'Team Knowledge' }));
    expect(onToggleTypeFilter).toHaveBeenCalledWith('TeamKnowledge');
    await user.click(screen.getByRole('button', { name: 'Show all types' }));
    expect(onClearAll).toHaveBeenCalledOnce();
    expect(document.body.innerHTML).not.toMatch(/text-\[(?:[0-9]|10)px\]/);
  });

  it('keeps the floating legend card for canvases that toggle it', () => {
    render(
      <GraphLegend
        presentTypes={presentTypes}
        typeCounts={typeCounts}
        typeFilters={new Set()}
        onToggleTypeFilter={vi.fn()}
      />,
    );
    expect(screen.getByRole('group', { name: 'Legend' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show all types' })).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/text-\[(?:[0-9]|10)px\]/);
  });

  it('folds low-count types behind "+ N more" below lg and keeps active filters visible', async () => {
    const user = userEvent.setup();
    const names = [
      'LearningRule',
      'Artifact',
      'TeamKnowledge',
      'Question',
      'Requirement',
      'Decision',
      'Story',
      'Component',
      'Persona',
      'StoryMapEntry',
      'UnitOfWork',
      'Contract',
      'Intent',
    ];
    const many = Object.fromEntries(
      names.map((name, index) => [name, index === 0 ? 120 : 13 - index]),
    );
    render(
      <GraphLegend
        variant="inline"
        presentTypes={new Set(names)}
        typeCounts={many}
        typeFilters={new Set(['Intent'])}
        onToggleTypeFilter={vi.fn()}
        onClearAll={vi.fn()}
      />,
    );
    const group = screen.getByRole('group', { name: 'Record types' });
    const more = within(group).getByRole('button', { name: /^Show \d+ more types$/ });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more.className).toMatch(/lg:hidden/);
    const chips = within(group).getAllByRole('button', { name: /^(?!Show )/ });
    expect(chips.length).toBe(13);
    const folded = chips.filter((chip) => chip.className.includes('max-lg:hidden'));
    expect(folded.length).toBeGreaterThan(0);
    expect(within(group).getByRole('button', { name: 'Intent' }).className).not.toMatch(
      /max-lg:hidden/,
    );
    expect(within(group).getByRole('button', { name: 'Learning Rule' }).className).not.toMatch(
      /max-lg:hidden/,
    );

    await user.click(more);
    expect(within(group).queryByRole('button', { name: /more types$/ })).toBeNull();
    for (const chip of within(group).getAllByRole('button', { name: /^(?!Show )/ })) {
      expect(chip.className).not.toMatch(/max-lg:hidden/);
    }
  });
});
