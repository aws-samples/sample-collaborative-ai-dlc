import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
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

// A docked panel's grip stands in the page gutter beside its divider, not on
// it: the sidebar's scrollbar runs down the panel side of the left divider.
// The gutter is the 24 px between the divider and the page's content; the
// 14 px grip stands in its middle, 5 px from either. Where the page's own
// scrollbar runs down the divider, the gutter starts beyond it (see
// `pageScrollbar`). The line the grip draws out on hover runs through its
// middle.
const DOCKED = {
  left: { grip: 'left-[5px]', line: 'left-[11px]' },
  right: { grip: 'right-[5px]', line: 'right-[11px]' },
} as const;
// What takes the click is the whole gutter, not the 14 px that show: 24 px is
// the floor for a target, and all the room there is between the divider (or
// the page's scrollbar) and the page's content.
const DOCKED_TARGET = 'before:-inset-x-[5px]';

// A closed drawer has no edge on screen: its grip stands in the page gutter,
// 2 px from the screen edge, and its 44 px wide target grows towards the page.
// A target that reached off the screen would give the shell room to scroll.
const CLOSED_DRAWER_OFFSET = '12px';
const DRAWER_TARGET = {
  open: 'before:-inset-x-3',
  left: 'before:-left-0.5 before:-right-[22px]',
  right: 'before:-left-[22px] before:-right-0.5',
} as const;

interface PanelEdgeHandleProps {
  side: 'left' | 'right';
  open: boolean;
  /**
   * CSS length from that screen edge to the panel's edge. A closed drawer has
   * no edge on screen: leave it out.
   */
  offset?: string;
  /**
   * Width in px of the scrollbar the page shows along that edge right now. The
   * grip stands beyond it, in the gutter the scrollbar leaves.
   */
  pageScrollbar?: number;
  /** What the label calls the panel: "Hide sidebar", "Show activity". */
  name: string;
  /** The shortcut as the tooltip shows it, and as `aria-keyshortcuts` announces it. */
  shortcutHint: string;
  keyShortcuts: string;
  controls: string;
  onToggle: () => void;
  /** Dragging the grip of an open docked panel resizes it. */
  onResizeStart?: (event: PointerEvent<HTMLElement>) => void;
  /** So do the arrow keys while that grip has focus. */
  onResizeKey?: (event: KeyboardEvent<HTMLElement>) => void;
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
 * panel folds into a strip on the screen edge and its grip stays beside the
 * divider; a drawer slides away and leaves its grip on the screen edge. The
 * grip is also the only thing that resizes an open docked panel: the divider
 * is a plain border.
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
  const label = `${open ? 'Hide' : 'Show'} ${name}`;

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
    // A zero-width anchor on the panel's edge, or on the near side of the
    // scrollbar that runs down it: only the grip takes the pointer.
    <div
      style={{
        [side]: offset ?? CLOSED_DRAWER_OFFSET,
        [side === 'left' ? 'marginLeft' : 'marginRight']: pageScrollbar || undefined,
      }}
      className={cn('group pointer-events-none absolute inset-y-0 z-30 w-0', className)}
    >
      {/* The grip draws itself out into a line over the full height: the whole
      edge is what moves. It runs through the grip, clear of the scrollbars. */}
      {!drawer && (
        <span
          aria-hidden="true"
          data-slot="edge-line"
          className={cn(
            'absolute inset-y-0 w-0.5 scale-y-0 bg-primary transition-transform duration-300 ease-out motion-reduce:transition-none',
            'group-hover:scale-y-100 group-active:scale-y-100 group-has-[:focus-visible]:scale-y-100',
            DOCKED[side].line,
          )}
        />
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            id={id}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onClick={handleClick}
            onKeyDown={!drawer && open ? onResizeKey : undefined}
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
                    'h-10 w-3.5 touch-none hover:h-12',
                    DOCKED_TARGET,
                    // Without its halo, the grip and its line are one shape.
                    'hover:ring-transparent active:ring-transparent',
                    DOCKED[side].grip,
                  ),
              // Grey at rest, like a sheet grabber: it shows on the sidebar and on the page.
              'bg-[color-mix(in_oklab,var(--muted-foreground)_55%,var(--background))] text-background',
              'hover:bg-primary hover:text-primary-foreground active:bg-primary active:text-primary-foreground',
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
          <span className="flex items-center gap-2">
            {label}
            <kbd
              aria-hidden="true"
              className="rounded border border-primary-foreground/30 px-1 font-mono text-2xs leading-4"
            >
              {shortcutHint}
            </kbd>
          </span>
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

/**
 * What a folded panel leaves on its screen edge. The whole strip opens the
 * panel for the pointer; the grip beside it carries the name, the state and
 * the keyboard focus.
 */
export function FoldedPanelStrip({ side, onOpen }: { side: 'left' | 'right'; onOpen: () => void }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      onClick={onOpen}
      className={cn(
        'h-full w-full cursor-pointer bg-sidebar transition-colors hover:bg-primary/15',
        side === 'left' ? 'border-r' : 'border-l',
      )}
    />
  );
}
