import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const lib = join(root, 'scripts/lib/ui.sh');

const bash = (source, env = {}) => {
  const started = Date.now();
  const result = spawnSync('/bin/bash', ['-c', `set -euo pipefail\nsource "$LIB"\n${source}`], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib, ...env },
  });
  return { ...result, seconds: (Date.now() - started) / 1000 };
};

test('ui_heartbeat_start prints to stderr until ui_heartbeat_stop', () => {
  const result = bash(
    'ui_heartbeat_start "checking the plan"\nsleep 2.5\nui_heartbeat_stop\nsleep 1.2\necho done',
    {
      AIDLC_HEARTBEAT_SECONDS: '1',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'done\n');
  assert.equal(
    result.stderr,
    '  ... still checking the plan (1s)\n  ... still checking the plan (2s)\n',
  );
});

test('AIDLC_HEARTBEAT_SECONDS=0 turns the heartbeat off', () => {
  const result = bash('ui_heartbeat_start "uploading"\nsleep 1.2\nui_heartbeat_stop', {
    AIDLC_HEARTBEAT_SECONDS: '0',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
});

test('a failed step stops the heartbeat with the script, without holding its pipes', () => {
  // errexit ends the script; the EXIT trap stops the ticker, so the caller
  // does not wait for the next tick to see the pipes close.
  const result = bash('ui_heartbeat_start "applying"\nfalse\necho not reached', {
    AIDLC_HEARTBEAT_SECONDS: '5',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.ok(result.seconds < 3, `took ${result.seconds}s`);
});

test('a failed script with its own EXIT trap releases its pipes within a second or two', () => {
  // The heartbeat installs no trap of its own then; the ticker must notice
  // on its own that the script is gone, not at its next print.
  const result = bash(
    'trap "echo cleaned up" EXIT\nui_heartbeat_start "applying"\nfalse\necho not reached',
    { AIDLC_HEARTBEAT_SECONDS: '6' },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'cleaned up\n');
  assert.equal(result.stderr, '');
  assert.ok(result.seconds < 2.5, `took ${result.seconds}s`);
});

test("a script's own EXIT trap still sees the failed step's exit status", () => {
  // A cleanup that reads $? and exits with it must not turn a failure into 0.
  const result = bash(
    [
      'cleanup() { local rc=$?; echo "cleanup sees rc=$rc" >&2; exit "$rc"; }',
      'trap cleanup EXIT',
      'ui_heartbeat_start "applying"',
      'false',
    ].join('\n'),
    { AIDLC_HEARTBEAT_SECONDS: '6' },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'cleanup sees rc=1\n');
});

// A supervisor that leaves the script unreaped for a while, as some process
// managers do: the dead script is then a zombie, which still answers kill -0.
// It sends Ctrl-C to the script's process group and keeps none of the pipes.
const supervisor = `
import os, signal, sys, time
pid = os.fork()
if pid == 0:
    os.setpgid(0, 0)
    os.execvp("bash", ["bash", "-c", sys.argv[1]])
devnull = os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2):
    os.dup2(devnull, fd)
time.sleep(1)
os.killpg(pid, signal.SIGINT)
time.sleep(6)
os.waitpid(pid, 0)
`;

test('a script with its own EXIT trap stops the heartbeat when Ctrl-C ends it, even unreaped', async () => {
  const script = [
    'set -euo pipefail',
    'source "$LIB"',
    'trap "echo cleaned up" EXIT',
    'ui_heartbeat_start "applying"',
    'sleep 30',
  ].join('\n');
  const child = spawn('python3', ['-c', supervisor, script], {
    env: { ...process.env, LIB: lib, AIDLC_HEARTBEAT_SECONDS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const started = Date.now();
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  // The pipes close when the script and its ticker are gone, not when the
  // supervisor reaps the script 7 s in.
  await new Promise((closed) => child.stderr.on('end', closed).resume());
  const seconds = (Date.now() - started) / 1000;
  assert.match(stdout, /cleaned up/);
  assert.ok(seconds < 4, `the ticker held the pipe for ${seconds}s`);
  await new Promise((exited) => child.on('close', exited));
});

// ui_color_decide in a pipe (spawnSync), with only the given variables set.
const decided = (env) => {
  const clean = { ...process.env };
  for (const name of ['AIDLC_COLOR', 'FORCE_COLOR', 'CLICOLOR_FORCE', 'NO_COLOR', 'TERM']) {
    delete clean[name];
  }
  delete clean.GITHUB_ACTIONS;
  return spawnSync(
    '/bin/bash',
    ['-c', 'source "$LIB"\nui_color_decide\nprintf %s "$AIDLC_COLOR"'],
    {
      encoding: 'utf8',
      env: { ...clean, LIB: lib, ...env },
    },
  ).stdout;
};

test('colour is off in a pipe and on in GitHub Actions, whose log shows it', () => {
  assert.equal(decided({}), '0');
  // bash sets TERM=dumb for itself when TERM is missing, as on a runner.
  assert.equal(decided({ GITHUB_ACTIONS: 'true' }), '1');
});

test('FORCE_COLOR or CLICOLOR_FORCE turns colour on, NO_COLOR and TERM=dumb turn it off', () => {
  assert.equal(decided({ FORCE_COLOR: '1' }), '1');
  assert.equal(decided({ CLICOLOR_FORCE: '1' }), '1');
  assert.equal(decided({ FORCE_COLOR: '1', NO_COLOR: '1' }), '0');
  assert.equal(decided({ GITHUB_ACTIONS: 'true', TERM: 'dumb' }), '0');
});

test('a colour decision the parent exported is kept', () => {
  // A child script whose stdout is a filter follows the outermost script.
  assert.equal(decided({ AIDLC_COLOR: '1' }), '1');
  assert.equal(decided({ AIDLC_COLOR: '0', FORCE_COLOR: '1' }), '0');
});

test('the scripts style text only with the basic codes', () => {
  // Bold, dim, red, green, yellow and cyan read well on light and dark
  // themes; blue, bright black, 256 colours and backgrounds do not.
  const allowed = new Set(['1', '2', '31', '32', '33', '36', '1;31', '1;32', '1;33', '1;36']);
  const sources = ['scripts/install.sh', 'scripts/deploy-terraform.sh', 'scripts/lib/ui.sh']
    .map((file) => readFileSync(join(root, file), 'utf8'))
    .join('\n');
  const codes = [...sources.matchAll(/ui_style '?([0-9;]+)'? /g)].map((match) => match[1]);
  assert.ok(codes.length > 3, codes.join(' '));
  assert.deepEqual(
    codes.filter((code) => !allowed.has(code)),
    [],
  );
});
