// The Reply button of a Slack notification and the modal it opens. Delivery
// writes the button (lambda/notification-delivery/slack-message.js) and
// lambda/slack-interactions answers it. Pure.

export const SLACK_REPLY_ACTION = 'discussion_reply';
export const SLACK_REPLY_INPUT = 'reply';
// The most a Slack text input takes, below the limit of a discussion message.
const REPLY_MAX_LENGTH = 3000;
const BUTTON_VALUE_MAX_LENGTH = 2000;
const TITLE_LENGTH = 150;
const ID_FIELDS = ['userId', 'projectId', 'intentId', 'discussionId'];

// The thread a button replies to and the person it was sent to. It grants
// nothing: the person is checked against their verified Slack account, and the
// discussions service checks their access to the space. `undefined` when the
// value would not fit a button.
export const slackReplyValue = ({ title, ...ids }) => {
  if (ID_FIELDS.some((field) => typeof ids[field] !== 'string' || !ids[field])) return undefined;
  const value = JSON.stringify({
    ...Object.fromEntries(ID_FIELDS.map((field) => [field, ids[field]])),
    title: Array.from(title).slice(0, TITLE_LENGTH).join(''),
  });
  return value.length <= BUTTON_VALUE_MAX_LENGTH ? value : undefined;
};

export const parseSlackReplyValue = (value) => {
  try {
    const parsed = JSON.parse(value);
    return [...ID_FIELDS, 'title'].every((field) => typeof parsed?.[field] === 'string')
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
};

const plain = (text) => ({ type: 'plain_text', text, emoji: false });

// `metadata` is what the submission hands back: the thread, and the Slack
// message that holds the button.
export const slackReplyView = ({ title, metadata }) => ({
  type: 'modal',
  callback_id: SLACK_REPLY_ACTION,
  private_metadata: JSON.stringify(metadata),
  title: plain('Reply in AI-DLC'),
  submit: plain('Reply'),
  close: plain('Cancel'),
  blocks: [
    ...(title ? [{ type: 'context', elements: [plain(title)] }] : []),
    {
      type: 'input',
      block_id: SLACK_REPLY_INPUT,
      label: plain('Your reply'),
      hint: plain('Everyone in the space can read it in the discussion.'),
      element: {
        type: 'plain_text_input',
        action_id: SLACK_REPLY_INPUT,
        multiline: true,
        focus_on_load: true,
        max_length: REPLY_MAX_LENGTH,
      },
    },
  ],
});

export const slackNoticeView = (text) => ({
  type: 'modal',
  title: plain('Reply in AI-DLC'),
  close: plain('Close'),
  blocks: [{ type: 'section', text: plain(text) }],
});
