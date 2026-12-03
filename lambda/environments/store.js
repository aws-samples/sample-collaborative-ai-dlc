import { randomUUID } from 'node:crypto';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  CURRENT_RUNTIME_COMPATIBILITY_VERSION,
  SYSTEM_ENVIRONMENT_TEMPLATES,
  assertRevisionTransition,
  flattenRecipe,
  generateDockerfile,
} from './fixed-tool-recipe.js';
import {
  CATALOG_RECIPE_SCHEMA_VERSION,
  generateCatalogEnvironmentDockerfile,
  projectedEnvironmentImageSize,
} from './catalog-recipe.js';
import { queryAll, scanAll } from './registry.js';
import { readDefaultEnvironment, writeDefaultEnvironment } from '../shared/environment-default.js';
import { resolvePublishedEnvironment as resolvePublished } from '../shared/environment-snapshot.js';
import { canonicalJson } from '../shared/workflow-checkpoint.js';

const environmentPk = (environmentId) => `ENV#${environmentId}`;
const environmentKey = (environmentId) => ({ pk: environmentPk(environmentId), sk: 'META' });
const revisionKey = (environmentId, revisionId) => ({
  pk: environmentPk(environmentId),
  sk: `REV#${revisionId}`,
});
const lookupKey = (kind, id) => ({ pk: `${kind}#${id}`, sk: 'LOOKUP' });
// Refresh settings (refresh.js): beside the default-environment setting, outside
// the ENV# key space and without GSI attributes.
const REFRESH_SETTINGS_KEY = Object.freeze({ pk: 'SETTINGS#ENVIRONMENTS', sk: 'REFRESH' });
// Attributes a caller may set on a new revision besides its recipe: the core
// image a patched Standard revision is built on, and that core's x86_64
// variant, which x86_64 environments based on Standard build from.
const REVISION_ATTRIBUTES = new Set(['coreImageDigest', 'amd64Image']);
const revisionStatusIndex = (status, updatedAt, environmentId, revisionId) => ({
  GSI1PK: `REVISION_STATUS#${status}`,
  GSI1SK: `${updatedAt}#${environmentId}#${revisionId}`,
});

// A rescan that only re-evaluates the same result is not rewritten. Every
// stored field but the evaluation time counts: findings can change behind
// unchanged severity counts.
const comparableScan = (scan) => canonicalJson({ ...scan, evaluatedAt: null });
const sameScanResult = (current, next) =>
  Boolean(current) && comparableScan(current) === comparableScan(next);
// A condition that the revision still holds the scan evaluated at
// `evaluatedAt` (null: one with no evaluation time, or no scan).
const scanCondition = (names, values, evaluatedAt) => {
  names['#scan'] = 'scanFindings';
  names['#scanEvaluatedAt'] = 'evaluatedAt';
  if (evaluatedAt === null) return 'attribute_not_exists(#scan.#scanEvaluatedAt)';
  values[':scanEvaluatedAt'] = evaluatedAt;
  return '#scan.#scanEvaluatedAt = :scanEvaluatedAt';
};

const compatibilityVersion = () =>
  process.env.RUNTIME_COMPATIBILITY_VERSION || CURRENT_RUNTIME_COMPATIBILITY_VERSION;
const revisionDockerfile = (recipe, flattenedRecipe) =>
  recipe?.schemaVersion === CATALOG_RECIPE_SCHEMA_VERSION
    ? generateCatalogEnvironmentDockerfile(recipe)
    : generateDockerfile(flattenedRecipe);

export const createEnvironmentStore = ({ ddb, tableName, clock, ids } = {}) => {
  if (!ddb) throw new Error('createEnvironmentStore requires a DynamoDB DocumentClient');
  const table = () => tableName ?? process.env.ENVIRONMENT_REGISTRY_TABLE;
  const now = () => (clock ? clock() : new Date().toISOString());
  const nextId = () => (ids ? ids() : randomUUID());

  const getEnvironment = async (environmentId) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: environmentKey(environmentId) }),
    );
    return Item ?? null;
  };

  const getRevision = async (environmentId, revisionId) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: revisionKey(environmentId, revisionId) }),
    );
    return Item ?? null;
  };

  const listEnvironments = async ({ publishedOnly = false } = {}) => {
    const items = await queryAll(ddb, {
      TableName: table(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': 'ENVIRONMENTS' },
      ScanIndexForward: true,
    });
    return items.filter(
      (item) => !publishedOnly || (item.publishedRevisionId && item.status !== 'RETIRED'),
    );
  };

  const listRevisions = async (environmentId) =>
    (
      await queryAll(ddb, {
        TableName: table(),
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :revision)',
        ExpressionAttributeValues: { ':pk': environmentPk(environmentId), ':revision': 'REV#' },
        ScanIndexForward: false,
      })
    ).toSorted((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const putLookup = async (kind, id, environmentId, revisionId) => {
    if (!id) return;
    await ddb.send(
      new PutCommand({
        TableName: table(),
        Item: {
          ...lookupKey(kind, id),
          environmentId,
          revisionId,
          createdAt: now(),
        },
      }),
    );
  };

  const getLookup = async (kind, id) => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: lookupKey(kind, id) }),
    );
    return Item ?? null;
  };

  const createEnvironment = async ({
    environmentId,
    name,
    description = '',
    baseEnvironmentId = 'standard',
    recipe,
    flattenedRecipe = recipe,
    createdBy,
    system = false,
    compute = null,
    autoRebuild = true,
  }) => {
    const createdAt = now();
    const revisionId = `r-${nextId()}`;
    const environment = {
      ...environmentKey(environmentId),
      GSI1PK: 'ENVIRONMENTS',
      GSI1SK: `${system ? '0' : '1'}#${name.toLowerCase()}#${environmentId}`,
      type: 'Environment',
      environmentId,
      name,
      description,
      system,
      status: 'DRAFT',
      baseEnvironmentId,
      ...(compute ? { compute } : {}),
      currentRevisionId: revisionId,
      publishedRevisionId: null,
      updateAvailable: false,
      toolUpdates: [],
      autoRebuild,
      createdAt,
      createdBy,
      updatedAt: createdAt,
    };
    const revision = {
      ...revisionKey(environmentId, revisionId),
      ...revisionStatusIndex('DRAFT', createdAt, environmentId, revisionId),
      type: 'EnvironmentRevision',
      environmentId,
      revisionId,
      status: 'DRAFT',
      recipe,
      flattenedRecipe,
      runtimeCompatibilityVersion: compatibilityVersion(),
      createdAt,
      createdBy,
      updatedAt: createdAt,
      imageUri: null,
      imageDigest: null,
      runtimeArn: null,
      runtimeEndpoint: null,
      generatedDockerfile: revisionDockerfile(recipe, flattenedRecipe),
      projectedImageSizeBytes:
        recipe?.schemaVersion === CATALOG_RECIPE_SCHEMA_VERSION
          ? projectedEnvironmentImageSize(recipe)
          : null,
      verification: null,
      scanFindings: null,
    };
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: table(),
              Item: environment,
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          {
            Put: {
              TableName: table(),
              Item: revision,
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
        ],
      }),
    );
    return { environment, revision };
  };

  const createRevision = async ({
    environment,
    recipe,
    flattenedRecipe = recipe,
    createdBy,
    reason = 'edited',
    clearUpdateAvailable = false,
    attributes = {},
    // The current revision the caller found the environment on. Background
    // work (refresh.js) passes it so that a draft an administrator saved
    // after its check stays the current work: the write then fails.
    expectedCurrentRevisionId = null,
  }) => {
    const createdAt = now();
    const revisionId = `r-${nextId()}`;
    const revision = {
      ...Object.fromEntries(
        Object.entries(attributes).filter(([key]) => REVISION_ATTRIBUTES.has(key)),
      ),
      ...revisionKey(environment.environmentId, revisionId),
      ...revisionStatusIndex('DRAFT', createdAt, environment.environmentId, revisionId),
      type: 'EnvironmentRevision',
      environmentId: environment.environmentId,
      revisionId,
      status: 'DRAFT',
      recipe,
      flattenedRecipe,
      reason,
      runtimeCompatibilityVersion: compatibilityVersion(),
      createdAt,
      createdBy,
      updatedAt: createdAt,
      imageUri: null,
      imageDigest: null,
      runtimeArn: null,
      runtimeEndpoint: null,
      generatedDockerfile: revisionDockerfile(recipe, flattenedRecipe),
      projectedImageSizeBytes:
        recipe?.schemaVersion === CATALOG_RECIPE_SCHEMA_VERSION
          ? projectedEnvironmentImageSize(recipe)
          : null,
      verification: null,
      scanFindings: null,
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table(),
                Item: revision,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: table(),
                Key: environmentKey(environment.environmentId),
                UpdateExpression: `SET currentRevisionId = :revision, #status = :status, updatedAt = :updated${
                  clearUpdateAvailable ? ', updateAvailable = :no' : ''
                }`,
                ...(expectedCurrentRevisionId
                  ? {
                      ConditionExpression:
                        'currentRevisionId = :expectedCurrent AND #status <> :retired',
                    }
                  : {}),
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':revision': revisionId,
                  ':status': 'DRAFT',
                  ':updated': createdAt,
                  ...(clearUpdateAvailable ? { ':no': false } : {}),
                  ...(expectedCurrentRevisionId
                    ? { ':expectedCurrent': expectedCurrentRevisionId, ':retired': 'RETIRED' }
                    : {}),
                },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (expectedCurrentRevisionId && error?.name === 'TransactionCanceledException') {
        throw Object.assign(new Error('The environment changed; its current work is kept'), {
          statusCode: 409,
          code: 'CURRENT_REVISION_CHANGED',
        });
      }
      throw error;
    }
    return revision;
  };

  const updateEnvironment = async (
    environmentId,
    patch,
    { ifCurrentRevisionId = null, unlessRetired = false } = {},
  ) => {
    const names = {};
    const values = { ':updated': now() };
    const sets = ['updatedAt = :updated'];
    const conditions = [];
    const allowed = {
      name: '#name',
      description: 'description',
      status: '#status',
      baseEnvironmentId: 'baseEnvironmentId',
      currentRevisionId: 'currentRevisionId',
      publishedRevisionId: 'publishedRevisionId',
      updateAvailable: 'updateAvailable',
      toolUpdates: 'toolUpdates',
      autoRebuild: 'autoRebuild',
      retiredAt: 'retiredAt',
      retiredBy: 'retiredBy',
    };
    for (const [key, value] of Object.entries(patch)) {
      const target = allowed[key];
      if (!target) continue;
      if (target === '#name') names['#name'] = 'name';
      if (target === '#status') names['#status'] = 'status';
      const token = `:${key}`;
      sets.push(`${target} = ${token}`);
      values[token] = value;
    }
    if (ifCurrentRevisionId) {
      conditions.push('currentRevisionId = :expectedCurrentRevision');
      values[':expectedCurrentRevision'] = ifCurrentRevisionId;
    }
    if (unlessRetired) {
      names['#status'] = 'status';
      conditions.push('#status <> :retired');
      values[':retired'] = 'RETIRED';
    }
    const input = {
      TableName: table(),
      Key: environmentKey(environmentId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    if (Object.keys(names).length) input.ExpressionAttributeNames = names;
    if (conditions.length) input.ConditionExpression = conditions.join(' AND ');
    const { Attributes } = await ddb.send(new UpdateCommand(input));
    return Attributes;
  };

  // scanEvaluatedAt: the scan a security decision was made on (null: the
  // revision had no scan time). A rescan in the meantime fails the write, as
  // the tool store does (tool-store.js), so a decision applies only to the
  // scan actually evaluated.
  const updateRevision = async (
    environmentId,
    revisionId,
    patch,
    { fromStatus = null, scanEvaluatedAt = undefined } = {},
  ) => {
    const existing = await getRevision(environmentId, revisionId);
    if (!existing) throw new Error('Environment revision not found');
    if (
      existing.status !== 'DRAFT' &&
      (Object.hasOwn(patch, 'recipe') || Object.hasOwn(patch, 'flattenedRecipe'))
    ) {
      throw Object.assign(new Error('Environment revision recipes are immutable after queuing'), {
        statusCode: 409,
      });
    }
    // fromStatus is an optimistic precondition ("I am acting on the revision
    // as I last read it"). Check it BEFORE the transition table: a writer whose
    // view is stale — e.g. an overlapping status poll that lost the race to
    // the one that already moved the revision to READY — must see the same
    // conditional failure DynamoDB would raise, so callers treat it as
    // "already handled" instead of an invalid transition.
    if (fromStatus && existing.status !== fromStatus) {
      throw Object.assign(new Error(`Revision is ${existing.status}, expected ${fromStatus}`), {
        name: 'ConditionalCheckFailedException',
      });
    }
    if (
      scanEvaluatedAt !== undefined &&
      (existing.scanFindings?.evaluatedAt ?? null) !== scanEvaluatedAt
    ) {
      throw Object.assign(new Error('Revision scan changed since it was evaluated'), {
        name: 'ConditionalCheckFailedException',
      });
    }
    if (patch.status) assertRevisionTransition(existing.status, patch.status);
    const updatedAt = now();
    const nextStatus = patch.status ?? existing.status;
    const names = {};
    const values = {
      ':updated': updatedAt,
      ':g1pk': `REVISION_STATUS#${nextStatus}`,
      ':g1sk': `${updatedAt}#${environmentId}#${revisionId}`,
    };
    const sets = ['updatedAt = :updated', 'GSI1PK = :g1pk', 'GSI1SK = :g1sk'];
    const allowed = new Set([
      'status',
      'recipe',
      'flattenedRecipe',
      'buildId',
      'buildArn',
      'buildLogUrl',
      'contextPrefix',
      'generatedDockerfile',
      'imageUri',
      'imageDigest',
      'imageSizeBytes',
      'amd64Image',
      'projectedImageSizeBytes',
      'scanFindings',
      'highFindingsAcknowledgedAt',
      'highFindingsAcknowledgedBy',
      'securityFindingsAcceptedAt',
      'securityFindingsAcceptedBy',
      'securityFindingsAcceptance',
      'reviewNotifiedAt',
      'runtimeArn',
      'runtimeId',
      'runtimeVersion',
      'runtimeEndpoint',
      'runtimeEndpointArn',
      'capacityProviderArn',
      'validationSessionId',
      'validationAttempts',
      'finalizingValidationSessionId',
      'pendingFinalization',
      'verification',
      'failure',
      'publishedAt',
      'publishedBy',
      'retiredAt',
      'retiredBy',
    ]);
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.has(key)) continue;
      const name = key === 'status' ? '#status' : key;
      if (key === 'status') names['#status'] = 'status';
      const token = `:${key}`;
      sets.push(`${name} = ${token}`);
      values[token] = value;
    }
    const input = {
      TableName: table(),
      Key: revisionKey(environmentId, revisionId),
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    };
    const conditions = [];
    if (fromStatus) {
      names['#status'] = 'status';
      conditions.push('#status = :fromStatus');
      input.ExpressionAttributeValues[':fromStatus'] = fromStatus;
    }
    if (scanEvaluatedAt !== undefined) {
      conditions.push(scanCondition(names, input.ExpressionAttributeValues, scanEvaluatedAt));
    }
    if (conditions.length) input.ConditionExpression = conditions.join(' AND ');
    if (Object.keys(names).length) input.ExpressionAttributeNames = names;
    else delete input.ExpressionAttributeNames;
    const { Attributes } = await ddb.send(new UpdateCommand(input));
    if (patch.buildId) await putLookup('BUILD', patch.buildId, environmentId, revisionId);
    if (patch.buildArn) await putLookup('BUILD', patch.buildArn, environmentId, revisionId);
    if (patch.imageDigest) {
      await putLookup('IMAGE', patch.imageDigest, environmentId, revisionId);
    }
    return Attributes;
  };

  // expectedCurrentRevisionId / expectedScanEvaluatedAt: what background
  // publication (refresh.js) decided on. With them, a draft an administrator
  // saved since, or a rescan since, fails the publication (PUBLISH_CONFLICT).
  const publishRevision = async ({
    environment,
    revision,
    actor,
    expectedCurrentRevisionId = null,
    expectedScanEvaluatedAt = undefined,
  }) => {
    if (revision.status !== 'READY') throw new Error('Only READY revisions can be published');
    const publishedAt = now();
    const baseEnvironmentId =
      environment.environmentId === 'standard'
        ? null
        : (revision.recipe?.base?.environmentId ?? environment.baseEnvironmentId);
    const baseCondition = environment.publishedRevisionId
      ? {
          expression: 'publishedRevisionId = :previousPublished AND #status <> :retired',
          values: { ':previousPublished': environment.publishedRevisionId },
        }
      : {
          expression:
            '(attribute_not_exists(publishedRevisionId) OR attribute_type(publishedRevisionId, :nullType)) AND #status <> :retired',
          values: { ':nullType': 'NULL' },
        };
    const environmentCondition = expectedCurrentRevisionId
      ? {
          expression: `${baseCondition.expression} AND currentRevisionId = :expectedCurrent`,
          values: { ...baseCondition.values, ':expectedCurrent': expectedCurrentRevisionId },
        }
      : baseCondition;
    const revisionNames = { '#status': 'status' };
    const revisionValues = {
      ':ready': 'READY',
      ':published': 'PUBLISHED',
      ':g1pk': 'REVISION_STATUS#PUBLISHED',
      ':g1sk': `${publishedAt}#${environment.environmentId}#${revision.revisionId}`,
      ':at': publishedAt,
      ':actor': actor,
    };
    const revisionCondition =
      expectedScanEvaluatedAt === undefined
        ? '#status = :ready'
        : `#status = :ready AND ${scanCondition(revisionNames, revisionValues, expectedScanEvaluatedAt)}`;
    const transactions = [
      {
        Update: {
          TableName: table(),
          Key: revisionKey(environment.environmentId, revision.revisionId),
          ConditionExpression: revisionCondition,
          UpdateExpression:
            'SET #status = :published, GSI1PK = :g1pk, GSI1SK = :g1sk, publishedAt = :at, publishedBy = :actor, updatedAt = :at',
          ExpressionAttributeNames: revisionNames,
          ExpressionAttributeValues: revisionValues,
        },
      },
      {
        Update: {
          TableName: table(),
          Key: environmentKey(environment.environmentId),
          ConditionExpression: environmentCondition.expression,
          UpdateExpression:
            'SET publishedRevisionId = :revision, currentRevisionId = :revision, baseEnvironmentId = :base, #status = :published, updateAvailable = :no, toolUpdates = :emptyUpdates, updatedAt = :at',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':revision': revision.revisionId,
            ':base': baseEnvironmentId,
            ':published': 'PUBLISHED',
            ':no': false,
            ':emptyUpdates': [],
            ':at': publishedAt,
            ':retired': 'RETIRED',
            ...environmentCondition.values,
          },
        },
      },
    ];
    if (
      environment.publishedRevisionId &&
      environment.publishedRevisionId !== revision.revisionId
    ) {
      transactions.push({
        Update: {
          TableName: table(),
          Key: revisionKey(environment.environmentId, environment.publishedRevisionId),
          UpdateExpression:
            'SET #status = :superseded, GSI1PK = :g1pk, GSI1SK = :g1sk, updatedAt = :at',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':superseded': 'SUPERSEDED',
            ':g1pk': 'REVISION_STATUS#SUPERSEDED',
            ':g1sk': `${publishedAt}#${environment.environmentId}#${environment.publishedRevisionId}`,
            ':at': publishedAt,
          },
        },
      });
    }
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: transactions }));
    } catch (error) {
      if (error?.name === 'TransactionCanceledException') {
        throw Object.assign(new Error('Environment changed before publication; reload and retry'), {
          statusCode: 409,
          code: 'PUBLISH_CONFLICT',
        });
      }
      throw error;
    }
    return {
      ...(await getEnvironment(environment.environmentId)),
      revision: await getRevision(environment.environmentId, revision.revisionId),
    };
  };

  const listRevisionsByStatus = async (status) =>
    queryAll(ddb, {
      TableName: table(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': `REVISION_STATUS#${status}` },
    });

  const markDependentsUpdateAvailable = async (baseEnvironmentId, baseRevisionId) => {
    const environments = await listEnvironments();
    const changed = [];
    for (const environment of environments) {
      if (environment.baseEnvironmentId !== baseEnvironmentId || environment.status === 'RETIRED') {
        continue;
      }
      const referenceRevisionId = environment.publishedRevisionId ?? environment.currentRevisionId;
      if (!referenceRevisionId) continue;
      const referenceRevision = await getRevision(environment.environmentId, referenceRevisionId);
      if (referenceRevision?.recipe?.base?.revisionId === baseRevisionId) continue;
      changed.push(
        await updateEnvironment(environment.environmentId, {
          updateAvailable: true,
          ...(environment.status === 'PUBLISHED' ? { status: 'UPDATE_AVAILABLE' } : {}),
        }),
      );
    }
    return changed;
  };

  const reconcileBaseUpdates = async () => {
    const environments = await listEnvironments();
    const changed = [];
    for (const environment of environments) {
      if (!environment.publishedRevisionId || environment.status === 'RETIRED') continue;
      changed.push(
        ...(await markDependentsUpdateAvailable(
          environment.environmentId,
          environment.publishedRevisionId,
        )),
      );
    }
    return changed;
  };

  const markToolUpdatesAvailable = async (toolId, recommendedVersionId, architecture = 'arm64') => {
    const environments = await listEnvironments();
    const changed = [];
    for (const environment of environments) {
      if (environment.status === 'RETIRED') continue;
      const revisionId = environment.publishedRevisionId ?? environment.currentRevisionId;
      if (!revisionId) continue;
      const revision = await getRevision(environment.environmentId, revisionId);
      const selected = revision?.flattenedRecipe?.resolvedTools?.find(
        (tool) => tool.toolId === toolId,
      );
      if (!selected || selected.versionId === recommendedVersionId) continue;
      // A recommendation only applies to environments of the same
      // architecture; the other architecture has its own slot.
      if ((selected.architecture === 'x86_64' ? 'x86_64' : 'arm64') !== architecture) continue;
      const toolUpdates = [
        ...(environment.toolUpdates ?? []).filter((update) => update.toolId !== toolId),
        {
          toolId,
          currentVersionId: selected.versionId,
          recommendedVersionId,
        },
      ];
      changed.push(
        await updateEnvironment(environment.environmentId, {
          updateAvailable: true,
          toolUpdates,
          ...(environment.status === 'PUBLISHED' ? { status: 'UPDATE_AVAILABLE' } : {}),
        }),
      );
    }
    return changed;
  };

  const removeLookup = async (kind, id) => {
    if (!id) return;
    await ddb.send(new DeleteCommand({ TableName: table(), Key: lookupKey(kind, id) }));
  };

  const scanRegistry = () => scanAll(ddb, { TableName: table(), ConsistentRead: true });

  const seedSystemEnvironments = async ({
    coreImageUri,
    coreImageDigest,
    coreRuntimeArn,
    coreRuntimeVersion = '1',
    coreImageSizeBytes = null,
    coreAmd64Image = null,
    actor = 'platform',
  }) => {
    const createdAt = now();
    const standardRevisionId = `core-${coreRuntimeVersion}`;
    const flattenedById = new Map();
    for (const template of SYSTEM_ENVIRONMENT_TEMPLATES) {
      const existing = await getEnvironment(template.id);
      if (existing) {
        const existingRevision = existing.currentRevisionId
          ? await getRevision(template.id, existing.currentRevisionId)
          : null;
        if (existingRevision?.flattenedRecipe) {
          flattenedById.set(template.id, existingRevision.flattenedRecipe);
        }
        continue;
      }
      const revisionId = template.id === 'standard' ? standardRevisionId : `seed-${template.id}-1`;
      const base =
        template.id === 'standard'
          ? {
              environmentId: 'core',
              revisionId: standardRevisionId,
              imageUri: coreImageUri,
              imageDigest: coreImageDigest,
            }
          : {
              environmentId: 'standard',
              revisionId: standardRevisionId,
              imageUri: coreImageUri,
              imageDigest: coreImageDigest,
            };
      const recipe = { ...template.recipe, base };
      const parentRecipe = template.baseEnvironmentId
        ? flattenedById.get(template.baseEnvironmentId)
        : null;
      const flattenedRecipe = flattenRecipe(recipe, parentRecipe);
      flattenedById.set(template.id, flattenedRecipe);
      const environmentStatus = template.id === 'standard' ? 'PUBLISHED' : 'DRAFT';
      const revisionStatus = template.id === 'standard' ? 'PUBLISHED' : 'DRAFT';
      const environment = {
        ...environmentKey(template.id),
        GSI1PK: 'ENVIRONMENTS',
        GSI1SK: `0#${template.name.toLowerCase()}#${template.id}`,
        type: 'Environment',
        environmentId: template.id,
        name: template.name,
        description: template.description,
        system: true,
        status: environmentStatus,
        baseEnvironmentId: template.baseEnvironmentId,
        currentRevisionId: revisionId,
        publishedRevisionId: template.id === 'standard' ? revisionId : null,
        updateAvailable: false,
        toolUpdates: [],
        createdAt,
        createdBy: actor,
        updatedAt: createdAt,
      };
      const revision = {
        ...revisionKey(template.id, revisionId),
        ...revisionStatusIndex(revisionStatus, createdAt, template.id, revisionId),
        type: 'EnvironmentRevision',
        environmentId: template.id,
        revisionId,
        status: revisionStatus,
        recipe,
        flattenedRecipe,
        runtimeCompatibilityVersion: compatibilityVersion(),
        createdAt,
        createdBy: actor,
        updatedAt: createdAt,
        imageUri: template.id === 'standard' ? coreImageUri : null,
        imageDigest: template.id === 'standard' ? coreImageDigest : null,
        imageSizeBytes: template.id === 'standard' ? coreImageSizeBytes : null,
        amd64Image: template.id === 'standard' ? coreAmd64Image : null,
        runtimeArn: template.id === 'standard' ? coreRuntimeArn : null,
        runtimeVersion: template.id === 'standard' ? coreRuntimeVersion : null,
        runtimeEndpoint: null,
        generatedDockerfile: revisionDockerfile(recipe, flattenedRecipe),
        verification:
          template.id === 'standard'
            ? {
                status: 'PASSED',
                source: 'core-runtime',
                completedAt: createdAt,
              }
            : null,
        scanFindings: null,
        publishedAt: template.id === 'standard' ? createdAt : null,
        publishedBy: template.id === 'standard' ? actor : null,
      };
      try {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: table(),
                  Item: environment,
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: table(),
                  Item: revision,
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
            ],
          }),
        );
      } catch (error) {
        if (error?.name !== 'TransactionCanceledException') throw error;
      }
    }
    return listEnvironments();
  };

  const stageCoreRevision = async ({
    coreImageUri,
    coreImageDigest,
    coreRuntimeArn,
    coreRuntimeVersion = '1',
    coreImageSizeBytes = null,
    coreAmd64Image = null,
    coreScanFindings = null,
    actor = 'platform',
  }) => {
    const environment = await getEnvironment('standard');
    if (!environment?.publishedRevisionId) return null;
    const published = await getRevision('standard', environment.publishedRevisionId);
    // A patched Standard revision (refresh.js) is its own image built on this
    // core, with its own scan: nothing to stage or backfill.
    if (published?.coreImageDigest === coreImageDigest) return null;
    if (published?.imageDigest === coreImageDigest) {
      // Same core as this deployment — backfill fields that predate them being
      // stored with the revision. The amd64 variant belongs to THIS digest, so
      // attaching it here is exact (pre-existing revisions gain their variant).
      const backfill = {
        ...(!published.imageSizeBytes && coreImageSizeBytes
          ? { imageSizeBytes: coreImageSizeBytes }
          : {}),
        ...(!published.amd64Image && coreAmd64Image ? { amd64Image: coreAmd64Image } : {}),
        // The core image keeps being rescanned after publication; follow it.
        ...(coreScanFindings && !sameScanResult(published.scanFindings, coreScanFindings)
          ? { scanFindings: coreScanFindings }
          : {}),
      };
      if (Object.keys(backfill).length) {
        await updateRevision('standard', published.revisionId, backfill);
      }
      return null;
    }

    const revisionId = `core-${coreRuntimeVersion}-${String(coreImageDigest)
      .replace(/^sha256:/, '')
      .slice(0, 12)}`;
    const existing = await getRevision('standard', revisionId);
    if (existing) {
      // A staged update can be created before its image scan finishes; the
      // admin reviewing it should see the scan once it is there.
      if (coreScanFindings && !sameScanResult(existing.scanFindings, coreScanFindings)) {
        return updateRevision('standard', revisionId, {
          scanFindings: coreScanFindings,
          // The refresh accepted the earlier scan; it judges this one afresh,
          // and its next tick holds the revision in review again if the scan is
          // not clean. This applies before and after the status poll returns an
          // accepted revision to READY. An administrator's acceptance stands, as
          // it does for a built revision.
          ...(existing.securityFindingsAcceptedBy === 'platform' &&
          ['READY', 'SECURITY_REVIEW'].includes(existing.status)
            ? {
                securityFindingsAcceptedAt: null,
                securityFindingsAcceptedBy: null,
                securityFindingsAcceptance: null,
              }
            : {}),
        });
      }
      return existing;
    }

    const createdAt = now();
    const recipe = {
      ...published.recipe,
      base: {
        environmentId: 'core',
        revisionId,
        imageUri: coreImageUri,
        imageDigest: coreImageDigest,
      },
    };
    // The staged revision is the core image as built; OS updates belong to the
    // patched revisions the refresh builds from it.
    delete recipe.osUpdates;
    const flattenedRecipe = flattenRecipe(recipe);
    const revision = {
      ...revisionKey('standard', revisionId),
      ...revisionStatusIndex('READY', createdAt, 'standard', revisionId),
      type: 'EnvironmentRevision',
      environmentId: 'standard',
      revisionId,
      status: 'READY',
      recipe,
      flattenedRecipe,
      reason: 'core-update',
      runtimeCompatibilityVersion: compatibilityVersion(),
      createdAt,
      createdBy: actor,
      updatedAt: createdAt,
      imageUri: coreImageUri,
      imageDigest: coreImageDigest,
      imageSizeBytes: coreImageSizeBytes,
      amd64Image: coreAmd64Image,
      runtimeArn: coreRuntimeArn,
      runtimeVersion: coreRuntimeVersion,
      runtimeEndpoint: null,
      generatedDockerfile: revisionDockerfile(recipe, flattenedRecipe),
      verification: {
        status: 'PASSED',
        source: 'core-runtime',
        completedAt: createdAt,
      },
      scanFindings: coreScanFindings,
    };
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table(),
                Item: revision,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: table(),
                Key: environmentKey('standard'),
                UpdateExpression:
                  'SET currentRevisionId = :revision, #status = :status, updateAvailable = :yes, updatedAt = :updated',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':revision': revisionId,
                  ':status': 'UPDATE_AVAILABLE',
                  ':yes': true,
                  ':updated': createdAt,
                },
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (error?.name !== 'TransactionCanceledException') throw error;
    }
    return getRevision('standard', revisionId);
  };

  // Verification lease. The status poll runs every minute and may take up to
  // its Lambda timeout, so two polls can see the same VERIFYING revision. The
  // lease makes one of them the revision's only verifier until it finishes or
  // the lease expires (a crashed holder never blocks the revision for longer
  // than the TTL): only the holder may mint, reuse, retain or release the
  // revision's validation session. Atomic: one conditional write. Returns the
  // revision as the holder now sees it, or null when another poll holds it.
  const acquireVerificationLease = async (environmentId, revisionId, { owner, ttlMs }) => {
    const nowMs = Date.parse(now());
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: revisionKey(environmentId, revisionId),
          UpdateExpression:
            'SET verificationLeaseOwner = :owner, verificationLeaseExpiresAt = :expires',
          ConditionExpression:
            '#status = :verifying AND (attribute_not_exists(verificationLeaseExpiresAt) OR verificationLeaseExpiresAt < :now)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':owner': owner,
            ':expires': nowMs + ttlMs,
            ':now': nowMs,
            ':verifying': 'VERIFYING',
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Ends the lease, only if this owner still holds it.
  const releaseVerificationLease = async (environmentId, revisionId, owner) => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: revisionKey(environmentId, revisionId),
          UpdateExpression: 'REMOVE verificationLeaseOwner, verificationLeaseExpiresAt',
          ConditionExpression: 'verificationLeaseOwner = :owner',
          ExpressionAttributeValues: { ':owner': owner },
        }),
      );
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
    }
  };

  const getRefreshSettings = async () => {
    const { Item } = await ddb.send(
      new GetCommand({ TableName: table(), Key: REFRESH_SETTINGS_KEY, ConsistentRead: true }),
    );
    return Item ?? null;
  };

  // Saves the administrator's settings and the next run they schedule, keeping
  // the last run's record.
  const saveRefreshSettings = async ({ settings, nextRunAt, actor }) => {
    const { Attributes } = await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: REFRESH_SETTINGS_KEY,
        UpdateExpression:
          'SET schedule = :schedule, patchStandard = :patchStandard, rebuildDependents = :rebuildDependents, publishMode = :publishMode, nextRunAt = :nextRunAt, updatedAt = :updated, updatedBy = :actor',
        ExpressionAttributeValues: {
          ':schedule': settings.schedule,
          ':patchStandard': settings.patchStandard,
          ':rebuildDependents': settings.rebuildDependents,
          ':publishMode': settings.publishMode,
          ':nextRunAt': nextRunAt,
          ':updated': now(),
          ':actor': actor ?? null,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return Attributes;
  };

  // Moves a due run's nextRunAt on and records it as `activeRun` until its
  // record is written. Only the tick that moves it starts the run, so
  // overlapping ticks start it once; a tick interrupted after the claim leaves
  // activeRun behind for a later tick to take over (reclaimRefreshRun). Null
  // when another tick, or a settings change, moved it first.
  const claimRefreshRun = async ({ expectedNextRunAt, nextRunAt, activeRun }) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: REFRESH_SETTINGS_KEY,
          ConditionExpression: 'nextRunAt = :expected',
          UpdateExpression: 'SET nextRunAt = :next, activeRun = :active REMOVE pendingRun',
          ExpressionAttributeValues: {
            ':expected': expectedNextRunAt,
            ':next': nextRunAt,
            ':active': activeRun,
          },
          ReturnValues: 'ALL_OLD',
        }),
      );
      // The claimed item as it was: pendingRun says an administrator asked.
      return { pendingRun: Attributes?.pendingRun ?? null };
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Takes over a claimed run whose lease ended without its record: only the
  // tick that read this lease wins. The run's activeRun as now stored, or null.
  const reclaimRefreshRun = async ({ runId, expectedLeaseUntil, leaseUntil }) => {
    try {
      const { Attributes } = await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: REFRESH_SETTINGS_KEY,
          ConditionExpression: 'activeRun.runId = :runId AND activeRun.leaseUntil = :expected',
          UpdateExpression: 'SET activeRun.leaseUntil = :lease',
          ExpressionAttributeValues: {
            ':runId': runId,
            ':expected': expectedLeaseUntil,
            ':lease': leaseUntil,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes?.activeRun ?? null;
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') return null;
      throw error;
    }
  };

  // Run now: makes a run due straight away for the next tick to claim, so the
  // request returns before any build starts.
  const requestRefreshRun = async ({ actor }) => {
    const requestedAt = now();
    const pendingRun = { requestedBy: actor ?? null, requestedAt };
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: REFRESH_SETTINGS_KEY,
        UpdateExpression: 'SET nextRunAt = :at, pendingRun = :pending',
        ExpressionAttributeValues: { ':at': requestedAt, ':pending': pendingRun },
      }),
    );
    return pendingRun;
  };

  // The run's record, and the end of its claim when the claim is still its own
  // (a run that recorded late must not end a later run's claim).
  const recordRefreshRun = async (run) => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: REFRESH_SETTINGS_KEY,
          ConditionExpression: 'activeRun.runId = :runId',
          UpdateExpression: 'SET lastRun = :run REMOVE activeRun',
          ExpressionAttributeValues: { ':run': run, ':runId': run.runId },
        }),
      );
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: REFRESH_SETTINGS_KEY,
          UpdateExpression: 'SET lastRun = :run',
          ExpressionAttributeValues: { ':run': run },
        }),
      );
    }
  };

  // The last base-update rebuilds of the tick, and the environments it could
  // not rebuild, which it does not try again until their base publishes.
  const recordRefreshFollow = (follow) =>
    ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: REFRESH_SETTINGS_KEY,
        UpdateExpression: 'SET lastFollow = :follow',
        ExpressionAttributeValues: { ':follow': follow },
      }),
    );

  // Default environment for new spaces (shared/environment-default.js).
  const getDefaultEnvironment = () => readDefaultEnvironment({ ddb, tableName: table() });
  const setDefaultEnvironment = ({ environmentId, actor }) =>
    writeDefaultEnvironment({ ddb, tableName: table(), environmentId, actor, now: now() });
  // The check space and intent creation apply; throws an environment resolution error.
  const resolvePublishedEnvironment = (environmentId) =>
    resolvePublished({
      ddb,
      tableName: table(),
      environmentId,
      fallback: { compatibilityVersion: compatibilityVersion() },
    });

  return {
    getEnvironment,
    getRevision,
    getDefaultEnvironment,
    setDefaultEnvironment,
    resolvePublishedEnvironment,
    listEnvironments,
    listRevisions,
    createEnvironment,
    createRevision,
    updateEnvironment,
    updateRevision,
    publishRevision,
    acquireVerificationLease,
    releaseVerificationLease,
    listRevisionsByStatus,
    markDependentsUpdateAvailable,
    reconcileBaseUpdates,
    markToolUpdatesAvailable,
    putLookup,
    getLookup,
    removeLookup,
    scanRegistry,
    seedSystemEnvironments,
    stageCoreRevision,
    getRefreshSettings,
    saveRefreshSettings,
    claimRefreshRun,
    reclaimRefreshRun,
    requestRefreshRun,
    recordRefreshRun,
    recordRefreshFollow,
  };
};

export default { createEnvironmentStore };
