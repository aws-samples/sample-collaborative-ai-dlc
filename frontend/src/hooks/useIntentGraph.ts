// Client-side view over the intent knowledge graph (GET .../intents/{id}/graph)
// — the v2 port of v1's useSprintGraph. The graph lives in the query cache under
// qk.intentGraph, so every consumer (workbench popovers, the derived-items
// section, the graph page, a hover prefetch) shares one entry and one
// in-flight request. `invalidateIntentGraph` is the refresh signal —
// IntentContext calls it on the `agent.derived` realtime broadcast, so the
// derived layer updates moments after a stage's derive completes.

import { useCallback, useMemo } from 'react';
import { intentsService, type IntentGraphEdge, type IntentGraphNode } from '@/services/intents';
import { queryClient } from '@/lib/queryClient';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';

interface GraphEntry {
  nodes: IntentGraphNode[];
  edges: IntentGraphEdge[];
}

async function fetchGraph(
  projectId: string,
  intentId: string,
  ctx: { signal: AbortSignal },
): Promise<GraphEntry> {
  const { nodes, edges } = await intentsService.graph(projectId, intentId, ctx);
  // A vertex reached through several relationships is returned once per path;
  // it must not become stacked cards or duplicate neighbors. Unit lanes can
  // author the same artifact id: their heads share one card, and the details
  // panel opens each lane's document.
  return {
    nodes: [...new Map(nodes.map((node) => [node.id, node])).values()],
    edges: [
      ...new Map(
        edges.map((edge) => [JSON.stringify([edge.source, edge.target, edge.label]), edge]),
      ).values(),
    ],
  };
}

/**
 * Query options for one intent graph. Always stale: a rewind, an answer or a
 * stage completion changes the graph without a refresh event, so each mount
 * shows the cached graph at once and reads it again. Concurrent consumers
 * still share one request.
 */
export function intentGraphQuery(projectId: string, intentId: string) {
  return queryOptions({
    queryKey: qk.intentGraph(projectId, intentId),
    queryFn: ({ signal }) => fetchGraph(projectId, intentId, { signal }),
    staleTime: 0,
  });
}

// Mounted consumers share one replacement request; an unobserved graph is
// evicted so the next mount loads instead of showing the obsolete one.
// Safe to call from anywhere (realtime handlers, manual reload buttons).
export function invalidateIntentGraph(projectId: string, intentId: string): void {
  const key = qk.intentGraph(projectId, intentId);
  void queryClient.cancelQueries({ queryKey: key }, { silent: true });
  void queryClient.invalidateQueries({ queryKey: key });
  queryClient.removeQueries({ queryKey: key, type: 'inactive' });
}

// One neighbor of a node — both directions, with the humanizable edge label.
export interface GraphNeighbor {
  id: string;
  type: string;
  label: string;
  edgeLabel: string;
  direction: 'outgoing' | 'incoming';
  graphLayer?: 'derived' | 'implementation';
}

export interface IntentGraphView {
  nodes: IntentGraphNode[];
  edges: IntentGraphEdge[];
  loading: boolean;
  error: string | null;
  /** Neighbors of a node id (empty array for unknown ids). */
  getNeighbors: (id: string) => GraphNeighbor[];
  /** True when this graph actually exposes CodeFile topology (never version-gated). */
  hasCodeTraceability: boolean;
  /** Current derived typed items (graphLayer='derived', excl. units). */
  derivedItems: IntentGraphNode[];
  /** Derived items joined to their source artifact (node.artifactId). */
  itemsByArtifact: Map<string, IntentGraphNode[]>;
  reload: () => void;
}

const EMPTY: GraphEntry = { nodes: [], edges: [] };

export function useIntentGraph(projectId: string, intentId: string): IntentGraphView {
  const query = useQuery({
    ...intentGraphQuery(projectId, intentId),
    enabled: Boolean(projectId && intentId),
  });
  const { nodes, edges } = query.data ?? EMPTY;
  const loading = query.data === undefined && !query.error;
  const error = query.error ? 'Failed to load knowledge graph' : null;

  // Adjacency index: edges under BOTH endpoints, nodes by id.
  const { nodeIndex, edgesByNode } = useMemo(() => {
    const nodeIdx = new Map<string, IntentGraphNode>(nodes.map((n) => [n.id, n]));
    const byNode = new Map<string, IntentGraphEdge[]>();
    for (const e of edges) {
      for (const end of [e.source, e.target]) {
        if (!byNode.has(end)) byNode.set(end, []);
        byNode.get(end)!.push(e);
      }
    }
    return { nodeIndex: nodeIdx, edgesByNode: byNode };
  }, [nodes, edges]);

  const getNeighbors = useCallback(
    (id: string): GraphNeighbor[] => {
      const out: GraphNeighbor[] = [];
      for (const e of edgesByNode.get(id) ?? []) {
        const neighborId = e.source === id ? e.target : e.source;
        // Self-loops would duplicate under both endpoints.
        if (neighborId === id) continue;
        const node = nodeIndex.get(neighborId);
        if (!node) continue;
        out.push({
          id: node.id,
          type: node.type,
          label: node.label,
          edgeLabel: e.label,
          direction: e.source === id ? 'outgoing' : 'incoming',
          ...(node.graphLayer ? { graphLayer: node.graphLayer } : {}),
        });
      }
      return out;
    },
    [nodeIndex, edgesByNode],
  );

  const hasCodeTraceability = useMemo(() => nodes.some((n) => n.type === 'CodeFile'), [nodes]);

  const derivedItems = useMemo(
    () => nodes.filter((n) => n.graphLayer === 'derived' && n.type !== 'UnitOfWork'),
    [nodes],
  );

  const itemsByArtifact = useMemo(() => {
    const map = new Map<string, IntentGraphNode[]>();
    for (const item of derivedItems) {
      if (!item.artifactId) continue;
      if (!map.has(item.artifactId)) map.set(item.artifactId, []);
      map.get(item.artifactId)!.push(item);
    }
    return map;
  }, [derivedItems]);

  const reload = useCallback(() => {
    invalidateIntentGraph(projectId, intentId);
  }, [projectId, intentId]);

  return {
    nodes,
    edges,
    loading,
    error,
    getNeighbors,
    hasCodeTraceability,
    derivedItems,
    itemsByArtifact,
    reload,
  };
}
