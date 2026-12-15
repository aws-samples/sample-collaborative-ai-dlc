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

for (const value of ['30s', '1.5', 'abc', '-1']) {
  test(`AIDLC_HEARTBEAT_SECONDS=${value} falls back to the default without an error`, () => {
    const result = bash('ui_heartbeat_start "applying"\nsleep 2.2\nui_heartbeat_stop\necho done', {
      AIDLC_HEARTBEAT_SECONDS: value,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'done\n');
    // The default is 15 s, so nothing prints in 2 s.
    assert.equal(result.stderr, '');
  });
}

test('AIDLC_HEARTBEAT_SECONDS with a leading zero is read as decimal', () => {
  const result = bash('ui_heartbeat_start "applying"\nsleep 1.5\nui_heartbeat_stop', {
    AIDLC_HEARTBEAT_SECONDS: '01',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '  ... still applying (1s)\n');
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
  // The heartbeat chains its stop into the script's trap, so the ticker
  // ends with the script, not at its next print.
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

test('the ticker ends within a second when no trap runs, even with a long interval', () => {
  // SIGKILL runs no trap: the ticker must notice on its own, once a second.
  const result = bash('ui_heartbeat_start "applying"\nkill -KILL $$', {
    AIDLC_HEARTBEAT_SECONDS: '6',
  });
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.stderr, '');
  assert.ok(result.seconds < 2.5, `took ${result.seconds}s`);
});

test('without a writable temporary folder the heartbeat still ticks and stops', () => {
  // No FIFO can be made, so the ticker watches the script alone. macOS mktemp
  // ignores a missing TMPDIR, so mkfifo is also made to fail.
  const result = bash(
    'mkfifo() { return 1; }\nui_heartbeat_start "uploading"\nsleep 2.5\nui_heartbeat_stop\nsleep 1.2',
    {
      AIDLC_HEARTBEAT_SECONDS: '1',
      TMPDIR: '/nonexistent',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '  ... still uploading (1s)\n  ... still uploading (2s)\n');
});

// A supervisor that leaves the script unreaped for a while, as some process
// managers do: the dead script is then a zombie, which still answers kill -0.
// It sends a signal to the script (or its process group) and keeps none of
// the pipes.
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
sig = getattr(signal, sys.argv[2])
os.killpg(pid, sig) if sys.argv[3] == "group" else os.kill(pid, sig)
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
  const child = spawn('python3', ['-c', supervisor, script, 'SIGINT', 'group'], {
    env: { ...process.env, LIB: lib, AIDLC_HEARTBEAT_SECONDS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((done) => child.on('close', done));
  const started = Date.now();
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  // The pipes close when the script and its ticker are gone, not when the
  // supervisor reaps the script 7 s in.
  await new Promise((closed) => child.stderr.on('end', closed).resume());
  const seconds = (Date.now() - started) / 1000;
  assert.match(stdout, /cleaned up/);
  assert.ok(seconds < 4, `the ticker held the pipe for ${seconds}s`);
  await exited;
});

test('a SIGTERM to the script alone stops the heartbeat, even unreaped', async () => {
  // bash runs the EXIT trap on SIGTERM, on every version CI uses.
  const script = [
    'set -euo pipefail',
    'source "$LIB"',
    'trap "echo cleaned up" EXIT',
    'ui_heartbeat_start "applying"',
    'sleep 30 </dev/null >/dev/null 2>&1',
  ].join('\n');
  const child = spawn('python3', ['-c', supervisor, script, 'SIGTERM', 'script'], {
    env: { ...process.env, LIB: lib, AIDLC_HEARTBEAT_SECONDS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise((done) => child.on('close', done));
  child.stdout.resume();
  const started = Date.now();
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  await new Promise((closed) => child.stderr.on('end', closed));
  const seconds = (Date.now() - started) / 1000;
  assert.ok(seconds < 4, `the ticker held the pipe for ${seconds}s`);
  // The trap gives the exit status back without a job line from bash.
  assert.doesNotMatch(stderr, /Terminated/);
  await exited;
});

// A parent that reads the script's pipes to the end before it reaps it, as
// Python's communicate() does. It sends SIGKILL to the script alone while a
// step runs, and reports how long the pipes stayed open after the kill. It
// gives up after 15 s and kills the whole group, so the test cannot hang.
const readsToEnd = `
import os, select, signal, subprocess, sys, time
child = subprocess.Popen(["bash", "-c", sys.argv[1]], stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, start_new_session=True)
time.sleep(1.5)
os.kill(child.pid, signal.SIGKILL)
killed = time.time()
open_pipes = [child.stdout, child.stderr]
while open_pipes and time.time() - killed < 15:
    ready, _, _ = select.select(open_pipes, [], [], 0.2)
    for pipe in ready:
        if not os.read(pipe.fileno(), 4096):
            open_pipes.remove(pipe)
print("timeout" if open_pipes else round(time.time() - killed, 1))
try:
    os.killpg(child.pid, signal.SIGKILL)
except OSError:
    pass  # Nothing is left in the group but the unreaped script.
child.wait()
`;

test('after a SIGKILL the heartbeat ends with the step, under a parent that reaps last', () => {
  // The step's own processes keep the ticker's FIFO open; once they end,
  // nothing holds the pipes. Without the FIFO the ticker ran until the reap,
  // which this parent only does after the pipes close.
  const script = [
    'set -euo pipefail',
    'source "$LIB"',
    'ui_heartbeat_start "applying"',
    'sleep 3 </dev/null >/dev/null 2>&1',
  ].join('\n');
  const result = spawnSync('python3', ['-c', readsToEnd, script], {
    encoding: 'utf8',
    env: { ...process.env, LIB: lib, AIDLC_HEARTBEAT_SECONDS: '1' },
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const seconds = Number(result.stdout.trim());
  assert.ok(seconds < 4, `the pipes stayed open ${result.stdout.trim()} s after the kill`);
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

test('the installer and the deployment scripts print no unstyled Warning or Error prefix', () => {
  // Each one goes through ui_style or ui_error, so it is in colour when
  // colour is on. Terraform's own messages, which the lookups imitate, stay.
  const files = [
    'scripts/install.sh',
    'scripts/deploy-terraform.sh',
    'scripts/deploy-frontend.sh',
    'scripts/destroy.sh',
    'scripts/generate-env.sh',
  ];
  const plain = files.flatMap((file) =>
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .map((line, index) => [`${file}:${index + 1}`, line])
      .filter(([, line]) => /(echo|printf) +["'](Warning|WARNING|Error):/.test(line)),
  );
  assert.deepEqual(plain, []);
});

test('an argument error of the deployment script gets the red prefix with colour on', () => {
  const run = (env) =>
    spawnSync('/bin/bash', [join(root, 'scripts/deploy-terraform.sh'), 'dev', '--phase', 'bogus'], {
      encoding: 'utf8',
      // CI sets GITHUB_ACTIONS, which turns colour on by itself.
      env: { ...process.env, AIDLC_COLOR: '', NO_COLOR: '', GITHUB_ACTIONS: '', ...env },
    });
  const coloured = run({ FORCE_COLOR: '1' });
  assert.equal(coloured.status, 2);
  assert.equal(
    coloured.stderr,
    '\u001b[1;31mError:\u001b[0m --phase must be plan, apply, or all\n',
  );
  assert.equal(run({ FORCE_COLOR: '' }).stderr, 'Error: --phase must be plan, apply, or all\n');
});
