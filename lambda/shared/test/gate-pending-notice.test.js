// The notice that a gate waits for a person (gate-pending-notice.js): what is
// published to the event bus of the platform, and what is read from an event
// of it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GATE_PENDING_DETAIL_TYPE,
  gateOfPendingNotice,
  isGatePendingNotice,
  publishGatePendingNotice,
} from '../gate-pending-notice.js';
import {
  NOTIFICATION_REQUEST_DETAIL_TYPE,
  NOTIFICATION_REQUEST_SOURCE,
} from '../notification-publisher.js';

const GATE = { projectId: 'p1', intentId: 'i1', executionId: 'i1', humanTaskId: 'q-1' };

const clientOf = (send) => ({ send: vi.fn(send) });
const taken = () => clientOf(async () => ({ FailedEntryCount: 0 }));

// The event the bus hands to a rule target for one published entry.
const eventOf = (client) => {
  const [entry] = client.send.mock.calls[0][0].input.Entries;
  return {
    source: entry.Source,
    'detail-type': entry.DetailType,
    detail: JSON.parse(entry.Detail),
  };
};

describe('publishing a gate notice', () => {
  beforeEach(() => vi.stubEnv('NOTIFICATION_REQUEST_BUS', 'platform-bus'));
  afterEach(() => vi.unstubAllEnvs());

  it('puts one event on the bus of the platform, which names the gate and holds nothing of it', async () => {
    const client = taken();

    expect(await publishGatePendingNotice({ ...GATE, prompt: 'Which database?' }, { client })).toBe(
      true,
    );

    expect(client.send).toHaveBeenCalledTimes(1);
    const [entry] = client.send.mock.calls[0][0].input.Entries;
    expect(entry.EventBusName).toBe('platform-bus');
    expect(eventOf(client)).toEqual({
      source: NOTIFICATION_REQUEST_SOURCE,
      'detail-type': GATE_PENDING_DETAIL_TYPE,
      detail: { version: 1, ...GATE },
    });
  });

  it('is an event of its own: not a notification request, and not the outbound gate.pending event', () => {
    expect(GATE_PENDING_DETAIL_TYPE).not.toBe(NOTIFICATION_REQUEST_DETAIL_TYPE);
    expect(GATE_PENDING_DETAIL_TYPE).not.toBe('gate.pending');
  });

  it('publishes nothing without a bus', async () => {
    vi.stubEnv('NOTIFICATION_REQUEST_BUS', '');
    const client = taken();

    expect(await publishGatePendingNotice(GATE, { client })).toBe(false);
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each(Object.keys(GATE))('publishes nothing for a gate without its %s', async (field) => {
    const client = taken();

    expect(await publishGatePendingNotice({ ...GATE, [field]: undefined }, { client })).toBe(false);
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each([
    ['the bus refuses the event', async () => ({ FailedEntryCount: 1 })],
    [
      'the bus cannot be reached',
      async () => {
        throw new Error('connect ETIMEDOUT');
      },
    ],
  ])('answers false and does not throw when %s', async (_case, send) => {
    expect(await publishGatePendingNotice(GATE, { client: clientOf(send) })).toBe(false);
  });

  it('gives up at the deadline, also when the request does not end with it', async () => {
    const client = clientOf(() => new Promise(() => {}));

    expect(await publishGatePendingNotice(GATE, { client, signal: AbortSignal.timeout(20) })).toBe(
      false,
    );
    expect(client.send.mock.calls[0][1].abortSignal.aborted).toBe(true);
  });
});

describe('reading a gate notice', () => {
  const published = async () => {
    vi.stubEnv('NOTIFICATION_REQUEST_BUS', 'platform-bus');
    const client = taken();
    await publishGatePendingNotice(GATE, { client });
    vi.unstubAllEnvs();
    return eventOf(client);
  };

  it('gives the gate of a published notice', async () => {
    const event = await published();

    expect(isGatePendingNotice(event)).toBe(true);
    expect(gateOfPendingNotice(event)).toEqual(GATE);
  });

  it.each([
    ['a notification request', { 'detail-type': NOTIFICATION_REQUEST_DETAIL_TYPE }],
    ['an event of another source', { source: 'collaborative-ai-dlc' }],
    ['an upload event', { source: 'aws.s3', 'detail-type': 'Object Created' }],
  ])('does not take %s for a notice', async (_case, fields) => {
    const event = { ...(await published()), ...fields };

    expect(isGatePendingNotice(event)).toBe(false);
    expect(gateOfPendingNotice(event)).toBeNull();
  });

  it('does not take an API request for a notice', () => {
    expect(isGatePendingNotice({ httpMethod: 'GET', path: '/projects' })).toBe(false);
    expect(isGatePendingNotice(undefined)).toBe(false);
  });

  it.each([
    ['of another version', { version: 2 }],
    ['without a gate', { humanTaskId: undefined }],
    ['with an ID that is not text', { executionId: 7 }],
  ])('gives no gate for a notice %s', async (_case, fields) => {
    const event = await published();
    event.detail = { ...event.detail, ...fields };

    expect(isGatePendingNotice(event)).toBe(true);
    expect(gateOfPendingNotice(event)).toBeNull();
  });
});
