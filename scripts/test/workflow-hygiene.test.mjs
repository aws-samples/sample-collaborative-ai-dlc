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
