import { describe, expect, it, vi } from 'vitest';
import { createDestinationQueue } from '../destination-queue.js';

describe('the queue of sends to one destination', () => {
  it('runs the next send after a send that failed, once the pause is over', async () => {
    const timeline = [];
    const pause = vi.fn(async (ms) => timeline.push(`wait:${ms}`));
    const inDestinationOrder = createDestinationQueue({ cooldownMs: 550, pause });

    const failed = inDestinationOrder('19:a@thread.tacv2', async () => {
      timeline.push('first');
      throw new Error('refused');
    });
    const next = inDestinationOrder('19:a@thread.tacv2', async () => timeline.push('second'));

    await expect(failed).rejects.toThrow('refused');
    await next;
    expect(timeline).toEqual(['first', 'wait:550', 'second']);
  });

  it('does not make a destination wait for the sends to another one', async () => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const inDestinationOrder = createDestinationQueue({ cooldownMs: 550, pause: async () => {} });

    const slow = inDestinationOrder('19:a@thread.tacv2', () => held);
    const other = await inDestinationOrder('19:b@thread.tacv2', async () => 'sent');

    expect(other).toBe('sent');
    release();
    await slow;
  });
});
