import { type GraphEdge } from '@/services/sprintGraph';
import { NODE_H, NODE_W, type LayoutMode, type LayoutNode } from './graphTypes';

// ---------------------------------------------------------------------------
// Edge geometry: where a relation leaves one card and reaches the other, the
// path between, and where its label and arrow head sit.
// ---------------------------------------------------------------------------

type Point = Pick<LayoutNode, 'x' | 'y'>;

export interface EdgeGeometry {
  /** Path from the source card's boundary to the target card's boundary. */
  d: string;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  /** Direction (degrees) in which the path arrives at the target. */
  angle: number;
  /** Middle of the visible path, and the unit normal there. */
  midX: number;
  midY: number;
  normalX: number;
  normalY: number;
  /** Length of the visible path, straight-line. */
  length: number;
}

/** Gap between a card's boundary and the end of a relation. */
const CARD_PAD = 3;
/** Sideways offset between two relations that join the same pair of cards. */
const PARALLEL_BEND = 22;

/** Distance from a card's center to its boundary along (dx, dy), plus the gap. */
function boundaryDistance(dx: number, dy: number, dist: number): number {
  return (
    Math.min(
      ((NODE_W / 2) * dist) / Math.max(0.001, Math.abs(dx)),
      ((NODE_H / 2) * dist) / Math.max(0.001, Math.abs(dy)),
    ) + CARD_PAD
  );
}

function degrees(dx: number, dy: number): number {
  return (Math.atan2(dy, dx) * 180) / Math.PI;
}

/**
 * Arc between two card boundaries that bows `bend` units to the right of its
 * direction (a straight segment when `bend` is 0). It meets the card rectangle
 * even when it arrives nearly vertically.
 */
export function arcEdge(s: Point, t: Point, bend: number): EdgeGeometry {
  const dx = t.x - s.x;
  const dy = t.y - s.y;
  const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
  const normalX = -dy / dist;
  const normalY = dx / dist;
  // Control point of the quadratic curve; the curve passes `bend` beside the chord.
  const cx = (s.x + t.x) / 2 + normalX * bend * 2;
  const cy = (s.y + t.y) / 2 + normalY * bend * 2;
  const leave = { x: cx - s.x, y: cy - s.y };
  const leaveDist = Math.max(Math.hypot(leave.x, leave.y), 1);
  const arrive = { x: t.x - cx, y: t.y - cy };
  const arriveDist = Math.max(Math.hypot(arrive.x, arrive.y), 1);
  const leavePad = Math.min(leaveDist / 2, boundaryDistance(leave.x, leave.y, leaveDist));
  const arrivePad = Math.min(arriveDist / 2, boundaryDistance(arrive.x, arrive.y, arriveDist));
  const sx = s.x + (leave.x / leaveDist) * leavePad;
  const sy = s.y + (leave.y / leaveDist) * leavePad;
  const tx = t.x - (arrive.x / arriveDist) * arrivePad;
  const ty = t.y - (arrive.y / arriveDist) * arrivePad;
  return {
    d: `M ${sx} ${sy} Q ${cx} ${cy} ${tx} ${ty}`,
    sx,
    sy,
    tx,
    ty,
    angle: degrees(arrive.x, arrive.y),
    midX: 0.25 * sx + 0.5 * cx + 0.25 * tx,
    midY: 0.25 * sy + 0.5 * cy + 0.25 * ty,
    normalX,
    normalY,
    length: Math.hypot(tx - sx, ty - sy),
  };
}

/**
 * Relation between two cards of the phase hierarchy: it leaves through the
 * bottom or top of a card and bends into the other, like a flow chart. Cards
 * in the same row are joined by an arc over their tops.
 */
export function bandEdge(s: Point, t: Point): EdgeGeometry {
  const half = NODE_H / 2 + CARD_PAD;
  const sameRow = Math.abs(t.y - s.y) < NODE_H;
  if (sameRow) {
    const sx = s.x;
    const sy = s.y - half;
    const tx = t.x;
    const ty = t.y - half;
    const lift = Math.min(96, 28 + Math.abs(tx - sx) * 0.12);
    const top = Math.min(sy, ty) - lift;
    return {
      d: `M ${sx} ${sy} C ${sx} ${top} ${tx} ${top} ${tx} ${ty}`,
      sx,
      sy,
      tx,
      ty,
      angle: 90,
      midX: (sx + tx) / 2,
      midY: (sy + ty + 6 * top) / 8,
      normalX: 0,
      normalY: -1,
      length: Math.hypot(tx - sx, ty - sy) + lift,
    };
  }
  const down = t.y > s.y;
  const sx = s.x;
  const sy = s.y + (down ? half : -half);
  const tx = t.x;
  const ty = t.y + (down ? -half : half);
  const midY = (sy + ty) / 2;
  const dx = tx - sx;
  const dy = ty - sy;
  const dist = Math.max(Math.hypot(dx, dy), 1);
  return {
    d: `M ${sx} ${sy} C ${sx} ${midY} ${tx} ${midY} ${tx} ${ty}`,
    sx,
    sy,
    tx,
    ty,
    angle: down ? 90 : -90,
    midX: (sx + tx) / 2,
    midY,
    normalX: -dy / dist,
    normalY: dx / dist,
    length: dist,
  };
}

/**
 * Sideways offset of each edge, so that two relations between the same pair of
 * cards (in either direction) run beside each other instead of on top.
 */
export function parallelBends(edges: readonly GraphEdge[]): number[] {
  const groups = new Map<string, number[]>();
  edges.forEach((edge, index) => {
    const key =
      edge.source < edge.target
        ? `${edge.source}\u0000${edge.target}`
        : `${edge.target}\u0000${edge.source}`;
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  const bends = Array.from<number>({ length: edges.length }).fill(0);
  for (const indexes of groups.values()) {
    if (indexes.length < 2) continue;
    indexes.forEach((index, position) => {
      const offset = (position - (indexes.length - 1) / 2) * PARALLEL_BEND;
      // The normal flips with the direction: keep the offset on one side of the pair.
      const forward = edges[index].source < edges[index].target;
      bends[index] = forward ? offset : -offset;
    });
  }
  return bends;
}

/** How far a relation on the map bows to one side: a share of its visible length, up to a limit. */
const BOW_SHARE = 0.09;
const BOW_MAX = 22;

/**
 * Path of a relation. On the map every relation bows slightly to the right of
 * its direction, so the relations of a hub fan out like a pinwheel and two
 * relations in opposite directions between the same cards do not cover each
 * other.
 */
export function edgeGeometry(s: Point, t: Point, mode: LayoutMode, bend: number): EdgeGeometry {
  if (mode === 'hierarchical') return bandEdge(s, t);
  const dx = t.x - s.x;
  const dy = t.y - s.y;
  const dist = Math.max(Math.hypot(dx, dy), 1);
  // Between two cards side by side there is little to bend: a bow as deep as
  // that of a long relation would leave such a card at its corner.
  const visible = Math.max(0, dist - 2 * boundaryDistance(dx, dy, dist));
  return arcEdge(s, t, Math.min(visible * BOW_SHARE, BOW_MAX) + bend);
}

const EDGE_LABEL_OFFSET = 12;

/** Pill beside the middle of the visible path, along its normal; none when the path is too short. */
export function edgeLabelPlacement(geometry: EdgeGeometry, text: string) {
  const width = text.length * 6.2 + 14;
  if (geometry.length < width + 24) return null;
  return {
    x: geometry.midX + geometry.normalX * EDGE_LABEL_OFFSET,
    y: geometry.midY + geometry.normalY * EDGE_LABEL_OFFSET,
    width,
    text,
  };
}

/** Stable identity of a relation, so a filter or a new record does not remount the others. */
export function edgeKeys(edges: readonly GraphEdge[]): string[] {
  const seen = new Map<string, number>();
  return edges.map((edge) => {
    const base = `${edge.source}\u0000${edge.target}\u0000${edge.label}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count ? `${base}\u0000${count}` : base;
  });
}
