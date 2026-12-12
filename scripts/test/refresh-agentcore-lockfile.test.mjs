import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, 'scripts/refresh-agentcore-lockfile.mjs');

const manifest = JSON.stringify({ name: 'agentcore', dependencies: { a: '^1.0.0' } });
const lockfile = (resolved) =>
  JSON.stringify({ name: 'agentcore', packages: { '': {}, 'node_modules/a': { resolved } } });

// A fake npm that records where it ran, its arguments and the files it found,
// then writes the lockfile the test asks for. No real npm runs.
const run = ({ args = [], oldLock, writes }) => {
  const dir = mkdtempSync(join(tmpdir(), 'aidlc-agentcore-lock-test-'));
  try {
    const bin = join(dir, 'bin');
    const pkg = join(dir, 'pkg');
    mkdirSync(bin);
    mkdirSync(pkg);
    writeFileSync(join(pkg, 'package.json'), manifest);
    if (oldLock) writeFileSync(join(pkg, 'package-lock.json'), oldLock);
    writeFileSync(join(dir, 'writes.json'), writes);
    writeFileSync(
      join(bin, 'npm'),
      [
        '#!/bin/sh',
        `{ pwd; echo "$*"; ls; } > "${join(dir, 'npm-call.txt')}"`,
        `cp "${join(dir, 'writes.json')}" package-lock.json`,
      ].join('\n'),
    );
    chmodSync(join(bin, 'npm'), 0o755);
    const result = spawnSync(process.execPath, [script, ...args, pkg], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    const [cwd, npmArgs, ...files] = readFileSync(join(dir, 'npm-call.txt'), 'utf8')
      .trim()
      .split('\n');
    return {
      result,
      cwd,
      npmArgs,
      files,
      lock: readFileSync(join(pkg, 'package-lock.json'), 'utf8'),
      pkg,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const npmjs = 'https://registry.npmjs.org/a/-/a-1.0.1.tgz';

test('agentcore:lock writes the lockfile with npm outside the repository and the package', () => {
  const { result, cwd, npmArgs, files, lock, pkg } = run({
    oldLock: lockfile('https://registry.npmjs.org/a/-/a-1.0.0.tgz'),
    writes: lockfile(npmjs),
  });
  assert.equal(result.status, 0, result.stderr);
  // Only the lockfile is written: nothing is installed and no script runs.
  assert.equal(
    npmArgs,
    'install --package-lock-only --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/',
  );
  // Inside the repository npm resolves the root workspace and leaves this
  // lockfile alone.
  for (const parent of [root, pkg]) {
    assert.ok(relative(parent, cwd).startsWith('..'), `npm ran inside ${parent}: ${cwd}`);
  }
  // The current lockfile goes along, so versions that still fit stay locked.
  assert.deepEqual(files.toSorted(), ['package-lock.json', 'package.json']);
  assert.equal(lock, lockfile(npmjs));
});

test('agentcore:lock --update resolves every dependency again', () => {
  const { result, files, lock } = run({
    args: ['--update'],
    oldLock: lockfile('https://registry.npmjs.org/a/-/a-1.0.0.tgz'),
    writes: lockfile(npmjs),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(files, ['package.json']);
  assert.equal(lock, lockfile(npmjs));
});

test('agentcore:lock keeps the old lockfile when npm resolves from another registry', () => {
  // The image build downloads from the public registry.
  const old = lockfile('https://registry.npmjs.org/a/-/a-1.0.0.tgz');
  const { result, lock } = run({
    oldLock: old,
    writes: lockfile('https://npm.example.com/a/-/a-1.0.1.tgz'),
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside https:\/\/registry\.npmjs\.org\/: node_modules\/a/);
  assert.equal(lock, old);
});
