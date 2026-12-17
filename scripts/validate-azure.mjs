import { spawn } from 'node:child_process';
import { mkdtemp, cp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../infra/azure/', import.meta.url));
const temporary = await mkdtemp(path.join(tmpdir(), 'aidlc-azure-validate-'));
const run = (args) =>
  new Promise((resolve, reject) => {
    const child = spawn('terraform', [`-chdir=${temporary}`, ...args], {
      stdio: 'inherit',
      shell: false,
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`Terraform validation exited with ${code}`)),
    );
  });
try {
  for (const name of [
    'main.tf',
    'variables.tf',
    'outputs.tf',
    'versions.tf',
    '.terraform.lock.hcl',
    'tests',
  ])
    await cp(path.join(source, name), path.join(temporary, name), { recursive: true });
  await writeFile(
    path.join(temporary, 'ci_backend_override.tf'),
    'terraform {\n  backend "local" {}\n}\n',
  );
  await run(['init', '-input=false', '-lockfile=readonly', '-no-color']);
  await run(['validate', '-no-color']);
  await run(['test', '-filter=tests/foundation.tftest.hcl', '-no-color']);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
