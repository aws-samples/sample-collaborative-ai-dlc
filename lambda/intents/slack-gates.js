// lambda/intents — a member answers a gate from Slack. Only
// lambda/slack-interactions sends these requests, by a direct invocation, after
// it verified the Slack account of the member. The answer takes the answer
// route of the application, with all its checks.
//
//   { source: 'slack-gate', action: 'form', userId, projectId, intentId, humanTaskId }
//     200 { form } to show, 200 { settled: true } for a gate that waits for
//     nobody, 200 {} for one that is answered in the platform
//   { …, action: 'answer', displayName, filled }
//     the response of the answer route
import {
  SLACK_GATE_SOURCE,
  slackGateAnswerOf,
  slackGateFormOf,
} from '../shared/slack/gate-form.js';
import { slackMemberClaims } from '../shared/slack/member-claims.js';
import { VIEWER_DENIED, spacePermissions } from '../shared/space-permissions.js';

export const isSlackGateRequest = (event) =>
  event?.source === SLACK_GATE_SOURCE && !event.httpMethod && !event.requestContext;

export const createSlackGates =
  ({ store, authorize, mayActOnGate, answerGate }) =>
  async ({ g, event, response }) => {
    const { action, userId, displayName, projectId, intentId, humanTaskId, filled } = event;
    const auth = await authorize(g, projectId, userId, response);
    if (auth.res) return auth.res;
    if (!spacePermissions(auth.role).write) return response(403, VIEWER_DENIED);
    const meta = await store.getExecution(intentId, { consistentRead: true });
    const gate = await store.getHumanTask(intentId, humanTaskId, { consistentRead: true });
    if (!gate || meta?.projectId !== projectId) return response(404, { error: 'Gate not found' });
    if (gate.status !== 'pending') {
      return action === 'answer'
        ? response(409, { error: 'Gate already answered or not pending' })
        : response(200, { settled: true });
    }
    const form = slackGateFormOf(gate);
    if (action === 'form') {
      const mayDecide = await mayActOnGate({
        meta,
        intentId,
        gate,
        userId,
        role: auth.role,
        action: 'decide',
      });
      if (!mayDecide) return response(403, { error: 'You may not decide on this gate' });
      return response(200, form ? { form } : {});
    }
    const answer = action === 'answer' && form && slackGateAnswerOf(form, filled);
    if (!answer) return response(400, { error: 'This gate cannot be answered from Slack' });
    return answerGate({
      event: {
        requestContext: {
          authorizer: { claims: await slackMemberClaims(g, { userId, displayName }) },
        },
      },
      body: JSON.stringify(answer),
      projectId,
      intentId,
      humanTaskId,
      g,
      role: auth.role,
      response,
    });
  };
