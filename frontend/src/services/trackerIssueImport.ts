import type { TrackerBinding } from './projects';
import { trackersService, type TrackerIssue } from './trackers';
import { buildSprintDescription } from '@/lib/buildSprintDescription';

/** Load the full issue brief; unavailable comments must not block importing the issue. */
export async function importTrackerIssue(
  projectId: string,
  binding: Pick<TrackerBinding, 'id' | 'provider'>,
  issue: TrackerIssue,
) {
  const [fullIssue, comments] = await Promise.all([
    binding.provider === 'azure-boards' || binding.provider === 'jira-cloud'
      ? trackersService.getIssue(projectId, binding.id, issue.resourceId)
      : Promise.resolve(issue),
    trackersService.listComments(projectId, binding.id, issue.resourceId).catch(() => []),
  ]);
  return { issue: fullIssue, prompt: buildSprintDescription(fullIssue, comments) };
}
