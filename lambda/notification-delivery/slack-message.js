import {
  DISCUSSION_MENTION_TYPE,
  DISCUSSION_REPLY_TYPE,
  GATE_APPROVAL_TYPE,
  GATE_QUESTION_TYPE,
  SPACE_GATE_NOTIFICATION,
  SPACE_MEMBER_NOTIFICATION,
  SPACE_QUESTION_NOTIFICATION,
} from '../shared/notification-registry.js';
import { SLACK_REPLY_ACTION, slackReplyValue } from '../shared/slack/reply.js';
import { notificationLinkOf } from './notification-link.js';
import { slackRichText } from './slack-rich-text.js';

const short = (value, limit) =>
  typeof value === 'string' ? Array.from(value).slice(0, limit).join('') : '';
const escape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plain = (text) => ({ type: 'plain_text', text, emoji: false });

const THREAD_LABELS = {
  question: 'Question',
  artifact: 'Artifact',
  review: 'Review',
  item: 'Item',
};

// Where a discussion message was written: the intent, then what the thread is
// about.
const threadContext = ({ display, target }) => {
  const label = THREAD_LABELS[target?.entityType];
  const thread = display?.threadTitle;
  return [display?.intentTitle, thread && (label ? `${label}: ${thread}` : thread)]
    .filter(Boolean)
    .join(' › ');
};

// How each type looks: an icon that tells a request from an update at a
// glance, a line of context, and what its link is for.
const DEFAULT_LOOK = { icon: 'bell', context: () => '', open: 'Open in AI-DLC' };
const LOOKS = {
  [DISCUSSION_MENTION_TYPE]: { icon: 'wave', context: threadContext, canReply: true },
  [DISCUSSION_REPLY_TYPE]: { icon: 'speech_balloon', context: threadContext, canReply: true },
  [GATE_QUESTION_TYPE]: {
    icon: 'question',
    context: () => 'Waiting for your answer',
    open: 'Answer in AI-DLC',
  },
  [GATE_APPROVAL_TYPE]: {
    icon: 'raised_hand',
    context: () => 'Waiting for your decision',
    open: 'Review in AI-DLC',
  },
  [SPACE_QUESTION_NOTIFICATION]: {
    icon: 'question',
    context: () => 'Waiting for an answer',
    open: 'Answer in AI-DLC',
  },
  [SPACE_GATE_NOTIFICATION]: {
    icon: 'raised_hand',
    context: () => 'Waiting for a decision',
    open: 'Review in AI-DLC',
  },
  [SPACE_MEMBER_NOTIFICATION]: { icon: 'wave' },
};

// How a gate ended, in place of what it waited for.
const SETTLED_LOOKS = {
  answered: { icon: 'white_check_mark', text: 'Answered' },
  approved: { icon: 'white_check_mark', text: 'Approved' },
  rejected: { icon: 'leftwards_arrow_with_hook', text: 'Sent back' },
  superseded: {
    icon: 'heavy_minus_sign',
    text: 'No longer needed: the run was stopped or changed',
  },
};
const settledLook = ({ outcome, by }) => {
  const { icon, text } = SETTLED_LOOKS[outcome];
  return {
    icon,
    context: () => (by && outcome !== 'superseded' ? `${text} by ${by}` : text),
    open: DEFAULT_LOOK.open,
    canReply: false,
  };
};

const linkBlock = (url, label) => {
  const link = url.href
    .replace(/[<>|]/g, (char) => encodeURIComponent(char))
    .replace(/&/g, '&amp;');
  return {
    type: 'context',
    elements: [{ type: 'mrkdwn', text: `<${link}|${label}>`, verbatim: true }],
  };
};

const buttonsBlock = ({ url, label, replyValue }) => ({
  type: 'actions',
  elements: [
    ...(replyValue
      ? [
          {
            type: 'button',
            text: plain('Reply'),
            style: 'primary',
            action_id: SLACK_REPLY_ACTION,
            value: replyValue,
          },
        ]
      : []),
    { type: 'button', text: plain(label), action_id: 'open', url: url.href },
  ],
});

// The Slack message of a notification record. `view` is what the registry
// describes for it. Slack reports a click on any button to the app, also on
// one that opens a link, so buttons are used only when the platform can answer
// (`interactive`). `replyAs` is the person who may reply from the message.
// `settled` is how the gate of the record ended, once it did.
export const slackNotificationMessage = (
  { record, view, interactive = false, replyAs, settled },
  platformUrl,
) => {
  const url = notificationLinkOf(view.link, platformUrl);
  const summary = short(view.text, 1000);
  if (!summary.trim()) throw new TypeError('A notification summary is required');
  const look = {
    ...DEFAULT_LOOK,
    ...LOOKS[record.eventType],
    ...(settled ? settledLook(settled) : {}),
  };
  const context = short(look.context(record), 500);
  const excerpt = short(view.excerpt, 500);
  const body = slackRichText(record.display?.body ?? excerpt);
  const replyValue =
    interactive && look.canReply && replyAs
      ? slackReplyValue({
          userId: replyAs,
          projectId: record.projectId,
          intentId: record.intentId,
          discussionId: record.target?.discussionId,
          title: [summary, context].filter(Boolean).join(' · '),
        })
      : undefined;
  return {
    // What a Slack notification of the device shows.
    text: [summary, excerpt, url.href].filter(Boolean).map(escape).join('\n'),
    blocks: [
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'emoji', name: look.icon },
              { type: 'text', text: ` ${summary}`, style: { bold: true } },
            ],
          },
        ],
      },
      ...(context ? [{ type: 'context', elements: [plain(context)] }] : []),
      ...(body ? [body] : []),
      interactive ? buttonsBlock({ url, label: look.open, replyValue }) : linkBlock(url, look.open),
    ],
  };
};
