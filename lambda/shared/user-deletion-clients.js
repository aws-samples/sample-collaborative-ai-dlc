import gremlin from 'gremlin';
import { PartitionStrategy } from 'gremlin/lib/process/traversal-strategy.js';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { getUrlAndHeaders } from 'gremlin-aws-sigv4/lib/utils.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export const deletionDdb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const openUserDeletionGraph = async () => {
  const host = process.env.NEPTUNE_ENDPOINT;
  if (!host) throw new Error('NEPTUNE_ENDPOINT is required');
  const port = process.env.GREMLIN_PORT || '8182';
  let connection;
  if (process.env.GREMLIN_PROTOCOL === 'ws') {
    connection = new gremlin.driver.DriverRemoteConnection(`ws://${host}:${port}/gremlin`);
  } else {
    const credentials = await fromNodeProviderChain()();
    const { url, headers } = getUrlAndHeaders(
      host,
      port,
      {
        ...credentials,
        region: process.env.AWS_REGION || 'us-east-1',
      },
      '/gremlin',
      'wss',
    );
    connection = new gremlin.driver.DriverRemoteConnection(url, { headers });
  }
  let g = gremlin.process.AnonymousTraversalSource.traversal().withRemote(connection);
  if (process.env.GREMLIN_PARTITION) {
    g = g.withStrategies(
      new PartitionStrategy({
        partitionKey: '_partition',
        writePartition: process.env.GREMLIN_PARTITION,
        readPartitions: [process.env.GREMLIN_PARTITION],
      }),
    );
  }
  return { g, close: () => connection.close() };
};
