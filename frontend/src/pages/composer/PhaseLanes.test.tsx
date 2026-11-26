import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { PhaseLanes } from './PhaseLanes';
import type { Block } from '@/services/blocks';
import type { AutonomyLevel, PhaseNode, Placement } from '@/services/workflows';

const phases: PhaseNode[] = [
  {
    phaseId: 'construction',
    name: 'Construction',
    kind: 'phase',
    path: '01',
    parentPath: null,
    order: 1,
  },
];

const placements: Placement[] = [
  {
    stageId: 'code-generation',
    stageTenant: 'SYSTEM',
    pinnedVersion: null,
    phasePath: '01',
    order: 0,
    scopeMembership: { feature: 'EXECUTE' },
  },
];

const stagesById = {
  'code-generation': {
    id: 'code-generation',
    blockId: 'code-generation',
    name: 'Code Generation',
    phase: 'construction',
    forEach: 'unit-of-work',
    execution: 'CONDITIONAL',
  },
} as unknown as Record<string, Block>;

describe('PhaseLanes', () => {
  const handlers = {
    onDropStage: vi.fn(),
    onReorderPlacement: vi.fn(),
    onRemovePlacement: vi.fn(),
    onAddPhase: vi.fn(),
    onStartPhaseRename: vi.fn(),
    onCancelPhaseRename: vi.fn(),
    onRenamePhase: vi.fn(),
    onRemovePhase: vi.fn(),
    onApplySkeleton: vi.fn(),
    onOpenStage: vi.fn(),
  };

  it('states a common review policy once, but keeps differing stage policies visible', () => {
    const board = (secondLevel: AutonomyLevel) => (
      <PhaseLanes
        phases={phases}
        placements={[...placements, { ...placements[0], stageId: 'review', order: 1 }]}
        stagesById={stagesById}
        readOnly
        compiled={{
          scopeGrid: {},
          autonomy: {
            perStage: { 'code-generation': 'human-gated', review: secondLevel },
            rollup: {
              selfHalting: Number(secondLevel === 'self-halting'),
              mixed: 0,
              humanGated: secondLevel === 'human-gated' ? 2 : 1,
              total: 2,
            },
          },
          graph: {
            nodes: [],
            edges: [],
            cycles: [],
            danglingConsumes: [],
            orphanProduces: [],
            unknownArtifacts: [],
            acyclic: true,
          },
          rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
        }}
        editingPhasePath={null}
        {...handlers}
      />
    );
    const { rerender } = render(board('human-gated'));
    expect(screen.queryByText('Every stage requires human approval')).not.toBeInTheDocument();
    expect(screen.queryByText('Human gate')).not.toBeInTheDocument();
    rerender(board('self-halting'));
    expect(screen.queryByText('Every stage requires human approval')).not.toBeInTheDocument();
    // Human approval is the default; only the exception is marked on its card.
    expect(screen.queryByText('Human gate')).not.toBeInTheDocument();
    expect(screen.getByText('Auto')).toBeVisible();
  });

  it('shows no per-lane stage count', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      ...placements[0],
      stageId: `stage-${index}`,
      order: index,
    }));
    render(
      <PhaseLanes
        phases={phases}
        placements={many}
        stagesById={{}}
        readOnly
        compiled={null}
        {...handlers}
        editingPhasePath={null}
      />,
    );

    const region = screen.getByRole('region', { name: 'Workflow phase lanes' });
    expect(within(region).queryByText('12 stages')).not.toBeInTheDocument();
    expect(within(region).getAllByRole('button', { name: /^Open stage/ })).toHaveLength(12);
  });

  it('shows a stage whose phase was removed in Unphased, as the removal dialog says', () => {
    // PUT /phases keeps the placements, so they still carry the removed path.
    render(
      <PhaseLanes
        phases={phases}
        placements={[...placements, { ...placements[0], stageId: 'orphan', phasePath: '02' }]}
        stagesById={{
          ...stagesById,
          orphan: { id: 'orphan', blockId: 'orphan', name: 'Orphan stage' } as unknown as Block,
        }}
        readOnly
        compiled={null}
        {...handlers}
        editingPhasePath={null}
      />,
    );

    expect(screen.getByText('Unphased')).toBeInTheDocument();
    const orphan = screen.getByRole('button', { name: 'Open stage Orphan stage' });
    // In the Unphased lane, not in a phase lane.
    expect(orphan.closest('[data-phase-path]')).toBeNull();
  });

  it('moves a stage to the end of the phase it is moved to', async () => {
    const user = userEvent.setup();
    const onReorderPlacement = vi.fn();
    const twoPhases: PhaseNode[] = [
      ...phases,
      { ...phases[0], phaseId: 'operation', name: 'Operation', path: '02', order: 2 },
    ];
    const target = ['a', 'b', 'c'].map((stageId, order) => ({
      ...placements[0],
      stageId,
      phasePath: '02',
      order,
    }));
    render(
      <PhaseLanes
        phases={twoPhases}
        placements={[...placements, ...target]}
        stagesById={stagesById}
        readOnly={false}
        compiled={null}
        {...handlers}
        onReorderPlacement={onReorderPlacement}
        editingPhasePath={null}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Stage actions for Code Generation' }));
    await user.hover(screen.getByRole('menuitem', { name: 'Move to phase' }));
    await user.keyboard('{ArrowRight}');
    // The submenu opens on the first phase it can move to (Operation).
    expect(await screen.findByRole('menuitem', { name: 'Operation' })).toHaveFocus();
    await user.keyboard('{Enter}');
    const [stageId, phasePath, index] = onReorderPlacement.mock.calls[0];
    expect([stageId, phasePath]).toEqual(['code-generation', '02']);
    // Past the three stages already there, not at the source lane's size.
    expect(index).toBeGreaterThanOrEqual(target.length);
  });

  it('leaves room under the lanes for the sticky Unphased bar so the last card row is never covered', () => {
    render(
      <PhaseLanes
        phases={phases}
        placements={placements}
        stagesById={stagesById}
        readOnly={false}
        compiled={null}
        {...handlers}
        editingPhasePath={null}
      />,
    );
    const region = screen.getByRole('region', { name: 'Workflow phase lanes' });
    expect(screen.getByText('Drop a stage here to take it out of its phase')).toBeInTheDocument();
    expect(region).toHaveAttribute('data-unphased-strip', 'true');
    expect(region).toHaveClass('md:pb-14');
  });

  it('shows the full long phase name without editing or drag prompts in a read-only workflow', () => {
    const longName =
      'Discover stakeholder goals, system boundaries, and existing service contracts';
    render(
      <PhaseLanes
        phases={[{ ...phases[0], name: longName }]}
        placements={placements}
        stagesById={stagesById}
        readOnly
        compiled={null}
        {...handlers}
        editingPhasePath={null}
      />,
    );

    const region = screen.getByRole('region', { name: 'Workflow phase lanes' });
    expect(within(region).getByText(longName)).toBeVisible();
    expect(within(region).queryByRole('button', { name: /Rename phase|Add phase/ })).toBeNull();
    expect(within(region).queryByText('Drop stages here')).toBeNull();
  });

  it('keeps stage warnings summarized until opened while preserving the full issue text', async () => {
    const user = userEvent.setup();
    render(
      <PhaseLanes
        phases={phases}
        placements={placements}
        stagesById={stagesById}
        readOnly
        compiled={null}
        branchIssues={{ 'code-generation': ['parallel section has no in-scope producer'] }}
        onDropStage={handlers.onDropStage}
        onReorderPlacement={handlers.onReorderPlacement}
        onRemovePlacement={handlers.onRemovePlacement}
        onAddPhase={handlers.onAddPhase}
        editingPhasePath={null}
        onStartPhaseRename={handlers.onStartPhaseRename}
        onCancelPhaseRename={handlers.onCancelPhaseRename}
        onRenamePhase={handlers.onRenamePhase}
        onRemovePhase={handlers.onRemovePhase}
        onApplySkeleton={handlers.onApplySkeleton}
        onOpenStage={handlers.onOpenStage}
      />,
    );

    expect(screen.getByText(/unit branch/i)).toBeInTheDocument();
    expect(screen.getByText('1 validation issue')).toBeInTheDocument();
    expect(
      screen.queryByText(/parallel section has no in-scope producer/i),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /1 validation issue/ }));
    expect(screen.getByText(/parallel section has no in-scope producer/i)).toBeInTheDocument();
  });

  it('keeps the stage title readable and groups stage actions in one menu', async () => {
    const user = userEvent.setup();
    const onReorderPlacement = vi.fn();
    const onRemovePlacement = vi.fn();
    const onOpenStage = vi.fn();
    const twoPlacements: Placement[] = [
      ...placements,
      {
        ...placements[0],
        stageId: 'test-stage',
        order: 1,
      },
    ];
    const twoStages = {
      ...stagesById,
      'test-stage': { ...stagesById['code-generation'], id: 'test-stage', name: 'Test stage' },
    } as unknown as Record<string, Block>;

    render(
      <PhaseLanes
        phases={phases}
        placements={twoPlacements}
        stagesById={twoStages}
        readOnly={false}
        compiled={null}
        {...handlers}
        onRemovePlacement={onRemovePlacement}
        onOpenStage={onOpenStage}
        editingPhasePath={null}
        onReorderPlacement={onReorderPlacement}
      />,
    );

    expect(screen.getByRole('button', { name: 'Open stage Code Generation' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stage actions for Code Generation' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move down' }));
    expect(onReorderPlacement).toHaveBeenCalledWith('code-generation', '01', 2);

    await user.click(screen.getByRole('button', { name: 'Stage actions for Code Generation' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit stage' }));
    expect(onOpenStage).toHaveBeenCalledWith('code-generation');

    await user.click(screen.getByRole('button', { name: 'Stage actions for Code Generation' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move to unphased' }));
    expect(onReorderPlacement).toHaveBeenLastCalledWith('code-generation', null, 0);

    await user.click(screen.getByRole('button', { name: 'Stage actions for Code Generation' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove from workflow' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Remove Code Generation from this workflow?');
    expect(dialog).toHaveTextContent('It stops running in 1 scope');
    expect(dialog).toHaveTextContent('stays in the library');
    await user.click(within(dialog).getByRole('button', { name: 'Keep stage' }));
    expect(onRemovePlacement).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Stage actions for Code Generation' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove from workflow' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove from workflow',
      }),
    );
    expect(onRemovePlacement).toHaveBeenCalledExactlyOnceWith('code-generation');
  });

  it('hides destructive phase controls in the phase actions menu', async () => {
    const user = userEvent.setup();
    const onRemovePhase = vi.fn();
    render(
      <PhaseLanes
        phases={phases}
        placements={placements}
        stagesById={stagesById}
        readOnly={false}
        compiled={null}
        {...handlers}
        onRemovePhase={onRemovePhase}
        editingPhasePath={null}
      />,
    );

    expect(
      screen.queryByRole('button', { name: 'Remove phase Construction' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Phase actions for Construction' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove phase' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Remove phase “Construction”?');
    expect(dialog).toHaveTextContent('1 stage will move to Unphased');
    await user.click(screen.getByRole('button', { name: 'Keep phase' }));
    expect(onRemovePhase).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Phase actions for Construction' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove phase' }));
    await user.click(await screen.findByRole('button', { name: 'Remove phase' }));
    expect(onRemovePhase).toHaveBeenCalledWith('01');
  });

  it('shows stage names with their variant as a badge and never a raw slug', () => {
    const variantPlacements: Placement[] = [
      ...placements,
      { ...placements[0], stageId: 'domain-design', order: 1 },
      { ...placements[0], stageId: 'collab-dev-stage-requirements-analysis', order: 2 },
    ];
    const variantStages = {
      ...stagesById,
      'domain-design': { id: 'domain-design', blockId: 'domain-design', name: 'domain-design' },
      'collab-dev-stage-requirements-analysis': {
        id: 'collab-dev-stage-requirements-analysis',
        blockId: 'collab-dev-stage-requirements-analysis',
        name: 'Requirements Analysis (collab-dev)',
      },
    } as unknown as Record<string, Block>;
    render(
      <PhaseLanes
        phases={phases}
        placements={variantPlacements}
        stagesById={variantStages}
        readOnly
        compiled={null}
        editingPhasePath={null}
        {...handlers}
      />,
    );

    expect(screen.getByRole('button', { name: 'Open stage Domain Design' })).toBeInTheDocument();
    expect(screen.queryByText('domain-design')).not.toBeInTheDocument();
    const variantCard = screen.getByRole('button', {
      name: 'Open stage Requirements Analysis (Collab-dev)',
    });
    expect(variantCard).toHaveTextContent('Requirements Analysis');
    expect(within(variantCard).getByText('Collab-dev')).toBeInTheDocument();
    expect(screen.queryByText('collab-dev')).not.toBeInTheDocument();
  });

  it('offers "View stage" instead of an edit menu in a read-only workflow', async () => {
    const user = userEvent.setup();
    const onOpenStage = vi.fn();
    render(
      <PhaseLanes
        phases={phases}
        placements={placements}
        stagesById={stagesById}
        readOnly
        compiled={null}
        editingPhasePath={null}
        {...handlers}
        onOpenStage={onOpenStage}
      />,
    );

    expect(
      screen.queryByRole('button', { name: 'Stage actions for Code Generation' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View stage Code Generation' }));
    expect(onOpenStage).toHaveBeenCalledWith('code-generation');
  });

  it('keeps the unphased drop target as a full-width strip while it is empty', () => {
    const { rerender } = render(
      <PhaseLanes
        phases={phases}
        placements={placements}
        stagesById={stagesById}
        readOnly={false}
        compiled={null}
        editingPhasePath={null}
        {...handlers}
      />,
    );
    const region = screen.getByRole('region', { name: 'Workflow phase lanes' });
    expect(within(region).queryByText('Unphased')).not.toBeInTheDocument();
    expect(screen.getByText('Unphased')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add phase' })).toBeInTheDocument();

    rerender(
      <PhaseLanes
        phases={phases}
        placements={[{ ...placements[0], stageId: 'loose', phasePath: null }]}
        stagesById={{
          ...stagesById,
          loose: { id: 'loose', blockId: 'loose', name: 'Loose stage' } as unknown as Block,
        }}
        readOnly={false}
        compiled={null}
        editingPhasePath={null}
        {...handlers}
      />,
    );
    expect(within(region).getByText('Unphased')).toBeInTheDocument();
    expect(within(region).getByText('Loose stage')).toBeInTheDocument();
  });

  it('keeps legacy no-initialization skeletons aligned with seeded placement paths', () => {
    const legacyPhases: PhaseNode[] = [
      {
        phaseId: 'ideation',
        name: 'Ideation',
        kind: 'phase',
        path: '01',
        parentPath: null,
        order: 1,
      },
      {
        phaseId: 'inception',
        name: 'Inception',
        kind: 'phase',
        path: '02',
        parentPath: null,
        order: 2,
      },
      {
        phaseId: 'construction',
        name: 'Construction',
        kind: 'phase',
        path: '03',
        parentPath: null,
        order: 3,
      },
      {
        phaseId: 'operation',
        name: 'Operation',
        kind: 'phase',
        path: '04',
        parentPath: null,
        order: 4,
      },
    ];
    const shiftedPlacements: Placement[] = [
      {
        stageId: 'intent-capture',
        stageTenant: 'SYSTEM',
        pinnedVersion: null,
        phasePath: '02',
        order: 0,
        scopeMembership: { feature: 'EXECUTE' },
      },
    ];
    const shiftedStages = {
      'intent-capture': {
        id: 'intent-capture',
        blockId: 'intent-capture',
        name: 'Intent Capture',
        phase: 'ideation',
      },
    } as unknown as Record<string, Block>;

    const { container } = render(
      <PhaseLanes
        phases={legacyPhases}
        placements={shiftedPlacements}
        stagesById={shiftedStages}
        readOnly
        compiled={null}
        editingPhasePath={null}
        {...handlers}
      />,
    );

    const ideationLane = container.querySelector('[data-phase-id="ideation"]');
    const inceptionLane = container.querySelector('[data-phase-id="inception"]');
    expect(ideationLane).not.toBeNull();
    expect(inceptionLane).not.toBeNull();
    expect(within(ideationLane as HTMLElement).getByText('Intent Capture')).toBeInTheDocument();
    expect(
      within(inceptionLane as HTMLElement).queryByText('Intent Capture'),
    ).not.toBeInTheDocument();
  });
});
