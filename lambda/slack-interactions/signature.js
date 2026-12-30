import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AGE_SECONDS = 300;

const headerOf = (headers, name) =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

// The signed parts of a request from Slack, or `undefined` when it cannot be
// one or is too old: it is refused then without reading a secret.
export const signedRequestOf = (event, now) => {
  const signature = headerOf(event.headers, 'x-slack-signature');
  const timestamp = headerOf(event.headers, 'x-slack-request-timestamp');
  if (!/^v0=[a-f0-9]{64}$/.test(signature ?? '') || !/^\d{1,12}$/.test(timestamp ?? '')) return;
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return;
  const body = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
    : (event.body ?? '');
  return { signature, timestamp, body };
};

export const isSignedWith = (signingSecret, { signature, timestamp, body }) => {
  const expected = createHmac('sha256', signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest('hex');
  return timingSafeEqual(Buffer.from(`v0=${expected}`), Buffer.from(signature));
};
