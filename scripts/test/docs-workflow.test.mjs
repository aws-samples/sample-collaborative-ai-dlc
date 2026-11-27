import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const workflow = yaml.load(
  readFileSync(new URL('../../.github/workflows/docs.yml', import.meta.url), 'utf8'),
);
const PUBLISH_ONLY_FROM_MAIN =
  "github.event_name != 'pull_request' && github.ref == 'refs/heads/main'";
const steps = (job) => workflow.jobs[job].steps;
const allSteps = Object.values(workflow.jobs).flatMap((job) => job.steps);
const runs = steps('build')
  .map((s) => s.run ?? '')
  .join('\n');

test('docs workflow grants read-only access and the deploy job alone may publish', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs.deploy.permissions, { pages: 'write', 'id-token': 'write' });
  assert.equal(workflow.jobs.build.permissions, undefined);
  assert.equal(workflow.jobs.deploy.if, PUBLISH_ONLY_FROM_MAIN);
});

test('docs workflow runs on pull requests without secrets or pull_request_target', () => {
  assert.ok(workflow.on.pull_request, 'pull_request trigger');
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.doesNotMatch(JSON.stringify(workflow), /secrets\./);
  for (const path of ['scripts/check_docs.py', 'frontend/src/**']) {
    assert.ok(workflow.on.push.paths.includes(path), `push paths include ${path}`);
  }
  for (const path of [
    'docs/**',
    'zensical.toml',
    'pyproject.toml',
    'uv.lock',
    '.github/workflows/docs.yml',
    'scripts/check_docs.py',
    'frontend/src/**',
  ]) {
    assert.ok(workflow.on.pull_request.paths.includes(path), `pull_request paths include ${path}`);
  }
});

test('docs workflow checkouts do not persist credentials', () => {
  const checkouts = allSteps.filter((s) => s.uses?.startsWith('actions/checkout@'));
  assert.ok(checkouts.length > 0);
  for (const step of checkouts) assert.equal(step.with['persist-credentials'], false);
});

test('docs workflow pins every action to a commit and uv to an exact version with a cache', () => {
  for (const step of allSteps.filter((s) => s.uses)) {
    assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} is pinned to a commit`);
  }
  const uv = steps('build').find((s) => s.uses?.startsWith('astral-sh/setup-uv@'));
  assert.match(uv.with.version, /^\d+\.\d+\.\d+$/);
  assert.equal(uv.with['enable-cache'], true);
  assert.equal(uv.with['cache-dependency-glob'], 'uv.lock');
});

test('docs workflow installs from the lock, builds strictly and publishes only outside pull requests', () => {
  assert.match(runs, /uv sync --group docs --locked/);
  assert.match(runs, /zensical build --strict/);
  assert.match(runs, /check_docs\.py --phase pre/);
  assert.match(runs, /check_docs\.py --phase post/);
  assert.match(runs, /unittest discover/);
  assert.match(runs, /docs-check\/broken/);
  assert.match(workflow.concurrency['cancel-in-progress'], /pull_request/);
  const at = (pattern) => steps('build').findIndex((s) => pattern.test(s.run ?? ''));
  assert.ok(at(/--phase pre/) < at(/zensical build --strict/), 'pre checks run before the build');
  assert.ok(at(/zensical build --strict/) < at(/--phase post/), 'link check runs after the build');
  const upload = steps('build').find((s) => s.uses?.startsWith('actions/upload-pages-artifact@'));
  assert.equal(upload.if, PUBLISH_ONLY_FROM_MAIN);
  assert.deepEqual(workflow.jobs.deploy.needs, 'build');
});
