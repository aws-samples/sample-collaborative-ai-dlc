import { syncTrackingIssue } from './tracking-issue.mjs';

// Turns the result of the weekly Container Images run into one tracking
// issue. Called by actions/github-script in .github/workflows/container-images.yml.
// A failed scheduled run notifies only the person who last edited the cron,
// so without the issue a failure goes unnoticed until the next image change.

export const TITLE = 'Weekly container image scan failed';
export const LABELS = ['area/ci', 'nfr/security'];
export const ISSUE_TYPE = 'Task';

const SCAN_JOB = /^scan \((.+)\)$/;

// A failure or a timeout leaves the images unscanned. If the jobs cannot be
// listed, the issue is still opened, without the list.
async function failedScans(github, repo, runId, warn) {
  try {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
      ...repo,
      run_id: runId,
      per_page: 100,
    });
    return jobs.filter((job) => SCAN_JOB.test(job.name) && job.conclusion !== 'success');
  } catch (error) {
    warn(`Could not list the jobs of run ${runId}: ${error.message}`);
    return [];
  }
}

const failedSteps = (job) =>
  (job.steps ?? []).filter((step) => step.conclusion === 'failure').map((step) => step.name);

export function issueBody(failed, runUrl) {
  const lines = failed.length
    ? failed.map((job) => {
        const steps = failedSteps(job);
        const where = steps.length ? `, step "${steps.join('", "')}"` : '';
        return `- ${job.name}: ${job.conclusion ?? 'not finished'}${where} (${job.html_url})`;
      })
    : ['- The run did not report which scan failed.'];
  return [
    'The weekly container image scan did not pass. This issue is updated by each scheduled run while the scan fails and closed by the first run that passes.',
    '',
    `Last run: ${runUrl}`,
    '',
    ...lines,
    '',
    'A failed "Fail on fixable HIGH or CRITICAL OS vulnerabilities" step usually means a published CVE has a fix: bump the base image pin. Both that step and "Build image" pull images anonymously from Public ECR, so a rate limit (429) or network error fails them too: read the log and re-run the job before changing the image.',
  ].join('\n');
}

export async function reportContainerScan({
  github,
  context,
  result,
  info = () => {},
  warn = () => {},
}) {
  if (result === 'skipped' || result === 'cancelled') {
    info(`The scan was ${result}; the tracking issue is unchanged.`);
    return { action: 'none' };
  }
  const repo = context.repo;
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const body =
    result === 'success'
      ? null
      : issueBody(await failedScans(github, repo, context.runId, warn), runUrl);
  return syncTrackingIssue({
    github,
    repo,
    title: TITLE,
    labels: LABELS,
    type: ISSUE_TYPE,
    body,
    closingComment: `The weekly container image scan passed in ${runUrl}. Closing.`,
    info,
    warn,
  });
}
