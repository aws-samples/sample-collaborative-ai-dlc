import { createGraphGateway as createGateway } from '../shared/engine-data/graph-gateway.js';
import { createEngineGraphOps, readIntentAnchor } from '../shared/engine-graph-ops.js';

/** Retain the AWS graph connection and replay boundary around the shared policy. */
export const createGraphGateway = ({
  withGraph,
  createOps = createEngineGraphOps,
  clock,
  ...options
}) =>
  createGateway({
    ...options,
    withOperations: (run, { scope, retryAuth }) =>
      withGraph(
        (g) =>
          run({
            readAnchor: () => readIntentAnchor(g, scope.intentId),
            createOperations: () => createOps({ g, scope, ...(clock ? { clock } : {}) }),
          }),
        { retryAuth },
      ),
  });
