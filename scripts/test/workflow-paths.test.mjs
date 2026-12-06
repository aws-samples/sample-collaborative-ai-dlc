import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import yaml from 'js-yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const workflow = (name) => yaml.load(read(`.github/workflows/${name}`));

// Tracked files only, so local .terraform/ and node_modules/ trees are skipped.
const filesUnder = (dir, pattern) =>
  execFileSync('git', ['ls-files', '-z', '--', dir], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((path) => path && pattern.test(posix.basename(path)));

// The push and pull_request filters of a workflow must both cover a path.
const covers = (patterns, path) =>
  patterns.some((pattern) =>
    pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : pattern === path,
  );
const uncovered = (name, paths) => {
  const on = workflow(name).on;
  return paths.filter(
    (path) => !covers(on.push.paths, path) || !covers(on.pull_request.paths, path),
  );
};

// Files outside terraform/ whose content Terraform reads with file(). A change
// to one of them can break `terraform validate` or a `terraform test`
// (renaming a role in the catalog breaks auth-domain.tftest.hcl). Hashes
// (filesha256) and Lambda source paths only change packaging and are left out.
// Only literal "${path.module}/..." and "${path.root}/..." arguments are
// resolved; a read through a local or templatefile() is not listed.
const terraformDataReads = () => {
  const reads = new Set();
  for (const file of filesUnder('terraform', /\.tf$/)) {
    const text = read(file);
    for (const match of text.matchAll(/(?<![\w])file\("\$\{path\.(module|root)\}\/([^"]+)"\)/g)) {
      const base = match[1] === 'root' ? 'terraform' : posix.dirname(file);
      reads.add(posix.normalize(posix.join(base, match[2])));
    }
  }
  return [...reads].filter((path) => !path.startsWith('terraform/')).toSorted();
};

// Terraform reads only the version from package.json, which `release:check`
// validates in the Test workflow. Dependency bumps change the file on most
// pull requests and would run Terraform Validate for nothing.
const NOT_WATCHED_BY_TERRAFORM = ['package.json'];

test('Terraform reads catalog and config files the workflow filters do not miss', () => {
  const reads = terraformDataReads();
  assert.ok(reads.includes('config/platform-roles.json'), 'expected the platform role catalog');
  assert.ok(reads.includes('lambda/shared/business-role-catalog.json'));
  assert.deepEqual(
    uncovered('terraform.yml', reads).filter((path) => !NOT_WATCHED_BY_TERRAFORM.includes(path)),
    [],
  );
});

test('every Terraform test file has a step in the Terraform workflow', () => {
  const run = workflow('terraform.yml')
    .jobs.validate.steps.map((step) => step.run ?? '')
    .join('\n');
  const listed = new Set(
    [...run.matchAll(/terraform test -filter=(tests\/[\w.-]+\.tftest\.hcl)/g)].map((m) => m[1]),
  );
  const tests = filesUnder('terraform/tests', /\.tftest\.hcl$/).map((path) =>
    path.replace(/^terraform\//, ''),
  );
  assert.ok(tests.length > 0);
  assert.deepEqual(
    tests.filter((path) => !listed.has(path)),
    [],
    'a test without a step never runs in CI',
  );
  assert.deepEqual(
    [...listed].filter((path) => !tests.includes(path)),
    [],
    'a step points to a missing test file',
  );
});

// Frontend tests that load backend modules (registry parity checks) run only
// when the Frontend Build workflow does. Relative imports and require() calls
// are listed; files read with readFileSync are not.
test('backend files that frontend tests load are in the frontend workflow filters', () => {
  const loads = new Set();
  for (const file of filesUnder('frontend/src', /\.test\.tsx?$/)) {
    const text = read(file);
    for (const match of text.matchAll(/(?:require\(|from\s+)'((?:\.\.\/)+[^']+)'/g)) {
      const target = posix.normalize(posix.join(posix.dirname(file), match[1]));
      if (!target.startsWith('frontend/')) loads.add(target);
    }
  }
  assert.ok(loads.has('lambda/shared/metric-classification.js'));
  assert.deepEqual(uncovered('frontend.yml', [...loads].toSorted()), []);
});
