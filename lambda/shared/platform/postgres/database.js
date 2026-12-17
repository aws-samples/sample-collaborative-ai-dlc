import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { PlatformError } from '../contracts.js';

export function createDatabase({
  connectionString,
  provider,
  ssl,
  max = 10,
  password,
  logger = console,
}) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol))
    throw new PlatformError('INVALID_DATABASE_URL', 'A PostgreSQL connection URL is required');
  if (provider === 'local' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new PlatformError(
      'LOCAL_ENDPOINT_REQUIRED',
      'The local profile requires a loopback PostgreSQL endpoint',
    );
  if (url.search || url.hash)
    throw new PlatformError(
      'INVALID_DATABASE_URL',
      'Pass TLS settings explicitly, not in the connection URL',
    );
  if (!url.hostname || !url.username || !url.pathname.slice(1))
    throw new PlatformError(
      'INVALID_DATABASE_URL',
      'Host, application database and user must be explicit',
    );
  if (provider === 'azure' && (url.password || typeof password !== 'function'))
    throw new PlatformError(
      'DATABASE_IDENTITY_REQUIRED',
      'Azure PostgreSQL uses an explicit managed-identity token provider',
    );
  if (provider === 'local' && !password && !url.password)
    throw new PlatformError(
      'DATABASE_CREDENTIAL_REQUIRED',
      'Local test storage requires an explicit credential',
    );
  if (provider === 'azure' && ssl?.rejectUnauthorized !== true)
    throw new PlatformError('DATABASE_TLS_REQUIRED', 'Azure PostgreSQL requires verified TLS');
  const pool = new Pool({
    host: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: password ?? decodeURIComponent(url.password),
    ssl,
    max,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    application_name: 'aidlc-platform',
    options: '-c search_path=public',
  });
  pool.on('error', (error) =>
    logger.error('PostgreSQL idle connection failed', { code: error.code ?? error.name }),
  );
  return pool;
}

// Only SQLSTATEs whose transactions definitely rolled back are retryable.
// Never retry an unknown COMMIT outcome or a network/credential error.
export async function transaction(pool, operation) {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const value = await operation(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      if (discard || !['40001', '40P01'].includes(error.code) || attempt >= 3) throw error;
    } finally {
      client.release(discard);
    }
  }
}

const migrationFiles = [
  './schema.sql',
  './migrations/002-catalog.sql',
  './migrations/003-discussions.sql',
  './migrations/004-history-imports.sql',
  './migrations/005-role-claims.sql',
  './migrations/006-artifact-identities.sql',
  './migrations/007-discussion-files.sql',
  './migrations/008-identity-profiles.sql',
  './migrations/009-space-stage-policy.sql',
  './migrations/010-artifact-derivations.sql',
  './migrations/011-output-reads.sql',
  './migrations/012-catalog-authoring.sql',
  './migrations/013-project-knowledge.sql',
  './migrations/014-access-requests.sql',
  './migrations/015-code-files.sql',
  './migrations/016-influence-provenance.sql',
  './migrations/017-release-registry.sql',
  './migrations/018-membership-revocation.sql',
  './migrations/019-user-retirement.sql',
];
const readMigrations = async () =>
  Promise.all(
    migrationFiles.map(async (file, index) => {
      const body = await readFile(new URL(file, import.meta.url), 'utf8');
      return {
        version: index + 1,
        body,
        checksum: createHash('sha256').update(body).digest('hex'),
      };
    }),
  );
const validHistory = (rows, migrations) =>
  rows.length <= migrations.length &&
  rows.every(
    (row, index) => row.version === index + 1 && row.checksum === migrations[index].checksum,
  );

export async function migrateDatabase(pool) {
  const migrations = await readMigrations();
  await transaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('aidlc.schema', 0))");
    await db.query(
      'CREATE TABLE IF NOT EXISTS aidlc_schema (version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await db.query('SELECT version, checksum FROM aidlc_schema ORDER BY version');
    if (!validHistory(rows, migrations))
      throw new PlatformError(
        'SCHEMA_VERSION_MISMATCH',
        'Database migration history is not supported by this adapter',
        409,
      );
    for (const migration of migrations.slice(rows.length)) {
      await db.query(migration.body);
      await db.query('INSERT INTO aidlc_schema(version, checksum) VALUES ($1, $2)', [
        migration.version,
        migration.checksum,
      ]);
    }
  });
}

export async function verifyDatabase(pool) {
  const { rows } = await pool.query('SELECT version, checksum FROM aidlc_schema ORDER BY version');
  const migrations = await readMigrations();
  if (rows.length !== migrations.length || !validHistory(rows, migrations))
    throw new PlatformError(
      'SCHEMA_VERSION_MISMATCH',
      'Run the reviewed migration before starting this adapter',
      503,
    );
  return rows;
}
