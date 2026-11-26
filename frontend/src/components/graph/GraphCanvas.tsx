import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  type ReactNode,
  type RefObject,
} from 'react';
import { type GraphNode, type GraphEdge } from '@/services/sprintGraph';
import { cn } from '@/lib/utils';
import { Network, Loader2, Sparkles, Brain, Minimize2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  NODE_TYPES,
  NODE_W,
  NODE_H,
  NODE_RX,
  ICON_SIZE,
  LABEL_FONT_PX,
  MIN_READABLE_CARD_W,
  HIERARCHY_COL_GAP,
  EDGE_LABELS,
  DENSE_GRAPH_THRESHOLD,
  TEAM_KNOWLEDGE_CLUSTER_ID,
  NO_INSETS,
  NARROW_CANVAS_PX,
  getNodeCfg,
  hullPath,
  formatNodeLabels,
  clusterSharedKnowledge,
  nodeMatchesType,
  nodeMatchesSearch,
  layoutHierarchy,
  layoutColumns,
  compactColumns,
  resolveOverlaps,
  repelNodesFromEdges,
  clearEdgeCrossings,
  insetsFromOverlays,
  fitViewBox,
  fitWidthViewBox,
  focusedViewBoxWithin,
  readableViewBox,
  layoutDenseGraph,
  type Insets,
  type LayoutNode,
  type PhaseBand,
  type ViewBox,
  type LayoutMode,
} from './graphTypes';
import { GraphToolbar } from './GraphToolbar';
import { GraphFilterBar } from './GraphFilterBar';
import { GraphNodePanel } from './GraphNodePanel';
import { GraphStatsPanel, type GraphStats } from './GraphStatsPanel';
import { GraphLegend } from './GraphLegend';
import { GraphMinimap } from './GraphMinimap';
import { GraphZoomControls } from './GraphZoomControls';
import { GraphKeyboardHelp } from './GraphKeyboardHelp';

// Re-export for consumers that imported NODE_TYPES from GraphCanvas
export { NODE_TYPES };

// Pull toward the center: strong enough that a dozen cards fit a laptop canvas
// at the readable scale, weak enough that springs still shape the map.
const CENTER_GRAVITY = 0.004;
const FORCE_ITERATIONS = 300;
const EDGE_REPEL_ITERATIONS = 50;

const EDITABLE_TARGET = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

// ---------------------------------------------------------------------------
// Edge geometry
// ---------------------------------------------------------------------------

type Point = Pick<LayoutNode, 'x' | 'y'>;

/** Segment between two card boundaries (edges meet the rectangle, even when nearly vertical). */
function edgeEndpoints(s: Point, t: Point) {
  const dx = t.x - s.x;
  const dy = t.y - s.y;
  const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
  const pad = Math.min(
    dist / 2,
    Math.min(
      ((NODE_W / 2) * dist) / Math.max(0.001, Math.abs(dx)),
      ((NODE_H / 2) * dist) / Math.max(0.001, Math.abs(dy)),
    ) + 3,
  );
  return {
    sx: s.x + (dx / dist) * pad,
    sy: s.y + (dy / dist) * pad,
    tx: t.x - (dx / dist) * pad,
    ty: t.y - (dy / dist) * pad,
    dx,
    dy,
    dist,
  };
}

const EDGE_LABEL_OFFSET = 12;

/** Pill beside the visible midpoint, along the edge normal; none when the edge is too short. */
function edgeLabelPlacement(s: Point, t: Point, text: string) {
  const { sx, sy, tx, ty, dx, dy, dist } = edgeEndpoints(s, t);
  const width = text.length * 6.2 + 14;
  if (Math.hypot(tx - sx, ty - sy) < width + 24) return null;
  return {
    x: (sx + tx) / 2 + (-dy / dist) * EDGE_LABEL_OFFSET,
    y: (sy + ty) / 2 + (dx / dist) * EDGE_LABEL_OFFSET,
    width,
    text,
  };
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface GraphCanvasProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  title?: string;
  loading?: boolean;
  error?: string | null;
  emptyState?: ReactNode;
  headerLeading?: ReactNode;
  /** The intent inventory searches the whole dataset; other canvases filter their own nodes. */
  inventorySearchRef?: RefObject<HTMLInputElement | null>;
  /** Select and center a node that was chosen from the complete inventory. */
  focusNodeId?: string | null;
  /** Increment to repeat a focus command when the same node is chosen again. */
  focusRequestId?: number;
}

// ---------------------------------------------------------------------------
// GraphCanvas Component
// ---------------------------------------------------------------------------

export function GraphCanvas({
  nodes: sourceNodes,
  edges: sourceEdges,
  title,
  loading = false,
  error,
  emptyState,
  headerLeading,
  inventorySearchRef,
  focusNodeId,
  focusRequestId,
}: GraphCanvasProps) {
  // Shared knowledge (team knowledge, learning rules) collapses into one card
  // until the person opens it, or the inventory targets one of its members.
  const [knowledgeExpanded, setKnowledgeExpanded] = useState(false);
  const focusIsSharedMember = useMemo(
    () =>
      Boolean(
        focusNodeId &&
        clusterSharedKnowledge(sourceNodes, [], { expanded: true }).cluster?.memberIds.includes(
          focusNodeId,
        ),
      ),
    [sourceNodes, focusNodeId],
  );
  const clustered = useMemo(
    () =>
      clusterSharedKnowledge(sourceNodes, sourceEdges, {
        expanded: knowledgeExpanded || focusIsSharedMember,
      }),
    [sourceNodes, sourceEdges, knowledgeExpanded, focusIsSharedMember],
  );
  const rawNodes = clustered.nodes;
  const rawEdges = clustered.edges;
  const knowledgeCluster = clustered.cluster;
  const knowledgeIsExpanded =
    Boolean(knowledgeCluster) && (knowledgeExpanded || focusIsSharedMember);

  // Internal layout state
  const [nodes, setNodes] = useState<LayoutNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [settled, setSettled] = useState(false);
  // The canvas stays mounted while a data change re-settles, so a focused card keeps focus.
  const [painted, setPainted] = useState(false);
  const [phaseBands, setPhaseBands] = useState<PhaseBand[]>([]);

  // Layout
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('force');
  const layoutModeRef = useRef<LayoutMode>(layoutMode);
  const [showClusters, setShowClusters] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [showLegend, setShowLegend] = useState(false);
  const [showStats, setShowStats] = useState(false);

  // Interaction
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [nodeWithDOMFocus, setNodeWithDOMFocus] = useState<string | null>(null);
  const [viewBox, setViewBox] = useState<ViewBox>({ x: -800, y: -450, width: 1600, height: 900 });
  const [isPanning, setIsPanning] = useState(false);
  const [panStart, setPanStart] = useState({ x: 0, y: 0, vbX: 0, vbY: 0 });
  const [dragNode, setDragNode] = useState<string | null>(null);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dragOriginX, setDragOriginX] = useState(0);
  const [dragOriginY, setDragOriginY] = useState(0);
  const dragNeighborIds = useRef<Set<string>>(new Set());
  const dragAnimRef = useRef<number>(0);
  const pointerGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startViewBox: ViewBox;
    nodeId?: string;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [typeFilters, setTypeFilters] = useState<Set<string>>(new Set());
  const [showFilters, setShowFilters] = useState(false);
  const [showKeyboardHelp, setShowKeyboardHelp] = useState(false);

  const svgRef = useRef<SVGSVGElement>(null);
  const animRef = useRef<number>(0);
  const energyRef = useRef<number>(Infinity);
  const containerRef = useRef<HTMLDivElement>(null);
  const localSearchRef = useRef<HTMLInputElement>(null);
  const searchRef = inventorySearchRef ?? localSearchRef;
  const nodeElements = useRef(new Map<string, SVGGElement>());
  const nodePanelHeadingRef = useRef<HTMLHeadingElement>(null);
  const previousSelectedNodeRef = useRef<string | null>(null);
  const previousExternalFocusRef = useRef<string | null>(null);
  const canvasSize = useCallback(() => {
    const bounds = containerRef.current?.getBoundingClientRect();
    return { width: bounds?.width || 800, height: bounds?.height || 600 };
  }, []);

  // ---- Settle layout when raw data changes ----
  const previousPositionsRef = useRef(new Map<string, { x: number; y: number }>());
  useEffect(() => {
    if (rawNodes.length === 0) {
      setNodes([]);
      setEdges([]);
      setSettled(false);
      setPainted(false);
      setSelectedNode(null);
      return;
    }

    setSettled(false);
    setSelectedNode((current) =>
      current && rawNodes.some((node) => node.id === current) ? current : null,
    );
    setHoveredNode((current) =>
      current && rawNodes.some((node) => node.id === current) ? current : null,
    );

    const labels = formatNodeLabels(rawNodes);
    if (rawNodes.length > DENSE_GRAPH_THRESHOLD) {
      const laidOut = layoutDenseGraph(rawNodes, rawEdges).map((node) => ({
        ...node,
        label: labels.get(node.id) ?? node.label,
      }));
      setNodes(laidOut);
      setEdges(rawEdges);
      const frame = requestAnimationFrame(() => {
        setSettled(true);
        setPainted(true);
      });
      return () => cancelAnimationFrame(frame);
    }

    // Records that stay keep their place; newcomers start next to a known
    // neighbor (or on the circle) so an expansion does not rearrange the map.
    const previous = previousPositionsRef.current;
    const neighborOf = new Map<string, string[]>();
    for (const edge of rawEdges) {
      neighborOf.set(edge.source, [...(neighborOf.get(edge.source) ?? []), edge.target]);
      neighborOf.set(edge.target, [...(neighborOf.get(edge.target) ?? []), edge.source]);
    }
    const layoutNodes: LayoutNode[] = rawNodes.map((node, i) => {
      const kept = previous.get(node.id);
      const anchor = (neighborOf.get(node.id) ?? []).map((id) => previous.get(id)).find(Boolean);
      const angle = (2 * Math.PI * i) / Math.max(rawNodes.length, 1);
      return {
        ...node,
        label: labels.get(node.id) ?? node.label,
        x: kept?.x ?? (anchor ? anchor.x + 60 * Math.cos(angle) : 400 * Math.cos(angle)),
        y: kept?.y ?? (anchor ? anchor.y + 60 * Math.sin(angle) : 400 * Math.sin(angle)),
        vx: 0,
        vy: 0,
      };
    });

    // Run force simulation synchronously to settle the layout before rendering.
    // Skipped when nothing new arrived (a filtered subset keeps its places) and
    // in Hierarchy mode, which replaces these positions once settled.
    const nodeMap = new Map<string, LayoutNode>();
    layoutNodes.forEach((nd) => nodeMap.set(nd.id, nd));
    const hierarchy = layoutModeRef.current === 'hierarchical';
    const iterations =
      hierarchy || rawNodes.every((node) => previous.has(node.id)) ? 0 : FORCE_ITERATIONS;

    for (let iter = 0; iter < iterations; iter++) {
      // Repulsion
      for (let i = 0; i < layoutNodes.length; i++) {
        for (let j = i + 1; j < layoutNodes.length; j++) {
          const a = layoutNodes[i],
            b = layoutNodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
          const force = 10000 / (dist * dist);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }
      // Spring attraction along edges
      for (const edge of rawEdges) {
        const s = nodeMap.get(edge.source);
        const t = nodeMap.get(edge.target);
        if (!s || !t) continue;
        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
        const force = (dist - 220) * 0.01;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        s.vx += fx;
        s.vy += fy;
        t.vx -= fx;
        t.vy -= fy;
      }
      // O(edges × nodes): only once the springs have shaped the map.
      if (iter >= FORCE_ITERATIONS - EDGE_REPEL_ITERATIONS) {
        repelNodesFromEdges(layoutNodes, rawEdges);
      }
      // Center gravity + damping
      for (const nd of layoutNodes) {
        nd.vx += (0 - nd.x) * CENTER_GRAVITY;
        nd.vy += (0 - nd.y) * CENTER_GRAVITY;
        nd.vx *= 0.87;
        nd.vy *= 0.87;
        nd.x += nd.vx;
        nd.y += nd.vy;
      }
    }
    // Zero out velocities so the graph is static on first paint
    const { width } = canvasSize();
    const separated = hierarchy
      ? layoutNodes
      : width < NARROW_CANVAS_PX
        ? layoutColumns(layoutNodes, compactColumns(width))
        : clearEdgeCrossings(resolveOverlaps(layoutNodes), rawEdges).map((nd) => ({
            ...nd,
            vx: 0,
            vy: 0,
          }));

    setNodes(separated);
    setEdges(rawEdges);
    const frame = requestAnimationFrame(() => {
      setSettled(true);
      setPainted(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [rawNodes, rawEdges, canvasSize]);

  // ---- Initial viewBox from container ----
  useEffect(() => {
    previousPositionsRef.current = new Map(
      nodes.map((node) => [node.id, { x: node.x, y: node.y }]),
    );
  }, [nodes]);

  // ---- Camera: fit on data, scope, filter, layout and panel changes ----
  const zoomControlsRef = useRef<HTMLDivElement>(null);
  const [panelInsets, setPanelInsets] = useState<Insets>(NO_INSETS);
  const overlayInsets = useCallback((): Insets => {
    const container = containerRef.current?.getBoundingClientRect();
    if (!container) return NO_INSETS;
    const overlays = [zoomControlsRef.current?.getBoundingClientRect()].filter(
      (rect): rect is DOMRect => Boolean(rect && rect.width && rect.height),
    );
    const measured = insetsFromOverlays(container, overlays);
    return {
      top: Math.max(measured.top, panelInsets.top),
      right: Math.max(measured.right, panelInsets.right),
      bottom: Math.max(measured.bottom, panelInsets.bottom),
      left: Math.max(measured.left, panelInsets.left),
    };
  }, [panelInsets]);

  // Columns per phase band that still fit the free canvas width at the readable scale.
  const hierarchyColumns = useCallback(() => {
    const { width } = canvasSize();
    const insets = overlayInsets();
    const freeWorld = ((width - insets.left - insets.right) * NODE_W) / MIN_READABLE_CARD_W;
    return Math.max(3, Math.floor(freeWorld / HIERARCHY_COL_GAP));
  }, [canvasSize, overlayInsets]);

  const nodesRef = useRef<LayoutNode[]>([]);
  nodesRef.current = nodes;
  const filteredNodeIdsRef = useRef(new Set<string>());
  const selectedNodeRef = useRef<string | null>(null);
  const fitCamera = useCallback(
    (visibleIds?: Set<string>, layout: LayoutNode[] = nodesRef.current) => {
      const shown = visibleIds ? layout.filter((node) => visibleIds.has(node.id)) : layout;
      if (shown.length === 0) return;
      const { width, height } = canvasSize();
      const insets = overlayInsets();
      const preferred = selectedNodeRef.current
        ? shown.find((node) => node.id === selectedNodeRef.current)
        : undefined;
      if (width < NARROW_CANVAS_PX && layoutModeRef.current !== 'hierarchical') {
        const view = fitWidthViewBox(shown, width, height, insets);
        const unit = view.width / Math.max(320, width);
        const freeTop = view.y + insets.top * unit;
        const freeBottom = view.y + view.height - insets.bottom * unit;
        if (preferred && (preferred.y - NODE_H < freeTop || preferred.y + NODE_H > freeBottom)) {
          view.y += preferred.y - (freeTop + freeBottom) / 2;
        }
        setViewBox(view);
        return;
      }
      setViewBox(readableViewBox(shown, width, height, insets, preferred));
    },
    [canvasSize, overlayInsets],
  );
  const fitCameraRef = useRef(fitCamera);
  fitCameraRef.current = fitCamera;

  // ---- Fit-to-content once settled ----
  useEffect(() => {
    if (!settled || nodes.length === 0 || layoutModeRef.current === 'hierarchical') return;
    fitCameraRef.current();
    // Runs once per settled layout (data or scope change), not per force frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);

  // ---- Force simulation ----
  const simulate = useCallback(() => {
    setNodes((prev) => {
      const next = prev.map((n) => ({ ...n }));
      const nodeMap = new Map(next.map((n) => [n.id, n]));

      // Repulsion
      for (let i = 0; i < next.length; i++) {
        for (let j = i + 1; j < next.length; j++) {
          const a = next[i],
            b = next[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
          const force = 10000 / (dist * dist);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          if (!a.pinned) {
            a.vx -= fx;
            a.vy -= fy;
          }
          if (!b.pinned) {
            b.vx += fx;
            b.vy += fy;
          }
        }
      }

      // Spring attraction along edges
      for (const edge of edges) {
        const s = nodeMap.get(edge.source);
        const t = nodeMap.get(edge.target);
        if (!s || !t) continue;
        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
        const force = (dist - 220) * 0.01;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (!s.pinned) {
          s.vx += fx;
          s.vy += fy;
        }
        if (!t.pinned) {
          t.vx -= fx;
          t.vy -= fy;
        }
      }
      repelNodesFromEdges(next, edges);

      // Center gravity + damping
      for (const n of next) {
        if (n.pinned) continue;
        n.vx += (0 - n.x) * CENTER_GRAVITY;
        n.vy += (0 - n.y) * CENTER_GRAVITY;
        n.vx *= 0.87;
        n.vy *= 0.87;
        n.x += n.vx;
        n.y += n.vy;
      }

      // Recorded here (fresh post-integration values) because the settle loop's
      // effect closure only sees a stale `nodes` snapshot — reading energy there
      // reported 0 after a hierarchy switch and killed the re-settle instantly.
      energyRef.current = next.reduce((sum, n) => sum + n.vx * n.vx + n.vy * n.vy, 0);

      return next;
    });
  }, [edges]);

  // ---- Layout mode: phase hierarchy, or a brief force re-settle after leaving it ----
  const previousLayoutModeRef = useRef<LayoutMode>(layoutMode);
  useEffect(() => {
    if (nodes.length === 0 || !settled) return;
    const previousMode = previousLayoutModeRef.current;
    previousLayoutModeRef.current = layoutMode;
    layoutModeRef.current = layoutMode;

    if (layoutMode === 'hierarchical') {
      const laid = layoutHierarchy(nodes, { maxColumns: hierarchyColumns() });
      setNodes(laid.nodes);
      setPhaseBands(laid.bands);
      const frame = requestAnimationFrame(() =>
        fitCameraRef.current(filteredNodeIdsRef.current, laid.nodes),
      );
      return () => cancelAnimationFrame(frame);
    }

    setPhaseBands([]);
    if (previousMode === layoutMode) return;

    if (nodes.length > DENSE_GRAPH_THRESHOLD) {
      const labels = formatNodeLabels(rawNodes);
      const laid = layoutDenseGraph(rawNodes, rawEdges).map((node) => ({
        ...node,
        label: labels.get(node.id) ?? node.label,
      }));
      setNodes(laid);
      const frame = requestAnimationFrame(() =>
        fitCameraRef.current(filteredNodeIdsRef.current, laid),
      );
      return () => cancelAnimationFrame(frame);
    }

    // Early-exit when total kinetic energy drops below threshold — most graphs
    // converge well before the 120-frame cap, saving redundant force iterations.
    // WARMUP_FRAMES lets repulsion re-inject velocity first: a hierarchy switch
    // zeroes all velocities, so frame-1 energy is always ~0 and would exit early.
    let frame = 0;
    const ENERGY_THRESHOLD = 0.5;
    const WARMUP_FRAMES = 15;
    energyRef.current = Infinity;
    const finish = () => {
      const { width } = canvasSize();
      const resolved =
        width < NARROW_CANVAS_PX
          ? layoutColumns(nodesRef.current, compactColumns(width))
          : clearEdgeCrossings(resolveOverlaps(nodesRef.current), edges).map((n) => ({
              ...n,
              vx: 0,
              vy: 0,
            }));
      setNodes(resolved);
      animRef.current = requestAnimationFrame(() =>
        fitCameraRef.current(filteredNodeIdsRef.current, resolved),
      );
    };
    const tick = () => {
      if (frame >= 120) return finish();
      simulate();
      frame++;
      if (frame > WARMUP_FRAMES && energyRef.current < ENERGY_THRESHOLD) return finish();
      animRef.current = requestAnimationFrame(tick);
    };
    animRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animRef.current);
    // Re-run on a settled layout or a mode switch only, never per force frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, layoutMode]);

  // ---- Keyboard shortcuts ----
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // A menu or dialog already handled the key, a browser/OS shortcut is
      // meant (Cmd+F), or the person is typing: leave it alone.
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof Element && e.target.closest(EDITABLE_TARGET)) return;

      switch (e.key) {
        case 'f':
        case '/':
          e.preventDefault();
          searchRef.current?.focus();
          break;
        case 'Escape':
          setSelectedNode(null);
          setSearch('');
          searchRef.current?.blur();
          setShowKeyboardHelp(false);
          break;
        case '1':
          setLayoutMode('force');
          break;
        case '2':
          setLayoutMode('hierarchical');
          break;
        case 'c':
          setShowClusters((prev) => !prev);
          break;
        case 'm':
          setShowMinimap((prev) => !prev);
          break;
        case 's':
          setShowStats((prev) => !prev);
          break;
        case '=':
        case '+':
          zoomIn();
          break;
        case '-':
          zoomOut();
          break;
        case '0':
          fitToContentRef.current();
          break;
        case '?':
          setShowKeyboardHelp((prev) => !prev);
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep one graph node in the page tab order. Arrow keys move through the
  // visible nodes, while the inspector provides direct navigation to neighbors.
  useEffect(() => {
    const previousSelectedNode = previousSelectedNodeRef.current;
    if (selectedNode) {
      nodePanelHeadingRef.current?.focus();
    } else if (previousSelectedNode) {
      nodeElements.current.get(previousSelectedNode)?.focus();
    }
    previousSelectedNodeRef.current = selectedNode;
  }, [selectedNode]);

  // The inspector docks over the canvas (right on desktop, bottom on phones).
  // Measure what it covers, then refit the remaining area on open and close so
  // no card hides under it; positions stay where they were.
  const panelOpen = Boolean(selectedNode);
  selectedNodeRef.current = selectedNode;
  useLayoutEffect(() => {
    const container = containerRef.current;
    const heading = nodePanelHeadingRef.current;
    const panel =
      container && heading
        ? [...container.children].find((child) => child.contains(heading))
        : undefined;
    const containerRect = container?.getBoundingClientRect();
    const next =
      panel && containerRect
        ? insetsFromOverlays(containerRect, [panel.getBoundingClientRect()])
        : NO_INSETS;
    setPanelInsets((current) =>
      current.top === next.top &&
      current.right === next.right &&
      current.bottom === next.bottom &&
      current.left === next.left
        ? current
        : next,
    );
  }, [panelOpen]);

  const previousPanelOpenRef = useRef(panelOpen);
  const panelFitFrameRef = useRef(0);
  useEffect(() => {
    if (previousPanelOpenRef.current === panelOpen) return;
    previousPanelOpenRef.current = panelOpen;
    if (!settled) return;
    cancelAnimationFrame(panelFitFrameRef.current);
    panelFitFrameRef.current = requestAnimationFrame(() =>
      fitCameraRef.current(filteredNodeIdsRef.current),
    );
    // Only the open/close transition refits, not every selection change. The
    // frame is not cancelled when the measured insets arrive a commit later.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelInsets, panelOpen]);
  useEffect(() => () => cancelAnimationFrame(panelFitFrameRef.current), []);

  // ---- Filtered data ----
  const filteredNodeIds = useMemo(() => {
    const ids = new Set<string>();
    nodes.forEach((n) => {
      if (nodeMatchesType(n, typeFilters) && nodeMatchesSearch(n, search)) ids.add(n.id);
    });
    return ids;
  }, [nodes, typeFilters, search]);

  // A filter or search narrows the map: refit so what remains fills the canvas.
  const filterKey = `${[...typeFilters].toSorted().join(',')}|${search.trim().toLowerCase()}`;
  const previousFilterKeyRef = useRef(filterKey);
  useEffect(() => {
    if (previousFilterKeyRef.current === filterKey) return;
    previousFilterKeyRef.current = filterKey;
    if (!settled) return;
    const ids = new Set<string>();
    nodesRef.current.forEach((n) => {
      if (nodeMatchesType(n, typeFilters) && nodeMatchesSearch(n, search)) ids.add(n.id);
    });
    fitCameraRef.current(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, settled]);

  filteredNodeIdsRef.current = filteredNodeIds;

  const visibleNodes = useMemo(
    () => nodes.filter((node) => filteredNodeIds.has(node.id)),
    [nodes, filteredNodeIds],
  );
  // Per-node drop shadows are the costliest part of a dense paint; keep them
  // for maps people read card by card.
  const paintShadows = visibleNodes.length <= 60;

  const toggleKnowledgeCluster = useCallback(() => {
    setKnowledgeExpanded((expanded) => !expanded);
  }, []);
  const rovingNodeId = visibleNodes.some((node) => node.id === focusedNodeId)
    ? focusedNodeId
    : visibleNodes[0]?.id;

  const filteredEdges = useMemo(
    () => edges.filter((e) => filteredNodeIds.has(e.source) && filteredNodeIds.has(e.target)),
    [edges, filteredNodeIds],
  );
  const denseEdges = filteredEdges.length > 120;

  // ---- Adjacency index for drag grouping ----
  const adjacency = useMemo(() => {
    const map = new Map<string, Set<string>>();
    edges.forEach((e) => {
      if (!map.has(e.source)) map.set(e.source, new Set());
      if (!map.has(e.target)) map.set(e.target, new Set());
      map.get(e.source)!.add(e.target);
      map.get(e.target)!.add(e.source);
    });
    return map;
  }, [edges]);

  // ---- SVG coordinate helpers ----
  const svgToWorld = (clientX: number, clientY: number) => {
    if (!svgRef.current) return { x: 0, y: 0 };
    const rect = svgRef.current.getBoundingClientRect();
    return {
      x: viewBox.x + ((clientX - rect.left) / rect.width) * viewBox.width,
      y: viewBox.y + ((clientY - rect.top) / rect.height) * viewBox.height,
    };
  };

  // ---- Wheel / pinch zoom ----
  // React attaches onWheel as a passive listener, so preventDefault() there is
  // ignored and a trackpad pinch (a wheel event with ctrlKey set) zoomed the
  // whole page along with the graph. Register native non-passive listeners
  // instead so the graph alone handles the gesture.
  const hasError = !!error;
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const onWheel = (e: WheelEvent) => {
      const svg = svgRef.current;
      const overCanvas = !!svg && e.target instanceof Node && svg.contains(e.target);
      // Over overlays (panels, minimap) let ordinary scrolling through, but a
      // pinch must never zoom the page while the pointer is on the graph area.
      // A pinch cannot be told apart from Ctrl+wheel, so that is blocked too.
      if (!overCanvas) {
        if (e.ctrlKey) e.preventDefault();
        return;
      }
      e.preventDefault();
      if (!e.ctrlKey && e.deltaY === 0) return; // horizontal scroll: nothing to zoom
      // A pinch emits many small deltas, so scale proportionally to them (the
      // clamp keeps Ctrl+mouse-wheel notches near 10%); other wheel events keep
      // the fixed step.
      const factor = e.ctrlKey
        ? Math.exp(Math.max(-10, Math.min(e.deltaY, 10)) * 0.01)
        : e.deltaY > 0
          ? 1.08
          : 0.92;
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const rx = (e.clientX - rect.left) / rect.width;
      const ry = (e.clientY - rect.top) / rect.height;
      setViewBox((v) => {
        const newW = Math.max(300, Math.min(v.width * factor, 12000));
        const newH = v.height * (newW / v.width);
        const mx = v.x + rx * v.width;
        const my = v.y + ry * v.height;
        return { x: mx - rx * newW, y: my - ry * newH, width: newW, height: newH };
      });
    };

    // Safari also fires non-standard gesture events for a pinch; cancel them
    // so it does not apply its own page zoom. (They do not zoom the graph.)
    const preventGesture = (e: Event) => e.preventDefault();

    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('gesturestart', preventGesture);
    container.addEventListener('gesturechange', preventGesture);
    container.addEventListener('gestureend', preventGesture);
    return () => {
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('gesturestart', preventGesture);
      container.removeEventListener('gesturechange', preventGesture);
      container.removeEventListener('gestureend', preventGesture);
    };
    // The container is not rendered in the error state, so re-attach once it is.
  }, [hasError]);

  // ---- Interaction handlers ----

  const capturePointer = (pointerId: number) => {
    try {
      svgRef.current?.setPointerCapture(pointerId);
    } catch {
      // Pointer capture is unavailable in some embedded SVG test environments.
    }
  };

  const releasePointer = (pointerId: number) => {
    try {
      if (svgRef.current?.hasPointerCapture(pointerId)) {
        svgRef.current.releasePointerCapture(pointerId);
      }
    } catch {
      // The browser may already have released capture after pointercancel.
    }
  };

  const handlePointerDown = (e: React.PointerEvent, nodeId?: string) => {
    if (e.button !== 0) return;
    // Capturing on the svg retargets the click to the svg, so a mouse press on
    // a card is captured only once it turns into a drag (see handlePointerMove).
    if (!nodeId || e.pointerType !== 'mouse') capturePointer(e.pointerId);

    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      e.preventDefault();
      pointerGestureRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startViewBox: viewBox,
        nodeId,
        moved: false,
      };
      return;
    }

    if (nodeId) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const world = svgToWorld(e.clientX, e.clientY);
      setDragNode(nodeId);
      setDragStart({ x: world.x, y: world.y });
      setDragOriginX(node.x);
      setDragOriginY(node.y);

      const neighbors = new Set<string>();
      const adj = adjacency.get(nodeId);
      if (adj) adj.forEach((id) => neighbors.add(id));
      dragNeighborIds.current = neighbors;

      setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, pinned: true } : n)));

      const pullTick = () => {
        setNodes((prev) => {
          const draggedNode = prev.find((n) => n.id === nodeId);
          if (!draggedNode) return prev;

          const neighborNodes = prev.filter((n) => neighbors.has(n.id));

          const repForces = new Map<string, { fx: number; fy: number }>();
          neighborNodes.forEach((n) => repForces.set(n.id, { fx: 0, fy: 0 }));
          for (let i = 0; i < neighborNodes.length; i++) {
            for (let j = i + 1; j < neighborNodes.length; j++) {
              const a = neighborNodes[i],
                b = neighborNodes[j];
              const rdx = b.x - a.x;
              const rdy = b.y - a.y;
              const rDist = Math.max(Math.sqrt(rdx * rdx + rdy * rdy), 1);
              const minSep = NODE_W + 20;
              if (rDist < minSep) {
                const repel = (minSep - rDist) * 0.15;
                const rux = rdx / rDist;
                const ruy = rdy / rDist;
                const fa = repForces.get(a.id)!;
                const fb = repForces.get(b.id)!;
                fa.fx -= rux * repel;
                fa.fy -= ruy * repel;
                fb.fx += rux * repel;
                fb.fy += ruy * repel;
              }
            }
          }

          return prev.map((n) => {
            if (!neighbors.has(n.id)) return n;

            const dx = draggedNode.x - n.x;
            const dy = draggedNode.y - n.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            let mx = 0,
              my = 0;
            const restDist = 160;
            if (dist > restDist) {
              const pull = (dist - restDist) * 0.08;
              mx = (dx / dist) * pull;
              my = (dy / dist) * pull;
            }

            const rep = repForces.get(n.id);
            if (rep) {
              mx += rep.fx;
              my += rep.fy;
            }

            return { ...n, x: n.x + mx, y: n.y + my, vx: 0, vy: 0 };
          });
        });
        dragAnimRef.current = requestAnimationFrame(pullTick);
      };
      dragAnimRef.current = requestAnimationFrame(pullTick);
    } else {
      setIsPanning(true);
      setPanStart({ x: e.clientX, y: e.clientY, vbX: viewBox.x, vbY: viewBox.y });
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const gesture = pointerGestureRef.current;
    if (gesture?.pointerId === e.pointerId) {
      const dx = e.clientX - gesture.startX;
      const dy = e.clientY - gesture.startY;
      if (!gesture.moved && Math.hypot(dx, dy) < 6) return;
      if (!gesture.moved) {
        gesture.moved = true;
        setIsPanning(true);
        if (gesture.nodeId) {
          suppressClickRef.current = true;
          if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
          suppressClickTimerRef.current = setTimeout(() => {
            suppressClickRef.current = false;
            suppressClickTimerRef.current = null;
          }, 700);
        }
      }
      const width = svgRef.current?.clientWidth || 1;
      const height = svgRef.current?.clientHeight || 1;
      setViewBox({
        ...gesture.startViewBox,
        x: gesture.startViewBox.x - dx * (gesture.startViewBox.width / width),
        y: gesture.startViewBox.y - dy * (gesture.startViewBox.height / height),
      });
      return;
    }

    if (dragNode) {
      const world = svgToWorld(e.clientX, e.clientY);
      const dx = world.x - dragStart.x;
      const dy = world.y - dragStart.y;
      if (Math.hypot(dx, dy) > 6) {
        capturePointer(e.pointerId);
        suppressClickRef.current = true;
        if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = setTimeout(() => {
          suppressClickRef.current = false;
          suppressClickTimerRef.current = null;
        }, 700);
      }
      setNodes((prev) =>
        prev.map((n) =>
          n.id === dragNode ? { ...n, x: dragOriginX + dx, y: dragOriginY + dy, vx: 0, vy: 0 } : n,
        ),
      );
    } else if (isPanning) {
      const dx = (e.clientX - panStart.x) * (viewBox.width / (svgRef.current?.clientWidth || 1));
      const dy = (e.clientY - panStart.y) * (viewBox.height / (svgRef.current?.clientHeight || 1));
      setViewBox((prev) => ({ ...prev, x: panStart.vbX - dx, y: panStart.vbY - dy }));
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    const gesture = pointerGestureRef.current;
    if (gesture?.pointerId === e.pointerId) {
      pointerGestureRef.current = null;
      releasePointer(e.pointerId);
      setIsPanning(false);
      return;
    }
    if (dragNode) {
      cancelAnimationFrame(dragAnimRef.current);
      setNodes((prev) => prev.map((n) => (n.id === dragNode ? { ...n, pinned: false } : n)));
      setDragNode(null);
      dragNeighborIds.current = new Set();
    }
    setIsPanning(false);
    releasePointer(e.pointerId);
  };

  useEffect(
    () => () => {
      const gesture = pointerGestureRef.current;
      if (gesture) releasePointer(gesture.pointerId);
      pointerGestureRef.current = null;
      if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
      cancelAnimationFrame(dragAnimRef.current);
    },
    [],
  );

  const zoomIn = () => {
    const f = 0.75;
    setViewBox((v) => ({
      x: v.x + (v.width * (1 - f)) / 2,
      y: v.y + (v.height * (1 - f)) / 2,
      width: v.width * f,
      height: v.height * f,
    }));
  };

  const zoomOut = () => {
    const f = 1.33;
    setViewBox((v) => ({
      x: v.x - (v.width * (f - 1)) / 2,
      y: v.y - (v.height * (f - 1)) / 2,
      width: v.width * f,
      height: v.height * f,
    }));
  };

  const fitToContent = useCallback(() => {
    if (nodes.length === 0) return;
    const { width, height } = canvasSize();
    setViewBox(fitViewBox(nodes, width, height, 48, overlayInsets()));
  }, [nodes, canvasSize, overlayInsets]);

  const ensureNodeVisible = useCallback(
    (node: LayoutNode) => {
      const { width, height } = canvasSize();
      const insets = overlayInsets();
      const unit = viewBox.width / Math.max(1, width);
      const bounds = {
        left: viewBox.x + insets.left * unit,
        right: viewBox.x + viewBox.width - insets.right * unit,
        top: viewBox.y + insets.top * unit,
        bottom: viewBox.y + viewBox.height - insets.bottom * unit,
      };
      if (
        node.x - NODE_W / 2 >= bounds.left &&
        node.x + NODE_W / 2 <= bounds.right &&
        node.y - NODE_H / 2 >= bounds.top &&
        node.y + NODE_H / 2 <= bounds.bottom
      ) {
        return;
      }
      setViewBox(focusedViewBoxWithin(node, width, height, insets));
    },
    [viewBox, canvasSize, overlayInsets],
  );

  // Inventory selection keeps the current focused neighborhood on the canvas
  // and centers the chosen record so it is immediately inspectable.
  useEffect(() => {
    const previousFocusNodeId = previousExternalFocusRef.current;
    if (focusNodeId && settled) {
      const node = nodes.find((candidate) => candidate.id === focusNodeId);
      if (node) {
        setTypeFilters((filters) =>
          filters.size && !filters.has(node.type) ? new Set() : filters,
        );
        setSelectedNode(node.id);
        const { width, height } = canvasSize();
        setViewBox(focusedViewBoxWithin(node, width, height, overlayInsets()));
      }
    } else if (!focusNodeId && previousFocusNodeId) {
      setSelectedNode(null);
    }
    previousExternalFocusRef.current = focusNodeId ?? null;
    // The focus command should run once when the inventory target or layout
    // settles, not on every force-layout position update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNodeId, focusRequestId, settled, canvasSize]);

  // Ref so the keyboard handler (registered once with []) always calls the latest fitToContent.
  const fitToContentRef = useRef(fitToContent);
  fitToContentRef.current = fitToContent;

  const toggleTypeFilter = (type: string) => {
    setTypeFilters((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  };

  // ---- Derived ----
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selectedNodeData = selectedNode ? nodeMap.get(selectedNode) : null;
  const typeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    sourceNodes.forEach((n) => {
      counts[n.type] = (counts[n.type] || 0) + 1;
    });
    return counts;
  }, [sourceNodes]);

  const nodesByType = useMemo(() => {
    const map: Record<string, LayoutNode[]> = {};
    nodes
      .filter((n) => filteredNodeIds.has(n.id))
      .forEach((n) => {
        if (!map[n.type]) map[n.type] = [];
        map[n.type].push(n);
      });
    return map;
  }, [nodes, filteredNodeIds]);

  const highlightNodeId = hoveredNode || selectedNode;
  const connectedNodeIds = useMemo(() => {
    if (!highlightNodeId) return new Set<string>();
    const ids = new Set<string>();
    ids.add(highlightNodeId);
    edges.forEach((e) => {
      if (e.source === highlightNodeId) ids.add(e.target);
      if (e.target === highlightNodeId) ids.add(e.source);
    });
    return ids;
  }, [edges, highlightNodeId]);

  const graphStats: GraphStats | null = useMemo(() => {
    if (!showStats || nodes.length === 0) return null;
    const degreeMap: Record<string, number> = {};
    edges.forEach((e) => {
      degreeMap[e.source] = (degreeMap[e.source] || 0) + 1;
      degreeMap[e.target] = (degreeMap[e.target] || 0) + 1;
    });
    const degrees = Object.values(degreeMap);
    const maxDegree = Math.max(...degrees, 0);
    const avgDegree = degrees.length > 0 ? degrees.reduce((s, d) => s + d, 0) / degrees.length : 0;
    const hubNode = Object.entries(degreeMap).toSorted((a, b) => b[1] - a[1])[0];
    const edgeLabelCounts: Record<string, number> = {};
    edges.forEach((e) => {
      edgeLabelCounts[e.label] = (edgeLabelCounts[e.label] || 0) + 1;
    });

    return {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      typeCount: Object.keys(typeCounts).length,
      maxDegree,
      avgDegree: avgDegree.toFixed(1),
      hubNode: hubNode ? nodeMap.get(hubNode[0]) : null,
      hubDegree: hubNode ? hubNode[1] : 0,
      edgeLabelCounts,
      density:
        nodes.length > 1
          ? ((2 * edges.length) / (nodes.length * (nodes.length - 1))).toFixed(3)
          : '0',
    };
  }, [nodes, edges, typeCounts, nodeMap, showStats]);

  // ---- Minimap computation ----
  const minimapData = useMemo(() => {
    if (!showMinimap || nodes.length < 4) return null;
    const pad = 60;
    const xs = nodes.map((n) => n.x);
    const ys = nodes.map((n) => n.y);
    const minX = Math.min(...xs) - pad;
    const maxX = Math.max(...xs) + pad;
    const minY = Math.min(...ys) - pad;
    const maxY = Math.max(...ys) + pad;
    return {
      worldBox: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
    };
  }, [nodes, showMinimap]);

  // Collect all present types (registered + unregistered) for the filter/legend UI
  const presentTypes = useMemo(() => {
    const types = new Set<string>();
    sourceNodes.forEach((n) => types.add(n.type));
    return types;
  }, [sourceNodes]);

  const handleGraphNodeKeyDown = (
    event: React.KeyboardEvent<SVGGElement>,
    nodeId: string,
    index: number,
  ) => {
    if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const direction = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = (index + direction + visibleNodes.length) % visibleNodes.length;
      const nextNode = visibleNodes[nextIndex];
      if (nextNode) {
        setFocusedNodeId(nextNode.id);
        ensureNodeVisible(nextNode);
        nodeElements.current.get(nextNode.id)?.focus();
      }
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (nodeId === TEAM_KNOWLEDGE_CLUSTER_ID) {
        toggleKnowledgeCluster();
        return;
      }
      setSelectedNode((current) => (current === nodeId ? null : nodeId));
    }
  };

  // ---- Error state ----
  if (error) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4">
        <div className="h-16 w-16 rounded-2xl bg-destructive/10 flex items-center justify-center">
          <Network className="h-8 w-8 text-destructive" />
        </div>
        <div className="text-center">
          <p className="text-sm font-medium text-destructive">{error}</p>
        </div>
      </div>
    );
  }

  // ---- Render ----
  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* ==================== TOOLBAR ==================== */}
      <GraphToolbar
        title={title}
        headerLeading={headerLeading}
        showLocalSearch={!inventorySearchRef}
        layoutMode={layoutMode}
        onLayoutModeChange={setLayoutMode}
        showFilters={showFilters}
        onToggleFilters={() => setShowFilters(!showFilters)}
        showClusters={showClusters}
        onToggleClusters={() => setShowClusters(!showClusters)}
        showLegend={showLegend}
        onToggleLegend={() => setShowLegend((value) => !value)}
        showMinimap={showMinimap}
        onToggleMinimap={() => setShowMinimap(!showMinimap)}
        showStats={showStats}
        onToggleStats={() => setShowStats(!showStats)}
        search={search}
        onSearchChange={setSearch}
        searchRef={searchRef}
      />

      {/* ==================== FILTER BAR ==================== */}
      {showFilters && (
        <GraphFilterBar
          presentTypes={presentTypes}
          typeCounts={typeCounts}
          typeFilters={typeFilters}
          onToggleTypeFilter={toggleTypeFilter}
          onClearAll={() => setTypeFilters(new Set())}
        />
      )}

      {/* ==================== MAIN GRAPH AREA ==================== */}
      <div className="flex-1 relative overflow-hidden" ref={containerRef}>
        {(loading || !painted) && nodes.length !== 0 ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 z-30">
            <div className="relative">
              <div className="h-16 w-16 rounded-2xl bg-primary/10 flex items-center justify-center">
                <Network className="h-8 w-8 text-primary animate-pulse" />
              </div>
              <Loader2 className="absolute -bottom-1 -right-1 h-5 w-5 animate-spin text-muted-foreground" />
            </div>
            <div className="text-center">
              <p className="text-sm font-medium">
                {loading ? 'Loading graph' : 'Arranging layout'}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {loading ? 'Fetching artifacts and relationships...' : 'Settling node positions...'}
              </p>
            </div>
          </div>
        ) : loading ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
            <div className="relative">
              <div className="h-16 w-16 rounded-2xl bg-primary/10 flex items-center justify-center">
                <Network className="h-8 w-8 text-primary animate-pulse" />
              </div>
              <Loader2 className="absolute -bottom-1 -right-1 h-5 w-5 animate-spin text-muted-foreground" />
            </div>
            <div className="text-center">
              <p className="text-sm font-medium">Loading graph</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Fetching artifacts and relationships...
              </p>
            </div>
          </div>
        ) : nodes.length === 0 ? (
          emptyState ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
              {emptyState}
            </div>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
              <div className="h-20 w-20 rounded-2xl bg-muted/50 flex items-center justify-center">
                <Sparkles className="h-10 w-10 text-muted-foreground/40" />
              </div>
              <div className="text-center max-w-xs">
                <p className="text-sm font-semibold">No data yet</p>
                <p className="text-xs text-muted-foreground mt-1">
                  The knowledge graph will appear here once data is available.
                </p>
              </div>
            </div>
          )
        ) : (
          painted && (
            <>
              {/* ===== SVG Canvas ===== */}
              <svg
                ref={svgRef}
                role="group"
                aria-label={`Knowledge graph with ${visibleNodes.length} visible nodes`}
                className={cn(
                  'w-full h-full select-none',
                  dragNode ? 'cursor-grabbing' : isPanning ? 'cursor-grabbing' : 'cursor-grab',
                )}
                style={{ touchAction: 'none' }}
                viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
                onPointerDown={(e) => handlePointerDown(e)}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              >
                <defs>
                  {/* Gradient definitions for each present node type */}
                  {[...presentTypes].map((type) => {
                    const cfg = getNodeCfg(type);
                    return (
                      <linearGradient
                        key={`grad-${type}`}
                        id={`grad-${type}`}
                        x1="0"
                        y1="0"
                        x2="1"
                        y2="1"
                      >
                        <stop offset="0%" stopColor={cfg.gradientFrom} />
                        <stop offset="100%" stopColor={cfg.gradientTo} />
                      </linearGradient>
                    );
                  })}

                  {/* Arrow markers */}
                  <marker
                    id="arrow"
                    markerWidth="10"
                    markerHeight="7"
                    refX="10"
                    refY="3.5"
                    orient="auto"
                  >
                    <polygon points="0 0, 10 3.5, 0 7" className="fill-muted-foreground/30" />
                  </marker>
                  <marker
                    id="arrow-highlight"
                    markerWidth="10"
                    markerHeight="7"
                    refX="10"
                    refY="3.5"
                    orient="auto"
                  >
                    <polygon points="0 0, 10 3.5, 0 7" className="fill-foreground/50" />
                  </marker>

                  {/* Filters */}
                  <filter id="node-shadow" x="-20%" y="-20%" width="140%" height="140%">
                    <feDropShadow dx="0" dy="3" stdDeviation="5" floodOpacity="0.12" />
                  </filter>
                  <filter id="node-glow" x="-40%" y="-40%" width="180%" height="180%">
                    <feGaussianBlur stdDeviation="8" result="blur" />
                    <feMerge>
                      <feMergeNode in="blur" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>
                  <filter id="node-selected" x="-30%" y="-30%" width="160%" height="160%">
                    <feGaussianBlur stdDeviation="4" result="blur" />
                    <feFlood floodColor="var(--primary)" floodOpacity="0.3" result="color" />
                    <feComposite in="color" in2="blur" operator="in" result="glow" />
                    <feMerge>
                      <feMergeNode in="glow" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>

                  {/* Animated dash pattern for flowing edges */}
                  <pattern id="flow-pattern" width="20" height="4" patternUnits="userSpaceOnUse">
                    <circle cx="2" cy="2" r="1.5" className="fill-foreground/30" />
                  </pattern>
                </defs>

                {/* Grid pattern background */}
                <pattern id="grid-dots" width="40" height="40" patternUnits="userSpaceOnUse">
                  <circle cx="20" cy="20" r="0.6" className="fill-muted-foreground/8" />
                </pattern>
                <rect
                  x={viewBox.x - 5000}
                  y={viewBox.y - 5000}
                  width={viewBox.width + 10000}
                  height={viewBox.height + 10000}
                  fill="url(#grid-dots)"
                />

                {/* ===== Phase bands (hierarchy layout) ===== */}
                {layoutMode === 'hierarchical' &&
                  phaseBands.map((band) => (
                    <g key={`band-${band.phase}`} aria-hidden="true">
                      <rect
                        x={band.x}
                        y={band.y - 6}
                        width={band.width}
                        height={band.height + 12}
                        rx={16}
                        fill={band.token}
                        fillOpacity={0.06}
                        stroke={band.token}
                        strokeOpacity={0.25}
                        strokeWidth={1}
                      />
                      <circle cx={band.x + 20} cy={band.y + 6} r={4} fill={band.token} />
                      <text
                        x={band.x + 30}
                        y={band.y + 10.5}
                        className="select-none fill-muted-foreground font-semibold uppercase"
                        fontSize={13}
                        letterSpacing={0.6}
                      >
                        {band.label}
                      </text>
                    </g>
                  ))}

                {/* ===== Cluster hulls ===== */}
                {showClusters &&
                  Object.entries(nodesByType).map(([type, typeNodes]) => {
                    if (typeNodes.length < 2) return null;
                    const cfg = getNodeCfg(type);
                    const path = hullPath(typeNodes, NODE_W * 0.8);
                    if (!path) return null;
                    return (
                      <g key={`hull-${type}`} opacity={highlightNodeId ? 0.05 : 0.06}>
                        <path
                          d={path}
                          fill={cfg.color}
                          stroke={cfg.color}
                          strokeWidth={1.5}
                          strokeDasharray="6 4"
                          strokeOpacity={0.3}
                          fillOpacity={1}
                        />
                      </g>
                    );
                  })}

                {/* ===== Edges ===== */}
                {filteredEdges.map((edge, i) => {
                  const s = nodeMap.get(edge.source);
                  const t = nodeMap.get(edge.target);
                  if (!s || !t) return null;
                  const { sx, sy, tx, ty } = edgeEndpoints(s, t);
                  const isHighlighted =
                    highlightNodeId === edge.source || highlightNodeId === edge.target;
                  const dimmed = highlightNodeId && !isHighlighted;

                  return (
                    <g
                      key={`e-${i}`}
                      className="transition-opacity duration-300"
                      opacity={dimmed ? 0.08 : 1}
                    >
                      <line
                        x1={sx}
                        y1={sy}
                        x2={tx}
                        y2={ty}
                        className={cn(
                          isHighlighted
                            ? 'text-foreground/70'
                            : denseEdges
                              ? 'text-muted-foreground/20'
                              : 'text-muted-foreground/50',
                        )}
                        stroke="currentColor"
                        strokeWidth={isHighlighted ? 2.5 : 1.5}
                        strokeLinecap="round"
                        markerEnd={isHighlighted ? 'url(#arrow-highlight)' : 'url(#arrow)'}
                      />
                    </g>
                  );
                })}

                {/* ===== Nodes ===== */}
                {visibleNodes.map((node, index) => {
                  const cfg = getNodeCfg(node.type);
                  const isCluster = Boolean(node.cluster);
                  const isSelected = selectedNode === node.id;
                  const isHovered = hoveredNode === node.id;
                  const isConnected = connectedNodeIds.has(node.id);
                  const dimmed = highlightNodeId && !isConnected;
                  const IconComp = isCluster ? Brain : cfg.icon;
                  const isFocused = nodeWithDOMFocus === node.id;
                  const label = node.label || node.type;
                  const accessibleName = isCluster
                    ? `Team knowledge: ${node.cluster!.count} shared records. ${
                        knowledgeIsExpanded ? 'Group them' : 'Show them'
                      }`
                    : `${cfg.label}: ${node.label}`;

                  return (
                    <g
                      key={node.id}
                      ref={(element) => {
                        if (element) nodeElements.current.set(node.id, element);
                        else nodeElements.current.delete(node.id);
                      }}
                      role="button"
                      aria-label={accessibleName}
                      aria-pressed={isCluster ? undefined : isSelected}
                      aria-expanded={isCluster ? knowledgeIsExpanded : undefined}
                      aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Enter Space"
                      tabIndex={node.id === rovingNodeId ? 0 : -1}
                      transform={`translate(${node.x}, ${node.y})`}
                      onFocus={() => {
                        setFocusedNodeId(node.id);
                        setNodeWithDOMFocus(node.id);
                        ensureNodeVisible(node);
                      }}
                      onBlur={() =>
                        setNodeWithDOMFocus((current) => (current === node.id ? null : current))
                      }
                      onKeyDown={(event) => handleGraphNodeKeyDown(event, node.id, index)}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        handlePointerDown(e, node.id);
                      }}
                      onMouseEnter={() => setHoveredNode(node.id)}
                      onMouseLeave={() => setHoveredNode(null)}
                      onClick={(event) => {
                        if (suppressClickRef.current) {
                          event.preventDefault();
                          event.stopPropagation();
                          suppressClickRef.current = false;
                          if (suppressClickTimerRef.current) {
                            clearTimeout(suppressClickTimerRef.current);
                            suppressClickTimerRef.current = null;
                          }
                          return;
                        }
                        if (isCluster) {
                          toggleKnowledgeCluster();
                          return;
                        }
                        setSelectedNode((prev) => (prev === node.id ? null : node.id));
                      }}
                      className="cursor-pointer focus:outline-none"
                      opacity={dimmed ? 0.15 : 1}
                      style={{ transition: 'opacity 300ms ease' }}
                      filter={
                        isSelected
                          ? 'url(#node-selected)'
                          : isHovered
                            ? 'url(#node-glow)'
                            : paintShadows
                              ? 'url(#node-shadow)'
                              : undefined
                      }
                    >
                      {isFocused && (
                        <rect
                          x={-NODE_W / 2 - 5}
                          y={-NODE_H / 2 - 5}
                          width={NODE_W + 10}
                          height={NODE_H + 10}
                          rx={NODE_RX + 3}
                          fill="none"
                          stroke="var(--ring)"
                          strokeWidth={2.5}
                        />
                      )}
                      {isSelected && (
                        <rect
                          x={-NODE_W / 2 - 5}
                          y={-NODE_H / 2 - 5}
                          width={NODE_W + 10}
                          height={NODE_H + 10}
                          rx={NODE_RX + 3}
                          fill="none"
                          stroke={cfg.color}
                          strokeWidth={2}
                          strokeDasharray="5 4"
                          opacity={0.7}
                        >
                          <animate
                            attributeName="stroke-dashoffset"
                            from="0"
                            to="18"
                            dur="1.5s"
                            repeatCount="indefinite"
                          />
                        </rect>
                      )}

                      {isHovered && !isSelected && !isFocused && (
                        <rect
                          x={-NODE_W / 2 - 3}
                          y={-NODE_H / 2 - 3}
                          width={NODE_W + 6}
                          height={NODE_H + 6}
                          rx={NODE_RX + 2}
                          fill="none"
                          stroke={cfg.color}
                          strokeWidth={1.5}
                          opacity={0.4}
                        />
                      )}

                      {isCluster && (
                        <>
                          <rect
                            x={-NODE_W / 2 + 12}
                            y={-NODE_H / 2 - 10}
                            width={NODE_W - 24}
                            height={NODE_H}
                            rx={NODE_RX}
                            fill="var(--card)"
                            stroke={cfg.color}
                            strokeOpacity={0.35}
                          />
                          <rect
                            x={-NODE_W / 2 + 6}
                            y={-NODE_H / 2 - 5}
                            width={NODE_W - 12}
                            height={NODE_H}
                            rx={NODE_RX}
                            fill="var(--card)"
                            stroke={cfg.color}
                            strokeOpacity={0.5}
                          />
                        </>
                      )}

                      <rect
                        x={-NODE_W / 2}
                        y={-NODE_H / 2}
                        width={NODE_W}
                        height={NODE_H}
                        rx={NODE_RX}
                        fill="var(--card)"
                        stroke={
                          isSelected || isHovered || isCluster
                            ? cfg.gradientFrom
                            : 'var(--muted-foreground)'
                        }
                        strokeWidth={isCluster ? 1.5 : 1}
                        strokeOpacity={isSelected || isHovered || isCluster ? 1 : 0.6}
                      />
                      <circle
                        cx={-NODE_W / 2 + 18}
                        cy={0}
                        r={11}
                        fill={`url(#grad-${node.type})`}
                      />
                      <foreignObject
                        x={-NODE_W / 2 + 18 - ICON_SIZE / 2}
                        y={-ICON_SIZE / 2}
                        width={ICON_SIZE}
                        height={ICON_SIZE}
                      >
                        <IconComp className="h-full w-full text-white" />
                      </foreignObject>
                      <foreignObject
                        x={-NODE_W / 2 + 36}
                        y={-NODE_H / 2}
                        width={NODE_W - 44}
                        height={NODE_H}
                        pointerEvents="none"
                        aria-hidden="true"
                      >
                        <div
                          className="flex h-full flex-col justify-center text-left font-medium text-card-foreground"
                          style={{ fontSize: LABEL_FONT_PX, lineHeight: '15px' }}
                        >
                          <span className="line-clamp-2 break-words">{label}</span>
                          {isCluster && (
                            <span className="mt-0.5 text-2xs font-normal text-muted-foreground">
                              {knowledgeIsExpanded ? 'Click to group' : 'Click to show'}
                            </span>
                          )}
                        </div>
                      </foreignObject>
                    </g>
                  );
                })}

                {/* ===== Relation labels of the highlighted node, above the cards ===== */}
                {highlightNodeId &&
                  filteredEdges.map((edge, i) => {
                    if (highlightNodeId !== edge.source && highlightNodeId !== edge.target) {
                      return null;
                    }
                    const s = nodeMap.get(edge.source);
                    const t = nodeMap.get(edge.target);
                    if (!s || !t) return null;
                    const placement = edgeLabelPlacement(
                      s,
                      t,
                      EDGE_LABELS[edge.label] || edge.label,
                    );
                    if (!placement) return null;
                    const { x, y, width, text } = placement;
                    return (
                      <g key={`el-${i}`} aria-hidden="true" className="select-none">
                        <rect
                          x={x - width / 2}
                          y={y - 9}
                          width={width}
                          height={18}
                          rx={9}
                          fill="var(--background)"
                          stroke="var(--border)"
                          strokeWidth={1}
                        />
                        <text
                          x={x}
                          y={y + 3.5}
                          textAnchor="middle"
                          className="fill-muted-foreground text-2xs font-medium"
                        >
                          {text}
                        </text>
                      </g>
                    );
                  })}
              </svg>

              {/* ===== Canvas Zoom Widget (hidden while a bottom sheet leaves only a strip) ===== */}
              {!panelInsets.bottom && (
                <GraphZoomControls
                  ref={zoomControlsRef}
                  viewBox={viewBox}
                  onViewBoxChange={setViewBox}
                  onZoomIn={zoomIn}
                  onZoomOut={zoomOut}
                  onFitToContent={fitToContent}
                  offset={{ right: panelInsets.right ? panelInsets.right : undefined }}
                />
              )}

              {/* ===== Team knowledge regroup (shown while the cluster is open) ===== */}
              {knowledgeCluster && knowledgeIsExpanded && (
                <div
                  className="absolute top-3 z-10"
                  style={{ right: (panelInsets.right || 0) + 12 }}
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="bg-background/95 shadow-sm backdrop-blur-sm"
                    onClick={toggleKnowledgeCluster}
                    aria-expanded
                  >
                    <Minimize2 />
                    Group team knowledge
                  </Button>
                </div>
              )}

              {/* ===== Minimap ===== */}
              {showMinimap && minimapData && nodes.length > 3 && (
                <GraphMinimap
                  nodes={nodes}
                  filteredEdges={filteredEdges}
                  filteredNodeIds={filteredNodeIds}
                  nodeMap={nodeMap}
                  viewBox={viewBox}
                  selectedNode={selectedNode}
                  worldBox={minimapData.worldBox}
                />
              )}

              {/* ===== Legend (bottom-left) ===== */}
              {showLegend && !loading && nodes.length > 0 && (
                <GraphLegend
                  presentTypes={presentTypes}
                  typeCounts={typeCounts}
                  typeFilters={typeFilters}
                  onToggleTypeFilter={toggleTypeFilter}
                />
              )}

              {/* ===== Statistics Panel (top-left) ===== */}
              {showStats && graphStats && (
                <GraphStatsPanel graphStats={graphStats} onClose={() => setShowStats(false)} />
              )}

              {/* ===== Keyboard shortcuts help ===== */}
              {showKeyboardHelp && <GraphKeyboardHelp onClose={() => setShowKeyboardHelp(false)} />}
            </>
          )
        )}

        {/* ==================== DETAIL PANEL ==================== */}
        {selectedNodeData && (
          <GraphNodePanel
            selectedNodeData={selectedNodeData}
            edges={edges}
            nodeMap={nodeMap}
            selectedNode={selectedNode!}
            onSelectNode={setSelectedNode}
            headingRef={nodePanelHeadingRef}
          />
        )}
      </div>
    </div>
  );
}
