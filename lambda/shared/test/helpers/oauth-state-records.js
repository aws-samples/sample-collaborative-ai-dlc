// Test helper: the one-use state records of lambda/shared/oauth-state-store.js on a
// mocked DynamoDB document client. The two conditional writes behave as the table's
// do, so a handler test can follow a state from the authorize URL to the callback and
// present it again; every other put or delete resolves as an unconfigured mock does.
//   const records = keepOAuthStateRecords(ddbMock);   // after ddbMock.reset()
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

const isStateRecord = (key) => String(key?.userId).startsWith('oauth-state#');
const recordId = ({ userId, providerInstance }) => `${userId}/${providerInstance}`;
const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

/**
 * @param {{ on: Function }} ddbMock - mockClient(DynamoDBDocumentClient)
 * @returns {Set<string>} the records that exist at the moment
 */
export const keepOAuthStateRecords = (ddbMock) => {
  const records = new Set();
  ddbMock.on(PutCommand).callsFake(async ({ Item, ConditionExpression }) => {
    if (!isStateRecord(Item)) return {};
    if (ConditionExpression && records.has(recordId(Item))) throw conditionFailed();
    records.add(recordId(Item));
    return {};
  });
  ddbMock.on(DeleteCommand).callsFake(async ({ Key, ConditionExpression }) => {
    if (!isStateRecord(Key)) return {};
    const existed = records.delete(recordId(Key));
    if (ConditionExpression && !existed) throw conditionFailed();
    return {};
  });
  return records;
};
