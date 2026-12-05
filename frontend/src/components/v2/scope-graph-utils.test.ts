import { describe, expect, it } from 'vitest';
import {
  computeLayout,
  dependencyEdgePath,
  EDGE_ARROW_LENGTH,
  NODE_H,
  NODE_W,
} from './scope-graph-utils';

const phases = ['a', 'b', 'c'].map((path) => ({ path, name: path }));
const nodes = phases.flatMap(({ path }) =>
  [0, 1, 2, 3].map((order) => ({ stageId: `${path}${order}`, phasePath: path, order })),
);
const layout = computeLayout(nodes, phases);

// Sample the rendered line/Bezier geometry, so the assertion covers the route
// between its endpoints as well as the anchors.
function samplePath(path: string) {
  let start = [0, 0];
  const points: number[][] = [];
  for (const command of path.match(/[MLCQ][^MLCQ]*/g) ?? []) {
    const values = command
      .slice(1)
      .match(/-?\d+(?:\.\d+)?/g)!
      .map(Number);
    const end = values.slice(-2);
    if (command[0] !== 'M') {
      for (let i = 0; i <= 100; i++) {
        const t = i / 100;
        const u = 1 - t;
        points.push(
          [0, 1].map((axis) =>
            command[0] === 'C'
              ? u ** 3 * start[axis] +
                3 * u ** 2 * t * values[axis] +
                3 * u * t ** 2 * values[axis + 2] +
                t ** 3 * end[axis]
              : command[0] === 'Q'
                ? u ** 2 * start[axis] + 2 * u * t * values[axis] + t ** 2 * end[axis]
                : u * start[axis] + t * end[axis],
          ),
        );
      }
    }
    start = end;
  }
  return points;
}

describe('dependency routes', () => {
  it.each([
    ['a0', 'a1'],
    ['a1', 'a0'],
    ['a0', 'a2'],
    ['a2', 'a0'],
    ['a0', 'a3'],
    ['a0', 'b0'],
    ['b0', 'a0'],
    ['a0', 'b2'],
    ['a2', 'b0'],
    ['b2', 'a0'],
    ['a0', 'c0'],
    ['c0', 'a0'],
    ['a2', 'c0'],
    ['c0', 'a2'],
    ['c2', 'c3'],
  ])('%s → %s stays outside every stage card and inside the graph', (fromId, toId) => {
    const from = layout.positions.get(fromId)!;
    const to = layout.positions.get(toId)!;
    const path = dependencyEdgePath(from, to);
    expect(path).not.toContain('C');
    if (from.y !== to.y || to.x <= from.x) expect(path).toContain('Q');
    const points = samplePath(path);
    expect(points.length).toBeGreaterThan(0);
    expect(points[0]).toEqual([from.x + NODE_W, from.y + NODE_H / 2]);
    expect(points.at(-1)).toEqual([to.x - EDGE_ARROW_LENGTH, to.y + NODE_H / 2]);
    // A nonzero horizontal final segment keeps the marker aimed at the card,
    // including routes around intervening phases.
    const commands = path.match(/[MLCQ][^MLCQ]*/g)!;
    const last = commands.at(-1)!;
    const controls = (last[0] === 'L' ? commands.at(-2)! : last)
      .slice(1)
      .match(/-?\d+(?:\.\d+)?/g)!
      .map(Number);
    const [tangentX, tangentY] = last[0] === 'L' ? controls.slice(-2) : controls.slice(-4, -2);
    expect(tangentX).toBeLessThan(to.x - EDGE_ARROW_LENGTH);
    expect(tangentY).toBe(to.y + NODE_H / 2);
    const intersections = [...layout.positions.values()]
      .filter((node) =>
        points.some(
          ([x, y]) =>
            x > node.x + 0.01 &&
            x < node.x + NODE_W - 0.01 &&
            y > node.y + 0.01 &&
            y < node.y + NODE_H - 0.01,
        ),
      )
      .map((node) => node.stageId);
    expect(intersections).toEqual([]);
    expect(
      points.every(([x, y]) => x >= 0 && x <= layout.width && y >= 20 && y <= layout.height),
    ).toBe(true);
  });

  it('branches from a common output through the gap above each of three targets', () => {
    const from = layout.positions.get('a0')!;
    const exits: string[] = [];
    for (const order of [1, 2, 3]) {
      const to = layout.positions.get(`a${order}`)!;
      const previous = layout.positions.get(`a${order - 1}`)!;
      const path = dependencyEdgePath(from, to);
      exits.push(path.split(' L ')[0]);
      const crossing = samplePath(path).filter(
        ([x, y]) => x >= to.x && x <= to.x + NODE_W && y > previous.y + NODE_H && y < to.y,
      );
      expect(crossing.length).toBeGreaterThan(0);
      expect(Math.min(...crossing.map(([x]) => x))).toBeLessThan(to.x + 6);
      expect(Math.max(...crossing.map(([x]) => x))).toBeGreaterThan(to.x + NODE_W - 6);
      const heights = crossing.map(([, y]) => y);
      expect(Math.min(...heights)).toBeCloseTo(Math.max(...heights), 8);
    }
    expect(new Set(exits).size).toBe(1);
  });
});
