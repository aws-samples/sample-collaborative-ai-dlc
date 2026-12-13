import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const modulesDir = join(root, 'terraform/modules');

const terraformDirs = (directory) => {
  const children = readdirSync(directory).map((name) => join(directory, name));
  const nested = children.filter((path) => statSync(path).isDirectory()).flatMap(terraformDirs);
  return children.some((path) => path.endsWith('.tf')) ? [directory, ...nested] : nested;
};
// Comments are dropped so a mention of the lockfile in a comment does not count.
const moduleText = (directory) =>
  readdirSync(directory)
    .filter((name) => name.endsWith('.tf'))
    .map((name) => readFileSync(join(directory, name), 'utf8'))
    .join('\n')
    .replace(/^\s*(#|\/\/).*$/gm, '');
const moduleBlocks = (text) =>
  [...text.matchAll(/^module "([^"]+)" \{[\s\S]*?^\}/gm)].map(([block, name]) => ({ name, block }));

// The expression of a two-space-indented local, up to the next local or the end of the block.
const localExpression = (text, name) =>
  text.match(new RegExp(`^  ${name}\\s*=([\\s\\S]*?)(?=^  [a-z_][a-z0-9_]*\\s*=|^\\})`, 'm'))?.[1];
const coversLockfile = (directory, text, name, seen = new Set()) => {
  if (seen.has(name)) return false;
  seen.add(name);
  const expression = localExpression(text, name);
  assert.ok(expression, `missing local "${name}"`);
  for (const [, ups] of expression.matchAll(
    /filesha256\("\$\{path\.module\}((?:\/\.\.)+)\/package-lock\.json"\)/g,
  )) {
    if (resolve(directory, ups.slice(1)) === root) return true;
  }
  return [...expression.matchAll(/local\.([a-z_][a-z0-9_]*)/g)].some(([, next]) =>
    coversLockfile(directory, text, next, seen),
  );
};

// Every module of the upstream Lambda package that builds its package with
// commands counts as bundled; a new build style is covered by default.
const lambdaModules = terraformDirs(modulesDir).flatMap((directory) => {
  const text = moduleText(directory);
  return moduleBlocks(text)
    .filter(({ block }) =>
      /source\s+= "terraform-aws-modules\/lambda\/aws(\/\/[^"]*)?"/.test(block),
    )
    .map(({ name, block }) => ({
      id: `${relative(root, directory)}:${name}`,
      directory,
      block,
      text,
    }));
});
const bundledLambdas = lambdaModules.filter(({ block }) => /^\s*commands\s*=/m.test(block));

test('only aliases and image builds are left out of the bundled Lambda packages', () => {
  // Guards the parser: a module skipped by mistake would pass the next test.
  assert.deepEqual(
    lambdaModules
      .filter((lambda) => !bundledLambdas.includes(lambda))
      .map(({ id }) => id)
      .toSorted(),
    [
      'terraform/modules/api/lambda:source_control_methodology_alias',
      'terraform/modules/api/lambda:source_control_runtime_alias',
      'terraform/modules/api/lambda:v2_orchestrator_alias',
      'terraform/modules/compute/agentcore:agentcore_docker_build',
      'terraform/modules/compute/agentcore:agentcore_docker_build_amd64',
      'terraform/modules/realtime/yjs-server:yjs_docker_build',
    ],
  );
  assert.ok(bundledLambdas.length > 0);
});

test('every bundled Lambda archive hash covers the root lockfile', () => {
  // esbuild embeds dependencies resolved from the root package-lock.json, while
  // the module only hashes source_path and hash_extra. Without the lockfile in
  // hash_extra, a dependency-only change keeps the archive name and an existing
  // archive is deployed again with the old dependencies.
  for (const { id, directory, block, text } of bundledLambdas) {
    const hashExtra = block.match(/^\s*hash_extra\s+= local\.([a-z_][a-z0-9_]*)\s*$/m)?.[1];
    assert.ok(hashExtra, `${id} must set hash_extra from a local`);
    assert.ok(
      coversLockfile(directory, text, hashExtra),
      `${id}: local.${hashExtra} must include the root package-lock.json`,
    );
  }
});

// Lambdas whose build writes into a .build folder under lambda/ (at any
// depth, with or without ./ or a trailing slash); the managed-environments
// ones build into terraform/builds and need no filter.
const buildsInSourceDir = bundledLambdas.filter(({ block }) =>
  /":zip (?:\.\/)?lambda\/[^"]*\.build\/?"/.test(block),
);

test('every bundled Lambda zips either its own .build folder or a folder under terraform/builds', () => {
  // A Lambda that zipped another folder inside its source path would be
  // skipped by the .build check below and churn the same way.
  for (const { id, block } of bundledLambdas) {
    const targets = [...block.matchAll(/":zip ([^"]+)"/g)].map((match) => match[1]);
    assert.ok(targets.length > 0, `${id} must zip its build output`);
    for (const target of targets) {
      assert.match(
        target,
        /^(?:(?:\.\/)?lambda\/[^"]*\.build\/?|terraform\/builds\/.+)$/,
        `${id} zips ${target}: build into lambda/<name>/.build or under terraform/builds`,
      );
    }
  }
  assert.ok(buildsInSourceDir.length > 0);
});

test('every Lambda that builds inside its source directory keeps .build out of the archive name', () => {
  // The module hashes every file under source_path. Without the filter, the
  // first build adds .build/ there, so the next plan gets a new archive name
  // and uploads unchanged code again.
  for (const { id, block } of buildsInSourceDir) {
    assert.ok(
      block.includes('patterns = ["!\\\\.build/.*"]'),
      `${id} must exclude .build/ from the hash`,
    );
  }
});

test('every bundled Lambda build starts from an empty output folder', () => {
  // The build output is no longer part of the archive name, so a file left
  // there by an earlier build would ship under an unchanged name.
  for (const { id, block } of bundledLambdas) {
    const builds = [...block.matchAll(/"([^"]*npm run build[^"]*)"/g)].map((match) => match[1]);
    assert.ok(builds.length > 0, `${id} must build with npm run build`);
    const targets = [...block.matchAll(/":zip ([^"]+)"/g)].map((match) => match[1]);
    for (const command of builds) {
      const outdir = command.match(/--outdir=\.\.\/\.\.\/(\S+)/)?.[1];
      const cleaned = outdir
        ? command.startsWith(`cd ../.. && rm -rf ${outdir} && `)
        : command.startsWith('rm -rf .build && ');
      assert.ok(cleaned, `${id}: "${command}" must remove its output folder first`);
      if (outdir) assert.ok(targets.includes(outdir), `${id} must zip ${outdir}`);
    }
  }
});

test('no bundled Lambda command embeds an absolute path', () => {
  // Commands are part of the archive hash; an absolute path renames the
  // archive in every new checkout directory.
  for (const { id, block } of bundledLambdas) {
    assert.doesNotMatch(block, /abspath\(/, `${id} must use a relative cd in its commands`);
  }
});
