import { type GraphEdge } from '@/services/sprintGraph';
import { NODE_H, NODE_W, repelNodesFromEdges, type LayoutNode } from './graphTypes';
import { relationKind } from './graphRelations';

// ---------------------------------------------------------------------------
// Force layout for maps small enough to read card by card. Runs to rest before
// the first paint, so the map never jitters on screen.
// ---------------------------------------------------------------------------

export const FORCE_ITERATIONS = 300;
/** Edge clearance is O(edges × nodes): only once the springs have shaped the map. */
const EDGE_REPEL_ITERATIONS = 50;
// Pull toward the center: strong enough that a dozen cards fit a laptop canvas
// at the readable scale, weak enough that springs still shape the map. The
// canvas is wider than it is tall, and so are the cards: the map spreads
// sideways more easily than up and down.
const GRAVITY_X = 0.0034;
const GRAVITY_Y = 0.0062;
const REPULSION = 10000;
const DAMPING = 0.87;
/** Rest length of a relation between two well-connected records. */
const SPRING_LENGTH = 210;
/** Rest length of the relation that ties a record with one link to its only neighbor. */
const LEAF_SPRING_LENGTH = 170;
const SPRING_STRENGTH = 0.011;
// The record the map is about contains every other record. That membership
// holds the map together; it must not pull every record to the same distance
// from the center, or the items of a document could not gather around it.
const MEMBERSHIP_SPRING_LENGTH = 260;
const MEMBERSHIP_SPRING_STRENGTH = 0.0035;
/** Rest length of the relation between a document and one of its items. */
const PART_SPRING_LENGTH = 150;
const PART_SPRING_STRENGTH = 0.02;
// Cards are rectangles, not points: two cards closer than this are pushed
// apart along the axis they overlap least on, while the forces still act.
const CARD_GAP_X = NODE_W + 28;
const CARD_GAP_Y = NODE_H + 22;
const CARD_PUSH = 0.06;

/**
 * Move `nodes` (in place) to a settled force layout: every pair repels, every
 * relation is a spring, and cards are pushed off each other and off the
 * relations they do not belong to (the caller's overlap pass settles what
 * little is left). A record with a single link stays close to
 * its neighbor, so the items of a document gather around it instead of
 * spreading across the map. The record the map is about (`rootId`) holds the
 * center: the others arrange themselves around it.
 */
export function settleForceLayout(
  nodes: LayoutNode[],
  edges: readonly GraphEdge[],
  { rootId, iterations = FORCE_ITERATIONS }: { rootId?: string; iterations?: number } = {},
): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const root = rootId ? byId.get(rootId) : undefined;
  if (root && !root.pinned) {
    root.x = 0;
    root.y = 0;
    root.vx = 0;
    root.vy = 0;
  }
  const held = (node: LayoutNode) => node.pinned || node === root;
  const degree = new Map<string, number>();
  const springs: Array<{ s: LayoutNode; t: LayoutNode; length: number; strength: number }> = [];
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target) || edge.source === edge.target) continue;
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  for (const edge of edges) {
    const s = byId.get(edge.source);
    const t = byId.get(edge.target);
    if (!s || !t || s === t) continue;
    const leaf = Math.min(degree.get(s.id) ?? 1, degree.get(t.id) ?? 1) <= 1;
    const structure = relationKind(edge.label) === 'structure';
    const [length, strength] = leaf
      ? [LEAF_SPRING_LENGTH, SPRING_STRENGTH * 2]
      : !structure
        ? [SPRING_LENGTH, SPRING_STRENGTH]
        : s === root || t === root
          ? [MEMBERSHIP_SPRING_LENGTH, MEMBERSHIP_SPRING_STRENGTH]
          : [PART_SPRING_LENGTH, PART_SPRING_STRENGTH];
    springs.push({ s, t, length, strength });
  }

  for (let iteration = 0; iteration < iterations; iteration++) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
        const force = REPULSION / (dist * dist);
        let fx = (dx / dist) * force;
        let fy = (dy / dist) * force;
        const overlapX = CARD_GAP_X - Math.abs(dx);
        const overlapY = CARD_GAP_Y - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          if (overlapX / CARD_GAP_X < overlapY / CARD_GAP_Y) {
            fx += (dx >= 0 ? 1 : -1) * overlapX * CARD_PUSH;
          } else {
            fy += (dy >= 0 ? 1 : -1) * overlapY * CARD_PUSH;
          }
        }
        if (!held(a)) {
          a.vx -= fx;
          a.vy -= fy;
        }
        if (!held(b)) {
          b.vx += fx;
          b.vy += fy;
        }
      }
    }
    for (const { s, t, length, strength } of springs) {
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
      const force = (dist - length) * strength;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      if (!held(s)) {
        s.vx += fx;
        s.vy += fy;
      }
      if (!held(t)) {
        t.vx -= fx;
        t.vy -= fy;
      }
    }
    if (iteration >= iterations - EDGE_REPEL_ITERATIONS) repelNodesFromEdges(nodes, edges);
    for (const node of nodes) {
      if (held(node)) {
        // The pass that clears relations may have nudged it: it stays put.
        if (node === root && !node.pinned) {
          node.x = 0;
          node.y = 0;
        }
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      node.vx -= node.x * GRAVITY_X;
      node.vy -= node.y * GRAVITY_Y;
      node.vx *= DAMPING;
      node.vy *= DAMPING;
      node.x += node.vx;
      node.y += node.vy;
    }
  }
}
