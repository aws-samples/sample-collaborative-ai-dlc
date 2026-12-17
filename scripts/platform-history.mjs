import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createDatabase } from '../lambda/shared/platform/postgres/database.js';
import { createAzuriteBlobStore } from '../lambda/shared/platform/azure/blob.js';
import {
  exportHistory,
  importHistory,
  validateHistoryBundle,
} from '../lambda/shared/platform/postgres/history-transfer.js';
import { PlatformError } from '../lambda/shared/platform/contracts.js';
import { rebuildArtifactProjections } from '../lambda/shared/platform/postgres/rebuild-projections.js';
import { readPlatformJson } from './platform-json.mjs';

const { values } = parseArgs({
  options: {
    operation: { type: 'string', default: 'validate' },
    file: { type: 'string' },
    identities: { type: 'string' },
    issuer: { type: 'string' },
    project: { type: 'string' },
    intent: { type: 'string' },
    apply: { type: 'boolean', default: false },
  },
});
const load = (file) => readPlatformJson(file, { code: 'HISTORY_FILE_INVALID', kind: 'history' });
let pool;
try {
  const rebuild = values.operation === 'rebuild-projections';
  if (
    !['validate', 'export', 'import', 'rebuild-projections'].includes(values.operation) ||
    (!rebuild && !values.file)
  )
    throw new PlatformError(
      'HISTORY_ARGUMENTS',
      'Use --operation validate|export|import with --file, or rebuild-projections with --project and --intent',
    );
  if (
    (rebuild && (!values.project || !values.intent || values.file)) ||
    (!rebuild && (values.project || values.intent))
  )
    throw new PlatformError(
      'HISTORY_ARGUMENTS',
      'Rebuild requires --project and --intent, without a history file',
    );
  if (
    values.operation !== 'import' &&
    (values.identities || values.issuer || (values.apply && !rebuild))
  )
    throw new PlatformError(
      'HISTORY_ARGUMENTS',
      'Identity mappings are only valid for import; --apply requires import or rebuild-projections',
    );
  if (values.operation === 'import' && (!values.identities || !values.issuer))
    throw new PlatformError('HISTORY_ARGUMENTS', 'Import requires --identities and --issuer');
  if (values.operation === 'validate') {
    const bundle = await load(values.file);
    const checked = validateHistoryBundle(bundle);
    console.log(
      JSON.stringify({ digest: bundle.digest, rows: checked.rows, blobBytes: checked.blobBytes }),
    );
  } else {
    if (!process.env.HISTORY_DATABASE_URL)
      throw new PlatformError('HISTORY_CONFIGURATION_REQUIRED', 'HISTORY_DATABASE_URL is required');
    pool = createDatabase({
      provider: 'local',
      connectionString: process.env.HISTORY_DATABASE_URL,
    });
    let blobs;
    if (!rebuild && process.env.HISTORY_BLOB_CONNECTION) {
      blobs = createAzuriteBlobStore({
        connectionString: process.env.HISTORY_BLOB_CONNECTION,
        containerName: process.env.HISTORY_BLOB_CONTAINER,
      });
    }
    if (rebuild) {
      console.log(
        JSON.stringify(
          await rebuildArtifactProjections(
            pool,
            {
              projectId: values.project,
              intentId: values.intent,
            },
            { apply: values.apply },
          ),
        ),
      );
    } else if (values.operation === 'export') {
      const bundle = await exportHistory(pool, blobs, { provider: 'local' });
      const file = await open(values.file, 'wx', 0o600);
      try {
        await file.writeFile(`${JSON.stringify(bundle)}\n`);
      } finally {
        await file.close();
      }
      console.log(JSON.stringify({ exported: true, digest: bundle.digest }));
    } else {
      const result = await importHistory(pool, blobs, await load(values.file), {
        identities: await load(values.identities),
        expectedIssuer: values.issuer,
        apply: values.apply,
      });
      console.log(JSON.stringify(result));
    }
  }
} catch (error) {
  console.error(
    JSON.stringify({
      code: error.code ?? 'HISTORY_OPERATION_FAILED',
      error:
        error instanceof PlatformError
          ? error.message
          : 'History operation failed; no automatic mutation retry was attempted.',
    }),
  );
  process.exitCode = 1;
} finally {
  await pool?.end();
}
