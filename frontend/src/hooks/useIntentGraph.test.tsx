import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

vi.mock('../services/intents', () => ({
  intentsService: { graph: vi.fn() },
}));
const lifecycle = vi.hoisted(() => ({
  ended: new Set<() => void>(),
  bound: new Set<() => void>(),
}));
vi.mock('../lib/persistentCache', () => ({
  onUserCacheEnded: (callback: () => void) => {
    lifecycle.ended.add(callback);
    return () => lifecycle.ended.delete(callback);
  },
  onUserCacheBound: (callback: () => void) => {
    lifecycle.bound.add(callback);
    return () => lifecycle.bound.delete(callback);
  },
}));

import { intentsService, type IntentKnowledgeGraph } from '../services/intents';
import { useIntentGraph, invalidateIntentGraph } from './useIntentGraph';
import { ApiError } from '../services/api';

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
  act(() => lifecycle.bound.forEach((callback) => callback()));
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

  it('reports an error without breaking the view contract', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('Failed to load knowledge graph');
    expect(result.current.nodes).toEqual([]);
    expect(result.current.getNeighbors('x')).toEqual([]);
  });

  it('removes stale derived items when the current canonical revision needs rebuilding', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({ ...GRAPH, scope: 'artifacts-and-units' });
    const view = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(view.result.current.nodes).toHaveLength(6));
    expect(view.result.current.scopeNote).toContain('Partial graph');
    graphMock.mockRejectedValue(
      new ApiError(409, 'Rebuild required', { code: 'DERIVATION_REQUIRED' }),
    );
    act(() => invalidateIntentGraph(projectId, intentId));
    await waitFor(() => expect(view.result.current.error).toContain('needs rebuilding'));
    expect(view.result.current.derivedItems).toEqual([]);
    expect(view.result.current.nodes).toEqual([]);
    view.unmount();
    const remounted = renderHook(() => useIntentGraph(projectId, intentId));
    expect(remounted.result.current.nodes).toEqual([]);
    await waitFor(() => expect(remounted.result.current.loading).toBe(false));
  });

  it('retains the partial-graph notice when project knowledge becomes available', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      ...GRAPH,
      scope: 'artifacts-units-and-project-knowledge',
      nodes: [...GRAPH.nodes, { id: 'learning', type: 'LearningRule', label: 'Project rule' }],
      edges: [...GRAPH.edges, { source: 'learning', target: GRAPH.nodes[0].id, label: 'INFORMS' }],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.scopeNote).toContain('project knowledge');
    expect(result.current.scopeNote).toContain(
      'code files and pull requests are not yet available',
    );
    expect(result.current.getNeighbors('learning')[0].edgeLabel).toBe('INFORMS');
    expect(result.current.hasCodeTraceability).toBe(false);
  });

  it('includes discussion relationships while identifying the graph domains that remain unavailable', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      ...GRAPH,
      scope: 'artifacts-units-project-knowledge-and-discussions',
      nodes: [...GRAPH.nodes, { id: 'thread', type: 'Discussion', label: 'Review the plan' }],
      edges: [...GRAPH.edges, { source: 'thread', target: GRAPH.nodes[0].id, label: 'DISCUSSES' }],
    });

    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.scopeNote).toContain('project knowledge and discussions');
    expect(result.current.scopeNote).toContain('Questions, steering, code files and pull requests');
    expect(result.current.getNeighbors('thread')[0].edgeLabel).toBe('DISCUSSES');
  });

  it('uses explicit unavailable domains as stored question and steering projections become available', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      ...GRAPH,
      scope: 'stored-knowledge',
      unavailableDomains: ['artifact-influence', 'code-files', 'pull-requests'],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.scopeNote).toContain(
      'artifact influence links, code files, pull requests',
    );
    expect(result.current.scopeNote).not.toContain('Questions');
    expect(result.current.scopeNote).not.toContain('steering');
  });

  it('keeps ambiguous recorded delivery visible as a warning without hiding the rest of the graph', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      ...GRAPH,
      scope: 'stored-knowledge',
      unavailableDomains: ['artifact-influence', 'code-files'],
      warnings: ['ambiguous-delivery'],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.nodes).toEqual(GRAPH.nodes);
    expect(result.current.error).toBeNull();
    expect(result.current.scopeNote).toContain('Recorded delivery references are ambiguous');
    expect(result.current.scopeNote).not.toContain('pull requests are not yet available');
  });

  it('distinguishes captured file evidence from current references rather than claiming all links are up to date', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      ...GRAPH,
      scope: 'stored-knowledge',
      unavailableDomains: ['artifact-influence'],
      warnings: ['unresolved-code-evidence', 'stale-code-evidence'],
      nodes: [
        ...GRAPH.nodes,
        { id: 'file', type: 'CodeFile', label: 'src/app.ts', graphLayer: 'implementation' },
      ],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.hasCodeTraceability).toBe(true);
    expect(result.current.scopeNote).toContain('file references were unresolved');
    expect(result.current.scopeNote).toContain('older artifact or unit revisions');
    expect(result.current.derivedItems.some((node) => node.type === 'CodeFile')).toBe(false);
  });

  it('labels supported stored topology as recorded evidence, with stale influence warnings rather than live claims', async () => {
    const { projectId, intentId } = freshIds();
    graphMock.mockResolvedValue({
      ...GRAPH,
      scope: 'stored-knowledge',
      unavailableDomains: [],
      warnings: ['stale-influence-evidence'],
    });
    const { result } = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.scopeNote).toContain('Recorded knowledge graph');
    expect(result.current.scopeNote).toContain('Live provider status is not checked');
    expect(result.current.scopeNote).toContain('recorded input links refer to older revisions');
    expect(result.current.scopeNote).not.toContain('not yet available');
  });

  it('does not reuse an in-flight response from before an invalidation', async () => {
    const { projectId, intentId } = freshIds();
    let release!: (value: IntentKnowledgeGraph) => void;
    graphMock.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const view = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(graphMock).toHaveBeenCalledTimes(1));
    graphMock.mockResolvedValue({ nodes: [], edges: [] });
    act(() => invalidateIntentGraph(projectId, intentId));
    await waitFor(() => expect(graphMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    await act(async () => release(GRAPH));
    expect(view.result.current.nodes).toEqual([]);
    const remounted = renderHook(() => useIntentGraph(projectId, intentId));
    expect(remounted.result.current.nodes).toEqual([]);
    await waitFor(() => expect(remounted.result.current.loading).toBe(false));
  });

  it('does not retain another scope while its new graph is loading', async () => {
    const initial = freshIds();
    const next = freshIds();
    const view = renderHook(({ projectId, intentId }) => useIntentGraph(projectId, intentId), {
      initialProps: initial,
    });
    await waitFor(() => expect(view.result.current.nodes).toHaveLength(6));
    let release!: (value: IntentKnowledgeGraph) => void;
    graphMock.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    view.rerender(next);
    expect(view.result.current.nodes).toEqual([]);
    expect(view.result.current.loading).toBe(true);
    await act(async () => release({ nodes: [], edges: [] }));
  });

  it('discards cached and pending graph data when the authenticated session ends', async () => {
    const { projectId, intentId } = freshIds();
    const view = renderHook(() => useIntentGraph(projectId, intentId));
    await waitFor(() => expect(view.result.current.nodes).toHaveLength(6));
    let release!: (value: IntentKnowledgeGraph) => void;
    graphMock.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    act(() => invalidateIntentGraph(projectId, intentId));
    await waitFor(() => expect(graphMock).toHaveBeenCalledTimes(2));
    act(() => lifecycle.ended.forEach((callback) => callback()));
    expect(view.result.current.nodes).toEqual([]);
    await act(async () => release(GRAPH));
    expect(view.result.current.nodes).toEqual([]);
    expect(graphMock).toHaveBeenCalledTimes(2);
    graphMock.mockResolvedValue({ nodes: [], edges: [] });
    act(() => lifecycle.bound.forEach((callback) => callback()));
    await waitFor(() => expect(graphMock).toHaveBeenCalledTimes(3));
    expect(view.result.current.nodes).toEqual([]);
  });
});
