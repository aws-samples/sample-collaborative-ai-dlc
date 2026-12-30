// lambda/slack-interactions — what people do with the buttons of a Slack
// notification: a member replies to a discussion, or answers a gate.
//
//   POST /slack/interactions
//     The Interactivity Request URL of the Slack app, and its Event Subscriptions
//     Request URL for messages typed to the app (typed-replies.js). Slack has no session on
//     the platform, so the route has no authorizer: the function accepts a
//     request only with a valid signature of the app's signing secret, for the
//     connected app and workspace.
//
// The person is the one whose verified Slack account sent the request
// (interactions.js). The discussions service posts a reply (replies.js) and the
// intents service records an answer (gates.js) as that person, each with its
// own rules: membership, write access, stage permissions and limits.
//
// Slack gives an answer three seconds, so the function hands the rest to an
// asynchronous invocation of itself ({ source: 'slack-work' }).
//
// No log line holds a request, a reply, an answer, a token or a Slack response.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { createSlackClient } from '../shared/slack/client.js';
import { createSlackMessages } from '../shared/slack/messages.js';
import { createSlackStore } from '../shared/slack/store.js';
import { createSlackInteractions } from './interactions.js';

export const SLACK_WORK = 'slack-work';

const logger = new Logger({ persistentKeys: { component: 'slack-interactions' } });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});

const invoke = (FunctionName, InvocationType, input) =>
  lambda.send(
    new InvokeCommand({
      FunctionName,
      InvocationType,
      Payload: Buffer.from(JSON.stringify(input)),
    }),
  );

const call = async (functionName, request) => {
  const result = await invoke(functionName, 'RequestResponse', request);
  if (result.FunctionError) throw new Error('Service invocation failed');
  return JSON.parse(Buffer.from(result.Payload).toString('utf8'));
};

const interactions = createSlackInteractions({
  ddb,
  settingsTableName: process.env.NOTIFICATION_SETTINGS_TABLE,
  store: createSlackStore({
    ddb,
    secrets: new SecretsManagerClient({}),
    tableName: process.env.NOTIFICATION_SETTINGS_TABLE,
    appSecretId: process.env.SLACK_APP_SECRET_ARN,
    tokenSecretId: process.env.SLACK_TOKEN_SECRET_ARN,
  }),
  client: createSlackClient(),
  messages: createSlackMessages({ ddb, tableName: process.env.NOTIFICATION_SETTINGS_TABLE }),
  runLater: (work) =>
    invoke(process.env.AWS_LAMBDA_FUNCTION_NAME, 'Event', { source: SLACK_WORK, work }),
  postMessage: (request) => call(process.env.DISCUSSIONS_FUNCTION, request),
  callIntents: (request) => call(process.env.INTENTS_FUNCTION, request),
  logger,
});

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  if (event.source === SLACK_WORK) return interactions.runWork(event.work);
  try {
    return await interactions.handleRequest(event);
  } catch (error) {
    logger.error('Slack interaction failed', {
      event: 'SlackInteractionFailed',
      errorName: error?.name,
      code: error?.code,
    });
    // Slack shows the person that the action did not work.
    return { statusCode: 500, body: '' };
  }
};
