import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FoldedPanelStrip, PanelEdgeHandle } from './PanelEdgeHandle';

function renderHandle(over: Partial<ComponentProps<typeof PanelEdgeHandle>> = {}) {
  const onToggle = vi.fn();
  const onResizeStart = vi.fn();
  const onResizeKey = vi.fn();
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
        onResizeKey={onResizeKey}
        {...over}
      />
    </TooltipProvider>,
  );
  return { onToggle, onResizeStart, onResizeKey, ...view };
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

  it('is anchored to the divider, measured from the screen edge of its panel', () => {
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

  // The page's scrollbar runs down the activity divider: the gutter the grip
  // stands in begins beyond it.
  it('stands beyond the scrollbar the page shows along its edge', () => {
    const { unmount } = renderHandle({
      side: 'right',
      name: 'activity',
      offset: '380px',
      pageScrollbar: 6,
    });
    expect(screen.getByRole('button', { name: 'Hide activity' }).parentElement).toHaveStyle({
      right: '380px',
      marginRight: '6px',
    });
    unmount();

    renderHandle({ side: 'right', name: 'activity', offset: '380px' });
    expect(
      screen.getByRole('button', { name: 'Hide activity' }).parentElement?.style.marginRight,
    ).toBe('');
  });

  // The grip shows 14 px so that it stays quiet; a click needs the 24 px of
  // the gutter it stands in. Further out are the divider, the page's scrollbar
  // and the page's content.
  it('takes a click over the 24 px of its gutter, not only on the 14 px that show', () => {
    const { unmount } = renderHandle();
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).toHaveClass(
      'left-[5px]',
      'w-3.5',
      'before:-inset-x-[5px]',
    );
    unmount();

    renderHandle({ side: 'right', name: 'activity', offset: '380px' });
    expect(screen.getByRole('button', { name: 'Hide activity' })).toHaveClass(
      'right-[5px]',
      'w-3.5',
      'before:-inset-x-[5px]',
    );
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

  // The grip is what resizes the panel: a drag that starts on it must resize,
  // and its release must not fold the panel the reader just resized.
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

  // The divider has no handle of its own, so the grip resizes for the keyboard
  // too. Which keys resize is the resize's business; Enter stays a toggle.
  it('hands its keys to the resize while the panel is open, and still toggles on Enter', async () => {
    const user = userEvent.setup();
    const { onToggle, onResizeKey } = renderHandle();
    screen.getByRole('button', { name: 'Hide sidebar' }).focus();

    await user.keyboard('{ArrowRight}');
    expect(onResizeKey).toHaveBeenCalledTimes(1);
    expect(onResizeKey.mock.calls[0][0].key).toBe('ArrowRight');
    expect(onToggle).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('starts no resize from a folded panel or from a secondary button', () => {
    const { onResizeStart, onResizeKey, unmount } = renderHandle({ open: false });
    const folded = screen.getByRole('button', { name: 'Show sidebar' });
    fireEvent.pointerDown(folded, { button: 0, clientX: 16 });
    fireEvent.keyDown(folded, { key: 'ArrowRight' });
    expect(onResizeStart).not.toHaveBeenCalled();
    expect(onResizeKey).not.toHaveBeenCalled();
    unmount();

    const open = renderHandle();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hide sidebar' }), {
      button: 2,
      clientX: 260,
    });
    expect(open.onResizeStart).not.toHaveBeenCalled();
  });

  it('carries the line it draws out over the height of the edge', () => {
    const { container } = renderHandle();
    expect(container.querySelector('[data-slot="edge-line"]')).not.toBeNull();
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

// Below the inline breakpoint a panel is a drawer over the page: its grip has
// no divider to resize, and a finger pulls it as readily as it taps it.
describe('PanelEdgeHandle on a drawer', () => {
  const swipe = (grip: HTMLElement, from: number, to: number) => {
    fireEvent.pointerDown(grip, { button: 0, clientX: from });
    fireEvent.pointerMove(grip, { clientX: (from + to) / 2 });
    fireEvent.pointerMove(grip, { clientX: to });
    // The release ends in a click where the finger left the screen.
    fireEvent.click(grip, { detail: 1, clientX: to });
  };

  it('stands in the page gutter on the screen edge while its drawer is closed', () => {
    const { unmount } = renderHandle({ drawer: true, open: false, offset: undefined });
    expect(screen.getByRole('button', { name: 'Show sidebar' }).parentElement).toHaveStyle({
      left: '12px',
    });
    unmount();

    renderHandle({ drawer: true, open: false, offset: undefined, side: 'right', name: 'activity' });
    expect(screen.getByRole('button', { name: 'Show activity' }).parentElement).toHaveStyle({
      right: '12px',
    });
  });

  it('opens a closed drawer on a swipe towards the page, once', () => {
    const { onToggle } = renderHandle({ drawer: true, open: false, offset: undefined });
    swipe(screen.getByRole('button', { name: 'Show sidebar' }), 12, 72);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('closes an open drawer on a swipe towards its screen edge, once', () => {
    const left = renderHandle({ drawer: true, offset: '100%' });
    swipe(screen.getByRole('button', { name: 'Hide sidebar' }), 288, 228);
    expect(left.onToggle).toHaveBeenCalledTimes(1);
    left.unmount();

    // The activity drawer comes from the right: its directions mirror.
    const right = renderHandle({ drawer: true, offset: '100%', side: 'right', name: 'activity' });
    swipe(screen.getByRole('button', { name: 'Hide activity' }), 28, 88);
    expect(right.onToggle).toHaveBeenCalledTimes(1);
  });

  it('ignores a swipe the wrong way and a press that wandered without getting anywhere', () => {
    const { onToggle } = renderHandle({ drawer: true, open: false, offset: undefined });
    const grip = screen.getByRole('button', { name: 'Show sidebar' });

    swipe(grip, 60, 0);
    expect(onToggle).not.toHaveBeenCalled();
    // Further than a wobbling tap, short of a swipe.
    swipe(grip, 12, 30);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('takes a tap that wobbled a little as a tap', () => {
    const { onToggle } = renderHandle({ drawer: true, open: false, offset: undefined });
    const grip = screen.getByRole('button', { name: 'Show sidebar' });

    fireEvent.pointerDown(grip, { button: 0, clientX: 12 });
    fireEvent.click(grip, { detail: 1, clientX: 19 });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('resizes nothing and draws no line: a drawer has no divider', () => {
    const { onResizeStart, onResizeKey, container } = renderHandle({
      drawer: true,
      offset: '100%',
    });
    const grip = screen.getByRole('button', { name: 'Hide sidebar' });
    fireEvent.pointerDown(grip, { button: 0, clientX: 288 });
    fireEvent.keyDown(grip, { key: 'ArrowLeft' });
    expect(onResizeStart).not.toHaveBeenCalled();
    expect(onResizeKey).not.toHaveBeenCalled();
    expect(container.querySelector('[data-slot="edge-line"]')).toBeNull();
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
