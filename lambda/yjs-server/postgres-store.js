import { transaction } from '../shared/platform/postgres/database.js';
import { conditionalFailure, requireIdentifier } from '../shared/platform/contracts.js';
import { scopeKey } from './cluster.js';

const snapshotScope = (documentId) => ({
  projectId: 'collaboration',
  intentId: scopeKey(documentId),
});

export class PostgresStore {
  constructor({ pool, blobs, logger = console, clock = Date.now }) {
    if (!pool || !blobs) throw new Error('PostgreSQL and immutable Blob storage are required');
    Object.assign(this, { pool, blobs, logger, clock });
  }
  async register(member) {
    requireIdentifier(member.id, 'memberId');
    await this.pool.query(
      'INSERT INTO collaboration_members(id,data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data',
      [member.id, member],
    );
  }
  async unregister(id) {
    await this.pool.query('DELETE FROM collaboration_members WHERE id=$1', [id]);
  }
  async members(now) {
    return (
      await this.pool.query(
        "SELECT data FROM collaboration_members WHERE (data->>'expiresAt')::bigint>$1",
        [Math.floor(now / 1000)],
      )
    ).rows.map((row) => row.data);
  }
  async get(documentId) {
    return (
      await this.pool.query('SELECT data FROM document_leases WHERE document_id=$1', [documentId])
    ).rows[0]?.data;
  }
  async locked(db, documentId) {
    const scope = scopeKey(documentId);
    await db.query('INSERT INTO document_scopes(scope_id) VALUES($1) ON CONFLICT DO NOTHING', [
      scope,
    ]);
    const parent = (
      await db.query('SELECT deleted_at FROM document_scopes WHERE scope_id=$1 FOR UPDATE', [scope])
    ).rows[0];
    if (parent.deleted_at) throw conditionalFailure('Document scope was deleted');
    return (
      await db.query('SELECT data FROM document_leases WHERE document_id=$1 FOR UPDATE', [
        documentId,
      ])
    ).rows[0]?.data;
  }
  async put(db, data) {
    await db.query(
      'INSERT INTO document_leases(document_id,scope_id,data) VALUES($1,$2,$3) ON CONFLICT(document_id) DO UPDATE SET data=EXCLUDED.data',
      [data.documentId, scopeKey(data.documentId), data],
    );
    return data;
  }
  async claim(lease, now) {
    requireIdentifier(lease.leaseToken, 'leaseToken');
    return transaction(this.pool, async (db) => {
      const previous = await this.locked(db, lease.documentId);
      if (previous?.deletedAt || (previous?.leaseUntil && previous.leaseUntil > now))
        throw conditionalFailure('Document already has an owner');
      return this.put(db, {
        ...previous,
        documentId: lease.documentId,
        ownerId: lease.ownerId,
        ownerAddress: lease.ownerAddress,
        leaseToken: lease.leaseToken,
        leaseUntil: lease.leaseUntil,
      });
    });
  }
  async renew(lease, until, now) {
    await transaction(this.pool, async (db) => {
      const previous = await this.locked(db, lease.documentId);
      if (
        previous?.deletedAt ||
        previous?.leaseToken !== lease.leaseToken ||
        previous.leaseUntil <= now
      )
        throw conditionalFailure('Document lease expired or changed');
      await this.put(db, { ...previous, leaseUntil: until });
    });
  }
  async load(lease) {
    if (!lease.snapshotKey) return null;
    return this.blobs.get(snapshotScope(lease.documentId), lease.snapshotKey);
  }
  async save(lease, snapshot, now) {
    const previous = await this.get(lease.documentId);
    if (
      previous?.leaseToken !== lease.leaseToken ||
      previous.deletedAt ||
      previous.leaseUntil <= now
    )
      throw conditionalFailure('Document lease expired or changed');
    const reference = await this.blobs.put(snapshotScope(lease.documentId), snapshot);
    const next = {
      snapshotKey: reference.ref,
      snapshotVersion: null,
      snapshotBytes: reference.bytes,
      snapshotSequence: (previous.snapshotSequence ?? 0) + 1,
    };
    try {
      await transaction(this.pool, async (db) => {
        const current = await this.locked(db, lease.documentId);
        if (
          current?.deletedAt ||
          current?.leaseToken !== lease.leaseToken ||
          current.leaseUntil <= Math.max(now, this.clock()) ||
          (current.snapshotSequence ?? 0) !== (previous.snapshotSequence ?? 0)
        )
          throw conditionalFailure('Document checkpoint ownership changed');
        await this.put(db, { ...current, ...next });
      });
    } catch (error) {
      let current;
      try {
        current = await this.get(lease.documentId);
      } catch (readError) {
        throw new AggregateError(
          [error, readError],
          'Checkpoint outcome is uncertain; candidate object retained',
        );
      }
      if (current?.snapshotKey !== reference.ref) {
        if (error.name === 'ConditionalCheckFailedException')
          await this.blobs.remove(snapshotScope(lease.documentId), reference.ref);
        throw error;
      }
    }
    if (previous.snapshotKey) {
      try {
        await this.blobs.remove(snapshotScope(lease.documentId), previous.snapshotKey);
      } catch (error) {
        this.logger.warn('Previous Yjs snapshot cleanup failed', {
          code: error.code ?? error.name,
        });
      }
    }
    return next;
  }
  async release(lease) {
    await transaction(this.pool, async (db) => {
      const previous = await this.locked(db, lease.documentId);
      if (previous?.leaseToken !== lease.leaseToken)
        throw conditionalFailure('Document ownership changed');
      const {
        ownerId: _owner,
        ownerAddress: _address,
        leaseToken: _token,
        leaseUntil: _until,
        ...data
      } = previous;
      await this.put(db, data);
    });
  }
  async deleteScope(documentId) {
    const scope = scopeKey(documentId);
    await transaction(this.pool, async (db) => {
      await db.query('INSERT INTO document_scopes(scope_id) VALUES($1) ON CONFLICT DO NOTHING', [
        scope,
      ]);
      await db.query('UPDATE document_scopes SET deleted_at=now() WHERE scope_id=$1', [scope]);
      await db.query(
        "UPDATE document_leases SET data=data || jsonb_build_object('deletedAt',now()) WHERE scope_id=$1",
        [scope],
      );
    });
  }
}
