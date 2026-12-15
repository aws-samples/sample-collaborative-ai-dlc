import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('SIGTERM stops the heartbeat with the script', () => {
  // The shell runs the EXIT trap on SIGTERM, so the ticker does not outlive it.
  const result = bash('ui_heartbeat_start "applying"\nkill -TERM $$\nsleep 5', {
    AIDLC_HEARTBEAT_SECONDS: '6',
  });
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.stderr, '');
  assert.ok(result.seconds < 2.5, `took ${result.seconds}s`);
});

test('a script with its own EXIT trap keeps it and stops the heartbeat there', () => {
  // The heartbeat does not replace the trap; the script calls the stop in it,
  // so the ticker ends with the script, not at its next print.
  const result = bash(
    'trap "ui_heartbeat_stop; echo cleaned up" EXIT\nui_heartbeat_start "applying"\nfalse\necho not reached',
    { AIDLC_HEARTBEAT_SECONDS: '6' },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'cleaned up\n');
  assert.equal(result.stderr, '');
  assert.ok(result.seconds < 2.5, `took ${result.seconds}s`);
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
