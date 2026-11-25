import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';

const compose = vi.fn();
const listComposes = vi.fn();
const recompose = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    compose: (...a: unknown[]) => compose(...a),
    listComposes: (...a: unknown[]) => listComposes(...a),
    recompose: (...a: unknown[]) => recompose(...a),
  },
}));

const compiled = vi.fn();
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: (...a: unknown[]) => compiled(...a),
  },
}));

// The dialog lives under the intent page's IntentProvider: it reads the
// provider's detail and phase tree.
const ctx: { detail: { intent: Intent } | null; workflowPhases: unknown[] | null } = {
  detail: null,
  workflowPhases: null,
};
vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ctx,
}));

import { RecomposePanel } from './RecomposePanel';
import type { Intent, IntentStage } from '@/services/intents';
import { intentCompiledQuery } from '@/lib/intentEntry';
import { queryClient } from '@/lib/queryClient';

const intent = (over: Partial<Intent> = {}): Intent =>
  ({
    id: 'i1',
    executionId: 'i1',
    projectId: 'p1',
    title: 'I',
    prompt: 'X',
    status: 'WAITING',
    workflowId: 'aidlc-v2',
    workflowVersion: 4,
    scope: 'feature',
    composedGrid: null,
    ...over,
  }) as Intent;

const stageRow = (stageId: string, state: string): IntentStage =>
  ({ stageInstanceId: `si-${stageId}`, stageId, state, attempt: 0 }) as IntentStage;

const renderPanel = (over: Partial<Parameters<typeof RecomposePanel>[0]> = {}) => {
  ctx.detail = { intent: over.intent ?? intent() };
  return render(
    <RecomposePanel
      mayControlStage={() => true}
      open
      onOpenChange={vi.fn()}
      projectId="p1"
      intentId="i1"
      intent={intent()}
      stageRows={[stageRow('analyze', 'SUCCEEDED'), stageRow('optional', 'WAITING_FOR_HUMAN')]}
      onRelaunched={vi.fn()}
      {...over}
    />,
  );
};

describe('RecomposePanel', () => {
  beforeEach(() => {
    queryClient.clear();
    compose.mockReset().mockResolvedValue({ composeId: 'c1', mode: 'inflight', state: 'PENDING' });
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    recompose.mockReset().mockResolvedValue({});
    compiled.mockReset().mockResolvedValue({
      scopeGrid: {
        feature: {
          init: 'EXECUTE',
          ideation: 'SKIP',
          analyze: 'EXECUTE',
          optional: 'EXECUTE',
          build: 'EXECUTE',
        },
      },
      autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
      graph: {
        nodes: [
          { stageId: 'init', phasePath: '01', order: 0 },
          { stageId: 'ideation', phasePath: '02', order: 1 },
          { stageId: 'analyze', phasePath: '03', order: 2 },
          { stageId: 'optional', phasePath: '03', order: 3 },
          { stageId: 'build', phasePath: '04', order: 4 },
        ],
        edges: [],
        cycles: [],
        danglingConsumes: [],
        orphanProduces: [],
        unknownArtifacts: [],
        acyclic: true,
      },
      rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
    });
    ctx.workflowPhases = [
      {
        phaseId: 'initialization',
        name: 'Init',
        kind: 'phase',
        path: '01',
        parentPath: null,
        order: 0,
      },
      {
        phaseId: 'ideation',
        name: 'Ideation',
        kind: 'phase',
        path: '02',
        parentPath: null,
        order: 1,
      },
      {
        phaseId: 'inception',
        name: 'Inception',
        kind: 'phase',
        path: '03',
        parentPath: null,
        order: 2,
      },
      {
        phaseId: 'construction',
        name: 'Construction',
        kind: 'phase',
        path: '04',
        parentPath: null,
        order: 3,
      },
    ];
  });

  it('fetches the workflow only when the dialog opens', async () => {
    const onOpenChange = vi.fn();
    const view = renderPanel({ open: false, onOpenChange });
    expect(compiled).not.toHaveBeenCalled();
    view.rerender(
      <RecomposePanel
        mayControlStage={() => true}
        open
        onOpenChange={onOpenChange}
        projectId="p1"
        intentId="i1"
        intent={intent()}
        stageRows={[stageRow('analyze', 'SUCCEEDED'), stageRow('optional', 'WAITING_FOR_HUMAN')]}
        onRelaunched={vi.fn()}
      />,
    );
    await waitFor(() => expect(compiled).toHaveBeenCalled());
    expect(screen.getByRole('heading', { name: 'Reshape remaining stages' })).toBeInTheDocument();
    expect(await screen.findByTestId('stage-grid-editor')).toBeInTheDocument();
  });

  it('compiles the reshaped workflow with the intent release pin', async () => {
    renderPanel({
      intent: intent({
        methodologyRelease: {
          releaseId: 'aidlc:release-a',
          sourceSha: 'a'.repeat(40),
          closureDigest: 'd'.repeat(64),
          importerRevision: 3,
        },
      }),
    });

    // Previous assertion: expect(compiled).toHaveBeenCalledWith('aidlc-v2', 4, 'aidlc:release-a', 3)
    await waitFor(() =>
      expect(compiled).toHaveBeenCalledWith(
        'aidlc-v2',
        4,
        'aidlc:release-a',
        3,
        { projectId: 'p1', intentId: 'i1' },
        null,
        expect.anything(),
      ),
    );
  });

  it('opens on the compile the intent page already loaded', async () => {
    queryClient.setQueryData(
      intentCompiledQuery({ intent: intent() } as never).queryKey,
      await compiled(),
    );
    compiled.mockClear();
    renderPanel();

    expect(await screen.findByTestId('stage-grid-editor')).toBeInTheDocument();
    expect(compiled).not.toHaveBeenCalled();
  });

  it('locks frozen (ran) stages and initialization; a manual flip applies via /recompose', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderPanel({ onOpenChange });
    await screen.findByTestId('stage-grid-editor');
    // analyze ran, init is initialization — both locked.
    expect(screen.getByTestId('grid-stage-analyze').querySelector('input')!.disabled).toBe(true);
    expect(screen.getByTestId('grid-stage-init').querySelector('input')!.disabled).toBe(true);
    // build is pending — flip it to SKIP and apply.
    await user.click(screen.getByTestId('grid-stage-build').querySelector('input')!);
    await user.click(screen.getByTestId('recompose-apply-manual'));
    await waitFor(() =>
      expect(recompose).toHaveBeenCalledWith('p1', 'i1', {
        composedGrid: expect.objectContaining({
          init: 'EXECUTE',
          analyze: 'EXECUTE',
          optional: 'EXECUTE',
          build: 'SKIP',
        }),
        scope: 'feature-recomposed',
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows human stage and phase names with a legend, never raw slugs', async () => {
    compiled.mockResolvedValue({
      scopeGrid: { feature: { 'reverse-engineering': 'EXECUTE', 'nfr-design': 'SKIP' } },
      autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
      graph: {
        nodes: [
          { stageId: 'reverse-engineering', phasePath: '03', order: 0 },
          { stageId: 'nfr-design', phasePath: '04', order: 1 },
        ],
        edges: [],
        cycles: [],
        danglingConsumes: [],
        orphanProduces: [],
        unknownArtifacts: [],
        acyclic: true,
      },
      rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
    });
    ctx.workflowPhases = [
      { phaseId: 'inception', name: '', kind: 'phase', path: '03', parentPath: null, order: 2 },
      {
        phaseId: 'construction',
        name: 'Construction',
        kind: 'phase',
        path: '04',
        parentPath: null,
        order: 3,
      },
    ];
    renderPanel({ stageRows: [stageRow('reverse-engineering', 'SUCCEEDED')] });
    await screen.findByTestId('stage-grid-editor');

    expect(screen.getByRole('checkbox', { name: /Reverse Engineering/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /NFR Design/ })).not.toBeChecked();
    expect(screen.queryByText('reverse-engineering')).not.toBeInTheDocument();
    expect(screen.queryByText('nfr-design')).not.toBeInTheDocument();
    expect(screen.getByText('Inception')).toBeInTheDocument();
    expect(screen.getByText('Construction')).toBeInTheDocument();
  });

  it('locks earlier phases while preserving their skipped values', async () => {
    renderPanel({
      intent: intent({ currentPhase: 'inception', currentStage: null }),
      stageRows: [],
    });
    await screen.findByTestId('stage-grid-editor');

    const earlierStage = screen.getByTestId('grid-stage-ideation').querySelector('input')!;
    const currentStage = screen.getByTestId('grid-stage-analyze').querySelector('input')!;

    expect(earlierStage.disabled).toBe(true);
    expect(earlierStage.checked).toBe(false);
    expect(currentStage.disabled).toBe(false);
  });

  // A 22 s compile used to show "Loading the workflow grid…" with a live
  // "Ask composer" button; now a per-phase skeleton sets the expectation and
  // the composer waits for the grid.
  it('shows a per-phase skeleton with an expectation while the workflow compiles', async () => {
    const fixture = await compiled();
    let resolveCompiled: (value: unknown) => void = () => {};
    compiled.mockReturnValue(
      new Promise((resolve) => {
        resolveCompiled = resolve;
      }),
    );
    renderPanel();

    const loading = screen.getByRole('status', { name: 'Compiling the workflow' });
    expect(loading).toHaveTextContent('Compiling the workflow — usually under 30 s');
    expect(screen.queryByText('Loading the workflow grid…')).not.toBeInTheDocument();
    // One block per phase once the phase tree is known.
    await screen.findByText('Inception');
    expect(screen.getByText('Construction')).toBeInTheDocument();
    expect(loading.querySelectorAll('.animate-pulse').length).toBeGreaterThanOrEqual(8);

    const ask = screen.getByTestId('recompose-ask-composer');
    expect(ask).toBeDisabled();
    expect(screen.getByTestId('recompose-instructions')).toBeDisabled();
    expect(screen.getByText('Available once the workflow grid has loaded')).toHaveAttribute(
      'id',
      ask.getAttribute('aria-describedby')!,
    );

    resolveCompiled(fixture);
    expect(await screen.findByTestId('stage-grid-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('recompose-grid-loading')).not.toBeInTheDocument();
    expect(screen.getByTestId('recompose-ask-composer')).toBeEnabled();
    expect(
      screen.queryByText('Available once the workflow grid has loaded'),
    ).not.toBeInTheDocument();
  });

  it('shows the compile failure with a Retry that compiles again', async () => {
    const user = userEvent.setup();
    const fixture = await compiled();
    compiled.mockReset().mockRejectedValueOnce(new Error('release not found'));
    renderPanel();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The workflow could not be loaded');
    expect(alert).toHaveTextContent('release not found');
    expect(screen.getByTestId('recompose-ask-composer')).toBeDisabled();
    expect(compiled).toHaveBeenCalledTimes(1);

    compiled.mockResolvedValue(fixture);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('stage-grid-editor')).toBeInTheDocument();
    expect(compiled).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('recompose-ask-composer')).toBeEnabled();
  });

  it('asks the composer in inflight mode and applies its proposal', async () => {
    const user = userEvent.setup();
    listComposes.mockResolvedValue({ composes: [] });
    renderPanel();
    // The composer waits for the grid.
    await screen.findByTestId('stage-grid-editor');
    await user.type(screen.getByTestId('recompose-instructions'), 'trim it');
    await user.click(screen.getByTestId('recompose-ask-composer'));
    await waitFor(() =>
      expect(compose).toHaveBeenCalledWith('p1', 'i1', {
        mode: 'inflight',
        instructions: 'trim it',
      }),
    );
    // The poll returns a completed proposal.
    listComposes.mockResolvedValue({
      composes: [
        {
          composeId: 'c1',
          mode: 'inflight',
          state: 'COMPLETED',
          source: 'llm',
          proposal: {
            mode: 'custom',
            scope: 'trimmed',
            grid: {
              init: 'EXECUTE',
              ideation: 'EXECUTE',
              analyze: 'EXECUTE',
              optional: 'EXECUTE',
              build: 'SKIP',
            },
            rationale: ['tail not needed'],
            confidence: 0.9,
          },
          validation: {
            valid: true,
            errors: [],
            warnings: [],
            summary: {
              executedStages: 3,
              totalStages: 4,
              approvalGates: 2,
              perUnitStages: 0,
              skippedStages: 0,
              outOfScopeStages: 1,
            },
          },
          failureReason: null,
        },
      ],
    });
    const proposalCard = await screen.findByTestId('recompose-proposal', undefined, {
      timeout: 6000,
    });
    expect(proposalCard.textContent).toContain('trimmed');
    await user.click(screen.getByTestId('recompose-apply-proposal'));
    await waitFor(() =>
      expect(recompose).toHaveBeenCalledWith('p1', 'i1', {
        composedGrid: {
          init: 'EXECUTE',
          ideation: 'SKIP',
          analyze: 'EXECUTE',
          optional: 'EXECUTE',
          build: 'SKIP',
        },
        scope: 'trimmed',
      }),
    );
  });
});
