import { describe, expect, it, vi } from 'vitest';
import { createTeamsClient } from '../../shared/teams/client.js';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const TENANT = '11111111-1111-4111-8111-111111111111';
const CHANNEL = '19:abc123@thread.tacv2';
const activity = { type: 'message', summary: 'A gate needs a decision' };
const destination = { tenantId: TENANT, channelId: CHANNEL, activity };
const reply = (status, headers = {}) =>
  new Response(JSON.stringify({ message: 'test-provider-text' }), { status, headers });
const sendWith = (answer) => {
  const fetchImpl = vi.fn(answer);
  const client = createTeamsClient({ fetchImpl, clock: () => NOW });
  return {
    fetchImpl,
    send: () => client.sendToChannel('test-bot-token', destination).catch((error) => error),
  };
};

describe('Microsoft Entra ID token for delivery', () => {
  it('gives the token with the lifetime Entra ID states', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ token_type: 'Bearer', access_token: 'test-token', expires_in: 3599 }),
        ),
      );

    const token = await createTeamsClient({ fetchImpl }).issueToken({
      tenantId: TENANT,
      clientId: TENANT,
      clientSecret: 'test-secret',
    });

    expect(token).toEqual({ accessToken: 'test-token', expiresIn: 3599 });
  });
});

describe('Bot Framework Connector adapter', () => {
  it('starts a conversation in the channel of the tenant with the message, without redirects', async () => {
    const { fetchImpl, send } = sendWith(async () => new Response('{}', { status: 201 }));

    expect(await send()).toBeUndefined();

    const [url, request] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://smba.trafficmanager.net/teams/v3/conversations');
    expect(request).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-bot-token' },
    });
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(request.body)).toEqual({
      isGroup: true,
      channelData: { channel: { id: CHANNEL }, tenant: { id: TENANT } },
      activity,
    });
  });

  it('reads the answer of a post that Teams accepted', async () => {
    const answer = new Response('{"id":"test-activity"}', { status: 201 });
    const { send } = sendWith(async () => answer);

    expect(await send()).toBeUndefined();

    expect(answer.bodyUsed).toBe(true);
  });

  it.each([
    [401, 'TEAMS_BOT_UNAUTHORIZED', true],
    [403, 'TEAMS_APP_NOT_IN_TEAM', false],
    [404, 'TEAMS_CHANNEL_NOT_FOUND', false],
    [400, 'TEAMS_MESSAGE_REFUSED', false],
    [500, 'TEAMS_UNAVAILABLE', false],
    [502, 'TEAMS_UNAVAILABLE', false],
    [504, 'TEAMS_UNAVAILABLE', false],
  ])('names a %s answer %s, without the text of Microsoft', async (status, code, permanent) => {
    const { send } = sendWith(async () => reply(status));

    const failure = await send();

    expect(failure).toMatchObject({ name: 'TeamsSettingsError', code, permanent });
    expect(failure.retryAfterMs).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain('test-provider-text');
    expect(failure.message).not.toContain('test-provider-text');
  });

  it('names a refused channel post without claiming that the missing app is the only cause', async () => {
    const { send } = sendWith(async () => reply(403));

    expect((await send()).message).toBe(
      'Microsoft Teams refused the post to this channel. Check that the Teams app of the bot is added to the team of the channel.',
    );
  });

  const refusal = (status, code) =>
    new Response(JSON.stringify({ error: { code, message: 'test-provider-text' } }), { status });

  it.each([
    'BotDisabledByAdmin',
    'BotNotInConversationRoster',
    'ConversationBlockedByUser',
    'ForbiddenOperationException',
    'NotEnoughPermissions',
  ])('keeps the code %s that Microsoft documents for a refusal', async (providerCode) => {
    const { send } = sendWith(async () => refusal(403, providerCode));

    expect(await send()).toMatchObject({ code: 'TEAMS_APP_NOT_IN_TEAM', providerCode });
  });

  it.each([
    [400, 'BadArgument', 'TEAMS_MESSAGE_REFUSED'],
    [413, 'MessageSizeTooBig', 'TEAMS_MESSAGE_REFUSED'],
    [404, 'ConversationNotFound', 'TEAMS_CHANNEL_NOT_FOUND'],
  ])(
    'keeps the code of a %s answer %s that Microsoft documents',
    async (status, providerCode, code) => {
      const { send } = sendWith(async () => refusal(status, providerCode));

      const failure = await send();

      expect(failure).toMatchObject({ code, providerCode });
      expect(JSON.stringify(failure)).not.toContain('test-provider-text');
    },
  );

  it.each([
    ['a code Microsoft does not document', { error: { code: 'test-provider-text' } }],
    ['a code that is not text', { error: { code: { text: 'test-provider-text' } } }],
    ['no error', { message: 'test-provider-text' }],
  ])('keeps no provider code for %s', async (_, body) => {
    const { send } = sendWith(async () => new Response(JSON.stringify(body), { status: 403 }));

    const failure = await send();

    expect(failure.code).toBe('TEAMS_APP_NOT_IN_TEAM');
    expect(failure).not.toHaveProperty('providerCode');
    expect(JSON.stringify(failure)).not.toContain('test-provider-text');
  });

  it('names a tenant in a government cloud as a permanent failure of the connection', async () => {
    const { send } = sendWith(async () => refusal(403, 'InvalidBotApiHost'));

    expect(await send()).toMatchObject({
      code: 'TEAMS_CLOUD_NOT_SUPPORTED',
      permanent: true,
      message:
        'The tenant of the bot is in a Microsoft government cloud, which the platform does not support.',
    });
  });

  it.each([
    ['seconds', 429, { 'retry-after': '2' }, 2000],
    ['an HTTP date', 429, { 'retry-after': 'Tue, 01 Dec 2026 10:00:03 GMT' }, 3000],
    ['a date in the past', 429, { 'retry-after': 'Tue, 01 Dec 2026 09:00:00 GMT' }, 0],
    ['no header', 429, {}, 1000],
    ['an invalid header', 429, { 'retry-after': 'soon' }, 1000],
    ['a 412 answer', 412, { 'retry-after': '1' }, 1000],
  ])('reads the wait of a rate limit from %s', async (_, status, headers, retryAfterMs) => {
    const { send } = sendWith(async () => reply(status, headers));

    expect(await send()).toMatchObject({ code: 'TEAMS_RATE_LIMITED', retryAfterMs });
  });

  it('reports a lost answer as not confirmed, without the error text', async () => {
    const { send } = sendWith(async () => {
      throw new Error('test-provider-text');
    });

    const failure = await send();

    expect(failure).toMatchObject({ code: 'TEAMS_UNAVAILABLE', permanent: false });
    expect(failure.message).not.toContain('test-provider-text');
  });

  it('gives up on the Bot Connector within its time budget', async () => {
    const fetchImpl = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );

    const failure = await createTeamsClient({ fetchImpl, timeoutMs: 20 })
      .sendToChannel('test-bot-token', destination)
      .catch((error) => error);

    expect(failure).toMatchObject({ code: 'TEAMS_UNAVAILABLE' });
  });
});

describe('Bot Framework Connector adapter for a person', () => {
  const OBJECT = '33333333-3333-4333-8333-333333333333';
  const CHAT = 'a:1test-chat';
  const person = { tenantId: TENANT, objectId: OBJECT, activity };
  const chatReply = (body = { id: CHAT }) => new Response(JSON.stringify(body), { status: 201 });
  const sendToPersonWith = (...answers) => {
    const fetchImpl = vi.fn();
    for (const answer of answers) fetchImpl.mockImplementationOnce(answer);
    const client = createTeamsClient({ fetchImpl, clock: () => NOW });
    return {
      fetchImpl,
      send: () => client.sendToPerson('test-bot-token', person).catch((error) => error),
    };
  };

  it('opens the chat of the bot with the person in their tenant, then posts the message to it', async () => {
    const { fetchImpl, send } = sendToPersonWith(
      async () => chatReply(),
      async () => new Response('{"id":"test-activity"}', { status: 201 }),
    );

    expect(await send()).toBeUndefined();

    const [[chatUrl, chatRequest], [postUrl, postRequest]] = fetchImpl.mock.calls;
    expect(chatUrl).toBe('https://smba.trafficmanager.net/teams/v3/conversations');
    expect(JSON.parse(chatRequest.body)).toEqual({
      isGroup: false,
      members: [{ id: OBJECT }],
      channelData: { tenant: { id: TENANT } },
    });
    expect(postUrl).toBe(
      'https://smba.trafficmanager.net/teams/v3/conversations/a%3A1test-chat/activities',
    );
    expect(JSON.parse(postRequest.body)).toEqual(activity);
    const authorized = {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-bot-token' },
    };
    expect(chatRequest).toMatchObject(authorized);
    expect(postRequest).toMatchObject(authorized);
  });

  it.each([
    ['no ID', {}],
    ['an empty ID', { id: '' }],
    ['an ID that is not text', { id: 42 }],
  ])('posts nothing when the chat comes back with %s', async (_, body) => {
    const { fetchImpl, send } = sendToPersonWith(async () => chatReply(body));

    expect(await send()).toMatchObject({ code: 'TEAMS_UNAVAILABLE' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['opening the chat', [async () => reply(403)]],
    ['the post', [async () => chatReply(), async () => reply(403)]],
  ])('names a refusal of %s for the person, without blaming the connection', async (_, answers) => {
    const { send } = sendToPersonWith(...answers);

    const failure = await send();

    expect(failure).toMatchObject({
      code: 'TEAMS_APP_NOT_INSTALLED_FOR_PERSON',
      permanent: false,
      message:
        'Microsoft Teams refused the message to this person. Check that the Teams app of the bot is installed for them.',
    });
    expect(failure.message).not.toContain('test-provider-text');
  });

  it.each([
    [401, 'TEAMS_BOT_UNAUTHORIZED', true],
    [404, 'TEAMS_MESSAGE_REFUSED', false],
    [500, 'TEAMS_UNAVAILABLE', false],
  ])('names a %s answer to the chat %s', async (status, code, permanent) => {
    const { fetchImpl, send } = sendToPersonWith(async () => reply(status));

    expect(await send()).toMatchObject({ code, permanent });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('names a rate limit of the post with its wait', async () => {
    const { send } = sendToPersonWith(
      async () => chatReply(),
      async () => reply(429, { 'retry-after': '1' }),
    );

    expect(await send()).toMatchObject({ code: 'TEAMS_RATE_LIMITED', retryAfterMs: 1000 });
  });
});
