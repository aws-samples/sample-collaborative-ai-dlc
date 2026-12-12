import { spawnSync } from 'node:child_process';

const result = spawnSync(
  process.execPath,
  [
    '--import',
    './test/git-environment-setup.js',
    '--test',
    ...(process.env.CI ? [] : ['--test-concurrency=2']),
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit' },
);

if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
else process.exitCode = result.status;
