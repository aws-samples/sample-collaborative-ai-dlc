import { describe, expect, it } from 'vitest';
import type { GraphEdge } from '@/services/sprintGraph';
import { settleForceLayout } from './graphForce';
import { NODE_H, NODE_W, type LayoutNode } from './graphTypes';

/** Records on a circle, as the canvas places them before the forces act. */
function onCircle(ids: Array<[id: string, type: string]>): LayoutNode[] {
  return ids.map(([id, type], index) => {
    const angle = (2 * Math.PI * index) / ids.length;
    return {
      id,
      type,
      label: id,
      x: 400 * Math.cos(angle),
      y: 400 * Math.sin(angle),
      vx: 0,
      vy: 0,
    };
  });
}

// An intent with two documents; the first has six items.
const records: Array<[string, string]> = [
  ['intent', 'Intent'],
  ['requirements', 'Artifact'],
  ['design', 'Artifact'],
  ...Array.from({ length: 6 }, (_, index): [string, string] => [`fr-${index}`, 'Requirement']),
  ['question', 'Question'],
];
const edges: GraphEdge[] = [
  ...records.slice(1).map(([id]) => ({ source: 'intent', target: id, label: 'CONTAINS' })),
  ...Array.from({ length: 6 }, (_, index) => ({
    source: 'requirements',
    target: `fr-${index}`,
    label: 'HAS_ITEM',
  })),
  { source: 'design', target: 'requirements', label: 'DERIVED_FROM' },
  { source: 'question', target: 'design', label: 'DISCUSSES' },
];

const settled = () => {
  const nodes = onCircle(records);
  settleForceLayout(nodes, edges, { rootId: 'intent' });
  return new Map(nodes.map((node) => [node.id, node]));
};
const distance = (a: LayoutNode, b: LayoutNode) => Math.hypot(a.x - b.x, a.y - b.y);

describe('settleForceLayout', () => {
  it('keeps the record the map is about in the center', () => {
    const byId = settled();
    expect(byId.get('intent')).toMatchObject({ x: 0, y: 0 });
    // The other records surround it: they are not all on one side.
    const others = [...byId.values()].filter((node) => node.id !== 'intent');
    expect(others.some((node) => node.x < 0)).toBe(true);
    expect(others.some((node) => node.x > 0)).toBe(true);
    expect(others.some((node) => node.y < 0)).toBe(true);
    expect(others.some((node) => node.y > 0)).toBe(true);
  });

  it('leaves no card sitting on another', () => {
    const nodes = [...settled().values()];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        // The center of one card is never under the other; what still touches
        // at the edges is for the overlap pass that follows.
        const apart =
          Math.abs(nodes[i].x - nodes[j].x) >= NODE_W / 2 ||
          Math.abs(nodes[i].y - nodes[j].y) >= NODE_H / 2;
        expect(apart, `${nodes[i].id} / ${nodes[j].id}`).toBe(true);
      }
    }
  });

  it('gathers the items of a document around that document, not around the intent', () => {
    const byId = settled();
    const items = Array.from({ length: 6 }, (_, index) => byId.get(`fr-${index}`)!);
    const mean = (to: LayoutNode) =>
      items.reduce((sum, item) => sum + distance(item, to), 0) / items.length;
    const toDocument = mean(byId.get('requirements')!);
    expect(toDocument).toBeLessThan(mean(byId.get('intent')!) * 0.9);
    expect(toDocument).toBeLessThan(mean(byId.get('design')!) * 0.7);
  });

  it('spreads wider than tall, like the canvas', () => {
    const many: Array<[string, string]> = [
      ['intent', 'Intent'],
      ...Array.from({ length: 30 }, (_, index): [string, string] => [`doc-${index}`, 'Artifact']),
    ];
    const nodes = onCircle(many);
    settleForceLayout(
      nodes,
      many.slice(1).map(([id]) => ({ source: 'intent', target: id, label: 'CONTAINS' })),
      { rootId: 'intent' },
    );
    const xs = nodes.map((node) => node.x);
    const ys = nodes.map((node) => node.y);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(Math.max(...ys) - Math.min(...ys));
  });

  it('does not move a record that is being held', () => {
    const nodes = onCircle(records);
    const held = nodes.find((node) => node.id === 'design')!;
    held.pinned = true;
    const { x, y } = held;
    settleForceLayout(nodes, edges, { rootId: 'intent' });
    expect(held).toMatchObject({ x, y });
  });

  it('settles a map without a known root, and gives the same result every time', () => {
    const first = onCircle(records);
    const second = onCircle(records);
    settleForceLayout(first, edges);
    settleForceLayout(second, edges);
    expect(first.map((node) => [node.x, node.y])).toEqual(second.map((node) => [node.x, node.y]));
    expect(first.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
  });
});
