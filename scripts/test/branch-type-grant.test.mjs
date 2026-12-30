// The grant script Terraform runs at plan time for the branch type classifier
// (terraform/modules/api/lambda/branch-type-classifier.tf). The real script is
// run the way the external data source runs it: the query as JSON on stdin,
// the result as a JSON object of strings on stdout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = resolve(root, 'scripts/branch-type-grant.mjs');

const run = (query) =>
  spawnSync(process.execPath, [script], {
    input: typeof query === 'string' ? query : JSON.stringify(query),
    encoding: 'utf8',
  });
const grant = (query) => {
  const result = run(query);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

const HAIKU = 'anthropic.claude-haiku-4-5-20251001-v1:0';
const aliases = (value) => JSON.stringify(value);

test('names the profile of the geography of the region and the model behind it', () => {
  for (const [region, prefix] of [
    ['us-east-1', 'us'],
    ['ca-central-1', 'us'],
    ['eu-west-1', 'eu'],
    ['eu-central-2', 'eu'],
  ]) {
    assert.deepEqual(grant({ region, aliases: '{}' }), {
      profile_id: `${prefix}.${HAIKU}`,
      model_id: HAIKU,
    });
  }
});

test('takes the built-in target when no aliases are given or they cannot be read', () => {
  const expected = { profile_id: `us.${HAIKU}`, model_id: HAIKU };
  assert.deepEqual(grant({ region: 'us-west-2' }), expected);
  assert.deepEqual(grant({ region: 'us-west-2', aliases: '' }), expected);
  assert.deepEqual(grant({ region: 'us-west-2', aliases: '{not json' }), expected);
  assert.deepEqual(grant({ region: 'us-west-2', aliases: aliases({ sonnet: 'x' }) }), expected);
});

test('follows an override of the haiku alias', () => {
  assert.deepEqual(
    grant({ region: 'ap-southeast-2', aliases: aliases({ haiku: `au.${HAIKU}` }) }),
    { profile_id: `au.${HAIKU}`, model_id: HAIKU },
  );
  assert.deepEqual(grant({ region: 'sa-east-1', aliases: aliases({ haiku: `global.${HAIKU}` }) }), {
    profile_id: `global.${HAIKU}`,
    model_id: HAIKU,
  });
  // A bare model id takes the prefix of the region, as in the call.
  assert.deepEqual(
    grant({ region: 'us-east-1', aliases: aliases({ haiku: 'anthropic.claude-haiku-5-5' }) }),
    { profile_id: 'us.anthropic.claude-haiku-5-5', model_id: 'anthropic.claude-haiku-5-5' },
  );
});

test('names no grant for a target the model cannot be derived from', () => {
  const none = { profile_id: '', model_id: '' };
  for (const haiku of [
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0',
    'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
    'us.amazon.nova-lite-v1:0',
    'bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0',
    'us.anthropic.claude-haiku-4-5-20251001-v1:0/*',
  ]) {
    assert.deepEqual(grant({ region: 'us-east-1', aliases: aliases({ haiku }) }), none, haiku);
  }
});

test('answers a flat object of strings, the only shape the external data source accepts', () => {
  const result = grant({ region: 'eu-west-1', aliases: '{}' });
  assert.deepEqual(Object.keys(result).toSorted(), ['model_id', 'profile_id']);
  for (const value of Object.values(result)) assert.equal(typeof value, 'string');
});

test('fails the plan on a query without a region or that is not JSON', () => {
  for (const query of [{}, { region: '' }, { region: 7 }, 'not json', '']) {
    const result = run(query);
    assert.notEqual(result.status, 0, JSON.stringify(query));
    assert.equal(result.stdout, '');
  }
});

test('the Terraform data source runs this script with the region and the aliases', () => {
  const terraform = readFileSync(
    resolve(root, 'terraform/modules/api/lambda/branch-type-classifier.tf'),
    'utf8',
  );
  assert.match(
    terraform,
    /data "external" "branch_type_grant" \{\s+program = \["node", "\$\{path\.module\}\/\.\.\/\.\.\/\.\.\/\.\.\/scripts\/branch-type-grant\.mjs"\]\s+query = \{\s+region\s+= local\.branch_type_bedrock_region\s+aliases\s+= jsonencode\(var\.bedrock_model_aliases\)\s+\}/,
  );
  // The classifier resolves the alias in the same region and with the same
  // overrides, so the permission and the call name the same profile.
  assert.match(terraform, /BEDROCK_REGION\s+= local\.branch_type_bedrock_region/);
  assert.match(terraform, /AIDLC_MODEL_ALIASES = jsonencode\(var\.bedrock_model_aliases\)/);
  // The event holds intent text, so the function must not log it.
  assert.doesNotMatch(terraform.replace(/^\s*#.*$/gm, ''), /POWERTOOLS_LOGGER_LOG_EVENT/);
  const rootMain = readFileSync(resolve(root, 'terraform/main.tf'), 'utf8');
  const lambdaModule = rootMain.match(/^module "lambda" \{[\s\S]*?^\}/m)?.[0] ?? '';
  assert.match(lambdaModule, /bedrock_region\s+= local\.bedrock_region/);
  assert.match(lambdaModule, /bedrock_model_aliases\s+= var\.bedrock_model_aliases/);
});
