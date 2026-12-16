// The end of what a process printed, as text for a member to read: without
// colour codes and control characters, and short. What a tool of a
// methodology or Git says about a failure goes to the page of an intent
// through this.

const COLOUR_CODE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

export const lastLines = (text, { lines = 20, characters = 2000 } = {}) =>
  String(text ?? '')
    .replace(COLOUR_CODE, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\p{Cc}/gu, ' ').trimEnd())
    .filter(Boolean)
    .slice(-lines)
    .join('\n')
    .slice(-characters);
