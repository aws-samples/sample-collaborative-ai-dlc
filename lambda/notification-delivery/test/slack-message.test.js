import { describe, expect, it } from 'vitest';
import { slackNotificationMessage } from '../slack-message.js';

const origin = 'https://platform.example.com';
const content = {
  summary: 'A gate needs a decision',
  path: '/space/space1/intent/intent1',
};

describe('Slack notification text', () => {
  it('keeps user text plain and builds only the platform link as Slack markup', () => {
    const result = slackNotificationMessage(
      {
        ...content,
        summary: '<!channel> *approve*',
        context: '<@U123> <https://other.test>',
      },
      origin,
    );
    expect(result.text).toContain('&lt;!channel&gt; *approve*');
    expect(result.text).toContain('&lt;@U123&gt; &lt;https://other.test&gt;');
    expect(result.text).not.toContain('<');
    expect(result.blocks).toEqual([
      {
        type: 'context',
        elements: [
          {
            type: 'plain_text',
            text: '<@U123> <https://other.test>',
            emoji: false,
          },
        ],
      },
      {
        type: 'section',
        text: {
          type: 'plain_text',
          text: '<!channel> *approve*',
          emoji: false,
        },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: '<https://platform.example.com/space/space1/intent/intent1|Open in AI-DLC>',
            verbatim: true,
          },
        ],
      },
    ]);
  });

  it('bounds summaries and excerpts without cutting a Unicode character', () => {
    const result = slackNotificationMessage(
      { ...content, summary: '😀'.repeat(1100), context: '😀'.repeat(600) },
      origin,
    );
    expect(Array.from(result.blocks[0].elements[0].text)).toHaveLength(500);
    expect(Array.from(result.blocks[1].text.text)).toHaveLength(1000);
  });

  it.each([
    'http://platform.example.com',
    'https://platform.example.com/subpath',
    'https://platform.example.com?other=true',
  ])('rejects an invalid platform origin: %s', (base) => {
    expect(() => slackNotificationMessage(content, base)).toThrow();
  });

  it('rejects credentials embedded in the platform origin', () => {
    const base = new URL(origin);
    base.username = 'test-user';
    base.password = 'test-password';
    expect(() => slackNotificationMessage(content, base.href)).toThrow();
  });

  it.each([
    '//other.test/space/1',
    '/space/../../admin',
    '/space/1\\other',
    '/space/1\nother',
    'https://other.test/space/1',
  ])('rejects an unsafe or unrelated notification path: %s', (path) => {
    expect(() => slackNotificationMessage({ ...content, path }, origin)).toThrow();
  });
});
