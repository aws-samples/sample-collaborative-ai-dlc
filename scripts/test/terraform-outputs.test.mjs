import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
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
