import { uiI18n } from '@/lib/i18n';

export function issueTypeLabel(label: string) {
  const labels: Record<string, string> = {
    Epic: uiI18n.t('issueTypes.Epic'),
    Feature: uiI18n.t('issueTypes.Feature'),
    Story: uiI18n.t('issueTypes.Story'),
    'User Story': uiI18n.t('issueTypes.UserStory'),
    'Product Backlog Item': uiI18n.t('issueTypes.ProductBacklogItem'),
    Requirement: uiI18n.t('issueTypes.Requirement'),
    Task: uiI18n.t('issueTypes.Task'),
    Issue: uiI18n.t('issueTypes.Issue'),
    Bug: uiI18n.t('issueTypes.Bug'),
  };
  return Object.hasOwn(labels, label) ? labels[label] : label;
}

export interface TrackerSourceLabelInput {
  provider: string;
  resourceId: string;
  entityType?: string | null;
}

// Numeric issue/work-item IDs use "#"; Jira keys already include their project.
export function formatTrackerSourceLabel({
  provider,
  resourceId,
  entityType,
}: TrackerSourceLabelInput): string {
  const type = entityType?.trim();
  const label = issueTypeLabel(type ? type.charAt(0).toUpperCase() + type.slice(1) : 'Issue');
  if (provider === 'jira-cloud') {
    return type ? `${label} ${resourceId}` : resourceId;
  }
  return `${label} #${resourceId.replace(/^#/, '')}`;
}
