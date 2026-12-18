import { notificationLinkOf } from './notification-link.js';

// Provider text is plain text. Only the platform link uses Slack markup, and
// neither its destination nor its label comes from discussion/question text.
const short = (value, limit) =>
  typeof value === 'string' ? Array.from(value).slice(0, limit).join('') : '';
const escape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const slackNotificationMessage = ({ summary, context, path }, platformUrl) => {
  const url = notificationLinkOf(path, platformUrl);
  const text = short(summary, 1000);
  if (!text.trim()) throw new TypeError('A notification summary is required');
  const details = short(context, 500);
  const link = url.href
    .replace(/[<>|]/g, (char) => encodeURIComponent(char))
    .replace(/&/g, '&amp;');
  return {
    text: [details, text, url.href].filter(Boolean).map(escape).join('\n'),
    blocks: [
      ...(details
        ? [{ type: 'context', elements: [{ type: 'plain_text', text: details, emoji: false }] }]
        : []),
      { type: 'section', text: { type: 'plain_text', text, emoji: false } },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `<${link}|Open in AI-DLC>`, verbatim: true }],
      },
    ],
  };
};
