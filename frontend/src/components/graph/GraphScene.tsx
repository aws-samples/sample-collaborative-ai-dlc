import { useTranslation } from 'react-i18next';
import {
  memo,
  useId,
  useMemo,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { Brain } from 'lucide-react';
import { type GraphEdge } from '@/services/sprintGraph';
import { cn } from '@/lib/utils';
import {
  ICON_SIZE,
  LABEL_FONT_PX,
  NODE_H,
  NODE_RX,
  NODE_W,
  PHASES,
  getNodeCfg,
  graphDepths,
  hullPath,
  type LayoutMode,
  type LayoutNode,
  type PhaseBand,
} from './graphTypes';
import {
  edgeGeometry,
  edgeKeys,
  edgeLabelPlacement,
  parallelBends,
  type EdgeGeometry,
} from './graphEdges';
import { relationKind, type RelationKind } from './graphRelations';
import { humanEdgeLabel } from './nodeStyles';

// ---------------------------------------------------------------------------
// The drawing inside the canvas SVG: colour fields, relations, cards and the
// labels of highlighted relations. It knows nothing about the camera, so a
// pan, a zoom or a camera flight does not render it again.
//
// A highlight marks what stays bright (`data-lit`); the canvas marks the SVG
// (`data-graph-highlight`) and the stylesheet steps everything else back, so
// hovering a record renders its neighbours again, not the whole map.
// ---------------------------------------------------------------------------

export interface GraphSceneActions {
  register: (id: string, element: SVGGElement | null) => void;
  focus: (node: LayoutNode) => void;
  blur: (id: string) => void;
  keyDown: (event: KeyboardEvent<SVGGElement>, id: string, index: number) => void;
  pointerDown: (event: PointerEvent<SVGGElement>, id: string) => void;
  hover: (id: string | null) => void;
  click: (event: MouseEvent<SVGGElement>, node: LayoutNode) => void;
  doubleClick: (node: LayoutNode) => void;
}

export interface GraphSceneProps {
  /** Records on the map, in keyboard order. */
  nodes: LayoutNode[];
  /** Relations between those records. */
  edges: GraphEdge[];
  nodeMap: Map<string, LayoutNode>;
  layoutMode: LayoutMode;
  phaseBands: PhaseBand[];
  /** Records per type when "Group by type" is on. */
  hulls: Record<string, LayoutNode[]> | null;
  presentTypes: Set<string>;
  rootId: string | undefined;
  selectedNode: string | null;
  hoveredNode: string | null;
  /** The card that has keyboard focus. */
  focusedNode: string | null;
  /** The card in the page tab order. */
  rovingNodeId: string | undefined;
  /** Records and relations (indexes into `edges`) that stay bright; null when nothing is highlighted. */
  litNodes: Set<string> | null;
  litEdges: Set<number> | null;
  knowledgeIsExpanded: boolean;
  /** The map is opening: records arrive in waves from the root. */
  blooming: boolean;
  paintShadows: boolean;
  denseEdges: boolean;
  actions: GraphSceneActions;
}

// ---------------------------------------------------------------------------
// Arrivals: how a record or a relation that just joined the map animates in.
// Decided once, when it first renders, and kept until it leaves the map.
// ---------------------------------------------------------------------------

interface Arrival {
  /** Where the record flies in from, relative to its place. */
  fromX: number;
  fromY: number;
  delay: number;
  /** A ring marks a record that joined a map already on screen. */
  ping: boolean;
  /** When the record was first rendered (performance.now()). */
  at: number;
}

/** Delay between two waves of the opening: one wave per step away from the root. */
const BLOOM_WAVE_MS = 95;
/** A record is close enough to its place for its relations to start drawing. */
const NODE_LANDING_MS = 400;
/** More new records than this arrive without a ring each. */
const PING_LIMIT = 12;

const STILL: Arrival = { fromX: 0, fromY: 0, delay: 0, ping: false, at: 0 };

function useArrivals(
  nodes: LayoutNode[],
  edges: GraphEdge[],
  keys: string[],
  nodeMap: Map<string, LayoutNode>,
  rootId: string | undefined,
  blooming: boolean,
) {
  const store = useRef({ nodes: new Map<string, Arrival>(), edges: new Map<string, number>() });
  const { nodes: nodeArrivals, edges: edgeDelays } = store.current;
  const now = performance.now();

  const arriving = nodes.filter((node) => !nodeArrivals.has(node.id));
  if (arriving.length > 0) {
    const depths = graphDepths(nodes, edges, rootId);
    const settledNeighbor = new Map<string, string>();
    for (const edge of edges) {
      if (nodeArrivals.has(edge.target)) settledNeighbor.set(edge.source, edge.target);
      if (nodeArrivals.has(edge.source)) settledNeighbor.set(edge.target, edge.source);
    }
    const ping = !blooming && arriving.length <= PING_LIMIT;
    arriving.forEach((node, order) => {
      const { depth, parent } = depths.get(node.id) ?? { depth: 0, parent: null };
      const origin = nodeMap.get(parent ?? settledNeighbor.get(node.id) ?? '');
      nodeArrivals.set(node.id, {
        fromX: origin ? origin.x - node.x : 0,
        fromY: origin ? origin.y - node.y : 0,
        delay: blooming
          ? Math.min(depth, 10) * BLOOM_WAVE_MS + (order % 6) * 14
          : Math.min(order, 24) * 16,
        ping,
        at: now,
      });
    });
  }
  if (nodeArrivals.size > nodes.length) {
    const present = new Set(nodes.map((node) => node.id));
    for (const id of nodeArrivals.keys()) if (!present.has(id)) nodeArrivals.delete(id);
  }

  // A relation waits until both of its records have landed.
  const landing = (id: string) => {
    const arrival = nodeArrivals.get(id);
    return arrival ? Math.max(0, arrival.at + arrival.delay + NODE_LANDING_MS - now) : 0;
  };
  edges.forEach((edge, index) => {
    if (edgeDelays.has(keys[index])) return;
    edgeDelays.set(keys[index], Math.round(Math.max(landing(edge.source), landing(edge.target))));
  });
  if (edgeDelays.size > edges.length) {
    const present = new Set(keys);
    for (const key of edgeDelays.keys()) if (!present.has(key)) edgeDelays.delete(key);
  }

  return store.current;
}

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

/** Open arrow head; its tip is the origin and it points along +x. */
const ARROW_HEAD = 'M -7.5 -3.8 L 0 0 L -7.5 3.8';

const headTransform = (geometry: EdgeGeometry) =>
  `translate(${geometry.tx} ${geometry.ty}) rotate(${geometry.angle})`;

interface EdgePathProps {
  d: string;
  head: string;
  kind: RelationKind;
  lit: boolean;
  dense: boolean;
  delay: number;
}

/** One relation at rest. Renders again only when its own path or state changes. */
const EdgePath = memo(function EdgePath({ d, head, kind, lit, dense, delay }: EdgePathProps) {
  return (
    <g
      className={cn('graph-edge', `graph-edge-${kind}`, dense && 'graph-edge-dense')}
      // A highlighted relation is drawn by the layer above.
      data-lit={lit ? '' : undefined}
      style={delay ? ({ '--graph-delay': `${delay}ms` } as CSSProperties) : undefined}
    >
      <path d={d} className="graph-edge-line" pathLength={kind === 'context' ? undefined : 1} />
      {kind !== 'structure' && <path d={ARROW_HEAD} className="graph-edge-head" transform={head} />}
    </g>
  );
});

interface EdgeLayerProps {
  edges: GraphEdge[];
  keys: string[];
  geometries: Array<EdgeGeometry | null>;
  lit: Set<number> | null;
  dense: boolean;
  delays: Map<string, number>;
}

const EdgeLayer = memo(function EdgeLayer({
  edges,
  keys,
  geometries,
  lit,
  dense,
  delays,
}: EdgeLayerProps) {
  return (
    <g aria-hidden="true">
      {edges.map((edge, index) => {
        const geometry = geometries[index];
        if (!geometry) return null;
        return (
          <EdgePath
            key={keys[index]}
            d={geometry.d}
            head={headTransform(geometry)}
            kind={relationKind(edge.label)}
            lit={Boolean(lit?.has(index))}
            dense={dense}
            delay={delays.get(keys[index]) ?? 0}
          />
        );
      })}
    </g>
  );
});

interface LitEdgeLayerProps {
  edges: GraphEdge[];
  keys: string[];
  geometries: Array<EdgeGeometry | null>;
  lit: Set<number>;
  nodeMap: Map<string, LayoutNode>;
}

/** Highlighted relations: a gradient from one record's colour to the other's, with travelling beads. */
const LitEdgeLayer = memo(function LitEdgeLayer({
  edges,
  keys,
  geometries,
  lit,
  nodeMap,
}: LitEdgeLayerProps) {
  const prefix = `graph-lit-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <g aria-hidden="true">
      {[...lit].map((index) => {
        const edge = edges[index];
        const geometry = geometries[index];
        const source = edge && nodeMap.get(edge.source);
        const target = edge && nodeMap.get(edge.target);
        if (!geometry || !source || !target) return null;
        const kind = relationKind(edge.label);
        const gradient = `${prefix}-${index}`;
        const targetColor = getNodeCfg(target.type).color;
        return (
          <g key={keys[index]} className="graph-edge-lit">
            <linearGradient
              id={gradient}
              gradientUnits="userSpaceOnUse"
              x1={geometry.sx}
              y1={geometry.sy}
              x2={geometry.tx}
              y2={geometry.ty}
            >
              <stop offset="0" stopColor={getNodeCfg(source.type).color} />
              <stop offset="1" stopColor={targetColor} />
            </linearGradient>
            <path
              d={geometry.d}
              className="graph-edge-lit-line"
              data-kind={kind}
              stroke={`url(#${gradient})`}
            />
            {kind !== 'structure' && (
              <>
                <path d={geometry.d} className="graph-edge-beads" stroke={`url(#${gradient})`} />
                <path
                  d={ARROW_HEAD}
                  className="graph-edge-lit-head"
                  stroke={targetColor}
                  transform={headTransform(geometry)}
                />
              </>
            )}
          </g>
        );
      })}
    </g>
  );
});

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

interface NodeCardProps {
  node: LayoutNode;
  index: number;
  isRoot: boolean;
  selected: boolean;
  hovered: boolean;
  focused: boolean;
  /** Stays bright while other records step back. */
  lit: boolean;
  tabStop: boolean;
  /** The shared-knowledge cluster this card stands for is expanded. */
  expanded: boolean;
  shadows: boolean;
  arrival: Arrival;
  actions: GraphSceneActions;
}

const CARD_X = -NODE_W / 2;
const CARD_Y = -NODE_H / 2;
const TILE_ICON = 26;

const NodeCard = memo(function NodeCard({
  node,
  index,
  isRoot,
  selected,
  hovered,
  focused,
  lit,
  tabStop,
  expanded,
  shadows,
  arrival,
  actions,
}: NodeCardProps) {
  const { t } = useTranslation();
  const cfg = getNodeCfg(node.type);
  const isCluster = Boolean(node.cluster);
  const Icon = isCluster ? Brain : cfg.icon;
  const label = node.label || node.type;
  const accessibleName = isCluster
    ? t(expanded ? 'graphScene.teamKnowledgeGroupThem' : 'graphScene.teamKnowledgeShowThem', {
        count: node.cluster!.count,
      })
    : `${cfg.label}: ${node.label}`;
  const emphasized = selected || hovered || isCluster;
  const arrivalStyle = {
    '--graph-from-x': `${arrival.fromX}px`,
    '--graph-from-y': `${arrival.fromY}px`,
    '--graph-delay': `${arrival.delay}ms`,
  } as CSSProperties;

  return (
    <g
      ref={(element) => actions.register(node.id, element)}
      role="button"
      aria-label={accessibleName}
      aria-pressed={isCluster ? undefined : selected}
      aria-expanded={isCluster ? expanded : undefined}
      aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Enter Space"
      tabIndex={tabStop ? 0 : -1}
      transform={`translate(${node.x}, ${node.y})`}
      onFocus={() => actions.focus(node)}
      onBlur={() => actions.blur(node.id)}
      onKeyDown={(event) => actions.keyDown(event, node.id, index)}
      onPointerDown={(event) => actions.pointerDown(event, node.id)}
      onMouseEnter={() => actions.hover(node.id)}
      onMouseLeave={() => actions.hover(null)}
      onClick={(event) => actions.click(event, node)}
      onDoubleClick={() => actions.doubleClick(node)}
      className="graph-node cursor-pointer focus:outline-none"
      data-lit={lit ? '' : undefined}
    >
      <g className="graph-node-enter" style={arrivalStyle}>
        {arrival.ping && (
          <rect
            className="graph-node-ping"
            x={CARD_X}
            y={CARD_Y}
            width={NODE_W}
            height={NODE_H}
            rx={NODE_RX}
            fill="none"
            stroke={cfg.color}
            strokeWidth={2}
          />
        )}
        <g className="graph-node-body">
          {isRoot && (
            <ellipse
              className="graph-root-halo"
              rx={NODE_W * 0.95}
              ry={NODE_H * 2.1}
              fill={`url(#aura-${node.type})`}
            />
          )}
          {focused && (
            <rect
              x={CARD_X - 5}
              y={CARD_Y - 5}
              width={NODE_W + 10}
              height={NODE_H + 10}
              rx={NODE_RX + 3}
              fill="none"
              stroke="var(--ring)"
              strokeWidth={2.5}
            />
          )}
          {selected && (
            <>
              <rect
                x={CARD_X - 9}
                y={CARD_Y - 9}
                width={NODE_W + 18}
                height={NODE_H + 18}
                rx={NODE_RX + 7}
                fill={cfg.color}
                fillOpacity={0.12}
              />
              <rect
                x={CARD_X - 4}
                y={CARD_Y - 4}
                width={NODE_W + 8}
                height={NODE_H + 8}
                rx={NODE_RX + 3}
                fill="none"
                stroke={cfg.color}
                strokeWidth={2}
              />
            </>
          )}

          {isCluster && (
            <>
              <rect
                x={CARD_X + 12}
                y={CARD_Y - 10}
                width={NODE_W - 24}
                height={NODE_H}
                rx={NODE_RX}
                fill="var(--card)"
                stroke={cfg.color}
                strokeOpacity={0.35}
              />
              <rect
                x={CARD_X + 6}
                y={CARD_Y - 5}
                width={NODE_W - 12}
                height={NODE_H}
                rx={NODE_RX}
                fill="var(--card)"
                stroke={cfg.color}
                strokeOpacity={0.5}
              />
            </>
          )}

          {shadows && (
            <>
              <rect
                x={CARD_X + 6}
                y={CARD_Y + 9}
                width={NODE_W - 12}
                height={NODE_H - 2}
                rx={NODE_RX}
                fill="#000"
                opacity={0.035}
              />
              <rect
                x={CARD_X + 2}
                y={CARD_Y + 4}
                width={NODE_W - 4}
                height={NODE_H}
                rx={NODE_RX}
                fill="#000"
                opacity={0.06}
              />
            </>
          )}

          <rect
            x={CARD_X}
            y={CARD_Y}
            width={NODE_W}
            height={NODE_H}
            rx={NODE_RX}
            fill={isRoot ? 'var(--primary)' : 'var(--card)'}
            stroke={emphasized ? cfg.gradientFrom : cfg.color}
            strokeWidth={emphasized ? 1.5 : 1}
            strokeOpacity={emphasized ? 1 : isRoot ? 0 : 0.45}
          />
          <circle cx={CARD_X + 18} cy={0} r={11} fill={`url(#grad-${node.type})`} />
          <Icon
            aria-hidden="true"
            x={CARD_X + 18 - ICON_SIZE / 2}
            y={-ICON_SIZE / 2}
            width={ICON_SIZE}
            height={ICON_SIZE}
            color={cfg.textColor}
          />
          <foreignObject
            className="graph-card-label"
            x={CARD_X + 36}
            y={CARD_Y}
            width={NODE_W - 44}
            height={NODE_H}
            pointerEvents="none"
            aria-hidden="true"
          >
            <div
              className={cn(
                'flex h-full flex-col justify-center text-left',
                isRoot
                  ? 'font-semibold text-primary-foreground'
                  : 'font-medium text-card-foreground',
              )}
              style={{ fontSize: LABEL_FONT_PX, lineHeight: '15px' }}
            >
              <span className="line-clamp-2 break-words">{label}</span>
              {isCluster && (
                <span className="mt-0.5 text-2xs font-normal text-muted-foreground">
                  {expanded ? t('graphScene.clickToGroup') : t('graphScene.clickToShow')}
                </span>
              )}
            </div>
          </foreignObject>

          <g className="graph-card-tile" aria-hidden="true">
            <rect
              x={CARD_X}
              y={CARD_Y}
              width={NODE_W}
              height={NODE_H}
              rx={NODE_RX}
              fill={`url(#grad-${node.type})`}
            />
            <Icon
              x={-TILE_ICON / 2}
              y={-TILE_ICON / 2}
              width={TILE_ICON}
              height={TILE_ICON}
              color={cfg.textColor}
            />
          </g>
        </g>
      </g>
    </g>
  );
});

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

export const GraphScene = memo(function GraphScene({
  nodes,
  edges,
  nodeMap,
  layoutMode,
  phaseBands,
  hulls,
  presentTypes,
  rootId,
  selectedNode,
  hoveredNode,
  focusedNode,
  rovingNodeId,
  litNodes,
  litEdges,
  knowledgeIsExpanded,
  blooming,
  paintShadows,
  denseEdges,
  actions,
}: GraphSceneProps) {
  useTranslation();
  const keys = useMemo(() => edgeKeys(edges), [edges]);
  const bends = useMemo(() => parallelBends(edges), [edges]);
  const geometries = useMemo(
    () =>
      edges.map((edge, index) => {
        const source = nodeMap.get(edge.source);
        const target = nodeMap.get(edge.target);
        if (!source || !target || source === target) return null;
        return edgeGeometry(source, target, layoutMode, bends[index]);
      }),
    [edges, nodeMap, layoutMode, bends],
  );
  const arrivals = useArrivals(nodes, edges, keys, nodeMap, rootId, blooming);
  const highlightNodeId = hoveredNode || selectedNode;

  return (
    <>
      <defs>
        {[...presentTypes].map((type) => {
          const cfg = getNodeCfg(type);
          return (
            <linearGradient key={`grad-${type}`} id={`grad-${type}`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor={cfg.gradientFrom} />
              <stop offset="100%" stopColor={cfg.gradientTo} />
            </linearGradient>
          );
        })}
        {[...presentTypes].map((type) => {
          const cfg = getNodeCfg(type);
          return (
            <radialGradient key={`aura-${type}`} id={`aura-${type}`}>
              <stop offset="0%" stopColor={cfg.color} stopOpacity={0.3} />
              <stop offset="55%" stopColor={cfg.color} stopOpacity={0.1} />
              <stop offset="100%" stopColor={cfg.color} stopOpacity={0} />
            </radialGradient>
          );
        })}
      </defs>

      {/* ===== Phase bands (hierarchy layout) ===== */}
      {layoutMode === 'hierarchical' &&
        phaseBands.map((band) => (
          <g key={`band-${band.phase}`} aria-hidden="true" className="graph-fade-in">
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
              {PHASES.find((phase) => phase.id === band.phase)?.label ?? band.label}
            </text>
          </g>
        ))}

      {/* ===== Colour field: records of one type glow together ===== */}
      <g aria-hidden="true" pointerEvents="none">
        {nodes.map((node) => (
          <ellipse
            key={node.id}
            className="graph-aura"
            data-lit={litNodes?.has(node.id) ? '' : undefined}
            cx={node.x}
            cy={node.y}
            rx={NODE_W * 0.82}
            ry={NODE_H * 1.75}
            fill={`url(#aura-${node.type})`}
          />
        ))}
      </g>

      {/* ===== Cluster hulls ===== */}
      {hulls &&
        Object.entries(hulls).map(([type, typeNodes]) => {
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
                strokeLinejoin="round"
                strokeOpacity={0.3}
                fillOpacity={1}
              />
            </g>
          );
        })}

      {/* ===== Relations ===== */}
      <EdgeLayer
        edges={edges}
        keys={keys}
        geometries={geometries}
        lit={litEdges}
        dense={denseEdges}
        delays={arrivals.edges}
      />
      {litEdges && litEdges.size > 0 && (
        <LitEdgeLayer
          edges={edges}
          keys={keys}
          geometries={geometries}
          lit={litEdges}
          nodeMap={nodeMap}
        />
      )}

      {/* ===== Cards ===== */}
      {nodes.map((node, index) => (
        <NodeCard
          key={node.id}
          node={node}
          index={index}
          isRoot={node.id === rootId}
          selected={selectedNode === node.id}
          hovered={hoveredNode === node.id}
          focused={focusedNode === node.id}
          lit={Boolean(litNodes?.has(node.id))}
          tabStop={node.id === rovingNodeId}
          expanded={Boolean(node.cluster) && knowledgeIsExpanded}
          shadows={paintShadows}
          arrival={arrivals.nodes.get(node.id) ?? STILL}
          actions={actions}
        />
      ))}

      {/* ===== Labels of the highlighted relations, above the cards ===== */}
      {litEdges &&
        edges.map((edge, index) => {
          if (!litEdges.has(index)) return null;
          const geometry = geometries[index];
          if (!geometry) return null;
          const placement = edgeLabelPlacement(geometry, humanEdgeLabel(edge.label));
          if (!placement) return null;
          const { x, y, width, text } = placement;
          return (
            <g key={`label-${keys[index]}`} aria-hidden="true" className="select-none">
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
    </>
  );
});
