import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useId, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/** Width of the strip a folded side panel keeps on its screen edge. */
export const FOLDED_PANEL_WIDTH = 16;

// A press that travelled further than this before its release resized the
// panel; it was not a click on the grip.
const DRAG_THRESHOLD = 4;

// On a drawer's grip, a press that travels this far the way the chevron points
// has pulled the drawer, like a tap would. Up to TAP_SLOP it is a tap that
// wobbled; in between, and the wrong way, it is nothing.
const SWIPE_THRESHOLD = 24;
const TAP_SLOP = 10;

// The divider runs through the centre of the 14 px grip, behind its chevron.
// Both stay in the 24 px page gutter, clear of the sidebar's scrollbar and
// the page's scrollbar (see AppShell). The grip takes clicks over 24 px; the
// line takes drags within 3 px of its centre.
// The sidebar's target is the whole gutter. The page's scrollbar runs in the
// first 4 px of the activity gutter, so that target starts beyond it and
// reaches 4 px over the edge of the panel instead.
// The line is thin and grey at rest and uses the primary colour on hover or
// focus. Dragging it resizes the panel; double-clicking resets the width.
const DOCKED = {
  left: {
    grip: 'left-0',
    target: 'before:left-0 before:-right-[10px]',
    line: 'left-[7px] -translate-x-1/2',
    resizer: 'left-1',
  },
  right: {
    grip: 'right-0',
    target: 'before:-left-[6px] before:-right-1',
    line: 'right-[7px] translate-x-1/2',
    resizer: 'right-1',
  },
} as const;
const RESIZER_CLASS =
  'pointer-events-auto absolute inset-y-0 w-1.5 cursor-col-resize touch-none focus-visible:outline-none';
const KBD_CLASS = 'rounded border border-primary-foreground/30 px-1 font-mono text-2xs leading-4';

// A closed drawer has no edge on screen: its grip stands in the page gutter,
// 2 px from the screen edge, and its 44 px wide target grows towards the page.
// A target that reached off the screen would give the shell room to scroll.
const CLOSED_DRAWER_OFFSET = '12px';
const DRAWER_TARGET = {
  open: 'before:-inset-x-3',
  left: 'before:-left-0.5 before:-right-[22px]',
  right: 'before:-left-[22px] before:-right-0.5',
} as const;

/**
 * The line a docked panel's handle is made of. It is the panel's divider, so
 * the panel draws no border of its own on that edge.
 */
function EdgeLine({ className }: { className: string }) {
  return (
    <span
      aria-hidden="true"
      data-slot="edge-line"
      className={cn(
        'absolute inset-y-0 w-px bg-border',
        // The primary colour grows over it from the grip's height: the whole
        // edge is what moves.
        'after:absolute after:inset-y-0 after:w-0.5 after:scale-y-0 after:bg-primary after:transition-transform after:duration-300 after:ease-out after:content-[""] motion-reduce:after:transition-none',
        'group-hover:after:scale-y-100 group-active:after:scale-y-100 group-has-[:focus-visible]:after:scale-y-100',
        className,
      )}
    />
  );
}

interface PanelEdgeHandleProps {
  side: 'left' | 'right';
  open: boolean;
  /**
   * CSS length from that screen edge to the panel's edge. A closed drawer has
   * no edge on screen: leave it out.
   */
  offset?: string;
  /**
   * Width in px of the scrollbar the page shows along that screen edge right
   * now. A closed drawer's grip stands beyond it. A docked panel needs none:
   * the shell keeps the page's scrollbar out of the grip's gutter.
   */
  pageScrollbar?: number;
  /** What the label calls the panel: "Hide sidebar", "Show activity". */
  name: string;
  /** The shortcut as the tooltip shows it, and as `aria-keyshortcuts` announces it. */
  shortcutHint: string;
  keyShortcuts: string;
  controls: string;
  onToggle: () => void;
  /** Dragging the grip or the line of an open docked panel resizes it. */
  onResizeStart?: (event: PointerEvent<HTMLElement>) => void;
  /** So do the arrow keys while that grip has focus. */
  onResizeKey?: (event: KeyboardEvent<HTMLElement>) => void;
  /** A double click on the line brings the default width back. */
  onResizeReset?: () => void;
  /** Something is running in the closed panel. */
  live?: boolean;
  /**
   * The panel is a drawer over the page (below the inline breakpoint), not a
   * docked column. Its grip is finger-sized, sits on the drawer's edge, and
   * answers to a swipe as well as a tap.
   */
  drawer?: boolean;
  /** Placement overrides: vertical extent, visibility. */
  className?: string;
  id?: string;
}

/**
 * The one control of a side panel, where the panel meets the page: click the
 * grip to close the panel, click it again to bring the panel back. A docked
 * panel folds into a strip on the screen edge and its grip stays on the
 * divider; a drawer slides away and leaves its grip on the screen edge. The
 * grip and the divider line it is attached to are one handle, and the only
 * thing that resizes an open docked panel.
 */
export function PanelEdgeHandle({
  side,
  open,
  offset,
  pageScrollbar = 0,
  name,
  shortcutHint,
  keyShortcuts,
  controls,
  onToggle,
  onResizeStart,
  onResizeKey,
  onResizeReset,
  live = false,
  drawer = false,
  className,
  id,
}: PanelEdgeHandleProps) {
  const pressX = useRef<number | null>(null);
  const swiped = useRef(false);
  // The chevron points where the panel's edge will travel.
  const pointsLeft = side === 'left' ? open : !open;
  const Chevron = pointsLeft ? ChevronLeft : ChevronRight;
  const { t } = useTranslation();
  const label = t(open ? 'shell.hide' : 'shell.show', { name });
  // The grip is a button that folds the panel: nothing about it says that the
  // arrow keys resize, so its tooltip and its description do.
  const keyResizable = !drawer && open && onResizeKey !== undefined;
  const resizeHintId = useId();

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    pressX.current = event.clientX;
    swiped.current = false;
    // A swipe leaves the grip: keep its moves coming.
    if (drawer) event.currentTarget.setPointerCapture?.(event.pointerId);
    else if (open) onResizeStart?.(event);
  };
  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (!drawer || pressX.current === null || swiped.current) return;
    const travel = event.clientX - pressX.current;
    if (pointsLeft ? travel < -SWIPE_THRESHOLD : travel > SWIPE_THRESHOLD) {
      swiped.current = true;
      onToggle();
    }
  };
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    // A keyboard activation has no travel to measure (`detail` is 0).
    const byPointer = event.detail > 0;
    const dragged =
      byPointer &&
      pressX.current !== null &&
      Math.abs(event.clientX - pressX.current) > (drawer ? TAP_SLOP : DRAG_THRESHOLD);
    pressX.current = null;
    // The swipe already toggled.
    if (byPointer && swiped.current) {
      swiped.current = false;
      return;
    }
    if (!dragged) onToggle();
  };

  return (
    // A zero-width anchor on the panel's edge: only the grip and the line take
    // the pointer.
    <div
      style={{
        [side]: offset ?? CLOSED_DRAWER_OFFSET,
        [side === 'left' ? 'marginLeft' : 'marginRight']: pageScrollbar || undefined,
      }}
      className={cn('group pointer-events-none absolute inset-y-0 z-30 w-0', className)}
    >
      {/* Behind the grip so the centred line does not cover its chevron. */}
      {!drawer && (
        <EdgeLine className={cn(DOCKED[side].line, 'after:left-1/2 after:-translate-x-1/2')} />
      )}
      {/* Under the grip, which keeps its whole target at its own height. With
      the keyboard the grip resizes, so this takes the pointer only. */}
      {!drawer && open && onResizeStart && (
        <div
          aria-hidden="true"
          data-slot="edge-resizer"
          onPointerDown={(event) => event.button === 0 && onResizeStart(event)}
          onDoubleClick={onResizeReset}
          className={cn(RESIZER_CLASS, DOCKED[side].resizer)}
        />
      )}
      {keyResizable && (
        <span id={resizeHintId} hidden>
          {t('panelEdgeHandle.arrowKeysResize')}
        </span>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            id={id}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onClick={handleClick}
            onKeyDown={keyResizable ? onResizeKey : undefined}
            // Only where it applies: the attribute would otherwise replace the
            // description the open tooltip gives the other grips.
            {...(keyResizable && { 'aria-describedby': resizeHintId })}
            aria-label={label}
            aria-expanded={open}
            aria-controls={controls}
            aria-keyshortcuts={keyShortcuts}
            className={cn(
              'pointer-events-auto absolute top-1/2 flex -translate-y-1/2 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-full shadow-sm ring-2 ring-background transition-[background-color,color,height] motion-reduce:transition-none before:absolute before:-inset-y-1 before:content-[""]',
              drawer
                ? cn(
                    // Centred on the edge; a vertical scroll may start on it.
                    'left-0 h-14 w-5 -translate-x-1/2 touch-pan-y',
                    DRAWER_TARGET[open ? 'open' : side],
                  )
                : cn(
                    'h-10 w-3.5 touch-none group-hover:h-12',
                    DOCKED[side].target,
                    // Without its halo, the grip and its line are one shape.
                    'group-hover:ring-transparent group-active:ring-transparent',
                    DOCKED[side].grip,
                  ),
              // Grey at rest, like a sheet grabber: it shows on the sidebar and
              // on the page. The pointer on the line darkens the grip with it.
              'bg-[color-mix(in_oklab,var(--muted-foreground)_55%,var(--background))] text-background',
              'group-hover:bg-primary group-hover:text-primary-foreground group-active:bg-primary group-active:text-primary-foreground',
              'focus-visible:bg-primary focus-visible:text-primary-foreground focus-visible:outline-none focus-visible:ring-ring',
            )}
          >
            {live && !open && (
              <span
                aria-hidden="true"
                data-slot="live-dot"
                className="rounded-full bg-background p-0.5"
              >
                <span className="relative flex h-1.5 w-1.5">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-agent-running opacity-75 motion-safe:animate-ping" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-agent-running" />
                </span>
              </span>
            )}
            <Chevron
              className={drawer ? 'h-4 w-4' : 'h-3.5 w-3.5'}
              strokeWidth={2.5}
              aria-hidden="true"
            />
          </button>
        </TooltipTrigger>
        <TooltipContent side={side === 'left' ? 'right' : 'left'} sideOffset={10}>
          <span className="flex items-center justify-between gap-2">
            {label}
            <kbd aria-hidden="true" className={KBD_CLASS}>
              {shortcutHint}
            </kbd>
          </span>
          {keyResizable && (
            <span className="mt-1 flex items-center justify-between gap-2">
              {t('panelEdgeHandle.resize')}
              <kbd aria-hidden="true" className={KBD_CLASS}>
                ← →
              </kbd>
            </span>
          )}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

interface PanelEdgeDividerProps {
  side: 'left' | 'right';
  /** CSS length from that screen edge to the panel's edge. */
  offset: string;
  /** What the separator is called: "Resize discussion panel". */
  label: string;
  controls: string;
  /** The panel's width now, and the range a resize can reach. */
  width: number;
  minWidth: number;
  maxWidth: number;
  onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  onResizeKey: (event: KeyboardEvent<HTMLElement>) => void;
  onResizeReset: () => void;
}

/**
 * The divider of a docked panel that has no grip, because the reader closes it
 * from a button of its own. It is the same line and answers to the pointer in
 * the same way; with no grip to carry them, the line itself takes the focus
 * and the arrow keys, and announces the width.
 */
export function PanelEdgeDivider({
  side,
  offset,
  label,
  controls,
  width,
  minWidth,
  maxWidth,
  onResizeStart,
  onResizeKey,
  onResizeReset,
}: PanelEdgeDividerProps) {
  return (
    <div
      style={{ [side]: offset }}
      className="group pointer-events-none absolute inset-y-0 z-30 w-0"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-controls={controls}
        aria-valuenow={width}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        aria-valuetext={uiI18n.t('shell.pixels', { width })}
        tabIndex={0}
        onPointerDown={(event) => event.button === 0 && onResizeStart(event)}
        onKeyDown={onResizeKey}
        onDoubleClick={onResizeReset}
        // With no grip or gutter, keep the target on the panel boundary and
        // extend it away from the scrollbar.
        className={cn(RESIZER_CLASS, side === 'left' ? '-left-px' : 'left-0')}
      />
      <EdgeLine className={side === 'left' ? 'right-0 after:left-0' : 'left-0 after:right-0'} />
    </div>
  );
}

/**
 * What a folded panel leaves on its screen edge. The whole strip opens the
 * panel for the pointer; the grip beside it carries the name, the state and
 * the keyboard focus, and its line is the strip's divider.
 */
export function FoldedPanelStrip({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      onClick={onOpen}
      className="h-full w-full cursor-pointer bg-sidebar transition-colors hover:bg-primary/15"
    />
  );
}
