import { useRef, type MouseEvent, type PointerEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/** Width of the strip a folded side panel keeps on its screen edge. */
export const FOLDED_PANEL_WIDTH = 16;

// A press that travelled further than this before its release resized the
// panel; it was not a click on the grip.
const DRAG_THRESHOLD = 4;

interface PanelEdgeHandleProps {
  side: 'left' | 'right';
  open: boolean;
  /** CSS length from that screen edge to the panel's divider. */
  offset: string;
  /** What the label calls the panel: "Hide sidebar", "Show activity". */
  name: string;
  /** The shortcut as the tooltip shows it, and as `aria-keyshortcuts` announces it. */
  shortcutHint: string;
  keyShortcuts: string;
  controls: string;
  onToggle: () => void;
  /** Dragging the grip of an open panel resizes it, like the rest of its divider. */
  onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  /** Something is running in the folded panel. */
  live?: boolean;
}

/**
 * The control of a docked side panel, on the divider it moves: click the grip
 * to fold the panel into a strip on the screen edge, click it again to bring
 * the panel back. The grip stays on the divider in both states.
 */
export function PanelEdgeHandle({
  side,
  open,
  offset,
  name,
  shortcutHint,
  keyShortcuts,
  controls,
  onToggle,
  onResizeStart,
  live = false,
}: PanelEdgeHandleProps) {
  const pressX = useRef<number | null>(null);
  // The chevron points where the divider will travel.
  const pointsLeft = side === 'left' ? open : !open;
  const Chevron = pointsLeft ? ChevronLeft : ChevronRight;
  const label = `${open ? 'Hide' : 'Show'} ${name}`;

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    pressX.current = event.clientX;
    if (open) onResizeStart(event);
  };
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    // A keyboard activation has no travel to measure (`detail` is 0).
    const dragged =
      event.detail > 0 &&
      pressX.current !== null &&
      Math.abs(event.clientX - pressX.current) > DRAG_THRESHOLD;
    pressX.current = null;
    if (!dragged) onToggle();
  };

  return (
    // A zero-width anchor on the divider: only the grip takes the pointer.
    <div
      style={{ [side]: offset }}
      className="group pointer-events-none absolute inset-y-0 z-30 w-0"
    >
      {/* The divider lights up with the grip: the whole edge is what moves. */}
      <span
        aria-hidden="true"
        className="absolute inset-y-0 -left-px w-0.5 bg-primary opacity-0 transition-opacity group-hover:opacity-100 group-active:opacity-100 group-has-[:focus-visible]:opacity-100"
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onPointerDown={handlePointerDown}
            onClick={handleClick}
            aria-label={label}
            aria-expanded={open}
            aria-controls={controls}
            aria-keyshortcuts={keyShortcuts}
            className={cn(
              'pointer-events-auto absolute left-0 top-1/2 flex h-10 w-4 -translate-x-1/2 -translate-y-1/2 cursor-pointer touch-none flex-col items-center justify-center gap-0.5 rounded-full shadow-sm ring-2 ring-background transition-[background-color,color,height] motion-reduce:transition-none',
              // Grey at rest, like a sheet grabber: it shows on the sidebar and on the page.
              'bg-[color-mix(in_oklab,var(--muted-foreground)_55%,var(--background))] text-background',
              'hover:h-12 hover:bg-primary hover:text-primary-foreground active:bg-primary active:text-primary-foreground',
              'focus-visible:bg-primary focus-visible:text-primary-foreground focus-visible:outline-none focus-visible:ring-ring',
              // The pointer target is 24 px wide; the grip looks slimmer.
              'before:absolute before:-inset-1 before:content-[""]',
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
            <Chevron className="h-3.5 w-3.5" strokeWidth={2.5} aria-hidden="true" />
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
 * panel for the pointer; the grip on its divider carries the name, the state
 * and the keyboard focus.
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
