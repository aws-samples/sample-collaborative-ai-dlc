// Artifact impact — "who consumed / derived from this document?" assembled
// from the three consumption evidences the system already records:
//
//   1. DECLARED — stages whose block frontmatter `consumes` names this
//      artifact type (the compiled execution plan);
//   2. ACTUAL READS — the READ# graph-read ledger (which stage really read
//      this artifact / its type through the MCP tools);
//   3. GRAPH — the transitive downstream closure over CONSUMES /
//      DERIVED_FROM / CITES edges in Neptune (shared/artifact-edit.js).
//
// The union drives the pre-edit drift warning ("consumed by N stages, M
// artifacts derived") and is the same evidence the Quorum edit flow plans
// from. Pure assembly — Neptune/plan/records access is injected by the
// caller (lambda/intents/index.js).

import { fetchDownstreamClosure } from '../shared/artifact-edit.js';
import {
  collectConsumingStages,
  isExecutionActive,
  activeQuorumEdit,
  editBlockReason,
  artifactImpactView,
} from '../shared/artifact-impact.js';
export { collectConsumingStages, isExecutionActive, activeQuorumEdit, editBlockReason };

/**
 * Assemble the full impact DTO for one artifact.
 */
export const buildArtifactImpact = async ({ g, intentId, artifact, plan = null, records = {} }) => {
  const downstream = await fetchDownstreamClosure({
    g,
    intentId,
    artifactId: artifact.reference,
  });
  return artifactImpactView({ artifact, downstream, plan, records });
};

export default {
  collectConsumingStages,
  isExecutionActive,
  activeQuorumEdit,
  editBlockReason,
  buildArtifactImpact,
};
