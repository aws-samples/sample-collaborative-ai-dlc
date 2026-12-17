import { createEngineCatalog as createCatalog } from './engine-catalog-core.js';
import { createAwsCatalogRepository } from './platform/aws/catalog.js';
import * as releaseResolver from './release-resolver.js';

export { assembleWorkflow, streamToString } from './platform/aws/catalog.js';
export {
  CONDUCTOR_REPO_PATH,
  legacyConductorKey,
  keyById,
  assertSystemSourceRef,
} from './engine-catalog-core.js';

export const createEngineCatalog = (options) => {
  const args = { ...options, tableName: options.blocksTable };
  return createCatalog({
    repository: createAwsCatalogRepository(options),
    resolver: {
      loadReleaseClosure: (input) => releaseResolver.loadReleaseClosure({ ...args, ...input }),
      resolveMethodologyLibrary: (input) =>
        releaseResolver.resolveMethodologyLibrary({ ...args, ...input }),
      resolveRuntimeFile: (input) => releaseResolver.resolveRuntimeFile({ ...args, ...input }),
    },
  });
};
