// The composer's Rules tab wiring (#783): what the composer hands the rule stack
// and the attach call, end to end through WorkflowComposer.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiError } from '@/services/api';

const get = vi.fn();
const compiled = vi.fn();
const executionPreview = vi.fn();
const addRuleRef = vi.fn();
const list = vi.fn();
const stableCatalog = vi.fn();
const catalog = vi.fn();

vi.mock('@/services/workflows', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/workflows')>();
  return {
    ...original,
    workflowsService: {
      get: (...a: unknown[]) => get(...a),
      compiled: (...a: unknown[]) => compiled(...a),
      executionPreview: (...a: unknown[]) => executionPreview(...a),
      addRuleRef: (...a: unknown[]) => addRuleRef(...a),
    },
  };
});
vi.mock('@/services/blocks', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/blocks')>();
  return { ...original, blocksService: { list: (...a: unknown[]) => list(...a) } };
});
vi.mock('@/services/aidlcReleases', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/services/aidlcReleases')>();
  return {
    ...original,
    aidlcReleasesService: {
      stableCatalog: (...a: unknown[]) => stableCatalog(...a),
      catalog: (...a: unknown[]) => catalog(...a),
    },
  };
});

import WorkflowComposer from './WorkflowComposer';

const STABLE = 'aidlc:stable-release';

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const libraryRule = {
  id: 'team-language',
  blockId: 'team-language',
  blockType: 'RULE',
  tenantId: 'default',
  name: 'Team Language',
  layer: 'team',
  version: 1,
  readOnly: false,
  hasBody: true,
  bodyBytes: 10,
};
const stageRule = {
  ...libraryRule,
  id: 'old-stage',
  blockId: 'old-stage',
  name: 'Old Stage',
  layer: 'stage',
  tenantId: 'SYSTEM',
  readOnly: true,
};

const compiledView = (rules: Record<string, unknown> = {}) => ({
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
    unresolved: [],
    inapplicable: [],
    unplaced: [],
    ...rules,
  },
  libraryRelease: STABLE,
});

beforeEach(() => {
  get.mockReset().mockResolvedValue({
    id: 'my-flow',
    workflowId: 'my-flow',
    name: 'My flow',
    objective: '',
    owner: 'default',
    readOnly: false,
    version: 1,
    phases: [],
    placements: [],
    scopeRefs: [],
    ruleRefs: [{ ruleId: 'old-stage', layer: 'stage', ruleTenant: 'SYSTEM' }],
  });
  list
    .mockReset()
    .mockImplementation((type) =>
      Promise.resolve({ blocks: type === 'rule' ? [libraryRule, stageRule] : [] }),
    );
  stableCatalog.mockReset().mockResolvedValue({
    releaseId: STABLE,
    release: { releaseId: STABLE, upstreamVersion: '2.11.3' },
    contents: { release: { releaseId: STABLE }, workflow: null, blocks: {} },
  });
  catalog.mockReset();
  compiled.mockReset().mockResolvedValue(
    compiledView({
      inapplicable: [{ ruleId: 'old-stage', layer: 'stage', reason: 'stage_layer' }],
    }),
  );
  executionPreview
    .mockReset()
    .mockResolvedValue({ valid: true, errors: [], warnings: [], plan: null });
  addRuleRef.mockReset();
});

const openRules = async () => {
  render(
    <MemoryRouter initialEntries={['/workflows/my-flow']}>
      <Routes>
        <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
      </Routes>
    </MemoryRouter>,
  );
  const user = userEvent.setup();
  await screen.findByRole('heading', { name: 'My flow' });
  await user.click(screen.getByRole('tab', { name: 'Rules' }));
  return user;
};

describe('WorkflowComposer Rules tab', () => {
  it('passes the compiled skipped refs to the rule stack', async () => {
    await openRules();
    const stage = await screen.findByTestId('rule-layer-stage');
    expect(within(stage).getByText(/not applied to runs yet/)).toBeInTheDocument();
  });

  it('attaches against the release in force, holds Attach while saving, and shows a 409', async () => {
    let reject!: (error: unknown) => void;
    addRuleRef.mockReturnValue(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      }),
    );
    const user = await openRules();
    const attach = () =>
      screen.getByRole('button', { name: 'Attach Team Language to the workflow' });
    await waitFor(() => expect(attach()).toBeEnabled());

    await user.click(attach());
    expect(addRuleRef).toHaveBeenCalledWith('my-flow', 'team-language', 'team', 'default', STABLE);
    await waitFor(() => expect(attach()).toBeDisabled());

    reject(new ApiError(409, "Rule 'team-language' is already attached at layer 'team'"));
    expect(await screen.findByText(/already attached at layer 'team'/)).toBeInTheDocument();
    await waitFor(() => expect(attach()).toBeEnabled());
    expect(addRuleRef).toHaveBeenCalledTimes(1);
  });

  it('loads the composer when the rule list request fails and shows the error in Rules', async () => {
    list.mockImplementation((type) =>
      type === 'rule'
        ? Promise.reject(new Error('Rule store unavailable'))
        : Promise.resolve({ blocks: [] }),
    );

    const user = await openRules();
    expect(screen.getByRole('heading', { name: 'My flow' })).toBeInTheDocument();
    expect(screen.getByTestId('rule-layer-stage')).toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Rule store unavailable/);

    await user.click(screen.getByRole('tab', { name: 'Compose' }));
    expect(screen.getByRole('tab', { name: 'Compose' })).toHaveAttribute('data-state', 'active');
  });

  it('does not block initial composer load while the rule list request is pending', async () => {
    let resolveRules!: (value: { blocks: unknown[] }) => void;
    list.mockImplementation((type) =>
      type === 'rule'
        ? new Promise((resolve) => {
            resolveRules = resolve;
          })
        : Promise.resolve({ blocks: [] }),
    );

    render(
      <MemoryRouter initialEntries={['/workflows/my-flow']}>
        <Routes>
          <Route path="/workflows/:workflowId" element={<WorkflowComposer />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'My flow' })).toBeInTheDocument();
    resolveRules({ blocks: [libraryRule, stageRule] });

    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Rules' }));
    expect(await screen.findByText('Team Language')).toBeInTheDocument();
  });
});
