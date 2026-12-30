import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  linkedSlackAccount,
  userNotificationSettingsKey,
} from '../shared/notification-settings.js';
import {
  notificationTypes,
  spaceNotificationTypeRegistry,
} from '../shared/notification-registry.js';
import { createSlackConnection } from '../shared/slack/connection.js';
import { SlackSettingsError } from '../shared/slack/client.js';
import { createDestinationQueue } from './destination-queue.js';
import { slackNotificationMessage } from './slack-message.js';

// Like browser push, Slack is best effort. Only an explicit rate-limit refusal
// is retried, once, and only within this small time budget. A timeout or an
// uncertain response may already have posted the message, so it is not retried.
export const SLACK_RETRY_BUDGET_MS = 2000;
const REFRESH_WAIT_ATTEMPTS = 10;
const ACTOR = 'notification-delivery';

export const createSlackSender = ({
  ddb,
  settingsTableName,
  settings,
  memberships,
  store,
  client,
  notifications,
  platformUrl,
  logger,
  clock = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) => {
  const connection = createSlackConnection({ store, client, clock });
  let resolving;
  const resolveToken = (state) => {
    if (!resolving || resolving.revision !== state.revision) {
      const pending = {
        revision: state.revision,
        promise: connection.resolveToken(state, ACTOR),
      };
      resolving = pending;
      const clear = () => {
        if (resolving === pending) resolving = undefined;
      };
      pending.promise.then(clear, clear);
    }
    return resolving.promise;
  };
  // Another worker or the admin check may own the refresh. Wait within this
  // sender instead of replaying browser push and in-app delivery for the record.
  const readyConnection = async (initial) => {
    let state = initial;
    for (let attempt = 0; attempt <= REFRESH_WAIT_ATTEMPTS; attempt++) {
      try {
        return await resolveToken(state);
      } catch (error) {
        if (error.status !== 409 || attempt === REFRESH_WAIT_ATTEMPTS) throw error;
        await pause(1000);
        state = await store.read();
        if (state.state !== 'configured' || state.revision !== initial.revision) return;
      }
    }
  };
  const markConnectionError = async (current, error) => {
    if (error instanceof SlackSettingsError && error.permanent) {
      await store
        .save(
          current,
          {
            ...current,
            state: 'error',
            issue: { code: error.code, message: error.message },
          },
          ACTOR,
          { bumpRevision: false },
        )
        .catch(() => {
          logger.warn('Slack connection status could not be updated', {
            event: 'NotificationSlackStatusFailed',
          });
        });
    }
  };
  // The conversation to post to, and whether its reader may write in the space.
  const destinationOf = async (initial, { userId, spaceId, record }) => {
    if (initial.state !== 'configured' || !initial.connection) return {};
    let destination;
    let canReply = false;
    if (userId) {
      const membership = await memberships.get(record.projectId, userId);
      if (!membership) return {};
      canReply = membership.membershipRole !== 'viewer';
      if (
        !(
          await settings.getDeliveryChannels({
            userId,
            eventType: record.eventType,
          })
        ).includes('slack')
      )
        return {};
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: settingsTableName,
          Key: userNotificationSettingsKey(userId),
          ConsistentRead: true,
        }),
      );
      destination = linkedSlackAccount(Item, initial)?.userId;
    } else if (spaceId && spaceId === record.projectId) {
      const destinations = await settings.getSpaceDeliveryDestinations({
        spaceId,
        eventType: record.eventType,
      });
      destination = destinations.find(({ channel }) => channel === 'slack')?.channelId;
    }
    return { destination, canReply };
  };
  // Slack normally accepts one post per second in a conversation. Keep posts
  // from this worker in order, including the cooldown after each attempt.
  // Slack's Retry-After remains authoritative across other workers and apps.
  const inDestinationOrder = createDestinationQueue({ cooldownMs: 1000, pause });
  return async (notification) => {
    const { userId, record } = notification;
    const initial = await store.read();
    const { destination } = await destinationOf(initial, notification);
    if (!destination) return;
    return inDestinationOrder(destination, async () => {
      const latest = await store.read();
      const checked = await destinationOf(latest, notification);
      if (checked.destination !== destination) return;
      // Stop if the installation changes during this attempt. Refresh uses
      // the same guards as admin checks.
      let resolved;
      try {
        resolved = await readyConnection(latest);
      } catch (error) {
        if (!(error instanceof SlackSettingsError)) throw error;
        await markConnectionError(latest, error);
        logger.warn('Slack connection could not deliver a notification', {
          event: 'NotificationSlackConnectionFailed',
          code: error.code,
        });
        return;
      }
      if (!resolved) return;
      const current = await store.read();
      if (
        current.state !== 'configured' ||
        current.revision !== latest.revision ||
        current.revision !== resolved.state.revision ||
        current.connection?.secretVersion !== resolved.state.connection.secretVersion
      )
        return;
      const types = userId ? notificationTypes : spaceNotificationTypeRegistry;
      // Validate the configured origin before reserving the attempt.
      const describe = (value) =>
        slackNotificationMessage(
          {
            record: value,
            view: types.describe(value),
            interactive: Boolean(current.app?.hasSigningSecret),
            replyAs: checked.canReply ? userId : undefined,
          },
          platformUrl,
        );
      describe(record);
      const delivery = {
        recipientKey: record.recipientKey,
        notificationId: record.notificationId,
        channel: 'slack',
        expectedOccurrence: record,
      };
      const claimed = await notifications.claimNotificationDelivery(delivery);
      if (!claimed) return;
      try {
        const message = { channel: destination, ...describe(claimed) };
        try {
          await client.postMessage(resolved.token, message);
        } catch (error) {
          if (error.code !== 'SLACK_RATE_LIMITED' || error.retryAfterMs > SLACK_RETRY_BUDGET_MS)
            throw error;
          await pause(error.retryAfterMs);
          await client.postMessage(resolved.token, message);
        }
        await notifications.recordNotificationDelivery({
          ...delivery,
          outcome: { status: 'sent' },
        });
      } catch (error) {
        // No notification text, destination, token, or Slack response is logged.
        logger.warn('Slack notification was not confirmed', {
          event: 'NotificationSlackFailed',
          code: error instanceof SlackSettingsError ? error.code : 'SLACK_DELIVERY_FAILED',
        });
        await markConnectionError(current, error);
      }
    });
  };
};
