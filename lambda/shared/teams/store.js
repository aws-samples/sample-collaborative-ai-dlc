import { randomUUID } from 'node:crypto';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetSecretValueCommand, PutSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { TeamsSettingsError, changed } from './client.js';

// The item of the platform settings, shared with the other channels.
const KEY = { pk: 'platform', sk: 'settings' };
const RECORD_VERSION = 1;

// Stored credentials that cannot be used fail the same way until they are
// saved again, so delivery marks the connection as failing (permanent).
const unusableCredentials = (message) =>
  new TeamsSettingsError(400, 'TEAMS_SETTINGS_INVALID', message, { permanent: true });

const isConflict = (error) =>
  ['ConditionalCheckFailedException', 'TransactionConflictException'].includes(error?.name);

// The Teams map of the platform item, guarded by its revision, and the bot
// credentials in their secret. Every update replaces only the Teams map, so
// retention and the other channels change independently. No credential value
// enters DynamoDB: the map names the secret version that holds them.
export const createTeamsStore = ({ ddb, secrets, tableName, appSecretId, clock = Date.now }) => {
  const conditional = async (command) => {
    try {
      return await ddb.send(command);
    } catch (error) {
      if (isConflict(error)) throw changed();
      throw error;
    }
  };

  const read = async () => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: tableName, Key: KEY, ConsistentRead: true }),
    );
    if (Item && Item.recordVersion !== RECORD_VERSION) throw changed();
    return Item?.channels?.teams ?? { revision: 0, state: 'not_configured' };
  };

  // DynamoDB cannot set a child of a map that does not exist. This is
  // idempotent and never overwrites another channel or an unknown version.
  const prepareChannels = () =>
    conditional(
      new UpdateCommand({
        TableName: tableName,
        Key: KEY,
        UpdateExpression: 'SET #channels = if_not_exists(#channels, :empty), #version = :version',
        ConditionExpression: 'attribute_not_exists(pk) OR #version = :version',
        ExpressionAttributeNames: { '#channels': 'channels', '#version': 'recordVersion' },
        ExpressionAttributeValues: { ':empty': {}, ':version': RECORD_VERSION },
      }),
    );

  // `bumpRevision: false` records a check: the admin's next save still
  // matches the revision they read.
  const save = async (previous, next, actorId, { bumpRevision = true } = {}) => {
    await prepareChannels();
    const stored = {
      ...next,
      revision: previous.revision + Number(bumpRevision),
      updatedAt: clock(),
      updatedBy: actorId,
    };
    const isFirst = previous.revision === 0;
    await conditional(
      new UpdateCommand({
        TableName: tableName,
        Key: KEY,
        UpdateExpression: 'SET #channels.#teams = :next',
        ConditionExpression: isFirst
          ? '#version = :version AND attribute_not_exists(#channels.#teams.#revision)'
          : '#version = :version AND #channels.#teams.#revision = :revision',
        ExpressionAttributeNames: {
          '#channels': 'channels',
          '#teams': 'teams',
          '#version': 'recordVersion',
          '#revision': 'revision',
        },
        ExpressionAttributeValues: {
          ':version': RECORD_VERSION,
          ':next': stored,
          ...(isFirst ? {} : { ':revision': previous.revision }),
        },
      }),
    );
    return stored;
  };

  return {
    read,
    save,
    async writeSecret(value) {
      const versionId = randomUUID();
      await secrets.send(
        new PutSecretValueCommand({
          SecretId: appSecretId,
          ClientRequestToken: versionId,
          SecretString: JSON.stringify(value),
        }),
      );
      return versionId;
    },
    async readSecret(versionId) {
      let result;
      try {
        result = await secrets.send(
          new GetSecretValueCommand({ SecretId: appSecretId, VersionId: versionId }),
        );
      } catch (error) {
        // The version is gone, for example after the secret was recreated:
        // only saving the credentials again helps.
        if (error?.name !== 'ResourceNotFoundException') throw error;
        throw unusableCredentials(
          'The stored Microsoft Teams credentials are gone. Save them again.',
        );
      }
      // Do not let a JSON parser include credential contents in an error.
      try {
        return JSON.parse(result.SecretString);
      } catch {
        throw unusableCredentials(
          'Stored Microsoft Teams credentials could not be read. Save them again.',
        );
      }
    },
  };
};
