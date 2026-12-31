import { uiI18n } from '@/lib/i18n';
/** Shared semantic tool label map — used by ActivityFeed and AgentFocusCard */
export const TOOL_LABELS: Record<string, string> = {
  get add_node() {
    return uiI18n.t('toolLabels.updatingGraph');
  },
  get update_node() {
    return uiI18n.t('toolLabels.updatingGraph');
  },
  get add_edge() {
    return uiI18n.t('toolLabels.updatingGraph');
  },
  get get_sprint_graph() {
    return uiI18n.t('toolLabels.readingSprintState');
  },
  get get_node() {
    return uiI18n.t('toolLabels.readingGraph');
  },
  get list_nodes() {
    return uiI18n.t('toolLabels.readingGraph');
  },
  get find_nodes() {
    return uiI18n.t('toolLabels.readingGraph');
  },
  get get_neighbors() {
    return uiI18n.t('toolLabels.readingGraph');
  },
  get get_dependency_chain() {
    return uiI18n.t('toolLabels.readingGraph');
  },
  get get_unblocked_tasks() {
    return uiI18n.t('toolLabels.checkingTaskQueue');
  },
  get launch_construction_agent() {
    return uiI18n.t('toolLabels.spawningAgent');
  },
  get trigger_pr_creation() {
    return uiI18n.t('toolLabels.creatingPR');
  },
  get ask_question() {
    return uiI18n.t('toolLabels.askingQuestion');
  },
  get get_previous_sprint_summary() {
    return uiI18n.t('toolLabels.loadingSprintHistory');
  },
  get get_previous_sprint_graph() {
    return uiI18n.t('toolLabels.loadingSprintHistory');
  },
  get carry_forward_knowledge() {
    return uiI18n.t('toolLabels.importingKnowledge');
  },
};

export function semanticTool(name: string): string {
  if (!name) return uiI18n.t('toolLabels.agentWorking');
  return TOOL_LABELS[name] ?? name.replace(/_/g, ' ');
}
