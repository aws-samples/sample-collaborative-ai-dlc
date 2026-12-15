import assert from 'node:assert/strict';
import test from 'node:test';
import { describeInventory } from '../initialize-agent-auth-inventory.mjs';
import { runThroughSymlink } from './helpers/run-through-symlink.mjs';

test('the inventory line says an existing inventory is already initialized', () => {
  // initializeInventory reports initialized: false when the marker exists,
  // which the JSON line it used to print read like a failure.
  assert.equal(
    describeInventory({ initialized: false, records: 0 }),
    'Agent authentication inventory: already initialized.',
  );
});

test('the inventory line counts the records a first initialization indexed', () => {
  assert.equal(
    describeInventory({ initialized: true, records: 12 }),
    'Agent authentication inventory: initialized, 12 records indexed.',
  );
});

test('the inventory script runs when its checkout is reached through a symlink', (t) => {
  // A guard that compared the link path with the real path skipped the
  // initialization and exited 0, without the readiness marker.
  const result = runThroughSymlink(t, 'initialize-agent-auth-inventory.mjs', ['V2_PROCESS_TABLE']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /V2_PROCESS_TABLE is required/);
});
