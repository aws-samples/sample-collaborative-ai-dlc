import { DEFAULT_TENANT, SYSTEM_TENANT } from '../tenant.js';
import { buildExecutionPlan } from '../v2-execution-plan.js';
import { planProjectionOptions } from '../intent-projection.js';
import {
  earlyResponsibilityView,
  assertResponsibilityPreview,
  stageResponsibilityView,
} from '../stage-responsibility-view.js';
import { isExecutionReadOnly, PlatformError, requireFields } from './contracts.js';

export function createStageResponsibilityReader({ platform, access }) {
  const loadMeta = async (projectId, params) => {
    if (params.intentId) {
      const meta = await platform.execution.getExecution(params.intentId);
      if (!meta || meta.projectId !== projectId)
        throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
      return meta;
    }
    const project = await platform.knowledge.getProject(projectId);
    if (!project) throw new PlatformError('PROJECT_NOT_FOUND', 'Space not found', 404);
    const configured = project.workflowId || 'aidlc-v2';
    const workflowId = params.workflowId || configured;
    let version = params.version || (workflowId === configured ? project.workflowVersion : null);
    if (!version && platform.library) {
      for (const tenantId of [DEFAULT_TENANT, SYSTEM_TENANT]) {
        const latest = await platform.library.repository.latestWorkflowVersion({
          tenantId,
          workflowId,
        });
        if (latest) {
          version = latest.workflowVersion;
          break;
        }
      }
    }
    if (!Number.isSafeInteger(Number(version)) || Number(version) < 1)
      throw new PlatformError('WORKFLOW_VERSION_REQUIRED', 'A saved workflow version is required');
    return { workflowId, workflowVersion: Number(version) };
  };
  const readMembers = async (projectId, issuer) => {
    if (!platform.roles)
      throw new PlatformError(
        'ROLE_MAPPING_REQUIRED',
        'Configure explicit business-role mappings before reading stage responsibilities',
        503,
      );
    const members = await platform.roles.members(projectId);
    const profiles = new Map();
    for (let offset = 0; offset < members.length; offset += 100)
      for (const [id, profile] of await platform.identities.profiles(
        members.slice(offset, offset + 100).map((member) => member.userId),
        issuer,
      ))
        profiles.set(id, profile);
    return members.map((member) => ({
      ...member,
      name: profiles.get(member.userId)?.displayName,
      email: profiles.get(member.userId)?.email,
    }));
  };
  return async (projectId, user, params) => {
    requireFields(params, [
      'intentId',
      'workflowId',
      'version',
      'scope',
      'stageInstanceId',
      'actorAccess',
    ]);
    const member = await access(projectId, user);
    const meta = await loadMeta(projectId, params);
    const { enforceStageRoles } = await platform.membership.getStageRoleEnforcement(projectId);
    const actorAccess = params.actorAccess === 'true';
    const readOnly = Boolean(params.intentId && isExecutionReadOnly(meta, platform.binding));
    const readonlyView = (result) => {
      if (readOnly && actorAccess) {
        if (result.unattributedAccess) result.unattributedAccess = { edit: false, decide: false };
        for (const stage of result.stages) stage.access = { edit: false, decide: false };
        for (const gate of Object.values(result.sectionGates ?? {}))
          gate.access = { edit: false, decide: false };
      }
      return result;
    };
    const early = earlyResponsibilityView({
      meta,
      actorRole: member.membershipRole,
      actorAccess,
      enforceStageRoles,
    });
    if (early) return readonlyView(early);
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
    const { workflow } = resolved;
    if (!workflow) throw new PlatformError('WORKFLOW_NOT_FOUND', 'Pinned workflow not found', 404);
    try {
      if (!actorAccess) assertResponsibilityPreview({ meta, workflow });
      const members = await readMembers(projectId, user.issuer);
      let execution;
      if (params.intentId && (!actorAccess || meta.status !== 'DRAFT')) {
        const records = await platform.execution.getExecutionRecords(meta.intentId, {
          includeOutputs: false,
        });
        execution = {
          plan: buildExecutionPlan({ ...resolved, ...planProjectionOptions(meta, {}) }),
          instances: records.stages,
          gates: records.humanTasks,
          unitPlan: records.unitPlan,
        };
      }
      return readonlyView(
        stageResponsibilityView({
          meta,
          workflow,
          members,
          params,
          execution,
          enforceStageRoles,
          userId: user.userId,
        }),
      );
    } catch (error) {
      if (['INVALID_RESPONSIBILITY_QUERY', 'RESPONSIBILITIES_UNDEFINED'].includes(error.code))
        throw new PlatformError(error.code, error.message, error.statusCode, { cause: error });
      throw error;
    }
  };
}
