import { uiI18n } from '@/lib/i18n';
/**
 * Shared utility: build a single semantic focus sentence for an agent.
 * Used by AgentFocusCard and AgentStatusCards.
 */
import { semanticTool } from './toolLabels';
import type { SprintProgress } from '@/hooks/useObservability';
import type { Sprint } from '@/services/sprints';

export function buildFocusSentence(
  agentType: string | null | undefined,
  sprint: Sprint | null | undefined,
  progress: SprintProgress | null | undefined,
  lastTool: { name: string } | undefined,
): string {
  const role = agentType ? agentType.replace(/[_-]/g, ' ') : uiI18n.t('settings.agent');
  const phase = sprint?.phase;

  if (lastTool) {
    const semantic = semanticTool(lastTool.name);
    if (phase === 'INCEPTION') {
      if (progress?.taskCount)
        return uiI18n.t('buildFocusSentence.rolePlanningTaskCountTasks', {
          role,
          taskCount: progress.taskCount,
        });
      if (progress?.requirementCount)
        return uiI18n.t('buildFocusSentence.requirements', {
          role,
          semantic,
          number: progress.requirementCount,
        });
      return `${role} — ${semantic}`;
    }
    if (phase === 'CONSTRUCTION') {
      const done = progress?.taskDoneCount ?? 0;
      const total = progress?.taskCount ?? 0;
      if (total > 0) return uiI18n.t('buildFocusSentence.tasks', { role, semantic, done, total });
      return `${role} — ${semantic}`;
    }
    return `${role} — ${semantic}`;
  }

  // No live tool — infer from graph state
  if (phase === 'INCEPTION') {
    if (!progress?.requirementCount)
      return uiI18n.t('buildFocusSentence.roleAnalyzingWorkspace', { role });
    if (!progress?.userStoryCount)
      return uiI18n.t('buildFocusSentence.roleAnalyzingRequirementCountRequirements', {
        role,
        requirementCount: progress.requirementCount,
      });
    if (!progress?.taskCount)
      return uiI18n.t('buildFocusSentence.roleWritingUserStories', { role });
    return uiI18n.t('buildFocusSentence.rolePlanningTaskCountTasks2', {
      role,
      taskCount: progress.taskCount,
    });
  }
  if (phase === 'CONSTRUCTION') {
    const done = progress?.taskDoneCount ?? 0;
    const total = progress?.taskCount ?? 0;
    if (total > 0)
      return uiI18n.t('buildFocusSentence.roleBuildingDoneTotalTasks', { role, done, total });
    return uiI18n.t('buildFocusSentence.roleSettingUpConstruction', { role });
  }
  if (phase === 'REVIEW') return uiI18n.t('buildFocusSentence.roleReviewingCode', { role });
  return uiI18n.t('buildFocusSentence.working', { role });
}
