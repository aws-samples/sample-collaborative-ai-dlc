// Notification settings: what the platform and each person have chosen, on the
// notification settings table, and the values in force where nothing is
// stored. It is a library and writes no log line. The Notification Settings
// service serves it to the application (lambda/notification-settings), the
// writer of the notification store takes the retention period and the people
// who have a type enabled from it (lambda/shared/notification-ingest.js), the
// delivery of a new record takes the channels of its recipient from it
// (lambda/notification-delivery), and the deletion of a user removes that
// person's item (lambda/shared/user-deletion.js).
//
// Two kinds of item, both with the sort key `settings`:
//   platform        the retention period of the notification store, and the
//                   state of each channel
//   user#<userId>   for each notification type: enabled or not, and the
//                   channels the person chose
// A further level (a space) and further items of a person (their devices) get
// partition and sort key values of their own.
//
// A type a person has switched off gives that person no notification at all:
// no record in the inbox and nothing on a channel. A type that is enabled is
// in the inbox, and on the channels the person chose. Settings never add a
// recipient: who is to be notified is the decision of the producer.
//
// What is in force where nothing is stored:
//   retention period  NOTIFICATION_RETENTION_DEFAULT_DAYS
//   channel           the state its definition says (`defaultState`)
//   type              enabled as its definition says (`defaultEnabled`)
//   channels of a type  the configured channels whose definition says
//                     `defaultSelected`
// An item of a record version this code does not know counts as not stored,
// and is never overwritten.
//
// Requests per call:
//   platform settings      1 read
//   set platform settings  1 conditional write
//   user settings          2 reads at the same time
//   set user settings      1 read, 1 conditional write
//   delivery channels      2 reads at the same time
//   enabled recipients     1 batch read per 100 people
//   retention period       none while the platform item read last is younger
//                          than NOTIFICATION_PLATFORM_CACHE_MS, else 1 read
//   delete user settings   1 delete
import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_CHANNEL_STATES,
  notificationChannels,
  notificationTypes,
} from './notification-registry.js';
import {
  NOTIFICATION_RETENTION_DEFAULT_DAYS,
  NOTIFICATION_RETENTION_MAX_DAYS,
  NOTIFICATION_RETENTION_MIN_DAYS,
  isMap,
  isNotificationRetentionDays,
} from './notification-store-record.js';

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
export const NOTIFICATION_SETTINGS_STORAGE_FAILURE = 'NOTIFICATION_SETTINGS_STORAGE_FAILURE';

// The keys of one batch read, and the number of times a batch read asks again
// for the keys the table did not answer.
const BATCH_READ_KEYS = 100;
const BATCH_READ_ATTEMPTS = 5;

const SETTINGS_SORT_KEY = 'settings';
const PLATFORM_KEY = Object.freeze({ pk: 'platform', sk: SETTINGS_SORT_KEY });
const USER_KEY_PREFIX = 'user#';

const { CONFIGURED, ERROR, NOT_CONFIGURED } = NOTIFICATION_CHANNEL_STATES;

// `code` tells the three kinds of error apart. A message is fixed text plus a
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

const invalid = (field, reason) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_VALIDATION_ERROR,
    `Notification settings validation failed: ${field} ${reason}`,
    { field, reason },
  );

const storageFailure = (operation, cause) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_STORAGE_FAILURE,
    `Notification settings storage failure during ${operation}`,
    { operation, cause },
  );

const versionConflict = (operation) =>
  new NotificationSettingsError(
    NOTIFICATION_SETTINGS_VERSION_CONFLICT,
    `Notification settings of an unknown record version were not overwritten during ${operation}`,
    { operation },
  );

const missingOr = (value, reason) => (value === undefined || value === null ? 'required' : reason);

const userKey = (userId) => {
  if (typeof userId !== 'string' || userId === '') {
    throw invalid('userId', missingOr(userId, 'invalid_type'));
  }
  return { pk: `${USER_KEY_PREFIX}${userId}`, sk: SETTINGS_SORT_KEY };
};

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

// `types` and `channels` are the registries the settings are about; the
// registered ones unless a test supplies its own.
export const createNotificationSettings = (options = {}) => {
  const {
    ddb,
    tableName = process.env.NOTIFICATION_SETTINGS_TABLE,
    types = notificationTypes,
    channels = notificationChannels,
    clock = () => Date.now(),
  } = options;
  if (!ddb) throw invalid('ddb', 'required');
  if (!tableName) throw invalid('tableName', 'required');

  // Sends one request. Resolves to `undefined` when the condition of a write
  // refused it; a refused write stores nothing.
  const send = async (command, operation) => {
    try {
      return await ddb.send(command);
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return undefined;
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
  // ago, for the retention period only: the state of a channel is always read
  // from the table. Callers that start while a read is under way share it. A
  // failed read is not kept.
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

  const channelViews = (platform, personal = false) =>
    channels.list
      .filter((channel) => !personal || channel.personalDelivery)
      .map((channel) => ({
        id: channel.id,
        label: channel.label,
        description: channel.description,
        state: stateOf(platform?.channels?.[channel.id], channel),
      }));

  const configuredIn = (views) =>
    new Set(views.filter(({ state }) => state === CONFIGURED).map(({ id }) => id));

  const platformView = (platform) => ({
    retentionDays: retentionOf(platform),
    retentionLimits: {
      minDays: NOTIFICATION_RETENTION_MIN_DAYS,
      maxDays: NOTIFICATION_RETENTION_MAX_DAYS,
      defaultDays: NOTIFICATION_RETENTION_DEFAULT_DAYS,
    },
    channels: channelViews(platform),
  });

  // A channel is in force for a type only while it is configured: a choice
  // stored earlier names it in vain. `channels` holds the choice also while
  // the type is disabled, so that enabling it again brings the choice back.
  const userView = (user, platform) => {
    const available = channelViews(platform, true);
    const configured = configuredIn(available);
    const selectedByDefault = channels.list
      .filter(({ id, defaultSelected }) => defaultSelected && configured.has(id))
      .map(({ id }) => id);
    return {
      types: types.list.map(({ id, label, description, defaultEnabled }) => {
        const stored = user?.types?.[id];
        return {
          id,
          label,
          description,
          enabled: typeof stored?.enabled === 'boolean' ? stored.enabled : defaultEnabled,
          channels: Array.isArray(stored?.channels)
            ? stored.channels.filter((channel) => configured.has(channel))
            : selectedByDefault,
        };
      }),
      channels: available,
    };
  };

  // ─── Platform ───

  // Resolves to `{ retentionDays, retentionLimits, channels }`, where
  // `channels` holds every registered channel with its state.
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
  // force by default.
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
      valid[id].channels = [...new Set(choice.channels)];
    }
    return valid;
  };

  // Replaces what the person has chosen and resolves to their settings after
  // the write. A type or a channel that is not registered, and a channel the
  // platform has not configured, are rejected and nothing is stored.
  const putUserSettings = async (userId, input) => {
    const platform = await read(PLATFORM_KEY, 'putUser');
    const chosen = validUserTypes(input, configuredIn(channelViews(platform, true)));
    const item = {
      ...userKey(userId),
      recordVersion: NOTIFICATION_SETTINGS_RECORD_VERSION,
      types: chosen,
      updatedAt: clock(),
    };
    const written = await send(
      new PutCommand({
        TableName: tableName,
        Item: item,
        ConditionExpression: KNOWN_VERSION.ConditionExpression,
        ExpressionAttributeNames: KNOWN_VERSION.names,
        ExpressionAttributeValues: KNOWN_VERSION.values,
      }),
      'putUser',
    );
    if (!written) throw versionConflict('putUser');
    return userView(item, platform);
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

  // Removes what is stored for the person, of any record version. Safe to
  // repeat.
  const deleteUserSettings = async (userId) => {
    await send(new DeleteCommand({ TableName: tableName, Key: userKey(userId) }), 'deleteUser');
  };

  return {
    getPlatformSettings,
    putPlatformSettings,
    retentionDays,
    getUserSettings,
    putUserSettings,
    getDeliveryChannels,
    enabledRecipients,
    deleteUserSettings,
  };
};
