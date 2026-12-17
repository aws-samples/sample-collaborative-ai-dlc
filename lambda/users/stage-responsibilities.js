import { readSpaceStageRoleEnforcement } from '../shared/stage-role-enforcement.js';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import gremlin from 'gremlin';
import { getVal } from '../shared/trackers.js';
import { resolveSpaceMemberRoles } from '../shared/member-role-resolver.js';
import { workflowPk } from '../shared/workflows.js';
import { DEFAULT_TENANT, SYSTEM_TENANT } from '../shared/tenant.js';
import { loadWorkflowComposition } from '../shared/v2-workflow-plan.js';
import {
  createIntentMethodologyLoader,
  intentMethodologyOptions,
} from '../shared/intent-methodology.js';
import { executionMetaKey, executionPk, unitPlanKey } from '../shared/v2-process-keys.js';
import {
  earlyResponsibilityView,
  assertResponsibilityPreview,
  stageResponsibilityView,
} from '../shared/stage-responsibility-view.js';

const { P } = gremlin.process;
const s3 = new S3Client({});
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const queryExecutionRows = async (ddb, executionId, prefix) => {
  const rows = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: process.env.V2_EXECUTIONS_TABLE,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
        ExpressionAttributeValues: {
          ':pk': executionPk(executionId),
          ':prefix': prefix,
        },
        ConsistentRead: true,
        ExclusiveStartKey,
      }),
    );
    rows.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return rows;
};

const loadResponsibilityMeta = async ({ projectId, params, g, ddb }) => {
  let meta;
  if (params.intentId) {
    const result = await ddb.send(
      new GetCommand({
        TableName: process.env.V2_EXECUTIONS_TABLE,
        Key: executionMetaKey(params.intentId),
        ConsistentRead: true,
      }),
    );
    meta = result.Item;
    if (!meta || meta.projectId !== projectId)
      throw Object.assign(new Error('Intent not found in this space'), {
        statusCode: 404,
      });
  } else {
    const project = await g.V().has('Project', 'id', projectId).valueMap().next();
    const configuredWorkflow = getVal(project.value, 'workflow_id') || 'aidlc-v2';
    const workflowId = params.workflowId || configuredWorkflow;
    let workflowVersion =
      params.version ||
      (workflowId === configuredWorkflow ? getVal(project.value, 'workflow_version') : null);
    if (!workflowVersion) {
      for (const tenant of [DEFAULT_TENANT, SYSTEM_TENANT]) {
        const result = await ddb.send(
          new GetCommand({
            TableName: process.env.BLOCKS_TABLE,
            Key: { pk: workflowPk(tenant, workflowId), sk: 'META' },
            ConsistentRead: true,
          }),
        );
        if (result.Item) {
          workflowVersion = result.Item.version;
          break;
        }
      }
    }
    if (!Number.isSafeInteger(Number(workflowVersion)) || Number(workflowVersion) < 1)
      throw invalid('A saved workflow version is required');
    meta = { workflowId, workflowVersion: Number(workflowVersion) };
  }
  return meta;
};

const loadResponsibilityContext = async ({ meta, ddb, params }) => {
  const options = {
    ddb,
    tableName: process.env.BLOCKS_TABLE,
    workflowId: meta.workflowId,
    workflowVersion: meta.workflowVersion,
    ...intentMethodologyOptions(meta, {
      s3,
      bucket: process.env.ARTIFACTS_BUCKET,
    }),
  };
  const workflow = await loadWorkflowComposition(options);
  return { meta, workflow, ddb, params };
};

const loadExecutionStages = async ({ ddb, meta, params: { intentId } }) => {
  const loader = createIntentMethodologyLoader({
    ddb,
    tableName: process.env.BLOCKS_TABLE,
    s3,
    bucket: process.env.ARTIFACTS_BUCKET,
  });
  const [plan, instances, gates, unitPlan] = await Promise.all([
    loader.loadPlan(meta),
    queryExecutionRows(ddb, intentId, 'STAGE#'),
    queryExecutionRows(ddb, intentId, 'HUMAN#'),
    ddb.send(
      new GetCommand({
        TableName: process.env.V2_EXECUTIONS_TABLE,
        Key: unitPlanKey(intentId),
        ConsistentRead: true,
      }),
    ),
  ]);
  return { plan, instances, gates, unitPlan: unitPlan.Item };
};

const loadMembers = async ({ projectId, store, resolveRoles, g }) => {
  const members = await resolveSpaceMemberRoles({
    spaceId: projectId,
    store,
    resolveRoles,
  });
  if (!members.length) return [];
  const people = await g
    .V()
    .has('User', 'id', P.within(...members.map((member) => member.userId)))
    .valueMap('id', 'name', 'email')
    .toList();
  const byId = new Map(people.map((person) => [getVal(person, 'id'), person]));
  return members.map((member) => {
    const person = byId.get(member.userId);
    return { ...member, name: getVal(person, 'name'), email: getVal(person, 'email') };
  });
};

export const getStageResponsibilities = async ({
  event,
  g,
  ddb,
  store,
  resolveRoles,
  actorRole,
}) => {
  const { projectId } = event.pathParameters;
  const params = event.queryStringParameters || {};
  const actorAccess = params.actorAccess === 'true';
  const [meta, { enforceStageRoles }] = await Promise.all([
    loadResponsibilityMeta({ projectId, params, g, ddb }),
    readSpaceStageRoleEnforcement(ddb, projectId),
  ]);
  const early = earlyResponsibilityView({ meta, actorRole, actorAccess, enforceStageRoles });
  if (early) return early;
  const context = await loadResponsibilityContext({ meta, ddb, params });
  const { workflow } = context;
  if (!actorAccess) assertResponsibilityPreview(context);
  const [execution, members] = await Promise.all([
    params.intentId && (!actorAccess || meta.status !== 'DRAFT')
      ? loadExecutionStages(context)
      : undefined,
    loadMembers({ projectId, store, resolveRoles, g }),
  ]);
  return stageResponsibilityView({
    meta,
    workflow,
    members,
    params,
    execution,
    enforceStageRoles,
    userId: actorAccess ? event.requestContext.authorizer.claims.sub : undefined,
  });
};
