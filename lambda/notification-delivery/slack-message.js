// Provider text is plain text. Only the platform link uses Slack markup, and
// neither its destination nor its label comes from discussion/question text.
const short = (value, limit) =>
  typeof value === 'string' ? Array.from(value).slice(0, limit).join('') : '';
const escape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const slackNotificationMessage = ({ summary, context, path }, platformUrl) => {
  const base = new URL(platformUrl);
  if (
    base.protocol !== 'https:' ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    typeof path !== 'string' ||
    !path.startsWith('/space/') ||
    /[\\\p{Cc}]/u.test(path)
  )
    throw new TypeError('A platform HTTPS origin and space notification path are required');
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith('/space/'))
    throw new TypeError('A notification must link to a space on the platform');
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
