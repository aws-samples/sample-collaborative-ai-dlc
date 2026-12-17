import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const terraformPath = new URL(
  '../../../terraform/modules/compute/managed-environments/main.tf',
  import.meta.url,
);

describe('managed environment Lambda packaging', () => {
  it('packages the four Lambdas from one build of this workspace', async () => {
    // One build holds every entry point, so no two builds share an output
    // folder, and each function picks its own handler from the same zip.
    const terraform = await readFile(terraformPath, 'utf8');
    const packageJson = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    );
    const entryPoints = packageJson.scripts.build
      .match(/^esbuild ((?:\S+\.js )+)/)?.[1]
      .trim()
      .split(' ');

    const packages = [
      ...terraform.matchAll(
        /^module "(\w+)" \{\n\s*source\s*= "\.\.\/\.\.\/lambda-package"\n\s*source_dir = "([^"]+)"/gm,
      ),
    ].map((match) => [match[1], match[2]]);
    expect(packages).toEqual([['environments_package', 'lambda/environments']]);

    const functions = Object.fromEntries(
      [...terraform.matchAll(/^module "(\w+_lambda)" \{([\s\S]*?)^\}/gm)].map((match) => [
        match[1],
        match[2],
      ]),
    );
    const expectedHandlers = {
      control_lambda: 'index.handler',
      status_lambda: 'status.handler',
      tool_control_lambda: 'tools-index.handler',
      tool_status_lambda: 'tools-status.handler',
    };
    expect(Object.keys(functions).toSorted()).toEqual(Object.keys(expectedHandlers).toSorted());
    for (const [name, handler] of Object.entries(expectedHandlers)) {
      const block = functions[name];
      expect(block, name).toMatch(/^\s*create_package\s*= false$/m);
      expect(block, name).toMatch(
        /^\s*local_existing_package = module\.environments_package\.filename$/m,
      );
      expect(block, name).toContain(`handler       = "${handler}"`);
      expect(entryPoints, name).toContain(`${handler.split('.')[0]}.js`);
    }
  });

  it('allows tool recommendations to condition-check published versions', async () => {
    const terraform = await readFile(terraformPath, 'utf8');
    const toolControlPolicy = terraform.match(
      /resource "aws_iam_role_policy" "tool_control" \{([\s\S]*?)^\}/m,
    )?.[1];

    expect(toolControlPolicy).toContain('"dynamodb:ConditionCheckItem"');
  });

  it('allows a registry selection to condition-check the selected definitions', async () => {
    // saveEnvironmentSelection (lambda/shared/package-registry-store.js) writes
    // the selection in a transaction with one ConditionCheck per definition.
    const terraform = await readFile(terraformPath, 'utf8');
    const controlPolicy = terraform.match(
      /resource "aws_iam_role_policy" "control" \{([\s\S]*?)^\}/m,
    )?.[1];
    const registryTableStatement = controlPolicy
      ?.split(/^ {6}\{$/m)
      .find((statement) => statement.includes('var.registry_table_arn,'));

    expect(registryTableStatement).toContain('"dynamodb:TransactWriteItems"');
    expect(registryTableStatement).toContain('"dynamodb:ConditionCheckItem"');
  });
});
