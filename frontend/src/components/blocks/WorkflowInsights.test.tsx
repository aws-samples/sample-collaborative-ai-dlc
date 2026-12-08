import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { WorkflowInsights } from './WorkflowInsights';
import type { CompiledWorkflow, RuleInapplicable, RuleUnplaced } from '@/services/workflows';

const compiled = (
  unresolved: string[],
  inapplicable: RuleInapplicable[] = [],
  unplaced: RuleUnplaced[] = [],
): CompiledWorkflow => ({
  scopeGrid: {},
  autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
  graph: {
    nodes: [],
    edges: [],
    cycles: [],
    danglingConsumes: [],
    orphanProduces: [],
    unknownArtifacts: [],
    acyclic: true,
  },
  rules: {
    universal: [],
    phaseRules: {},
    pairings: [],
    perStage: {},
    unresolved,
    inapplicable,
    unplaced,
  },
});

describe('WorkflowInsights', () => {
  it('surfaces unresolved rule refs as validation warnings', () => {
    render(<WorkflowInsights compiled={compiled(['ghost-rule'])} />);
    expect(screen.getByText('ghost-rule')).toBeInTheDocument();
    expect(screen.getByText(/matches no rule block, so runs skip it/)).toBeInTheDocument();
    expect(screen.queryByText(/No cycles, no orphan artifacts/)).not.toBeInTheDocument();
  });

  it('surfaces resolved refs that runs skip, and is not clean while any remain', () => {
    render(
      <WorkflowInsights
        compiled={compiled(
          [],
          [{ ruleId: 'old-stage-rule', layer: 'stage', reason: 'stage_layer' }],
        )}
      />,
    );
    expect(screen.getByText('old-stage-rule')).toBeInTheDocument();
    expect(screen.getByText(/resolves but runs skip it/)).toBeInTheDocument();
    expect(screen.getByText(/stage-layer rules are not applied yet/)).toBeInTheDocument();
    expect(screen.queryByText(/No cycles, no orphan artifacts/)).not.toBeInTheDocument();
  });

  it('lists a repeated unresolved id once per ref, without a duplicate React key', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<WorkflowInsights compiled={compiled(['dup', 'dup'])} />);
      expect(screen.getAllByText('dup')).toHaveLength(2);
      const keyWarnings = consoleError.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('same key')),
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('names the release for an unresolved ref the release does not ship', () => {
    render(
      <WorkflowInsights
        compiled={compiled(['legacy-rule'])}
        notInReleaseRuleIds={['legacy-rule']}
      />,
    );
    expect(screen.getByText(/is not in the release new intents run/)).toBeInTheDocument();
    expect(screen.queryByText(/matches no rule block/)).not.toBeInTheDocument();
  });

  it('notes an unplaced phase rule without making the workflow unclean', () => {
    render(
      <WorkflowInsights
        compiled={compiled([], [], [{ ruleId: 'p-rule', layer: 'phase', phase: 'operation' }])}
      />,
    );
    expect(screen.getByText(/where no stage is placed yet/)).toBeInTheDocument();
    expect(screen.getByText(/No cycles, no orphan artifacts/)).toBeInTheDocument();
  });

  it('stays clean when every rule ref resolves', () => {
    render(<WorkflowInsights compiled={compiled([])} />);
    expect(screen.getByText(/No cycles, no orphan artifacts/)).toBeInTheDocument();
  });
});
