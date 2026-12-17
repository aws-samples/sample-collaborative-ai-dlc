import { BUSINESS_ROLES } from './business-roles.js';
import { spacePermissions } from './space-role-policy.js';
import { isNativeExecution } from './v2-process-keys.js';
import { stageInstanceId } from './v2-execution-plan.js';
import { unitStageSkipReason } from './unit-kind-pruning.js';
import {
  responsiblePeople,
  actorStageAccess,
  isSectionGate,
  sectionGateStageIds,
  sectionGateRoleAccess,
  permitsEveryStage,
  predatesStagePermissions,
  previewStageResponsibilities,
} from './stage-responsibilities.js';

const invalid = (message) =>
  Object.assign(new Error(message), {
    statusCode: 400,
    code: 'INVALID_RESPONSIBILITY_QUERY',
  });

export function earlyResponsibilityView({ meta, actorRole, actorAccess, enforceStageRoles }) {
  if (meta.status === 'DRAFT' && meta.configurationPending === true)
    return { previewOnly: true, enforceStageRoles, roles: BUSINESS_ROLES, stages: [] };
  if (isNativeExecution(meta) || (actorAccess && !enforceStageRoles)) {
    const { write } = spacePermissions(actorRole);
    return {
      workflowId: meta.workflowId,
      workflowVersion: meta.workflowVersion,
      previewOnly: true,
      enforceStageRoles,
      roles: BUSINESS_ROLES,
      stages: [],
      ...(actorAccess ? { unattributedAccess: { edit: write, decide: write } } : {}),
    };
  }
  return null;
}

export function assertResponsibilityPreview({ meta, workflow }) {
  if (meta.methodologyRelease && !workflow.cedarPolicies)
    throw Object.assign(
      new Error(
        "This intent's AI-DLC version predates stage responsibilities, so none are defined for it.",
      ),
      { statusCode: 422, code: 'RESPONSIBILITIES_UNDEFINED' },
    );
}

const scopedPlacements = (workflow, scope) => {
  const stages = workflow.placements.toSorted(
    (a, b) => (a.phasePath ?? '').localeCompare(b.phasePath ?? '') || a.order - b.order,
  );
  if (!scope) return stages;
  if (!stages.some((stage) => Object.hasOwn(stage.scopeMembership, scope)))
    throw invalid('Unknown workflow scope');
  return stages.filter((stage) => stage.scopeMembership[scope] === 'EXECUTE');
};

const executionStages = (meta, { plan, instances, gates, unitPlan }) => {
  if (!plan.valid) throw new Error('Pinned intent plan could not be loaded');
  const namespace = plan.plan.namespace ?? `${meta.workflowId}@${meta.workflowVersion}`;
  const stages = plan.plan.stages.flatMap((stage) => {
    if (stage.parallelSection != null && unitPlan) {
      return (unitPlan.units ?? [])
        .filter((unit) => !unitStageSkipReason(stage, unit, unitPlan.skipMatrix))
        .map((unit) => {
          const plannedId = stageInstanceId(
            namespace,
            stage.stageId,
            unit.slug,
            stage.parallelSection,
          );
          const instance =
            instances.find((row) => row.sk === `STAGE#${plannedId}`) ??
            instances.find(
              (row) =>
                row.stageId === stage.stageId &&
                row.unitSlug === unit.slug &&
                row.sectionIndex == null,
            );
          return { ...stage, stageInstanceId: instance?.sk.slice('STAGE#'.length) ?? plannedId };
        });
    }
    const instance = instances.find((row) => row.stageId === stage.stageId && !row.unitSlug);
    return [
      { ...stage, stageInstanceId: instance?.sk.slice('STAGE#'.length) ?? stage.stageInstanceId },
    ];
  });
  return { stages, instances, gates, planStages: plan.plan.stages, unitPlan };
};

const withGateIds = (stage, gates) => ({
  ...stage,
  gateIds: gates
    .filter((gate) => gate.stageInstanceId === stage.stageInstanceId)
    .map((gate) => gate.humanTaskId),
});

/** Deterministic projection shared by the AWS and PostgreSQL request boundaries. */
export function stageResponsibilityView({
  meta,
  workflow,
  members,
  params,
  execution,
  userId,
  enforceStageRoles,
}) {
  const actorAccess = params.actorAccess === 'true';
  let stages;
  let sectionGates = [];
  if (params.intentId && (!actorAccess || meta.status !== 'DRAFT')) {
    const selected = executionStages(meta, execution);
    stages = selected.stages;
    if (actorAccess) {
      // Historical instances remain addressable after a reshape.
      const ids = new Set(stages.map((stage) => stage.stageInstanceId));
      for (const row of selected.instances) {
        const id = row.sk.slice('STAGE#'.length);
        if (ids.has(id)) continue;
        const placement = workflow.placements.find((p) => p.stageId === row.stageId);
        if (placement) stages.push({ ...placement, stageInstanceId: id });
      }
      sectionGates = selected.gates.filter(isSectionGate).map((gate) => ({
        gate,
        stageIds: sectionGateStageIds(gate, selected.planStages, selected.unitPlan),
      }));
    }
    stages = stages.map((stage) => withGateIds(stage, selected.gates));
  } else stages = scopedPlacements(workflow, params.scope);
  if (actorAccess) {
    const selected = new Set(stages.map((stage) => stage.stageId));
    stages.push(...workflow.placements.filter((stage) => !selected.has(stage.stageId)));
  }
  if (params.stageInstanceId) {
    stages = stages.filter((stage) => stage.stageInstanceId === params.stageInstanceId);
    if (!stages.length) throw invalid('Stage instance is not selected by this intent');
  }
  const result = previewStageResponsibilities({
    workflow,
    members,
    stages,
    allowLegacy: actorAccess,
  });
  result.enforceStageRoles = enforceStageRoles;
  if (!actorAccess) return result;
  const actor = members.find((member) => member.userId === userId);
  const legacy = predatesStagePermissions(workflow);
  if (legacy)
    result.unattributedAccess = actorStageAccess(
      { reason: 'unmapped', decisionMakers: [], contributors: [] },
      userId,
      actor?.membershipRole,
    );
  for (const stage of result.stages)
    stage.access = actorStageAccess(stage, userId, actor?.membershipRole);
  result.sectionGates = Object.fromEntries(
    sectionGates.map(({ gate, stageIds }) => {
      const affected = stageIds.map((id) => result.stages.find((stage) => stage.stageId === id));
      const permitted = (member, action) => {
        const roleAccess = sectionGateRoleAccess(member?.membershipRole);
        if (roleAccess !== undefined) return roleAccess;
        if (!affected.length) return legacy;
        return permitsEveryStage(affected, member.userId, member.membershipRole, action);
      };
      return [
        gate.humanTaskId,
        {
          reason: 'section',
          decisionMakers: responsiblePeople(members.filter((m) => permitted(m, 'decide'))),
          contributors: responsiblePeople(
            members.filter((m) => permitted(m, 'edit') && !permitted(m, 'decide')),
          ),
          access: { edit: permitted(actor, 'edit'), decide: permitted(actor, 'decide') },
        },
      ];
    }),
  );
  return result;
}
