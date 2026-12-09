import { readSpaceStageRoleEnforcement } from '../shared/stage-role-enforcement.js';
import { BUSINESS_ROLES } from '../shared/business-roles.js';
import { spacePermissions } from '../shared/space-permissions.js';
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
import {
  executionMetaKey,
  executionPk,
  isNativeExecution,
  unitPlanKey,
} from '../shared/v2-process-keys.js';
import { stageInstanceId } from '../shared/v2-execution-plan.js';
import { unitStageSkipReason } from '../shared/unit-kind-pruning.js';
import { laterStagesARewindChanges, liveStageIds } from '../shared/restart-fence.js';
import {
  responsiblePeople,
  actorStageAccess,
  isSectionGate,
  sectionGateStageIds,
  sectionGateRoleAccess,
  permitsEveryStage,
  predatesStagePermissions,
  previewStageResponsibilities,
} from '../shared/stage-responsibilities.js';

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

const scopedPlacements = (workflow, scope) => {
  // `order` is a placement's position within its phase, as in the composer.
  const stages = workflow.placements.toSorted(
    (a, b) => (a.phasePath ?? '').localeCompare(b.phasePath ?? '') || a.order - b.order,
  );
  if (!scope) return stages;
  if (!stages.some((stage) => Object.hasOwn(stage.scopeMembership, scope)))
    throw invalid('Unknown workflow scope');
  return stages.filter((stage) => stage.scopeMembership[scope] === 'EXECUTE');
};

const withGateIds = (stage, gates) => ({
  ...stage,
  gateIds: gates
    .filter((gate) => gate.stageInstanceId === stage.stageInstanceId)
    .map((gate) => gate.humanTaskId),
});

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
  if (!plan.valid) throw new Error('Pinned intent plan could not be loaded');
  const namespace = plan.plan.namespace ?? `${meta.workflowId}@${meta.workflowVersion}`;
  const stages = plan.plan.stages.flatMap((stage) => {
    // UNITPLAN contains selected lanes, including ones that have not started.
    // Stage rows describe execution progress; they are not the selected plan.
    if (stage.parallelSection != null && unitPlan.Item) {
      return (
        (unitPlan.Item.units ?? [])
          // Same rule the orchestrator uses to record SKIPPED instances.
          .filter((unit) => !unitStageSkipReason(stage, unit, unitPlan.Item.skipMatrix))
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
            return {
              ...stage,
              stageInstanceId: instance?.sk.slice('STAGE#'.length) ?? plannedId,
            };
          })
      );
    }
    const instance = instances.find((row) => row.stageId === stage.stageId && !row.unitSlug);
    return [
      {
        ...stage,
        stageInstanceId: instance?.sk.slice('STAGE#'.length) ?? stage.stageInstanceId,
      },
    ];
  });
  return { stages, instances, gates, planStages: plan.plan.stages, unitPlan: unitPlan.Item };
};

// Closures imported before importer revision 5 carry no responsibilities and
// stay immutable; publishing a workflow version cannot change this intent.
const assertPreviewDefined = ({ meta, workflow }) => {
  if (meta.methodologyRelease && !workflow.cedarPolicies)
    throw Object.assign(
      new Error(
        "This intent's AI-DLC version predates stage responsibilities, so none are defined for it.",
      ),
      { statusCode: 422 },
    );
};

const loadPreviewStages = async (context) => {
  const { params, workflow } = context;
  if (!params.intentId) return { stages: scopedPlacements(workflow, params.scope) };
  const { stages, gates } = await loadExecutionStages(context);
  return { stages: stages.map((stage) => withGateIds(stage, gates)) };
};

const loadActorStages = async (context) => {
  const { params, meta, workflow } = context;
  let stages;
  let sectionGates = [];
  let execution;
  if (params.intentId && meta.status !== 'DRAFT') {
    execution = await loadExecutionStages(context);
    const { instances, gates, planStages, unitPlan } = execution;
    stages = execution.stages;
    // Answer history still refers to its original instance after a reshape.
    const selected = new Set(stages.map((stage) => stage.stageInstanceId));
    for (const row of instances) {
      const id = row.sk.slice('STAGE#'.length);
      if (selected.has(id)) continue;
      const placement = workflow.placements.find((p) => p.stageId === row.stageId);
      if (placement) stages.push({ ...placement, stageInstanceId: id });
    }
    stages = stages.map((stage) => withGateIds(stage, gates));
    sectionGates = gates.filter(isSectionGate).map((gate) => ({
      gate,
      stageIds: sectionGateStageIds(gate, planStages, unitPlan),
    }));
  } else {
    stages = scopedPlacements(workflow, params.scope);
  }
  // A reshape may select a previously skipped stage. Keep its pinned permissions
  // available to execution controls even before it has an instance.
  const selected = new Set(stages.map((stage) => stage.stageId));
  stages.push(...workflow.placements.filter((stage) => !selected.has(stage.stageId)));
  return { stages, sectionGates, execution };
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

// Whether the actor may decide a stage, as actorStageAccess resolved it.
// A legacy workflow has no stage roles: the space role (unattributedAccess) decides.
const stageDecider = (result, isOwner) => {
  const decideById = new Map(result.stages.map((stage) => [stage.stageId, !!stage.access?.decide]));
  const legacyDecide = !!result.unattributedAccess?.decide;
  return (stageId) => isOwner || (decideById.get(stageId) ?? legacyDecide);
};

// The pending gates a restart supersedes (requirePendingGateDecisions in intents).
const decidesPendingGates = ({ result, rows, gates, decides, isOwner }) =>
  gates
    .filter((gate) => gate.status === 'pending')
    .every((gate) =>
      isSectionGate(gate)
        ? isOwner || !!result.sectionGates[gate.humanTaskId]?.access.decide
        : decides(rows.find((row) => row.sk === `STAGE#${gate.stageInstanceId}`)?.stageId),
    );

// For each plan stage, whether a plain and a guided rewind from it are allowed:
// the stage itself and every later stage the reset would change.
const rewindAccess = ({ order, rows, decides, mayRetire }) => {
  const changedStageIds = (preservePendingCodeCommitRefs) =>
    new Set(
      laterStagesARewindChanges({ rows, laterStageIds: order, preservePendingCodeCommitRefs }),
    );
  const changedByRestart = changedStageIds(true);
  const changedByGuided = changedStageIds(false);
  const mayRewindFrom = (index, changed) =>
    mayRetire &&
    decides(order[index]) &&
    order
      .slice(index + 1)
      .filter((stageId) => changed.has(stageId))
      .every(decides);
  return Object.fromEntries(
    order.map((stageId, index) => [
      stageId,
      {
        restart: mayRewindFrom(index, changedByRestart),
        guided: mayRewindFrom(index, changedByGuided),
      },
    ]),
  );
};

// What the actor may restart, by the rule the intents API enforces
// (requireRestartStageDecisions, on the helpers of shared/restart-fence.js):
// decide on the stages a restart names, on every live stage and on every
// pending gate. Owners skip that fence, so they may do everything here.
const restartAccessFor = ({ result, meta, execution, actor }) => {
  const { instances: rows, gates, planStages } = execution;
  const isOwner = actor?.membershipRole === 'owner';
  const decides = stageDecider(result, isOwner);
  const gatesDecided =
    spacePermissions(actor?.membershipRole).write &&
    decidesPendingGates({ result, rows, gates, decides, isOwner });
  const live = liveStageIds({ meta, rows });
  const mayRetire = gatesDecided && live.every(decides);
  const firstDecidableStageId = planStages.find((stage) => !stage.permissions?.automatic)?.stageId;
  return {
    cancel: mayRetire && (live.length > 0 || decides(firstDecidableStageId)),
    recoveryRetry: gatesDecided,
    reshape: mayRetire,
    rewind: rewindAccess({
      order: planStages.map((stage) => stage.stageId),
      rows,
      decides,
      mayRetire,
    }),
  };
};

const withActorAccess = ({ result, workflow, members, userId, sectionGates, meta, execution }) => {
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
  if (execution) result.restartAccess = restartAccessFor({ result, meta, execution, actor });
  return result;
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
  if (meta.status === 'DRAFT' && meta.configurationPending === true) {
    return { previewOnly: true, enforceStageRoles, roles: BUSINESS_ROLES, stages: [] };
  }
  // A native intent has no workflow to read stages and their roles from, so it
  // is answered as an intent without stage roles: the space rights decide, as
  // `mayActOnStages` does for it.
  const withoutStageRoles = isNativeExecution(meta);
  if (withoutStageRoles || (actorAccess && !enforceStageRoles)) {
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
  const context = await loadResponsibilityContext({ meta, ddb, params });
  const { workflow } = context;
  if (!actorAccess) assertPreviewDefined(context);
  const [selection, members] = await Promise.all([
    actorAccess ? loadActorStages(context) : loadPreviewStages(context),
    loadMembers({ projectId, store, resolveRoles, g }),
  ]);
  let { stages } = selection;
  const { sectionGates, execution } = selection;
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
  return withActorAccess({
    result,
    workflow,
    members,
    userId: event.requestContext.authorizer.claims.sub,
    sectionGates,
    meta,
    // A single-instance lookup lacks the other stages the restart rule needs.
    execution: params.stageInstanceId ? undefined : execution,
  });
};
