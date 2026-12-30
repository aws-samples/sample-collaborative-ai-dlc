import { query } from './clients.js';
import { fetchUserName } from './data-access.js';

export const SLACK_REPLY_SOURCE = 'slack-reply';

// A reply a member wrote in Slack, as the post request of that member, so it
// passes the same checks and has the same effects as one from the application.
// Only lambda/slack-interactions sends it, by a direct invocation: a request
// of the API has no `source`. It verified the Slack account of the member.
export const requestOfSlackReply = async ({
  userId,
  displayName,
  projectId,
  intentId,
  discussionId,
  messageId,
  content,
}) => ({
  httpMethod: 'POST',
  resource: '/api/projects/{projectId}/intents/{intentId}/discussions/{discussionId}/messages',
  pathParameters: { projectId, intentId, discussionId },
  body: JSON.stringify({ id: messageId, content }),
  requestContext: {
    authorizer: {
      claims: {
        sub: userId,
        email: (await query((g) => fetchUserName(g, userId))) || displayName || '',
      },
    },
  },
});
