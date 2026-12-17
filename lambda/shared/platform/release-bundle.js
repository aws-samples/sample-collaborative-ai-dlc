import { sha256 } from '../blocks.js';
import { canonicalJson } from '../workflow-checkpoint.js';
import {
  releaseCatalogKey,
  releaseKeyArgs,
  releaseManifestKey,
  validateReleaseManifest,
} from '../aidlc-release-contract.js';
import { ReleaseResolverError } from '../release-resolver-core.js';
import { PlatformError, requireFields, requireIdentifier } from './contracts.js';

export const RELEASE_JSON_LIMIT = 20 * 1024 * 1024;
export const RELEASE_OBJECT_LIMIT = 5 * 1024 * 1024;
const BUNDLE_LIMIT = 50 * 1024 * 1024;
const mismatch = (message) => new ReleaseResolverError('release_closure_mismatch', message);

/** Validate the entire publication before writing any immutable object. */
export function validateReleaseBundle(bundle) {
  requireFields(bundle, ['manifest', 'catalog', 'objects']);
  const manifest = validateReleaseManifest(bundle.manifest);
  requireIdentifier(manifest.releaseId, 'releaseId');
  requireIdentifier(manifest.profileId, 'profileId');
  const keyArgs = releaseKeyArgs(manifest);
  const manifestKey = releaseManifestKey(keyArgs);
  if (manifest.catalog?.key !== releaseCatalogKey(keyArgs))
    throw mismatch('Catalog address does not match the release provenance');
  if (sha256(canonicalJson(bundle.catalog)) !== manifest.catalog?.sha256)
    throw mismatch('Catalog does not match its publication manifest');
  const catalogText = `${JSON.stringify(bundle.catalog, null, 2)}\n`;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if ([catalogText, manifestText].some((text) => Buffer.byteLength(text) > RELEASE_JSON_LIMIT))
    throw new PlatformError('CATALOG_SIZE_LIMIT', 'Release metadata exceeds its JSON limit', 413);
  if (
    manifest.catalog.bytes !== undefined &&
    manifest.catalog.bytes !== Buffer.byteLength(catalogText)
  )
    throw mismatch('Catalog byte length does not match its publication manifest');
  if (!Array.isArray(bundle.objects) || bundle.objects.length !== manifest.objects.length)
    throw mismatch('Release object closure is incomplete');
  const objects = new Map();
  for (const object of bundle.objects) {
    requireIdentifier(object?.key, 'release object key');
    if (objects.has(object.key)) throw mismatch('Release object keys must be unique');
    if (object.key === manifestKey || object.key === manifest.catalog.key)
      throw mismatch('Release objects must not replace publication metadata');
    objects.set(object.key, object);
  }
  let objectBytes = 0;
  for (const expected of manifest.objects) {
    const object = objects.get(expected.key);
    if (
      typeof object?.body !== 'string' ||
      sha256(object.body) !== expected.sha256 ||
      Buffer.byteLength(object.body) > RELEASE_OBJECT_LIMIT ||
      (expected.bytes !== undefined && expected.bytes !== Buffer.byteLength(object.body))
    )
      throw mismatch('A release object is missing, oversized or does not match its recorded bytes');
    objectBytes += Buffer.byteLength(object.body);
  }
  if (objectBytes > BUNDLE_LIMIT)
    throw new PlatformError('CATALOG_SIZE_LIMIT', 'Release closure exceeds its byte limit', 413);
  return { manifest, manifestKey, manifestText, catalogText, objects, objectBytes };
}
