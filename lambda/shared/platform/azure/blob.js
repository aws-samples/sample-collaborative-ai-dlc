import { createHash, randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { PlatformError, requireIdentifier } from '../contracts.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const objectIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const encodedReference = (scope, id, hash, bytes, etag) => ({
  ref: Buffer.from(JSON.stringify({ v: 1, scope, id, sha256: hash, bytes, etag })).toString(
    'base64url',
  ),
  sha256: hash,
  bytes,
});
const scopeId = (scope) =>
  sha256(
    JSON.stringify([
      requireIdentifier(scope.projectId, 'projectId'),
      requireIdentifier(scope.intentId, 'intentId'),
    ]),
  );

export function createAzuriteBlobStore({ connectionString, containerName }) {
  if (typeof connectionString !== 'string')
    throw new PlatformError(
      'LOCAL_ENDPOINT_REQUIRED',
      'An explicit loopback Azurite connection is required',
    );
  const fields = new Map();
  for (const part of connectionString.split(';').filter(Boolean)) {
    const split = part.indexOf('=');
    const key = part.slice(0, split).trim().toLowerCase();
    if (split < 1 || !key || fields.has(key))
      throw new PlatformError(
        'LOCAL_ENDPOINT_REQUIRED',
        'Azurite connection fields must be unambiguous',
      );
    fields.set(key, part.slice(split + 1));
  }
  const endpoint = fields.get('blobendpoint');
  const url = new URL(endpoint ?? '');
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new PlatformError(
      'LOCAL_ENDPOINT_REQUIRED',
      'An explicit loopback Azurite endpoint is required',
    );
  const service = BlobServiceClient.fromConnectionString(connectionString, {
    retryOptions: { maxTries: 1 },
  });
  const resolved = new URL(service.url);
  if (
    resolved.origin !== url.origin ||
    resolved.pathname.replace(/\/$/, '') !== url.pathname.replace(/\/$/, '')
  )
    throw new PlatformError(
      'LOCAL_ENDPOINT_REQUIRED',
      'The SDK endpoint must match the explicit loopback endpoint',
    );
  return createAzureBlobStore({ service, containerName });
}

export function createAzureBlobStore({
  endpoint,
  containerName,
  credential,
  service,
  maxBytes = 64 * 1024 * 1024,
}) {
  if (!service) {
    const url = new URL(endpoint);
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.blob.core.windows.net') ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !credential
    )
      throw new PlatformError(
        'BLOB_CONFIGURATION_REQUIRED',
        'Azure Blob requires an HTTPS account endpoint and explicit service identity',
      );
  }
  if (
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(containerName ?? '') ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  )
    throw new PlatformError(
      'BLOB_CONFIGURATION_REQUIRED',
      'An explicit container and byte limit are required',
    );
  const client = (
    service ??
    new BlobServiceClient(endpoint, credential, {
      retryOptions: { maxTries: 1, tryTimeoutInMs: 15_000 },
    })
  ).getContainerClient(containerName);
  const reference = (scope, ref) => {
    if (typeof ref !== 'string' || ref.length > 4096)
      throw new PlatformError('INVALID_BLOB_REFERENCE', 'Invalid opaque object reference');
    let data;
    try {
      data = JSON.parse(Buffer.from(ref, 'base64url').toString('utf8'));
    } catch {
      throw new PlatformError('INVALID_BLOB_REFERENCE', 'Invalid opaque object reference');
    }
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      data.v !== 1 ||
      data.scope !== scopeId(scope) ||
      !objectIdPattern.test(data.id) ||
      !/^[a-f0-9]{64}$/.test(data.sha256) ||
      typeof data.etag !== 'string' ||
      !Number.isSafeInteger(data.bytes) ||
      data.bytes < 0 ||
      data.bytes > maxBytes
    )
      throw new PlatformError(
        'INVALID_BLOB_REFERENCE',
        'Object reference is outside this scope or version',
      );
    return { ...data, blob: client.getBlockBlobClient(`${data.scope}/${data.id}`) };
  };
  return Object.freeze({
    async put(
      scope,
      bytes,
      { contentType = 'application/octet-stream', objectId = randomUUID() } = {},
    ) {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxBytes)
        throw new PlatformError(
          'BLOB_SIZE_LIMIT',
          `Object must contain at most ${maxBytes} bytes`,
          413,
        );
      if (!objectIdPattern.test(objectId))
        throw new PlatformError('INVALID_BLOB_ID', 'Object reservations require a UUID');
      const id = objectId;
      const scopeHash = scopeId(scope);
      const hash = sha256(bytes);
      const blob = client.getBlockBlobClient(`${scopeHash}/${id}`);
      let result;
      try {
        result = await blob.uploadData(bytes, {
          conditions: { ifNoneMatch: '*' },
          blobHTTPHeaders: { blobContentType: contentType },
          metadata: { sha256: hash, scope: scopeHash },
        });
      } catch (error) {
        let observed;
        try {
          observed = await blob.getProperties();
        } catch (readError) {
          if (readError.statusCode === 404) throw error;
          throw new AggregateError(
            [error, readError],
            'Blob upload outcome is unknown; no mutation retry was attempted',
          );
        }
        if (
          observed.metadata?.sha256 !== hash ||
          observed.metadata?.scope !== scopeHash ||
          observed.contentLength !== bytes.byteLength
        )
          throw new PlatformError(
            'BLOB_CONFLICT',
            'Immutable object reservation contains different content',
            409,
            { cause: error },
          );
        result = observed;
      }
      if (!result.etag)
        throw new PlatformError(
          'BLOB_VERSION_MISSING',
          'Storage did not return an immutable object version',
          502,
        );
      return encodedReference(scopeHash, id, hash, bytes.byteLength, result.etag);
    },
    async describe(scope, { objectId, sha256: expectedHash, bytes }) {
      if (
        !objectIdPattern.test(objectId) ||
        !/^[a-f0-9]{64}$/.test(expectedHash ?? '') ||
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        bytes > maxBytes
      )
        throw new PlatformError(
          'INVALID_BLOB_RESERVATION',
          'A bounded object reservation is required',
        );
      const scopeHash = scopeId(scope);
      let result;
      try {
        result = await client.getBlockBlobClient(`${scopeHash}/${objectId}`).getProperties();
      } catch (error) {
        if (error.statusCode === 404) return null;
        throw error;
      }
      if (
        result.contentLength !== bytes ||
        result.metadata?.sha256 !== expectedHash ||
        result.metadata?.scope !== scopeHash ||
        !result.etag
      )
        throw new PlatformError(
          'BLOB_INTEGRITY_FAILED',
          'Object does not match its reserved checksum/scope',
          502,
        );
      return encodedReference(scopeHash, objectId, expectedHash, bytes, result.etag);
    },
    async retireReservation(scope, { objectId, sha256: expectedHash, bytes }) {
      if (
        !objectIdPattern.test(objectId) ||
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        bytes > maxBytes ||
        (expectedHash != null && !/^[a-f0-9]{64}$/.test(expectedHash))
      )
        throw new PlatformError(
          'INVALID_BLOB_RESERVATION',
          'A bounded object reservation is required',
        );
      const scopeHash = scopeId(scope);
      const blob = client.getBlockBlobClient(`${scopeHash}/${objectId}`);
      for (let attempt = 0; attempt < 3; attempt++) {
        let before;
        try {
          before = await blob.getProperties();
        } catch (error) {
          if (error.statusCode !== 404) throw error;
        }
        if (
          before?.metadata?.retired === 'true' &&
          before.metadata.scope === scopeHash &&
          before.contentLength === 0
        )
          return;
        if (
          before &&
          (before.metadata?.scope !== scopeHash ||
            !expectedHash ||
            before.metadata.sha256 !== expectedHash ||
            before.contentLength !== bytes ||
            !before.etag)
        )
          throw new PlatformError(
            'BLOB_INTEGRITY_FAILED',
            'Refusing to retire an object outside its reservation',
            502,
          );
        try {
          // Keep a zero-byte fence: an arbitrarily late conditional upload can
          // no longer recreate bytes after the application removes the file.
          await blob.uploadData(Buffer.alloc(0), {
            conditions: before ? { ifMatch: before.etag } : { ifNoneMatch: '*' },
            metadata: { scope: scopeHash, retired: 'true' },
            blobHTTPHeaders: { blobContentType: 'application/octet-stream' },
          });
          return;
        } catch (error) {
          if (error.statusCode !== 412 || attempt === 2) throw error;
        }
      }
    },
    async get(scope, ref, { maxBytes: readLimit = maxBytes } = {}) {
      const data = reference(scope, ref);
      if (!Number.isSafeInteger(readLimit) || readLimit < 1)
        throw new PlatformError('BLOB_SIZE_LIMIT', 'Invalid object read limit', 413);
      if (data.bytes > readLimit)
        throw new PlatformError('BLOB_SIZE_LIMIT', 'Object exceeds the requested read limit', 413);
      let response;
      try {
        response = await data.blob.download(0, undefined, { conditions: { ifMatch: data.etag } });
      } catch (error) {
        if ([404, 412].includes(error.statusCode))
          throw new PlatformError(
            'BLOB_REFERENCE_UNAVAILABLE',
            'The pinned object is missing or its version changed',
            404,
          );
        throw error;
      }
      if (
        response.contentLength !== data.bytes ||
        response.metadata?.sha256 !== data.sha256 ||
        response.metadata?.scope !== data.scope ||
        !response.readableStreamBody
      )
        throw new PlatformError(
          'BLOB_INTEGRITY_FAILED',
          'Object metadata did not match its pinned reference',
          502,
        );
      const chunks = [];
      let size = 0;
      for await (const chunk of response.readableStreamBody) {
        size += chunk.length;
        if (size > data.bytes) {
          response.readableStreamBody.destroy();
          throw new PlatformError('BLOB_SIZE_LIMIT', 'Object exceeds its pinned size', 413);
        }
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (size !== data.bytes || sha256(bytes) !== data.sha256)
        throw new PlatformError(
          'BLOB_INTEGRITY_FAILED',
          'Object checksum did not match its pinned reference',
          502,
        );
      return bytes;
    },
    async remove(scope, ref) {
      const data = reference(scope, ref);
      await data.blob.deleteIfExists({ conditions: { ifMatch: data.etag } });
    },
  });
}
