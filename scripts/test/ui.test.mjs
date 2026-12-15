import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('ui_warning prints its WARNING prefix to stderr, bold yellow with colour on', () => {
  const coloured = bash('ui_warning "check the epoch"', { AIDLC_COLOR: '1' });
  assert.equal(coloured.status, 0, coloured.stderr);
  assert.equal(coloured.stdout, '');
  assert.equal(coloured.stderr, '\u001b[1;33mWARNING:\u001b[0m check the epoch\n');
  assert.equal(
    bash('ui_warning "check the epoch"', { AIDLC_COLOR: '0' }).stderr,
    'WARNING: check the epoch\n',
  );
});
