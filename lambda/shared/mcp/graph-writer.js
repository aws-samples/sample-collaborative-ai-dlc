// V2 business-graph writer — the typed, scope-stamped Neptune layer behind the
// MCP server's artifact tools. This is the ONLY way a v2 stage mutates Neptune.
//
// Model (decided): v2 business artifacts are DOCUMENT-LEVEL stage outputs (e.g.
// `requirements-analysis`, `application-design`), not v1's fine-grained
// Requirement/UserStory/Task vertices. We represent each as a single `Artifact`
// vertex discriminated by `artifact_type` (the v2 artifact id from the stage
// graph), anchored to the run's `Intent` vertex via CONTAINS, and wired to other
// artifacts with the produces→consumes vocabulary. This mirrors the block stage
// graph 1:1, so the runtime graph can't drift from the authored workflow.
//
// Pure-ish + injectable: every method uses the live gremlin traversal `g` passed
// to the factory, so the suite tests it against a real gremlin-server
// testcontainer (with a PartitionStrategy) — no mocks of the graph.
//
// Provenance is SPOOF-PROOF: project/intent/execution/stage ids + timestamps are
// stamped from the TRUSTED container ENV scope, never from agent tool args. Any
// caller-supplied reserved prop is dropped.

import { createHash } from 'node:crypto';
import gremlin from 'gremlin';
import { randomUUID } from 'node:crypto';
import {
  DERIVED_ITEM_LABELS,
  documentScopedFirst,
  flattenVertexMap,
  isCurrentRow,
  isDocumentScoped,
  jsonListProp as jsonList,
} from '../graph-rows.js';
import {
  artifactAliases,
  artifactLogicalKey,
  artifactLogicalKeyFromRow,
  readCurrentArtifactHeads,
  readIntentArtifactEntries,
  sameLogicalArtifact,
  selectCanonicalArtifact,
  selectCurrentArtifactHeads,
  VERSIONED_RELATIONSHIP_EDGES,
} from '../artifact-versioning.js';
import { validateStructuredBlock } from '../artifact-extractors.js';
import { htmlArtifactRefusal } from '../html-artifact.js';
import { contributionArtifactId } from '../ensemble-contribution.js';

const __ = gremlin.process.statics;
const { cardinality } = gremlin.process;

// Row helpers shared with the intents lambda's knowledge-graph read (ONE
// implementation — the Neptune valueMap-order bug once had to be fixed in two
// copies). Re-exported under the established local names.
export { DERIVED_ITEM_LABELS, isCurrentRow };
export { flattenVertexMap as flattenValueMap };
const flattenValueMap = flattenVertexMap;

// The single business vertex label. `artifact_type` carries the v2 artifact id.
export const ARTIFACT_LABEL = 'Artifact';
// The scope anchor every artifact hangs off (already created by init-ws).
export const INTENT_LABEL = 'Intent';
// Question vertex so the Intent page can render agent questions (parity with v1).
export const QUESTION_LABEL = 'Question';
// Steering vertex — a human course correction (docs/v2-steering.md). Created by
// the intents lambda (human-initiated, the inverse of a Question); referenced
// here so a consuming stage can link Steering --INFLUENCES--> Artifact.
export const STEERING_LABEL = 'Steering';

// Team knowledge: durable learnings an agent accrues while working an intent,
// but which are reusable across EVERY intent in the project — so they hang off
// the Project vertex, not the per-run Intent. This is the runtime half of the
// two-tier knowledge corpus (the `methodology` tier ships in the block library;
// this `team` tier accrues here). Business data that steers future intents, so
// it lives in Neptune like any other business artifact.
export const PROJECT_LABEL = 'Project';
export const TEAM_KNOWLEDGE_LABEL = 'TeamKnowledge';

// Learning rules: the feedback half of the loop. Where team knowledge is
// reference prose the agent reads, a learning rule is a GUARDRAIL that enters
// the rule-resolution stack at the team-learnings / project-learnings layers
// (priorities 1.5 / 2.5) — a more-specific layer overrides a broader one. Also
// project-scoped (hung off Project), accrued at runtime, so a constraint learned
// in one intent steers every later intent in the project.
export const LEARNING_RULE_LABEL = 'LearningRule';

// Derived context nodes: machine-produced projections of canonical Artifact
// markdown. Agents never create these directly; they are rebuilt from approved
// artifacts by the runtime derivation step. (Typed item labels come from the
// shared extraction registry — see the graph-rows re-export above.)
export const SECTION_LABEL = 'Section';

// Unit-of-work lane mirror (docs/v2-parallel.md WP3). The DDB UNITPLAN/UNIT#
// rows are the SCHEDULING TRUTH; these vertices exist for traceability/UI
// only (the intent graph can render the unit DAG next to the artifacts).
// Anchored Intent --CONTAINS--> UnitOfWork; dependencies as DEPENDS_ON edges
// between UnitOfWork vertices (already an allowlisted business edge).
export const UNIT_OF_WORK_LABEL = 'UnitOfWork';

// Revision-scoped implementation provenance (restored v1 vocabulary). Git
// creates the universal Intent/Unit topology; validated traceability evidence
// may additionally link a known derived element to the exact file revision.
export const CODE_FILE_LABEL = 'CodeFile';
export const IMPLEMENTED_BY_EDGE = 'IMPLEMENTED_BY';

// Deterministic slug used to match a coverage evidence id to a graph vertex's
// `slug` property. Single implementation shared with code-traceability.js so
// the collection and persistence sides can never drift out of agreement.
export const traceabilitySlug = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

// Pull-request record: the run-level output opened at fan-in, anchored
// Intent --HAS_PR--> PullRequest. One vertex per repo. The id embeds the
// intentId + repo, so it is globally unique (not intent-scoped).
export const PULL_REQUEST_LABEL = 'PullRequest';
export const HAS_PR_EDGE = 'HAS_PR';
export const UNIT_PULL_REQUEST_LABEL = 'UnitPullRequest';
export const HAS_UNIT_PR_EDGE = 'HAS_UNIT_PR';

// The two runtime learnings layers V2's resolver interleaves. Mirrors the
// learnings half of shared/blocks.js RULE_LAYERS.
export const LEARNING_LAYERS = ['team-learnings', 'project-learnings'];

// Anchor edge: Intent --CONTAINS--> Artifact (scope membership).
export const ANCHOR_EDGE = 'CONTAINS';
// Anchor edge: Project --HAS_KNOWLEDGE--> TeamKnowledge (project-scoped, shared
// across all the project's intents).
export const KNOWLEDGE_EDGE = 'HAS_KNOWLEDGE';
// Anchor edge: Project --HAS_LEARNING--> LearningRule (project-scoped guardrails).
export const LEARNING_EDGE = 'HAS_LEARNING';
// Question answer provenance: answered human input that steered an artifact.
export const INFLUENCES_EDGE = 'INFLUENCES';

// Business edges the tools may create between artifacts. PRODUCES/CONSUMES wire
// the stage data flow; the rest are durable semantic relations. Kept explicit so
// an agent can't fabricate arbitrary topology.
export const BUSINESS_EDGES = ['PRODUCES', 'CONSUMES', 'DERIVED_FROM', 'RELATES_TO', 'DEPENDS_ON'];
export const DERIVED_EDGES = [
  'HAS_SECTION',
  'HAS_ITEM',
  'CITES',
  'FOR_PERSONA',
  'COVERS',
  'IMPLEMENTS',
  'EXPOSES',
  'CONSUMES_CONTRACT',
];

export class GraphWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GraphWriteError';
  }
}

export const assertEdge = (edge) => {
  if (!BUSINESS_EDGES.includes(edge)) {
    throw new GraphWriteError(
      `edge "${edge}" is not an allowed business edge (${BUSINESS_EDGES.join(', ')})`,
    );
  }
  return edge;
};

const assertArtifactType = (artifactType) => {
  if (typeof artifactType !== 'string' || !artifactType) {
    throw new GraphWriteError('artifactType is required');
  }
  return artifactType;
};

const assertId = (id) => {
  if (typeof id !== 'string' || !id) throw new GraphWriteError('artifact id is required');
  return id;
};

// Props the agent may never set — they are the trusted provenance stamp. Dropped
// from any caller-supplied bag before write.
const RESERVED_PROPS = new Set([
  'id',
  'artifact_type',
  'project_id',
  'intent_id',
  'created_by_execution_id',
  'created_by_stage_instance_id',
  'updated_by_stage_instance_id',
  'section_index',
  'unit_slug',
  'stage_attempt',
  'artifact_logical_key',
  'artifact_aliases',
  'generation',
  'collaboration_epoch',
  'edit_revision',
  'version_count',
  'created_at',
  'updated_at',
  // Supersede bookkeeping is owned by the rewind flow (intents lambda) + the
  // un-supersede below — never settable from agent tool args. (`status` stays
  // agent-settable: it is an existing free-form prop, e.g. 'draft'.)
  'superseded_at',
  'superseded_by',
  // Post-hoc edit bookkeeping (shared/artifact-edit.js): drift markers, edit
  // provenance and verification stamps are server-owned trust anchors — an
  // agent must never spoof "a human edited/verified this" or clear a drift
  // marker by prop-writing. The stale marker IS cleared on update, but via the
  // dedicated rehabilitation below, never from the props bag.
  'stale_since',
  'stale_reason',
  'edited_by',
  'edited_by_name',
  'edited_at',
  'edit_origin',
  'edit_ref',
  'verified_by',
  'verified_by_name',
  'verified_at',
  'verify_note',
]);

// The server-owned `status` of a contribution a persona wrote itself (a gap stub
// the platform wrote carries `gap`).
const CONTRIBUTION_RECORDED_STATUS = 'recorded';

const GENERATION_METADATA_PROPS = [
  'restart_reason',
  'edited_by',
  'edited_by_name',
  'edited_at',
  'edit_origin',
  'edit_ref',
  'verified_by',
  'verified_by_name',
  'verified_at',
  'verify_note',
  'summary_gist',
  'summary_claims',
  'enrichment_model',
  'enrichment_source_hash',
  'enriched_at',
];

export const sanitizeProps = (properties = {}) => {
  const clean = {};
  for (const [k, v] of Object.entries(properties)) {
    if (RESERVED_PROPS.has(k)) continue;
    if (v === undefined || v === null) continue;
    clean[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return clean;
};

// Normalization/currency-filter/JSON-list helpers live in shared/graph-rows.js
// (see the re-export at the top). Reads must NEVER surface stale rows — an
// agent acting on a superseded section is worse than one with no graph at all.
// Explicit-id getArtifact is the one deliberate exception (a needle read may
// target history).

const byteLength = (value = '') => Buffer.byteLength(String(value ?? ''), 'utf8');

export const compactArtifact = (artifact = {}) => {
  const { content, ...rest } = artifact;
  return {
    ...rest,
    contentLength: byteLength(content),
  };
};

const artifactToc = (artifact = {}) => {
  const headings = [];
  const lines = String(artifact.content ?? '').split(/\r?\n/);
  lines.forEach((line, index) => {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) headings.push({ level: match[1].length, heading: match[2], line: index + 1 });
  });
  return { ...compactArtifact(artifact), headings };
};

const derivedId = ({ label, intentId, slug }) =>
  `${String(label).toLowerCase()}:${intentId}:${String(slug)}`;

export const codeFileIdentity = ({ intentId, repository, commitRef, filePath }) => {
  const digest = createHash('sha256')
    .update(JSON.stringify([intentId, repository, commitRef, filePath]))
    .digest('hex');
  return `codefile:${digest}`;
};

// The searchable text of an artifact row: title/body/type plus enrichment
// summaries, so a query phrased in the summary's wording still hits.
const searchCorpus = (a) =>
  `${a.title ?? ''}\n${a.content ?? ''}\n${a.artifact_type ?? ''}\n${a.summary_gist ?? ''}\n${a.summary_claims ?? ''}`;

const briefItem = (i) => ({ slug: i.slug, title: i.title ?? '' });

const snippetFor = (text = '', needle = '', radius = 180) => {
  const body = String(text ?? '');
  const q = String(needle ?? '').toLowerCase();
  const at = q ? body.toLowerCase().indexOf(q) : -1;
  if (at < 0) return body.slice(0, radius * 2).trim();
  const start = Math.max(0, at - radius);
  const end = Math.min(body.length, at + q.length + radius);
  return `${start > 0 ? '...' : ''}${body.slice(start, end).trim()}${end < body.length ? '...' : ''}`;
};

// Close the traversal source `g` (from openGraph), releasing its WebSocket fd.
// The long-lived session process opens the graph several times per stage; every
// unclosed source orphaned a socket until the process hit EMFILE ("too many open
// files") and the next stage crashed. Best-effort and never throws: an
// already-closed or fake (test) source no-ops. Gremlin exposes the closable
// DriverRemoteConnection at `remoteConnection`. Lives here (not clients.js) so
// the injected-deps command modules can close without importing the AWS clients.
export const closeGraphSource = async (g) => {
  try {
    await g?.remoteConnection?.close?.();
  } catch {
    /* already closed / unreachable — the fd is gone either way */
  }
};

// `scope` is the trusted execution context from ENV:
//   { projectId, intentId, executionId, stageInstanceId, sectionIndex,
//     unitSlug, stageAttempt }
// `clock` is injectable for deterministic tests.
export const createGraphWriter = ({ g, scope = {}, clock } = {}) => {
  if (!g) throw new Error('createGraphWriter requires a gremlin traversal source');
  if (!scope.intentId) throw new Error('createGraphWriter requires scope.intentId');
  const now = () => (clock ? clock() : new Date().toISOString());

  // Provenance stamp written on every created artifact — provenance only, never
  // process status.
  const stamp = () => ({
    project_id: scope.projectId ?? '',
    intent_id: scope.intentId,
    created_by_execution_id: scope.executionId ?? '',
    created_by_stage_instance_id: scope.stageInstanceId ?? '',
    section_index: scope.sectionIndex ?? '',
    unit_slug: scope.unitSlug ?? '',
    stage_attempt: Number(scope.stageAttempt) || 0,
    created_at: now(),
  });

  // Agent-selected IDs are local to their owning intent or project. Apply the
  // same ownership key to lookup, creation, property updates, and edge endpoints.
  // Every intent-owned label is listed, not only the agent-addressable ones: an
  // id built from another intent's prefix must never resolve, be restamped, or
  // become an edge endpoint here.
  const INTENT_SCOPED_LABELS = new Set([
    ARTIFACT_LABEL,
    SECTION_LABEL,
    QUESTION_LABEL,
    STEERING_LABEL,
    UNIT_OF_WORK_LABEL,
    CODE_FILE_LABEL,
    PULL_REQUEST_LABEL,
    UNIT_PULL_REQUEST_LABEL,
    'ArtifactItem',
    ...DERIVED_ITEM_LABELS,
  ]);
  const PROJECT_SCOPED_LABELS = new Set([TEAM_KNOWLEDGE_LABEL, LEARNING_RULE_LABEL]);
  const ownership = (label) => {
    if (INTENT_SCOPED_LABELS.has(label)) return ['intent_id', scope.intentId];
    if (PROJECT_SCOPED_LABELS.has(label)) return ['project_id', scope.projectId];
    return null;
  };
  const scopeVertex = (traversal, label) => {
    const key = ownership(label);
    return key ? traversal.has(...key) : traversal;
  };
  const vAt = (label, id) => scopeVertex(g.V().has(label, 'id', id), label);

  // Derived-row lookup by id alone (Section/item ids gathered from a scoped
  // artifact's edges). These rows always carry intent_id, so scope defensively
  // — an id collision across intents must never let a write cross over.
  const vDerivedById = (id) => g.V().has('id', id).has('intent_id', scope.intentId);

  const logicalIdentity = (artifactType, persona = scope.agentRef) => ({
    intentId: scope.intentId,
    sectionIndex: scope.sectionIndex,
    unitSlug: scope.unitSlug,
    stageInstanceId: scope.stageInstanceId,
    artifactType,
    ...(artifactType === 'contribution' && persona ? { persona: String(persona) } : {}),
  });

  const resolveArtifactEntry = async (id, { preferCurrentScope = true } = {}) => {
    const rows = await readIntentArtifactEntries(g, scope.intentId);
    const exact = rows.filter((row) => artifactLogicalKeyFromRow(row, scope.intentId) === id);
    if (exact.length) return selectCanonicalArtifact(exact);
    const matching = rows.filter(
      (row) => row.id === id || artifactAliases(row).includes(String(id)),
    );
    if (preferCurrentScope) {
      const scopedKeys = new Set(
        matching
          .filter((row) =>
            sameLogicalArtifact(
              row,
              logicalIdentity(row.artifact_type, row.collaborator ?? scope.agentRef),
            ),
          )
          .map((row) => artifactLogicalKeyFromRow(row, scope.intentId)),
      );
      const currentScoped = selectCanonicalArtifact(
        rows.filter((row) => scopedKeys.has(artifactLogicalKeyFromRow(row, scope.intentId))),
      );
      if (currentScoped) return currentScoped;
    }
    const logicalKeys = new Set(
      matching.map((row) => artifactLogicalKeyFromRow(row, scope.intentId)),
    );
    if (logicalKeys.size > 1) {
      throw new GraphWriteError(`Artifact "${id}" is ambiguous across stage or unit outputs`);
    }
    return selectCanonicalArtifact(
      rows.filter((row) => logicalKeys.has(artifactLogicalKeyFromRow(row, scope.intentId))),
    );
  };

  const upsertVertex = async (label, id) => {
    const key = ownership(label);
    let create = __.addV(label).property(cardinality.single, 'id', id);
    if (key) create = create.property(cardinality.single, ...key);
    await vAt(label, id).fold().coalesce(__.unfold(), create).next();
  };

  // Idempotent edge create between two existing vertices, each end matched with
  // ownership scoping appropriate to its label.
  const ensureEdge = async ({ fromLabel, fromId, toLabel, toId, edge }) => {
    const exists = await scopeVertex(g.V().has(fromLabel, 'id', fromId), fromLabel)
      .outE(edge)
      .where(scopeVertex(__.inV().has(toLabel, 'id', toId), toLabel))
      .hasNext();
    if (!exists) {
      await scopeVertex(g.V().has(fromLabel, 'id', fromId), fromLabel)
        .addE(edge)
        .to(scopeVertex(__.V().has(toLabel, 'id', toId), toLabel))
        .next();
    }
    return !exists;
  };

  const ensureVertexEdge = async ({ fromVertexId, toVertexId, edge }) => {
    const exists = await g.V(fromVertexId).outE(edge).where(__.inV().hasId(toVertexId)).hasNext();
    if (!exists) {
      await g.V(fromVertexId).addE(edge).to(__.V(toVertexId)).next();
    }
  };

  const linkAnsweredQuestionsToArtifact = async (artifactVertexId) => {
    const questionVertexIds = await g
      .V()
      .has(QUESTION_LABEL, 'intent_id', scope.intentId)
      .has('stage_instance_id', scope.stageInstanceId ?? '')
      .has('answered_at')
      .id()
      .toList();
    for (const questionVertexId of questionVertexIds) {
      await ensureVertexEdge({
        fromVertexId: questionVertexId,
        toVertexId: artifactVertexId,
        edge: INFLUENCES_EDGE,
      });
    }
  };

  // Un-supersede: a rewound stage re-creating/updating an artifact the rewind
  // marked superseded rehabilitates it — the re-run's version is current again
  // (docs/v2-steering.md). The marker is the dedicated `superseded_at`/
  // `superseded_by` prop pair (NOT the free-form `status` prop agents may set).
  // Best-effort; a vertex without the marker is a no-op.
  const clearSuperseded = async (artifactId, vertexId = null) => {
    try {
      await (vertexId == null ? vAt(ARTIFACT_LABEL, artifactId) : g.V(vertexId))
        .has('superseded_at')
        .properties('superseded_at', 'superseded_by', 'restart_reason')
        .drop()
        .next();
    } catch {
      /* lineage marker cleanup is best-effort */
    }
  };

  // Un-stale: an artifact re-created/updated after an upstream document edit
  // marked it stale (shared/artifact-edit.js) is current again — the same
  // rehabilitation discipline as `superseded`. Best-effort; a vertex without
  // the marker is a no-op.
  const clearStale = async (artifactId, vertexId = null) => {
    try {
      await (vertexId == null ? vAt(ARTIFACT_LABEL, artifactId) : g.V(vertexId))
        .has('stale_since')
        .properties('stale_since', 'stale_reason')
        .drop()
        .next();
    } catch {
      /* drift marker cleanup is best-effort */
    }
  };

  const clearGenerationMetadata = async (vertexId) => {
    await g
      .V(vertexId)
      .properties(...GENERATION_METADATA_PROPS)
      .drop()
      .next();
  };

  // Provenance for steering: link every Steering vertex consumed by this stage
  // to the artifacts the stage produced (Steering --INFLUENCES--> Artifact),
  // mirroring the answered-question linking. Called by run-stage on stage
  // success with the steer ids it injected. Best-effort per steer id.
  const linkSteeringInfluences = async ({ steerIds = [], stageInstanceId }) => {
    const sid = stageInstanceId ?? scope.stageInstanceId ?? '';
    if (!steerIds.length || !sid) return { linked: 0 };
    const artifactVertexIds = await g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .out(ANCHOR_EDGE)
      .hasLabel(ARTIFACT_LABEL)
      .has('intent_id', scope.intentId)
      .has('created_by_stage_instance_id', sid)
      .id()
      .toList();
    let linked = 0;
    for (const steerId of steerIds) {
      const steeringVertexIds = await vAt(STEERING_LABEL, steerId).id().toList();
      if (!steeringVertexIds.length) continue;
      for (const artifactVertexId of artifactVertexIds) {
        await ensureVertexEdge({
          fromVertexId: steeringVertexIds[0],
          toVertexId: artifactVertexId,
          edge: INFLUENCES_EDGE,
        });
        linked += 1;
      }
    }
    return { linked };
  };

  // Who may write a `contribution` head, and with which props. The evidence a
  // mob or subagent stage is judged on is one contribution per support, so one
  // session must never be able to write — or flip — another persona's:
  //   - the platform's own writer (`systemWriter: true`, the gap stub) may write
  //     any persona's head, `status` and `collaborator` included;
  //   - a session with a trusted identity (`agentRef`: a dispatched persona, and
  //     the lead under a resolved policy) may write only its deterministic stage
  //     contribution id; `collaborator` is forced to that ref and `status` is
  //     server-owned, so an agent cannot turn a gap stub into evidence or mark its
  //     own work as one;
  //   - a release-mode session with NO identity is refused outright;
  //   - an unpinned/2.3.3 session (no policy, no identity) keeps today's
  //     behaviour: those runs never judge contribution evidence.
  const contributionPropsFor = ({ id, props = {}, head = null, isCreate = false }) => {
    if (scope.systemWriter === true) return props;
    if (!scope.agentRef) {
      if (!scope.policy) return props;
      throw new GraphWriteError(
        `contribution "${id}" cannot be written by a session with no collaborator identity`,
      );
    }
    const ownId = (value) =>
      String(value ?? '') ===
      contributionArtifactId({ stageId: scope.stageId, agentRef: scope.agentRef });
    const foreignHead =
      head &&
      (!ownId(head.id) ||
        (head.collaborator !== undefined &&
          head.collaborator !== null &&
          String(head.collaborator) !== scope.agentRef));
    if (!ownId(id) || foreignHead) {
      throw new GraphWriteError(
        `contribution id "${id}" does not belong to ${scope.agentRef} — use the id your brief gave you`,
      );
    }
    const { collaborator: _collaborator, status: _status, ...rest } = props;
    // A persona's own create is evidence, so it also clears a gap stub the
    // platform left on the same head in an earlier round or attempt; an update
    // never changes `status` at all.
    return isCreate
      ? { ...rest, collaborator: scope.agentRef, status: CONTRIBUTION_RECORDED_STATUS }
      : rest;
  };

  // Create (or upsert) a business Artifact vertex and anchor it to the Intent.
  // `links` optionally wires it to existing artifacts in the same call.
  const createArtifact = async ({
    artifactType,
    id,
    title = '',
    content = '',
    props = {},
    links = [],
  }) => {
    assertArtifactType(artifactType);
    assertId(id);
    for (const l of links) assertEdge(l.edge);

    const htmlRefusal = htmlArtifactRefusal(artifactType, content);
    if (htmlRefusal) throw new GraphWriteError(htmlRefusal);
    // Reject a malformed structured block before writing — a bad block parses
    // to zero items downstream. The parse error goes back to the agent to fix.
    const structure = validateStructuredBlock({ artifactType, content });
    if (!structure.ok) {
      throw new GraphWriteError(
        `malformed \`${artifactType}\` structured YAML block — ${structure.error}. ` +
          `Fix the fenced YAML and call create_artifact again. ` +
          `Hint: quote any string value that begins with " ' - : [ ] { } # or contains ": ".`,
      );
    }

    const intentExists = await g.V().has(INTENT_LABEL, 'id', scope.intentId).hasNext();
    if (!intentExists)
      throw new GraphWriteError(`Intent "${scope.intentId}" not found — run init-ws first`);

    const contributionPersona =
      artifactType === 'contribution'
        ? (scope.agentRef ?? (scope.systemWriter === true ? props.collaborator : null))
        : null;
    const identity = logicalIdentity(artifactType, contributionPersona);
    const baseLogicalKey = artifactLogicalKey(identity);
    let logicalKey = baseLogicalKey;
    const rows = await readIntentArtifactEntries(g, scope.intentId);
    let logicalRows = rows.filter((row) => sameLogicalArtifact(row, identity));
    const sameTupleRows = rows.filter(
      (row) =>
        String(row.created_by_stage_instance_id ?? '') === String(scope.stageInstanceId ?? '') &&
        String(row.artifact_type ?? '') === artifactType &&
        (row.section_index === undefined ||
          row.section_index === null ||
          String(row.section_index) === String(scope.sectionIndex ?? '')) &&
        (row.unit_slug === undefined ||
          row.unit_slug === null ||
          String(row.unit_slug) === String(scope.unitSlug ?? '')),
    );
    const requestedRows = sameTupleRows.filter(
      (row) => row.id === id || artifactAliases(row).includes(id),
    );
    const requestedLogicalKeys = new Set(
      requestedRows.map((row) => artifactLogicalKeyFromRow(row, scope.intentId)),
    );
    let head = selectCanonicalArtifact(
      rows.filter((row) =>
        requestedLogicalKeys.has(artifactLogicalKeyFromRow(row, scope.intentId)),
      ),
    );
    if (!head) {
      const baseHead = selectCanonicalArtifact(logicalRows);
      if (baseHead?.superseded_at) {
        // A rerun may choose a new id. With one superseded logical head, that
        // id becomes an alias and the stable public head is reused.
        head = baseHead;
      } else if (baseHead) {
        // Compatibility: one stage attempt may deliberately emit multiple
        // documents of the same artifact type. Keep those current siblings in
        // deterministic slots; restart canonicalization still applies to each.
        logicalKey = `${baseLogicalKey}#${id}`;
        logicalRows = rows.filter((row) => row.artifact_logical_key === logicalKey);
        head = selectCanonicalArtifact(logicalRows);
      }
    }
    const contributionProps =
      artifactType === 'contribution'
        ? contributionPropsFor({ id, props, head, isCreate: true })
        : props;
    if (!head) {
      await g
        .addV(ARTIFACT_LABEL)
        .property(cardinality.single, 'id', id)
        .property(cardinality.single, 'intent_id', scope.intentId)
        .property(cardinality.single, 'artifact_logical_key', logicalKey)
        .next();
      const createdId = (
        await g
          .V()
          .has(ARTIFACT_LABEL, 'intent_id', scope.intentId)
          .has('artifact_logical_key', logicalKey)
          .has('id', id)
          .id()
          .next()
      ).value;
      const createdProps = await g.V(createdId).valueMap(true).next();
      head = { vertexId: createdId, ...flattenValueMap(createdProps.value) };
    }
    if (!head) throw new GraphWriteError(`Artifact "${id}" could not be created`);
    logicalKey = head.artifact_logical_key || logicalKey;

    const canonicalId = head.id;
    const aliases = new Set(artifactAliases(head));
    if (id !== canonicalId) {
      const headLogicalKey = artifactLogicalKeyFromRow(head, scope.intentId);
      const collision = rows.find(
        (row) =>
          artifactLogicalKeyFromRow(row, scope.intentId) !== headLogicalKey &&
          (row.id === id || artifactAliases(row).includes(id)),
      );
      if (collision) {
        throw new GraphWriteError(
          `artifact alias "${id}" already belongs to logical artifact "${collision.id}"`,
        );
      }
      aliases.add(id);
    }
    const rehabilitating = Boolean(head.superseded_at);
    const generation = Math.max(1, Number(head.generation) || 1) + (rehabilitating ? 1 : 0);
    const stamped = {
      ...sanitizeProps(contributionProps),
      title: String(title ?? ''),
      content: String(content ?? ''),
      ...stamp(),
      // Written afresh: no later stage has changed this content yet.
      updated_by_stage_instance_id: '',
      id: canonicalId,
      artifact_type: artifactType,
      artifact_logical_key: logicalKey,
      artifact_aliases: JSON.stringify([...aliases]),
      generation,
      collaboration_epoch: randomUUID(),
      version_count: Number(head.version_count) || 0,
    };

    if (rehabilitating) {
      await g
        .V(head.vertexId)
        .bothE(...VERSIONED_RELATIONSHIP_EDGES)
        .drop()
        .next();
      await clearGenerationMetadata(head.vertexId);
    }
    let q = g.V(head.vertexId);
    for (const [k, v] of Object.entries(stamped)) q = q.property(cardinality.single, k, v);
    await q.next();

    const anchored = await g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .outE(ANCHOR_EDGE)
      .where(__.inV().hasId(head.vertexId))
      .hasNext();
    if (!anchored) {
      await g
        .V()
        .has(INTENT_LABEL, 'id', scope.intentId)
        .addE(ANCHOR_EDGE)
        .to(__.V(head.vertexId))
        .next();
    }

    // A re-created artifact is current again (rewind rehabilitation) and no
    // longer stale (drift rehabilitation).
    await clearSuperseded(canonicalId, head.vertexId);
    await clearStale(canonicalId, head.vertexId);

    await linkAnsweredQuestionsToArtifact(head.vertexId);

    for (const l of links) {
      const target = await resolveArtifactEntry(l.toId, { preferCurrentScope: false });
      if (!target) throw new GraphWriteError(`edge target artifact "${l.toId}" not found`);
      await ensureVertexEdge({
        fromVertexId: head.vertexId,
        toVertexId: target.vertexId,
        edge: l.edge,
      });
    }
    // Return a COMPACT ack, not the full stamped record. The agent just sent
    // `content` (potentially many KB) — echoing it back into the tool_result
    // bloats the CLI's next request with a duplicate of what it already holds,
    // which on large artifacts can wedge the model turn. Confirm id/type/links
    // only; provenance lives in the graph, re-readable via get_artifact.
    return {
      id: canonicalId,
      artifactType,
      created_at: stamped.created_at,
      links: links.length,
    };
  };

  // Record a fan-in PR, anchored Intent --HAS_PR--> PullRequest. Idempotent:
  // the id is deterministic per (intent, repo), so a re-run upserts in place.
  const recordPullRequest = async ({ repoId, prUrl, prNumber, branch, baseBranch }) => {
    const intentExists = await g.V().has(INTENT_LABEL, 'id', scope.intentId).hasNext();
    if (!intentExists)
      throw new GraphWriteError(`Intent "${scope.intentId}" not found — run init-ws first`);

    const id = `pr:${scope.intentId}:${repoId}`;
    const props = {
      id,
      repository: String(repoId ?? ''),
      pr_url: String(prUrl ?? ''),
      // Neptune single-cardinality props are strings; the reader coerces back.
      pr_number: prNumber != null ? String(prNumber) : '',
      branch: String(branch ?? ''),
      // Empty when the provider resolved the repo's actual default branch.
      base_branch: baseBranch != null ? String(baseBranch) : '',
      ...stamp(),
    };
    await upsertVertex(PULL_REQUEST_LABEL, id);
    let q = vAt(PULL_REQUEST_LABEL, id);
    for (const [k, v] of Object.entries(props)) q = q.property(cardinality.single, k, v);
    await q.next();
    await ensureEdge({
      fromLabel: INTENT_LABEL,
      fromId: scope.intentId,
      toLabel: PULL_REQUEST_LABEL,
      toId: id,
      edge: HAS_PR_EDGE,
    });
    return { id, repoId, prUrl: props.pr_url, prNumber: props.pr_number };
  };

  // Unit review PRs are a separate projection from the final intent PR. The
  // provider number is part of the identity so a closed/replaced review keeps
  // its own audit node instead of being overwritten by the replacement.
  const recordUnitPullRequest = async ({
    sectionIndex,
    unitSlug,
    repoId,
    provider,
    prUrl,
    prNumber,
    sourceBranch,
    targetBranch,
    headSha = null,
    state = null,
  }) => {
    const intentExists = await g.V().has(INTENT_LABEL, 'id', scope.intentId).hasNext();
    if (!intentExists)
      throw new GraphWriteError(`Intent "${scope.intentId}" not found — run init-ws first`);
    if (
      !Number.isInteger(sectionIndex) ||
      !unitSlug ||
      !repoId ||
      !provider ||
      prNumber === null ||
      prNumber === undefined
    ) {
      throw new GraphWriteError(
        'Unit pull request requires section, unit, repo, provider, and number',
      );
    }

    const id = `unit-pr:${scope.intentId}:s${sectionIndex}:${unitSlug}:${repoId}:${provider}:${prNumber}`;
    const props = {
      ...stamp(),
      id,
      section_index: String(sectionIndex),
      unit_slug: String(unitSlug),
      repository: String(repoId),
      provider: String(provider),
      pr_url: String(prUrl ?? ''),
      pr_number: String(prNumber),
      source_branch: String(sourceBranch ?? ''),
      target_branch: String(targetBranch ?? ''),
      head_sha: String(headSha ?? ''),
      state: String(state ?? ''),
    };
    await upsertVertex(UNIT_PULL_REQUEST_LABEL, id);
    let q = vAt(UNIT_PULL_REQUEST_LABEL, id);
    for (const [key, value] of Object.entries(props)) {
      q = q.property(cardinality.single, key, value);
    }
    await q.next();
    await ensureEdge({
      fromLabel: INTENT_LABEL,
      fromId: scope.intentId,
      toLabel: UNIT_PULL_REQUEST_LABEL,
      toId: id,
      edge: HAS_UNIT_PR_EDGE,
    });
    return {
      id,
      sectionIndex,
      unitSlug,
      repoId,
      provider,
      prUrl: props.pr_url,
      prNumber: props.pr_number,
    };
  };

  // Update mutable props on an existing artifact. Never touches the provenance
  // stamp or artifact_type; refuses reserved props. Errors if absent.
  const updateArtifact = async ({ id, props = {} }) => {
    assertId(id);
    const head = await resolveArtifactEntry(id);
    if (!head) throw new GraphWriteError(`Artifact "${id}" not found`);
    const clean = sanitizeProps(
      head.artifact_type === 'contribution' ? contributionPropsFor({ id, props, head }) : props,
    );
    if (Object.hasOwn(clean, 'content')) {
      const htmlRefusal = htmlArtifactRefusal(head.artifact_type, clean.content);
      if (htmlRefusal) throw new GraphWriteError(htmlRefusal);
    }
    const rehabilitating = Boolean(head.superseded_at);
    const generation = Math.max(1, Number(head.generation) || 1) + (rehabilitating ? 1 : 0);
    if (rehabilitating) {
      await g
        .V(head.vertexId)
        .bothE(...VERSIONED_RELATIONSHIP_EDGES)
        .drop()
        .next();
      await clearGenerationMetadata(head.vertexId);
    }
    let q = g
      .V(head.vertexId)
      .property(cardinality.single, 'updated_at', now())
      .property(cardinality.single, 'stage_attempt', Number(scope.stageAttempt) || 0)
      .property(cardinality.single, 'generation', generation);
    for (const [k, v] of Object.entries(clean)) q = q.property(cardinality.single, k, v);
    if (Object.hasOwn(clean, 'content') || rehabilitating) {
      q = q.property(cardinality.single, 'collaboration_epoch', randomUUID());
    }
    // The stage that last changed the content re-derives it (derive-artifacts.js).
    if (Object.hasOwn(clean, 'content') && scope.stageInstanceId) {
      q = q.property(cardinality.single, 'updated_by_stage_instance_id', scope.stageInstanceId);
    }
    await q.next();
    // An updated artifact is current again (rewind rehabilitation) and no
    // longer stale (drift rehabilitation).
    await clearSuperseded(head.id, head.vertexId);
    await clearStale(head.id, head.vertexId);
    await linkAnsweredQuestionsToArtifact(head.vertexId);
    return { id: head.id, artifactType: head.artifact_type ?? null, updated: Object.keys(clean) };
  };

  const linkArtifacts = async ({ fromId, toId, edge }) => {
    assertEdge(edge);
    assertId(fromId);
    assertId(toId);
    const from = await resolveArtifactEntry(fromId);
    if (!from) throw new GraphWriteError(`edge source artifact "${fromId}" not found`);
    const to = await resolveArtifactEntry(toId, { preferCurrentScope: false });
    if (!to) throw new GraphWriteError(`edge target artifact "${toId}" not found`);
    await ensureVertexEdge({
      fromVertexId: from.vertexId,
      toVertexId: to.vertexId,
      edge,
    });
    return { fromId: from.id, toId: to.id, edge };
  };

  const getArtifact = async ({ id, mode = 'full' }) => {
    assertId(id);
    const head = await resolveArtifactEntry(id);
    if (!head) return null;
    const res = await g.V(head.vertexId).valueMap(true).next();
    if (!res.value) return null;
    const artifact = flattenValueMap(res.value);
    if (mode === 'summary') return compactArtifact(artifact);
    if (mode === 'toc') return artifactToc(artifact);
    return artifact;
  };

  // Every artifact of a given type in this intent's scope. Superseded
  // artifacts (rewind lineage) are excluded unless explicitly requested.
  const lookupArtifacts = async ({
    artifactType,
    includeContent = false,
    includeSuperseded = false,
  }) => {
    assertArtifactType(artifactType);
    const list = await g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .out(ANCHOR_EDGE)
      .hasLabel(ARTIFACT_LABEL)
      .has('intent_id', scope.intentId)
      .has('artifact_type', artifactType)
      .valueMap(true)
      .toList();
    const allRows = list.map(flattenValueMap);
    const rows = includeSuperseded ? allRows : selectCurrentArtifactHeads(allRows, scope.intentId);
    return includeContent ? rows : rows.map(compactArtifact);
  };

  // The full artifact subgraph for the intent: every contained artifact — a
  // compact snapshot for the agent to orient. Current rows only by default.
  const getIntentGraph = async ({ includeContent = false, includeSuperseded = false } = {}) => {
    const list = await g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .out(ANCHOR_EDGE)
      .hasLabel(ARTIFACT_LABEL)
      .has('intent_id', scope.intentId)
      .valueMap(true)
      .toList();
    const allRows = list.map(flattenValueMap);
    const rows = includeSuperseded ? allRows : selectCurrentArtifactHeads(allRows, scope.intentId);
    return includeContent ? rows : rows.map(compactArtifact);
  };

  const getCurrentHeads = ({ id }) => readCurrentArtifactHeads(g, scope.intentId, id);

  // Neighbors of an artifact, optionally filtered by edge + direction.
  const getNeighbors = async ({ id, edge = null, direction = 'both', includeContent = false }) => {
    assertId(id);
    if (edge) assertEdge(edge);
    const head = await resolveArtifactEntry(id);
    if (!head) return [];
    let q = g.V(head.vertexId);
    const step = direction === 'in' ? 'in_' : direction === 'out' ? 'out' : 'both';
    q = edge ? q[step](edge) : q[step]();
    const list = await q
      .hasLabel(ARTIFACT_LABEL)
      .has('intent_id', scope.intentId)
      .valueMap(true)
      .toList();
    const rows = selectCurrentArtifactHeads(list.map(flattenValueMap), scope.intentId);
    return includeContent ? rows : rows.map(compactArtifact);
  };

  // Substring search across the intent's CURRENT artifacts. Matches title/
  // content/type plus enrichment summaries (gist/claims) — a query phrased in
  // the summary's wording must hit even when the prose differs. Done
  // in-process for portability across Neptune/gremlin-server (TextP.containing
  // support varies).
  const searchGraph = async ({ query, artifactType = null, limit = 25 }) => {
    if (typeof query !== 'string' || !query) throw new GraphWriteError('search query is required');
    let q = g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .out(ANCHOR_EDGE)
      .hasLabel(ARTIFACT_LABEL)
      .has('intent_id', scope.intentId);
    if (artifactType) q = q.has('artifact_type', artifactType);
    const all = await q.valueMap(true).toList();
    const needle = query.toLowerCase();
    return selectCurrentArtifactHeads(all.map(flattenValueMap), scope.intentId)
      .filter((a) => searchCorpus(a).toLowerCase().includes(needle))
      .map((a) => ({
        ...compactArtifact(a),
        snippet: snippetFor(searchCorpus(a), query),
      }))
      .slice(0, limit);
  };

  // ── Team knowledge (project-scoped, cross-intent) ──

  // Provenance for a team-knowledge entry: project scope + which run produced it.
  // Unlike an artifact (stamped with the owning intent), knowledge is project
  // data, so `created_by_intent_id` is provenance, not scope.
  const knowledgeStamp = () => ({
    project_id: scope.projectId ?? '',
    created_by_intent_id: scope.intentId ?? '',
    created_by_execution_id: scope.executionId ?? '',
    created_by_stage_instance_id: scope.stageInstanceId ?? '',
    created_at: now(),
  });

  // Record a durable learning for the project. Upserts the Project anchor (it is
  // normally created by the projects service, but a v2 project may predate the
  // vertex), then upserts the TeamKnowledge vertex and anchors it. `agentRef`
  // scopes the learning to one agent's corpus, or 'shared' for cross-cutting.
  // Provenance is stamped from the trusted scope, never agent args.
  const recordTeamKnowledge = async ({
    id,
    title = '',
    content = '',
    agentRef = 'shared',
    props = {},
  }) => {
    assertId(id);
    if (!scope.projectId) throw new GraphWriteError('projectId is required to record knowledge');

    await upsertVertex(PROJECT_LABEL, scope.projectId);
    await upsertVertex(TEAM_KNOWLEDGE_LABEL, id);

    const stamped = {
      ...sanitizeProps(props),
      title: String(title ?? ''),
      content: String(content ?? ''),
      agent_ref: String(agentRef || 'shared'),
      tier: 'team',
      ...knowledgeStamp(),
      id,
    };
    let q = vAt(TEAM_KNOWLEDGE_LABEL, id);
    for (const [k, v] of Object.entries(stamped)) q = q.property(cardinality.single, k, v);
    await q.next();

    await ensureEdge({
      fromLabel: PROJECT_LABEL,
      fromId: scope.projectId,
      toLabel: TEAM_KNOWLEDGE_LABEL,
      toId: id,
      edge: KNOWLEDGE_EDGE,
    });
    // Compact ack (see createArtifact) — never echo `content` back into the turn.
    return { id, agentRef: stamped.agent_ref, created_at: stamped.created_at };
  };

  // Read the project's accrued team knowledge, optionally narrowed to one agent
  // (always including the 'shared' corpus). Project-scoped, so it spans every
  // intent in the project. Returns flat rows ordered by creation time.
  const getTeamKnowledge = async ({ agentRef = null } = {}) => {
    if (!scope.projectId) return [];
    const exists = await g.V().has(PROJECT_LABEL, 'id', scope.projectId).hasNext();
    if (!exists) return [];
    const list = await g
      .V()
      .has(PROJECT_LABEL, 'id', scope.projectId)
      .out(KNOWLEDGE_EDGE)
      .hasLabel(TEAM_KNOWLEDGE_LABEL)
      .has('project_id', scope.projectId)
      .valueMap(true)
      .toList();
    const rows = list.map(flattenValueMap);
    const filtered = agentRef
      ? rows.filter((r) => r.agent_ref === agentRef || r.agent_ref === 'shared')
      : rows;
    return filtered.toSorted((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  };

  // ── Learning rules (project-scoped guardrails, the feedback half) ──

  // Record a learning rule for the project — a guardrail that enters the rule
  // stack at its `team-learnings` / `project-learnings` layer (the resolver sorts
  // it to priority 1.5 / 2.5). Upserts the Project anchor, then the LearningRule
  // vertex. `pairing` optionally binds it to a sensor (the feedforward/feedback
  // link), defaulting to the 'feedforward-only' sentinel. Provenance is stamped
  // from the trusted scope; `layer` is validated against the two learnings tiers.
  const recordLearningRule = async ({
    id,
    title = '',
    content = '',
    layer = 'project-learnings',
    pairing = 'feedforward-only',
    props = {},
  }) => {
    assertId(id);
    if (!scope.projectId) throw new GraphWriteError('projectId is required to record a learning');
    if (!LEARNING_LAYERS.includes(layer)) {
      throw new GraphWriteError(`learning layer must be one of ${LEARNING_LAYERS.join(', ')}`);
    }

    await upsertVertex(PROJECT_LABEL, scope.projectId);
    await upsertVertex(LEARNING_RULE_LABEL, id);

    const stamped = {
      ...sanitizeProps(props),
      title: String(title ?? ''),
      content: String(content ?? ''),
      layer,
      pairing: String(pairing || 'feedforward-only'),
      ...knowledgeStamp(),
      id,
    };
    let q = vAt(LEARNING_RULE_LABEL, id);
    for (const [k, v] of Object.entries(stamped)) q = q.property(cardinality.single, k, v);
    await q.next();

    await ensureEdge({
      fromLabel: PROJECT_LABEL,
      fromId: scope.projectId,
      toLabel: LEARNING_RULE_LABEL,
      toId: id,
      edge: LEARNING_EDGE,
    });
    // Compact ack (see createArtifact) — never echo `content` back into the turn.
    return { id, layer: stamped.layer, created_at: stamped.created_at };
  };

  // Read the project's accrued learning rules (both learnings layers). Returns
  // flat rows ordered by creation time; run-stage merges them into the rule
  // resolver so the existing layer-precedence interleaving applies.
  const getLearningRules = async () => {
    if (!scope.projectId) return [];
    const exists = await g.V().has(PROJECT_LABEL, 'id', scope.projectId).hasNext();
    if (!exists) return [];
    const list = await g
      .V()
      .has(PROJECT_LABEL, 'id', scope.projectId)
      .out(LEARNING_EDGE)
      .hasLabel(LEARNING_RULE_LABEL)
      .has('project_id', scope.projectId)
      .valueMap(true)
      .toList();
    return list
      .map(flattenValueMap)
      .toSorted((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  };

  // Create a Question vertex on the Intent so the page can render it. The
  // blocking/answer flow lives in the process bridge (DynamoDB); this is the
  // business-graph mirror, matching v1.
  const recordQuestion = async ({ questionId, questionsJson }) => {
    await g
      .addV(QUESTION_LABEL)
      .property(cardinality.single, 'id', questionId)
      .property(cardinality.single, 'intent_id', scope.intentId)
      .property(cardinality.single, 'stage_instance_id', scope.stageInstanceId ?? '')
      .property(cardinality.single, 'questions', questionsJson)
      .property(cardinality.single, 'structured_answer', '')
      .property(cardinality.single, 'created_at', now())
      .next();
    await ensureEdge({
      fromLabel: INTENT_LABEL,
      fromId: scope.intentId,
      toLabel: QUESTION_LABEL,
      toId: questionId,
      edge: ANCHOR_EDGE,
    });
    return { questionId };
  };

  // Mirror the promoted unit DAG to the business graph (docs/v2-parallel.md
  // WP3). Traceability/UI ONLY — the DDB UNITPLAN/UNIT# rows are the
  // scheduling truth; nothing schedules off these vertices. Idempotent:
  // vertices upsert by deterministic id (unit:<intentId>:<slug>), edges via
  // ensureEdge, and units dropped by a re-promotion are marked superseded
  // rather than deleted (audit history). `sourceArtifactId` optionally wires
  // each unit DERIVED_FROM the unit-of-work-dependency artifact it came from.
  const mirrorUnitDag = async ({ units = [], sourceArtifactId = null }) => {
    const intentExists = await g.V().has(INTENT_LABEL, 'id', scope.intentId).hasNext();
    if (!intentExists)
      throw new GraphWriteError(`Intent "${scope.intentId}" not found — run init-ws first`);

    const unitId = (slug) => `unit:${scope.intentId}:${slug}`;
    const slugs = units.map((u) => u.slug ?? u.name);

    for (const u of units) {
      const slug = u.slug ?? u.name;
      const id = unitId(slug);
      await upsertVertex(UNIT_OF_WORK_LABEL, id);
      const props = {
        slug,
        depends_on: JSON.stringify(u.dependsOn ?? u.depends_on ?? []),
        ...stamp(),
        id,
        updated_at: now(),
        // A re-promoted unit is current again (rewind rehabilitation).
        superseded_at: '',
      };
      let q = vAt(UNIT_OF_WORK_LABEL, id);
      for (const [k, v] of Object.entries(props)) q = q.property(cardinality.single, k, v);
      await q.next();
      await ensureEdge({
        fromLabel: INTENT_LABEL,
        fromId: scope.intentId,
        toLabel: UNIT_OF_WORK_LABEL,
        toId: id,
        edge: ANCHOR_EDGE,
      });
      if (sourceArtifactId) {
        const artifactExists = await vAt(ARTIFACT_LABEL, sourceArtifactId).hasNext();
        if (artifactExists) {
          await ensureEdge({
            fromLabel: UNIT_OF_WORK_LABEL,
            fromId: id,
            toLabel: ARTIFACT_LABEL,
            toId: sourceArtifactId,
            edge: 'DERIVED_FROM',
          });
        }
      }
    }
    // Dependency edges AFTER all vertices exist.
    for (const u of units) {
      const slug = u.slug ?? u.name;
      for (const dep of u.dependsOn ?? u.depends_on ?? []) {
        await ensureEdge({
          fromLabel: UNIT_OF_WORK_LABEL,
          fromId: unitId(slug),
          toLabel: UNIT_OF_WORK_LABEL,
          toId: unitId(dep),
          edge: 'DEPENDS_ON',
        });
      }
    }
    // Units that existed from a prior promotion but are gone from this DAG:
    // mark superseded (never delete — audit history).
    const existingIds = await g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .out(ANCHOR_EDGE)
      .hasLabel(UNIT_OF_WORK_LABEL)
      .has('intent_id', scope.intentId)
      .values('id')
      .toList();
    const currentIds = new Set(slugs.map(unitId));
    let superseded = 0;
    for (const id of existingIds) {
      if (currentIds.has(id)) continue;
      await vAt(UNIT_OF_WORK_LABEL, id).property(cardinality.single, 'superseded_at', now()).next();
      superseded += 1;
    }
    return { mirrored: units.length, superseded };
  };

  // Ingest the files committed for one repository/stage result. The identity
  // includes commitRef, so a later revision creates a new provenance node while
  // replaying the same result converges on the existing vertex and edges.
  const ingestCodeFiles = async ({
    repository,
    commitRef,
    files = [],
    stageInstanceId = null,
    unitSlug = null,
  }) => {
    if (!repository || !commitRef) {
      throw new GraphWriteError('repository and commitRef are required for CodeFile ingestion');
    }
    const intentExists = await g.V().has(INTENT_LABEL, 'id', scope.intentId).hasNext();
    if (!intentExists) {
      throw new GraphWriteError(`Intent "${scope.intentId}" not found — run init-ws first`);
    }

    const effectiveUnitSlug = unitSlug ?? scope.unitSlug ?? '';
    const effectiveStageInstanceId = stageInstanceId ?? scope.stageInstanceId ?? '';
    const unitId = effectiveUnitSlug ? `unit:${scope.intentId}:${effectiveUnitSlug}` : null;
    const unitExists = unitId
      ? await g.V().has(UNIT_OF_WORK_LABEL, 'id', unitId).has('intent_id', scope.intentId).hasNext()
      : false;
    const evidenceLabels = new Set([ARTIFACT_LABEL, UNIT_OF_WORK_LABEL, ...DERIVED_ITEM_LABELS]);
    const eligible = (rows) =>
      rows.map(flattenValueMap).filter((row) => evidenceLabels.has(row.label) && isCurrentRow(row));
    // The evidence-labeled vertex set is stable across the whole ingestion, so
    // resolve each id at most once instead of re-scanning per (file × id).
    const evidenceCache = new Map();
    const evidenceVertices = async (evidenceId) => {
      const key = String(evidenceId);
      if (evidenceCache.has(key)) return evidenceCache.get(key);
      const idMatches = eligible(
        await g.V().has('intent_id', scope.intentId).has('id', key).valueMap(true).toList(),
      );
      // Fall back to the slug match only when no exact-id evidence vertex
      // exists, so a generic slug shared across item types can't over-link the
      // CodeFile when the precise id is already present.
      const slug = traceabilitySlug(key);
      const matches =
        idMatches.length || !slug
          ? idMatches
          : eligible(
              await g
                .V()
                .has('intent_id', scope.intentId)
                .has('slug', slug)
                .valueMap(true)
                .toList(),
              // Another unit's per-document item is not this unit's evidence.
            ).filter(
              (row) =>
                !effectiveUnitSlug ||
                !isDocumentScoped(row.artifact_type) ||
                !row.unit_slug ||
                row.unit_slug === effectiveUnitSlug,
            );
      const resolved = [...new Map(matches.map((row) => [row.id, row])).values()];
      evidenceCache.set(key, resolved);
      return resolved;
    };

    let evidenceEdges = 0;
    for (const file of files) {
      const id = codeFileIdentity({
        intentId: scope.intentId,
        repository,
        commitRef,
        filePath: file.filePath,
      });
      const existed = await vAt(CODE_FILE_LABEL, id).hasNext();
      await upsertVertex(CODE_FILE_LABEL, id);
      const props = {
        id,
        file_path: file.filePath,
        repository,
        commit_ref: commitRef,
        summary: file.summary ?? '',
        intent_id: scope.intentId,
        unit_slug: effectiveUnitSlug,
        stage_instance_id: effectiveStageInstanceId,
        file_kind: file.fileKind ?? 'implementation',
        traceability_source: file.traceabilitySource ?? 'git',
        updated_at: now(),
        // This revision is the current node for its file_path. Empty marker =
        // current (see isCurrentRow); re-ingesting a rewound revision clears any
        // stale mark it carried from a prior supersede.
        superseded_at: '',
        ...(!existed ? { created_at: now() } : {}),
      };
      let q = vAt(CODE_FILE_LABEL, id);
      for (const [key, value] of Object.entries(props)) {
        q = q.property(cardinality.single, key, value);
      }
      await q.next();
      // Only the latest revision per (intent, repo, unit, file_path) renders:
      // mark prior revisions of the SAME unit superseded so a rewind or re-run
      // doesn't stack multiple CodeFile nodes for one file. Scoping by unit_slug
      // is deliberate: parallel construction lanes commit their branch-local
      // revisions concurrently, and an unscoped supersede would let two lanes
      // each mark the other's freshly-current revision superseded — leaving no
      // current revision and dropping the file from the graph entirely. A file
      // touched by several units therefore renders once per unit, reflecting the
      // real multi-unit authorship. History stays queryable in Neptune — this
      // mirrors the re-derive/rewind supersede pattern used for every other node.
      const priorRevisions = (
        await g
          .V()
          .has(CODE_FILE_LABEL, 'intent_id', scope.intentId)
          .has('repository', repository)
          .has('unit_slug', effectiveUnitSlug)
          .has('file_path', file.filePath)
          .valueMap(true)
          .toList()
      ).map(flattenValueMap);
      for (const prior of priorRevisions) {
        if (prior.id === id || !isCurrentRow(prior)) continue;
        await vAt(CODE_FILE_LABEL, prior.id)
          .property(cardinality.single, 'superseded_at', now())
          .next();
      }
      await ensureEdge({
        fromLabel: INTENT_LABEL,
        fromId: scope.intentId,
        toLabel: CODE_FILE_LABEL,
        toId: id,
        edge: ANCHOR_EDGE,
      });
      if (unitExists) {
        await ensureEdge({
          fromLabel: UNIT_OF_WORK_LABEL,
          fromId: unitId,
          toLabel: CODE_FILE_LABEL,
          toId: id,
          edge: IMPLEMENTED_BY_EDGE,
        });
      }
      for (const evidenceId of file.evidenceIds ?? []) {
        for (const source of await evidenceVertices(evidenceId)) {
          const created = await ensureEdge({
            fromLabel: source.label,
            fromId: source.id,
            toLabel: CODE_FILE_LABEL,
            toId: id,
            edge: IMPLEMENTED_BY_EDGE,
          });
          if (created) evidenceEdges += 1;
        }
      }
    }
    return { codeFiles: files.length, evidenceEdges };
  };

  const upsertDerivedVertex = async ({ label, id, props = {} }) => {
    await upsertVertex(label, id);
    const stamped = { ...props, id, updated_at: now() };
    let q = vAt(label, id);
    for (const [k, v] of Object.entries(stamped)) {
      if (v === undefined || v === null) continue;
      q = q.property(cardinality.single, k, typeof v === 'string' ? v : JSON.stringify(v));
    }
    await q.next();
  };

  const mirrorArtifactDerivations = async ({ artifact, extraction }) => {
    const artifactId = artifact?.id ?? extraction?.artifactId;
    assertId(artifactId);
    const artifactExists = await vAt(ARTIFACT_LABEL, artifactId).hasNext();
    if (!artifactExists) throw new GraphWriteError(`artifact "${artifactId}" not found`);

    const currentSectionIds = [];
    for (const section of extraction?.sections ?? []) {
      const id = `section:${artifactId}:${section.slug}`;
      currentSectionIds.push(id);
      await upsertDerivedVertex({
        label: SECTION_LABEL,
        id,
        props: {
          ...stamp(),
          artifact_id: artifactId,
          artifact_type: extraction.artifactType ?? artifact?.artifact_type ?? '',
          slug: section.slug,
          heading: section.heading,
          level: section.level,
          order: section.order,
          start_line: section.startLine,
          end_line: section.endLine,
          content: section.content,
          content_hash: section.contentHash,
          source_content_hash: extraction.contentHash ?? '',
          superseded_at: '',
        },
      });
      await ensureEdge({
        fromLabel: ARTIFACT_LABEL,
        fromId: artifactId,
        toLabel: SECTION_LABEL,
        toId: id,
        edge: 'HAS_SECTION',
      });
      await ensureEdge({
        fromLabel: SECTION_LABEL,
        fromId: id,
        toLabel: ARTIFACT_LABEL,
        toId: artifactId,
        edge: 'DERIVED_FROM',
      });
    }

    // A per-document item is keyed by unit and artifact type as well. Unit lanes
    // may also reuse an artifact id, so the logical key picks the document read.
    const itemType = extraction?.artifactType ?? artifact?.artifact_type ?? '';
    const documentScoped = isDocumentScoped(itemType);
    const unitSlug = String(artifact?.unit_slug ?? '');
    const logicalKey = documentScoped ? artifact?.artifact_logical_key : null;
    const itemSource = () => {
      const source = vAt(ARTIFACT_LABEL, artifactId);
      return logicalKey ? source.has('artifact_logical_key', logicalKey) : source;
    };
    const sourceVertexIds = logicalKey ? await itemSource().id().toList() : [];

    const currentItemIds = [];
    for (const item of extraction?.items ?? []) {
      const label = DERIVED_ITEM_LABELS.includes(item.label) ? item.label : 'ArtifactItem';
      const id = derivedId({
        label,
        intentId: scope.intentId,
        slug: documentScoped ? `${unitSlug}:${itemType}:${item.slug}` : item.slug,
      });
      currentItemIds.push(id);
      await upsertDerivedVertex({
        label,
        id,
        // Extracted domain fields first: the provenance stamp and derivation
        // bookkeeping always win over a same-named field in the document.
        props: {
          ...sanitizeProps(item.props),
          ...stamp(),
          // The unit that owns the document, not the one that ran the derive.
          ...(documentScoped && { unit_slug: unitSlug }),
          artifact_id: artifactId,
          artifact_type: itemType,
          slug: item.slug,
          title: item.title,
          order: item.order,
          content_hash: extraction.contentHash ?? '',
          superseded_at: '',
        },
      });
      if (sourceVertexIds.length === 0) {
        await ensureEdge({
          fromLabel: ARTIFACT_LABEL,
          fromId: artifactId,
          toLabel: label,
          toId: id,
          edge: 'HAS_ITEM',
        });
        await ensureEdge({
          fromLabel: label,
          fromId: id,
          toLabel: ARTIFACT_LABEL,
          toId: artifactId,
          edge: 'DERIVED_FROM',
        });
      } else {
        const itemVertexId = (await vAt(label, id).id().next()).value;
        for (const sourceId of sourceVertexIds) {
          await ensureVertexEdge({
            fromVertexId: sourceId,
            toVertexId: itemVertexId,
            edge: 'HAS_ITEM',
          });
          await ensureVertexEdge({
            fromVertexId: itemVertexId,
            toVertexId: sourceId,
            edge: 'DERIVED_FROM',
          });
        }
      }
    }

    for (const citedType of extraction?.citations ?? []) {
      const targets = await g
        .V()
        .has(INTENT_LABEL, 'id', scope.intentId)
        .out(ANCHOR_EDGE)
        .hasLabel(ARTIFACT_LABEL)
        .has('intent_id', scope.intentId)
        .has('artifact_type', citedType)
        .values('id')
        .toList();
      for (const targetId of targets) {
        if (targetId === artifactId) continue;
        await ensureEdge({
          fromLabel: ARTIFACT_LABEL,
          fromId: artifactId,
          toLabel: ARTIFACT_LABEL,
          toId: targetId,
          edge: 'CITES',
        });
      }
    }

    const oldSectionIds = await vAt(ARTIFACT_LABEL, artifactId)
      .out('HAS_SECTION')
      .has('intent_id', scope.intentId)
      .values('id')
      .toList();
    const oldItemIds = await itemSource()
      .out('HAS_ITEM')
      .has('intent_id', scope.intentId)
      .values('id')
      .toList();
    const currentSections = new Set(currentSectionIds);
    const currentItems = new Set(currentItemIds);
    let superseded = 0;
    for (const id of oldSectionIds) {
      if (currentSections.has(id)) continue;
      await vAt(SECTION_LABEL, id).property(cardinality.single, 'superseded_at', now()).next();
      superseded += 1;
    }
    for (const id of oldItemIds) {
      if (currentItems.has(id)) continue;
      await vDerivedById(id).property(cardinality.single, 'superseded_at', now()).next();
      superseded += 1;
    }

    return {
      artifactId,
      sections: currentSectionIds.length,
      items: currentItemIds.length,
      citations: extraction?.citations?.length ?? 0,
      superseded,
    };
  };

  // Derive-time enrichment metadata — PROPS ONLY, never topology. Written by
  // the derive command when the Admin enrichment toggle is 'llm': a bounded
  // one-shot CLI call produced a gist + key claims for the artifact. The
  // `enrichment_source_hash` (the extraction content hash) lets a re-derive
  // skip artifacts whose content did not change. Because these are regular
  // vertex props, every compact read (orientation/search/lookup) carries the
  // gist for free while `content` stays behind an explicit full read.
  const applyArtifactEnrichment = async ({
    artifactId,
    gist = '',
    claims = [],
    model = null,
    sourceHash = '',
  }) => {
    assertId(artifactId);
    const exists = await vAt(ARTIFACT_LABEL, artifactId).hasNext();
    if (!exists) throw new GraphWriteError(`Artifact "${artifactId}" not found`);
    const props = {
      summary_gist: String(gist ?? ''),
      summary_claims: JSON.stringify(Array.isArray(claims) ? claims.map(String) : []),
      enrichment_model: String(model ?? ''),
      enrichment_source_hash: String(sourceHash ?? ''),
      enriched_at: now(),
    };
    let q = vAt(ARTIFACT_LABEL, artifactId);
    for (const [k, v] of Object.entries(props)) q = q.property(cardinality.single, k, v);
    await q.next();
    return { artifactId, enriched: true };
  };

  // Orphan sweep — mark every derived Section/Item hanging off the given
  // (superseded) artifacts as superseded too. A rewind re-run that mints a NEW
  // artifact id leaves the old artifact's derivations without any re-derive
  // path (mirrorArtifactDerivations only reconciles rows reachable from a
  // CURRENT artifact), so the derive command sweeps them explicitly.
  // Idempotent; only stamps rows that are still current.
  const supersedeDerivationsForArtifacts = async ({ artifactIds = [] }) => {
    let superseded = 0;
    for (const artifactId of artifactIds) {
      for (const edge of ['HAS_SECTION', 'HAS_ITEM']) {
        // Another unit lane may hold a current document under the same id.
        const rows = await vAt(ARTIFACT_LABEL, artifactId)
          .has('superseded_at', gremlin.process.P.neq(''))
          .out(edge)
          .has('intent_id', scope.intentId)
          .valueMap(true)
          .toList();
        for (const row of rows.map(flattenValueMap)) {
          if (!isCurrentRow(row)) continue;
          await vDerivedById(row.id).property(cardinality.single, 'superseded_at', now()).next();
          superseded += 1;
        }
      }
    }
    return { superseded };
  };

  const getArtifactToc = async ({ id }) => {
    assertId(id);
    const rows = await vAt(ARTIFACT_LABEL, id)
      .out('HAS_SECTION')
      .hasLabel(SECTION_LABEL)
      .has('intent_id', scope.intentId)
      .valueMap(true)
      .toList();
    return rows
      .map(flattenValueMap)
      .filter(isCurrentRow)
      .map(compactArtifact)
      .toSorted((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
  };

  const getSection = async ({ artifactId, heading = null, slug = null }) => {
    assertId(artifactId);
    let q = vAt(ARTIFACT_LABEL, artifactId)
      .out('HAS_SECTION')
      .hasLabel(SECTION_LABEL)
      .has('intent_id', scope.intentId);
    if (slug) q = q.has('slug', slug);
    if (heading) q = q.has('heading', heading);
    // Client-side currency filter (see isCurrentRow) — a heading/slug lookup
    // must never resolve to a section a re-derive removed. A heading can repeat
    // within an artifact, so the earliest section wins rather than whichever
    // row the store happens to return first.
    const rows = await q.valueMap(true).toList();
    return (
      rows
        .map(flattenValueMap)
        .filter(isCurrentRow)
        .toSorted((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0))[0] ?? null
    );
  };

  const getItems = async ({ itemType = null, artifactType = null, limit = 100 } = {}) => {
    // Two-hop currency: drop items superseded by a re-derive AND items whose
    // parent artifact was superseded by a rewind (the item row itself may
    // still be 'current' when no re-derive ran after the rewind).
    const currentArtifactIds = new Set(
      (await getIntentGraph({ includeContent: false })).map((a) => a.id),
    );
    let q = g
      .V()
      .has(INTENT_LABEL, 'id', scope.intentId)
      .out(ANCHOR_EDGE)
      .hasLabel(ARTIFACT_LABEL)
      .has('intent_id', scope.intentId);
    if (artifactType) q = q.has('artifact_type', artifactType);
    q = q.out('HAS_ITEM').has('intent_id', scope.intentId);
    if (itemType) q = q.hasLabel(itemType);
    const rows = await q.valueMap(true).toList();
    return rows
      .map(flattenValueMap)
      .filter(isCurrentRow)
      .filter((r) => !r.artifact_id || currentArtifactIds.has(r.artifact_id))
      .slice(0, limit)
      .map(compactArtifact);
  };

  // Coverage joins over the CURRENT typed items — the one-call answer to
  // "what is uncovered / unmapped / unknown" that agents and sensors would
  // otherwise reassemble from several get_items reads:
  //   requirements ← stories (story.covers), stories ← units (StoryMapEntry),
  //   contracts by provider/consumer, plus referential-integrity findings
  //   (covers/mappings pointing at slugs that do not exist).
  // `unitSlug` narrows the story/contract view to one lane. Compact by
  // construction (slug/title lists, never bodies).
  const getCoverage = async ({ unitSlug = null } = {}) => {
    const items = await getItems({ limit: 500 });
    const byLabel = (label) => items.filter((i) => (i.label ?? '') === label);
    const requirements = byLabel('Requirement');
    const stories = byLabel('Story');
    const mappings = byLabel('StoryMapEntry');
    const contracts = byLabel('Contract');
    const components = byLabel('Component');

    const storySlugs = new Set(stories.map((s) => s.slug));
    const requirementSlugs = new Set(requirements.map((r) => r.slug));

    const coveredRequirements = new Set(stories.flatMap((s) => jsonList(s.covers)));
    const uncovered = requirements.filter((r) => !coveredRequirements.has(r.slug));
    // Stories are written before construction, so none covers a per-unit
    // requirement: it is reported as uncovered but never gated on.
    const uncoveredMustHave = uncovered.filter(
      (r) =>
        !isDocumentScoped(r.artifact_type) &&
        String(r.priority ?? '')
          .toLowerCase()
          .startsWith('must'),
    );

    const mappedStories = new Set(mappings.flatMap((m) => jsonList(m.stories)));
    const unmappedStories = stories.filter((s) => !mappedStories.has(s.slug));

    const unknownRefs = [];
    for (const s of stories) {
      for (const ref of jsonList(s.covers)) {
        if (!requirementSlugs.has(ref))
          unknownRefs.push({ kind: 'story-covers-unknown-requirement', from: s.slug, ref });
      }
    }
    for (const m of mappings) {
      for (const ref of jsonList(m.stories)) {
        if (!storySlugs.has(ref))
          unknownRefs.push({ kind: 'mapping-references-unknown-story', from: m.slug, ref });
      }
    }
    const componentSlugs = new Set(components.map((c) => c.slug));
    for (const c of components) {
      for (const ref of jsonList(c.depends_on)) {
        if (!componentSlugs.has(ref))
          unknownRefs.push({ kind: 'component-depends-unknown-component', from: c.slug, ref });
      }
    }

    // Component dependency cycles — Kahn's algorithm over the KNOWN deps; any
    // node never freed sits on a cycle. Unknown deps are already reported
    // above and excluded here so one bad reference doesn't fake a cycle.
    const componentCycles = (() => {
      const deps = new Map(
        components.map((c) => [
          c.slug,
          jsonList(c.depends_on).filter((d) => componentSlugs.has(d)),
        ]),
      );
      const remaining = new Set(deps.keys());
      let progressed = true;
      while (progressed) {
        progressed = false;
        // Live Set iteration is safe for deletes; the outer loop re-runs until
        // a full pass frees nothing.
        for (const slug of remaining) {
          if (deps.get(slug).every((d) => !remaining.has(d))) {
            remaining.delete(slug);
            progressed = true;
          }
        }
      }
      return [...remaining].toSorted();
    })();

    const out = {
      counts: {
        requirements: requirements.length,
        stories: stories.length,
        mappings: mappings.length,
        contracts: contracts.length,
        components: components.length,
      },
      uncoveredRequirements: uncovered.map(briefItem),
      uncoveredMustHave: uncoveredMustHave.map(briefItem),
      unmappedStories: unmappedStories.map(briefItem),
      unknownReferences: unknownRefs,
      componentCycles,
    };
    if (unitSlug) {
      const unitStoryIds = new Set(
        mappings.filter((m) => (m.unit ?? '') === unitSlug).flatMap((m) => jsonList(m.stories)),
      );
      out.unit = {
        slug: unitSlug,
        stories: stories.filter((s) => unitStoryIds.has(s.slug)).map(briefItem),
        storyIds: [...unitStoryIds].toSorted(),
        contracts: contracts
          .filter(
            (c) => (c.provider ?? '') === unitSlug || jsonList(c.consumers).includes(unitSlug),
          )
          .map((c) => ({
            slug: c.slug,
            title: c.title ?? '',
            role: (c.provider ?? '') === unitSlug ? 'provides' : 'consumes',
            provider: c.provider ?? '',
            consumers: jsonList(c.consumers),
          })),
      };
    }
    return out;
  };

  // ── Item↔item traceability edges ──
  // Materialize the slug references the structure contracts already make
  // agents author (Story.covers, Story.persona, Story/Component.depends_on,
  // StoryMapEntry.stories/unit, Contract.provider/consumers) as typed edges —
  // the same joins getCoverage computes in memory, persisted as topology so
  // the UI graph and the context pack can walk them.
  //
  // Intent-wide, idempotent SWEEP (not per-artifact): managed outgoing edges
  // are dropped and re-created per current source vertex, so a re-derive that
  // removed a reference also removes its edge (ensureEdge alone is create-
  // only). Dangling slugs are skipped silently — the coverage sensor already
  // reports them as unknownReferences. Runs after every derive AND after
  // promote-units: StoryMapEntry/Contract items derive BEFORE the UnitOfWork
  // vertices exist (promote-units creates them after the DAG stage), so the
  // unit wiring resolves on the later sweep.
  //
  // Edge vocabulary (all pre-reserved in DERIVED_EDGES):
  //   Story        --COVERS-->            Requirement   (covers)
  //   Story        --FOR_PERSONA-->       Persona       (persona)
  //   Story        --DEPENDS_ON-->        Story         (depends_on)
  //   Component    --DEPENDS_ON-->        Component     (depends_on)
  //   StoryMapEntry--IMPLEMENTS-->        Story         (stories)
  //   StoryMapEntry--IMPLEMENTS-->        UnitOfWork    (unit)
  //   UnitOfWork   --EXPOSES-->           Contract      (provider)
  //   UnitOfWork   --CONSUMES_CONTRACT--> Contract      (consumers)
  const resolveDerivedItemEdges = async () => {
    const items = await getItems({ limit: 500 });
    const unitRows = (
      await g
        .V()
        .has(INTENT_LABEL, 'id', scope.intentId)
        .out(ANCHOR_EDGE)
        .hasLabel(UNIT_OF_WORK_LABEL)
        .has('intent_id', scope.intentId)
        .valueMap(true)
        .toList()
    )
      .map(flattenValueMap)
      .filter(isCurrentRow);

    // slug → vertex id per label, CURRENT rows only — an edge is only created
    // when its target currently exists, and stale targets lose their edges on
    // the next sweep via the drop pass below.
    const bySlug = new Map(DERIVED_ITEM_LABELS.map((l) => [l, new Map()]));
    bySlug.set(UNIT_OF_WORK_LABEL, new Map(unitRows.map((u) => [u.slug, u.id])));
    // Per-unit items are also keyed `<unit>/<slug>`, so a ref made inside a unit
    // resolves there first.
    for (const i of items.toSorted(documentScopedFirst)) {
      bySlug.get(i.label)?.set(i.slug, i.id);
      if (i.unit_slug) bySlug.get(i.label)?.set(`${i.unit_slug}/${i.slug}`, i.id);
    }
    const target = (label, slug, unit) =>
      (unit ? bySlug.get(label)?.get(`${unit}/${slug}`) : undefined) ??
      bySlug.get(label)?.get(String(slug)) ??
      null;

    // Managed labels per source — ONLY these are dropped on the sweep, so
    // edges owned elsewhere survive (UnitOfWork DEPENDS_ON from mirrorUnitDag,
    // item DERIVED_FROM from mirrorArtifactDerivations).
    const managed = {
      Story: ['COVERS', 'FOR_PERSONA', 'DEPENDS_ON'],
      Component: ['DEPENDS_ON'],
      StoryMapEntry: ['IMPLEMENTS'],
      [UNIT_OF_WORK_LABEL]: ['EXPOSES', 'CONSUMES_CONTRACT'],
    };
    // Refs per source row: [edge, toLabel, slugs[]].
    const refs = {
      Story: (r) => [
        ['COVERS', 'Requirement', jsonList(r.covers)],
        ['FOR_PERSONA', 'Persona', r.persona ? [r.persona] : []],
        ['DEPENDS_ON', 'Story', jsonList(r.depends_on)],
      ],
      Component: (r) => [['DEPENDS_ON', 'Component', jsonList(r.depends_on)]],
      StoryMapEntry: (r) => [
        ['IMPLEMENTS', 'Story', jsonList(r.stories)],
        ['IMPLEMENTS', UNIT_OF_WORK_LABEL, r.unit ? [r.unit] : []],
      ],
    };
    // Contract wiring is INVERTED (the unit is the acting side): resolve the
    // unit-sourced edges from the Contract rows' provider/consumers props.
    const unitContractRefs = new Map(); // unitId → [{ edge, toId }]
    for (const c of items.filter((i) => i.label === 'Contract')) {
      const link = (unitSlug, edge) => {
        const unitVertex = target(UNIT_OF_WORK_LABEL, unitSlug);
        if (!unitVertex) return;
        if (!unitContractRefs.has(unitVertex)) unitContractRefs.set(unitVertex, []);
        unitContractRefs.get(unitVertex).push({ edge, toId: c.id });
      };
      if (c.provider) link(c.provider, 'EXPOSES');
      for (const consumer of jsonList(c.consumers)) link(consumer, 'CONSUMES_CONTRACT');
    }

    let edges = 0;
    const sweep = async ({ label, id, planned }) => {
      // Drop-then-recreate keeps the sweep idempotent AND removes edges whose
      // ref disappeared. Managed labels only (see above).
      await vAt(label, id)
        .outE(...managed[label])
        .drop()
        .next();
      const seen = new Set();
      for (const { edge, toLabel, toId } of planned) {
        const key = `${edge}→${toId}`;
        if (!toId || toId === id || seen.has(key)) continue;
        seen.add(key);
        await ensureEdge({ fromLabel: label, fromId: id, toLabel, toId, edge });
        edges += 1;
      }
    };

    for (const item of items) {
      const plan = refs[item.label];
      if (!plan) continue;
      const planned = plan(item).flatMap(([edge, toLabel, slugs]) =>
        slugs
          .map((slug) => ({ edge, toLabel, toId: target(toLabel, slug, item.unit_slug) }))
          .filter((p) => p.toId),
      );
      await sweep({ label: item.label, id: item.id, planned });
    }
    for (const u of unitRows) {
      await sweep({
        label: UNIT_OF_WORK_LABEL,
        id: u.id,
        planned: (unitContractRefs.get(u.id) ?? []).map((r) => ({
          edge: r.edge,
          toLabel: 'Contract',
          toId: r.toId,
        })),
      });
    }
    return { edges };
  };

  return {
    createArtifact,
    updateArtifact,
    recordPullRequest,
    recordUnitPullRequest,
    linkArtifacts,
    getArtifact,
    lookupArtifacts,
    getIntentGraph,
    getCurrentHeads,
    getNeighbors,
    searchGraph,
    recordTeamKnowledge,
    getTeamKnowledge,
    recordLearningRule,
    getLearningRules,
    recordQuestion,
    linkSteeringInfluences,
    mirrorUnitDag,
    ingestCodeFiles,
    mirrorArtifactDerivations,
    resolveDerivedItemEdges,
    applyArtifactEnrichment,
    supersedeDerivationsForArtifacts,
    getArtifactToc,
    getSection,
    getItems,
    getCoverage,
  };
};
