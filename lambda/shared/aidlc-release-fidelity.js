import { fidelityGapsFromCatalog, invokeCommandCollector } from './aidlc-compatibility.js';
import { unmappedFieldGaps } from './aidlc-capabilities.js';
import { annexReachingBlocks } from './annex-reach.js';
import { CONDUCTOR_REPO_PATH } from './block-mappers.js';
import { RELEASE_LIBRARY_TYPES, sha256 } from './blocks.js';
import { mapWithConcurrency } from './concurrency.js';
import { canonicalJson } from './workflow-checkpoint.js';
import { AidlcReleaseError } from './aidlc-release-contract.js';

const JSON_LIMIT = 20 * 1024 * 1024;
const OBJECT_LIMIT = 5 * 1024 * 1024;
const CLOSURE_LIMIT = 50 * 1024 * 1024;

/** Recompute authored capability evidence from the same immutable bytes on every provider. */
export async function readReleaseFidelityGaps({ readText, manifest }) {
  let catalog;
  try {
    catalog = JSON.parse(
      await readText(manifest.catalog.key, {
        maxBytes: JSON_LIMIT,
        tooLargeCode: 'release_catalog_too_large',
      }),
    );
  } catch (error) {
    throw new AidlcReleaseError(
      'release_closure_mismatch',
      `aidlc-release: cannot read catalog ${manifest.catalog.key} to verify release capabilities`,
      { cause: error, keys: [manifest.catalog.key] },
    );
  }
  if (
    sha256(canonicalJson(catalog)) !== manifest.catalog.sha256 ||
    !catalog?.blocks ||
    typeof catalog.blocks !== 'object'
  )
    throw new AidlcReleaseError(
      'release_closure_mismatch',
      `aidlc-release: catalog ${manifest.catalog.key} failed capability evidence verification`,
      { keys: [manifest.catalog.key] },
    );

  const promptBlocks = Object.keys(RELEASE_LIBRARY_TYPES).flatMap(
    (type) => catalog.blocks[type] ?? [],
  );
  const promptBodyKeys = new Set(
    promptBlocks.map((block) => block?.bodyRef?.s3Key).filter(Boolean),
  );
  const reachingBlockIds = new Set(
    annexReachingBlocks({ blocks: catalog.blocks }).map((block) => block?.blockId),
  );
  // Coverage belongs to the consuming block, not its content-addressed key:
  // identical bodies may be consumed both with and without the command annex.
  const unreachedBodyKeys = new Set(
    promptBlocks
      .filter((block) => !reachingBlockIds.has(block?.blockId))
      .map((block) => block?.bodyRef?.s3Key)
      .filter(Boolean),
  );
  const invokes = invokeCommandCollector();
  let totalBytes = 0;
  // Fold and discard bodies rather than retaining an entire closure in memory.
  await mapWithConcurrency(manifest.objects ?? [], 4, async (object, index) => {
    if (Number(object.bytes ?? 0) > OBJECT_LIMIT)
      throw new AidlcReleaseError(
        'release_object_too_large',
        `aidlc-release: object ${object.key} exceeds the ${OBJECT_LIMIT}-byte capability-evidence cap`,
        { keys: [object.key] },
      );
    let body;
    try {
      body = await readText(object.key, {
        maxBytes: OBJECT_LIMIT,
        tooLargeCode: 'release_object_too_large',
      });
    } catch (error) {
      if (error instanceof AidlcReleaseError) throw error;
      throw new AidlcReleaseError(
        'release_closure_mismatch',
        `aidlc-release: cannot read object ${object.key} to verify release capabilities`,
        { cause: error, keys: [object.key] },
      );
    }
    totalBytes += Buffer.byteLength(body);
    if (totalBytes > CLOSURE_LIMIT)
      throw new AidlcReleaseError(
        'release_closure_too_large',
        `aidlc-release: release objects exceed the ${CLOSURE_LIMIT}-byte capability-evidence cap`,
      );
    if (sha256(body) !== object.sha256)
      throw new AidlcReleaseError(
        'release_closure_mismatch',
        `aidlc-release: object ${object.key} failed capability evidence verification`,
        { keys: [object.key] },
      );
    // Verify every object, but collect engine commands only from prompt bodies.
    if (promptBodyKeys.has(object.key) || object.path === CONDUCTOR_REPO_PATH)
      invokes.add(`closure/body-${index}.md`, body, {
        annexReaches: !unreachedBodyKeys.has(object.key),
      });
  });
  return [
    ...unmappedFieldGaps(manifest.compatibility?.executionRelevantUnmappedFields ?? []),
    ...fidelityGapsFromCatalog({
      catalog,
      invokeCommands: invokes.commands(),
      runtimeFilePaths: (manifest.runtimeFiles ?? []).map(({ path }) => path),
    }),
  ].toSorted((left, right) =>
    `${left.blockType}:${left.field}:${left.value}`.localeCompare(
      `${right.blockType}:${right.field}:${right.value}`,
    ),
  );
}
