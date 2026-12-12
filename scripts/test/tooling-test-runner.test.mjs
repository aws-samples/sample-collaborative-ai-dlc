import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runner = fileURLToPath(new URL('../run-tooling-tests.mjs', import.meta.url));

const run = (t, source, { ci = '', args = [], native = false } = {}) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'tooling-test-runner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fixture.test.mjs');
  writeFileSync(file, source);
  // Require the launcher to establish isolation even inside an isolated test suite.
  const env = { ...process.env, CI: ci, GIT_CONFIG_NOSYSTEM: '0' };
  // Launch a separate test runner, not a child in this runner's test protocol.
  delete env.NODE_TEST_CONTEXT;
  const command = native ? ['--import', './test/git-environment-setup.js', '--test'] : [runner];
  const result = spawnSync(process.execPath, [...command, ...args, file], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  const probe = path.join(directory, 'worker-args.json');
  return {
    ...result,
    workerArgs: existsSync(probe) ? JSON.parse(readFileSync(probe, 'utf8')) : null,
  };
};

for (const [label, ci] of [
  ['local', ''],
  ['CI', 'true'],
]) {
  test(`${label} tooling run selects its worker budget and keeps Git isolation`, (t) => {
    const source = `import assert from 'node:assert/strict';
       import { execFileSync } from 'node:child_process';
       import { writeFileSync } from 'node:fs';
       import test from 'node:test';
       writeFileSync(new URL('./worker-args.json', import.meta.url),
         JSON.stringify(process.execArgv.filter(arg => arg.startsWith('--test-concurrency='))));
       test('worker budget and Git setup', () => {
         assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
         execFileSync('git', ['config', '--global', 'safe.directory', '/fixture']);
         assert.equal(execFileSync('git', ['config', '--global', '--get', 'safe.directory'],
           { encoding: 'utf8' }).trim(), '/fixture');
       });`;
    const result = run(t, source, { ci });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    if (ci) {
      // Node normalizes automatic concurrency in child args differently by version.
      const baseline = run(t, source, { ci, native: true });
      assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
      assert.deepEqual(result.workerArgs, baseline.workerArgs);
    } else {
      assert.deepEqual(result.workerArgs, ['--test-concurrency=2']);
    }
  });
}

test('tooling runner forwards test options and propagates failures', (t) => {
  const source = `import test from 'node:test';
    test('passing case', () => {});
    test('failing case', () => { throw new Error('expected fixture failure'); });`;
  const filtered = run(t, source, { args: ['--test-name-pattern=passing case'] });
  assert.equal(filtered.status, 0, filtered.stdout + filtered.stderr);

  const failure = run(t, source);
  assert.equal(failure.status, 1, failure.stdout + failure.stderr);
  assert.match(failure.stdout + failure.stderr, /expected fixture failure/);
});
