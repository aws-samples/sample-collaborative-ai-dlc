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
  const label = type ? type.charAt(0).toUpperCase() + type.slice(1) : 'Issue';
  if (provider === 'jira-cloud') {
    return type ? `${label} ${resourceId}` : resourceId;
  }
  return `${label} #${resourceId.replace(/^#/, '')}`;
}
