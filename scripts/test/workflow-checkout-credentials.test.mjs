import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import yaml from 'js-yaml';

const dir = new URL('../../.github/workflows/', import.meta.url);
const workflows = readdirSync(dir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, doc: yaml.load(readFileSync(new URL(name, dir), 'utf8')) }));

const steps = workflows.flatMap(({ name, doc }) =>
  Object.entries(doc.jobs).flatMap(([id, job]) =>
    (job.steps ?? []).map((step) => ({ where: `${name}:${id}`, step })),
  ),
);

test('checkouts never leave the token in the git config', () => {
  const persisted = steps
    .filter(({ step }) => step.uses?.startsWith('actions/checkout@'))
    .filter(({ step }) => step.with?.['persist-credentials'] !== false)
    .map(({ where }) => where);
  assert.deepEqual(persisted, [], 'later steps (npm ci, release checks) could read the token');
});

// The release jobs push with a token handed to the push step alone. Run the
// real step script against a git shim that records what the push would send.
test('release pushes send the token only through the step environment', () => {
  const pushes = steps.filter(({ step }) => /\bgit push\b/.test(step.run ?? ''));
  assert.deepEqual(pushes.map(({ where }) => where).toSorted(), [
    'prepare-release.yml:prepare',
    'release.yml:release',
  ]);

  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  for (const { where, step } of pushes) {
    assert.equal(step.env.GITHUB_TOKEN, '${{ github.token }}', where);
    const fixture = mkdtempSync(join(tmpdir(), 'aidlc-release-push-'));
    try {
      const env = { ...process.env };
      for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
      Object.assign(env, {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 'workflow-test',
        GIT_AUTHOR_EMAIL: 'workflow-test@example.com',
        GIT_COMMITTER_NAME: 'workflow-test',
        GIT_COMMITTER_EMAIL: 'workflow-test@example.com',
      });
      const repo = join(fixture, 'repo');
      mkdirSync(repo);
      const git = (...args) =>
        execFileSync(realGit, args, { cwd: repo, env, encoding: 'utf8' }).trim();
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'release');
      const bin = join(fixture, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'git'),
        [
          '#!/usr/bin/env bash',
          'if [[ "$1" == push ]]; then',
          '  printf "PUSH-HEADER=%s\\n" "$("$REAL_GIT" config --get http.https://github.com/.extraheader)"',
          '  exit 0',
          'fi',
          'exec "$REAL_GIT" "$@"',
          '',
        ].join('\n'),
      );
      chmodSync(join(bin, 'git'), 0o755);

      const result = spawnSync('bash', ['-e', '-c', step.run], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...env,
          PATH: `${bin}:${env.PATH}`,
          REAL_GIT: realGit,
          GITHUB_TOKEN: 'test-token',
          GITHUB_SHA: git('rev-parse', 'HEAD'),
          VERSION: '9.9.9',
          LINE: '9.9',
        },
      });
      assert.equal(result.status, 0, `${where}: ${result.stderr}`);
      const basic = Buffer.from('x-access-token:test-token').toString('base64');
      assert.match(
        result.stdout,
        new RegExp(`^PUSH-HEADER=AUTHORIZATION: basic ${basic}$`, 'm'),
        where,
      );
      assert.doesNotMatch(
        readFileSync(join(repo, '.git/config'), 'utf8'),
        /test-token|extraheader/,
        where,
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
});
