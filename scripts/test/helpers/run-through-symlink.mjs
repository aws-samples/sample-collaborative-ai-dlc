import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

// Runs a script of scripts/ through a symlink to the checkout, as from an
// XDG_DATA_HOME or a home folder that is a link, with the given variables
// removed from the environment.
export const runThroughSymlink = (t, script, unset) => {
  const directory = mkdtempSync(join(tmpdir(), 'aidlc-symlinked-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const checkout = join(directory, 'checkout');
  symlinkSync(root, checkout);
  const env = { ...process.env };
  for (const name of unset) delete env[name];
  return spawnSync(process.execPath, [join(checkout, 'scripts', script)], {
    encoding: 'utf8',
    env,
  });
};
