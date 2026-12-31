import { type GraphEdge } from '@/services/sprintGraph';

// ---------------------------------------------------------------------------
// What a relation means for the picture: how strongly it is drawn, and which
// of its two records came first. The vocabulary is the one the graph API
// returns (lambda/intents/knowledge-graph.js) plus the v1 sprint relations.
// ---------------------------------------------------------------------------

/**
 * - `structure`: membership ("the intent contains this document"). Every
 *   record has one, so it is drawn faintly and without an arrow head.
 * - `flow`: one record was made from, or needs, another. The lineage.
 * - `context`: a record that informed, discussed or cites another.
 */
export type RelationKind = 'structure' | 'flow' | 'context';

const STRUCTURE = new Set(['CONTAINS', 'HAS_ITEM', 'HAS_PR', 'HAS_UNIT_PR', 'HAS_SECTION']);
const CONTEXT = new Set([
  'INFLUENCES',
  'INFORMS',
  'DISCUSSES',
  'RELATES_TO',
  'CITES',
  'REVIEWS',
  'VALIDATES',
  'REVISES',
  'FOR_PERSONA',
]);

export function relationKind(label: string): RelationKind {
  if (STRUCTURE.has(label)) return 'structure';
  if (CONTEXT.has(label)) return 'context';
  return 'flow';
}

// A relation reads from its source to its target ("story covers requirement"),
// but the record that existed first is not always the source. Relations listed
// here point at their origin; every other relation starts from it.
const POINTS_AT_ORIGIN = new Set([
  'DERIVED_FROM',
  'DEPENDS_ON',
  'CONSUMES',
  'CONSUMES_CONTRACT',
  'CITES',
  'COVERS',
  'FOR_PERSONA',
  'IMPLEMENTS',
  'REVISES',
  'CARRIED_FROM',
  'REVIEWS',
  'VALIDATES',
  'DISCUSSES',
]);

// One relation has two readings. A story-map entry is the source of both of
// its relations (lambda/shared/mcp/graph-writer.js): it implements the stories
// it was written for and the unit it assigns them to. The stories came before
// the entry; the unit follows from it.
const UNIT_OF_WORK = 'UnitOfWork';

/** Looks up the type of a record by its id. */
type TypeOf = (id: string) => string | undefined;

/** The two records of a relation, the one that came first in front. */
function originAndResult(edge: GraphEdge, typeOf: TypeOf): [origin: string, result: string] {
  const pointsAtOrigin =
    POINTS_AT_ORIGIN.has(edge.label) &&
    !(edge.label === 'IMPLEMENTS' && typeOf(edge.target) === UNIT_OF_WORK);
  return pointsAtOrigin ? [edge.target, edge.source] : [edge.source, edge.target];
}

// Not followed when tracing: the intent's membership links would make every
// record the origin of every other, and "relates to" has no direction.
const NOT_LINEAGE = new Set(['CONTAINS', 'HAS_PR', 'HAS_UNIT_PR', 'RELATES_TO']);

export interface Lineage {
  /** Records the node was made from, directly or through others. */
  upstream: Set<string>;
  /** Records made from the node, directly or through others. */
  downstream: Set<string>;
  /** Indexes into `edges` of the relations along those chains. */
  edgeIndexes: Set<number>;
}

/**
 * Everything `nodeId` comes from and everything it led to, across `edges`.
 * `typeOf` is needed because which record of a relation came first can depend
 * on what the relation ends on.
 */
export function lineageOf(nodeId: string, edges: readonly GraphEdge[], typeOf: TypeOf): Lineage {
  // origin → results and result → origins, each with the edge that says so.
  const results = new Map<string, Array<{ id: string; index: number }>>();
  const origins = new Map<string, Array<{ id: string; index: number }>>();
  edges.forEach((edge, index) => {
    if (NOT_LINEAGE.has(edge.label) || edge.source === edge.target) return;
    const [origin, result] = originAndResult(edge, typeOf);
    results.set(origin, [...(results.get(origin) ?? []), { id: result, index }]);
    origins.set(result, [...(origins.get(result) ?? []), { id: origin, index }]);
  });

  const edgeIndexes = new Set<number>();
  const walk = (links: Map<string, Array<{ id: string; index: number }>>) => {
    const reached = new Set<string>();
    const queue = [nodeId];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      for (const { id, index } of links.get(queue[cursor]) ?? []) {
        edgeIndexes.add(index);
        if (id === nodeId || reached.has(id)) continue;
        reached.add(id);
        queue.push(id);
      }
    }
    return reached;
  };

  return { upstream: walk(origins), downstream: walk(results), edgeIndexes };
}
