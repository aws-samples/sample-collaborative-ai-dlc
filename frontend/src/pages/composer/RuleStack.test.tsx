import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { RuleStack } from './RuleStack';
import type { Workflow } from '@/services/workflows';
import type { Block } from '@/services/blocks';

const workflow = (ruleRefs: Workflow['ruleRefs']): Workflow => ({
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
  phases: [],
  placements: [],
  scopeRefs: [],
  ruleRefs,
});

const rule = (overrides: Partial<Block> & { id: string }): Block =>
  ({
    blockId: overrides.id,
    blockType: 'RULE',
    tenantId: 'SYSTEM',
    name: overrides.id,
    version: 1,
    readOnly: true,
    hasBody: true,
    bodyBytes: 10,
    hasScript: false,
    scriptBytes: 0,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }) as Block;

const ruleLib: Block[] = [
  rule({ id: 'aidlc-org', name: 'Org', layer: 'org' }),
  rule({ id: 'aidlc-project', name: 'Project', layer: 'project' }),
  rule({
    id: 'team-language',
    name: 'Team Language',
    layer: 'team',
    tenantId: 'default',
    readOnly: false,
  }),
  rule({ id: 'no-layer', name: 'No Layer', layer: undefined }),
  rule({ id: 'stage-rule', name: 'Stage Rule', layer: 'stage' }),
];

const renderStack = (props: Partial<Parameters<typeof RuleStack>[0]> = {}) => {
  const onAddRule = vi.fn();
  const onRemoveRule = vi.fn();
  render(
    <MemoryRouter>
      <RuleStack
        workflow={workflow([
          { ruleId: 'aidlc-org', layer: 'org', ruleTenant: 'SYSTEM' },
          { ruleId: 'ghost-rule', layer: 'team', ruleTenant: 'SYSTEM' },
        ])}
        ruleLib={ruleLib}
        unresolved={['ghost-rule']}
        readOnly={false}
        onAddRule={onAddRule}
        onRemoveRule={onRemoveRule}
        {...props}
      />
    </MemoryRouter>,
  );
  return { onAddRule, onRemoveRule };
};

describe('RuleStack', () => {
  it('lists attached refs per layer in chain order and flags unresolved ones', () => {
    renderStack();
    const layers = screen.getAllByTestId(/rule-layer-/).map((el) => el.dataset.testid);
    expect(layers).toEqual(['rule-layer-org', 'rule-layer-team']);
    expect(within(screen.getByTestId('rule-layer-org')).getByText('Org')).toBeInTheDocument();
    const team = screen.getByTestId('rule-layer-team');
    expect(within(team).getByText('ghost-rule')).toBeInTheDocument();
    expect(within(team).getByText(/unresolved/)).toBeInTheDocument();
  });

  it('attaches a library rule with the layer and tenant taken from the block', () => {
    const { onAddRule } = renderStack();
    fireEvent.click(screen.getByRole('button', { name: 'Attach Team Language to the workflow' }));
    expect(onAddRule).toHaveBeenCalledWith('team-language', 'team', 'default');
  });

  it('removes an attached ref', () => {
    const { onRemoveRule } = renderStack();
    fireEvent.click(screen.getByRole('button', { name: 'Remove ghost-rule from the team layer' }));
    expect(onRemoveRule).toHaveBeenCalledWith('team', 'ghost-rule');
  });

  it('disables already-attached, layerless, and stage-layer rules with a reason', () => {
    renderStack();
    expect(screen.getByRole('button', { name: 'Attach Org to the workflow' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach No Layer to the workflow' })).toBeDisabled();
    expect(screen.getByText(/set its layer first/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Attach Stage Rule to the workflow' }),
    ).toBeDisabled();
    expect(screen.getByText(/not applied to runs yet/)).toBeInTheDocument();
  });

  it('treats a rule as attached by id and shows one block per id, the library copy first', () => {
    renderStack({
      workflow: workflow([{ ruleId: 'team-language', layer: 'project', ruleTenant: 'default' }]),
      ruleLib: [
        ...ruleLib,
        rule({ id: 'team-language', name: 'Team Language (SYSTEM)', layer: 'org' }),
      ],
      unresolved: [],
    });
    expect(screen.queryByText('Team Language (SYSTEM)')).not.toBeInTheDocument();
    // Filed under project, applied at the block's team layer.
    const team = screen.getByTestId('rule-layer-team');
    expect(within(team).getByText(/filed under project/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Attach Team Language to the workflow' }),
    ).toBeDisabled();
  });

  it('blocks a SYSTEM rule the release in force does not ship', () => {
    renderStack({
      workflow: workflow([]),
      ruleLib: [rule({ id: 'legacy-rule', name: 'Legacy Rule', layer: 'org', notInRelease: true })],
      unresolved: [],
    });
    expect(
      screen.getByRole('button', { name: 'Attach Legacy Rule to the workflow' }),
    ).toBeDisabled();
    expect(screen.getByText(/Not in the release new intents run/)).toBeInTheDocument();
  });

  it('warns on attached refs that resolve but that runs skip', () => {
    renderStack({
      workflow: workflow([
        { ruleId: 'stage-rule', layer: 'stage', ruleTenant: 'SYSTEM' },
        { ruleId: 'no-layer', layer: 'team', ruleTenant: 'SYSTEM' },
      ]),
      unresolved: [],
      inapplicable: [
        { ruleId: 'stage-rule', layer: 'stage', reason: 'stage_layer' },
        { ruleId: 'no-layer', layer: 'team', reason: 'layer_unset' },
      ],
    });
    expect(
      within(screen.getByTestId('rule-layer-stage')).getByText(/not applied to runs yet/),
    ).toBeInTheDocument();
    const team = screen.getByTestId('rule-layer-team');
    expect(within(team).getByText(/has no layer, so runs skip it/)).toBeInTheDocument();
    // The skip warning replaces the misfiled note for the same ref.
    expect(within(team).queryByText(/filed under/)).not.toBeInTheDocument();
  });

  it('shows only the skip warning for a ref filed at team whose block is now stage', () => {
    // appliedLayer is stage here, so without the guard the misfiled note would show too.
    renderStack({
      workflow: workflow([{ ruleId: 'stage-rule', layer: 'team', ruleTenant: 'SYSTEM' }]),
      unresolved: [],
      inapplicable: [{ ruleId: 'stage-rule', layer: 'team', reason: 'stage_layer' }],
    });
    const stage = screen.getByTestId('rule-layer-stage');
    expect(within(stage).getByText(/not applied to runs yet/)).toBeInTheDocument();
    expect(within(stage).queryByText(/filed under/)).not.toBeInTheDocument();
  });

  it('shows deduplicated skip and unplaced warnings on every duplicate ref row', () => {
    renderStack({
      workflow: workflow([
        { ruleId: 'stage-rule', layer: 'stage', ruleTenant: 'SYSTEM' },
        { ruleId: 'stage-rule', layer: 'project', ruleTenant: 'SYSTEM' },
        { ruleId: 'p-rule', layer: 'phase', ruleTenant: 'SYSTEM' },
        { ruleId: 'p-rule', layer: 'project', ruleTenant: 'SYSTEM' },
      ]),
      ruleLib: [
        ...ruleLib,
        rule({ id: 'p-rule', name: 'Phase Rule', layer: 'phase', phase: 'operation' }),
      ],
      unresolved: [],
      inapplicable: [{ ruleId: 'stage-rule', layer: 'stage', reason: 'stage_layer' }],
      unplaced: [{ ruleId: 'p-rule', layer: 'phase', phase: 'operation' }],
    });

    const stage = screen.getByTestId('rule-layer-stage');
    expect(within(stage).getAllByText(/not applied to runs yet/)).toHaveLength(2);
    const phase = screen.getByTestId('rule-layer-phase');
    expect(
      within(phase).getAllByText(/no stage is placed in the operation phase yet/),
    ).toHaveLength(2);
  });

  it('notes a phase rule whose phase has no placed stage', () => {
    renderStack({
      workflow: workflow([{ ruleId: 'p-rule', layer: 'phase', ruleTenant: 'SYSTEM' }]),
      ruleLib: [rule({ id: 'p-rule', name: 'Phase Rule', layer: 'phase', phase: 'operation' })],
      unresolved: [],
      unplaced: [{ ruleId: 'p-rule', layer: 'phase', phase: 'operation' }],
    });
    expect(
      within(screen.getByTestId('rule-layer-phase')).getByText(
        /no stage is placed in the operation phase yet/,
      ),
    ).toBeInTheDocument();
  });

  it('names the release, not a missing block, for a ref the release does not ship', () => {
    renderStack({
      workflow: workflow([{ ruleId: 'legacy-rule', layer: 'org', ruleTenant: 'SYSTEM' }]),
      ruleLib: [rule({ id: 'legacy-rule', name: 'Legacy Rule', layer: 'org', notInRelease: true })],
      unresolved: ['legacy-rule'],
    });
    const org = screen.getByTestId('rule-layer-org');
    expect(within(org).getByText(/not in the release new intents run/)).toBeInTheDocument();
    expect(within(org).queryByText(/no rule block has this id/)).not.toBeInTheDocument();
  });

  it('blocks a phase rule that has no phase', () => {
    renderStack({
      workflow: workflow([]),
      ruleLib: [rule({ id: 'p-rule', name: 'Phase Rule', layer: 'phase' })],
      unresolved: [],
    });
    expect(
      screen.getByRole('button', { name: 'Attach Phase Rule to the workflow' }),
    ).toBeDisabled();
    expect(screen.getByText(/Phase rule without a phase/)).toBeInTheDocument();
  });

  it('keeps Attach disabled while a rule write is in flight', () => {
    const onAddRule = vi.fn();
    const props = {
      workflow: workflow([]),
      ruleLib,
      unresolved: [],
      readOnly: false,
      onAddRule,
      onRemoveRule: vi.fn(),
    };
    const { rerender } = render(
      <MemoryRouter>
        <RuleStack {...props} saving={false} />
      </MemoryRouter>,
    );
    const attach = () =>
      screen.getByRole('button', { name: 'Attach Team Language to the workflow' });
    fireEvent.click(attach());
    // The composer marks the write in flight; a second click must not send another.
    rerender(
      <MemoryRouter>
        <RuleStack {...props} saving />
      </MemoryRouter>,
    );
    expect(attach()).toBeDisabled();
    fireEvent.click(attach());
    expect(onAddRule).toHaveBeenCalledTimes(1);
  });

  it('hides mutation controls when read-only', () => {
    renderStack({ readOnly: true });
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Attach Team Language to the workflow' }),
    ).toBeDisabled();
  });

  describe('Open in Block Library', () => {
    const LocationProbe = () => {
      const location = useLocation();
      return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
    };
    const openFrom = (lib: Block[], name: string) => {
      render(
        <MemoryRouter initialEntries={['/workflows/wf']}>
          <Routes>
            <Route
              path="/workflows/wf"
              element={
                <RuleStack
                  workflow={workflow([])}
                  ruleLib={lib}
                  unresolved={[]}
                  readOnly={false}
                  onAddRule={vi.fn()}
                  onRemoveRule={vi.fn()}
                />
              }
            />
            <Route path="/blocks/rule/:id" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByRole('button', { name: `Open ${name} in Block Library` }));
      return screen.getByTestId('location').textContent;
    };

    it('opens a rule from the selected release in that release', () => {
      const releaseRule = rule({
        id: 'release-only',
        name: 'Release Only',
        layer: 'org',
        source: 'release',
        releaseId: 'aidlc:abc 1',
      });
      expect(openFrom([releaseRule], 'Release Only')).toBe(
        '/blocks/rule/release-only?release=aidlc%3Aabc%201',
      );
    });

    it('opens a user-library override in the live library', () => {
      const override = rule({
        id: 'aidlc-org',
        name: 'Org Override',
        layer: 'org',
        tenantId: 'default',
        readOnly: false,
      });
      const releaseCopy = rule({
        id: 'aidlc-org',
        name: 'Org',
        layer: 'org',
        source: 'release',
        releaseId: 'aidlc:abc',
      });
      expect(openFrom([releaseCopy, override], 'Org Override')).toBe('/blocks/rule/aidlc-org');
    });
  });
});
