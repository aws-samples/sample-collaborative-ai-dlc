import { readFile } from 'node:fs/promises';
import { BOT, rejectsIssueType, syncTrackingIssue } from './tracking-issue.mjs';

// Turns the lychee result of the External Links workflow into one tracking
// issue. Called by actions/github-script in .github/workflows/external-links.yml.

export const TITLE = 'Broken external links in the documentation';
export const LABELS = ['area/docs'];
export const ISSUE_TYPE = 'Task';
export { BOT, rejectsIssueType };
// Issue bodies are limited to 65536 characters.
export const MAX_REPORT = 60000;
export const TRUNCATED = '\n\n_Report truncated. See the run for the full output._';

export function issueBody(report, runUrl) {
  const text = report.length > MAX_REPORT ? `${report.slice(0, MAX_REPORT)}${TRUNCATED}` : report;
  return [
    'The scheduled external link check found broken links. This issue is updated by each run while links stay broken and closed by the first run that finds none.',
    '',
    `Last run: ${runUrl}`,
    '',
    text,
  ].join('\n');
}

export async function reportExternalLinks({
  github,
  context,
  exitCode,
  reportPath,
  info = () => {},
  warn = () => {},
}) {
  if (exitCode !== '0' && exitCode !== '2') {
    throw new Error(`Unexpected lychee exit code: ${exitCode}`);
  }
  const repo = context.repo;
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const body = exitCode === '0' ? null : issueBody(await readFile(reportPath, 'utf8'), runUrl);
  return syncTrackingIssue({
    github,
    repo,
    title: TITLE,
    labels: LABELS,
    type: ISSUE_TYPE,
    body,
    closingComment: `No broken external links in ${runUrl}. Closing.`,
    info,
    warn,
  });
}
