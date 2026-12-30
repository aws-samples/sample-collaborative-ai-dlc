import { describe, expect, it } from 'vitest';
import {
  notificationTypes,
  spaceNotificationTypeRegistry,
} from '../../shared/notification-registry.js';
import { slackNotificationMessage } from '../slack-message.js';

const origin = 'https://platform.example.com';
const recordOf = (eventType, display = {}, target = {}) => ({
  eventType,
  projectId: 'space1',
  intentId: 'intent1',
  target: { discussionId: 'thread1', humanTaskId: 'gate1', ...target },
  display: { authorName: 'Ada', intentTitle: 'Homepage', ...display },
});
const messageOf = (record, options = {}, platformUrl = origin) => {
  const types = notificationTypes.get(record.eventType)
    ? notificationTypes
    : spaceNotificationTypeRegistry;
  return slackNotificationMessage(
    { record, view: types.describe(record), ...options },
    platformUrl,
  );
};
const contextOf = ({ blocks }) =>
  blocks.find(({ type, elements }) => type === 'context' && elements[0].type === 'plain_text')
    ?.elements[0].text;
const buttonsOf = ({ blocks }) => blocks.find(({ type }) => type === 'actions')?.elements;

describe('Slack notification message', () => {
  it('says who replied, where, and what', () => {
    const record = recordOf(
      'discussion.reply',
      { threadTitle: 'Which metric?', excerpt: 'Use **clicks**…', body: 'Use **clicks** per user' },
      { entityType: 'question' },
    );
    const { text, blocks } = messageOf(record);
    expect(text).toBe(
      'Ada replied\nUse **clicks**…\nhttps://platform.example.com/space/space1/intent/intent1?discussion=thread1',
    );
    expect(blocks).toEqual([
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'emoji', name: 'speech_balloon' },
              { type: 'text', text: ' Ada replied', style: { bold: true } },
            ],
          },
        ],
      },
      {
        type: 'context',
        elements: [
          { type: 'plain_text', text: 'Homepage › Question: Which metric?', emoji: false },
        ],
      },
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'text', text: 'Use ' },
              { type: 'text', text: 'clicks', style: { bold: true } },
              { type: 'text', text: ' per user' },
            ],
          },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: '<https://platform.example.com/space/space1/intent/intent1?discussion=thread1|Open in AI-DLC>',
            verbatim: true,
          },
        ],
      },
    ]);
  });

  it.each([
    ['gate.question', 'Waiting for your answer', 'Answer in AI-DLC'],
    ['gate.approval', 'Waiting for your decision', 'Review in AI-DLC'],
    ['question.pending', 'Waiting for an answer', 'Answer in AI-DLC'],
    ['gate.pending', 'Waiting for a decision', 'Review in AI-DLC'],
  ])('says what %s waits for', (eventType, context, label) => {
    const message = messageOf(recordOf(eventType), { interactive: true, replyAs: 'user1' });
    expect(contextOf(message)).toBe(context);
    expect(buttonsOf(message).map(({ text }) => text.text)).toEqual([label]);
  });

  it('offers a reply to a person who may write, for the thread of the message', () => {
    const message = messageOf(recordOf('discussion.mention'), {
      interactive: true,
      replyAs: 'user1',
    });
    const [reply, open] = buttonsOf(message);
    expect(reply).toMatchObject({ action_id: 'discussion_reply', style: 'primary' });
    expect(JSON.parse(reply.value)).toEqual({
      userId: 'user1',
      projectId: 'space1',
      intentId: 'intent1',
      discussionId: 'thread1',
      title: 'Ada mentioned you · Homepage',
    });
    expect(open.url).toContain('/space/space1/intent/intent1?discussion=thread1');
  });

  it.each([
    ['gate.question', 'Answer'],
    ['gate.approval', 'Decide'],
  ])('offers to act on a %s that has a form in Slack', (eventType, label) => {
    const record = recordOf(eventType, {}, { slackForm: 'true' });
    const [act] = buttonsOf(messageOf(record, { interactive: true, replyAs: 'user1' }));
    expect(act).toMatchObject({ action_id: 'gate_answer', text: { text: label } });
    expect(JSON.parse(act.value)).toMatchObject({ userId: 'user1', humanTaskId: 'gate1' });
  });

  it('has no reply for a reader, and no button while the platform cannot answer one', () => {
    const record = recordOf('discussion.reply');
    expect(buttonsOf(messageOf(record, { interactive: true })).map(({ url }) => url)).toEqual([
      expect.stringContaining('/space/space1/'),
    ]);
    expect(buttonsOf(messageOf(record, { replyAs: 'user1' }))).toBeUndefined();
  });

  it('escapes the text of a device notification', () => {
    const { text } = messageOf(recordOf('discussion.reply', { excerpt: '<!channel> <@U123>' }));
    expect(text).toContain('&lt;!channel&gt; &lt;@U123&gt;');
    expect(text).not.toContain('<');
  });

  it('bounds a summary without cutting a Unicode character', () => {
    const { blocks } = messageOf(recordOf('discussion.reply', { authorName: '😀'.repeat(1100) }));
    expect(Array.from(blocks[0].elements[0].elements[1].text)).toHaveLength(1001);
  });

  it.each([
    'http://platform.example.com',
    'https://platform.example.com/subpath',
    'https://platform.example.com?other=true',
  ])('rejects an invalid platform origin: %s', (base) => {
    expect(() => messageOf(recordOf('discussion.reply'), {}, base)).toThrow();
  });

  it('rejects credentials embedded in the platform origin', () => {
    const base = new URL(origin);
    base.username = 'test-user';
    base.password = 'test-password';
    expect(() => messageOf(recordOf('discussion.reply'), {}, base.href)).toThrow();
  });

  it.each([
    '//other.test/space/1',
    '/space/../../admin',
    '/space/1\\other',
    '/space/1\nother',
    'https://other.test/space/1',
  ])('rejects an unsafe or unrelated notification path: %s', (link) => {
    const record = recordOf('discussion.reply');
    expect(() =>
      slackNotificationMessage({ record, view: { text: 'Hello', link } }, origin),
    ).toThrow();
  });
});
