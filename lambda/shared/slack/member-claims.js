import { getVal } from '../trackers.js';

// The identity of a member who acts from Slack, as the claims a request of the
// application carries. The name is the one the platform knows them by, or the
// one of their linked Slack account. `userId` must have been verified by
// lambda/slack-interactions.
export const slackMemberClaims = async (g, { userId, displayName }) => {
  const { value } = await g.V().has('User', 'id', userId).valueMap('name', 'email').next();
  const name = value ? getVal(value, 'name') || getVal(value, 'email') : '';
  return { sub: userId, email: name || displayName || '' };
};
