// The notification publisher (notification-publisher.js) and the message it
// puts on the event bus (notification-message.js). The bus is a client that
// keeps what it was sent; no test needs a table. One test uses the client of
// the SDK, against a local server.
import { createServer } from 'node:http';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_MESSAGE_VERSION,
  NOTIFICATION_REPLACE_DISPLAY,
} from '../notification-message.js';
import {
  NOTIFICATION_PUBLISH_FAILURE,
  NOTIFICATION_REQUEST_DETAIL_TYPE,
  NOTIFICATION_REQUEST_SOURCE,
  createNotificationPublisher,
} from '../notification-publisher.js';
import { createNotificationTypeRegistry } from '../notification-registry.js';
import {
  NOTIFICATION_DISPLAY_MAX_BYTES,
  NOTIFICATION_STORE_VALIDATION_ERROR,
} from '../notification-store-record.js';

const BUS_NAME = 'platform-test-events';

const types = createNotificationTypeRegistry(
  [
    { id: 'test.once', label: 'Once', description: 'One record per event.' },
    {
      id: 'test.latest',
      label: 'Latest',
      description: 'One record that shows the latest occurrence.',
      storage: 'latest',
    },
  ].map((type) => ({ ...type, text: () => type.label, link: () => undefined })),
);

// `answer(input, n)` decides what the bus says to its n-th send; by default
// it takes every message.
const setup = (answer = () => ({ FailedEntryCount: 0 })) => {
  const sends = [];
  const eventBridge = {
    send: async (command) => {
      sends.push(command.input);
      return answer(command.input, sends.length);
    },
  };
  const publisher = createNotificationPublisher({ eventBridge, busName: BUS_NAME, types });
  const messages = () =>
    sends.flatMap(({ Entries }) => Entries.map(({ Detail }) => JSON.parse(Detail)));
  return { publisher, sends, messages };
};

const once = (fields = {}) => ({
  eventType: 'test.once',
  sourceEventId: 'test.once:thing-1',
  projectId: 'space-1',
  intentId: 'intent-1',
  target: { thingId: 'thing-1' },
  display: { authorName: 'Ada Lovelace', excerpt: 'Can you look at this?' },
  recipients: ['sub-grace'],
  ...fields,
});
const latest = (fields = {}) =>
  once({
    eventType: 'test.latest',
    sourceEventId: 'test.latest:thing-1',
    occurredAt: 1_800_000_000_000,
    occurrenceId: 'occurrence-1',
    ...fields,
  });

// The characters of XML 1.0, which every service takes.
const everyServiceTakes = (character) => {
  const code = character.codePointAt(0);
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    code >= 0x10000
  );
};

const rejectionOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('publishing notification requests', () => {
  it('sends one message per request, with the version of the contract and each recipient once', async () => {
    const { publisher, sends, messages } = setup();

    const result = await publisher.publish([
      once({ recipients: ['sub-grace', 'sub-edsger', 'sub-grace'] }),
      latest({ intentId: undefined, target: null }),
    ]);

    expect(result).toEqual({ messages: 2 });
    expect(sends).toHaveLength(1);
    // Each message is one event of the bus, which the rule of the writer matches.
    const event = {
      EventBusName: BUS_NAME,
      Source: NOTIFICATION_REQUEST_SOURCE,
      DetailType: NOTIFICATION_REQUEST_DETAIL_TYPE,
    };
    expect(sends[0].Entries).toEqual([
      { ...event, Detail: expect.any(String) },
      { ...event, Detail: expect.any(String) },
    ]);
    expect(messages()).toEqual([
      {
        version: NOTIFICATION_MESSAGE_VERSION,
        eventType: 'test.once',
        sourceEventId: 'test.once:thing-1',
        projectId: 'space-1',
        intentId: 'intent-1',
        target: { thingId: 'thing-1' },
        display: { authorName: 'Ada Lovelace', excerpt: 'Can you look at this?' },
        recipients: ['sub-grace', 'sub-edsger'],
      },
      {
        version: NOTIFICATION_MESSAGE_VERSION,
        eventType: 'test.latest',
        sourceEventId: 'test.latest:thing-1',
        projectId: 'space-1',
        display: { authorName: 'Ada Lovelace', excerpt: 'Can you look at this?' },
        occurredAt: 1_800_000_000_000,
        occurrenceId: 'occurrence-1',
        recipients: ['sub-grace'],
      },
    ]);
  });

  // U+FFFE and U+FFFF are the two characters outside XML 1.0 that a message
  // text can hold and JSON.stringify does not escape.
  it('sends a detail every service takes for text with U+FFFE or U+FFFF, and the same text is read back', async () => {
    const { publisher, sends, messages } = setup();
    const display = { authorName: 'Ada\uFFFE Lovelace', excerpt: 'before \uFFFF after \u0001' };

    await publisher.publish([once({ display }), latest({ display })]);

    const details = sends.flatMap(({ Entries }) => Entries.map(({ Detail }) => Detail));
    expect(details).toHaveLength(2);
    for (const detail of details) {
      expect([...detail].filter((character) => !everyServiceTakes(character))).toEqual([]);
      expect(detail).toContain('before \\uffff after');
    }
    expect(messages().map((message) => message.display)).toEqual([display, display]);
  });

  it('sends a display replacement with its action and nothing but the source event, the display content and the occurrence', async () => {
    const { publisher, messages } = setup();
    const display = { authorName: 'Ada Lovelace' };

    await publisher.publish([
      {
        action: NOTIFICATION_REPLACE_DISPLAY,
        eventType: 'test.once',
        sourceEventId: 'test.once:thing-1',
        display,
        recipients: ['sub-grace', 'sub-grace', 'sub-edsger'],
      },
      {
        action: NOTIFICATION_REPLACE_DISPLAY,
        eventType: 'test.latest',
        sourceEventId: 'test.latest:thing-1',
        display: {},
        occurrenceId: 'occurrence-1',
        recipients: ['sub-grace'],
      },
    ]);

    expect(messages()).toEqual([
      {
        version: NOTIFICATION_MESSAGE_VERSION,
        action: NOTIFICATION_REPLACE_DISPLAY,
        eventType: 'test.once',
        sourceEventId: 'test.once:thing-1',
        display,
        recipients: ['sub-grace', 'sub-edsger'],
      },
      {
        version: NOTIFICATION_MESSAGE_VERSION,
        action: NOTIFICATION_REPLACE_DISPLAY,
        eventType: 'test.latest',
        sourceEventId: 'test.latest:thing-1',
        display: {},
        occurrenceId: 'occurrence-1',
        recipients: ['sub-grace'],
      },
    ]);
  });

  it('sends nothing for a request that names nobody', async () => {
    const { publisher, sends } = setup();

    expect(await publisher.publish([once({ recipients: [] })])).toEqual({ messages: 0 });
    expect(sends).toEqual([]);
  });

  it('gives 100 people to a message and 10 messages to a send', async () => {
    const { publisher, sends, messages } = setup();
    const recipients = Array.from({ length: 1_050 }, (_, i) => `sub-${i}`);

    expect(await publisher.publish([once({ recipients })])).toEqual({ messages: 11 });

    expect(sends.map(({ Entries }) => Entries.length)).toEqual([10, 1]);
    expect(messages().map((message) => message.recipients.length)).toEqual([
      ...Array.from({ length: 10 }, () => 100),
      50,
    ]);
    expect(messages().flatMap((message) => message.recipients)).toEqual(recipients);
  });

  it.each([
    [
      'a type that is not registered',
      once({ eventType: 'test.gone' }),
      'eventType',
      'unknown_type',
    ],
    ['no source event', once({ sourceEventId: '' }), 'sourceEventId', 'required'],
    ['no space', once({ projectId: undefined }), 'projectId', 'required'],
    ['no space as the latest', latest({ projectId: null }), 'projectId', 'required'],
    ['a space that is not text', once({ projectId: 7 }), 'projectId', 'invalid_type'],
    ['no list of recipients', once({ recipients: undefined }), 'recipients', 'required'],
    [
      'a recipient that is not a user ID',
      once({ recipients: ['sub-a', 7] }),
      'userId',
      'invalid_type',
    ],
    ['a field that is not known', once({ channel: 'mail' }), 'request', 'unknown_field'],
    [
      'text the store does not take',
      once({ display: { excerpt: 'x'.repeat(NOTIFICATION_DISPLAY_MAX_BYTES) } }),
      'display',
      'too_long',
    ],
    [
      'an occurrence for a type that is stored once',
      once({ occurredAt: 1_800_000_000_000, occurrenceId: 'occurrence-1' }),
      'request',
      'unknown_field',
    ],
    [
      'no occurrence for a type that is stored as the latest',
      latest({ occurredAt: undefined }),
      'occurredAt',
      'required',
    ],
    ['an action that is not known', once({ action: 'delete' }), 'action', 'unknown_action'],
    [
      'a display replacement that holds more than the display content',
      once({ action: NOTIFICATION_REPLACE_DISPLAY }),
      'request',
      'unknown_field',
    ],
    [
      'a display replacement of the latest occurrence that does not name it',
      {
        action: NOTIFICATION_REPLACE_DISPLAY,
        eventType: 'test.latest',
        sourceEventId: 'test.latest:thing-1',
        recipients: ['sub-grace'],
      },
      'occurrenceId',
      'required',
    ],
    [
      'a display replacement with an occurrence for a type that is stored once',
      {
        action: NOTIFICATION_REPLACE_DISPLAY,
        eventType: 'test.once',
        sourceEventId: 'test.once:thing-1',
        occurrenceId: 'occurrence-1',
        recipients: ['sub-grace'],
      },
      'request',
      'unknown_field',
    ],
  ])(
    'refuses a request with %s, and sends nothing of the others',
    async (_case, request, field, reason) => {
      const { publisher, sends } = setup();

      const error = await rejectionOf(publisher.publish([once(), request]));

      expect(error).toMatchObject({ code: NOTIFICATION_STORE_VALIDATION_ERROR, field, reason });
      expect(sends).toEqual([]);
    },
  );

  it('fails when a send fails, with the number of messages and nothing of their content', async () => {
    const { publisher } = setup(() => {
      throw Object.assign(new Error('Ada Lovelace: connect ETIMEDOUT'), { name: 'TimeoutError' });
    });

    const error = await rejectionOf(publisher.publish([once(), latest()]));

    expect(error).toMatchObject({ code: NOTIFICATION_PUBLISH_FAILURE, failed: 2 });
    expect(error.cause.name).toBe('TimeoutError');
    expect(error.message).not.toMatch(/Ada|sub-grace/);
  });

  it('fails when the bus takes a part only, and still offers every send', async () => {
    const recipients = Array.from({ length: 1_050 }, (_, i) => `sub-${i}`);
    const { publisher, sends } = setup((input, n) =>
      n === 1
        ? {
            FailedEntryCount: 1,
            Entries: input.Entries.map((_entry, index) =>
              index === 3 ? { ErrorCode: 'InternalFailure' } : { EventId: `event-${index}` },
            ),
          }
        : { FailedEntryCount: 0 },
    );

    const error = await rejectionOf(publisher.publish([once({ recipients })]));

    expect(error).toMatchObject({ code: NOTIFICATION_PUBLISH_FAILURE, failed: 1 });
    expect(sends).toHaveLength(2);
  });

  it('gives up at the deadline when the bus never answers: aborts the send that is running and starts no other', async () => {
    const sends = [];
    const eventBridge = {
      send: (command, { abortSignal }) => {
        sends.push({ entries: command.input.Entries.length, abortSignal });
        return new Promise(() => {});
      },
    };
    const publisher = createNotificationPublisher({
      eventBridge,
      busName: BUS_NAME,
      types,
      timeoutMs: 20,
    });
    // Eleven messages are two sends.
    const recipients = Array.from({ length: 1_050 }, (_, i) => `sub-${i}`);

    const error = await rejectionOf(publisher.publish([once({ recipients })]));

    expect(error).toMatchObject({ code: NOTIFICATION_PUBLISH_FAILURE, failed: 11 });
    expect(error.cause.name).toBe('TimeoutError');
    expect(sends).toEqual([{ entries: 10, abortSignal: expect.any(AbortSignal) }]);
    expect(sends[0].abortSignal.aborted).toBe(true);
  });

  // The request timeout of the client of the SDK logs a warning and leaves
  // the request open. The deadline has to end the request itself.
  it('ends the request of the client of the SDK at the deadline when the bus takes it and never answers', async () => {
    let requests = 0;
    const server = createServer(() => {
      requests += 1;
    });
    const connectionClosed = new Promise((resolve) => {
      server.on('connection', (socket) => socket.on('close', resolve));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const eventBridge = new EventBridgeClient({
      endpoint: `http://127.0.0.1:${server.address().port}`,
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    try {
      const publisher = createNotificationPublisher({
        eventBridge,
        busName: BUS_NAME,
        types,
        timeoutMs: 1000,
      });

      const error = await rejectionOf(publisher.publish([once()]));

      expect(error).toMatchObject({ code: NOTIFICATION_PUBLISH_FAILURE, failed: 1 });
      expect(error.cause.name).toBe('TimeoutError');
      expect(requests).toBe(1);
      // The client closed the connection: the request is not left open.
      await connectionClosed;
    } finally {
      eventBridge.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('needs a client and a bus', () => {
    expect(() => createNotificationPublisher({ busName: BUS_NAME })).toThrow(
      /eventBridge required/,
    );
    expect(() => createNotificationPublisher({ eventBridge: {}, busName: '' })).toThrow(
      /busName required/,
    );
  });
});
