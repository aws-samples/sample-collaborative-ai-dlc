import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@/test/query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { GraphCanvas } from './GraphCanvas';
import type { GraphNode, GraphEdge } from '@/services/sprintGraph';
import { MIN_READABLE_CARD_W, NODE_H, NODE_W } from './graphTypes';

// How the camera and the cards move when motion is allowed. GraphCanvas.test.tsx
// runs with reduced motion and covers where they end up.

const WIDTH = 1180;
const HEIGHT = 780;

const NODES: GraphNode[] = [
  { id: 'intent', type: 'Intent', label: 'Saved payment methods' },
  { id: 'requirements', type: 'Artifact', label: 'Requirements' },
  { id: 'stories', type: 'Artifact', label: 'User stories' },
  { id: 'design', type: 'Artifact', label: 'Application design' },
  { id: 'fr-1', type: 'Requirement', label: 'FR-1 Save a card' },
  { id: 'question', type: 'Question', label: 'How many cards?' },
];
const EDGES: GraphEdge[] = [
  { source: 'intent', target: 'requirements', label: 'CONTAINS' },
  { source: 'intent', target: 'stories', label: 'CONTAINS' },
  { source: 'intent', target: 'design', label: 'CONTAINS' },
  { source: 'intent', target: 'question', label: 'CONTAINS' },
  { source: 'requirements', target: 'fr-1', label: 'HAS_ITEM' },
  { source: 'stories', target: 'requirements', label: 'DERIVED_FROM' },
  { source: 'design', target: 'stories', label: 'CONSUMES' },
];

const canvasRect = {
  x: 0,
  y: 0,
  left: 0,
  top: 0,
  width: WIDTH,
  height: HEIGHT,
  right: WIDTH,
  bottom: HEIGHT,
  toJSON: () => ({}),
} as DOMRect;
const isCanvasSvg = (element: Element) =>
  element.tagName.toLowerCase() === 'svg' && element.getAttribute('role') === 'group';

const rectOf = (left: number, top: number, width: number, height: number) =>
  ({
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  }) as DOMRect;

// The record panel is a card on the right of the canvas, a gutter away from its edge.
const PANEL_WIDTH = 320;
const PANEL_GUTTER = 24;
const panelRect = rectOf(WIDTH - PANEL_GUTTER - PANEL_WIDTH, 12, PANEL_WIDTH, HEIGHT - 24);
const isRecordPanel = (element: Element) =>
  element.getAttribute('aria-label')?.endsWith(' details') ?? false;

// The zoom bar stands in the bottom right corner of what the panel leaves free.
const ZOOM_BAR = { width: 42, height: 207, margin: 12 };
const isZoomBar = (element: Element) =>
  element.getAttribute('aria-label') === 'Graph zoom controls';
const zoomBarRect = (element: Element) => {
  const fromRight = parseFloat((element as HTMLElement).style.right) || ZOOM_BAR.margin;
  return rectOf(
    WIDTH - fromRight - ZOOM_BAR.width,
    HEIGHT - ZOOM_BAR.margin - ZOOM_BAR.height,
    ZOOM_BAR.width,
    ZOOM_BAR.height,
  );
};
// What the camera keeps free on the right: an overlay and 12 px beside it.
// The zoom bar stands directly beside an open panel.
const ZOOM_INSET = ZOOM_BAR.margin + ZOOM_BAR.width + 12;
const PANEL_INSET = PANEL_GUTTER + PANEL_WIDTH + 12;
const ZOOM_INSET_BESIDE_PANEL = ZOOM_BAR.width + 12;

const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      // A desktop that has not asked for reduced motion.
      matches: query.includes('min-width'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  // jsdom lays nothing out: give the canvas and its SVG a size.
  const originalRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const isStage = this.classList.contains('flex-1') && this.classList.contains('relative');
    if (isStage || isCanvasSvg(this)) return canvasRect;
    if (isRecordPanel(this)) return panelRect;
    return isZoomBar(this) ? zoomBarRect(this) : originalRect.call(this);
  });
  for (const [property, size] of [
    ['clientWidth', WIDTH],
    ['clientHeight', HEIGHT],
  ] as const) {
    Object.defineProperty(Element.prototype, property, {
      configurable: true,
      get(this: Element) {
        return isCanvasSvg(this) ? size : 0;
      },
    });
  }
});

afterEach(() => {
  Object.defineProperty(Element.prototype, 'clientWidth', originalClientWidth);
  Object.defineProperty(Element.prototype, 'clientHeight', originalClientHeight);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

async function renderMap(nodes = NODES, edges = EDGES) {
  let result: ReturnType<typeof render>;
  await act(async () => {
    result = render(
      <TooltipProvider>
        <GraphCanvas nodes={nodes} edges={edges} />
      </TooltipProvider>,
    );
  });
  await advance(16);
  const svg = result!.container.querySelector('svg[role="group"]') as SVGSVGElement;
  return { ...result!, svg };
}

/** The map once the opening has finished. */
async function renderSettledMap() {
  const rendered = await renderMap();
  await advance(1600);
  return rendered;
}

const view = (svg: SVGSVGElement) => svg.getAttribute('viewBox')!.split(' ').map(Number);
const centerOf = ([x, y, width, height]: number[]) => [x + width / 2, y + height / 2];
const freeCenterOf = ([x, y, width, height]: number[]) => [
  x + ((WIDTH - ZOOM_INSET) / 2) * (width / WIDTH),
  y + height / 2,
];
const positionOf = (card: Element) =>
  card
    .getAttribute('transform')!
    .match(/translate\(([^,]+), ([^)]+)\)/)!
    .slice(1)
    .map(Number);

describe('GraphCanvas opening', () => {
  it('opens on an overview and moves in to the readable view', async () => {
    const { svg } = await renderMap();
    const first = view(svg);
    await advance(400);
    const underway = view(svg);
    await advance(1200);
    const rest = view(svg);

    expect(first[2]).toBeGreaterThan(rest[2] * 1.05);
    expect(underway[2]).toBeLessThan(first[2]);
    expect(underway[2]).toBeGreaterThan(rest[2]);
    // It closes in on one point instead of sliding across the map: the one in
    // the middle of what the zoom bar leaves free.
    expect(freeCenterOf(first)[0]).toBeCloseTo(freeCenterOf(rest)[0], 0);
    expect(freeCenterOf(first)[1]).toBeCloseTo(freeCenterOf(rest)[1], 0);
    expect((NODE_W * WIDTH) / rest[2]).toBeGreaterThanOrEqual(MIN_READABLE_CARD_W);

    await advance(600);
    expect(view(svg)).toEqual(rest);
  });

  it('lets the cards arrive in waves from the record the map is about', async () => {
    const { svg } = await renderMap();
    const arrival = (name: string) => {
      const card = screen.getByRole('button', { name });
      const style = (card.querySelector('.graph-node-enter') as SVGGElement).style;
      return {
        position: positionOf(card),
        fromX: parseFloat(style.getPropertyValue('--graph-from-x')),
        fromY: parseFloat(style.getPropertyValue('--graph-from-y')),
        delay: parseFloat(style.getPropertyValue('--graph-delay')),
      };
    };
    const root = arrival('Intent: Saved payment methods');
    const document = arrival('Artifact: Requirements');
    const item = arrival('Requirement: FR-1 Save a card');

    expect(root).toMatchObject({ fromX: 0, fromY: 0, delay: 0 });
    // A document leaves the intent; its item leaves the document, one wave later.
    expect(document.position[0] + document.fromX).toBeCloseTo(root.position[0]);
    expect(document.position[1] + document.fromY).toBeCloseTo(root.position[1]);
    expect(item.position[0] + item.fromX).toBeCloseTo(document.position[0]);
    expect(item.position[1] + item.fromY).toBeCloseTo(document.position[1]);
    expect(document.delay).toBeGreaterThan(root.delay);
    expect(item.delay).toBeGreaterThan(document.delay);
    expect(svg.querySelector('.graph-node-ping')).toBeNull();
  });

  it('marks a record that joins the map later with a ring, and leaves the others still', async () => {
    const { rerender, container } = await renderSettledMap();
    const before = positionOf(screen.getByRole('button', { name: 'Artifact: Requirements' }));
    await act(async () => {
      rerender(
        <TooltipProvider>
          <GraphCanvas
            nodes={[...NODES, { id: 'fr-2', type: 'Requirement', label: 'FR-2 List cards' }]}
            edges={[...EDGES, { source: 'requirements', target: 'fr-2', label: 'HAS_ITEM' }]}
          />
        </TooltipProvider>,
      );
    });
    await advance(16);
    const rings = container.querySelectorAll('.graph-node-ping');
    expect(rings).toHaveLength(1);
    expect(rings[0].closest('g[role="button"]')).toHaveAttribute(
      'aria-label',
      'Requirement: FR-2 List cards',
    );
    // The cards that were there glide to make room; none is replaced.
    await advance(900);
    const after = positionOf(screen.getByRole('button', { name: 'Artifact: Requirements' }));
    expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeLessThan(400);
  });
});

describe('GraphCanvas camera flights', () => {
  it('builds quick zoom steps on each other and flies back out to fit', async () => {
    const { svg } = await renderSettledMap();
    const rest = view(svg);

    await act(async () => {
      for (let step = 0; step < 3; step++) fireEvent.keyDown(window, { key: '+' });
    });
    await advance(500);
    const zoomed = view(svg);
    expect(zoomed[2]).toBeCloseTo(rest[2] * 0.75 ** 3, 3);
    expect(centerOf(zoomed)[0]).toBeCloseTo(centerOf(rest)[0], 3);

    await act(async () => {
      fireEvent.keyDown(window, { key: '0' });
    });
    await advance(120);
    const underway = view(svg);
    expect(underway[2]).toBeGreaterThan(zoomed[2]);
    expect(underway[2]).toBeLessThan(rest[2]);
    await advance(1000);
    const fitted = view(svg);
    expect(fitted[2]).toBeCloseTo(rest[2], 3);
    expect(fitted[0]).toBeCloseTo(rest[0], 3);
  });

  it('hands the camera over when the wheel is used during a flight', async () => {
    const { svg } = await renderSettledMap();
    await act(async () => {
      for (let step = 0; step < 3; step++) fireEvent.keyDown(window, { key: '+' });
    });
    await advance(500);
    await act(async () => {
      fireEvent.keyDown(window, { key: '0' });
    });
    await advance(100);
    await act(async () => {
      fireEvent.wheel(svg, { deltaY: 100, clientX: WIDTH / 2, clientY: HEIGHT / 2 });
    });
    const taken = view(svg);
    await advance(1000);
    expect(view(svg)).toEqual(taken);
  });

  it('flies to a double-clicked card, shows it at actual size and leaves it open', async () => {
    const { svg } = await renderSettledMap();
    const card = screen.getByRole('button', { name: 'Artifact: User stories' });
    await act(async () => {
      // A double click arrives as two clicks first; the first opens the record,
      // which by itself would refit the map around the panel.
      fireEvent.click(card, { detail: 1 });
      fireEvent.click(card, { detail: 2 });
      fireEvent.doubleClick(card);
    });
    await advance(1000);
    // One screen pixel per map unit, the card in the middle of what the panel
    // and the zoom bar beside it leave free: the full height of the canvas.
    const focused = view(svg);
    expect(focused[2]).toBeCloseTo(WIDTH);
    const [x, y] = positionOf(card);
    expect(x - focused[0]).toBeCloseTo((WIDTH - PANEL_INSET - ZOOM_INSET_BESIDE_PANEL) / 2);
    expect(y - focused[1]).toBeCloseTo(HEIGHT / 2);
    expect(card).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the zoom the reader chose when a record opens and closes', async () => {
    const { svg } = await renderSettledMap();
    await act(async () => {
      for (let step = 0; step < 3; step++) fireEvent.keyDown(window, { key: '+' });
    });
    await advance(500);
    const chosen = view(svg);

    // This close, a card nearly fills what the panel will leave free: the
    // camera travels to it, no closer and no further away.
    const card = screen.getByRole('button', { name: 'Requirement: FR-1 Save a card' });
    await act(async () => {
      fireEvent.click(card, { detail: 1 });
    });
    await advance(1000);
    const opened = view(svg);
    expect(opened.slice(0, 2)).not.toEqual(chosen.slice(0, 2));
    expect(opened[2]).toBeCloseTo(chosen[2]);
    expect(opened[3]).toBeCloseTo(chosen[3]);
    const [x, y] = positionOf(card);
    const unit = opened[2] / WIDTH;
    const freeRight = opened[0] + (WIDTH - PANEL_INSET - ZOOM_INSET_BESIDE_PANEL) * unit;
    expect(x - NODE_W / 2).toBeGreaterThanOrEqual(opened[0] - 0.001);
    expect(x + NODE_W / 2).toBeLessThanOrEqual(freeRight + 0.001);
    expect(y - NODE_H / 2).toBeGreaterThanOrEqual(opened[1] - 0.001);
    expect(y + NODE_H / 2).toBeLessThanOrEqual(opened[1] + opened[3] + 0.001);

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await advance(1000);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(view(svg)).toEqual(opened);
  });
});

describe('GraphCanvas pan and pinch', () => {
  const mouse = (x: number, y: number) => ({
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    clientX: x,
    clientY: y,
  });
  const touch = (id: number, x: number, y: number) => ({
    pointerId: id,
    pointerType: 'touch',
    button: 0,
    clientX: x,
    clientY: y,
  });

  async function drag(svg: SVGSVGElement, pauseBeforeRelease: number) {
    await act(async () => {
      fireEvent.pointerDown(svg, mouse(700, 400));
    });
    for (const x of [680, 650, 610, 560]) {
      await advance(16);
      await act(async () => {
        fireEvent.pointerMove(svg, mouse(x, 400));
      });
    }
    await advance(pauseBeforeRelease);
    await act(async () => {
      fireEvent.pointerUp(svg, mouse(560, 400));
    });
  }

  it('keeps moving after a pan is released in motion, and comes to rest', async () => {
    const { svg } = await renderSettledMap();
    const before = view(svg);
    await drag(svg, 0);
    const released = view(svg);
    // 140px to the left on a canvas shown at `unit` world units per px.
    const unit = before[2] / WIDTH;
    expect(released[0] - before[0]).toBeCloseTo(140 * unit, 3);

    await advance(200);
    const gliding = view(svg);
    expect(gliding[0]).toBeGreaterThan(released[0] + 5);
    expect(gliding[1]).toBeCloseTo(released[1]);
    expect(gliding[2]).toBe(released[2]);

    await advance(4000);
    const rest = view(svg);
    expect(rest[0]).toBeGreaterThan(gliding[0]);
    await advance(500);
    expect(view(svg)).toEqual(rest);
  });

  it('stops where the pointer stopped when the pan was held before release', async () => {
    const { svg } = await renderSettledMap();
    await drag(svg, 200);
    const released = view(svg);
    await advance(500);
    expect(view(svg)).toEqual(released);
  });

  it('zooms with two fingers around the point between them', async () => {
    const { svg } = await renderSettledMap();
    const before = view(svg);
    const worldAt = (box: number[], x: number, y: number) => [
      box[0] + (x / WIDTH) * box[2],
      box[1] + (y / HEIGHT) * box[3],
    ];
    const held = worldAt(before, 500, 400);

    await act(async () => {
      fireEvent.pointerDown(svg, touch(1, 400, 400));
      fireEvent.pointerDown(svg, touch(2, 600, 400));
    });
    await act(async () => {
      // The fingers spread to twice the distance and drift 100px to the right.
      fireEvent.pointerMove(svg, touch(1, 400, 400));
      fireEvent.pointerMove(svg, touch(2, 800, 400));
    });
    const pinched = view(svg);
    expect(pinched[2]).toBeCloseTo(before[2] / 2);
    expect(pinched[3]).toBeCloseTo(before[3] / 2);
    const under = worldAt(pinched, 600, 400);
    expect(under[0]).toBeCloseTo(held[0]);
    expect(under[1]).toBeCloseTo(held[1]);

    // One finger lifts: the other pans on from here without a jump.
    await act(async () => {
      fireEvent.pointerUp(svg, touch(2, 800, 400));
    });
    expect(view(svg)).toEqual(pinched);
    await act(async () => {
      fireEvent.pointerMove(svg, touch(1, 380, 400));
    });
    const panned = view(svg);
    expect(panned[2]).toBeCloseTo(pinched[2]);
    expect(panned[0]).toBeGreaterThan(pinched[0]);
    await act(async () => {
      fireEvent.pointerUp(svg, touch(1, 380, 400));
    });
    // A pinch that began on the canvas opens no record.
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('GraphCanvas layout changes', () => {
  it('glides the cards into the hierarchy and back to where they were', async () => {
    const { svg } = await renderSettledMap();
    const card = screen.getByRole('button', { name: 'Artifact: User stories' });
    const onMap = positionOf(card);

    await act(async () => {
      fireEvent.keyDown(window, { key: '2' });
    });
    await advance(200);
    const underway = positionOf(card);
    await advance(800);
    const inHierarchy = positionOf(card);
    const moved = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    expect(moved(onMap, inHierarchy)).toBeGreaterThan(20);
    expect(moved(onMap, underway)).toBeGreaterThan(0);
    expect(moved(onMap, underway)).toBeLessThan(moved(onMap, inHierarchy));
    expect(svg).toHaveAttribute('data-graph-layout', 'hierarchical');

    await act(async () => {
      fireEvent.keyDown(window, { key: '1' });
    });
    await advance(1000);
    const back = positionOf(card);
    expect(back[0]).toBeCloseTo(onMap[0]);
    expect(back[1]).toBeCloseTo(onMap[1]);
  });
});
