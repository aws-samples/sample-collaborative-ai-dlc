import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useGraphPageChrome } from '@/components/graph/GraphPageContext';

const intentMock = vi.fn();
vi.mock('@/contexts/IntentContext', () => ({
  useIntentOptional: () => intentMock(),
}));

const discussionsMock = vi.fn();
vi.mock('@/components/discussion/DiscussionProvider', () => ({
  useDiscussions: () => discussionsMock(),
}));

vi.mock('react-router', () => ({
  useParams: () => ({ projectId: 'p-1', intentId: 'i-1' }),
  Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

const summaryMock = vi.fn();
vi.mock('@/hooks/useProjectsCache', () => ({
  getCachedIntentSummary: (...args: unknown[]) => summaryMock(...args),
}));

const graphMock = vi.fn();
const seenNodeActions: unknown[] = [];
vi.mock('@/hooks/useIntentGraph', () => ({
  useIntentGraph: (...args: unknown[]) => graphMock(...args),
}));

vi.mock('@/components/graph/GraphCanvas', () => ({
  GraphCanvas: ({
    nodes,
    edges,
    focusNodeId,
    headerLeading,
    title,
  }: {
    nodes: { id: string }[];
    edges: { source: string; target: string; label: string }[];
    focusNodeId?: string | null;
    headerLeading: React.ReactNode;
    title?: string;
  }) => {
    const chrome = useGraphPageChrome();
    seenNodeActions.push(chrome?.nodeActions);
    return (
      <div
        data-testid="graph-canvas"
        data-title={title}
        data-node-count={nodes.length}
        data-node-ids={nodes.map((node) => node.id).join(',')}
        data-edge-count={edges.length}
        data-focus-id={focusNodeId ?? ''}
        data-owns-legend={String(chrome?.ownsLegend ?? false)}
      >
        {chrome?.viewControls}
        {headerLeading}
        {chrome?.viewToggles?.map((toggle) => (
          <label key={toggle.id}>
            <input
              type="checkbox"
              checked={toggle.checked}
              onChange={(event) => toggle.onCheckedChange(event.target.checked)}
            />
            {toggle.label}
          </label>
        ))}
        {chrome?.summaryBar}
      </div>
    );
  },
}));

import IntentGraphPage, { buildGraphNodeActions } from './IntentGraphPage';
import { findArtifactByReference } from '@/contexts/artifactContent';
import type { IntentArtifact } from '@/services/intents';

const NODES = [
  { id: 'intent-1', type: 'Intent', label: 'Intent' },
  { id: 'art-1', type: 'Artifact', label: 'Stories', createdByStageInstanceId: 'si-1' },
  { id: 'shared-1', type: 'TeamKnowledge', label: 'Shared tokens' },
  { id: 'rule-1', type: 'LearningRule', label: 'Keep APIs small' },
  { id: 'story-1', type: 'Story', label: 'Login', graphLayer: 'derived' as const },
  { id: 'unit-1', type: 'UnitOfWork', label: 'u-build', graphLayer: 'derived' as const },
  {
    id: 'codefile-1',
    type: 'CodeFile',
    label: 'src/auth.ts',
    graphLayer: 'implementation' as const,
  },
];

const EDGES = [
  { source: 'intent-1', target: 'art-1', label: 'CONTAINS' },
  { source: 'art-1', target: 'story-1', label: 'HAS_ITEM' },
  { source: 'story-1', target: 'unit-1', label: 'DERIVED_FROM' },
  { source: 'shared-1', target: 'intent-1', label: 'INFORMS' },
  { source: 'rule-1', target: 'intent-1', label: 'INFORMS' },
];

beforeEach(() => {
  graphMock.mockReturnValue({
    nodes: NODES,
    edges: EDGES,
    loading: false,
    error: null,
    hasCodeTraceability: true,
    reload: vi.fn(),
  });
  intentMock.mockReturnValue(null);
  discussionsMock.mockReturnValue(null);
  summaryMock.mockReturnValue(undefined);
});

function renderPage() {
  return render(
    <TooltipProvider>
      <IntentGraphPage />
    </TooltipProvider>,
  );
}

function canvas() {
  return screen.getByTestId('graph-canvas');
}

describe('IntentGraphPage when the intent is gone', () => {
  it('shows the shared "no longer exists" state instead of a graph error with Retry', () => {
    intentMock.mockReturnValue({ detail: null, notFound: true, errorStatus: 404 });
    graphMock.mockReturnValue({
      nodes: [],
      edges: [],
      loading: false,
      error: 'Intent not found',
      hasCodeTraceability: false,
      reload: vi.fn(),
    });
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: 'This intent no longer exists' }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByText("Couldn't load the knowledge graph")).toBeNull();
  });
});

describe('IntentGraphPage when the intent cannot be read', () => {
  function deniedGraph() {
    graphMock.mockReturnValue({
      nodes: [],
      edges: [],
      loading: false,
      error: 'Failed to load knowledge graph',
      hasCodeTraceability: false,
      reload: vi.fn(),
    });
  }

  it('shows the intent error with a way back to the space on a refused read, not a graph outage', async () => {
    const intentReload = vi.fn().mockResolvedValue(undefined);
    intentMock.mockReturnValue({
      detail: null,
      error: 'Forbidden',
      errorStatus: 403,
      notFound: false,
      reload: intentReload,
    });
    deniedGraph();
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: "Couldn't load this intent" }),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to space' })).toHaveAttribute(
      'href',
      '/space/p-1',
    );
    expect(screen.queryByText("Couldn't load the knowledge graph")).toBeNull();
    expect(screen.queryByTestId('graph-canvas')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(intentReload).toHaveBeenCalledOnce();
  });

  it('keeps a readable graph when a detail refresh is refused after the intent loaded', () => {
    intentMock.mockReturnValue({
      detail: { intent: { title: 'Checkout' }, artifacts: [] },
      error: 'Not authenticated',
      errorStatus: 401,
      notFound: false,
      reload: vi.fn(),
    });
    renderPage();
    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1');
    expect(screen.queryByText("Couldn't load this intent")).toBeNull();
  });

  it('shows the intent error when the intent read failed and nothing was loaded', () => {
    intentMock.mockReturnValue({
      detail: null,
      error: 'Failed to load intent',
      errorStatus: 500,
      notFound: false,
      reload: vi.fn(),
    });
    deniedGraph();
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: "Couldn't load this intent" }),
    ).toBeVisible();
  });
});

describe('IntentGraphPage focused graph', () => {
  it('defaults to intent-owned documents and omits shared availability links', () => {
    renderPage();

    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1');
    expect(canvas()).toHaveAttribute('data-edge-count', '1');
    expect(screen.getByRole('radio', { name: /focus/i })).toBeChecked();
  });

  it('summarises the inventory, shows the legend by default and says how many are hidden', () => {
    renderPage();

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Knowledge graph/);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    const summary = screen.getByRole('status', { name: 'Graph summary' });
    expect(summary).toHaveTextContent('Showing 2 of 7 records');
    const legend = screen.getByRole('group', { name: 'Record types' });
    expect(within(legend).getByRole('button', { name: 'Artifact' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(within(legend).getByRole('button', { name: 'Team Knowledge' })).toBeInTheDocument();
    expect(canvas()).toHaveAttribute('data-owns-legend', 'true');
    expect(screen.getByRole('button', { name: 'Show all records' })).toBeInTheDocument();
  });

  it('bounds a hub star and progressively exposes its complete work inventory', async () => {
    const user = userEvent.setup();
    const manyArtifacts = Array.from({ length: 180 }, (_, index) => ({
      id: `artifact-${index}`,
      type: 'Artifact',
      label: `Artifact ${index}`,
    }));
    graphMock.mockReturnValue({
      nodes: [{ id: 'intent-root', type: 'Intent', label: 'Intent' }, ...manyArtifacts],
      edges: manyArtifacts.map((node) => ({
        source: 'intent-root',
        target: node.id,
        label: 'CONTAINS',
      })),
      loading: false,
      error: null,
      hasCodeTraceability: false,
    });

    renderPage();
    expect(canvas()).toHaveAttribute('data-node-count', '8');
    expect(screen.getByRole('status', { name: 'Graph summary' })).toHaveTextContent(
      'Showing 8 of 181 records',
    );

    await user.click(screen.getByRole('button', { name: 'Show 12 more' }));
    expect(canvas()).toHaveAttribute('data-node-count', '20');
    expect(screen.getByRole('button', { name: 'Show 12 more' })).toBeInTheDocument();
  });

  it('filters the focused view by record type from the legend chips', async () => {
    const user = userEvent.setup();
    renderPage();

    const legend = screen.getByRole('group', { name: 'Record types' });
    await user.click(within(legend).getByRole('button', { name: 'Artifact' }));
    expect(within(legend).getByRole('button', { name: 'Artifact' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(canvas()).toHaveAttribute('data-node-ids', 'art-1');

    await user.click(screen.getByRole('button', { name: 'Show all types' }));
    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1');
  });

  it('searches all scopes, reveals a shared node, preserves focus context, and backs out', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.type(
      screen.getByRole('combobox', { name: 'Search complete graph inventory' }),
      'shared tokens',
    );
    const sharedOption = screen.getByRole('option', {
      name: /shared tokens.*team knowledge.*shared · available/i,
    });
    await user.click(sharedOption);

    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1,shared-1');
    expect(canvas()).toHaveAttribute('data-edge-count', '1');
    expect(canvas()).toHaveAttribute('data-focus-id', 'shared-1');
    expect(screen.getByRole('button', { name: /back to focus/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /back to focus/i }));
    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1');
    expect(canvas()).toHaveAttribute('data-focus-id', '');
  });

  it('lists search results as options outside the tab order, tagging only shared and derived records', async () => {
    const user = userEvent.setup();
    renderPage();

    const search = screen.getByRole('combobox', { name: 'Search complete graph inventory' });
    await user.type(search, 's');
    const listbox = screen.getByRole('listbox', { name: 'Complete graph inventory results' });
    expect(search).toHaveAttribute('aria-expanded', 'true');
    expect(search).toHaveAttribute('aria-controls', listbox.id);
    const options = within(listbox).getAllByRole('option');
    expect([...listbox.children]).toEqual(options);
    expect(options.every((option) => option.tabIndex === -1)).toBe(true);
    expect(within(listbox).getByRole('option', { name: /^Stories\s*Artifact$/ })).toBeVisible();
    expect(
      within(listbox).getByRole('option', { name: /Shared tokens.*shared · available/i }),
    ).toBeVisible();
    expect(screen.queryByText('Intent record')).toBeNull();
    expect(screen.queryByText(/matching record/)).toBeNull();
    expect(screen.queryByText(/refine/i)).toBeNull();

    await user.clear(search);
    await user.type(search, 'no such record');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(search).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('No matching records')).toBeVisible();
  });

  it('asks to refine the search only when more records match than it lists', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 12 }, (_, index) => ({
      id: `artifact-${index}`,
      type: 'Artifact',
      label: `Artifact ${index}`,
    }));
    graphMock.mockReturnValue({
      nodes: [{ id: 'intent-root', type: 'Intent', label: 'Intent' }, ...many],
      edges: [],
      loading: false,
      error: null,
      hasCodeTraceability: false,
    });
    renderPage();

    await user.type(
      screen.getByRole('combobox', { name: 'Search complete graph inventory' }),
      'artifact',
    );
    expect(screen.getAllByRole('option')).toHaveLength(10);
    expect(screen.getByText('Refine the search to see more')).toBeVisible();
  });

  it('keeps the details-panel actions stable while the intent context re-renders', () => {
    const callbacks = {
      openArtifactPreview: vi.fn(),
      openItemPreview: vi.fn(),
      stageNameOf: (key: string) => key,
      detail: { intent: { title: 'Cart page' }, artifacts: [] },
    };
    intentMock.mockReturnValue({ ...callbacks, outputVersion: 1 });
    const { rerender } = renderPage();
    const first = seenNodeActions.at(-1);

    intentMock.mockReturnValue({ ...callbacks, outputVersion: 2 });
    rerender(
      <TooltipProvider>
        <IntentGraphPage />
      </TooltipProvider>,
    );
    expect(seenNodeActions.at(-1)).toBe(first);
  });

  it('automatically reveals a derived inventory record while retaining the artifact context', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.type(
      screen.getByRole('combobox', { name: 'Search complete graph inventory' }),
      'u-build',
    );
    await user.click(screen.getByRole('option', { name: /u-build.*unit of work.*derived/i }));

    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1,story-1,unit-1,codefile-1');
    expect(canvas()).toHaveAttribute('data-focus-id', 'unit-1');
    await user.click(screen.getByRole('button', { name: 'Back to focus' }));
    expect(canvas()).toHaveAttribute('data-node-ids', 'intent-1,art-1');
  });

  it('shows an honest error with a manual retry and never reloads the intent for it', async () => {
    const reload = vi.fn();
    const intentReload = vi.fn();
    intentMock.mockReturnValue({
      loading: false,
      error: null,
      errorStatus: null,
      detail: { intent: { title: 'Cart page' }, artifacts: [] },
      reload: intentReload,
    });
    graphMock.mockReturnValue({
      nodes: [],
      edges: [],
      loading: false,
      error: 'Unavailable',
      reload,
    });
    renderPage();
    expect(
      screen.getByRole('heading', { level: 1, name: "Couldn't load the knowledge graph" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(reload).toHaveBeenCalledOnce();
    expect(intentReload).not.toHaveBeenCalled();
  });

  it('renders the graph as soon as it is loaded, without waiting for the intent detail', () => {
    intentMock.mockReturnValue({ loading: true, error: null, detail: null });
    summaryMock.mockReturnValue({ id: 'i-1', title: 'Cart page: quantity selector' });
    renderPage();
    expect(canvas()).toHaveAttribute('data-node-count', '2');
    expect(canvas()).toHaveAttribute('data-title', 'Knowledge graph');
    expect(summaryMock).toHaveBeenCalledWith('p-1', 'i-1');
  });

  it('keeps the full network and layer controls available with human labels', async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByRole('radio', { name: 'Everything' }));
    expect(canvas()).toHaveAttribute('data-node-count', '4');
    expect(canvas()).toHaveAttribute('data-edge-count', '1');
    await user.click(screen.getByRole('checkbox', { name: 'Show team knowledge links' }));
    expect(canvas()).toHaveAttribute('data-edge-count', '3');

    await user.click(screen.getByRole('checkbox', { name: 'Show items, work units & code files' }));
    expect(canvas()).toHaveAttribute('data-node-count', '7');
    expect(canvas()).toHaveAttribute('data-edge-count', '5');
  });

  it('names the layer toggle after what the graph actually contains', () => {
    const { unmount } = renderPage();

    expect(screen.getByRole('group', { name: 'Graph scope' })).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: 'Show items, work units & code files' }),
    ).toBeInTheDocument();

    unmount();
    graphMock.mockReturnValue({
      nodes: NODES.filter((node) => node.type !== 'CodeFile'),
      edges: EDGES,
      loading: false,
      error: null,
      hasCodeTraceability: false,
    });
    renderPage();
    expect(screen.getByRole('checkbox', { name: 'Show items & work units' })).toBeInTheDocument();
  });

  it('gives the details panel document, discussion and provenance actions from the intent', () => {
    const openArtifactPreview = vi.fn();
    const openDiscussion = vi.fn();
    const actions = buildGraphNodeActions({
      artifacts: [
        { id: 'art-1', contentKey: 'key-art-1', createdByStageInstanceId: 'si-1' },
      ] as IntentArtifact[],
      openArtifactPreview,
      openDiscussion,
      stageNameOf: (key: string) => (key === 'si-1' ? 'reverse-engineering' : key),
    });
    const artifact = NODES[1];
    const [openArtifact] = actions.openDocuments!(artifact);
    expect(openArtifact.label).toBeNull();
    openArtifact.open();
    expect(openArtifactPreview).toHaveBeenCalledWith('key-art-1');
    actions.discuss!(artifact)!();
    expect(openDiscussion).toHaveBeenCalledWith({
      entityType: 'artifact',
      entityId: 'art-1',
      entityTitle: 'Stories',
    });
    expect(actions.producedBy!(artifact)).toEqual({ stage: 'Reverse Engineering', at: null });
    expect(actions.producedBy!(NODES[2])).toBeNull();
    expect(actions.producedBy!({ ...artifact, createdByStageInstanceId: 'si-unknown' })).toEqual({
      stage: null,
      at: null,
    });
  });

  it("offers one document per unit lane's head of a shared artifact id, named by stage and unit", () => {
    const artifacts = [
      {
        id: 'functional-design',
        contentKey: 'key-a',
        createdByStageInstanceId: 'si-a',
        unitSlug: 'cart',
      },
      {
        id: 'functional-design',
        contentKey: 'key-b',
        createdByStageInstanceId: 'si-b',
        unitSlug: 'checkout',
      },
    ] as IntentArtifact[];
    const openArtifactPreview = vi.fn();
    const actions = buildGraphNodeActions({
      artifacts,
      openArtifactPreview,
      stageNameOf: () => 'functional-design',
    });
    const documents = actions.openDocuments!({
      id: 'functional-design',
      type: 'Artifact',
      label: 'Functional design',
      createdByStageInstanceId: 'si-b',
    });

    expect(documents.map((action) => action.label)).toEqual([
      'Functional Design · Cart',
      'Functional Design · Checkout',
    ]);
    for (const action of documents) action.open();
    const [[first], [second]] = openArtifactPreview.mock.calls;
    expect(findArtifactByReference(artifacts, first)?.contentKey).toBe('key-a');
    expect(findArtifactByReference(artifacts, second)?.contentKey).toBe('key-b');
  });

  it('discusses a single-question gate at its question, and offers no thread for several', () => {
    const openDiscussion = vi.fn();
    const actions = buildGraphNodeActions({ openDiscussion });
    const gate = (questions: { text: string }[]) => ({
      id: 'gate-1',
      type: 'Question',
      label: 'Which database?',
      questions: JSON.stringify(questions),
    });

    actions.discuss!(gate([{ text: 'Which database?' }]))!();
    expect(openDiscussion).toHaveBeenCalledWith({
      entityType: 'question',
      entityId: 'gate-1',
      entityTitle: 'Which database?',
      questionIndex: 0,
    });
    expect(
      actions.discuss!(gate([{ text: 'Which database?' }, { text: 'Which region?' }])),
    ).toBeNull();
    expect(actions.discuss!({ id: 'gate-2', type: 'Question', label: 'Unknown' })).toBeNull();
  });

  it('offers no document or discussion action when the intent context is unavailable', () => {
    const actions = buildGraphNodeActions({});
    expect(actions.openDocuments!(NODES[1])).toEqual([]);
    expect(actions.discuss!(NODES[1])).toBeNull();
    expect(actions.producedBy!(NODES[1])).toEqual({ stage: null, at: null });
  });
});
