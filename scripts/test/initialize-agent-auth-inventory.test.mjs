import assert from 'node:assert/strict';
import test from 'node:test';
import { describeInventory } from '../initialize-agent-auth-inventory.mjs';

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
