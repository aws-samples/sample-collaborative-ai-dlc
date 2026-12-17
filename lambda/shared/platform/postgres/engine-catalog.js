import { createCatalogGateway } from '../../engine-data/catalog-gateway.js';
import {
  CATALOG_BLOCK_TYPES,
  CATALOG_TENANTS,
  isCatalogKey,
} from '../../engine-data/catalog-schemas.js';
import { deny } from '../../engine-data/gateway-common.js';
import { createEngineCatalog } from '../../engine-catalog-core.js';
import { releaseManifestKey } from '../../aidlc-release-contract.js';

const catalogKey = (key) => {
  if (!isCatalogKey(key)) deny('catalog_key_not_allowed');
};
const catalogRow = (input, block = true) => {
  if (
    !CATALOG_TENANTS.includes(input.tenantId) ||
    (block && !CATALOG_BLOCK_TYPES.includes(input.type))
  )
    deny('catalog_row_not_allowed');
};

/** Also confine references recovered from stored workflows and release manifests. */
export const createPostgresCatalogGateway = ({ library, verifyGrant, audit }) => {
  const source = library.repository;
  const repository = {
    readText: (key, options) => {
      catalogKey(key);
      return source.readText(key, options);
    },
    readManifest: (input) => {
      catalogKey(releaseManifestKey(input));
      return source.readManifest(input);
    },
    getBlock: (input) => {
      catalogRow(input);
      return source.getBlock(input);
    },
    listBlocks: (input) => {
      catalogRow(input);
      return source.listBlocks(input);
    },
    getWorkflowVersion: (input) => {
      catalogRow(input, false);
      return source.getWorkflowVersion(input);
    },
    getRelease: (releaseId) => source.getRelease(releaseId),
  };
  return createCatalogGateway({
    verifyGrant,
    catalog: createEngineCatalog({ repository }),
    audit,
  });
};
