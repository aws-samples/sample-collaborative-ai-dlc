import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@/test/query';
import { GraphMinimap } from './GraphMinimap';
import type { LayoutNode } from './graphTypes';

const nodes: LayoutNode[] = [
  { id: 'intent', type: 'Intent', label: 'Intent', x: 0, y: 0, vx: 0, vy: 0 },
  { id: 'doc', type: 'Artifact', label: 'Doc', x: 900, y: 400, vx: 0, vy: 0 },
];
// A world twice as wide as the 160×100 map is: it is letterboxed top and bottom.
const worldBox = { x: -100, y: -100, width: 1600, height: 500 };

function renderMinimap(onNavigate?: (x: number, y: number) => void) {
  const { container } = render(
    <GraphMinimap
      nodes={nodes}
      filteredEdges={[{ source: 'intent', target: 'doc', label: 'CONTAINS' }]}
      filteredNodeIds={new Set(['intent', 'doc'])}
      nodeMap={new Map(nodes.map((node) => [node.id, node]))}
      viewBox={{ x: -100, y: -100, width: 800, height: 500 }}
      selectedNode={null}
      worldBox={worldBox}
      onNavigate={onNavigate}
    />,
  );
  const map = container.querySelector('svg.cursor-crosshair') as SVGSVGElement;
  vi.spyOn(map, 'getBoundingClientRect').mockReturnValue({
    x: 1000,
    y: 600,
    left: 1000,
    top: 600,
    width: 160,
    height: 100,
    right: 1160,
    bottom: 700,
    toJSON: () => ({}),
  } as DOMRect);
  return map;
}

describe('GraphMinimap', () => {
  it('moves the camera to the world point under a press', () => {
    const onNavigate = vi.fn();
    const map = renderMinimap(onNavigate);
    // 1600 world units across 160px: 10 units per px; the world is 50px tall,
    // centered in the 100px map, so it starts 25px below the top.
    fireEvent.pointerDown(map, { pointerId: 1, clientX: 1000 + 100, clientY: 600 + 25 + 40 });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    const [x, y] = onNavigate.mock.calls[0];
    expect(x).toBeCloseTo(-100 + 1000);
    expect(y).toBeCloseTo(-100 + 400);
  });

  it('follows a drag, and stops following once the pointer is released', () => {
    const onNavigate = vi.fn();
    const map = renderMinimap(onNavigate);
    fireEvent.pointerMove(map, { pointerId: 1, clientX: 1010, clientY: 650 });
    expect(onNavigate).not.toHaveBeenCalled();

    fireEvent.pointerDown(map, { pointerId: 1, clientX: 1010, clientY: 650 });
    fireEvent.pointerMove(map, { pointerId: 1, clientX: 1050, clientY: 650 });
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onNavigate.mock.calls[1][0]).toBeCloseTo(-100 + 500);

    fireEvent.pointerUp(map, { pointerId: 1 });
    fireEvent.pointerMove(map, { pointerId: 1, clientX: 1100, clientY: 650 });
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it('stays a plain picture without a navigation handler', () => {
    const map = renderMinimap();
    expect(() =>
      fireEvent.pointerDown(map, { pointerId: 1, clientX: 1050, clientY: 650 }),
    ).not.toThrow();
    expect(map).toHaveAttribute('aria-hidden', 'true');
  });
});
