// Replies to a discussion from Slack: the form, and the post.
import { createHash } from 'node:crypto';
import {
  SLACK_REPLY_ACTION,
  SLACK_REPLY_INPUT,
  slackNoticeView,
  slackReplyTarget,
  slackReplyView,
} from '../shared/slack/reply.js';
import { FAILED, NOT_LINKED, acknowledged, inputErrors } from './responses.js';

export const SLACK_REPLY_SOURCE = 'slack-reply';
const POST_ATTEMPTS = 4;
const POST_RETRY_MS = 1500;
const FAILURES = {
  400: 'It is empty or too long for a discussion.',
  403: 'You can no longer write in this space.',
  404: 'This discussion no longer exists.',
};

const inputError = (message) => inputErrors({ [SLACK_REPLY_INPUT]: message });

// One submission is one message, however often it is handled: the discussions
// service writes a message ID once.
const messageIdOf = (viewId) =>
  `dm-${createHash('sha256').update(viewId).digest('hex').slice(0, 32)}`;

// `postMessage(request)` resolves to the response of the discussions service.
export const createReplies = ({ slack, postMessage, runLater, logger, pause }) => {
  const open = async ({ payload, target, account, metadata }) => {
    await slack.openView(
      payload.trigger_id,
      account ? slackReplyView({ title: target.title, metadata }) : slackNoticeView(NOT_LINKED),
    );
    return acknowledged;
  };

  // Slack waits three seconds for this answer, which a post can exceed. The
  // reply is posted by a later invocation, which reports in Slack.
  const submit = async ({ payload, metadata, account }) => {
    const content = payload.view.state?.values?.[SLACK_REPLY_INPUT]?.[SLACK_REPLY_INPUT]?.value;
    if (typeof content !== 'string' || !content.trim()) return inputError('Write a reply first.');
    if (!account) return inputError(NOT_LINKED);
    await runLater({
      ...metadata,
      work: 'reply',
      slackUserId: payload.user.id,
      displayName: account.displayName,
      content,
      messageId: messageIdOf(payload.view.id),
    });
    return acknowledged;
  };

  const post = async (request) => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await postMessage(request);
      // Another attempt still holds the message ID.
      if (response?.statusCode !== 409 || attempt === POST_ATTEMPTS) return response;
      await pause(POST_RETRY_MS);
    }
  };

  // Posts one reply and tells its author in the thread of the notification.
  // The text comes back with a failure, so that it is not lost.
  const deliver = async (work) => {
    const { userId, displayName, projectId, intentId, discussionId, messageId, content } = work;
    // A typed reply is in the Slack thread already.
    const isTyped = Boolean(work.typed);
    const ids = { projectId, intentId, discussionId, messageId };
    let failure;
    try {
      const { statusCode } =
        (await post({ source: SLACK_REPLY_SOURCE, userId, displayName, ...ids, content })) ?? {};
      // Slack sent the message again, and it was posted and confirmed before.
      if (isTyped && statusCode === 200) return;
      if (statusCode !== 200 && statusCode !== 201) {
        failure = FAILURES[statusCode] ?? FAILED;
        logger.warn('Slack reply not posted', { event: 'SlackReplyRefused', ...ids, statusCode });
      }
    } catch (error) {
      failure = FAILED;
      logger.error('Slack reply not posted', {
        event: 'SlackReplyFailed',
        ...ids,
        errorName: error?.name,
      });
    }
    const summary = failure
      ? `⚠️ Your reply was not posted. ${failure}`
      : '✅ Your reply is in the discussion.';
    await slack.report(work, isTyped ? [summary] : [summary, content]);
  };

  return {
    action: SLACK_REPLY_ACTION,
    target: slackReplyTarget,
    open,
    submit,
    work: { reply: deliver },
  };
};
