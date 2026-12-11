// DynamoDB Local fixture for the notification store: a table with the key of
// the deployed `notifications` table (`userId` text, `timestamp` number, see
// terraform/modules/data/dynamodb/main.tf), a client wrapper that records every
// request the store sends, and helpers to read and write raw items that the
// store itself would never write.
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';

export const client = new DynamoDBClient({
  endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
  region: 'us-east-1',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
});

// No marshalling option: the store must leave absent attributes out itself.
export const ddb = DynamoDBDocumentClient.from(client);

const tables = [];

export const requireDynamoDbLocal = () => {
  if (!process.env.DYNAMODB_LOCAL_ENDPOINT) throw new Error('DynamoDB Local is required');
};

export const createNotificationTable = async (prefix = 'notification-store') => {
  const TableName = `${prefix}-${randomUUID()}`;
  await client.send(
    new CreateTableCommand({
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'userId', KeyType: 'HASH' },
        { AttributeName: 'timestamp', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: 'userId', AttributeType: 'S' },
        { AttributeName: 'timestamp', AttributeType: 'N' },
      ],
    }),
  );
  tables.push(TableName);
  return TableName;
};

export const cleanup = async () => {
  await Promise.all(
    tables.splice(0).map((TableName) => client.send(new DeleteTableCommand({ TableName }))),
  );
  client.destroy();
};

// A client for the store under test. `requests` holds the command name of
// every request in the order it was sent.
export const countingClient = () => {
  const requests = [];
  return {
    requests,
    send: (command) => {
      requests.push(command.constructor.name);
      return ddb.send(command);
    },
    reset: () => {
      requests.length = 0;
    },
  };
};

export const getRawItem = async (TableName, Key) =>
  (await ddb.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item;

export const putRawItem = (TableName, Item) => ddb.send(new PutCommand({ TableName, Item }));

export const deleteRawItem = (TableName, Key) => ddb.send(new DeleteCommand({ TableName, Key }));

const allPages = async (command, input) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(new command({ ...input, ConsistentRead: true, ExclusiveStartKey }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

// Every item of one partition, in sort order. For assertions only: the store
// queries a partition only to list the records of a recipient.
export const partitionItems = (TableName, userId) =>
  allPages(QueryCommand, {
    TableName,
    KeyConditionExpression: '#userId = :userId',
    ExpressionAttributeNames: { '#userId': 'userId' },
    ExpressionAttributeValues: { ':userId': userId },
  });

// Every item of the table. For assertions only: the store never scans.
export const allItems = (TableName) => allPages(ScanCommand, { TableName });
