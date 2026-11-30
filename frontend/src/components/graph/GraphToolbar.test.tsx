import { createRef } from 'react';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { GraphToolbar, type GraphToolbarProps } from './GraphToolbar';

const mediaMock = vi.fn<(query: string) => boolean>();
vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: (query: string) => mediaMock(query),
}));

function props(overrides: Partial<GraphToolbarProps> = {}): GraphToolbarProps {
  return {
    title: 'Knowledge graph',
    headerLeading: null,
    layoutMode: 'force',
    onLayoutModeChange: vi.fn(),
    showFilters: false,
    onToggleFilters: vi.fn(),
    typeFilterCount: 0,
    showClusters: false,
    onToggleClusters: vi.fn(),
    showLegend: false,
    onToggleLegend: vi.fn(),
    showMinimap: false,
    onToggleMinimap: vi.fn(),
    showStats: false,
    onToggleStats: vi.fn(),
    search: '',
    onSearchChange: vi.fn(),
    searchRef: createRef<HTMLInputElement>(),
    ...overrides,
  };
}

function renderToolbar(overrides: Partial<GraphToolbarProps> = {}) {
  return render(
    <TooltipProvider>
      <GraphToolbar {...props(overrides)} />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  mediaMock.mockReturnValue(true);
});

describe('GraphToolbar', () => {
  it('lists layout and overlays with human labels and keyboard shortcuts on desktop', async () => {
    const user = userEvent.setup();
    const onToggleClusters = vi.fn();
    renderToolbar({ onToggleClusters });

    await user.click(screen.getByRole('button', { name: 'View' }));
    const menu = screen.getByRole('menu', { name: 'View' });
    expect(within(menu).getByRole('menuitemradio', { name: /Automatic layout/ })).toBeChecked();
    expect(within(menu).getByRole('menuitemradio', { name: /Hierarchy/ })).toBeInTheDocument();
    const clusters = within(menu).getByRole('menuitemcheckbox', { name: /Group by type/ });
    expect(clusters).toHaveTextContent('C');
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Minimap/ })).toHaveTextContent('M');
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Statistics/ })).toHaveTextContent(
      'S',
    );
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Legend/ })).toBeInTheDocument();
    await user.click(clusters);
    expect(onToggleClusters).toHaveBeenCalledOnce();
    expect(screen.queryByText('View options')).not.toBeInTheDocument();
  });

  it('keeps the canvas type filters for pages without their own legend', () => {
    renderToolbar({ typeFilterCount: 2 });
    const filters = screen.getByRole('button', { name: /Filter by type/ });
    expect(filters).toHaveAttribute('aria-expanded', 'false');
    expect(filters).toHaveTextContent('2');
  });

  it('keeps search visible on mobile and moves the other controls into a View sheet', async () => {
    mediaMock.mockReturnValue(false);
    const user = userEvent.setup();
    const onLayoutModeChange = vi.fn();
    const onToggleMinimap = vi.fn();
    renderToolbar({ onLayoutModeChange, onToggleMinimap });

    expect(screen.getByRole('textbox', { name: 'Search nodes' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View' }));
    const sheet = screen.getByRole('dialog', { name: 'View' });
    await user.click(within(sheet).getByRole('radio', { name: 'Hierarchy' }));
    expect(onLayoutModeChange).toHaveBeenCalledWith('hierarchical');
    await user.click(within(sheet).getByRole('switch', { name: 'Minimap' }));
    expect(onToggleMinimap).toHaveBeenCalledOnce();
  });
});
