import { artifactLogicalKeyFromRow, selectCurrentArtifactHeads } from '../../artifact-identity.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { PlatformError, requireIdentifier } from '../contracts.js';
import { transaction, verifyDatabase } from './database.js';
import { artifactRow } from './artifacts.js';
import { artifactProjection, createArtifactDerivations } from './derivations.js';

const MAX_ARTIFACTS = 10000;
const MAX_NODES = 10000;
const MAX_BYTES = 32 * 1024 * 1024;
const refused = (code, message, status = 409) => {
  throw new PlatformError(code, message, status);
};

/** Operator-only index backfill; deliberately not exposed to workers or the HTTP API. */
export async function rebuildArtifactProjections(
  pool,
  scope,
  { apply = false, clock = () => new Date().toISOString() } = {},
) {
  const keys = [
    requireIdentifier(scope.projectId, 'projectId'),
    requireIdentifier(scope.intentId, 'intentId'),
  ];
  if (typeof apply !== 'boolean') refused('INVALID_APPLY', 'Apply must be a boolean', 400);
  await verifyDatabase(pool);
  return transaction(pool, async (db) => {
    // The same lock order as canonical artifact mutations. Nothing here changes
    // execution ownership/binding or makes a historical run resumable.
    const execution = (
      await db.query(
        'SELECT project_id,status,data FROM executions WHERE execution_id=$1 FOR UPDATE',
        [scope.intentId],
      )
    ).rows[0];
    if (
      !execution ||
      execution.project_id !== scope.projectId ||
      execution.data.projectId !== scope.projectId
    )
      refused('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
    if (
      !['DRAFT', 'SUCCEEDED', 'FAILED', 'CANCELLED'].includes(execution.status) ||
      execution.data.status !== execution.status
    )
      refused('EXECUTION_NOT_QUIESCENT', 'Stop the execution before rebuilding its projections');
    const intent = await db.query(
      'SELECT 1 FROM knowledge_intents WHERE project_id=$1 AND intent_id=$2 FOR UPDATE',
      keys,
    );
    if (!intent.rowCount) refused('INTENT_NOT_FOUND', 'Intent knowledge anchor not found', 404);
    const totals = (
      await db.query(
        `SELECT count(*) AS count,COALESCE(sum(octet_length(h.data::text)+COALESCE(octet_length(v.data::text),0)),0) AS bytes
       FROM artifact_heads h LEFT JOIN artifact_versions v USING(project_id,intent_id,artifact_id,revision)
       WHERE h.project_id=$1 AND h.intent_id=$2`,
        keys,
      )
    ).rows[0];
    if (Number(totals.count) > MAX_ARTIFACTS || Number(totals.bytes) > MAX_BYTES)
      refused('PROJECTION_REBUILD_LIMIT', 'Rebuild input exceeds 10000 artifacts or 32 MiB', 413);
    const { rows } = await db.query(
      `SELECT h.artifact_id,h.revision,h.data,v.data AS version,p.source_hash AS projected_hash
       FROM artifact_heads h LEFT JOIN artifact_versions v USING(project_id,intent_id,artifact_id,revision)
       LEFT JOIN artifact_derivations p ON p.project_id=h.project_id AND p.intent_id=h.intent_id
         AND p.artifact_id=h.artifact_id AND p.source_revision=h.revision
       WHERE h.project_id=$1 AND h.intent_id=$2 ORDER BY h.artifact_id`,
      keys,
    );
    const active = new Set(
      selectCurrentArtifactHeads(
        rows.map((row) => artifactRow(scope, row.data, row.artifact_id)),
        scope.intentId,
      ).map((row) => row.vertexId),
    );
    const now = clock();
    const derivations = createArtifactDerivations({ clock: () => now });
    const pending = [];
    const itemIds = new Set();
    let nodes = 0;
    let bytes = 0;
    for (const row of rows) {
      if (!active.has(row.artifact_id)) continue;
      if (
        !row.version ||
        row.data.revision !== row.revision ||
        row.version.revision !== row.revision ||
        (row.data.storageId ?? row.data.id) !== row.artifact_id ||
        (row.version.storageId ?? row.version.id) !== row.artifact_id
      )
        refused(
          'ARTIFACT_INTEGRITY_FAILED',
          'Current artifact has no matching immutable revision',
          502,
        );
      const source = {
        ...row.data,
        storageId: row.artifact_id,
        logicalKey: artifactLogicalKeyFromRow(artifactRow(scope, row.data)),
      };
      const projected = artifactProjection(scope, source, now);
      const historical = artifactProjection(
        scope,
        {
          ...row.version,
          storageId: row.artifact_id,
          logicalKey: artifactLogicalKeyFromRow(artifactRow(scope, row.version)),
        },
        now,
      );
      if (
        canonicalJson(projected) !== canonicalJson(historical) ||
        row.data.content !== row.version.content ||
        row.data.contentHash !== row.version.contentHash
      )
        refused(
          'ARTIFACT_INTEGRITY_FAILED',
          'Current content differs from its immutable revision',
          502,
        );
      nodes += projected.nodes.length;
      bytes += Buffer.byteLength(canonicalJson(projected));
      if (nodes > MAX_NODES || bytes > MAX_BYTES)
        refused('PROJECTION_REBUILD_LIMIT', 'Rebuild output exceeds 10000 nodes or 32 MiB', 413);
      for (const node of projected.nodes) {
        if (node.label === 'Section') continue;
        if (itemIds.has(node.id))
          refused('AMBIGUOUS_DERIVED_ITEM', 'Current artifacts define the same typed item ID');
        itemIds.add(node.id);
      }
      if (row.projected_hash) {
        if (row.projected_hash !== source.contentHash)
          refused(
            'DERIVATION_INTEGRITY_FAILED',
            'An immutable projection has a different source hash',
            502,
          );
      } else pending.push(source);
    }
    if (apply) for (const source of pending) await derivations.mirror(db, scope, source);
    return {
      applied: apply,
      scope,
      artifacts: active.size,
      alreadyProjected: active.size - pending.length,
      pending: apply ? 0 : pending.length,
      rebuilt: apply ? pending.length : 0,
      nodes,
      historicalOnly: execution.data.migration?.historical === true,
    };
  });
}
