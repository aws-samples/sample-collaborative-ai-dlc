import { describe, expect, it } from 'vitest';
import { fireEvent, render } from '@/test/query';
import { GraphBackdrop, gridFor } from './GraphBackdrop';

describe('gridFor', () => {
  it('puts a dot on the world origin and moves it with the camera', () => {
    // 1 world unit = 1 px; the origin is in the middle of the canvas.
    const centered = gridFor({ x: -500, y: -300, width: 1000, height: 600 }, 1000, 600)!;
    expect(centered.spacing).toBe(40);
    // Dots are drawn in the middle of their cell.
    expect((500 - (centered.x + centered.spacing / 2)) % centered.spacing).toBeCloseTo(0);
    expect((300 - (centered.y + centered.spacing / 2)) % centered.spacing).toBeCloseTo(0);

    const panned = gridFor({ x: -487, y: -300, width: 1000, height: 600 }, 1000, 600)!;
    expect(panned.x - centered.x).toBeCloseTo(-13);
    expect(panned.y).toBeCloseTo(centered.y);
  });

  it('keeps the dots a comfortable distance apart at every zoom', () => {
    for (const width of [300, 700, 1600, 4000, 12000]) {
      const grid = gridFor({ x: 0, y: 0, width, height: width * 0.6 }, 1000, 600)!;
      expect(grid.spacing, `view ${width}`).toBeGreaterThanOrEqual(20);
      expect(grid.spacing, `view ${width}`).toBeLessThan(80);
    }
  });

  it('follows the letterboxing of a view that does not match the canvas shape', () => {
    // A square view in a wide canvas is centered: 200px free on each side.
    const grid = gridFor({ x: 0, y: 0, width: 600, height: 600 }, 1000, 600)!;
    expect((200 - (grid.x + grid.spacing / 2)) % grid.spacing).toBeCloseTo(0);
  });

  it('has no grid before the canvas is measured', () => {
    expect(gridFor({ x: 0, y: 0, width: 800, height: 600 }, 0, 0)).toBeNull();
  });
});

describe('GraphBackdrop', () => {
  it('is decoration: hidden from assistive technology and out of the way of the pointer', () => {
    const { container } = render(
      <div>
        <GraphBackdrop viewBox={{ x: 0, y: 0, width: 800, height: 600 }} width={800} height={600} />
      </div>,
    );
    const backdrop = container.querySelector('.graph-backdrop') as HTMLElement;
    expect(backdrop).toHaveAttribute('aria-hidden', 'true');
    expect(backdrop.style.getPropertyValue('--graph-grid')).toBe('40px');
  });

  it('lights the grid around a mouse pointer and lets go when it leaves', () => {
    const { container } = render(
      <div>
        <GraphBackdrop viewBox={{ x: 0, y: 0, width: 800, height: 600 }} width={800} height={600} />
      </div>,
    );
    const stage = container.firstElementChild as HTMLElement;
    const backdrop = container.querySelector('.graph-backdrop') as HTMLElement;

    fireEvent.pointerMove(stage, { pointerType: 'touch', clientX: 10, clientY: 10 });
    expect(backdrop).not.toHaveAttribute('data-pointer');

    fireEvent.pointerMove(stage, { pointerType: 'mouse', clientX: 120, clientY: 80 });
    expect(backdrop).toHaveAttribute('data-pointer');
    expect(backdrop.style.getPropertyValue('--graph-pointer-x')).toBe('120px');
    expect(backdrop.style.getPropertyValue('--graph-pointer-y')).toBe('80px');

    fireEvent.pointerLeave(stage);
    expect(backdrop).not.toHaveAttribute('data-pointer');
  });
});
