import { createHash, randomUUID } from 'node:crypto';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_SETTINGS_RECORD_VERSION as RECORD_VERSION,
  userNotificationSettingsKey,
} from '../shared/notification-settings.js';
import { TeamsSettingsError, changed } from '../shared/teams/client.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const expired = () =>
  new TeamsSettingsError(
    409,
    'TEAMS_ACCOUNT_AUTHORIZATION_INVALID',
    'This Microsoft sign-in is no longer valid. Connect Microsoft Teams again from Account settings.',
  );
const isConflict = (error) =>
  ['ConditionalCheckFailedException', 'TransactionConflictException'].includes(error?.name);

// The Microsoft account of a person and one pending sign-in share the
// person's settings item, next to the Slack account, as in
// ./slack-account-store.js. Preferences update only `types`; user deletion
// removes the whole item. `teamsLinkVersion` changes with every new sign-in
// and every unlink, so a sign-in that was started earlier cannot link.
export const createTeamsAccountStore = ({ ddb, tableName, clock = Date.now }) => {
  const update = async (userId, input, conflict = changed) => {
    try {
      return await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: userNotificationSettingsKey(userId),
          ...input,
        }),
      );
    } catch (error) {
      if (isConflict(error)) throw conflict();
      throw error;
    }
  };
  return {
    async read(userId) {
      const { Item } = await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: userNotificationSettingsKey(userId),
          ConsistentRead: true,
        }),
      );
      if (Item && Item.recordVersion !== RECORD_VERSION) throw changed();
      return Item;
    },
    async begin(userId, state, attempt) {
      const version = randomUUID();
      await update(userId, {
        UpdateExpression:
          'SET recordVersion = :recordVersion, teamsLinkVersion = :version, teamsAuthorization = :attempt',
        ConditionExpression: 'attribute_not_exists(pk) OR recordVersion = :recordVersion',
        ExpressionAttributeValues: {
          ':recordVersion': RECORD_VERSION,
          ':version': version,
          ':attempt': { ...attempt, stateHash: hash(state), version },
        },
      });
    },
    // Removes the pending sign-in whatever happens next: a state is used once.
    async claim(userId, state) {
      const { Attributes } = await update(
        userId,
        {
          UpdateExpression: 'REMOVE teamsAuthorization',
          ConditionExpression:
            'recordVersion = :recordVersion AND teamsAuthorization.stateHash = :hash AND teamsAuthorization.expiresAt > :now',
          ExpressionAttributeValues: {
            ':recordVersion': RECORD_VERSION,
            ':hash': hash(state),
            ':now': clock(),
          },
          ReturnValues: 'ALL_OLD',
        },
        expired,
      );
      return Attributes.teamsAuthorization;
    },
    async link(userId, version, account) {
      await update(
        userId,
        {
          UpdateExpression: 'SET teamsAccount = :account',
          ConditionExpression: 'recordVersion = :recordVersion AND teamsLinkVersion = :version',
          ExpressionAttributeValues: {
            ':recordVersion': RECORD_VERSION,
            ':version': version,
            ':account': account,
          },
        },
        expired,
      );
    },
    async unlink(userId) {
      await update(userId, {
        UpdateExpression:
          'SET recordVersion = :recordVersion, teamsLinkVersion = :version REMOVE teamsAccount, teamsAuthorization',
        ConditionExpression: 'attribute_not_exists(pk) OR recordVersion = :recordVersion',
        ExpressionAttributeValues: { ':recordVersion': RECORD_VERSION, ':version': randomUUID() },
      });
    },
  };
};
