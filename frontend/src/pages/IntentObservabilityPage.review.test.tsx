import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { clearIntentCache, IntentProvider, stageRowKey, useIntent } from '@/contexts/IntentContext';
import IntentObservabilityPage from './IntentObservabilityPage';

// Exercise the real provider, overview, list, stage details and dependency
// graph together. Only transport and the current reader's identity are mocked.
const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  compiled: vi.fn(),
  responsibilities: vi.fn(),
  readOnly: false,
}));

vi.mock('@/hooks/useIntentEvents', () => ({ useIntentEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'Reader', email: 'reader@example.com' } }),
}));
vi.mock('@/contexts/SpacePermissionsContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/SpacePermissionsContext')>()),
  useSpacePermissions: () => ({
    readOnly: mocks.readOnly,
    canManage: false,
    loading: false,
    documentEpoch: 0,
  }),
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: () => ({ project: { name: 'Shop', userRole: 'member' } }),
  getCachedIntentSummary: () => undefined,
}));
vi.mock('@/components/discussion/DiscussButton', () => ({ DiscussButton: () => null }));
vi.mock('@/services/intents', () => ({
  intentsService: { get: (...args: unknown[]) => mocks.get(...args) },
}));
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: (...args: unknown[]) => mocks.compiled(...args),
    get: async () => ({
      id: 'workflow',
      version: 1,
      phases: [{ phaseId: 'construction', path: '02', name: 'Construction' }],
      stages: [],
    }),
  },
}));
vi.mock('@/services/stageResponsibilities', () => ({
  stageResponsibilitiesService: {
    get: (...args: unknown[]) => mocks.responsibilities(...args),
  },
}));
vi.mock('@/services/aidlcReleases', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/aidlcReleases')>()),
  aidlcReleasesService: { sharedChannels: async () => ({ pinningEnabled: false }) },
}));

function detail() {
  return {
    intent: {
      id: 'i1',
      executionId: 'i1',
      projectId: 'p1',
      title: 'Shop',
      status: 'WAITING',
      scope: 'feature',
      workflowId: 'workflow',
      workflowVersion: 1,
      currentStage: 'code-generation',
      createdAt: null,
      updatedAt: null,
      completedAt: null,
    },
    stages: [],
    gates: [],
    events: [],
    metrics: [],
    artifacts: [],
    sensorRuns: [],
    outputs: [],
    units: [],
  };
}

function stage(unitSlug: string | null, state = 'SUCCEEDED') {
  return {
    stageId: 'code-generation',
    stageInstanceId: `si-${unitSlug ?? 'once'}`,
    unitSlug,
    sectionIndex: 0,
    phase: 'construction',
    state,
    attempt: 1,
    startedAt: null,
    completedAt: null,
  };
}

function unitDetail() {
  return {
    ...detail(),
    stages: [stage('payments')],
    unitPlan: {
      units: [
        { slug: 'payments', dependsOn: [] },
        { slug: 'search', dependsOn: ['payments'] },
        { slug: 'cart', dependsOn: ['payments'] },
      ],
      batches: [['payments'], ['search', 'cart']],
      unitCount: 3,
      skipMatrix: {} as Record<string, string[]>,
    },
    units: [
      { slug: 'payments', state: 'PR_READY', sectionIndex: 0, dependsOn: [] },
      { slug: 'search', state: 'PENDING', sectionIndex: 0, dependsOn: ['payments'] },
      { slug: 'cart', state: 'PENDING', sectionIndex: 0, dependsOn: ['payments'] },
    ],
    artifacts: [
      {
        id: 'payments-doc',
        title: 'Payments design',
        createdByStageInstanceId: 'si-payments',
        content: '# Payments',
      },
    ],
  };
}

function compiled(forEach: string | null = 'unit-of-work', execution = 'ALWAYS') {
  return {
    scopeGrid: { feature: { 'code-generation': 'EXECUTE' } },
    graph: {
      nodes: [{ stageId: 'code-generation', phasePath: '02', order: 1, forEach, execution }],
      edges: [],
    },
  };
}

function SelectionProbe() {
  const { stageRows, selectedStageId } = useIntent();
  const row = stageRows.find((candidate) => stageRowKey(candidate) === selectedStageId);
  return (
    <output data-testid="selection">
      {row ? `${row.unitSlug ?? 'once'}:${row.state}:${row.stageInstanceId ?? 'unrecorded'}` : ''}
    </output>
  );
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/space/p1/intent/i1/observability']}>
      <Routes>
        <Route
          path="/space/:projectId/intent/:intentId/observability"
          element={
            <IntentProvider>
              <IntentObservabilityPage />
              <SelectionProbe />
            </IntentProvider>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

async function openDependencies() {
  await userEvent.click(await screen.findByRole('button', { name: 'View stage dependencies' }));
  const sheet = await screen.findByRole('dialog', { name: 'Stage dependencies' });
  const node = await within(sheet).findByRole('button', { name: 'Code Generation' });
  return { sheet, node };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearIntentCache();
  mocks.readOnly = false;
  mocks.compiled.mockResolvedValue(compiled());
  mocks.get.mockResolvedValue(unitDetail());
  mocks.responsibilities.mockResolvedValue({
    stages: [],
    unattributedAccess: { edit: true, decide: true },
  });
});

describe('overview dependencies with units that have not started', () => {
  it.each([null, 'search'])(
    'opens planned inputs and outputs from the graph, including repeat visits to %s',
    async (unitSlug) => {
      const plan = compiled(unitSlug ? 'unit-of-work' : null);
      mocks.compiled.mockResolvedValue({
        ...plan,
        scopeGrid: {
          feature: { design: 'EXECUTE', 'code-generation': 'EXECUTE', test: 'EXECUTE' },
        },
        graph: {
          nodes: [
            { stageId: 'design', phasePath: '02', order: 0 },
            ...plan.graph.nodes,
            { stageId: 'test', phasePath: '02', order: 2 },
          ],
          edges: [
            { from: 'design', to: 'code-generation', kind: 'data', artifact: 'architecture' },
            { from: 'code-generation', to: 'test', kind: 'data', artifact: 'source-code' },
          ],
        },
      });
      if (!unitSlug) mocks.get.mockResolvedValue({ ...detail(), stages: [stage(null)] });
      renderPage();

      // Ordinary stage selection still leaves the secondary Details section folded.
      if (!unitSlug) {
        await userEvent.click(await screen.findByRole('button', { name: 'Construction' }));
        await userEvent.click(
          await screen.findByRole('button', { name: /Code Generation.*Completed/ }),
        );
        expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute(
          'aria-expanded',
          'false',
        );
      }

      for (let visit = 0; visit < 2; visit++) {
        const { sheet, node } = await openDependencies();
        await userEvent.click(node);
        await userEvent.click(
          within(sheet).getByRole('button', {
            name: unitSlug ? /Search.*Not started/ : /Open stage detail/,
          }),
        );
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByTestId('selection')).toHaveTextContent(
          unitSlug ? 'search:PENDING:unrecorded' : 'once:SUCCEEDED:si-once',
        );
        const details = screen.getByRole('button', { name: 'Details' });
        expect(details).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('Planned inputs')).toBeVisible();
        expect(screen.getByText(/Architecture/)).toBeVisible();
        expect(screen.getByText('Planned outputs')).toBeVisible();
        expect(screen.getByText('Source Code')).toBeVisible();
        if (unitSlug) {
          expect(screen.queryByRole('button', { name: 'Payments design' })).not.toBeInTheDocument();
        }
        await userEvent.click(details);
        expect(details).toHaveAttribute('aria-expanded', 'false');
      }
    },
  );

  it('counts every planned unit and opens each pending lane without borrowing another unit’s documents', async () => {
    renderPage();
    const { sheet, node } = await openDependencies();
    expect(node).toHaveAttribute('data-stage-status', 'PENDING');
    expect(sheet).toHaveTextContent('1 of 3 stages completed');
    await userEvent.click(node);
    const chooser = within(sheet).getByRole('group', { name: 'Choose a unit for Code Generation' });
    expect(within(chooser).getByRole('button', { name: /Payments.*Completed/ })).toBeVisible();
    expect(within(chooser).getByRole('button', { name: /Cart.*Not started/ })).toBeVisible();
    await userEvent.click(within(chooser).getByRole('button', { name: /Search.*Not started/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('selection')).toHaveTextContent('search:PENDING:unrecorded');
    expect(
      screen.getByRole('button', { name: /Code Generation.*Not started/, expanded: true }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Payments design' })).not.toBeInTheDocument();

    const reopened = await openDependencies();
    await userEvent.click(reopened.node);
    await userEvent.click(
      within(reopened.sheet).getByRole('button', { name: /Cart.*Not started/ }),
    );
    expect(screen.getByTestId('selection')).toHaveTextContent('cart:PENDING:unrecorded');

    const last = await openDependencies();
    await userEvent.click(last.node);
    await userEvent.click(within(last.sheet).getByRole('button', { name: /Payments.*Completed/ }));
    expect(screen.getByTestId('selection')).toHaveTextContent('payments:SUCCEEDED:si-payments');
    expect(screen.getByRole('button', { name: 'Payments design' })).toBeVisible();
  });

  it.each([
    ['CONDITIONAL', 'SUCCEEDED', 'Skipped'],
    ['ALWAYS', 'PENDING', 'Not started'],
  ])('applies per-unit skips only to %s stages', async (execution, state, label) => {
    const run = unitDetail();
    run.unitPlan.skipMatrix = { search: ['code-generation'], cart: ['code-generation'] };
    mocks.get.mockResolvedValue(run);
    mocks.compiled.mockResolvedValue(compiled('unit-of-work', execution));
    renderPage();
    const { sheet, node } = await openDependencies();
    expect(node).toHaveAttribute('data-stage-status', state);
    await userEvent.click(node);
    expect(
      within(sheet).getByRole('button', { name: new RegExp(`Search.*${label}`) }),
    ).toBeVisible();
    expect(within(sheet).getByRole('button', { name: new RegExp(`Cart.*${label}`) })).toBeVisible();
  });

  it('uses a recorded failure even when the unit plan says to skip the stage', async () => {
    const run = unitDetail();
    run.unitPlan.skipMatrix = { search: ['code-generation'] };
    run.stages.push(stage('search', 'FAILED'));
    mocks.get.mockResolvedValue(run);
    mocks.compiled.mockResolvedValue(compiled('unit-of-work', 'CONDITIONAL'));
    renderPage();
    const { sheet, node } = await openDependencies();
    expect(node).toHaveAttribute('data-stage-status', 'FAILED');
    await userEvent.click(node);
    await userEvent.click(within(sheet).getByRole('button', { name: /Search.*Failed/ }));
    expect(screen.getByTestId('selection')).toHaveTextContent('search:FAILED:si-search');
  });

  it('keeps a once-per-workflow stage single even when there is a unit plan', async () => {
    mocks.get.mockResolvedValue({ ...unitDetail(), stages: [stage(null)] });
    mocks.compiled.mockResolvedValue(compiled(null));
    renderPage();
    const { sheet, node } = await openDependencies();
    expect(sheet).toHaveTextContent('1 of 1 stage completed');
    await userEvent.click(node);
    expect(sheet).toBeVisible();
    await userEvent.click(within(sheet).getByRole('button', { name: /Open stage detail/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('selection')).toHaveTextContent('once:SUCCEEDED:si-once');
  });
});

describe('overview question permissions', () => {
  it.each([
    { role: 'viewer of a failed run', readOnly: true, status: 'FAILED', canRetry: false },
    {
      role: 'member without the decision on an active run',
      readOnly: false,
      status: 'RUNNING',
      canRetry: false,
    },
    { role: 'member recovering a failed run', readOnly: false, status: 'FAILED', canRetry: true },
  ])('preserves recovery permissions for a $role', async ({ readOnly, status, canRetry }) => {
    mocks.readOnly = readOnly;
    mocks.compiled.mockResolvedValue(compiled(null));
    mocks.responsibilities.mockResolvedValue({
      enforceStageRoles: true,
      stages: [
        {
          stageId: 'code-generation',
          stageInstanceId: 'si-once',
          access: { edit: false, decide: false },
        },
      ],
      restartAccess: { cancel: false, recoveryRetry: !readOnly, reshape: false, rewind: {} },
    });
    const run = detail();
    run.intent.status = status;
    mocks.get.mockResolvedValue({ ...run, stages: [stage(null, 'FAILED')] });
    renderPage();
    const stageButton = await screen.findByRole('button', { name: /Code Generation.*Failed/ });
    expect(screen.queryByRole('button', { name: /^Restart from this stage/ })).toBeNull();
    if (readOnly) {
      for (const button of screen.queryAllByRole('button', { name: /^(Retry|Restart)/ })) {
        expect(button).toBeDisabled();
      }
    }
    const retryButtons = screen.queryAllByRole('button', { name: /^Retry/ });
    expect(retryButtons.length > 0).toBe(canRetry);
    await userEvent.click(stageButton);
    expect(screen.queryAllByRole('button', { name: /^Retry/ }).length > 0).toBe(canRetry);
  });

  it.each([
    { role: 'viewer', readOnly: true, decide: true, action: 'View', message: 'an answer' },
    {
      role: 'member without the decision',
      readOnly: false,
      decide: false,
      action: 'View',
      message: 'an answer',
    },
    { role: 'decision-maker', readOnly: false, decide: true, action: 'Answer', message: 'you' },
  ])(
    'uses the same question wording and action for a $role throughout the overview',
    async ({ readOnly, decide, action, message }) => {
      mocks.readOnly = readOnly;
      mocks.compiled.mockResolvedValue(compiled(null));
      mocks.responsibilities.mockResolvedValue({
        enforceStageRoles: true,
        stages: [
          {
            stageId: 'code-generation',
            stageInstanceId: 'si-once',
            access: { edit: decide, decide },
          },
        ],
      });
      mocks.get.mockResolvedValue({
        ...detail(),
        stages: [stage(null, 'WAITING_FOR_HUMAN')],
        gates: [
          {
            humanTaskId: 'question-1',
            stageInstanceId: 'si-once',
            kind: 'question',
            status: 'pending',
            prompt: 'Which database?',
          },
        ],
      });
      renderPage();
      expect(await screen.findByText(`1 question waiting for ${message}`)).toBeVisible();
      expect(
        await screen.findByText(
          action === 'Answer' ? 'Questions need your answers' : 'Questions are waiting for answers',
        ),
      ).toBeVisible();
      const links = screen.getAllByRole('link', { name: new RegExp(`^${action}(?::|$)`) });
      expect(links).toHaveLength(2);
      for (const link of links) {
        expect(link).toHaveAttribute('href', '/space/p1/intent/i1/review/question-1');
      }
      if (action === 'View') {
        expect(screen.queryByRole('link', { name: 'Answer' })).not.toBeInTheDocument();
        expect(screen.queryByText('1 question waiting for you')).not.toBeInTheDocument();
      }
    },
  );
});
