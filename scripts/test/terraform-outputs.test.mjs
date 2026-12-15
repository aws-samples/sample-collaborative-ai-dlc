import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The scripts mask deployment values when GITHUB_ACTIONS is true, which CI
// sets for this process too; each test that wants the masks sets it itself.
delete process.env.GITHUB_ACTIONS;
const lib = join(root, 'scripts/lib/terraform-outputs.sh');

const bash = (source, env = {}) =>
  spawnSync('/bin/bash', ['-c', `set -euo pipefail\nsource "$LIB"\n${source}`], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib, ...env },
  });

// Values as `terraform output -json` prints them. Terraform leaves null
// outputs out of that object, so a null output is a missing one.
const outputs = {
  text: 'He said "olá" — with  spaces',
  enabled: true,
  count: 42,
  ratio: 1.5,
  hosts: ['a.example.com', 'b.example.com'],
  provider: { name: 'Corp', claims: { email: 'email' } },
  multiline: 'first line\nsecond line',
  empty: '',
};
const outputsJson = JSON.stringify(
  Object.fromEntries(
    Object.entries(outputs).map(([name, value]) => [name, { sensitive: false, value }]),
  ),
);
const lookup = (name, format) =>
  bash('TF_OUTPUTS_JSON="$OUTPUTS"\ntf_output_value "$NAME" "$FORMAT"', {
    OUTPUTS: outputsJson,
    NAME: name,
    FORMAT: format,
  });

// [name, format, what `terraform output -<format> NAME` prints]
const found = [
  ['text', 'raw', outputs.text],
  ['enabled', 'raw', 'true'],
  ['count', 'raw', '42'],
  ['ratio', 'raw', '1.5'],
  ['multiline', 'raw', outputs.multiline],
  ['empty', 'raw', ''],
  ['text', 'json', JSON.stringify(outputs.text)],
  ['enabled', 'json', 'true'],
  ['hosts', 'json', '["a.example.com","b.example.com"]'],
  ['provider', 'json', '{"name":"Corp","claims":{"email":"email"}}'],
  ['empty', 'json', '""'],
];
for (const [name, format, expected] of found) {
  test(`tf_output_value prints ${name} like terraform output -${format}`, () => {
    const result = lookup(name, format);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  });
}

// [name, format, Terraform's error summary]
const refused = [
  ['missing', 'raw', 'Error: Output "missing" not found'],
  ['missing', 'json', 'Error: Output "missing" not found'],
  ['constructor', 'raw', 'Error: Output "constructor" not found'],
  ['hosts', 'raw', 'Error: Unsupported value for raw output'],
  ['provider', 'raw', 'Error: Unsupported value for raw output'],
];
for (const [name, format, summary] of refused) {
  test(`tf_output_value fails for ${name} like terraform output -${format}`, () => {
    const result = lookup(name, format);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.split('\n')[0], summary);
  });
}

test('tf_output_value without a load fails instead of printing nothing', () => {
  const result = bash('tf_output_value text');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Terraform outputs not loaded/);
});

const fakeTerraform = (t, script) => {
  const directory = mkdtempSync(join(tmpdir(), 'aidlc-tf-outputs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'terraform'),
    `#!/bin/bash\nprintf '%s\\n' "$*" >> "${directory}/calls"\n${script}\n`,
    { mode: 0o755 },
  );
  return { bin, calls: () => readFileSync(join(directory, 'calls'), 'utf8') };
};

test('tf_outputs_load reads every output with one call and passes global options', (t) => {
  const terraform = fakeTerraform(t, `printf '%s' "$OUTPUTS"`);
  const result = bash(
    'tf_outputs_load -chdir=/state\ntf_output_value text\ntf_output_value hosts json',
    { PATH: `${terraform.bin}:${process.env.PATH}`, OUTPUTS: outputsJson },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${outputs.text}["a.example.com","b.example.com"]`);
  assert.equal(terraform.calls(), '-chdir=/state output -json\n');
});

test('after a failed load every lookup fails with Terraform error, as each call did', (t) => {
  const error = 'Error: Backend initialization required\n\nRun "terraform init".';
  const terraform = fakeTerraform(t, `printf '%s\\n' "$ERROR" >&2\nexit 1`);
  const result = bash(
    'tf_outputs_load\ntf_output_value text || echo "exit=$?"\ntf_output_value hosts json || echo "exit=$?"',
    { PATH: `${terraform.bin}:${process.env.PATH}`, ERROR: error },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'exit=1\nexit=1\n');
  assert.equal(result.stderr, `${error}\n${error}\n`);
  assert.equal(terraform.calls(), 'output -json\n');
});

// The node program a shell function pipes the outputs into.
const nodeProgram = (file, name) => {
  const text = readFileSync(file, 'utf8');
  const body = text.slice(text.indexOf(`\n${name}() {`));
  return body.slice(body.indexOf("node -e '"), body.indexOf("\n    '"));
};

test('the installer looks outputs up with the same code as tf_output_value', () => {
  // install.sh runs downloaded on its own and cannot source the library, so
  // it keeps a copy; every lookup test above then covers both.
  const library = nodeProgram(lib, 'tf_output_value');
  assert.match(library, /format === "json"/);
  assert.equal(nodeProgram(join(root, 'scripts/install.sh'), 'terraform_output'), library);
});

const deploymentOutputs = JSON.stringify(
  Object.fromEntries(
    Object.entries({
      oidc_idp_callback_url:
        'https://auth-0example.auth.eu-west-1.amazoncognito.com/oauth2/idpresponse',
      saml_acs_url: 'https://auth-0example.auth.eu-west-1.amazoncognito.com/saml2/idpresponse',
      saml_entity_id: 'urn:amazon:cognito:sp:eu-west-1_0example',
      cognito_hosted_ui_domain: 'https://auth-0example.auth.eu-west-1.amazoncognito.com',
      user_pool_id: 'eu-west-1_0example',
      dns_target: 'd0example.cloudfront.net',
      nat_egress_public_ips: ['192.0.2.10', '192.0.2.11'],
      application_url: 'https://app.example.invalid',
      s3_bucket_name: 'frontend-bucket',
    }).map(([name, value]) => [name, { sensitive: false, value }]),
  ),
);
const maskOutputs = (env) =>
  bash('printf %s "$OUTPUTS" | tf_mask_outputs_in_ci', { OUTPUTS: deploymentOutputs, ...env });

test('tf_mask_outputs_in_ci masks the deployment values in GitHub Actions', () => {
  const result = maskOutputs({ GITHUB_ACTIONS: 'true' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').toSorted(), [
    '::add-mask::192.0.2.10',
    '::add-mask::192.0.2.11',
    '::add-mask::auth-0example.auth.eu-west-1.amazoncognito.com',
    '::add-mask::d0example.cloudfront.net',
    '::add-mask::eu-west-1_0example',
    '::add-mask::https://auth-0example.auth.eu-west-1.amazoncognito.com',
    '::add-mask::https://auth-0example.auth.eu-west-1.amazoncognito.com/oauth2/idpresponse',
    '::add-mask::https://auth-0example.auth.eu-west-1.amazoncognito.com/saml2/idpresponse',
    '::add-mask::urn:amazon:cognito:sp:eu-west-1_0example',
  ]);
});

test('tf_mask_outputs_in_ci reads the outputs on stdin and leaves the cache empty', () => {
  // The deployment masks the deployed values before the plan; a lookup there
  // must not read that snapshot as if it were the applied state.
  const result = bash(
    'printf %s "$OUTPUTS" | tf_mask_outputs_in_ci\ntf_output_value user_pool_id',
    {
      OUTPUTS: deploymentOutputs,
      GITHUB_ACTIONS: 'true',
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^::add-mask::eu-west-1_0example$/m);
  assert.match(result.stderr, /Terraform outputs not loaded/);
});

test('tf_mask_outputs_in_ci prints nothing outside GitHub Actions', () => {
  for (const env of [{}, { GITHUB_ACTIONS: 'false' }]) {
    const result = maskOutputs(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('tf_mask_outputs_in_ci skips missing, empty and multiline values', () => {
  const incomplete = JSON.stringify({
    saml_entity_id: { value: '' },
    dns_target: { value: 'line one\n::warning::injected' },
    nat_egress_public_ips: { value: [] },
  });
  const result = bash('printf %s "$OUTPUTS" | tf_mask_outputs_in_ci', {
    OUTPUTS: incomplete,
    GITHUB_ACTIONS: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  // A failed read leaves nothing to mask.
  assert.equal(bash('tf_mask_outputs_in_ci </dev/null', { GITHUB_ACTIONS: 'true' }).stdout, '');
});

test('the installer masks with the same code as tf_mask_outputs_in_ci', () => {
  // install.sh runs downloaded on its own and cannot source the library, so
  // it keeps a copy; every mask test above then covers both.
  const library = nodeProgram(lib, 'tf_mask_outputs_in_ci');
  assert.match(library, /add-mask/);
  assert.equal(
    nodeProgram(join(root, 'scripts/install.sh'), 'mask_terraform_outputs_in_ci'),
    library,
  );
});

test('tf_mask_outputs_in_ci sends a literal % as %25, which the runner decodes', () => {
  // Unescaped, the runner would decode %0A and mask a different string.
  const result = bash('printf %s "$OUTPUTS" | tf_mask_outputs_in_ci', {
    OUTPUTS: JSON.stringify({ user_pool_id: { value: 'us-east-1_Ab%0Acd' } }),
    GITHUB_ACTIONS: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '::add-mask::us-east-1_Ab%250Acd\n');
});
