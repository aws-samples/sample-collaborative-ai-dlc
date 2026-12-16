import { membershipStore } from './space-membership.js';
import { intentMethodologyOptions } from './intent-methodology.js';
import { createSsoRoleResolver, resolveSpaceMemberRoles } from './member-role-resolver.js';
import {
  permitsEveryStage,
  predatesStagePermissions,
  resolveStageResponsibilities,
} from './stage-responsibilities.js';
import { loadWorkflowComposition } from './v2-workflow-plan.js';
import { isNativeExecution } from './v2-process-keys.js';

const isWriter = (membershipRole) => ['owner', 'member'].includes(membershipRole);

// What the stages of an intent say about who may act on them:
//   EVERY_WRITER  every Owner and Member of the space
//   NOBODY        nobody
//   otherwise     `{ members, permits }`: the members of the space with their
//                 roles, and whether a member with a space role may act
const EVERY_WRITER = Symbol('every writer');
const NOBODY = Symbol('nobody');

// Membership, SSO mappings and fallback are resolved anew for each call.
const stageRule = async ({ ddb, s3, meta, stageIds, action }) => {
  // A native intent has no workflow, so no stage of it carries roles: every
  // Owner and Member may act. Stage roles for native intents are an open topic
  // of docs/development/native-execution-plan.md.
  if (isNativeExecution(meta)) return EVERY_WRITER;
  const workflow = await loadWorkflowComposition({
    ddb,
    tableName: process.env.BLOCKS_TABLE,
    workflowId: meta.workflowId,
    workflowVersion: meta.workflowVersion,
    ...intentMethodologyOptions(meta, { s3, bucket: process.env.ARTIFACTS_BUCKET }),
  });
  // A pre-responsibilities version has no role restrictions, including on
  // historical documents and gates that predate stage attribution.
  if (predatesStagePermissions(workflow)) return EVERY_WRITER;
  if (!stageIds.length) return NOBODY;
  const stages = [...new Set(stageIds)].map((id) =>
    workflow.placements.find((p) => p.stageId === id),
  );
  if (stages.some((stage) => !stage)) return NOBODY;
  const mapped = stages.filter((stage) => stage.permissions != null);
  if (!mapped.length) return EVERY_WRITER;
  const members = await resolveSpaceMemberRoles({
    spaceId: meta.projectId,
    resolveRoles: createSsoRoleResolver(),
  });
  const result = resolveStageResponsibilities({ workflow, members, stages: mapped });
  return {
    members,
    permits: (userId, membershipRole) =>
      permitsEveryStage(result.stages, userId, membershipRole, action),
  };
};

// The caller resolves the stage IDs from execution records or the pinned plan.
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
  if (!isWriter(role)) return false;
  const rule = await stageRule({ ddb, s3, meta, stageIds, action });
  if (rule === EVERY_WRITER) return true;
  if (rule === NOBODY) return false;
  return rule.permits(userId, role);
};

// The members of a space with their space role, as `{ userId, membershipRole }`.
export const listSpaceMembers = async (spaceId, store = membershipStore) => {
  const members = [];
  let token;
  do {
    const page = await store.listMembers(spaceId, token);
    members.push(...page.items.map(({ userId, membershipRole }) => ({ userId, membershipRole })));
    token = page.nextToken;
  } while (token);
  return members;
};

// The user IDs of the people `mayActOnStages` answers `true` for: it is the
// same rule, asked for every member of the space instead of one.
export const membersWhoMayActOnStages = async ({ ddb, s3, meta, stageIds, action }) => {
  const rule = await stageRule({ ddb, s3, meta, stageIds, action });
  if (rule === NOBODY) return [];
  const permitted =
    rule === EVERY_WRITER
      ? (await listSpaceMembers(meta.projectId)).filter((member) => isWriter(member.membershipRole))
      : rule.members.filter((member) => rule.permits(member.userId, member.membershipRole));
  return permitted.map((member) => member.userId);
};
