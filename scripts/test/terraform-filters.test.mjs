import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const lib = join(root, 'scripts/lib/terraform-filters.sh');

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
