import { parseArgs } from 'node:util';
import { createDatabase, verifyDatabase } from '../lambda/shared/platform/postgres/database.js';
import { createPostgresLibraryRepository } from '../lambda/shared/platform/postgres/catalog.js';
import { createAzuriteBlobStore } from '../lambda/shared/platform/azure/blob.js';
import { validateReleaseBundle } from '../lambda/shared/platform/release-bundle.js';
import { readReleaseFidelityGaps } from '../lambda/shared/aidlc-release-fidelity.js';
import { unhonouredValues } from '../lambda/shared/aidlc-capabilities.js';
import { PlatformError, requireIdentifier } from '../lambda/shared/platform/contracts.js';
import { readPlatformJson } from './platform-json.mjs';

let pool,
  values,
  publicationStarted = false;
try {
  ({ values } = parseArgs({
    options: {
      file: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'published-by': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  }));
  if (values.help) {
    console.log(
      'Usage: npm run platform:release -- --file reviewed-bundle.json [--apply --published-by operator-id]\n' +
        'Validation is offline and read-only. Applying requires explicit loopback HISTORY_DATABASE_URL,\n' +
        'HISTORY_BLOB_CONNECTION and HISTORY_BLOB_CONTAINER. This never registers, approves or runs a release.',
    );
  } else {
    const bundle = await readPlatformJson(values.file, {
      code: 'RELEASE_FILE_INVALID',
      kind: 'release bundle',
    });
    const checked = validateReleaseBundle(bundle);
    const gaps = await readReleaseFidelityGaps({
      manifest: checked.manifest,
      readText: async (key) => {
        if (key === checked.manifest.catalog.key) return checked.catalogText;
        const object = checked.objects.get(key);
        if (!object)
          throw new PlatformError('RELEASE_OBJECT_MISSING', 'The bundle omits a required object');
        return object.body;
      },
    });
    if (values.apply) {
      requireIdentifier(values['published-by'], 'published-by');
      for (const name of [
        'HISTORY_DATABASE_URL',
        'HISTORY_BLOB_CONNECTION',
        'HISTORY_BLOB_CONTAINER',
      ])
        if (!process.env[name])
          throw new PlatformError(
            'RELEASE_CONFIGURATION_REQUIRED',
            `${name} is required for publication`,
          );
      const blobs = createAzuriteBlobStore({
        connectionString: process.env.HISTORY_BLOB_CONNECTION,
        containerName: process.env.HISTORY_BLOB_CONTAINER,
      });
      pool = createDatabase({
        provider: 'local',
        connectionString: process.env.HISTORY_DATABASE_URL,
      });
      await verifyDatabase(pool);
      publicationStarted = true;
      await createPostgresLibraryRepository(pool, { blobs }).publishReleaseBundle({
        bundle,
        publishedBy: values['published-by'],
      });
    }
    console.log(
      JSON.stringify({
        operation: values.apply ? 'publish' : 'validate',
        applied: values.apply,
        verification: 'bundle-integrity',
        releaseId: checked.manifest.releaseId,
        importerRevision: checked.manifest.importerRevision,
        closureDigest: checked.manifest.closureDigest,
        objectCount: checked.objects.size,
        objectBytes: checked.objectBytes,
        structurallyValid: checked.manifest.compatibility?.structurallyValid === true,
        unhonouredBehaviorCount: unhonouredValues({ fidelityGaps: gaps }).length,
        registration: 'unchanged',
        channels: 'unchanged',
        execution: 'not-invoked',
      }),
    );
  }
} catch (error) {
  console.error(
    JSON.stringify({
      code: typeof error.code === 'string' ? error.code : 'RELEASE_OPERATION_FAILED',
      error:
        error instanceof PlatformError
          ? error.message
          : publicationStarted
            ? 'Release publication did not complete with a verified acknowledgment. Inspect storage before retrying.'
            : 'Release validation or configuration failed. No publication was attempted.',
    }),
  );
  process.exitCode = 1;
} finally {
  await pool?.end();
}
