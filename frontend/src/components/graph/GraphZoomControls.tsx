import { useTranslation } from 'react-i18next';
import type { CSSProperties, Ref } from 'react';
import { Plus, Minus, Maximize2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { type ViewBox, widthToSliderT, sliderTToWidth } from './graphTypes';

export interface GraphZoomControlsProps {
  viewBox: ViewBox;
  onViewBoxChange: (vb: ViewBox) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitToContent: () => void;
  /** Extra distance (px) from the right / bottom edge so the bar clears a docked panel. */
  offset?: { right?: number; bottom?: number };
  ref?: Ref<HTMLDivElement>;
}

const ICON_BUTTON =
  'flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-95';

const SLIDER =
  'shrink-0 cursor-pointer appearance-none bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
  'h-8 w-20 md:h-20 md:w-8 md:[writing-mode:vertical-lr] md:[direction:rtl] ' +
  '[&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:bg-muted ' +
  '[&::-webkit-slider-runnable-track]:h-1 md:[&::-webkit-slider-runnable-track]:h-auto md:[&::-webkit-slider-runnable-track]:w-1 ' +
  '[&::-webkit-slider-thumb]:-mt-1.5 md:[&::-webkit-slider-thumb]:mt-0 md:[&::-webkit-slider-thumb]:-ml-1.5 ' +
  '[&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full ' +
  '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-background [&::-webkit-slider-thumb]:bg-foreground/70 [&::-webkit-slider-thumb]:shadow ' +
  '[&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-muted ' +
  '[&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-foreground/70';

export function GraphZoomControls({
  viewBox,
  onViewBoxChange,
  onZoomIn,
  onZoomOut,
  onFitToContent,
  offset,
  ref,
}: GraphZoomControlsProps) {
  const { t: translate } = useTranslation();
  const style: CSSProperties = {};
  if (offset?.right) style.right = offset.right;
  if (offset?.bottom) style.bottom = offset.bottom;

  return (
    <div
      ref={ref}
      role="group"
      aria-label={translate('graphZoomControls.graphZoomControls')}
      style={style}
      className={cn(
        'absolute z-10 flex items-center gap-1 rounded-lg border bg-background/95 p-1 shadow-sm backdrop-blur-sm',
        // In the corner: the middle of the canvas edge belongs to the app
        // shell's panel grip.
        'bottom-3 right-3 flex-row md:flex-col',
      )}
    >
      <button
        type="button"
        onClick={onZoomIn}
        aria-label={translate('graphZoomControls.zoomIn')}
        className={ICON_BUTTON}
      >
        <Plus className="h-4 w-4" />
      </button>
      <input
        type="range"
        min={0}
        max={1}
        step={0.005}
        value={widthToSliderT(viewBox.width)}
        onChange={(e) => {
          const t = parseFloat(e.target.value);
          const newW = sliderTToWidth(t);
          const aspect = viewBox.height / viewBox.width;
          const newH = newW * aspect;
          const cx = viewBox.x + viewBox.width / 2;
          const cy = viewBox.y + viewBox.height / 2;
          onViewBoxChange({ x: cx - newW / 2, y: cy - newH / 2, width: newW, height: newH });
        }}
        aria-label={translate('graphZoomControls.zoomLevel')}
        title={translate('graphZoomControls.zoomLevel')}
        className={SLIDER}
      />
      <button
        type="button"
        onClick={onZoomOut}
        aria-label={translate('graphZoomControls.zoomOut')}
        className={ICON_BUTTON}
      >
        <Minus className="h-4 w-4" />
      </button>
      <div className="h-6 border-l md:my-0.5 md:h-auto md:w-6 md:border-l-0 md:border-t" />
      <button
        type="button"
        onClick={onFitToContent}
        aria-label={translate('graphKeyboardHelp.fitToContent')}
        title={translate('graphZoomControls.fitToContent0')}
        className={ICON_BUTTON}
      >
        <Maximize2 className="h-4 w-4" />
      </button>
    </div>
  );
}
