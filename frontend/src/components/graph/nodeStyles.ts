import { uiI18n } from '@/lib/i18n';
// Shared v2 node/edge presentation vocabulary for the LIGHT graph surfaces
// (the graph-context popover and the derived-items list on the intent
// workbench). The full GraphCanvas keeps its own richer NODE_TYPES config —
// this map covers only what badges/labels outside the canvas need, so the two
// stay decoupled (changing a canvas color scheme never restyles the cards).

// Badge classes per vertex label (v2 intent graph vocabulary incl. the
// derived layer). Falls back to a muted badge for unknown labels.
export const NODE_TYPE_BADGES: Record<string, string> = {
  Intent: 'bg-red-500/15 text-red-600 border-red-500/30',
  Artifact: 'bg-cyan-500/15 text-cyan-600 border-cyan-500/30',
  Question: 'bg-sky-500/15 text-sky-600 border-sky-500/30',
  Steering: 'bg-rose-500/15 text-rose-600 border-rose-500/30',
  Discussion: 'bg-blue-500/15 text-blue-600 border-blue-500/30',
  TeamKnowledge: 'bg-fuchsia-500/15 text-fuchsia-600 border-fuchsia-500/30',
  LearningRule: 'bg-pink-500/15 text-pink-600 border-pink-500/30',
  // Derived layer (matches the GraphCanvas hues for recognition).
  Story: 'bg-green-500/15 text-green-600 border-green-500/30',
  Persona: 'bg-violet-500/15 text-violet-600 border-violet-500/30',
  Requirement: 'bg-orange-500/15 text-orange-600 border-orange-500/30',
  Component: 'bg-sky-500/15 text-sky-600 border-sky-500/30',
  Decision: 'bg-yellow-500/15 text-yellow-700 border-yellow-500/30',
  StoryMapEntry: 'bg-teal-500/15 text-teal-600 border-teal-500/30',
  Contract: 'bg-indigo-500/15 text-indigo-600 border-indigo-500/30',
  UnitOfWork: 'bg-amber-500/15 text-amber-600 border-amber-500/30',
  UnitPullRequest: 'bg-cyan-500/15 text-cyan-700 border-cyan-500/30',
};

export const nodeTypeBadge = (type: string): string =>
  NODE_TYPE_BADGES[type] ?? 'bg-muted text-muted-foreground';

// Just the text-color class from a node type's badge — for standalone glyphs
// (e.g. the derived-items row chevron) that want the hue without the pill.
export const nodeTypeTextColor = (type: string): string => {
  const match = nodeTypeBadge(type).match(/text-\S+/);
  return match ? match[0] : 'text-muted-foreground';
};

// Compact display names for narrow badges.
const SHORT_TYPES: Record<string, string> = {
  get Intent() {
    return uiI18n.t('intent.singular');
  },
  get Artifact() {
    return uiI18n.t('toolsRegistry.artifact');
  },
  get Question() {
    return uiI18n.t('discussionPanel.question');
  },
  get Steering() {
    return uiI18n.t('graphTypes.steering');
  },
  get Discussion() {
    return uiI18n.t('discussionPanel.discussion');
  },
  get Story() {
    return uiI18n.t('issueTypes.Story');
  },
  get Persona() {
    return uiI18n.t('blockFields.persona');
  },
  get Requirement() {
    return uiI18n.t('issueTypes.Requirement');
  },
  get Component() {
    return uiI18n.t('graphTypes.component');
  },
  get Decision() {
    return uiI18n.t('graphTypes.decision');
  },
  get Contract() {
    return uiI18n.t('graphTypes.contract');
  },

  get StoryMapEntry() {
    return uiI18n.t('graphTypes.map');
  },
  get UnitOfWork() {
    return uiI18n.t('graphNodePanel.unit');
  },
  get UnitPullRequest() {
    return uiI18n.t('graphTypes.unitPR');
  },
  get TeamKnowledge() {
    return uiI18n.t('nodeStyles.knowledge');
  },
  get LearningRule() {
    return uiI18n.t('workflowInsights.rule');
  },
};

export const shortNodeType = (type: string): string => SHORT_TYPES[type] ?? type;

// Humanized edge labels — the v2 intent-graph vocabulary (business edges,
// the derived projection, and the item↔item traceability edges the derive
// sweep materializes; see docs/v2-granular-graph.md).
export const EDGE_LABELS: Record<string, string> = {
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
  get RELATES_TO() {
    return uiI18n.t('graphTypes.relatesTo');
  },
  get DEPENDS_ON() {
    return uiI18n.t('graphTypes.dependsOn');
  },
  get INFLUENCES() {
    return uiI18n.t('graphTypes.influences');
  },
  get DISCUSSES() {
    return uiI18n.t('graphTypes.discusses');
  },
  get INFORMS() {
    return uiI18n.t('graphTypes.informs');
  },
  get REVISES() {
    return uiI18n.t('graphTypes.revises');
  },
  get CITES() {
    return uiI18n.t('graphTypes.cites');
  },
  get HAS_SECTION() {
    return uiI18n.t('nodeStyles.hasSection');
  },
  get HAS_ITEM() {
    return uiI18n.t('graphTypes.hasItem');
  },
  get COVERS() {
    return uiI18n.t('graphTypes.covers');
  },
  get FOR_PERSONA() {
    return uiI18n.t('nodeStyles.forPersona');
  },
  get IMPLEMENTS() {
    return uiI18n.t('graphTypes.implements');
  },
  get EXPOSES() {
    return uiI18n.t('graphTypes.exposes');
  },
  get CONSUMES_CONTRACT() {
    return uiI18n.t('nodeStyles.consumesContract');
  },
  get HAS_UNIT_PR() {
    return uiI18n.t('nodeStyles.hasUnitPR');
  },
};

export const humanEdgeLabel = (label: string): string =>
  EDGE_LABELS[label] ?? label.replace(/_/g, ' ').toLowerCase();
