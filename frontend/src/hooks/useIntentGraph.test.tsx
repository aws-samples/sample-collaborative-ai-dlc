import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@/test/query';

vi.mock('../services/intents', () => ({
  intentsService: { graph: vi.fn() },
}));

import { intentsService, type IntentKnowledgeGraph } from '../services/intents';
import { useIntentGraph, invalidateIntentGraph } from './useIntentGraph';
import { queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';
import { bindUserCache, endUserCache } from '../lib/persistentCache';

const graphMock = vi.mocked(intentsService.graph);

const GRAPH: IntentKnowledgeGraph = {
  nodes: [
    { id: 'intent-1', type: 'Intent', label: 'Improve dashboard' },
    { id: 'art-stories', type: 'Artifact', label: 'Stories', artifactType: 'stories' },
    { id: 'art-reqs', type: 'Artifact', label: 'Requirements', artifactType: 'requirements' },
    {
      id: 'story:intent-1:s-login',
      type: 'Story',
      label: 'Login',
      graphLayer: 'derived',
      slug: 's-login',
      artifactId: 'art-stories',
    },
    {
      id: 'requirement:intent-1:req-auth',
      type: 'Requirement',
      label: 'Auth',
      graphLayer: 'derived',
      slug: 'req-auth',
      artifactId: 'art-reqs',
    },
    {
      id: 'unit:intent-1:u-auth',
      type: 'UnitOfWork',
      label: 'u-auth',
      graphLayer: 'derived',
      slug: 'u-auth',
    },
  ],
  edges: [
    { source: 'intent-1', target: 'art-stories', label: 'CONTAINS' },
    { source: 'art-stories', target: 'story:intent-1:s-login', label: 'HAS_ITEM' },
    {
      source: 'story:intent-1:s-login',
      target: 'requirement:intent-1:req-auth',
      label: 'COVERS',
    },
  ],
};

// Unique ids per test so the module-level cache never bleeds between tests.
let seq = 0;
const freshIds = () => {
  seq += 1;
  return { projectId: `p-${seq}`, intentId: `i-${seq}` };
};

beforeEach(() => {
  graphMock.mockReset();
  graphMock.mockResolvedValue(GRAPH);
});

describe('useIntentGraph', () => {
  it('fetches once and exposes neighbors in both directions', async () => {
    const { projectId, intentId } = freshIds();
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));

    const storyNeighbors = result.current.getNeighbors('story:intent-1:s-login');
    expect(storyNeighbors).toEqual([
      expect.objectContaining({
        id: 'art-stories',
        type: 'Artifact',
        edgeLabel: 'HAS_ITEM',
        direction: 'incoming',
      }),
      expect.objectContaining({
        id: 'requirement:intent-1:req-auth',
        type: 'Requirement',
        edgeLabel: 'COVERS',
        direction: 'outgoing',
        graphLayer: 'derived',
      }),
    ]);
    expect(result.current.getNeighbors('nope')).toEqual([]);
    expect(graphMock).toHaveBeenCalledTimes(1);
  });

  it('presents a repeated projection as one record and one relationship', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      nodes: [...GRAPH.nodes, GRAPH.nodes[0]],
      edges: [...GRAPH.edges, GRAPH.edges[0]],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.nodes).toHaveLength(GRAPH.nodes.length);
    expect(result.current.edges).toHaveLength(GRAPH.edges.length);
  });

  it('keeps one node and the recorded edges when unit lanes author the same artifact id', async () => {
    const { projectId, intentId } = freshIds();
    const lane = (stageInstanceId: string) => ({
      id: 'functional-design',
      type: 'Artifact',
      label: 'Functional design',
      createdByStageInstanceId: stageInstanceId,
    });
    const contains = { source: 'intent-1', target: 'functional-design', label: 'CONTAINS' };
    graphMock.mockResolvedValue({
      nodes: [GRAPH.nodes[0], lane('si-a'), lane('si-b')],
      edges: [contains, contains],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.nodes.map((node) => node.id)).toEqual(['intent-1', 'functional-design']);
    expect(result.current.edges).toEqual([contains]);
    expect(result.current.getNeighbors('intent-1')).toEqual([
      {
        id: 'functional-design',
        type: 'Artifact',
        label: 'Functional design',
        edgeLabel: 'CONTAINS',
        direction: 'outgoing',
      },
    ]);
  });

  it('dedupes concurrent consumers into one network fetch (in-flight sharing)', async () => {
    const { projectId, intentId } = freshIds();
    const a = renderHook(() => useIntentGraph(projectId, intentId));
    const b = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(a.result.current.loading).toBe(false));
    await waitFor(() => expect(b.result.current.loading).toBe(false));
    expect(graphMock).toHaveBeenCalledTimes(1);
    expect(b.result.current.nodes).toHaveLength(6);
  });

  it('joins derived items to their source artifact and excludes units from derivedItems', async () => {
    const { projectId, intentId } = freshIds();
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.derivedItems.map((i) => i.id)).toEqual([
      'story:intent-1:s-login',
      'requirement:intent-1:req-auth',
    ]);
    expect(result.current.itemsByArtifact.get('art-stories')?.map((i) => i.slug)).toEqual([
      's-login',
    ]);
    expect(result.current.itemsByArtifact.has('unit:intent-1:u-auth')).toBe(false);
  });

  it('detects CodeFile capability from graph data and preserves implementation neighbors', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      nodes: [
        ...GRAPH.nodes,
        {
          id: 'codefile:abc',
          type: 'CodeFile',
          label: 'src/auth.ts',
          graphLayer: 'implementation',
        },
      ],
      edges: [
        ...GRAPH.edges,
        {
          source: 'unit:intent-1:u-auth',
          target: 'codefile:abc',
          label: 'IMPLEMENTED_BY',
        },
      ],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.hasCodeTraceability).toBe(true);
    expect(result.current.getNeighbors('unit:intent-1:u-auth')).toContainEqual(
      expect.objectContaining({
        id: 'codefile:abc',
        edgeLabel: 'IMPLEMENTED_BY',
        graphLayer: 'implementation',
      }),
    );
    expect(result.current.derivedItems.some((item) => item.type === 'CodeFile')).toBe(false);
  });

  it('invalidateIntentGraph triggers a refetch (the agent.derived realtime path)', async () => {
    const { projectId, intentId } = freshIds();
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(graphMock).toHaveBeenCalledTimes(1);

    graphMock.mockResolvedValue({
      nodes: [...GRAPH.nodes, { id: 'art-new', type: 'Artifact', label: 'New' }],
      edges: GRAPH.edges,
    });
    act(() => invalidateIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.nodes).toHaveLength(7));
    expect(graphMock).toHaveBeenCalledTimes(2);
  });

  it('uses the fresh graph on return, and never shows the previous intent after a denied read', async () => {
    const first = freshIds();
    const second = freshIds();
    const { result, rerender } = renderHook(
      ({ projectId, intentId }) => useIntentGraph(projectId, intentId),
      { initialProps: first },
    );
    await waitFor(() => expect(result.current.nodes).toHaveLength(6));
    graphMock.mockRejectedValueOnce(new Error('Denied'));
    rerender(second);
    expect(result.current.nodes).toEqual([]);
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.nodes).toEqual([]);
    rerender(first);
    expect(result.current.nodes).toHaveLength(6);
    await waitFor(() => expect(graphMock).toHaveBeenCalledTimes(3));
    expect(result.current.nodes).toHaveLength(6);
  });

  it('a late response cannot overwrite a newer realtime invalidation', async () => {
    const { projectId, intentId } = freshIds();
    let settle!: (value: typeof GRAPH) => void;
    graphMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const hook = renderHook(() => useIntentGraph(projectId, intentId));
    act(() => invalidateIntentGraph(projectId, intentId));
    await waitFor(() => expect(hook.result.current.nodes).toHaveLength(6));
    await act(async () => settle({ nodes: [], edges: [] }));
    hook.unmount();
    const next = renderHook(() => useIntentGraph(projectId, intentId));
    expect(next.result.current.nodes).toHaveLength(6);
    await waitFor(() => expect(graphMock).toHaveBeenCalledTimes(3));
  });

  it('stores the graph in queryCache under qk.intentGraph', async () => {
    const { projectId, intentId } = freshIds();
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const snapshot = queryClient.getQueryState<{ nodes: unknown[] }>(
      qk.intentGraph(projectId, intentId),
    );
    expect(snapshot?.data?.nodes).toHaveLength(6);
  });

  it('invalidating an unmounted graph evicts it, so the next mount loads fresh', async () => {
    const { projectId, intentId } = freshIds();
    const first = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(first.result.current.nodes).toHaveLength(6));
    first.unmount();

    invalidateIntentGraph(projectId, intentId);
    expect(queryClient.getQueryState(qk.intentGraph(projectId, intentId))?.data).toBeUndefined();

    graphMock.mockResolvedValue({ nodes: [GRAPH.nodes[0]], edges: [] });
    const next = renderHook(() => useIntentGraph(projectId, intentId));
    expect(next.result.current.loading).toBe(true);
    expect(next.result.current.nodes).toEqual([]);
    await waitFor(() => expect(next.result.current.nodes).toHaveLength(1));
    expect(graphMock).toHaveBeenCalledTimes(2);
  });

  it('drops the graph at sign-out, so the next session reads it again', async () => {
    const { projectId, intentId } = freshIds();
    const first = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(first.result.current.nodes).toHaveLength(6));
    first.unmount();

    endUserCache('logout');
    bindUserCache('graph-test');
    const next = renderHook(() => useIntentGraph(projectId, intentId));
    expect(next.result.current.loading).toBe(true);
    expect(next.result.current.nodes).toEqual([]);
    await waitFor(() => expect(next.result.current.nodes).toHaveLength(6));
    expect(graphMock).toHaveBeenCalledTimes(2);
  });

  it('shows the cached graph on a remount and replaces it with the current one', async () => {
    const { projectId, intentId } = freshIds();
    const work = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(work.result.current.nodes).toHaveLength(6));
    work.unmount();

    // A rewind supersedes the documents; no refresh event has arrived.
    graphMock.mockResolvedValue({ nodes: [GRAPH.nodes[0]], edges: [] });
    const graphPage = renderHook(() => useIntentGraph(projectId, intentId));
    expect(graphPage.result.current.nodes).toHaveLength(6);
    await waitFor(() => expect(graphPage.result.current.nodes).toHaveLength(1));
    expect(graphMock).toHaveBeenCalledTimes(2);
  });

  it('reports an error without breaking the view contract', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('Failed to load knowledge graph');
    expect(result.current.nodes).toEqual([]);
    expect(result.current.getNeighbors('x')).toEqual([]);
  });
});
