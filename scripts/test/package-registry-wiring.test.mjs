import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Package registries are served by three Lambdas. The control Lambda keeps
// the definitions and their secrets and runs the connection test, the intents
// Lambda captures the selection of an environment when an intent starts, and
// the credential broker gives a stage the captured definitions. Each needs the
// table, the parameter path or the runtime named here, and nothing wider.
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const block = (path, kind, name) => {
  const found = read(path).match(new RegExp(`${kind} "${name}" \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  assert.ok(found, `missing ${kind} "${name}" in ${path}`);
  return found;
};
const statements = (policy) => policy.split(/^ {6}\{$/m).slice(1);
const SECRETS =
  /parameter\/\$\{var\.project_name\}\/\$\{var\.environment\}\/package-registries\/\*"/;

const lambdas = 'terraform/modules/api/lambda/main.tf';
const environments = 'terraform/modules/compute/managed-environments/main.tf';

test('the credential broker reads the definitions and their secrets, and writes neither', () => {
  const policy = block(lambdas, 'resource "aws_iam_role_policy"', 'credential_broker');
  const secrets = statements(policy).filter((statement) => SECRETS.test(statement));
  assert.equal(secrets.length, 1);
  assert.match(secrets[0], /Action\s+= \["ssm:GetParameter"\]/);

  const table = statements(policy).filter((statement) =>
    statement.includes('var.environment_registry_table_arn'),
  );
  assert.equal(table.length, 1);
  assert.match(table[0], /Action\s+= \["dynamodb:GetItem"\]/);
  assert.match(table[0], /Resource = var\.environment_registry_table_arn\n/);

  const lambda = block(lambdas, 'module', 'credential_broker_lambda');
  assert.match(lambda, /ENVIRONMENT_REGISTRY_TABLE\s+= var\.environment_registry_table_name/);
  assert.match(
    lambda,
    /AGENT_SETTINGS_SSM_PREFIX\s+= "\/\$\{var\.project_name\}\/\$\{var\.environment\}"/,
  );
});

test('no other role of the API module reads the secrets of package registries', () => {
  const source = read(lambdas);
  assert.equal(source.match(new RegExp(SECRETS.source, 'g'))?.length, 1);
});

test('the control Lambda keeps the secrets and tests a registry in the core runtime', () => {
  const policy = block(environments, 'resource "aws_iam_role_policy"', 'control');
  const secrets = statements(policy).filter((statement) => SECRETS.test(statement));
  assert.equal(secrets.length, 1);
  assert.match(
    secrets[0],
    /Action\s+= \["ssm:PutParameter", "ssm:GetParameter", "ssm:DeleteParameter"\]/,
  );

  const runtime = statements(policy).filter((statement) =>
    statement.includes('bedrock-agentcore:InvokeAgentRuntime'),
  );
  assert.equal(runtime.length, 1);
  assert.match(runtime[0], /"bedrock-agentcore:StopRuntimeSession"/);
  assert.match(
    runtime[0],
    /Resource = \[var\.core_runtime_arn, "\$\{var\.core_runtime_arn\}\/\*"\]/,
  );

  const lambda = block(environments, 'module', 'control_lambda');
  assert.match(lambda, /V2_PROCESS_TABLE\s+= var\.process_table_name/);
  assert.match(
    lambda,
    /AGENT_SETTINGS_SSM_PREFIX = "\/\$\{var\.project_name\}\/\$\{var\.environment\}"/,
  );
  assert.match(lambda, /CORE_RUNTIME_ARN\s+= var\.core_runtime_arn/);
});

test('the control Lambda reads the sandbox settings and the active executions only', () => {
  const policy = block(environments, 'resource "aws_iam_role_policy"', 'control');
  const process = statements(policy).filter((statement) =>
    statement.includes('var.process_table_arn'),
  );
  assert.equal(process.length, 2);
  const [settings, running] = process;
  assert.match(settings, /Action\s+= \["dynamodb:GetItem"\]/);
  assert.match(settings, /Resource = var\.process_table_arn\n/);
  assert.match(settings, /"dynamodb:LeadingKeys" = \["SETTINGS#SANDBOX"\]/);
  assert.match(running, /Action\s+= \["dynamodb:Query"\]/);
  assert.match(running, /Resource = "\$\{var\.process_table_arn\}\/index\/GSI3"/);
  assert.match(running, /"dynamodb:LeadingKeys" = \["ACTIVE_EXECUTIONS"\]/);
  assert.match(running, /Null = \{ "dynamodb:LeadingKeys" = "false" \}/);
});

test('the intents Lambda can read the selection of an environment at the start of an intent', () => {
  const lambda = read(lambdas);
  const policy = block(lambdas, 'resource "aws_iam_role_policy"', 'intents');
  assert.match(policy, /var\.environment_registry_table_arn/);
  assert.match(lambda, /ENVIRONMENT_REGISTRY_TABLE\s+= var\.environment_registry_table_name/);
});
