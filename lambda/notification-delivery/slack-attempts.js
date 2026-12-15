import { UpdateCommand } from '@aws-sdk/lib-dynamodb';

// Reserve the attempt before sending. Slack cannot atomically accept a post
// with a DynamoDB write. An interrupted or uncertain attempt stays failed
// rather than posting again when the stream replays it.
// Both writes belong to this occurrence only: a newer reply must remain free
// to send, and a deleted notification must never be recreated.
export const createSlackAttempts = ({ ddb, tableName, clock = Date.now }) => {
  const update = async (record, sent) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { recipientKey: record.recipientKey, notificationId: record.notificationId },
          UpdateExpression: 'SET #delivery.#slack = :outcome',
          ConditionExpression: [
            'recordVersion = :version',
            'expiresAt > :now',
            'createdAt = :created',
            record.occurrenceId === undefined
              ? 'attribute_not_exists(occurrenceId)'
              : 'occurrenceId = :occurrence',
            ...(!sent ? ['attribute_not_exists(#delivery.#slack)'] : []),
          ].join(' AND '),
          ExpressionAttributeNames: { '#delivery': 'delivery', '#slack': 'slack' },
          ExpressionAttributeValues: {
            ':version': 1,
            ':now': clock(),
            ':created': record.createdAt,
            ':outcome': { status: sent ? 'sent' : 'failed', updatedAt: clock() },
            ...(record.occurrenceId === undefined ? {} : { ':occurrence': record.occurrenceId }),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };
  return { claim: (record) => update(record, false), sent: (record) => update(record, true) };
};
