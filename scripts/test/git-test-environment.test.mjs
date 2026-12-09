import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitTestEnvironment } from '../../test/git-environment.js';

test('fixtures ignore ambient signing and hook repository state but honor explicit config', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'git-test-environment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const globalConfig = path.join(root, 'developer.gitconfig');
  writeFileSync(
    globalConfig,
    '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = missing-fixture-signer\n[init]\n\tdefaultBranch = personal\n',
  );
  const ambient = {
    ...process.env,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_DIR: path.join(root, 'parent.git'),
    GIT_WORK_TREE: path.join(root, 'parent'),
    GIT_INDEX_FILE: path.join(root, 'parent.index'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'true',
    GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true'",
    GIT_AUTHOR_NAME: 'Ambient author',
  };
  const env = gitTestEnvironment(ambient);
  const cwd = path.join(root, 'fixture');
  mkdirSync(cwd);
  const git = (...args) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 5000 }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '--allow-empty', '-qm', 'seed');
  const commit = git('cat-file', 'commit', 'HEAD');
  assert.match(commit, /author Fixture <fixture@example.invalid>/);
  assert.doesNotMatch(commit, /gpgsig/);
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(ambient.GIT_CONFIG_GLOBAL, globalConfig);
  assert.match(readFileSync(globalConfig, 'utf8'), /gpgsign = true/);

  // Isolation is a default, not a blanket override masking config behavior.
  const explicit = { ...env, GIT_CONFIG_GLOBAL: globalConfig };
  assert.throws(
    () =>
      execFileSync('git', ['commit', '--allow-empty', '-qm', 'must fail signing'], {
        cwd,
        env: explicit,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 5000,
      }),
    /missing-fixture-signer/,
  );
});

test('test-process setup isolates child Git without changing the launching environment', () => {
  const setup = new URL('../../test/git-environment-setup.js', import.meta.url);
  const env = { ...process.env, GIT_DIR: '/missing-parent-repository', GIT_CONFIG_COUNT: '99' };
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      setup.href,
      '--input-type=module',
      '-e',
      `import {execFileSync} from 'node:child_process';
       execFileSync('git', ['config', '--global', '--add', 'safe.directory', '/fixture']);
       console.log(execFileSync('git', ['config', '--global', '--get', 'safe.directory'], {encoding:'utf8'}).trim());
       console.log(process.env.GIT_DIR ?? 'no-parent-repository');`,
    ],
    { env, encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(output.trim(), '/fixture\nno-parent-repository');
  assert.equal(env.GIT_CONFIG_COUNT, '99');
});
