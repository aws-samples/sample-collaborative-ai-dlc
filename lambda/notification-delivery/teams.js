import { spaceNotificationTypeRegistry, TEAMS_CHANNEL } from '../shared/notification-registry.js';
import { TeamsSettingsError } from '../shared/teams/client.js';
import { createDestinationQueue } from './destination-queue.js';
import { teamsNotificationMessage } from './teams-message.js';

// Like Slack, Teams is best effort. Only an explicit rate-limit refusal is
// retried, once, and only within this small time budget. A timeout or an
// uncertain answer may already have posted the message, so it is not retried.
export const TEAMS_RETRY_BUDGET_MS = 2000;
// The pause after each send to one destination before the next one starts:
// 30 seconds over 60 sends, plus a margin. See below.
export const TEAMS_SEND_SPACING_MS = 550;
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
const isSameDestination = (destination, initial) => destination?.channelId === initial.channelId;
// The fixed codes of a failure: ours, and Microsoft's when it named one of
// the codes the client keeps.
const failureFields = (error) => {
  if (!(error instanceof TeamsSettingsError)) return { code: 'TEAMS_DELIVERY_FAILED' };
  return error.providerCode
    ? { code: error.code, providerCode: error.providerCode }
    : { code: error.code };
};

// Delivers the notifications of a space to its Teams channel. A person can
// link a Teams account but not choose Teams for their own notifications yet,
// so a personal notification is never sent here.
//
// Each notification starts a new conversation in the channel, one request
// each (lambda/shared/teams/client.js). Microsoft limits what a bot sends to
// one conversation (here a channel) to 7 operations in 1 second, 8 in 2 and
// 60 in 30, and the requests of an app in a tenant to 50 a second. As for
// Slack, sends to the same channel from this container go one at a time, in
// order, with TEAMS_SEND_SPACING_MS after each attempt, which keeps them
// within the limits per second and within 60 in 30 seconds. That holds for
// one container only: another container of the function, delivering another
// batch, keeps its own queue. A send checks the settings again and claims
// the attempt only when its turn comes, so that what it checks still holds
// when it posts. A refusal of Teams with a Retry-After of at most
// TEAMS_RETRY_BUDGET_MS is waited for once, within the same turn; after a
// longer one the message is logged as not sent.
// https://learn.microsoft.com/microsoftteams/platform/bots/how-to/rate-limit
export const createTeamsSender = ({
  settings,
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

  const tokenOrNothing = async (state) => {
    try {
      return await tokenFor(state.app);
    } catch (error) {
      if (!(error instanceof TeamsSettingsError)) throw error;
      await markConnectionError(state, error);
      logger.warn('Teams connection could not deliver a notification', {
        event: 'NotificationTeamsConnectionFailed',
        destination: 'space',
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

  const destinationOf = async ({ spaceId, record }) => {
    if (!spaceId || spaceId !== record.projectId) return undefined;
    const channelId = await channelOf({ spaceId, record });
    return channelId ? { channelId } : undefined;
  };

  const messageOf = (record) => {
    const { text, excerpt, link } = spaceNotificationTypeRegistry.describe(record);
    return teamsNotificationMessage({ summary: text, context: excerpt, path: link }, platformUrl);
  };

  const inDestinationOrder = createDestinationQueue({ cooldownMs: TEAMS_SEND_SPACING_MS, pause });

  const sendTo = (accessToken, { tenantId, destination, activity }) =>
    client.sendToChannel(accessToken, { tenantId, channelId: destination.channelId, activity });

  // A rate limit comes before anything was posted, so one retry is safe. It
  // waits for the time Teams names, in the same turn, and at least the pause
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
    const latest = await destinationOf(notification);
    return isSameDestination(latest, destination) ? current : undefined;
  };

  // One attempt, once its turn has come: check again, claim, post, record.
  const deliver = async (notification, initial, destination, accessToken) => {
    const { record } = notification;
    const current = await currentConnectionFor(notification, initial, destination);
    if (!current) return;
    // Validate the configured origin before reserving the attempt.
    messageOf(record);
    const delivery = {
      recipientKey: record.recipientKey,
      notificationId: record.notificationId,
      channel: TEAMS_CHANNEL,
      expectedOccurrence: record,
    };
    const claimed = await notifications.claimNotificationDelivery(delivery);
    if (!claimed) return;
    try {
      const activity = messageOf(claimed);
      await post(accessToken, { tenantId: current.app.tenantId, destination, activity });
      await notifications.recordNotificationDelivery({ ...delivery, outcome: { status: 'sent' } });
    } catch (error) {
      // No notification text, channel, token, or Teams answer is logged.
      logger.warn('Teams notification was not confirmed', {
        event: 'NotificationTeamsFailed',
        destination: 'space',
        ...failureFields(error),
      });
      if (error.code === 'TEAMS_BOT_UNAUTHORIZED') cached = undefined;
      await markConnectionError(current, error);
    }
  };

  return async (notification) => {
    const initial = await store.read();
    if (!isConnected(initial)) return;
    const destination = await destinationOf(notification);
    if (!destination) return;
    const accessToken = await tokenOrNothing(initial);
    if (!accessToken) return;
    return inDestinationOrder(destination.channelId, () =>
      deliver(notification, initial, destination, accessToken),
    );
  };
};
