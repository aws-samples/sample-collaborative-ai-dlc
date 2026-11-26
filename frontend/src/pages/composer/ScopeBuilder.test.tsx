import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { ScopeBuilder } from './ScopeBuilder';
import type { ExecutionPreview, Workflow } from '@/services/workflows';
import type { Block } from '@/services/blocks';
import { planSummary } from '@/lib/planSummary';

const workflow: Workflow = {
  id: 'wf',
  workflowId: 'wf',
  name: 'Workflow',
  objective: '',
  owner: 'default',
  basedOn: null,
  defaultScope: null,
  status: 'DRAFT',
  version: 1,
  readOnly: false,
  createdAt: '',
  updatedAt: '',
  phases: [
    {
      phaseId: 'ideation',
      name: 'Ideation',
      kind: 'phase',
      path: '01',
      parentPath: null,
      order: 1,
    },
  ],
  placements: [
    {
      stageId: 'capture',
      stageTenant: 'SYSTEM',
      pinnedVersion: null,
      phasePath: '01',
      order: 0,
      scopeMembership: {},
    },
    {
      stageId: 'design',
      stageTenant: 'SYSTEM',
      pinnedVersion: null,
      phasePath: '01',
      order: 1,
      scopeMembership: {},
    },
  ],
  scopeRefs: [],
  ruleRefs: [],
};

const stagesById = {
  capture: { id: 'capture', blockId: 'capture', name: 'Capture', phase: 'ideation' },
  design: { id: 'design', blockId: 'design', name: 'Design', phase: 'ideation' },
} as unknown as Record<string, Block>;

describe('ScopeBuilder', () => {
  it('marks only the stages that run once per unit of work', () => {
    render(
      <ScopeBuilder
        workflow={workflow}
        scopeLib={[]}
        stagesById={
          {
            ...stagesById,
            design: { ...stagesById.design, forEach: 'unit-of-work' },
          } as unknown as Record<string, Block>
        }
        activeScope={null}
        readOnly={false}
        busy={false}
        preview={null}
        summary={planSummary(null, workflow.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={vi.fn()}
        onSaveScope={vi.fn()}
      />,
    );
    const marker = screen.getByText('Per unit of work');
    expect(marker.closest('label')).toHaveTextContent('Design');
    expect(screen.getAllByText('Per unit of work')).toHaveLength(1);
  });

  it('creates a scope from phase selections', async () => {
    const onSaveScope = vi.fn().mockResolvedValue(undefined);
    render(
      <ScopeBuilder
        workflow={workflow}
        scopeLib={[]}
        stagesById={stagesById}
        activeScope={null}
        readOnly={false}
        busy={false}
        preview={null}
        summary={planSummary(null, workflow.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={vi.fn()}
        onSaveScope={onSaveScope}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /new/i }));
    fireEvent.change(screen.getByLabelText(/scope name/i), {
      target: { value: 'MVP Scope' },
    });
    fireEvent.click(screen.getByLabelText(/ideation/i));
    fireEvent.click(screen.getByRole('button', { name: /create scope/i }));

    await waitFor(() => expect(onSaveScope).toHaveBeenCalled());
    expect(onSaveScope).toHaveBeenCalledWith({
      scopeId: 'mvp-scope',
      name: 'MVP Scope',
      stageIds: ['capture', 'design'],
      createBlock: true,
      setDefault: true,
    });
  });

  it('confirms a scope removal with its consequence before calling back', async () => {
    const user = userEvent.setup();
    const onRemoveScope = vi.fn();
    const scoped: Workflow = {
      ...workflow,
      defaultScope: 'mvp',
      scopeRefs: [{ scopeId: 'mvp', scopeTenant: 'default' }],
      placements: workflow.placements.map((placement) => ({
        ...placement,
        scopeMembership: { mvp: 'EXECUTE' },
      })),
    };
    render(
      <ScopeBuilder
        workflow={scoped}
        scopeLib={[
          { id: 'mvp', blockId: 'mvp', name: 'Minimum Viable Product' } as unknown as Block,
        ]}
        stagesById={stagesById}
        activeScope="mvp"
        readOnly={false}
        busy={false}
        preview={null}
        summary={planSummary(null, workflow.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={onRemoveScope}
        onSaveScope={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Remove scope Minimum Viable Product' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Remove scope “Minimum Viable Product”?');
    expect(dialog).toHaveTextContent('2 stages run in it');
    expect(dialog).toHaveTextContent('default scope');
    await user.click(within(dialog).getByRole('button', { name: 'Keep scope' }));
    expect(onRemoveScope).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Remove scope Minimum Viable Product' }));
    await user.click(await screen.findByRole('button', { name: 'Remove scope' }));
    expect(onRemoveScope).toHaveBeenCalledWith('mvp');
  });

  it('names stages and artifacts in coverage warnings instead of slugs', () => {
    const producing = {
      capture: { ...stagesById.capture, produces: ['intent-statement'] },
      design: {
        id: 'design',
        blockId: 'design',
        name: 'design',
        consumes: [{ artifact: 'intent-statement', required: true }],
      },
    } as unknown as Record<string, Block>;
    const scoped: Workflow = {
      ...workflow,
      scopeRefs: [{ scopeId: 'mvp', scopeTenant: 'default' }],
      placements: [
        { ...workflow.placements[0], scopeMembership: {} },
        { ...workflow.placements[1], scopeMembership: { mvp: 'EXECUTE' } },
      ],
    };
    render(
      <ScopeBuilder
        workflow={scoped}
        scopeLib={[]}
        stagesById={producing}
        activeScope="mvp"
        readOnly={false}
        busy={false}
        preview={null}
        summary={planSummary(null, scoped.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={vi.fn()}
        onSaveScope={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'MVP' })).toBeInTheDocument();
    const coverage = screen.getByRole('complementary', { name: 'Coverage' });
    expect(coverage).toHaveTextContent(
      'Design needs Intent Statement, which is produced outside this scope',
    );
    expect(coverage).toHaveTextContent('Capture is not in any scope');
    expect(coverage).not.toHaveTextContent('intent-statement');
  });

  it('shows the plan counts for the saved selection and drops them once edited', async () => {
    const user = userEvent.setup();
    const scoped: Workflow = {
      ...workflow,
      scopeRefs: [{ scopeId: 'mvp', scopeTenant: 'default' }],
      placements: [
        { ...workflow.placements[0], scopeMembership: { mvp: 'EXECUTE' } },
        { ...workflow.placements[1], scopeMembership: { mvp: 'SKIP' } },
      ],
    };
    const preview: ExecutionPreview = {
      valid: true,
      errors: [],
      warnings: [
        {
          code: 'scope_absent_consume',
          message:
            'stage "capture" consumes "intent-statement", whose producer is not in scope "mvp"',
          stageId: 'capture',
          ref: 'intent-statement',
        },
      ],
      plan: {
        workflowId: 'wf',
        workflowVersion: 1,
        scope: 'mvp',
        namespace: 'default',
        sections: [],
        outOfScopeStageIds: ['design'],
        stages: [{ stageId: 'capture' }],
      },
    };
    render(
      <ScopeBuilder
        workflow={scoped}
        scopeLib={[]}
        stagesById={stagesById}
        activeScope="mvp"
        readOnly={false}
        busy={false}
        preview={preview}
        summary={planSummary(preview, scoped.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={vi.fn()}
        onSaveScope={vi.fn()}
      />,
    );

    expect(screen.getByTestId('scope-plan-counts')).toHaveTextContent('1 of 2 stages');
    // Only what needs attention is badged: a valid plan and the per-group x/y
    // carry no pill.
    expect(screen.queryByText('Plan valid')).toBeNull();
    expect(screen.queryByText(/^\d+\/\d+$/)).toBeNull();
    expect(screen.queryByText('Per unit of work')).toBeNull();
    const coverage = screen.getByRole('complementary', { name: 'Coverage' });
    expect(coverage).toHaveTextContent(
      'Capture needs Intent Statement, which nothing in MVP produces; it runs without it.',
    );
    expect(coverage).not.toHaveTextContent('stage "capture"');

    await user.click(screen.getByRole('checkbox', { name: 'Design' }));
    expect(screen.queryByTestId('scope-plan-counts')).toBeNull();
    expect(screen.queryByText(/stages selected/)).toBeNull();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('keeps Save membership disabled until the selection or the default flag changes', async () => {
    const user = userEvent.setup();
    const scoped: Workflow = {
      ...workflow,
      defaultScope: 'mvp',
      scopeRefs: [{ scopeId: 'mvp', scopeTenant: 'default' }],
      placements: [
        { ...workflow.placements[0], scopeMembership: { mvp: 'EXECUTE' } },
        { ...workflow.placements[1], scopeMembership: { mvp: 'SKIP' } },
      ],
    };
    render(
      <ScopeBuilder
        workflow={scoped}
        scopeLib={[]}
        stagesById={stagesById}
        activeScope="mvp"
        readOnly={false}
        busy={false}
        preview={null}
        summary={planSummary(null, scoped.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={vi.fn()}
        onSaveScope={vi.fn()}
      />,
    );

    const save = screen.getByRole('button', { name: 'Save membership' });
    expect(save).toBeDisabled();
    expect(screen.getByText('No changes yet')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Design' }));
    expect(save).toBeEnabled();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Design' }));
    expect(save).toBeDisabled();
    expect(screen.getByText('No changes yet')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /default scope/i }));
    expect(save).toBeEnabled();
  });

  it('lists scopes without the variant prefix they all share and shows it once as a caption', () => {
    const scopeLib = [
      { id: 'collab-dev-bugfix', blockId: 'collab-dev-bugfix', name: 'Collab-dev Bugfix' },
      {
        id: 'collab-dev-dependency-update',
        blockId: 'collab-dev-dependency-update',
        name: 'Collab-dev Dependency Update',
      },
      { id: 'collab-dev-ui-ux', blockId: 'collab-dev-ui-ux', name: 'Collab-dev UI/UX' },
    ] as unknown as Block[];
    const scoped: Workflow = {
      ...workflow,
      defaultScope: 'collab-dev-bugfix',
      scopeRefs: scopeLib.map((scope) => ({ scopeId: scope.id, scopeTenant: 'default' })),
    };
    render(
      <ScopeBuilder
        workflow={scoped}
        scopeLib={scopeLib}
        stagesById={stagesById}
        activeScope="collab-dev-bugfix"
        readOnly={false}
        busy={false}
        preview={null}
        summary={planSummary(null, scoped.placements)}
        onSelectScope={vi.fn()}
        onRemoveScope={vi.fn()}
        onSaveScope={vi.fn()}
      />,
    );

    const list = screen.getByRole('navigation', { name: 'Scopes' });
    expect(within(list).getByText('Collab-dev scopes')).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /^Bugfix/ })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Dependency Update' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'UI/UX' })).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: /^Collab-dev Bugfix/ })).toBeNull();
    // Destructive actions and the selected-scope heading keep the full name.
    expect(
      screen.getByRole('button', { name: 'Remove scope Collab-dev Bugfix' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Collab-dev Bugfix', { selector: 'p' })).toBeInTheDocument();
  });
});
