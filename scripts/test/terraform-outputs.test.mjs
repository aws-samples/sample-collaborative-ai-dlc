import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

const esc = '\x1b';
// What `terraform apply` prints to a pipe: coloured, with the output list last.
const applyOutput = [
  'module.api.aws_lambda_function.this: Modifying...',
  'Warning: Argument is deprecated',
  `${esc}[0m${esc}[1m${esc}[32m`,
  `Apply complete! Resources: 0 added, 1 changed, 0 destroyed.${esc}[0m`,
  `${esc}[0m${esc}[1m${esc}[32m`,
  'Outputs:',
  '',
  `${esc}[0mmarker_arn = "arn:aws:iam::000000000000:role/marker"`,
  'outputs_line = "Outputs:"',
  '',
].join('\n');

test('tf_hide_apply_outputs keeps the apply lines and drops the output list', () => {
  const result = spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib },
    input: applyOutput,
  });
  assert.equal(result.status, 0, result.stderr);
  // The colour Terraform leaves open is reset where the list is dropped.
  assert.equal(result.stdout, `${applyOutput.split('Outputs:')[0]}${esc}[0m`);
});

test('tf_hide_apply_outputs keeps a plain-text apply without an output list', () => {
  const plain = 'Apply complete! Resources: 0 added, 0 changed, 0 destroyed.\n';
  const result = spawnSync('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib },
    input: plain,
  });
  assert.equal(result.stdout, plain);
});

// Ctrl-C signals the whole process group. The filter must keep passing
// Terraform's lines, as they arrive, until Terraform itself exits.
test('tf_hide_apply_outputs outlives a Ctrl-C to its process group', async (t) => {
  const filter = spawn('/bin/bash', ['-c', 'source "$LIB"\ntf_hide_apply_outputs'], {
    env: { ...process.env, LIB: lib },
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => {
    try {
      process.kill(-filter.pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  });
  filter.stdin.on('error', () => {});
  let stdout = '';
  const firstLine = new Promise((arrived) =>
    filter.stdout.on('data', (chunk) => {
      stdout += chunk;
      arrived(true);
    }),
  );
  const closed = new Promise((exited) =>
    filter.on('close', (code, signal) => exited({ code, signal })),
  );
  filter.stdin.write('Stopping operation...\n');
  // Each line reaches the terminal as Terraform prints it.
  assert.ok(await Promise.race([firstLine, delay(2000, false)]), 'the first line was held back');
  process.kill(-filter.pid, 'SIGINT');
  await delay(200);
  filter.stdin.end('Apply cancelled.\n');
  assert.deepEqual(await closed, { code: 0, signal: null });
  assert.equal(stdout, 'Stopping operation...\nApply cancelled.\n');
});
