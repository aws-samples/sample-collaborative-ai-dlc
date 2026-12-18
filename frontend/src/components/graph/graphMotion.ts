import { type ViewBox } from './graphTypes';

// ---------------------------------------------------------------------------
// Motion helpers for the canvas: camera paths, easing and the reduced-motion
// switch. Everything here is pure; the canvas owns the animation frames.
// ---------------------------------------------------------------------------

/** True when the person asked the system for less motion: animations become jumps. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export const easeInOutCubic = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export interface CameraPath {
  /** The camera at progress `t` in [0, 1]. */
  at: (t: number) => ViewBox;
  /** Perceived length of the move; a longer path deserves a longer flight. */
  length: number;
}

const RHO = Math.SQRT2;

/**
 * The smooth camera move of van Wijk and Nuij ("Smooth and efficient zooming
 * and panning"): a far target is reached by zooming out, travelling and
 * zooming back in, at a constant perceived speed, instead of sliding across
 * the map at one zoom level.
 */
export function cameraPath(from: ViewBox, to: ViewBox): CameraPath {
  const ux0 = from.x + from.width / 2;
  const uy0 = from.y + from.height / 2;
  const w0 = Math.max(from.width, 1e-6);
  const ux1 = to.x + to.width / 2;
  const uy1 = to.y + to.height / 2;
  const w1 = Math.max(to.width, 1e-6);
  const aspect0 = from.height / w0;
  const aspect1 = to.height / w1;
  const dx = ux1 - ux0;
  const dy = uy1 - uy0;
  const d2 = dx * dx + dy * dy;

  const box = (cx: number, cy: number, width: number, t: number): ViewBox => {
    const height = width * (aspect0 + (aspect1 - aspect0) * t);
    return { x: cx - width / 2, y: cy - height / 2, width, height };
  };

  if (d2 < 1e-12) {
    const s = Math.log(w1 / w0) / RHO;
    return {
      length: Math.abs(s),
      at: (t) => (t >= 1 ? { ...to } : box(ux0, uy0, w0 * Math.exp(RHO * t * s), t)),
    };
  }

  const d1 = Math.sqrt(d2);
  const b0 = (w1 * w1 - w0 * w0 + 4 * d2) / (2 * w0 * 2 * d1);
  const b1 = (w1 * w1 - w0 * w0 - 4 * d2) / (2 * w1 * 2 * d1);
  const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0);
  const r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
  const s = (r1 - r0) / RHO;
  const coshR0 = Math.cosh(r0);
  return {
    length: Math.abs(s),
    at: (t) => {
      if (t >= 1) return { ...to };
      const along = t * s;
      const u = (w0 / (2 * d1)) * (coshR0 * Math.tanh(RHO * along + r0) - Math.sinh(r0));
      return box(ux0 + u * dx, uy0 + u * dy, (w0 * coshR0) / Math.cosh(RHO * along + r0), t);
    },
  };
}

/** Flight time for a camera path: short hops are quick, long journeys stay under a second. */
export function flightDuration(path: CameraPath): number {
  return clamp(240 + path.length * 260, 260, 900);
}

// ---------------------------------------------------------------------------
// Momentum after a pan: the camera keeps the release velocity and slows down.
// ---------------------------------------------------------------------------

/** Time constant (ms) of the glide after a pan is released. */
export const GLIDE_TIME_CONSTANT = 280;
/** Release speed (screen px per ms) below which a pan simply stops. */
export const GLIDE_MIN_SPEED = 0.12;

/** Fraction of the velocity left after `elapsed` ms of gliding. */
export function glideDecay(elapsed: number): number {
  return Math.exp(-elapsed / GLIDE_TIME_CONSTANT);
}
