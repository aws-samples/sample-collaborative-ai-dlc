import { uiI18n } from '@/lib/i18n';
import { type GraphEdge, type GraphNode } from '@/services/sprintGraph';
import { splitSuffix, stripCommonSuffix } from '@/lib/displayNames';
import {
  FileText,
  BookOpen,
  ListChecks,
  Code2,
  HelpCircle,
  ShieldCheck,
  Info,
  GitPullRequest,
  Bot,
  MessageSquare,
  Target,
  Layers,
  Compass,
  Brain,
  Lightbulb,
  CircleDot,
  User,
  Box,
  Scale,
  FileSignature,
  Package,
  Map as MapIcon,
  type LucideIcon,
} from 'lucide-react';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const NODE_TYPES: Record<
  string,
  {
    color: string;
    darkColor: string;
    gradientFrom: string;
    gradientTo: string;
    textColor: string;
    icon: LucideIcon;
    label: string;
    shortLabel: string;
  }
> = {
  Requirement: {
    color: '#f97316',
    darkColor: '#ea580c',
    gradientFrom: '#fb923c',
    gradientTo: '#ea580c',
    textColor: '#fff',
    icon: FileText,
    get label() {
      return uiI18n.t('issueTypes.Requirement');
    },
    get shortLabel() {
      return uiI18n.t('discussionsTab.req');
    },
  },
  UserStory: {
    color: '#22c55e',
    darkColor: '#16a34a',
    gradientFrom: '#4ade80',
    gradientTo: '#16a34a',
    textColor: '#fff',
    icon: BookOpen,
    get label() {
      return uiI18n.t('issueTypes.UserStory');
    },
    get shortLabel() {
      return uiI18n.t('issueTypes.Story');
    },
  },
  Task: {
    color: '#eab308',
    darkColor: '#ca8a04',
    gradientFrom: '#facc15',
    gradientTo: '#ca8a04',
    textColor: '#000',
    icon: ListChecks,
    get label() {
      return uiI18n.t('issueTypes.Task');
    },
    get shortLabel() {
      return uiI18n.t('issueTypes.Task');
    },
  },
  CodeFile: {
    color: '#ef4444',
    darkColor: '#dc2626',
    gradientFrom: '#f87171',
    gradientTo: '#dc2626',
    textColor: '#fff',
    icon: Code2,
    get label() {
      return uiI18n.t('artifactCard.codeFile');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.code');
    },
  },
  Review: {
    color: '#a855f7',
    darkColor: '#9333ea',
    gradientFrom: '#c084fc',
    gradientTo: '#9333ea',
    textColor: '#fff',
    icon: ShieldCheck,
    get label() {
      return uiI18n.t('navigation.review');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.rev');
    },
  },
  Question: {
    color: '#0ea5e9',
    darkColor: '#0284c7',
    gradientFrom: '#38bdf8',
    gradientTo: '#0284c7',
    textColor: '#fff',
    icon: HelpCircle,
    get label() {
      return uiI18n.t('discussionPanel.question');
    },
    shortLabel: 'Q',
  },
  GeneralInfo: {
    color: '#3b82f6',
    darkColor: '#2563eb',
    gradientFrom: '#60a5fa',
    gradientTo: '#2563eb',
    textColor: '#fff',
    icon: Info,
    get label() {
      return uiI18n.t('discussionPanel.generalInfo');
    },
    get shortLabel() {
      return uiI18n.t('discussionsTab.info');
    },
  },
  PullRequest: {
    color: '#6366f1',
    darkColor: '#4f46e5',
    gradientFrom: '#818cf8',
    gradientTo: '#4f46e5',
    textColor: '#fff',
    icon: GitPullRequest,
    get label() {
      return uiI18n.t('graphNodePanel.pullRequest');
    },
    shortLabel: 'PR',
  },
  AgentRun: {
    color: '#64748b',
    darkColor: '#475569',
    gradientFrom: '#94a3b8',
    gradientTo: '#475569',
    textColor: '#fff',
    icon: Bot,
    get label() {
      return uiI18n.t('graphTypes.agentRun');
    },
    get shortLabel() {
      return uiI18n.t('stageEditor.run');
    },
  },
  Discussion: {
    color: '#14b8a6',
    darkColor: '#0d9488',
    gradientFrom: '#2dd4bf',
    gradientTo: '#0d9488',
    textColor: '#fff',
    icon: MessageSquare,
    get label() {
      return uiI18n.t('discussionPanel.discussion');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.disc');
    },
  },
  // -- v2 intent-graph types --
  Intent: {
    color: '#f43f5e',
    darkColor: '#e11d48',
    gradientFrom: '#fb7185',
    gradientTo: '#e11d48',
    textColor: '#fff',
    icon: Target,
    get label() {
      return uiI18n.t('intent.singular');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.int');
    },
  },
  Artifact: {
    color: '#06b6d4',
    darkColor: '#0891b2',
    gradientFrom: '#22d3ee',
    gradientTo: '#0891b2',
    textColor: '#fff',
    icon: Layers,
    get label() {
      return uiI18n.t('toolsRegistry.artifact');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.art');
    },
  },
  Steering: {
    color: '#d97706',
    darkColor: '#b45309',
    gradientFrom: '#fbbf24',
    gradientTo: '#b45309',
    textColor: '#fff',
    icon: Compass,
    get label() {
      return uiI18n.t('graphTypes.steering');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.steer');
    },
  },
  TeamKnowledge: {
    color: '#65a30d',
    darkColor: '#4d7c0f',
    gradientFrom: '#a3e635',
    gradientTo: '#4d7c0f',
    textColor: '#fff',
    icon: Brain,
    get label() {
      return uiI18n.t('graphTypes.teamKnowledge');
    },
    shortLabel: 'TK',
  },
  LearningRule: {
    color: '#ec4899',
    darkColor: '#db2777',
    gradientFrom: '#f472b6',
    gradientTo: '#db2777',
    textColor: '#fff',
    icon: Lightbulb,
    get label() {
      return uiI18n.t('graphTypes.learningRule');
    },
    get shortLabel() {
      return uiI18n.t('workflowInsights.rule');
    },
  },
  // -- v2 derived layer (typed items mirrored from artifact structured blocks
  //    + the unit-of-work DAG mirror; nodes carry graphLayer='derived') --
  Story: {
    color: '#22c55e',
    darkColor: '#16a34a',
    gradientFrom: '#4ade80',
    gradientTo: '#16a34a',
    textColor: '#fff',
    icon: BookOpen,
    get label() {
      return uiI18n.t('issueTypes.Story');
    },
    get shortLabel() {
      return uiI18n.t('issueTypes.Story');
    },
  },
  Persona: {
    color: '#8b5cf6',
    darkColor: '#7c3aed',
    gradientFrom: '#a78bfa',
    gradientTo: '#7c3aed',
    textColor: '#fff',
    icon: User,
    get label() {
      return uiI18n.t('blockFields.persona');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.pers');
    },
  },
  Component: {
    color: '#0ea5e9',
    darkColor: '#0284c7',
    gradientFrom: '#38bdf8',
    gradientTo: '#0284c7',
    textColor: '#fff',
    icon: Box,
    get label() {
      return uiI18n.t('graphTypes.component');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.comp');
    },
  },
  Decision: {
    color: '#eab308',
    darkColor: '#ca8a04',
    gradientFrom: '#facc15',
    gradientTo: '#ca8a04',
    textColor: '#000',
    icon: Scale,
    get label() {
      return uiI18n.t('graphTypes.decision');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.dec');
    },
  },
  StoryMapEntry: {
    color: '#14b8a6',
    darkColor: '#0d9488',
    gradientFrom: '#2dd4bf',
    gradientTo: '#0d9488',
    textColor: '#fff',
    icon: MapIcon,
    get label() {
      return uiI18n.t('graphTypes.storyMapping');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.map');
    },
  },
  Contract: {
    color: '#6366f1',
    darkColor: '#4f46e5',
    gradientFrom: '#818cf8',
    gradientTo: '#4f46e5',
    textColor: '#fff',
    icon: FileSignature,
    get label() {
      return uiI18n.t('graphTypes.contract');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.ctr');
    },
  },
  UnitOfWork: {
    color: '#f59e0b',
    darkColor: '#d97706',
    gradientFrom: '#fbbf24',
    gradientTo: '#d97706',
    textColor: '#000',
    icon: Package,
    get label() {
      return uiI18n.t('graphTypes.unitOfWork');
    },
    get shortLabel() {
      return uiI18n.t('graphNodePanel.unit');
    },
  },
  UnitPullRequest: {
    color: '#0891b2',
    darkColor: '#0e7490',
    gradientFrom: '#22d3ee',
    gradientTo: '#0e7490',
    textColor: '#fff',
    icon: GitPullRequest,
    get label() {
      return uiI18n.t('graphTypes.unitPullRequest');
    },
    get shortLabel() {
      return uiI18n.t('graphTypes.unitPR');
    },
  },
};

const UNKNOWN_NODE_CFG = {
  color: '#78716c',
  darkColor: '#57534e',
  gradientFrom: '#a8a29e',
  gradientTo: '#57534e',
  textColor: '#fff',
  icon: CircleDot,
  get label() {
    return uiI18n.t('common.unknown');
  },
  shortLabel: '?',
} as const;

export function getNodeCfg(type: string) {
  return NODE_TYPES[type] ?? UNKNOWN_NODE_CFG;
}

export const EDGE_LABELS: Record<string, string> = {
  get BREAKS_INTO() {
    return uiI18n.t('graphTypes.breaksInto');
  },
  get IMPLEMENTED_BY() {
    return uiI18n.t('graphTypes.implementedBy');
  },
  get DEPENDS_ON() {
    return uiI18n.t('graphTypes.dependsOn');
  },
  get REVIEWS() {
    return uiI18n.t('graphTypes.reviews');
  },
  get VALIDATES() {
    return uiI18n.t('graphTypes.validates');
  },
  get INFLUENCES() {
    return uiI18n.t('graphTypes.influences');
  },
  get RELATES_TO() {
    return uiI18n.t('graphTypes.relatesTo');
  },
  get CARRIED_FROM() {
    return uiI18n.t('graphTypes.carriedFrom');
  },
  get DISCUSSES() {
    return uiI18n.t('graphTypes.discusses');
  },
  get CONTAINS() {
    return uiI18n.t('graphTypes.contains');
  },
  get PRODUCES() {
    return uiI18n.t('graphTypes.produces');
  },
  get CONSUMES() {
    return uiI18n.t('workflowInsights.consumes');
  },
  get DERIVED_FROM() {
    return uiI18n.t('graphTypes.derivedFrom');
  },
  get INFORMS() {
    return uiI18n.t('graphTypes.informs');
  },
  get HAS_ITEM() {
    return uiI18n.t('graphTypes.hasItem');
  },
  get CITES() {
    return uiI18n.t('graphTypes.cites');
  },
};

export const NODE_W = 188;
export const NODE_H = 56;
export const NODE_RX = 12;
export const ICON_SIZE = 14;
/** Label typography inside a card (world units; scaled with the camera). */
export const LABEL_FONT_PX = 13;
/**
 * Smallest on-screen card width at which the label still renders at the 11px
 * type floor. Camera fits never go below it; they focus the root instead.
 */
export const MIN_LABEL_PX = 11;
export const MIN_READABLE_CARD_W = Math.ceil((NODE_W * MIN_LABEL_PX) / LABEL_FONT_PX);

export const TYPE_HIERARCHY: string[] = [
  'AgentRun',
  'Intent',
  'Requirement',
  'GeneralInfo',
  'Steering',
  'UserStory',
  'TeamKnowledge',
  'LearningRule',
  'Task',
  'Artifact',
  'UnitOfWork',
  'UnitPullRequest',
  'Story',
  'Persona',
  'Component',
  'Decision',
  'StoryMapEntry',
  'Contract',
  'CodeFile',
  'Review',
  'Question',
  'PullRequest',
  'Discussion',
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LayoutNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  pinned?: boolean;
  cluster?: ClusterInfo;
}

export interface ClusterInfo {
  memberIds: string[];
  memberTypes: Record<string, number>;
  memberLabels: string[];
  count: number;
}

export interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

export type LayoutMode = 'force' | 'hierarchical';

// ---------------------------------------------------------------------------
// Utility: Convex hull (Andrew's monotone chain)
// ---------------------------------------------------------------------------

const cross = (
  O: { x: number; y: number },
  A: { x: number; y: number },
  B: { x: number; y: number },
) => (A.x - O.x) * (B.y - O.y) - (A.y - O.y) * (B.x - O.x);

function convexHull(points: { x: number; y: number }[]): { x: number; y: number }[] {
  if (points.length < 3) return points;
  const pts = [...points].toSorted((a, b) => a.x - b.x || a.y - b.y);

  const lower: { x: number; y: number }[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0)
      lower.pop();
    lower.push(p);
  }
  const upper: { x: number; y: number }[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0)
      upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

export function hullPath(nodes: LayoutNode[], padding: number): string {
  if (nodes.length === 0) return '';
  if (nodes.length === 1) {
    const n = nodes[0];
    return `M ${n.x - padding} ${n.y} a ${padding} ${padding} 0 1 0 ${padding * 2} 0 a ${padding} ${padding} 0 1 0 ${-padding * 2} 0`;
  }
  if (nodes.length === 2) {
    const [a, b] = nodes;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    const nx = (-dy / len) * padding;
    const ny = (dx / len) * padding;
    return `M ${a.x + nx} ${a.y + ny} L ${b.x + nx} ${b.y + ny} A ${padding} ${padding} 0 0 1 ${b.x - nx} ${b.y - ny} L ${a.x - nx} ${a.y - ny} A ${padding} ${padding} 0 0 1 ${a.x + nx} ${a.y + ny} Z`;
  }

  const hull = convexHull(nodes.map((n) => ({ x: n.x, y: n.y })));
  const expanded = hull.map((p) => {
    const cx = hull.reduce((s, h) => s + h.x, 0) / hull.length;
    const cy = hull.reduce((s, h) => s + h.y, 0) / hull.length;
    const dx = p.x - cx;
    const dy = p.y - cy;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    return { x: p.x + (dx / len) * padding, y: p.y + (dy / len) * padding };
  });

  if (expanded.length === 0) return '';
  return (
    `M ${expanded[0].x} ${expanded[0].y} ` +
    expanded
      .slice(1)
      .map((p) => `L ${p.x} ${p.y}`)
      .join(' ') +
    ' Z'
  );
}

// ---------------------------------------------------------------------------
// Derive a human-readable label for nodes that come through as "(unnamed)"
// ---------------------------------------------------------------------------

export function deriveNodeLabel(node: GraphNode): string {
  if (node.label && node.label !== '(unnamed)') return node.label;

  switch (node.type) {
    case 'Question': {
      const raw = node.questions;
      if (typeof raw === 'string' && raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const first = parsed[0]?.text || parsed[0]?.question || '';
            if (first) {
              const truncated = first.length > 50 ? first.slice(0, 48) + '...' : first;
              return parsed.length > 1 ? `${truncated} (+${parsed.length - 1})` : truncated;
            }
          }
        } catch {
          /* fall through */
        }
      }
      return uiI18n.t('discussionPanel.question');
    }
    case 'Review': {
      const status = node.status;
      if (typeof status === 'string' && status)
        return uiI18n.t('graphTypes.reviewStatus', { status });
      return uiI18n.t('navigation.review');
    }
    case 'UnitPullRequest':
    case 'PullRequest': {
      const num = node.pr_number;
      if (num)
        return node.type === 'UnitPullRequest'
          ? uiI18n.t('graphTypes.unitPRNum', { num })
          : `PR #${num}`;
      return node.type === 'UnitPullRequest'
        ? uiI18n.t('graphTypes.unitPullRequest')
        : uiI18n.t('graphNodePanel.pullRequest');
    }
    case 'GeneralInfo': {
      const title = node.title;
      if (typeof title === 'string' && title) return title;
      const content = node.content;
      if (typeof content === 'string' && content) {
        return content.length > 50 ? content.slice(0, 48) + '...' : content;
      }
      return uiI18n.t('discussionPanel.generalInfo');
    }
    default:
      return node.label || node.type;
  }
}

/**
 * Derived labels with the suffix shared by sibling records of one type removed
 * ("Dependencies — Retail Store Sample Application" ×7 → "Dependencies").
 * Siblings are treated alike: the suffix goes only when every label that has
 * one has the same one, so per-unit titles ("… — checkout unit", "… — account
 * unit") all keep theirs.
 */
export function formatNodeLabels(nodes: readonly GraphNode[]): Map<string, string> {
  const byType = new Map<string, GraphNode[]>();
  for (const node of nodes) byType.set(node.type, [...(byType.get(node.type) ?? []), node]);
  const labels = new Map<string, string>();
  for (const group of byType.values()) {
    const derived = group.map(deriveNodeLabel);
    const suffixes = new Set(derived.map((label) => splitSuffix(label)?.[1]).filter(Boolean));
    const stripped = suffixes.size === 1 ? stripCommonSuffix(derived) : derived;
    group.forEach((node, index) => labels.set(node.id, stripped[index]));
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Shared knowledge cluster: project-wide records (team knowledge, learning
// rules) collapse into one expandable card so an intent's own work stays
// legible in the full network.
// ---------------------------------------------------------------------------

export const SHARED_KNOWLEDGE_TYPES = new Set(['TeamKnowledge', 'LearningRule']);
export const TEAM_KNOWLEDGE_CLUSTER_ID = '__cluster:team-knowledge';
export const CLUSTER_MIN_MEMBERS = 4;

export function clusterSharedKnowledge(
  nodes: GraphNode[],
  edges: GraphEdge[],
  { expanded }: { expanded: boolean },
): { nodes: GraphNode[]; edges: GraphEdge[]; cluster: ClusterInfo | null } {
  const members = nodes.filter((node) => SHARED_KNOWLEDGE_TYPES.has(node.type));
  if (members.length < CLUSTER_MIN_MEMBERS) return { nodes, edges, cluster: null };

  const memberTypes: Record<string, number> = {};
  for (const member of members) memberTypes[member.type] = (memberTypes[member.type] ?? 0) + 1;
  const cluster: ClusterInfo = {
    memberIds: members.map((member) => member.id),
    memberTypes,
    memberLabels: members.map(deriveNodeLabel),
    count: members.length,
  };
  if (expanded) return { nodes, edges, cluster };

  const memberIds = new Set(cluster.memberIds);
  const clusterNode: GraphNode & { cluster: ClusterInfo } = {
    id: TEAM_KNOWLEDGE_CLUSTER_ID,
    type: 'TeamKnowledge',
    label: uiI18n.t('graphTypes.teamKnowledgeCount', { count: cluster.count }),
    cluster,
  };
  const rerouted = new Map<string, GraphEdge>();
  for (const edge of edges) {
    const source = memberIds.has(edge.source) ? TEAM_KNOWLEDGE_CLUSTER_ID : edge.source;
    const target = memberIds.has(edge.target) ? TEAM_KNOWLEDGE_CLUSTER_ID : edge.target;
    if (source === target) continue;
    const key = `${source}\u0000${target}\u0000${edge.label}`;
    if (!rerouted.has(key)) rerouted.set(key, { source, target, label: edge.label });
  }
  return {
    nodes: [...nodes.filter((node) => !memberIds.has(node.id)), clusterNode],
    edges: [...rerouted.values()],
    cluster,
  };
}

export function nodeMatchesType(node: GraphNode, typeFilters: Set<string>): boolean {
  if (typeFilters.size === 0) return true;
  const cluster = (node as LayoutNode).cluster;
  if (cluster) return Object.keys(cluster.memberTypes).some((type) => typeFilters.has(type));
  return typeFilters.has(node.type);
}

export function nodeMatchesSearch(node: GraphNode, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  if (node.label.toLowerCase().includes(query) || node.type.toLowerCase().includes(query)) {
    return true;
  }
  const cluster = (node as LayoutNode).cluster;
  return Boolean(cluster?.memberLabels.some((label) => label.toLowerCase().includes(query)));
}

// ---------------------------------------------------------------------------
// Lifecycle phases for the hierarchy layout
// ---------------------------------------------------------------------------

export type GraphPhase =
  | 'intent'
  | 'ideation'
  | 'inception'
  | 'construction'
  | 'conversation'
  | 'knowledge';

export const PHASES: ReadonlyArray<{ id: GraphPhase; label: string; token: string }> = [
  {
    id: 'intent',
    get label() {
      return uiI18n.t('intent.singular');
    },
    token: 'var(--primary)',
  },
  {
    id: 'ideation',
    get label() {
      return uiI18n.t('graphTypes.phaseIdeation');
    },
    token: 'var(--phase-ideation)',
  },
  {
    id: 'inception',
    get label() {
      return uiI18n.t('navigation.inception');
    },
    token: 'var(--phase-inception)',
  },
  {
    id: 'construction',
    get label() {
      return uiI18n.t('navigation.construction');
    },
    token: 'var(--phase-construction)',
  },
  {
    id: 'conversation',
    get label() {
      return uiI18n.t('graphTypes.phaseConversation');
    },
    token: 'var(--phase-review)',
  },
  {
    id: 'knowledge',
    get label() {
      return uiI18n.t('graphTypes.phaseTeamKnowledge');
    },
    token: 'var(--phase-operation)',
  },
];

const TYPE_PHASE: Record<string, GraphPhase> = {
  Intent: 'intent',
  AgentRun: 'intent',
  GeneralInfo: 'ideation',
  Requirement: 'inception',
  UserStory: 'inception',
  Story: 'inception',
  Persona: 'inception',
  StoryMapEntry: 'inception',
  Decision: 'inception',
  Component: 'inception',
  Contract: 'inception',
  UnitOfWork: 'inception',
  Task: 'construction',
  CodeFile: 'construction',
  PullRequest: 'construction',
  UnitPullRequest: 'construction',
  Review: 'construction',
  Question: 'conversation',
  Steering: 'conversation',
  Discussion: 'conversation',
  TeamKnowledge: 'knowledge',
  LearningRule: 'knowledge',
};

const IDEATION_ARTIFACT = /code|depend|component|api|quality|reverse|business|overview|inventory/i;

export function phaseOfNode(node: GraphNode): GraphPhase {
  if (node.type === 'Artifact') {
    const kind = typeof node.artifactType === 'string' ? node.artifactType : '';
    return IDEATION_ARTIFACT.test(kind) ? 'ideation' : 'inception';
  }
  return TYPE_PHASE[node.type] ?? 'construction';
}

export interface PhaseBand {
  phase: GraphPhase;
  label: string;
  token: string;
  y: number;
  height: number;
  x: number;
  width: number;
}

export const HIERARCHY_COL_GAP = NODE_W + 40;
const HIERARCHY_ROW_GAP = NODE_H + 36;
const BAND_GAP = 56;

export function layoutHierarchy<T extends LayoutNode>(
  nodes: T[],
  { maxColumns = 8 }: { maxColumns?: number } = {},
): { nodes: T[]; bands: PhaseBand[] } {
  const next = nodes.map((node) => ({ ...node, vx: 0, vy: 0 }));
  const byPhase = new Map<GraphPhase, typeof next>();
  for (const node of next) {
    const phase = phaseOfNode(node);
    byPhase.set(phase, [...(byPhase.get(phase) ?? []), node]);
  }
  const present = PHASES.filter((phase) => byPhase.has(phase.id));
  const rowsPerBand = present.map((phase) => Math.ceil(byPhase.get(phase.id)!.length / maxColumns));
  const totalHeight =
    rowsPerBand.reduce((sum, rows) => sum + rows * HIERARCHY_ROW_GAP, 0) +
    Math.max(0, present.length - 1) * BAND_GAP;
  const widest = Math.min(maxColumns, Math.max(...present.map((p) => byPhase.get(p.id)!.length)));
  const bandWidth = widest * HIERARCHY_COL_GAP;

  const bands: PhaseBand[] = [];
  let cursorY = -totalHeight / 2;
  present.forEach((phase, bandIndex) => {
    const members = byPhase
      .get(phase.id)!
      .toSorted(
        (a, b) =>
          TYPE_HIERARCHY.indexOf(a.type) - TYPE_HIERARCHY.indexOf(b.type) ||
          a.label.localeCompare(b.label),
      );
    const rows = rowsPerBand[bandIndex];
    const bandHeight = rows * HIERARCHY_ROW_GAP;
    members.forEach((node, index) => {
      const row = Math.floor(index / maxColumns);
      const inRow = Math.min(maxColumns, members.length - row * maxColumns);
      const col = index % maxColumns;
      node.x = -((inRow - 1) * HIERARCHY_COL_GAP) / 2 + col * HIERARCHY_COL_GAP;
      node.y = cursorY + HIERARCHY_ROW_GAP / 2 + row * HIERARCHY_ROW_GAP;
    });
    bands.push({
      phase: phase.id,
      label: phase.label,
      token: phase.token,
      y: cursorY,
      height: bandHeight,
      x: -bandWidth / 2 - 24,
      width: bandWidth + 48,
    });
    cursorY += bandHeight + BAND_GAP;
  });
  return { nodes: next, bands };
}

// ---------------------------------------------------------------------------
// Overlap resolution (post-pass after any layout)
// ---------------------------------------------------------------------------

const OVERLAP_MARGIN = 8;

/**
 * Keep cards off edges they are not an endpoint of: a straight connection
 * should not run under a third card. Adds velocity; the caller integrates.
 */
export function repelNodesFromEdges<T extends LayoutNode>(
  nodes: T[],
  edges: readonly GraphEdge[],
  { margin = 14, strength = 3 }: { margin?: number; strength?: number } = {},
): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const halfW = NODE_W / 2 + margin;
  const halfH = NODE_H / 2 + margin;
  for (const edge of edges) {
    const s = byId.get(edge.source);
    const t = byId.get(edge.target);
    if (!s || !t || s === t) continue;
    const ex = t.x - s.x;
    const ey = t.y - s.y;
    const lengthSq = ex * ex + ey * ey;
    if (lengthSq < 1) continue;
    const length = Math.sqrt(lengthSq);
    for (const node of nodes) {
      if (node === s || node === t) continue;
      // Closest point on the segment, excluding the card-covered ends.
      const u = ((node.x - s.x) * ex + (node.y - s.y) * ey) / lengthSq;
      if (u <= 0.1 || u >= 0.9) continue;
      const px = s.x + u * ex;
      const py = s.y + u * ey;
      const penetration = Math.max(Math.abs(node.x - px) / halfW, Math.abs(node.y - py) / halfH);
      if (penetration >= 1) continue;
      let nx = node.x - px;
      let ny = node.y - py;
      const dist = Math.hypot(nx, ny);
      if (dist < 0.5) {
        // Sitting on the line: step off along the edge normal.
        nx = -ey / length;
        ny = ex / length;
      } else {
        nx /= dist;
        ny /= dist;
      }
      const push = (1 - penetration) * strength;
      if (!node.pinned) {
        node.vx += nx * push;
        node.vy += ny * push;
      }
      if (!s.pinned) {
        s.vx -= nx * push * 0.25;
        s.vy -= ny * push * 0.25;
      }
      if (!t.pinned) {
        t.vx -= nx * push * 0.25;
        t.vy -= ny * push * 0.25;
      }
    }
  }
}

/**
 * Position pass after the forces settle: a card still sitting on an edge it
 * does not belong to steps off along its shortest escape, then overlaps are
 * re-resolved. Converges where the force alone reaches an equilibrium inside
 * the card.
 */
export function clearEdgeCrossings<T extends LayoutNode>(
  nodes: T[],
  edges: readonly GraphEdge[],
  { margin = 10, iterations = 30 }: { margin?: number; iterations?: number } = {},
): T[] {
  let next = nodes.map((node) => ({ ...node }));
  const halfW = NODE_W / 2 + margin;
  const halfH = NODE_H / 2 + margin;
  for (let iteration = 0; iteration < iterations; iteration++) {
    const byId = new Map(next.map((node) => [node.id, node]));
    let moved = false;
    for (const edge of edges) {
      const s = byId.get(edge.source);
      const t = byId.get(edge.target);
      if (!s || !t || s === t) continue;
      const ex = t.x - s.x;
      const ey = t.y - s.y;
      const lengthSq = ex * ex + ey * ey;
      if (lengthSq < 1) continue;
      for (const node of next) {
        if (node === s || node === t || node.pinned) continue;
        const u = ((node.x - s.x) * ex + (node.y - s.y) * ey) / lengthSq;
        if (u <= 0.05 || u >= 0.95) continue;
        const dx = node.x - (s.x + u * ex);
        const dy = node.y - (s.y + u * ey);
        const escapeX = halfW - Math.abs(dx);
        const escapeY = halfH - Math.abs(dy);
        if (escapeX <= 0 || escapeY <= 0) continue;
        moved = true;
        if (escapeX < escapeY) node.x += (dx >= 0 ? 1 : -1) * escapeX * 0.6;
        else node.y += (dy >= 0 ? 1 : -1) * escapeY * 0.6;
      }
    }
    next = resolveOverlaps(next, 5);
    if (!moved) break;
  }
  return next;
}

// ---------------------------------------------------------------------------
// Narrow canvases (phones): cards stack in columns and the camera fits the
// width at the readable scale, so the whole map is reachable by scrolling down
// instead of being cropped on both sides.
// ---------------------------------------------------------------------------

export const NARROW_CANVAS_PX = 640;
const COLUMN_GAP = NODE_W + 16;
const COLUMN_ROW_GAP = NODE_H + 24;
const COLUMN_PADDING = 16;

/** Readable cards that fit side by side in the free width (at least one). */
export function compactColumns(canvasWidth: number, insets: Insets = NO_INSETS): number {
  const free = canvasWidth - insets.left - insets.right - 2 * COLUMN_PADDING;
  const cardPx = (MIN_READABLE_CARD_W * COLUMN_GAP) / NODE_W;
  return Math.max(1, Math.floor(free / cardPx));
}

/** Stack cards in reading order into `columns` columns, centered on the origin. */
export function layoutColumns<T extends LayoutNode>(nodes: T[], columns: number): T[] {
  const cols = Math.max(1, Math.floor(columns));
  const rows = Math.ceil(nodes.length / cols);
  return nodes.map((node, index) => {
    const row = Math.floor(index / cols);
    const inRow = Math.min(cols, nodes.length - row * cols);
    const col = index % cols;
    return {
      ...node,
      x: -((inRow - 1) * COLUMN_GAP) / 2 + col * COLUMN_GAP,
      y: -((rows - 1) * COLUMN_ROW_GAP) / 2 + row * COLUMN_ROW_GAP,
      vx: 0,
      vy: 0,
    };
  });
}

/**
 * Fill the free canvas width with the map, never below the readable card
 * width. A map taller than the canvas is anchored at its top so the first
 * cards (the root) are on screen and the rest is one drag away.
 */
export function fitWidthViewBox(
  nodes: Array<Pick<LayoutNode, 'x' | 'y'>>,
  width: number,
  height: number,
  insets: Insets = NO_INSETS,
  padding = COLUMN_PADDING,
): ViewBox {
  if (nodes.length === 0) return fitViewBox(nodes, width, height, padding, insets);
  const canvasWidth = Math.max(320, width);
  const canvasHeight = Math.max(240, height);
  const freeWidth = Math.max(160, canvasWidth - insets.left - insets.right);
  const freeHeight = Math.max(120, canvasHeight - insets.top - insets.bottom);
  const xs = nodes.map((node) => node.x);
  const ys = nodes.map((node) => node.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const worldWidth = maxX - minX + NODE_W + padding * 2;
  const worldHeight = maxY - minY + NODE_H + padding * 2;
  const unit = Math.min(worldWidth / freeWidth, NODE_W / MIN_READABLE_CARD_W);
  const viewWidth = canvasWidth * unit;
  const viewHeight = canvasHeight * unit;
  const centerX = (minX + maxX) / 2;
  const freeCenterX = (insets.left + (canvasWidth - insets.right)) / 2;
  const fitsVertically = worldHeight <= freeHeight * unit;
  const y = fitsVertically
    ? (minY + maxY) / 2 - ((insets.top + (canvasHeight - insets.bottom)) / 2) * unit
    : minY - NODE_H / 2 - padding - insets.top * unit;
  return { x: centerX - freeCenterX * unit, y, width: viewWidth, height: viewHeight };
}

const OVERLAP_GAP_X = NODE_W + OVERLAP_MARGIN;
const OVERLAP_GAP_Y = NODE_H + OVERLAP_MARGIN;

/**
 * Push two overlapping cards apart along the axis they overlap least on; a
 * pinned card stays and the other one moves the whole way. Cards exactly above
 * each other part towards `tieSide`. True when the two overlapped.
 */
function separateCards(a: LayoutNode, b: LayoutNode, tieSide: number): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const overlapX = OVERLAP_GAP_X - Math.abs(dx);
  const overlapY = OVERLAP_GAP_Y - Math.abs(dy);
  if (overlapX <= 0 || overlapY <= 0) return false;
  const share = a.pinned || b.pinned ? 1 : 0.5;
  if (overlapX / OVERLAP_GAP_X < overlapY / OVERLAP_GAP_Y) {
    const shift = (Math.sign(dx) || tieSide) * overlapX * share;
    if (!a.pinned) a.x -= shift;
    if (!b.pinned) b.x += shift;
  } else {
    const shift = (Math.sign(dy) || 1) * overlapY * share;
    if (!a.pinned) a.y -= shift;
    if (!b.pinned) b.y += shift;
  }
  return true;
}

export function resolveOverlaps<T extends LayoutNode>(nodes: T[], iterations = 40): T[] {
  const next = nodes.map((node) => ({ ...node }));
  for (let iteration = 0; iteration < iterations; iteration++) {
    let moved = false;
    for (let i = 0; i < next.length; i++) {
      const tieSide = i % 2 ? 1 : -1;
      for (let j = i + 1; j < next.length; j++) {
        if (separateCards(next[i], next[j], tieSide)) moved = true;
      }
    }
    if (!moved) break;
  }
  return next;
}

// ---------------------------------------------------------------------------
// Overlay insets: which part of the canvas is covered by docked panels
// ---------------------------------------------------------------------------

type Rect = { left: number; top: number; right: number; bottom: number };

export function insetsFromOverlays(container: Rect, overlays: Rect[]): Insets {
  const insets: Insets = { ...NO_INSETS };
  for (const overlay of overlays) {
    const depths = {
      top: overlay.bottom - container.top,
      right: container.right - overlay.left,
      bottom: container.bottom - overlay.top,
      left: overlay.right - container.left,
    };
    const containerHeight = Math.max(1, container.bottom - container.top);
    const containerWidth = Math.max(1, container.right - container.left);
    // Dock to the side the overlay covers least, as a share of that axis: a
    // full-width bottom sheet is a bottom overlay even when it is taller than
    // the canvas is wide.
    const covered = (key: keyof Insets) =>
      depths[key] / (key === 'top' || key === 'bottom' ? containerHeight : containerWidth);
    const side = (Object.keys(depths) as Array<keyof Insets>).reduce((best, key) =>
      covered(key) < covered(best) ? key : best,
    );
    const containerSize = side === 'top' || side === 'bottom' ? containerHeight : containerWidth;
    insets[side] = Math.max(insets[side], Math.min(containerSize, Math.max(0, depths[side] + 12)));
  }
  return insets;
}

/** The record a map is about: the intent, or the sprint or project of a v1 graph. */
export function findRootNode<T extends GraphNode>(nodes: readonly T[]): T | undefined {
  return (
    nodes.find((node) => node.type === 'Intent') ??
    nodes.find((node) => node.type === 'Sprint' || node.type === 'Project') ??
    nodes[0]
  );
}

/**
 * How far each record is from `rootId` along the relations (either direction),
 * and the neighbor it was reached through. Records the root does not reach are
 * placed one step beyond the farthest one, without a parent.
 */
export function graphDepths(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  rootId: string | undefined,
): Map<string, { depth: number; parent: string | null }> {
  const depths = new Map<string, { depth: number; parent: string | null }>();
  const known = new Set(nodes.map((node) => node.id));
  if (rootId === undefined || !known.has(rootId)) {
    for (const node of nodes) depths.set(node.id, { depth: 0, parent: null });
    return depths;
  }
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (!known.has(edge.source) || !known.has(edge.target)) continue;
    adjacency.set(edge.source, [...(adjacency.get(edge.source) ?? []), edge.target]);
    adjacency.set(edge.target, [...(adjacency.get(edge.target) ?? []), edge.source]);
  }
  depths.set(rootId, { depth: 0, parent: null });
  const queue = [rootId];
  let farthest = 0;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const depth = depths.get(queue[cursor])!.depth;
    for (const neighbor of adjacency.get(queue[cursor]) ?? []) {
      if (depths.has(neighbor)) continue;
      depths.set(neighbor, { depth: depth + 1, parent: queue[cursor] });
      farthest = Math.max(farthest, depth + 1);
      queue.push(neighbor);
    }
  }
  for (const node of nodes) {
    if (!depths.has(node.id)) depths.set(node.id, { depth: farthest + 1, parent: null });
  }
  return depths;
}

export const DENSE_GRAPH_THRESHOLD = 80;
const DENSE_RING_SPACING = 232;
const denseNodePriority = (node: GraphNode) => (SHARED_KNOWLEDGE_TYPES.has(node.type) ? 1 : 0);

/** Stable layout for networks too large for pairwise force simulation. */
export function layoutDenseGraph(rawNodes: GraphNode[], edges: GraphEdge[]): LayoutNode[] {
  if (rawNodes.length === 0) return [];
  const nodes = rawNodes.map((node) => ({
    ...node,
    label: deriveNodeLabel(node),
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
  }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, new Set());
    if (!adjacency.has(edge.target)) adjacency.set(edge.target, new Set());
    adjacency.get(edge.source)!.add(edge.target);
    adjacency.get(edge.target)!.add(edge.source);
  }

  const root = findRootNode(nodes)!;
  const seen = new Set([root.id]);
  const ordered: LayoutNode[] = [];
  const queue = [root];
  const sortNeighbors = (ids: Set<string>) =>
    [...ids]
      .map((id) => byId.get(id))
      .filter((node): node is LayoutNode => Boolean(node))
      .toSorted(
        (a, b) =>
          denseNodePriority(a) - denseNodePriority(b) ||
          TYPE_HIERARCHY.indexOf(a.type) - TYPE_HIERARCHY.indexOf(b.type) ||
          a.label.localeCompare(b.label) ||
          a.id.localeCompare(b.id),
      );

  for (let index = 0; index < queue.length; index++) {
    for (const neighbor of sortNeighbors(adjacency.get(queue[index].id) ?? new Set())) {
      if (seen.has(neighbor.id)) continue;
      seen.add(neighbor.id);
      queue.push(neighbor);
      ordered.push(neighbor);
    }
  }
  ordered.push(
    ...nodes.filter((node) => !seen.has(node.id)).toSorted((a, b) => a.id.localeCompare(b.id)),
  );

  // Keep a small, useful neighborhood around the intent. Place every other node
  // on progressively larger rings, with enough spacing to preserve independent
  // click targets when users zoom into the map.
  const firstRing = ordered.slice(0, 8);
  firstRing.forEach((node, index) => {
    const angle = (2 * Math.PI * index) / firstRing.length - Math.PI / 2;
    node.x = 255 * Math.cos(angle);
    node.y = 255 * Math.sin(angle);
  });
  let ring = 0;
  for (let cursor = firstRing.length; cursor < ordered.length; ring++) {
    const radius = 510 + ring * DENSE_RING_SPACING;
    const capacity = Math.max(12, Math.floor((2 * Math.PI * radius) / DENSE_RING_SPACING));
    const batch = ordered.slice(cursor, cursor + capacity);
    cursor += batch.length;
    batch.forEach((node, index) => {
      const angle = (2 * Math.PI * index) / batch.length + ((ring % 2) * Math.PI) / batch.length;
      node.x = radius * Math.cos(angle);
      node.y = radius * Math.sin(angle);
    });
  }
  return nodes;
}

export function fitViewBox(
  nodes: Array<Pick<LayoutNode, 'x' | 'y'>>,
  width: number,
  height: number,
  padding = 48,
  insets: Insets = NO_INSETS,
  /** Smallest world length of one screen pixel: keeps a fit from zooming in further. */
  minUnit = 0,
): ViewBox {
  if (nodes.length === 0) return { x: -400, y: -300, width: 800, height: 600 };
  const canvasWidth = Math.max(320, width);
  const canvasHeight = Math.max(240, height);
  const freeWidth = Math.max(160, canvasWidth - insets.left - insets.right);
  const freeHeight = Math.max(120, canvasHeight - insets.top - insets.bottom);
  const xs = nodes.map((node) => node.x);
  const ys = nodes.map((node) => node.y);
  let worldWidth = Math.max(NODE_W, Math.max(...xs) - Math.min(...xs) + NODE_W + padding * 2);
  let worldHeight = Math.max(NODE_H, Math.max(...ys) - Math.min(...ys) + NODE_H + padding * 2);
  const aspect = freeWidth / freeHeight;
  if (worldWidth / worldHeight < aspect) worldWidth = worldHeight * aspect;
  else worldHeight = worldWidth / aspect;
  const centerX = (Math.max(...xs) + Math.min(...xs)) / 2;
  const centerY = (Math.max(...ys) + Math.min(...ys)) / 2;
  const unit = Math.max(worldWidth / freeWidth, minUnit);
  worldWidth = freeWidth * unit;
  worldHeight = freeHeight * unit;
  return {
    x: centerX - worldWidth / 2 - insets.left * unit,
    y: centerY - worldHeight / 2 - insets.top * unit,
    width: worldWidth + (insets.left + insets.right) * unit,
    height: worldHeight + (insets.top + insets.bottom) * unit,
  };
}

/**
 * The whole map in the free canvas area, however small the cards get, and
 * never closer than actual size. The overview a camera flight starts from, and
 * the frame of a replay.
 */
export function overviewViewBox(
  nodes: Array<Pick<LayoutNode, 'x' | 'y'>>,
  width: number,
  height: number,
  insets: Insets = NO_INSETS,
): ViewBox {
  return fitViewBox(nodes, width, height, 48, insets, 1);
}

/** Center `node` in the part of the canvas left free by overlays, at a readable scale. */
export function focusedViewBoxWithin(
  node: Pick<LayoutNode, 'x' | 'y'>,
  width: number,
  height: number,
  insets: Insets,
  targetNodeWidth = MIN_READABLE_CARD_W,
): ViewBox {
  const canvasWidth = Math.max(320, width);
  const canvasHeight = Math.max(240, height);
  const unit = NODE_W / targetNodeWidth;
  const worldWidth = Math.max(300, canvasWidth * unit);
  const worldHeight = worldWidth * (canvasHeight / canvasWidth);
  const freeCenterX = (insets.left + (canvasWidth - insets.right)) / 2;
  const freeCenterY = (insets.top + (canvasHeight - insets.bottom)) / 2;
  return {
    x: node.x - freeCenterX * unit,
    y: node.y - freeCenterY * unit,
    width: worldWidth,
    height: worldHeight,
  };
}

/** How far the window `min`..`max` has to move to hold `from`..`to`, centered when that is longer. */
function shiftToHold(from: number, to: number, min: number, max: number): number {
  if (to - from > max - min) return (from + to) / 2 - (min + max) / 2;
  if (from < min) return from - min;
  return to > max ? to - max : 0;
}

/**
 * How far the camera has to move, at the zoom it has, for the card of `node`
 * to be inside the part of the canvas left free by overlays. Nothing when the
 * card is already there.
 */
export function cardRevealOffset(
  view: ViewBox,
  node: Pick<LayoutNode, 'x' | 'y'>,
  width: number,
  insets: Insets = NO_INSETS,
): { x: number; y: number } {
  const unit = view.width / Math.max(1, width);
  return {
    x: shiftToHold(
      node.x - NODE_W / 2,
      node.x + NODE_W / 2,
      view.x + insets.left * unit,
      view.x + view.width - insets.right * unit,
    ),
    y: shiftToHold(
      node.y - NODE_H / 2,
      node.y + NODE_H / 2,
      view.y + insets.top * unit,
      view.y + view.height - insets.bottom * unit,
    ),
  };
}

/**
 * The start of a layout that reads downward (the phase hierarchy) at a readable
 * scale: centered sideways in the free canvas area, its first row just below
 * the top edge with room for the band heading.
 */
export function topViewBox(
  nodes: Array<Pick<LayoutNode, 'x' | 'y'>>,
  width: number,
  height: number,
  insets: Insets = NO_INSETS,
): ViewBox {
  const canvasWidth = Math.max(320, width);
  const canvasHeight = Math.max(240, height);
  const unit = NODE_W / MIN_READABLE_CARD_W;
  const xs = nodes.map((node) => node.x);
  const centerX = nodes.length > 0 ? (Math.max(...xs) + Math.min(...xs)) / 2 : 0;
  const top = nodes.length > 0 ? Math.min(...nodes.map((node) => node.y)) - 70 : 0;
  const freeCenterX = (insets.left + (canvasWidth - insets.right)) / 2;
  return {
    x: centerX - freeCenterX * unit,
    y: top - insets.top * unit,
    width: canvasWidth * unit,
    height: canvasHeight * unit,
  };
}

/** Whether a camera fit of `nodes` keeps cards at or above the 11px type floor. */
export function fitsReadably(
  nodes: Array<Pick<LayoutNode, 'x' | 'y'>>,
  width: number,
  height: number,
  insets: Insets = NO_INSETS,
): boolean {
  const fit = fitViewBox(nodes, width, height, 48, insets);
  return (NODE_W * Math.max(320, width)) / fit.width >= MIN_READABLE_CARD_W;
}

/**
 * Fit everything when cards stay at or above the 11px type floor; otherwise
 * center the preferred node (selection, else the intent) at a readable scale.
 */
export function readableViewBox(
  nodes: LayoutNode[],
  width: number,
  height: number,
  insets: Insets = NO_INSETS,
  preferred?: Pick<LayoutNode, 'x' | 'y'> | null,
): ViewBox {
  if (nodes.length === 0 || fitsReadably(nodes, width, height, insets)) {
    return fitViewBox(nodes, width, height, 48, insets);
  }
  return focusedViewBoxWithin(preferred ?? findRootNode(nodes)!, width, height, insets);
}

// ---------------------------------------------------------------------------
// Zoom log-scale helpers: t ∈ [0,1] → width = 12000*(300/12000)^t
// ---------------------------------------------------------------------------

export const ZOOM_MIN_W = 300;
export const ZOOM_MAX_W = 12000;
const ZOOM_LOG_RATIO = Math.log(ZOOM_MIN_W / ZOOM_MAX_W);

export function widthToSliderT(w: number): number {
  return Math.log(w / ZOOM_MAX_W) / ZOOM_LOG_RATIO;
}

export function sliderTToWidth(t: number): number {
  return ZOOM_MAX_W * Math.pow(ZOOM_MIN_W / ZOOM_MAX_W, t);
}
