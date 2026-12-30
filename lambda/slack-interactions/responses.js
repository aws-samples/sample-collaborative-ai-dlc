export const NOT_LINKED =
  'This Slack account is no longer linked to your AI-DLC account. Link it again in Account settings → Slack.';
export const FAILED = 'Something went wrong. Use AI-DLC instead.';

export const acknowledged = { statusCode: 200, body: '' };
export const refused = { statusCode: 401, body: '' };
// Keeps a form open and shows a message at each named block.
export const inputErrors = (errors) => ({
  statusCode: 200,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ response_action: 'errors', errors }),
});
