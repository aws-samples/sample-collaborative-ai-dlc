import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { HUMAN_TASK_ANSWER_STATUSES } from '../../v2-process-keys.js';
import { artifactLogicalKeyFromRow, selectCurrentArtifactHeads } from '../../artifact-identity.js';
import { processSourceSnapshot, processSourceHash } from './process-graph.js';
import { readArtifactEntries } from './artifact-rows.js';
import { lockKnowledgeScope } from './knowledge-scope.js';
import { transaction } from './database.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';

const MAX_EDGES = 30000;
const MAX_BYTES = 16 * 1024 * 1024;
const tooLarge = () => {
  throw new PlatformError(
    'INFLUENCE_LIMIT',
    'Recorded influence exceeds its bounded source or edge limit',
    413,
  );
};
const sourceMapKey = (kind, key) => JSON.stringify([kind, key]);

async function sourceRows(db, scope, kind, selector) {
  const params = [scope.intentId, selector];
  const filter =
    kind === 'question'
      ? `record_key LIKE 'HUMAN#%' AND data->>'kind'='question' AND data->>'stageInstanceId'=$2
       AND data->>'status'=ANY($3::text[]) AND NULLIF(data->>'answeredAt','') IS NOT NULL`
      : `record_key LIKE 'STEER#%' AND data->>'steerId'=ANY($2::text[])`;
  if (kind === 'question') params.push(HUMAN_TASK_ANSWER_STATUSES);
  const where = `FROM process_records WHERE execution_id=$1 AND ${filter}`;
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes ${where}`,
      params,
    )
  ).rows[0];
  if (Number(total.count) > 5000 || Number(total.bytes) > 4 * 1024 * 1024) tooLarge();
  const rows = (
    await db.query(`SELECT record_key,data ${where} ORDER BY record_key LIMIT 5001`, params)
  ).rows;
  return rows.map((row) => {
    if (
      row.data.executionId !== scope.intentId ||
      (row.data.sk !== undefined && row.data.sk !== row.record_key)
    )
      throw new PlatformError(
        'INFLUENCE_SOURCE_INVALID',
        'Recorded input scope is inconsistent',
        502,
      );
    const snapshot = processSourceSnapshot(scope, kind, row.data);
    const key =
      kind === 'question' ? `HUMAN#${snapshot.id}` : `STEER#${snapshot.createdAt}#${snapshot.id}`;
    if (key !== row.record_key)
      throw new PlatformError(
        'INFLUENCE_SOURCE_INVALID',
        'Recorded input identity is inconsistent',
        502,
      );
    return { ...row, snapshot, hash: processSourceHash(snapshot) };
  });
}

async function record(db, scope, sources, targets, ownership, now) {
  if (!sources.length || !targets.length) return { linked: 0, changed: false };
  if (sources.length * targets.length > MAX_EDGES) tooLarge();
  const stamp = {
    stageInstanceId: ownership.stageInstanceId,
    orchestratorRunId: ownership.orchestratorRunId,
    ownerHash: createHash('sha256').update(canonicalJson(ownership)).digest('hex'),
    createdAt: now,
  };
  let changed = false;
  for (const source of sources) {
    const saved = await db.query(
      `INSERT INTO influence_sources(project_id,intent_id,source_kind,source_key,source_hash,data)
       VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(project_id,intent_id,source_kind,source_key,source_hash)
       DO UPDATE SET source_hash=influence_sources.source_hash
       WHERE influence_sources.data=EXCLUDED.data RETURNING source_hash`,
      [
        scope.projectId,
        scope.intentId,
        source.snapshot.sourceKind,
        source.record_key,
        source.hash,
        source.snapshot,
      ],
    );
    if (!saved.rowCount)
      throw new PlatformError(
        'INFLUENCE_INTEGRITY_FAILED',
        'An immutable input snapshot has changed',
        502,
      );
    for (const target of targets) {
      const inserted = await db.query(
        `INSERT INTO artifact_influences(project_id,intent_id,source_kind,source_key,source_hash,
          target_id,target_revision,target_hash,data)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [
          scope.projectId,
          scope.intentId,
          source.snapshot.sourceKind,
          source.record_key,
          source.hash,
          target.storageId,
          target.revision,
          target.contentHash,
          stamp,
        ],
      );
      changed ||= inserted.rowCount > 0;
      if (
        !inserted.rowCount &&
        !(
          await db.query(
            `SELECT 1 FROM artifact_influences WHERE project_id=$1 AND intent_id=$2 AND source_kind=$3
         AND source_key=$4 AND source_hash=$5 AND target_id=$6 AND target_revision=$7 AND target_hash=$8`,
            [
              scope.projectId,
              scope.intentId,
              source.snapshot.sourceKind,
              source.record_key,
              source.hash,
              target.storageId,
              target.revision,
              target.contentHash,
            ],
          )
        ).rowCount
      )
        throw new PlatformError(
          'INFLUENCE_INTEGRITY_FAILED',
          'An immutable influence target has changed',
          502,
        );
    }
  }
  if (changed) {
    const eventId = randomUUID();
    await db.query(
      'INSERT INTO application_events(id,project_id,intent_id,payload) VALUES($1,$2,$3,$4)',
      [
        eventId,
        scope.projectId,
        scope.intentId,
        {
          action: 'knowledge.changed',
          eventId,
          projectId: scope.projectId,
          intentId: scope.intentId,
          refresh: true,
        },
      ],
    );
  }
  return { linked: sources.length * targets.length, changed };
}

// Mirrors the existing writer's same-stage answered-question attribution.
// Human edits and system repairs of another stage do not inherit agent input.
export async function captureQuestionInfluences(db, scope, artifact, ownership, now) {
  if (!ownership || artifact.provenance?.stageInstanceId !== ownership.stageInstanceId) return;
  const sources = await sourceRows(db, scope, 'question', ownership.stageInstanceId);
  await record(db, scope, sources, [artifact], ownership, now);
}

export function createPostgresInfluences(
  pool,
  { binding, clock = () => new Date().toISOString() } = {},
) {
  return Object.freeze({
    async linkSteeringInfluences(scope, input = {}, { ownership } = {}) {
      requireFields(input, ['steerIds', 'stageInstanceId']);
      requireFields(ownership, ['stageInstanceId', 'stageCallbackId', 'orchestratorRunId']);
      for (const key of ['stageInstanceId', 'stageCallbackId', 'orchestratorRunId'])
        requireIdentifier(ownership[key], key);
      if (
        (input.stageInstanceId !== undefined &&
          input.stageInstanceId !== ownership.stageInstanceId) ||
        (scope.stageInstanceId != null && scope.stageInstanceId !== ownership.stageInstanceId)
      )
        throw conditionalFailure('Influence writer does not own the requested stage');
      const ids = input.steerIds ?? [];
      if (!Array.isArray(ids) || ids.length > 500)
        throw new PlatformError('INVALID_INFLUENCE_IDS', 'Supply at most 500 steering identifiers');
      ids.forEach((id) => requireIdentifier(id, 'steerId'));
      const unique = [...new Set(ids)];
      return transaction(pool, async (db) => {
        await lockKnowledgeScope(db, scope, ownership, binding);
        if (!unique.length) return { linked: 0 };
        const sources = await sourceRows(db, scope, 'steering', unique);
        if (
          sources.length !== unique.length ||
          new Set(sources.map((source) => source.snapshot.id)).size !== unique.length ||
          sources.some(
            (source) =>
              source.data.status !== 'consumed' ||
              source.data.consumedByStageInstanceId !== ownership.stageInstanceId,
          )
        )
          throw new PlatformError(
            'INFLUENCE_SOURCE_NOT_READY',
            'Steering must resolve uniquely to input consumed by this stage',
            409,
          );
        const entries = await readArtifactEntries(db, scope);
        const heads = selectCurrentArtifactHeads(
          entries.map((entry) => entry.view),
          scope.intentId,
        );
        const owned = new Set(
          heads
            .filter((head) => head.created_by_stage_instance_id === ownership.stageInstanceId)
            .map((head) => head.vertexId),
        );
        const targets = entries
          .filter((entry) => owned.has(entry.artifact_id))
          .map((entry) => ({
            ...entry.data,
            storageId: entry.artifact_id,
          }));
        const result = await record(db, scope, sources, targets, ownership, clock());
        return { linked: result.linked };
      });
    },
  });
}

export async function readInfluenceGraph(db, scope, { artifacts, sources }) {
  const heads = new Map(artifacts.map((artifact) => [artifact.vertexId, artifact]));
  const params = [scope.projectId, scope.intentId, [...heads.keys()]];
  const where = `FROM artifact_influences i JOIN artifact_heads h
    ON h.project_id=i.project_id AND h.intent_id=i.intent_id AND h.artifact_id=i.target_id
    WHERE i.project_id=$1 AND i.intent_id=$2 AND i.target_id=ANY($3::text[])
      AND i.target_revision=h.revision`;
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(row_to_json(i)::text)),0) AS bytes ${where}`,
      params,
    )
  ).rows[0];
  if (Number(total.count) > MAX_EDGES || Number(total.bytes) > MAX_BYTES) tooLarge();
  const rows = (
    await db.query(
      `SELECT source_kind,source_key,source_hash,target_id,target_revision,target_hash ${where}
     ORDER BY source_kind,source_key,source_hash,target_id,target_revision LIMIT ${MAX_EDGES + 1}`,
      params,
    )
  ).rows;
  const edges = [],
    valid = new Set(),
    invalid = new Set();
  for (const row of rows) {
    const head = heads.get(row.target_id);
    const source = sources.get(sourceMapKey(row.source_kind, row.source_key));
    if (
      !head ||
      head.version_count + 1 !== row.target_revision ||
      head.content_hash !== row.target_hash ||
      !source ||
      source.hash !== row.source_hash
    ) {
      invalid.add(JSON.stringify([row.source_kind, row.source_key, row.target_id]));
      continue;
    }
    valid.add(JSON.stringify([row.source_kind, row.source_key, row.target_id]));
    edges.push({ source: source.id, target: artifactLogicalKeyFromRow(head), label: 'INFLUENCES' });
  }
  const older = (
    await db.query(
      `SELECT EXISTS(
       SELECT 1 FROM artifact_influences i JOIN artifact_heads h
         ON h.project_id=i.project_id AND h.intent_id=i.intent_id AND h.artifact_id=i.target_id
       WHERE i.project_id=$1 AND i.intent_id=$2 AND i.target_id=ANY($3::text[])
         AND i.target_revision<h.revision AND NOT EXISTS(
           SELECT 1 FROM artifact_influences c WHERE c.project_id=i.project_id AND c.intent_id=i.intent_id
           AND c.source_kind=i.source_kind AND c.source_key=i.source_key AND c.target_id=i.target_id
           AND c.target_revision=h.revision AND c.target_hash=h.data->>'contentHash'
         )
     ) AS stale`,
      params,
    )
  ).rows[0].stale;
  const stale = older || [...invalid].some((key) => !valid.has(key));
  return { edges, warnings: stale ? ['stale-influence-evidence'] : [] };
}
