import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  linkedSlackAccount,
  userNotificationSettingsKey,
} from '../shared/notification-settings.js';
import { createSlackConnection } from '../shared/slack/connection.js';
import { createGates } from './gates.js';
import { createReplies } from './replies.js';
import { createTypedReplies } from './typed-replies.js';
import { acknowledged, refused } from './responses.js';
import { isSignedWith, signedRequestOf } from './signature.js';

const ACTOR = 'slack-interactions';
const SECTION_LENGTH = 3000;

// Buttons and forms arrive as a form field, events as JSON.
const parsePayload = (body) => {
  try {
    return JSON.parse(body.startsWith('{') ? body : new URLSearchParams(body).get('payload'));
  } catch {
    return undefined;
  }
};

// `runLater(work)` hands work to a later invocation of this function, which
// calls `runWork(work)`. `postMessage` and `callIntents` send a request to the
// discussions and the intents service and resolve to its response.
export const createSlackInteractions = ({
  ddb,
  settingsTableName,
  store,
  client,
  messages,
  runLater,
  postMessage,
  callIntents,
  logger,
  clock = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) => {
  const { credentials, resolveToken } = createSlackConnection({ store, client, clock });
  const botToken = async () => (await resolveToken(await store.read(), ACTOR)).token;

  const slack = {
    openView: async (triggerId, view) => client.openView(await botToken(), { triggerId, view }),
    updateView: async (viewId, view) => client.updateView(await botToken(), { viewId, view }),
    // Tells a person the outcome in the thread of the notification. The work
    // is done by then, so a report that fails is only logged.
    report: async ({ work, channelId, messageTs, slackUserId }, paragraphs) => {
      const texts = paragraphs.filter(Boolean);
      try {
        await client.postMessage(await botToken(), {
          channel: channelId ?? slackUserId,
          ...(channelId && messageTs ? { threadTs: messageTs } : {}),
          text: texts[0],
          blocks: texts.map((text) => ({
            type: 'section',
            text: { type: 'plain_text', text: text.slice(0, SECTION_LENGTH), emoji: false },
          })),
        });
      } catch (error) {
        logger.warn('Outcome of a Slack action not reported', {
          event: 'SlackActionNotReported',
          work,
          code: error?.code,
        });
      }
    },
  };

  const deps = { slack, runLater, logger, pause };
  const replies = createReplies({ ...deps, postMessage });
  const features = [replies, createGates({ ...deps, callIntents })];
  const featureOf = (action) => features.find((feature) => feature.action === action);

  // Slack signs who acted. That person must be the one the message was sent
  // to: the Slack account they verified is still linked to their account.
  const linkedAccount = async (userId, slackUserId, platform) => {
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

  const typedReplies = createTypedReplies({
    slack,
    runLater,
    messages,
    deliverReply: replies.work.reply,
    linkedAccount: async (userId, slackUserId) =>
      linkedAccount(userId, slackUserId, await store.read()),
  });
  const works = Object.assign({}, typedReplies.work, ...features.map(({ work }) => work));

  const handleClick = async (payload, platform) => {
    const [action] = payload.actions ?? [];
    const feature = featureOf(action?.action_id);
    const target = feature?.target.parse(action.value);
    // Slack also reports a click on a button that only opens a link.
    if (!target) return acknowledged;
    return feature.open({
      payload,
      target,
      account: await linkedAccount(target.userId, payload.user.id, platform),
      metadata: {
        ...target,
        channelId: payload.container?.channel_id,
        messageTs: payload.container?.message_ts,
      },
    });
  };

  const handleSubmission = async (payload, platform) => {
    const feature = featureOf(payload.view?.callback_id);
    const metadata = feature?.target.parse(payload.view.private_metadata);
    if (!metadata) return acknowledged;
    return feature.submit({
      payload,
      metadata,
      account: await linkedAccount(metadata.userId, payload.user.id, platform),
    });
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
    // Slack checks the URL once when it is entered. It names no app then.
    if (payload?.type === 'url_verification')
      return { statusCode: 200, body: String(payload.challenge) };
    if (
      payload?.api_app_id !== platform.connection.appId ||
      (payload.team?.id ?? payload.team_id) !== platform.connection.workspace.id
    )
      return refused;
    if (payload.type === 'event_callback') return typedReplies.receive(payload.event ?? {});
    if (payload.type === 'view_submission') return handleSubmission(payload, platform);
    return payload.type === 'block_actions' ? handleClick(payload, platform) : acknowledged;
  };

  return { handleRequest, runWork: (work) => works[work.work](work) };
};
