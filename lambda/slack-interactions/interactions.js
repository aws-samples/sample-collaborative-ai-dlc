import { createHash } from 'node:crypto';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  linkedSlackAccount,
  userNotificationSettingsKey,
} from '../shared/notification-settings.js';
import { createSlackConnection } from '../shared/slack/connection.js';
import {
  SLACK_REPLY_ACTION,
  SLACK_REPLY_INPUT,
  parseSlackReplyValue,
  slackNoticeView,
  slackReplyView,
} from '../shared/slack/reply.js';
import { isSignedWith, signedRequestOf } from './signature.js';

export const SLACK_REPLY_SOURCE = 'slack-reply';
const ACTOR = 'slack-interactions';
const POST_ATTEMPTS = 4;
const POST_RETRY_MS = 1500;

const NOT_LINKED =
  'This Slack account is no longer linked to your AI-DLC account. Link it again in Account settings → Slack.';
const FAILURES = {
  403: 'You can no longer write in this space.',
  404: 'This discussion no longer exists.',
};
const FAILED = 'Something went wrong. Reply in AI-DLC instead.';

const acknowledged = { statusCode: 200, body: '' };
const refused = { statusCode: 401, body: '' };
const inputError = (message) => ({
  statusCode: 200,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ response_action: 'errors', errors: { [SLACK_REPLY_INPUT]: message } }),
});

const plain = (text) => ({ type: 'plain_text', text, emoji: false });

// One submission is one message, however often it is handled: the discussions
// service writes a message ID once.
const messageIdOf = (viewId) =>
  `dm-${createHash('sha256').update(viewId).digest('hex').slice(0, 32)}`;

const parsePayload = (body) => {
  try {
    return JSON.parse(new URLSearchParams(body).get('payload'));
  } catch {
    return undefined;
  }
};

// `runLater(work)` hands work to a later invocation of this function, which
// calls `postReply(work)`. `postMessage(request)` resolves to the response of
// the discussions service.
export const createSlackInteractions = ({
  ddb,
  settingsTableName,
  store,
  client,
  runLater,
  postMessage,
  logger,
  clock = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) => {
  const { credentials, resolveToken } = createSlackConnection({ store, client, clock });

  // Slack signs who clicked. That person must be the one the message was sent
  // to: the Slack account they verified is still linked to their account.
  const linkedAccount = async ({ userId, slackUserId }, platform) => {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: settingsTableName,
        Key: userNotificationSettingsKey(userId),
        ConsistentRead: true,
      }),
    );
    const account = linkedSlackAccount(Item, platform);
    return account?.userId === slackUserId ? account : undefined;
  };

  const openReply = async (payload, thread, platform) => {
    const linked = await linkedAccount(
      { userId: thread.userId, slackUserId: payload.user.id },
      platform,
    );
    const metadata = {
      ...thread,
      channelId: payload.container?.channel_id,
      messageTs: payload.container?.message_ts,
    };
    const { token } = await resolveToken(platform, ACTOR);
    await client.openView(token, {
      triggerId: payload.trigger_id,
      view: linked
        ? slackReplyView({ title: thread.title, metadata })
        : slackNoticeView(NOT_LINKED),
    });
    return acknowledged;
  };

  // Slack waits three seconds for this answer, which a post can exceed. The
  // reply is posted by a later invocation, which reports in Slack.
  const submitReply = async (payload, platform) => {
    const thread = parseSlackReplyValue(payload.view.private_metadata);
    if (!thread) return inputError(FAILED);
    const content = payload.view.state?.values?.[SLACK_REPLY_INPUT]?.[SLACK_REPLY_INPUT]?.value;
    if (typeof content !== 'string' || !content.trim()) return inputError('Write a reply first.');
    const slackUserId = payload.user.id;
    const account = await linkedAccount({ userId: thread.userId, slackUserId }, platform);
    if (!account) return inputError(NOT_LINKED);
    await runLater({
      ...thread,
      slackUserId,
      displayName: account.displayName,
      content,
      messageId: messageIdOf(payload.view.id),
    });
    return acknowledged;
  };

  const handleRequest = async (event) => {
    const request = signedRequestOf(event, clock());
    if (!request) return refused;
    const platform = await store.read();
    if (platform.state !== 'configured' || !platform.connection || !platform.app?.hasSigningSecret)
      return refused;
    const { signingSecret } = await credentials(platform);
    if (!signingSecret || !isSignedWith(signingSecret, request)) return refused;
    const payload = parsePayload(request.body);
    if (
      payload?.api_app_id !== platform.connection.appId ||
      payload.team?.id !== platform.connection.workspace.id
    )
      return refused;
    if (payload.type === 'view_submission' && payload.view?.callback_id === SLACK_REPLY_ACTION)
      return submitReply(payload, platform);
    const action = payload.type === 'block_actions' ? payload.actions?.[0] : undefined;
    const thread =
      action?.action_id === SLACK_REPLY_ACTION ? parseSlackReplyValue(action.value) : undefined;
    // Slack also reports a click on a button that only opens a link.
    return thread ? openReply(payload, thread, platform) : acknowledged;
  };

  const post = async (request) => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await postMessage(request);
      // Another attempt still holds the message ID.
      if (response?.statusCode !== 409 || attempt === POST_ATTEMPTS) return response;
      await pause(POST_RETRY_MS);
    }
  };

  const report = async ({ channelId, messageTs, slackUserId, content }, failure) => {
    const platform = await store.read();
    const { token } = await resolveToken(platform, ACTOR);
    const summary = failure
      ? `⚠️ Your reply was not posted. ${failure}`
      : '✅ Your reply is in the discussion.';
    await client.postMessage(token, {
      channel: channelId ?? slackUserId,
      ...(channelId && messageTs ? { threadTs: messageTs } : {}),
      text: summary,
      blocks: [
        { type: 'section', text: plain(summary) },
        { type: 'section', text: plain(content) },
      ],
    });
  };

  // Posts one reply and tells its author in the thread of the notification.
  // The text comes back with a failure, so that it is not lost.
  const postReply = async (work) => {
    const { userId, displayName, projectId, intentId, discussionId, messageId, content } = work;
    const ids = { projectId, intentId, discussionId, messageId };
    let failure;
    try {
      const { statusCode } =
        (await post({ source: SLACK_REPLY_SOURCE, userId, displayName, ...ids, content })) ?? {};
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
    try {
      await report(work, failure);
    } catch (error) {
      logger.warn('Outcome of a Slack reply not reported', {
        event: 'SlackReplyNotReported',
        ...ids,
        posted: !failure,
        code: error?.code,
      });
    }
  };

  return { handleRequest, postReply };
};
