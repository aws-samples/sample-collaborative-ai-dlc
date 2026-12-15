import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';

// The scope and the selection of stages in the configuration of an intent. A
// platform intent has them from its workflow and may reshape them. A native
// intent has them from the plan its run reported, and is never offered a
// reshape, whatever the page hands to the dialog.

const context = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('@/contexts/IntentContext', () => ({ useIntent: () => context.value }));

import { IntentConfigurationDialog } from './IntentConfigurationDialog';

const compiled = {
  scopeGrid: {
    poc: { 'state-init': 'EXECUTE', 'intent-capture': 'EXECUTE', feasibility: 'SKIP' },
  },
  graph: {
    nodes: [
      { stageId: 'state-init', phasePath: '01', order: 1 },
      { stageId: 'intent-capture', phasePath: '02', order: 2 },
      { stageId: 'feasibility', phasePath: '02', order: 3 },
    ],
  },
};

const intentOf = (over: Record<string, unknown>) => ({
  status: 'WAITING',
  workflowId: 'aidlc-v2',
  scope: 'poc',
  composedGrid: null,
  skipStageIds: null,
  prompt: 'Add a health endpoint',
  agentCli: null,
  cliModels: null,
  environment: null,
  ...over,
});
const native = { engine: 'native', workflowId: null, primaryRepo: 'acme/shop' };

const show = (intent: Record<string, unknown>, plan?: unknown) => {
  context.value = {
    detail: { intent, ...(plan === undefined ? {} : { plan }) },
    compiled: plan === null ? null : compiled,
    initializationPhasePaths: new Set(['01']),
  };
  const onOpenChange = vi.fn();
  const onOpenReshape = vi.fn();
  render(
    <IntentConfigurationDialog open onOpenChange={onOpenChange} onOpenReshape={onOpenReshape} />,
  );
  return { onOpenChange, onOpenReshape };
};
// The value that stands under a label of the dialog.
const valueOf = (label: string) => screen.getByText(label).parentElement as HTMLElement;

beforeEach(() => {
  context.value = {};
});

describe('IntentConfigurationDialog', () => {
  it('lets a platform intent reshape its stages: the dialog closes and the reshape opens', async () => {
    const { onOpenChange, onOpenReshape } = show(intentOf({}));

    expect(screen.getByText('(aidlc-v2)')).toBeInTheDocument();
    expect(valueOf('Scope')).toHaveTextContent('poc');
    // The stage of the workspace is not counted.
    expect(valueOf('Selected stages')).toHaveTextContent('1 of 2');
    expect(screen.queryByText('Primary repository')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Reshape' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOpenReshape).toHaveBeenCalledTimes(1);
  });

  it('calls the scope of a platform intent that names none the default one', () => {
    show(intentOf({ scope: null }));
    expect(valueOf('Scope')).toHaveTextContent('Default');
  });

  it('shows the scope and the selection of a native intent with a plan, and no reshape, whatever it is handed', () => {
    const { onOpenReshape } = show(intentOf(native), {});

    expect(screen.getByText('(Native)')).toBeInTheDocument();
    expect(valueOf('Primary repository')).toHaveTextContent('acme/shop');
    expect(valueOf('Scope')).toHaveTextContent('poc');
    expect(valueOf('Selected stages')).toHaveTextContent('1 of 2');
    expect(screen.queryByRole('button', { name: 'Reshape' })).toBeNull();
    expect(onOpenReshape).not.toHaveBeenCalled();
  });

  it('says that a native intent whose run named no scope has none', () => {
    show(intentOf({ ...native, scope: null }), {});

    expect(valueOf('Scope')).toHaveTextContent(/^Scope\s*None$/);
    // Without a scope the run takes every stage.
    expect(valueOf('Selected stages')).toHaveTextContent('2 of 2');
  });

  it('leaves both out for a native intent that has no plan', () => {
    show(intentOf({ ...native, scope: null }), null);

    expect(valueOf('Primary repository')).toHaveTextContent('acme/shop');
    expect(screen.queryByText('Scope')).toBeNull();
    expect(screen.queryByText('Selected stages')).toBeNull();
    expect(screen.queryByText('Unavailable')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reshape' })).toBeNull();
  });
});
