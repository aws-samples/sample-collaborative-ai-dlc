import type { TrackerBinding } from './projects';
import { trackersService, type TrackerIssue } from './trackers';
import { buildSprintDescription } from '@/lib/buildSprintDescription';

/** Keep the selected brief usable if its full description or comments cannot be fetched. */
export async function importTrackerIssue(
  projectId: string,
  binding: Pick<TrackerBinding, 'id' | 'provider'>,
  issue: TrackerIssue,
) {
  let warning: string | undefined;
  const [fullIssue, comments] = await Promise.all([
    binding.provider === 'azure-boards' || binding.provider === 'jira-cloud'
      ? trackersService.getIssue(projectId, binding.id, issue.resourceId).catch(() => {
          warning =
            'Could not load the full issue description. The available issue text was imported; review it or select the issue again to retry.';
          return issue;
        })
      : Promise.resolve(issue),
    trackersService.listComments(projectId, binding.id, issue.resourceId).catch(() => []),
  ]);
  return { issue: fullIssue, prompt: buildSprintDescription(fullIssue, comments), warning };
}
