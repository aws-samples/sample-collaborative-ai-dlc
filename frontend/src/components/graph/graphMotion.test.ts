import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GLIDE_TIME_CONSTANT,
  cameraPath,
  easeInOutCubic,
  flightDuration,
  glideDecay,
  prefersReducedMotion,
} from './graphMotion';
import type { ViewBox } from './graphTypes';

const center = (view: ViewBox) => ({
  x: view.x + view.width / 2,
  y: view.y + view.height / 2,
});

describe('cameraPath', () => {
  const near: ViewBox = { x: -400, y: -300, width: 800, height: 600 };
  const far: ViewBox = { x: 5600, y: 2700, width: 800, height: 600 };

  it('starts at the first view and ends exactly at the second', () => {
    const path = cameraPath(near, far);
    const start = path.at(0);
    expect(start.x).toBeCloseTo(near.x);
    expect(start.y).toBeCloseTo(near.y);
    expect(start.width).toBeCloseTo(near.width);
    expect(start.height).toBeCloseTo(near.height);
    expect(path.at(1)).toEqual(far);
  });

  it('zooms out on the way to a far target and travels straight toward it', () => {
    const path = cameraPath(near, far);
    const middle = path.at(0.5);
    expect(middle.width).toBeGreaterThan(near.width * 2);
    const from = center(near);
    const to = center(far);
    let previous = 0;
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const at = center(path.at(t));
      // On the line between the two centers, and always further along it.
      const along = (at.x - from.x) / (to.x - from.x);
      expect((at.y - from.y) / (to.y - from.y)).toBeCloseTo(along);
      expect(along).toBeGreaterThan(previous);
      previous = along;
    }
  });

  it('only zooms when both views share a center', () => {
    const wide: ViewBox = { x: -1600, y: -1200, width: 3200, height: 2400 };
    const path = cameraPath(near, wide);
    let previous = near.width;
    for (const t of [0.25, 0.5, 0.75]) {
      const at = path.at(t);
      expect(center(at).x).toBeCloseTo(0);
      expect(center(at).y).toBeCloseTo(0);
      expect(at.width).toBeGreaterThan(previous);
      previous = at.width;
    }
    expect(path.at(1)).toEqual(wide);
  });

  it('follows a change of the canvas shape', () => {
    const tall: ViewBox = { x: -400, y: -600, width: 800, height: 1200 };
    const halfway = cameraPath(near, tall).at(0.5);
    expect(halfway.height / halfway.width).toBeCloseTo((0.75 + 1.5) / 2);
  });
});

describe('flightDuration', () => {
  it('keeps a short hop quick and a long journey under a second', () => {
    const view: ViewBox = { x: 0, y: 0, width: 800, height: 600 };
    const hop = flightDuration(cameraPath(view, { ...view, x: 40 }));
    const journey = flightDuration(cameraPath(view, { ...view, x: 400_000 }));
    expect(hop).toBeGreaterThanOrEqual(260);
    expect(hop).toBeLessThan(400);
    expect(journey).toBe(900);
  });
});

describe('easing and glide', () => {
  it('eases in and out between 0 and 1', () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(0.5)).toBeCloseTo(0.5);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.1)).toBeLessThan(0.1);
    expect(easeInOutCubic(0.9)).toBeGreaterThan(0.9);
  });

  it('loses the same share of the speed whatever the frame rate', () => {
    expect(glideDecay(0)).toBe(1);
    expect(glideDecay(GLIDE_TIME_CONSTANT)).toBeCloseTo(1 / Math.E);
    expect(glideDecay(8) * glideDecay(8)).toBeCloseTo(glideDecay(16));
  });
});

describe('prefersReducedMotion', () => {
  const original = window.matchMedia;
  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: original,
    });
  });

  const withMatchMedia = (value: unknown) =>
    Object.defineProperty(window, 'matchMedia', { writable: true, configurable: true, value });

  it('follows the system setting', () => {
    const matchMedia = vi.fn((query: string) => ({ matches: query.includes('reduce') }));
    withMatchMedia(matchMedia);
    expect(prefersReducedMotion()).toBe(true);
    expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
    withMatchMedia(() => ({ matches: false }));
    expect(prefersReducedMotion()).toBe(false);
  });

  it('animates where the setting cannot be read', () => {
    withMatchMedia(undefined);
    expect(prefersReducedMotion()).toBe(false);
  });
});
