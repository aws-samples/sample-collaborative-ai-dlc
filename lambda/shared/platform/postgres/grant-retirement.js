import { transaction } from './database.js';
import { PlatformError, requireIdentifier } from '../contracts.js';
import {
  gatewayGrantRetirementExpiry,
  executionRetirementSecond,
  GATEWAY_GRANT_RETIREMENT_SKEW_MS,
} from '../../grant-retirement-contract.js';

const id = (value, name) => {
  requireIdentifier(value, name);
  if (value.length > 128) throw new PlatformError('INVALID_GRANT_ID', `${name} is too long`);
  return value;
};
export function createPostgresGrantRetirement(pool, { now = Date.now } = {}) {
  const read = async (key, db = pool) =>
    (await db.query('SELECT data FROM gateway_retirements WHERE key=$1', [key])).rows[0]?.data ??
    null;
  return {
    async retireGrant({
      grantId,
      executionId = null,
      stageId = null,
      stageCallbackId = null,
      outcome = null,
    }) {
      const timestamp = now();
      const key = `GRANT#${id(grantId, 'grantId')}`;
      const data = {
        grantId,
        executionId,
        stageId,
        stageCallbackId,
        outcome,
        retiredAt: new Date(timestamp).toISOString(),
      };
      const result = await pool.query(
        'INSERT INTO gateway_retirements(key,data,expires_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [key, data, gatewayGrantRetirementExpiry(timestamp)],
      );
      return { retired: true, alreadyRetired: result.rowCount === 0 };
    },
    async retireExecution({ executionId, reason = null, ifOrchestratorRunId }) {
      const key = `EXEC#${id(executionId, 'executionId')}`;
      const timestamp = now();
      const retiredAt = executionRetirementSecond(timestamp);
      return transaction(pool, async (db) => {
        if (ifOrchestratorRunId !== undefined) {
          const meta = (
            await db.query('SELECT data FROM executions WHERE execution_id=$1 FOR UPDATE', [
              executionId,
            ])
          ).rows[0]?.data;
          if (!meta || (meta.orchestratorRunId ?? null) !== (ifOrchestratorRunId ?? null))
            return { retired: false, superseded: true, retiredAt: null };
        }
        const result = await db.query(
          `INSERT INTO gateway_retirements(key,data,expires_at) VALUES($1,$2,$3)
           ON CONFLICT(key) DO UPDATE SET data=EXCLUDED.data,expires_at=EXCLUDED.expires_at
           WHERE (gateway_retirements.data->>'retiredAt')::bigint<$4`,
          [
            key,
            {
              executionId,
              retiredAt,
              retirementReason:
                typeof reason === 'string' && reason ? reason.slice(0, 64) : 'unspecified',
              updatedAt: new Date(timestamp).toISOString(),
            },
            gatewayGrantRetirementExpiry(timestamp + GATEWAY_GRANT_RETIREMENT_SKEW_MS),
            retiredAt,
          ],
        );
        return { retired: true, alreadyRetired: result.rowCount === 0, retiredAt };
      });
    },
    async getExecutionRetirement(executionId) {
      return (await read(`EXEC#${id(executionId, 'executionId')}`))?.retiredAt ?? null;
    },
    async isRetired({ grantId, executionId = null, issuedAt }) {
      id(grantId, 'grantId');
      if (executionId && !Number.isSafeInteger(issuedAt))
        throw new PlatformError('INVALID_ISSUE_TIME', 'Grant issue time must be epoch seconds');
      return transaction(pool, async (db) => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        if (executionId) {
          id(executionId, 'executionId');
          const meta = (
            await db.query('SELECT data FROM executions WHERE execution_id=$1', [executionId])
          ).rows[0]?.data;
          const pending = meta?.pendingGrantRetirements ?? [];
          if (!Array.isArray(pending))
            throw new PlatformError(
              'INVALID_RETIREMENT_STATE',
              'Pending grant retirement state is invalid',
              503,
            );
          if (pending.includes(grantId)) return true;
        }
        if (await read(`GRANT#${grantId}`, db)) return true;
        const retirement = executionId ? await read(`EXEC#${executionId}`, db) : null;
        if (!retirement) return false;
        return !Number.isFinite(retirement.retiredAt) || issuedAt <= retirement.retiredAt;
      });
    },
  };
}
