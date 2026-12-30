import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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
const getWorkflow = vi.fn();
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: (...a: unknown[]) => compiled(...a),
    get: (...a: unknown[]) => getWorkflow(...a),
  },
}));

import { RecomposePanel } from './RecomposePanel';
import type { Intent, IntentStage } from '@/services/intents';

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
    // Reshape mechanics; the tests of the disabled policy override it.
    stageSkipping: 'enabled',
    ...over,
  }) as Intent;

const stageRow = (stageId: string, state: string): IntentStage =>
  ({ stageInstanceId: `si-${stageId}`, stageId, state, attempt: 0 }) as IntentStage;

const renderPanel = (over: Partial<Parameters<typeof RecomposePanel>[0]> = {}) =>
  render(
    <RecomposePanel
      mayControlStage={() => true}
      open
      onOpenChange={vi.fn()}
      projectId="p1"
      intentId="i1"
      intent={intent()}
      stageRows={[stageRow('analyze', 'SUCCEEDED'), stageRow('optional', 'WAITING_FOR_HUMAN')]}
      workflowVersion={4}
      onApplied={vi.fn()}
      {...over}
    />,
  );

describe('RecomposePanel', () => {
  beforeEach(() => {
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
          { stageId: 'init', phasePath: '01', order: 0, skipBlockReason: 'initialization' },
          {
            stageId: 'ideation',
            phasePath: '02',
            order: 1,
            skipBlockReason: 'execution is ALWAYS — only CONDITIONAL stages are skippable',
          },
          {
            stageId: 'analyze',
            phasePath: '03',
            order: 2,
            skipBlockReason: 'execution is ALWAYS — only CONDITIONAL stages are skippable',
          },
          {
            stageId: 'optional',
            phasePath: '03',
            order: 3,
            execution: 'CONDITIONAL',
            skipBlockReason: null,
          },
          {
            stageId: 'build',
            phasePath: '04',
            order: 4,
            skipBlockReason: 'execution is ALWAYS — only CONDITIONAL stages are skippable',
          },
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
    getWorkflow.mockReset().mockResolvedValue({
      phases: [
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
      ],
    });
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
        workflowVersion={4}
        onApplied={vi.fn()}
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
      expect(compiled).toHaveBeenCalledWith('aidlc-v2', 4, 'aidlc:release-a', 3, {
        projectId: 'p1',
        intentId: 'i1',
      }),
    );
  });

  it('uses compiled release phases without fetching the mutable workflow', async () => {
    compiled.mockResolvedValue({
      phases: [
        {
          phaseId: 'inception',
          name: 'Pinned Inception',
          kind: 'phase',
          path: '03',
          parentPath: null,
          order: 2,
        },
      ],
      scopeGrid: { feature: { analyze: 'EXECUTE' } },
      autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
      graph: {
        nodes: [{ stageId: 'analyze', phasePath: '03', order: 0 }],
        edges: [],
        cycles: [],
        danglingConsumes: [],
        orphanProduces: [],
        unknownArtifacts: [],
        acyclic: true,
      },
      rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
    });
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

    expect(await screen.findByText('Pinned Inception')).toBeInTheDocument();
    expect(getWorkflow).not.toHaveBeenCalled();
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

  it('applies to a parked run without a relaunch and says so', async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    renderPanel({ intent: intent({ reshapeInPlace: true }), onApplied });
    await screen.findByTestId('stage-grid-editor');
    const build = () => screen.getByTestId('grid-stage-build').querySelector('input')!;
    await user.click(build());
    expect(screen.getByTestId('recompose-effect')).toHaveTextContent(
      'Applies after the current stage, without a restart. Open questions and answers stay as they are.',
    );
    const apply = screen.getByTestId('recompose-apply-manual');
    expect(apply).toHaveTextContent(/^Apply changes$/);
    // Flipped back: nothing to apply.
    await user.click(build());
    expect(apply).toBeDisabled();
    await user.click(build());
    await user.click(apply);
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(recompose).toHaveBeenCalledWith('p1', 'i1', {
      composedGrid: expect.objectContaining({ optional: 'EXECUTE', build: 'SKIP' }),
      inPlace: true,
    });
    // The run keeps waiting, so the panel starts from its new selection again.
    await waitFor(() =>
      expect(screen.queryByTestId('recompose-apply-manual')).not.toBeInTheDocument(),
    );
  });

  it('asks for a decision on the changed stages when it applies in place', async () => {
    const user = userEvent.setup();
    renderPanel({
      intent: intent({ reshapeInPlace: true }),
      mayControlStage: (id) => id !== 'build',
    });
    await screen.findByTestId('stage-grid-editor');
    await user.click(screen.getByTestId('grid-stage-build').querySelector('input')!);
    expect(screen.getByTestId('recompose-apply-manual')).toBeDisabled();
  });

  it.each([
    [
      'WAITING' as const,
      'This restarts the run at Optional. Open questions are withdrawn, and answers you have not submitted are not used.',
    ],
    ['FAILED' as const, 'This restarts the run at Optional.'],
  ])('warns what a relaunch of a %s run does', async (status, text) => {
    const user = userEvent.setup();
    renderPanel({
      intent: intent({ status }),
      stageRows: [
        stageRow('init', 'SUCCEEDED'),
        stageRow('analyze', 'SUCCEEDED'),
        stageRow('optional', status === 'FAILED' ? 'FAILED' : 'WAITING_FOR_HUMAN'),
      ],
    });
    await screen.findByTestId('stage-grid-editor');
    await user.click(screen.getByTestId('grid-stage-build').querySelector('input')!);
    expect(screen.getByTestId('recompose-effect').textContent).toBe(text);
    expect(screen.getByTestId('recompose-apply-manual')).toHaveTextContent(
      'Apply changes & relaunch',
    );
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

  it('asks the composer in inflight mode and applies its proposal', async () => {
    const user = userEvent.setup();
    listComposes.mockResolvedValue({ composes: [] });
    renderPanel();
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

  describe('with stage skipping off for the intent', () => {
    const disabledIntent = intent({ stageSkipping: 'disabled' });

    it('locks the required pending stages and leaves conditional ones free', async () => {
      const user = userEvent.setup();
      renderPanel({ intent: disabledIntent, stageRows: [stageRow('analyze', 'SUCCEEDED')] });
      await screen.findByTestId('stage-grid-editor');
      expect(screen.getByTestId('recompose-dialog').textContent).toContain(
        'Stage skipping is off for this intent, so required stages stay on.',
      );
      // build is required and pending: locked on. optional is CONDITIONAL.
      const build = screen.getByTestId('grid-stage-build').querySelector('input')!;
      expect(build.disabled).toBe(true);
      expect(build.checked).toBe(true);
      expect(
        screen.getByTestId('grid-stage-build').querySelector('[title]')!.getAttribute('title'),
      ).toBe('Required stage: stage skipping is off for this intent');
      await user.click(screen.getByTestId('grid-stage-optional').querySelector('input')!);
      await user.click(screen.getByTestId('recompose-apply-manual'));
      await waitFor(() =>
        expect(recompose).toHaveBeenCalledWith('p1', 'i1', {
          composedGrid: expect.objectContaining({ optional: 'SKIP', build: 'EXECUTE' }),
          scope: 'feature-recomposed',
        }),
      );
    });

    it('leaves a required stage the run does not execute free to add', async () => {
      const user = userEvent.setup();
      renderPanel({
        intent: intent({
          stageSkipping: 'disabled',
          composedGrid: { init: 'EXECUTE', analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
        }),
        stageRows: [stageRow('analyze', 'SUCCEEDED')],
      });
      await screen.findByTestId('stage-grid-editor');
      const build = screen.getByTestId('grid-stage-build').querySelector('input')!;
      expect(build.disabled).toBe(false);
      await user.click(build);
      await user.click(screen.getByTestId('recompose-apply-manual'));
      await waitFor(() =>
        expect(recompose).toHaveBeenCalledWith('p1', 'i1', {
          composedGrid: expect.objectContaining({ build: 'EXECUTE' }),
          scope: 'feature-recomposed',
        }),
      );
    });

    it('follows the compiled skipBlockReason, not its own reading of execution', async () => {
      // The server says build may be skipped (no reason), though the node
      // carries no execution value: the panel must not lock it.
      const base = await compiled.getMockImplementation()!();
      compiled.mockResolvedValue({
        ...base,
        graph: {
          ...base.graph,
          nodes: base.graph.nodes.map((n: { stageId: string }) =>
            n.stageId === 'build' ? { ...n, skipBlockReason: null } : n,
          ),
        },
      });
      renderPanel({ intent: disabledIntent, stageRows: [stageRow('analyze', 'SUCCEEDED')] });
      await screen.findByTestId('stage-grid-editor');
      expect(screen.getByTestId('grid-stage-build').querySelector('input')!.disabled).toBe(false);
    });

    it('locks a stage when the compiled view has no skipBlockReason', async () => {
      // An older workflows API without the field: fail closed, the backend
      // stays the authority.
      const base = await compiled.getMockImplementation()!();
      compiled.mockResolvedValue({
        ...base,
        graph: {
          ...base.graph,
          nodes: base.graph.nodes.map(
            ({ skipBlockReason: _omit, ...n }: { skipBlockReason?: string | null }) => n,
          ),
        },
      });
      renderPanel({ intent: disabledIntent, stageRows: [stageRow('analyze', 'SUCCEEDED')] });
      await screen.findByTestId('stage-grid-editor');
      expect(screen.getByTestId('grid-stage-build').querySelector('input')!.disabled).toBe(true);
    });

    it('treats an intent without the setting as off', async () => {
      renderPanel({
        intent: intent({ stageSkipping: undefined }),
        stageRows: [stageRow('analyze', 'SUCCEEDED')],
      });
      await screen.findByTestId('stage-grid-editor');
      expect(screen.getByTestId('grid-stage-build').querySelector('input')!.disabled).toBe(true);
    });

    it('does not apply a composer proposal that drops a required stage', async () => {
      const user = userEvent.setup();
      renderPanel({ intent: disabledIntent, stageRows: [stageRow('analyze', 'SUCCEEDED')] });
      await user.click(screen.getByTestId('recompose-ask-composer'));
      // The poll returns a proposal composed before the in-flight pin.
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
              grid: { init: 'EXECUTE', analyze: 'EXECUTE', optional: 'EXECUTE', build: 'SKIP' },
              rationale: ['tail not needed'],
              confidence: 0.9,
            },
            validation: { valid: true, errors: [], warnings: [] },
            failureReason: null,
          },
        ],
      });
      const warning = await screen.findByTestId('recompose-proposal-required', undefined, {
        timeout: 6000,
      });
      expect(warning.textContent).toContain('build');
      expect(warning).toHaveAttribute('role', 'status');
      expect(screen.getByTestId('recompose-apply-proposal')).toBeDisabled();
      expect(screen.getByTestId('recompose-apply-proposal')).toHaveAttribute(
        'aria-describedby',
        'recompose-proposal-required',
      );
      expect(recompose).not.toHaveBeenCalled();
    });
  });
});
