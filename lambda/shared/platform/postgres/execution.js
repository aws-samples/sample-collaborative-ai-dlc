import { randomUUID, createHash } from 'node:crypto';
import {
  buildExecutionMeta,
  buildStageRow,
  buildHumanTaskRow,
  buildEventRow,
  buildOutputRow,
  buildMetricRow,
  buildGraphReadRow,
  buildSensorRow,
  executionTypeStateIndex,
  projectStatusIndex,
  activeExecutionIndex,
  ACTIVE_EXECUTION_STATUSES,
  outputKey,
  steeringKey,
} from '../../v2-process-keys.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { inventoryScopes, authScopeKey } from '../../agent-auth-inventory.js';
import { transaction } from './database.js';
import { createStageLifecycleRepository } from './stage-lifecycle.js';
import { createUnitRepository } from './unit-repository.js';
import { requireSpaceAccess } from './access.js';
import { validateBusinessDraft } from '../../business-draft.js';
import {
  PlatformError,
  requireIdentifier,
  requireFields,
  conditionalFailure,
  assertExecutionPlatform,
} from '../contracts.js';

const value = (row) => row?.data ?? null;
const active = (row) => ['RUNNING', 'WAITING'].includes(row?.status);
const clean = (input) => JSON.parse(JSON.stringify(input));

export function createPostgresExecutionRepository(
  pool,
  { binding, clock = () => new Date().toISOString(), ids = randomUUID },
) {
  const getExecution = async (executionId, _options, db = pool) =>
    value(
      (
        await db.query('SELECT data FROM executions WHERE execution_id=$1', [
          requireIdentifier(executionId, 'executionId'),
        ])
      ).rows[0],
    );
  const read = async (executionId, key, db = pool) =>
    value(
      (
        await db.query('SELECT data FROM process_records WHERE execution_id=$1 AND record_key=$2', [
          requireIdentifier(executionId, 'executionId'),
          key,
        ])
      ).rows[0],
    );
  const put = async (db, item, insert = false) => {
    try {
      await db.query(
        `INSERT INTO process_records(execution_id,record_key,data) VALUES($1,$2,$3)
         ${insert ? '' : 'ON CONFLICT(execution_id,record_key) DO UPDATE SET data=EXCLUDED.data'}`,
        [item.executionId, item.sk, item],
      );
    } catch (error) {
      if (error.code === '23505') throw conditionalFailure('Record already exists');
      throw error;
    }
    return clean(item);
  };
  const saveMeta = async (db, item) => {
    await db.query('UPDATE executions SET status=$2,data=$3 WHERE execution_id=$1', [
      item.executionId,
      item.status,
      item,
    ]);
    return clean(item);
  };
  const lock = async (db, executionId, ownership) => {
    const row = value(
      (
        await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR UPDATE', [
          requireIdentifier(executionId, 'executionId'),
        ])
      ).rows[0],
    );
    if (!row) throw conditionalFailure('Execution does not exist');
    assertExecutionPlatform(row, binding);
    if (ownership) {
      for (const name of ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId'])
        requireIdentifier(ownership[name], name);
      const stage = await read(executionId, `STAGE#${ownership.stageInstanceId}`, db);
      if (
        !active(row) ||
        row.orchestratorRunId !== ownership.orchestratorRunId ||
        stage?.stageCallbackId !== ownership.stageCallbackId
      )
        throw conditionalFailure();
    }
    return row;
  };
  const indexedMeta = (meta) => {
    const { GSI3PK: _pk, GSI3SK: _sk, ...rest } = meta;
    return {
      ...rest,
      ...projectStatusIndex(meta),
      ...executionTypeStateIndex({
        executionId: meta.executionId,
        type: 'EXECUTION',
        state: meta.status,
        id: 'META',
      }),
      ...(ACTIVE_EXECUTION_STATUSES.includes(meta.status) ? activeExecutionIndex(meta) : {}),
      updatedAt: clock(),
    };
  };
  const inventory = async (db, meta) => {
    const scopes = inventoryScopes(meta).map((scope) => authScopeKey(scope).pk);
    for (const scope of scopes)
      await db.query(
        'INSERT INTO auth_inventory_references(scope_key,execution_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [scope, meta.executionId],
      );
    for (const scope of new Set([...scopes, authScopeKey({ source: 'platform' }).pk]))
      await db.query(
        `INSERT INTO auth_scope_activity(scope_key,revision) VALUES($1,1)
        ON CONFLICT(scope_key) DO UPDATE SET revision=auth_scope_activity.revision+1`,
        [scope],
      );
  };
  const insertExecution = async (db, item) => {
    try {
      await db.query(
        'INSERT INTO executions(execution_id,project_id,status,started_at,data) VALUES($1,$2,$3,$4,$5)',
        [item.executionId, item.projectId, item.status, item.startedAt, item],
      );
    } catch (error) {
      if (error.code === '23505') throw conditionalFailure('Execution already exists');
      throw error;
    }
    await inventory(db, item);
    return clean(item);
  };
  const appendRecord =
    (builder, idField) =>
    async ({ ownership, ...input }) => {
      const item = builder({ ...input, [idField]: ids(), now: clock() });
      return transaction(pool, async (db) => {
        await lock(db, input.executionId, ownership);
        return put(db, item, true);
      });
    };
  const updateFields = [
    'status',
    'orchestratorRunId',
    'currentPhase',
    'currentStage',
    'pendingHumanTaskId',
    'completedAt',
    'failureReason',
    'failure',
    'resumeRequired',
    'orchestratorStartedAt',
    'orchestratorExpiresAt',
    'title',
    'prompt',
    'projectType',
    'completionValidation',
  ];
  const repo = {
    getExecution,
    getStage: (executionId, stageInstanceId) =>
      read(executionId, `STAGE#${requireIdentifier(stageInstanceId, 'stageInstanceId')}`),
    getHumanTask: (executionId, humanTaskId) =>
      read(executionId, `HUMAN#${requireIdentifier(humanTaskId, 'humanTaskId')}`),
    async createExecution(input) {
      for (const name of ['executionId', 'projectId', 'intentId'])
        requireIdentifier(input[name], name);
      if (input.platform) assertExecutionPlatform(input, binding);
      const item = {
        ...buildExecutionMeta({ ...input, startedAt: input.startedAt ?? clock() }),
        platform: binding,
      };
      return transaction(pool, (db) => insertExecution(db, item));
    },
    async createBusinessDraft({ projectId, userId, input }) {
      const invalid = validateBusinessDraft(input);
      if (invalid) throw new PlatformError('INVALID_DRAFT', invalid.error);
      if (input.source != null)
        throw new PlatformError(
          'TRACKER_SOURCE_UNAVAILABLE',
          'Tracker source binding has not been ported',
          501,
        );
      const id = ids();
      const item = buildExecutionMeta({
        executionId: id,
        intentId: id,
        projectId,
        platform: binding,
        status: 'DRAFT',
        configurationPending: true,
        title: input.title?.trim() || null,
        prompt: input.prompt?.trim() || null,
        draftSetup: input.draftSetup,
        startedBy: userId,
        startedAt: clock(),
      });
      return transaction(pool, async (db) => {
        await requireSpaceAccess(db, projectId, userId, 'write');
        const project = (
          await db.query('SELECT data FROM knowledge_projects WHERE project_id=$1 FOR SHARE', [
            projectId,
          ])
        ).rows[0];
        if (project?.data.kind !== 'v2')
          throw new PlatformError('INVALID_PROJECT_KIND', 'Project is not a v2 project');
        return insertExecution(db, item);
      });
    },
    async updateBusinessDraft({ projectId, intentId, userId, input }) {
      requireFields(input, ['title', 'prompt', 'source', 'ifDraftRevision']);
      if (!Number.isSafeInteger(input.ifDraftRevision) || input.ifDraftRevision < 0)
        throw new PlatformError(
          'edit_precondition_required',
          'Read the draft before editing it',
          428,
        );
      if (input.source != null)
        throw new PlatformError(
          'TRACKER_SOURCE_UNAVAILABLE',
          'Tracker source binding has not been ported',
          501,
        );
      for (const field of ['title', 'prompt'])
        if (input[field] !== undefined && input[field] !== null && typeof input[field] !== 'string')
          throw new PlatformError('INVALID_DRAFT', `${field} must be text or null`);
      return transaction(pool, async (db) => {
        await requireSpaceAccess(db, projectId, userId, 'write');
        const before = await lock(db, intentId);
        if (before.projectId !== projectId)
          throw new PlatformError('INTENT_NOT_FOUND', 'Intent not found in this space', 404);
        if (before.status !== 'DRAFT' || !before.configurationPending)
          throw new PlatformError(
            'DRAFT_EDIT_UNAVAILABLE',
            'Only unconfigured business drafts support this edit path',
            409,
          );
        if ((before.draftRevision ?? 0) !== input.ifDraftRevision)
          throw conditionalFailure('Draft changed; reload before saving');
        const fields = Object.fromEntries(
          ['title', 'prompt', 'source']
            .filter((key) => input[key] !== undefined)
            .map((key) => [key, input[key]]),
        );
        const next = { ...before, ...fields, draftRevision: input.ifDraftRevision + 1 };
        if (!next.title?.trim() && !next.prompt?.trim())
          throw new PlatformError('INVALID_DRAFT', 'A title or prompt is required');
        return saveMeta(db, indexedMeta(next));
      });
    },
    async updateExecution(input) {
      requireFields(input, [
        'executionId',
        'fromStatus',
        'ifOrchestratorRunId',
        'ifActiveOrchestratorRunId',
        'ifUpdatedAt',
        'ifPendingHumanTaskId',
        'ownership',
        ...updateFields,
      ]);
      return transaction(pool, async (db) => {
        const before = await lock(db, input.executionId, input.ownership);
        if (
          (input.fromStatus != null && before.status !== input.fromStatus) ||
          (input.ifOrchestratorRunId != null &&
            before.orchestratorRunId !== input.ifOrchestratorRunId) ||
          (input.ifActiveOrchestratorRunId != null &&
            (!active(before) || before.orchestratorRunId !== input.ifActiveOrchestratorRunId)) ||
          (input.ifUpdatedAt !== undefined && before.updatedAt !== input.ifUpdatedAt) ||
          (input.ifPendingHumanTaskId !== undefined &&
            before.pendingHumanTaskId !== input.ifPendingHumanTaskId)
        )
          throw conditionalFailure();
        const fields = Object.fromEntries(
          updateFields.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]),
        );
        return saveMeta(db, indexedMeta({ ...before, ...fields }));
      });
    },
    async claimStageAttempt({ executionId, ownership, stageId = null, phase = null }) {
      for (const name of ['orchestratorRunId', 'stageInstanceId', 'stageCallbackId'])
        requireIdentifier(ownership?.[name], name);
      return transaction(pool, async (db) => {
        const meta = await lock(db, executionId);
        if (!active(meta) || meta.orchestratorRunId !== ownership.orchestratorRunId)
          throw conditionalFailure();
        const before = await read(executionId, `STAGE#${ownership.stageInstanceId}`, db);
        if (before?.state === 'RUNNING' && before.stageCallbackId !== ownership.stageCallbackId)
          throw conditionalFailure();
        await put(db, {
          ...before,
          executionId,
          sk: `STAGE#${ownership.stageInstanceId}`,
          pk: `EXEC#${executionId}`,
          stageInstanceId: ownership.stageInstanceId,
          stageCallbackId: ownership.stageCallbackId,
          orchestratorRunId: ownership.orchestratorRunId,
          ...(stageId
            ? { stageId: before?.stageId ?? stageId, phase: before?.phase ?? phase }
            : {}),
        });
      });
    },
    async putStage({ ownership = null, ...input }) {
      if (ownership && input.stageInstanceId !== ownership.stageInstanceId)
        throw conditionalFailure('Stage scope mismatch');
      const item = buildStageRow({ ...input, now: clock() });
      return transaction(pool, async (db) => {
        await lock(db, input.executionId, ownership);
        return put(db, {
          ...item,
          ...(ownership ? { orchestratorRunId: ownership.orchestratorRunId } : {}),
        });
      });
    },
    async updateStageState(input) {
      requireFields(input, [
        'executionId',
        'stageInstanceId',
        'state',
        'runtimeError',
        'completedAt',
        'parkedAt',
        'cli',
        'cliSessionId',
        'resolvedModel',
        'pendingHumanTaskId',
        'pendingCodeCommitRefs',
        'ownership',
        'ifOrchestratorRunId',
      ]);
      if (input.ownership && input.stageInstanceId !== input.ownership.stageInstanceId)
        throw conditionalFailure('Stage scope mismatch');
      return transaction(pool, async (db) => {
        const meta = await lock(db, input.executionId, input.ownership);
        if (
          input.ifOrchestratorRunId &&
          (meta.status !== 'RUNNING' || meta.orchestratorRunId !== input.ifOrchestratorRunId)
        )
          throw conditionalFailure();
        const before = await read(input.executionId, `STAGE#${input.stageInstanceId}`, db);
        if (!before) throw conditionalFailure('Stage does not exist');
        const fields = {};
        for (const key of [
          'cli',
          'cliSessionId',
          'resolvedModel',
          'pendingHumanTaskId',
          'pendingCodeCommitRefs',
        ])
          if (input[key] !== undefined) fields[key] = input[key];
        for (const key of ['parkedAt', 'completedAt'])
          if (input[key] !== undefined && (key !== 'completedAt' || input[key] !== null))
            fields[key] = input[key] === true ? clock() : input[key];
        return put(db, {
          ...before,
          ...fields,
          state: input.state,
          runtimeError: input.runtimeError ?? null,
          updatedAt: clock(),
          ...executionTypeStateIndex({
            executionId: input.executionId,
            type: 'STAGE',
            state: input.state,
            id: input.stageInstanceId,
          }),
        });
      });
    },
    async createHumanTask({ ownership, orchestratorRunId, ifOrchestratorRunId, ...input }) {
      if (ownership && input.stageInstanceId !== ownership.stageInstanceId)
        throw conditionalFailure('Gate stage scope mismatch');
      const item = buildHumanTaskRow({
        ...input,
        humanTaskId: input.humanTaskId ?? ids(),
        now: clock(),
      });
      const runId = ownership?.orchestratorRunId ?? ifOrchestratorRunId ?? orchestratorRunId;
      return transaction(pool, async (db) => {
        const meta = await lock(db, input.executionId, ownership);
        if (runId && (meta.orchestratorRunId !== runId || !active(meta)))
          throw conditionalFailure();
        if (runId) item.orchestratorRunId = runId;
        if (ownership) {
          item.stageCallbackId = ownership.stageCallbackId;
          const stage = await read(input.executionId, `STAGE#${input.stageInstanceId}`, db);
          await put(db, {
            ...stage,
            state: 'WAITING_FOR_HUMAN',
            ...executionTypeStateIndex({
              executionId: input.executionId,
              type: 'STAGE',
              state: 'WAITING_FOR_HUMAN',
              id: input.stageInstanceId,
            }),
            pendingHumanTaskId: item.humanTaskId,
            parkedAt: clock(),
            updatedAt: clock(),
          });
        }
        await put(db, item, true);
        if ((ownership && !input.unitSlug) || (orchestratorRunId && !input.laneGate))
          await saveMeta(
            db,
            indexedMeta({ ...meta, status: 'WAITING', pendingHumanTaskId: item.humanTaskId }),
          );
        return clean(item);
      });
    },
    async answerHumanTask(input) {
      requireFields(input, [
        'executionId',
        'humanTaskId',
        'status',
        'answer',
        'answeredBy',
        'answeredByName',
        'ifOrchestratorRunId',
        'ifStageCallbackId',
        'ifStageAttempt',
        'stageInstanceId',
      ]);
      if (!['answered', 'approved', 'rejected'].includes(input.status))
        throw new PlatformError('INVALID_ANSWER_STATUS', 'Unsupported human-task answer status');
      return transaction(pool, async (db) => {
        const meta = await lock(db, input.executionId);
        const gate = await read(input.executionId, `HUMAN#${input.humanTaskId}`, db);
        if (!gate || gate.status !== 'pending') return null;
        const runId = input.ifOrchestratorRunId ?? gate.orchestratorRunId;
        if (runId && (meta.orchestratorRunId !== runId || !active(meta))) return null;
        if (input.stageInstanceId && input.stageInstanceId !== gate.stageInstanceId) return null;
        const callback = input.ifStageCallbackId ?? gate.stageCallbackId;
        if (callback || input.ifStageAttempt !== undefined) {
          const stage = await read(input.executionId, `STAGE#${gate.stageInstanceId}`, db);
          if (
            !stage ||
            (callback && stage.stageCallbackId !== callback) ||
            (input.ifStageAttempt !== undefined && (stage.attempt ?? 0) !== input.ifStageAttempt)
          )
            return null;
        }
        const updated = {
          ...gate,
          status: input.status,
          answer: input.answer ?? null,
          answeredBy: input.answeredBy ?? null,
          answeredByName: input.answeredByName ?? null,
          answeredAt: clock(),
          ...executionTypeStateIndex({
            executionId: input.executionId,
            type: 'HUMAN',
            state: input.status,
            id: input.humanTaskId,
          }),
        };
        await put(db, updated);
        if (runId)
          await db.query(
            'INSERT INTO workflow_outbox(id,execution_id,run_id,signal_name,payload) VALUES($1,$2,$3,$4,$5)',
            [
              `answer:${input.executionId}:${input.humanTaskId}`,
              input.executionId,
              runId,
              'human-task-answered',
              {
                humanTaskId: input.humanTaskId,
                runId,
                stageInstanceId: gate.stageInstanceId,
                stageCallbackId: gate.stageCallbackId ?? null,
              },
            ],
          );
        return clean(updated);
      });
    },
    appendEvent: appendRecord(buildEventRow, 'eventId'),
    recordMetric: appendRecord(buildMetricRow, 'metricId'),
    recordGraphRead: appendRecord(buildGraphReadRow, 'readId'),
    recordSensorRun: appendRecord(buildSensorRow, 'sensorRunId'),
    async appendOutput({ ownership, ...input }) {
      return transaction(pool, async (db) => {
        const meta = await lock(db, input.executionId, ownership);
        const seq = (meta.outputSeq ?? 0) + 1;
        if (!Number.isSafeInteger(seq) || seq > 999_999_999_999)
          throw new PlatformError('OUTPUT_LIMIT', 'Output sequence limit reached', 409);
        await saveMeta(db, { ...meta, outputSeq: seq });
        return put(db, buildOutputRow({ ...input, seq, now: clock() }), true);
      });
    },
    async getOutputs(
      executionId,
      { stageInstanceId, filterByStage = stageInstanceId !== undefined, afterSeq = null } = {},
    ) {
      const { rows } = await pool.query(
        `SELECT data FROM process_records WHERE execution_id=$1 AND data->>'type'='Output'
         AND ($2::bigint IS NULL OR (data->>'seq')::bigint>$2)
         AND (NOT $3::boolean OR data->>'stageInstanceId' IS NOT DISTINCT FROM $4::text)
         ORDER BY record_key`,
        [executionId, afterSeq, filterByStage, stageInstanceId ?? null],
      );
      return rows.map(value);
    },
    async getOutputsPage(
      executionId,
      { stageInstanceId, filterByStage = stageInstanceId !== undefined, afterSeq = null, maxBytes },
    ) {
      requireIdentifier(executionId, 'executionId');
      if (stageInstanceId != null) requireIdentifier(stageInstanceId, 'stageInstanceId');
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024)
        throw new PlatformError(
          'INVALID_OUTPUT_BUDGET',
          'Output page budget must be 1 byte to 4 MiB',
          400,
        );
      if (afterSeq !== null && !Number.isFinite(afterSeq))
        throw new PlatformError('INVALID_OUTPUT_CURSOR', 'afterSeq must be a number', 400);
      const first = afterSeq == null ? 0 : Math.max(0, Math.floor(afterSeq) + 1);
      if (first > 999_999_999_999) return { items: [], more: false };
      const { rows } = await pool.query(
        `WITH selected AS (
          SELECT data,record_key,octet_length(data::text) AS bytes FROM process_records
          WHERE execution_id=$1 AND record_key LIKE 'OUTPUT#%' AND record_key BETWEEN $2 AND $3
            AND (NOT $4::boolean OR data->>'stageInstanceId' IS NOT DISTINCT FROM $5::text)
          ORDER BY record_key LIMIT 1001
        ), sized AS (
          SELECT *,row_number() OVER(ORDER BY record_key) AS position,
            COALESCE(sum(bytes) OVER(ORDER BY record_key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS before_bytes
          FROM selected
        ) SELECT CASE WHEN position<=1000 AND before_bytes<$6 AND bytes<=1048576 THEN data END AS data,
          position,before_bytes,bytes FROM sized ORDER BY record_key`,
        [
          executionId,
          outputKey(executionId, first).sk,
          outputKey(executionId, 999_999_999_999).sk,
          filterByStage,
          stageInstanceId ?? null,
          maxBytes,
        ],
      );
      const items = [];
      for (const row of rows) {
        if (Number(row.position) > 1000 || Number(row.before_bytes) >= maxBytes)
          return { items, more: true };
        if (Number(row.bytes) > 1024 * 1024) {
          if (items.length) return { items, more: true };
          throw new PlatformError('OUTPUT_RECORD_LIMIT', 'A transcript record exceeds 1 MiB', 413);
        }
        items.push(row.data);
      }
      return { items, more: false };
    },
    async listProjectExecutions({ projectId, status = null, limit = 100 }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
        throw new PlatformError('INVALID_LIMIT', 'Limit must be 1-1000');
      return (
        await pool.query(
          'SELECT data FROM executions WHERE project_id=$1 AND ($2::text IS NULL OR status=$2) ORDER BY status DESC,started_at DESC,execution_id DESC LIMIT $3',
          [projectId, status, limit],
        )
      ).rows.map(value);
    },
    async listProjectExecutionsPage({ projectId, status = null, limit = 50, cursor }) {
      requireIdentifier(projectId, 'projectId');
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new PlatformError('INVALID_LIMIT', 'Page size must be 1-1000');
      if (cursor) {
        requireFields(cursor, ['v', 'provider', 'projectId', 'status', 'after']);
        if (
          cursor.v !== 1 ||
          cursor.provider !== 'postgres' ||
          cursor.projectId !== projectId ||
          cursor.status !== status ||
          !Array.isArray(cursor.after) ||
          cursor.after.length !== 3 ||
          cursor.after.some((part) => typeof part !== 'string' || !part || part.length > 512) ||
          (status !== null && cursor.after[0] !== status)
        )
          throw new PlatformError(
            'INVALID_CURSOR',
            'Continuation token does not belong to this project/filter',
          );
      }
      const { rows } = await pool.query(
        `SELECT data,status,started_at,execution_id FROM executions
         WHERE project_id=$1 AND ($2::text IS NULL OR status=$2)
         ${cursor ? 'AND (status,started_at,execution_id)<($4,$5,$6)' : ''}
         ORDER BY status DESC,started_at DESC,execution_id DESC LIMIT $3`,
        [projectId, status, limit + 1, ...(cursor ? cursor.after : [])],
      );
      const tail = rows[Math.min(limit, rows.length) - 1];
      return {
        items: rows.slice(0, limit).map(value),
        cursor:
          rows.length > limit
            ? {
                v: 1,
                provider: 'postgres',
                projectId,
                status,
                after: [tail.status, tail.started_at, tail.execution_id],
              }
            : null,
      };
    },
    async listEvents(executionId) {
      return (
        await pool.query(
          "SELECT data FROM process_records WHERE execution_id=$1 AND data->>'type'='Event' ORDER BY record_key",
          [executionId],
        )
      ).rows.map(value);
    },
    async listPendingSteering(executionId) {
      requireIdentifier(executionId, 'executionId');
      return transaction(pool, async (db) => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const where =
          "FROM process_records WHERE execution_id=$1 AND record_key LIKE 'STEER#%' AND data->>'status'='pending'";
        const total = (
          await db.query(
            `SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes ${where}`,
            [executionId],
          )
        ).rows[0];
        if (Number(total.count) > 5000 || Number(total.bytes) > 4 * 1024 * 1024)
          throw new PlatformError(
            'STEERING_RESULT_LIMIT',
            'Pending steering exceeds 5000 records or 4 MiB',
            413,
          );
        return (
          await db.query(`SELECT data ${where} ORDER BY record_key LIMIT 5001`, [executionId])
        ).rows.map(value);
      });
    },
    async markSteeringConsumed(input) {
      requireFields(input, ['executionId', 'steerId', 'createdAt', 'stageInstanceId', 'ownership']);
      const { executionId, steerId, createdAt, stageInstanceId, ownership } = input;
      requireIdentifier(steerId, 'steerId');
      if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)))
        throw new PlatformError(
          'INVALID_STEERING_TIME',
          'The recorded steering timestamp is required',
        );
      requireFields(ownership, ['stageInstanceId', 'stageCallbackId', 'orchestratorRunId']);
      if (stageInstanceId != null && stageInstanceId !== ownership.stageInstanceId)
        throw conditionalFailure('Steering consumer does not own the requested stage');
      return transaction(pool, async (db) => {
        await lock(db, executionId, ownership);
        const row = await read(executionId, steeringKey(executionId, createdAt, steerId).sk, db);
        if (!row || row.status !== 'pending') return null;
        if (
          row.executionId !== executionId ||
          row.steerId !== steerId ||
          row.createdAt !== createdAt
        )
          throw new PlatformError(
            'STEERING_INTEGRITY_FAILED',
            'Stored steering identity is inconsistent',
            502,
          );
        return put(db, {
          ...row,
          status: 'consumed',
          consumedAt: clock(),
          consumedByStageInstanceId: ownership.stageInstanceId,
          consumedByRunId: ownership.orchestratorRunId,
          consumedByOwnerHash: createHash('sha256').update(canonicalJson(ownership)).digest('hex'),
          ...executionTypeStateIndex({
            executionId,
            type: 'STEER',
            state: 'consumed',
            id: steerId,
          }),
        });
      });
    },
    async listQuorumEdits(executionId) {
      const { rows } = await pool.query(
        "SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE 'QEDIT#%' ORDER BY record_key",
        [requireIdentifier(executionId, 'executionId')],
      );
      return rows.map(value);
    },
    async getExecutionRecords(executionId, { includeOutputs = true } = {}) {
      return transaction(pool, async (db) => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const meta = await getExecution(executionId, undefined, db);
        const { rows } = await db.query(
          `WITH selected AS (
            SELECT data,record_key FROM process_records WHERE execution_id=$1
              AND ($2 OR record_key NOT LIKE 'OUTPUT#%') ORDER BY record_key LIMIT 10001
          ), bounded AS (
            SELECT *,count(*) OVER() AS count,sum(octet_length(data::text)) OVER() AS bytes FROM selected
          ) SELECT CASE WHEN count<=10000 AND bytes<=33554432 THEN data END AS data,count,bytes
            FROM bounded ORDER BY record_key`,
          [executionId, includeOutputs],
        );
        if (
          rows.length &&
          (Number(rows[0].count) > 10000 || Number(rows[0].bytes) > 32 * 1024 * 1024)
        )
          throw new PlatformError(
            'EXECUTION_RECORD_LIMIT',
            'Execution metadata exceeds 10000 records or 32 MiB',
            413,
          );
        const records = rows.map(value);
        const families = {
          stages: 'STAGE#',
          events: 'EVENT#',
          humanTasks: 'HUMAN#',
          metrics: 'METRIC#',
          graphReads: 'READ#',
          sensorRuns: 'SENSOR#',
          receipts: 'RECEIPT#',
          steering: 'STEER#',
          outputs: 'OUTPUT#',
          units: 'UNIT#',
          unitPrs: 'UNITPR#',
          feedbackBatches: 'FEEDBACK#',
          quorumEdits: 'QEDIT#',
          composes: 'COMPOSE#',
          deliveries: 'DELIVERY#',
        };
        return {
          meta,
          ...Object.fromEntries(
            Object.entries(families).map(([name, prefix]) => [
              name,
              records.filter((item) => item.sk.startsWith(prefix)),
            ]),
          ),
          unitPlan: records.find((item) => item.sk === 'UNITPLAN') ?? null,
          trackerSync: records.find((item) => item.sk === 'TRACKERSYNC') ?? null,
        };
      });
    },
  };
  return Object.freeze({
    ...repo,
    ...createStageLifecycleRepository({ pool, clock, read, put, lock }),
    ...createUnitRepository({ pool, clock, read, put, lock }),
  });
}
