import {
  BLOCK_TYPES,
  RELEASE_LIBRARY_TYPES,
  sha256,
  buildBodyRef,
  buildScriptRef,
  validateBlockInput,
  validateId,
} from '../../blocks.js';
import { sanitizeBlockInput } from '../../block-authoring.js';
import { DEFAULT_TENANT, SYSTEM_TENANT } from '../../tenant.js';
import { transaction } from './database.js';
import { createWorkflowCatalog } from './workflow-catalog.js';
import { createPostgresReleaseRegistry, readRegisteredRelease } from './release-registry.js';
import { releasePinFromRecord } from '../../release-registry-contract.js';
import { validateReleaseBundle, RELEASE_OBJECT_LIMIT as OBJECT_LIMIT } from '../release-bundle.js';
import {
  CATALOG_JSON_LIMIT as JSON_LIMIT,
  catalogVersion as versionNumber,
  catalogDigest as validJson,
  checkedCatalogRecord as checkedRecord,
  catalogRows,
  requireCatalogAuthor as activeAuthor,
  lockCatalogAuthor,
} from './catalog-records.js';
import { createEngineCatalog } from '../../engine-catalog-core.js';
import {
  createReleaseResolver,
  ReleaseResolverError,
  buildAuthoringReleaseLibrary,
} from '../../release-resolver-core.js';
import {
  assertManifestProvenance,
  releaseManifestKey,
  validateReleaseManifest,
} from '../../aidlc-release-contract.js';
import {
  PlatformError,
  requireFields,
  requireIdentifier,
  conditionalFailure,
} from '../contracts.js';

const blobScope = Object.freeze({ projectId: 'platform-catalog', intentId: 'immutable-objects' });
const blockType = (type) => {
  if (!BLOCK_TYPES.includes(type))
    throw new PlatformError('INVALID_BLOCK_TYPE', 'Unsupported library block type');
  return type;
};

/** Semantic catalog storage; callers never provide SQL, SDK commands or physical blob paths. */
export function createPostgresLibraryRepository(
  pool,
  { blobs, clock = () => new Date().toISOString() } = {},
) {
  const requireBlobs = () => {
    if (!blobs)
      throw new PlatformError(
        'CATALOG_BLOBS_REQUIRED',
        'Catalog object storage is not configured',
        501,
      );
  };
  const readText = async (
    key,
    { maxBytes = JSON_LIMIT, onExceeded, allowMissing = false } = {},
  ) => {
    requireBlobs();
    const { rows } = await pool.query(
      'SELECT digest,bytes,blob_ref FROM catalog_objects WHERE object_key=$1',
      [requireIdentifier(key, 'catalog object key')],
    );
    const row = rows[0];
    if (!row) {
      if (allowMissing) return null;
      throw new PlatformError('CATALOG_OBJECT_NOT_FOUND', 'Catalog object not found', 404);
    }
    if (Number(row.bytes) > maxBytes) {
      onExceeded?.(Number(row.bytes));
      throw new PlatformError('CATALOG_SIZE_LIMIT', 'Catalog object exceeds the read limit', 413);
    }
    let bytes;
    try {
      bytes = await blobs.get(blobScope, row.blob_ref, { maxBytes });
    } catch (error) {
      if (allowMissing && error.code === 'BLOB_REFERENCE_UNAVAILABLE') return null;
      throw error;
    }
    if (bytes.length > maxBytes) {
      onExceeded?.(bytes.length);
      throw new PlatformError('CATALOG_SIZE_LIMIT', 'Catalog object exceeds the read limit', 413);
    }
    if (bytes.length !== Number(row.bytes) || sha256(bytes) !== row.digest)
      throw new PlatformError('CATALOG_INTEGRITY_FAILED', 'Catalog object changed', 502);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const putText = async (key, text, maxBytes) => {
    requireBlobs();
    requireIdentifier(key, 'catalog object key');
    if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes)
      throw new PlatformError('CATALOG_SIZE_LIMIT', 'Catalog object exceeds its size limit', 413);
    const bytes = Buffer.from(text);
    const digest = sha256(bytes);
    const existing = (
      await pool.query('SELECT digest,bytes FROM catalog_objects WHERE object_key=$1', [key])
    ).rows[0];
    if (existing) {
      if (existing.digest !== digest || Number(existing.bytes) !== bytes.length)
        throw conditionalFailure('Published catalog objects are immutable');
      await readText(key, { maxBytes });
      return;
    }
    const stored = await blobs.put(blobScope, bytes, { contentType: 'text/plain; charset=utf-8' });
    // A lost database acknowledgment leaves an identifiable orphan, never a
    // deleted object that a successfully committed record could reference.
    const result = await pool.query(
      `INSERT INTO catalog_objects(object_key,digest,bytes,blob_ref) VALUES($1,$2,$3,$4)
       ON CONFLICT(object_key) DO UPDATE SET digest=catalog_objects.digest
       WHERE catalog_objects.digest=EXCLUDED.digest AND catalog_objects.bytes=EXCLUDED.bytes
       RETURNING blob_ref`,
      [key, digest, bytes.length, stored.ref],
    );
    if (result.rows[0]?.blob_ref !== stored.ref) await blobs.remove(blobScope, stored.ref);
    if (!result.rowCount) throw conditionalFailure('Published catalog objects are immutable');
  };

  const publishBlock = async ({ tenantId, type, blockId, version, content }, db = pool) => {
    requireIdentifier(tenantId, 'tenantId');
    requireIdentifier(blockId, 'blockId');
    blockType(type);
    versionNumber(version);
    if (
      content?.id !== blockId ||
      content.type !== type ||
      content.tenantId !== tenantId ||
      content.version !== version
    )
      throw new PlatformError(
        'CATALOG_IDENTITY_MISMATCH',
        'Block content must match its immutable identity',
      );
    const result = await db.query(
      `INSERT INTO library_blocks(tenant_id,type,block_id,version,digest,data) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(tenant_id,type,block_id,version) DO UPDATE SET digest=library_blocks.digest
       WHERE library_blocks.digest=EXCLUDED.digest RETURNING data,digest`,
      [tenantId, type, blockId, version, validJson(content), content],
    );
    if (!result.rowCount) throw conditionalFailure('Published block versions are immutable');
    return checkedRecord(result.rows[0]);
  };
  const blockContent = async (kind, text) => {
    if (!['body', 'script'].includes(kind) || typeof text !== 'string')
      throw new PlatformError('INVALID_BLOCK_CONTENT', 'Provide a body or script string');
    if (!text) return null;
    const ref = kind === 'body' ? buildBodyRef(text) : buildScriptRef(text);
    await putText(ref.s3Key, text, OBJECT_LIMIT);
    return ref;
  };
  const latestBlock = async (db, type, id) =>
    checkedRecord(
      (
        await db.query(
          'SELECT data,digest FROM library_blocks WHERE tenant_id=$1 AND type=$2 AND block_id=$3 ORDER BY version DESC LIMIT 1',
          [DEFAULT_TENANT, type, id],
        )
      ).rows[0],
    );
  const assertBlockChange = (current, action, ifVersion) => {
    const exists = current && !current.deletedAt;
    if (action === 'create' && exists) throw conditionalFailure('Block already exists');
    if (action !== 'create' && !exists)
      throw new PlatformError(
        'BLOCK_NOT_FOUND',
        'User-library block not found; SYSTEM definitions are read-only',
        404,
      );
    if (ifVersion !== undefined && current?.version !== ifVersion)
      throw conditionalFailure('Block version changed');
  };

  const repository = Object.freeze({
    ...createWorkflowCatalog(pool, {
      clock,
      resolveReleaseRule: async (releaseId, ruleId) => {
        const registry = createPostgresReleaseRegistry(pool, { repository, clock });
        const record = await registry.readableRelease({ releaseId, isAdmin: true });
        const resolver = createReleaseResolver(repository);
        const closure = await resolver.loadReleaseClosure({
          methodologyRelease: releasePinFromRecord(record),
        });
        const rule = (closure.blocksByType.RULE ?? []).find(
          (entry) => (entry.blockId ?? entry.id) === ruleId,
        );
        return rule ? { ...rule, tenantId: SYSTEM_TENANT } : null;
      },
    }),
    readText,
    async putBlockContent({ kind, text }) {
      return blockContent(kind, text);
    },
    putBlock: (input) => publishBlock(input),
    async changeBlock({ actor, action, type, blockId, input = {} }) {
      await activeAuthor(pool, actor);
      blockType(type);
      if (!['create', 'update', 'delete'].includes(action))
        throw new PlatformError('INVALID_CATALOG_ACTION', 'Unsupported block operation');
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new PlatformError('INVALID_BLOCK_INPUT', 'Block input must be an object');
      if (action === 'delete') requireFields(input, ['ifVersion']);
      const id = action === 'create' ? (input.id ?? input.slug) : blockId;
      const idError = validateId(id);
      if (idError) throw new PlatformError('INVALID_BLOCK_ID', idError);
      if (action !== 'delete') {
        const errors = validateBlockInput(type, input);
        if (errors.length) throw new PlatformError('INVALID_BLOCK_INPUT', errors.join('; '));
      }
      if (input.ifVersion !== undefined) versionNumber(input.ifVersion);
      assertBlockChange(await latestBlock(pool, type, id), action, input.ifVersion);
      const bodyRef = input.body == null ? undefined : await blockContent('body', input.body);
      const scriptRef =
        input.script == null ? undefined : await blockContent('script', input.script);
      return transaction(pool, async (db) => {
        const userId = await lockCatalogAuthor(db, actor);
        const current = await latestBlock(db, type, id);
        const exists = current && !current.deletedAt;
        assertBlockChange(current, action, input.ifVersion);
        const now = clock();
        const attributes = sanitizeBlockInput(input);
        for (const key of [
          'ifVersion',
          'deletedAt',
          'deletedBy',
          'createdBy',
          'updatedBy',
          'authoringSupported',
          'readOnly',
        ])
          delete attributes[key];
        const data =
          action === 'delete'
            ? { ...current, deletedAt: now, deletedBy: userId }
            : {
                ...attributes,
                bodyRef:
                  bodyRef === undefined ? (exists ? (current.bodyRef ?? null) : null) : bodyRef,
                ...(scriptRef !== undefined
                  ? scriptRef
                    ? { scriptRef }
                    : {}
                  : exists && current.scriptRef
                    ? { scriptRef: current.scriptRef }
                    : {}),
                createdAt: exists ? current.createdAt : now,
                createdBy: exists ? (current.createdBy ?? userId) : userId,
              };
        Object.assign(data, {
          id,
          type,
          tenantId: DEFAULT_TENANT,
          version: (current?.version ?? 0) + 1,
          updatedAt: now,
          updatedBy: userId,
        });
        return publishBlock(
          {
            tenantId: DEFAULT_TENANT,
            type,
            blockId: id,
            version: data.version,
            content: data,
          },
          db,
        );
      });
    },
    async getBlock({ tenantId, type, blockId, version }) {
      const result = await pool.query(
        `SELECT data,digest FROM library_blocks WHERE tenant_id=$1 AND type=$2 AND block_id=$3
         ${version == null ? 'ORDER BY version DESC LIMIT 1' : 'AND version=$4'}`,
        [
          requireIdentifier(tenantId, 'tenantId'),
          blockType(type),
          requireIdentifier(blockId, 'blockId'),
          ...(version == null ? [] : [versionNumber(version)]),
        ],
      );
      const block = checkedRecord(result.rows[0]);
      return block?.deletedAt ? null : block;
    },
    async hasBlockHistory({ tenantId, type, blockId }) {
      const result = await pool.query(
        'SELECT 1 FROM library_blocks WHERE tenant_id=$1 AND type=$2 AND block_id=$3 LIMIT 1',
        [
          requireIdentifier(tenantId, 'tenantId'),
          blockType(type),
          requireIdentifier(blockId, 'blockId'),
        ],
      );
      return result.rowCount > 0;
    },
    async listBlocks({ tenantId, type }) {
      return catalogRows(
        await pool.query(
          `WITH latest AS (
           SELECT DISTINCT ON (block_id) block_id,data,digest FROM library_blocks
           WHERE tenant_id=$1 AND type=$2 ORDER BY block_id,version DESC
         ), active AS (
           SELECT * FROM latest WHERE COALESCE(data->>'deletedAt','')=''
         ), bounded AS (
           SELECT *,count(*) OVER() AS record_count,sum(octet_length(data::text)) OVER() AS byte_count FROM active
         ) SELECT CASE WHEN record_count<=5000 AND byte_count<=${JSON_LIMIT} THEN data END AS data,
             digest,record_count,byte_count FROM bounded ORDER BY block_id LIMIT 5001`,
          [requireIdentifier(tenantId, 'tenantId'), blockType(type)],
        ),
      );
    },
    async readManifest(args) {
      const key = releaseManifestKey(args);
      const published = (
        await pool.query('SELECT data,digest FROM catalog_releases WHERE manifest_key=$1', [key])
      ).rows[0];
      if (!published) return null;
      const manifest = validateReleaseManifest(JSON.parse(await readText(key)));
      if (manifest.closureDigest !== published.digest)
        throw new ReleaseResolverError(
          'release_closure_mismatch',
          'Published release registration does not match the closure',
        );
      return assertManifestProvenance({ ...args, manifest });
    },
    async getRelease(releaseId) {
      const registered = await readRegisteredRelease(pool, releaseId);
      if (registered) return registered;
      const { rows } = await pool.query(
        'SELECT data FROM catalog_releases WHERE release_id=$1 ORDER BY importer_revision DESC,manifest_key LIMIT 1',
        [requireIdentifier(releaseId, 'releaseId')],
      );
      const published = rows[0]?.data;
      return published
        ? {
            ...published,
            runnable: published.custom === true ? false : published.runnable === true,
          }
        : null;
    },
    async publishReleaseBundle(input) {
      requireFields(input, ['bundle', 'publishedBy']);
      const { bundle, publishedBy } = input;
      requireIdentifier(publishedBy, 'publishedBy');
      const {
        manifest,
        manifestKey: key,
        manifestText,
        catalogText,
        objects,
      } = validateReleaseBundle(bundle);
      // Publish objects first and the database marker last. Interrupted imports
      // cannot be resolved, and a retry must reproduce the same immutable bytes.
      for (const object of objects.values()) await putText(object.key, object.body, OBJECT_LIMIT);
      await putText(manifest.catalog.key, catalogText, JSON_LIMIT);
      await putText(key, manifestText, JSON_LIMIT);
      const data = {
        releaseId: manifest.releaseId,
        sourceSha: manifest.sourceSha,
        importerRevision: manifest.importerRevision,
        closureDigest: manifest.closureDigest,
        sourceRepository: manifest.sourceRepository,
        custom: manifest.custom === true,
        trustTier: manifest.trustTier,
        runnable: manifest.custom !== true && manifest.trustTier !== 'T0',
        publishedBy,
        publishedAt: clock(),
        manifestKey: key,
      };
      const result = await pool.query(
        `INSERT INTO catalog_releases(manifest_key,release_id,importer_revision,digest,data) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(manifest_key) DO UPDATE SET digest=catalog_releases.digest
         WHERE catalog_releases.digest=EXCLUDED.digest RETURNING data`,
        [key, manifest.releaseId, manifest.importerRevision, manifest.closureDigest, data],
      );
      if (!result.rowCount)
        throw conditionalFailure('Published release registrations are immutable');
      return result.rows[0].data;
    },
  });
  return repository;
}

export function createPostgresLibrary(pool, options) {
  const repository = createPostgresLibraryRepository(pool, options);
  const resolver = createReleaseResolver(repository);
  return Object.freeze({
    repository,
    resolver,
    releases: createPostgresReleaseRegistry(pool, { repository, clock: options?.clock }),
    ...createEngineCatalog({ repository, resolver }),
    async loadAuthoringReleaseLibrary({ methodologyRelease, placements }) {
      const closure = await resolver.loadReleaseClosure({ methodologyRelease });
      const types = Object.keys(RELEASE_LIBRARY_TYPES).filter((type) => type !== 'STAGE');
      const [overlays, userStages] = await Promise.all([
        Promise.all(types.map((type) => repository.listBlocks({ tenantId: DEFAULT_TENANT, type }))),
        Promise.all(
          placements
            .filter((placement) => (placement.stageTenant ?? SYSTEM_TENANT) !== SYSTEM_TENANT)
            .map((placement) =>
              repository.getBlock({
                tenantId: placement.stageTenant,
                type: 'STAGE',
                blockId: placement.stageId,
                version: placement.pinnedVersion ?? undefined,
              }),
            ),
        ),
      ]);
      return buildAuthoringReleaseLibrary({
        closure,
        placements,
        overlaysByType: Object.fromEntries(types.map((type, index) => [type, overlays[index]])),
        userStagesById: Object.fromEntries(
          userStages.filter(Boolean).map((block) => [block.blockId ?? block.id, block]),
        ),
      });
    },
    async loadAuthoringLibrary({ workflowId }) {
      for (const tenantId of [DEFAULT_TENANT, SYSTEM_TENANT]) {
        const workflow = await repository.getWorkflowDefinition({ tenantId, workflowId });
        if (!workflow) continue;
        const authoring = createEngineCatalog({
          resolver,
          repository: {
            ...repository,
            getWorkflowVersion: async (selection) =>
              selection.tenantId === tenantId &&
              selection.workflowId === workflowId &&
              selection.workflowVersion === workflow.workflowVersion
                ? workflow
                : null,
          },
        });
        return authoring.loadLibrary({ workflowId, workflowVersion: workflow.workflowVersion });
      }
      return { workflow: null, library: null };
    },
  });
}
