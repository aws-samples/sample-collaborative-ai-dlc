import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { slackGateTarget } from '../../shared/slack/gate-form.js';
import { slackReplyTarget } from '../../shared/slack/reply.js';
import { createSlackInteractions } from '../interactions.js';
import { slackTextToMarkdown } from '../slack-text.js';

const NOW = 1_800_000_000_000;
const SIGNING_SECRET = 'test-signing-secret';
const THREAD = {
  userId: 'user1',
  projectId: 'space1',
  intentId: 'intent1',
  discussionId: 'thread1',
  title: 'Ada replied · Homepage',
};
const REPLY = 'Use clicks per user';

let world;
beforeEach(() => {
  const platform = {
    state: 'configured',
    revision: 2,
    app: { clientId: '123.456', secretVersion: 'app', hasSigningSecret: true },
    connection: { secretVersion: 'token', appId: 'A123', workspace: { id: 'T123', name: 'Team' } },
  };
  const user = {
    recordVersion: 1,
    slackAccount: { userId: 'U456', displayName: 'Ada', workspaceId: 'T123', appId: 'A123' },
  };
  const secrets = {
    app: { clientId: '123.456', clientSecret: 'private', signingSecret: SIGNING_SECRET },
    token: { accessToken: 'private-access-token' },
  };
  const client = {
    openView: vi.fn(async () => ({ viewId: 'V1' })),
    updateView: vi.fn(async () => {}),
    postMessage: vi.fn(async () => ({ channelId: 'D1', messageTs: '3.4' })),
  };
  const deps = {
    ddb: { send: vi.fn(async () => ({ Item: user })) },
    settingsTableName: 'settings',
    store: { read: vi.fn(async () => platform), readSecret: vi.fn(async (kind) => secrets[kind]) },
    client,
    messages: { discussionOfThread: vi.fn(async () => THREAD) },
    runLater: vi.fn(async () => {}),
    postMessage: vi.fn(async () => ({ statusCode: 201 })),
    callIntents: vi.fn(),
    logger: { warn: vi.fn(), error: vi.fn() },
    clock: () => NOW,
    pause: vi.fn(async () => {}),
  };
  world = { ...deps, platform, user, ...createSlackInteractions(deps) };
});

const requestOf = (payload, { secret = SIGNING_SECRET, timestamp = NOW / 1000, ...event } = {}) => {
  const json = JSON.stringify(payload);
  const isEvent = payload.event || payload.challenge;
  const body = isEvent ? json : new URLSearchParams({ payload: json }).toString();
  const signature = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
  return {
    headers: {
      'X-Slack-Signature': `v0=${signature}`,
      'X-Slack-Request-Timestamp': String(timestamp),
    },
    body,
    ...event,
  };
};
const slackPayload = (fields) => ({
  api_app_id: 'A123',
  team: { id: 'T123' },
  user: { id: 'U456' },
  ...fields,
});
const click = (fields = {}) =>
  slackPayload({
    type: 'block_actions',
    trigger_id: 'trigger1',
    container: { channel_id: 'D1', message_ts: '1.2' },
    actions: [{ action_id: 'discussion_reply', value: slackReplyTarget.encode(THREAD) }],
    ...fields,
  });
const submission = (value = REPLY, fields = {}) =>
  slackPayload({
    type: 'view_submission',
    view: {
      id: 'V123',
      callback_id: 'discussion_reply',
      private_metadata: JSON.stringify({ ...THREAD, channelId: 'D1', messageTs: '1.2' }),
      state: { values: { reply: { reply: { value } } } },
    },
    ...fields,
  });
const nothingHappened = () => {
  expect(world.client.openView).not.toHaveBeenCalled();
  expect(world.runLater).not.toHaveBeenCalled();
};

describe('a request to the interactions route', () => {
  it.each([
    ['another signing secret', () => requestOf(click(), { secret: 'other' })],
    ['an old timestamp', () => requestOf(click(), { timestamp: NOW / 1000 - 301 })],
    ['a changed body', () => ({ ...requestOf(click()), body: 'payload=%7B%7D' })],
    ['no signature', () => ({ ...requestOf(click()), headers: {} })],
    ['another app', () => requestOf(click({ api_app_id: 'A999' }))],
    ['another workspace', () => requestOf(click({ team: { id: 'T999' } }))],
  ])('is refused with %s', async (_case, build) => {
    expect((await world.handleRequest(build())).statusCode).toBe(401);
    nothingHappened();
  });

  it('is refused while no signing secret is stored', async () => {
    delete world.platform.app.hasSigningSecret;
    expect((await world.handleRequest(requestOf(click()))).statusCode).toBe(401);
    nothingHappened();
  });

  it('is accepted with lower-case headers and a Base64 body', async () => {
    const request = requestOf(click());
    const response = await world.handleRequest({
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
      ),
      body: Buffer.from(request.body).toString('base64'),
      isBase64Encoded: true,
    });
    expect(response.statusCode).toBe(200);
    expect(world.client.openView).toHaveBeenCalledOnce();
  });

  it('acknowledges a button that only opens a link', async () => {
    const response = await world.handleRequest(
      requestOf(click({ actions: [{ action_id: 'open' }] })),
    );
    expect(response).toEqual({ statusCode: 200, body: '' });
    nothingHappened();
  });
});

describe('the Reply button', () => {
  it('opens a form that remembers the thread and the message', async () => {
    await world.handleRequest(requestOf(click()));
    const [token, { triggerId, view }] = world.client.openView.mock.calls[0];
    expect([token, triggerId]).toEqual(['private-access-token', 'trigger1']);
    expect(view.callback_id).toBe('discussion_reply');
    expect(JSON.parse(view.private_metadata)).toEqual({
      ...THREAD,
      channelId: 'D1',
      messageTs: '1.2',
    });
  });

  it('opens no form for a Slack account that is not linked to the person', async () => {
    await world.handleRequest(requestOf(click({ user: { id: 'U999' } })));
    const [, { view }] = world.client.openView.mock.calls[0];
    expect(view.callback_id).toBeUndefined();
    expect(JSON.stringify(view)).toContain('no longer linked');
  });
});

describe('a submitted reply', () => {
  it('is handed over once per form, and acknowledged', async () => {
    const response = await world.handleRequest(requestOf(submission()));
    expect(response).toEqual({ statusCode: 200, body: '' });
    await world.handleRequest(requestOf(submission()));
    const [[first], [second]] = world.runLater.mock.calls;
    expect(first).toMatchObject({
      ...THREAD,
      slackUserId: 'U456',
      displayName: 'Ada',
      content: REPLY,
    });
    expect(first.messageId).toMatch(/^dm-[a-f0-9]{32}$/);
    expect(second.messageId).toBe(first.messageId);
    expect(world.postMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty reply', () => submission('  '), 'Write a reply'],
    ['an unlinked account', () => submission(REPLY, { user: { id: 'U999' } }), 'no longer linked'],
  ])('keeps the form open for %s', async (_case, build, message) => {
    const response = await world.handleRequest(requestOf(build()));
    expect(JSON.parse(response.body)).toEqual({
      response_action: 'errors',
      errors: { reply: expect.stringContaining(message) },
    });
    expect(world.runLater).not.toHaveBeenCalled();
  });
});

describe('posting a reply', () => {
  const work = {
    work: 'reply',
    ...THREAD,
    channelId: 'D1',
    messageTs: '1.2',
    slackUserId: 'U456',
    displayName: 'Ada',
    messageId: 'dm-0123456789abcdef',
    content: REPLY,
  };

  it('posts as the person and confirms in the thread of the notification', async () => {
    await world.runWork(work);
    expect(world.postMessage).toHaveBeenCalledWith({
      source: 'slack-reply',
      userId: 'user1',
      displayName: 'Ada',
      projectId: 'space1',
      intentId: 'intent1',
      discussionId: 'thread1',
      messageId: work.messageId,
      content: REPLY,
    });
    expect(world.client.postMessage).toHaveBeenCalledWith(
      'private-access-token',
      expect.objectContaining({
        channel: 'D1',
        threadTs: '1.2',
        text: expect.stringMatching(/^✅/),
      }),
    );
  });

  it('tries again while another attempt holds the message', async () => {
    world.postMessage.mockResolvedValueOnce({ statusCode: 409 });
    await world.runWork(work);
    expect(world.postMessage).toHaveBeenCalledTimes(2);
    expect(world.client.postMessage.mock.calls[0][1].text).toMatch(/^✅/);
  });

  it.each([
    ['is no longer allowed', async () => ({ statusCode: 403 }), 'no longer write'],
    ['finds no discussion', async () => ({ statusCode: 404 }), 'no longer exists'],
    ['fails', async () => Promise.reject(new Error(REPLY)), 'Use AI-DLC instead'],
  ])('gives the text back when it %s, and logs none of it', async (_case, outcome, reason) => {
    world.postMessage.mockImplementation(outcome);
    await world.runWork(work);
    const [, message] = world.client.postMessage.mock.calls[0];
    expect(message.text).toContain(reason);
    expect(message.blocks[1].text.text).toBe(REPLY);
    const logged = JSON.stringify([world.logger.warn.mock.calls, world.logger.error.mock.calls]);
    expect(logged).not.toContain(REPLY);
  });
});

describe('answering a gate', () => {
  const GATE = {
    userId: 'user1',
    projectId: 'space1',
    intentId: 'intent1',
    humanTaskId: 'gate1',
    title: '2 questions in “Homepage”',
  };
  const place = { channelId: 'D1', messageTs: '1.2' };
  const respond = (statusCode, body = {}) => ({ statusCode, body: JSON.stringify(body) });
  const clickGate = (fields) =>
    click({
      actions: [{ action_id: 'gate_answer', value: slackGateTarget.encode(GATE) }],
      ...fields,
    });
  const submitGate = (value, fields) =>
    slackPayload({
      type: 'view_submission',
      view: {
        id: 'V1',
        callback_id: 'gate_answer',
        private_metadata: JSON.stringify({ ...GATE, ...place, questions: 1 }),
        state: { values: { 'text-0': { value: { value } } } },
      },
      ...fields,
    });
  const answerWork = {
    ...GATE,
    ...place,
    work: 'gateAnswer',
    slackUserId: 'U456',
    displayName: 'Ada',
    filled: { answers: [{ selectedOptions: [], freeText: REPLY }] },
  };

  it('opens at once and loads the form afterwards', async () => {
    await world.handleRequest(requestOf(clickGate()));
    expect(JSON.stringify(world.client.openView.mock.calls[0][1].view)).toContain('Loading');
    expect(world.callIntents).not.toHaveBeenCalled();

    const form = { kind: 'question', questions: [{ text: 'Why?', type: 'single', options: [] }] };
    world.callIntents.mockResolvedValue(respond(200, { form }));
    await world.runWork(world.runLater.mock.calls[0][0]);
    const [, { viewId, view }] = world.client.updateView.mock.calls[0];
    expect(viewId).toBe('V1');
    expect(JSON.parse(view.private_metadata)).toEqual({ ...GATE, ...place, questions: 1 });
  });

  it.each([
    ['is settled', respond(200, { settled: true }), 'settled already'],
    ['needs the platform', respond(200, {}), 'Answer this one in AI-DLC'],
    ['is not theirs to decide', respond(403), 'may not decide'],
  ])('says so when the gate %s', async (_case, response, text) => {
    world.callIntents.mockResolvedValue(response);
    await world.runWork({ ...GATE, ...place, work: 'gateForm', viewId: 'V1' });
    const [, { view }] = world.client.updateView.mock.calls[0];
    expect(view.submit).toBeUndefined();
    expect(JSON.stringify(view)).toContain(text);
  });

  it('refuses a Slack account that is not linked to the person', async () => {
    await world.handleRequest(requestOf(clickGate({ user: { id: 'U999' } })));
    const response = await world.handleRequest(
      requestOf(submitGate(REPLY, { user: { id: 'U999' } })),
    );
    expect(JSON.parse(response.body).errors['text-0']).toContain('no longer linked');
    expect(world.runLater).not.toHaveBeenCalled();
  });

  it('hands a complete answer over and keeps an incomplete form open', async () => {
    const open = await world.handleRequest(requestOf(submitGate(' ')));
    expect(JSON.parse(open.body).response_action).toBe('errors');
    await world.handleRequest(requestOf(submitGate(REPLY)));
    expect(world.runLater.mock.calls).toEqual([[expect.objectContaining(answerWork)]]);
  });

  it('answers as the person, again while the run is busy, and confirms', async () => {
    world.callIntents
      .mockResolvedValueOnce(respond(409, { code: 'gate_answer_conflict' }))
      .mockResolvedValueOnce(respond(200));
    await world.runWork(answerWork);
    expect(world.callIntents).toHaveBeenLastCalledWith({
      source: 'slack-gate',
      action: 'answer',
      userId: 'user1',
      projectId: 'space1',
      intentId: 'intent1',
      humanTaskId: 'gate1',
      displayName: 'Ada',
      filled: answerWork.filled,
    });
    expect(world.client.postMessage.mock.calls[0][1].text).toMatch(/^✅/);
  });

  it.each([
    [respond(409, { error: 'Gate already answered' }), 'somebody answered it'],
    [respond(503, { code: 'durable_callback_resume_failed' }), 'It is recorded'],
    [respond(500), 'Use AI-DLC instead'],
  ])('gives the text back with the reason, once: %j', async (response, reason) => {
    world.callIntents.mockResolvedValue(response);
    await world.runWork(answerWork);
    expect(world.callIntents).toHaveBeenCalledOnce();
    const [, message] = world.client.postMessage.mock.calls[0];
    expect(message.text).toContain(reason);
    expect(message.blocks[1].text.text).toBe(REPLY);
    expect(JSON.stringify(world.logger.warn.mock.calls)).not.toContain(REPLY);
  });
});

describe('a message typed to the app', () => {
  const typed = (event = {}, fields = {}) => ({
    type: 'event_callback',
    api_app_id: 'A123',
    team_id: 'T123',
    event: {
      type: 'message',
      channel_type: 'im',
      channel: 'D1',
      user: 'U456',
      text: REPLY,
      ts: '5.6',
      thread_ts: '1.2',
      ...event,
    },
    ...fields,
  });
  const receive = async (payload) => {
    expect((await world.handleRequest(requestOf(payload))).statusCode).toBe(200);
    for (const [work] of world.runLater.mock.calls) await world.runWork(work);
  };
  const reported = () => world.client.postMessage.mock.calls.map(([, message]) => message);

  it('answers the check of the URL only with a valid signature', async () => {
    const check = { type: 'url_verification', challenge: 'abc' };
    expect(await world.handleRequest(requestOf(check))).toMatchObject({ body: 'abc' });
    expect((await world.handleRequest(requestOf(check, { secret: 'other' }))).statusCode).toBe(401);
    const otherTeam = requestOf(typed({}, { team_id: 'T999' }));
    expect((await world.handleRequest(otherTeam)).statusCode).toBe(401);
  });

  it('is posted to the discussion of its thread, and confirmed once', async () => {
    await receive(typed());
    const [[request]] = world.postMessage.mock.calls;
    expect(request).toMatchObject({ userId: 'user1', discussionId: 'thread1', content: REPLY });
    expect(reported()).toEqual([expect.objectContaining({ channel: 'D1', threadTs: '1.2' })]);

    // Slack sends the event again.
    world.runLater.mockClear();
    world.postMessage.mockResolvedValueOnce({ statusCode: 200 });
    await receive(typed());
    expect(world.postMessage.mock.calls[1][0].messageId).toBe(request.messageId);
    expect(reported()).toHaveLength(1);
  });

  it.each([
    ['of the app itself', { bot_id: 'B1' }],
    ['that was edited', { subtype: 'message_changed', user: undefined }],
    ['in a channel', { channel_type: 'channel' }],
  ])('is left alone when it is one %s', async (_case, event) => {
    await receive(typed(event));
    expect(world.runLater).not.toHaveBeenCalled();
  });

  it.each([
    ['outside a discussion', undefined, {}, 'write in the thread'],
    ['with a file', THREAD, { subtype: 'file_share' }, 'files cannot be added'],
    ['from another account', THREAD, { user: 'U999' }, 'no longer linked'],
  ])('is not posted %s, and says why', async (_case, thread, event, reason) => {
    world.messages.discussionOfThread.mockResolvedValue(thread);
    await receive(typed(event));
    expect(world.postMessage).not.toHaveBeenCalled();
    expect(reported()[0].text).toContain(reason);
  });

  it.each([
    ['*bold* and ~old~ 2 * 3', '**bold** and ~~old~~ 2 * 3'],
    ['<https://x.test/a|docs> <https://x.test>', '[docs](https://x.test/a) https://x.test'],
    ['<@U123|ada> <#C1|general> <!here>', '@ada #general @here'],
    ['a &lt; b &amp;&amp; `*x* &gt; 1`', 'a < b && `*x* > 1`'],
    ['&amp;lt;', '&lt;'],
  ])('reads %j as Markdown', (text, markdown) => {
    expect(slackTextToMarkdown(text)).toBe(markdown);
  });
});
