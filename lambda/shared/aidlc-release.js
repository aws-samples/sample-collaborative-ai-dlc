// Immutable staged storage for one imported AI-DLC release. The compatibility
// modules decide whether an allowlisted upstream commit is
// importable; this module turns an importable commit into a byte-stable bundle
// and publishes it under its own immutable prefix.
//
// Why a separate store: the SYSTEM seed rewrites BLOCK#SYSTEM#*/WF#SYSTEM# rows
// and V#1 snapshots in place, so an existing intent pinned to (SYSTEM, V#1)
// silently resolves to different content after a reseed. A release must instead
// be addressable forever by the exact source SHA it was imported from, which
// means: no mutation of anything the running platform reads, no timestamps in
// the manifest, and a single publication marker written last.
//
// Nothing here selects, activates, or executes a release. Runtime loaders use
// the published closure.

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  OFFICIAL_AIDLC_REPOSITORY,
  analyzeAidlcCompatibility,
  blockTypeForPath,
  normalizeAidlcFrontmatter,
  profileFor,
} from './aidlc-compatibility.js';
import { buildFromFiles } from './block-mappers.js';
import { buildBodyRef, buildScriptRef, sha256 } from './blocks.js';
import { readReleaseFidelityGaps as readFidelityEvidence } from './aidlc-release-fidelity.js';
import { mapWithConcurrency } from './concurrency.js';
import {
  bodyToString,
  bodyToStringWithin,
  isNotFound,
  isPreconditionFailed,
} from './methodology-catalog.js';
import { canonicalJson } from './workflow-checkpoint.js';
import {
  AIDLC_RELEASE_IMPORTER_REVISION,
  FIRST_FINGERPRINTED_IMPORTER_REVISION,
  buildReleaseCatalog,
  currentMapperFingerprint,
  pinnedMapperFingerprint,
} from './aidlc-release-importer.js';

import {
  AIDLC_RELEASE_SCHEMA_VERSION,
  AidlcReleaseError,
  assertSha,
  assertImporterRevision,
  assertManifestProvenance,
  releaseKeyPrefix,
  releaseKeyArgs,
  releaseManifestKey,
  releaseCatalogKey,
  runtimeObjectKey,
  validateReleaseManifest,
} from './aidlc-release-contract.js';

const RELEASE_IO_CONCURRENCY = 8;
// A manifest is JSON fully buffered into the heap before anything about it can be
// validated. A real manifest is tens of KB; the cap stops a corrupted or hostile
// object from exhausting the Lambda's memory.
const RELEASE_MANIFEST_MAX_BYTES = 20 * 1024 * 1024;
const runtimeContentType = (path) => (/\.(?:ts|js)$/.test(path) ? 'text/plain' : 'text/markdown');

const sortByKey = (items) => items.toSorted((left, right) => left.key.localeCompare(right.key));

/**
 * Deduplicates content-addressed entries by key. Identical keys must carry
 * identical bytes; anything else means the addressing scheme was violated, so
 * we fail closed rather than publish ambiguous content.
 */
const collectReleaseObjects = (entries) => {
  const byKey = new Map();
  for (const entry of entries) {
    const body = entry.body;
    if (typeof body !== 'string') {
      throw new AidlcReleaseError(
        'release_object_invalid',
        `aidlc-release: object ${entry.key} has no string body`,
        { keys: [entry.key] },
      );
    }
    const hash = sha256(body);
    const existing = byKey.get(entry.key);
    if (existing) {
      if (existing.sha256 !== hash) {
        throw new AidlcReleaseError(
          'release_object_conflict',
          `aidlc-release: object ${entry.key} would carry two different contents`,
          { keys: [entry.key] },
        );
      }
      continue;
    }
    byKey.set(entry.key, {
      key: entry.key,
      body,
      sha256: hash,
      bytes: Buffer.byteLength(body),
      contentType: entry.contentType,
      role: entry.role,
      ...(entry.path ? { path: entry.path } : {}),
    });
  }
  return sortByKey([...byKey.values()]);
};

const normalizeReleaseFiles = ({ profile, files }) => {
  const normalized = new Map();
  for (const [path, content] of [...files].toSorted(([left], [right]) =>
    String(left).localeCompare(String(right)),
  )) {
    if (!blockTypeForPath(path)) {
      normalized.set(path, content);
      continue;
    }
    const result = normalizeAidlcFrontmatter({ profileId: profile.id, profile, path, content });
    if (result.error) {
      throw new AidlcReleaseError(
        'release_import_rejected',
        `aidlc-release: frontmatter normalization failed for ${path}`,
        { diagnostics: [result.error] },
      );
    }
    normalized.set(path, result.content);
  }
  return normalized;
};

/**
 * Fails closed when the running mappers no longer reproduce the fingerprint
 * pinned for the revision about to be written: a mapper edit without a revision
 * bump must never publish under an existing revision's prefix.
 */
const assertMapperFingerprintPinned = (importerRevision) => {
  const actual = currentMapperFingerprint();
  const pinned = pinnedMapperFingerprint(importerRevision);
  if (actual !== pinned) {
    throw new AidlcReleaseError(
      'release_importer_fingerprint_drift',
      `aidlc-release: the block mappers changed without an importer revision bump (revision ${importerRevision} pins ${String(pinned)}, the running mappers produce ${actual})`,
      { diagnostics: [{ importerRevision, pinned, actual }] },
    );
  }
  return actual;
};

const releaseCompatibility = (report) => ({
  inputDigest: report.inputDigest,
  structurallyValid: report.structurallyValid === true,
  readyForCertification: report.readyForCertification === true,
  dependencyClosureComplete: report.dependencyClosureComplete === true,
  sensorCommandsCompatible: report.sensorCommandsCompatible === true,
  scopes: [...(report.scopes ?? [])].toSorted(),
  executionRelevantUnmappedFields: (report.unmappedFields ?? [])
    .filter((field) => field.executionRelevant)
    .map((field) => `${field.blockType}:${field.field}`)
    .toSorted(),
});

/**
 * Turns an allowlisted profile plus its fetched core/** files into the exact
 * bytes a release publication writes. Deterministic by construction: no
 * timestamps, no environment, no ordering dependence on the input Map.
 *
 * `profile` is the additive custom-fork entry point: a fork is never in the
 * official allowlist, so it hands its synthesized profile in directly. The
 * resulting manifest carries `custom: true` and the fork's repository, which is
 * what keeps its bytes on a separate prefix and its closure non-runnable.
 */
const buildReleaseBundle = ({
  profileId,
  profile: explicitProfile = null,
  files,
  importerRevision = AIDLC_RELEASE_IMPORTER_REVISION,
}) => {
  const profile = explicitProfile ?? profileFor(profileId);
  if (!profile) {
    throw new AidlcReleaseError(
      'release_profile_unknown',
      `aidlc-release: unknown AI-DLC compatibility profile "${String(profileId)}"`,
    );
  }
  if (!(files instanceof Map)) {
    throw new TypeError('aidlc-release: files must be a Map<repo-relative-path, content>');
  }
  const custom = profile.custom === true;
  const sourceRepository = custom ? profile.sourceRepository : OFFICIAL_AIDLC_REPOSITORY;
  const sourceSha = assertSha(profile.upstreamRef);
  assertImporterRevision(importerRevision);
  // The running mappers can only reproduce THEIR revision. Building any other
  // revision would publish bytes under a prefix whose importer never produced
  // them — the exact drift the revision exists to prevent.
  if (importerRevision !== AIDLC_RELEASE_IMPORTER_REVISION) {
    throw new AidlcReleaseError(
      'release_importer_revision_invalid',
      `aidlc-release: this importer produces revision ${AIDLC_RELEASE_IMPORTER_REVISION}, not ${importerRevision}`,
    );
  }
  const mapperFingerprint = assertMapperFingerprintPinned(importerRevision);
  // Validates the slug and refuses the official repository under the custom
  // prefix before any bytes are shaped.
  const keyArgs = { sha: sourceSha, importerRevision, custom, sourceRepository };
  releaseKeyPrefix(keyArgs);

  // Fail closed: an un-importable or structurally invalid commit never reaches
  // storage, and the caller gets compatibility diagnostics that explain why.
  const report = analyzeAidlcCompatibility({ profileId: profile.id, profile, files });
  if (!report.importable || !report.structurallyValid) {
    throw new AidlcReleaseError(
      'release_import_rejected',
      `aidlc-release: profile ${profile.id} is not importable as a release`,
      { diagnostics: report.diagnostics ?? [] },
    );
  }

  const normalizedFiles = normalizeReleaseFiles({ profile, files });
  const { blocks, workflow, sensorScripts, runtimeFiles } = buildFromFiles(normalizedFiles);
  const catalog = buildReleaseCatalog({ ref: sourceSha, blocks, workflow, sensorScripts });

  const entries = [];
  for (const block of blocks.toSorted(
    (left, right) =>
      String(left.type).localeCompare(String(right.type)) ||
      String(left.id).localeCompare(String(right.id)),
  )) {
    if (!block.body) continue;
    entries.push({
      key: buildBodyRef(block.body).s3Key,
      body: block.body,
      contentType: 'text/markdown',
      role: 'body',
    });
  }
  for (const script of [...sensorScripts.values()].toSorted((left, right) =>
    String(left.path).localeCompare(String(right.path)),
  )) {
    entries.push({
      key: buildScriptRef(script.content).s3Key,
      body: script.content,
      contentType: 'text/plain',
      role: 'script',
      path: script.path,
    });
  }
  const runtimeEntries = [...runtimeFiles]
    .toSorted(([left], [right]) => String(left).localeCompare(String(right)))
    .map(([path, content]) => ({
      key: runtimeObjectKey(sha256(content)),
      body: content,
      contentType: runtimeContentType(path),
      role: 'runtime',
      path,
    }));
  entries.push(...runtimeEntries);

  const objects = collectReleaseObjects(entries);
  const catalogBody = `${JSON.stringify(catalog, null, 2)}\n`;
  const base = {
    schemaVersion: AIDLC_RELEASE_SCHEMA_VERSION,
    releaseId: profile.releaseId,
    sourceRepository,
    sourceSha,
    profileId: profile.id,
    upstreamVersion: profile.upstreamVersion,
    upstreamChannel: profile.upstreamChannel,
    trustTier: profile.trustTier,
    importerRevision,
    // Absent below the first fingerprinted revision, so a revision-1 manifest —
    // and its closureDigest — stays exactly what an existing importer published.
    ...(importerRevision >= FIRST_FINGERPRINTED_IMPORTER_REVISION ? { mapperFingerprint } : {}),
    frontmatterDialect: profile.frontmatterDialect,
    // Present only for custom imports, so an official manifest — and therefore
    // its closureDigest — is byte-identical to what the importer already published.
    ...(custom ? { custom: true, baseProfileId: profile.baseProfileId ?? null } : {}),
    catalog: {
      key: releaseCatalogKey(keyArgs),
      // Hash the canonical form so the digest is independent of pretty-printing.
      sha256: sha256(canonicalJson(catalog)),
      bytes: Buffer.byteLength(catalogBody),
    },
    objects: objects.map(({ body: _body, contentType: _contentType, ...record }) => record),
    runtimeFiles: runtimeEntries
      .map(({ path, key, body }) => ({ path, sha256: sha256(body), key }))
      .toSorted((left, right) => left.path.localeCompare(right.path)),
    compatibility: releaseCompatibility(report),
  };
  // One digest over everything else: any drift in the catalog, the object set,
  // or the compatibility evidence changes the release identity.
  const manifest = { ...base, closureDigest: sha256(canonicalJson(base)) };
  return { manifest, catalog, objects };
};

const getObjectText = async ({
  s3,
  bucket,
  key,
  maxBytes = null,
  tooLargeCode = 'release_manifest_too_large',
}) => {
  const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const tooLarge = (bytes) => {
    throw new AidlcReleaseError(
      tooLargeCode,
      `aidlc-release: ${key} is ${bytes} bytes, over the ${maxBytes}-byte cap`,
      { keys: [key] },
    );
  };
  if (maxBytes == null) return bodyToString(result.Body);
  // The DECLARED length short-circuits an honestly-sized object before the stream
  // is drained; the reader then enforces the same cap on the bytes it actually
  // accepts, which is what bounds a response with no or an understated length.
  if (Number(result.ContentLength ?? 0) > maxBytes) tooLarge(result.ContentLength);
  return bodyToStringWithin(result.Body, maxBytes, tooLarge);
};

// Preserve the published manifest bytes while recovering the analyzer's
// promotion evidence from its immutable closure. The catalog holds mapped
// frontmatter values; content-addressed objects hold the source bodies that
// may include unsupported engine commands. The manifest's own compatibility
// record holds the third kind of evidence: the execution-relevant fields no
// mapper consumed, which no catalog or body can show because nothing mapped
// them.
const readReleaseFidelityGaps = ({ s3, bucket, manifest }) =>
  readFidelityEvidence({
    manifest,
    readText: (key, options) => getObjectText({ s3, bucket, key, ...options }),
  });

const putJsonIfAbsent = async ({ s3, bucket, key, value }) => {
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: `${JSON.stringify(value, null, 2)}\n`,
        ContentType: 'application/json',
        IfNoneMatch: '*',
      }),
    );
    return 'written';
  } catch (error) {
    if (!isPreconditionFailed(error)) throw error;
    let existing = null;
    try {
      existing = JSON.parse(await getObjectText({ s3, bucket, key }));
    } catch (readError) {
      // Unreadable or unparseable existing bytes are a conflict, never an
      // implicit overwrite of somebody else's immutable object.
      if (!isNotFound(readError) && !(readError instanceof SyntaxError)) throw readError;
    }
    if (!existing || canonicalJson(existing) !== canonicalJson(value)) {
      throw new AidlcReleaseError(
        'release_conflict',
        `aidlc-release: immutable object ${key} already holds different content`,
        { cause: error, keys: [key] },
      );
    }
    return 'identical';
  }
};

const verifyPublishedBytes = async ({ s3, bucket, manifest, objects }) => {
  const targets = [
    ...objects.map((object) => ({ key: object.key, expected: object.sha256, kind: 'object' })),
    { key: manifest.catalog.key, expected: manifest.catalog.sha256, kind: 'catalog' },
  ];
  const failed = [];
  await mapWithConcurrency(targets, RELEASE_IO_CONCURRENCY, async (target) => {
    let actual = null;
    try {
      const body = await getObjectText({ s3, bucket, key: target.key });
      actual = target.kind === 'catalog' ? sha256(canonicalJson(JSON.parse(body))) : sha256(body);
    } catch (error) {
      if (!isNotFound(error) && !(error instanceof SyntaxError)) throw error;
    }
    if (actual !== target.expected) failed.push(target.key);
  });
  if (failed.length > 0) {
    throw new AidlcReleaseError(
      'release_verification_failed',
      `aidlc-release: ${failed.length} published object(s) failed read-back verification`,
      { keys: failed.toSorted() },
    );
  }
};

/**
 * Reads back every object and the catalog an already-published manifest names,
 * and throws `release_verification_failed` naming any that is missing or holds
 * other bytes. The same check publication runs before writing the manifest.
 */
const verifyPublishedRelease = ({ s3, bucket, manifest }) =>
  verifyPublishedBytes({ s3, bucket, manifest, objects: manifest.objects ?? [] });

/**
 * Writes the bundle in dependency order and only then the manifest. The
 * manifest is the publication marker: readers that find it can assume every
 * object and the catalog were already verified present with the exact bytes it
 * records.
 */
const publishReleaseBundle = async ({ s3, bucket, bundle, verify = true }) => {
  const { manifest, catalog, objects } = bundle;
  validateReleaseManifest(manifest);
  const manifestKey = releaseManifestKey(releaseKeyArgs(manifest));

  // Content objects first. A 412 means the identical content-addressed bytes
  // are already stored, which is the normal case across releases.
  await mapWithConcurrency(objects, RELEASE_IO_CONCURRENCY, async (object) => {
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: object.key,
          Body: object.body,
          ContentType: object.contentType,
          IfNoneMatch: '*',
        }),
      );
    } catch (error) {
      if (!isPreconditionFailed(error)) throw error;
    }
  });

  await putJsonIfAbsent({ s3, bucket, key: manifest.catalog.key, value: catalog });

  if (verify) {
    await verifyPublishedBytes({ s3, bucket, manifest, objects });
  }

  const marker = await putJsonIfAbsent({ s3, bucket, key: manifestKey, value: manifest });
  return {
    status: marker === 'written' ? 'published' : 'already-published',
    releaseId: manifest.releaseId,
    manifestKey,
    closureDigest: manifest.closureDigest,
    objectCount: objects.length,
  };
};

const readReleaseManifest = async ({
  s3,
  bucket,
  sha,
  importerRevision = AIDLC_RELEASE_IMPORTER_REVISION,
  custom = false,
  sourceRepository = null,
}) => {
  const key = releaseManifestKey({ sha, importerRevision, custom, sourceRepository });
  let manifest;
  try {
    manifest = validateReleaseManifest(
      JSON.parse(await getObjectText({ s3, bucket, key, maxBytes: RELEASE_MANIFEST_MAX_BYTES })),
    );
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  return assertManifestProvenance({
    manifest,
    sha,
    importerRevision,
    custom,
    sourceRepository,
  });
};

export {
  AIDLC_RELEASE_IMPORTER_REVISION,
  AIDLC_RELEASE_SCHEMA_VERSION,
  AidlcReleaseError,
  buildReleaseBundle,
  collectReleaseObjects,
  publishReleaseBundle,
  readReleaseManifest,
  readReleaseFidelityGaps,
  releaseCatalogKey,
  releaseKeyArgs,
  releaseKeyPrefix,
  releaseManifestKey,
  runtimeObjectKey,
  validateReleaseManifest,
  verifyPublishedRelease,
};

export default {
  AIDLC_RELEASE_IMPORTER_REVISION,
  AIDLC_RELEASE_SCHEMA_VERSION,
  AidlcReleaseError,
  buildReleaseBundle,
  collectReleaseObjects,
  publishReleaseBundle,
  readReleaseManifest,
  readReleaseFidelityGaps,
  releaseCatalogKey,
  releaseKeyArgs,
  releaseKeyPrefix,
  releaseManifestKey,
  runtimeObjectKey,
  validateReleaseManifest,
  verifyPublishedRelease,
};
