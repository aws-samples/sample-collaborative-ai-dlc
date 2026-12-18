import { useEffect, useRef, type CSSProperties } from 'react';
import { type ViewBox } from './graphTypes';

/** World distance between two dots of the grid at its finest level. */
const GRID_UNIT = 40;
/** Dots stay between these distances on screen; the grid changes level beyond. */
const GRID_MIN_PX = 20;
const GRID_MAX_PX = 80;

export interface GraphBackdropProps {
  viewBox: ViewBox;
  /** Size of the canvas in screen pixels; 0 before it is measured. */
  width: number;
  height: number;
}

/** Screen spacing and offset of the dot grid for a camera, so the dots move with the map. */
export function gridFor(viewBox: ViewBox, width: number, height: number) {
  const scale = Math.min(width / viewBox.width, height / viewBox.height);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  let spacing = GRID_UNIT * scale;
  while (spacing < GRID_MIN_PX) spacing *= 4;
  while (spacing >= GRID_MAX_PX) spacing /= 4;
  // The SVG centers its view box in the canvas; a dot sits on the world origin.
  const originX = (width - viewBox.width * scale) / 2 - viewBox.x * scale;
  const originY = (height - viewBox.height * scale) / 2 - viewBox.y * scale;
  return { spacing, x: originX - spacing / 2, y: originY - spacing / 2 };
}

/**
 * Layer behind the graph: slow drifting colour and a dot grid that pans and
 * zooms with the camera and brightens around the pointer. Decoration only.
 */
export function GraphBackdrop({ viewBox, width, height }: GraphBackdropProps) {
  const ref = useRef<HTMLDivElement>(null);

  // The pointer position goes straight into CSS: no render per mouse move.
  useEffect(() => {
    const backdrop = ref.current;
    const stage = backdrop?.parentElement;
    if (!backdrop || !stage) return;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      const rect = stage.getBoundingClientRect();
      backdrop.style.setProperty('--graph-pointer-x', `${event.clientX - rect.left}px`);
      backdrop.style.setProperty('--graph-pointer-y', `${event.clientY - rect.top}px`);
      backdrop.dataset.pointer = '';
    };
    const onLeave = () => {
      delete backdrop.dataset.pointer;
    };
    stage.addEventListener('pointermove', onMove);
    stage.addEventListener('pointerleave', onLeave);
    return () => {
      stage.removeEventListener('pointermove', onMove);
      stage.removeEventListener('pointerleave', onLeave);
    };
  }, []);

  const grid = gridFor(viewBox, width, height);
  const style = grid
    ? ({
        '--graph-grid': `${grid.spacing}px`,
        '--graph-grid-x': `${grid.x}px`,
        '--graph-grid-y': `${grid.y}px`,
      } as CSSProperties)
    : undefined;

  return (
    <div ref={ref} aria-hidden="true" className="graph-backdrop" style={style}>
      <div className="graph-aurora">
        <i />
        <i />
        <i />
      </div>
      <div className="graph-grid" />
      <div className="graph-grid graph-grid-lit" />
    </div>
  );
}
