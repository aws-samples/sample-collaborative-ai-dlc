import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  linkedTeamsAccount,
  userNotificationSettingsKey,
} from '../shared/notification-settings.js';
import {
  notificationTypes,
  spaceNotificationTypeRegistry,
  TEAMS_CHANNEL,
} from '../shared/notification-registry.js';
import { createTeamsClient, TeamsSettingsError } from '../shared/teams/client.js';
import { createDestinationQueue } from './destination-queue.js';
import { teamsNotificationMessage } from './teams-message.js';

// Like Slack, Teams is best effort. Only an explicit rate-limit refusal is
// retried, once, and only within this small time budget. A timeout or an
// uncertain answer may already have posted the message, so it is not retried.
export const TEAMS_RETRY_BUDGET_MS = 2000;
// The pause after each send to one destination before the next one starts:
// 30 seconds over 60 sends, plus a margin. See below.
export const TEAMS_SEND_SPACING_MS = 550;
// How long delivery waits for one answer of Microsoft. Sends to one person
// go one at a time, and ten of them, each with a retry, must end well
// before a record of the stream is left out after 300 seconds
// (terraform/modules/api/lambda/notification-delivery.tf). An answer that
// does not come in time is not confirmed, and the message is not sent again.
export const TEAMS_REQUEST_TIMEOUT_MS = 5000;

// The Teams client of delivery: each request to Microsoft, the token
// included, waits at most TEAMS_REQUEST_TIMEOUT_MS.
export const createDeliveryTeamsClient = (options = {}) =>
  createTeamsClient({ ...options, timeoutMs: TEAMS_REQUEST_TIMEOUT_MS });
// A token is used until this long before Entra ID says it expires, so that it
// cannot expire between the check and the post. The check happens before a
// send waits for its turn, so the margin also covers that wait (at most a
// few minutes, the time of a batch).
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const ACTOR = 'notification-delivery';

const isConnected = (state) => state.state === 'configured' && Boolean(state.app);
const isSameConnection = (state, initial) =>
  isConnected(state) &&
  state.revision === initial.revision &&
  state.app.secretVersion === initial.app.secretVersion;
const isSameDestination = (destination, initial) =>
  destination?.objectId === initial.objectId && destination?.channelId === initial.channelId;
// What a log line says about the destination: its kind, never its ID.
const kindOf = (destination) => (destination.objectId ? 'person' : 'space');
// The fixed codes of a failure: ours, and Microsoft's when it named one of
// the codes the client keeps.
const failureFields = (error) => {
  if (!(error instanceof TeamsSettingsError)) return { code: 'TEAMS_DELIVERY_FAILED' };
  return error.providerCode
    ? { code: error.code, providerCode: error.providerCode }
    : { code: error.code };
};

// Delivers a personal notification to the Microsoft account the person
// linked, and a notification of a space to the Teams channel it saved.
//
// Each notification to a channel starts a new conversation in it, one request
// each; one to a person opens their chat with the bot and posts to it, two
// requests (lambda/shared/teams/client.js). Microsoft limits what a bot sends
// to one conversation (a channel, or the chat with a person) to 7 operations in
// 1 second, 8 in 2 and 60 in 30, and the requests of an app in a tenant to 50 a
// second. As for Slack, sends to the same destination from this container go
// one at a time, in order, with TEAMS_SEND_SPACING_MS after each attempt,
// which keeps them within the limits per second and within 60 in 30 seconds.
// That holds for one container only: another container of the function,
// delivering another batch, keeps its own queue. A send checks the settings
// again and claims the attempt only when its turn comes, so that what it
// checks still holds when it sends. A refusal of Teams with a Retry-After of
// at most TEAMS_RETRY_BUDGET_MS is waited for once, within the same turn;
// after a longer one the message is logged as not sent.
// https://learn.microsoft.com/microsoftteams/platform/bots/how-to/rate-limit
export const createTeamsSender = ({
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
  const requestToken = async (app) => {
    const { clientSecret } = await store.readSecret(app.secretVersion);
    const { accessToken, expiresIn } = await client.issueToken({
      tenantId: app.tenantId,
      clientId: app.clientId,
      clientSecret,
    });
    const expiresAt = clock() + Number(expiresIn) * 1000 - TOKEN_MARGIN_MS;
    return { accessToken, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 };
  };

  // One token per container, for the credentials it was issued for: new
  // credentials (a new secret version) never use the token of the old ones.
  // Sends that miss the cache together wait for the same request; a request
  // that failed is not kept, so the next send asks again. An entry without
  // `expiresAt` is a request still in flight.
  let cached;
  const isUsable = (entry, key) =>
    entry?.key === key && (entry.expiresAt === undefined || entry.expiresAt > clock());
  const tokenFor = async (app) => {
    const key = `${app.tenantId}/${app.clientId}/${app.secretVersion}`;
    if (!isUsable(cached, key)) {
      const entry = { key };
      entry.request = requestToken(app).then((token) => {
        entry.expiresAt = token.expiresAt;
        return token.accessToken;
      });
      entry.request.catch(() => {
        if (cached === entry) cached = undefined;
      });
      cached = entry;
    }
    return cached.request;
  };

  // A permanent refusal shows on the Teams card in Platform Admin, as a check
  // that failed would. The revision stays, so the admin's next save works.
  const markConnectionError = async (state, error) => {
    if (!(error instanceof TeamsSettingsError && error.permanent)) return;
    const issue = { code: error.code, message: error.message };
    await store
      .save(state, { ...state, state: 'error', issue }, ACTOR, { bumpRevision: false })
      .catch(() => {
        logger.warn('Teams connection status could not be updated', {
          event: 'NotificationTeamsStatusFailed',
        });
      });
  };

  const tokenOrNothing = async (state, destination) => {
    try {
      return await tokenFor(state.app);
    } catch (error) {
      if (!(error instanceof TeamsSettingsError)) throw error;
      await markConnectionError(state, error);
      logger.warn('Teams connection could not deliver a notification', {
        event: 'NotificationTeamsConnectionFailed',
        destination: kindOf(destination),
        ...failureFields(error),
      });
      return undefined;
    }
  };

  const channelOf = async ({ spaceId, record }) => {
    const destinations = await settings.getSpaceDeliveryDestinations({
      spaceId,
      eventType: record.eventType,
    });
    return destinations.find(({ channel }) => channel === TEAMS_CHANNEL)?.channelId;
  };

  // The Microsoft account of a person who is still a member of the space,
  // chose Teams for the type, and linked the account through this bot.
  const personOf = async ({ userId, record }, teams) => {
    if (!(await memberships.get(record.projectId, userId))) return undefined;
    const channels = await settings.getDeliveryChannels({ userId, eventType: record.eventType });
    if (!channels.includes(TEAMS_CHANNEL)) return undefined;
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: settingsTableName,
        Key: userNotificationSettingsKey(userId),
        ConsistentRead: true,
      }),
    );
    return linkedTeamsAccount(Item, teams)?.objectId;
  };

  // A personal notification goes only to the person, and a notification of a
  // space only to the channel of that space.
  const destinationOf = async ({ userId, spaceId, record }, teams) => {
    if (userId) {
      const objectId = await personOf({ userId, record }, teams);
      return objectId ? { objectId } : undefined;
    }
    if (!spaceId || spaceId !== record.projectId) return undefined;
    const channelId = await channelOf({ spaceId, record });
    return channelId ? { channelId } : undefined;
  };

  const messageOf = (record, types) => {
    const { text, excerpt, link } = types.describe(record);
    return teamsNotificationMessage({ summary: text, context: excerpt, path: link }, platformUrl);
  };

  const inDestinationOrder = createDestinationQueue({ cooldownMs: TEAMS_SEND_SPACING_MS, pause });

  const sendTo = (accessToken, { tenantId, destination, activity }) => {
    const { objectId, channelId } = destination;
    return objectId
      ? client.sendToPerson(accessToken, { tenantId, objectId, activity })
      : client.sendToChannel(accessToken, { tenantId, channelId, activity });
  };

  // A rate limit comes before anything was posted, also when it answers the
  // request that opens the chat of a person, so one retry is safe. It waits
  // for the time Teams names, in the same turn, and at least the pause
  // between two sends, so that the retry does not follow the refusal at once.
  const post = async (accessToken, message) => {
    try {
      await sendTo(accessToken, message);
    } catch (error) {
      if (error.code !== 'TEAMS_RATE_LIMITED' || error.retryAfterMs > TEAMS_RETRY_BUDGET_MS)
        throw error;
      await pause(Math.max(error.retryAfterMs, TEAMS_SEND_SPACING_MS));
      await sendTo(accessToken, message);
    }
  };

  // The connection as it is now, if the bot was neither disconnected nor set
  // up again since the attempt started and the notification still goes to
  // the same destination.
  const currentConnectionFor = async (notification, initial, destination) => {
    const current = await store.read();
    if (!isSameConnection(current, initial)) return undefined;
    const latest = await destinationOf(notification, current);
    return isSameDestination(latest, destination) ? current : undefined;
  };

  // One attempt, once its turn has come: check again, claim, send, record.
  const deliver = async (notification, initial, destination, accessToken) => {
    const { userId, record } = notification;
    const current = await currentConnectionFor(notification, initial, destination);
    if (!current) return;
    const types = userId ? notificationTypes : spaceNotificationTypeRegistry;
    // Validate the configured origin before reserving the attempt.
    messageOf(record, types);
    const delivery = {
      recipientKey: record.recipientKey,
      notificationId: record.notificationId,
      channel: TEAMS_CHANNEL,
      expectedOccurrence: record,
    };
    const claimed = await notifications.claimNotificationDelivery(delivery);
    if (!claimed) return;
    try {
      const activity = messageOf(claimed, types);
      await post(accessToken, { tenantId: current.app.tenantId, destination, activity });
      await notifications.recordNotificationDelivery({ ...delivery, outcome: { status: 'sent' } });
    } catch (error) {
      // No notification text, destination, token, or Teams answer is logged.
      logger.warn('Teams notification was not confirmed', {
        event: 'NotificationTeamsFailed',
        destination: kindOf(destination),
        ...failureFields(error),
      });
      if (error.code === 'TEAMS_BOT_UNAUTHORIZED') cached = undefined;
      await markConnectionError(current, error);
    }
  };

  return async (notification) => {
    const initial = await store.read();
    if (!isConnected(initial)) return;
    const destination = await destinationOf(notification, initial);
    if (!destination) return;
    const accessToken = await tokenOrNothing(initial, destination);
    if (!accessToken) return;
    return inDestinationOrder(destination.objectId ?? destination.channelId, () =>
      deliver(notification, initial, destination, accessToken),
    );
  };
};
