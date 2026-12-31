import { uiI18n } from '@/lib/i18n';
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
          warning = uiI18n.t('trackerIssueImport.couldNotLoadTheFullIssueDescription');
          return issue;
        })
      : Promise.resolve(issue),
    trackersService.listComments(projectId, binding.id, issue.resourceId).catch(() => []),
  ]);
  return { issue: fullIssue, prompt: buildSprintDescription(fullIssue, comments), warning };
}
