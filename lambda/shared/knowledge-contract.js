export const LEARNING_LAYERS = ['team-learnings', 'project-learnings'];

export const knowledgeStamp = (scope, now) => ({
  project_id: scope.projectId ?? '',
  created_by_intent_id: scope.intentId ?? '',
  created_by_execution_id: scope.executionId ?? '',
  created_by_stage_instance_id: scope.stageInstanceId ?? '',
  created_at: now,
});
