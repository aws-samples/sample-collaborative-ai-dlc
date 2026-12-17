import { createHash } from 'node:crypto';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { PlatformError } from '../contracts.js';

// Scheduling comes from UNITPLAN, never from graph prose or inferred file links.
export async function readUnitProjection(db, scope) {
  const row = (
    await db.query(
      `SELECT CASE WHEN octet_length(r.data::text)<=$3 THEN r.data END AS data
     FROM process_records r JOIN executions e USING(execution_id)
     WHERE r.execution_id=$2 AND r.record_key='UNITPLAN' AND e.data->>'projectId'=$1`,
      [scope.projectId, scope.intentId, 16 * 1024 * 1024],
    )
  ).rows[0];
  if (!row) return { units: [], sourceArtifactId: null, sourceDigest: null };
  if (!row.data || row.data.units?.length > 10000)
    throw new PlatformError(
      'GRAPH_RESULT_LIMIT',
      'Stored unit graph exceeds 10000 nodes or 16 MiB',
      413,
    );
  const plan = row.data;
  if (
    !Array.isArray(plan.units) ||
    plan.units.some(
      (unit) =>
        !unit ||
        typeof unit.slug !== 'string' ||
        !unit.slug ||
        Buffer.byteLength(unit.slug) > 512 ||
        !Array.isArray(unit.dependsOn) ||
        unit.dependsOn.some((slug) => typeof slug !== 'string'),
    ) ||
    new Set(plan.units.map((unit) => unit.slug)).size !== plan.units.length
  )
    throw new PlatformError(
      'UNIT_PLAN_INVALID',
      'Stored unit plan cannot be projected safely',
      502,
    );
  const sourceDigest = createHash('sha256')
    .update(
      canonicalJson({
        units: plan.units.map(({ slug, dependsOn }) => ({ slug, dependsOn })),
        sourceArtifactId: plan.sourceArtifactId ?? null,
        promotedAt: plan.promotedAt ?? null,
      }),
    )
    .digest('hex');
  return {
    sourceArtifactId: plan.sourceArtifactId,
    sourceDigest,
    units: plan.units.map((unit) => ({
      ...unit,
      id: `unit:${scope.intentId}:${unit.slug}`,
      label: 'UnitOfWork',
      created_at: plan.promotedAt ?? null,
    })),
  };
}
