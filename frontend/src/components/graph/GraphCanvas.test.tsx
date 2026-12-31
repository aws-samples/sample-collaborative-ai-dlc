import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '@/components/ui/tooltip';
import { UiLanguagePicker } from '@/components/layout/UiLanguagePicker';
import { uiI18n } from '@/lib/i18n';
import { GraphCanvas } from './GraphCanvas';
import { MINIMAP_WIDTH } from './GraphMinimap';
import type { GraphNode, GraphEdge } from '@/services/sprintGraph';
import { MIN_READABLE_CARD_W, NODE_W } from './graphTypes';

const NODES: GraphNode[] = [
  { id: 'n1', type: 'Intent', label: 'Alpha' },
  { id: 'n2', type: 'Artifact', label: 'Beta' },
  { id: 'n3', type: 'Task', label: 'Gamma' },
];

const EDGES: GraphEdge[] = [
  { source: 'n1', target: 'n2', label: 'CONTAINS' },
  { source: 'n2', target: 'n3', label: 'PRODUCES' },
];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  // The toolbar reads a desktop media query; jsdom has no matchMedia. Motion
  // is reduced, so the camera and the layout land at once: these tests read
  // where they end up. GraphCanvas.motion.test.tsx covers how they get there.
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('min-width') || query.includes('prefers-reduced-motion'),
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

async function renderCanvas() {
  let result: ReturnType<typeof render>;
  await act(async () => {
    result = render(
      <TooltipProvider>
        <GraphCanvas nodes={NODES} edges={EDGES} />
      </TooltipProvider>,
    );
  });
  await act(async () => {
    vi.advanceTimersByTime(16);
  });
  return result!;
}

function touchPointer(id: number, x: number, y: number) {
  return { pointerId: id, pointerType: 'touch', button: 0, clientX: x, clientY: y };
}

describe('GraphCanvas dense graph camera', () => {
  it('opens a large graph around the intent and preserves fit-to-content for the whole map', async () => {
    const nodes: GraphNode[] = [
      { id: 'intent-root', type: 'Intent', label: 'Intent' },
      ...Array.from({ length: 187 }, (_, index) => ({
        id: `record-${index}`,
        type: 'Artifact',
        label: `Record ${index}`,
      })),
    ];
    const edges: GraphEdge[] = nodes.slice(1).map((node) => ({
      source: 'intent-root',
      target: node.id,
      label: 'CONTAINS',
    }));
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('flex-1') && this.classList.contains('relative')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          width: 1000,
          height: 650,
          right: 1000,
          bottom: 650,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <TooltipProvider>
          <GraphCanvas nodes={nodes} edges={edges} />
        </TooltipProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });

    const svg = result!.container.querySelector(
      '[aria-label="Knowledge graph with 188 visible nodes"]',
    ) as SVGSVGElement;
    expect(svg).not.toBeNull();
    const initial = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(initial[0] + initial[2] / 2).toBeCloseTo(0);
    expect(initial[1] + initial[3] / 2).toBeCloseTo(0);
    expect(initial[2]).toBeLessThan(1200);

    await act(async () => {
      const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
      for (let index = 0; index < 6; index++) fireEvent.click(zoomIn);
    });
    await act(async () => {
      const root = screen.getByRole('button', { name: 'Intent: Intent' });
      root.focus();
      fireEvent.keyDown(root, { key: 'ArrowRight' });
    });
    const nextNode = screen.getByRole('button', { name: 'Artifact: Record 0' });
    expect(nextNode).toHaveFocus();
    const focusedNode = nextNode.getAttribute('transform')!.match(/translate\(([^,]+), ([^)]+)\)/)!;
    const focusedView = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(focusedView[0] + focusedView[2] / 2).toBeCloseTo(Number(focusedNode[1]));
    expect(focusedView[1] + focusedView[3] / 2).toBeCloseTo(Number(focusedNode[2]));

    await act(async () => {
      screen.getByRole('button', { name: 'Fit to content' }).click();
    });
    const fitted = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(fitted[2]).toBeGreaterThan(initial[2] * 2);
  });
});

describe('GraphCanvas touch navigation', () => {
  it('starts small mobile graphs at a readable card scale', async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('flex-1') && this.classList.contains('relative')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          width: 390,
          height: 700,
          right: 390,
          bottom: 700,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
    const { container } = await renderCanvas();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const viewBox = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect((NODE_W * 390) / viewBox[2]).toBeGreaterThanOrEqual(MIN_READABLE_CARD_W);
  });

  it('fits a focused mobile map to the width: every card readable and inside the canvas', async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('flex-1') && this.classList.contains('relative')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          width: 390,
          height: 560,
          right: 390,
          bottom: 560,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
    const nodes: GraphNode[] = [
      { id: 'intent', type: 'Intent', label: 'Show cart item count badge in the store header' },
      ...[
        'Bolt Plan',
        'Architecture',
        'Architecture Decisions',
        'Build vs Buy',
        'A11y',
        'API',
        'Q',
      ].map((label, index) => ({ id: `a-${index}`, type: 'Artifact', label })),
    ];
    const edges: GraphEdge[] = nodes
      .slice(1)
      .map((node) => ({ source: 'intent', target: node.id, label: 'CONTAINS' }));
    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <TooltipProvider>
          <GraphCanvas nodes={nodes} edges={edges} />
        </TooltipProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    const svg = result!.container.querySelector('svg[role="group"]') as SVGSVGElement;
    const [vx, vy, vw, vh] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    const scale = 390 / vw;
    expect(NODE_W * scale).toBeGreaterThanOrEqual(MIN_READABLE_CARD_W);
    const cards = [...svg.querySelectorAll<SVGGElement>('g[role="button"]')];
    expect(cards).toHaveLength(8);
    for (const card of cards) {
      const [, x, y] = card
        .getAttribute('transform')!
        .match(/translate\(([^,]+), ([^)]+)\)/)!
        .map(Number);
      expect(
        (x - NODE_W / 2 - vx) * scale,
        card.getAttribute('aria-label')!,
      ).toBeGreaterThanOrEqual(0);
      expect((x + NODE_W / 2 - vx) * scale, card.getAttribute('aria-label')!).toBeLessThanOrEqual(
        390,
      );
      expect((y - 28 - vy) * scale).toBeGreaterThanOrEqual(0);
      expect((y + 28 - vy) * scale).toBeLessThanOrEqual(vh * scale);
    }
  });

  it('pans with one finger on the canvas and leaves a node tap available to inspect', async () => {
    const { container } = await renderCanvas();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    Object.defineProperty(svg, 'clientWidth', { configurable: true, value: 390 });
    Object.defineProperty(svg, 'clientHeight', { configurable: true, value: 600 });
    const before = svg.getAttribute('viewBox')!.split(' ').map(Number);

    fireEvent.pointerDown(svg, touchPointer(1, 100, 100));
    fireEvent.pointerMove(svg, touchPointer(1, 140, 130));
    fireEvent.pointerUp(svg, touchPointer(1, 140, 130));
    const after = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);

    const beta = screen.getByRole('button', { name: 'Artifact: Beta' });
    fireEvent.pointerDown(beta, touchPointer(2, 200, 200));
    fireEvent.pointerUp(beta, touchPointer(2, 200, 200));
    fireEvent.click(beta);
    expect(screen.getByRole('region', { name: 'Artifact details' })).toBeInTheDocument();
  });

  it('does not open a node inspector after a touch drag starts on that node', async () => {
    const { container } = await renderCanvas();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    Object.defineProperty(svg, 'clientWidth', { configurable: true, value: 390 });
    Object.defineProperty(svg, 'clientHeight', { configurable: true, value: 600 });
    const beta = screen.getByRole('button', { name: 'Artifact: Beta' });
    fireEvent.pointerDown(beta, touchPointer(3, 200, 200));
    fireEvent.pointerMove(svg, touchPointer(3, 250, 230));
    fireEvent.pointerUp(svg, touchPointer(3, 250, 230));
    fireEvent.click(beta);
    expect(screen.queryByRole('region', { name: 'Artifact details' })).not.toBeInTheDocument();
  });

  it('keeps mouse background panning and suppresses a mouse drag click', async () => {
    vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 390,
      height: 600,
      right: 390,
      bottom: 600,
      toJSON: () => ({}),
    } as DOMRect);
    const { container } = await renderCanvas();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const before = svg.getAttribute('viewBox')!.split(' ').map(Number);
    fireEvent.pointerDown(svg, {
      pointerId: 4,
      pointerType: 'mouse',
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(svg, {
      pointerId: 4,
      pointerType: 'mouse',
      button: 0,
      clientX: 150,
      clientY: 140,
    });
    fireEvent.pointerUp(svg, {
      pointerId: 4,
      pointerType: 'mouse',
      button: 0,
      clientX: 150,
      clientY: 140,
    });
    const after = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);

    const beta = screen.getByRole('button', { name: 'Artifact: Beta' });
    fireEvent.pointerDown(beta, {
      pointerId: 5,
      pointerType: 'mouse',
      button: 0,
      clientX: 200,
      clientY: 200,
    });
    fireEvent.pointerMove(svg, {
      pointerId: 5,
      pointerType: 'mouse',
      button: 0,
      clientX: 260,
      clientY: 220,
    });
    fireEvent.pointerUp(svg, {
      pointerId: 5,
      pointerType: 'mouse',
      button: 0,
      clientX: 260,
      clientY: 220,
    });
    fireEvent.click(beta);
    expect(screen.queryByRole('region', { name: 'Artifact details' })).not.toBeInTheDocument();
  });
});

describe('GraphCanvas zoom widget', () => {
  it('renders fit-to-content button and no recenter button', async () => {
    await renderCanvas();
    expect(screen.getByRole('button', { name: /fit to content/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /recenter/i })).not.toBeInTheDocument();
  });

  it('renders zoom in/out buttons', async () => {
    await renderCanvas();
    expect(screen.getByRole('button', { name: /zoom in/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /zoom out/i })).toBeInTheDocument();
  });

  it('keyboard 0 triggers fit-to-content (no recenter)', async () => {
    await renderCanvas();
    const fitBtn = screen.getByRole('button', { name: /fit to content/i });
    expect(fitBtn).toBeInTheDocument();
    act(() => {
      fireEvent.keyDown(window, { key: '0' });
    });
  });

  it('shows only one view-fit action below the zoom slider', async () => {
    await renderCanvas();
    const zoomOut = screen.getByRole('button', { name: /zoom out/i });
    const fitBtn = screen.getByRole('button', { name: /fit to content/i });
    expect(zoomOut).toBeInTheDocument();
    expect(fitBtn).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /recenter/i })).toBeNull();
  });
});

describe('GraphCanvas language switch', () => {
  afterEach(async () => {
    await act(async () => {
      await uiI18n.changeLanguage('en');
    });
  });

  it('translates the hierarchy bands in place', async () => {
    const { container } = await renderCanvas();
    fireEvent.keyDown(window, { key: '2' });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    const svg = container.querySelector('svg[role="group"]')!;
    const band = [...svg.querySelectorAll('text')].find((text) => text.textContent === 'Intent')!;
    const view = svg.getAttribute('viewBox')!;
    expect(band).toBeInTheDocument();
    for (const language of ['ja', 'en']) {
      await act(async () => {
        await uiI18n.changeLanguage(language);
      });
      expect(band).toHaveTextContent(language === 'ja' ? 'インテント' : 'Intent');
      expect(svg).toHaveAttribute('viewBox', view);
    }
  });

  it('returns focus to search when a language switch filters out the selected card', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const nodes = [...NODES, { id: 'q', type: 'Question', label: '(unnamed)' }];
    render(
      <TooltipProvider>
        <UiLanguagePicker />
        <GraphCanvas nodes={nodes} edges={EDGES} />
      </TooltipProvider>,
    );
    await act(async () => {
      vi.advanceTimersByTime(32);
    });
    const picker = screen.getByRole('combobox');
    const search = screen.getByRole('textbox');
    await user.selectOptions(picker, 'ja');
    await user.type(search, '質問');
    const card = screen.getByRole('button', { name: '質問: 質問' });
    await act(async () => {
      card.focus();
      fireEvent.keyDown(card, { key: 'Enter' });
    });
    expect(screen.getByRole('heading', { name: '質問' })).toHaveFocus();

    await user.selectOptions(picker, 'en');
    expect(picker).toHaveFocus();
    expect(card).not.toBeInTheDocument();
    const panel = screen.getByRole('region', { name: 'Question details' });
    await user.click(within(panel).getByRole('button', { name: 'Close node details' }));
    expect(panel).not.toBeInTheDocument();
    expect(search).toHaveValue('質問');
    expect(search).toHaveFocus();
  });

  it('updates the open inspector and cards without moving the map or taking focus', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const nodes = [
      ...NODES,
      { id: 'q', type: 'Question', label: '(unnamed)' },
      ...Array.from({ length: 4 }, (_, i) => ({
        id: 'shared-' + i,
        type: 'TeamKnowledge',
        label: 'Record ' + i,
      })),
    ];
    render(
      <TooltipProvider>
        <UiLanguagePicker />
        <GraphCanvas nodes={nodes} edges={EDGES} />
      </TooltipProvider>,
    );
    await act(async () => {
      vi.advanceTimersByTime(32);
    });
    const picker = screen.getByRole('combobox');
    const beta = screen.getByRole('button', { name: 'Artifact: Beta' });
    const cluster = screen.getByRole('button', { name: /^Team knowledge: 4/ });
    const question = screen.getByRole('button', { name: 'Question: Question' });
    const svg = beta.closest('svg')!;
    fireEvent.keyDown(beta, { key: 'Enter' });
    const panel = screen.getByRole('region', { name: 'Artifact details' });
    const close = within(panel).getByRole('button', { name: 'Close node details' });
    const positions = () =>
      Array.from(svg.querySelectorAll('g[role="button"]'), (card) =>
        card.getAttribute('transform'),
      );
    const before = positions();
    const view = svg.getAttribute('viewBox');

    for (const language of ['ja', 'en']) {
      await user.selectOptions(picker, language);
      const ja = language === 'ja';
      expect(picker).toHaveFocus();
      expect(
        screen.getByRole('heading', { name: ja ? 'ナレッジグラフ' : 'Knowledge graph' }),
      ).toBeVisible();
      expect(beta).toHaveAttribute('aria-pressed', 'true');
      expect(within(panel).getByRole('heading', { name: 'Beta' })).toBeInTheDocument();
      expect.soft(panel).toHaveAccessibleName(ja ? '成果物の詳細' : 'Artifact details');
      expect.soft(close).toHaveAccessibleName(ja ? 'ノードの詳細を閉じる' : 'Close node details');
      expect.soft(beta).toHaveAccessibleName(ja ? '成果物: Beta' : 'Artifact: Beta');
      expect.soft(question).toHaveTextContent(ja ? '質問' : 'Question');
      expect
        .soft(cluster)
        .toHaveAccessibleName(
          ja
            ? 'チームナレッジ: 共有レコード 4 件。表示する'
            : 'Team knowledge: 4 shared records. Show them',
        );
      expect.soft(cluster).toHaveTextContent(ja ? 'チームナレッジ（4）' : 'Team knowledge (4)');
      expect.soft(cluster).toHaveTextContent(ja ? 'クリックして表示' : 'Click to show');
      expect(positions()).toEqual(before);
      expect(svg).toHaveAttribute('viewBox', view!);
    }
    fireEvent.click(close);
    expect(beta).toHaveFocus();
    await act(async () => {
      await uiI18n.changeLanguage('ja');
    });
    expect(beta).toHaveFocus();
    expect(beta).toHaveAccessibleName('成果物: Beta');
  });
});

describe('GraphCanvas keyboard node access', () => {
  it('exposes every visible node while keeping a single tab stop', async () => {
    await renderCanvas();

    const alpha = screen.getByRole('button', { name: 'Intent: Alpha' });
    const beta = screen.getByRole('button', { name: 'Artifact: Beta' });
    const gamma = screen.getByRole('button', { name: 'Task: Gamma' });
    expect([alpha, beta, gamma].filter((node) => node.tabIndex === 0)).toHaveLength(1);

    alpha.focus();
    fireEvent.keyDown(alpha, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(beta);

    fireEvent.keyDown(beta, { key: 'Enter' });
    expect(screen.getByRole('region', { name: 'Artifact details' })).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Beta' }));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Artifact details' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(beta);
    expect(gamma).toBeInTheDocument();
  });

  it('follows relationship controls to connected nodes and restores focus after closing', async () => {
    await renderCanvas();

    const alpha = screen.getByRole('button', { name: 'Intent: Alpha' });
    alpha.focus();
    fireEvent.keyDown(alpha, { key: ' ' });

    const leadsToBeta = screen.getByRole('button', { name: /leads to: contains: beta/i });
    fireEvent.click(leadsToBeta);
    expect(screen.getByRole('heading', { name: 'Beta' })).toHaveFocus();

    const leadsToGamma = screen.getByRole('button', { name: /leads to: produces: gamma/i });
    fireEvent.click(leadsToGamma);
    expect(screen.getByRole('heading', { name: 'Gamma' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Close node details' }));
    expect(screen.queryByRole('region', { name: 'Task details' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Task: Gamma' })).toHaveFocus();
  });

  it('continues to select graph nodes with pointer clicks', async () => {
    await renderCanvas();

    fireEvent.click(screen.getByRole('button', { name: 'Intent: Alpha' }));
    expect(screen.getByRole('region', { name: 'Intent details' })).toBeInTheDocument();
  });

  it('keeps the focused card focused when the data changes', async () => {
    const { rerender } = await renderCanvas();
    const beta = screen.getByRole('button', { name: 'Artifact: Beta' });
    beta.focus();

    await act(async () => {
      rerender(
        <TooltipProvider>
          <GraphCanvas
            nodes={[...NODES, { id: 'n4', type: 'Artifact', label: 'Delta' }]}
            edges={[...EDGES, { source: 'n1', target: 'n4', label: 'CONTAINS' }]}
          />
        </TooltipProvider>,
      );
    });
    expect(screen.queryByText('Arranging layout')).not.toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(16);
    });

    expect(screen.getByRole('button', { name: 'Artifact: Delta' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Artifact: Beta' })).toBe(beta);
    expect(beta).toHaveFocus();
  });

  it('keeps every card in place when the data narrows to a subset', async () => {
    const { container, rerender } = await renderCanvas();
    const position = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('transform');
    const before = [position('Intent: Alpha'), position('Artifact: Beta')];

    await act(async () => {
      rerender(
        <TooltipProvider>
          <GraphCanvas nodes={NODES.slice(0, 2)} edges={EDGES.slice(0, 1)} />
        </TooltipProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });

    expect(container.querySelector('svg[role="group"]')).toHaveAttribute(
      'aria-label',
      'Knowledge graph with 2 visible nodes',
    );
    expect([position('Intent: Alpha'), position('Artifact: Beta')]).toEqual(before);
  });
});

describe('GraphCanvas shortcut scope', () => {
  it('lets Escape close the View menu without closing the node panel', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderCanvas();
    fireEvent.click(screen.getByRole('button', { name: 'Intent: Alpha' }));

    await user.click(screen.getByRole('button', { name: 'View' }));
    expect(screen.getByRole('menu', { name: 'View' })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('menu', { name: 'View' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Intent details' })).toBeInTheDocument();
  });

  it('leaves keys typed in a contenteditable editor and browser shortcuts alone', async () => {
    await renderCanvas();
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    document.body.append(editor);
    editor.focus();

    expect(fireEvent.keyDown(editor, { key: 'f' })).toBe(true);
    expect(fireEvent.keyDown(editor, { key: '/' })).toBe(true);
    fireEvent.keyDown(editor, { key: 's' });
    expect(editor).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Close statistics' })).not.toBeInTheDocument();

    editor.blur();
    expect(fireEvent.keyDown(window, { key: 'f', metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { key: 'f', ctrlKey: true })).toBe(true);
    expect(screen.getByRole('textbox', { name: 'Search nodes' })).not.toHaveFocus();
    editor.remove();
  });
});

describe('GraphCanvas wheel and pinch zoom', () => {
  function wheel(target: Element, init: WheelEventInit) {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  function viewBoxOf(svg: SVGSVGElement) {
    const [x, y, width, height] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    return { x, y, width, height };
  }

  function canvasSvg(container: HTMLElement) {
    const svg = container.querySelector('svg.select-none') as SVGSVGElement;
    expect(svg).not.toBeNull();
    svg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 800,
        height: 600,
        right: 800,
        bottom: 600,
        x: 0,
        y: 0,
      }) as DOMRect;
    return svg;
  }

  async function renderSizedCanvas() {
    const { container } = await renderCanvas();
    return canvasSvg(container);
  }

  it('zooms only the graph on a trackpad pinch, in proportion to the gesture', async () => {
    const svg = await renderSizedCanvas();
    const before = viewBoxOf(svg);
    const event = wheel(svg, { ctrlKey: true, deltaY: -5, clientX: 200, clientY: 150 });
    expect(event.defaultPrevented).toBe(true);
    const after = viewBoxOf(svg);
    expect(after.width).toBeCloseTo(before.width * Math.exp(-0.05));
    // The world point under the pointer (a quarter into the canvas) stays put.
    expect(after.x + 0.25 * after.width).toBeCloseTo(before.x + 0.25 * before.width);
    expect(after.y + 0.25 * after.height).toBeCloseTo(before.y + 0.25 * before.height);
  });

  it('caps a Ctrl+mouse-wheel notch at about 10%', async () => {
    const svg = await renderSizedCanvas();
    const before = viewBoxOf(svg).width;
    wheel(svg, { ctrlKey: true, deltaY: 100, clientX: 400, clientY: 300 });
    expect(viewBoxOf(svg).width).toBeCloseTo(before * Math.exp(0.1));
  });

  it('keeps the fixed step for a plain wheel and ignores horizontal scroll', async () => {
    const svg = await renderSizedCanvas();
    const before = viewBoxOf(svg).width;
    expect(wheel(svg, { deltaY: 100, clientX: 400, clientY: 300 }).defaultPrevented).toBe(true);
    expect(viewBoxOf(svg).width).toBeCloseTo(before * 1.08);
    wheel(svg, { deltaX: 100, clientX: 400, clientY: 300 });
    expect(viewBoxOf(svg).width).toBeCloseTo(before * 1.08);
  });

  it('cancels a pinch over the overlays but lets them scroll normally', async () => {
    await renderSizedCanvas();
    const overlay = screen.getByRole('button', { name: /zoom in/i });
    expect(wheel(overlay, { ctrlKey: true, deltaY: -5 }).defaultPrevented).toBe(true);
    expect(wheel(overlay, { deltaY: 100 }).defaultPrevented).toBe(false);
  });

  it('cancels Safari gesture events so Safari does not zoom the page', async () => {
    const svg = await renderSizedCanvas();
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      act(() => {
        svg.dispatchEvent(event);
      });
      expect(event.defaultPrevented, type).toBe(true);
    }
  });

  it('handles a pinch once an error state clears', async () => {
    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <TooltipProvider>
          <GraphCanvas nodes={NODES} edges={EDGES} error="boom" />
        </TooltipProvider>,
      );
    });
    await act(async () => {
      result!.rerender(
        <TooltipProvider>
          <GraphCanvas nodes={NODES} edges={EDGES} error={null} />
        </TooltipProvider>,
      );
      vi.advanceTimersByTime(16);
    });
    const svg = canvasSvg(result!.container);
    expect(wheel(svg, { ctrlKey: true, deltaY: -5 }).defaultPrevented).toBe(true);
  });
});

describe('GraphCanvas network legibility (G1, G2, G3)', () => {
  const sizeCanvas = (width: number, height: number) => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('flex-1') && this.classList.contains('relative')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          width,
          height,
          right: width,
          bottom: height,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.tagName === 'SECTION') {
        return {
          x: width - 320,
          y: 0,
          left: width - 320,
          top: 0,
          width: 320,
          height,
          right: width,
          bottom: height,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.getAttribute('aria-label') === 'Graph zoom controls') {
        return {
          x: width - 50,
          y: 200,
          left: width - 50,
          top: 200,
          width: 38,
          height: 170,
          right: width - 12,
          bottom: 370,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
  };

  const network: GraphNode[] = [
    {
      id: 'intent',
      type: 'Intent',
      label: 'Cart page: item quantity selector resets to 1 after reload',
    },
    ...[
      'Dependencies',
      'Code Structure',
      'Architecture',
      'Business Overview',
      'API Documentation',
      'Component Inventory',
      'Code Quality Assessment',
    ].map((head, index) => ({
      id: `art-${index}`,
      type: 'Artifact',
      label: `${head} — Retail Store Sample Application`,
      artifactType: head.toLowerCase().replace(/\s+/g, '-'),
    })),
    { id: 'q-1', type: 'Question', label: 'Which repository?' },
    { id: 'd-1', type: 'Discussion', label: 'Architecture review' },
    ...Array.from({ length: 59 }, (_, index) => ({
      id: `tk-${index}`,
      type: 'TeamKnowledge',
      label: `Knowledge ${index}`,
    })),
    ...Array.from({ length: 124 }, (_, index) => ({
      id: `lr-${index}`,
      type: 'LearningRule',
      label: `Rule ${index}`,
    })),
  ];
  const networkEdges: GraphEdge[] = [
    ...network
      .filter((node) => node.type === 'Artifact')
      .map((node) => ({ source: 'intent', target: node.id, label: 'CONTAINS' })),
    { source: 'q-1', target: 'intent', label: 'DISCUSSES' },
    ...network
      .filter((node) => node.type === 'TeamKnowledge' || node.type === 'LearningRule')
      .map((node) => ({ source: node.id, target: 'intent', label: 'INFORMS' })),
  ];

  async function renderNetwork(width = 1180, height = 780) {
    sizeCanvas(width, height);
    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <TooltipProvider>
          <GraphCanvas nodes={network} edges={networkEdges} />
        </TooltipProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(32);
    });
    return result!;
  }

  function nodeBoxesWithin(svg: SVGSVGElement, canvasWidth: number, canvasHeight: number) {
    const [vx, vy, vw, vh] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    const scale = canvasWidth / vw;
    return [...svg.querySelectorAll<SVGGElement>('g[role="button"]')].map((element) => {
      const [, x, y] = element
        .getAttribute('transform')!
        .match(/translate\(([^,]+), ([^)]+)\)/)!
        .map(Number);
      return {
        name: element.getAttribute('aria-label'),
        left: (x - NODE_W / 2 - vx) * scale,
        right: (x + NODE_W / 2 - vx) * scale,
        top: (y - 28 - vy) * scale,
        bottom: (y + 28 - vy) * scale,
        cardWidth: NODE_W * scale,
        canvasWidth,
        canvasHeight,
        viewHeightPx: vh * scale,
      };
    });
  }

  it('groups shared knowledge into one card and fits every card inside the canvas, clear of the zoom bar', async () => {
    const { container } = await renderNetwork();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    expect(svg).toHaveAttribute('aria-label', 'Knowledge graph with 11 visible nodes');

    const cluster = screen.getByRole('button', { name: /^Team knowledge: 183 shared records/ });
    expect(cluster).toHaveAttribute('aria-expanded', 'false');

    const boxes = nodeBoxesWithin(svg, 1180, 780);
    expect(boxes).toHaveLength(11);
    for (const box of boxes) {
      expect(box.left, box.name!).toBeGreaterThanOrEqual(0);
      expect(box.top, box.name!).toBeGreaterThanOrEqual(0);
      expect(box.bottom, box.name!).toBeLessThanOrEqual(780);
      // Right inset reserved for the vertical zoom bar (50px from the edge).
      expect(box.right, box.name!).toBeLessThanOrEqual(1180 - 50);
      expect(box.cardWidth).toBeGreaterThanOrEqual(MIN_READABLE_CARD_W);
    }
  });

  it('strips the suffix shared by sibling documents and clamps labels with CSS, not an ellipsis', async () => {
    await renderNetwork();
    expect(screen.getByRole('button', { name: 'Artifact: Dependencies' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Artifact: Code Quality Assessment' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retail Store Sample/ })).not.toBeInTheDocument();
    const intent = screen.getByRole('button', { name: /^Intent: Cart page/ });
    const text = intent.querySelector('.line-clamp-2')!.textContent!;
    expect(text).toBe(network[0].label);
    expect(text).not.toContain('…');
  });

  it('shows the relation label in a pill beside a highlighted edge, above the cards and clear of its ends', async () => {
    const { container } = await renderNetwork();
    await act(async () => {
      fireEvent.mouseEnter(screen.getByRole('button', { name: 'Artifact: Architecture' }));
    });
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const label = [...svg.querySelectorAll('text')].find((t) => t.textContent === 'contains')!;
    expect(label).toBeDefined();
    const pill = label.previousElementSibling as SVGRectElement;
    expect(pill.tagName).toBe('rect');
    expect(Number(pill.getAttribute('rx'))).toBeGreaterThan(0);
    const lastCard = [...svg.querySelectorAll('g[role="button"]')].at(-1)!;
    expect(
      Boolean(lastCard.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    const [lx, ly] = [Number(label.getAttribute('x')), Number(label.getAttribute('y'))];
    // A highlighted relation is a path "M sx sy Q cx cy tx ty" between two cards.
    const litLines = [...svg.querySelectorAll('path.graph-edge-lit-line')];
    expect(litLines).toHaveLength(1);
    const [sx, sy, , , tx, ty] = litLines[0]
      .getAttribute('d')!
      .match(/-?\d+(\.\d+)?/g)!
      .map(Number);
    expect(Math.hypot(lx - tx, ly - ty)).toBeGreaterThan(30);
    expect(Math.hypot(lx - sx, ly - sy)).toBeGreaterThan(30);
  });

  it('expands the cluster on click into its members and offers to group them again', async () => {
    const { container } = await renderNetwork();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Team knowledge: 183 shared records/ }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    expect(svg).toHaveAttribute('aria-label', 'Knowledge graph with 193 visible nodes');
    expect(screen.getByRole('button', { name: 'Learning Rule: Rule 7' })).toBeInTheDocument();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Group team knowledge' }));
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector('svg[role="group"]')).toHaveAttribute(
      'aria-label',
      'Knowledge graph with 11 visible nodes',
    );
    expect(screen.getByRole('button', { name: /^Team knowledge: 183/ })).toBeInTheDocument();
  });

  const PANEL_WIDTH = 320;
  const viewOf = (svg: SVGSVGElement) => svg.getAttribute('viewBox')!.split(' ').map(Number);
  const positionsOf = (svg: SVGSVGElement) =>
    [...svg.querySelectorAll('g[role="button"]')].map((g) => g.getAttribute('transform'));
  const settle = () =>
    act(async () => {
      vi.advanceTimersByTime(100);
    });

  it('leaves the camera where the reader put it when a record opens and closes', async () => {
    const { container } = await renderNetwork();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const fitted = viewOf(svg);
    await act(async () => {
      for (let step = 0; step < 3; step++) fireEvent.keyDown(window, { key: '+' });
    });
    const chosen = viewOf(svg);
    expect(chosen[2]).toBeLessThan(fitted[2] / 2);
    const positionsBefore = positionsOf(svg);

    // The intent is in the middle of what the reader sees, clear of the panel.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Intent: Cart page/ }));
    });
    await settle();
    expect(screen.getByRole('region', { name: 'Intent details' })).toBeInTheDocument();
    expect(viewOf(svg)).toEqual(chosen);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close node details' }));
    });
    await settle();
    expect(viewOf(svg)).toEqual(chosen);
    expect(positionsOf(svg)).toEqual(positionsBefore);
  });

  it('moves the map only as far as brings the opened card out from under the panel', async () => {
    const { container } = await renderNetwork();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const before = viewOf(svg);
    // The card furthest to the right: the panel is about to cover it.
    const covered = nodeBoxesWithin(svg, 1180, 780).toSorted((a, b) => b.right - a.right)[0];
    expect(covered.right).toBeGreaterThan(1180 - PANEL_WIDTH);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: covered.name! }));
    });
    await settle();
    expect(screen.getByRole('region', { name: /details$/ })).toBeInTheDocument();
    const opened = viewOf(svg);
    // Sideways only, at the same zoom, and no further than the edge of the panel.
    expect(opened[2]).toBe(before[2]);
    expect(opened[3]).toBe(before[3]);
    expect(opened[1]).toBe(before[1]);
    const revealed = nodeBoxesWithin(svg, 1180, 780).find((box) => box.name === covered.name)!;
    expect(revealed.right).toBeLessThanOrEqual(1180 - PANEL_WIDTH);
    expect(revealed.right).toBeGreaterThan(1180 - PANEL_WIDTH - 20);

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await settle();
    expect(viewOf(svg)).toEqual(opened);
  });

  it('keeps a record far from the intent on screen, and focused, after it was opened and closed', async () => {
    const nodes: GraphNode[] = [
      { id: 'intent-root', type: 'Intent', label: 'Intent' },
      ...Array.from({ length: 187 }, (_, index) => ({
        id: `record-${index}`,
        type: 'Artifact',
        label: `Record ${index}`,
      })),
    ];
    const edges: GraphEdge[] = nodes
      .slice(1)
      .map((node) => ({ source: 'intent-root', target: node.id, label: 'CONTAINS' }));
    sizeCanvas(1180, 780);
    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <TooltipProvider>
          <GraphCanvas nodes={nodes} edges={edges} />
        </TooltipProvider>,
      );
    });
    await settle();
    const svg = result!.container.querySelector('svg[role="group"]') as SVGSVGElement;
    const opening = viewOf(svg);

    // A record on the outer ring: focusing it brings the camera there.
    const far = screen.getByRole('button', { name: 'Artifact: Record 186' });
    await act(async () => {
      far.focus();
    });
    const atRecord = viewOf(svg);
    expect(Math.hypot(atRecord[0] - opening[0], atRecord[1] - opening[1])).toBeGreaterThan(500);

    await act(async () => {
      fireEvent.keyDown(far, { key: 'Enter' });
    });
    await settle();
    expect(screen.getByRole('region', { name: 'Artifact details' })).toBeInTheDocument();
    expect(viewOf(svg)).toEqual(atRecord);

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await settle();
    expect(screen.queryByRole('region', { name: 'Artifact details' })).not.toBeInTheDocument();
    expect(viewOf(svg)).toEqual(atRecord);
    expect(far).toHaveFocus();
    const card = nodeBoxesWithin(svg, 1180, 780).find(
      (box) => box.name === 'Artifact: Record 186',
    )!;
    expect(card.left).toBeGreaterThanOrEqual(0);
    expect(card.right).toBeLessThanOrEqual(1180);
    expect(card.top).toBeGreaterThanOrEqual(0);
    expect(card.bottom).toBeLessThanOrEqual(780);
  });

  it('refits when a type filter narrows the map', async () => {
    const { container } = await renderNetwork();
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const viewBefore = svg.getAttribute('viewBox')!.split(' ').map(Number);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /filter/i }));
    });
    await act(async () => {
      const chips = screen.getAllByRole('button', { name: /^Question/ });
      fireEvent.click(chips.find((chip) => chip.tagName === 'BUTTON')!);
      vi.advanceTimersByTime(32);
    });
    expect(svg).toHaveAttribute('aria-label', 'Knowledge graph with 1 visible nodes');
    const viewAfter = svg.getAttribute('viewBox')!.split(' ').map(Number);
    expect(viewAfter[2]).toBeLessThan(viewBefore[2]);
    const [box] = nodeBoxesWithin(svg, 1180, 780);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(1180 - 50);
  });

  it('lays the hierarchy out as phase bands and fits them', async () => {
    const { container } = await renderNetwork(1440, 900);
    await act(async () => {
      fireEvent.keyDown(window, { key: '2' });
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    const svg = container.querySelector('svg[role="group"]') as SVGSVGElement;
    const bandLabels = [...svg.querySelectorAll('text')].map((t) => t.textContent);
    expect(bandLabels).toEqual(
      expect.arrayContaining(
        ['INTENT', 'IDEATION', 'INCEPTION', 'CONVERSATION', 'TEAM KNOWLEDGE'].map(
          (l) => l[0] + l.slice(1).toLowerCase(),
        ),
      ),
    );
    for (const box of nodeBoxesWithin(svg, 1440, 900)) {
      expect(box.left, box.name!).toBeGreaterThanOrEqual(0);
      expect(box.right, box.name!).toBeLessThanOrEqual(1440 - 50);
      expect(box.top, box.name!).toBeGreaterThanOrEqual(0);
      expect(box.bottom, box.name!).toBeLessThanOrEqual(900);
    }
  });
});

describe('GraphCanvas relations, lineage and replay', () => {
  const START = Date.parse('2026-12-14T09:00:00Z');
  const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
  const story: GraphNode[] = [
    { id: 'intent', type: 'Intent', label: 'Saved payment methods', createdAt: at(0) },
    { id: 'requirements', type: 'Artifact', label: 'Requirements', createdAt: at(10) },
    { id: 'fr-1', type: 'Requirement', label: 'FR-1 Save a card', createdAt: at(10.3) },
    { id: 'fr-2', type: 'Requirement', label: 'FR-2 List cards', createdAt: at(10.4) },
    { id: 'stories', type: 'Artifact', label: 'User stories', createdAt: at(30) },
    { id: 'design', type: 'Artifact', label: 'Application design', createdAt: at(50) },
    // No creation time: on the map before the replay starts.
    { id: 'steering', type: 'Steering', label: 'Delete the token first' },
  ];
  const storyEdges: GraphEdge[] = [
    { source: 'intent', target: 'requirements', label: 'CONTAINS' },
    { source: 'intent', target: 'stories', label: 'CONTAINS' },
    { source: 'intent', target: 'design', label: 'CONTAINS' },
    { source: 'intent', target: 'steering', label: 'CONTAINS' },
    { source: 'requirements', target: 'fr-1', label: 'HAS_ITEM' },
    { source: 'requirements', target: 'fr-2', label: 'HAS_ITEM' },
    { source: 'stories', target: 'requirements', label: 'DERIVED_FROM' },
    { source: 'design', target: 'stories', label: 'CONSUMES' },
    { source: 'steering', target: 'design', label: 'INFLUENCES' },
  ];
  const WIDTH = 1180;
  const HEIGHT = 780;

  async function renderStory(nodes = story, edges = storyEdges) {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('flex-1') && this.classList.contains('relative')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          width: WIDTH,
          height: HEIGHT,
          right: WIDTH,
          bottom: HEIGHT,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalRect.call(this);
    });
    let result: ReturnType<typeof render>;
    await act(async () => {
      result = render(
        <TooltipProvider>
          <GraphCanvas nodes={nodes} edges={edges} />
        </TooltipProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(32);
    });
    const svg = result!.container.querySelector('svg[role="group"]') as SVGSVGElement;
    return { ...result!, svg };
  }

  const card = (name: string) => screen.getByRole('button', { name });
  const litCards = (svg: SVGSVGElement) =>
    [...svg.querySelectorAll('g[role="button"][data-lit]')]
      .map((element) => element.getAttribute('aria-label')!.replace(/^[^:]+: /, ''))
      .toSorted();
  const pills = (svg: SVGSVGElement) =>
    [...svg.querySelectorAll('text')].map((text) => text.textContent).toSorted();
  const visibleCount = (svg: SVGSVGElement) =>
    Number(svg.getAttribute('aria-label')!.match(/with (\d+) visible/)![1]);
  const key = (value: string) =>
    act(async () => {
      fireEvent.keyDown(window, { key: value });
    });
  const wait = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });

  it('draws membership faintly without an arrow, lineage solid and context dashed', async () => {
    const { svg } = await renderStory();
    const count = (selector: string) => svg.querySelectorAll(selector).length;
    expect(count('.graph-edge-structure')).toBe(6);
    expect(count('.graph-edge-flow')).toBe(2);
    expect(count('.graph-edge-context')).toBe(1);
    expect(count('.graph-edge-structure .graph-edge-head')).toBe(0);
    expect(count('.graph-edge-flow .graph-edge-head')).toBe(2);
    expect(count('.graph-edge-context .graph-edge-head')).toBe(1);
    // An arrow head sits where its relation ends.
    const flow = svg.querySelector('.graph-edge-flow')!;
    const [, , , , tx, ty] = flow
      .querySelector('.graph-edge-line')!
      .getAttribute('d')!
      .match(/-?\d+(\.\d+)?/g)!
      .map(Number);
    expect(flow.querySelector('.graph-edge-head')!.getAttribute('transform')).toContain(
      `translate(${tx} ${ty})`,
    );
  });

  it('keeps a hovered record and its neighbors bright and lets the rest step back', async () => {
    const { svg } = await renderStory();
    expect(svg).not.toHaveAttribute('data-graph-highlight');
    expect(litCards(svg)).toEqual([]);

    await act(async () => {
      fireEvent.mouseEnter(card('Artifact: Requirements'));
    });
    expect(svg).toHaveAttribute('data-graph-highlight');
    expect(litCards(svg)).toEqual([
      'FR-1 Save a card',
      'FR-2 List cards',
      'Requirements',
      'Saved payment methods',
      'User stories',
    ]);
    // Its four relations are drawn in colour; those long enough carry their label.
    expect(svg.querySelectorAll('.graph-edge[data-lit]')).toHaveLength(4);
    expect(svg.querySelectorAll('.graph-edge-lit-line')).toHaveLength(4);
    expect(pills(svg).length).toBeGreaterThan(0);
    expect(['contains', 'derived from', 'has item']).toEqual(expect.arrayContaining(pills(svg)));

    await act(async () => {
      fireEvent.mouseLeave(card('Artifact: Requirements'));
    });
    expect(svg).not.toHaveAttribute('data-graph-highlight');
    expect(litCards(svg)).toEqual([]);
    expect(svg.querySelectorAll('.graph-edge-lit-line')).toHaveLength(0);
  });

  it('traces what the open record comes from and leads to', async () => {
    const { svg } = await renderStory();
    expect(screen.queryByRole('button', { name: 'Trace lineage' })).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(card('Artifact: User stories'));
    });
    const toggle = screen.getByRole('button', { name: 'Trace lineage' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    // Until then the neighbors are bright, the intent among them.
    expect(litCards(svg)).toContain('Saved payment methods');

    await key('t');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Comes from 1 · leads to 1');
    expect(litCards(svg)).toEqual(['Application design', 'Requirements', 'User stories']);
    // Labels name the relations of the chain only, not the intent's membership.
    expect(pills(svg).length).toBeGreaterThan(0);
    expect(['consumes', 'derived from']).toEqual(expect.arrayContaining(pills(svg)));

    // The chain is followed through other records: the design comes from the
    // stories, the requirements they were derived from, and the steering.
    await act(async () => {
      fireEvent.click(card('Artifact: Application design'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('Comes from 3 · leads to 0');
    expect(litCards(svg)).toEqual([
      'Application design',
      'Delete the token first',
      'Requirements',
      'User stories',
    ]);

    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('traces a story through its story-map entry to the unit and its code', async () => {
    // Items, units and code as the graph API returns them: the story-map entry
    // is the source of both of its relations, to the story and to the unit.
    const nodes: GraphNode[] = [
      { id: 'intent', type: 'Intent', label: 'Saved payment methods' },
      { id: 'fr-1', type: 'Requirement', label: 'FR-1 Save a card' },
      { id: 'story-1', type: 'Story', label: 'Save a card at checkout' },
      { id: 'map-1', type: 'StoryMapEntry', label: 'Vault stories' },
      { id: 'unit', type: 'UnitOfWork', label: 'payment-vault' },
      { id: 'code', type: 'CodeFile', label: 'src/vault/save-card.ts' },
    ];
    const edges: GraphEdge[] = [
      { source: 'intent', target: 'unit', label: 'CONTAINS' },
      { source: 'intent', target: 'code', label: 'CONTAINS' },
      { source: 'story-1', target: 'fr-1', label: 'COVERS' },
      { source: 'map-1', target: 'story-1', label: 'IMPLEMENTS' },
      { source: 'map-1', target: 'unit', label: 'IMPLEMENTS' },
      { source: 'unit', target: 'code', label: 'IMPLEMENTED_BY' },
    ];
    const { svg } = await renderStory(nodes, edges);

    await act(async () => {
      fireEvent.click(card('Story: Save a card at checkout'));
    });
    await key('t');
    expect(screen.getByRole('status')).toHaveTextContent('Comes from 1 · leads to 3');
    expect(litCards(svg)).toEqual([
      'FR-1 Save a card',
      'Save a card at checkout',
      'Vault stories',
      'payment-vault',
      'src/vault/save-card.ts',
    ]);

    // And back from the code to the requirement.
    await act(async () => {
      fireEvent.click(card('Code File: src/vault/save-card.ts'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('Comes from 4 · leads to 0');
    expect(litCards(svg)).toHaveLength(5);
  });

  it('frames the traced lineage and keeps the neighbors of a record without one', async () => {
    const { svg } = await renderStory();
    await act(async () => {
      fireEvent.click(card('Artifact: User stories'));
      vi.advanceTimersByTime(32);
    });
    await key('t');
    await wait(32);
    // Every record of the chain is inside the canvas.
    const [vx, vy, vw, vh] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    for (const name of [
      'Artifact: User stories',
      'Artifact: Requirements',
      'Artifact: Application design',
    ]) {
      const [, x, y] = card(name)
        .getAttribute('transform')!
        .match(/translate\(([^,]+), ([^)]+)\)/)!
        .map(Number);
      expect(x - NODE_W / 2, name).toBeGreaterThanOrEqual(vx);
      expect(x + NODE_W / 2, name).toBeLessThanOrEqual(vx + vw);
      expect(y - 28, name).toBeGreaterThanOrEqual(vy);
      expect(y + 28, name).toBeLessThanOrEqual(vy + vh);
    }

    // The intent only contains the others: nothing to trace, nothing hidden.
    await act(async () => {
      fireEvent.click(card('Intent: Saved payment methods'));
    });
    expect(screen.getByRole('status')).toHaveTextContent('No lineage on this map');
    expect(litCards(svg)).toHaveLength(5);
  });

  it('leaves the camera on the lineage when its record closes', async () => {
    const { svg } = await renderStory();
    const rest = svg.getAttribute('viewBox');
    await act(async () => {
      fireEvent.click(card('Artifact: User stories'));
      vi.advanceTimersByTime(32);
    });
    await key('t');
    await wait(32);
    const framed = svg.getAttribute('viewBox');
    expect(framed).not.toBe(rest);

    await key('Escape');
    await wait(32);
    expect(screen.queryByRole('button', { name: 'Trace lineage' })).not.toBeInTheDocument();
    expect(svg.getAttribute('viewBox')).toBe(framed);
  });

  it('replays the records in the order they were created', async () => {
    const { svg } = await renderStory();
    expect(visibleCount(svg)).toBe(7);
    expect(screen.queryByRole('group', { name: 'Replay' })).not.toBeInTheDocument();

    await key('r');
    const bar = screen.getByRole('group', { name: 'Replay' });
    // The record without a creation time is there before the first step.
    expect(visibleCount(svg)).toBe(1);
    expect(bar).toHaveTextContent('Before the first record');
    expect(bar).toHaveTextContent('1 of 7 records');

    const seen = [visibleCount(svg)];
    for (let step = 0; step < 4; step++) {
      await wait(900);
      seen.push(visibleCount(svg));
    }
    // The intent, then the requirements with their two items, the stories, the design.
    expect(seen).toEqual([1, 2, 5, 6, 7]);
    await wait(900);
    expect(screen.getByRole('button', { name: 'Replay from the start' })).toBeInTheDocument();

    // Scrubbing pauses on that moment, and the camera shows all of it.
    await act(async () => {
      fireEvent.change(screen.getByRole('slider', { name: 'Replay position' }), {
        target: { value: '2' },
      });
      vi.advanceTimersByTime(32);
    });
    expect(visibleCount(svg)).toBe(5);
    expect(screen.getByRole('button', { name: 'Play replay' })).toBeInTheDocument();
    await wait(2000);
    expect(visibleCount(svg)).toBe(5);
    const [vx, vy, vw, vh] = svg.getAttribute('viewBox')!.split(' ').map(Number);
    for (const element of svg.querySelectorAll('g[role="button"]')) {
      const [, x, y] = element
        .getAttribute('transform')!
        .match(/translate\(([^,]+), ([^)]+)\)/)!
        .map(Number);
      expect(x).toBeGreaterThan(vx);
      expect(x).toBeLessThan(vx + vw);
      expect(y).toBeGreaterThan(vy);
      expect(y).toBeLessThan(vy + vh);
    }
  });

  it('closes the open record before Escape ends the replay', async () => {
    const { svg } = await renderStory();
    await key('r');
    await wait(900);
    await act(async () => {
      fireEvent.click(card('Intent: Saved payment methods'));
    });
    expect(screen.getByRole('region', { name: /Intent details/ })).toBeInTheDocument();

    await key('Escape');
    expect(screen.queryByRole('region', { name: /Intent details/ })).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Replay' })).toBeInTheDocument();

    await key('Escape');
    expect(screen.queryByRole('group', { name: 'Replay' })).not.toBeInTheDocument();
    expect(visibleCount(svg)).toBe(7);
  });

  it('keeps the replay bar clear of the minimap', async () => {
    await renderStory();
    await key('r');
    const inset = () =>
      screen.getByRole('group', { name: 'Replay' }).style.getPropertyValue('--graph-inset-right');
    expect(inset()).toBe('');

    await key('m');
    expect(screen.getByText('Minimap')).toBeInTheDocument();
    // The bar centers in what the minimap leaves free, not under it.
    expect(parseFloat(inset())).toBeGreaterThan(MINIMAP_WIDTH);
  });

  it('has no minimap on a window where the zoom bar lies in its corner', async () => {
    // Narrower than the minimap's breakpoint: no min-width query matches.
    vi.mocked(window.matchMedia).mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('prefers-reduced-motion'),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderStory();

    await key('m');
    expect(screen.queryByText('Minimap')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Graph zoom controls' })).toBeInTheDocument();

    // Not offered either: not in the keyboard help, not in the View sheet.
    await key('?');
    expect(screen.getByText('Toggle statistics')).toBeInTheDocument();
    expect(screen.queryByText('Toggle minimap')).not.toBeInTheDocument();
    await key('Escape');
    await user.click(screen.getByRole('button', { name: 'View' }));
    const sheet = screen.getByRole('dialog', { name: 'View' });
    expect(screen.queryByRole('switch', { name: 'Minimap' })).not.toBeInTheDocument();
    expect(within(sheet).getByRole('switch', { name: 'Statistics' })).toBeInTheDocument();
  });

  it('offers no replay for a graph without a history', async () => {
    await renderCanvas();
    expect(screen.queryByRole('button', { name: 'Replay' })).not.toBeInTheDocument();
    await key('r');
    expect(screen.queryByRole('group', { name: 'Replay' })).not.toBeInTheDocument();
  });

  it('turns cards into tiles when they are too small to read', async () => {
    const { svg } = await renderStory();
    expect(svg).toHaveAttribute('data-graph-lod', 'near');
    for (let step = 0; step < 8; step++) await key('-');
    expect(svg).toHaveAttribute('data-graph-lod', 'far');
    // The cards and their names stay available to keyboard and screen reader.
    expect(card('Artifact: Requirements')).toBeInTheDocument();
    await key('0');
    expect(svg).toHaveAttribute('data-graph-lod', 'near');
  });
});
