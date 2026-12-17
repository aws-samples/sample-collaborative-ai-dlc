import { OFFICIAL_AIDLC_REPOSITORY } from './aidlc-compatibility-profiles.js';
import { parseRepositorySlug } from './aidlc-custom-source.js';
import { isCommitSha } from './aidlc-ref.js';
import { sha256 } from './blocks.js';
import { canonicalJson } from './workflow-checkpoint.js';
import {
  AIDLC_RELEASE_IMPORTER_REVISION,
  FIRST_FINGERPRINTED_IMPORTER_REVISION,
  pinnedMapperFingerprint,
} from './aidlc-release-version.js';

export const AIDLC_RELEASE_SCHEMA_VERSION = 1;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export class AidlcReleaseError extends Error {
  constructor(code, message, { cause, diagnostics = null, keys = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AidlcReleaseError';
    this.code = code;
    this.diagnostics = diagnostics;
    this.keys = keys;
  }
}

export const assertSha = (sha) => {
  if (!isCommitSha(sha)) {
    throw new AidlcReleaseError(
      'release_sha_invalid',
      `aidlc-release: source ref must be a full commit SHA, got "${String(sha)}"`,
    );
  }
  return String(sha).toLowerCase();
};

export const assertImporterRevision = (revision) => {
  if (!Number.isInteger(revision) || revision < 1) {
    throw new AidlcReleaseError(
      'release_importer_revision_invalid',
      `aidlc-release: importerRevision must be a positive integer, got "${String(revision)}"`,
    );
  }
  return revision;
};

// These are portable logical object names, not provider addresses. Custom
// repositories cannot collide with the official release namespace.
export const releaseKeyPrefix = ({
  sha,
  importerRevision = AIDLC_RELEASE_IMPORTER_REVISION,
  custom = false,
  sourceRepository = null,
}) => {
  const root = `aidlc-releases/v${AIDLC_RELEASE_SCHEMA_VERSION}`;
  const tail = `${assertSha(sha)}/i${assertImporterRevision(importerRevision)}`;
  if (!custom) return `${root}/${tail}`;
  const { repository, keySegments } = parseRepositorySlug(sourceRepository);
  if (repository === OFFICIAL_AIDLC_REPOSITORY) {
    throw new AidlcReleaseError(
      'release_source_invalid',
      `aidlc-release: ${OFFICIAL_AIDLC_REPOSITORY} cannot be stored under the custom prefix`,
    );
  }
  return `${root}/custom/${keySegments.join('/')}/${tail}`;
};

export const releaseKeyArgs = (manifest) => ({
  sha: manifest.sourceSha,
  importerRevision: manifest.importerRevision,
  custom: manifest.custom === true,
  sourceRepository: manifest.sourceRepository ?? null,
});
export const releaseManifestKey = (args) => `${releaseKeyPrefix(args)}/manifest.json`;
export const releaseCatalogKey = (args) => `${releaseKeyPrefix(args)}/catalog.json`;

export const runtimeObjectKey = (hash) => {
  if (!SHA256_RE.test(String(hash ?? ''))) {
    throw new AidlcReleaseError(
      'release_object_hash_invalid',
      `aidlc-release: runtime object hash must be a sha256 hex digest, got "${String(hash)}"`,
    );
  }
  return `aidlc-releases/v${AIDLC_RELEASE_SCHEMA_VERSION}/runtime/sha256/${hash}`;
};

// Unknown future importer revisions are accepted on shape so a rollback can
// still read their pinned, digest-verified closures. Known pins never change.
const assertManifestFingerprint = (manifest) => {
  const recorded = manifest.mapperFingerprint;
  if (manifest.importerRevision < FIRST_FINGERPRINTED_IMPORTER_REVISION) {
    if (recorded !== undefined) {
      throw new AidlcReleaseError(
        'release_manifest_invalid',
        `aidlc-release: a revision-${manifest.importerRevision} manifest cannot carry a mapper fingerprint`,
      );
    }
    return;
  }
  if (!SHA256_RE.test(String(recorded ?? ''))) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: a revision-${manifest.importerRevision} manifest must record a sha256 mapperFingerprint`,
    );
  }
  const pinned = pinnedMapperFingerprint(manifest.importerRevision);
  if (pinned && pinned !== recorded) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: manifest mapperFingerprint does not match the fingerprint pinned for importer revision ${manifest.importerRevision}`,
    );
  }
};

export const validateReleaseManifest = (manifest) => {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      'aidlc-release: manifest is not an object',
    );
  }
  if (manifest.schemaVersion !== AIDLC_RELEASE_SCHEMA_VERSION) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: unsupported manifest schema ${String(manifest.schemaVersion)}`,
    );
  }
  if (!isCommitSha(manifest.sourceSha) || manifest.sourceSha !== manifest.sourceSha.toLowerCase()) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: manifest sourceSha "${String(manifest.sourceSha)}" is not a lowercase commit SHA`,
    );
  }
  assertImporterRevision(manifest.importerRevision);
  assertManifestFingerprint(manifest);
  if (manifest.custom !== undefined && manifest.custom !== true) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      'aidlc-release: manifest custom flag may only be absent or literally true',
    );
  }
  if (manifest.custom === true) {
    releaseKeyPrefix(releaseKeyArgs(manifest));
  } else if (manifest.sourceRepository !== OFFICIAL_AIDLC_REPOSITORY) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: a non-custom manifest must record ${OFFICIAL_AIDLC_REPOSITORY} (got "${String(manifest.sourceRepository)}")`,
    );
  }
  if (!Array.isArray(manifest.objects) || !SHA256_RE.test(String(manifest.closureDigest ?? ''))) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      'aidlc-release: manifest objects or closureDigest are malformed',
    );
  }
  let previousKey = '';
  for (const object of manifest.objects) {
    if (!object?.key || !SHA256_RE.test(String(object.sha256 ?? ''))) {
      throw new AidlcReleaseError(
        'release_manifest_invalid',
        `aidlc-release: manifest object entry ${String(object?.key)} is malformed`,
      );
    }
    if (previousKey && object.key.localeCompare(previousKey) <= 0) {
      throw new AidlcReleaseError(
        'release_manifest_invalid',
        `aidlc-release: manifest object keys must be sorted and unique (${object.key})`,
      );
    }
    previousKey = object.key;
  }
  const { closureDigest, ...base } = manifest;
  if (sha256(canonicalJson(base)) !== closureDigest) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: manifest closureDigest does not match its contents (${manifest.sourceSha})`,
    );
  }
  return manifest;
};

export const assertManifestProvenance = ({
  manifest,
  sha,
  importerRevision,
  custom,
  sourceRepository,
}) => {
  const expectedSha = String(sha ?? '').toLowerCase();
  const mismatched = [];
  if (manifest.sourceSha !== expectedSha) mismatched.push('sourceSha');
  if (Number(manifest.importerRevision) !== Number(importerRevision)) {
    mismatched.push('importerRevision');
  }
  if (custom) {
    const { repository } = parseRepositorySlug(sourceRepository);
    if (manifest.sourceRepository !== repository) mismatched.push('sourceRepository');
  }
  if (mismatched.length > 0) {
    throw new AidlcReleaseError(
      'release_manifest_invalid',
      `aidlc-release: the manifest stored for ${expectedSha}/i${importerRevision} describes a different release (${mismatched.join(', ')})`,
      {
        diagnostics: [
          {
            fields: mismatched,
            requested: {
              sourceSha: expectedSha,
              importerRevision: Number(importerRevision),
              sourceRepository: custom ? (sourceRepository ?? null) : OFFICIAL_AIDLC_REPOSITORY,
            },
            manifest: {
              sourceSha: manifest.sourceSha ?? null,
              importerRevision: manifest.importerRevision ?? null,
              sourceRepository: manifest.sourceRepository ?? null,
            },
          },
        ],
      },
    );
  }
  return manifest;
};
