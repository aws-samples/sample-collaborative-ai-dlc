import { describe, expect, it, vi } from 'vitest';
import {
  gateOfSettledNotice,
  isGateSettledNotice,
  publishGateSettledNotice,
} from '../gate-settled-notice.js';
import { isGatePendingNotice } from '../gate-pending-notice.js';

const GATE = { executionId: 'i1', humanTaskId: 'q-1', outcome: 'approved', by: 'Ada' };
const busOf = (send) => ({ client: { send: vi.fn(send) }, busName: 'platform-bus' });

describe('the notice that a gate ended', () => {
  it('reads back as it was published, and holds nothing of the answer', async () => {
    const bus = busOf(async () => ({ FailedEntryCount: 0 }));
    expect(await publishGateSettledNotice({ ...GATE, answer: 'secret' }, bus)).toBe(true);
    const [entry] = bus.client.send.mock.calls[0][0].input.Entries;
    expect(entry.Detail).not.toContain('secret');
    const event = {
      source: entry.Source,
      'detail-type': entry.DetailType,
      detail: JSON.parse(entry.Detail),
    };
    expect(isGateSettledNotice(event)).toBe(true);
    expect(isGatePendingNotice(event)).toBe(false);
    expect(gateOfSettledNotice(event)).toEqual(GATE);
  });

  it.each([
    ['refuses it', async () => ({ FailedEntryCount: 1 })],
    ['fails', async () => Promise.reject(new Error('unavailable'))],
  ])('never throws when the bus %s', async (_case, send) => {
    expect(await publishGateSettledNotice(GATE, busOf(send))).toBe(false);
  });

  it.each([
    [{ ...GATE, version: 2 }],
    [{ ...GATE, version: 1, outcome: 'pending' }],
    [{ version: 1, outcome: 'approved' }],
    [undefined],
  ])('is not read from %j', (detail) => {
    expect(gateOfSettledNotice({ detail })).toBeNull();
  });
});
