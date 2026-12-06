import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { ISSUE_TYPE, LABELS, TITLE, reportContainerScan } from '../container-scan-issue.mjs';
import { BOT } from '../tracking-issue.mjs';

const context = {
  repo: { owner: 'acme', repo: 'app' },
  serverUrl: 'https://github.example',
  runId: 42,
};
const runUrl = 'https://github.example/acme/app/actions/runs/42';
const job = (name, conclusion, steps = []) => ({
  name,
  conclusion,
  steps,
  html_url: `https://github.example/acme/app/actions/runs/42/job/${name.length}`,
});

function fakeGithub({ issues = [], jobs = [], jobsError = null } = {}) {
  const calls = { jobs: [], list: [], create: [], update: [], comment: [] };
  const listForRepo = async () => {};
  const listJobsForWorkflowRun = async () => {};
  const github = {
    paginate: async (fn, params) => {
      if (fn === listJobsForWorkflowRun) {
        calls.jobs.push(params);
        if (jobsError) throw jobsError;
        return jobs;
      }
      assert.equal(fn, listForRepo);
      calls.list.push(params);
      return issues;
    },
    rest: {
      actions: { listJobsForWorkflowRun },
      issues: {
        listForRepo,
        create: async (params) => {
          calls.create.push(params);
          return { data: { number: 7 } };
        },
        update: async (params) => {
          calls.update.push(params);
          return { data: {} };
        },
        createComment: async (params) => {
          calls.comment.push(params);
          return { data: {} };
        },
      },
    },
  };
  return { github, calls };
}

const tracked = { number: 3, title: TITLE, user: { login: BOT } };
const writes = (calls) => calls.create.length + calls.update.length + calls.comment.length;

test('a failed scan with no open tracking issue creates one listing the failed images', async () => {
  const { github, calls } = fakeGithub({
    jobs: [
      job('scan (agentcore)', 'success'),
      job('scan (yjs-server)', 'failure', [
        { name: 'Build image', conclusion: 'failure' },
        { name: 'Write SARIF report', conclusion: 'failure' },
        { name: 'Upload SARIF report', conclusion: 'skipped' },
      ]),
      job('report', null),
    ],
  });
  const result = await reportContainerScan({ github, context, result: 'failure' });
  assert.deepEqual(result, { action: 'created', number: 7 });
  assert.deepEqual(calls.jobs, [{ owner: 'acme', repo: 'app', run_id: 42, per_page: 100 }]);
  const [created] = calls.create;
  assert.equal(created.title, TITLE);
  assert.deepEqual(created.labels, LABELS);
  assert.equal(created.type, ISSUE_TYPE);
  assert.match(created.body, new RegExp(`Last run: ${runUrl}`));
  assert.match(
    created.body,
    /- scan \(yjs-server\): failure, step "Build image", "Write SARIF report" \(https:\/\/github\.example\//,
  );
  assert.match(created.body, /rate limit \(429\)/);
  assert.doesNotMatch(created.body, /scan \(agentcore\)|- report/);
});

test('a timed-out scan job keeps the issue open', async () => {
  const { github, calls } = fakeGithub({
    issues: [tracked],
    jobs: [job('scan (agentcore)', 'failure'), job('scan (yjs-server)', 'success')],
  });
  const result = await reportContainerScan({ github, context, result: 'failure' });
  assert.deepEqual(result, { action: 'updated', number: 3 });
  assert.equal(calls.update.length, 1);
  assert.equal(calls.update[0].issue_number, 3);
  assert.match(calls.update[0].body, /- scan \(agentcore\): failure/);
  assert.equal(calls.create.length, 0);
});

test('a job list error still opens the issue, without the list', async () => {
  const { github, calls } = fakeGithub({ jobsError: new Error('API rate limit exceeded') });
  const warnings = [];
  const result = await reportContainerScan({
    github,
    context,
    result: 'failure',
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(result, { action: 'created', number: 7 });
  assert.match(calls.create[0].body, /did not report which scan failed/);
  assert.match(warnings.join('\n'), /API rate limit exceeded/);
});

test('a failure without a failed scan job still reports the run', async () => {
  const { github, calls } = fakeGithub({ jobs: [job('scan (agentcore)', 'success')] });
  await reportContainerScan({ github, context, result: 'failure' });
  assert.match(calls.create[0].body, /did not report which scan failed/);
  assert.match(calls.create[0].body, new RegExp(runUrl));
});

test('a passing scan comments on and closes the open tracking issue', async () => {
  const { github, calls } = fakeGithub({ issues: [tracked] });
  const result = await reportContainerScan({ github, context, result: 'success' });
  assert.deepEqual(result, { action: 'closed', number: 3 });
  assert.equal(calls.jobs.length, 0);
  assert.match(calls.comment[0].body, new RegExp(runUrl));
  assert.deepEqual(calls.update, [
    { owner: 'acme', repo: 'app', issue_number: 3, state: 'closed', state_reason: 'completed' },
  ]);
});

test('a passing scan with no tracking issue changes nothing', async () => {
  const { github, calls } = fakeGithub();
  assert.deepEqual(await reportContainerScan({ github, context, result: 'success' }), {
    action: 'none',
  });
  assert.equal(writes(calls), 0);
});

test('a skipped or cancelled scan leaves the tracking issue alone', async () => {
  for (const result of ['skipped', 'cancelled']) {
    const { github, calls } = fakeGithub({ issues: [tracked] });
    assert.deepEqual(await reportContainerScan({ github, context, result }), { action: 'none' });
    assert.equal(calls.jobs.length + calls.list.length + writes(calls), 0, result);
  }
});

test('issues a person opened are not reused', async () => {
  const { github, calls } = fakeGithub({
    issues: [{ number: 9, title: TITLE, user: { login: 'someone' } }],
    jobs: [job('scan (agentcore)', 'failure')],
  });
  await reportContainerScan({ github, context, result: 'failure' });
  assert.equal(calls.create.length, 1);
  assert.equal(calls.update.length, 0);
});

const workflow = yaml.load(
  readFileSync(new URL('../../.github/workflows/container-images.yml', import.meta.url), 'utf8'),
);

test('only weekly and manual runs in the upstream repository report, unless cancelled', () => {
  const report = workflow.jobs.report;
  assert.equal(report.needs, 'scan');
  assert.match(report.if, /^\$\{\{ !cancelled\(\) && /);
  assert.doesNotMatch(report.if, /always\(\)|pull_request|push/);
  assert.match(report.if, /github\.event_name == 'schedule'/);
  assert.match(report.if, /github\.event_name == 'workflow_dispatch'/);
  assert.ok(workflow.on.workflow_dispatch !== undefined);
  assert.match(report.if, /github\.repository == 'aws-samples\/sample-collaborative-ai-dlc'/);
  assert.ok(workflow.on.schedule.length > 0);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(report.permissions, { actions: 'read', contents: 'read', issues: 'write' });
});

test('the report job checks out only the issue scripts and passes the scan result', () => {
  const steps = workflow.jobs.report.steps;
  const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with.path, 'trusted');
  assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
  assert.deepEqual(checkout.with['sparse-checkout'].trim().split('\n'), [
    '/scripts/container-scan-issue.mjs',
    '/scripts/tracking-issue.mjs',
  ]);
  const script = steps.find((s) => s.uses?.startsWith('actions/github-script@'));
  assert.match(script.uses, /@[0-9a-f]{40}$/);
  assert.match(script.with.script, /\/trusted\/scripts\/container-scan-issue\.mjs/);
  assert.equal(script.env.RESULT, '${{ needs.scan.result }}');
});
