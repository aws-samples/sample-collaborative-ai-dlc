import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { gitTestEnvironment } from '../../test/git-environment.js';

const hook = fileURLToPath(new URL('../../.husky/pre-commit', import.meta.url));

// Exercise the real hook's selection against a real Git index. Validation tools
// are stand-ins here; the actual suites must still be run for the change.
const fixture = (t, file, { deleted = false, failing = [], tracked = {} } = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pre-commit-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const log = path.join(root, 'commands.log');
  for (const tool of ['npm', 'npx', 'node', 'opengrep', 'terraform', 'tflint']) {
    writeFileSync(
      path.join(bin, tool),
      `#!/bin/sh\nprintf '%s\\n' '${tool}'" $*" >> "$HOOK_LOG"\n${failing.includes(tool) ? 'exit 3\n' : ''}`,
      { mode: 0o755 },
    );
  }
  const env = {
    ...gitTestEnvironment(),
    PATH: `${bin}${path.delimiter}/usr/bin:/bin`,
    HOOK_LOG: log,
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' });
  const commit = () =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'seed',
    );
  git('init', '-q', '-b', 'main');
  // Files already in the repository, so `git grep` sees them but they are not staged.
  for (const [name, text] of Object.entries(tracked)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
    git('add', name);
  }
  if (Object.keys(tracked).length > 0) commit();
  const files = [file].flat();
  for (const name of files) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), '// fixture\n');
    git('add', name);
  }
  if (deleted) {
    commit();
    git('rm', '-q', ...files);
  }
  execFileSync('/bin/sh', [hook], {
    cwd: root,
    env,
    stdio: 'pipe',
    timeout: 10_000,
  });
  return readFileSync(log, 'utf8').trim().split('\n');
};

test('ordinary backend changes retain affected-test selection and progress output', (t) => {
  const commands = fixture(t, 'lambda/demo/index.js');
  assert.deepEqual(
    commands.filter((command) => command.startsWith('npx vitest')),
    ['npx vitest run --changed --passWithNoTests --reporter=dot'],
  );
  assert.ok(commands.includes('npm run dep:check'));
});

test('changes to the hook run its tooling regression tests', (t) => {
  const commands = fixture(t, '.husky/pre-commit');
  assert.ok(commands.includes('npm run test:release'));
  assert.ok(commands.includes('npx vitest run --changed --passWithNoTests --reporter=dot'));
});

for (const file of ['vitest.config.js', 'test/setup.js', 'test/git-environment.js']) {
  test(`${file} changes require the full backend suite`, (t) => {
    const commands = fixture(t, file);
    assert.deepEqual(
      commands.filter((command) => command.startsWith('npx vitest')),
      ['npx vitest run --reporter=dot'],
    );
    if (file === 'test/git-environment.js') assert.ok(commands.includes('npm run test:release'));
  });
}

test('removing shared Git test setup also checks backend and tooling consumers', (t) => {
  const commands = fixture(t, 'test/git-environment.js', { deleted: true });
  assert.ok(commands.includes('npx vitest run --reporter=dot'));
  assert.ok(commands.includes('npm run test:release'));
  assert.equal(
    commands.some((command) => command.includes('--changed')),
    false,
  );
});

const terraformFmt = 'terraform -chdir=terraform fmt -check -recursive';
const tflint = 'tflint --chdir=terraform';
const nodeTests = (commands) => commands.filter((command) => command.startsWith('node --test'));
const vitestRun = (commands) =>
  commands.some((command) => command.startsWith('npx vitest run --passWithNoTests'));

// Tests that read Terraform test files by name, with and without the
// terraform/ prefix, and one that reads only configuration, so the
// selection can be told apart.
const tracked = {
  'scripts/test/reads-tests.test.mjs': '// lists terraform/tests/*.tftest.hcl\n',
  'scripts/test/reads-only-tests.test.mjs': '// lists tests/*.tftest.hcl\n',
  'scripts/test/reads-config.test.mjs': '// reads terraform/variables.tf\n',
  'lambda/demo/test/reads-config.test.js': '// reads terraform/main.tf\n',
};
const allReaders = [
  'node --test scripts/test/reads-config.test.mjs scripts/test/reads-only-tests.test.mjs scripts/test/reads-tests.test.mjs',
];
const testReaders = [
  'node --test scripts/test/reads-only-tests.test.mjs scripts/test/reads-tests.test.mjs',
];

// CI runs terraform fmt over every file it formats, test files included, so
// a commit that stages only a test file must be checked too.
for (const file of [
  'terraform/main.tf',
  'terraform/environments/demo.tfvars',
  ['terraform/main.tf', 'terraform/tests/demo.tftest.hcl'],
]) {
  test(`staging ${file} runs fmt, tflint and every Terraform text-reading test`, (t) => {
    const commands = fixture(t, file, { tracked });
    assert.ok(commands.includes(terraformFmt));
    assert.ok(commands.includes(tflint));
    assert.deepEqual(nodeTests(commands), allReaders);
    assert.ok(
      commands.includes('npx vitest run --passWithNoTests lambda/demo/test/reads-config.test.js'),
    );
  });
}

for (const file of [
  'terraform/tests/demo.tftest.hcl',
  'terraform/modules/demo/tests/demo.tftest.hcl',
  'terraform/tests/mocks/demo.tfmock.hcl',
  'terraform/queries/demo.tfquery.hcl',
]) {
  test(`staging ${file} runs fmt and only the tests that read test files`, (t) => {
    const commands = fixture(t, file, { tracked });
    assert.ok(commands.includes(terraformFmt));
    assert.equal(commands.includes(tflint), false);
    assert.deepEqual(nodeTests(commands), testReaders);
    assert.equal(vitestRun(commands), false);
  });
}

test('deleting a test file still runs the tests that read test files', (t) => {
  const commands = fixture(t, 'terraform/tests/demo.tftest.hcl', { tracked, deleted: true });
  assert.equal(commands.includes(terraformFmt), false);
  assert.deepEqual(nodeTests(commands), testReaders);
});

test('a test-only commit runs no node tests when none reads test files', (t) => {
  const commands = fixture(t, 'terraform/tests/demo.tftest.hcl');
  assert.ok(commands.includes(terraformFmt));
  assert.deepEqual(nodeTests(commands), []);
});

test('a Terraform formatting failure blocks the commit', (t) => {
  assert.throws(() => fixture(t, 'terraform/tests/demo.tftest.hcl', { failing: ['terraform'] }));
});

test('staging a non-Terraform file under terraform/ skips Terraform formatting', (t) => {
  assert.equal(fixture(t, 'terraform/README.md').includes(terraformFmt), false);
});
