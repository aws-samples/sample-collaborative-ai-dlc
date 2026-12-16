#!/usr/bin/env node

// Writes lambda/agentcore/package-lock.json, the lockfile the AgentCore image
// installs from with `npm ci`.
//
//   npm run agentcore:lock               # keep the locked versions, follow package.json
//   npm run agentcore:lock -- --update   # resolve every dependency again
//
// lambda/agentcore is a member of the root npm workspace, so `npm install` in
// that folder updates the root lockfile and never this one. This script copies
// package.json, and the current lockfile unless --update is given, to a
// temporary folder outside the repository, runs only
// `npm install --package-lock-only --ignore-scripts` there (nothing is
// installed and no package script runs), and copies the lockfile back.
//
// The lockfile changes the AgentCore image tag, so the next update rebuilds
// and pushes the image.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const registry = 'https://registry.npmjs.org/';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const update = args.includes('--update');
const unknown = args.filter((arg) => arg.startsWith('-') && arg !== '--update');
const positional = args.filter((arg) => !arg.startsWith('-'));
if (unknown.length > 0 || positional.length > 1) {
  console.error('usage: refresh-agentcore-lockfile.mjs [--update] [package folder]');
  process.exit(2);
}
const packageDir = resolve(positional[0] ?? join(root, 'lambda', 'agentcore'));
const lockfile = join(packageDir, 'package-lock.json');

const inside = (parent, path) => {
  const rel = relative(parent, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

const work = mkdtempSync(join(tmpdir(), 'agentcore-lock-'));
try {
  // Inside the repository npm would find the workspace root again.
  if (inside(root, work) || inside(packageDir, work)) {
    throw new Error(`the temporary folder ${work} must be outside ${root}`);
  }
  copyFileSync(join(packageDir, 'package.json'), join(work, 'package.json'));
  if (!update && existsSync(lockfile)) {
    copyFileSync(lockfile, join(work, 'package-lock.json'));
  }
  const npm = spawnSync(
    'npm',
    [
      'install',
      '--package-lock-only',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `--registry=${registry}`,
    ],
    { cwd: work, stdio: 'inherit' },
  );
  if (npm.error) throw npm.error;
  if (npm.status !== 0) throw new Error(`npm install exited with ${npm.status ?? npm.signal}`);

  // The image build downloads from the public registry; a private registry in
  // the user's npm configuration must not end up in the committed lockfile.
  const lock = JSON.parse(readFileSync(join(work, 'package-lock.json'), 'utf8'));
  const foreign = Object.entries(lock.packages ?? {}).filter(
    ([, entry]) => entry.resolved && !entry.resolved.startsWith(registry),
  );
  if (foreign.length > 0) {
    throw new Error(
      `the lockfile resolves packages outside ${registry}: ${foreign
        .slice(0, 5)
        .map(([name, entry]) => `${name} (${entry.resolved})`)
        .join(', ')}`,
    );
  }
  copyFileSync(join(work, 'package-lock.json'), lockfile);
  console.log(`wrote ${relative(process.cwd(), lockfile) || lockfile}`);
} catch (error) {
  console.error(`refresh-agentcore-lockfile: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
