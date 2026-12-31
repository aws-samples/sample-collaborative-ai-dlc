import { uiI18n } from '@/lib/i18n';
import type { CSSProperties } from 'react';
import { History, Pause, Play, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { formatReplayTime, type ReplayPlan } from './graphReplay';

export interface GraphReplayBarProps {
  plan: ReplayPlan;
  /** Steps played so far; null while the replay is off. */
  step: number | null;
  playing: boolean;
  /** Records on the map now, and once the replay has finished. */
  shown: number;
  total: number;
  onStart: () => void;
  onTogglePlay: () => void;
  onStep: (step: number) => void;
  onExit: () => void;
  /** Width (px) a docked panel covers on the right, so the bar centers on what is left. */
  insetRight?: number;
}

const ICON_BUTTON =
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const SLIDER =
  'h-8 min-w-0 flex-1 cursor-pointer appearance-none bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
  '[&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-muted ' +
  '[&::-webkit-slider-thumb]:-mt-1.5 [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none ' +
  '[&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-background ' +
  '[&::-webkit-slider-thumb]:bg-foreground/70 [&::-webkit-slider-thumb]:shadow ' +
  '[&::-moz-range-track]:h-1 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-muted ' +
  '[&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-foreground/70';

/**
 * Replays how the graph was built: records appear in the order they were
 * created. Off, it is one button; on, a play button and a scrubber.
 */
export function GraphReplayBar({
  plan,
  step,
  playing,
  shown,
  total,
  onStart,
  onTogglePlay,
  onStep,
  onExit,
  insetRight = 0,
}: GraphReplayBarProps) {
  // Centered on the canvas area a docked panel leaves free.
  const style: CSSProperties | undefined = insetRight
    ? ({ '--graph-inset-right': `${insetRight}px` } as CSSProperties)
    : undefined;
  const position =
    'absolute z-10 md:left-[calc((100%-var(--graph-inset-right,0px))/2)] md:-translate-x-1/2';

  if (step === null) {
    return (
      <div className={cn(position, 'bottom-3 left-3')} style={style}>
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="bg-background/95 shadow-sm backdrop-blur-sm"
          onClick={onStart}
          title={uiI18n.t('graphReplayBar.replayHowThisGraphWasBuilt')}
        >
          <History />
          {uiI18n.t('graphReplayBar.replay')}
        </Button>
      </div>
    );
  }

  const atEnd = step >= plan.steps.length;
  const moment =
    step > 0
      ? formatReplayTime(plan.steps[step - 1].time)
      : uiI18n.t('graphReplayBar.beforeTheFirstRecord');
  const progress = uiI18n.t('graphReplayBar.shownOfTotalRecords', { shown, total });

  return (
    <div
      role="group"
      aria-label={uiI18n.t('graphReplayBar.replay')}
      style={style}
      className={cn(
        position,
        'inset-x-3 bottom-14 flex items-center gap-1 rounded-lg border bg-background/95 p-1 shadow-sm backdrop-blur-sm',
        'md:right-auto md:bottom-3 md:w-[min(34rem,calc(100%-var(--graph-inset-right,0px)-8rem))]',
      )}
    >
      <button
        type="button"
        onClick={onTogglePlay}
        aria-label={
          playing
            ? uiI18n.t('graphReplayBar.pauseReplay')
            : atEnd
              ? uiI18n.t('graphReplayBar.replayFromTheStart')
              : uiI18n.t('graphReplayBar.playReplay')
        }
        className={ICON_BUTTON}
      >
        {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
      </button>
      <input
        type="range"
        min={0}
        max={plan.steps.length}
        step={1}
        value={step}
        onChange={(event) => onStep(Number(event.target.value))}
        aria-label={uiI18n.t('graphReplayBar.replayPosition')}
        aria-valuetext={`${moment}, ${progress}`}
        className={SLIDER}
      />
      <div className="min-w-0 shrink-0 px-1.5 text-right leading-tight" aria-live="off">
        <div className="truncate text-xs font-medium tabular-nums">{moment}</div>
        <div className="text-2xs tabular-nums text-muted-foreground">{progress}</div>
      </div>
      <button
        type="button"
        onClick={onExit}
        aria-label={uiI18n.t('graphReplayBar.endReplay')}
        className={ICON_BUTTON}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
