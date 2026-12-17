import { createGraphGateway } from '../../engine-data/graph-gateway.js';
import { EngineGraphError, inspectEngineGraph } from '../../engine-data/graph-contract.js';
import { deny, grantStageInstanceId } from '../../engine-data/gateway-common.js';
import { artifactAliases } from '../../artifact-identity.js';
import { parseCliModels } from '../../cli-models.js';
import { parseTierModels } from '../../tier-models.js';
import { engineArtifactRow } from './artifact-rows.js';
import { readDiscussionContext } from '../../engine-data/discussion-context.js';
import { processSourceSnapshot } from './process-graph.js';
import { questionAnswerAt } from '../../gate-answer.js';

const createOperations = ({ knowledge, discussions, execution, scope, grant, meta }) => {
  const reader = {
    getIntentGraph: (input) => knowledge.readEngineArtifacts(scope, input),
    lookupArtifacts: (input) => knowledge.readEngineArtifacts(scope, input),
    getArtifact: async ({ id }) => {
      const data = await knowledge.getArtifactContent(scope, { artifactId: id });
      return data ? engineArtifactRow(scope, data) : null;
    },
  };
  const readArtifact = async ({ artifactId, logicalKey = null }, required = true) => {
    let data;
    try {
      data = await knowledge.getArtifactContent(scope, { artifactId: logicalKey ?? artifactId });
    } catch (error) {
      if (required && error.code === 'ambiguous_artifact')
        throw new EngineGraphError(
          'Artifact names several current heads; pass its logical key',
          'artifact_ambiguous',
        );
      throw error;
    }
    const row = data && !data.supersededAt ? engineArtifactRow(scope, data) : null;
    if (
      !row ||
      (logicalKey &&
        (row.artifact_logical_key !== logicalKey ||
          ![row.id, row.artifact_logical_key, ...artifactAliases(row)].includes(artifactId)))
    ) {
      if (!required) return null;
      throw new EngineGraphError('Current artifact not found', 'not_found');
    }
    return row;
  };
  const withStageOwner = (write) => {
    if (grant.mode !== 'stage' || !grant.orchestratorRunId || !grant.stageCallbackId)
      deny('stage_ownership_required');
    if (scope.executionId !== scope.intentId) deny('scope_mismatch');
    const ownedStage = grantStageInstanceId(grant, meta);
    return write(
      {
        ...scope,
        stageInstanceId: ownedStage,
        stageId: grant.stageId,
        unitSlug: grant.unitSlug ?? null,
        sectionIndex: grant.sectionIndex ?? null,
      },
      {
        ownership: {
          orchestratorRunId: grant.orchestratorRunId,
          stageInstanceId: ownedStage,
          stageCallbackId: grant.stageCallbackId,
        },
      },
    );
  };
  return Object.freeze({
    getIntentGraph: reader.getIntentGraph,
    lookupArtifacts: reader.lookupArtifacts,
    inspect: (input) => inspectEngineGraph(reader, scope.intentId, input),
    getArtifactToc: ({ id }) => knowledge.getSections(scope, { artifactId: id }),
    getItems: (input) => knowledge.getItems(scope, input),
    getCoverage: (input) => knowledge.getCoverage(scope, input),
    getTeamKnowledge: (input) => knowledge.getTeamKnowledge(scope, input),
    getLearningRules: () => knowledge.getLearningRules(scope),
    getArtifactContent: (input) => readArtifact(input),
    getArtifactForEdit: (input) => readArtifact(input, false),
    fetchDownstreamClosure: (input) => knowledge.fetchDownstreamClosure(scope, input),
    readCurrentArtifactHeadHashes: () => knowledge.readCurrentArtifactHeadHashes(scope),
    readProjectCliConfig: async () => {
      const project = await knowledge.getProject(scope.projectId);
      const cliModels = parseCliModels(project?.cliModels ?? {});
      const tierModels = parseTierModels(project?.tierModels ?? {});
      return {
        agentCli: project?.agentCli || null,
        cliModels: Object.keys(cliModels).length ? cliModels : null,
        tierModels: Object.keys(tierModels).length ? tierModels : null,
      };
    },
    ...(discussions
      ? {
          readDiscussionContext: async (input) => {
            let context;
            try {
              context = await discussions.readEngineContext(scope, input);
            } catch (error) {
              if (error.code === 'DISCUSSION_NOT_FOUND')
                throw new EngineGraphError('Discussion not found', 'not_found');
              throw error;
            }
            const data = context.discussion;
            const discussion = {
              id: data.id,
              title: data.title,
              entity_type: data.entityType,
              entity_id: data.entityId,
              entity_title: data.entityTitle,
              question_index: data.questionIndex ?? undefined,
              intent_id: scope.intentId,
              sprint_id: data.sprintId,
              status: data.status,
              created_at: data.createdAt,
              created_by: data.createdBy,
              created_by_name: data.createdByName,
              last_message_at: data.lastMessageAt,
              resolved_at: data.resolvedAt,
              resolved_by: data.resolvedBy,
              resolved_by_name: data.resolvedByName,
              resolution_summary: data.resolutionSummary,
              outcome_message_id: data.outcomeMessageId,
            };
            return readDiscussionContext({
              discussion,
              thread: context.thread,
              messageId: input.messageId,
              selectedMessageIds: input.selectedMessageIds,
              readArtifact: (reference) => knowledge.readArtifactReference(scope, reference),
              readAnchor: async () => {
                if (data.entityType === 'artifact') {
                  const artifact = await knowledge.getArtifactContent(scope, {
                    artifactId: data.entityId,
                  });
                  return artifact ? engineArtifactRow(scope, artifact) : null;
                }
                if (data.entityType === 'question') {
                  const gate = await execution.getHumanTask(scope.intentId, data.entityId);
                  if (!gate) return null;
                  if (gate.executionId !== scope.intentId)
                    throw new EngineGraphError('Question not found in this intent', 'not_found');
                  const question = processSourceSnapshot(scope, 'question', gate);
                  if (data.questionIndex != null) {
                    const selected = question.questions?.[data.questionIndex];
                    return selected
                      ? {
                          id: data.entityId,
                          stageInstanceId: question.stageInstanceId,
                          questionIndex: data.questionIndex,
                          question: selected,
                          answer: questionAnswerAt(
                            JSON.stringify(question.answer),
                            data.questionIndex,
                            question.questions.length,
                          ),
                          answeredAt: question.answeredAt,
                          answeredByName: question.answeredByName,
                        }
                      : null;
                  }
                  return {
                    id: data.entityId,
                    intent_id: scope.intentId,
                    stage_instance_id: question.stageInstanceId,
                    questions: JSON.stringify(question.questions ?? []),
                    structured_answer: JSON.stringify(question.answer),
                    answered_at: question.answeredAt,
                    answered_by_name: question.answeredByName,
                    created_at: question.createdAt,
                  };
                }
                return { id: scope.intentId, entityType: 'intent', title: data.entityTitle || '' };
              },
              readIntentMap: async () => {
                const artifacts = (await knowledge.readEngineArtifacts(scope)).toSorted((a, b) =>
                  String(a.updated_at ?? a.created_at ?? '').localeCompare(
                    String(b.updated_at ?? b.created_at ?? ''),
                  ),
                );
                return {
                  artifacts: artifacts.slice(-25).map((artifact) => ({
                    id: artifact.id,
                    artifact_type: artifact.artifact_type,
                    title: artifact.title,
                    status: artifact.status,
                    gist: artifact.gist ?? artifact.summary_gist,
                    claims: artifact.claims ?? artifact.summary_claims,
                  })),
                  questions: context.questions,
                };
              },
            });
          },
        }
      : {}),
    ingestCodeFiles: (input) =>
      withStageOwner((ownerScope, options) =>
        knowledge.ingestCodeFiles(ownerScope, input, options),
      ),
    linkSteeringInfluences: (input) =>
      withStageOwner((ownerScope, options) =>
        knowledge.linkSteeringInfluences(ownerScope, input, options),
      ),
    archiveArtifactsForStages: (input) =>
      withStageOwner((ownerScope, { ownership }) =>
        knowledge.supersedeArtifacts(ownerScope, {
          ...input,
          ownership,
          ifLoopBackStageId: grant.stageId,
        }),
      ),
  });
};

/** Named PostgreSQL operations behind the same signed graph protocol as AWS. */
export const createPostgresGraphGateway = ({
  execution,
  knowledge,
  discussions,
  verifyGrant,
  audit,
}) =>
  createGraphGateway({
    verifyGrant,
    createStore: () => execution,
    audit,
    withOperations: (run, context) =>
      run({
        readAnchor: async () => {
          const anchor = await knowledge.getIntent(context.scope);
          return { exists: Boolean(anchor), projectIds: anchor ? [anchor.projectId] : [] };
        },
        createOperations: () => createOperations({ knowledge, discussions, execution, ...context }),
      }),
  });
