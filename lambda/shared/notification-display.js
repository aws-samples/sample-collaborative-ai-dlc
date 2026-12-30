// The text a notification record holds for channels that show more than the
// inbox does (Slack). Pure.
import { NOTIFICATION_DISPLAY_MAX_BYTES } from './notification-store-record.js';

export const NOTIFICATION_BODY_LENGTH = 2500;

const ELLIPSIS = '…';

// The text on one line: its first `length` UTF-16 units and '…' when it is
// longer, one unit fewer when the cut would fall between the two halves of a
// character. The result is well-formed Unicode, which the store requires.
export const notificationLine = (value, length) => {
  const text = (typeof value === 'string' ? value : '').toWellFormed().replace(/\s+/g, ' ').trim();
  if (text.length <= length) return text;
  const code = text.charCodeAt(length - 1);
  const splitsPair = code >= 0xd800 && code <= 0xdbff;
  return `${text.slice(0, splitsPair ? length - 1 : length)}${ELLIPSIS}`;
};

// The display content with `body`: the source text with its line breaks, cut
// to what the store still has room for. It is left out when the excerpt says
// all of it. `body` quotes the source as `excerpt` does, so whatever removes
// one must remove the other (lambda/shared/notification-ingest.js).
export const withNotificationBody = (display, value) => {
  const text = (typeof value === 'string' ? value : '').toWellFormed().trim();
  if (!text || text === display.excerpt) return display;
  const used = Object.entries(display).reduce(
    (bytes, [name, content]) => bytes + Buffer.byteLength(name) + Buffer.byteLength(content),
    Buffer.byteLength('body') + Buffer.byteLength(ELLIPSIS),
  );
  let room = NOTIFICATION_DISPLAY_MAX_BYTES - used;
  let body = '';
  for (const character of text) {
    room -= Buffer.byteLength(character);
    if (room < 0 || body.length + character.length > NOTIFICATION_BODY_LENGTH) {
      return body ? { ...display, body: `${body}${ELLIPSIS}` } : display;
    }
    body += character;
  }
  return { ...display, body };
};
