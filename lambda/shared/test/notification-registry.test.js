// The registry of notification types and channels (notification-registry.js).
// Pure: no table.
import { describe, expect, it } from 'vitest';
import {
  DISCUSSION_MENTION_TYPE,
  DISCUSSION_REPLY_TYPE,
  GATE_APPROVAL_TYPE,
  GATE_QUESTION_TYPE,
  createNotificationChannelRegistry,
  createNotificationTypeRegistry,
  IN_APP_CHANNEL,
  TEAMS_CHANNEL,
  WEB_PUSH_CHANNEL,
  notificationChannels,
  notificationTypes,
} from '../notification-registry.js';

const record = (fields = {}) => ({
  eventType: DISCUSSION_MENTION_TYPE,
  projectId: 'space 1',
  intentId: 'intent/1',
  target: { discussionId: 'disc?1', messageId: 'dm-1' },
  display: { authorName: 'Ada Lovelace', excerpt: 'Can you look at this?' },
  ...fields,
});

const type = (fields = {}) => ({
  id: 'test.event',
  label: 'Test',
  description: 'A test event happens.',
  text: () => 'Something happened',
  link: () => '/somewhere',
  ...fields,
});

describe('registered notification types', () => {
  it('holds the discussion and the gate types, enabled unless a person chooses otherwise: a reply is stored as the latest of its thread, every other type once', () => {
    expect(
      notificationTypes.list.map(({ id, label, defaultEnabled, storage }) => ({
        id,
        label,
        defaultEnabled,
        storage,
      })),
    ).toEqual([
      { id: 'discussion.mention', label: 'Mentions', defaultEnabled: true, storage: 'once' },
      { id: 'discussion.reply', label: 'Replies', defaultEnabled: true, storage: 'latest' },
      { id: 'gate.question', label: 'Questions', defaultEnabled: true, storage: 'once' },
      { id: 'gate.approval', label: 'Gates', defaultEnabled: true, storage: 'once' },
    ]);
    for (const { description } of notificationTypes.list) expect(description).not.toBe('');
  });

  it.each([
    [DISCUSSION_MENTION_TYPE, 'Ada Lovelace mentioned you'],
    [DISCUSSION_REPLY_TYPE, 'Ada Lovelace replied'],
  ])(
    'shows a %s record with its author, its excerpt and the thread it opens',
    (eventType, text) => {
      expect(notificationTypes.describe(record({ eventType }))).toEqual({
        text,
        excerpt: 'Can you look at this?',
        link: '/space/space%201/intent/intent%2F1?discussion=disc%3F1',
      });
    },
  );

  it('names nobody and shows no excerpt for a record without stored text', () => {
    expect(notificationTypes.describe(record({ display: undefined }))).toEqual({
      text: 'Someone mentioned you',
      link: '/space/space%201/intent/intent%2F1?discussion=disc%3F1',
    });
  });

  it.each([
    ['the space', { projectId: undefined }],
    ['the intent', { intentId: undefined }],
    ['the discussion', { target: { messageId: 'dm-1' } }],
    ['a target', { target: undefined }],
  ])('gives no link for a record without %s', (_missing, fields) => {
    expect(notificationTypes.describe(record(fields)).link).toBeUndefined();
  });

  describe('of a gate', () => {
    const gateRecord = (fields = {}) => ({
      eventType: GATE_QUESTION_TYPE,
      projectId: 'space 1',
      intentId: 'intent/1',
      target: { humanTaskId: 'q-1?' },
      display: { intentTitle: 'Customer portal', excerpt: 'Which database?' },
      ...fields,
    });

    // A question opens the intent with that question selected; a decision
    // opens the page of the gate, which is the review of a stage.
    const QUESTION_LINK = '/space/space%201/intent/intent%2F1?gate=q-1%3F';
    const DECISION_LINK = '/space/space%201/intent/intent%2F1/review/q-1%3F';

    it.each([
      [GATE_QUESTION_TYPE, 'Question in “Customer portal”', QUESTION_LINK],
      [GATE_APPROVAL_TYPE, 'Decision needed in “Customer portal”', DECISION_LINK],
    ])(
      'shows a %s record with its intent, its excerpt and the gate it opens',
      (eventType, text, link) => {
        expect(notificationTypes.describe(gateRecord({ eventType }))).toEqual({
          text,
          excerpt: 'Which database?',
          link,
        });
      },
    );

    it.each([
      [GATE_QUESTION_TYPE, 'Question', QUESTION_LINK],
      [GATE_APPROVAL_TYPE, 'Decision needed', DECISION_LINK],
    ])(
      'names no intent and shows no excerpt for a %s record without stored text',
      (eventType, text, link) => {
        expect(notificationTypes.describe(gateRecord({ eventType, display: undefined }))).toEqual({
          text,
          link,
        });
      },
    );

    it('says how many questions a gate asks when it asks several', () => {
      const several = (display) =>
        notificationTypes.describe(gateRecord({ display: { questionCount: '3', ...display } }));

      expect(several({ intentTitle: 'Customer portal', excerpt: 'Which database?' })).toEqual({
        text: '3 questions in “Customer portal”',
        excerpt: 'Which database?',
        link: QUESTION_LINK,
      });
      expect(several({}).text).toBe('3 questions');
    });

    it.each([['1'], ['0'], ['-2'], ['1.5'], ['many'], ['']])(
      'reads a question record with the count %j as one question',
      (questionCount) => {
        const display = { intentTitle: 'Customer portal', questionCount };

        expect(notificationTypes.describe(gateRecord({ display })).text).toBe(
          'Question in “Customer portal”',
        );
      },
    );

    it('counts no questions for a decision', () => {
      const display = { intentTitle: 'Customer portal', questionCount: '3' };

      expect(
        notificationTypes.describe(gateRecord({ eventType: GATE_APPROVAL_TYPE, display })).text,
      ).toBe('Decision needed in “Customer portal”');
    });

    describe.each([[GATE_QUESTION_TYPE], [GATE_APPROVAL_TYPE]])('of the type %s', (eventType) => {
      it.each([
        ['the space', { projectId: undefined }],
        ['the intent', { intentId: undefined }],
        ['the gate', { target: {} }],
        ['a target', { target: undefined }],
      ])('gives no link for a record without %s', (_missing, fields) => {
        expect(
          notificationTypes.describe(gateRecord({ eventType, ...fields })).link,
        ).toBeUndefined();
      });
    });
  });

  it('shows a record of a type that is not registered with its stored text and without a link', () => {
    const stored = record({ eventType: 'future.event' });

    expect(notificationTypes.describe(stored)).toEqual({
      text: 'You have a notification',
      excerpt: stored.display.excerpt,
    });
    expect(notificationTypes.describe({ ...stored, display: undefined })).toEqual({
      text: 'You have a notification',
    });
  });
});

describe('registering a notification type', () => {
  it('keeps the order of registration and finds a type by its ID', () => {
    const registry = createNotificationTypeRegistry([
      type({ id: 'test.second', defaultEnabled: false }),
      type({ id: 'test.first' }),
    ]);

    expect(registry.list.map(({ id }) => id)).toEqual(['test.second', 'test.first']);
    expect(registry.get('test.second').defaultEnabled).toBe(false);
    expect(registry.get('test.first').defaultEnabled).toBe(true);
    expect(registry.get('test.first').storage).toBe('once');
    expect(registry.get('test.third')).toBeUndefined();
  });

  it.each([
    ['an ID without a source', { id: 'mention' }],
    ['an ID with an upper-case letter', { id: 'Discussion.mention' }],
    ['no label', { label: ' ' }],
    ['no description', { description: undefined }],
    ['no link', { link: undefined }],
    ['no text', { text: 'Something happened' }],
    ['a default that is not true or false', { defaultEnabled: 'yes' }],
    ['a storage that is not known', { storage: 'always' }],
    ['a field that is not known', { channel: 'mail' }],
  ])('refuses a type with %s', (_reason, fields) => {
    expect(() => createNotificationTypeRegistry([type(fields)])).toThrow(TypeError);
  });

  it('refuses a type that is registered twice', () => {
    expect(() => createNotificationTypeRegistry([type(), type()])).toThrow(/registered twice/);
  });
});

describe('notification channels', () => {
  const channel = (fields = {}) => ({
    id: 'push',
    label: 'Browser push',
    description: 'A notification of the browser.',
    ...fields,
  });

  it('has the in-app channel registered: configured without a set-up, and selected by default', () => {
    expect(notificationChannels.list[0]).toEqual({
      id: 'in-app',
      label: 'In-app',
      description: 'A message that appears in the application while you have it open.',
      defaultSelected: true,
      defaultState: 'configured',
      personalDelivery: true,
      showsSettings: false,
    });
    expect(notificationChannels.get('slack')).toEqual(
      expect.objectContaining({ id: 'slack', personalDelivery: true, defaultSelected: true }),
    );
    expect(notificationChannels.get(IN_APP_CHANNEL)).toBe(notificationChannels.list[0]);
    expect(notificationChannels.get('push')).toBeUndefined();
  });

  it('has browser push registered: it needs a set-up, and is selected by default once it has one', () => {
    expect(notificationChannels.list.map(({ id }) => id)).toEqual([
      'in-app',
      'web-push',
      'slack',
      'teams',
    ]);
    expect(notificationChannels.get(WEB_PUSH_CHANNEL)).toMatchObject({
      label: 'Browser push',
      defaultSelected: true,
      defaultState: 'not_configured',
    });
  });

  it('has Microsoft Teams registered for space channels and, not selected by default, for people', () => {
    expect(notificationChannels.get(TEAMS_CHANNEL)).toMatchObject({
      id: 'teams',
      label: 'Microsoft Teams',
      description: 'Microsoft Teams bot used for notifications.',
      defaultSelected: false,
      defaultState: 'not_configured',
      personalDelivery: true,
      showsSettings: false,
      spaceDestination: expect.objectContaining({
        label: 'Microsoft Teams channel ID',
        description: expect.stringMatching(/^In Teams, open the channel menu /),
        placeholder: '19:abc123@thread.tacv2',
      }),
    });
  });

  it('keeps the Teams channel pattern valid for the v flag of the HTML pattern attribute', () => {
    const { pattern } = notificationChannels.get(TEAMS_CHANNEL).spaceDestination;

    expect(() => new RegExp(pattern, 'v')).not.toThrow();
  });

  // The API and the space form both test a destination with this pattern.
  const teamsDestination = () =>
    new RegExp(notificationChannels.get(TEAMS_CHANNEL).spaceDestination.pattern);

  it.each([
    ['a current channel', '19:561fbdbbfca848a484f0a6f00ce9dbbd@thread.tacv2'],
    ['a channel of an older team', '19:56eb04e133944cf69e603c5dac2d292e@thread.skype'],
    ['the longest ID', `19:${'a'.repeat(128)}@thread.tacv2`],
  ])('accepts the Teams channel ID of %s', (_name, id) => {
    expect(teamsDestination().test(id)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['the channel link', 'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/General'],
    ['an ID left encoded as in the link', '19%3Aabc%40thread.tacv2'],
    ['a channel name', 'General'],
    ['a chat, not a channel', '19:abc@thread.v2'],
    ['a wrong prefix', '20:abc@thread.tacv2'],
    ['an ID with spaces', '19:abc def@thread.tacv2'],
    ['an ID that is too long', `19:${'a'.repeat(129)}@thread.tacv2`],
    ['an ID followed by a new line', '19:abc@thread.tacv2\n'],
  ])('refuses %s as a Teams channel ID', (_name, id) => {
    expect(teamsDestination().test(id)).toBe(false);
  });

  it('registers a channel, which needs a set-up and reaches no person unless its definition says so', () => {
    const registry = createNotificationChannelRegistry([
      channel(),
      channel({ id: 'slack', label: 'Slack', defaultSelected: true }),
      channel({ id: 'banner', label: 'Banner', defaultState: 'configured' }),
    ]);

    expect(
      registry.list.map(({ id, defaultSelected, defaultState }) => [
        id,
        defaultSelected,
        defaultState,
      ]),
    ).toEqual([
      ['push', false, 'not_configured'],
      ['slack', true, 'not_configured'],
      ['banner', false, 'configured'],
    ]);
    expect(registry.get('slack').label).toBe('Slack');
  });

  it.each([
    ['an ID the notification store does not accept', { id: 'Browser Push' }],
    ['no label', { label: '' }],
    ['a field that is not known', { state: 'configured' }],
    ['a default state that is not a channel state', { defaultState: 'ready' }],
  ])('refuses a channel with %s', (_reason, fields) => {
    expect(() => createNotificationChannelRegistry([channel(fields)])).toThrow(TypeError);
  });

  it('refuses a channel that is registered twice', () => {
    expect(() => createNotificationChannelRegistry([channel(), channel()])).toThrow(
      /registered twice/,
    );
  });

  it('keeps provider destination metadata for the space form and rejects invalid definitions', () => {
    const spaceDestination = {
      label: 'Channel ID',
      description: 'Enter a channel ID.',
      placeholder: 'C123',
      pattern: '^C[0-9]+$',
    };
    const registry = createNotificationChannelRegistry([
      channel({ id: 'slack', spaceDestination }),
    ]);
    expect(registry.get('slack').spaceDestination).toEqual(spaceDestination);
    expect(Object.isFrozen(registry.get('slack').spaceDestination)).toBe(true);
    for (const invalid of [
      { ...spaceDestination, label: '' },
      { ...spaceDestination, pattern: '[' },
      { ...spaceDestination, token: 'not-a-supported-field' },
    ]) {
      expect(() =>
        createNotificationChannelRegistry([channel({ id: 'slack', spaceDestination: invalid })]),
      ).toThrow(TypeError);
    }
  });
});
