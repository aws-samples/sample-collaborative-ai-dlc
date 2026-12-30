// What a button of a Slack notification acts on: the IDs of the target, the
// person the message was sent to, and a title for the form. It grants nothing:
// the person is checked against their verified Slack account, and the service
// that owns the target checks their access. Pure.

const BUTTON_VALUE_MAX_LENGTH = 2000;
const TITLE_LENGTH = 150;

export const slackTarget = (idFields) => ({
  // `undefined` when an ID is missing or the value would not fit a button.
  encode: ({ title, ...ids }) => {
    if (idFields.some((field) => typeof ids[field] !== 'string' || !ids[field])) return undefined;
    const value = JSON.stringify({
      ...Object.fromEntries(idFields.map((field) => [field, ids[field]])),
      title: Array.from(title).slice(0, TITLE_LENGTH).join(''),
    });
    return value.length <= BUTTON_VALUE_MAX_LENGTH ? value : undefined;
  },
  parse: (value) => {
    try {
      const parsed = JSON.parse(value);
      return [...idFields, 'title'].every((field) => typeof parsed?.[field] === 'string')
        ? parsed
        : undefined;
    } catch {
      return undefined;
    }
  },
});
