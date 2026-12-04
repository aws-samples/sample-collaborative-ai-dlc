import { useEffect, useState } from 'react';
import { formatTrackerSourceLabel } from '@/lib/trackerSourceLabel';
import type { IntentSource } from '@/services/intents';
import { trackersService } from '@/services/trackers';

export interface SelectedSourceIssue {
  bindingId: string;
  resourceId: string;
  entityType: string | null;
  title?: string;
}

export function TrackerSourceLabel({
  projectId,
  source,
  selectedIssue,
  includeTitle = false,
}: {
  projectId: string;
  source: IntentSource;
  selectedIssue?: SelectedSourceIssue;
  includeTitle?: boolean;
}) {
  const key = JSON.stringify([projectId, source.bindingId, source.resourceId]);
  const selectedType =
    selectedIssue?.bindingId === source.bindingId && selectedIssue.resourceId === source.resourceId
      ? selectedIssue.entityType
      : undefined;
  const selectedTitle =
    selectedIssue?.bindingId === source.bindingId && selectedIssue.resourceId === source.resourceId
      ? selectedIssue.title
      : undefined;
  const [loaded, setLoaded] = useState<{
    key: string;
    entityType: string | null;
    title?: string;
  } | null>(null);

  useEffect(() => {
    if (selectedType !== undefined && (!includeTitle || selectedTitle !== undefined)) return;
    let cancelled = false;
    // Older drafts retain provenance but not the provider's work-item type.
    // A disconnected tracker must not prevent opening the draft.
    trackersService
      .getIssue(projectId, source.bindingId, source.resourceId)
      .then((issue) => {
        if (!cancelled)
          setLoaded({ key, entityType: issue.entityType ?? null, title: issue.title });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    projectId,
    source.bindingId,
    source.resourceId,
    key,
    selectedType,
    selectedTitle,
    includeTitle,
  ]);

  const label = formatTrackerSourceLabel({
    ...source,
    entityType:
      selectedType !== undefined ? selectedType : loaded?.key === key ? loaded.entityType : null,
  });
  const title = selectedTitle ?? (loaded?.key === key ? loaded.title : undefined);
  return includeTitle && title ? `${label}: ${title}` : label;
}
