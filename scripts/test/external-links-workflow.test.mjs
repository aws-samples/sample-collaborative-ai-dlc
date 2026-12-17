import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const workflow = yaml.load(read('.github/workflows/external-links.yml'));
const steps = (job) => workflow.jobs[job].steps;

test('external link check is scheduled or manual and never a pull request check', () => {
  assert.deepEqual(Object.keys(workflow.on).toSorted(), ['schedule', 'workflow_dispatch']);
  assert.equal(workflow.on.schedule.length, 1);
  assert.match(workflow.on.schedule[0].cron, /^\S+ \S+ \S+ \S+ \S+$/);
  assert.doesNotMatch(read('.github/workflows/external-links.yml'), /pull_request_target/);
});

test('the jobs run only in the upstream repository, not in forks', () => {
  const guard = "github.repository == 'aws-samples/sample-collaborative-ai-dlc'";
  assert.equal(workflow.jobs.check.if, guard);
  assert.equal(workflow.jobs.report.if, guard);
});

test('only the report job can write, and only to issues', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.check.permissions, undefined);
  assert.deepEqual(workflow.jobs.report.permissions, { contents: 'read', issues: 'write' });
  assert.equal(workflow.jobs.report.needs, 'check');
});

test('the report job checks out only the issue script, apart from the artifact', () => {
  const checkout = steps('report').find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with.path, 'trusted');
  assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
  assert.deepEqual(checkout.with['sparse-checkout'].trim().split('\n'), [
    '/scripts/external-links-issue.mjs',
    '/scripts/tracking-issue.mjs',
  ]);
  const download = steps('report').find((s) => s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.path, 'report');
  const script = steps('report').find((s) => s.uses?.startsWith('actions/github-script@'));
  assert.match(script.with.script, /\/trusted\/scripts\/external-links-issue\.mjs/);
  assert.match(script.with.script, /\/report\/out\.md/);
  assert.equal(script.env.EXIT_CODE, '${{ needs.check.outputs.exit_code }}');
});

test('actions are pinned by commit SHA and the checkout keeps no credentials', () => {
  for (const job of Object.keys(workflow.jobs)) {
    for (const step of steps(job).filter((s) => s.uses)) {
      assert.match(step.uses, /@[0-9a-f]{40}$/, step.uses);
    }
  }
  for (const job of Object.keys(workflow.jobs)) {
    const checkout = steps(job).find((s) => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['persist-credentials'], false, job);
  }
});

test('lychee reports through the exit code and reuses a cache', () => {
  const lychee = steps('check').find((s) => s.uses?.startsWith('lycheeverse/lychee-action@'));
  assert.equal(lychee.with.fail, false);
  assert.match(lychee.with.args, /--config lychee\.toml/);
  assert.match(lychee.with.args, /--cache(?=\s)/);
  assert.match(lychee.with.args, /--max-cache-age \d+d/);
  assert.match(lychee.with.args, /README\.md/);
  assert.match(lychee.with.args, /docs\/\*\*\/\*\.md/);
  const cache = steps('check').find((s) => s.uses?.startsWith('actions/cache@'));
  assert.equal(cache.with.path, '.lycheecache');
  assert.equal(cache.with.key, 'lychee-${{ github.run_id }}');
  assert.equal(cache.with['restore-keys'], 'lychee-');
  assert.match(read('lychee.toml'), /^cache_exclude_status = "400\.\."$/m);
  const upload = steps('check').find((s) => s.uses?.startsWith('actions/upload-artifact@'));
  const download = steps('report').find((s) => s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(upload.with.name, download.with.name);
  assert.equal(download.if, "needs.check.outputs.exit_code == '2'");
  assert.equal(workflow.jobs.check.outputs.exit_code, '${{ steps.lychee.outputs.exit_code }}');
});

test('lychee settings skip placeholders and known bot-blocked links', () => {
  const config = read('lychee.toml');
  assert.match(config, /^accept = \[.*"429".*\]$/m);
  assert.match(config, /^exclude_all_private = true$/m);
  assert.match(config, /'\^https\?:\/\/\(\[\^\/\]\*\\\.\)\?example\\\.\(com\|org\|net\)/);
  const slackPattern = config.match(/^\s*'([^']*slack[^']*)',$/m)?.[1];
  assert.ok(slackPattern);
  const slackExclusion = new RegExp(slackPattern);
  assert.match('https://slack.com/get-started#/createnew', slackExclusion);
  assert.match('https://slack.com/get-started', slackExclusion);
  assert.doesNotMatch('https://slack.com/another-page', slackExclusion);
});
