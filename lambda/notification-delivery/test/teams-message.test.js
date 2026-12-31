import { describe, expect, it } from 'vitest';
import { teamsNotificationMessage } from '../teams-message.js';

const origin = 'https://platform.example.com';
const content = {
  summary: 'A gate needs a decision',
  path: '/space/space1/intent/intent1',
};
const cardOf = (message) => message.attachments[0].content;

describe('Teams notification card', () => {
  it('keeps Markdown, mentions and links of the text as plain text runs', () => {
    const summary = '**approve** <at>Ada</at> [here](https://other.test)';
    const context = '<b>urgent</b> https://other.test _now_';

    const message = teamsNotificationMessage({ ...content, summary, context }, origin);

    expect(message).toMatchObject({ type: 'message', summary });
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments[0].contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(cardOf(message)).toEqual({
      type: 'AdaptiveCard',
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      version: '1.5',
      fallbackText: `${context}\n${summary}\n${origin}/space/space1/intent/intent1`,
      body: [
        {
          type: 'RichTextBlock',
          inlines: [{ type: 'TextRun', text: context, isSubtle: true }],
        },
        {
          type: 'RichTextBlock',
          inlines: [{ type: 'TextRun', text: summary, weight: 'Bolder' }],
        },
      ],
      actions: [
        {
          type: 'Action.OpenUrl',
          title: 'Open in AI-DLC',
          url: `${origin}/space/space1/intent/intent1`,
        },
      ],
    });
  });

  it('leaves out the excerpt when the notification has none', () => {
    const card = cardOf(teamsNotificationMessage(content, origin));

    expect(card.body).toEqual([
      {
        type: 'RichTextBlock',
        inlines: [{ type: 'TextRun', text: content.summary, weight: 'Bolder' }],
      },
    ]);
  });

  it('bounds summaries and excerpts without cutting a Unicode character', () => {
    const message = teamsNotificationMessage(
      { ...content, summary: '😀'.repeat(1100), context: '😀'.repeat(600) },
      origin,
    );

    const [excerpt, summary] = cardOf(message).body.map(({ inlines }) => inlines[0].text);
    expect(Array.from(excerpt)).toHaveLength(500);
    expect(Array.from(summary)).toHaveLength(1000);
    expect(Array.from(message.summary)).toHaveLength(1000);
  });

  it('refuses a notification without a summary', () => {
    expect(() => teamsNotificationMessage({ ...content, summary: '  ' }, origin)).toThrow();
  });

  it.each(['http://platform.example.com', 'https://platform.example.com/subpath'])(
    'refuses an invalid platform origin: %s',
    (base) => {
      expect(() => teamsNotificationMessage(content, base)).toThrow();
    },
  );

  it.each(['//other.test/space/1', '/space/../../admin', 'https://other.test/space/1'])(
    'refuses a link outside the spaces of the platform: %s',
    (path) => {
      expect(() => teamsNotificationMessage({ ...content, path }, origin)).toThrow();
    },
  );
});
