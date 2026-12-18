import { describe, expect, it } from 'vitest';
import type { GraphEdge } from '@/services/sprintGraph';
import {
  arcEdge,
  bandEdge,
  edgeGeometry,
  edgeKeys,
  edgeLabelPlacement,
  parallelBends,
} from './graphEdges';
import { NODE_H, NODE_W } from './graphTypes';

/** Whether (x, y) lies on the boundary of the card centered on `card`, give or take the gap. */
function onCardBoundary(x: number, y: number, card: { x: number; y: number }) {
  const dx = Math.abs(x - card.x) / (NODE_W / 2);
  const dy = Math.abs(y - card.y) / (NODE_H / 2);
  const reach = Math.max(dx, dy);
  return reach >= 1 && reach < 1.2;
}

describe('edge geometry on the map', () => {
  const source = { x: 0, y: 0 };

  it('starts and ends at the card boundaries, from any direction', () => {
    for (const target of [
      { x: 500, y: 0 },
      { x: 0, y: 300 },
      { x: -400, y: -260 },
      { x: 30, y: -400 },
    ]) {
      const geometry = edgeGeometry(source, target, 'force', 0);
      expect(onCardBoundary(geometry.sx, geometry.sy, source), JSON.stringify(target)).toBe(true);
      expect(onCardBoundary(geometry.tx, geometry.ty, target), JSON.stringify(target)).toBe(true);
      expect(geometry.d.startsWith(`M ${geometry.sx} ${geometry.sy} Q `)).toBe(true);
      expect(geometry.d.endsWith(` ${geometry.tx} ${geometry.ty}`)).toBe(true);
    }
  });

  it('bows to the same side of its direction, so opposite relations do not cover each other', () => {
    const target = { x: 600, y: 0 };
    const there = edgeGeometry(source, target, 'force', 0);
    const back = edgeGeometry(target, source, 'force', 0);
    expect(there.midY).toBeGreaterThan(5);
    expect(back.midY).toBeLessThan(-5);
    // The arrow head follows the curve into the card, not the straight line.
    expect(there.angle).toBeLessThan(0);
    expect(there.angle).toBeGreaterThan(-25);
  });

  it('limits the bow of a long relation and keeps a short one nearly straight', () => {
    const long = edgeGeometry(source, { x: 4000, y: 0 }, 'force', 0);
    expect(long.midY).toBeGreaterThan(15);
    expect(long.midY).toBeLessThan(26);
    // Two cards side by side: the relation leaves near the middle of the
    // card's side, not at its corner.
    const short = edgeGeometry(source, { x: 260, y: 0 }, 'force', 0);
    expect(short.midY).toBeLessThan(10);
    expect(Math.abs(short.sy)).toBeLessThan(NODE_H / 4);
    expect(Math.abs(short.ty)).toBeLessThan(NODE_H / 4);
  });

  it('draws a straight segment when there is no bend', () => {
    const geometry = arcEdge(source, { x: 500, y: 0 }, 0);
    expect(geometry.sy).toBeCloseTo(0);
    expect(geometry.midY).toBeCloseTo(0);
    expect(geometry.angle).toBeCloseTo(0);
  });
});

describe('edge geometry in the hierarchy', () => {
  it('leaves through the bottom of the upper card and enters the lower one from above', () => {
    const upper = { x: 0, y: 0 };
    const lower = { x: 300, y: 200 };
    const down = bandEdge(upper, lower);
    expect(down.sx).toBe(0);
    expect(down.sy).toBeGreaterThan(NODE_H / 2);
    expect(down.ty).toBeLessThan(200 - NODE_H / 2);
    expect(down.angle).toBe(90);
    const up = edgeGeometry(lower, upper, 'hierarchical', 0);
    expect(up.sy).toBeLessThan(200 - NODE_H / 2);
    expect(up.angle).toBe(-90);
  });

  it('joins two cards of one row with an arc over their tops', () => {
    const geometry = bandEdge({ x: 0, y: 0 }, { x: 456, y: 0 });
    expect(geometry.sy).toBeLessThan(-NODE_H / 2);
    expect(geometry.midY).toBeLessThan(geometry.sy);
    expect(geometry.angle).toBe(90);
  });
});

describe('parallelBends', () => {
  it('puts two relations between the same cards on either side, whichever way they point', () => {
    const edges: GraphEdge[] = [
      { source: 'a', target: 'b', label: 'CONSUMES' },
      { source: 'b', target: 'a', label: 'DERIVED_FROM' },
      { source: 'a', target: 'c', label: 'CONSUMES' },
    ];
    const bends = parallelBends(edges);
    expect(bends[2]).toBe(0);
    expect(bends[0]).not.toBe(0);
    const a = { x: 0, y: 0 };
    const b = { x: 600, y: 0 };
    const first = arcEdge(a, b, bends[0]);
    const second = arcEdge(b, a, bends[1]);
    expect(Math.sign(first.midY)).toBe(-Math.sign(second.midY));
    expect(Math.abs(first.midY - second.midY)).toBeGreaterThan(15);
  });
});

describe('edgeLabelPlacement', () => {
  it('sits beside the middle of the relation', () => {
    const geometry = arcEdge({ x: 0, y: 0 }, { x: 600, y: 0 }, 0);
    const placement = edgeLabelPlacement(geometry, 'derived from')!;
    expect(placement.x).toBeCloseTo(300);
    expect(Math.abs(placement.y)).toBeGreaterThan(8);
    expect(placement.width).toBeGreaterThan(60);
  });

  it('is left out when the relation is too short to carry it', () => {
    const geometry = arcEdge({ x: 0, y: 0 }, { x: 250, y: 0 }, 0);
    expect(edgeLabelPlacement(geometry, 'consumes contract')).toBeNull();
  });
});

describe('edgeKeys', () => {
  it('identifies a relation by its ends and label, and keeps duplicates apart', () => {
    const edges: GraphEdge[] = [
      { source: 'a', target: 'b', label: 'CONSUMES' },
      { source: 'a', target: 'b', label: 'CONSUMES' },
      { source: 'a', target: 'b', label: 'CITES' },
    ];
    const keys = edgeKeys(edges);
    expect(new Set(keys).size).toBe(3);
    // The same relation keeps its key when another one is added before it.
    const more = edgeKeys([{ source: 'x', target: 'y', label: 'CONSUMES' }, ...edges]);
    expect(more.slice(1)).toEqual(keys);
  });
});
