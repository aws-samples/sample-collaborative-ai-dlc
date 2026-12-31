// Notification settings: what the platform, each person and each space have chosen, on the
// notification settings table, and the values in force where nothing is
// stored. It is a library and writes no log line. The Notification Settings
// service serves it to the application (lambda/notification-settings), the
// writer of the notification store takes the retention period and the people
// who have a type enabled from it (lambda/shared/notification-ingest.js), the
// delivery of a new record takes the channels of its recipient from it
// (lambda/notification-delivery), and the deletion of a user removes that
// person's item (lambda/shared/user-deletion.js).
//
// Three kinds of item, all with the sort key `settings`:
//   platform        the retention period of the notification store, and for
//                   each channel that has a set-up what the platform stored
//                   for it: its state, and the settings of that channel
//   user#<userId>   for each notification type: enabled or not, and for each
//                   channel that was configured when the person saved,
//                   whether they chose it
//                   and their verified Slack and Microsoft accounts
//   space#<spaceId> shared-channel destinations and opt-in notification types
// Further items of a person have sort keys of their own in the partition of
// that person: the devices of browser push
// (lambda/shared/notification-push-devices.js).
//
// A type a person has switched off gives that person no notification at all:
// no record in the inbox and nothing on a channel. A type that is enabled is
// in the inbox, and on the channels the person chose. Settings never add a
// recipient: who is to be notified is the decision of the producer.
// Space settings opt into shared posts, independently of personal choices.
//
// What is in force where nothing is stored:
//   retention period  NOTIFICATION_RETENTION_DEFAULT_DAYS
//   channel           the state its definition says (`defaultState`)
//   type              enabled as its definition says (`defaultEnabled`)
//   channel of a type  selected as its definition says (`defaultSelected`),
//                     also for a person who saved while the channel was not
//                     configured: they were not asked about it
// An item of a record version this code does not know counts as not stored,
// and is never overwritten.
//
// Requests per call:
//   platform settings      1 read
//   set platform settings  1 conditional write
//   user settings          2 reads at the same time
//   set user settings      2 reads at the same time, 1 conditional write
//   delivery channels      2 reads at the same time
//   enabled recipients     1 batch read per 100 people
//   retention period       none while the platform item read last is younger
//                          than NOTIFICATION_PLATFORM_CACHE_MS, else 1 read
//   channel settings       1 read; none for a caller that takes the platform
//                          item read last while it is young enough
//   set channel settings   2 conditional writes
//   change channel settings  1 conditional write
//   delete user settings   1 query, and 1 delete per item of the person
//   space settings         2 reads at the same time
//   set space settings     1 read, 1 transaction (Owner check, section update)
//   space destinations     2 reads at the same time
// Space deletion adds its settings delete to the final membership transaction.
import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_CHANNEL_STATES,
  TEAMS_CHANNEL,
  notificationChannels,
  notificationTypes,
  spaceNotificationTypes,
} from './notification-registry.js';
import { membershipKey } from './space-membership.js';
import {
  NOTIFICATION_RETENTION_DEFAULT_DAYS,
  NOTIFICATION_RETENTION_MAX_DAYS,
  NOTIFICATION_RETENTION_MIN_DAYS,
  isMap,
  isNotificationRetentionDays,
} from './notification-store-record.js';
import { GUID } from './teams/ids.js';

export const NOTIFICATION_SETTINGS_RECORD_VERSION = 1;

// The names the table definition must use. The table is
// `aws_dynamodb_table.notification_settings` in terraform/modules/data/dynamodb;
// scripts/test/terraform-hardening.test.mjs compares both sides.
export const NOTIFICATION_SETTINGS_PARTITION_KEY = 'pk';
export const NOTIFICATION_SETTINGS_SORT_KEY = 'sk';

// How long a producer works with the platform item it read last. A change of
// the retention period reaches the records written after that time.
export const NOTIFICATION_PLATFORM_CACHE_MS = 5 * 60_000;

export const NOTIFICATION_SETTINGS_VALIDATION_ERROR = 'NOTIFICATION_SETTINGS_VALIDATION_ERROR';
export const NOTIFICATION_SETTINGS_VERSION_CONFLICT = 'NOTIFICATION_SETTINGS_VERSION_CONFLICT';
export const NOTIFICATION_SETTINGS_WRITE_CONFLICT = 'NOTIFICATION_SETTINGS_WRITE_CONFLICT';
export const NOTIFICATION_SETTINGS_STORAGE_FAILURE = 'NOTIFICATION_SETTINGS_STORAGE_FAILURE';
export const NOTIFICATION_SETTINGS_FORBIDDEN = 'NOTIFICATION_SETTINGS_FORBIDDEN';

// The keys of one batch read, and the number of times a batch read asks again
// for the keys the table did not answer.
const BATCH_READ_KEYS = 100;
const BATCH_READ_ATTEMPTS = 5;

const SETTINGS_SORT_KEY = 'settings';
const PLATFORM_KEY = Object.freeze({ pk: 'platform', sk: SETTINGS_SORT_KEY });
const USER_KEY_PREFIX = 'user#';

const { CONFIGURED, ERROR, NOT_CONFIGURED } = NOTIFICATION_CHANNEL_STATES;

// `code` tells the kinds of error apart. A message is fixed text plus a
// known field name and a reason token, or an operation name: it never holds a
// value the caller supplied, so it is safe to log.
export class NotificationSettingsError extends Error {
  constructor(code, message, { field, reason, operation, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'NotificationSettingsError';
    this.code = code;
    if (field !== undefined) this.field = field;
    if (reason !== undefined) this.reason = reason;
    if (operation !== undefined) this.operation = operation;
  }
}

// The two errors a library on the notification settings table reports, for
// the libraries that keep further items there.
export const notificationSettingsInvalid = (field, reason) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_VALIDATION_ERROR,
    `Notification settings validation failed: ${field} ${reason}`,
    { field, reason },
  );

export const notificationSettingsStorageFailure = (operation, cause) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_STORAGE_FAILURE,
    `Notification settings storage failure during ${operation}`,
    { operation, cause },
  );

const invalid = notificationSettingsInvalid;
const storageFailure = notificationSettingsStorageFailure;

const versionConflict = (operation) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_VERSION_CONFLICT,
    `Notification settings of an unknown record version were not overwritten during ${operation}`,
    { operation },
  );

const writeConflict = (operation) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_WRITE_CONFLICT,
    'Notification settings changed. Try again.',
    { operation },
  );

const missingOr = (value, reason) => (value === undefined || value === null ? 'required' : reason);

// The partition that holds everything stored for a person.
export const notificationUserPartition = (userId) => {
  if (typeof userId !== 'string' || userId === '') {
    throw invalid('userId', missingOr(userId, 'invalid_type'));
  }
  return `${USER_KEY_PREFIX}${userId}`;
};

// A Slack identity is proved by Sign in with Slack, never supplied by the user.
// A link to another app or workspace must not become a delivery destination.
export const linkedSlackAccount = (user, slack) => {
  const account = user?.slackAccount;
  return user?.recordVersion === NOTIFICATION_SETTINGS_RECORD_VERSION &&
    slack?.state === CONFIGURED &&
    typeof account?.workspaceId === 'string' &&
    /^T[A-Z0-9]{1,127}$/.test(account.workspaceId) &&
    typeof account?.appId === 'string' &&
    /^A[A-Z0-9]{1,127}$/.test(account.appId) &&
    account?.workspaceId === slack?.connection?.workspace?.id &&
    account?.appId === slack?.connection?.appId &&
    typeof account?.userId === 'string' &&
    /^[UW][A-Z0-9]{1,127}$/.test(account.userId)
    ? account
    : undefined;
};

// A Microsoft account is proved by a Microsoft sign-in through the app of the
// bot (lambda/notification-settings/teams-account.js). A link made with
// another app or in another tenant must not become a delivery destination.
export const linkedTeamsAccount = (user, teams) => {
  const account = user?.teamsAccount;
  const isCurrent =
    user?.recordVersion === NOTIFICATION_SETTINGS_RECORD_VERSION &&
    teams?.state === CONFIGURED &&
    account?.tenantId === teams?.app?.tenantId &&
    account?.clientId === teams?.app?.clientId;
  const isWellFormed =
    GUID.test(account?.tenantId ?? '') &&
    GUID.test(account?.clientId ?? '') &&
    GUID.test(account?.objectId ?? '');
  return isCurrent && isWellFormed ? account : undefined;
};

// A channel that reaches a person on an account of their own is available to
// them only while that account is linked to what the platform uses now.
const LINKED_ACCOUNTS = { slack: linkedSlackAccount, [TEAMS_CHANNEL]: linkedTeamsAccount };
const hasLinkedAccount = (channelId, user, platform) => {
  const linked = LINKED_ACCOUNTS[channelId];
  return !linked || Boolean(linked(user, platform?.channels?.[channelId]));
};

export const userNotificationSettingsKey = (userId) => ({
  pk: notificationUserPartition(userId),
  sk: SETTINGS_SORT_KEY,
});
const userKey = userNotificationSettingsKey;

const spaceKey = (spaceId) => {
  if (typeof spaceId !== 'string' || spaceId === '') {
    throw invalid('spaceId', missingOr(spaceId, 'invalid_type'));
  }
  return { pk: `space#${spaceId}`, sk: SETTINGS_SORT_KEY };
};

// Included in the transaction removing the final space membership. Together
// with the Owner check on saves, this prevents a late save recreating settings.
export const spaceNotificationSettingsDelete = (
  spaceId,
  tableName = process.env.NOTIFICATION_SETTINGS_TABLE,
) => {
  if (!tableName) throw invalid('tableName', 'required');
  return { Delete: { TableName: tableName, Key: spaceKey(spaceId) } };
};

// Separate attributes let each provider card update only its destination,
// including the first save, without replacing another provider's destination.
const spaceDestinationKey = (id) => `channel#${id}`;
const validDestination = (channel, value) =>
  typeof value === 'string' && new RegExp(channel.spaceDestination.pattern).test(value);

const onlyFields = (map, field, known) => {
  if (!isMap(map)) throw invalid(field, missingOr(map, 'invalid_type'));
  if (Object.keys(map).some((name) => !known.includes(name))) throw invalid(field, 'unknown_field');
};

// What is in force for a platform item, also for one that is not stored.
const retentionOf = (platform) =>
  isNotificationRetentionDays(platform?.retentionDays)
    ? platform.retentionDays
    : NOTIFICATION_RETENTION_DEFAULT_DAYS;

// The state the platform stored for a channel, or the state the channel has
// without one. A stored state the code does not know counts as not stored.
const stateOf = (stored, channel) =>
  [CONFIGURED, ERROR, NOT_CONFIGURED].includes(stored?.state) ? stored.state : channel.defaultState;

// Whether a person chose a channel for a type. `chosen` is what is stored for
// the type: a map that says `true` or `false` for each channel that was
// configured when the person saved. A channel that was not configured then is
// not in it: the person was not asked, so the definition of the channel
// decides (`defaultSelected`).
//
// An item from before that map holds the list of the selected channels
// instead. The list does not say which channels were configured when it was
// saved. So a channel it leaves out counts as taken off only when it needs no
// set-up, because such a channel was there to choose.
const selectedIn = (chosen, channel) => {
  if (Array.isArray(chosen)) {
    if (chosen.includes(channel.id)) return true;
    return channel.defaultState === CONFIGURED ? false : channel.defaultSelected;
  }
  const choice = isMap(chosen) ? chosen[channel.id] : undefined;
  return typeof choice === 'boolean' ? choice : channel.defaultSelected;
};

// Copies into the new choices of a person what they had saved for a channel
// they cannot choose now, for each type they had made a choice about it.
const keepSavedChoices = (chosen, user, channel) => {
  for (const [id, choice] of Object.entries(chosen)) {
    const previous = user?.types?.[id]?.channels;
    const hadChoice = Array.isArray(previous)
      ? previous.includes(channel.id)
      : typeof previous?.[channel.id] === 'boolean';
    if (!hadChoice) continue;
    choice.channels = { ...choice.channels, [channel.id]: selectedIn(previous, channel) };
  }
};

// `types` and `channels` are the registries the settings are about; the
// registered ones unless a test supplies its own.
export const createNotificationSettings = (options = {}) => {
  const {
    ddb,
    tableName = process.env.NOTIFICATION_SETTINGS_TABLE,
    accessTable = process.env.ACCESS_TABLE,
    types = notificationTypes,
    channels = notificationChannels,
    clock = () => Date.now(),
  } = options;
  if (!ddb) throw invalid('ddb', 'required');
  if (!tableName) throw invalid('tableName', 'required');
  const spaceChannels = channels.list.filter(({ spaceDestination }) => spaceDestination);

  // Sends one request. Resolves to `undefined` when the condition of a write
  // refused it; a refused write stores nothing.
  const send = async (command, operation) => {
    try {
      return await ddb.send(command);
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return undefined;
      if (error?.name === 'TransactionConflictException') throw writeConflict(operation);
      throw storageFailure(operation, error);
    }
  };

  // The stored item of a key, or `undefined` when there is none this code can
  // read.
  const read = async (Key, operation) => {
    const { Item } = await send(
      new GetCommand({ TableName: tableName, Key, ConsistentRead: true }),
      operation,
    );
    return Item?.recordVersion === NOTIFICATION_SETTINGS_RECORD_VERSION ? Item : undefined;
  };

  // A write is refused when the stored item has another record version.
  const KNOWN_VERSION = {
    ConditionExpression: 'attribute_not_exists(#pk) OR #recordVersion = :recordVersion',
    names: { '#pk': NOTIFICATION_SETTINGS_PARTITION_KEY, '#recordVersion': 'recordVersion' },
    values: { ':recordVersion': NOTIFICATION_SETTINGS_RECORD_VERSION },
  };

  // The platform item as it was read at most NOTIFICATION_PLATFORM_CACHE_MS
  // ago, for the retention period and for a caller that takes the stored
  // fields of a channel that old (`getChannelSettings` with `fresh: false`).
  // Whether a channel is configured is never decided from it: a delivery
  // decision reads the table. Callers that start while a read is under way
  // share it. A failed read is not kept.
  let cached;
  const recentPlatform = (operation) => {
    const now = clock();
    if (!cached || now >= cached.until) {
      const item = read(PLATFORM_KEY, operation);
      const entry = { item, until: now + NOTIFICATION_PLATFORM_CACHE_MS };
      cached = entry;
      item.catch(() => {
        if (cached === entry) cached = undefined;
      });
    }
    return cached.item;
  };

  // ─── What is in force ───

  const channelViews = (platform, personal = false, user) =>
    channels.list
      .filter((channel) => !personal || channel.personalDelivery)
      .map((channel) => ({
        id: channel.id,
        label: channel.label,
        description: channel.description,
        state:
          personal && !hasLinkedAccount(channel.id, user, platform)
            ? NOT_CONFIGURED
            : stateOf(platform?.channels?.[channel.id], channel),
      }));

  const configuredIn = (views) =>
    new Set(views.filter(({ state }) => state === CONFIGURED).map(({ id }) => id));

  // An administrator also sees the settings a channel keeps with its state
  // (`settings`), for a channel that has some and shows them (`showsSettings`).
  // The record of Slack holds internal references and is never shown here:
  // its own routes answer with what an administrator may see.
  const platformView = (platform) => ({
    retentionDays: retentionOf(platform),
    retentionLimits: {
      minDays: NOTIFICATION_RETENTION_MIN_DAYS,
      maxDays: NOTIFICATION_RETENTION_MAX_DAYS,
      defaultDays: NOTIFICATION_RETENTION_DEFAULT_DAYS,
    },
    channels: channelViews(platform).map((view) => {
      const stored = channels.get(view.id).showsSettings && platform?.channels?.[view.id];
      const { state: _, ...settings } = isMap(stored) ? stored : {};
      return Object.keys(settings).length > 0 ? { ...view, settings } : view;
    }),
  });

  // A channel is in force for a type only while it is configured: a choice
  // stored earlier names it in vain. `channels` holds the choice also while
  // the type is disabled, so that enabling it again brings the choice back.
  const userView = (user, platform) => {
    const available = channelViews(platform, true, user);
    const configured = configuredIn(available);
    const reachable = channels.list.filter((channel) => configured.has(channel.id));
    return {
      types: types.list.map(({ id, label, description, defaultEnabled }) => {
        const stored = user?.types?.[id];
        return {
          id,
          label,
          description,
          enabled: typeof stored?.enabled === 'boolean' ? stored.enabled : defaultEnabled,
          channels: reachable
            .filter((channel) => selectedIn(stored?.channels, channel))
            .map((channel) => channel.id),
        };
      }),
      channels: available,
    };
  };

  // ─── Platform ───

  // Resolves to `{ retentionDays, retentionLimits, channels }`, where
  // `channels` holds every registered channel with its state and, where the
  // channel has some, its settings.
  const getPlatformSettings = async () => platformView(await read(PLATFORM_KEY, 'getPlatform'));

  // Stores the retention period and resolves to the platform settings after
  // the write. `actorId` is the administrator who changed it. Only the period
  // is written: what the item holds about the channels stays.
  const putPlatformSettings = async (input, { actorId }) => {
    onlyFields(input, 'settings', ['retentionDays']);
    const { retentionDays } = input;
    if (!Number.isInteger(retentionDays)) {
      throw invalid('retentionDays', missingOr(retentionDays, 'not_integer'));
    }
    if (!isNotificationRetentionDays(retentionDays)) throw invalid('retentionDays', 'out_of_range');
    const written = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: PLATFORM_KEY,
        UpdateExpression:
          'SET #retentionDays = :retentionDays, #recordVersion = :recordVersion, ' +
          '#updatedAt = :updatedAt, #updatedBy = :updatedBy',
        ConditionExpression: KNOWN_VERSION.ConditionExpression,
        ExpressionAttributeNames: {
          ...KNOWN_VERSION.names,
          '#retentionDays': 'retentionDays',
          '#updatedAt': 'updatedAt',
          '#updatedBy': 'updatedBy',
        },
        ExpressionAttributeValues: {
          ...KNOWN_VERSION.values,
          ':retentionDays': retentionDays,
          ':updatedAt': clock(),
          ':updatedBy': actorId,
        },
        ReturnValues: 'ALL_NEW',
      }),
      'putPlatform',
    );
    if (!written) throw versionConflict('putPlatform');
    cached = undefined;
    return platformView(written.Attributes);
  };

  // The period a new notification record is kept, in days, for the
  // `retentionDays` option of the notification store.
  const retentionDays = async () => retentionOf(await recentPlatform('readRetention'));

  // ─── What the platform stored for a channel ───

  // A map: `state` (NOTIFICATION_CHANNEL_STATES), and the settings the channel
  // keeps with it. A secret of a channel is not stored here. Each channel
  // knows its own fields; this library stores and returns them as they are.

  const channelNames = (channelId) => {
    if (!channels.get(channelId)) throw invalid('channel', 'unknown_channel');
    return {
      '#recordVersion': 'recordVersion',
      '#channels': 'channels',
      '#channel': channelId,
      '#updatedAt': 'updatedAt',
      '#updatedBy': 'updatedBy',
    };
  };

  // Resolves to what is stored for the channel, an empty map when nothing is.
  // `fresh: false` takes the platform item read last while it is younger than
  // NOTIFICATION_PLATFORM_CACHE_MS, for a caller that asks with every
  // notification.
  const getChannelSettings = async (channelId, { fresh = true } = {}) => {
    if (!channels.get(channelId)) throw invalid('channel', 'unknown_channel');
    if (fresh) cached = undefined;
    const platform = await recentPlatform('getChannel');
    const stored = platform?.channels?.[channelId];
    return isMap(stored) ? stored : {};
  };

  // Replaces what is stored for the channel and resolves to the platform
  // settings after the write. The other channels and the retention period
  // stay. `actorId` is the administrator who changed it.
  const putChannelSettings = async (channelId, value, { actorId }) => {
    const names = channelNames(channelId);
    if (!isMap(value)) throw invalid('channel', missingOr(value, 'invalid_type'));
    // A path into a map that is not there is refused, so the map of the
    // channels is created first where the item has none.
    const prepared = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: PLATFORM_KEY,
        UpdateExpression:
          'SET #channels = if_not_exists(#channels, :none), #recordVersion = :recordVersion',
        ConditionExpression: KNOWN_VERSION.ConditionExpression,
        ExpressionAttributeNames: {
          ...KNOWN_VERSION.names,
          '#channels': 'channels',
        },
        ExpressionAttributeValues: { ...KNOWN_VERSION.values, ':none': {} },
      }),
      'putChannel',
    );
    if (!prepared) throw versionConflict('putChannel');
    const written = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: PLATFORM_KEY,
        UpdateExpression:
          'SET #channels.#channel = :channel, #updatedAt = :updatedAt, #updatedBy = :updatedBy',
        ConditionExpression: KNOWN_VERSION.ConditionExpression,
        ExpressionAttributeNames: { ...KNOWN_VERSION.names, ...names },
        ExpressionAttributeValues: {
          ...KNOWN_VERSION.values,
          ':channel': value,
          ':updatedAt': clock(),
          ':updatedBy': actorId,
        },
        ReturnValues: 'ALL_NEW',
      }),
      'putChannel',
    );
    if (!written) throw versionConflict('putChannel');
    cached = undefined;
    return platformView(written.Attributes);
  };

  // Changes single fields of what is stored for the channel and resolves to
  // the platform settings after the write, or to `undefined` when nothing is
  // stored for the channel: there is nothing to change then, and nothing is
  // written.
  const updateChannelSettings = async (channelId, fields, { actorId }) => {
    const names = channelNames(channelId);
    if (!isMap(fields) || Object.keys(fields).length === 0) {
      throw invalid('channel', missingOr(fields, 'invalid_type'));
    }
    const values = {
      ...KNOWN_VERSION.values,
      ':updatedAt': clock(),
      ':updatedBy': actorId,
    };
    const assignments = Object.entries(fields).map(([field, value], index) => {
      names[`#field${index}`] = field;
      values[`:field${index}`] = value;
      return `#channels.#channel.#field${index} = :field${index}`;
    });
    const written = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: PLATFORM_KEY,
        UpdateExpression: `SET ${assignments.join(', ')}, #updatedAt = :updatedAt, #updatedBy = :updatedBy`,
        ConditionExpression:
          '#recordVersion = :recordVersion AND attribute_exists(#channels.#channel)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
      'updateChannel',
    );
    if (!written) return undefined;
    cached = undefined;
    return platformView(written.Attributes);
  };

  // ─── A person ───

  // Resolves to `{ types, channels }`: every registered type with what is in
  // force for the person (`enabled`, and `channels`, the IDs the person is
  // reached on while the type is enabled), and every registered channel with
  // its state.
  const getUserSettings = async (userId) => {
    const [user, platform] = await Promise.all([
      read(userKey(userId), 'getUser'),
      read(PLATFORM_KEY, 'getUser'),
    ]);
    return userView(user, platform);
  };

  // `{ types: { <type ID>: { enabled, channels? } } }`. A type that is not
  // named, and the channels of a type that names none, fall back to what is in
  // force by default. `channels` lists the channels the person chose among the
  // configured ones. It is stored as a choice about each of those and about no
  // other: a channel that is configured later was not part of it.
  const validUserTypes = (input, configured) => {
    onlyFields(input, 'settings', ['types']);
    if (!isMap(input.types)) throw invalid('types', missingOr(input.types, 'invalid_type'));
    const valid = {};
    for (const [id, choice] of Object.entries(input.types)) {
      if (!types.get(id)) throw invalid('types', 'unknown_type');
      onlyFields(choice, 'types', ['enabled', 'channels']);
      if (typeof choice.enabled !== 'boolean') {
        throw invalid('enabled', missingOr(choice.enabled, 'invalid_type'));
      }
      valid[id] = { enabled: choice.enabled };
      if (choice.channels === undefined || choice.channels === null) continue;
      if (!Array.isArray(choice.channels)) throw invalid('channels', 'invalid_type');
      for (const channel of choice.channels) {
        if (typeof channel !== 'string' || !channels.get(channel)?.personalDelivery) {
          throw invalid('channels', 'unknown_channel');
        }
        if (!configured.has(channel)) throw invalid('channels', 'not_configured');
      }
      valid[id].channels = Object.fromEntries(
        [...configured].map((channel) => [channel, choice.channels.includes(channel)]),
      );
    }
    return valid;
  };

  // Replaces what the person has chosen and resolves to their settings after
  // the write. A type or a channel that is not registered, and a channel the
  // platform has not configured, are rejected and nothing is stored.
  const putUserSettings = async (userId, input) => {
    const [user, platform] = await Promise.all([
      read(userKey(userId), 'putUser'),
      read(PLATFORM_KEY, 'putUser'),
    ]);
    const configured = configuredIn(channelViews(platform, true, user));
    const chosen = validUserTypes(input, configured);
    // Saving other choices while a channel that needs a linked account is
    // unavailable must not erase what was chosen for it. Unlinking, a
    // platform disconnect and a replaced Slack app or Teams bot retain
    // preferences.
    for (const channelId of Object.keys(LINKED_ACCOUNTS)) {
      const channel = channels.get(channelId);
      if (channel && !configured.has(channelId)) keepSavedChoices(chosen, user, channel);
    }
    const written = await send(
      new UpdateCommand({
        TableName: tableName,
        Key: userKey(userId),
        UpdateExpression: 'SET #types = :types, #recordVersion = :recordVersion, #updatedAt = :now',
        ConditionExpression: KNOWN_VERSION.ConditionExpression,
        ExpressionAttributeNames: {
          ...KNOWN_VERSION.names,
          '#types': 'types',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ...KNOWN_VERSION.values,
          ':types': chosen,
          ':now': clock(),
        },
        ReturnValues: 'ALL_NEW',
      }),
      'putUser',
    );
    if (!written) throw versionConflict('putUser');
    return userView(written.Attributes, platform);
  };

  // The IDs of the channels a notification of this type is delivered on for
  // this person: none while the person has the type disabled, and none for a
  // type that is not registered. The delivery of notifications reads this; the
  // settings a person sees come from the same rule and from the same two
  // reads. The platform item is read for every decision, not taken from the
  // one kept for the retention period: a channel that is no longer configured
  // gets no further notification, as the settings already say.
  const getDeliveryChannels = async ({ userId, eventType }) => {
    if (!types.get(eventType)) return [];
    const [user, platform] = await Promise.all([
      read(userKey(userId), 'getDeliveryChannels'),
      read(PLATFORM_KEY, 'getDeliveryChannels'),
    ]);
    const type = userView(user, platform).types.find(({ id }) => id === eventType);
    return type.enabled ? type.channels : [];
  };

  // The stored items of these people that this code can read, by user ID.
  const readUsers = async (userIds, operation) => {
    const stored = new Map();
    for (let start = 0; start < userIds.length; start += BATCH_READ_KEYS) {
      let Keys = userIds.slice(start, start + BATCH_READ_KEYS).map(userKey);
      for (let attempt = 0; Keys.length > 0; attempt += 1) {
        if (attempt === BATCH_READ_ATTEMPTS) {
          throw storageFailure(operation, new Error('The table did not answer every key'));
        }
        const { Responses, UnprocessedKeys } = await send(
          new BatchGetCommand({
            RequestItems: { [tableName]: { Keys, ConsistentRead: true } },
          }),
          operation,
        );
        for (const item of Responses?.[tableName] ?? []) {
          if (item.recordVersion === NOTIFICATION_SETTINGS_RECORD_VERSION) {
            stored.set(item.pk.slice(USER_KEY_PREFIX.length), item);
          }
        }
        Keys = UnprocessedKeys?.[tableName]?.Keys ?? [];
      }
    }
    return stored;
  };

  // The people of `userIds` who get a notification of this type: everybody
  // who has not switched it off, in the order given. Nobody for a type that is
  // not registered. The writer of the notification store asks this before it
  // writes a record; the settings a person sees come from the same rule.
  const enabledRecipients = async ({ userIds, eventType }) => {
    const type = types.get(eventType);
    if (!type) return [];
    const people = [...new Set(userIds)];
    const stored = await readUsers(people, 'enabledRecipients');
    return people.filter((userId) => {
      const enabled = stored.get(userId)?.types?.[eventType]?.enabled;
      return typeof enabled === 'boolean' ? enabled : type.defaultEnabled;
    });
  };

  // Removes everything that is stored for the person, of any record version:
  // what they chose, and their devices. Safe to repeat.
  const deleteUserSettings = async (userId) => {
    const partition = notificationUserPartition(userId);
    let ExclusiveStartKey;
    do {
      const page = await send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: '#pk = :pk',
          ProjectionExpression: '#pk, #sk',
          ExpressionAttributeNames: {
            '#pk': NOTIFICATION_SETTINGS_PARTITION_KEY,
            '#sk': NOTIFICATION_SETTINGS_SORT_KEY,
          },
          ExpressionAttributeValues: { ':pk': partition },
          ConsistentRead: true,
          ExclusiveStartKey,
        }),
        'deleteUser',
      );
      await Promise.all(
        (page.Items ?? []).map((Key) =>
          send(new DeleteCommand({ TableName: tableName, Key }), 'deleteUser'),
        ),
      );
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  };

  // ─── A space ───

  const spaceView = (space, platform) => ({
    types: spaceNotificationTypes.map(({ id, label, description }) => ({
      id,
      label,
      description,
      enabled: space?.types?.[id]?.enabled === true,
      // Retain selections while a provider is unavailable. Delivery checks
      // both the current provider state and the space destination below.
      channels: Array.isArray(space?.types?.[id]?.channels)
        ? space.types[id].channels.filter((channel) => channels.get(channel)?.spaceDestination)
        : spaceChannels
            .filter(({ defaultSelected }) => defaultSelected)
            .map(({ id: channelId }) => channelId),
    })),
    channels: spaceChannels
      .filter((channel) => stateOf(platform?.channels?.[channel.id], channel) === CONFIGURED)
      .map((channel) => ({
        id: channel.id,
        label: channel.label,
        description: channel.description,
        state: CONFIGURED,
        destination: channel.spaceDestination,
        channelId: validDestination(channel, space?.[spaceDestinationKey(channel.id)])
          ? space[spaceDestinationKey(channel.id)]
          : '',
      })),
  });

  const getSpaceSettings = async (spaceId) => {
    const [space, platform] = await Promise.all([
      read(spaceKey(spaceId), 'getSpace'),
      read(PLATFORM_KEY, 'getSpace'),
    ]);
    return spaceView(space, platform);
  };

  const putSpaceSettings = async (spaceId, input, { actorId }) => {
    onlyFields(input, 'settings', ['types', 'channels']);
    if (input.types === undefined && input.channels === undefined) {
      throw invalid('settings', 'required');
    }
    const sections = {};
    if (input.types !== undefined) {
      onlyFields(
        input.types,
        'types',
        spaceNotificationTypes.map(({ id }) => id),
      );
      sections.types = {};
      for (const [id, choice] of Object.entries(input.types)) {
        onlyFields(choice, 'types', ['enabled', 'channels']);
        if (typeof choice.enabled !== 'boolean') {
          throw invalid('enabled', missingOr(choice.enabled, 'invalid_type'));
        }
        sections.types[id] = { enabled: choice.enabled };
        if (choice.channels !== undefined) {
          if (!Array.isArray(choice.channels)) throw invalid('channels', 'invalid_type');
          if (choice.channels.some((channel) => !channels.get(channel)?.spaceDestination)) {
            throw invalid('channels', 'unknown_channel');
          }
          sections.types[id].channels = [...new Set(choice.channels)];
        }
      }
    }
    if (input.channels !== undefined) {
      onlyFields(
        input.channels,
        'channels',
        spaceChannels.map(({ id }) => id),
      );
      if (Object.keys(input.channels).length === 0) throw invalid('channels', 'required');
      for (const [id, destination] of Object.entries(input.channels)) {
        onlyFields(destination, id, ['channelId']);
        const { channelId } = destination;
        if (channelId !== '' && !validDestination(channels.get(id), channelId)) {
          throw invalid('channelId', 'invalid_channel_id');
        }
        sections[spaceDestinationKey(id)] = channelId;
      }
    }
    const platform = await read(PLATFORM_KEY, 'putSpace');
    // Owners cannot configure an integration, or claim that it is configured,
    // by saving space preferences.
    const configured = spaceChannels
      .filter((channel) => stateOf(platform?.channels?.[channel.id], channel) === CONFIGURED)
      .map(({ id }) => id);
    const destinationIds = Object.keys(input.channels ?? {});
    if (!configured.length || destinationIds.some((id) => !configured.includes(id))) {
      throw invalid('channels', 'not_configured');
    }
    if (!accessTable) throw invalid('accessTable', 'required');
    if (!actorId) throw invalid('actorId', 'required');
    // Each card saves its section without overwriting the other card, including
    // when another Owner changes the destination while preferences are saved.
    const names = { ...KNOWN_VERSION.names, '#updatedAt': 'updatedAt', '#updatedBy': 'updatedBy' };
    const values = { ...KNOWN_VERSION.values, ':updatedAt': clock(), ':updatedBy': actorId };
    const updates = [
      '#recordVersion = :recordVersion',
      '#updatedAt = :updatedAt',
      '#updatedBy = :updatedBy',
    ];
    for (const [index, [section, value]] of Object.entries(sections).entries()) {
      names[`#section${index}`] = section;
      values[`:section${index}`] = value;
      updates.push(`#section${index} = :section${index}`);
    }
    // Provider state is checked before saving and again at delivery time.
    // A disconnect racing this save keeps the choices but prevents delivery.
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: accessTable,
                Key: membershipKey(spaceId, actorId),
                ConditionExpression: 'membershipRole = :owner',
                ExpressionAttributeValues: { ':owner': 'owner' },
              },
            },
            {
              Update: {
                TableName: tableName,
                Key: spaceKey(spaceId),
                UpdateExpression: `SET ${updates.join(', ')}`,
                ConditionExpression: KNOWN_VERSION.ConditionExpression,
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: values,
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (error?.name === 'TransactionCanceledException') {
        if (error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
          throw new NotificationSettingsError(
            NOTIFICATION_SETTINGS_FORBIDDEN,
            'Only Space Owners can change notification settings',
          );
        }
        if (error.CancellationReasons?.[1]?.Code === 'ConditionalCheckFailed') {
          throw versionConflict('putSpace');
        }
        if (error.CancellationReasons?.some(({ Code }) => Code === 'TransactionConflict')) {
          throw writeConflict('putSpace');
        }
      }
      throw storageFailure('putSpace', error);
    }
    // Read failures after a committed transaction must not report the write
    // as failed. Callers refresh their view separately after the save.
    return { saved: true };
  };

  // Shared posts are independent of people's preferences and assigned roles.
  // Read the platform on every decision so disconnecting a provider stops delivery.
  const getSpaceDeliveryDestinations = async ({ spaceId, eventType }) => {
    if (!spaceNotificationTypes.some(({ id }) => id === eventType)) return [];
    const settings = await getSpaceSettings(spaceId);
    const type = settings.types.find(({ id }) => id === eventType);
    if (!type.enabled) return [];
    return settings.channels
      .filter(
        ({ id, state, channelId }) =>
          type.channels.includes(id) && state === CONFIGURED && channelId,
      )
      .map(({ id, channelId }) => ({ channel: id, channelId }));
  };

  return {
    getPlatformSettings,
    putPlatformSettings,
    retentionDays,
    getChannelSettings,
    putChannelSettings,
    updateChannelSettings,
    getUserSettings,
    putUserSettings,
    getDeliveryChannels,
    enabledRecipients,
    deleteUserSettings,
    getSpaceSettings,
    putSpaceSettings,
    getSpaceDeliveryDestinations,
  };
};
