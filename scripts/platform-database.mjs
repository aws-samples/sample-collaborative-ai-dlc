import { parseArgs } from 'node:util';
import {
  createDatabase,
  migrateDatabase,
  verifyDatabase,
} from '../lambda/shared/platform/postgres/database.js';
import { PlatformError } from '../lambda/shared/platform/contracts.js';

const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });
let pool;
try {
  if (!process.env.HISTORY_DATABASE_URL)
    throw new PlatformError('HISTORY_CONFIGURATION_REQUIRED', 'HISTORY_DATABASE_URL is required');
  pool = createDatabase({ provider: 'local', connectionString: process.env.HISTORY_DATABASE_URL });
  if (values.apply) await migrateDatabase(pool);
  await verifyDatabase(pool);
  console.log(JSON.stringify({ schemaVerified: true, applied: values.apply }));
} catch (error) {
  console.error(
    JSON.stringify({
      code: error.code ?? 'SCHEMA_OPERATION_FAILED',
      error:
        error instanceof PlatformError
          ? error.message
          : 'Schema operation failed; inspect the target database before retrying.',
    }),
  );
  process.exitCode = 1;
} finally {
  await pool?.end();
}
