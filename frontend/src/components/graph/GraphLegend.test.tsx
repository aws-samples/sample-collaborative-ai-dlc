import { render, screen } from '@/test/query';
import { describe, expect, it, vi } from 'vitest';
import { GraphLegend } from './GraphLegend';

const presentTypes = new Set(['Intent', 'Artifact', 'TeamKnowledge']);
const typeCounts = { Intent: 1, Artifact: 9, TeamKnowledge: 59 };

describe('GraphLegend', () => {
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
    expect(document.body.innerHTML).not.toMatch(/text-\[(?:[0-9]|10)px\]/);
  });
});
