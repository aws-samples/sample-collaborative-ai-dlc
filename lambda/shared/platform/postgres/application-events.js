import { randomUUID } from 'node:crypto';
import { transaction } from './database.js';
import { PlatformError, conditionalFailure, requireIdentifier } from '../contracts.js';

export function createApplicationEvents(pool) {
  return Object.freeze({
    async claim({ limit = 20, leaseSeconds = 30, projectId = null } = {}) {
      if (projectId !== null) requireIdentifier(projectId, 'projectId');
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isSafeInteger(leaseSeconds) ||
        leaseSeconds < 1 ||
        leaseSeconds > 300
      )
        throw new PlatformError('INVALID_LEASE', 'Invalid application-event lease or batch size');
      const leaseId = randomUUID();
      return transaction(pool, async (db) =>
        (
          await db.query(
            `WITH pending AS (
           SELECT id FROM application_events WHERE delivered_at IS NULL
           AND (lease_until IS NULL OR lease_until<=now()) AND ($4::text IS NULL OR project_id=$4)
           ORDER BY created_at,id
           LIMIT $1 FOR UPDATE SKIP LOCKED
         ) UPDATE application_events e SET lease_id=$2,lease_until=now()+$3*interval '1 second',attempts=attempts+1
         FROM pending WHERE e.id=pending.id RETURNING e.id,e.project_id,e.intent_id,e.payload,e.lease_id`,
            [limit, leaseId, leaseSeconds, projectId],
          )
        ).rows.map((row) => ({
          id: row.id,
          scope: { projectId: row.project_id, intentId: row.intent_id },
          payload: row.payload,
          leaseId: row.lease_id,
        })),
      );
    },
    async acknowledge({ id, leaseId }) {
      const result = await pool.query(
        'UPDATE application_events SET delivered_at=now(),lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND delivered_at IS NULL',
        [id, leaseId],
      );
      if (!result.rowCount) throw conditionalFailure('Application-event lease expired or changed');
    },
  });
}
