import { createHash, randomUUID } from 'node:crypto';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, PutSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SlackSettingsError, changed, invalid } from './slack-client.js';

const KEY = { pk: 'platform', sk: 'settings' };
const hash = (value) => createHash('sha256').update(value).digest('hex');

// Every update replaces only Slack's map, guarded by its revision. Retention
// and other channels can change independently. No credential value enters DDB.
export const createSlackStore = ({
  ddb,
  secrets,
  tableName,
  appSecretId,
  tokenSecretId,
  clock = Date.now,
}) => {
  const conditional = async (command, conflict = changed) => {
    try {
      return await ddb.send(command);
    } catch (error) {
      if (['ConditionalCheckFailedException', 'TransactionConflictException'].includes(error?.name))
        throw conflict();
      throw error;
    }
  };
  const read = async () => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: tableName, Key: KEY, ConsistentRead: true }),
    );
    if (Item && Item.recordVersion !== 1) throw changed();
    return Item?.channels?.slack ?? { revision: 0, state: 'not_configured' };
  };
  const save = async (
    previous,
    next,
    actorId,
    { bumpRevision = true, interruptRefresh = false } = {},
  ) => {
    // DynamoDB cannot set a child of a map that does not exist. Initialization
    // is idempotent and never overwrites another channel or an unknown version.
    await conditional(
      new UpdateCommand({
        TableName: tableName,
        Key: KEY,
        UpdateExpression: 'SET #channels = if_not_exists(#channels, :empty), #version = :version',
        ConditionExpression: 'attribute_not_exists(pk) OR #version = :version',
        ExpressionAttributeNames: { '#channels': 'channels', '#version': 'recordVersion' },
        ExpressionAttributeValues: { ':empty': {}, ':version': 1 },
      }),
    );
    const stored = {
      ...next,
      revision: previous.revision + Number(bumpRevision),
      updatedAt: clock(),
      updatedBy: actorId,
    };
    const conditions = [
      '#version = :version',
      previous.revision === 0
        ? 'attribute_not_exists(#channels.#slack.#revision)'
        : '#channels.#slack.#revision = :revision',
    ];
    if (previous.connection) conditions.push('#channels.#slack.#connection.#secret = :secret');
    if (!interruptRefresh)
      conditions.push(
        previous.refresh
          ? '#channels.#slack.#refresh.#owner = :owner'
          : 'attribute_not_exists(#channels.#slack.#refresh)',
      );
    await conditional(
      new UpdateCommand({
        TableName: tableName,
        Key: KEY,
        UpdateExpression: 'SET #channels.#slack = :next',
        ConditionExpression: conditions.join(' AND '),
        ExpressionAttributeNames: {
          '#channels': 'channels',
          '#slack': 'slack',
          '#version': 'recordVersion',
          '#revision': 'revision',
          ...(previous.connection
            ? { '#connection': 'connection', '#secret': 'secretVersion' }
            : {}),
          ...(!interruptRefresh
            ? { '#refresh': 'refresh', ...(previous.refresh ? { '#owner': 'owner' } : {}) }
            : {}),
        },
        ExpressionAttributeValues: {
          ':version': 1,
          ':next': stored,
          ...(previous.revision === 0 ? {} : { ':revision': previous.revision }),
          ...(previous.connection ? { ':secret': previous.connection.secretVersion } : {}),
          ...(!interruptRefresh && previous.refresh ? { ':owner': previous.refresh.owner } : {}),
        },
      }),
    );
    return stored;
  };
  const secretId = (kind) => (kind === 'app' ? appSecretId : tokenSecretId);
  return {
    read,
    save,
    async writeSecret(kind, value, id = randomUUID()) {
      await secrets.send(
        new PutSecretValueCommand({
          SecretId: secretId(kind),
          ClientRequestToken: id,
          SecretString: JSON.stringify(value),
        }),
      );
      return id;
    },
    async readSecret(kind, version) {
      const result = await secrets.send(
        new GetSecretValueCommand({ SecretId: secretId(kind), VersionId: version }),
      );
      // Do not let a JSON parser include credential contents in an error.
      try {
        return JSON.parse(result.SecretString);
      } catch {
        throw invalid('Stored Slack credentials could not be read. Reconfigure Slack.');
      }
    },
    async createAttempt(state, attempt) {
      await conditional(
        new PutCommand({
          TableName: tableName,
          Item: { pk: `slack-oauth#${hash(state)}`, sk: 'attempt', ...attempt },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    },
    async claimAttempt(state, actorId) {
      const result = await conditional(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: `slack-oauth#${hash(state)}`, sk: 'attempt' },
          UpdateExpression: 'SET usedAt = :now',
          ConditionExpression:
            'actorId = :actor AND expiresAt > :expires AND attribute_not_exists(usedAt)',
          ExpressionAttributeValues: {
            ':actor': actorId,
            ':now': clock(),
            ':expires': Math.floor(clock() / 1000),
          },
          ReturnValues: 'ALL_NEW',
        }),
        () =>
          new SlackSettingsError(
            409,
            'SLACK_AUTHORIZATION_INVALID',
            'This Slack authorization is no longer valid. Start Add to Slack again from Platform Admin.',
          ),
      );
      return result.Attributes;
    },
  };
};
