import {
  deliveryView,
  deliveryPullRequestRows,
  recordedPullRequests,
} from '../../final-delivery-view.js';
import { pullRequestGraphNode, unitPullRequestGraphNode } from '../../knowledge-graph-dto.js';
import { unitPrKey } from '../../v2-process-keys.js';
import { PlatformError } from '../contracts.js';

const MAX_BYTES = 4 * 1024 * 1024;
const invalid = () => {
  throw new PlatformError(
    'DELIVERY_GRAPH_INVALID',
    'Stored pull-request evidence is inconsistent',
    502,
  );
};
const limited = () => {
  throw new PlatformError(
    'DELIVERY_GRAPH_LIMIT',
    'Delivery graph exceeds 5000 records or 4 MiB',
    413,
  );
};
const identifier = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /\p{Cc}/u.test(value))
    invalid();
  return value;
};
const recordedUrl = (value) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048 || /\p{Cc}/u.test(value)) invalid();
  let url;
  try {
    url = new URL(value);
  } catch {
    invalid();
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) invalid();
  return value;
};

export async function readDeliveryGraph(db, scope) {
  const params = [scope.projectId, scope.intentId];
  const source = (
    await db.query(
      `SELECT CASE WHEN octet_length(data::text)<=$3 THEN data END AS data,
     octet_length(data::text) AS bytes FROM executions WHERE project_id=$1 AND execution_id=$2`,
      [...params, MAX_BYTES],
    )
  ).rows[0];
  if (!source) return { nodes: [], warnings: [] };
  if (!source.data) limited();
  const meta = source.data;
  if (meta.projectId !== scope.projectId || meta.intentId !== scope.intentId) invalid();
  const where = `FROM process_records WHERE execution_id=$1 AND
    (record_key LIKE 'DELIVERY#%' OR record_key LIKE 'UNITPR#%' OR record_key='TRACKERSYNC')`;
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes ${where}`,
      [scope.intentId],
    )
  ).rows[0];
  if (Number(total.count) > 5000 || Number(total.bytes) + Number(source.bytes) > MAX_BYTES)
    limited();
  const rows = (
    await db.query(`SELECT record_key,data ${where} ORDER BY record_key LIMIT 5001`, [
      scope.intentId,
    ])
  ).rows;
  const deliveries = [],
    unitPrs = [];
  let trackerSync = null;
  for (const { record_key, data } of rows) {
    if (data.executionId !== scope.intentId || (data.sk !== undefined && data.sk !== record_key))
      invalid();
    if (record_key === 'TRACKERSYNC') {
      if (data.projectId != null && data.projectId !== scope.projectId) invalid();
      if (data.intentId != null && data.intentId !== scope.intentId) invalid();
      if (
        data.pullRequests != null &&
        (!Array.isArray(data.pullRequests) ||
          data.pullRequests.some((pr) => !pr || typeof pr !== 'object' || Array.isArray(pr)))
      )
        invalid();
      trackerSync = data;
    } else if (record_key.startsWith('DELIVERY#')) {
      identifier(data.orchestratorRunId);
      if (
        record_key !== `DELIVERY#${data.orchestratorRunId}` ||
        !Array.isArray(data.repositories) ||
        data.repositories.some((repo) => !repo || typeof repo !== 'object' || Array.isArray(repo))
      )
        invalid();
      deliveries.push(data);
    } else {
      identifier(data.repository);
      identifier(data.unitSlug);
      identifier(data.provider);
      if (
        (data.sectionIndex != null &&
          (!Number.isSafeInteger(data.sectionIndex) || data.sectionIndex < 0)) ||
        record_key !==
          unitPrKey(scope.intentId, data.sectionIndex ?? null, data.unitSlug, data.repository).sk
      )
        invalid();
      if (data.number == null && !data.url) continue;
      if (
        !['string', 'number'].includes(typeof data.number) ||
        !String(data.number).trim() ||
        String(data.number).length > 64 ||
        /\p{Cc}/u.test(String(data.number)) ||
        (typeof data.number === 'number' && !Number.isSafeInteger(data.number))
      )
        invalid();
      unitPrs.push({
        ...unitPullRequestGraphNode({
          id: JSON.stringify([
            'unit-pull-request',
            scope.intentId,
            data.sectionIndex ?? null,
            data.unitSlug,
            data.repository,
            data.provider,
            String(data.number),
          ]),
          pr_url: recordedUrl(data.url),
          pr_number: String(data.number),
          repository: data.repository,
          provider: data.provider,
          section_index: data.sectionIndex,
          unit_slug: data.unitSlug,
          source_branch: data.sourceBranch,
          target_branch: data.targetBranch,
          head_sha: data.headSha,
          state: data.state,
          created_at: data.createdAt,
        }),
        recordedOnly: true,
      });
    }
  }
  const selected = recordedPullRequests({ meta, deliveries, trackerSync });
  const view = deliveryView(meta, selected);
  const nodes = deliveryPullRequestRows(view).map((row) => {
    identifier(row.repository);
    const captured = view.repositories.find(
      (repo) => repo.repoId === row.repository && repo.pr?.prUrl === row.prUrl,
    );
    return {
      ...pullRequestGraphNode({
        id: JSON.stringify(['pull-request', scope.intentId, row.repository, row.prUrl]),
        pr_url: recordedUrl(row.prUrl),
        pr_number: row.prNumber,
        repository: row.repository,
        branch: row.branch,
        base_branch: row.baseBranch,
        created_at: row.createdAt,
      }),
      state: captured?.prState ?? null,
      recordedOnly: true,
    };
  });
  return {
    nodes: [...nodes, ...unitPrs],
    warnings: view.repositories.some((repo) => repo.conflictingPrUrls?.length > 1)
      ? ['ambiguous-delivery']
      : [],
  };
}
