import { createHash, randomUUID } from 'node:crypto';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { userNotificationSettingsKey } from '../shared/notification-settings.js';
import { SlackSettingsError, changed } from '../shared/slack/client.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const expired = () =>
  new SlackSettingsError(
    409,
    'SLACK_ACCOUNT_AUTHORIZATION_INVALID',
    'This Slack authorization is no longer valid. Sign in with Slack again from Account settings.',
  );

// The link and one pending authorization share the person's settings item.
// Preferences update only `types`; user deletion removes the whole item.
export const createSlackAccountStore = ({ ddb, tableName, clock = Date.now }) => {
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
      if (['ConditionalCheckFailedException', 'TransactionConflictException'].includes(error?.name))
        throw conflict();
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
      if (Item && Item.recordVersion !== 1) throw changed();
      return Item;
    },
    async begin(userId, state, attempt) {
      const version = randomUUID();
      await update(userId, {
        UpdateExpression:
          'SET recordVersion = :recordVersion, slackLinkVersion = :version, slackAuthorization = :attempt',
        ConditionExpression: 'attribute_not_exists(pk) OR recordVersion = :recordVersion',
        ExpressionAttributeValues: {
          ':recordVersion': 1,
          ':version': version,
          ':attempt': { ...attempt, stateHash: hash(state), version },
        },
      });
    },
    async claim(userId, state) {
      const { Attributes } = await update(
        userId,
        {
          UpdateExpression: 'REMOVE slackAuthorization',
          ConditionExpression:
            'recordVersion = :recordVersion AND slackAuthorization.stateHash = :hash AND slackAuthorization.expiresAt > :now',
          ExpressionAttributeValues: {
            ':recordVersion': 1,
            ':hash': hash(state),
            ':now': clock(),
          },
          ReturnValues: 'ALL_OLD',
        },
        expired,
      );
      return Attributes.slackAuthorization;
    },
    async link(userId, version, account) {
      await update(
        userId,
        {
          UpdateExpression: 'SET slackAccount = :account',
          ConditionExpression: 'recordVersion = :recordVersion AND slackLinkVersion = :version',
          ExpressionAttributeValues: {
            ':recordVersion': 1,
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
          'SET recordVersion = :recordVersion, slackLinkVersion = :version REMOVE slackAccount, slackAuthorization',
        ConditionExpression: 'attribute_not_exists(pk) OR recordVersion = :recordVersion',
        ExpressionAttributeValues: { ':recordVersion': 1, ':version': randomUUID() },
      });
    },
  };
};
