// The Reply button of a Slack notification and the modal it opens. Delivery
// writes the button (lambda/notification-delivery/slack-message.js) and
// lambda/slack-interactions answers it. Pure.
import { slackTarget } from './target.js';

export const SLACK_REPLY_ACTION = 'discussion_reply';
export const SLACK_REPLY_INPUT = 'reply';
// The most a Slack text input takes, below the limit of a discussion message.
const REPLY_MAX_LENGTH = 3000;
export const slackReplyTarget = slackTarget(['userId', 'projectId', 'intentId', 'discussionId']);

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
