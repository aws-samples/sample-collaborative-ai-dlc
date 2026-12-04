import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { IntentStageDependencies, StageDependenciesSheet } from './IntentPhaseDiagram';

type Globals = {
  depRows?: unknown[];
  depCompiled?: unknown;
  depDetail?: unknown;
  depPhases?: unknown[] | null;
  openStageDetails?: (key: string | null) => void;
};
const g = globalThis as Globals;

vi.mock('@/contexts/IntentContext', () => ({
  stageRowKey: (row: { stageId: string; stageInstanceId: string | null }) =>
    row.stageInstanceId ?? row.stageId,
  useIntent: () => ({
    intentId: 'intent-1',
    stageRows: g.depRows ?? [],
    compiled: g.depCompiled ?? null,
    detail: g.depDetail ?? null,
    workflowPhases: g.depPhases ?? null,
    initializationPhasePaths: new Set(
      ((g.depPhases ?? []) as { phaseId: string; path: string }[])
        .filter((p) => p.phaseId === 'initialization')
        .map((p) => p.path),
    ),
    phaseNameOf: (path: string) =>
      ((g.depPhases ?? []) as { path: string; name: string }[]).find((p) => p.path === path)
        ?.name ?? path,
    openStageDetails: g.openStageDetails ?? vi.fn(),
  }),
}));

beforeEach(() => {
  g.depPhases = null;
  g.openStageDetails = undefined;
  g.depRows = [
    { stageId: 'reverse-engineering', state: 'SUCCEEDED', planned: true },
    { stageId: 'requirements-analysis', state: 'WAITING_FOR_HUMAN', planned: true },
    { stageId: 'code-generation', state: 'PENDING', planned: true },
  ];
  g.depDetail = { intent: { scope: 'bugfix' } };
  g.depCompiled = {
    scopeGrid: {
      bugfix: {
        'reverse-engineering': 'EXECUTE',
        'requirements-analysis': 'EXECUTE',
        'code-generation': 'EXECUTE',
        'user-stories': 'SKIP',
      },
    },
    graph: {
      nodes: [
        'reverse-engineering',
        'requirements-analysis',
        'code-generation',
        'user-stories',
      ].map((stageId, order) => ({ stageId, phasePath: '02', order })),
      edges: [],
    },
  };
});

// The dependency view opens in a full-width sheet with a truthful summary
// and a legend limited to the states actually present.
describe('StageDependenciesSheet', () => {
  it('opens a sheet with an in-scope summary, a present-states legend and the graph', async () => {
    render(
      <StageDependenciesSheet>
        <svg data-testid="graph" />
      </StageDependenciesSheet>,
    );

    expect(screen.queryByTestId('graph')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));

    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    expect(sheet).toHaveTextContent('1 of 3 stages completed · 1 stage not selected');
    expect(within(sheet).getByTestId('graph')).toBeInTheDocument();

    const legend = within(sheet).getByRole('list', { name: 'Legend' });
    expect(within(legend).getByText('Completed')).toBeInTheDocument();
    expect(within(legend).getByText('Waiting for input')).toBeInTheDocument();
    expect(within(legend).getByText('Not started')).toBeInTheDocument();
    expect(within(legend).queryByText('Not selected')).not.toBeInTheDocument();
    expect(within(legend).queryByText('Failed')).not.toBeInTheDocument();
    expect(within(legend).queryByText('Running')).not.toBeInTheDocument();
  });

  it('is controllable and accepts a custom trigger label', async () => {
    const onOpenChange = vi.fn();
    render(
      <StageDependenciesSheet open={false} onOpenChange={onOpenChange} triggerLabel="Dependencies">
        <svg data-testid="graph" />
      </StageDependenciesSheet>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Dependencies' }));
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

// The Overview's self-contained dependency view — display names on
// nodes, in-plan counts matching the usage card, selection handed to the list.
describe('IntentStageDependencies', () => {
  it('keeps the arrow legend stable across hover and hides dependency types outside the run', async () => {
    const user = userEvent.setup();
    (g.depCompiled as { graph: { edges: unknown[] } }).graph.edges = [
      { from: 'reverse-engineering', to: 'requirements-analysis', kind: 'requires' },
      { from: 'reverse-engineering', to: 'requirements-analysis', kind: 'data' },
      { from: 'requirements-analysis', to: 'code-generation', kind: 'data' },
      { from: 'user-stories', to: 'code-generation', kind: 'blocks' },
    ];
    render(<IntentStageDependencies />);
    await user.click(screen.getByRole('button', { name: 'View stage dependencies' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    const first = await within(sheet).findByRole('button', { name: 'Reverse Engineering' });
    const last = within(sheet).getByRole('button', { name: 'Code Generation' });
    const legend = within(sheet).getByRole('list', { name: 'Legend' });
    expect(within(legend).getByText('Prerequisite')).toBeVisible();
    expect(within(legend).getByText('Document input')).toBeVisible();
    expect(within(legend).queryByText('Blocking dependency')).not.toBeInTheDocument();
    const labels = legend.textContent;
    expect(sheet.querySelectorAll('[data-edge]')).toHaveLength(0);
    await user.hover(first);
    expect(sheet.querySelectorAll('[data-edge]')).toHaveLength(1);
    expect(legend.textContent).toBe(labels);
    await user.hover(last);
    expect(sheet.querySelectorAll('[data-edge]')).toHaveLength(1);
    expect(legend.textContent).toBe(labels);
    await user.hover(within(sheet).getByRole('heading', { name: 'Stage dependencies' }));
    expect(sheet.querySelectorAll('[data-edge]')).toHaveLength(0);
    expect(legend.textContent).toBe(labels);
  });

  it.each([
    ['PENDING', 'Not started'],
    ['SKIPPED', 'Skipped'],
    ['SUCCEEDED', 'Completed'],
    ['RUNNING', 'Running'],
    ['WAITING_FOR_HUMAN', 'Waiting for input'],
    ['FAILED', 'Failed'],
  ])('matches the %s legend swatch to its visible stage block', async (state, label) => {
    g.depRows = [{ stageId: 'code-generation', state, planned: true }];
    render(<IntentStageDependencies />);
    await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    const node = await within(sheet).findByRole('button', { name: 'Code Generation' });
    const card = node.querySelector('rect')!;
    const legend = within(sheet).getByRole('list', { name: 'Legend' });
    const swatch = within(legend).getByText(label).closest('li')!.querySelector('svg')!;
    const sample = swatch.querySelector('rect')!;
    for (const attr of ['fill', 'stroke', 'stroke-width', 'stroke-dasharray']) {
      expect(sample.getAttribute(attr)).toBe(card.getAttribute(attr));
    }
    expect(swatch.getAttribute('opacity')).toBe(node.getAttribute('opacity'));
    expect(swatch.classList.contains('animate-pulse-subtle')).toBe(
      node.classList.contains('animate-pulse-subtle'),
    );
    if (state === 'PENDING') expect(sample).not.toHaveAttribute('stroke-dasharray');
    if (state === 'SKIPPED') expect(sample).toHaveAttribute('stroke-dasharray', '4 3');
  });

  it.each([1, 5])(
    'counts %i distinct units per phase across repeated stages, including pending units',
    async (count) => {
      g.depPhases = [
        { phaseId: 'inception', path: '01', name: 'Inception' },
        { phaseId: 'construction', path: '02', name: 'Construction' },
      ];
      const stages = ['functional-design', 'code-generation'];
      g.depCompiled = {
        scopeGrid: {
          bugfix: Object.fromEntries(
            ['reverse-engineering', ...stages].map((id) => [id, 'EXECUTE']),
          ),
        },
        graph: {
          nodes: [
            { stageId: 'reverse-engineering', phasePath: '01', order: 0 },
            ...stages.map((stageId, order) => ({
              stageId,
              phasePath: '02',
              order,
              forEach: 'unit-of-work',
            })),
          ],
          edges: [],
        },
      };
      g.depRows = [
        { stageId: 'reverse-engineering', state: 'SUCCEEDED', planned: true },
        ...stages.flatMap((stageId) =>
          Array.from({ length: count }, (_, index) => ({
            stageId,
            unitSlug: `unit-${index}`,
            state: index === 0 ? 'SUCCEEDED' : 'PENDING',
            planned: true,
          })),
        ),
      ];
      render(<IntentStageDependencies />);
      await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
      expect(
        await within(sheet).findByText(`Construction (${count} ${count === 1 ? 'unit' : 'units'})`),
      ).toBeVisible();
      expect(within(sheet).getByText('Inception')).toBeVisible();
      expect(sheet).not.toHaveTextContent('Inception (');
    },
  );

  it.each(['touch', 'keyboard'])(
    'keeps dependencies visible until stage details are opened with %s',
    async (input) => {
      const openStageDetails = vi.fn();
      g.openStageDetails = openStageDetails;
      g.depRows = [
        {
          stageId: 'reverse-engineering',
          stageInstanceId: 'si-re',
          state: 'SUCCEEDED',
          planned: true,
          phase: '02',
        },
        {
          stageId: 'requirements-analysis',
          stageInstanceId: 'si-ra',
          state: 'WAITING_FOR_HUMAN',
          planned: true,
          phase: '02',
        },
        {
          stageId: 'code-generation',
          stageInstanceId: null,
          state: 'PENDING',
          planned: true,
          phase: '02',
        },
        { stageId: 'state-init', stageInstanceId: 'si-init', state: 'SUCCEEDED', planned: false },
      ];
      g.depPhases = [
        { phaseId: 'initialization', path: '01', name: 'Initialization' },
        { phaseId: 'inception', path: '02', name: 'Inception' },
      ];
      (g.depCompiled as { graph: { edges: unknown[] } }).graph.edges = [
        { from: 'reverse-engineering', to: 'requirements-analysis', kind: 'requires' },
      ];

      render(<IntentStageDependencies />);

      await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
      expect(sheet).toHaveTextContent('1 of 3 stages completed');

      const node = await within(sheet).findByRole('button', { name: 'Reverse Engineering' });
      expect(sheet).not.toHaveTextContent('reverse-engineering');
      expect(within(sheet).queryByRole('button', { name: /state.init/i })).not.toBeInTheDocument();

      expect(sheet.querySelector('[data-edge]')).toBeNull();
      if (input === 'touch') {
        await userEvent.pointer([{ keys: '[TouchA>]', target: node }, { keys: '[/TouchA]' }]);
      } else {
        node.focus();
        await userEvent.keyboard('{Enter}');
      }
      expect(sheet).toBeVisible();
      expect(openStageDetails).not.toHaveBeenCalled();
      expect(
        sheet.querySelector('[data-edge="reverse-engineering->requirements-analysis"]'),
      ).not.toBeNull();
      const openDetail = within(sheet).getByRole('button', { name: /Open stage detail/ });
      expect(openDetail).toHaveFocus();
      await userEvent.click(openDetail);
      expect(openStageDetails).toHaveBeenCalledWith('si-re');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    },
  );

  it('updates the open unit chooser and opens a stage instance created while it was open', async () => {
    const openStageDetails = vi.fn();
    g.openStageDetails = openStageDetails;
    g.depRows = [
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-a',
        unitSlug: 'payments',
        state: 'SUCCEEDED',
        planned: true,
      },
      {
        stageId: 'code-generation',
        stageInstanceId: null,
        unitSlug: 'search',
        state: 'PENDING',
        planned: true,
      },
    ];
    const { rerender } = render(<IntentStageDependencies />);
    await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Code Generation' }));
    expect(within(sheet).getByRole('button', { name: /Search.*Not started/ })).toBeVisible();
    g.depRows = [
      g.depRows[0],
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-b',
        unitSlug: 'search',
        state: 'RUNNING',
        planned: true,
      },
    ];
    rerender(<IntentStageDependencies />);
    const running = within(sheet).getByRole('button', { name: /Search.*Running/ });
    expect(within(sheet).queryByRole('button', { name: /Search.*Not started/ })).toBeNull();
    await userEvent.click(running);
    expect(openStageDetails).toHaveBeenCalledWith('si-b');
  });

  it.each([
    ['SUCCEEDED', 'Completed'],
    ['PENDING', 'Not started'],
  ])(
    'includes a skipped unit in the legend only while its chooser is visible beside the %s node',
    async (state, label) => {
      g.depRows = [
        {
          stageId: 'code-generation',
          stageInstanceId: 'si-payments',
          unitSlug: 'payments',
          state,
          planned: true,
        },
        {
          stageId: 'code-generation',
          stageInstanceId: 'si-search',
          unitSlug: 'search',
          state: 'SKIPPED',
          planned: true,
        },
        { stageId: 'reverse-engineering', state: 'SUCCEEDED', planned: true },
        { stageId: 'hidden-stage', state: 'FAILED', planned: false },
      ];
      render(<IntentStageDependencies />);
      await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
      const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
      expect(await within(sheet).findByRole('button', { name: 'Code Generation' })).toHaveAttribute(
        'data-stage-status',
        state,
      );
      const legend = within(sheet).getByRole('list', { name: 'Legend' });
      expect(within(legend).getByText(label)).toBeVisible();
      expect(within(legend).queryByText('Skipped')).not.toBeInTheDocument();
      expect(within(legend).queryByText('Failed')).not.toBeInTheDocument();
      await userEvent.click(within(sheet).getByRole('button', { name: 'Code Generation' }));
      const skippedUnit = within(sheet).getByRole('button', { name: /Search.*Skipped/ });
      expect(skippedUnit).toBeVisible();
      const skippedLegend = within(legend).getByText('Skipped').closest('li')!;
      expect(skippedLegend).toBeVisible();
      expect(skippedUnit.querySelector('rect')).toHaveAttribute('stroke-dasharray', '4 3');
      expect(skippedLegend.querySelector('rect')).toHaveAttribute('stroke-dasharray', '4 3');
      await userEvent.click(within(sheet).getByRole('button', { name: 'Reverse Engineering' }));
      expect(within(legend).queryByText('Skipped')).not.toBeInTheDocument();
    },
  );

  it('shows an entirely skipped stage as skipped and counts skips separately from completion', async () => {
    g.depRows = [
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-a',
        unitSlug: 'payments',
        state: 'SKIPPED',
        planned: true,
      },
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-b',
        unitSlug: 'search',
        state: 'SKIPPED',
        planned: true,
      },
    ];
    render(<IntentStageDependencies />);
    await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    expect(await within(sheet).findByRole('button', { name: 'Code Generation' })).toHaveAttribute(
      'data-stage-status',
      'SKIPPED',
    );
    expect(sheet).toHaveTextContent('0 of 2 stages completed · 2 stages skipped');
    expect(
      within(within(sheet).getByRole('list', { name: 'Legend' })).getByText('Skipped'),
    ).toBeVisible();
  });

  it('asks which unit to open when one stage ran for several units, the failed one first and focused', async () => {
    const openStageDetails = vi.fn();
    g.openStageDetails = openStageDetails;
    g.depRows = [
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-cg-a',
        unitSlug: 'payments',
        state: 'SUCCEEDED',
        planned: true,
        phase: '02',
      },
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-cg-b',
        unitSlug: 'search',
        state: 'FAILED',
        planned: true,
        phase: '02',
      },
      {
        stageId: 'code-generation',
        stageInstanceId: 'si-cg-c',
        unitSlug: 'cart',
        state: 'RUNNING',
        planned: true,
        phase: '02',
      },
    ];

    render(<IntentStageDependencies />);
    await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Code Generation' }));

    // Nothing is opened on the unit's behalf.
    expect(openStageDetails).not.toHaveBeenCalled();
    const chooser = within(sheet).getByRole('group', { name: 'Choose a unit for Code Generation' });
    expect(chooser).toHaveTextContent(
      'Code Generation runs once per unit (3 units). Choose a unit to view its run.',
    );
    const options = within(chooser).getAllByRole('button');
    // The failed unit comes first, before a running one; it takes the focus.
    expect(options.map((o) => o.textContent)).toEqual([
      'SearchFailed',
      'CartRunning',
      'PaymentsCompleted',
    ]);
    expect(options[0]).toHaveFocus();

    await userEvent.click(options[0]);
    expect(openStageDetails).toHaveBeenCalledWith('si-cg-b');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('says there is no graph data yet when the workflow has not compiled', async () => {
    g.depCompiled = null;
    render(<IntentStageDependencies />);

    await userEvent.click(screen.getByRole('button', { name: 'View stage dependencies' }));
    const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
    expect(within(sheet).getByText('No graph data yet.')).toBeInTheDocument();
    expect(within(sheet).queryByRole('button', { name: 'Reverse Engineering' })).toBeNull();
  });
});
