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

test('only the report job can write, and only to issues', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.jobs.check.permissions, undefined);
  assert.deepEqual(workflow.jobs.report.permissions, { issues: 'write' });
  assert.equal(workflow.jobs.report.needs, 'check');
  for (const step of steps('report')) {
    assert.doesNotMatch(step.uses ?? '', /^actions\/checkout@/);
  }
});

test('actions are pinned by commit SHA and the checkout keeps no credentials', () => {
  for (const job of Object.keys(workflow.jobs)) {
    for (const step of steps(job).filter((s) => s.uses)) {
      assert.match(step.uses, /@[0-9a-f]{40}$/, step.uses);
    }
  }
  const checkout = steps('check').find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);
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

test('lychee settings skip placeholders and accept rate limiting', () => {
  const config = read('lychee.toml');
  assert.match(config, /^accept = \[.*"429".*\]$/m);
  assert.match(config, /^exclude_all_private = true$/m);
  assert.match(config, /'\^https\?:\/\/\(\[\^\/\]\*\\\.\)\?example\\\.\(com\|org\|net\)/);
});
