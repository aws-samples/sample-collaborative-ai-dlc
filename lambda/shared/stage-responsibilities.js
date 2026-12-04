import { unitStageSkipReason } from './unit-kind-pruning.js';
import { BUSINESS_ROLES, normalizeStagePermissions } from './business-roles.js';
import { validateCedarPolicies, createCedarPolicyEvaluator } from './space-permissions.js';
import { buildStagePolicies } from './stage-responsibility-defaults.js';
export { normalizeStagePermissions } from './business-roles.js';
export { DEFAULT_STAGE_PERMISSIONS } from './stage-responsibility-defaults.js';

const schema = `
entity User { membershipRole: String, roles: Set<String> };
entity Stage;
action "decision-maker", "contribute", "decide" appliesTo {
  principal: User, resource: Stage, context: { fallback: String }
};`;

export const validateStagePolicies = (cedarPolicies) =>
  validateCedarPolicies(cedarPolicies, schema);

// Stage policies are role-based (buildStagePolicies): a decision depends on the
// stored policy text, the member's space role and business roles, the stage,
// the action and the fallback, never on who the member is. Members with the
// same roles therefore share one evaluation, and a warm Lambda keeps the
// decisions for the policy it last used. Membership and roles are not kept:
// callers read them for every request.
const DECISION_LIMIT = 50_000;
let decisionPolicies;
let decisions = new Map();
const decisionsFor = (cedarPolicies) => {
  if (cedarPolicies !== decisionPolicies || decisions.size >= DECISION_LIMIT) {
    decisionPolicies = cedarPolicies;
    decisions = new Map();
  }
  return decisions;
};
const roleKey = (member) =>
  JSON.stringify([member.membershipRole, member.effectiveRoles.toSorted()]);

export const generateStagePolicies = (placements) => {
  const cedarPolicies = buildStagePolicies(placements);
  validateStagePolicies(cedarPolicies);
  return cedarPolicies;
};

export const assertWorkflowItemSize = (item) => {
  // JSON includes names and structural overhead; reserve room for DynamoDB metadata.
  if (Buffer.byteLength(JSON.stringify(item)) > 350_000)
    throw Object.assign(new Error('Workflow item exceeds the safe DynamoDB item size'), {
      statusCode: 400,
    });
};

export const responsiblePeople = (selected) =>
  selected.map(({ userId, name, email, effectiveRoles }) => ({
    userId,
    name,
    email,
    roles: effectiveRoles,
  }));

export const resolveStageResponsibilities = ({
  workflow,
  members,
  stages = workflow.placements,
  allowLegacy = false,
}) => {
  // A missing mapping is visible, but absent/invalid stored policy is an error.
  // Older versions may have neither a policy nor any configured stage roles.
  const hasPolicy = !allowLegacy || !predatesStagePermissions(workflow);
  if (hasPolicy) validateStagePolicies(workflow.cedarPolicies);
  const evaluatePolicy = hasPolicy ? createCedarPolicyEvaluator(workflow.cedarPolicies) : null;
  const known = hasPolicy ? decisionsFor(workflow.cedarPolicies) : null;
  const roleKeys = new Map(members.map((member) => [member, roleKey(member)]));
  const evaluate = (member, stageId, action, fallback = '') => {
    const key = JSON.stringify([roleKeys.get(member), stageId, action, fallback]);
    if (!known.has(key))
      known.set(
        key,
        evaluatePolicy({
          principal: { type: 'User', id: member.userId },
          action: { type: 'Action', id: action },
          resource: { type: 'Stage', id: stageId },
          context: { fallback },
          entities: [
            {
              uid: { type: 'User', id: member.userId },
              attrs: {
                membershipRole: member.membershipRole,
                roles: member.effectiveRoles,
              },
              parents: [],
            },
          ],
        }),
      );
    return known.get(key);
  };
  return {
    workflowId: workflow.workflowId ?? workflow.id,
    workflowVersion: workflow.workflowVersion ?? workflow.version,
    stages: stages.map((stage) => {
      const placement = workflow.placements.find((p) => p.stageId === stage.stageId);
      if (!placement) throw new Error(`Unknown stage placement ${stage.stageId}`);
      const base = {
        stageId: stage.stageId,
        stageInstanceId: stage.stageInstanceId ?? null,
        gateIds: stage.gateIds ?? [],
        name: stage.name ?? stage.stageId,
        phasePath: placement.phasePath,
        permissions: placement.permissions ?? null,
        missingDecisionMakerRoles: [],
        missingContributorRoles: [],
      };
      if (!placement.permissions)
        return {
          ...base,
          reason: 'unmapped',
          decisionMakers: [],
          contributors: [],
        };
      const permissions = normalizeStagePermissions(placement.permissions);
      if (permissions.automatic)
        return {
          ...base,
          reason: 'automatic',
          decisionMakers: [],
          contributors: [],
        };
      const decisionMakers = members.filter((m) => evaluate(m, stage.stageId, 'decision-maker'));
      const contributors = members.filter((m) => evaluate(m, stage.stageId, 'contribute'));
      const missing = (roles) =>
        roles.filter(
          (role) =>
            !members.some(
              (member) =>
                ['owner', 'member'].includes(member.membershipRole) &&
                member.effectiveRoles.includes(role),
            ),
        );
      const reason = decisionMakers.length
        ? 'decision-makers'
        : contributors.length
          ? 'contributors'
          : 'owners';
      return {
        ...base,
        reason,
        missingDecisionMakerRoles: missing(permissions.decisionMakerRoles),
        missingContributorRoles: missing(permissions.contributorRoles),
        decisionMakers: responsiblePeople(
          members.filter((m) => evaluate(m, stage.stageId, 'decide', reason)),
        ),
        contributors: responsiblePeople(contributors),
      };
    }),
  };
};

export const previewStageResponsibilities = (options) => ({
  previewOnly: true,
  roles: BUSINESS_ROLES,
  ...resolveStageResponsibilities(options),
});

export const predatesStagePermissions = (workflow) =>
  workflow.cedarPolicies == null && workflow.placements.every((p) => p.permissions == null);

export const actorStageAccess = (stage, userId, membershipRole) => {
  const writable = membershipRole === 'owner' || membershipRole === 'member';
  const decide =
    writable &&
    (stage.reason === 'unmapped' || stage.decisionMakers.some((p) => p.userId === userId));
  return {
    decide,
    edit: decide || (writable && stage.contributors.some((p) => p.userId === userId)),
  };
};

export const isSectionGate = (gate) => !gate.stageInstanceId && Number.isInteger(gate.sectionIndex);

// Members need access on every affected stage. Space role alone settles the other cases.
export const sectionGateRoleAccess = (membershipRole) => {
  if (membershipRole === 'member') return undefined;
  return membershipRole === 'owner';
};

export const permitsEveryStage = (stages, userId, membershipRole, action) =>
  stages.length > 0 &&
  stages.every((stage) => stage && actorStageAccess(stage, userId, membershipRole)[action]);

export const sectionGateStageIds = (gate, stages, unitPlan) => {
  const units = unitPlan?.units?.filter((unit) => !gate.unitSlug || unit.slug === gate.unitSlug);
  return stages
    .filter(
      (stage) =>
        stage.parallelSection === gate.sectionIndex &&
        !stage.permissions?.automatic &&
        (!units || units.some((unit) => !unitStageSkipReason(stage, unit, unitPlan.skipMatrix))),
    )
    .map((stage) => stage.stageId);
};
