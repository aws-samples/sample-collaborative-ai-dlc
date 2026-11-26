import {
  memo,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { type GraphNode, type GraphEdge } from '@/services/sprintGraph';
import { cn } from '@/lib/utils';
import { Network, Loader2, Sparkles, Minimize2, Waypoints } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  NODE_TYPES,
  NODE_W,
  NODE_H,
  MIN_READABLE_CARD_W,
  HIERARCHY_COL_GAP,
  DENSE_GRAPH_THRESHOLD,
  TEAM_KNOWLEDGE_CLUSTER_ID,
  NO_INSETS,
  NARROW_CANVAS_PX,
  ZOOM_MIN_W,
  ZOOM_MAX_W,
  findRootNode,
  formatNodeLabels,
  clusterSharedKnowledge,
  nodeMatchesType,
  nodeMatchesSearch,
  layoutHierarchy,
  layoutColumns,
  compactColumns,
  resolveOverlaps,
  clearEdgeCrossings,
  insetsFromOverlays,
  fitViewBox,
  fitWidthViewBox,
  focusedViewBoxWithin,
  overviewViewBox,
  readableViewBox,
  topViewBox,
  fitsReadably,
  layoutDenseGraph,
  type Insets,
  type LayoutNode,
  type PhaseBand,
  type ViewBox,
  type LayoutMode,
} from './graphTypes';
import { settleForceLayout } from './graphForce';
import {
  GLIDE_MIN_SPEED,
  cameraPath,
  clamp,
  easeInOutCubic,
  flightDuration,
  glideDecay,
  prefersReducedMotion,
} from './graphMotion';
import { lineageOf } from './graphRelations';
import { buildReplayPlan, replayStepDelay, revealedIds } from './graphReplay';
import { GraphToolbar } from './GraphToolbar';
import { GraphFilterBar } from './GraphFilterBar';
import { GraphNodePanel } from './GraphNodePanel';
import { GraphStatsPanel, type GraphStats } from './GraphStatsPanel';
import { GraphLegend } from './GraphLegend';
import { GraphMinimap, MINIMAP_WIDTH } from './GraphMinimap';
import { GraphZoomControls } from './GraphZoomControls';
import { GraphKeyboardHelp } from './GraphKeyboardHelp';
import { GraphBackdrop } from './GraphBackdrop';
import { GraphReplayBar } from './GraphReplayBar';
import { GraphScene, type GraphSceneActions } from './GraphScene';

// Re-export for consumers that imported NODE_TYPES from GraphCanvas
export { NODE_TYPES };

const EDITABLE_TARGET = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** A card narrower than this on screen cannot be read: cards become tiles. */
const FAR_CARD_PX = 84;
/** A layout of more records than this changes at once instead of gliding. */
const MORPH_NODE_LIMIT = 160;
const MORPH_MS = 640;
/** Camera move from the overview into the map when it opens. */
const OPENING_MS = 1150;
/** Records that arrive this long after the first paint still belong to the opening. */
const BLOOM_MS = 1400;
/** Movement (px) that turns a press into a drag. */
const DRAG_THRESHOLD_PX = 6;

// The panel renders a record's content: it does not need to render again on
// every camera frame.
const NodePanel = memo(GraphNodePanel);

/** The same functions on every render; each call reaches the latest closure. */
function useStableActions<T extends object>(actions: T): T {
  const latest = useRef(actions);
  latest.current = actions;
  const [stable] = useState(() => {
    const bound: Record<string, (...args: unknown[]) => unknown> = {};
    for (const key of Object.keys(actions)) {
      bound[key] = (...args) =>
        (latest.current as Record<string, (...a: unknown[]) => unknown>)[key](...args);
    }
    return bound as T;
  });
  return stable;
}

const widen = (view: ViewBox, factor: number): ViewBox => ({
  x: view.x - (view.width * (factor - 1)) / 2,
  y: view.y - (view.height * (factor - 1)) / 2,
  width: view.width * factor,
  height: view.height * factor,
});

const sameView = (a: ViewBox, b: ViewBox) =>
  Math.abs(a.x - b.x) < 0.01 &&
  Math.abs(a.y - b.y) < 0.01 &&
  Math.abs(a.width - b.width) < 0.01 &&
  Math.abs(a.height - b.height) < 0.01;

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

interface PanGesture {
  pointerId: number;
  touch: boolean;
  startX: number;
  startY: number;
  startViewBox: ViewBox;
  nodeId?: string;
  moved: boolean;
  lastX: number;
  lastY: number;
  lastTime: number;
  /** Smoothed pointer velocity, screen px per ms. */
  vx: number;
  vy: number;
}

interface PinchGesture {
  startDistance: number;
  startMidX: number;
  startMidY: number;
  startViewBox: ViewBox;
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
  const [viewBox, setViewBoxState] = useState<ViewBox>({
    x: -800,
    y: -450,
    width: 1600,
    height: 900,
  });
  // The camera as of the latest change, ahead of the next render: several
  // changes in one frame (zoom steps, a flight taking over a pan) build on it.
  const viewBoxRef = useRef(viewBox);
  const [isPanning, setIsPanning] = useState(false);
  const [dragNode, setDragNode] = useState<string | null>(null);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dragOriginX, setDragOriginX] = useState(0);
  const [dragOriginY, setDragOriginY] = useState(0);
  const dragNeighborIds = useRef<Set<string>>(new Set());
  const dragAnimRef = useRef<number>(0);
  const panGestureRef = useRef<PanGesture | null>(null);
  const pinchGestureRef = useRef<PinchGesture | null>(null);
  const touchPointsRef = useRef(new Map<number, { x: number; y: number }>());
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);
  // Highlight what a record comes from and leads to, instead of its neighbors.
  const [traceLineage, setTraceLineage] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [typeFilters, setTypeFilters] = useState<Set<string>>(new Set());
  const [showFilters, setShowFilters] = useState(false);
  const [showKeyboardHelp, setShowKeyboardHelp] = useState(false);

  // Replay: the records in the order they were created. `null` while it is off.
  const [replayStep, setReplayStep] = useState<number | null>(null);
  const [replayPlaying, setReplayPlaying] = useState(false);

  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const localSearchRef = useRef<HTMLInputElement>(null);
  const searchRef = inventorySearchRef ?? localSearchRef;
  const nodeElements = useRef(new Map<string, SVGGElement>());
  const nodePanelHeadingRef = useRef<HTMLHeadingElement>(null);
  const previousSelectedNodeRef = useRef<string | null>(null);
  const previousExternalFocusRef = useRef<string | null>(null);
  const appliedExternalFocusRef = useRef<{ nodeId: string; requestId?: number } | null>(null);
  const canvasSize = useCallback(() => {
    const bounds = containerRef.current?.getBoundingClientRect();
    return { width: bounds?.width || 800, height: bounds?.height || 600 };
  }, []);

  // ---- Camera: direct changes, flights and the glide after a pan ----
  const cameraFrameRef = useRef(0);
  /** Where a flight in progress will end. */
  const cameraTargetRef = useRef<ViewBox | null>(null);
  const commitViewBox = useCallback((next: ViewBox) => {
    viewBoxRef.current = next;
    setViewBoxState(next);
  }, []);
  const stopCamera = useCallback(() => {
    cancelAnimationFrame(cameraFrameRef.current);
    cameraFrameRef.current = 0;
    cameraTargetRef.current = null;
  }, []);
  // A direct change (drag, wheel, slider) ends a flight in progress.
  const setViewBox = useCallback(
    (next: SetStateAction<ViewBox>) => {
      stopCamera();
      commitViewBox(typeof next === 'function' ? next(viewBoxRef.current) : next);
    },
    [stopCamera, commitViewBox],
  );
  /** Move the camera to `target` along a smooth path; a jump under reduced motion. */
  const flyTo = useCallback(
    (target: ViewBox, { from, duration }: { from?: ViewBox; duration?: number } = {}) => {
      stopCamera();
      const start = from ?? viewBoxRef.current;
      if (prefersReducedMotion() || sameView(start, target)) {
        commitViewBox(target);
        return;
      }
      if (from) commitViewBox(from);
      const path = cameraPath(start, target);
      const total = duration ?? flightDuration(path);
      const startedAt = performance.now();
      cameraTargetRef.current = target;
      const step = () => {
        const t = Math.min(1, (performance.now() - startedAt) / total);
        commitViewBox(path.at(easeInOutCubic(t)));
        if (t < 1) {
          cameraFrameRef.current = requestAnimationFrame(step);
        } else {
          cameraFrameRef.current = 0;
          cameraTargetRef.current = null;
        }
      };
      cameraFrameRef.current = requestAnimationFrame(step);
    },
    [stopCamera, commitViewBox],
  );
  /** Keep moving at (vx, vy) world units per ms and slow to a stop. */
  const glide = useCallback(
    (vx: number, vy: number) => {
      stopCamera();
      if (prefersReducedMotion()) return;
      let last = performance.now();
      let velocityX = vx;
      let velocityY = vy;
      const step = () => {
        const now = performance.now();
        const elapsed = Math.min(now - last, 48);
        last = now;
        const decay = glideDecay(elapsed);
        velocityX *= decay;
        velocityY *= decay;
        const view = viewBoxRef.current;
        commitViewBox({
          ...view,
          x: view.x + velocityX * elapsed,
          y: view.y + velocityY * elapsed,
        });
        // Stop once the map moves less than a hundredth of a pixel per ms.
        const unit = view.width / Math.max(1, svgRef.current?.clientWidth || 1);
        const speed = Math.hypot(velocityX, velocityY) / unit;
        cameraFrameRef.current = speed > 0.01 ? requestAnimationFrame(step) : 0;
      };
      cameraFrameRef.current = requestAnimationFrame(step);
    },
    [stopCamera, commitViewBox],
  );
  useEffect(() => stopCamera, [stopCamera]);

  // ---- Layout: where the cards are, or are gliding to ----
  const nodesRef = useRef<LayoutNode[]>([]);
  nodesRef.current = nodes;
  const layoutRef = useRef<LayoutNode[]>([]);
  const previousPositionsRef = useRef(new Map<string, { x: number; y: number }>());
  const morphFrameRef = useRef(0);
  const stopMorph = useCallback(() => {
    cancelAnimationFrame(morphFrameRef.current);
    morphFrameRef.current = 0;
  }, []);
  /** Show `target`: cards already on the map glide to their new places, new ones arrive there. */
  const applyLayout = useCallback(
    (target: LayoutNode[]) => {
      stopMorph();
      layoutRef.current = target;
      previousPositionsRef.current = new Map(
        target.map((node) => [node.id, { x: node.x, y: node.y }]),
      );
      const from = new Map(nodesRef.current.map((node) => [node.id, node]));
      const moves = target.some((node) => {
        const start = from.get(node.id);
        return start && (Math.abs(start.x - node.x) > 0.5 || Math.abs(start.y - node.y) > 0.5);
      });
      if (!moves || target.length > MORPH_NODE_LIMIT || prefersReducedMotion()) {
        setNodes(target);
        return;
      }
      const startedAt = performance.now();
      const step = () => {
        const t = Math.min(1, (performance.now() - startedAt) / MORPH_MS);
        const k = easeInOutCubic(t);
        setNodes(
          t >= 1
            ? target
            : target.map((node) => {
                const start = from.get(node.id);
                return start
                  ? {
                      ...node,
                      x: start.x + (node.x - start.x) * k,
                      y: start.y + (node.y - start.y) * k,
                    }
                  : node;
              }),
        );
        morphFrameRef.current = t < 1 ? requestAnimationFrame(step) : 0;
      };
      morphFrameRef.current = requestAnimationFrame(step);
    },
    [stopMorph],
  );
  useEffect(() => stopMorph, [stopMorph]);

  // A drag moves cards without a layout pass: follow it.
  useEffect(() => {
    if (morphFrameRef.current) return;
    layoutRef.current = nodes;
    previousPositionsRef.current = new Map(
      nodes.map((node) => [node.id, { x: node.x, y: node.y }]),
    );
  }, [nodes]);

  // ---- Settle layout when raw data changes ----
  useEffect(() => {
    if (rawNodes.length === 0) {
      stopMorph();
      layoutRef.current = [];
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
    let target: LayoutNode[];
    if (rawNodes.length > DENSE_GRAPH_THRESHOLD) {
      target = layoutDenseGraph(rawNodes, rawEdges).map((node) => ({
        ...node,
        label: labels.get(node.id) ?? node.label,
      }));
    } else {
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

      // Settle the forces before rendering. Skipped when nothing new arrived
      // (a filtered subset keeps its places) and in Hierarchy mode, which
      // replaces these positions once settled.
      const hierarchy = layoutModeRef.current === 'hierarchical';
      if (!hierarchy && !rawNodes.every((node) => previous.has(node.id))) {
        settleForceLayout(layoutNodes, rawEdges, { rootId: findRootNode(rawNodes)?.id });
      }
      const { width } = canvasSize();
      target = hierarchy
        ? layoutNodes
        : width < NARROW_CANVAS_PX
          ? layoutColumns(layoutNodes, compactColumns(width))
          : clearEdgeCrossings(resolveOverlaps(layoutNodes), rawEdges).map((node) => ({
              ...node,
              vx: 0,
              vy: 0,
            }));
    }

    setEdges(rawEdges);
    applyLayout(target);
    const frame = requestAnimationFrame(() => {
      setSettled(true);
      setPainted(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [rawNodes, rawEdges, canvasSize, applyLayout, stopMorph]);

  // The opening lasts a moment after the first paint: records that render in
  // that time arrive in waves from the root.
  const [blooming, setBlooming] = useState(true);
  useEffect(() => {
    if (!painted) {
      setBlooming(true);
      return;
    }
    const timer = setTimeout(() => setBlooming(false), BLOOM_MS);
    return () => clearTimeout(timer);
  }, [painted]);

  // ---- Camera: fit on data, scope, filter, layout and panel changes ----
  const zoomControlsRef = useRef<HTMLDivElement>(null);
  const [panelInsets, setPanelInsets] = useState<Insets>(NO_INSETS);
  const overlayInsets = useCallback((): Insets => {
    const container = containerRef.current?.getBoundingClientRect();
    if (!container) return NO_INSETS;
    const overlays = [zoomControlsRef.current?.getBoundingClientRect()].filter(
      (rect): rect is DOMRect => Boolean(rect && rect.width && rect.height),
    );
    // The zoom bar stands in a corner of what the record panel leaves free.
    // Measured against that area it counts for the edge it stands on, also
    // when the panel has pushed it towards the middle of the canvas.
    const free = {
      top: container.top + panelInsets.top,
      right: container.right - panelInsets.right,
      bottom: container.bottom - panelInsets.bottom,
      left: container.left + panelInsets.left,
    };
    const measured = insetsFromOverlays(free, overlays);
    return {
      top: panelInsets.top + measured.top,
      right: panelInsets.right + measured.right,
      bottom: panelInsets.bottom + measured.bottom,
      left: panelInsets.left + measured.left,
    };
  }, [panelInsets]);

  // Columns per phase band that still fit the free canvas width at the readable scale.
  const hierarchyColumns = useCallback(() => {
    const { width } = canvasSize();
    const insets = overlayInsets();
    const freeWorld = ((width - insets.left - insets.right) * NODE_W) / MIN_READABLE_CARD_W;
    return Math.max(3, Math.floor(freeWorld / HIERARCHY_COL_GAP));
  }, [canvasSize, overlayInsets]);

  const filteredNodeIdsRef = useRef(new Set<string>());
  const selectedNodeRef = useRef<string | null>(null);
  const replayingRef = useRef(false);
  // The records of the lineage being traced; null when none is.
  const tracedIdsRef = useRef<Set<string> | null>(null);
  // The record a double click asked to see at actual size. It holds while that
  // record stays open, so the refit that follows its panel opening lands there too.
  const closeUpRef = useRef<string | null>(null);
  const fitCamera = useCallback(
    (visibleIds?: Set<string>, layout: LayoutNode[] = layoutRef.current, opening = false) => {
      const shown = visibleIds ? layout.filter((node) => visibleIds.has(node.id)) : layout;
      if (shown.length === 0) return;
      const { width, height } = canvasSize();
      const insets = overlayInsets();
      // A replay shows everything on the map so far, however small.
      if (replayingRef.current) {
        flyTo(overviewViewBox(shown, width, height, insets));
        return;
      }
      // A traced lineage is framed as a whole: where it starts and where it leads.
      const traced = tracedIdsRef.current;
      const lineageNodes = traced ? shown.filter((node) => traced.has(node.id)) : [];
      if (lineageNodes.length > 1) {
        flyTo(overviewViewBox(lineageNodes, width, height, insets));
        return;
      }
      const closeUp = closeUpRef.current
        ? shown.find((node) => node.id === closeUpRef.current)
        : undefined;
      if (closeUp) {
        flyTo(focusedViewBoxWithin(closeUp, width, height, insets, NODE_W));
        return;
      }
      const preferred = selectedNodeRef.current
        ? shown.find((node) => node.id === selectedNodeRef.current)
        : undefined;
      let target: ViewBox;
      if (width < NARROW_CANVAS_PX && layoutModeRef.current !== 'hierarchical') {
        target = fitWidthViewBox(shown, width, height, insets);
        const unit = target.width / Math.max(320, width);
        const freeTop = target.y + insets.top * unit;
        const freeBottom = target.y + target.height - insets.bottom * unit;
        if (preferred && (preferred.y - NODE_H < freeTop || preferred.y + NODE_H > freeBottom)) {
          target.y += preferred.y - (freeTop + freeBottom) / 2;
        }
      } else if (
        layoutModeRef.current === 'hierarchical' &&
        !preferred &&
        !fitsReadably(shown, width, height, insets)
      ) {
        // The hierarchy reads from the intent downward: start at its top.
        target = topViewBox(shown, width, height, insets);
      } else {
        target = readableViewBox(shown, width, height, insets, preferred);
      }
      if (!opening) {
        flyTo(target);
        return;
      }
      // Opening shot: the whole map first, then in to where the cards can be read.
      const overview = overviewViewBox(shown, width, height, insets);
      flyTo(target, {
        from: overview.width > target.width * 1.05 ? overview : widen(target, 1.16),
        duration: OPENING_MS,
      });
    },
    [canvasSize, overlayInsets, flyTo],
  );
  const fitCameraRef = useRef(fitCamera);
  fitCameraRef.current = fitCamera;

  // ---- Fit-to-content once settled ----
  const openedRef = useRef(false);
  useEffect(() => {
    if (nodes.length === 0) openedRef.current = false;
    if (!settled || nodes.length === 0 || layoutModeRef.current === 'hierarchical') return;
    fitCameraRef.current(undefined, undefined, !openedRef.current);
    openedRef.current = true;
    // Runs once per settled layout (data or scope change), not per frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);

  // ---- Layout mode: phase hierarchy, or back to the map as it was ----
  const previousLayoutModeRef = useRef<LayoutMode>(layoutMode);
  const mapPositionsRef = useRef(new Map<string, { x: number; y: number }>());
  useEffect(() => {
    if (nodes.length === 0 || !settled) return;
    const previousMode = previousLayoutModeRef.current;
    previousLayoutModeRef.current = layoutMode;
    layoutModeRef.current = layoutMode;
    const current = layoutRef.current;

    if (layoutMode === 'hierarchical') {
      if (previousMode !== 'hierarchical') {
        mapPositionsRef.current = new Map(current.map((node) => [node.id, node]));
      }
      const laid = layoutHierarchy(current, { maxColumns: hierarchyColumns() });
      setPhaseBands(laid.bands);
      applyLayout(laid.nodes);
      openedRef.current = true;
      fitCameraRef.current(filteredNodeIdsRef.current, laid.nodes);
      return;
    }

    setPhaseBands([]);
    if (previousMode === layoutMode) return;

    let target: LayoutNode[];
    if (current.length > DENSE_GRAPH_THRESHOLD) {
      const labels = formatNodeLabels(rawNodes);
      target = layoutDenseGraph(rawNodes, rawEdges).map((node) => ({
        ...node,
        label: labels.get(node.id) ?? node.label,
      }));
    } else {
      // Every card returns to where it was on the map; records that arrived
      // while the hierarchy was shown are settled in around them.
      const remembered = mapPositionsRef.current;
      const base = current.map((node) => ({
        ...node,
        x: remembered.get(node.id)?.x ?? node.x,
        y: remembered.get(node.id)?.y ?? node.y,
        vx: 0,
        vy: 0,
      }));
      if (!base.every((node) => remembered.has(node.id)))
        settleForceLayout(base, edges, { rootId: findRootNode(base)?.id });
      const { width } = canvasSize();
      target =
        width < NARROW_CANVAS_PX
          ? layoutColumns(base, compactColumns(width))
          : clearEdgeCrossings(resolveOverlaps(base), edges).map((node) => ({
              ...node,
              vx: 0,
              vy: 0,
            }));
    }
    applyLayout(target);
    fitCameraRef.current(filteredNodeIdsRef.current, target);
    // Re-run on a settled layout or a mode switch only, never per frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, layoutMode]);

  // ---- Replay ----
  const replayPlan = useMemo(() => buildReplayPlan(rawNodes), [rawNodes]);
  const replayStepCount =
    replayPlan && replayStep !== null ? Math.min(replayStep, replayPlan.steps.length) : null;
  const revealed = useMemo(
    () =>
      replayPlan && replayStepCount !== null ? revealedIds(replayPlan, replayStepCount) : null,
    [replayPlan, replayStepCount],
  );
  replayingRef.current = replayStepCount !== null;

  const startReplay = () => {
    if (!replayPlan) return;
    // Start on what was there before the first dated record, or on that record.
    setReplayStep(replayPlan.undated.length > 0 ? 0 : 1);
    setReplayPlaying(true);
  };
  const endReplay = () => {
    setReplayStep(null);
    setReplayPlaying(false);
  };
  const toggleReplayPlaying = () => {
    if (!replayPlan || replayStepCount === null) return;
    if (!replayPlaying && replayStepCount >= replayPlan.steps.length) {
      setReplayStep(replayPlan.undated.length > 0 ? 0 : 1);
    }
    setReplayPlaying((playing) => !playing);
  };
  const toggleReplay = () => (replayStepCount === null ? startReplay() : endReplay());

  useEffect(() => {
    if (!replayPlaying || !replayPlan || replayStepCount === null) return;
    if (replayStepCount >= replayPlan.steps.length) {
      setReplayPlaying(false);
      return;
    }
    const timer = setTimeout(
      () => setReplayStep((step) => (step === null ? step : step + 1)),
      replayStepDelay(replayPlan),
    );
    return () => clearTimeout(timer);
  }, [replayPlaying, replayPlan, replayStepCount]);

  const toggleTraceLineage = () => setTraceLineage((tracing) => !tracing);

  // ---- Keyboard shortcuts ----
  const shortcuts = useStableActions({
    zoomIn: () => zoomIn(),
    zoomOut: () => zoomOut(),
    fitToContent: () => fitToContent(),
    toggleReplay,
    toggleTraceLineage,
    endReplay,
  });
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
          // The open record closes first; a replay ends on the next Escape.
          if (!selectedNodeRef.current) shortcuts.endReplay();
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
        case 'r':
          shortcuts.toggleReplay();
          break;
        case 't':
          shortcuts.toggleTraceLineage();
          break;
        case '=':
        case '+':
          shortcuts.zoomIn();
          break;
        case '-':
          shortcuts.zoomOut();
          break;
        case '0':
          shortcuts.fitToContent();
          break;
        case '?':
          setShowKeyboardHelp((prev) => !prev);
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [shortcuts, searchRef]);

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
  useEffect(() => {
    if (closeUpRef.current !== selectedNode) closeUpRef.current = null;
  }, [selectedNode]);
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
      if (revealed && !revealed.has(n.id)) return;
      if (nodeMatchesType(n, typeFilters) && nodeMatchesSearch(n, search)) ids.add(n.id);
    });
    return ids;
  }, [nodes, typeFilters, search, revealed]);

  // A filter, a search or a replay step changes what is on the map: refit so
  // it fills the canvas.
  const filterKey = `${[...typeFilters].toSorted().join(',')}|${search.trim().toLowerCase()}|${replayStepCount ?? ''}`;
  const previousFilterKeyRef = useRef(filterKey);
  useEffect(() => {
    if (previousFilterKeyRef.current === filterKey) return;
    previousFilterKeyRef.current = filterKey;
    if (!settled) return;
    const ids = new Set<string>();
    layoutRef.current.forEach((n) => {
      if (revealed && !revealed.has(n.id)) return;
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
  // Card shadows are extra shapes on every card; keep them for maps people
  // read card by card.
  const paintShadows = visibleNodes.length <= 60;

  const toggleKnowledgeCluster = useCallback(() => {
    setKnowledgeExpanded((expanded) => !expanded);
  }, []);
  // The collapsed knowledge card is not a record: following a relation to it
  // expands the group, as a click on the card does.
  const selectFromPanel = useCallback(
    (nodeId: string | null) => {
      if (nodeId === TEAM_KNOWLEDGE_CLUSTER_ID) {
        toggleKnowledgeCluster();
        return;
      }
      setSelectedNode(nodeId);
    },
    [toggleKnowledgeCluster],
  );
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
        const newW = clamp(v.width * factor, ZOOM_MIN_W, ZOOM_MAX_W);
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
  }, [hasError, setViewBox]);

  // ---- Canvas size: the grid behind the map and the level of detail follow it ----
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      const { width, height } = container.getBoundingClientRect();
      setStageSize((size) =>
        size.width === width && size.height === height ? size : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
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

  /** The click that follows a drag must not open the card the drag started on. */
  const suppressNextClick = () => {
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
    suppressClickTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 700);
  };

  const startPan = (
    pointerId: number,
    touch: boolean,
    x: number,
    y: number,
    nodeId?: string,
    moved = false,
  ) => {
    panGestureRef.current = {
      pointerId,
      touch,
      startX: x,
      startY: y,
      startViewBox: viewBoxRef.current,
      nodeId,
      moved,
      lastX: x,
      lastY: y,
      // The clock of the animation frames, not event.timeStamp, whose origin
      // differs between browsers.
      lastTime: performance.now(),
      vx: 0,
      vy: 0,
    };
  };

  /** Two fingers: the distance between them zooms, their midpoint pans. */
  const applyPinch = () => {
    const pinch = pinchGestureRef.current;
    const svg = svgRef.current;
    const [a, b] = [...touchPointsRef.current.values()];
    if (!pinch || !svg || !a || !b) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const start = pinch.startViewBox;
    const distance = Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1);
    const width = clamp(start.width * (pinch.startDistance / distance), ZOOM_MIN_W, ZOOM_MAX_W);
    const height = start.height * (width / start.width);
    // The world point that was between the fingers stays between them.
    const worldX = start.x + ((pinch.startMidX - rect.left) / rect.width) * start.width;
    const worldY = start.y + ((pinch.startMidY - rect.top) / rect.height) * start.height;
    commitViewBox({
      x: worldX - (((a.x + b.x) / 2 - rect.left) / rect.width) * width,
      y: worldY - (((a.y + b.y) / 2 - rect.top) / rect.height) * height,
      width,
      height,
    });
  };

  const handlePointerDown = (e: React.PointerEvent, nodeId?: string) => {
    if (e.button !== 0) return;
    // A press takes the camera over from a flight or a glide.
    stopCamera();
    // Capturing on the svg retargets the click to the svg, so a mouse press on
    // a card is captured only once it turns into a drag (see handlePointerMove).
    if (!nodeId || e.pointerType !== 'mouse') capturePointer(e.pointerId);

    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      e.preventDefault();
      const points = touchPointsRef.current;
      points.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (points.size === 2) {
        const [a, b] = [...points.values()];
        // A pinch that starts on a card is not a tap on it.
        if (panGestureRef.current?.nodeId || nodeId) suppressNextClick();
        panGestureRef.current = null;
        pinchGestureRef.current = {
          startDistance: Math.max(Math.hypot(a.x - b.x, a.y - b.y), 1),
          startMidX: (a.x + b.x) / 2,
          startMidY: (a.y + b.y) / 2,
          startViewBox: viewBoxRef.current,
        };
        setIsPanning(true);
      } else if (points.size === 1) {
        startPan(e.pointerId, true, e.clientX, e.clientY, nodeId);
      }
      return;
    }

    if (nodeId) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      stopMorph();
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

          let moved = false;
          const next = prev.map((n) => {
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
            // A neighbor at rest keeps its identity, so its card is not drawn again.
            if (Math.abs(mx) < 0.01 && Math.abs(my) < 0.01) return n;
            moved = true;
            return { ...n, x: n.x + mx, y: n.y + my, vx: 0, vy: 0 };
          });
          return moved ? next : prev;
        });
        dragAnimRef.current = requestAnimationFrame(pullTick);
      };
      dragAnimRef.current = requestAnimationFrame(pullTick);
    } else {
      startPan(e.pointerId, false, e.clientX, e.clientY, undefined, true);
      setIsPanning(true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const points = touchPointsRef.current;
    if (points.has(e.pointerId)) points.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchGestureRef.current) {
      if (points.has(e.pointerId)) applyPinch();
      return;
    }

    const gesture = panGestureRef.current;
    if (gesture?.pointerId === e.pointerId) {
      const dx = e.clientX - gesture.startX;
      const dy = e.clientY - gesture.startY;
      if (!gesture.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      if (!gesture.moved) {
        gesture.moved = true;
        setIsPanning(true);
        if (gesture.nodeId) suppressNextClick();
      }
      const now = performance.now();
      const elapsed = now - gesture.lastTime;
      if (elapsed > 0) {
        gesture.vx = 0.6 * ((e.clientX - gesture.lastX) / elapsed) + 0.4 * gesture.vx;
        gesture.vy = 0.6 * ((e.clientY - gesture.lastY) / elapsed) + 0.4 * gesture.vy;
        gesture.lastX = e.clientX;
        gesture.lastY = e.clientY;
        gesture.lastTime = now;
      }
      const width = svgRef.current?.clientWidth || 1;
      const height = svgRef.current?.clientHeight || 1;
      commitViewBox({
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
      if (Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        capturePointer(e.pointerId);
        suppressNextClick();
      }
      setNodes((prev) =>
        prev.map((n) =>
          n.id === dragNode ? { ...n, x: dragOriginX + dx, y: dragOriginY + dy, vx: 0, vy: 0 } : n,
        ),
      );
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    const points = touchPointsRef.current;
    const wasTouch = points.delete(e.pointerId);
    if (pinchGestureRef.current) {
      if (wasTouch && points.size < 2) {
        pinchGestureRef.current = null;
        // The finger that stays keeps panning from where the pinch left the map.
        const [remaining] = [...points.entries()];
        if (remaining) {
          startPan(remaining[0], true, remaining[1].x, remaining[1].y, undefined, true);
        } else {
          setIsPanning(false);
        }
      }
      releasePointer(e.pointerId);
      return;
    }

    const gesture = panGestureRef.current;
    if (gesture?.pointerId === e.pointerId) {
      panGestureRef.current = null;
      releasePointer(e.pointerId);
      setIsPanning(false);
      // A pan released while moving carries on and slows down.
      const unit = viewBoxRef.current.width / (svgRef.current?.clientWidth || 1);
      const recent = performance.now() - gesture.lastTime < 80;
      if (gesture.moved && recent && Math.hypot(gesture.vx, gesture.vy) >= GLIDE_MIN_SPEED) {
        glide(-gesture.vx * unit, -gesture.vy * unit);
      }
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
      const gesture = panGestureRef.current;
      if (gesture) releasePointer(gesture.pointerId);
      panGestureRef.current = null;
      pinchGestureRef.current = null;
      if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
      cancelAnimationFrame(dragAnimRef.current);
    },
    [],
  );

  // Steps taken while the camera still moves build on where it is heading.
  const zoomBy = (factor: number) =>
    flyTo(widen(cameraTargetRef.current ?? viewBoxRef.current, factor), { duration: 220 });
  const zoomIn = () => zoomBy(0.75);
  const zoomOut = () => zoomBy(1.33);

  const fitToContent = () => {
    const layout = layoutRef.current;
    if (layout.length === 0) return;
    closeUpRef.current = null;
    const { width, height } = canvasSize();
    flyTo(fitViewBox(layout, width, height, 48, overlayInsets()));
  };

  const ensureNodeVisible = (node: LayoutNode) => {
    const view = viewBoxRef.current;
    const { width, height } = canvasSize();
    const insets = overlayInsets();
    const unit = view.width / Math.max(1, width);
    const bounds = {
      left: view.x + insets.left * unit,
      right: view.x + view.width - insets.right * unit,
      top: view.y + insets.top * unit,
      bottom: view.y + view.height - insets.bottom * unit,
    };
    if (
      node.x - NODE_W / 2 >= bounds.left &&
      node.x + NODE_W / 2 <= bounds.right &&
      node.y - NODE_H / 2 >= bounds.top &&
      node.y + NODE_H / 2 <= bounds.bottom
    ) {
      return;
    }
    flyTo(focusedViewBoxWithin(node, width, height, insets));
  };

  // Inventory selection keeps the current focused neighborhood on the canvas
  // and centers the chosen record so it is immediately inspectable.
  useEffect(() => {
    const previousFocusNodeId = previousExternalFocusRef.current;
    const applied = appliedExternalFocusRef.current;
    if (focusNodeId) {
      const pending = applied?.nodeId !== focusNodeId || applied.requestId !== focusRequestId;
      const node =
        pending && settled ? nodes.find((candidate) => candidate.id === focusNodeId) : undefined;
      if (node) {
        appliedExternalFocusRef.current = { nodeId: focusNodeId, requestId: focusRequestId };
        setTypeFilters((filters) =>
          filters.size && !filters.has(node.type) ? new Set() : filters,
        );
        setSelectedNode(node.id);
        const { width, height } = canvasSize();
        flyTo(focusedViewBoxWithin(node, width, height, overlayInsets()));
      }
    } else {
      appliedExternalFocusRef.current = null;
      // Clearing the choice closes only the chosen record, not one opened since.
      if (previousFocusNodeId && selectedNodeRef.current === previousFocusNodeId) {
        setSelectedNode(null);
      }
    }
    previousExternalFocusRef.current = focusNodeId ?? null;
    // The focus command should run once when the inventory target or layout
    // settles, not on every force-layout position update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNodeId, focusRequestId, settled, canvasSize]);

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
  const rootId = useMemo(() => findRootNode(rawNodes)?.id, [rawNodes]);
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

  // What stays bright: the neighbors of the hovered or selected record, or,
  // when tracing, everything the selected record comes from and leads to.
  const highlightNodeId = hoveredNode || selectedNode;
  const lineage = useMemo(
    () => (traceLineage && selectedNode ? lineageOf(selectedNode, filteredEdges) : null),
    [traceLineage, selectedNode, filteredEdges],
  );
  // A record without lineage keeps its neighbors bright instead of an empty map.
  const tracing =
    lineage !== null &&
    lineage.edgeIndexes.size > 0 &&
    (!hoveredNode || hoveredNode === selectedNode);
  const litNodes = useMemo(() => {
    if (!highlightNodeId) return null;
    if (tracing && lineage) {
      return new Set([highlightNodeId, ...lineage.upstream, ...lineage.downstream]);
    }
    const ids = new Set([highlightNodeId]);
    filteredEdges.forEach((e) => {
      if (e.source === highlightNodeId) ids.add(e.target);
      if (e.target === highlightNodeId) ids.add(e.source);
    });
    return ids;
  }, [filteredEdges, highlightNodeId, tracing, lineage]);
  // The camera follows the lineage: it frames the chain when tracing starts or
  // moves to another record, and returns to the readable view when it ends.
  const tracedIds = useMemo(
    () =>
      lineage && selectedNode && lineage.edgeIndexes.size > 0
        ? new Set([selectedNode, ...lineage.upstream, ...lineage.downstream])
        : null,
    [lineage, selectedNode],
  );
  tracedIdsRef.current = tracedIds;
  const tracedKey = tracedIds ? (selectedNode ?? '') : '';
  const previousTracedKeyRef = useRef(tracedKey);
  useEffect(() => {
    if (previousTracedKeyRef.current === tracedKey) return;
    previousTracedKeyRef.current = tracedKey;
    if (settled) fitCameraRef.current(filteredNodeIdsRef.current);
    // Follows the traced record only, not every layout or filter change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracedKey]);

  const litEdges = useMemo(() => {
    if (!highlightNodeId) return null;
    if (tracing && lineage) return lineage.edgeIndexes;
    const indexes = new Set<number>();
    filteredEdges.forEach((e, index) => {
      if (e.source === highlightNodeId || e.target === highlightNodeId) indexes.add(index);
    });
    return indexes;
  }, [filteredEdges, highlightNodeId, tracing, lineage]);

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
  const centerCameraOn = useCallback(
    (x: number, y: number) =>
      setViewBox((view) => ({ ...view, x: x - view.width / 2, y: y - view.height / 2 })),
    [setViewBox],
  );

  // Collect all present types (registered + unregistered) for the filter/legend UI
  const presentTypes = useMemo(() => {
    const types = new Set<string>();
    sourceNodes.forEach((n) => types.add(n.type));
    return types;
  }, [sourceNodes]);

  // ---- Card events (the scene keeps these functions across renders) ----
  const sceneActions = useStableActions<GraphSceneActions>({
    register: (id, element) => {
      if (element) nodeElements.current.set(id, element);
      else nodeElements.current.delete(id);
    },
    focus: (node) => {
      setFocusedNodeId(node.id);
      setNodeWithDOMFocus(node.id);
      ensureNodeVisible(node);
    },
    blur: (id) => setNodeWithDOMFocus((current) => (current === id ? null : current)),
    keyDown: (event, nodeId, index) => {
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
    },
    pointerDown: (event, nodeId) => {
      event.stopPropagation();
      handlePointerDown(event, nodeId);
    },
    hover: setHoveredNode,
    click: (event, node) => {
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
      if (node.cluster) {
        toggleKnowledgeCluster();
        return;
      }
      // The second click of a double click keeps the record open.
      if (event.detail > 1) setSelectedNode(node.id);
      else setSelectedNode((prev) => (prev === node.id ? null : node.id));
    },
    // A double click brings the record to the middle at actual size; its first
    // click opened the record.
    doubleClick: (node) => {
      if (node.cluster) return;
      closeUpRef.current = node.id;
      fitCameraRef.current(filteredNodeIdsRef.current);
    },
  });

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

  // Cards too small to read become tiles in the colour of their type.
  const cardPx =
    stageSize.width > 0 && stageSize.height > 0
      ? NODE_W * Math.min(stageSize.width / viewBox.width, stageSize.height / viewBox.height)
      : Infinity;
  const lineageSummary = lineage
    ? lineage.upstream.size + lineage.downstream.size === 0
      ? 'No lineage on this map'
      : `Comes from ${lineage.upstream.size} · leads to ${lineage.downstream.size}`
    : null;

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
              <GraphBackdrop viewBox={viewBox} width={stageSize.width} height={stageSize.height} />

              {/* ===== SVG Canvas ===== */}
              <svg
                ref={svgRef}
                role="group"
                aria-label={`Knowledge graph with ${visibleNodes.length} visible nodes`}
                className={cn(
                  'relative w-full h-full select-none',
                  dragNode ? 'cursor-grabbing' : isPanning ? 'cursor-grabbing' : 'cursor-grab',
                )}
                data-graph-lod={cardPx < FAR_CARD_PX ? 'far' : 'near'}
                data-graph-layout={layoutMode}
                data-graph-highlight={litNodes ? '' : undefined}
                style={{ touchAction: 'none' }}
                viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
                onPointerDown={(e) => handlePointerDown(e)}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              >
                <GraphScene
                  nodes={visibleNodes}
                  edges={filteredEdges}
                  nodeMap={nodeMap}
                  layoutMode={layoutMode}
                  phaseBands={phaseBands}
                  hulls={showClusters ? nodesByType : null}
                  presentTypes={presentTypes}
                  rootId={rootId}
                  selectedNode={selectedNode}
                  hoveredNode={hoveredNode}
                  focusedNode={nodeWithDOMFocus}
                  rovingNodeId={rovingNodeId ?? undefined}
                  litNodes={litNodes}
                  litEdges={litEdges}
                  knowledgeIsExpanded={knowledgeIsExpanded}
                  blooming={blooming}
                  paintShadows={paintShadows}
                  denseEdges={denseEdges}
                  actions={sceneActions}
                />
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

              {/* ===== Replay: the map in the order it was built ===== */}
              {replayPlan && !panelInsets.bottom && (
                <GraphReplayBar
                  plan={replayPlan}
                  step={replayStepCount}
                  playing={replayPlaying}
                  shown={visibleNodes.length}
                  total={nodes.filter((n) => nodeMatchesType(n, typeFilters)).length}
                  onStart={startReplay}
                  onTogglePlay={toggleReplayPlaying}
                  onStep={(step) => {
                    setReplayPlaying(false);
                    setReplayStep(step);
                  }}
                  onExit={endReplay}
                  // Clear of the record card, or else of the minimap beside the zoom bar.
                  insetRight={panelInsets.right || (minimapData ? MINIMAP_WIDTH + 10 : 0)}
                />
              )}

              {/* ===== Lineage of the selected record ===== */}
              {selectedNodeData && !selectedNodeData.cluster && (
                <div
                  className="absolute top-3 z-10 flex -translate-x-1/2 items-center gap-2"
                  style={{ left: `calc((100% - ${panelInsets.right}px) / 2)` }}
                >
                  <Button
                    type="button"
                    variant={traceLineage ? 'secondary' : 'outline'}
                    size="xs"
                    className={cn(
                      'shadow-sm backdrop-blur-sm',
                      !traceLineage && 'bg-background/95',
                    )}
                    aria-pressed={traceLineage}
                    onClick={toggleTraceLineage}
                    title="Show what this record comes from and leads to (T)"
                  >
                    <Waypoints />
                    Trace lineage
                  </Button>
                  {lineageSummary && (
                    <span
                      role="status"
                      className="whitespace-nowrap rounded-md border bg-background/95 px-2 py-1 text-2xs text-muted-foreground shadow-sm backdrop-blur-sm"
                    >
                      {lineageSummary}
                    </span>
                  )}
                </div>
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
                  onNavigate={centerCameraOn}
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
          <NodePanel
            selectedNodeData={selectedNodeData}
            edges={edges}
            nodeMap={nodeMap}
            selectedNode={selectedNode!}
            onSelectNode={selectFromPanel}
            headingRef={nodePanelHeadingRef}
          />
        )}
      </div>
    </div>
  );
}
