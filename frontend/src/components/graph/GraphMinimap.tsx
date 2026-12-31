import { useTranslation } from 'react-i18next';
import { useCallback, useRef, useState, type PointerEvent } from 'react';
import { type GraphEdge } from '@/services/sprintGraph';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { Card, CardContent } from '@/components/ui/card';
import { Map as MapIcon } from 'lucide-react';
import { type LayoutNode, type ViewBox, getNodeCfg } from './graphTypes';

export interface GraphMinimapProps {
  nodes: LayoutNode[];
  filteredEdges: GraphEdge[];
  filteredNodeIds: Set<string>;
  nodeMap: Map<string, LayoutNode>;
  viewBox: ViewBox;
  selectedNode: string | null;
  worldBox: { x: number; y: number; width: number; height: number };
  /** Center the camera on a world point: a press or a drag on the map moves the view. */
  onNavigate?: (x: number, y: number) => void;
}

const MAP_W = 160;
const MAP_H = 100;
/** Width of the minimap card on the canvas: the map, its padding and border. */
export const MINIMAP_WIDTH = MAP_W + 14;
// The windows with room for the minimap: from Tailwind's `md` the zoom bar
// stands upright in the corner and the minimap beside it.
const MINIMAP_QUERY = '(min-width: 768px)';

/**
 * The reader's minimap switch. On a narrower window the zoom bar lies along
 * the bottom edge and fills the minimap's corner: the minimap is neither shown
 * nor offered there (no `toggle`), and comes back when the window widens.
 */
export function useMinimapSwitch(): { shown: boolean; toggle: (() => void) | undefined } {
  const fits = useMediaQuery(MINIMAP_QUERY);
  const [on, setOn] = useState(false);
  const toggle = useCallback(() => setOn((value) => !value), []);
  return { shown: on && fits, toggle: fits ? toggle : undefined };
}

export function GraphMinimap({
  nodes,
  filteredEdges,
  filteredNodeIds,
  nodeMap,
  viewBox,
  selectedNode,
  worldBox,
  onNavigate,
}: GraphMinimapProps) {
  const { t: translate } = useTranslation();
  const dragging = useRef(false);

  // The world box is letterboxed into the map (the SVG default); undo that.
  const navigate = (event: PointerEvent<SVGSVGElement>) => {
    if (!onNavigate) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = Math.min(rect.width / worldBox.width, rect.height / worldBox.height);
    const left = rect.left + (rect.width - worldBox.width * scale) / 2;
    const top = rect.top + (rect.height - worldBox.height * scale) / 2;
    onNavigate(
      worldBox.x + (event.clientX - left) / scale,
      worldBox.y + (event.clientY - top) / scale,
    );
  };

  return (
    // Beside the zoom bar, which stands upright in the corner on every window
    // that shows the minimap (useMinimapSwitch).
    <div className="absolute bottom-3 right-16 z-10">
      <Card className="bg-background/90 backdrop-blur-sm shadow-lg overflow-hidden">
        <div className="px-2 py-1 border-b flex items-center gap-1.5">
          <MapIcon className="h-2.5 w-2.5 text-muted-foreground" />
          <span className="text-2xs font-medium text-muted-foreground">
            {translate('graphMinimap.minimap')}
          </span>
        </div>
        <CardContent className="p-1.5">
          <svg
            width={MAP_W}
            height={MAP_H}
            viewBox={`${worldBox.x} ${worldBox.y} ${worldBox.width} ${worldBox.height}`}
            className="bg-muted/30 rounded cursor-crosshair touch-none"
            aria-hidden="true"
            onPointerDown={(event) => {
              dragging.current = true;
              event.currentTarget.setPointerCapture?.(event.pointerId);
              navigate(event);
            }}
            onPointerMove={(event) => {
              if (dragging.current) navigate(event);
            }}
            onPointerUp={() => {
              dragging.current = false;
            }}
            onPointerCancel={() => {
              dragging.current = false;
            }}
          >
            {filteredEdges.map((edge, i) => {
              const s = nodeMap.get(edge.source);
              const t = nodeMap.get(edge.target);
              if (!s || !t) return null;
              return (
                <line
                  key={`me-${i}`}
                  x1={s.x}
                  y1={s.y}
                  x2={t.x}
                  y2={t.y}
                  stroke="currentColor"
                  className="text-muted-foreground/15"
                  strokeWidth={Math.max(worldBox.width / 200, 1)}
                />
              );
            })}
            {nodes
              .filter((n) => filteredNodeIds.has(n.id))
              .map((node) => {
                const cfg = getNodeCfg(node.type);
                const r = Math.max(worldBox.width / 100, 3);
                return (
                  <circle
                    key={`mn-${node.id}`}
                    cx={node.x}
                    cy={node.y}
                    r={r}
                    fill={cfg.color}
                    opacity={selectedNode === node.id ? 1 : 0.7}
                    stroke={selectedNode === node.id ? '#fff' : 'none'}
                    strokeWidth={r * 0.5}
                  />
                );
              })}
            <rect
              x={viewBox.x}
              y={viewBox.y}
              width={viewBox.width}
              height={viewBox.height}
              rx={Math.max(worldBox.width / 80, 4)}
              fill="currentColor"
              fillOpacity={0.08}
              stroke="currentColor"
              className="text-foreground/50"
              strokeWidth={Math.max(worldBox.width / 200, 1.5)}
            />
          </svg>
        </CardContent>
      </Card>
    </div>
  );
}
