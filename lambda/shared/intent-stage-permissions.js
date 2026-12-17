import { membershipStore } from './space-membership.js';
import { intentMethodologyOptions } from './intent-methodology.js';
import { createSsoRoleResolver, resolveSpaceMemberRoles } from './member-role-resolver.js';
import { evaluateStageAccess } from './stage-access.js';
import { loadWorkflowComposition } from './v2-workflow-plan.js';
import { isNativeExecution } from './v2-process-keys.js';

// The caller resolves the stage IDs from execution records or the pinned plan.
// Membership, SSO mappings and fallback are resolved anew for each action.
export const mayActOnStages = async ({
  ddb,
  s3,
  meta,
  stageIds,
  userId,
  action,
  membershipRole,
}) => {
  if (!userId) return false;
  // Gate and document handlers have already read the actor's role for this request.
  const role =
    membershipRole ?? (await membershipStore.get(meta.projectId, userId))?.membershipRole;
  if (!['owner', 'member'].includes(role)) return false;
  // A native intent has no workflow, so no stage of it carries roles: every
  // Owner and Member may act. Stage roles for native intents are an open topic
  // of docs/development/native-execution-plan.md.
  if (isNativeExecution(meta)) return true;
  const workflow = await loadWorkflowComposition({
    ddb,
    tableName: process.env.BLOCKS_TABLE,
    workflowId: meta.workflowId,
    workflowVersion: meta.workflowVersion,
    ...intentMethodologyOptions(meta, { s3, bucket: process.env.ARTIFACTS_BUCKET }),
  });
  return evaluateStageAccess({
    workflow,
    stageIds,
    userId,
    role,
    action,
    loadMembers: () =>
      resolveSpaceMemberRoles({
        spaceId: meta.projectId,
        resolveRoles: createSsoRoleResolver(),
      }),
  });
};
