import { createHash } from 'node:crypto';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { sanitizeProps } from '../../graph-properties.js';
import { LEARNING_LAYERS, knowledgeStamp } from '../../knowledge-contract.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
  assertExecutionPlatform,
} from '../contracts.js';
import { transaction } from './database.js';

const KINDS = ['TeamKnowledge', 'LearningRule'];
const MAX_ROWS = 5000;
const MAX_BYTES = 16 * 1024 * 1024;
const digest = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const text = (value, name, limit) => {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limit || value.includes('\0'))
    throw new PlatformError('INVALID_KNOWLEDGE_TEXT', `${name} must be text within ${limit} bytes`);
  return value;
};
const kindOf = (kind) => {
  if (!KINDS.includes(kind))
    throw new PlatformError('INVALID_KNOWLEDGE_KIND', 'Expected TeamKnowledge or LearningRule');
  return kind;
};
const tooLarge = () => {
  throw new PlatformError(
    'KNOWLEDGE_RESULT_LIMIT',
    'Project knowledge exceeds 5000 records or 16 MiB',
    413,
  );
};

// Callers authorize the project before using these internal named reads.
export async function readProjectKnowledge(db, scope, { kind = null, agentRef = null } = {}) {
  const projectId = requireIdentifier(scope.projectId, 'projectId');
  if (kind !== null) kindOf(kind);
  if (agentRef !== null) requireIdentifier(agentRef, 'agentRef');
  const params = [projectId, kind, agentRef];
  const where = `project_id=$1 AND ($2::text IS NULL OR kind=$2)
    AND ($3::text IS NULL OR data->>'agent_ref' IN ($3,'shared'))`;
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes
       FROM project_knowledge WHERE ${where}`,
      params,
    )
  ).rows[0];
  if (Number(total.count) > MAX_ROWS || Number(total.bytes) > MAX_BYTES) tooLarge();
  return (
    await db.query(
      `SELECT data FROM project_knowledge WHERE ${where}
       ORDER BY data->>'created_at',kind,record_id LIMIT ${MAX_ROWS + 1}`,
      params,
    )
  ).rows.map((row) => row.data);
}

/**
 * Project corpus writes are engine operations, not public human-edit routes.
 * The owner comes from the verified invocation, never from tool input.
 * Controllers supply ifOrchestratorRunId; stage workers supply all three fences.
 */
export function createPostgresProjectKnowledge(
  pool,
  { binding, clock = () => new Date().toISOString() } = {},
) {
  const lockOwner = async (db, scope, options) => {
    requireFields(options, ['ownership', 'ifOrchestratorRunId', 'expectedRevision']);
    const executionId = requireIdentifier(scope.executionId ?? scope.intentId, 'executionId');
    const runId = options.ownership?.orchestratorRunId ?? options.ifOrchestratorRunId;
    requireIdentifier(runId, 'orchestratorRunId');
    if (options.ownership) {
      requireFields(options.ownership, ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId']);
      for (const field of ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId'])
        requireIdentifier(options.ownership[field], field);
      if (options.ownership.stageInstanceId !== scope.stageInstanceId)
        throw conditionalFailure('Knowledge writer stage does not match its trusted scope');
      if (options.ifOrchestratorRunId && options.ifOrchestratorRunId !== runId)
        throw conditionalFailure('Knowledge writer run does not match its trusted scope');
    }
    const meta = (
      await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR UPDATE', [executionId])
    ).rows[0]?.data;
    if (
      !meta ||
      meta.projectId !== scope.projectId ||
      meta.intentId !== scope.intentId ||
      !['RUNNING', 'WAITING'].includes(meta.status) ||
      meta.orchestratorRunId !== runId
    )
      throw conditionalFailure('Knowledge writer execution or run changed');
    if (!binding)
      throw new PlatformError(
        'PLATFORM_CONFIGURATION_REQUIRED',
        'Knowledge writes require a platform binding',
        503,
      );
    assertExecutionPlatform(meta, binding);
    if (scope.stageInstanceId) {
      requireIdentifier(scope.stageInstanceId, 'stageInstanceId');
      const stage = (
        await db.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
          executionId,
          `STAGE#${scope.stageInstanceId}`,
        ])
      ).rows[0]?.data;
      if (
        !stage ||
        (options.ownership && stage.stageCallbackId !== options.ownership.stageCallbackId)
      )
        throw conditionalFailure('Knowledge writer stage attempt changed');
    }
    // Serialize corpus identities across different runs in the same project.
    const parent = await db.query(
      `SELECT 1 FROM knowledge_projects p JOIN knowledge_intents i USING(project_id)
       WHERE p.project_id=$1 AND i.intent_id=$2 FOR UPDATE OF p`,
      [scope.projectId, scope.intentId],
    );
    if (!parent.rowCount)
      throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
    return executionId;
  };
  const write = async (kind, scope, input, options = {}) => {
    requireIdentifier(scope.projectId, 'projectId');
    requireIdentifier(scope.intentId, 'intentId');
    if (
      options.expectedRevision !== undefined &&
      (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0)
    )
      throw new PlatformError('INVALID_REVISION', 'Expected a non-negative knowledge revision');
    requireFields(input, [
      'id',
      'title',
      'content',
      'props',
      ...(kind === 'TeamKnowledge' ? ['agentRef'] : ['layer', 'pairing']),
    ]);
    const id = requireIdentifier(input.id, 'id');
    const props = input.props ?? {};
    if (!props || typeof props !== 'object' || Array.isArray(props))
      throw new PlatformError('INVALID_KNOWLEDGE_PROPS', 'Knowledge properties must be an object');
    const clean = sanitizeProps(props);
    if (Buffer.byteLength(canonicalJson(clean)) > 16 * 1024)
      throw new PlatformError('KNOWLEDGE_PROPS_LIMIT', 'Knowledge properties exceed 16 KiB', 413);
    const supplied = {
      ...clean,
      title: text(input.title ?? '', 'title', 2000),
      content: text(input.content ?? '', 'content', 64 * 1024),
      ...(kind === 'TeamKnowledge'
        ? { agent_ref: requireIdentifier(input.agentRef || 'shared', 'agentRef'), tier: 'team' }
        : {
            layer: input.layer ?? 'project-learnings',
            pairing: requireIdentifier(input.pairing || 'feedforward-only', 'pairing'),
          }),
    };
    if (kind === 'LearningRule' && !LEARNING_LAYERS.includes(supplied.layer))
      throw new PlatformError(
        'INVALID_LEARNING_LAYER',
        `Learning layer must be one of ${LEARNING_LAYERS.join(', ')}`,
      );
    return transaction(pool, async (db) => {
      const executionId = await lockOwner(db, scope, options);
      const key = [scope.projectId, kind, id];
      const current = (
        await db.query(
          'SELECT revision,request_hash,data FROM project_knowledge WHERE project_id=$1 AND kind=$2 AND record_id=$3',
          key,
        )
      ).rows[0];
      const requestHash = digest({
        kind,
        id,
        supplied,
        provenance: knowledgeStamp({ ...scope, executionId }, ''),
        owner: options.ownership ?? { orchestratorRunId: options.ifOrchestratorRunId },
      });
      if (current?.request_hash === requestHash) return current.data;
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== (current?.revision ?? 0)
      )
        throw conditionalFailure('Project knowledge changed');
      const revision = (current?.revision ?? 0) + 1;
      const data = {
        ...current?.data,
        ...supplied,
        ...knowledgeStamp({ ...scope, executionId }, clock()),
        id,
        label: kind,
        revision,
      };
      const values = [...key, revision, digest(data), requestHash, data];
      await db.query(
        `INSERT INTO project_knowledge(project_id,kind,record_id,revision,digest,request_hash,data)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(project_id,kind,record_id) DO UPDATE SET
           revision=EXCLUDED.revision,digest=EXCLUDED.digest,request_hash=EXCLUDED.request_hash,data=EXCLUDED.data`,
        values,
      );
      await db.query(
        `INSERT INTO project_knowledge_versions(project_id,kind,record_id,revision,digest,request_hash,data)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        values,
      );
      return data;
    });
  };
  const read = (scope, options) =>
    transaction(pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return readProjectKnowledge(db, scope, options);
    });
  return Object.freeze({
    async recordTeamKnowledge(scope, input, options) {
      const data = await write('TeamKnowledge', scope, input, options);
      return { id: data.id, agentRef: data.agent_ref, created_at: data.created_at };
    },
    getTeamKnowledge: (scope, { agentRef = null } = {}) =>
      read(scope, { kind: 'TeamKnowledge', agentRef }),
    async recordLearningRule(scope, input, options) {
      const data = await write('LearningRule', scope, input, options);
      return { id: data.id, layer: data.layer, created_at: data.created_at };
    },
    getLearningRules: (scope) => read(scope, { kind: 'LearningRule' }),
  });
}
