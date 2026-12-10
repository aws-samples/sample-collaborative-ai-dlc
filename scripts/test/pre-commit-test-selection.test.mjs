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
const fixture = (t, file, { deleted = false, failing = [] } = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pre-commit-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const log = path.join(root, 'commands.log');
  for (const tool of ['npm', 'npx', 'node', 'opengrep', 'terraform']) {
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
  git('init', '-q', '-b', 'main');
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), '// fixture\n');
  git('add', file);
  if (deleted) {
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'seed',
    );
    git('rm', file);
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

// CI runs terraform fmt over every file it formats, test files included, so
// a commit that stages only a test file must be checked too.
for (const file of [
  'terraform/main.tf',
  'terraform/tests/demo.tftest.hcl',
  'terraform/modules/demo/tests/demo.tftest.hcl',
  'terraform/tests/mocks/demo.tfmock.hcl',
  'terraform/environments/demo.tfvars',
]) {
  test(`staging ${file} checks Terraform formatting and runs the text-reading tests`, (t) => {
    const commands = fixture(t, file);
    assert.ok(commands.includes(terraformFmt));
    assert.ok(commands.some((command) => command.startsWith('node --test')));
    assert.ok(commands.some((command) => command.startsWith('npx vitest run --passWithNoTests')));
  });
}

test('a Terraform formatting failure blocks the commit', (t) => {
  assert.throws(() => fixture(t, 'terraform/tests/demo.tftest.hcl', { failing: ['terraform'] }));
});

test('staging a non-Terraform file under terraform/ skips Terraform formatting', (t) => {
  assert.equal(fixture(t, 'terraform/README.md').includes(terraformFmt), false);
});
