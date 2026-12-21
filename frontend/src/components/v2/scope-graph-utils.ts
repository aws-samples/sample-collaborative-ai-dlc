import { uiI18n } from '@/lib/i18n';
import type { CompiledWorkflow } from '@/services/workflows';
import type { StageState } from '@/services/intents';

export { isExecuteInScope } from '@/lib/scope-utils';

export function groupDependencies(edges: CompiledWorkflow['graph']['edges']) {
  const groups = new Map<string, typeof edges>();
  for (const edge of edges) {
    const key = `${edge.from}->${edge.to}`;
    const group = groups.get(key);
    if (group) group.push(edge);
    else groups.set(key, [edge]);
  }
  return [...groups].map(([id, relations]) => ({
    id,
    from: relations[0].from,
    to: relations[0].to,
    kind: relations.some((edge) => edge.kind === 'blocks')
      ? 'blocks'
      : relations.some((edge) => edge.kind === 'requires')
        ? 'requires'
        : 'data',
    details: [
      ...new Set(
        relations.map((edge) =>
          edge.kind === 'data'
            ? edge.artifact
              ? uiI18n.t('scope-graph-utils.documentArtifact', { artifact: edge.artifact })
              : uiI18n.t('scope-graph-utils.documentDependency')
            : edge.kind === 'blocks'
              ? uiI18n.t('intentPhaseDiagram.blockingDependency')
              : uiI18n.t('intentPhaseDiagram.prerequisite'),
        ),
      ),
    ],
  }));
}

export const EDGE_STYLES: Record<
  string,
  { width: number; dash: string; color: string; dimColor: string }
> = {
  data: {
    width: 1.5,
    dash: '4 3',
    color: 'var(--border)',
    dimColor: 'var(--muted-foreground)',
  },
  requires: {
    width: 2,
    dash: '',
    color: 'var(--border)',
    dimColor: 'var(--muted-foreground)',
  },
  blocks: {
    width: 3,
    dash: '',
    color: 'var(--destructive)',
    dimColor: 'var(--muted-foreground)',
  },
};

// The node and its legend swatch share the same visual encoding.
export const STATUS_NODE_STYLE: Record<
  StageState,
  {
    fill: string;
    textFill: string;
    stroke?: string;
    strokeWidth?: number;
    strokeDash?: string;
    opacity?: number;
    pulse?: boolean;
  }
> = {
  SUCCEEDED: { fill: 'var(--agent-success)', textFill: '#ffffff' },
  FAILED: { fill: 'var(--agent-error)', textFill: '#ffffff' },
  RUNNING: { fill: 'var(--agent-running)', textFill: '#ffffff', pulse: true },
  WAITING_FOR_HUMAN: { fill: 'var(--agent-waiting)', textFill: '#1c1917' },
  PENDING: { fill: 'var(--muted)', textFill: 'var(--muted-foreground)' },
  SKIPPED: {
    fill: 'var(--muted)',
    textFill: 'var(--muted-foreground)',
    stroke: 'var(--muted-foreground)',
    strokeWidth: 1.5,
    strokeDash: '4 3',
    opacity: 0.55,
  },
};

export const PHASE_PALETTE = ['#94a3b8', '#6366f1', '#f59e0b', '#10b981', '#ec4899'] as const;

export const PHASE_COLORS: Record<string, string> = {
  '01': '#94a3b8',
  '02': '#6366f1',
  '03': '#f59e0b',
  '04': '#10b981',
  '05': '#ec4899',
};

export const PHASE_LABEL_KEYS = {
  '01': 'workflowScopeGraph.init',
  '02': 'workflowScopeGraph.ideation',
  '03': 'workflowScopeGraph.inception',
  '04': 'workflowScopeGraph.construction',
  '05': 'workflowScopeGraph.operation',
} as const;

export const PHASE_ORDER = ['01', '02', '03', '04', '05'] as const;

const COL_W = 320;
const COL_GAP = 24;
const ROW_GAP = 24;
export const NODE_W = 300;
export const NODE_H = 52;
export const EDGE_ARROW_LENGTH = 6;
const PAD_TOP = 52;
const PAD_LEFT = 28;

export interface PhaseInput {
  path: string;
  name: string;
}

export interface NodePosition {
  x: number;
  y: number;
  stageId: string;
  phasePath: string;
}

export interface LayoutResult {
  positions: Map<string, NodePosition>;
  width: number;
  height: number;
  phaseColumns: { phasePath: string; name: string; x: number; colWidth: number }[];
}

const FALLBACK_PATH = '__other__';

export function computeLayout(
  nodes: CompiledWorkflow['graph']['nodes'],
  phases: PhaseInput[],
): LayoutResult {
  const sorted = phases.toSorted((a, b) => a.path.localeCompare(b.path));
  const phasePathSet = new Set(sorted.map((p) => p.path));

  const byPhase = new Map<string, CompiledWorkflow['graph']['nodes']>();
  for (const p of sorted) byPhase.set(p.path, []);
  byPhase.set(FALLBACK_PATH, []);

  for (const node of nodes) {
    const key = node.phasePath && phasePathSet.has(node.phasePath) ? node.phasePath : FALLBACK_PATH;
    byPhase.get(key)!.push(node);
  }

  for (const [key, list] of byPhase) {
    byPhase.set(
      key,
      list.toSorted((a, b) => a.order - b.order),
    );
  }

  const fallbackNodes = byPhase.get(FALLBACK_PATH)!;
  const columnsToRender: PhaseInput[] = [...sorted];
  if (fallbackNodes.length > 0) {
    columnsToRender.push({ path: FALLBACK_PATH, name: '—' });
  }

  const positions = new Map<string, NodePosition>();
  let maxRows = 0;
  const phaseColumns: LayoutResult['phaseColumns'] = [];

  for (let ci = 0; ci < columnsToRender.length; ci++) {
    const col = columnsToRender[ci];
    const list = byPhase.get(col.path) ?? [];
    if (list.length > maxRows) maxRows = list.length;

    const colX = PAD_LEFT + ci * (COL_W + COL_GAP);
    phaseColumns.push({ phasePath: col.path, name: col.name, x: colX, colWidth: COL_W });

    for (let ri = 0; ri < list.length; ri++) {
      const node = list[ri];
      positions.set(node.stageId, {
        x: colX,
        y: PAD_TOP + ri * (NODE_H + ROW_GAP),
        stageId: node.stageId,
        phasePath: col.path,
      });
    }
  }

  const colCount = columnsToRender.length;
  const width = PAD_LEFT + colCount * COL_W + (colCount - 1) * COL_GAP + PAD_LEFT;
  const height = PAD_TOP + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP + 24;

  return { positions, width, height, phaseColumns };
}

export function paletteColorForIndex(index: number): string {
  return PHASE_PALETTE[index % PHASE_PALETTE.length];
}

export function dependencyEdgePath(from: NodePosition, to: NodePosition): string {
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const y2 = to.y + NODE_H / 2;
  // Every route leaves the right output and enters the left input. Stop the
  // stroke at the arrow's base so only the triangle reaches the target card.
  const end = to.x - EDGE_ARROW_LENGTH;
  const radius = 14;
  if (to.x - from.x === COL_W + COL_GAP) {
    if (y1 === y2) return `M ${x1} ${y1} L ${end} ${y2}`;
    const middle = (x1 + end) / 2;
    const vertical = y2 > y1 ? 1 : -1;
    return [
      `M ${x1} ${y1} L ${middle - radius} ${y1}`,
      `Q ${middle} ${y1} ${middle} ${y1 + vertical * radius}`,
      `L ${middle} ${y2 - vertical * radius}`,
      `Q ${middle} ${y2} ${middle + radius} ${y2}`,
      `L ${end} ${y2}`,
    ].join(' ');
  }

  // Fan-out shares one output corridor. Each branch crosses in the gap just
  // above its own target, including across intervening columns (rows align).
  const exit = x1 + 20;
  const entry = to.x - 22;
  const above = to.y - ROW_GAP / 2;
  const vertical = above > y1 ? 1 : -1;
  const horizontal = entry > exit ? 1 : -1;
  return [
    `M ${x1} ${y1} L ${exit - radius} ${y1}`,
    `Q ${exit} ${y1} ${exit} ${y1 + vertical * radius}`,
    `L ${exit} ${above - vertical * radius}`,
    `Q ${exit} ${above} ${exit + horizontal * radius} ${above}`,
    `L ${entry - horizontal * radius} ${above}`,
    `Q ${entry} ${above} ${entry} ${above + radius}`,
    `L ${entry} ${y2 - radius}`,
    `Q ${entry} ${y2} ${entry + radius} ${y2}`,
    `L ${end} ${y2}`,
  ].join(' ');
}

export function countScopeStats(
  scopeGrid: Record<string, Record<string, 'EXECUTE' | 'SKIP'>>,
  edges: CompiledWorkflow['graph']['edges'],
  scopeId: string,
  totalStages: number,
): { executeCount: number; liveEdges: number; total: number } {
  const executeSet = new Set<string>();
  for (const node of Object.keys(scopeGrid[scopeId] ?? {})) {
    if (scopeGrid[scopeId][node] === 'EXECUTE') executeSet.add(node);
  }

  if (executeSet.size === 0) {
    const innerKeys = Object.keys(scopeGrid);
    for (const stageKey of innerKeys) {
      if (scopeGrid[stageKey]?.[scopeId] === 'EXECUTE') executeSet.add(stageKey);
    }
  }

  let liveEdges = 0;
  for (const edge of edges) {
    if (executeSet.has(edge.from) && executeSet.has(edge.to)) liveEdges++;
  }

  return { executeCount: executeSet.size, liveEdges, total: totalStages };
}
