import {
  buildMetricRow,
  buildReceiptRow,
  receiptKey,
  RECEIPT_KINDS,
  executionTypeStateIndex,
} from '../../v2-process-keys.js';
import { canonicalJson } from '../../workflow-checkpoint.js';
import { transaction } from './database.js';
import { PlatformError, requireIdentifier, conditionalFailure } from '../contracts.js';

/** Stage recovery/accounting uses the same execution lock as stage transitions. */
export function createStageLifecycleRepository({ pool, clock, read, put, lock }) {
  const stageKey = (stageInstanceId) =>
    `STAGE#${requireIdentifier(stageInstanceId, 'stageInstanceId')}`;
  const guardStage = (stageInstanceId, ownership) => {
    if (ownership && ownership.stageInstanceId !== stageInstanceId)
      throw conditionalFailure('Stage scope mismatch');
  };
  const patchStage = async ({ executionId, stageInstanceId, ownership }, update) =>
    transaction(pool, async (db) => {
      guardStage(stageInstanceId, ownership);
      await lock(db, executionId, ownership);
      const before = await read(executionId, stageKey(stageInstanceId), db);
      if (!before) throw conditionalFailure('Stage does not exist');
      const next = await update(before, db);
      if (next) await put(db, next);
      return next;
    });
  const list = async (executionId, prefix) => {
    const { rows } = await pool.query(
      'SELECT data FROM process_records WHERE execution_id=$1 AND record_key LIKE $2 ORDER BY record_key',
      [requireIdentifier(executionId, 'executionId'), `${prefix}%`],
    );
    return rows.map((row) => row.data);
  };
  return {
    async resumeStageRow(input) {
      return patchStage(input, (before) => {
        const timestamp = clock();
        const duration = Date.parse(timestamp) - Date.parse(before.parkedAt);
        const next = {
          ...before,
          state: 'RUNNING',
          updatedAt: timestamp,
          runtimeError: null,
          parkedAt: null,
          pendingHumanTaskId: null,
          waitMs:
            (Number.isFinite(Number(before.waitMs)) ? Number(before.waitMs) : 0) +
            (Number.isFinite(duration) ? Math.max(0, duration) : 0),
          ...executionTypeStateIndex({
            executionId: input.executionId,
            type: 'STAGE',
            state: 'RUNNING',
            id: input.stageInstanceId,
          }),
        };
        for (const field of [
          'cli',
          'cliSessionId',
          'resolvedModel',
          'stageCallbackId',
          'aidlcRepoRef',
        ])
          if (input[field] !== undefined) next[field] = input[field];
        return next;
      });
    },
    async recordStageUsage({
      executionId,
      stageInstanceId,
      unitSlug = null,
      sectionIndex = null,
      samples = [],
      cliUsageTotals = null,
      requestId,
      recordedAt,
      ownership = null,
    }) {
      guardStage(stageInstanceId, ownership);
      requireIdentifier(requestId, 'requestId');
      if (
        !Number.isFinite(Date.parse(recordedAt)) ||
        !Array.isArray(samples) ||
        samples.length > 20
      )
        throw new PlatformError(
          'INVALID_USAGE_SAMPLE',
          'Usage requires a timestamp and at most 20 samples',
        );
      for (const sample of samples)
        if (
          !sample.metrics ||
          typeof sample.metrics !== 'object' ||
          Object.values(sample.metrics).some((number) => !Number.isFinite(number) || number < 0)
        )
          throw new PlatformError(
            'INVALID_USAGE_SAMPLE',
            'Usage metrics must be nonnegative finite numbers',
          );
      const rows = samples.map((sample, index) =>
        buildMetricRow({
          executionId,
          stageInstanceId,
          unitSlug,
          sectionIndex,
          metricId: `${requestId}-${index}`,
          metrics: sample.metrics,
          resolvedModel: sample.resolvedModel ?? null,
          creditRate: sample.creditRate ?? null,
          measured: sample.measured === true,
          incomplete: sample.incomplete === true,
          now: recordedAt,
        }),
      );
      if (!rows.length && !cliUsageTotals) return [];
      return transaction(pool, async (db) => {
        try {
          await lock(db, executionId, ownership);
        } catch (error) {
          if (error.name === 'ConditionalCheckFailedException' && ownership) {
            const meta = (
              await db.query('SELECT data FROM executions WHERE execution_id=$1', [executionId])
            ).rows[0]?.data;
            error.code =
              meta?.orchestratorRunId !== ownership.orchestratorRunId ||
              !['RUNNING', 'WAITING'].includes(meta?.status)
                ? 'run_fence'
                : 'stage_fence';
          }
          throw error;
        }
        const previous = await Promise.all(rows.map((row) => read(executionId, row.sk, db)));
        if (previous.some(Boolean)) {
          if (
            previous.length &&
            previous.every((row, index) => row && canonicalJson(row) === canonicalJson(rows[index]))
          )
            return previous;
          throw new PlatformError(
            'IDEMPOTENCY_CONFLICT',
            'Usage request identity was reused with different or incomplete samples',
            409,
          );
        }
        if (cliUsageTotals) {
          const stage = await read(executionId, stageKey(stageInstanceId), db);
          if (!stage) throw conditionalFailure('Stage does not exist');
          await put(db, { ...stage, cliUsageTotals });
        }
        for (const row of rows) await put(db, row, true);
        return rows;
      });
    },
    async putReceipt(input) {
      if (!RECEIPT_KINDS.includes(input.kind))
        throw new PlatformError('INVALID_RECEIPT_KIND', `Unknown receipt kind: ${input.kind}`);
      const row = buildReceiptRow({ ...input, now: clock() });
      return transaction(pool, async (db) => {
        await lock(db, input.executionId, input.ownership);
        const before = await read(input.executionId, row.sk, db);
        return before ?? put(db, row, true);
      });
    },
    getReceipt: (executionId, selector) => read(executionId, receiptKey(executionId, selector).sk),
    async listReceipts(executionId, { kind, stageInstanceId, attempt } = {}) {
      return (await list(executionId, 'RECEIPT#'))
        .filter((row) => kind == null || row.kind === kind)
        .filter((row) => stageInstanceId == null || row.stageInstanceId === stageInstanceId)
        .filter((row) => attempt == null || Number(row.attempt) === Number(attempt));
    },
    async listSensorRuns(executionId, { stageInstanceId } = {}) {
      return (await list(executionId, 'SENSOR#')).filter(
        (row) => !stageInstanceId || row.stageInstanceId === stageInstanceId,
      );
    },
    async raiseStageCounter({ field, to, ...input }) {
      if (
        !['summaryRepairAttempts', 'planApprovalRepairAttempts'].includes(field) ||
        !Number.isSafeInteger(to) ||
        to < 0
      )
        throw new PlatformError('INVALID_STAGE_COUNTER', 'Unknown repair counter or invalid value');
      return Boolean(
        await patchStage(input, (before) =>
          before[field] === undefined || before[field] < to
            ? { ...before, [field]: to, updatedAt: clock() }
            : null,
        ),
      );
    },
    async setCommitDescription({ description, ...input }) {
      await patchStage(input, (before) => ({ ...before, commitDescription: description }));
    },
    async recordCommitDescriptionUse({ descriptionId, repos, ...input }) {
      return Boolean(
        await patchStage(input, (before) =>
          before.commitDescription?.descriptionId === descriptionId
            ? {
                ...before,
                commitDescription: {
                  ...before.commitDescription,
                  committedRepos: [...(before.commitDescription.committedRepos ?? []), ...repos],
                },
              }
            : null,
        ),
      );
    },
    async markLoopBackArchived({ loopBackId, ...input }) {
      await patchStage(input, (before) => ({ ...before, loopBackArchiveId: loopBackId }));
    },
    async setLoopBackRecommendation({ reason, ...input }) {
      await patchStage(input, (before) => {
        const { loopBackRecommendation: _old, ...row } = before;
        return reason ? { ...row, loopBackRecommendation: reason } : row;
      });
    },
  };
}
