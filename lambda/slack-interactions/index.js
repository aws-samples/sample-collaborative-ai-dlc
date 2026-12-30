// lambda/slack-interactions — what people do with the buttons of a Slack
// notification: a member replies to a discussion from Slack.
//
//   POST /slack/interactions
//     The Interactivity Request URL of the Slack app. Slack has no session on
//     the platform, so the route has no authorizer: the function accepts a
//     request only with a valid signature of the app's signing secret, for the
//     connected app and workspace.
//
// The person is the one whose verified Slack account sent the request
// (interactions.js). The discussions service posts the reply as that person
// and applies its own rules: membership, write access and message limits.
//
// Slack gives an answer three seconds, so the function hands the post to an
// asynchronous invocation of itself ({ source: 'slack-reply-work' }).
//
// No log line holds a request, a reply, a token or a Slack response.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { createSlackClient } from '../shared/slack/client.js';
import { createSlackStore } from '../shared/slack/store.js';
import { createSlackInteractions } from './interactions.js';

export const SLACK_REPLY_WORK = 'slack-reply-work';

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
  runLater: (reply) =>
    invoke(process.env.AWS_LAMBDA_FUNCTION_NAME, 'Event', { source: SLACK_REPLY_WORK, reply }),
  postMessage: async (request) => {
    const result = await invoke(process.env.DISCUSSIONS_FUNCTION, 'RequestResponse', request);
    if (result.FunctionError) throw new Error('Discussions service invocation failed');
    return JSON.parse(Buffer.from(result.Payload).toString('utf8'));
  },
  logger,
});

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  if (event.source === SLACK_REPLY_WORK) return interactions.postReply(event.reply);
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
