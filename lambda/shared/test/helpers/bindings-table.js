// The source-control bindings table, kept in memory behind a mocked
// DynamoDBDocumentClient (aws-sdk-client-mock). It answers the commands
// source-control-bindings.js sends, so a test runs the real key, purpose and
// filter rules against rows that stay between calls, without DynamoDB Local.
//
// Only what the bindings module uses is understood: Get by key, Query by
// project or by credential (CredentialRefIndex), TransactWrite with Put and
// Delete, BatchWrite with Delete, and the Update of markBindingInvalid.
import {
  BatchWriteCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

const rowKey = ({ projectId, bindingKey }) => `${projectId}|${bindingKey}`;

// Install the table on `ddbMock` under `tableName`. `otherBatchWrite` gets a
// BatchWrite that is for another table, for a test file that fakes more than
// this one. Returns `{ rows, rowsOf, put, leaveUnprocessed }`.
//
// `leaveUnprocessed(pick, ...)` makes the next BatchWrite calls carry out only
// a part, as DynamoDB does when it throttles: each `pick` is for one call,
// gets its requests and returns those that are not carried out. They come back
// as `UnprocessedItems`, and the call still succeeds.
export const installBindingsTable = (ddbMock, tableName, { otherBatchWrite } = {}) => {
  const rows = new Map();
  const table = { TableName: tableName };
  const unprocessed = [];

  ddbMock.on(GetCommand, table).callsFake(({ Key }) => ({ Item: rows.get(rowKey(Key)) }));
  ddbMock.on(QueryCommand, table).callsFake((input) => {
    const values = input.ExpressionAttributeValues;
    const matches = input.IndexName
      ? (row) => row.credentialRef === values[':credentialRef']
      : (row) => row.projectId === values[':projectId'];
    return { Items: [...rows.values()].filter(matches) };
  });
  ddbMock.on(TransactWriteCommand).callsFake(({ TransactItems }) => {
    // All or none: nothing is written when one action is for another table.
    const actions = TransactItems.map((action) => action.Put ?? action.Delete);
    if (actions.some((action) => action.TableName !== tableName)) {
      throw new Error('TransactWrite for a table this fake does not hold');
    }
    for (const { Put, Delete } of TransactItems) {
      if (Put) rows.set(rowKey(Put.Item), Put.Item);
      else rows.delete(rowKey(Delete.Key));
    }
    return {};
  });
  ddbMock.on(BatchWriteCommand).callsFake((input) => {
    const requests = input.RequestItems[tableName];
    if (!requests) return otherBatchWrite ? otherBatchWrite(input) : {};
    const left = unprocessed.shift()?.(requests) ?? [];
    for (const request of requests) {
      if (!left.includes(request)) rows.delete(rowKey(request.DeleteRequest.Key));
    }
    // DynamoDB answers with an empty map when it carried out every request.
    return { UnprocessedItems: left.length ? { [tableName]: left } : {} };
  });
  ddbMock.on(UpdateCommand, table).callsFake(({ Key, ExpressionAttributeValues: values }) => {
    const row = rows.get(rowKey(Key));
    if (row) {
      Object.assign(row, {
        status: values[':invalid'],
        invalidReason: values[':reason'],
        invalidatedAt: values[':now'],
        invalidatedBy: values[':actor'],
        updatedAt: values[':now'],
        updatedBy: values[':actor'],
      });
    }
    return {};
  });

  return {
    rows,
    rowsOf: (projectId) => [...rows.values()].filter((row) => row.projectId === projectId),
    put: (row) => rows.set(rowKey(row), row),
    leaveUnprocessed: (...picks) => unprocessed.push(...picks),
  };
};
