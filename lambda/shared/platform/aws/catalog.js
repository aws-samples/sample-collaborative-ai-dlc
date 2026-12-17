import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { blockPk, catalogGsi1Pk, LATEST, versionSk } from '../../blocks.js';
import { workflowPk, workflowVersionPrefix } from '../../workflows.js';
import { readReleaseManifest } from '../../aidlc-release.js';
import { getRelease } from '../../release-registry.js';
import { bodyToString, bodyToStringWithin, isNotFound } from '../../methodology-catalog.js';

export const streamToString = async (body) => {
  if (!body) return '';
  if (typeof body.transformToString === 'function') return body.transformToString();
  const chunks = [];
  for await (const c of body) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
};

export const assembleWorkflow = (items, { workflowId, workflowVersion }) => {
  const liveSk = (sk) => sk.replace(workflowVersionPrefix(workflowVersion), '');
  const placements = [];
  const ruleRefs = [];
  const scopeRefs = [];
  const phases = [];
  let sourceRef = null;
  let cedarPolicies = null;
  for (const it of items) {
    const sk = liveSk(it.sk);
    if (sk === 'META') {
      sourceRef = it.sourceRef ?? null;
      cedarPolicies = it.cedarPolicies ?? null;
    } else if (sk.startsWith('PLACEMENT#')) {
      placements.push({
        stageId: it.stageId,
        stageTenant: it.stageTenant ?? null,
        pinnedVersion: it.pinnedVersion ?? null,
        order: it.order ?? 0,
        phasePath: it.phasePath ?? null,
        scopeMembership: it.scopeMembership ?? {},
        ...(it.permissions != null ? { permissions: it.permissions } : {}),
      });
    } else if (sk.startsWith('RULEREF#')) {
      ruleRefs.push({ layer: it.layer, ruleId: it.ruleId });
    } else if (sk.startsWith('SCOPEREF#')) {
      scopeRefs.push({ scopeId: it.scopeId });
    } else if (sk.startsWith('PHASE#')) {
      phases.push({ phaseId: it.phaseId, path: it.path ?? null });
    }
  }
  return {
    workflowId,
    workflowVersion: Number(workflowVersion),
    sourceRef,
    ...(cedarPolicies != null ? { cedarPolicies } : {}),
    placements,
    ruleRefs,
    scopeRefs,
    phases,
  };
};

/** AWS storage only; no library resolution or release trust decisions. */
export function createAwsCatalogRepository({
  s3,
  ddb,
  bucket,
  blocksTable,
  workflowPrefixParameter = ':vp',
}) {
  const queryAll = async (input) => {
    const items = [];
    let ExclusiveStartKey;
    do {
      const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey }));
      items.push(...(page.Items ?? []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  };
  return Object.freeze({
    async readText(key, { maxBytes, onExceeded, allowMissing = false } = {}) {
      try {
        const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (maxBytes == null) return bodyToString(result.Body);
        if (Number(result.ContentLength ?? 0) > maxBytes) onExceeded(result.ContentLength);
        return bodyToStringWithin(result.Body, maxBytes, onExceeded);
      } catch (error) {
        if (allowMissing && isNotFound(error)) return null;
        throw error;
      }
    },
    readManifest: (args) => readReleaseManifest({ s3, bucket, ...args }),
    getRelease: (releaseId) =>
      ddb && blocksTable ? getRelease({ ddb, tableName: blocksTable, releaseId }) : null,
    async getBlock({ tenantId, type, blockId, version }) {
      const result = await ddb.send(
        new GetCommand({
          TableName: blocksTable,
          Key: {
            pk: blockPk(tenantId, type, blockId),
            sk: version == null ? LATEST : versionSk(version),
          },
        }),
      );
      return result.Item ?? null;
    },
    listBlocks: ({ tenantId, type }) =>
      queryAll({
        TableName: blocksTable,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': catalogGsi1Pk(tenantId, type) },
      }),
    async getWorkflowVersion({ tenantId, workflowId, workflowVersion }) {
      const items = await queryAll({
        TableName: blocksTable,
        ConsistentRead: true,
        KeyConditionExpression: `pk = :pk AND begins_with(sk, ${workflowPrefixParameter})`,
        ExpressionAttributeValues: {
          ':pk': workflowPk(tenantId, workflowId),
          [workflowPrefixParameter]: workflowVersionPrefix(workflowVersion),
        },
      });
      return items.length ? assembleWorkflow(items, { workflowId, workflowVersion }) : null;
    },
  });
}
