import { randomUUID } from 'node:crypto';
import { conditionalFailure, PlatformError } from '../contracts.js';
import { transaction } from './database.js';

/**
 * Durable signals are retried with the same message id. Receivers must dedupe
 * that id; leases are not an exactly-once delivery guarantee.
 */
export function createWorkflowOutbox(pool) {
  return {
    async claim({ leaseSeconds = 30, limit = 20 } = {}) {
      if (
        !Number.isInteger(leaseSeconds) ||
        leaseSeconds < 1 ||
        leaseSeconds > 300 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new PlatformError('INVALID_LEASE', 'Invalid outbox lease or batch size');
      const leaseId = randomUUID();
      return transaction(pool, async (db) =>
        (
          await db.query(
            `WITH pending AS (
           SELECT id FROM workflow_outbox WHERE delivered_at IS NULL
           AND (lease_until IS NULL OR lease_until<=now()) ORDER BY created_at,id
           LIMIT $1 FOR UPDATE SKIP LOCKED
         ) UPDATE workflow_outbox o SET lease_id=$2,lease_until=now()+$3*interval '1 second',attempts=attempts+1
         FROM pending WHERE o.id=pending.id RETURNING o.*`,
            [limit, leaseId, leaseSeconds],
          )
        ).rows.map((row) => ({
          id: row.id,
          executionId: row.execution_id,
          runId: row.run_id,
          name: row.signal_name,
          payload: row.payload,
          leaseId: row.lease_id,
        })),
      );
    },
    async acknowledge({ id, leaseId }) {
      const result = await pool.query(
        'UPDATE workflow_outbox SET delivered_at=now(),lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND delivered_at IS NULL',
        [id, leaseId],
      );
      if (!result.rowCount) throw conditionalFailure('Outbox lease expired or changed');
    },
  };
}
