// DynamoDB Local fixture for the notification store and the notification
// settings: a table with the key and the two local secondary indexes of the
// deployed notification store table, a table with the key of the deployed
// notification settings table (terraform/modules/data/dynamodb/main.tf), a
// client wrapper that records the requests a library sends, and helpers to
// read and remove raw items.
import { randomUUID } from 'node:crypto';
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  NOTIFICATION_CREATED_AT_INDEX,
  NOTIFICATION_PARTITION_KEY,
  NOTIFICATION_SORT_KEY,
  NOTIFICATION_UNREAD_ATTRIBUTE,
  NOTIFICATION_UNREAD_INDEX,
} from '../../notification-store-record.js';
import {
  NOTIFICATION_SETTINGS_PARTITION_KEY,
  NOTIFICATION_SETTINGS_SORT_KEY,
} from '../../notification-settings.js';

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

const indexOn = (IndexName, sortKey, Projection) => ({
  IndexName,
  KeySchema: [
    { AttributeName: NOTIFICATION_PARTITION_KEY, KeyType: 'HASH' },
    { AttributeName: sortKey, KeyType: 'RANGE' },
  ],
  Projection,
});

export const createNotificationTable = async () => {
  const TableName = `notification-store-${randomUUID()}`;
  await client.send(
    new CreateTableCommand({
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: NOTIFICATION_PARTITION_KEY, KeyType: 'HASH' },
        { AttributeName: NOTIFICATION_SORT_KEY, KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: NOTIFICATION_PARTITION_KEY, AttributeType: 'S' },
        { AttributeName: NOTIFICATION_SORT_KEY, AttributeType: 'S' },
        { AttributeName: 'createdAt', AttributeType: 'N' },
        { AttributeName: NOTIFICATION_UNREAD_ATTRIBUTE, AttributeType: 'N' },
      ],
      LocalSecondaryIndexes: [
        indexOn(NOTIFICATION_CREATED_AT_INDEX, 'createdAt', { ProjectionType: 'ALL' }),
        indexOn(NOTIFICATION_UNREAD_INDEX, NOTIFICATION_UNREAD_ATTRIBUTE, {
          ProjectionType: 'INCLUDE',
          NonKeyAttributes: ['expiresAt'],
        }),
      ],
    }),
  );
  tables.push(TableName);
  return TableName;
};

export const createNotificationSettingsTable = async () => {
  const TableName = `notification-settings-${randomUUID()}`;
  await client.send(
    new CreateTableCommand({
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: NOTIFICATION_SETTINGS_PARTITION_KEY, KeyType: 'HASH' },
        { AttributeName: NOTIFICATION_SETTINGS_SORT_KEY, KeyType: 'RANGE' },
      ],
      AttributeDefinitions: [
        { AttributeName: NOTIFICATION_SETTINGS_PARTITION_KEY, AttributeType: 'S' },
        { AttributeName: NOTIFICATION_SETTINGS_SORT_KEY, AttributeType: 'S' },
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

// A client for the library under test. `requests` holds the command name of
// every request in the order it was sent. A command named in `failing` is
// answered with a failure instead of being sent.
export const countingClient = ({ failing = [] } = {}) => {
  const requests = [];
  return {
    requests,
    send: (command) => {
      const name = command.constructor.name;
      requests.push(name);
      return failing.includes(name)
        ? Promise.reject(new Error('storage is unavailable'))
        : ddb.send(command);
    },
    reset: () => {
      requests.length = 0;
    },
  };
};

const keyOf = ({ recipientKey, notificationId }) => ({ recipientKey, notificationId });

// The stored item of a record, with the attributes a caller never sees.
export const getRawItem = async (TableName, record) =>
  (await ddb.send(new GetCommand({ TableName, Key: keyOf(record), ConsistentRead: true }))).Item;

export const deleteRawItem = (TableName, record) =>
  ddb.send(new DeleteCommand({ TableName, Key: keyOf(record) }));

// Every item of the table. For assertions only: the store never scans.
export const allItems = async (TableName) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new ScanCommand({ TableName, ConsistentRead: true, ExclusiveStartKey }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};
