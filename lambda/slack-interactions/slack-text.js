// The text of a Slack message as the Markdown of a discussion. Slack writes
// links and mentions as <…>, escapes three characters, and marks bold and
// strikethrough with one character. Code is left as it was written.
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/;
const REFERENCE = /<([^<>]+)>/g;
const BOLD = /(?<![\w*])\*(\S(?:[^*\n]*\S)?)\*(?![\w*])/g;
const STRIKE = /(?<![\w~])~(\S(?:[^~\n]*\S)?)~(?![\w~])/g;

const reference = (_match, inner) => {
  const [target, label] = inner.split('|');
  if (/^[@#!]/.test(target)) {
    const name = label ?? target.replace(/^[@#!]/, '');
    return `${target.startsWith('#') ? '#' : '@'}${name.replace(/^[@#]/, '')}`;
  }
  return label && label !== target ? `[${label}](${target})` : target;
};
const unescape = (text) =>
  text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

export const slackTextToMarkdown = (text) =>
  text
    .split(CODE)
    .map((part, index) => {
      const read = part.replace(REFERENCE, reference);
      const isCode = index % 2 === 1;
      return unescape(isCode ? read : read.replace(BOLD, '**$1**').replace(STRIKE, '~~$1~~'));
    })
    .join('');
