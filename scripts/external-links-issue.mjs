import { readFile } from 'node:fs/promises';

// Turns the lychee result of the External Links workflow into one tracking
// issue. Called by actions/github-script in .github/workflows/external-links.yml.

export const TITLE = 'Broken external links in the documentation';
export const LABELS = ['area/docs'];
export const ISSUE_TYPE = 'Task';
export const BOT = 'github-actions[bot]';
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

// Only an open issue this workflow created, with the fixed title, is reused;
// an issue a person opened is left alone. The label is not part of the
// lookup, so removing it does not orphan the issue. The author is checked
// here rather than with the API's creator filter, whose matching of the bot
// login was not verified.
async function findTracking(github, repo) {
  const open = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: 'open',
    per_page: 100,
  });
  return open.find((i) => !i.pull_request && i.title === TITLE && i.user?.login === BOT);
}

// The issue type is optional: a repository without the Task type, or a token
// that cannot set types, gets a 422 naming the type field. The issue is then
// created without it. A 422 that lists other fields is not retried, even if
// its message contains the word "type"; the message is read only when the
// response has no field list.
export function rejectsIssueType(error) {
  if (error?.status !== 422) return false;
  const errors = error.response?.data?.errors;
  if (Array.isArray(errors) && errors.length > 0) return errors.some((e) => e?.field === 'type');
  return /\btype\b/i.test(String(error.message ?? ''));
}

async function createIssue(github, repo, body, warn) {
  const fields = { ...repo, title: TITLE, body, labels: LABELS };
  try {
    return await github.rest.issues.create({ ...fields, type: ISSUE_TYPE });
  } catch (error) {
    if (!rejectsIssueType(error)) throw error;
    warn(`Issue type ${ISSUE_TYPE} was rejected (${error.message}); creating without a type.`);
    return github.rest.issues.create(fields);
  }
}

export async function reportExternalLinks({
  github,
  context,
  exitCode,
  reportPath,
  info = () => {},
  warn = () => {},
}) {
  const repo = context.repo;
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const tracking = await findTracking(github, repo);

  if (exitCode === '0') {
    if (!tracking) {
      info('No broken links and no open tracking issue.');
      return { action: 'none' };
    }
    await github.rest.issues.createComment({
      ...repo,
      issue_number: tracking.number,
      body: `No broken external links in ${runUrl}. Closing.`,
    });
    await github.rest.issues.update({
      ...repo,
      issue_number: tracking.number,
      state: 'closed',
      state_reason: 'completed',
    });
    info(`Closed #${tracking.number}.`);
    return { action: 'closed', number: tracking.number };
  }

  if (exitCode !== '2') throw new Error(`Unexpected lychee exit code: ${exitCode}`);

  const body = issueBody(await readFile(reportPath, 'utf8'), runUrl);
  if (tracking) {
    await github.rest.issues.update({ ...repo, issue_number: tracking.number, body });
    info(`Updated #${tracking.number}.`);
    return { action: 'updated', number: tracking.number };
  }
  const created = await createIssue(github, repo, body, warn);
  info(`Created #${created.data.number}.`);
  return { action: 'created', number: created.data.number };
}
