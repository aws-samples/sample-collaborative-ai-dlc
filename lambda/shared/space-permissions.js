import { fetchMembershipRole } from './space-membership.js';
import { spacePermissions } from './space-role-policy.js';
export { SPACE_POLICY_URL, spacePermissions } from './space-role-policy.js';
export {
  validateCedarPolicies,
  createCedarPolicyEvaluator,
  evaluateCedarPolicy,
} from './cedar-policy.js';

export const fetchSpacePermissions = async (g, spaceId, userId) => {
  const role = await fetchMembershipRole(g, spaceId, userId);
  return { role, permissions: spacePermissions(role) };
};
export const VIEWER_DENIED = {
  error: 'You have view-only access to this space.',
  code: 'SPACE_WRITE_FORBIDDEN',
};
