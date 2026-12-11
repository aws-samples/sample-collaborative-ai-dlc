import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Every caller (scripts/deploy-terraform.sh, the installer, CI) runs Terraform
// from this directory, so relative paths resolve against it.
const terraformDir = join(root, 'terraform');
const modulesDir = join(terraformDir, 'modules');

const terraformDirs = (directory) => {
  const children = readdirSync(directory).map((name) => join(directory, name));
  const nested = children.filter((path) => statSync(path).isDirectory()).flatMap(terraformDirs);
  return children.some((path) => path.endsWith('.tf')) ? [directory, ...nested] : nested;
};
const moduleText = (directory) =>
  readdirSync(directory)
    .filter((name) => name.endsWith('.tf'))
    .map((name) => readFileSync(join(directory, name), 'utf8'))
    .join('\n')
    .replace(/^\s*(#|\/\/).*$/gm, '');
const localExpression = (text, name) =>
  text.match(new RegExp(`^  ${name}\\s*=(.*)$`, 'm'))?.[1]?.trim();

// A string literal loses its quotes; anything else (abspath(...), a function
// call) is kept as written so the test can refuse it.
const unquote = (expression) =>
  /^"[^"]*"$/.test(expression) ? expression.slice(1, -1) : expression;

// Expands local.<name> references and ${path.module} into one path string.
const expand = (text, directory, expression) => {
  let value = unquote(expression);
  for (let depth = 0; depth < 5; depth += 1) {
    const next = value
      .replace(/\$\{local\.([a-z_][a-z0-9_]*)\}/g, (_, name) =>
        unquote(localExpression(text, name) ?? '<missing>'),
      )
      .replace(/^local\.([a-z_][a-z0-9_]*)$/, (_, name) =>
        unquote(localExpression(text, name) ?? '<missing>'),
      );
    if (next === value) break;
    value = next;
  }
  return value.replaceAll('${path.module}', relative(terraformDir, directory));
};

const imageBuilds = terraformDirs(modulesDir).flatMap((directory) => {
  const text = moduleText(directory);
  return [...text.matchAll(/^module "([^"]+)" \{[\s\S]*?^\}/gm)]
    .filter(([block]) => block.includes('terraform-aws-modules/lambda/aws//modules/docker-build'))
    .map(([block, name]) => ({
      id: `${relative(modulesDir, directory)}/${name}`,
      input: (key) => {
        const expression = block.match(new RegExp(`^\\s*${key}\\s*=(.*)$`, 'm'))?.[1]?.trim();
        assert.ok(expression, `${name} must set ${key}`);
        return expand(text, directory, expression);
      },
    }));
});

test('finds every image build', () => {
  assert.deepEqual(imageBuilds.map(({ id }) => id).toSorted(), [
    'compute/agentcore/agentcore_docker_build',
    'compute/agentcore/agentcore_docker_build_amd64',
    'realtime/yjs-server/yjs_docker_build',
  ]);
});

for (const { id, input } of imageBuilds) {
  test(`${id}: build context and Dockerfile are relative to the Terraform directory`, () => {
    // The docker provider keeps both paths in state and replaces the image when
    // they change, so an absolute path rebuilds the image in every new checkout.
    const context = input('source_path');
    const dockerfile = input('docker_file_path');
    for (const path of [context, dockerfile]) {
      assert.doesNotMatch(
        path,
        /^\/|abspath\(|path\.(cwd|root)|\$\{|"/,
        `${id}: ${path} must be a plain path relative to terraform/`,
      );
    }

    const contextDir = resolve(terraformDir, context);
    const dockerfilePath = resolve(terraformDir, dockerfile);
    assert.equal(contextDir, join(root, 'lambda'), `${id}: the build context must be lambda/`);
    assert.ok(existsSync(dockerfilePath), `${id}: ${dockerfile} must exist from terraform/`);
    assert.ok(
      dockerfilePath.startsWith(contextDir + sep),
      `${id}: the Dockerfile must be inside the build context`,
    );
  });
}
