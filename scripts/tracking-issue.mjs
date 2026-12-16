// One tracking issue per scheduled check: opened by the first failing run,
// updated by the next ones and closed by the first run that passes. Used by
// the actions/github-script steps of the scheduled workflows.

export const BOT = 'github-actions[bot]';

// Only an open issue this workflow created, with the fixed title, is reused;
// an issue a person opened is left alone. The label is not part of the
// lookup, so removing it does not orphan the issue. The author is checked
// here rather than with the API's creator filter, whose matching of the bot
// login was not verified.
async function findTracking(github, repo, title) {
  const open = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: 'open',
    per_page: 100,
  });
  return open.find((i) => !i.pull_request && i.title === title && i.user?.login === BOT);
}

// The issue type is optional: a repository without the type, or a token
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

async function createIssue(github, fields, type, warn) {
  try {
    return await github.rest.issues.create({ ...fields, type });
  } catch (error) {
    if (!rejectsIssueType(error)) throw error;
    warn(`Issue type ${type} was rejected (${error.message}); creating without a type.`);
    return github.rest.issues.create(fields);
  }
}

// A null body means the check passed: the open tracking issue, if any, gets
// the closing comment and is closed. Otherwise the body replaces the open
// issue's body, or opens a new issue.
export async function syncTrackingIssue({
  github,
  repo,
  title,
  labels,
  type,
  body,
  closingComment,
  info = () => {},
  warn = () => {},
}) {
  const tracking = await findTracking(github, repo, title);

  if (body === null) {
    if (!tracking) {
      info('The check passed and no tracking issue is open.');
      return { action: 'none' };
    }
    await github.rest.issues.createComment({
      ...repo,
      issue_number: tracking.number,
      body: closingComment,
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

  if (tracking) {
    await github.rest.issues.update({ ...repo, issue_number: tracking.number, body });
    info(`Updated #${tracking.number}.`);
    return { action: 'updated', number: tracking.number };
  }
  const created = await createIssue(github, { ...repo, title, body, labels }, type, warn);
  info(`Created #${created.data.number}.`);
  return { action: 'created', number: created.data.number };
}
