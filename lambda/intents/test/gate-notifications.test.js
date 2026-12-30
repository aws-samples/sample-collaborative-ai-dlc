// The notification request of a gate that waits for a person
// (gate-notifications.js): what it holds, when there is none, and what happens
// to a notice that cannot be handled. Who is notified is covered through the
// handler in intents.test.js, with the stored roles and policies.
import { describe, expect, it, vi } from 'vitest';
import {
  GATE_PENDING_DETAIL_TYPE,
  GATE_PENDING_NOTICE_VERSION,
} from '../../shared/gate-pending-notice.js';
import { gateSourceEventId } from '../../shared/gate-source-event.js';
import { buildNotificationMessages } from '../../shared/notification-message.js';
import {
  NOTIFICATION_REQUEST_SOURCE,
  NotificationPublishError,
} from '../../shared/notification-publisher.js';
import { notificationTypes } from '../../shared/notification-registry.js';
import {
  GATE_EXCERPT_LENGTH,
  GATE_INTENT_TITLE_LENGTH,
  createGateNotifications,
} from '../gate-notifications.js';

const IDS = { projectId: 'p1', intentId: 'i1', executionId: 'i1', humanTaskId: 'q-1' };
const META = { projectId: 'p1', intentId: 'i1', title: 'Customer portal' };
const QUESTION = {
  humanTaskId: 'q-1',
  status: 'pending',
  kind: 'question',
  stageInstanceId: 'si-req',
  questions: JSON.stringify([{ text: 'Which database should the service use?' }]),
};

const noticeOf = (detail = {}) => ({
  source: NOTIFICATION_REQUEST_SOURCE,
  'detail-type': GATE_PENDING_DETAIL_TYPE,
  detail: { version: GATE_PENDING_NOTICE_VERSION, ...IDS, ...detail },
});

// A world with one gate of one intent, and the people who may act on it.
const worldOf = ({ gate = QUESTION, meta = META, people = ['u-owner', 'u-member'] } = {}) => {
  const publish = vi.fn(async (requests) => {
    // What the publisher of the platform checks before it sends anything.
    for (const request of requests)
      buildNotificationMessages(request, { types: notificationTypes });
  });
  const whoMayActOnGate = vi.fn(async () => people);
  const store = {
    getHumanTask: vi.fn(async () => gate),
    getExecution: vi.fn(async () => meta),
  };
  const notifications = createGateNotifications({ store, whoMayActOnGate, publish });
  const allRequests = () => publish.mock.calls.flatMap(([published]) => published);
  const requests = () => allRequests().filter(({ audience }) => audience !== 'space');
  const spaceRequests = () => allRequests().filter(({ audience }) => audience === 'space');
  return { ...notifications, publish, whoMayActOnGate, store, requests, spaceRequests };
};

describe('the notification request of a pending gate', () => {
  it('asks for a question notification for the people who may decide on the gate', async () => {
    const world = worldOf();

    expect(await world.notify(IDS)).toEqual({ recipients: 2 });

    expect(world.requests()).toEqual([
      {
        eventType: 'gate.question',
        sourceEventId: 'gate:i1:q-1',
        projectId: 'p1',
        intentId: 'i1',
        // The question has a form in Slack.
        target: { humanTaskId: 'q-1', slackForm: 'true' },
        display: {
          intentTitle: 'Customer portal',
          excerpt: 'Which database should the service use?',
        },
        recipients: ['u-owner', 'u-member'],
      },
    ]);
    expect(world.spaceRequests()).toEqual([
      expect.objectContaining({
        audience: 'space',
        eventType: 'question.pending',
        projectId: 'p1',
        sourceEventId: 'gate:i1:q-1',
      }),
    ]);
    // The gate and the intent as they are stored at that moment, and the rule
    // of the answer route for a decision.
    expect(world.store.getHumanTask).toHaveBeenCalledWith('i1', 'q-1', { consistentRead: true });
    expect(world.store.getExecution).toHaveBeenCalledWith('i1', { consistentRead: true });
    expect(world.whoMayActOnGate).toHaveBeenCalledWith({
      meta: META,
      intentId: 'i1',
      gate: QUESTION,
      action: 'decide',
    });
  });

  it.each([
    ['a checkpoint of an agent', { ...QUESTION, detail: { checkpoint: 'plan-approval' } }],
    [
      'a stage review',
      { ...QUESTION, kind: 'validation', questions: undefined, prompt: 'Approve' },
    ],
    ['a gate of a section', { ...QUESTION, kind: 'approval', stageInstanceId: null }],
    ['a review verdict', { ...QUESTION, kind: 'review-verdict' }],
  ])('asks for a gate notification for %s', async (_case, gate) => {
    const world = worldOf({ gate });

    await world.notify(IDS);

    expect(world.requests().map(({ eventType }) => eventType)).toEqual(['gate.approval']);
    expect(world.spaceRequests()[0].eventType).toBe('gate.pending');
  });

  it('shows the prompt of a gate the engine raised', async () => {
    const world = worldOf({
      gate: { ...QUESTION, kind: 'approval', questions: undefined, prompt: 'Review the skeleton' },
    });

    await world.notify(IDS);

    expect(world.requests()[0].display.excerpt).toBe('Review the skeleton');
  });

  it('says how many questions a gate asks, next to the first of them', async () => {
    const questions = JSON.stringify([
      { text: 'Which database should the service use?' },
      { text: 'Which region?' },
      { text: 'Who owns the data?' },
    ]);
    const world = worldOf({ gate: { ...QUESTION, questions } });

    await world.notify(IDS);

    expect(world.requests()[0].display).toEqual({
      intentTitle: 'Customer portal',
      excerpt: 'Which database should the service use?',
      questionCount: '3',
      body: '1. Which database should the service use?\n2. Which region?\n3. Who owns the data?',
    });
    // A shared channel can have readers outside the space.
    expect(world.spaceRequests()[0].display).not.toHaveProperty('body');
    expect(notificationTypes.describe(world.requests()[0]).text).toBe(
      '3 questions in “Customer portal”',
    );
  });

  it.each([
    ['a checkpoint, which is one decision', { detail: { checkpoint: 'plan-approval' } }],
    ['a list of questions that cannot be read', { questions: '[{"text": "Which' }],
  ])('counts no questions for %s', async (_case, fields) => {
    const questions = JSON.stringify([{ text: 'Approve the plan?' }, { text: 'And the scope?' }]);
    const world = worldOf({ gate: { ...QUESTION, questions, ...fields } });

    await world.notify(IDS);

    expect(world.requests()[0]).not.toHaveProperty('display.questionCount');
  });

  it('shows long text on one line, cut at a whole character', async () => {
    const title = `${'t'.repeat(GATE_INTENT_TITLE_LENGTH - 1)}😀 and more`;
    const prompt = `Line one\n\n  line two ${'x'.repeat(GATE_EXCERPT_LENGTH)}`;
    const world = worldOf({
      gate: { ...QUESTION, questions: undefined, prompt },
      meta: { ...META, title },
    });

    await world.notify(IDS);

    const { display } = world.requests()[0];
    // The emoji would be cut in two at the limit, so it is left out.
    expect(display.intentTitle).toBe(`${'t'.repeat(GATE_INTENT_TITLE_LENGTH - 1)}…`);
    expect(display.excerpt.startsWith('Line one line two xxx')).toBe(true);
    expect(display.excerpt).toHaveLength(GATE_EXCERPT_LENGTH + 1);
    expect(display.excerpt.endsWith('…')).toBe(true);
    expect(display.intentTitle.isWellFormed() && display.excerpt.isWellFormed()).toBe(true);
  });

  it('leaves out the text a gate or an intent does not have', async () => {
    const world = worldOf({
      gate: { ...QUESTION, questions: undefined },
      meta: { ...META, title: '  ' },
    });

    await world.notify(IDS);

    expect(world.requests()[0]).not.toHaveProperty('display.excerpt');
    expect(world.requests()[0]).not.toHaveProperty('display.intentTitle');
  });

  it('names one source event per gate of an execution', () => {
    expect(gateSourceEventId('i1', 'q-1')).toBe('gate:i1:q-1');
    expect(gateSourceEventId('i2', 'q-1')).not.toBe(gateSourceEventId('i1', 'q-1'));
  });

  it.each([
    ['was answered', { gate: { ...QUESTION, status: 'answered' } }],
    ['was approved', { gate: { ...QUESTION, status: 'approved' } }],
    ['was retired', { gate: { ...QUESTION, status: 'superseded' } }],
    ['is gone', { gate: null }],
  ])('asks for nothing when the gate %s', async (_case, options) => {
    const world = worldOf(options);

    expect(await world.notify(IDS)).toEqual({ recipients: 0 });
    expect(world.publish).not.toHaveBeenCalled();
    // The members are not read for a gate nobody waits at.
    expect(world.whoMayActOnGate).not.toHaveBeenCalled();
  });

  it.each([
    ['is gone', { meta: null }],
    ['is in another space than the notice names', { meta: { ...META, projectId: 'p2' } }],
  ])('asks for nothing when the intent %s', async (_case, options) => {
    const world = worldOf(options);

    expect(await world.notify(IDS)).toEqual({ recipients: 0 });
    expect(world.publish).not.toHaveBeenCalled();
    expect(world.whoMayActOnGate).not.toHaveBeenCalled();
  });

  it('still notifies the space when nobody may act on the gate', async () => {
    const world = worldOf({ people: [] });

    expect(await world.notify(IDS)).toEqual({ recipients: 0 });
    expect(world.spaceRequests()).toEqual([
      expect.objectContaining({
        audience: 'space',
        eventType: 'question.pending',
        projectId: 'p1',
        sourceEventId: 'gate:i1:q-1',
        target: { humanTaskId: 'q-1' },
      }),
    ]);
  });
});

describe('handling a gate notice', () => {
  it('publishes the request of the gate the notice names', async () => {
    const world = worldOf();

    expect(await world.handle(noticeOf())).toEqual({ ok: true, recipients: 2 });
    expect(world.requests().map(({ sourceEventId }) => sourceEventId)).toEqual(['gate:i1:q-1']);
  });

  it('asks for the same source event when a notice is handled twice', async () => {
    const world = worldOf();

    await world.handle(noticeOf());
    await world.handle(noticeOf());

    // The writer creates the record of a source event once.
    expect(world.requests().map(({ sourceEventId }) => sourceEventId)).toEqual([
      'gate:i1:q-1',
      'gate:i1:q-1',
    ]);
  });

  it.each([
    ['of a version it does not know', noticeOf({ version: 2 })],
    ['that names no gate', noticeOf({ humanTaskId: undefined })],
  ])('gives up a notice %s without another attempt', async (_case, event) => {
    const world = worldOf();

    expect(await world.handle(event)).toEqual({ ok: false });
    expect(world.store.getHumanTask).not.toHaveBeenCalled();
  });

  it('gives up a request the notification store would never accept', async () => {
    // A gate ID that does not fit the target of a record.
    const humanTaskId = 'q'.repeat(2000);
    const world = worldOf({ gate: { ...QUESTION, humanTaskId } });

    expect(await world.handle(noticeOf({ humanTaskId }))).toEqual({ ok: false });
  });

  it.each([
    [
      'the bus does not take the request',
      (world) => world.publish.mockRejectedValueOnce(new NotificationPublishError(1)),
    ],
    [
      'the gate cannot be read',
      (world) => world.store.getHumanTask.mockRejectedValueOnce(new Error('read of q-1 failed')),
    ],
    [
      'the members cannot be read',
      (world) =>
        world.whoMayActOnGate.mockRejectedValueOnce(
          new Error('Which database should the service use?'),
        ),
    ],
  ])('fails, so that the notice is handed over again, when %s', async (_case, fail) => {
    const world = worldOf();
    fail(world);

    // The error an invocation ends with holds no value of the gate.
    await expect(world.handle(noticeOf())).rejects.toThrow(/^Gate notifications not requested$/);
  });
});
