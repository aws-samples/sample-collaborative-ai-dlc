import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@/test/query';
import { WorkflowScopeGraph } from './WorkflowScopeGraph';
import type { CompiledWorkflow } from '@/services/workflows';
import type { StageState } from '@/services/intents';

const compiled: CompiledWorkflow = {
  graph: {
    nodes: [
      { stageId: 's1', phasePath: '01', order: 0 },
      { stageId: 's2', phasePath: '02', order: 1 },
      { stageId: 's3', phasePath: '03', order: 2 },
    ],
    edges: [
      { from: 's1', to: 's2', kind: 'requires' },
      { from: 's2', to: 's3', kind: 'data', artifact: 'spec' },
    ],
  },
  scopeGrid: {
    feature: { s1: 'EXECUTE', s2: 'EXECUTE', s3: 'SKIP' },
    lite: { s1: 'EXECUTE', s2: 'SKIP', s3: 'SKIP' },
  },
} as unknown as CompiledWorkflow;

describe('WorkflowScopeGraph', () => {
  it('renders default scope-based coloring when stageStatus is undefined', () => {
    const { container } = render(
      <WorkflowScopeGraph compiled={compiled} scopes={['feature', 'lite']} readOnly />,
    );
    const svg = container.querySelector('svg')!;
    expect(svg).toBeInTheDocument();
    const groups = svg.querySelectorAll('g[data-stage-status]');
    expect(groups).toHaveLength(0);
  });

  it('applies SUCCEEDED status to nodes present in stageStatus', () => {
    const stageStatus: Record<string, StageState> = { s1: 'SUCCEEDED' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const node = container.querySelector('g[data-stage-status="SUCCEEDED"]');
    expect(node).toBeInTheDocument();
    const rect = node!.querySelector('rect');
    expect(rect).toHaveAttribute('fill', 'var(--agent-success)');
  });

  it('applies RUNNING status with pulse class', () => {
    const stageStatus: Record<string, StageState> = { s2: 'RUNNING' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const node = container.querySelector('g[data-stage-status="RUNNING"]');
    expect(node).toBeInTheDocument();
    expect(node).toHaveClass('animate-pulse-subtle');
    const rect = node!.querySelector('rect');
    expect(rect).toHaveAttribute('fill', 'var(--agent-running)');
  });

  it('applies FAILED status color', () => {
    const stageStatus: Record<string, StageState> = { s3: 'FAILED' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const node = container.querySelector('g[data-stage-status="FAILED"]');
    expect(node).toBeInTheDocument();
    const rect = node!.querySelector('rect');
    expect(rect).toHaveAttribute('fill', 'var(--agent-error)');
  });

  it('nodes without stageStatus entry fall back to scope-based rendering', () => {
    const stageStatus: Record<string, StageState> = { s1: 'SUCCEEDED' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const allStatusNodes = container.querySelectorAll('g[data-stage-status]');
    expect(allStatusNodes).toHaveLength(1);
  });

  it('hides EXEC/SKIP pill when stageStatus is provided', () => {
    const stageStatus: Record<string, StageState> = { s1: 'SUCCEEDED', s2: 'RUNNING' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const pills = container.querySelectorAll('text');
    const execSkipTexts = Array.from(pills).filter(
      (t) => t.textContent === 'EXEC' || t.textContent === 'SKIP',
    );
    expect(execSkipTexts).toHaveLength(0);
  });

  it('shows EXEC/SKIP pill when stageStatus is not provided', () => {
    const { container } = render(
      <WorkflowScopeGraph compiled={compiled} scopes={['feature', 'lite']} readOnly />,
    );
    const pills = container.querySelectorAll('text');
    const execSkipTexts = Array.from(pills).filter(
      (t) => t.textContent === 'EXEC' || t.textContent === 'SKIP',
    );
    expect(execSkipTexts.length).toBeGreaterThan(0);
  });

  it('renders branch markers from compiled graph metadata', () => {
    const branched = {
      ...compiled,
      graph: {
        ...compiled.graph,
        nodes: [
          { ...compiled.graph.nodes[0], forEach: 'unit-of-work', section: 1 },
          ...compiled.graph.nodes.slice(1),
        ],
      },
    } as CompiledWorkflow;
    const { container } = render(
      <WorkflowScopeGraph compiled={branched} scopes={['feature']} readOnly />,
    );
    const labels = Array.from(container.querySelectorAll('text')).map((node) => node.textContent);
    expect(labels).toContain('Per unit');
  });

  it('describes per-unit repetition without exposing internal section numbers', () => {
    const branched = {
      ...compiled,
      graph: {
        ...compiled.graph,
        nodes: [
          { ...compiled.graph.nodes[0], forEach: 'unit-of-work', section: 2 },
          ...compiled.graph.nodes.slice(1),
        ],
      },
    } as CompiledWorkflow;
    const { container, getByRole, getByLabelText } = render(
      <WorkflowScopeGraph compiled={branched} scopes={['feature']} readOnly />,
    );
    const badge = getByRole('img', { name: 'Per unit — runs once per unit of work' });
    expect(badge.querySelector('title')).toHaveTextContent('Per unit — runs once per unit of work');
    expect(getByLabelText('Legend')).toHaveTextContent('Runs once per unit of work');
    expect(container).not.toHaveTextContent(/\b(Round|BR)\b/);
  });

  it('leaves the legend without a per-unit entry when no stage repeats per unit', () => {
    const { getByLabelText } = render(
      <WorkflowScopeGraph compiled={compiled} scopes={['feature']} readOnly />,
    );
    expect(getByLabelText('Legend')).not.toHaveTextContent('Per unit');
  });

  it('gives each dependency an arrow pointing to its target, under the stage cards', () => {
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        readOnly
        edgesOnFocus
        onStageClick={vi.fn()}
      />,
    );
    fireEvent.mouseEnter(container.querySelectorAll('g[role="button"]')[1]);
    const marker = container.querySelector('marker')!;
    const firstCard = container.querySelector('g[data-focused]')!;
    const paths = container.querySelectorAll('path[data-edge]');
    expect(paths).toHaveLength(2);
    for (const path of paths) {
      expect(path).toHaveAttribute('marker-end', `url(#${marker.id})`);
      expect(path).toHaveAttribute('stroke-linecap', 'butt');
      expect(path.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
        0,
      );
    }
    expect(marker).toHaveAttribute('orient', 'auto');
    expect(marker).toHaveAttribute('refX', '0');
  });

  it.each(['data', 'requires', 'blocks'] as const)(
    'groups documents into one arrow per direction while preserving %s details',
    (kind) => {
      const from = 's1';
      const to = 's2';
      const dependencies: CompiledWorkflow = {
        ...compiled,
        graph: {
          ...compiled.graph,
          edges: [
            ...(kind === 'blocks' ? [{ from, to, kind: 'blocks' as const }] : []),
            { from, to, kind: 'data', artifact: 'architecture' },
            { from, to, kind: 'data', artifact: 'overview' },
            { from, to, kind: 'data', artifact: 'architecture' },
            ...(kind !== 'data' ? [{ from, to, kind: 'requires' as const }] : []),
            { from: to, to: from, kind: 'data', artifact: 'feedback' },
            { from: to, to: 's3', kind: 'data', artifact: 'unrelated' },
          ],
        },
      };
      const { container, getByRole, getByText, queryByText } = render(
        <WorkflowScopeGraph
          compiled={dependencies}
          scopes={['feature']}
          readOnly
          edgesOnFocus
          onStageClick={vi.fn()}
        />,
      );
      const node = getByRole('button', { name: 's1' });
      fireEvent.mouseEnter(node);
      expect(container.querySelectorAll('path[data-edge]')).toHaveLength(2);
      expect(queryByText('Dependency details')).not.toBeInTheDocument();

      const arrow = container.querySelector('path[data-edge="s1->s2"]')!;
      expect(arrow).toHaveAttribute('stroke-dasharray', kind === 'data' ? '4 3' : '');
      expect(arrow).toHaveAttribute(
        'stroke',
        kind === 'blocks' ? 'var(--destructive)' : 'var(--muted-foreground)',
      );
      expect(arrow.querySelector('title')).toHaveTextContent('Document: architecture');
      expect(arrow.querySelector('title')).toHaveTextContent('Document: overview');

      fireEvent.click(node);
      fireEvent.mouseLeave(node);
      expect(queryByText('Dependency details')).not.toBeInTheDocument();
      expect(container.querySelectorAll('path[data-edge]')).toHaveLength(2);
      const title = arrow.querySelector('title')!;
      expect(title).toHaveTextContent('s1 → s2');
      expect(title.textContent?.match(/Document: architecture/g)).toHaveLength(1);
      if (kind !== 'data') expect(title).toHaveTextContent('Prerequisite');
      if (kind === 'blocks') expect(title).toHaveTextContent('Blocking dependency');
      expect(container.querySelector('path[data-edge="s2->s1"] title')).toHaveTextContent(
        'Document: feedback',
      );
      expect(getByText(/edges live within scope/)).toHaveTextContent('2 edges live within scope');
    },
  );

  // The workflow composer's Validate view: every edge, always, no hover state.
  it('draws every dependency edge by default, without the hover hint', () => {
    const { container, queryByTestId } = render(
      <WorkflowScopeGraph compiled={compiled} scopes={['feature']} readOnly />,
    );
    expect(
      Array.from(container.querySelectorAll('path[data-edge]')).map((p) =>
        p.getAttribute('data-edge'),
      ),
    ).toEqual(['s1->s2', 's2->s3']);
    expect(queryByTestId('scope-graph-edge-hint')).toBeNull();
    const node = container.querySelector('g[transform]:not([role])');
    if (node) fireEvent.mouseEnter(node);
    expect(container.querySelectorAll('path[data-edge]')).toHaveLength(2);
  });

  it('with edgesOnFocus, draws dependency edges only for the hovered or selected stage', () => {
    const handler = vi.fn();
    const { container, getByTestId } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        readOnly
        edgesOnFocus
        onStageClick={handler}
        stageMeta={{
          s1: { number: '1', name: 'Intent Capture', phase: '01' },
          s2: { number: '2', name: 'Scope Definition', phase: '02' },
          s3: { number: '3', name: 'Build', phase: '03' },
        }}
      />,
    );
    const edges = () =>
      Array.from(container.querySelectorAll('path[data-edge]')).map((p) =>
        p.getAttribute('data-edge'),
      );
    expect(edges()).toEqual([]);
    expect(getByTestId('scope-graph-edge-hint')).toHaveTextContent(
      'Hover or select a stage to see its dependencies.',
    );

    const [s1, s2] = Array.from(container.querySelectorAll('g[role="button"]'));
    fireEvent.mouseEnter(s2);
    expect(edges()).toEqual(['s1->s2', 's2->s3']);
    expect(getByTestId('scope-graph-edge-hint')).toHaveTextContent(
      'Showing the dependencies of Scope Definition',
    );
    expect(s2.querySelector('rect')).toHaveAttribute('stroke', 'var(--ring)');
    fireEvent.mouseLeave(s2);
    expect(edges()).toEqual([]);

    // A click pins the stage (and still reaches the host) until clicked again.
    fireEvent.click(s1);
    expect(handler).toHaveBeenCalledWith('s1');
    expect(edges()).toEqual(['s1->s2']);
    expect(getByTestId('scope-graph-edge-hint')).toHaveTextContent(
      'Showing the dependency of Intent Capture · select it again to clear',
    );
    fireEvent.mouseEnter(s2);
    expect(edges()).toEqual(['s1->s2', 's2->s3']);
    fireEvent.mouseLeave(s2);
    expect(edges()).toEqual(['s1->s2']);
    fireEvent.click(s1);
    expect(edges()).toEqual([]);

    // Keyboard focus works like hover.
    fireEvent.focus(s2);
    expect(edges()).toEqual(['s1->s2', 's2->s3']);
    fireEvent.blur(s2);
    expect(edges()).toEqual([]);
  });

  it('SKIPPED status renders dashed stroke and reduced opacity', () => {
    const stageStatus: Record<string, StageState> = { s2: 'SKIPPED' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const node = container.querySelector('g[data-stage-status="SKIPPED"]');
    expect(node).toBeInTheDocument();
    expect(node).toHaveAttribute('opacity', '0.55');
    const rect = node!.querySelector('rect');
    expect(rect).toHaveAttribute('stroke', 'var(--muted-foreground)');
    expect(rect).toHaveAttribute('stroke-dasharray', '4 3');
  });

  it('fires onStageClick when a node is clicked', () => {
    const stageStatus: Record<string, StageState> = { s1: 'SUCCEEDED', s2: 'RUNNING' };
    const handler = vi.fn();
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
        onStageClick={handler}
      />,
    );
    const node = container.querySelector('g[data-stage-status="SUCCEEDED"]');
    expect(node).toBeInTheDocument();
    expect(node).toHaveAttribute('role', 'button');
    fireEvent.click(node!);
    expect(handler).toHaveBeenCalledWith('s1');
  });

  it('renders its legend and summary by default, and hides them on request', () => {
    const { container, rerender } = render(
      <WorkflowScopeGraph compiled={compiled} scopes={['feature']} readOnly />,
    );
    expect(container.querySelector('[aria-label="Legend"]')).toBeInTheDocument();
    expect(container.textContent).toContain('2 of 3 stages run');

    rerender(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        readOnly
        hideLegend
        hideSummary
      />,
    );
    expect(container.querySelector('[aria-label="Legend"]')).not.toBeInTheDocument();
    expect(container.textContent).not.toContain('stages run');
  });

  it('keeps every text at or above the 11 px floor', () => {
    const { container } = render(
      <WorkflowScopeGraph compiled={compiled} scopes={['feature', 'lite']} readOnly />,
    );
    const tiny = [...container.querySelectorAll('[class*="text-["]')].filter((el) => {
      const match = /text-\[(\d+(?:\.\d+)?)px\]/.exec(el.getAttribute('class') ?? '');
      return match && Number(match[1]) < 11;
    });
    expect(tiny).toHaveLength(0);
    expect(container.querySelector('[class*="text-[10px]"]')).toBeNull();
    expect(container.querySelector('[class*="text-[8px]"]')).toBeNull();
  });

  it('does not add interactive attributes when onStageClick is absent', () => {
    const stageStatus: Record<string, StageState> = { s1: 'SUCCEEDED' };
    const { container } = render(
      <WorkflowScopeGraph
        compiled={compiled}
        scopes={['feature']}
        stageStatus={stageStatus}
        readOnly
      />,
    );
    const node = container.querySelector('g[data-stage-status="SUCCEEDED"]');
    expect(node).toBeInTheDocument();
    expect(node).not.toHaveAttribute('role');
  });
});
