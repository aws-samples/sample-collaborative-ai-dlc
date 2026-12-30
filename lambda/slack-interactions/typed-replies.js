// What a person types to the app in Slack. In the thread of a discussion it is
// a reply; anywhere else the app says how to reply. Slack sends these messages
// only once an administrator granted `im:history`.
import { createHash } from 'node:crypto';
import { slackTextToMarkdown } from './slack-text.js';
import { NOT_LINKED, acknowledged } from './responses.js';

const NOT_A_THREAD =
  'This was not posted. To reply to a discussion, write in the thread of its message, or use its Reply button. Answer questions and gates with their buttons.';
const HAS_FILES =
  'This was not posted, because files cannot be added from Slack. Send the text alone, or add the files in AI-DLC.';

// A message a person wrote to the app. The app gets its own messages too, and
// a notice of every edit and removal; those have a subtype and are left out.
const isTyped = ({ type, channel_type: channelType, subtype, bot_id: botId, user }) =>
  type === 'message' &&
  channelType === 'im' &&
  !botId &&
  Boolean(user) &&
  [undefined, 'file_share', 'thread_broadcast'].includes(subtype);

// Slack sends an event again when it got no answer in time: the same message
// always gets the same ID, which the discussions service writes once.
const messageIdOf = (channel, ts) =>
  `dm-${createHash('sha256').update(`${channel}:${ts}`).digest('hex').slice(0, 32)}`;

export const createTypedReplies = ({ messages, linkedAccount, deliverReply, slack, runLater }) => {
  const receive = async (event) => {
    if (!isTyped(event)) return acknowledged;
    await runLater({
      work: 'typedReply',
      slackUserId: event.user,
      channelId: event.channel,
      messageTs: event.thread_ts ?? event.ts,
      content: slackTextToMarkdown(event.text ?? ''),
      hasFiles: event.subtype === 'file_share',
      messageId: messageIdOf(event.channel, event.ts),
    });
    return acknowledged;
  };

  const deliver = async (work) => {
    const { slackUserId, channelId, messageTs, content, hasFiles } = work;
    const thread = await messages.discussionOfThread({ channelId, messageTs });
    if (!thread) return slack.report(work, [NOT_A_THREAD]);
    if (hasFiles) return slack.report(work, [HAS_FILES]);
    if (!content.trim()) return undefined;
    const account = await linkedAccount(thread.userId, slackUserId);
    if (!account) return slack.report(work, [NOT_LINKED]);
    const { userId, projectId, intentId, discussionId } = thread;
    const target = { userId, projectId, intentId, discussionId };
    return deliverReply({ ...work, ...target, displayName: account.displayName, typed: true });
  };

  return { receive, work: { typedReply: deliver } };
};
