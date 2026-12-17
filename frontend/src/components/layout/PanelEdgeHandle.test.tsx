import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FoldedPanelStrip, PanelEdgeDivider, PanelEdgeHandle } from './PanelEdgeHandle';

function renderHandle(over: Partial<ComponentProps<typeof PanelEdgeHandle>> = {}) {
  const onToggle = vi.fn();
  const onResizeStart = vi.fn();
  const onResizeKey = vi.fn();
  const onResizeReset = vi.fn();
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
        onResizeReset={onResizeReset}
        {...over}
      />
    </TooltipProvider>,
  );
  return { onToggle, onResizeStart, onResizeKey, onResizeReset, ...view };
}

const edgeLine = (container: HTMLElement) =>
  container.querySelector('[data-slot="edge-line"]') as HTMLElement;
const edgeResizer = (container: HTMLElement) =>
  container.querySelector('[data-slot="edge-resizer"]') as HTMLElement | null;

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

  // jsdom lays nothing out, so these pin the classes. The 14 px grip takes
  // clicks over 24 px, clear of both scrollbars: the whole gutter beside the
  // sidebar; beside the activity panel the page's scrollbar runs in the first
  // 4 px of the gutter, so the target starts beyond it and reaches 4 px over
  // the panel's edge.
  it('keeps the click target of the grip 24 px wide and clear of both scrollbars', () => {
    const { unmount } = renderHandle();
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).toHaveClass(
      'left-0',
      'w-3.5',
      'before:left-0',
      'before:-right-[10px]',
    );
    unmount();

    renderHandle({ side: 'right', name: 'activity', offset: '380px' });
    expect(screen.getByRole('button', { name: 'Hide activity' })).toHaveClass(
      'right-0',
      'w-3.5',
      'before:-left-[6px]',
      'before:-right-1',
    );
  });

  // One line per edge, centred through the grip at rest and on hover.
  it('draws the divider as one line: grey at rest, the primary colour over it on hover', () => {
    const left = renderHandle();
    const leftLine = edgeLine(left.container);
    expect(left.container.querySelectorAll('[data-slot="edge-line"]')).toHaveLength(1);
    expect(leftLine).toHaveClass('w-px', 'bg-border', 'left-[7px]', '-translate-x-1/2');
    expect(leftLine).toHaveClass(
      'after:bg-primary',
      'after:scale-y-0',
      'after:left-1/2',
      'after:-translate-x-1/2',
      'group-hover:after:scale-y-100',
      'group-has-[:focus-visible]:after:scale-y-100',
    );
    // Not hidden at rest: only the colour drawn over it is.
    expect(leftLine.className).not.toMatch(/(^|\s)(scale-y-0|opacity-0|invisible|hidden)(\s|$)/);
    left.unmount();

    const right = renderHandle({ side: 'right', name: 'activity', offset: '380px' });
    expect(edgeLine(right.container)).toHaveClass(
      'w-px',
      'bg-border',
      'right-[7px]',
      'translate-x-1/2',
      'after:left-1/2',
      'after:-translate-x-1/2',
    );
    right.unmount();

    // A folded panel keeps the line: it is the divider of its strip.
    const folded = renderHandle({ open: false, offset: '16px' });
    expect(edgeLine(folded.container)).toHaveClass('bg-border');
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

  // The line and the grip are one handle. A drag that starts on the line
  // resizes like one that starts on the grip, and a double click on the line
  // brings the default width back: on the grip a click folds the panel, so the
  // reset has its own area, which never toggles.
  it('resizes from a drag on the line and resets the width on a double click there', async () => {
    const user = userEvent.setup();
    const { onToggle, onResizeStart, onResizeReset, container } = renderHandle();
    const line = edgeResizer(container) as HTMLElement;
    expect(line).toHaveClass('cursor-col-resize', 'w-1.5', 'left-1');
    // The grip resizes for the keyboard: the line is the pointer's.
    expect(line).toHaveAttribute('aria-hidden', 'true');
    expect(line).not.toHaveAttribute('tabindex');

    fireEvent.pointerDown(line, { button: 0, clientX: 260 });
    expect(onResizeStart).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(line, { button: 2, clientX: 260 });
    expect(onResizeStart).toHaveBeenCalledTimes(1);

    await user.dblClick(line);
    expect(onResizeReset).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('centres the activity line drag target in the grip, inside the gutter', () => {
    const { container } = renderHandle({ side: 'right', name: 'activity', offset: '380px' });
    expect(edgeResizer(container)).toHaveClass('right-1', 'w-1.5');
  });

  // The divider takes the pointer only, so the grip resizes for the keyboard.
  // Which keys resize is the resize's business; Enter stays a toggle.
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

  // The grip is announced as a button that folds the panel. That the arrow
  // keys resize is said in its description and in its tooltip, and only where
  // they do.
  it('says that the arrow keys resize, on the grip of an open docked panel only', async () => {
    const user = userEvent.setup();
    const hint = 'The left and right arrow keys resize the panel.';
    const open = renderHandle();
    const grip = screen.getByRole('button', { name: 'Hide sidebar' });
    expect(grip).toHaveAccessibleDescription(hint);

    // Focus opens the tooltip. It shows the keys, and the description stays
    // the hint: the tooltip's own text would only repeat the name.
    await user.tab();
    expect(grip).toHaveFocus();
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Hide sidebar');
    expect(tooltip).toHaveTextContent('Resize');
    expect(tooltip).toHaveTextContent('← →');
    expect(grip).toHaveAccessibleDescription(hint);
    open.unmount();

    const folded = renderHandle({ open: false });
    expect(screen.getByRole('button', { name: 'Show sidebar' })).not.toHaveAccessibleDescription(
      hint,
    );
    await user.tab();
    expect(await screen.findByRole('tooltip')).not.toHaveTextContent('Resize');
    folded.unmount();

    const drawer = renderHandle({ drawer: true, offset: '100%' });
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).not.toHaveAccessibleDescription(
      hint,
    );
    drawer.unmount();

    // A panel that takes no keys promises none.
    renderHandle({ onResizeKey: undefined });
    expect(screen.getByRole('button', { name: 'Hide sidebar' })).not.toHaveAccessibleDescription(
      hint,
    );
  });

  it('starts no resize from a folded panel or from a secondary button', () => {
    const { onResizeStart, onResizeKey, container, unmount } = renderHandle({ open: false });
    const folded = screen.getByRole('button', { name: 'Show sidebar' });
    fireEvent.pointerDown(folded, { button: 0, clientX: 16 });
    fireEvent.keyDown(folded, { key: 'ArrowRight' });
    expect(onResizeStart).not.toHaveBeenCalled();
    expect(onResizeKey).not.toHaveBeenCalled();
    // Its line is a divider and nothing more.
    expect(edgeResizer(container)).toBeNull();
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

  // A narrow desktop window shows the page's scrollbar along the screen edge
  // where the closed activity drawer leaves its grip.
  it('stands beyond the scrollbar the page shows along its screen edge', () => {
    const closed = { drawer: true, open: false, offset: undefined } as const;
    const { unmount } = renderHandle({
      ...closed,
      side: 'right',
      name: 'activity',
      pageScrollbar: 6,
    });
    expect(screen.getByRole('button', { name: 'Show activity' }).parentElement).toHaveStyle({
      right: '12px',
      marginRight: '6px',
    });
    unmount();

    renderHandle({ ...closed, side: 'right', name: 'activity' });
    expect(
      screen.getByRole('button', { name: 'Show activity' }).parentElement?.style.marginRight,
    ).toBe('');
  });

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
    expect(edgeResizer(container)).toBeNull();
  });
});

// A docked panel the reader closes from a button of its own has no grip: its
// divider is the same line, and the only thing that resizes it.
describe('PanelEdgeDivider', () => {
  function renderDivider() {
    const onResizeStart = vi.fn();
    const onResizeKey = vi.fn();
    const onResizeReset = vi.fn();
    const view = render(
      <PanelEdgeDivider
        side="right"
        offset="380px"
        label="Resize discussion panel"
        controls="activity-panel"
        width={380}
        minWidth={300}
        maxWidth={540}
        onResizeStart={onResizeStart}
        onResizeKey={onResizeKey}
        onResizeReset={onResizeReset}
      />,
    );
    return { onResizeStart, onResizeKey, onResizeReset, ...view };
  }

  it('is a valued separator on the panel edge that says what it resizes', () => {
    const { container } = renderDivider();
    const separator = screen.getByRole('separator', { name: 'Resize discussion panel' });
    expect(separator.parentElement).toHaveStyle({ right: '380px' });
    expect(separator).toHaveAttribute('aria-orientation', 'vertical');
    expect(separator).toHaveAttribute('aria-controls', 'activity-panel');
    expect(separator).toHaveAttribute('aria-valuenow', '380');
    expect(separator).toHaveAttribute('aria-valuemin', '300');
    expect(separator).toHaveAttribute('aria-valuemax', '540');
    expect(separator).toHaveAttribute('aria-valuetext', '380 pixels');
    expect(separator).toHaveClass('cursor-col-resize', 'left-0');
    // The same line as beside a grip, and no grip.
    expect(edgeLine(container)).toHaveClass('w-px', 'bg-border', 'left-0', 'after:bg-primary');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('resizes with the pointer and with the keyboard, and resets on a double click', async () => {
    const user = userEvent.setup();
    const { onResizeStart, onResizeKey, onResizeReset } = renderDivider();
    const separator = screen.getByRole('separator', { name: 'Resize discussion panel' });

    fireEvent.pointerDown(separator, { button: 0, clientX: 900 });
    expect(onResizeStart).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(separator, { button: 2, clientX: 900 });
    expect(onResizeStart).toHaveBeenCalledTimes(1);

    // With no grip to carry the keys, the line takes the focus itself.
    await user.tab();
    expect(separator).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(onResizeKey).toHaveBeenCalledTimes(1);
    expect(onResizeKey.mock.calls[0][0].key).toBe('ArrowLeft');

    await user.dblClick(separator);
    expect(onResizeReset).toHaveBeenCalledTimes(1);
  });
});

describe('FoldedPanelStrip', () => {
  it('opens the panel on a click and stays out of the tab order and the accessibility tree', async () => {
    const onOpen = vi.fn();
    const { container } = render(<FoldedPanelStrip onOpen={onOpen} />);
    const strip = container.querySelector('button') as HTMLButtonElement;
    expect(strip).toHaveAttribute('aria-hidden', 'true');
    expect(strip).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByRole('button')).toBeNull();

    await userEvent.click(strip);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
