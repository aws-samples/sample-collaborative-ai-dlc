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
