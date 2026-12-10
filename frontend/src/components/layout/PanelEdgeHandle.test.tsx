import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FoldedPanelStrip, PanelEdgeHandle } from './PanelEdgeHandle';

function renderHandle(over: Partial<ComponentProps<typeof PanelEdgeHandle>> = {}) {
  const onToggle = vi.fn();
  const onResizeStart = vi.fn();
  const view = render(
    <TooltipProvider>
      <PanelEdgeHandle
        side="left"
        open
        offset="260px"
        name="sidebar"
        shortcutHint="⌘B"
        keyShortcuts="Meta+B Control+B"
        controls="app-sidebar"
        onToggle={onToggle}
        onResizeStart={onResizeStart}
        {...over}
      />
    </TooltipProvider>,
  );
  return { onToggle, onResizeStart, ...view };
}

describe('PanelEdgeHandle', () => {
  it('names the grip by what a click does and says which panel it controls', () => {
    const { unmount } = renderHandle();
    const hide = screen.getByRole('button', { name: 'Hide sidebar' });
    expect(hide).toHaveAttribute('aria-expanded', 'true');
    expect(hide).toHaveAttribute('aria-controls', 'app-sidebar');
    expect(hide).toHaveAttribute('aria-keyshortcuts', 'Meta+B Control+B');
    unmount();

    renderHandle({ open: false });
    expect(screen.getByRole('button', { name: 'Show sidebar' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('sits on the divider, measured from the screen edge of its panel', () => {
    const { unmount } = renderHandle({ offset: '260px' });
    expect(screen.getByRole('button', { name: 'Hide sidebar' }).parentElement).toHaveStyle({
      left: '260px',
    });
    unmount();

    renderHandle({ side: 'right', name: 'activity', offset: '380px' });
    expect(screen.getByRole('button', { name: 'Hide activity' }).parentElement).toHaveStyle({
      right: '380px',
    });
  });

  it('toggles on a click and on Enter', async () => {
    const user = userEvent.setup();
    const { onToggle } = renderHandle();
    const grip = screen.getByRole('button', { name: 'Hide sidebar' });

    await user.click(grip);
    expect(onToggle).toHaveBeenCalledTimes(1);

    grip.focus();
    await user.keyboard('{Enter}');
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  // The grip covers part of the divider: a drag that starts on it must resize
  // the panel like the rest of the divider does, and its release must not fold
  // the panel the reader just resized.
  it('hands a drag to the resize and does not toggle when the drag ends on the grip', () => {
    const { onToggle, onResizeStart } = renderHandle();
    const grip = screen.getByRole('button', { name: 'Hide sidebar' });

    fireEvent.pointerDown(grip, { button: 0, clientX: 260 });
    expect(onResizeStart).toHaveBeenCalledTimes(1);
    fireEvent.click(grip, { detail: 1, clientX: 320 });
    expect(onToggle).not.toHaveBeenCalled();

    // The next plain click toggles again: the drag left nothing behind.
    fireEvent.pointerDown(grip, { button: 0, clientX: 320 });
    fireEvent.click(grip, { detail: 1, clientX: 322 });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('toggles from the keyboard after a drag that was released off the grip', async () => {
    const user = userEvent.setup();
    const { onToggle } = renderHandle();
    const grip = screen.getByRole('button', { name: 'Hide sidebar' });

    // No click follows a release outside the grip, so the press stays recorded.
    fireEvent.pointerDown(grip, { button: 0, clientX: 260 });
    grip.focus();
    await user.keyboard('{Enter}');
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('starts no resize from a folded panel or from a secondary button', () => {
    const { onResizeStart, unmount } = renderHandle({ open: false });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Show sidebar' }), {
      button: 0,
      clientX: 16,
    });
    expect(onResizeStart).not.toHaveBeenCalled();
    unmount();

    const open = renderHandle();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hide sidebar' }), {
      button: 2,
      clientX: 260,
    });
    expect(open.onResizeStart).not.toHaveBeenCalled();
  });

  it('marks a folded panel in which something is running, and only a folded one', () => {
    const folded = renderHandle({ open: false, live: true });
    expect(folded.container.querySelector('[data-slot="live-dot"]')).not.toBeNull();
    folded.unmount();

    const open = renderHandle({ open: true, live: true });
    expect(open.container.querySelector('[data-slot="live-dot"]')).toBeNull();
    open.unmount();

    const idle = renderHandle({ open: false });
    expect(idle.container.querySelector('[data-slot="live-dot"]')).toBeNull();
  });
});

describe('FoldedPanelStrip', () => {
  it('opens the panel on a click and stays out of the tab order and the accessibility tree', async () => {
    const onOpen = vi.fn();
    const { container } = render(<FoldedPanelStrip side="left" onOpen={onOpen} />);
    const strip = container.querySelector('button') as HTMLButtonElement;
    expect(strip).toHaveAttribute('aria-hidden', 'true');
    expect(strip).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByRole('button')).toBeNull();

    await userEvent.click(strip);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
