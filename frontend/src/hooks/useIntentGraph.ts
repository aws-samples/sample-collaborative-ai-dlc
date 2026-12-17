// Client-side view over the intent knowledge graph (GET .../intents/{id}/graph)
// — the v2 port of v1's useSprintGraph. One module-level SWR cache is shared
// by every consumer (workbench popovers, the derived-items section, and the
// graph page), with in-flight dedup so a page full of artifact cards causes
// exactly one network fetch. `invalidateIntentGraph` is the refresh signal —
// IntentContext calls it on the `agent.derived` realtime broadcast, so the
// derived layer updates moments after a stage's derive completes.

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  intentsService,
  type IntentGraphEdge,
  type IntentGraphNode,
  type IntentKnowledgeGraph,
} from '@/services/intents';
import { ApiError } from '@/services/api';
import { onUserCacheBound, onUserCacheEnded } from '@/lib/persistentCache';

const CACHE_MAX = 20;

type GraphEntry = IntentKnowledgeGraph;

const cache = new Map<string, GraphEntry>();
const versions = new Map<string, number>();
const inflight = new Map<string, { version: number; promise: Promise<GraphEntry> }>();
const listeners = new Set<() => void>();
let cacheGeneration = 0;
let sessionOpen = true;

const cacheKey = (projectId: string, intentId: string, generation = cacheGeneration) =>
  `${generation}:${projectId}#${intentId}`;

onUserCacheEnded(() => {
  sessionOpen = false;
  cacheGeneration++;
  cache.clear();
  versions.clear();
  inflight.clear();
  listeners.forEach((listener) => listener());
});
onUserCacheBound(() => {
  if (sessionOpen) return;
  sessionOpen = true;
  cacheGeneration++;
  listeners.forEach((listener) => listener());
});

function trimCache() {
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value!;
    cache.delete(oldest);
  }
}

// Bump the version for one intent's graph — every mounted hook refetches.
// Safe to call from anywhere (realtime handlers, manual reload buttons).
export function invalidateIntentGraph(projectId: string, intentId: string): void {
  const k = cacheKey(projectId, intentId);
  versions.set(k, (versions.get(k) ?? 0) + 1);
  listeners.forEach((l) => l());
}

function fetchGraph(projectId: string, intentId: string): Promise<GraphEntry> {
  const generation = cacheGeneration;
  const k = cacheKey(projectId, intentId);
  const version = versions.get(k) ?? 0;
  const pending = inflight.get(k);
  if (pending?.version === version) return pending.promise;
  const p = intentsService
    .graph(projectId, intentId)
    .then((graph) => {
      if (generation === cacheGeneration && (versions.get(k) ?? 0) === version) {
        cache.set(k, graph);
        trimCache();
      }
      return graph;
    })
    .catch((error: unknown) => {
      if (generation === cacheGeneration && (versions.get(k) ?? 0) === version) cache.delete(k);
      throw error;
    })
    .finally(() => {
      if (inflight.get(k)?.promise === p) inflight.delete(k);
    });
  inflight.set(k, { version, promise: p });
  return p;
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
  scopeNote?: string | null;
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
const unavailableDomainLabels = {
  'artifact-influence': 'artifact influence links',
  'code-files': 'code files',
  'pull-requests': 'pull requests',
};
const graphWarningLabels = {
  'ambiguous-delivery':
    'Recorded delivery references are ambiguous; no pull request is selected for those repositories.',
  'unresolved-code-evidence': 'Some declared file references were unresolved when recorded.',
  'stale-code-evidence': 'Some saved file references point to older artifact or unit revisions.',
  'stale-influence-evidence': 'Some recorded input links refer to older revisions.',
};

function graphScopeNote(graph: GraphEntry | null): string | null {
  if (graph?.scope === 'stored-knowledge') {
    const base =
      graph.unavailableDomains?.length === 0
        ? 'Recorded knowledge graph. Live provider status is not checked here.'
        : `Partial graph: ${graph.unavailableDomains?.map((domain) => unavailableDomainLabels[domain] ?? domain).join(', ') || 'additional knowledge domains'} are not yet available on this platform.`;
    return [
      base,
      ...(graph.warnings ?? []).map((warning) => graphWarningLabels[warning] ?? warning),
    ].join(' ');
  }
  switch (graph?.scope) {
    case 'artifacts-units-project-knowledge-and-discussions':
      return 'Partial graph: artifacts, typed items, promoted units, project knowledge and discussions. Questions, steering, code files and pull requests are not yet available on this platform.';
    case 'artifacts-units-and-project-knowledge':
      return 'Partial graph: artifacts, typed items, promoted units and project knowledge. Questions, steering, discussions, code files and pull requests are not yet available on this platform.';
    case 'artifacts-and-units':
      return 'Partial graph: artifacts, typed items and promoted units only. Other knowledge domains are not yet available on this platform.';
    default:
      return null;
  }
}

export function useIntentGraph(projectId: string, intentId: string): IntentGraphView {
  const [generation, setGeneration] = useState(cacheGeneration);
  const k = cacheKey(projectId, intentId, generation);
  const [entry, setEntry] = useState<{ key: string; graph: GraphEntry | null }>(() => ({
    key: k,
    graph: cache.get(k) ?? null,
  }));
  const [loading, setLoading] = useState(() => !cache.get(k));
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(() => versions.get(k) ?? 0);

  // Subscribe to invalidations (version bumps re-run the fetch effect).
  useEffect(() => {
    const listener = () => {
      setVersion(versions.get(k) ?? 0);
      setGeneration(cacheGeneration);
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [k]);

  useEffect(() => {
    if (!projectId || !intentId || !sessionOpen) {
      setEntry({ key: k, graph: null });
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    const hit = cache.get(k);
    setEntry({ key: k, graph: hit ?? null });
    if (hit) {
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);
    fetchGraph(projectId, intentId)
      .then((fresh) => {
        if (!cancelled) setEntry({ key: k, graph: fresh });
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setEntry({ key: k, graph: null });
          setError(
            failure instanceof ApiError && failure.body?.code === 'DERIVATION_REQUIRED'
              ? 'The knowledge graph needs rebuilding for the latest artifact revision. Previous derived items are not shown.'
              : 'Failed to load knowledge graph',
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [k, projectId, intentId, version]);

  const graph = entry.key === k ? entry.graph : null;
  const { nodes, edges } = graph ?? EMPTY;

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
    loading: entry.key === k ? loading : Boolean(projectId && intentId),
    error: entry.key === k ? error : null,
    scopeNote: graphScopeNote(graph),
    getNeighbors,
    hasCodeTraceability,
    derivedItems,
    itemsByArtifact,
    reload,
  };
}
