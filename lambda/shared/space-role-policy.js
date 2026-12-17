import { readFileSync } from 'node:fs';
import { isAuthorized } from '@cedar-policy/cedar-wasm/nodejs';

export const SPACE_POLICY_URL = new URL('./policies/space.cedar', import.meta.url);
const policies = { staticPolicies: readFileSync(SPACE_POLICY_URL, 'utf8') };

const evaluateRole = (membershipRole) => {
  const principal = { type: 'User', id: 'caller' };
  const entities = [
    { uid: principal, attrs: { membershipRole: membershipRole || '' }, parents: [] },
  ];
  return Object.fromEntries(
    ['read', 'write', 'manage'].map((action) => {
      const answer = isAuthorized({
        principal,
        action: { type: 'Action', id: action },
        resource: { type: 'Space', id: 'space' },
        context: {},
        policies,
        entities,
      });
      if (answer.type !== 'success' || answer.response.diagnostics.errors.length)
        throw new Error('Space permission evaluation failed');
      return [action, answer.response.decision === 'allow'];
    }),
  );
};

// Role policy is immutable; current membership itself must never be cached.
const decisions = new Map(
  ['owner', 'member', 'viewer', ''].map((role) => [role, Object.freeze(evaluateRole(role))]),
);
export const spacePermissions = (role) => decisions.get(role) ?? decisions.get('');
