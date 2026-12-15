// lambda/intents — who may act on a gate of an intent. One rule with two
// questions: may this member act on the gate (the answer and edit routes), and
// which members may (the people a pending gate notifies,
// lambda/intents/gate-notifications.js).
//
// A member needs write access to the space. While business roles are not
// enforced in the space, that is all. While they are, the stages the gate
// decides for say who may act (lambda/shared/intent-stage-permissions.js). A
// gate of a section decides for every stage of the section it affects: an
// Owner may always act on it, a Member when every one of those stages permits
// it.
import {
  listSpaceMembers,
  mayActOnStages,
  membersWhoMayActOnStages,
} from '../shared/intent-stage-permissions.js';
import { spacePermissions } from '../shared/space-permissions.js';
import {
  isSectionGate,
  sectionGateRoleAccess,
  sectionGateStageIds,
} from '../shared/stage-responsibilities.js';
import { readSpaceStageRoleEnforcement } from '../shared/stage-role-enforcement.js';

// What the space role alone says about a gate: `true` or `false`, or
// `undefined` where the stages decide.
const roleAccess = (gate, membershipRole) =>
  isSectionGate(gate) ? sectionGateRoleAccess(membershipRole) : undefined;

const idsOf = (members) => members.map((member) => member.userId);

// `store` is the process store of the intents, and `loadPlan(meta)` resolves
// to the pinned plan of an intent.
export const createGateAccess = ({ ddb, s3, store, loadPlan }) => {
  const enforced = async (projectId) =>
    (await readSpaceStageRoleEnforcement(ddb, projectId)).enforceStageRoles;

  // The stages a gate decides for, or `null` when the plan that names them
  // cannot be read.
  const stageIdsOf = async ({ meta, intentId, gate }) => {
    if (isSectionGate(gate)) {
      const plan = await loadPlan(meta);
      if (!plan.valid) return null;
      const unitPlan = await store.getUnitPlan(intentId, { consistentRead: true });
      return sectionGateStageIds(gate, plan.plan.stages, unitPlan);
    }
    const stage =
      gate.stageInstanceId &&
      (await store.getStage(intentId, gate.stageInstanceId, { consistentRead: true }));
    return [stage?.stageId];
  };

  const mayActOnGate = async ({ meta, intentId, gate, userId, role, action }) => {
    if (!spacePermissions(role).write) return false;
    if (!(await enforced(meta.projectId))) return true;
    const settled = roleAccess(gate, role);
    if (settled !== undefined) return settled;
    const stageIds = await stageIdsOf({ meta, intentId, gate });
    if (!stageIds) return false;
    return mayActOnStages({ ddb, s3, meta, stageIds, userId, action, membershipRole: role });
  };

  // The user IDs of the members `mayActOnGate` answers `true` for.
  const whoMayActOnGate = async ({ meta, intentId, gate, action }) => {
    const writers = (await listSpaceMembers(meta.projectId)).filter(
      (member) => spacePermissions(member.membershipRole).write,
    );
    if (!(await enforced(meta.projectId))) return idsOf(writers);
    const settled = writers.filter((member) => roleAccess(gate, member.membershipRole) === true);
    const open = writers.filter((member) => roleAccess(gate, member.membershipRole) === undefined);
    if (open.length === 0) return idsOf(settled);
    const stageIds = await stageIdsOf({ meta, intentId, gate });
    const permitted = new Set(
      stageIds ? await membersWhoMayActOnStages({ ddb, s3, meta, stageIds, action }) : [],
    );
    return idsOf([...settled, ...open.filter((member) => permitted.has(member.userId))]);
  };

  return { mayActOnGate, whoMayActOnGate };
};
