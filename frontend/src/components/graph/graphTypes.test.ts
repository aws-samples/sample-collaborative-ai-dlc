import { uiI18n } from '@/lib/i18n';
import { describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode } from '@/services/sprintGraph';
import {
  cardRevealOffset,
  clearEdgeCrossings,
  clusterSharedKnowledge,
  compactColumns,
  findRootNode,
  fitsReadably,
  fitViewBox,
  fitWidthViewBox,
  formatNodeLabels,
  graphDepths,
  insetsFromOverlays,
  LABEL_FONT_PX,
  layoutColumns,
  layoutDenseGraph,
  layoutHierarchy,
  MIN_READABLE_CARD_W,
  NODE_H,
  NODE_W,
  nodeMatchesSearch,
  nodeMatchesType,
  overviewViewBox,
  phaseOfNode,
  repelNodesFromEdges,
  resolveOverlaps,
  TEAM_KNOWLEDGE_CLUSTER_ID,
  topViewBox,
} from './graphTypes';

describe('dense graph layout and camera', () => {
  const nodes: GraphNode[] = [
    { id: 'intent', type: 'Intent', label: 'Intent' },
    ...Array.from({ length: 187 }, (_, index) => ({
      id: `artifact-${index}`,
      type: index % 4 === 0 ? 'TeamKnowledge' : 'Artifact',
      label: `Record ${index}`,
    })),
  ];
  const edges: GraphEdge[] = nodes.slice(1).map((node) => ({
    source: 'intent',
    target: node.id,
    label: 'CONTAINS',
  }));

  it('places a large intent network deterministically around its root without overlapping records', () => {
    const first = layoutDenseGraph(nodes, edges);
    const second = layoutDenseGraph(nodes, edges);
    expect(first).toHaveLength(188);
    expect(first.map(({ id, x, y }) => [id, x, y])).toEqual(
      second.map(({ id, x, y }) => [id, x, y]),
    );
    const root = first.find((node) => node.id === 'intent')!;
    expect(root).toMatchObject({ x: 0, y: 0 });
    const positioned = first.slice(1);
    expect(positioned.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(
      true,
    );
    for (let i = 0; i < positioned.length; i++) {
      for (let j = i + 1; j < positioned.length; j++) {
        const dx = Math.abs(positioned[i].x - positioned[j].x);
        const dy = Math.abs(positioned[i].y - positioned[j].y);
        expect(dx >= NODE_W || dy >= NODE_H).toBe(true);
      }
    }
  });

  it('fits all records without distorting the viewport aspect ratio', () => {
    const graph = layoutDenseGraph(nodes.slice(0, 3), edges.slice(0, 2));
    const view = fitViewBox(graph, 1000, 650);
    expect(view.width / view.height).toBeCloseTo(1000 / 650);
    expect(view.width).toBeGreaterThan(NODE_W);
    expect(view.height).toBeGreaterThan(NODE_H);
  });
});

describe('node label formatter (G1)', () => {
  it('strips the suffix shared by sibling records of one type and keeps other labels intact', () => {
    const labels = formatNodeLabels([
      { id: 'i', type: 'Intent', label: 'Cart page: item quantity selector resets to 1' },
      { id: 'a', type: 'Artifact', label: 'Dependencies — Retail Store Sample Application' },
      { id: 'b', type: 'Artifact', label: 'Code Structure — Retail Store Sample Application' },
      { id: 'c', type: 'Artifact', label: 'Architecture — Retail Store Sample Application' },
      { id: 'd', type: 'Artifact', label: 'Reverse Engineering Timestamp' },
      { id: 'q', type: 'Question', label: '(unnamed)', questions: '[{"text":"Which repo?"}]' },
    ]);
    expect(labels.get('a')).toBe('Dependencies');
    expect(labels.get('b')).toBe('Code Structure');
    expect(labels.get('c')).toBe('Architecture');
    expect(labels.get('d')).toBe('Reverse Engineering Timestamp');
    expect(labels.get('i')).toBe('Cart page: item quantity selector resets to 1');
    expect(labels.get('q')).toBe('Which repo?');
  });

  it('keeps every per-unit suffix when siblings carry different ones', () => {
    const labels = formatNodeLabels([
      { id: 'f1', type: 'Artifact', label: 'Functional design — checkout unit' },
      { id: 'f2', type: 'Artifact', label: 'Functional design — account unit' },
      { id: 'c1', type: 'Artifact', label: 'Code change summary — checkout unit' },
      { id: 'c2', type: 'Artifact', label: 'Code change summary — account unit' },
    ]);
    expect([...labels.values()]).toEqual([
      'Functional design — checkout unit',
      'Functional design — account unit',
      'Code change summary — checkout unit',
      'Code change summary — account unit',
    ]);
  });

  it('keeps node labels at or above the 11px floor at the readable card width', () => {
    expect((LABEL_FONT_PX * MIN_READABLE_CARD_W) / NODE_W).toBeGreaterThanOrEqual(11);
  });
});

describe('team knowledge cluster (G2)', () => {
  const intent: GraphNode = { id: 'intent', type: 'Intent', label: 'Intent' };
  const artifact: GraphNode = { id: 'art', type: 'Artifact', label: 'Architecture' };
  const shared: GraphNode[] = [
    ...Array.from({ length: 3 }, (_, i) => ({
      id: `tk-${i}`,
      type: 'TeamKnowledge',
      label: `Knowledge ${i}`,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `lr-${i}`,
      type: 'LearningRule',
      label: `Rule ${i}`,
    })),
  ];
  const edges: GraphEdge[] = [
    { source: 'intent', target: 'art', label: 'CONTAINS' },
    ...shared.map((node) => ({ source: node.id, target: 'intent', label: 'INFORMS' })),
    { source: 'tk-0', target: 'lr-0', label: 'RELATES_TO' },
  ];

  it('uses the current language after a language switch without translating member titles', async () => {
    const previous = uiI18n.language;
    try {
      for (const language of ['en', 'ja', 'en']) {
        await uiI18n.changeLanguage(language);
        const result = clusterSharedKnowledge(shared, [], { expanded: false });
        expect(result.nodes[0].label).toBe(
          language === 'ja' ? 'チームナレッジ（8）' : 'Team knowledge (8)',
        );
        expect(result.cluster?.memberLabels).toEqual(shared.map((node) => node.label));
      }
    } finally {
      await uiI18n.changeLanguage(previous);
    }
  });

  it('collapses shared records into one expandable node and reroutes their edges once', () => {
    const result = clusterSharedKnowledge([intent, artifact, ...shared], edges, {
      expanded: false,
    });
    expect(result.cluster).toMatchObject({ count: 8 });
    expect(result.nodes.map((node) => node.id)).toEqual([
      'intent',
      'art',
      TEAM_KNOWLEDGE_CLUSTER_ID,
    ]);
    const cluster = result.nodes.find((node) => node.id === TEAM_KNOWLEDGE_CLUSTER_ID)!;
    expect(cluster.label).toBe('Team knowledge (8)');
    expect(cluster.type).toBe('TeamKnowledge');
    expect(result.edges).toEqual([
      { source: 'intent', target: 'art', label: 'CONTAINS' },
      { source: TEAM_KNOWLEDGE_CLUSTER_ID, target: 'intent', label: 'INFORMS' },
    ]);
  });

  it('leaves the graph untouched when expanded or when too few shared records exist', () => {
    const expanded = clusterSharedKnowledge([intent, artifact, ...shared], edges, {
      expanded: true,
    });
    expect(expanded.cluster).toMatchObject({ count: 8 });
    expect(expanded.nodes).toHaveLength(10);
    expect(expanded.edges).toEqual(edges);

    const few = clusterSharedKnowledge([intent, artifact, shared[0]], edges.slice(0, 2), {
      expanded: false,
    });
    expect(few.cluster).toBeNull();
    expect(few.nodes).toHaveLength(3);
  });

  it('matches a collapsed cluster against type filters and search for its members', () => {
    const { nodes } = clusterSharedKnowledge([intent, ...shared], [], { expanded: false });
    const cluster = nodes.find((node) => node.id === TEAM_KNOWLEDGE_CLUSTER_ID)!;
    expect(nodeMatchesType(cluster, new Set(['LearningRule']))).toBe(true);
    expect(nodeMatchesType(cluster, new Set(['Artifact']))).toBe(false);
    expect(nodeMatchesSearch(cluster, 'rule 4')).toBe(true);
    expect(nodeMatchesSearch(cluster, 'architecture')).toBe(false);
  });
});

describe('hierarchy layout grouped by phase (G2)', () => {
  it('assigns lifecycle phases from node types and artifact kinds', () => {
    expect(phaseOfNode({ id: '1', type: 'Intent', label: '' })).toBe('intent');
    expect(
      phaseOfNode({ id: '2', type: 'Artifact', label: '', artifactType: 'code-structure' }),
    ).toBe('ideation');
    expect(
      phaseOfNode({ id: '3', type: 'Artifact', label: '', artifactType: 'architecture' }),
    ).toBe('inception');
    expect(phaseOfNode({ id: '4', type: 'Story', label: '' })).toBe('inception');
    expect(phaseOfNode({ id: '5', type: 'CodeFile', label: '' })).toBe('construction');
    expect(phaseOfNode({ id: '6', type: 'Question', label: '' })).toBe('conversation');
    expect(phaseOfNode({ id: '7', type: 'LearningRule', label: '' })).toBe('knowledge');
  });

  it('stacks one band per present phase, wraps wide bands and keeps cards apart', () => {
    const nodes: GraphNode[] = [
      { id: 'intent', type: 'Intent', label: 'Intent' },
      ...Array.from({ length: 11 }, (_, i) => ({
        id: `art-${i}`,
        type: 'Artifact',
        label: `Doc ${i}`,
        artifactType: 'requirements',
      })),
      { id: 'q', type: 'Question', label: 'Q' },
      { id: 'tk', type: 'TeamKnowledge', label: 'K' },
    ];
    const layout = layoutHierarchy(
      nodes.map((node) => ({ ...node, x: 0, y: 0, vx: 0, vy: 0 })),
      { maxColumns: 6 },
    );
    expect(layout.bands.map((band) => band.phase)).toEqual([
      'intent',
      'inception',
      'conversation',
      'knowledge',
    ]);
    const inception = layout.bands[1];
    const inceptionNodes = layout.nodes.filter((node) => node.id.startsWith('art-'));
    expect(new Set(inceptionNodes.map((node) => node.y)).size).toBe(2);
    expect(
      inceptionNodes.every(
        (node) => node.y >= inception.y && node.y <= inception.y + inception.height,
      ),
    ).toBe(true);
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const dx = Math.abs(layout.nodes[i].x - layout.nodes[j].x);
        const dy = Math.abs(layout.nodes[i].y - layout.nodes[j].y);
        expect(dx >= NODE_W || dy >= NODE_H).toBe(true);
      }
    }
    expect(layout.bands.every((band) => band.label.length > 0)).toBe(true);
  });
});

describe('camera insets and overlap resolution (G2, G3)', () => {
  it('fits nodes into the canvas area left free by docked overlays', () => {
    const nodes = [
      { x: -400, y: -200 },
      { x: 400, y: 200 },
    ];
    const canvas = { width: 1000, height: 600 };
    const insets = { top: 0, right: 320, bottom: 0, left: 0 };
    const view = fitViewBox(nodes, canvas.width, canvas.height, 48, insets);
    const scale = canvas.width / view.width; // px per world unit
    const toPx = (x: number) => (x - view.x) * scale;
    expect(toPx(400 + NODE_W / 2)).toBeLessThanOrEqual(canvas.width - insets.right);
    expect(toPx(-400 - NODE_W / 2)).toBeGreaterThanOrEqual(0);
    expect(view.width / view.height).toBeCloseTo(canvas.width / canvas.height);
  });

  it('derives insets from overlays docked at the nearest edge', () => {
    const container = { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 };
    const panel = { left: 680, top: 0, right: 1000, bottom: 600, width: 320, height: 600 };
    const zoomBar = { left: 950, top: 250, right: 988, bottom: 400, width: 38, height: 150 };
    const mobileZoomRow = { left: 180, top: 540, right: 388, bottom: 588, width: 208, height: 48 };
    expect(insetsFromOverlays(container, [panel, zoomBar])).toEqual({
      top: 0,
      right: 332,
      bottom: 0,
      left: 0,
    });
    expect(insetsFromOverlays({ ...container, right: 390 }, [mobileZoomRow])).toEqual({
      top: 0,
      right: 0,
      bottom: 72,
      left: 0,
    });
    const phone = { left: 0, top: 246, right: 390, bottom: 820, width: 390, height: 574 };
    const bottomSheet = { left: 0, top: 406, right: 390, bottom: 820, width: 390, height: 414 };
    expect(insetsFromOverlays(phone, [bottomSheet])).toEqual({
      top: 0,
      right: 0,
      bottom: 426,
      left: 0,
    });
  });

  it('pushes overlapping cards apart without moving pinned ones', () => {
    const nodes = [
      { id: 'a', type: 'Artifact', label: 'a', x: 0, y: 0, vx: 0, vy: 0, pinned: true },
      { id: 'b', type: 'Artifact', label: 'b', x: 30, y: 10, vx: 0, vy: 0 },
      { id: 'c', type: 'Artifact', label: 'c', x: 600, y: 600, vx: 0, vy: 0 },
    ];
    const resolved = resolveOverlaps(nodes);
    expect(resolved[0]).toMatchObject({ x: 0, y: 0 });
    expect(resolved[2]).toMatchObject({ x: 600, y: 600 });
    const dx = Math.abs(resolved[1].x - resolved[0].x);
    const dy = Math.abs(resolved[1].y - resolved[0].y);
    expect(dx >= NODE_W + 8 || dy >= NODE_H + 8).toBe(true);
  });
});

describe('narrow canvas: compact columns and fit-to-width camera (G2 mobile)', () => {
  const cards = Array.from({ length: 8 }, (_, index) => ({
    id: `n-${index}`,
    type: index === 0 ? 'Intent' : 'Artifact',
    label: `Card ${index}`,
    x: 1000 * Math.random(),
    y: 1000 * Math.random(),
    vx: 1,
    vy: 1,
  }));

  it('shows two readable columns on a 390px phone and one when the panel leaves less room', () => {
    expect(compactColumns(390)).toBe(2);
    expect(compactColumns(390, { top: 0, right: 0, bottom: 0, left: 200 })).toBe(1);
    expect(compactColumns(1180)).toBeGreaterThanOrEqual(5);
  });

  it('stacks cards in order into columns without overlaps, root first', () => {
    const laid = layoutColumns(cards, 2);
    expect(laid.map((node) => node.id)).toEqual(cards.map((node) => node.id));
    const resolved = resolveOverlaps(laid);
    expect(resolved.map((n) => [n.x, n.y])).toEqual(laid.map((n) => [n.x, n.y]));
    expect(laid[0].x).toBeLessThan(laid[1].x);
    expect(laid[0].y).toBe(laid[1].y);
    expect(laid[2].y).toBeGreaterThan(laid[0].y);
    expect(new Set(laid.map((n) => n.x)).size).toBe(2);
    expect(laid.every((n) => n.vx === 0 && n.vy === 0)).toBe(true);
  });

  it('fits the column layout to the canvas width at a readable scale with every card inside', () => {
    const laid = layoutColumns(cards, 2);
    const view = fitWidthViewBox(laid, 390, 560);
    const scale = 390 / view.width;
    expect(NODE_W * scale).toBeGreaterThanOrEqual(MIN_READABLE_CARD_W);
    for (const node of laid) {
      expect((node.x - NODE_W / 2 - view.x) * scale).toBeGreaterThanOrEqual(0);
      expect((node.x + NODE_W / 2 - view.x) * scale).toBeLessThanOrEqual(390);
      expect((node.y - NODE_H / 2 - view.y) * scale).toBeGreaterThanOrEqual(0);
      expect((node.y + NODE_H / 2 - view.y) * scale).toBeLessThanOrEqual(560);
    }
  });

  it('anchors a tall column layout at the top so the root is on the first screen', () => {
    const tall = layoutColumns(
      Array.from({ length: 30 }, (_, index) => ({ ...cards[0], id: `t-${index}` })),
      2,
    );
    const view = fitWidthViewBox(tall, 390, 560);
    const scale = 390 / view.width;
    expect((tall[0].y - NODE_H / 2 - view.y) * scale).toBeGreaterThanOrEqual(0);
    expect((tall[0].y + NODE_H / 2 - view.y) * scale).toBeLessThanOrEqual(200);
    expect(tall.at(-1)!.y).toBeGreaterThan(view.y + view.height);
  });
});

describe('edge clearance (G3)', () => {
  it('moves a card off a straight edge between two other cards and keeps cards apart', () => {
    const nodes = [
      { id: 's', type: 'Intent', label: 's', x: -400, y: 0, vx: 0, vy: 0 },
      { id: 't', type: 'Artifact', label: 't', x: 400, y: 0, vx: 0, vy: 0 },
      { id: 'under', type: 'Artifact', label: 'u', x: 30, y: 12, vx: 0, vy: 0 },
      { id: 'near', type: 'Artifact', label: 'n', x: 30, y: 60, vx: 0, vy: 0 },
    ];
    const cleared = clearEdgeCrossings(nodes, [{ source: 's', target: 't', label: 'CONTAINS' }]);
    const under = cleared.find((n) => n.id === 'under')!;
    expect(Math.abs(under.y)).toBeGreaterThanOrEqual(NODE_H / 2);
    expect(cleared.find((n) => n.id === 's')).toMatchObject({ x: -400, y: 0 });
    const near = cleared.find((n) => n.id === 'near')!;
    expect(
      Math.abs(near.y - under.y) >= NODE_H + 8 || Math.abs(near.x - under.x) >= NODE_W + 8,
    ).toBe(true);
  });

  it('pushes a card off an edge it does not belong to and leaves the endpoints alone', () => {
    const nodes = [
      { id: 's', type: 'Intent', label: 's', x: -300, y: 0, vx: 0, vy: 0 },
      { id: 't', type: 'Artifact', label: 't', x: 300, y: 0, vx: 0, vy: 0 },
      { id: 'bystander', type: 'Artifact', label: 'b', x: 0, y: 6, vx: 0, vy: 0 },
      { id: 'far', type: 'Artifact', label: 'f', x: 0, y: 400, vx: 0, vy: 0 },
    ];
    repelNodesFromEdges(nodes, [{ source: 's', target: 't', label: 'CONTAINS' }]);
    expect(nodes[2].vy).toBeGreaterThan(0);
    expect(Math.abs(nodes[0].vy)).toBeLessThan(nodes[2].vy);
    expect(Math.abs(nodes[1].vy)).toBeLessThan(nodes[2].vy);
    expect(nodes[3]).toMatchObject({ vx: 0, vy: 0 });
  });
});

describe('the record a map is about', () => {
  const node = (id: string, type: string): GraphNode => ({ id, type, label: id });

  it('is the intent, else the sprint or project, else the first record', () => {
    expect(
      findRootNode([node('a', 'Artifact'), node('i', 'Intent'), node('s', 'Sprint')])?.id,
    ).toBe('i');
    expect(findRootNode([node('a', 'Artifact'), node('s', 'Sprint')])?.id).toBe('s');
    expect(findRootNode([node('a', 'Artifact'), node('b', 'Story')])?.id).toBe('a');
    expect(findRootNode([])).toBeUndefined();
  });

  it('counts the steps from it along the relations, in either direction', () => {
    const nodes = ['intent', 'doc', 'item', 'question', 'island'].map((id) => node(id, 'Artifact'));
    const edges: GraphEdge[] = [
      { source: 'intent', target: 'doc', label: 'CONTAINS' },
      { source: 'doc', target: 'item', label: 'HAS_ITEM' },
      { source: 'question', target: 'doc', label: 'DISCUSSES' },
      { source: 'doc', target: 'gone', label: 'CONSUMES' },
    ];
    const depths = graphDepths(nodes, edges, 'intent');
    expect(depths.get('intent')).toEqual({ depth: 0, parent: null });
    expect(depths.get('doc')).toEqual({ depth: 1, parent: 'intent' });
    expect(depths.get('item')).toEqual({ depth: 2, parent: 'doc' });
    expect(depths.get('question')).toEqual({ depth: 2, parent: 'doc' });
    // Not reachable: one step beyond the farthest record, from nowhere.
    expect(depths.get('island')).toEqual({ depth: 3, parent: null });
    expect(depths.has('gone')).toBe(false);
  });

  it('treats every record alike when the root is not on the map', () => {
    const nodes = [node('a', 'Artifact'), node('b', 'Artifact')];
    const depths = graphDepths(nodes, [{ source: 'a', target: 'b', label: 'CONSUMES' }], 'intent');
    expect([...depths.values()]).toEqual([
      { depth: 0, parent: null },
      { depth: 0, parent: null },
    ]);
  });
});

describe('overview and reading-start cameras', () => {
  const spread = [
    { x: -2000, y: -900 },
    { x: 2000, y: 900 },
  ];
  const close = [
    { x: -150, y: 0 },
    { x: 150, y: 0 },
  ];

  it('shows a large map whole and a small one at actual size, never closer', () => {
    const whole = overviewViewBox(spread, 1200, 800);
    expect(whole).toEqual(fitViewBox(spread, 1200, 800, 48));
    expect(whole.width).toBeGreaterThan(4000);
    const small = overviewViewBox(close, 1200, 800);
    expect(small.width).toBeCloseTo(1200);
    expect(small.height).toBeCloseTo(800);
    expect(small.x + small.width / 2).toBeCloseTo(0);
    expect(small.y + small.height / 2).toBeCloseTo(0);
  });

  it('keeps the overview clear of a docked panel', () => {
    const insets = { top: 0, right: 320, bottom: 0, left: 0 };
    const view = overviewViewBox(close, 1200, 800, insets);
    const unit = view.width / 1200;
    // The cards are centered in the 880px the panel leaves free.
    expect((0 - view.x) / unit).toBeCloseTo(440);
  });

  it('knows whether a fit keeps the labels readable', () => {
    expect(fitsReadably(close, 1200, 800)).toBe(true);
    expect(fitsReadably(spread, 1200, 800)).toBe(false);
  });

  it('starts a downward layout at its top, centered, at the readable scale', () => {
    const rows = [
      { x: -456, y: -1000 },
      { x: 456, y: -1000 },
      { x: 0, y: 1000 },
    ];
    const insets = { top: 0, right: 200, bottom: 0, left: 0 };
    const view = topViewBox(rows, 1200, 800, insets);
    const unit = view.width / 1200;
    expect(NODE_W / unit).toBeCloseTo(MIN_READABLE_CARD_W);
    // First row below the top edge with room for the band heading, not cut off.
    const firstRowTop = (-1000 - NODE_H / 2 - view.y) / unit;
    expect(firstRowTop).toBeGreaterThan(24);
    expect(firstRowTop).toBeLessThan(80);
    // Centered in the free width.
    expect((0 - view.x) / unit).toBeCloseTo(500);
    expect(view.height / view.width).toBeCloseTo(800 / 1200);
  });

  it('moves the camera only as far as a hidden card needs, at the zoom it has', () => {
    // 1200 x 800 px shown at two map units per pixel; a panel covers 320 px on the right.
    const view = { x: -1200, y: -800, width: 2400, height: 1600 };
    const insets = { top: 0, right: 320, bottom: 0, left: 0 };
    const freeRight = view.x + (1200 - 320) * 2;
    expect(cardRevealOffset(view, { x: 0, y: 0 }, 1200, insets)).toEqual({ x: 0, y: 0 });
    // Under the panel: sideways until the card's right edge is at the panel's.
    expect(cardRevealOffset(view, { x: freeRight, y: 0 }, 1200, insets)).toEqual({
      x: NODE_W / 2,
      y: 0,
    });
    expect(cardRevealOffset(view, { x: freeRight, y: 0 }, 1200)).toEqual({ x: 0, y: 0 });
    // Beyond the top left corner: both ways, to the edges of the view.
    expect(cardRevealOffset(view, { x: -1300, y: -900 }, 1200, insets)).toEqual({
      x: -100 - NODE_W / 2,
      y: -100 - NODE_H / 2,
    });
    // A card larger than what is left free is centered in it.
    const zoomedIn = { x: 0, y: 0, width: 300, height: 200 };
    const sheet = { top: 0, right: 0, bottom: 700, left: 0 };
    expect(cardRevealOffset(zoomedIn, { x: 150, y: 100 }, 1200, sheet).y).toBeCloseTo(100 - 12.5);
  });
});
