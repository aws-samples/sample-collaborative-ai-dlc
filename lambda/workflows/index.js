import {
  DEFAULT_STAGE_PERMISSIONS,
  normalizeStagePermissions,
  generateStagePolicies,
  assertWorkflowItemSize,
} from '../shared/stage-responsibilities.js';
import { BUSINESS_ROLES } from '../shared/business-roles.js';
// Composition over the block library: a workflow references and arranges
// library blocks (a grouping tree + skill placements + scope/guardrail refs).
// Workflows share the blocks table (WF#… partitions); one Query loads the
// whole composition. S3 is read only for AI-DLC release closures (and, for the
// release contents routes, the bodies those closures list).
//
// Routes (all behind the Cognito authorizer):
//   GET    /workflows                              list (GSI1)
//   POST   /workflows                              create (META, optional fork)
//   GET    /workflows/{workflowId}[?version=N]     full composition (live or immutable snapshot)
//   PUT    /workflows/{workflowId}                 update META
//   DELETE /workflows/{workflowId}                 delete the whole partition
//   PUT    /workflows/{workflowId}/groupings       replace the grouping tree
//   POST   /workflows/{workflowId}/placements      add a skill placement
//   PUT    /workflows/{workflowId}/placements/{skillId}    update a placement
//   DELETE /workflows/{workflowId}/placements/{skillId}    remove a placement
//   PUT    /workflows/{workflowId}/scopes/{scopeId}/membership bulk replace membership
//   GET    /workflows/{workflowId}/compiled[?version=N]    derived views (live or snapshot)
//   GET    /workflows/{workflowId}/execution-preview?scope=<scope>[&version=N][&skip=a,b]
//
// The compiled, execution-preview and validate-grid reads also take
// `?release=<id>` (a pinned intent's own closure) or `?libraryRelease=<id>`
// (the live workflow previewed over a release's library, for authoring).
//
// The AI-DLC release registry rides this lambda because
// it lives in the same blocks table and shares the platform-admin guard:
//   GET    /aidlc-releases                     list (admin sees every record)
//   POST   /aidlc-releases                     register a published release
//                                              ({profileId} or {custom:{…}})
//   PATCH  /aidlc-releases/{releaseId}         support-state decision, or a closure
//                                              upgrade with {importerRevision} (CAS)
//   GET    /aidlc-releases/{releaseId}/blocks[?type=agent,stage]
//                                              the release's catalog, read-only
//   GET    /aidlc-releases/{releaseId}/blocks/{type}/{blockId}
//                                              one catalog block with its body
//   GET    /aidlc-release-channels             stable/candidate/preview pointers
//   PUT    /aidlc-release-channels/{channel}   move a pointer (CAS)
//   DELETE /aidlc-release-channels/{channel}   clear a pointer (CAS)
//   GET    /aidlc-release-profiles             allowlisted profiles + publish state
//
// SYSTEM-owned workflows are the imported baseline: read-only through the API
// and replaceable by the seed job. User-created or forked workflows live under
// the shared `default` owner. Reads fall back to SYSTEM; writes never do.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  BatchWriteCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { buildResponse } from '../shared/response.js';
import { isPlatformAdmin, requirePlatformAdmin } from '../shared/authz.js';
import {
  clearChannel,
  getChannels,
  getRelease,
  isAccessDenied,
  isReleaseRegistryError,
  isSelectableRecord,
  listRegistrableProfiles,
  listReleases,
  registerCustomRelease,
  registerRelease,
  releasePinFromRecord,
  ReleaseRegistryError,
  releaseToSelectionApi,
  setChannel,
  updateRelease,
  upgradeReleaseClosure,
} from '../shared/release-registry.js';
import {
  inspectReleaseClosure,
  loadReleaseClosure,
  ReleaseResolverError,
  resolveMethodologyLibrary,
} from '../shared/release-resolver.js';
import { bodyToString, isNotFound } from '../shared/methodology-catalog.js';
import { AIDLC_RELEASE_IMPORTER_REVISION } from '../shared/aidlc-release.js';
import { DEFAULT_TENANT, resolveTenant, SYSTEM_TENANT } from '../shared/tenant.js';
import {
  META,
  workflowPk,
  workflowVersionPrefix,
  workflowVersionSk,
  isWorkflowVersionSk,
  liveSkFromVersionSk,
  phaseSk,
  placementSk,
  scopeRefSk,
  ruleRefSk,
  workflowGsi1Pk,
  validateId,
  validateName,
  validatePhaseNode,
} from '../shared/workflows.js';
import {
  BLOCK_TYPES,
  blockPk,
  catalogGsi1Pk,
  LATEST,
  normalizeType,
  RELEASE_LIBRARY_TYPES,
  RULE_LAYERS,
  sha256,
  versionSk,
} from '../shared/blocks.js';
import { compileWorkflow, inapplicableReason } from '../shared/compile.js';
import { buildExecutionPlan, catalogAuthorsAidlcSettings } from '../shared/v2-execution-plan.js';
import { normalizeComposedGrid } from '../shared/composed-grid.js';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ persistentKeys: { component: 'workflows' } });

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});
const s3 = new S3Client({});
const blocksTable = () => process.env.BLOCKS_TABLE;
const artifactsBucket = () => process.env.ARTIFACTS_BUCKET || '';
const aidlcReleasePinning = () => process.env.AIDLC_RELEASE_PINNING || 'off';
const getClaims = (event) => event?.requestContext?.authorizer?.claims || {};
const getRequestedVersion = (event) => {
  const raw = event?.queryStringParameters?.version;
  if (raw == null || raw === '') return { version: null };
  const version = Number(raw);
  if (!Number.isInteger(version) || version < 1) {
    return { error: 'version must be a positive integer' };
  }
  return { version };
};

const parseBody = (event) => {
  if (!event.body) return {};
  try {
    return JSON.parse(event.body);
  } catch {
    return undefined;
  }
};

// Chunk an array of write requests into BatchWrite-sized groups (25 max).
const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

const batchWrite = async (requests) => {
  for (const request of requests) {
    if (request.PutRequest) assertWorkflowItemSize(request.PutRequest.Item);
  }
  for (const group of chunk(requests, 25)) {
    let pending = { [blocksTable()]: group };
    for (let attempt = 0; Object.keys(pending).length; attempt++) {
      if (attempt >= 8) throw new Error('Workflow writes remained unprocessed');
      const result = await ddb.send(new BatchWriteCommand({ RequestItems: pending }));
      pending = Object.fromEntries(
        Object.entries(result.UnprocessedItems ?? {}).filter(([, items]) => items.length),
      );
      if (Object.keys(pending).length)
        await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
    }
  }
};

// Every item in a workflow partition (used by load + delete).
const queryPartition = async (tenant, workflowId, opts = {}) => {
  const params = {
    TableName: blocksTable(),
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: { ':pk': workflowPk(tenant, workflowId) },
  };
  if (opts.skBeginsWith) {
    params.KeyConditionExpression += ' AND begins_with(sk, :sk)';
    params.ExpressionAttributeValues[':sk'] = opts.skBeginsWith;
  }
  if (opts.projection) params.ProjectionExpression = opts.projection;
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({ ...params, ConsistentRead: true, ExclusiveStartKey }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const isLiveWorkflowItem = (item) => !isWorkflowVersionSk(item.sk);

const queryLivePartition = async (tenant, workflowId, opts = {}) =>
  (await queryPartition(tenant, workflowId, opts)).filter(isLiveWorkflowItem);

const querySnapshotPartition = async (tenant, workflowId, version) =>
  (await queryPartition(tenant, workflowId, { skBeginsWith: workflowVersionPrefix(version) })).map(
    (item) => ({ ...item, sk: liveSkFromVersionSk(item.sk) }),
  );

const queryWorkflowItems = async (tenant, workflowId, version = null) =>
  version == null
    ? queryLivePartition(tenant, workflowId)
    : querySnapshotPartition(tenant, workflowId, version);

// Strongly consistent: a save chooses the next version from this read, so it
// must see the version a previous request just published.
const loadMeta = async (tenant, workflowId) => {
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: blocksTable(),
      Key: { pk: workflowPk(tenant, workflowId), sk: META },
      ConsistentRead: true,
    }),
  );
  return Item || null;
};

const loadPlacedStageVersion = async (placement) => {
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: blocksTable(),
      Key: {
        pk: blockPk(placement.stageTenant ?? SYSTEM_TENANT, 'STAGE', placement.stageId),
        sk: LATEST,
      },
    }),
  );
  return Item?.version ?? null;
};

const buildSnapshotItems = async (liveItems, version) => {
  const stageVersionByPlacement = new Map();
  const placements = liveItems.filter(
    (item) => item.type === 'StagePlacement' && item.pinnedVersion == null,
  );
  const versions = await Promise.all(placements.map(loadPlacedStageVersion));
  placements.forEach((placement, index) => {
    stageVersionByPlacement.set(placement.sk, versions[index]);
  });

  return liveItems.map((item) => {
    const snapshot = { ...item, sk: workflowVersionSk(version, item.sk), version };
    // Snapshots are not catalog rows; only live META should appear in GSI1 lists.
    delete snapshot.GSI1PK;
    delete snapshot.GSI1SK;
    if (snapshot.type === 'StagePlacement' && snapshot.pinnedVersion == null) {
      snapshot.pinnedVersion = stageVersionByPlacement.get(item.sk);
    }
    return snapshot;
  });
};

// A version becomes visible through its versioned META, which readers require.
// The snapshot items are written first; the versioned META and the live META
// are then committed together in one transaction, only if that version does not
// exist yet. An interrupted save therefore never exposes a partial snapshot nor
// publishes a version the live META does not point to, and a concurrent save
// that computed the same version number is rejected instead of replacing the
// published META and its policies.
const publishWorkflowVersion = async (tenant, workflowId, version, snapshots, liveItems) => {
  const markerSk = workflowVersionSk(version, META);
  const marker = snapshots.find((item) => item.sk === markerSk);
  const liveMeta = liveItems.find((item) => item.sk === META);
  // Rows already under this version are either a published version (stop
  // without writing) or the leftovers of a failed attempt, which must not
  // survive into this snapshot, such as a stage deleted since.
  const existing = await queryPartition(tenant, workflowId, {
    skBeginsWith: workflowVersionPrefix(version),
  });
  if (existing.some((item) => item.sk === markerSk)) throw workflowChanged();
  const snapshotKeys = new Set(snapshots.map((item) => item.sk));
  await batchWrite([
    ...existing
      .filter((item) => !snapshotKeys.has(item.sk))
      .map((item) => ({ DeleteRequest: { Key: { pk: item.pk, sk: item.sk } } })),
    ...[
      ...snapshots.filter((item) => item !== marker),
      ...liveItems.filter((item) => item !== liveMeta),
    ].map((Item) => ({ PutRequest: { Item } })),
  ]);
  assertWorkflowItemSize(marker);
  assertWorkflowItemSize(liveMeta);
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: blocksTable(),
              Item: marker,
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          { Put: { TableName: blocksTable(), Item: liveMeta } },
        ],
      }),
    );
  } catch (error) {
    const conflict =
      error.name === 'TransactionCanceledException' &&
      error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed';
    if (!conflict) throw error;
    throw workflowChanged();
  }
};

const workflowChanged = () =>
  Object.assign(new Error('The workflow changed while saving. Reload it and try again.'), {
    statusCode: 409,
  });

const bumpWorkflowVersion = async (tenant, workflowId, metaOverrides = {}) => {
  const current = await loadMeta(tenant, workflowId);
  if (!current) return null;
  const meta = {
    ...current,
    ...metaOverrides,
    version: (current.version ?? 1) + 1,
    updatedAt: new Date().toISOString(),
  };
  const children = (await queryLivePartition(tenant, workflowId)).filter(
    (item) => item.sk !== META,
  );
  // Generate only for a NEW version. Reads/restarts always use stored text.
  meta.cedarPolicies = generateStagePolicies(
    children.filter((item) => item.type === 'StagePlacement'),
  );
  const liveItems = [meta, ...children];
  const snapshots = await buildSnapshotItems(liveItems, meta.version);
  // Children were read for the snapshot, not changed by this save. Writing
  // them back would overwrite a concurrent placement update or deletion.
  await publishWorkflowVersion(tenant, workflowId, meta.version, snapshots, [meta]);
  return meta;
};

// Read resolution: a workflow visible to the user library is either its own
// `default` copy or the SYSTEM baseline (a fork shadows the imported baseline).
// Returns the owning namespace + meta.
const resolveWorkflow = async (tenant, workflowId) => {
  const own = await loadMeta(tenant, workflowId);
  if (own) return { owner: tenant, meta: own };
  if (tenant !== SYSTEM_TENANT) {
    const sys = await loadMeta(SYSTEM_TENANT, workflowId);
    if (sys) return { owner: SYSTEM_TENANT, meta: sys };
  }
  return null;
};

// ─── Handlers ───

const listWorkflows = async (event, res, tenant) => {
  const tenants = tenant === SYSTEM_TENANT ? [SYSTEM_TENANT] : [tenant, SYSTEM_TENANT];
  const results = await Promise.all(
    tenants.map((t) =>
      ddb.send(
        new QueryCommand({
          TableName: blocksTable(),
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk',
          ExpressionAttributeValues: { ':pk': workflowGsi1Pk(t) },
        }),
      ),
    ),
  );
  const workflows = results.flatMap((r) => r.Items || []).map(metaToApi);
  return res(200, { workflows });
};

const getWorkflow = async (event, res, tenant, workflowId) => {
  const requested = getRequestedVersion(event);
  if (requested.error) return res(400, { error: requested.error });
  const resolved = await resolveWorkflow(tenant, workflowId);
  if (!resolved) return res(404, { error: 'Not found' });
  const items = await queryWorkflowItems(resolved.owner, workflowId, requested.version);
  if (requested.version != null && items.length === 0)
    return res(404, { error: 'Version not found' });
  return res(200, composeWorkflow(resolved.owner, items));
};

const createWorkflow = async (event, res, tenant) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });

  const id = input.id ?? input.slug;
  const idError = validateId(id);
  if (idError) return res(400, { error: idError });
  const nameError = validateName(input.name);
  if (nameError) return res(400, { error: nameError });

  if (await loadMeta(tenant, id)) return res(409, { error: 'Workflow already exists' });

  // Fork: copy the source workflow's grouping tree + placements + refs.
  let sourceItems = [];
  if (input.basedOn) {
    const src = await resolveWorkflow(tenant, input.basedOn);
    if (!src) return res(400, { error: 'basedOn workflow not found' });
    sourceItems = (await queryLivePartition(src.owner, input.basedOn)).filter((i) => i.sk !== META);
  }

  const now = new Date().toISOString();
  const meta = {
    pk: workflowPk(tenant, id),
    sk: META,
    type: 'Workflow',
    tenantId: tenant,
    workflowId: id,
    name: input.name,
    objective: typeof input.objective === 'string' ? input.objective : '',
    basedOn: input.basedOn ?? null,
    defaultScope: input.defaultScope ?? null,
    status: 'DRAFT',
    version: 1,
    createdAt: now,
    updatedAt: now,
    GSI1PK: workflowGsi1Pk(tenant),
    GSI1SK: input.name,
  };

  const liveItems = [meta];
  for (const item of sourceItems) {
    liveItems.push({
      ...item,
      pk: workflowPk(tenant, id),
      ...(item.type === 'StagePlacement'
        ? {
            // Absent: saved before responsibilities, so the copy gets defaults.
            // null: explicitly without responsibilities, kept as is.
            permissions:
              item.permissions !== undefined
                ? item.permissions
                : (DEFAULT_STAGE_PERMISSIONS[item.stageId] ?? null),
          }
        : {}),
    });
  }
  // A copy is a new workflow: like every new version, it generates and stores
  // its own policy from the roles copied onto its placements.
  meta.cedarPolicies = generateStagePolicies(
    liveItems.filter((item) => item.type === 'StagePlacement'),
  );
  const snapshotItems = await buildSnapshotItems(liveItems, meta.version);
  await publishWorkflowVersion(tenant, id, meta.version, snapshotItems, liveItems);
  return res(201, metaToApi(meta));
};

const updateWorkflow = async (event, res, tenant, workflowId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });

  const current = await loadMeta(tenant, workflowId);
  if (!current) return res(404, { error: 'Not found' });
  if (input.name != null) {
    const nameError = validateName(input.name);
    if (nameError) return res(400, { error: nameError });
  }

  if (input.applyDefaultPermissions === true) {
    const items = await queryLivePartition(tenant, workflowId);
    const placements = items
      .filter((item) => item.type === 'StagePlacement')
      .map((item) => ({
        ...item,
        permissions:
          item.permissions !== undefined
            ? item.permissions
            : (DEFAULT_STAGE_PERMISSIONS[item.stageId] ?? null),
      }));
    generateStagePolicies(placements);
    for (const placement of placements) {
      const previous = items.find((item) => item.sk === placement.sk);
      // An explicit null means "no responsibilities" and is never overwritten.
      if (previous.permissions !== undefined) continue;
      assertWorkflowItemSize(placement);
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: blocksTable(),
            Key: { pk: placement.pk, sk: placement.sk },
            UpdateExpression: 'SET #permissions = :permissions',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(#permissions)',
            ExpressionAttributeNames: { '#permissions': 'permissions' },
            ExpressionAttributeValues: { ':permissions': placement.permissions },
          }),
        );
      } catch (error) {
        // Deletion or a newly assigned mapping wins over initialization.
        if (error.name !== 'ConditionalCheckFailedException') throw error;
      }
    }
  }
  const meta = await bumpWorkflowVersion(tenant, workflowId, {
    name: input.name ?? current.name,
    objective: input.objective ?? current.objective,
    defaultScope: input.defaultScope ?? current.defaultScope,
    status: input.status ?? current.status,
    GSI1SK: input.name ?? current.name,
  });
  return res(200, metaToApi(meta));
};

const deleteWorkflow = async (event, res, tenant, workflowId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  if (!(await loadMeta(tenant, workflowId))) return res(404, { error: 'Not found' });
  const items = await queryPartition(tenant, workflowId, { projection: 'pk, sk' });
  await batchWrite(items.map((i) => ({ DeleteRequest: { Key: { pk: i.pk, sk: i.sk } } })));
  return res(204, {});
};

// Replace the whole phase tree in one write: the editor sends the full
// ordered, nestable node list, so we write the new PHASE# items and delete any
// the new tree dropped. Phases are defined inline (id + name + kind), not
// referenced from a library — so the node carries its own label.
const putPhases = async (event, res, tenant, workflowId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  if (!(await loadMeta(tenant, workflowId))) return res(404, { error: 'Not found' });
  const input = parseBody(event);
  if (input === undefined || !Array.isArray(input.phases)) {
    return res(400, { error: 'phases must be an array' });
  }
  for (const node of input.phases) {
    const err = validatePhaseNode(node);
    if (err) return res(400, { error: err });
  }

  const puts = input.phases.map((node) => ({
    PutRequest: {
      Item: {
        pk: workflowPk(tenant, workflowId),
        sk: phaseSk(node.path, node.phaseId),
        type: 'Phase',
        phaseId: node.phaseId,
        name: typeof node.name === 'string' ? node.name : node.phaseId,
        kind: node.kind ?? 'phase',
        path: node.path,
        parentPath: node.path.includes('.') ? node.path.split('.').slice(0, -1).join('.') : null,
        order: Number(node.path.split('.').at(-1)),
      },
    },
  }));

  // Only delete phases the new tree no longer contains. A node whose key is
  // unchanged is just overwritten by its Put — a key may not appear in both a
  // delete and a put of the same BatchWrite (DynamoDB rejects it as a
  // duplicate), and re-putting is an idempotent upsert anyway.
  const nextSks = new Set(puts.map((p) => p.PutRequest.Item.sk));
  const existing = await queryPartition(tenant, workflowId, {
    skBeginsWith: 'PHASE#',
    projection: 'pk, sk',
  });
  const deletes = existing
    .filter((i) => !nextSks.has(i.sk))
    .map((i) => ({ DeleteRequest: { Key: { pk: i.pk, sk: i.sk } } }));
  await batchWrite([...deletes, ...puts]);
  await bumpWorkflowVersion(tenant, workflowId);
  const items = await queryLivePartition(tenant, workflowId);
  return res(200, composeWorkflow(tenant, items));
};

// The seeded SYSTEM baseline workflow — the single place that carries the
// upstream stage → scope wiring (derived from each stage's frontmatter
// `scopes` by the seed; the persisted STAGE blocks deliberately do NOT keep
// the field, so the baseline placement is the only recoverable source).
const BASELINE_WORKFLOW_ID = 'aidlc-v2';

// A new placement's default scope membership: copy the SYSTEM baseline
// placement for the same stage. A custom stage (no baseline placement) or a
// lookup failure defaults to {} — the composer then shows it un-wired and the
// user assigns membership by hand, same as before.
const baselineScopeMembership = async (stageId) => {
  try {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: blocksTable(),
        Key: {
          pk: workflowPk(SYSTEM_TENANT, BASELINE_WORKFLOW_ID),
          sk: placementSk(stageId),
        },
      }),
    );
    return Item?.scopeMembership && typeof Item.scopeMembership === 'object'
      ? Item.scopeMembership
      : {};
  } catch {
    return {};
  }
};

const addPlacement = async (event, res, tenant, workflowId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  if (!(await loadMeta(tenant, workflowId))) return res(404, { error: 'Not found' });
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  const stageId = input.stageId;
  if (typeof stageId !== 'string' || !stageId) return res(400, { error: 'stageId is required' });

  const sk = placementSk(stageId);
  const existing = await ddb.send(
    new GetCommand({ TableName: blocksTable(), Key: { pk: workflowPk(tenant, workflowId), sk } }),
  );
  if (existing.Item) return res(409, { error: 'Stage already placed' });

  // No membership in the request (the composer never sends one on add) →
  // default from the SYSTEM baseline instead of {}. Field incident: an empty
  // membership silently excludes the stage from EVERY scope (isInScope needs
  // an explicit EXECUTE), so a stage re-added via the composer never executed
  // again — reverse-engineering ended up un-wired for all scopes.
  const withMembership =
    input.scopeMembership && typeof input.scopeMembership === 'object'
      ? input
      : { ...input, scopeMembership: await baselineScopeMembership(stageId) };
  // Copy authored defaults once, when placing a stage. Later block edits must
  // not change existing workflow mappings or policies.
  let stageTenant = input.stageTenant ?? tenant;
  const readStage = async () =>
    (
      await ddb.send(
        new GetCommand({
          TableName: blocksTable(),
          Key: {
            pk: blockPk(stageTenant, 'STAGE', stageId),
            sk: input.pinnedVersion ? versionSk(Number(input.pinnedVersion)) : LATEST,
          },
        }),
      )
    ).Item;
  let stage = await readStage();
  if (!stage && input.stageTenant === undefined && stageTenant !== SYSTEM_TENANT) {
    stageTenant = SYSTEM_TENANT;
    stage = await readStage();
  }
  const item = buildPlacementItem(tenant, workflowId, stageId, {
    ...withMembership,
    stageTenant,
    permissions: input.permissions === undefined ? stage?.permissions : input.permissions,
  });
  assertWorkflowItemSize(item);
  await ddb.send(new PutCommand({ TableName: blocksTable(), Item: item }));
  await bumpWorkflowVersion(tenant, workflowId);
  return res(201, placementToApi(item));
};

const updatePlacement = async (event, res, tenant, workflowId, stageId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const sk = placementSk(stageId);
  const current = await ddb.send(
    new GetCommand({ TableName: blocksTable(), Key: { pk: workflowPk(tenant, workflowId), sk } }),
  );
  if (!current.Item) return res(404, { error: 'Not found' });
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });

  // A placement saved before responsibilities existed keeps no permissions field
  // until the request maps it or defaults are applied to the whole workflow.
  const permissions =
    input.permissions !== undefined ? input.permissions : current.Item.permissions;
  const item = buildPlacementItem(tenant, workflowId, stageId, {
    ...current.Item,
    ...input,
    permissions: permissions ?? null,
  });
  if (permissions === undefined) delete item.permissions;
  assertWorkflowItemSize(item);
  await ddb.send(new PutCommand({ TableName: blocksTable(), Item: item }));
  await bumpWorkflowVersion(tenant, workflowId);
  return res(200, placementToApi(item));
};

const deletePlacement = async (event, res, tenant, workflowId, stageId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const sk = placementSk(stageId);
  const current = await ddb.send(
    new GetCommand({ TableName: blocksTable(), Key: { pk: workflowPk(tenant, workflowId), sk } }),
  );
  if (!current.Item) return res(404, { error: 'Not found' });
  await ddb.send(
    new DeleteCommand({
      TableName: blocksTable(),
      Key: { pk: workflowPk(tenant, workflowId), sk },
    }),
  );
  await bumpWorkflowVersion(tenant, workflowId);
  return res(204, {});
};

// ── Scope refs ── make a library scope available in this workflow (the
// columns of the scope × skill matrix). Membership itself lives on placements.
const addScopeRef = async (event, res, tenant, workflowId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  if (!(await loadMeta(tenant, workflowId))) return res(404, { error: 'Not found' });
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  const scopeId = input.scopeId;
  if (typeof scopeId !== 'string' || !scopeId) return res(400, { error: 'scopeId is required' });

  const item = {
    pk: workflowPk(tenant, workflowId),
    sk: scopeRefSk(scopeId),
    type: 'ScopeRef',
    scopeId,
    scopeTenant: input.scopeTenant ?? SYSTEM_TENANT,
  };
  assertWorkflowItemSize(item);
  await ddb.send(new PutCommand({ TableName: blocksTable(), Item: item }));
  await bumpWorkflowVersion(tenant, workflowId);
  return res(201, scopeRefToApi(item));
};

const putScopeMembership = async (event, res, tenant, workflowId, scopeId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const current = await loadMeta(tenant, workflowId);
  if (!current) return res(404, { error: 'Not found' });
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  if (!Array.isArray(input.stageIds)) {
    return res(400, { error: 'stageIds must be an array' });
  }
  if (typeof scopeId !== 'string' || !scopeId) return res(400, { error: 'scopeId is required' });

  const selected = new Set();
  for (const stageId of input.stageIds) {
    if (typeof stageId !== 'string' || !stageId) {
      return res(400, { error: 'stageIds must contain non-empty strings' });
    }
    selected.add(stageId);
  }

  const placements = await queryLivePartition(tenant, workflowId, { skBeginsWith: 'PLACEMENT#' });
  const placedIds = new Set(placements.map((p) => p.stageId));
  const unknown = [...selected].filter((stageId) => !placedIds.has(stageId));
  if (unknown.length > 0) {
    return res(400, { error: `stageIds are not placed in this workflow: ${unknown.join(', ')}` });
  }

  const scopeSk = scopeRefSk(scopeId);
  const { Item: existingScopeRef } = await ddb.send(
    new GetCommand({
      TableName: blocksTable(),
      Key: { pk: workflowPk(tenant, workflowId), sk: scopeSk },
    }),
  );

  const requests = placements.map((placement) => ({
    PutRequest: {
      Item: {
        ...placement,
        scopeMembership: {
          ...placement.scopeMembership,
          [scopeId]: selected.has(placement.stageId) ? 'EXECUTE' : 'SKIP',
        },
      },
    },
  }));
  if (!existingScopeRef) {
    requests.push({
      PutRequest: {
        Item: {
          pk: workflowPk(tenant, workflowId),
          sk: scopeSk,
          type: 'ScopeRef',
          scopeId,
          scopeTenant: input.scopeTenant ?? SYSTEM_TENANT,
        },
      },
    });
  }

  await batchWrite(requests);
  await bumpWorkflowVersion(tenant, workflowId, {
    defaultScope: current.defaultScope ?? scopeId,
  });
  const items = await queryLivePartition(tenant, workflowId);
  return res(200, composeWorkflow(tenant, items));
};

const removeScopeRef = async (event, res, tenant, workflowId, scopeId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const meta = await loadMeta(tenant, workflowId);
  if (!meta) return res(404, { error: 'Not found' });
  const sk = scopeRefSk(scopeId);
  const current = await ddb.send(
    new GetCommand({ TableName: blocksTable(), Key: { pk: workflowPk(tenant, workflowId), sk } }),
  );
  if (!current.Item) return res(404, { error: 'Not found' });

  const placements = await queryLivePartition(tenant, workflowId, { skBeginsWith: 'PLACEMENT#' });
  const scopeRefs = await queryLivePartition(tenant, workflowId, { skBeginsWith: 'SCOPEREF#' });
  const nextDefaultScope =
    meta.defaultScope === scopeId
      ? (scopeRefs
          .map((ref) => ref.scopeId)
          .filter((id) => id !== scopeId)
          .toSorted()[0] ?? null)
      : meta.defaultScope;

  const requests = [
    { DeleteRequest: { Key: { pk: workflowPk(tenant, workflowId), sk } } },
    ...placements
      .filter((placement) => Object.hasOwn(placement.scopeMembership ?? {}, scopeId))
      .map((placement) => {
        const scopeMembership = { ...placement.scopeMembership };
        delete scopeMembership[scopeId];
        return { PutRequest: { Item: { ...placement, scopeMembership } } };
      }),
  ];

  await batchWrite(requests);
  await bumpWorkflowVersion(tenant, workflowId, { defaultScope: nextDefaultScope });
  return res(204, {});
};

// ── Rule refs ── layer a library rule into this workflow. Keyed by layer + id
// so the same rule id can't be layered twice; the compiler resolves which
// stages each rule applies to (universal layers everywhere, phase rules by
// matching phase). Layers are V2's resolution chain incl. the two learnings
// tiers (sourced from shared/blocks.js so the enum lives in one place).
const VALID_RULE_LAYERS = new Set(RULE_LAYERS);

// Shape, layer and tenant checks for POST /rules that need no I/O. Returns a
// { status, body } failure, or null when the input is valid.
const ruleRefInputFailure = (input, tenant) => {
  if (input === undefined) return { status: 400, body: { error: 'Invalid JSON body' } };
  if (typeof input.ruleId !== 'string' || !input.ruleId) {
    return { status: 400, body: { error: 'ruleId is required' } };
  }
  if (!VALID_RULE_LAYERS.has(input.layer)) {
    return {
      status: 400,
      body: { error: `layer must be one of ${[...VALID_RULE_LAYERS].join(', ')}` },
    };
  }
  if (
    input.ruleTenant != null &&
    input.ruleTenant !== SYSTEM_TENANT &&
    input.ruleTenant !== tenant
  ) {
    return {
      status: 400,
      body: {
        error: `ruleTenant must be ${SYSTEM_TENANT} or ${tenant}`,
        code: 'invalid_rule_tenant',
      },
    };
  }
  return null;
};

// Resolve the rule the way runs will: over the release library the composer
// previews (`?libraryRelease=`), else over the user library and SYSTEM.
// Returns { rule, libraryReleaseId }, or { failure } when the release read fails.
const resolveRuleForRef = async (event, tenant, ruleId) => {
  const libraryReleaseId = requestedLibraryRelease(event);
  if (!libraryReleaseId) {
    return { rule: await resolveRuleBlock(ruleId, { consistent: true }), libraryReleaseId };
  }
  try {
    const [library, userCopy] = await Promise.all([
      libraryReleaseLibrary({
        releaseId: libraryReleaseId,
        isAdmin: isPlatformAdmin(event),
        tenant,
        placements: [],
      }),
      // The library overlays the user's rules from a GSI query, which cannot be
      // read consistently. The user copy wins over the release's anyway, so read
      // it directly: a rule created a moment ago is found, with its own layer.
      tenant === SYSTEM_TENANT ? null : getLatestRule(tenant, ruleId, { consistent: true }),
    ]);
    return { rule: userCopy ?? library.rulesById?.[ruleId] ?? null, libraryReleaseId };
  } catch (error) {
    return { failure: releaseReadFailure(error) };
  }
};

// Why attach refuses a rule that resolves, worded for the admin. The reasons are
// compileRules' own (inapplicableReason), so attach accepts exactly the rules
// runs load: when the compiler starts applying a layer, attach follows.
const INAPPLICABLE_RULE_ERRORS = {
  layer_unset: (ruleId) =>
    `Rule '${ruleId}' has no layer; set the rule block's layer before attaching it`,
  layer_unsupported: (ruleId, rule) =>
    `Rule '${ruleId}' has layer '${rule.layer}', which runs do not apply; set one of ${[...VALID_RULE_LAYERS].filter((l) => l !== 'stage').join(', ')}`,
  stage_layer: () =>
    'Stage-layer rules are not applied to runs yet; attach a rule of another layer',
  phase_unset: (ruleId) =>
    `Phase rule '${ruleId}' has no phase; set the rule block's phase before attaching it`,
};

const inapplicableFailure = (rule, ruleId, reason) => ({
  status: 400,
  body: { error: INAPPLICABLE_RULE_ERRORS[reason](ruleId, rule), code: `rule_${reason}` },
});

// The resolved rule must exist, be one runs apply, and carry the layer the ref
// names: the compiler applies a rule at its block's own layer, so a ref filed
// under another layer would show the rule where it does not apply. A block with
// no layer, or one outside the chain, fits no layer, so that is reported before
// a mismatch. Returns a failure or null.
const resolvedRuleFailure = (rule, ruleId, layer, libraryReleaseId) => {
  if (!rule) {
    return {
      status: 400,
      body: {
        error: `No rule block '${ruleId}' exists in the rule library${libraryReleaseId ? ' or the release in use' : ''}`,
        code: 'rule_not_found',
      },
    };
  }
  const reason = inapplicableReason(rule);
  if (reason === 'layer_unset' || reason === 'layer_unsupported') {
    return inapplicableFailure(rule, ruleId, reason);
  }
  if (rule.layer !== layer) {
    return {
      status: 400,
      body: {
        error: `Rule '${ruleId}' is a ${rule.layer}-layer rule; attach it at layer '${rule.layer}'`,
        code: 'rule_layer_mismatch',
      },
    };
  }
  return reason ? inapplicableFailure(rule, ruleId, reason) : null;
};

const addRuleRef = async (event, res, tenant, workflowId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  if (!(await loadMeta(tenant, workflowId))) return res(404, { error: 'Not found' });
  const input = parseBody(event);
  const inputFailure = ruleRefInputFailure(input, tenant);
  if (inputFailure) return res(inputFailure.status, inputFailure.body);
  const { ruleId, layer } = input;

  // Runs apply a rule id once, whichever layer its ref is filed under, so a
  // second ref would inject the same body twice.
  const ruleRefs = await queryLivePartition(tenant, workflowId, { skBeginsWith: 'RULEREF#' });
  const attached = ruleRefs.find((ref) => ref.ruleId === ruleId);
  if (attached) {
    return res(409, {
      error: `Rule '${ruleId}' is already attached at layer '${attached.layer}'`,
      code: 'rule_already_attached',
    });
  }

  const { rule, failure, libraryReleaseId } = await resolveRuleForRef(event, tenant, ruleId);
  if (failure) return res(failure.status, failure.body);
  const ruleFailure = resolvedRuleFailure(rule, ruleId, layer, libraryReleaseId);
  if (ruleFailure) return res(ruleFailure.status, ruleFailure.body);

  const item = {
    pk: workflowPk(tenant, workflowId),
    sk: ruleRefSk(layer, ruleId),
    type: 'RuleRef',
    ruleId,
    layer,
    // Provenance only: runs resolve the rule by id, not by this tenant.
    ruleTenant: rule.tenantId ?? SYSTEM_TENANT,
  };
  assertWorkflowItemSize(item);
  await ddb.send(new PutCommand({ TableName: blocksTable(), Item: item }));
  await bumpWorkflowVersion(tenant, workflowId);
  return res(201, ruleRefToApi(item));
};

const removeRuleRef = async (event, res, tenant, workflowId, layer, ruleId) => {
  if (tenant === SYSTEM_TENANT) return res(403, { error: 'SYSTEM workflows are read-only' });
  const sk = ruleRefSk(layer, ruleId);
  const current = await ddb.send(
    new GetCommand({ TableName: blocksTable(), Key: { pk: workflowPk(tenant, workflowId), sk } }),
  );
  if (!current.Item) return res(404, { error: 'Not found' });
  await ddb.send(
    new DeleteCommand({
      TableName: blocksTable(),
      Key: { pk: workflowPk(tenant, workflowId), sk },
    }),
  );
  await bumpWorkflowVersion(tenant, workflowId);
  return res(204, {});
};

// A release read fails closed: an unregistered id is 404 and an unresolvable or
// tampered closure is 409, never a fall back to the live SYSTEM rows (which is
// exactly the methodology the caller asked NOT to see).
const releaseReadFailure = (error) => {
  if (isReleaseRegistryError(error)) {
    // An invisible workflow answers with the SAME body the non-release path uses,
    // so `?release=` can never be used to probe which workflows exist.
    if (error.code === 'release_workflow_not_found') {
      return { status: 404, body: { error: 'Not found' } };
    }
    if (error.code === 'intent_lookup_failed') {
      return {
        status: 502,
        body: { error: 'Intent authorization lookup failed', code: error.code },
      };
    }
    return {
      status: error.code === 'release_not_found' ? 404 : 400,
      body: { error: error.message, code: error.code },
    };
  }
  if (error?.name === 'ReleaseResolverError') {
    return { status: 409, body: { error: error.message, code: error.code } };
  }
  throw error;
};

const releaseReadError = (res, error) => {
  const failure = releaseReadFailure(error);
  return res(failure.status, failure.body);
};

// ── Release-pinned reads ──
//
// A release-pinned intent runs the closure, not the live SYSTEM rows, so its
// compose page must be compiled from the closure too. Passing `?release=<id>`
// makes these read-only views resolve the SAME methodology the intent executes;
// without it every caller keeps the exact DynamoDB behaviour it had before.
//
// The id must name a REGISTERED release, and the closure resolver re-verifies
// every digest, so this cannot be used to read arbitrary bucket content.
//
// An admin may read any registered release (an existing intent may be pinned to a
// demoted one). A non-admin may only name a release `isSelectableRecord` accepts —
// the exact set the release list and the intent picker already show them.
// Existence is not leaked: for a non-admin, "not registered" and "registered but
// not selectable" both raise the SAME `release_not_found`, so the response cannot
// be used to enumerate the registry.
//
// `importerRevision` (the `releaseImporterRevision` query parameter) names WHICH
// of the release's closures to read. An intent pinned before a closure upgrade
// keeps running its original closure, so its compose page must be able to ask
// for that one rather than the record's current pointer. Only closures the
// record has actually pointed at — the current one or an `importerHistory`
// entry — are addressable; anything else is the same `release_not_found`.
const releaseNotFound = (releaseId) =>
  new ReleaseRegistryError(
    'release_not_found',
    `workflows: release ${String(releaseId)} is not registered`,
    { details: { releaseId: String(releaseId ?? '') } },
  );

// The registry record a caller may read: any registered one for an admin, only
// a selectable one for anybody else (the same "not found" either way).
const readableReleaseRecord = async (releaseId, { isAdmin = false } = {}) => {
  const record = await getRelease({ ...registryArgs(), releaseId });
  if (!record || (!isAdmin && !isSelectableRecord(record))) throw releaseNotFound(releaseId);
  return record;
};

const releasePinFor = async (releaseId, { isAdmin = false, importerRevision = null } = {}) => {
  const notFound = () => releaseNotFound(releaseId);
  if (importerRevision !== null && (!Number.isInteger(importerRevision) || importerRevision < 1)) {
    throw new ReleaseRegistryError(
      'release_importer_revision_invalid',
      'workflows: releaseImporterRevision must be a positive integer',
    );
  }
  const record = await readableReleaseRecord(releaseId, { isAdmin });
  if (importerRevision === null || importerRevision === Number(record.importerRevision)) {
    return releasePinFromRecord(record);
  }
  const previous = (record.importerHistory ?? []).find(
    (entry) => Number(entry?.from?.importerRevision) === importerRevision,
  );
  if (!previous) throw notFound();
  return releasePinFromRecord({ ...record, ...previous.from });
};

// A lookup that cannot be completed is a dependency failure (502), never a 404:
// only an answered 4xx or a mismatched intent may read as "release not found".
const intentLookupFailed = () =>
  new ReleaseRegistryError('intent_lookup_failed', 'workflows: intent authorization lookup failed');

const intentPinFor = async ({ event, releaseId, importerRevision, workflowId }) => {
  const query = event?.queryStringParameters ?? {};
  const intentId = typeof query.intentId === 'string' ? query.intentId : '';
  const projectId = typeof query.projectId === 'string' ? query.projectId : '';
  if (!intentId && !projectId) return null;
  const notFound = () =>
    new ReleaseRegistryError(
      'release_not_found',
      `workflows: release ${String(releaseId)} is not registered`,
      { details: { releaseId: String(releaseId ?? '') } },
    );
  if (!intentId || !projectId || !process.env.INTENT_PIN_LOOKUP_FUNCTION) throw notFound();

  let invocation;
  try {
    invocation = await lambda.send(
      new InvokeCommand({
        // A dedicated read-only function, not the intents API. `sub` comes from
        // this request's API Gateway authorizer claims, so the lookup is
        // answered for the authenticated caller and nobody else.
        FunctionName: process.env.INTENT_PIN_LOOKUP_FUNCTION,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ sub: getClaims(event).sub, projectId, intentId })),
      }),
    );
  } catch (error) {
    logger.warn('Intent authorization lookup invoke failed', { error: error?.name });
    throw intentLookupFailed();
  }
  if (invocation.FunctionError) throw intentLookupFailed();
  let response;
  try {
    response = JSON.parse(Buffer.from(invocation.Payload ?? []).toString('utf8'));
  } catch {
    throw intentLookupFailed();
  }
  if (!response || typeof response.statusCode !== 'number' || response.statusCode >= 500) {
    throw intentLookupFailed();
  }
  if (response.statusCode !== 200) throw notFound();

  const intent = response.workflowIntent;
  if (!intent || typeof intent !== 'object') throw intentLookupFailed();
  const pin = intent.methodologyRelease;
  if (
    intent?.id !== intentId ||
    intent?.projectId !== projectId ||
    intent?.workflowId !== workflowId ||
    pin?.releaseId !== releaseId ||
    (importerRevision !== null && Number(pin?.importerRevision) !== importerRevision)
  ) {
    throw notFound();
  }
  return intent;
};

const requestedRelease = (event) => {
  const raw = event?.queryStringParameters?.release;
  return typeof raw === 'string' && raw ? decodePathParam(raw) : null;
};

const requestedReleaseImporterRevision = (event) => {
  const raw = event?.queryStringParameters?.releaseImporterRevision;
  if (raw == null || raw === '') return null;
  return /^\d+$/.test(String(raw)) ? Number(raw) : Number.NaN;
};

const releasePlanInputs = async ({
  event,
  releaseId,
  importerRevision = null,
  tenant,
  workflowId,
  workflowVersion,
  isAdmin,
}) => {
  // The release decides the METHODOLOGY, never the authorization: the caller must
  // still be able to see this workflow, exactly as on the non-release path.
  const resolved = await resolveWorkflow(tenant, workflowId);
  if (!resolved) {
    throw new ReleaseRegistryError(
      'release_workflow_not_found',
      `workflows: workflow ${String(workflowId)} is not visible to this caller`,
      { details: { workflowId: String(workflowId ?? '') } },
    );
  }
  const intent = await intentPinFor({ event, releaseId, importerRevision, workflowId });
  const methodologyRelease =
    intent?.methodologyRelease ?? (await releasePinFor(releaseId, { isAdmin, importerRevision }));
  const closure = await loadReleaseClosure({
    s3,
    bucket: artifactsBucket(),
    methodologyRelease,
    ddb,
    tableName: blocksTable(),
  });
  const resolvedLibrary = await resolveMethodologyLibrary({
    closure,
    ddb,
    tableName: blocksTable(),
    tenant,
    workflowId,
    workflowVersion:
      intent?.workflowVersion ?? workflowVersion ?? closure.catalog?.workflow?.workflowVersion ?? 1,
    methodologyPins: intent?.methodologyPins ?? null,
  });
  const { workflow, library } = resolvedLibrary;
  const compiled = compileWorkflow(
    workflow.placements,
    workflow.scopeRefs.map((scopeRef) => scopeRef.scopeId),
    library.stagesById,
    library.artifactsById,
    workflow.ruleRefs,
    library.rulesById,
  );
  return { workflow, library, compiled, phases: workflow.phases ?? [] };
};

// ── Authoring previews against a release (issue #607) ──
//
// The composer edits the MUTABLE workflow. `?release=` cannot preview it: that
// path reads the workflow's immutable snapshot and refuses user stages without
// a pinned version, which a live draft does not have. `?libraryRelease=<id>`
// previews the live workflow the way an intent created now, pinned to that
// release, would resolve it (intents snapshotUserMethodologyPins + the release
// resolver):
//   - the release closure is the base library; the SYSTEM rows are never read;
//   - the caller's own blocks (the `default` library, V#latest) overlay it,
//     as the pins an intent snapshots at create time do;
//   - SYSTEM placements resolve from the closure, user placements from the
//     user library (their pinned version, else V#latest).
// So a custom stage naming an agent that only the release ships resolves here
// exactly as it will when the pinned intent runs. The id is gated the same way
// as `?release=`: any registered release for an admin, only a selectable one
// for anybody else.
const requestedLibraryRelease = (event) => {
  const raw = event?.queryStringParameters?.libraryRelease;
  return typeof raw === 'string' && raw ? decodePathParam(raw) : null;
};

const queryTenantCatalog = async (tenant, type) => {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: blocksTable(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': catalogGsi1Pk(tenant, type) },
        ExclusiveStartKey,
      }),
    );
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
};

const byBlockId = (items) =>
  Object.fromEntries((items ?? []).map((item) => [item.blockId ?? item.id, item]));

const libraryReleaseLibrary = async ({ releaseId, isAdmin, tenant, placements }) => {
  const methodologyRelease = await releasePinFor(releaseId, { isAdmin });
  const closure = await loadReleaseClosure({
    s3,
    bucket: artifactsBucket(),
    methodologyRelease,
    ddb,
    tableName: blocksTable(),
  });
  const overlayTypes = Object.keys(RELEASE_LIBRARY_TYPES).filter((type) => type !== 'STAGE');
  const userTenant = tenant === SYSTEM_TENANT ? null : tenant;
  const [overlays, userStages] = await Promise.all([
    Promise.all(
      overlayTypes.map((type) => (userTenant ? queryTenantCatalog(userTenant, type) : [])),
    ),
    loadStages(
      placements.filter((placement) => (placement.stageTenant ?? SYSTEM_TENANT) !== SYSTEM_TENANT),
    ),
  ]);
  const library = {};
  overlayTypes.forEach((type, index) => {
    library[RELEASE_LIBRARY_TYPES[type]] = {
      ...byBlockId(closure.blocksByType?.[type]),
      ...byBlockId(overlays[index]),
    };
  });
  const releaseStages = byBlockId(closure.blocksByType?.STAGE);
  const stagesById = {};
  for (const placement of placements) {
    const stage =
      (placement.stageTenant ?? SYSTEM_TENANT) === SYSTEM_TENANT
        ? releaseStages[placement.stageId]
        : userStages[placement.stageId];
    if (stage) stagesById[placement.stageId] = stage;
  }
  library.stagesById = stagesById;
  // Same provenance flags the release branch sets, so release-authored scope
  // policy and runtime-file capabilities preview as they will run.
  library.fromRelease = true;
  library.runtimeFilePaths = [...(closure.runtimeFiles?.keys() ?? [])].toSorted();
  return library;
};

const conflictingReleaseParams = (event) =>
  requestedRelease(event) && requestedLibraryRelease(event)
    ? { status: 400, body: { error: 'release and libraryRelease cannot be combined' } }
    : null;

// ── Compiled views ── derive scope-grid + autonomy-profile + stage-graph from
// the placements, scope refs, and the library Stage blocks they reference.
// Computed on demand (no cache yet); the pure compilers live in shared/compile.
const getCompiled = async (event, res, tenant, workflowId) => {
  const conflict = conflictingReleaseParams(event);
  if (conflict) return res(conflict.status, conflict.body);
  const releaseId = requestedRelease(event);
  if (releaseId) {
    const requested = getRequestedVersion(event);
    if (requested.error) return res(400, { error: requested.error });
    try {
      const inputs = await releasePlanInputs({
        event,
        releaseId,
        importerRevision: requestedReleaseImporterRevision(event),
        tenant,
        workflowId,
        workflowVersion: requested.version,
        isAdmin: isPlatformAdmin(event),
      });
      return res(200, { ...inputs.compiled, phases: inputs.phases });
    } catch (error) {
      return releaseReadError(res, error);
    }
  }
  const requested = getRequestedVersion(event);
  if (requested.error) return res(400, { error: requested.error });
  const resolved = await resolveWorkflow(tenant, workflowId);
  if (!resolved) return res(404, { error: 'Not found' });
  const items = await queryWorkflowItems(resolved.owner, workflowId, requested.version);
  if (requested.version != null && items.length === 0)
    return res(404, { error: 'Version not found' });

  const placements = items.filter((i) => i.sk.startsWith('PLACEMENT#')).map(placementToApi);
  const scopeSlugs = items.filter((i) => i.sk.startsWith('SCOPEREF#')).map((i) => i.scopeId);
  const ruleRefs = items.filter((i) => i.sk.startsWith('RULEREF#')).map(ruleRefToApi);

  const libraryReleaseId = requestedLibraryRelease(event);
  if (libraryReleaseId) {
    try {
      const library = await libraryReleaseLibrary({
        releaseId: libraryReleaseId,
        isAdmin: isPlatformAdmin(event),
        tenant,
        placements,
      });
      return res(200, {
        ...compileWorkflow(
          placements,
          scopeSlugs,
          library.stagesById,
          library.artifactsById,
          ruleRefs,
          library.rulesById,
        ),
        libraryRelease: libraryReleaseId,
      });
    } catch (error) {
      return releaseReadError(res, error);
    }
  }

  // Batch-get the referenced Stage library blocks (V#latest), keyed by id; the
  // artifact vocabulary (so the graph can flag unknown/typo names); and the
  // referenced Rule blocks (so the rule view can resolve layers + phase match).
  const stagesById = await loadStages(placements);
  const artifactsById = await loadArtifacts(resolved.owner);
  const rulesById = await loadRules(ruleRefs);
  const compiled = compileWorkflow(
    placements,
    scopeSlugs,
    stagesById,
    artifactsById,
    ruleRefs,
    rulesById,
  );
  return res(200, compiled);
};

// Load everything buildExecutionPlan needs for one workflow version: the
// assembled composition, the referenced library blocks, and the compiled
// editor view. Shared by the execution preview (GET, scope+skip query) and
// the composed-grid dry run (POST, grid in body).
const loadPlanInputs = async (event, tenant, workflowId) => {
  const requested = getRequestedVersion(event);
  if (requested.error) return { status: 400, body: { error: requested.error } };
  const conflict = conflictingReleaseParams(event);
  if (conflict) return conflict;
  const releaseId = requestedRelease(event);
  if (releaseId) {
    try {
      return await releasePlanInputs({
        event,
        releaseId,
        importerRevision: requestedReleaseImporterRevision(event),
        tenant,
        workflowId,
        workflowVersion: requested.version,
        isAdmin: isPlatformAdmin(event),
      });
    } catch (error) {
      return releaseReadFailure(error);
    }
  }
  const resolved = await resolveWorkflow(tenant, workflowId);
  if (!resolved) return { status: 404, body: { error: 'Not found' } };
  const items = await queryWorkflowItems(resolved.owner, workflowId, requested.version);
  if (requested.version != null && items.length === 0)
    return { status: 404, body: { error: 'Version not found' } };

  const workflow = composeWorkflow(resolved.owner, items);
  const placements = workflow.placements;
  const ruleRefs = workflow.ruleRefs;
  const scopeSlugs = workflow.scopeRefs.map((scopeRef) => scopeRef.scopeId);

  const libraryReleaseId = requestedLibraryRelease(event);
  if (libraryReleaseId) {
    try {
      const library = await libraryReleaseLibrary({
        releaseId: libraryReleaseId,
        isAdmin: isPlatformAdmin(event),
        tenant,
        placements,
      });
      const compiled = compileWorkflow(
        placements,
        scopeSlugs,
        library.stagesById,
        library.artifactsById,
        ruleRefs,
        library.rulesById,
      );
      return { workflow, library, compiled, libraryRelease: libraryReleaseId };
    } catch (error) {
      return releaseReadFailure(error);
    }
  }

  const [stagesById, artifactsById, rulesById, agentsById, sensorsById] = await Promise.all([
    loadStages(placements),
    loadArtifacts(resolved.owner),
    loadRules(ruleRefs),
    loadCatalogByType(resolved.owner, 'AGENT'),
    loadCatalogByType(resolved.owner, 'SENSOR'),
  ]);
  const compiled = compileWorkflow(
    placements,
    scopeSlugs,
    stagesById,
    artifactsById,
    ruleRefs,
    rulesById,
  );
  return {
    workflow,
    // No `scopesById`: the per-scope execution policy releases ≥2.6.18 author is
    // gated on `library.fromRelease`, which only the release branch above sets, so
    // loading SCOPE blocks here would cost a query that nothing can read.
    library: { stagesById, artifactsById, rulesById, agentsById, sensorsById },
    compiled,
  };
};

const getExecutionPreview = async (event, res, tenant, workflowId) => {
  const scope = event?.queryStringParameters?.scope;
  if (typeof scope !== 'string' || !scope) {
    return res(400, { error: 'scope query parameter is required' });
  }
  // Optional per-intent skip overlay preview (`skip=a,b,c`): lets the intent
  // creation UI dry-run a stage deselection and show the resulting warnings
  // (expected-absent inputs, degraded sections) BEFORE the intent exists.
  const skipParam = event?.queryStringParameters?.skip;
  const skipStageIds =
    typeof skipParam === 'string' && skipParam.trim()
      ? [
          ...new Set(
            skipParam
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ]
      : null;

  const inputs = await loadPlanInputs(event, tenant, workflowId);
  if (inputs.status) return res(inputs.status, inputs.body);

  const preview = buildExecutionPlan({
    workflow: inputs.workflow,
    scope,
    library: inputs.library,
    compiled: inputs.compiled,
    ...(skipStageIds ? { skipStageIds } : {}),
  });
  return res(
    200,
    inputs.libraryRelease ? { ...preview, libraryRelease: inputs.libraryRelease } : preview,
  );
};

// POST /workflows/{id}/validate-grid — dry-run a composed EXECUTE/SKIP grid
// against the pinned workflow (upstream's validate-grid). Body:
//   { composedGrid: {stageId: EXECUTE|SKIP}, scope?, policyScope?,
//     skipStageIds?, strict? }
// `scope` is the provenance label only (defaults to "composed"); `policyScope`
// names the stock scope the grid was built from, which is what carries the
// per-scope policy and the settings a member may choose; `strict` promotes
// starved required inputs to errors (the in-flight recompose rule).
// Read-only despite the verb — a grid over 30+ stages does not fit a query
// string — so it is exempted from the admin guard in the router.
const validateGrid = async (event, res, tenant, workflowId) => {
  let data;
  try {
    data = event.body ? JSON.parse(event.body) : {};
  } catch {
    return res(400, { error: 'Request body must be valid JSON' });
  }
  const { value: composedGrid, error: gridError } = normalizeComposedGrid(data.composedGrid);
  if (gridError) return res(400, { error: gridError });
  if (!composedGrid) return res(400, { error: 'composedGrid is required' });
  const skipStageIds =
    Array.isArray(data.skipStageIds) && data.skipStageIds.length
      ? [...new Set(data.skipStageIds.filter((s) => typeof s === 'string' && s.trim()))]
      : null;

  const inputs = await loadPlanInputs(event, tenant, workflowId);
  if (inputs.status) return res(inputs.status, inputs.body);

  // The stock scope the grid was built from, when the caller names one: the
  // preview must resolve the SAME policy and settings context the save and the
  // run will, or a member is offered settings the API then drops.
  //
  // IGNORED, never refused, on a catalog that authors no per-intent settings:
  // the base resolves no policy there, so the preview of an unpinned, 2.3.3,
  // 2.8.2 or 2.9.0 grid is exactly the preview it was before this field
  // existed — and a page that records the base for every stock scope does not
  // have its preview rejected by a legacy library. Where the base IS honoured
  // it has to name a real scope block, or the grid would quietly preview with
  // no policy at all.
  const requestedPolicyScope =
    typeof data.policyScope === 'string' && data.policyScope ? data.policyScope : null;
  const policyScope = catalogAuthorsAidlcSettings(inputs.library?.scopesById)
    ? requestedPolicyScope
    : null;
  if (policyScope && !inputs.library?.scopesById?.[policyScope]) {
    return res(400, { error: `Unknown policyScope "${policyScope}" for this workflow` });
  }
  const result = buildExecutionPlan({
    workflow: inputs.workflow,
    scope: typeof data.scope === 'string' && data.scope ? data.scope : 'composed',
    library: inputs.library,
    compiled: inputs.compiled,
    composedGrid,
    ...(policyScope ? { policyScope } : {}),
    ...(skipStageIds ? { skipStageIds } : {}),
    strict: data.strict === true,
  });
  return res(
    200,
    inputs.libraryRelease ? { ...result, libraryRelease: inputs.libraryRelease } : result,
  );
};

const loadCatalogByType = async (owner, type) => {
  const tenants = owner === SYSTEM_TENANT ? [SYSTEM_TENANT] : [owner, SYSTEM_TENANT];
  const results = await Promise.all(
    tenants.map((t) =>
      ddb.send(
        new QueryCommand({
          TableName: blocksTable(),
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk',
          ExpressionAttributeValues: { ':pk': catalogGsi1Pk(t, type) },
        }),
      ),
    ),
  );
  const byId = {};
  for (const r of results) {
    for (const item of r.Items || []) {
      if (!(item.blockId in byId)) byId[item.blockId] = item;
    }
  }
  return byId;
};

const getLatestRule = async (tenant, ruleId, { consistent = false } = {}) =>
  (
    await ddb.send(
      new GetCommand({
        TableName: blocksTable(),
        Key: { pk: blockPk(tenant, 'RULE', ruleId), sk: LATEST },
        ...(consistent ? { ConsistentRead: true } : {}),
      }),
    )
  ).Item ?? null;

// Runs resolve a rule ref by id over the user library layered on SYSTEM, the
// user copy winning (shared/v2-workflow-plan.js listMergedBlocks), and ignore
// the ref's ruleTenant. The composer resolves the same way, so it never
// reports a rule missing that runs apply, or the reverse. Attach passes
// `consistent`: it rejects a missing rule, so a rule created a moment ago must
// be seen; the compiled views keep the eventually consistent read.
const resolveRuleBlock = async (ruleId, options) =>
  (await getLatestRule(DEFAULT_TENANT, ruleId, options)) ??
  (await getLatestRule(SYSTEM_TENANT, ruleId, options));

const loadRules = async (ruleRefs) => {
  const ids = [...new Set(ruleRefs.map((ref) => ref.ruleId))];
  const blocks = await Promise.all(ids.map((id) => resolveRuleBlock(id)));
  const rulesById = {};
  for (const block of blocks) {
    if (block) rulesById[block.blockId] = block;
  }
  return rulesById;
};

// Load the artifact registry visible to the workflow's owner (its own ARTIFACT
// blocks plus the SYSTEM baseline), keyed by id. Used only to distinguish
// terminal outputs from unregistered names — absence is non-fatal (null grid).
const loadArtifacts = async (owner) => {
  const tenants = owner === SYSTEM_TENANT ? [SYSTEM_TENANT] : [owner, SYSTEM_TENANT];
  const results = await Promise.all(
    tenants.map((t) =>
      ddb.send(
        new QueryCommand({
          TableName: blocksTable(),
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk',
          ExpressionAttributeValues: { ':pk': catalogGsi1Pk(t, 'ARTIFACT') },
        }),
      ),
    ),
  );
  const byId = {};
  // Owner's own blocks win over SYSTEM (listed first → set first, don't clobber).
  for (const r of results) {
    for (const item of r.Items || []) {
      if (!(item.blockId in byId)) byId[item.blockId] = item;
    }
  }
  return byId;
};

// Resolve each placement's Stage block from its owning tenant. Live workflows
// normally read V#latest; immutable workflow snapshots freeze null pins to the
// current stage version when the snapshot is written, so compiled ?version=N
// views replay the stage definitions that were current at that workflow version.
const loadStages = async (placements) => {
  const results = await Promise.all(
    placements.map((p) =>
      ddb.send(
        new GetCommand({
          TableName: blocksTable(),
          Key: {
            pk: blockPk(p.stageTenant ?? SYSTEM_TENANT, 'STAGE', p.stageId),
            sk: p.pinnedVersion ? versionSk(Number(p.pinnedVersion)) : LATEST,
          },
        }),
      ),
    ),
  );
  const stagesById = {};
  for (const { Item } of results) {
    if (Item) stagesById[Item.blockId] = Item;
  }
  return stagesById;
};

// ─── Shapers ───

const buildPlacementItem = (tenant, workflowId, stageId, input) => ({
  pk: workflowPk(tenant, workflowId),
  sk: placementSk(stageId),
  type: 'StagePlacement',
  stageId,
  stageTenant: input.stageTenant ?? SYSTEM_TENANT,
  pinnedVersion: input.pinnedVersion ?? null,
  phasePath: input.phasePath ?? null,
  order: typeof input.order === 'number' ? input.order : 0,
  permissions:
    input.permissions === undefined
      ? (DEFAULT_STAGE_PERMISSIONS[stageId] ?? null)
      : input.permissions === null
        ? null
        : normalizeStagePermissions(input.permissions),
  scopeMembership:
    input.scopeMembership && typeof input.scopeMembership === 'object' ? input.scopeMembership : {},
});

const metaToApi = (item) => ({
  id: item.workflowId,
  workflowId: item.workflowId,
  name: item.name,
  objective: item.objective ?? '',
  cedarPolicies: item.cedarPolicies ?? null,
  owner: item.tenantId,
  basedOn: item.basedOn ?? null,
  defaultScope: item.defaultScope ?? null,
  status: item.status ?? 'DRAFT',
  version: item.version ?? 1,
  readOnly: item.tenantId === SYSTEM_TENANT,
  createdAt: item.createdAt,
  updatedAt: item.updatedAt,
});

const phaseToApi = (item) => ({
  phaseId: item.phaseId,
  name: item.name ?? item.phaseId,
  kind: item.kind,
  path: item.path,
  parentPath: item.parentPath ?? null,
  order: item.order,
});

const placementToApi = (item) => ({
  stageId: item.stageId,
  stageTenant: item.stageTenant,
  pinnedVersion: item.pinnedVersion ?? null,
  phasePath: item.phasePath ?? null,
  order: item.order ?? 0,
  scopeMembership: item.scopeMembership ?? {},
  permissions: item.permissions ?? null,
});

const scopeRefToApi = (item) => ({ scopeId: item.scopeId, scopeTenant: item.scopeTenant });

const ruleRefToApi = (item) => ({
  ruleId: item.ruleId,
  layer: item.layer,
  ruleTenant: item.ruleTenant ?? SYSTEM_TENANT,
});

// Assemble the partition items into the composition the editor loads.
const composeWorkflow = (owner, items) => {
  const liveItems = items.filter(isLiveWorkflowItem);
  const meta = liveItems.find((i) => i.sk === META);
  const phases = liveItems
    .filter((i) => i.sk.startsWith('PHASE#'))
    .map(phaseToApi)
    .toSorted((a, b) => a.path.localeCompare(b.path));
  const placements = liveItems
    .filter((i) => i.sk.startsWith('PLACEMENT#'))
    .map(placementToApi)
    .toSorted((a, b) => a.order - b.order);
  const scopeRefs = liveItems
    .filter((i) => i.sk.startsWith('SCOPEREF#'))
    .map(scopeRefToApi)
    .toSorted((a, b) => a.scopeId.localeCompare(b.scopeId));
  const ruleRefs = liveItems
    .filter((i) => i.sk.startsWith('RULEREF#'))
    .map(ruleRefToApi)
    .toSorted((a, b) => a.layer.localeCompare(b.layer) || a.ruleId.localeCompare(b.ruleId));
  return {
    ...(meta ? metaToApi(meta) : {}),
    owner,
    readOnly: owner === SYSTEM_TENANT,
    phases,
    placements,
    needsDefaultResponsibilities:
      !meta?.cedarPolicies ||
      liveItems.some(
        (item) =>
          item.sk.startsWith('PLACEMENT#') &&
          item.permissions === undefined &&
          !!DEFAULT_STAGE_PERMISSIONS[item.stageId],
      ),
    businessRoles: BUSINESS_ROLES,
    scopeRefs,
    ruleRefs,
  };
};

// ─── AI-DLC release registry ───
//
// Selection surface only. Nothing here reads or writes a release closure, and
// no execution path consults these rows: a demotion changes what NEW intents
// may pick, never what an existing pinned intent resolves.

// A release id carries a colon (`aidlc:<sha>`). API Gateway normally hands the
// decoded segment over, but a client that percent-encodes it must round-trip
// correctly too — so decode when, and only when, the value still looks encoded.
const decodePathParam = (raw) => {
  if (typeof raw !== 'string' || !raw.includes('%')) return raw ?? null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

const registryError = (res, error) => {
  // A release manifest S3 refused to return. This function has no s3:ListBucket,
  // so S3 answers a read of a manifest that was never published with 403 rather
  // than 404: the request cannot tell "not published" from "not allowed", so it
  // says which manifest and both causes instead of failing as a 500.
  if (isAccessDenied(error)) {
    return res(502, {
      error:
        'The release manifest could not be read: S3 denied the read. Without s3:ListBucket, S3 answers this way for a manifest that has not been published yet; publish the release, or check that this function may read aidlc-releases/.',
      code: 'release_manifest_unreadable',
    });
  }
  if (!isReleaseRegistryError(error)) throw error;
  const status =
    error.code === 'release_not_found'
      ? 404
      : error.code === 'release_conflict' ||
          error.code === 'release_revision_conflict' ||
          // A stranded channel pointer is a state conflict, not a bad request:
          // the caller must clear or move the pointer and retry.
          error.code === 'release_channel_pinned'
        ? 409
        : 400;
  return res(status, {
    error: error.message,
    code: error.code,
    ...(error.details ? { details: error.details } : {}),
  });
};

const registryArgs = () => ({ ddb, tableName: blocksTable() });

const listReleasesRoute = async (event, res) => {
  // Reads are open, but a non-admin only sees what they could actually select:
  // exposing importable or hidden records would imply they are runnable.
  const isAdmin = isPlatformAdmin(event);
  const releases = await listReleases({
    ...registryArgs(),
    visibleOnly: !isAdmin,
    ...(isAdmin ? { s3, bucket: artifactsBucket() } : {}),
  });
  // The importer revision a record must reach to stop being `importerStale` —
  // operator data, so only an admin is told.
  return res(
    200,
    isAdmin ? { releases, currentImporterRevision: AIDLC_RELEASE_IMPORTER_REVISION } : { releases },
  );
};

// Registers either an allowlisted official profile or a custom fork. The two
// are mutually exclusive: a fork has no allowlisted profile id, and an official
// commit must never be registered as "custom" (that would silently downgrade it
// to import-only).
const registerReleaseRoute = async (event, res, actor) => {
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  const custom = input.custom ?? null;
  const hasProfileId = typeof input.profileId === 'string' && input.profileId !== '';
  if (custom != null && hasProfileId) {
    return res(400, {
      error: 'provide either profileId or custom, not both',
      code: 'release_state_invalid',
    });
  }
  if (custom == null && !hasProfileId) {
    return res(400, { error: 'profileId is required', code: 'release_profile_unknown' });
  }
  if (custom != null && (typeof custom !== 'object' || Array.isArray(custom))) {
    return res(400, {
      error: 'custom must be an object { repository, sha, baseProfile }',
      code: 'release_custom_source_invalid',
    });
  }
  if (!artifactsBucket()) {
    return res(400, {
      error: 'The artifacts bucket is not configured',
      code: 'release_registry_misconfigured',
    });
  }
  try {
    const result = custom
      ? await registerCustomRelease({
          ...registryArgs(),
          s3,
          bucket: artifactsBucket(),
          repository: custom.repository,
          sha: custom.sha,
          baseProfileId: custom.baseProfile,
          actor,
        })
      : await registerRelease({
          ...registryArgs(),
          s3,
          bucket: artifactsBucket(),
          profileId: input.profileId,
          actor,
        });
    return res(result.status === 'registered' ? 201 : 200, result);
  } catch (error) {
    return registryError(res, error);
  }
};

// A closure upgrade moves the record onto a newer importer revision's closure.
// It is its own operation, never mixed with a support decision in one CAS: an
// admin must be able to tell which of the two a 409 refused.
const upgradeReleaseRoute = async (input, res, actor, releaseId) => {
  if (['supportState', 'visible', 'notes'].some((field) => Object.hasOwn(input, field))) {
    return res(400, {
      error: 'importerRevision cannot be combined with supportState, visible, or notes',
      code: 'release_state_invalid',
    });
  }
  if (!Number.isInteger(input.importerRevision)) {
    return res(400, {
      error: 'importerRevision must be an integer',
      code: 'release_importer_revision_invalid',
    });
  }
  if (!artifactsBucket()) {
    return res(400, {
      error: 'The artifacts bucket is not configured',
      code: 'release_registry_misconfigured',
    });
  }
  try {
    const result = await upgradeReleaseClosure({
      ...registryArgs(),
      s3,
      bucket: artifactsBucket(),
      releaseId,
      expectedRevision: input.expectedRevision,
      importerRevision: input.importerRevision,
      actor,
    });
    return res(200, result);
  } catch (error) {
    return registryError(res, error);
  }
};

const updateReleaseRoute = async (event, res, actor, releaseId) => {
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  if (!releaseId) return res(400, { error: 'releaseId is required' });
  if (!Number.isInteger(input.expectedRevision)) {
    return res(400, {
      error: 'expectedRevision must be an integer',
      code: 'release_revision_invalid',
    });
  }
  if (Object.hasOwn(input, 'importerRevision')) {
    return upgradeReleaseRoute(input, res, actor, releaseId);
  }
  const patch = {};
  for (const field of ['supportState', 'visible', 'notes']) {
    if (Object.hasOwn(input, field)) patch[field] = input[field];
  }
  if (Object.keys(patch).length === 0) {
    return res(400, {
      error: 'one of supportState, visible, notes is required',
      code: 'release_state_invalid',
    });
  }
  try {
    const release = await updateRelease({
      ...registryArgs(),
      s3,
      bucket: artifactsBucket(),
      releaseId,
      expectedRevision: input.expectedRevision,
      patch,
      actor,
    });
    return res(200, { release });
  } catch (error) {
    return registryError(res, error);
  }
};

// `pinningEnabled` mirrors the intents Lambda's AIDLC_RELEASE_PINNING switch so
// the admin UI can say plainly whether any of these pointers are actually being
// consulted. It is advisory only — the intents Lambda reads its OWN copy of the
// variable, and this route never gates anything on it.
const listChannelsRoute = async (event, res) => {
  const channels = await getChannels({
    ...registryArgs(),
    selectionOnly: !isPlatformAdmin(event),
  });
  return res(200, { ...channels, pinningEnabled: aidlcReleasePinning() === 'on' });
};

const clearChannelRoute = async (event, res, actor, channel) => {
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  if (!Number.isInteger(input.expectedRevision)) {
    return res(400, {
      error: 'expectedRevision must be an integer',
      code: 'release_revision_invalid',
    });
  }
  try {
    return res(
      200,
      await clearChannel({
        ...registryArgs(),
        channel,
        expectedRevision: input.expectedRevision,
        actor,
      }),
    );
  } catch (error) {
    return registryError(res, error);
  }
};

const setChannelRoute = async (event, res, actor, channel) => {
  const input = parseBody(event);
  if (input === undefined) return res(400, { error: 'Invalid JSON body' });
  if (typeof input.releaseId !== 'string' || !input.releaseId) {
    return res(400, { error: 'releaseId is required' });
  }
  // `expectedRevision: null` is the explicit "the pointer does not exist yet"
  // assertion, so the field must be PRESENT — an absent one was previously
  // coerced to null, which silently turned a stale-revision update into a
  // create attempt.
  if (!Object.hasOwn(input, 'expectedRevision')) {
    return res(400, {
      error: 'expectedRevision is required (null asserts the pointer does not exist yet)',
      code: 'release_revision_invalid',
    });
  }
  const expectedRevision = input.expectedRevision;
  if (expectedRevision !== null && !Number.isInteger(expectedRevision)) {
    return res(400, {
      error: 'expectedRevision must be an integer or null',
      code: 'release_revision_invalid',
    });
  }
  try {
    const pointer = await setChannel({
      ...registryArgs(),
      s3,
      bucket: artifactsBucket(),
      channel,
      releaseId: input.releaseId,
      expectedRevision,
      actor,
    });
    return res(200, { channel: pointer });
  } catch (error) {
    return registryError(res, error);
  }
};

const listReleaseProfilesRoute = async (_event, res) => {
  const profiles = await listRegistrableProfiles({
    ...registryArgs(),
    s3,
    bucket: artifactsBucket(),
  });
  return res(200, { profiles });
};

// ─── AI-DLC release contents (issue #607) ───
//
// Read-only browsing of one registered release's catalog, so the authoring UI
// can show what a pinned intent will actually resolve: the release's blocks by
// type, its workflow, and any one block's body. Everything comes from the
// digest-verified closure (loadReleaseClosure); nothing falls back to the
// mutable SYSTEM rows. Readable by the same rule as `?release=`: an admin may
// read any registered release, anybody else only a selectable one, and the two
// "no" answers are the same 404.

// The fields a catalog entry carries for the resolver, not for the UI. Bodies
// and scripts are served by the single-block route.
const RELEASE_BLOCK_INTERNAL_KEYS = new Set([
  'pk',
  'sk',
  'GSI1PK',
  'GSI1SK',
  'bodyRef',
  'scriptRef',
  'body',
  'script',
  'type',
]);

// The same shape GET /blocks/{type} returns (building-blocks toApi), so the UI
// can render a release block wherever it renders a library block, plus where
// it came from.
const releaseBlockToApi = (block, type, releaseId) => {
  const out = {};
  for (const [key, value] of Object.entries(block)) {
    if (!RELEASE_BLOCK_INTERNAL_KEYS.has(key)) out[key] = value;
  }
  return {
    ...out,
    id: block.id ?? block.blockId,
    blockId: block.blockId ?? block.id,
    blockType: type,
    tenantId: SYSTEM_TENANT,
    version: Number(block.version ?? 1),
    readOnly: true,
    hasBody: Boolean(block.bodyRef),
    bodyBytes: block.bodyRef?.bytes ?? 0,
    hasScript: Boolean(block.scriptRef),
    scriptBytes: block.scriptRef?.bytes ?? 0,
    source: 'release',
    releaseId,
  };
};

const releaseWorkflowToApi = (workflow, releaseId) =>
  workflow
    ? {
        id: workflow.id ?? workflow.workflowId,
        workflowId: workflow.workflowId ?? workflow.id,
        name: workflow.name ?? workflow.id ?? workflow.workflowId,
        objective: workflow.objective ?? '',
        cedarPolicies: workflow.cedarPolicies ?? null,
        workflowVersion: Number(workflow.workflowVersion ?? 1),
        readOnly: true,
        phases: workflow.phases ?? [],
        placements: (workflow.placements ?? []).map((placement) => ({
          stageId: placement.stageId,
          phasePath: placement.phasePath ?? null,
          order: placement.order ?? 0,
          scopeMembership: placement.scopeMembership ?? {},
          permissions: placement.permissions ?? null,
        })),
        scopeRefs: (workflow.scopeRefs ?? []).map((scopeRef) => ({ scopeId: scopeRef.scopeId })),
        ruleRefs: (workflow.ruleRefs ?? []).map((ruleRef) => ({
          ruleId: ruleRef.ruleId,
          layer: ruleRef.layer,
        })),
        source: 'release',
        releaseId,
      }
    : null;

// `?type=agent,sensor` narrows the listing (the stage editor needs four
// types, not nine); absent lists every block type.
const requestedReleaseBlockTypes = (event) => {
  const raw = event?.queryStringParameters?.type;
  if (raw == null || raw === '') return { types: BLOCK_TYPES };
  const requested = [
    ...new Set(
      String(raw)
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ];
  const types = requested.map(normalizeType);
  const unknown = requested.filter((_, index) => !types[index]);
  if (unknown.length) {
    return { error: `Unknown block type: ${unknown.join(', ')}` };
  }
  return { types };
};

// Inspection, not execution: an admin may look inside a fork that is still
// import-only (that is what promotion is decided on), and a non-admin only
// ever reaches a selectable, runnable record.
const readableReleaseClosure = async (event, releaseId) => {
  const record = await readableReleaseRecord(releaseId, { isAdmin: isPlatformAdmin(event) });
  const closure = await inspectReleaseClosure({
    s3,
    bucket: artifactsBucket(),
    methodologyRelease: releasePinFromRecord(record),
  });
  return { record, closure };
};

// One body or script object of the closure. The key must be one the manifest
// lists with that digest, and the bytes must hash to it: a release read never
// serves content the closure does not vouch for.
const readReleaseObject = async (closure, ref, { releaseId, blockId }) => {
  if (!ref) return '';
  if (closure.objectDigests?.get(ref.s3Key) !== ref.sha256) {
    throw new ReleaseResolverError(
      'release_closure_mismatch',
      `workflows: ${ref.s3Key} for ${blockId} is not part of release ${releaseId}`,
      { details: { key: ref.s3Key } },
    );
  }
  let content;
  try {
    const result = await s3.send(
      new GetObjectCommand({ Bucket: artifactsBucket(), Key: ref.s3Key }),
    );
    content = await bodyToString(result.Body);
  } catch (error) {
    // No s3:ListBucket here, so a missing object reads as AccessDenied.
    if (!isNotFound(error) && !isAccessDenied(error)) throw error;
    throw new ReleaseResolverError(
      'release_object_missing',
      `workflows: ${ref.s3Key} for ${blockId} in release ${releaseId} is unavailable`,
      { cause: error, details: { key: ref.s3Key } },
    );
  }
  if (sha256(content) !== ref.sha256) {
    throw new ReleaseResolverError(
      'release_closure_mismatch',
      `workflows: ${ref.s3Key} for ${blockId} does not match its recorded digest`,
      { details: { key: ref.s3Key } },
    );
  }
  return content;
};

const getReleaseContentsRoute = async (event, res, releaseId) => {
  if (!releaseId) return res(400, { error: 'releaseId is required' });
  const { types, error: typeError } = requestedReleaseBlockTypes(event);
  if (typeError) return res(400, { error: typeError, code: 'release_block_type_invalid' });
  try {
    const { record, closure } = await readableReleaseClosure(event, releaseId);
    const blocks = Object.fromEntries(
      types.map((type) => [
        type.toLowerCase(),
        (closure.blocksByType?.[type] ?? []).map((block) =>
          releaseBlockToApi(block, type, record.releaseId),
        ),
      ]),
    );
    return res(200, {
      release: releaseToSelectionApi(record),
      workflow: releaseWorkflowToApi(closure.catalog?.workflow, record.releaseId),
      blocks,
    });
  } catch (error) {
    return releaseReadError(res, error);
  }
};

const getReleaseBlockRoute = async (event, res, releaseId, rawType, blockId) => {
  if (!releaseId) return res(400, { error: 'releaseId is required' });
  const type = normalizeType(rawType);
  if (!type) {
    return res(400, {
      error: `Unknown block type: ${String(rawType)}`,
      code: 'release_block_type_invalid',
    });
  }
  try {
    const { record, closure } = await readableReleaseClosure(event, releaseId);
    const block = (closure.blocksByType?.[type] ?? []).find(
      (entry) => (entry.id ?? entry.blockId) === blockId,
    );
    if (!block) {
      return res(404, {
        error: `${type} ${String(blockId)} is not part of release ${record.releaseId}`,
        code: 'release_block_not_found',
      });
    }
    const where = { releaseId: record.releaseId, blockId };
    const [body, script] = await Promise.all([
      readReleaseObject(closure, block.bodyRef, where),
      readReleaseObject(closure, block.scriptRef, where),
    ]);
    return res(200, {
      block: releaseBlockToApi(block, type, record.releaseId),
      body,
      script,
    });
  } catch (error) {
    return releaseReadError(res, error);
  }
};

// ─── Router ───

export const handler = async (event, context) => {
  if (context) logger.addContext(context);
  const res = buildResponse(event);
  if (event.httpMethod === 'OPTIONS') return res(200, {});

  try {
    const method = event.httpMethod;
    const path = event.resource || event.path || '';

    // Workflow AUTHORING is platform-admin only: every mutation (create/update/
    // delete workflows, placements, phases, scope/rule refs) requires the
    // Cognito platform-admin group (shared/authz.js). Reads stay open — project
    // creation lists workflows and runs load compiled plans for every user.
    // validate-grid is a POST purely because a composed grid does not fit a
    // query string: it computes a dry-run plan and writes NOTHING, so it stays
    // open like the GET reads (the compose UI runs it for every user).
    if (method !== 'GET' && !path.endsWith('/validate-grid')) {
      const denied = requirePlatformAdmin(event);
      if (denied) return res(denied.statusCode, { error: denied.error, code: denied.code });
    }

    const { workflowId, stageId, scopeId, layer, ruleId, releaseId, channel, type, blockId } =
      event.pathParameters || {};
    if (workflowId) logger.appendKeys({ workflowId });
    const tenant = resolveTenant(getClaims(event));

    // The release registry is a flat top-level surface under /api, matched
    // before the /workflows tree so a {workflowId} pattern can never swallow it.
    if (path.includes('/aidlc-release')) {
      const actor = getClaims(event).sub ?? null;
      if (path.endsWith('/aidlc-release-profiles')) {
        if (method !== 'GET') return res(405, { error: 'Method not allowed' });
        const denied = requirePlatformAdmin(event);
        if (denied) return res(denied.statusCode, { error: denied.error, code: denied.code });
        return await listReleaseProfilesRoute(event, res);
      }
      if (path.endsWith('/aidlc-release-channels/{channel}')) {
        if (method === 'PUT') return await setChannelRoute(event, res, actor, channel);
        if (method === 'DELETE') return await clearChannelRoute(event, res, actor, channel);
        return res(405, { error: 'Method not allowed' });
      }
      if (path.endsWith('/aidlc-release-channels')) {
        if (method === 'GET') return await listChannelsRoute(event, res);
        return res(405, { error: 'Method not allowed' });
      }
      if (path.endsWith('/aidlc-releases/{releaseId}/blocks/{type}/{blockId}')) {
        if (method === 'GET') {
          return await getReleaseBlockRoute(
            event,
            res,
            decodePathParam(releaseId),
            type,
            decodePathParam(blockId),
          );
        }
        return res(405, { error: 'Method not allowed' });
      }
      if (path.endsWith('/aidlc-releases/{releaseId}/blocks')) {
        if (method === 'GET') {
          return await getReleaseContentsRoute(event, res, decodePathParam(releaseId));
        }
        return res(405, { error: 'Method not allowed' });
      }
      if (path.endsWith('/aidlc-releases/{releaseId}')) {
        if (method === 'PATCH')
          return await updateReleaseRoute(event, res, actor, decodePathParam(releaseId));
        return res(405, { error: 'Method not allowed' });
      }
      if (path.endsWith('/aidlc-releases')) {
        if (method === 'GET') return await listReleasesRoute(event, res);
        if (method === 'POST') return await registerReleaseRoute(event, res, actor);
        return res(405, { error: 'Method not allowed' });
      }
      return res(404, { error: 'Not found' });
    }

    if (path.endsWith('/placements/{stageId}')) {
      if (method === 'PUT') return await updatePlacement(event, res, tenant, workflowId, stageId);
      if (method === 'DELETE')
        return await deletePlacement(event, res, tenant, workflowId, stageId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/placements')) {
      if (method === 'POST') return await addPlacement(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/phases')) {
      if (method === 'PUT') return await putPhases(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/scopes/{scopeId}/membership')) {
      if (method === 'PUT')
        return await putScopeMembership(event, res, tenant, workflowId, scopeId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/scopes/{scopeId}')) {
      if (method === 'DELETE') return await removeScopeRef(event, res, tenant, workflowId, scopeId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/scopes')) {
      if (method === 'POST') return await addScopeRef(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/rules/{layer}/{ruleId}')) {
      if (method === 'DELETE')
        return await removeRuleRef(event, res, tenant, workflowId, layer, ruleId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/rules')) {
      if (method === 'POST') return await addRuleRef(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/compiled')) {
      if (method === 'GET') return await getCompiled(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/execution-preview')) {
      if (method === 'GET') return await getExecutionPreview(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (path.endsWith('/validate-grid')) {
      if (method === 'POST') return await validateGrid(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (workflowId) {
      if (method === 'GET') return await getWorkflow(event, res, tenant, workflowId);
      if (method === 'PUT') return await updateWorkflow(event, res, tenant, workflowId);
      if (method === 'DELETE') return await deleteWorkflow(event, res, tenant, workflowId);
      return res(405, { error: 'Method not allowed' });
    }
    if (method === 'GET') return await listWorkflows(event, res, tenant);
    if (method === 'POST') return await createWorkflow(event, res, tenant);
    return res(405, { error: 'Method not allowed' });
  } catch (err) {
    // Log name + message (no PII in these handlers) so failures are diagnosable
    // from CloudWatch without a redeploy.
    logger.error('workflows handler error', err);
    const exposed = err.statusCode === 400 || err.statusCode === 409;
    return res(exposed ? err.statusCode : 500, {
      error: exposed ? err.message : 'Internal server error',
    });
  }
};
