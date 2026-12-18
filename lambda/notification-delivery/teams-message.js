import { notificationLinkOf } from './notification-link.js';

// What comes from a notification goes into the TextRun of an Adaptive Card,
// which takes no Markdown, and the card has no mention entities, so the text
// of a discussion never becomes formatting or a mention. Whether Teams turns
// a bare URL in that text into a link is not verified. The only link the
// platform adds is the button to the platform. Teams renders cards of
// version 1.5 on every client, mobile included.
// https://learn.microsoft.com/microsoftteams/platform/task-modules-and-cards/cards/cards-reference#adaptive-card
const short = (value, limit) =>
  typeof value === 'string' ? Array.from(value).slice(0, limit).join('') : '';

const paragraph = (run) => ({ type: 'RichTextBlock', inlines: [{ type: 'TextRun', ...run }] });

export const teamsNotificationMessage = ({ summary, context, path }, platformUrl) => {
  const url = notificationLinkOf(path, platformUrl);
  const text = short(summary, 1000);
  if (!text.trim()) throw new TypeError('A notification summary is required');
  const details = short(context, 500);
  return {
    type: 'message',
    // Plain text for a client that cannot show the card.
    summary: text,
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          type: 'AdaptiveCard',
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          version: '1.5',
          fallbackText: [details, text, url.href].filter(Boolean).join('\n'),
          body: [
            ...(details ? [paragraph({ text: details, isSubtle: true })] : []),
            paragraph({ text, weight: 'Bolder' }),
          ],
          actions: [{ type: 'Action.OpenUrl', title: 'Open in AI-DLC', url: url.href }],
        },
      },
    ],
  };
};
