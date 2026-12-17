import { spacePermissions } from '../space-role-policy.js';
import { evaluateStageAccess } from '../stage-access.js';
import {
  isSectionGate,
  sectionGateRoleAccess,
  sectionGateStageIds,
} from '../stage-responsibilities.js';
import { buildExecutionPlan } from '../v2-execution-plan.js';
import { planProjectionOptions } from '../intent-projection.js';
import { executionPlatform, PlatformError } from './contracts.js';

export function createPlatformAuthorization(platform) {
  const owned = (meta) => {
    const binding = executionPlatform(meta);
    return (
      !meta.migration?.historical &&
      Object.keys(platform.binding).every((key) => binding[key] === platform.binding[key])
    );
  };
  const writableMember = async (meta, userId) => {
    if (!userId || !owned(meta) || (await platform.membership.getUserDeletion(userId))) return null;
    const member = await platform.membership.get(meta.projectId, userId);
    return spacePermissions(member?.membershipRole).write ? member : null;
  };
  const load = async (meta) => {
    if (!platform.library)
      throw new PlatformError(
        'CATALOG_UNAVAILABLE',
        'Pinned workflow storage is not configured',
        503,
      );
    const resolved = await platform.library.loadLibrary({
      workflowId: meta.workflowId,
      workflowVersion: meta.workflowVersion,
      methodologyPins: meta.methodologyPins,
      methodologyRelease: meta.methodologyRelease,
      aidlcRepoRef: meta.aidlcRepoRef,
    });
    if (!resolved.workflow)
      throw new PlatformError(
        'WORKFLOW_UNAVAILABLE',
        'The pinned workflow version is unavailable',
        503,
      );
    return resolved;
  };
  const stageDecision = async ({ meta, stageIds, userId, action, member }) => {
    if (!member || !['edit', 'decide'].includes(action)) return false;
    if (meta.engine === 'native') return true;
    if (!(await platform.membership.getStageRoleEnforcement(meta.projectId)).enforceStageRoles)
      return true;
    const { workflow } = await load(meta);
    return evaluateStageAccess({
      workflow,
      stageIds,
      userId,
      action,
      role: member.membershipRole,
      loadMembers: async () => {
        if (!platform.roles)
          throw new PlatformError(
            'ROLE_MAPPING_REQUIRED',
            'Configure explicit business-role mappings before enabling stage mutations',
            503,
          );
        return platform.roles.members(meta.projectId);
      },
    });
  };
  return Object.freeze({
    async stage({ meta, stageIds, userId, action }) {
      return stageDecision({
        meta,
        stageIds,
        userId,
        action,
        member: await writableMember(meta, userId),
      });
    },
    async gate({ meta, gate, userId, action }) {
      const member = await writableMember(meta, userId);
      if (!member) return false;
      let stageIds;
      if (isSectionGate(gate)) {
        const roleAccess = sectionGateRoleAccess(member.membershipRole);
        if (roleAccess !== undefined) return roleAccess;
        const resolved = await load(meta);
        const plan = buildExecutionPlan({ ...resolved, ...planProjectionOptions(meta, {}) });
        if (!plan.valid) return false;
        const unitPlan = await platform.execution.getUnitPlan(meta.intentId);
        stageIds = sectionGateStageIds(gate, plan.plan.stages, unitPlan);
      } else {
        const stage =
          gate.stageInstanceId &&
          (await platform.execution.getStage(meta.intentId, gate.stageInstanceId));
        stageIds = [stage?.stageId];
      }
      return stageDecision({ meta, stageIds, userId, action, member });
    },
  });
}
