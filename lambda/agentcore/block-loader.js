// Block loader — the runtime's methodology catalog: the pinned workflow, the
// library blocks it references, their bodies/scripts and the conductor persona
// (implementation: shared/engine-catalog.js).
//
// Flag off, the catalog runs here over the runtime's own DynamoDB/S3 clients.
// With engine data enabled every catalog read is an engine-data catalog.* call
// under the invocation's grant, and the runtime clients the local catalog would
// use are tripwires, so a read that bypasses the catalog operations fails instead
// of using the runtime role. Commands import these functions directly, so the
// selection happens here at call time rather than only in http-server's wiring.
// A block body, sensor script or release conductor this process already read
// is answered from memory (see withObjectCache).

import { ddb, s3 } from './clients.js';
import {
  assembleWorkflow,
  assertSystemSourceRef,
  createEngineCatalog,
  keyById,
  streamToString,
} from '../shared/engine-catalog.js';
import {
  createRemoteCatalog,
  directClientTripwire,
  misconfiguredCatalog,
} from './engine-data-client.js';
import { currentGatewayGrant } from './mcp/gateway-context.js';

const directCatalog = (env) =>
  createEngineCatalog({
    s3: env.ENGINE_DATA_FUNCTION ? directClientTripwire('S3') : s3,
    ddb: env.ENGINE_DATA_FUNCTION ? directClientTripwire('DynamoDB') : ddb,
    bucket: env.ARTIFACTS_BUCKET,
    blocksTable: env.BLOCKS_TABLE,
  });

// Block bodies and sensor scripts live at content-addressed keys
// (shared/blocks.js) and a release's conductor is digest-verified, so none of
// them change; yet every stage start reads each knowledge body again and every
// sensor run reads its script, one engine-data invocation apiece in remote
// mode. The runtime session belongs to one intent, so the process keeps what it
// already read. A block object's key carries the verification mode, the
// tenant, the ref digest and the release, so a read verified against a release
// never reuses bytes read without that verification. The legacy conductor is
// read by a repository ref that can name a branch, so it is not kept. Failed
// reads are not kept.
const CONTENT_ADDRESSED_KEYS = {
  bodyRef: /^blocks\/bodies\/sha256\/[0-9a-f]{64}$/,
  scriptRef: /^blocks\/scripts\/sha256\/[0-9a-f]{64}$/,
};
const OBJECT_CACHE_MAX_CHARS = 16 * 1024 * 1024;
const objectCache = new Map();
let objectCacheChars = 0;

const releaseIdentity = (methodologyRelease) => [
  methodologyRelease?.releaseId ?? null,
  methodologyRelease?.sourceSha ?? null,
  methodologyRelease?.importerRevision ?? null,
  methodologyRelease?.closureDigest ?? null,
  methodologyRelease?.custom === true,
  methodologyRelease?.sourceRepository ?? null,
];

const blockObjectCacheKey = (refField, block, methodologyRelease) => {
  const ref = block?.[refField];
  if (!CONTENT_ADDRESSED_KEYS[refField].test(ref?.s3Key ?? '')) return null;
  return JSON.stringify([
    refField,
    Boolean(methodologyRelease),
    block.tenantId ?? null,
    ref.s3Key,
    ref.sha256 ?? null,
    ...releaseIdentity(methodologyRelease),
  ]);
};

const releaseConductorCacheKey = (methodologyRelease) =>
  methodologyRelease ? JSON.stringify(['conductor', ...releaseIdentity(methodologyRelease)]) : null;

const rememberObject = (key, text) => {
  if (typeof text !== 'string' || text.length > OBJECT_CACHE_MAX_CHARS || objectCache.has(key)) {
    return;
  }
  objectCache.set(key, text);
  objectCacheChars += text.length;
  for (const [oldestKey, oldestText] of objectCache) {
    if (objectCacheChars <= OBJECT_CACHE_MAX_CHARS) break;
    objectCache.delete(oldestKey);
    objectCacheChars -= oldestText.length;
  }
};

const readThroughCache = async (key, read) => {
  if (key === null) return read();
  const cached = objectCache.get(key);
  if (cached !== undefined) return cached;
  const text = await read();
  rememberObject(key, text);
  return text;
};

const clearObjectCache = () => {
  objectCache.clear();
  objectCacheChars = 0;
};

const withObjectCache = (catalog) => ({
  ...catalog,
  loadBlockBody: (block, options = {}) =>
    readThroughCache(blockObjectCacheKey('bodyRef', block, options.methodologyRelease), () =>
      catalog.loadBlockBody(block, options),
    ),
  loadBlockScript: (block, options = {}) =>
    readThroughCache(blockObjectCacheKey('scriptRef', block, options.methodologyRelease), () =>
      catalog.loadBlockScript(block, options),
    ),
  loadConductor: (ref, options = {}) =>
    readThroughCache(releaseConductorCacheKey(options.methodologyRelease), () =>
      catalog.loadConductor(ref, options),
    ),
});

// Same choice as http-server's processStoreFor: engine data without the MCP
// Gateway fails closed rather than reading with the runtime role.
export const catalogAccessFor = ({
  env = process.env,
  createLocal = directCatalog,
  createRemote = createRemoteCatalog,
  misconfigured = misconfiguredCatalog,
} = {}) => {
  if (!env.ENGINE_DATA_FUNCTION) return withObjectCache(createLocal(env));
  if (!env.AIDLC_MCP_GATEWAY_URL) return misconfigured('Engine data requires the MCP Gateway');
  return withObjectCache(createRemote({ grant: currentGatewayGrant }));
};

const catalog = () => catalogAccessFor({ env: process.env });

export const loadLibrary = (input) => catalog().loadLibrary(input);
export const listMergedBlocks = (type) => catalog().listMergedBlocks(type);
export const listReleaseBlocks = (type, methodologyRelease, methodologyPins = null) =>
  catalog().listReleaseBlocks(type, methodologyRelease, methodologyPins);
export const loadBlockBody = (block, options) => catalog().loadBlockBody(block, options);
export const loadBlockScript = (block, options) => catalog().loadBlockScript(block, options);
export const loadConductor = (ref, options) => catalog().loadConductor(ref, options);
export const loadScriptClosure = (input) => catalog().loadScriptClosure(input);

// No runtime caller and no engine-data operation: with engine data enabled it
// reaches the tripwire clients.
export const loadRuntimeManifest = (ref) => directCatalog(process.env).loadRuntimeManifest(ref);

export const __test = {
  assembleWorkflow,
  keyById,
  streamToString,
  loadPlacedStages: (...args) => directCatalog(process.env).__test.loadPlacedStages(...args),
  loadPinnedBlocks: (...args) => directCatalog(process.env).__test.loadPinnedBlocks(...args),
  assertSystemSourceRef,
  clearObjectCache,
};
