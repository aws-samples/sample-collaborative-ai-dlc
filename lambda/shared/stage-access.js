import {
  permitsEveryStage,
  predatesStagePermissions,
  resolveStageResponsibilities,
} from './stage-responsibilities.js';

// Read membership and SSO roles only when a pinned workflow actually restricts
// the requested stages. Legacy/unmapped permissions retain their prior rules.
export async function evaluateStageAccess({
  workflow,
  stageIds,
  userId,
  role,
  action,
  loadMembers,
}) {
  if (predatesStagePermissions(workflow)) return true;
  if (!stageIds.length) return false;
  const stages = [...new Set(stageIds)].map((id) =>
    workflow.placements.find((placement) => placement.stageId === id),
  );
  if (stages.some((stage) => !stage)) return false;
  const mapped = stages.filter((stage) => stage.permissions != null);
  if (!mapped.length) return true;
  const members = await loadMembers();
  const result = resolveStageResponsibilities({ workflow, members, stages: mapped });
  return permitsEveryStage(result.stages, userId, role, action);
}
