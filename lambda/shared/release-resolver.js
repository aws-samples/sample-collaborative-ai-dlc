// AWS compatibility entry point. Resolution rules live in the shared core.
import * as core from './release-resolver-core.js';
import { createAwsCatalogRepository } from './platform/aws/catalog.js';

const releaseClosureCache = new Map();
const releaseInspectionCache = new Map();
const withRepository = (args) => ({
  ...args,
  repository: createAwsCatalogRepository({
    ...args,
    blocksTable: args.tableName,
    workflowPrefixParameter: ':v',
  }),
});

export const loadReleaseClosure = (args) =>
  core.loadReleaseClosure({ cache: releaseClosureCache, ...withRepository(args) });
export const inspectReleaseClosure = (args) =>
  core.inspectReleaseClosure({ cache: releaseInspectionCache, ...withRepository(args) });
export const resolveMethodologyLibrary = (args) =>
  core.resolveMethodologyLibrary(withRepository(args));
export const resolveReleaseWorkflow = (args) => core.resolveReleaseWorkflow(withRepository(args));
export const resolveRuntimeFile = (args) => core.resolveRuntimeFile(withRepository(args));
export const { methodologyReleasePinFromManifest, ReleaseResolverError } = core;
export const __test = { ...core.__test, releaseClosureCache, releaseInspectionCache };
export default {
  inspectReleaseClosure,
  loadReleaseClosure,
  methodologyReleasePinFromManifest,
  ReleaseResolverError,
  resolveMethodologyLibrary,
  resolveReleaseWorkflow,
  resolveRuntimeFile,
};
