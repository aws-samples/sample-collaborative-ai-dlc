import {
  artifactLogicalKeyFromRow,
  resolveArtifactGroup,
  selectCanonicalArtifact,
} from '../../artifact-identity.js';
import {
  artifactGraphNode,
  derivedItemGraphNode,
  projectKnowledgeGraphNode,
  discussionGraphNode,
} from '../../knowledge-graph-dto.js';
import { planItemEdges } from '../../artifact-item-graph.js';
import { PlatformError } from '../contracts.js';
import { readProjectKnowledge } from './project-knowledge.js';
import { readProcessGraph } from './process-graph.js';
import { readDeliveryGraph } from './delivery-graph.js';
import { readUnitProjection } from './unit-projection.js';
import { readCodeFileGraph } from './code-files.js';
import { readInfluenceGraph } from './influence.js';
export { readUnitProjection } from './unit-projection.js';

const MAX_NODES = 10000;
const MAX_EDGES = 30000;
const MAX_BYTES = 16 * 1024 * 1024;
const tooLarge = () => {
  throw new PlatformError(
    'GRAPH_RESULT_LIMIT',
    'Graph exceeds 10000 nodes, 30000 edges or 16 MiB',
    413,
  );
};
const readDiscussionProjection = async (db, scope, artifacts, questions) => {
  const params = [scope.projectId, scope.intentId];
  const total = (
    await db.query(
      `SELECT count(*) AS count,COALESCE(sum(octet_length(data::text)),0) AS bytes
     FROM discussions WHERE project_id=$1 AND intent_id=$2`,
      params,
    )
  ).rows[0];
  if (Number(total.count) > 5000 || Number(total.bytes) > 4 * 1024 * 1024)
    throw new PlatformError(
      'DISCUSSION_GRAPH_LIMIT',
      'Discussion graph exceeds 5000 threads or 4 MiB of metadata',
      413,
    );
  const rows = (
    await db.query(
      `SELECT discussion_id AS id,entity_type,entity_id,
     CASE WHEN question_index>=0 THEN question_index END AS question_index,
     data->>'entityTitle' AS entity_title,data->>'status' AS status,data->>'createdAt' AS created_at
     FROM discussions WHERE project_id=$1 AND intent_id=$2 ORDER BY discussion_id LIMIT 5001`,
      params,
    )
  ).rows;
  const targets = new Map();
  const questionTargets = new Map(questions.map((question) => [question.humanTaskId, question.id]));
  const artifactTarget = (id) => {
    if (!targets.has(id)) {
      let result;
      try {
        const selected = selectCanonicalArtifact(
          resolveArtifactGroup(artifacts, scope.intentId, id),
        );
        result = selected
          ? { target: artifactLogicalKeyFromRow(selected) }
          : { anchorUnavailableReason: 'artifact-not-current' };
      } catch (error) {
        if (error.code !== 'ambiguous_artifact') throw error;
        result = { anchorUnavailableReason: 'ambiguous-artifact' };
      }
      targets.set(id, result);
    }
    return targets.get(id);
  };
  return rows.map((row) => {
    const anchor =
      row.entity_type === 'artifact'
        ? artifactTarget(row.entity_id)
        : row.entity_type === 'intent' && row.entity_id === scope.intentId
          ? { target: scope.intentId }
          : row.entity_type === 'question' && questionTargets.has(row.entity_id)
            ? { target: questionTargets.get(row.entity_id) }
            : { anchorUnavailableReason: 'not-projected' };
    return {
      node: {
        ...discussionGraphNode(row),
        ...(anchor.anchorUnavailableReason
          ? { anchorUnavailableReason: anchor.anchorUnavailableReason }
          : {}),
      },
      target: anchor.target,
    };
  });
};
export function boundedItemEdges(items, units) {
  try {
    return planItemEdges(items, units, MAX_EDGES);
  } catch (error) {
    if (error.code === 'DERIVATION_EDGE_LIMIT')
      throw new PlatformError(error.code, error.message, 413);
    throw error;
  }
}

export async function readKnowledgeGraph(db, scope, { intent, artifacts, derivations }) {
  const current = new Map(artifacts.map((row) => [row.vertexId, row]));
  const ids = [...current.keys()];
  const items = await derivations.nodes(db, scope, ids, { limit: MAX_NODES });
  const unitProjection = await readUnitProjection(db, scope);
  const { units, sourceArtifactId } = unitProjection;
  const corpus = (await readProjectKnowledge(db, scope)).map((row) => ({
    ...projectKnowledgeGraphNode(row),
    id: JSON.stringify(['project-knowledge', scope.projectId, row.label, row.id]),
  }));
  const { questions, steering, sources } = await readProcessGraph(db, scope);
  const delivery = await readDeliveryGraph(db, scope);
  const code = await readCodeFileGraph(db, scope, { artifacts, items, unitProjection });
  const influence = await readInfluenceGraph(db, scope, { artifacts, sources });
  const discussions = await readDiscussionProjection(db, scope, artifacts, questions);
  const nodes = [
    {
      id: scope.intentId,
      type: 'Intent',
      label: intent.title || 'Intent',
      createdAt: intent.createdAt ?? null,
    },
    ...artifacts.map((row) => artifactGraphNode({ ...row, id: artifactLogicalKeyFromRow(row) })),
    ...items.map((row) => derivedItemGraphNode({ ...row, artifact_id: row.artifact_logical_key })),
    ...units.map((unit) => ({
      id: unit.id,
      type: 'UnitOfWork',
      graphLayer: 'derived',
      label: unit.slug,
      slug: unit.slug,
      createdAt: unit.created_at,
    })),
    ...corpus,
    ...discussions.map((discussion) => discussion.node),
    ...questions,
    ...steering,
    ...delivery.nodes,
    ...code.nodes,
  ];
  if (nodes.length > MAX_NODES) tooLarge();
  const nodeIds = new Set(nodes.map((node) => node.id));
  if (nodeIds.size !== nodes.length)
    throw new PlatformError('GRAPH_IDENTITY_CONFLICT', 'Graph node identities collide', 409);
  const edges = [];
  const seen = new Set();
  const add = (source, target, label) => {
    if (!nodeIds.has(source) || !nodeIds.has(target)) return;
    const key = JSON.stringify([source, target, label]);
    if (seen.has(key)) return;
    if (edges.length === MAX_EDGES) tooLarge();
    seen.add(key);
    edges.push({ source, target, label });
  };
  for (const artifact of artifacts)
    add(scope.intentId, artifactLogicalKeyFromRow(artifact), 'CONTAINS');
  for (const file of code.nodes) add(scope.intentId, file.id, 'CONTAINS');
  for (const edge of code.edges) add(edge.source, edge.target, edge.label);
  for (const edge of influence.edges) add(edge.source, edge.target, edge.label);
  for (const record of corpus) add(record.id, scope.intentId, 'INFORMS');
  const questionTargets = new Map(questions.map((question) => [question.humanTaskId, question.id]));
  for (const question of questions) add(scope.intentId, question.id, 'CONTAINS');
  for (const pullRequest of delivery.nodes)
    add(
      scope.intentId,
      pullRequest.id,
      pullRequest.type === 'UnitPullRequest' ? 'HAS_UNIT_PR' : 'HAS_PR',
    );
  for (const correction of steering) {
    add(scope.intentId, correction.id, 'CONTAINS');
    if (correction.kind === 'revision')
      add(correction.id, questionTargets.get(correction.targetGateId), 'REVISES');
  }
  for (const { node, target } of discussions) {
    add(scope.intentId, node.id, 'HAS_DISCUSSION');
    if (target) add(node.id, target, 'DISCUSSES');
  }
  for (const item of items) add(item.artifact_logical_key, item.id, 'HAS_ITEM');
  const authored = (
    await db.query(
      `SELECT source_id,target_id,relation FROM knowledge_edges
     WHERE project_id=$1 AND intent_id=$2 AND source_id=ANY($3::text[]) AND target_id=ANY($3::text[])
     ORDER BY source_id,target_id,relation LIMIT ${MAX_EDGES + 1}`,
      [scope.projectId, scope.intentId, ids],
    )
  ).rows;
  if (authored.length > MAX_EDGES) tooLarge();
  for (const row of [...authored, ...(await derivations.citationEdges(db, scope, ids))])
    add(
      artifactLogicalKeyFromRow(current.get(row.source_id)),
      artifactLogicalKeyFromRow(current.get(row.target_id)),
      row.relation,
    );
  let sourceArtifact = null;
  if (sourceArtifactId) {
    try {
      sourceArtifact = selectCanonicalArtifact(
        resolveArtifactGroup(artifacts, scope.intentId, sourceArtifactId),
      );
    } catch (error) {
      if (error.code === 'ambiguous_artifact')
        throw new PlatformError(error.code, error.message, 409);
      throw error;
    }
  }
  for (const unit of units) {
    add(scope.intentId, unit.id, 'CONTAINS');
    for (const dependency of unit.dependsOn)
      add(unit.id, `unit:${scope.intentId}:${dependency}`, 'DEPENDS_ON');
    if (sourceArtifact) add(unit.id, artifactLogicalKeyFromRow(sourceArtifact), 'DERIVED_FROM');
  }
  // PostgreSQL resolves these derived joins at read time. Removing or replacing
  // a source revision therefore cannot leave old materialized links behind.
  for (const source of boundedItemEdges(items, units))
    for (const link of source.links) add(source.id, link.toId, link.edge);
  const result = {
    nodes,
    edges,
    scope: 'stored-knowledge',
    unavailableDomains: [],
    ...(delivery.warnings.length || code.warnings.length || influence.warnings.length
      ? { warnings: [...delivery.warnings, ...code.warnings, ...influence.warnings] }
      : {}),
  };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES) tooLarge();
  return result;
}
