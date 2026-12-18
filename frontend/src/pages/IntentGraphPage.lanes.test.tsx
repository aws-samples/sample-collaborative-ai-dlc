import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@/test/query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/queryClient';
import { intentsService, type IntentArtifact } from '@/services/intents';
import { invalidateIntentGraph } from '@/hooks/useIntentGraph';

const intentMock = vi.fn();
vi.mock('@/contexts/IntentContext', () => ({
  useIntentOptional: () => intentMock(),
}));
const openDiscussion = vi.fn();
vi.mock('@/components/discussion/DiscussionProvider', () => ({
  useDiscussions: () => ({ openDiscussion }),
}));

import IntentGraphPage from './IntentGraphPage';

const head = (id: string, unitSlug: string) => ({
  id,
  contentKey: `key-${id}-${unitSlug}`,
  createdByStageInstanceId: `si-${id}-${unitSlug}`,
  unitSlug,
});
const ARTIFACTS = [
  head('functional-design', 'cart'),
  head('functional-design', 'checkout'),
  head('nfr-requirements', 'cart'),
  head('nfr-requirements', 'checkout'),
] as IntentArtifact[];
const STAGES: Record<string, string> = Object.fromEntries(
  ARTIFACTS.map((artifact) => [artifact.createdByStageInstanceId, artifact.id]),
);

const node = (id: string, label: string, unitSlug: string) => ({
  id,
  type: 'Artifact',
  label,
  createdByStageInstanceId: `si-${id}-${unitSlug}`,
});
const edge = (source: string, target: string, label: string) => ({ source, target, label });
// As the graph API returns them: each lane's head and its edges name the authored id.
const GRAPH = {
  nodes: [
    { id: 'i-1', type: 'Intent', label: 'Cart page' },
    node('functional-design', 'Functional design', 'cart'),
    node('functional-design', 'Functional design', 'checkout'),
    node('nfr-requirements', 'NFR requirements', 'cart'),
    node('nfr-requirements', 'NFR requirements', 'checkout'),
  ],
  edges: [
    edge('i-1', 'functional-design', 'CONTAINS'),
    edge('i-1', 'functional-design', 'CONTAINS'),
    edge('i-1', 'nfr-requirements', 'CONTAINS'),
    edge('i-1', 'nfr-requirements', 'CONTAINS'),
    edge('nfr-requirements', 'functional-design', 'DERIVED_FROM'),
    edge('nfr-requirements', 'functional-design', 'DERIVED_FROM'),
  ],
};

const openArtifactPreview = vi.fn();
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  queryClient.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  openDiscussion.mockReset();
  openArtifactPreview.mockReset();
  consoleError = vi.spyOn(console, 'error');
  vi.spyOn(intentsService, 'graph').mockResolvedValue(GRAPH as never);
  intentMock.mockReturnValue({
    detail: { intent: { title: 'Cart page' }, artifacts: ARTIFACTS },
    openArtifactPreview,
    error: null,
    errorStatus: null,
    notFound: false,
    stageNameOf: (id: string) => STAGES[id] ?? id,
    reload: vi.fn(),
  });
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('min-width'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function settle() {
  await act(async () => {
    vi.advanceTimersByTime(64);
  });
}

async function renderPage() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={['/space/p-1/intent/i-1/graph']}>
        <TooltipProvider>
          <Routes>
            <Route path="/space/:projectId/intent/:intentId/graph" element={<IntentGraphPage />} />
          </Routes>
        </TooltipProvider>
      </MemoryRouter>,
    );
  });
  await settle();
}

const artifactCards = () =>
  screen
    .queryAllByRole('button', { name: /^Artifact: / })
    .map((card) => card.getAttribute('aria-label')?.match(/^Artifact: ([^,.]+)/)?.[1]);
const panelHeading = () => document.querySelector('[data-graph-node-panel-heading]');
const relations = () =>
  screen
    .queryAllByRole('button', { name: /^(Leads to|Comes from): / })
    .map((button) => button.getAttribute('aria-label'));
const duplicateKeyErrors = () =>
  consoleError.mock.calls.filter((call: unknown[]) => /same key/.test(call.map(String).join(' ')));

async function select(name: string) {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Artifact: ${name}`) }));
  await settle();
  expect(panelHeading()).toHaveTextContent(name);
}

describe('IntentGraphPage unit lanes sharing an authored artifact id', () => {
  it("shows one card per id whose panel opens each lane's own document", async () => {
    await renderPage();
    await waitFor(() => expect(artifactCards()).toHaveLength(2));
    expect(artifactCards().toSorted()).toEqual(['Functional design', 'NFR requirements']);

    await select('Functional design');
    expect(screen.queryByRole('button', { name: 'Open document' })).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'Open document · Functional Design · Checkout' }),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Open document · Functional Design · Cart' }),
    );
    expect(openArtifactPreview.mock.calls).toEqual([
      ['key-functional-design-checkout'],
      ['key-functional-design-cart'],
    ]);

    fireEvent.click(screen.getByRole('radio', { name: /Everything/ }));
    await settle();
    expect(artifactCards().toSorted()).toEqual(['Functional design', 'NFR requirements']);
    expect(duplicateKeyErrors()).toEqual([]);
  });

  it('records one relation between two ids that the lanes share', async () => {
    await renderPage();
    await waitFor(() => expect(artifactCards()).toHaveLength(2));
    await select('NFR requirements');
    expect(relations()).toEqual([
      'Comes from: contains: Cart page (Intent)',
      'Leads to: derived from: Functional design (Artifact)',
    ]);
  });

  it('discusses, shows and finds a shared id by the id the lanes authored', async () => {
    await renderPage();
    await waitFor(() => expect(artifactCards()).toHaveLength(2));
    await select('Functional design');
    fireEvent.click(screen.getByRole('button', { name: 'Discuss' }));
    expect(openDiscussion).toHaveBeenCalledWith({
      entityType: 'artifact',
      entityId: 'functional-design',
      entityTitle: 'Functional design',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }));
    await settle();
    const idValue = screen.getByText('ID', { selector: 'dt' }).nextElementSibling as HTMLElement;
    expect(within(idValue).getByText('functional-design')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close node details' }));
    await settle();

    const search = screen.getByRole('combobox', { name: 'Search complete graph inventory' });
    fireEvent.change(search, { target: { value: 'functional-design' } });
    const results = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(results).toHaveLength(1);
    fireEvent.click(results[0]);
    await settle();
    expect(panelHeading()).toHaveTextContent('Functional design');
  });
});

describe('IntentGraphPage inventory choice', () => {
  it('keeps the record the person opened after a choice when the graph refreshes', async () => {
    await renderPage();
    await waitFor(() => expect(artifactCards()).toHaveLength(2));
    const search = screen.getByRole('combobox', { name: 'Search complete graph inventory' });
    fireEvent.change(search, { target: { value: 'functional-design' } });
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0]);
    await settle();
    expect(panelHeading()).toHaveTextContent('Functional design');
    await select('NFR requirements');

    vi.mocked(intentsService.graph).mockResolvedValue({
      nodes: [...GRAPH.nodes, node('code-design', 'Code design', 'cart')],
      edges: [...GRAPH.edges, edge('i-1', 'code-design', 'CONTAINS')],
    } as never);
    await act(async () => invalidateIntentGraph('p-1', 'i-1'));
    await waitFor(() => expect(artifactCards()).toHaveLength(3));
    for (let frame = 0; frame < 30; frame++) await settle();
    expect(panelHeading()).toHaveTextContent('NFR requirements');
  });
});
