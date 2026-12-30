// Changes the Slack messages about a gate that ended: they say so, and no
// longer ask for an answer.
import {
  notificationTypes,
  spaceNotificationTypeRegistry,
} from '../shared/notification-registry.js';
import { gateSourceEventId } from '../shared/gate-source-event.js';
import { createSlackConnection } from '../shared/slack/connection.js';
import { SlackSettingsError } from '../shared/slack/client.js';
import { slackNotificationMessage } from './slack-message.js';

const RETRY_BUDGET_MS = 30_000;
const ACTOR = 'notification-delivery';

// The message of a record, changed to say how its gate ended. `posted` names
// the message (lambda/shared/slack/messages.js). A record that is gone, with
// the membership of its reader for example, gives a message without its text.
export const settledSlackMessage = ({ posted, record, settled, interactive }, platformUrl) => {
  const shown = record ?? {
    eventType: posted.eventType,
    projectId: posted.projectId,
    intentId: posted.intentId,
    target: { humanTaskId: posted.humanTaskId },
  };
  const types = notificationTypes.get(shown.eventType)
    ? notificationTypes
    : spaceNotificationTypeRegistry;
  return {
    channel: posted.channelId,
    ts: posted.messageTs,
    ...slackNotificationMessage(
      { record: shown, view: types.describe(shown), interactive, settled },
      platformUrl,
    ),
  };
};

export const createSlackSettler = ({
  store,
  client,
  messages,
  notifications,
  platformUrl,
  logger,
  clock = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) => {
  const { resolveToken } = createSlackConnection({ store, client, clock });

  const update = async (token, message) => {
    try {
      await client.updateMessage(token, message);
    } catch (error) {
      if (error.code !== 'SLACK_RATE_LIMITED' || error.retryAfterMs > RETRY_BUDGET_MS) throw error;
      await pause(error.retryAfterMs);
      await client.updateMessage(token, message);
    }
  };

  // `gate` is what the notice says (lambda/shared/gate-settled-notice.js).
  return async ({ executionId, humanTaskId, outcome, by }) => {
    const sourceEventId = gateSourceEventId(executionId, humanTaskId);
    const settled = { outcome, ...(by ? { by } : {}) };
    await messages.settleGate(sourceEventId, settled);
    const posts = await messages.gateMessages(sourceEventId);
    if (posts.length === 0) return;
    const platform = await store.read();
    if (platform.state !== 'configured' || !platform.connection) return;
    const { token } = await resolveToken(platform, ACTOR);
    for (const posted of posts) {
      // A message of another installation is out of reach of this token.
      if (posted.appId !== platform.connection.appId) continue;
      try {
        const record = await notifications.getNotification(posted);
        const interactive = Boolean(platform.app?.hasSigningSecret);
        await update(
          token,
          settledSlackMessage({ posted, record, settled, interactive }, platformUrl),
        );
      } catch (error) {
        logger.warn('Slack message of a settled gate not changed', {
          event: 'NotificationSlackNotSettled',
          executionId,
          humanTaskId,
          code: error instanceof SlackSettingsError ? error.code : error?.name,
        });
      }
    }
  };
};
