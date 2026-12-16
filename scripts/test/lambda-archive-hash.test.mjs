import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const terraformRoot = join(root, 'terraform');
const packageModule = join(terraformRoot, 'modules/lambda-package');

const terraformDirs = (directory) => {
  const children = readdirSync(directory).map((name) => join(directory, name));
  const nested = children.filter((path) => statSync(path).isDirectory()).flatMap(terraformDirs);
  return children.some((path) => path.endsWith('.tf')) ? [directory, ...nested] : nested;
};
// Comments are dropped so a mention in a comment does not count.
const moduleText = (directory) =>
  readdirSync(directory)
    .filter((name) => name.endsWith('.tf'))
    .map((name) => readFileSync(join(directory, name), 'utf8'))
    .join('\n')
    .replace(/^\s*(#|\/\/).*$/gm, '');
const moduleBlocks = (directory) =>
  [...moduleText(directory).matchAll(/^module "([^"]+)" \{[\s\S]*?^\}/gm)].map(([block, name]) => ({
    id: `${relative(root, directory)}:${name}`,
    name,
    directory,
    block,
    source: block.match(/^\s*source\s*=\s*"([^"]+)"/m)?.[1],
  }));
const allModules = [terraformRoot, ...terraformDirs(join(terraformRoot, 'modules'))].flatMap(
  moduleBlocks,
);
const localSource = ({ directory, source }) =>
  source?.startsWith('.') ? resolve(directory, source) : undefined;

const lambdaModules = allModules.filter(({ source }) =>
  /^terraform-aws-modules\/lambda\/aws(\/\/.*)?$/.test(source ?? ''),
);
const functionModules = lambdaModules.filter(({ source }) => !source.includes('//'));
const packageCalls = allModules.filter((module) => localSource(module) === packageModule);

test('only aliases and image builds are left out of the Lambda function modules', () => {
  // Guards the parser: a module skipped by mistake would pass the next tests.
  assert.deepEqual(
    lambdaModules
      .filter((lambda) => !functionModules.includes(lambda))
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
  assert.ok(functionModules.length > 0);
});

test('every Lambda function deploys a zip built by modules/lambda-package', () => {
  // The module's own packaging names a zip by a hash of its inputs, and an
  // input left out of that hash ships nothing. A lambda-package zip is named
  // by the files it ships.
  const packageIds = new Set(packageCalls.map(({ directory, name }) => `${directory}:${name}`));
  for (const { id, directory, block } of functionModules) {
    assert.match(block, /^\s*create_package\s*=\s*false\s*$/m, `${id}: create_package = false`);
    const packageReference = block.match(
      /^\s*local_existing_package\s*=\s*(?:module\.([a-z0-9_]+)(?:\[0\])?\.filename|var\.lambda_packages\["[a-z0-9-]+"\])\s*$/m,
    );
    assert.ok(
      packageReference,
      `${id} must take local_existing_package from modules/lambda-package`,
    );
    if (packageReference[1]) {
      assert.ok(
        packageIds.has(`${directory}:${packageReference[1]}`),
        `${id}: module.${packageReference[1]}`,
      );
    }
  }
});

test('the WebSocket Lambdas get their zips from modules/lambda-package', () => {
  const realtime = allModules.find(({ id }) => id === 'terraform:realtime');
  assert.match(
    realtime.block,
    /lambda_packages = \{ for name, package in module\.realtime_lambda_package : name => package\.filename \}/,
  );
  assert.ok(packageCalls.some(({ id }) => id === 'terraform:realtime_lambda_package'));
});

test('no Lambda function module keeps the module packaging inputs', () => {
  for (const { id, block } of functionModules) {
    assert.doesNotMatch(
      block,
      /^\s*(source_path|hash_extra|patterns|commands|artifacts_dir)\s*=/m,
      `${id} must not package its own zip`,
    );
  }
});

test('each workspace is packaged by one call', () => {
  // Two packagers of one workspace would run at the same time during a plan,
  // and each empties the .build folder that the other is zipping.
  const sourceDirs = packageCalls.map(({ block }) => block.match(/source_dir\s*=\s*"([^"]+)"/)[1]);
  assert.deepEqual(
    sourceDirs.filter((directory, index) => sourceDirs.indexOf(directory) !== index),
    [],
  );
});

test('every package builds an existing workspace', () => {
  for (const { id, block } of packageCalls) {
    const sourceDir = block.match(/^\s*source_dir\s*=\s*"([^"$]+)(\$\{each\.key\})?"/m);
    assert.ok(sourceDir, `${id} must set source_dir`);
    const directories = sourceDir[2]
      ? JSON.parse(block.match(/toset\((\[[^\]]+\])\)/)[1]).map((key) => sourceDir[1] + key)
      : [sourceDir[1]];
    for (const directory of directories) {
      const manifest = join(root, directory, 'package.json');
      assert.ok(existsSync(manifest), `${id}: ${directory} has no package.json`);
      assert.ok(JSON.parse(readFileSync(manifest, 'utf8')).scripts?.build, `${id}: ${directory}`);
    }
  }
});

test('every terraform-aws-modules/lambda call pins the same exact version', () => {
  // Modules are not in .terraform.lock.hcl: with a range, each init takes the
  // newest release, so two operators could deploy with different module code.
  const fixtures = terraformDirs(join(terraformRoot, 'tests/fixtures')).flatMap(moduleBlocks);
  const calls = [
    ...lambdaModules,
    ...fixtures.filter(({ source }) => source?.startsWith('terraform-aws-modules/lambda/aws')),
  ];
  const versions = calls.map(({ id, block }) => {
    const version = block.match(/^\s*version\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m)?.[1];
    assert.ok(version, `${id} must pin an exact version`);
    return version;
  });
  assert.ok(fixtures.length > 0);
  assert.deepEqual([...new Set(versions)], ['8.13.4']);
});

// A module whose own block has depends_on gets its data sources read at
// apply, so the package name would be unknown at plan time.
const buildsPackages = (directory, packager = packageModule) =>
  directory === packager ||
  moduleBlocks(directory).some((module) => {
    const target = localSource(module);
    return target !== undefined && buildsPackages(target, packager);
  });

// Every *.tftest.hcl under a directory, module-level tests folders included.
const tftestFiles = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap(({ name }) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name.startsWith('.') ? [] : tftestFiles(path);
    return name.endsWith('.tftest.hcl') ? [path] : [];
  });

// The Terraform tests under terraformDir that plan a module building Lambda
// packages without mocking the external provider. terraform test runs from
// the module above a tests folder, and a run's module source is relative to it.
const unmockedPackageTests = (terraformDir) => {
  const packager = join(terraformDir, 'modules/lambda-package');
  return tftestFiles(terraformDir)
    .filter((file) => {
      const testDir = dirname(file);
      const configDir = basename(testDir) === 'tests' ? dirname(testDir) : testDir;
      const text = readFileSync(file, 'utf8');
      const planned = [...text.matchAll(/^run "[^"]+" \{[\s\S]*?^\}/gm)].map(
        ([run]) => run.match(/source\s*=\s*"(\.\.?\/[^"]+)"/)?.[1] ?? '.',
      );
      const buildsInTest = planned.some((source) =>
        buildsPackages(resolve(configDir, source), packager),
      );
      return buildsInTest && !text.includes('mock_provider "external"');
    })
    .map((file) => relative(terraformDir, file));
};

test('Terraform tests of modules that build Lambda packages mock the external provider', () => {
  // Unmocked, every run builds the real packages, which needs node_modules
  // that the Terraform workflow does not install.
  assert.deepEqual(unmockedPackageTests(terraformRoot), ['tests/lambda-packaging.tftest.hcl']);
});

test('the mock check also reads module-level tests folders', (t) => {
  const tree = mkdtempSync(join(tmpdir(), 'lambda-mock-check-'));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), text);
  };
  const run = (source) => `run "plan" {\n  command = plan\n${source}}\n`;
  write('main.tf', 'module "fn" {\n  source = "./modules/fn"\n}\n');
  write('tests/root.tftest.hcl', `mock_provider "external" {}\n${run('')}`);
  write('modules/lambda-package/main.tf', 'data "external" "package" {}\n');
  write('modules/fn/main.tf', 'module "zip" {\n  source = "../lambda-package"\n}\n');
  write('modules/fn/tests/fn.tftest.hcl', run(''));
  write('modules/fn/tests/mocked.tftest.hcl', `mock_provider "external" {}\n${run('')}`);
  write('modules/other/main.tf', 'locals {}\n');
  write('modules/other/tests/other.tftest.hcl', run(''));
  write('modules/other/tests/sibling.tftest.hcl', run('  module {\n    source = "../fn"\n  }\n'));
  write('modules/fn/fn.tftest.hcl', run(''));
  assert.deepEqual(unmockedPackageTests(tree).toSorted(), [
    'modules/fn/fn.tftest.hcl',
    'modules/fn/tests/fn.tftest.hcl',
    'modules/other/tests/sibling.tftest.hcl',
  ]);
});

test('no module that builds Lambda packages is called with depends_on', () => {
  const callers = allModules.filter((module) => {
    const target = localSource(module);
    return target !== undefined && target !== packageModule && buildsPackages(target);
  });
  assert.ok(callers.length > 0);
  for (const { id, block } of [...callers, ...packageCalls]) {
    assert.doesNotMatch(block, /^\s*depends_on\s*=/m, `${id} must not have depends_on`);
  }
});
