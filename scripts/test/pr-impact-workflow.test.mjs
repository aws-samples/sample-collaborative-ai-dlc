import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import yaml from 'js-yaml';

const load = (name) =>
  yaml.load(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'));

test('static reporting accepts normal PR events with no maintainer or publication-variable gate', () => {
  const workflow = load('pr-impact.yml');
  assert.deepEqual(workflow.on.pull_request_target.types, [
    'opened',
    'synchronize',
    'reopened',
    'ready_for_review',
    'edited',
  ]);
  assert.equal(workflow.jobs.analyze.if, undefined);
  assert.equal(workflow.jobs.publish.if, undefined);
  assert.match(workflow['run-name'], /PR impact map #/);
  assert.doesNotMatch(JSON.stringify(workflow), /author_association|PR_IMPACT_PUBLISH|secrets\./);
});

test('contributor source never becomes the controller checkout or an executable installation', () => {
  const workflow = load('pr-impact.yml');
  assert.deepEqual(workflow.jobs.analyze.permissions, {
    contents: 'read',
    'pull-requests': 'read',
  });
  for (const step of workflow.jobs.analyze.steps.filter((s) =>
    s.uses?.startsWith('actions/checkout@'),
  )) {
    assert.equal(step.with.ref, '${{ github.sha }}');
    assert.equal(step.with['persist-credentials'], false);
  }
  const code = workflow.jobs.analyze.steps.map((s) => s.run ?? '').join('\n');
  assert.match(code, /npm ci --ignore-scripts/);
  assert.doesNotMatch(
    code,
    /npm test|npm run build|pull_request\.head|head\.repo\.clone_url|git checkout.*head/,
  );
});

test('write tokens are limited to dependency-free trusted publishers with a shared lock', () => {
  const initial = load('pr-impact.yml').jobs.publish;
  const same = load('pr-quality.yml').jobs.comment;
  const fork = load('pr-quality-comment.yml');
  assert.equal(initial.permissions.contents, 'write');
  assert.equal(same.permissions.contents, 'write');
  assert.equal(fork.permissions.contents, 'write');
  assert.equal(initial.concurrency.group, same.concurrency.group);
  for (const job of [initial, same, fork.jobs.comment]) {
    const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['persist-credentials'], false);
    assert.match(checkout.with['sparse-checkout'], /pr-impact\/publish\.mjs/);
    assert.doesNotMatch(job.steps.map((s) => s.run ?? '').join('\n'), /npm|pip|git checkout/);
  }
  assert.equal(
    same.steps.find((s) => s.uses?.startsWith('actions/checkout@')).with.ref,
    '${{ github.event.repository.default_branch }}',
  );
});

test('publish downloads and binds the review signals of the attempt that uploaded them', () => {
  const { analyze, publish } = load('pr-impact.yml').jobs;
  const upload = analyze.steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with.name, 'review-signals-${{ github.run_attempt }}');
  const lookup = publish.steps.find((s) => s.id === 'signals');
  assert.match(lookup.with.script, /reviewSignalsArtifact\(/);
  assert.match(lookup.with.script, /GITHUB_RUN_ATTEMPT/);
  assert.equal(publish.permissions.actions, 'read');
  const download = publish.steps.find((s) => s.with?.path === 'review-report');
  assert.ok(publish.steps.indexOf(lookup) < publish.steps.indexOf(download));
  assert.equal(download.with.name, '${{ steps.signals.outputs.artifact }}');
  const publisher = publish.steps.find((s) => s.with?.script?.includes('publishReviewSignals'));
  assert.equal(publisher.env.SIGNALS_ATTEMPT, '${{ steps.signals.outputs.attempt }}');
  assert.match(publisher.with.script, /attempt: Number\(process\.env\.SIGNALS_ATTEMPT\)/);
});

const AsyncFunction = (async () => {}).constructor;
const runScript = (script, args) =>
  new AsyncFunction(...Object.keys(args), script)(...Object.values(args));

test('the attempt found by the lookup step reaches the publisher on a publish-only rerun', async (t) => {
  const { publish } = load('pr-impact.yml').jobs;
  const lookup = publish.steps.find((s) => s.id === 'signals');
  const publisher = publish.steps.find((s) => s.with?.script?.includes('publishReviewSignals'));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ['GITHUB_WORKSPACE', 'GITHUB_RUN_ATTEMPT', 'SIGNALS_ATTEMPT'])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  });

  // Lookup step: the real script and module, with the run's artifacts from the API.
  process.env.GITHUB_WORKSPACE = fileURLToPath(new URL('../..', import.meta.url));
  process.env.GITHUB_RUN_ATTEMPT = '2';
  const outputs = {};
  await runScript(lookup.with.script, {
    github: {
      rest: { actions: { listWorkflowRunArtifacts: 'artifacts' } },
      paginate: async () => [{ name: 'review-signals-1', expired: false }],
    },
    context: { repo: { owner: 'example', repo: 'project' }, runId: 123 },
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      warning: () => {},
    },
  });
  assert.deepEqual(outputs, { artifact: 'review-signals-1', attempt: 1 });

  // Publisher step: its env maps the output, and the script passes it as the attempt.
  assert.equal(publisher.env.SIGNALS_ATTEMPT, '${{ steps.signals.outputs.attempt }}');
  const workspace = await mkdtemp(join(tmpdir(), 'pr-impact-workflow-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, 'scripts/pr-impact'), { recursive: true });
  await writeFile(
    join(workspace, 'scripts/pr-impact/publish.mjs'),
    'export async function publishReviewSignals(args) { globalThis.publishedWith = args; }\n',
  );
  process.env.GITHUB_WORKSPACE = workspace;
  process.env.SIGNALS_ATTEMPT = String(outputs.attempt);
  await runScript(publisher.with.script, { github: {}, context: {}, core: { warning: () => {} } });
  assert.equal(globalThis.publishedWith.attempt, 1);
  assert.equal(globalThis.publishedWith.reportDirectory, `${workspace}/review-report`);
  delete globalThis.publishedWith;
});

test('fork tests retain their pull_request trigger and read-token execution boundary', () => {
  const workflow = load('pr-quality.yml');
  assert.ok(Object.hasOwn(workflow.on, 'pull_request'));
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.equal(workflow.permissions.contents, 'read');
  assert.match(workflow.jobs.coverage.steps.map((s) => s.run ?? '').join('\n'), /npm test/);
});
