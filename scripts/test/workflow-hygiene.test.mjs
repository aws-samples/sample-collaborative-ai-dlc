import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';

const dir = new URL('../../.github/workflows/', import.meta.url);
const workflows = readdirSync(dir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, doc: yaml.load(readFileSync(new URL(name, dir), 'utf8')) }));

test('every job that runs on a runner has a timeout', () => {
  const missing = workflows.flatMap(({ name, doc }) =>
    Object.entries(doc.jobs)
      .filter(([, job]) => job['runs-on'] && typeof job['timeout-minutes'] !== 'number')
      .map(([id]) => `${name}:${id}`),
  );
  assert.deepEqual(missing, [], 'without timeout-minutes a hung job holds a runner for 6 hours');
});

// A job on the CodeBuild runner runs in the AWS account of the project, with
// its service role (docs/development/ci-runners.md). Only a run that this
// repository started may get it. A fork of the repository has no such runner,
// and a pull request from a fork or from Dependabot brings code or data that
// nobody with write access chose.
const OWN_RUN =
  "${{ github.repository == 'aws-samples/sample-collaborative-ai-dlc' && " +
  '(!github.event.pull_request || ' +
  '(github.event.pull_request.head.repo.id == github.event.repository.id && ' +
  "github.actor != 'dependabot[bot]')) && format('codebuild-collaborative-github-";

test('only runs that this repository started get the CodeBuild runner', () => {
  const unguarded = workflows.flatMap(({ name, doc }) =>
    Object.entries(doc.jobs)
      .filter(
        ([, job]) =>
          JSON.stringify([job['runs-on'], job.strategy?.matrix]).includes('codebuild-') &&
          !String(job['runs-on']).startsWith(OWN_RUN),
      )
      .map(([id]) => `${name}:${id}`),
  );
  assert.deepEqual(
    unguarded,
    [],
    'code of a fork would run in the AWS account, and a fork of the repository would wait for a runner it does not have',
  );
});

const triggers = (doc) =>
  typeof doc.on === 'string' ? [doc.on] : Array.isArray(doc.on) ? doc.on : Object.keys(doc.on);

// A concurrency group keeps one pending run: a later run in the same group
// replaces it even without cancel-in-progress. Runs outside pull requests
// therefore get a group of their own (the run id).
const PER_RUN_OUTSIDE_PRS = "github.event_name == 'pull_request' && github.ref || github.run_id";

test('runs on pushes and schedules are never cancelled by a later run', () => {
  const cancelling = workflows
    .filter(({ doc }) => triggers(doc).some((event) => event === 'push' || event === 'schedule'))
    .flatMap(({ name, doc }) =>
      [
        ['workflow', doc.concurrency],
        ...Object.entries(doc.jobs).map(([id, job]) => [id, job.concurrency]),
      ]
        .filter(
          ([, concurrency]) =>
            concurrency?.['cancel-in-progress'] === true &&
            !String(concurrency.group).includes(PER_RUN_OUTSIDE_PRS),
        )
        .map(([where]) => `${name}:${where}`),
    );
  assert.deepEqual(
    cancelling,
    [],
    'quick merges to main would leave earlier commits with cancelled checks',
  );
});

// A step with its own wait (actions/deploy-pages `timeout`, in milliseconds)
// must finish inside the job: a job timeout cancels the step mid-flight.
test('job timeouts leave room for the waits their steps configure', () => {
  const cut = workflows.flatMap(({ name, doc }) =>
    Object.entries(doc.jobs).flatMap(([id, job]) =>
      (job.steps ?? [])
        .filter((step) => Number(step.with?.timeout) >= job['timeout-minutes'] * 60_000)
        .map((step) => `${name}:${id}:${step.id ?? step.uses}`),
    ),
  );
  assert.deepEqual(cut, [], 'the job timeout would cancel the step before its own wait ends');
});
