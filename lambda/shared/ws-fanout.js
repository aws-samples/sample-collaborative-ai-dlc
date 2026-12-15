// Server-origin WebSocket fan-out to an app-WS channel: the v2 intent channel
// and the personal channel of a person.
//
// Fan-out to the intent channel is BEST-EFFORT: persistence has already
// succeeded when this runs, and every handler re-fetches from REST on receipt
// (payload-blind reload hints), so a missed event only delays a refresh.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { isTokenLive, personalChannel } from './realtime-token.js';
import { Logger } from '@aws-lambda-powertools/logger';
import { serializeRealtimePayload } from './realtime-payload.js';

const logger = new Logger({ persistentKeys: { component: 'ws-fanout' } });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

let cachedApi;
const managementApi = (endpoint) => {
  if (cachedApi?.endpoint !== endpoint) {
    cachedApi = { endpoint, client: new ApiGatewayManagementApiClient({ endpoint }) };
  }
  return cachedApi.client;
};

// Sends `payload` to every live connection of one channel and resolves to the
// number of connections it was sent to. A connection that is gone, or that
// does not take the message, is left out. Rejects when the connections cannot
// be read.
const sendToChannel = async (documentId, payload) => {
  // Drain LastEvaluatedKey: a Query page caps at 1MB, and truncation would
  // silently stop broadcasting to connections past the first page.
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: process.env.CONNECTIONS_TABLE,
        IndexName: 'DocumentIdIndex',
        KeyConditionExpression: 'documentId = :docId',
        ExpressionAttributeValues: { ':docId': documentId },
        ExclusiveStartKey,
      }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  // Never target connections whose scope token has expired.
  const live = items.filter((item) => isTokenLive(item.tokenExp));
  if (live.length === 0) return 0;
  const api = managementApi(process.env.WEBSOCKET_ENDPOINT);
  const data = serializeRealtimePayload(payload);
  const sent = await Promise.all(
    live.map((item) =>
      api.send(new PostToConnectionCommand({ ConnectionId: item.connectionId, Data: data })).then(
        () => 1,
        () => 0,
      ),
    ),
  );
  return sent.reduce((total, one) => total + one, 0);
};

/**
 * Broadcast `payload` to every live connection of `intent:{intentId}` — the v2
 * realtime channel (the AgentCore runtime fans out the same channel from
 * lambda/agentcore/clients.js; this lets server-side callers like the durable
 * orchestrator emit live too). Best-effort, never throws.
 *
 * @param {string} intentId
 * @param {object} payload — must carry `action` (the client routing key)
 */
const broadcastToIntentChannel = async (intentId, payload) => {
  if (!process.env.CONNECTIONS_TABLE || !process.env.WEBSOCKET_ENDPOINT || !intentId) return;
  try {
    await sendToChannel(`intent:${intentId}`, payload);
  } catch (err) {
    logger.error('Intent-channel fanout failed', err);
  }
};

/**
 * Send `payload` to every live connection of the personal channel of a person
 * (`user:{sub}`): the open applications of that person. Resolves to the number
 * of connections it was sent to, which is 0 for a person who has none open.
 * Rejects when the connections cannot be read, so that the caller can decide
 * to try again.
 *
 * @param {string} userId — the Cognito sub
 * @param {object} payload — must carry `action` (the client routing key)
 */
const sendToPersonalChannel = async (userId, payload) => {
  if (!process.env.CONNECTIONS_TABLE || !process.env.WEBSOCKET_ENDPOINT) {
    throw new Error('CONNECTIONS_TABLE and WEBSOCKET_ENDPOINT are not configured');
  }
  return sendToChannel(personalChannel(userId), payload);
};

export { broadcastToIntentChannel, sendToPersonalChannel };
export default { broadcastToIntentChannel, sendToPersonalChannel };
