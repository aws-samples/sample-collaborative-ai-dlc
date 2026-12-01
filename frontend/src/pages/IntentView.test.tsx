import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import { formatTimelineTimestamp } from '@/lib/timeAgo';
import { ApiError } from '@/services/api';

const yjsMock = vi.hoisted(() => ({ docs: new Map<string, unknown>() }));
const projectCacheMock = vi.hoisted(() => ({
  role: 'owner' as 'owner' | 'member',
  name: 'Bookstore Tracker',
}));

// Heavy leaf components are stubbed to simple markers — these tests exercise
// IntentView's OWN rendering logic (DRAFT card, pipeline, gates, artifacts)
// through a real IntentProvider (mocked services), not Yjs/realtime.
vi.mock('@/components/QuestionEditor', () => ({
  default: ({ question }: { question: { id: string } }) => (
    <div data-testid="question-editor" data-gate={question.id} />
  ),
}));
vi.mock('@/components/discussion/DiscussButton', () => ({
  DiscussButton: ({
    entityType,
    entityId,
    entityTitle,
    questionIndex,
  }: {
    entityType: string;
    entityId?: string;
    entityTitle?: string;
    questionIndex?: number;
  }) => (
    <button
      data-testid="discuss"
      data-entity={entityType}
      data-entity-id={entityId}
      data-entity-title={entityTitle}
      data-question-index={questionIndex}
    />
  ),
}));
vi.mock('@/hooks/useYjsDocument', async () => {
  const Y = await import('yjs');
  return {
    useYjsDocument: (documentId: string | null) => {
      if (!documentId) {
        return { doc: null, synced: false, remoteUsers: new Map(), setCursor: vi.fn() };
      }
      let doc = yjsMock.docs.get(documentId);
      if (!doc) {
        doc = new Y.Doc();
        yjsMock.docs.set(documentId, doc);
      }
      return { doc, synced: true, remoteUsers: new Map(), setCursor: vi.fn() };
    },
  };
});
vi.mock('@/hooks/useIntentEvents', () => ({ useIntentEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'U', email: 'u@x' } }),
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: () => ({
    project: { name: projectCacheMock.name, userRole: projectCacheMock.role },
  }),
}));

const getResponsibilities = vi.fn();
vi.mock('@/services/stageResponsibilities', () => ({
  stageResponsibilitiesService: { get: (...args: unknown[]) => getResponsibilities(...args) },
}));
const get = vi.fn();
const start = vi.fn();
const rewind = vi.fn();
const answerGate = vi.fn();
const repair = vi.fn();
const exportWorkflow = vi.fn();
const writeText = vi.fn();
const graph = vi.fn();
const compiled = vi.fn();
const workflowGet = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    gateAttachments: vi.fn(async () => ({ attachments: [], attachmentRevision: 0 })),
    get: (...a: unknown[]) => get(...a),
    start: (...a: unknown[]) => start(...a),
    rewind: (...a: unknown[]) => rewind(...a),
    answerGate: (...a: unknown[]) => answerGate(...a),
    repair: (...a: unknown[]) => repair(...a),
    exportWorkflow: (...a: unknown[]) => exportWorkflow(...a),
    // Knowledge graph feeding the popovers/derived-items section — empty
    // graph keeps those affordances out of these page-behavior tests.
    graph: (...a: unknown[]) => graph(...a),
  },
}));
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: (...a: unknown[]) => compiled(...a),
    get: (...a: unknown[]) => workflowGet(...a),
  },
}));

import IntentView from './IntentView';
import { IntentProvider, clearIntentCache } from '@/contexts/IntentContext';

const renderAt = (initialEntry = '/space/p1/intent/i1') =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/space/:projectId/intent/:intentId"
          element={
            <IntentProvider>
              <IntentView />
            </IntentProvider>
          }
        />
        <Route
          path="/space/:projectId/intent/:intentId/review/:humanTaskId"
          element={
            <IntentProvider>
              <IntentView />
            </IntentProvider>
          }
        />
        <Route path="/space/:projectId/settings" element={<div data-testid="space-settings" />} />
        <Route path="/account/settings" element={<div data-testid="account-settings" />} />
      </Routes>
    </MemoryRouter>,
  );

const openWorkspaceExport = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Download workspace' }));
  return screen.findByRole('alertdialog', { name: 'Continue outside Collaborative AI-DLC?' });
};

const baseDetail = (over: Record<string, unknown> = {}) => ({
  intent: {
    id: 'i1',
    executionId: 'i1',
    projectId: 'p1',
    title: 'My intent',
    prompt: 'Build X',
    status: 'DRAFT',
    branch: 'aidlc/i1',
    baseBranch: 'main',
    repos: ['owner/repo'],
    gitProvider: 'github',
    workflowId: 'aidlc-v2',
    workflowVersion: 1,
    scope: 'feature',
    currentPhase: null,
    currentStage: null,
    pendingHumanTaskId: null,
    cliModels: null,
    environment: null,
    parkReleaseSeconds: 300,
    createdAt: null,
    updatedAt: null,
    completedAt: null,
    ...over,
  },
  stages: [],
  events: [],
  gates: [],
  metrics: [],
  outputs: [],
  sensorRuns: [],
  artifacts: [],
});

describe('IntentView', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    getResponsibilities.mockReset().mockResolvedValue({
      unattributedAccess: { decide: true, edit: true },
      stages: [
        { stageInstanceId: 'si-a', reason: 'unmapped', access: { decide: true, edit: true } },
      ],
    });
    start.mockReset();
    rewind.mockReset();
    answerGate.mockReset();
    repair.mockReset();
    exportWorkflow.mockReset();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    writeText.mockReset().mockResolvedValue(undefined);
    projectCacheMock.role = 'owner';
    projectCacheMock.name = 'Bookstore Tracker';
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
    yjsMock.docs.clear();
  });

  it.each([true, false])(
    'uses the first non-automatic stage for Cancel run (decide=%s)',
    async (decide) => {
      projectCacheMock.role = 'member';
      get.mockResolvedValue(baseDetail({ status: 'CREATED', currentStage: null }));
      const stages = [
        {
          stageId: 'workspace-scaffold',
          permissions: { automatic: true },
          access: { edit: false, decide: false },
        },
        {
          stageId: 'workspace-detection',
          permissions: { automatic: true },
          access: { edit: false, decide: false },
        },
        {
          stageId: 'intent-capture',
          permissions: { automatic: false },
          access: { edit: decide, decide },
        },
        // Permission on a later stage must not grant permission to cancel.
        {
          stageId: 'code',
          permissions: { automatic: false },
          access: { edit: true, decide: true },
        },
      ];
      getResponsibilities.mockResolvedValue({ stages });
      compiled.mockResolvedValue({
        graph: {
          nodes: stages.map((stage, order) => ({ stageId: stage.stageId, phasePath: '01', order })),
          edges: [],
        },
      });
      renderAt();
      await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
      if (decide)
        expect(await screen.findByRole('menuitem', { name: 'Cancel run' })).toBeInTheDocument();
      else expect(screen.queryByRole('menuitem', { name: 'Cancel run' })).not.toBeInTheDocument();
    },
  );

  it('DRAFT redirects to the collaborative compose page (one canonical draft UI)', async () => {
    get.mockResolvedValue(baseDetail());
    render(
      <MemoryRouter initialEntries={['/space/p1/intent/i1']}>
        <Routes>
          <Route
            path="/space/:projectId/intent/:intentId"
            element={
              <IntentProvider>
                <IntentView />
              </IntentProvider>
            }
          />
          <Route
            path="/space/:projectId/intent/:intentId/compose"
            element={<div data-testid="compose-page" />}
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByTestId('compose-page')).toBeInTheDocument();
  });

  it.each(['credential_unavailable', 'credential_quota_exhausted'])(
    'links %s to its pinned credential settings',
    async (code) => {
      get.mockResolvedValue(
        baseDetail({
          status: 'FAILED',
          agentCli: 'kiro',
          credentialSource: 'space',
          failureReason: 'stage_failed: backend wording may change independently',
          failure: {
            code,
            message:
              'The Space Kiro credential pinned to this run is no longer available. A Space owner or admin must restore or rotate it in Space Settings, then restart the run. Active runs do not fall back to Platform credentials.',
          },
        }),
      );
      renderAt();

      expect(
        await screen.findByText(
          /The Space Kiro credential pinned to this run is no longer available/,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(/stage_failed:/)).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'Credential settings' }));
      expect(await screen.findByTestId('space-settings')).toBeInTheDocument();
    },
  );

  it.each(['workspace_restore_failed', 'resume_state_unavailable', 'resume_state_conflict'])(
    'offers targeted retry for a failed stage after %s',
    async (runtimeError) => {
      compiled.mockResolvedValue({
        graph: {
          nodes: [
            { stageId: 'requirements-analysis', phasePath: '01', order: 0 },
            { stageId: 'units-generation', phasePath: '01', order: 1 },
          ],
          edges: [],
        },
      });
      get.mockResolvedValue({
        ...baseDetail({
          status: 'FAILED',
          currentStage: 'units-generation',
          failureReason: 'stage_failed: units-generation',
        }),
        stages: [
          {
            stageInstanceId: 'si-requirements',
            stageId: 'requirements-analysis',
            state: 'SUCCEEDED',
            phase: 'inception',
          },
          {
            stageInstanceId: 'si-units',
            stageId: 'units-generation',
            state: 'FAILED',
            phase: 'inception',
            runtimeError,
          },
        ],
      });
      rewind.mockResolvedValue({});

      renderAt();

      await userEvent.click(await screen.findByRole('button', { name: 'Retry Units Generation' }));
      expect(rewind).toHaveBeenCalledWith('p1', 'i1', { fromStageId: 'units-generation' });
      expect(start).not.toHaveBeenCalled();
    },
  );

  it('restarts when the only failed stage row is no longer in the compiled plan', async () => {
    compiled.mockResolvedValue({
      graph: {
        nodes: [{ stageId: 'requirements-analysis', phasePath: '01', order: 0 }],
        edges: [],
      },
    });
    get.mockResolvedValue({
      ...baseDetail({
        status: 'FAILED',
        currentStage: 'units-generation',
        failureReason: 'stage_failed: units-generation',
      }),
      stages: [
        {
          stageInstanceId: 'si-units',
          stageId: 'units-generation',
          state: 'FAILED',
          phase: 'inception',
          runtimeError: 'workspace_restore_failed',
        },
      ],
    });
    start.mockResolvedValue({});

    renderAt();

    await userEvent.click(await screen.findByRole('button', { name: 'Restart workflow' }));
    expect(start).toHaveBeenCalledWith('p1', 'i1');
    expect(rewind).not.toHaveBeenCalled();
  });

  it('lets a member without decision rights retry a failed stage', async () => {
    projectCacheMock.role = 'member';
    getResponsibilities.mockResolvedValue({
      stages: [
        {
          stageId: 'units-generation',
          stageInstanceId: 'si-units',
          access: { decide: false, edit: false },
        },
      ],
      unattributedAccess: { decide: false, edit: false },
    });
    compiled.mockResolvedValue({
      graph: { nodes: [{ stageId: 'units-generation', phasePath: '01', order: 0 }], edges: [] },
    });
    get.mockResolvedValue({
      ...baseDetail({ status: 'FAILED', currentStage: 'units-generation' }),
      stages: [
        {
          stageInstanceId: 'si-units',
          stageId: 'units-generation',
          state: 'FAILED',
          phase: 'inception',
        },
      ],
    });
    rewind.mockResolvedValue({});

    renderAt();

    const retry = await screen.findByRole('button', { name: 'Retry Units Generation' });
    expect(retry).toBeEnabled();
    await userEvent.click(retry);
    expect(rewind).toHaveBeenCalled();
  });

  it('keeps retrying an aborted run a stage decision for members', async () => {
    projectCacheMock.role = 'member';
    getResponsibilities.mockResolvedValue({
      stages: [
        {
          stageId: 'units-generation',
          stageInstanceId: 'si-units',
          access: { decide: false, edit: false },
        },
      ],
      unattributedAccess: { decide: false, edit: false },
    });
    compiled.mockResolvedValue({
      graph: { nodes: [{ stageId: 'units-generation', phasePath: '01', order: 0 }], edges: [] },
    });
    get.mockResolvedValue({
      ...baseDetail({
        status: 'FAILED',
        currentStage: 'units-generation',
        failure: { code: 'section_aborted', message: 'human aborted' },
      }),
      stages: [
        {
          stageInstanceId: 'si-units',
          stageId: 'units-generation',
          state: 'FAILED',
          phase: 'inception',
        },
      ],
    });
    rewind.mockResolvedValue({});

    renderAt();

    expect(await screen.findByRole('button', { name: 'Retry Units Generation' })).toBeDisabled();
  });

  it('restarts the workflow when a failed run has no failed stage row', async () => {
    get.mockResolvedValue(
      baseDetail({
        status: 'FAILED',
        failureReason: 'workspace_initialization_failed',
      }),
    );
    start.mockResolvedValue({});

    renderAt();

    await userEvent.click(await screen.findByRole('button', { name: 'Restart workflow' }));
    expect(start).toHaveBeenCalledWith('p1', 'i1');
    expect(rewind).not.toHaveBeenCalled();
  });

  it('restarts a stalled CREATED handoff even when a stale failed stage row remains', async () => {
    get.mockResolvedValue({
      ...baseDetail({
        status: 'CREATED',
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
      stages: [
        {
          stageInstanceId: 'si-old',
          stageId: 'units-generation',
          state: 'FAILED',
          phase: 'inception',
        },
      ],
    });
    start.mockResolvedValue({});

    renderAt();

    await userEvent.click(await screen.findByRole('button', { name: 'Restart workflow' }));
    expect(start).toHaveBeenCalledWith('p1', 'i1');
    expect(rewind).not.toHaveBeenCalled();
  });

  it('does not call a claimed run stalled while its workspace is still initializing', async () => {
    // An orchestrator claimed the run 10 minutes ago and is still cloning a
    // large repository: CREATED is expected, and a restart would race the clone.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    get.mockResolvedValue(
      baseDetail({
        status: 'CREATED',
        updatedAt: tenMinutesAgo,
        orchestratorStartedAt: tenMinutesAgo,
      }),
    );

    renderAt();

    expect((await screen.findAllByText('My intent')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Run stalled — never started')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart workflow' })).toBeNull();
  });

  it('calls an unclaimed CREATED hand-off stalled after two minutes', async () => {
    get.mockResolvedValue(
      baseDetail({
        status: 'CREATED',
        updatedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
        orchestratorStartedAt: null,
      }),
    );

    renderAt();

    expect(await screen.findByText('Run stalled — never started')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restart workflow' })).toBeTruthy();
  });

  it('calls a claimed run stalled once the init callback window has passed', async () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    get.mockResolvedValue(
      baseDetail({
        status: 'CREATED',
        updatedAt: threeHoursAgo,
        orchestratorStartedAt: threeHoursAgo,
      }),
    );

    renderAt();

    expect(await screen.findByText('Run stalled — never started')).toBeTruthy();
  });

  it('renders one QuestionEditor for the active gate (exclusive expansion)', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'h1' }),
      gates: [
        {
          humanTaskId: 'h1',
          status: 'pending',
          kind: 'question',
          questions: '[{"text":"?","type":"single","options":[{"label":"Y"}]}]',
        },
        {
          humanTaskId: 'h2',
          status: 'pending',
          kind: 'question',
          questions: '[{"text":"Second?","type":"single","options":[{"label":"N"}]}]',
        },
      ],
    });
    renderAt();
    const editors = await screen.findAllByTestId('question-editor');
    expect(editors).toHaveLength(1);
    expect(editors[0].getAttribute('data-gate')).toBe('h1');
  });

  it('moves the immutable environment snapshot into the run configuration dialog', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(
      baseDetail({
        status: 'RUNNING',
        agentCli: 'claude',
        credentialSource: 'space',
        cliModels: { claude: 'us.anthropic.claude-sonnet-4-6' },
        source: {
          bindingId: 'github',
          provider: 'github',
          instance: null,
          resourceType: 'issue',
          resourceId: '3',
          resourceUrl: 'https://github.com/example/repository/issues/3',
        },
        environment: {
          environmentId: 'polyglot',
          name: 'Polyglot',
          revisionId: 'r-7',
          imageDigest: `sha256:${'a'.repeat(64)}`,
          runtimeVersion: '3',
          runtimeArn: 'arn:aws:bedrock-agentcore:eu-west-1:123:runtime/polyglot',
          runtimeEndpoint: 'revision_r_7',
          compatibilityVersion: '2',
          verification: { status: 'PASSED' },
        },
      }),
    );
    renderAt();

    expect(await screen.findByText('My intent')).toBeInTheDocument();
    expect(screen.queryByText('Polyglot')).not.toBeInTheDocument();
    expect(screen.queryByText('Claude Code')).not.toBeInTheDocument();
    expect(screen.queryByText('Source: Issue #3')).not.toBeInTheDocument();

    await user.click(screen.getByLabelText('Intent actions'));
    await user.click(screen.getByText('Intent configuration'));

    expect(
      await screen.findByRole('heading', { name: 'Intent configuration' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Polyglot')).toBeInTheDocument();
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText(/us\.anthropic\.claude-sonnet-4-6/)).toBeInTheDocument();
    const sourceLabel = screen.getByText('Source: Issue #3');
    expect(sourceLabel).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      'https://github.com/example/repository/issues/3',
    );
    const executionHeading = screen.getByRole('heading', { name: 'Execution (aidlc-v2)' });
    expect(
      sourceLabel.compareDocumentPosition(executionHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(screen.getByText('r-7')).toBeInTheDocument();
    expect(screen.getByText('revision_r_7')).toBeInTheDocument();
    expect(screen.getAllByText('PASSED')).toHaveLength(1);
    const passedBadge = screen
      .getAllByText('PASSED')
      .find((element) => element.classList.contains('text-agent-success'));
    expect(passedBadge).toBeDefined();
    expect(passedBadge?.querySelector('svg')).toBeInTheDocument();
  });

  it('preserves Jira source keys in the intent configuration dialog', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(
      baseDetail({
        status: 'RUNNING',
        source: {
          bindingId: 'jira',
          provider: 'jira-cloud',
          instance: 'cloud',
          resourceType: 'task',
          resourceId: 'TAS-01',
          resourceUrl: 'https://example.atlassian.net/browse/TAS-01',
        },
      }),
    );
    renderAt();

    await screen.findByText('My intent');
    await user.click(screen.getByLabelText('Intent actions'));
    await user.click(screen.getByText('Intent configuration'));

    expect(await screen.findByText('Source: task TAS-01')).toBeInTheDocument();
    expect(screen.queryByText(/#TAS-01/)).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Jira' })).toBeInTheDocument();
  });

  it.each([
    { label: 'an autonomous grant', mode: 'autonomous' as const, shown: true },
    { label: 'a gated grant', mode: 'gated' as const, shown: false },
    { label: 'no grant at all', mode: null, shown: false },
  ])('shows the construction autonomy chip only for $label', async ({ mode, shown }) => {
    get.mockResolvedValue(baseDetail({ status: 'WAITING', constructionGateAutonomy: mode }));
    renderAt();

    await screen.findByText('My intent');
    const chip = screen.queryByTestId('construction-autonomy-badge');
    if (shown) {
      expect(chip).toHaveTextContent('Autonomous construction');
    } else {
      expect(chip).not.toBeInTheDocument();
    }
  });

  it('opens the reshape controls from the intent actions menu', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(
      baseDetail({
        status: 'WAITING',
        constructionAutonomyMode: 'gated',
      }),
    );
    renderAt();

    expect(await screen.findByText('My intent')).toBeInTheDocument();
    expect(screen.queryByTestId('recompose-dialog')).not.toBeInTheDocument();

    await user.click(screen.getByLabelText('Intent actions'));
    await user.click(screen.getByText('Reshape remaining stages'));

    expect(
      await screen.findByRole('heading', { name: 'Reshape remaining stages' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('recompose-dialog')).toBeInTheDocument();
  });

  it('switches from intent configuration to reshape', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(
      baseDetail({
        status: 'WAITING',
        constructionAutonomyMode: 'gated',
      }),
    );
    renderAt();

    await screen.findByText('My intent');
    await user.click(screen.getByLabelText('Intent actions'));
    await user.click(screen.getByText('Intent configuration'));
    expect(
      await screen.findByRole('heading', { name: 'Intent configuration' }),
    ).toBeInTheDocument();
    const waitingBadge = screen.getByText('WAITING');
    expect(waitingBadge).toHaveClass('text-agent-waiting');
    expect(waitingBadge.querySelector('svg')).not.toBeNull();
    expect(waitingBadge.querySelector('.animate-spin')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Reshape' }));

    expect(
      await screen.findByRole('heading', { name: 'Reshape remaining stages' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Intent configuration' })).not.toBeInTheDocument();
  });

  it('opens reshape from the scope definition link', async () => {
    const user = userEvent.setup();
    compiled.mockResolvedValue({
      scopeGrid: {
        feature: {
          requirements: 'EXECUTE',
          optional: 'SKIP',
        },
      },
      graph: {
        nodes: [
          { stageId: 'requirements', phasePath: '01', order: 1 },
          { stageId: 'optional', phasePath: '01', order: 2 },
        ],
        edges: [],
      },
    });
    workflowGet.mockResolvedValue({
      phases: [
        {
          phaseId: 'inception',
          name: 'Inception',
          kind: 'phase',
          path: '01',
          parentPath: null,
          order: 1,
        },
      ],
    });
    get.mockResolvedValue(
      baseDetail({
        status: 'WAITING',
        currentPhase: 'inception',
        constructionAutonomyMode: 'gated',
      }),
    );
    renderAt();

    await user.click(await screen.findByRole('button', { name: /Inception/ }));
    await user.click(screen.getByRole('button', { name: 'Scope definition' }));

    expect(
      await screen.findByRole('heading', { name: 'Reshape remaining stages' }),
    ).toBeInTheDocument();
  });

  it('opens workspace export from the intent menu and returns focus there on cancel', async () => {
    get.mockResolvedValue(baseDetail({ status: 'WAITING', agentCli: 'codex' }));
    renderAt();
    await screen.findByRole('button', { name: 'Intent actions' });
    expect(screen.queryByRole('button', { name: /Download .*workspace/ })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Choose workspace harness' }),
    ).not.toBeInTheDocument();

    await openWorkspaceExport();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(
      screen.getByRole('combobox', { name: 'Agent tool for the workspace' }),
    ).toHaveTextContent('Codex');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(exportWorkflow).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Intent actions' })).toHaveFocus();
  });

  it('can export the workflow with a different native harness', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    get.mockResolvedValue(baseDetail({ status: 'WAITING', agentCli: 'codex' }));
    exportWorkflow.mockImplementation(() => new Promise(() => {}));
    renderAt();

    await openWorkspaceExport();
    screen.getByRole('combobox', { name: 'Agent tool for the workspace' }).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(await screen.findByRole('option', { name: 'Claude' })).toBeInTheDocument();
    await userEvent.keyboard('{Home}{Enter}');
    expect(
      screen.getByRole('combobox', { name: 'Agent tool for the workspace' }),
    ).toHaveTextContent('Claude');
    expect(exportWorkflow).not.toHaveBeenCalled();
    expect(screen.getByText(/will not be synchronized back to this intent/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));

    expect(exportWorkflow).toHaveBeenCalledWith('p1', 'i1', 'claude');
    await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));
    expect(screen.getByRole('menuitem', { name: /Download workspace/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByText('Preparing workspace…')).toBeInTheDocument();
  });

  it('shows only the error message and allows dismissing it', async () => {
    get.mockResolvedValue(baseDetail({ status: 'WAITING', agentCli: 'codex' }));
    exportWorkflow.mockRejectedValue(new Error('{"error":"Workspace export is unavailable"}'));
    renderAt();

    await openWorkspaceExport();
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));

    expect(exportWorkflow).toHaveBeenCalledWith('p1', 'i1', 'codex');
    expect(await screen.findByRole('alert')).toHaveTextContent('Workspace export is unavailable');
    expect(
      screen.queryByText('{"error":"Workspace export is unavailable"}'),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await openWorkspaceExport();
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Workspace export is unavailable');
  });

  it('names the customized blocks and says export does not support them when refused', async () => {
    get.mockResolvedValue(baseDetail({ status: 'WAITING', agentCli: 'codex' }));
    exportWorkflow.mockRejectedValue(
      new ApiError(409, 'The workflow uses edited methodology blocks that cannot yet be exported', {
        error: 'The workflow uses edited methodology blocks that cannot yet be exported',
        code: 'export_edited_blocks',
        incompatibleBlocks: ['AGENT:acme-architect', 'RULE:acme-naming'],
      }),
    );
    renderAt();

    await openWorkspaceExport();
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('agent acme-architect, rule acme-naming');
    expect(alert).toHaveTextContent('Exporting these customizations is not yet supported.');
  });

  it('shows the legacy-ref warning even when no workspace setup is required', async () => {
    get.mockResolvedValue(baseDetail({ status: 'WAITING', agentCli: 'codex' }));
    exportWorkflow.mockResolvedValue({
      exportId: 'export-warning',
      filename: 'workspace.zip',
      downloadUrl: 'https://download.example/workspace.zip',
      expiresAt: '2026-08-12T12:15:00.000Z',
      warnings: [
        'This legacy intent did not pin a native upstream ref; the current deployment ref was used.',
      ],
      setup: {
        workspaceLayout: 'spaces',
        mode: 'extract-only',
        harnessDir: '.codex',
        launchCommand: 'codex',
        continueCommand: '$aidlc',
        showWorkspaceSetup: false,
        repositories: [],
      },
    });
    const downloadClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    renderAt();

    await openWorkspaceExport();
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));

    expect(downloadClick).toHaveBeenCalledOnce();
    expect(await screen.findByText('Workspace downloaded with warnings')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This legacy intent did not pin a native upstream ref; the current deployment ref was used.',
    );
    expect(screen.queryByText(/Create a project directory/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('Workspace downloaded with warnings')).not.toBeInTheDocument();
    downloadClick.mockRestore();
  });

  it('keeps construction setup instructions open after starting the download', async () => {
    get.mockResolvedValue(
      baseDetail({
        status: 'WAITING',
        agentCli: 'codex',
        currentPhase: 'INCEPTION',
      }),
    );
    exportWorkflow.mockResolvedValue({
      exportId: 'export-1',
      filename: 'workspace.zip',
      downloadUrl: 'https://download.example/workspace.zip',
      expiresAt: '2026-08-12T12:15:00.000Z',
      warnings: [],
      setup: {
        workspaceLayout: 'spaces',
        mode: 'manual-workspace',
        harnessDir: '.codex',
        launchCommand: 'codex',
        continueCommand: '$aidlc',
        showWorkspaceSetup: true,
        repositories: [
          {
            id: 'org-a/api',
            directory: 'org-a_api',
            url: 'git@github.com:org-a/api.git',
            branch: 'aidlc/i1',
          },
          {
            id: 'org-b/api',
            directory: 'org-b_api',
            url: 'git@github.com:org-b/api.git',
            branch: 'aidlc/i1',
          },
        ],
        construction: {
          nextUnit: 'identify-plant',
          completedUnits: ['upload-image'],
          readyUnits: ['identify-plant'],
          perUnitIteration: true,
        },
      },
    });
    const downloadClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    renderAt();

    await openWorkspaceExport();
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Download workspace',
      }),
    );

    expect(downloadClick).toHaveBeenCalledOnce();
    expect(await screen.findByText('Set up your local workspace')).toBeInTheDocument();
    expect(screen.getByText(/mkdir 'Bookstore_Tracker'/)).toBeInTheDocument();
    expect(screen.getByText(/unzip "\$HOME\/Downloads\/workspace.zip" -d \./)).toBeInTheDocument();
    expect(screen.getByText('Fresh clone: org-a/api')).toBeInTheDocument();
    expect(screen.getByText('Fresh clone: org-b/api')).toBeInTheDocument();
    expect(
      screen.getByText(/git clone --branch 'aidlc\/i1' -- .*'\.\/org-a_api'/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/git clone --branch 'aidlc\/i1' -- .*'\.\/org-b_api'/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/aidlc-workspace-sync/)).not.toBeInTheDocument();
    expect(screen.getByText('Start the selected harness:')).toBeInTheDocument();
    expect(screen.getByText('codex')).toBeInTheDocument();
    expect(screen.getByText('Then run inside the agent session:')).toBeInTheDocument();
    expect(screen.getByText('$aidlc')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Copy AI-DLC command' }));
    expect(writeText).toHaveBeenCalledWith('$aidlc');
    expect(screen.getByRole('button', { name: 'Copy AI-DLC command copied' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('Set up your local workspace')).not.toBeInTheDocument();
    downloadClick.mockRestore();
  });

  it('renders and copies workspace-sync setup instructions', async () => {
    get.mockResolvedValue(
      baseDetail({
        status: 'WAITING',
        agentCli: 'codex',
        currentPhase: 'CONSTRUCTION',
      }),
    );
    exportWorkflow.mockResolvedValue({
      exportId: 'export-sync',
      filename: 'workspace.zip',
      downloadUrl: 'https://download.example/workspace.zip',
      expiresAt: '2026-08-12T12:15:00.000Z',
      warnings: [],
      setup: {
        workspaceLayout: 'spaces',
        mode: 'workspace-sync',
        harnessDir: '.codex',
        launchCommand: 'codex',
        continueCommand: '$aidlc',
        syncCommand: 'bun .codex/tools/aidlc-workspace-sync.ts',
        showWorkspaceSetup: true,
        repositories: [
          {
            id: 'example/plant-finder',
            directory: 'plant-finder',
            url: 'git@github.com:example/plant-finder.git',
            branch: 'aidlc/intent-1',
          },
        ],
      },
    });
    const downloadClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    renderAt();

    await openWorkspaceExport();
    await userEvent.click(screen.getByRole('button', { name: 'Download workspace' }));

    expect(await screen.findByText('Set up your local workspace')).toBeInTheDocument();
    expect(screen.getByText('bun .codex/tools/aidlc-workspace-sync.ts')).toBeInTheDocument();
    expect(screen.getByText('repos.json').closest('p')).toHaveTextContent(
      'This reads repos.json and clones the repository on their declared intent branches.',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Copy workspace sync command' }));
    expect(writeText).toHaveBeenCalledWith('bun .codex/tools/aidlc-workspace-sync.ts');
    expect(
      screen.getByRole('button', { name: 'Copy workspace sync command copied' }),
    ).toBeInTheDocument();

    downloadClick.mockRestore();
  });

  it('shows clone and checkout commands for a legacy construction export', async () => {
    get.mockResolvedValue(
      baseDetail({
        status: 'WAITING',
        agentCli: 'claude',
        currentPhase: 'CONSTRUCTION',
      }),
    );
    exportWorkflow.mockResolvedValue({
      exportId: 'export-legacy',
      filename: 'legacy-claude.zip',
      downloadUrl: 'https://download.example/legacy-claude.zip',
      expiresAt: '2026-08-12T12:15:00.000Z',
      warnings: [
        'This workspace uses an older AI-DLC runtime with limited automatic per-unit iteration.',
      ],
      setup: {
        workspaceLayout: 'flat',
        mode: 'manual-clone',
        harnessDir: '.claude',
        launchCommand: 'claude',
        continueCommand: '/aidlc',
        showWorkspaceSetup: true,
        repositories: [
          {
            id: 'example/plant-finder',
            directory: 'plant-finder',
            url: 'git@github.com:example/plant-finder.git',
            branch: 'aidlc/intent-1',
          },
        ],
        construction: {
          nextUnit: 'identify-plant',
          completedUnits: ['upload-image'],
          readyUnits: ['identify-plant'],
          perUnitIteration: false,
        },
      },
    });
    const downloadClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    renderAt();

    await openWorkspaceExport();
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Download workspace',
      }),
    );

    expect(await screen.findByText('Set up your local workspace')).toBeInTheDocument();
    expect(screen.getByText(/git clone --branch 'aidlc\/intent-1'/)).toBeInTheDocument();
    expect(
      screen.getByText(/git fetch origin[\s\S]*git switch 'aidlc\/intent-1'/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/unzip "\$HOME\/Downloads\/legacy-claude.zip" -d \./),
    ).toBeInTheDocument();
    expect(screen.getByText('claude')).toBeInTheDocument();
    expect(
      screen.getByText(
        '/aidlc Continue the construction phase. Completed units: upload-image. Continue with unit: identify-plant.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/older AI-DLC runtime/)).toBeInTheDocument();
    expect(screen.queryByText(/local\/aidlc-continuation/)).not.toBeInTheDocument();
    downloadClick.mockRestore();
  });

  it('shows export disabled while a created intent may still start running', async () => {
    get.mockResolvedValue(baseDetail({ status: 'CREATED', agentCli: 'codex' }));
    renderAt();
    await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
    expect(screen.getByRole('menuitem', { name: /Download workspace/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByText('Not available before the workflow starts')).toBeInTheDocument();
    expect(exportWorkflow).not.toHaveBeenCalled();
  });

  it('allows downloading the latest completed checkpoint while the workflow is running', async () => {
    get.mockResolvedValue(baseDetail({ status: 'RUNNING', agentCli: 'codex' }));
    renderAt();

    await openWorkspaceExport();
    expect(
      await screen.findByText(/excludes the stage currently in progress/i),
    ).toBeInTheDocument();
  });

  it('shows resume progress after a gate is answered but before the stage is running again', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'h1' }),
      stages: [
        {
          stageInstanceId: 'si-a',
          stageId: 'requirements-analysis',
          state: 'WAITING_FOR_HUMAN',
          phase: 'inception',
        },
      ],
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Scope?"}]',
          answer: { freeText: 'MVP' },
        },
      ],
      events: [
        {
          eventId: 'ev-resuming',
          type: 'v2.stage.resuming',
          stageInstanceId: 'si-a',
          actor: 'agentcore',
          summary: 'Resuming agent session...',
          timestamp: '2026-01-01T00:00:00Z',
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Resuming')).toBeInTheDocument();
    expect(screen.getByText('Resuming agent session...')).toBeInTheDocument();
    expect(screen.queryByText('Waiting for your input')).not.toBeInTheDocument();
  });

  it('shows files supplied with an approval in the decision history', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      gates: [
        {
          humanTaskId: 'h-files',
          kind: 'approval',
          status: 'approved',
          prompt: 'Review design',
          answer: { decision: 'approve' },
          attachments: [{ attachmentId: 'a1', filename: 'design.pdf', size: 42 }],
        },
      ],
    });
    renderAt();
    await userEvent.click(
      await screen.findByRole('button', { name: /Past questions & corrections/i }),
    );
    await userEvent.click(await screen.findByRole('button', { name: /Review design/i }));
    expect(await screen.findByRole('button', { name: 'design.pdf' })).toBeInTheDocument();
  });

  it('offers an owner repair action for orphaned parallel lane waits', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'RUNNING', pendingHumanTaskId: 'q-old' }),
      stages: [
        {
          stageInstanceId: 'si-asset',
          stageId: 'functional-design',
          unitSlug: 'asset-containment',
          sectionIndex: 1,
          state: 'WAITING_FOR_HUMAN',
          phase: 'construction',
          pendingHumanTaskId: 'q-old',
          parkedAt: '2026-01-01T00:01:00Z',
        },
      ],
      gates: [
        {
          humanTaskId: 'q-old',
          stageInstanceId: 'si-asset',
          unitSlug: 'asset-containment',
          sectionIndex: 1,
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Already answered"}]',
        },
      ],
      events: [{ eventId: 'fanout', type: 'v2.units.section_started' }],
      unitPlan: {
        units: [{ slug: 'asset-containment', dependsOn: [] }],
        batches: [['asset-containment']],
        unitCount: 1,
        skipMatrix: {},
        walkingSkeleton: 'asset-containment',
        autonomyMode: 'autonomous',
        promotedAt: null,
      },
      units: [
        {
          sectionIndex: 1,
          slug: 'asset-containment',
          dependsOn: [],
          state: 'RUNNING',
          batchIndex: 0,
          branch: 'unit',
          startedAt: '2026-01-01T00:00:00Z',
          mergedAt: null,
          failureReason: null,
          blockedOn: null,
          updatedAt: null,
        },
      ],
    });
    repair.mockResolvedValue({});

    renderAt();

    expect(await screen.findByText('Parallel execution needs recovery')).toBeInTheDocument();
    expect(screen.getByText('Needs recovery')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Repair execution' }));
    expect(await screen.findByText('Repair parallel execution')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'Repair execution' }).at(-1)!);
    expect(repair).toHaveBeenCalledWith('p1', 'i1');
  });

  const laneDetail = (lanes: { slug: string; laneResuming?: boolean }[]) => ({
    ...baseDetail({ status: 'RUNNING' }),
    stages: lanes.map(({ slug, laneResuming = false }) => ({
      stageInstanceId: `si-${slug}`,
      stageId: 'functional-design',
      unitSlug: slug,
      sectionIndex: 1,
      state: 'WAITING_FOR_HUMAN',
      phase: 'construction',
      pendingHumanTaskId: `q-${slug}`,
      parkedAt: '2026-01-01T00:01:00Z',
      laneResuming,
    })),
    gates: lanes.map(({ slug }) => ({
      humanTaskId: `q-${slug}`,
      stageInstanceId: `si-${slug}`,
      unitSlug: slug,
      sectionIndex: 1,
      status: 'answered',
      kind: 'question',
      questions: '[{"text":"Already answered"}]',
    })),
    events: [{ eventId: 'fanout', type: 'v2.units.section_started' }],
  });

  it('does not offer repair for a lane that is resuming after its answer', async () => {
    get.mockResolvedValue(laneDetail([{ slug: 'asset-containment', laneResuming: true }]));

    renderAt();

    expect(await screen.findByText('Past questions & corrections')).toBeInTheDocument();
    expect(screen.queryByText('Parallel execution needs recovery')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Repair execution' })).not.toBeInTheDocument();
  });

  it('holds lane repair while a sibling lane is resuming', async () => {
    get.mockResolvedValue(
      laneDetail([{ slug: 'asset-containment' }, { slug: 'live-data', laneResuming: true }]),
    );

    renderAt();

    expect(await screen.findByText('Parallel execution needs recovery')).toBeInTheDocument();
    expect(screen.getByText(/Another lane is resuming after an answer/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Repair execution' })).toBeDisabled();
  });

  it('renders a review-verdict gate with its options and answers through the gate endpoint', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING' }),
      gates: [
        {
          humanTaskId: 'h3',
          status: 'pending',
          kind: 'review-verdict',
          prompt: 'Ship it?',
          options: ['Accept', 'Reject'],
          questions: null,
        },
      ],
    });
    answerGate.mockResolvedValue({});
    renderAt();
    expect(await screen.findByText('Ship it?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', 'h3', {
      answer: 'Accept',
      status: 'answered',
    });
  });

  it('shows a Waiting for review badge in the header only for a pending validation gate', async () => {
    const gate = (kind: string, humanTaskId: string) => ({
      humanTaskId,
      stageInstanceId: 'si-a',
      unitSlug: null,
      kind,
      status: 'pending',
      prompt: 'Review stage stage-a.',
      options: ['approve', 'request-changes'],
      questions: null,
      answer: null,
      answeredBy: null,
      answeredAt: null,
      createdAt: null,
    });
    const detail = (kind: string, humanTaskId: string) => ({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: humanTaskId }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [gate(kind, humanTaskId)],
    });
    get.mockResolvedValue(detail('validation', 'eg-validation-si-a-0-run1'));
    const { unmount } = renderAt();
    expect(await screen.findByTestId('waiting-for-review-badge')).toHaveTextContent(
      'Waiting for review',
    );
    expect(screen.getByRole('region', { name: 'Pending questions' })).toHaveAttribute(
      'id',
      'pending-gates',
    );
    unmount();
    clearIntentCache();
    get.mockResolvedValue(detail('approval', 'eg-approval-si-a-0'));
    // The detail read is cached for 5s; drop it so the second render reads
    // the approval gate instead of the validation gate above.
    clearIntentCache();
    renderAt();
    expect(await screen.findByText('Review stage stage-a.')).toBeInTheDocument();
    expect(screen.queryByTestId('waiting-for-review-badge')).not.toBeInTheDocument();
  });

  it('selects the validation gate when the badge is clicked while a question tab is open', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const gate = (kind: string, humanTaskId: string, unitSlug: string) => ({
      humanTaskId,
      stageInstanceId: 'si-a',
      unitSlug,
      kind,
      status: 'pending',
      prompt: kind === 'validation' ? 'Review stage stage-a.' : 'Which DB?',
      options: kind === 'validation' ? ['approve', 'request-changes'] : [],
      questions: null,
      answer: null,
      answeredBy: null,
      answeredAt: null,
      createdAt: null,
    });
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'h-q' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [gate('validation', 'h-v', 'unit-b'), gate('question', 'h-q', 'unit-a')],
    });
    renderAt();
    const badge = await screen.findByTestId('waiting-for-review-badge');
    expect(screen.getByText('Questions for you')).toBeInTheDocument();
    expect(screen.queryByTestId('validation-gate-card')).not.toBeInTheDocument();
    await userEvent.click(badge);
    expect(screen.getByText('Review required')).toBeInTheDocument();
    expect(screen.getByTestId('validation-gate-card')).toBeInTheDocument();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('opens a validation gate review page and approves the stage', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'eg-validation-si-a-0-run1' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [
        {
          humanTaskId: 'eg-validation-si-a-0-run1',
          stageInstanceId: 'si-a',
          unitSlug: null,
          kind: 'validation',
          status: 'pending',
          prompt: 'Review stage stage-a.',
          options: ['approve', 'request-changes'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
      sensorRuns: [
        {
          sensorRunId: 'sr-new',
          stageInstanceId: 'si-a',
          sensorId: 'reviewer:qa',
          result: 'PASS',
          detail: { verdict: 'READY', findings: 'Looks complete' },
          timestamp: '2026-03-01T12:00:00Z',
        },
        {
          sensorRunId: 'sr-old',
          stageInstanceId: 'si-a',
          sensorId: 'reviewer:qa',
          result: 'FAIL',
          detail: { verdict: 'NOT-READY', findings: 'Earlier finding' },
          timestamp: '2026-02-01T12:00:00Z',
        },
      ],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: '# hi',
          summaryGist: 'Captures login requirements and MFA acceptance criteria.',
          summaryClaims: ['Users must authenticate with MFA.', 'Lockout rules are defined.'],
          enrichmentModel: 'claude-sonnet',
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    graph.mockResolvedValue({
      nodes: [
        {
          id: 'req-1',
          type: 'Requirement',
          label: 'MFA is required for sign in',
          graphLayer: 'derived',
          artifactId: 'a1',
          slug: 'REQ-1',
        },
      ],
      edges: [],
    });
    answerGate.mockResolvedValue({});
    renderAt();
    await userEvent.click(await screen.findByRole('button', { name: 'Review stage' }));
    expect(await screen.findByText('Review: stage-a')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Approve stage/i })).toBeInTheDocument();
    const reviewDiscuss = screen
      .getAllByTestId('discuss')
      .find((b) => b.getAttribute('data-entity') === 'review');
    expect(reviewDiscuss).toBeInTheDocument();
    expect(reviewDiscuss).toHaveAttribute('data-entity-id', 'eg-validation-si-a-0-run1');
    expect(reviewDiscuss).toHaveAttribute('data-entity-title', 'Review stage-a');
    const glance = screen.getByRole('button', { name: /At a glance/i });
    expect(glance).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.getByText('Captures login requirements and MFA acceptance criteria.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Users must authenticate with MFA.')).toBeInTheDocument();
    const identified = screen
      .getAllByRole('button', { name: /Identified items/i })
      .find((b) => b.hasAttribute('aria-expanded'))!;
    expect(identified).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(identified);
    expect(await screen.findByText('MFA is required for sign in')).toBeInTheDocument();
    const itemDiscuss = screen
      .getAllByTestId('discuss')
      .find((button) => button.getAttribute('data-entity') === 'item');
    expect(itemDiscuss).toHaveAttribute('data-entity-id', 'req-1');
    expect(itemDiscuss).toHaveAttribute('data-entity-title', 'MFA is required for sign in');
    expect(screen.getByRole('button', { name: /Reviewer Agent findings/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(screen.getByRole('button', { name: /Reviewer Agent findings/i })).toHaveTextContent(
      'READY',
    );
    await userEvent.click(screen.getByRole('button', { name: /Reviewer Agent findings/i }));
    const reviewerRunTriggers = screen.getAllByTestId(/^reviewer-run-trigger-/);
    expect(reviewerRunTriggers.map((trigger) => trigger.dataset.testid)).toEqual([
      'reviewer-run-trigger-sr-new',
      'reviewer-run-trigger-sr-old',
    ]);
    expect(reviewerRunTriggers[0]).toHaveAttribute('aria-expanded', 'true');
    expect(reviewerRunTriggers[1]).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(formatTimelineTimestamp('2026-03-01T12:00:00Z'))).toBeInTheDocument();
    expect(screen.getByText(formatTimelineTimestamp('2026-02-01T12:00:00Z'))).toBeInTheDocument();
    expect(screen.getAllByText('READY')).not.toHaveLength(0);
    expect(screen.getByText('NOT-READY')).toBeInTheDocument();
    expect(screen.getByText('Looks complete')).toBeInTheDocument();
    expect(screen.queryByText('Earlier finding')).not.toBeInTheDocument();
    await userEvent.click(reviewerRunTriggers[1]);
    expect(await screen.findByText('Earlier finding')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));
    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', 'eg-validation-si-a-0-run1', {
      answer: { decision: 'approve' },
      status: 'approved',
    });
  });

  // Empty-state consistency: sections with nothing to show are hidden entirely
  // (no "No … recorded" placeholders), and their stat cards are not clickable.
  it('hides empty evidence sections and disables their stat cards on the review gate', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'eg-validation-si-a-0-run1' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [
        {
          humanTaskId: 'eg-validation-si-a-0-run1',
          stageInstanceId: 'si-a',
          unitSlug: null,
          kind: 'validation',
          status: 'pending',
          prompt: 'Review stage stage-a.',
          options: ['approve', 'request-changes'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
      sensorRuns: [],
      artifacts: [],
    });
    graph.mockResolvedValue({ nodes: [], edges: [] });
    renderAt('/space/p1/intent/i1/review/eg-validation-si-a-0-run1');
    expect(await screen.findByText('Review: stage-a')).toBeInTheDocument();

    // Accordion triggers carry aria-expanded; the empty categories render none.
    const expandable = (label: RegExp) =>
      screen.queryAllByRole('button', { name: label }).find((b) => b.hasAttribute('aria-expanded'));
    expect(expandable(/^Artifacts/)).toBeUndefined();
    expect(expandable(/Reviewer Agent findings/i)).toBeUndefined();
    expect(expandable(/Identified items/i)).toBeUndefined();
    // Only "At a glance" is always present.
    expect(expandable(/At a glance/i)).toBeDefined();

    // No placeholder copy for the hidden sections.
    expect(screen.queryByText(/No graph artifacts were produced/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/No reviewer agent findings were recorded/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/were derived\s+from this stage/i)).not.toBeInTheDocument();

    // Stat cards for empty categories are plain (rendered as <div>, not <button>).
    const statCardButton = (label: string) =>
      screen
        .queryAllByRole('button')
        .find((b) => !b.hasAttribute('aria-expanded') && b.textContent?.startsWith(label));
    expect(statCardButton('Artifacts')).toBeUndefined();
    expect(statCardButton('Identified items')).toBeUndefined();
    expect(statCardButton('Reviewer verdict')).toBeUndefined();
  });

  // Positive counterpart: when a category has data, its stat card is a button
  // that expands the matching accordion section.
  it('expands the matching section when a populated stat card is clicked', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'eg-validation-si-a-0-run1' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [
        {
          humanTaskId: 'eg-validation-si-a-0-run1',
          stageInstanceId: 'si-a',
          unitSlug: null,
          kind: 'validation',
          status: 'pending',
          prompt: 'Review stage stage-a.',
          options: ['approve', 'request-changes'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
      sensorRuns: [
        {
          sensorRunId: 'sr-1',
          stageInstanceId: 'si-a',
          sensorId: 'reviewer:qa',
          result: 'PASS',
          detail: { verdict: 'READY', findings: 'Looks complete' },
        },
      ],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: '# hi',
          summaryGist: null,
          summaryClaims: [],
          enrichmentModel: 'claude-sonnet',
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    graph.mockResolvedValue({ nodes: [], edges: [] });
    renderAt('/space/p1/intent/i1/review/eg-validation-si-a-0-run1');
    expect(await screen.findByText('Review: stage-a')).toBeInTheDocument();

    const trigger = (label: RegExp) =>
      screen.getAllByRole('button', { name: label }).find((b) => b.hasAttribute('aria-expanded'))!;
    const statCard = (label: string) =>
      screen
        .getAllByRole('button')
        .find((b) => !b.hasAttribute('aria-expanded') && b.textContent?.startsWith(label))!;

    // Artifacts section starts collapsed; clicking its stat card expands it.
    expect(trigger(/^Artifacts/)).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(statCard('Artifacts'));
    expect(trigger(/^Artifacts/)).toHaveAttribute('aria-expanded', 'true');
  });

  // Upstream 2.2.6: the approve action names the COMPUTED next stage verbatim
  // ("Complete workflow" when the gate is the final stage). Legacy gates
  // without the field keep the generic label (previous test).
  it('names the computed next stage on the approve button when the gate carries it', async () => {
    const validationDetail = (nextStageId: string | null) => ({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'eg-validation-si-a-0-run1' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [
        {
          humanTaskId: 'eg-validation-si-a-0-run1',
          stageInstanceId: 'si-a',
          unitSlug: null,
          kind: 'validation',
          status: 'pending',
          prompt: 'Review stage stage-a.',
          options: ['approve', 'request-changes'],
          nextStageId,
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
      sensorRuns: [],
      artifacts: [],
    });
    graph.mockResolvedValue({ nodes: [], edges: [] });
    answerGate.mockResolvedValue({});

    get.mockResolvedValue(validationDetail('stage-b'));
    const { unmount } = renderAt();
    await userEvent.click(await screen.findByRole('button', { name: 'Review stage' }));
    expect(
      await screen.findByRole('button', { name: 'Approve — continue to stage-b' }),
    ).toBeInTheDocument();
    unmount();
    clearIntentCache();

    // Final stage: null = approving completes the workflow.
    get.mockResolvedValue(validationDetail(null));
    renderAt();
    await userEvent.click(await screen.findByRole('button', { name: 'Review stage' }));
    expect(
      await screen.findByRole('button', { name: 'Approve — complete workflow' }),
    ).toBeInTheDocument();
  });

  it('submits the collaborative review feedback value when requesting changes', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'eg-validation-si-a-0-run1' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'stage-a', state: 'WAITING_FOR_HUMAN', phase: 'build' },
      ],
      gates: [
        {
          humanTaskId: 'eg-validation-si-a-0-run1',
          stageInstanceId: 'si-a',
          unitSlug: null,
          kind: 'validation',
          status: 'pending',
          prompt: 'Review stage stage-a.',
          options: ['approve', 'request-changes'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
    });
    answerGate.mockResolvedValue({});
    renderAt('/space/p1/intent/i1/review/eg-validation-si-a-0-run1');

    const feedback = await screen.findByLabelText('Feedback for approval or changes');
    await userEvent.type(feedback, 'Please tighten the acceptance criteria');
    await userEvent.click(screen.getByRole('button', { name: 'Request changes' }));

    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', 'eg-validation-si-a-0-run1', {
      answer: {
        decision: 'request-changes',
        feedback: 'Please tighten the acceptance criteria',
      },
      status: 'rejected',
    });
  });

  it('renders artifacts with provenance and a per-artifact DiscussButton', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [{ stageInstanceId: 'si-a', stageId: 'stage-a', state: 'SUCCEEDED', phase: 'p' }],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: `# Requirements\n\n${'Long-form requirements body. '.repeat(40)}`,
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    renderAt();
    // The provenance tree renders phases and stages expanded by default.
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    expect(await screen.findByText('Reqs')).toBeInTheDocument();
    const buttons = screen.getAllByTestId('discuss');
    expect(buttons.some((b) => b.getAttribute('data-entity') === 'artifact')).toBe(true);
    expect(buttons.some((b) => b.getAttribute('data-entity') === 'intent')).toBe(true);
  });

  it('groups answered questions with artifacts in work products', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      events: [
        {
          eventId: 'human-answer-h1',
          type: 'v2.question.answered',
          stageInstanceId: 'si-a',
          actor: 'U',
          summary: 'U answered',
          timestamp: '2026-01-01T00:00:00Z',
          humanTaskId: 'h1',
          artifacts: [{ id: 'a1', title: 'Reqs' }],
        },
      ],
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Which provider?","type":"single","options":[{"label":"Cognito"}]}]',
          answer: { answers: [{ selectedOptions: [0], freeText: '' }] },
          answeredByName: 'U',
          answeredAt: '2026-01-01T00:00:00Z',
        },
      ],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: `# Requirements\n\n${'Long-form requirements body. '.repeat(40)}`,
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    const trigger = screen.getByText('Past questions & corrections');
    await userEvent.click(trigger);
    // Expand the question row to see answer details
    await userEvent.click(await screen.findByText('Which provider?'));
    expect(screen.getByText('Cognito')).toBeInTheDocument();
    expect(screen.getByText('Influenced:')).toBeInTheDocument();
  });

  it('groups documents by phase (latest first) then stage order then date desc', async () => {
    // Compiled plan: two phases (01 Inception, 02 Construction), two stages
    // each, with canonical plan `order`. Grouping/ordering must follow the plan
    // vocabulary (phasePath + stage order), NOT raw dates — an earlier stage
    // whose document was produced LATER must still sort below a later stage.
    compiled.mockResolvedValue({
      graph: {
        nodes: [
          { stageId: 'intent-capture', phasePath: '01', order: 1 },
          { stageId: 'requirements-analysis', phasePath: '01', order: 2 },
          { stageId: 'domain-entities', phasePath: '02', order: 3 },
          { stageId: 'code-gen', phasePath: '02', order: 4 },
        ],
        edges: [],
      },
    });
    workflowGet.mockResolvedValue({
      phases: [
        {
          phaseId: 'inception',
          name: 'Inception',
          kind: 'phase',
          path: '01',
          parentPath: null,
          order: 1,
        },
        {
          phaseId: 'construction',
          name: 'Construction',
          kind: 'phase',
          path: '02',
          parentPath: null,
          order: 2,
        },
      ],
    });

    const doc = (id: string, title: string, si: string, createdAt: string) => ({
      id,
      artifactType: 'requirements',
      title,
      content: `# ${title}\n\n${'Long-form body. '.repeat(40)}`,
      createdByStageInstanceId: si,
      createdByExecutionId: 'i1',
      createdAt,
    });

    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [
        {
          stageInstanceId: 'si-ic',
          stageId: 'intent-capture',
          state: 'SUCCEEDED',
          phase: 'inception',
        },
        {
          stageInstanceId: 'si-ra',
          stageId: 'requirements-analysis',
          state: 'SUCCEEDED',
          phase: 'inception',
        },
        {
          stageInstanceId: 'si-de',
          stageId: 'domain-entities',
          state: 'SUCCEEDED',
          phase: 'construction',
        },
        {
          stageInstanceId: 'si-cg',
          stageId: 'code-gen',
          state: 'SUCCEEDED',
          phase: 'construction',
        },
      ],
      artifacts: [
        // Intentionally shuffled input order + dates that fight the plan order.
        doc('d-ic', 'Intent Capture Doc', 'si-ic', '2026-01-01T10:00:00Z'),
        // code-gen (order 4) produced EARLIER than domain-entities (order 3):
        // plan order must still put code-gen above domain-entities.
        doc('d-cg', 'Code Gen Doc', 'si-cg', '2026-01-02T08:00:00Z'),
        doc('d-de', 'Domain Entities Doc', 'si-de', '2026-01-02T20:00:00Z'),
        // Two requirements-analysis docs: newest must appear first (date desc
        // WITHIN a stage).
        doc('d-ra-old', 'Requirements Doc Old', 'si-ra', '2026-01-01T11:00:00Z'),
        doc('d-ra-new', 'Requirements Doc New', 'si-ra', '2026-01-01T18:00:00Z'),
      ],
    });

    renderAt();
    // Phases and stages render expanded by default, in workflow order.
    expect((await screen.findAllByText('Construction')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Code Gen Doc')).toBeInTheDocument();

    // Collect phase headers + document titles in DOM order and assert the full
    // top-to-bottom sequence.
    const labels = [
      'Construction',
      'Inception',
      'Code Gen Doc',
      'Domain Entities Doc',
      'Intent Capture Doc',
      'Requirements Doc Old',
      'Requirements Doc New',
    ];
    const positions = labels.map((t) => {
      const matches = screen.getAllByText(t);
      return { t, el: matches[matches.length - 1] };
    });
    const domOrder = positions
      .toSorted((a, b) =>
        a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      )
      .map((p) => p.t);

    expect(domOrder).toEqual([
      'Inception', //               earliest phase first (workflow order)
      'Intent Capture Doc', //      stage order 1 first
      'Requirements Doc Old', //    stage order 2, chronological within stage
      'Requirements Doc New', //    stage order 2, newer second
      'Construction', //            later phase second
      'Domain Entities Doc', //     stage order 3
      'Code Gen Doc', //            stage order 4 last
    ]);
  });

  it('strips the intent-name suffix from document titles (dash and parenthetical forms)', async () => {
    const doc = (id: string, title: string) => ({
      id,
      artifactType: 'requirements',
      title,
      content: `# ${title}\n\n${'Long-form body. '.repeat(40)}`,
      createdByStageInstanceId: 'si-a',
      createdByExecutionId: 'i1',
      createdAt: '2026-01-01T00:00:00Z',
    });
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED', title: 'Plant Identifier MVP' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'build-and-test', state: 'SUCCEEDED', phase: 'c' },
      ],
      artifacts: [
        doc('d1', 'Build and Test Results — Plant Identifier MVP'),
        doc('d2', 'Code Summary — Infrastructure (Plant Identifier MVP)'),
        doc('d3', 'Plant Identifier MVP'),
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    // Stages render expanded by default — documents are directly visible.
    expect(await screen.findByText('Build and Test Results')).toBeInTheDocument();
    // Only the trailing parenthetical stripped; the meaningful "— Infrastructure" stays.
    expect(screen.getByText('Code Summary — Infrastructure')).toBeInTheDocument();
    // A title that IS just the intent name is left untouched (not blanked): it
    // appears both as the page heading and as the d3 row — so > 1 occurrence.
    expect(screen.getAllByText('Plant Identifier MVP').length).toBeGreaterThan(1);
    // The redundant full form no longer appears in a row.
    expect(
      screen.queryByText('Build and Test Results — Plant Identifier MVP'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('Code Summary — Infrastructure (Plant Identifier MVP)'),
    ).not.toBeInTheDocument();
  });

  it('renders a PR entry (number, link, source → target) once the PR is recorded', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      pullRequests: [
        {
          id: 'pr:i1:owner/repo',
          repository: 'owner/repo',
          prUrl: 'https://github.com/owner/repo/pull/9',
          prNumber: '9',
          branch: 'aidlc/i1',
          baseBranch: 'main',
          createdAt: null,
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Code'));
    expect(screen.getByText('owner/repo')).toBeInTheDocument();
    expect(screen.getAllByText('PR #9')).toHaveLength(1);
    const branchLink = screen.getByRole('link', { name: 'aidlc/i1' });
    expect(branchLink).toHaveAttribute('href', 'https://github.com/owner/repo/tree/aidlc/i1');
    expect(screen.getByText('main')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /^PR\b/i });
    expect(link).toHaveAttribute('href', 'https://github.com/owner/repo/pull/9');
    expect(link).toHaveTextContent('PR #9');
  });

  it('shows the branch (name + link, no base) once code is pushed, before any PR', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'RUNNING' }),
      events: [{ eventId: 'e1', type: 'v2.git.pushed', summary: 'owner/repo@abc12345' }],
      pullRequests: [],
    });
    renderAt();
    await userEvent.click(await screen.findByText('Code'));
    expect(screen.getByText('owner/repo')).toBeInTheDocument();
    const branchLink = screen.getByRole('link', { name: 'aidlc/i1' });
    expect(branchLink).toHaveAttribute('href', 'https://github.com/owner/repo/tree/aidlc/i1');
    expect(screen.queryByText(/PR #/)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^PR\b/i })).not.toBeInTheDocument();
    expect(screen.queryByText('main')).not.toBeInTheDocument();
  });

  it('hides the Code section until code has actually been pushed', async () => {
    // Mid-run, branch created locally but nothing pushed yet (no v2.git.pushed,
    // no PR): the Code section must not appear.
    get.mockResolvedValue({
      ...baseDetail({ status: 'RUNNING' }),
      events: [],
      pullRequests: [],
    });
    renderAt();
    // The workbench renders; the Code section does not.
    await screen.findByText('My intent');
    expect(screen.queryByText('Code')).not.toBeInTheDocument();
  });

  it('shows only the repos that pushed code (multi-repo, per-repo gating)', async () => {
    const base = baseDetail({ status: 'RUNNING' });
    get.mockResolvedValue({
      ...base,
      intent: { ...base.intent, repos: ['owner/api', 'owner/web'] },
      // Only owner/api pushed; owner/web has no code yet.
      events: [{ eventId: 'e1', type: 'v2.git.pushed', summary: 'owner/api@abc12345' }],
      pullRequests: [],
    });
    renderAt();
    await userEvent.click(await screen.findByText('Code'));
    expect(screen.getByText('owner/api')).toBeInTheDocument();
    expect(screen.queryByText('owner/web')).not.toBeInTheDocument();
  });
});

// ── WP7: engine approval gates + the unit lane board ─────────────────────────

describe('IntentView — WP7 construction UI', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    start.mockReset();
    answerGate.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
  });

  it('renders an engine approval gate with its options and submits { decision } answers', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'eg-halt-s1-r0-run1' }),
      gates: [
        {
          humanTaskId: 'eg-halt-s1-r0-run1',
          stageInstanceId: null,
          unitSlug: 'billing',
          kind: 'approval',
          status: 'pending',
          prompt: 'Lane failure in section 1 (1 unit(s) failed). Choose:',
          options: ['retry', 'skip', 'abort'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
    });
    answerGate.mockResolvedValue({});
    renderAt();
    // Prompt + lane attribution + every option rendered.
    expect(await screen.findByText(/Lane failure in section 1/)).toBeInTheDocument();
    expect(screen.getByText('unit billing')).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'retry' });
    expect(screen.getByRole('button', { name: 'skip' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'abort' })).toBeInTheDocument();
    // Clicking an option submits the { decision } shape the orchestrator parses.
    await userEvent.click(retry);
    expect(answerGate).toHaveBeenCalledWith(
      'p1',
      'i1',
      'eg-halt-s1-r0-run1',
      expect.objectContaining({ answer: { decision: 'retry' }, status: 'answered' }),
    );
  });

  it('maps approve/request-changes options to approved/rejected statuses and carries feedback', async () => {
    get.mockResolvedValue({
      ...baseDetail({
        status: 'WAITING',
        pendingHumanTaskId: 'eg-skeleton-s1-run1',
        gitProvider: 'bitbucket',
        repos: ['acme/repo'],
      }),
      gates: [
        {
          humanTaskId: 'eg-skeleton-s1-run1',
          stageInstanceId: null,
          unitSlug: 'auth',
          sectionIndex: 1,
          kind: 'approval',
          status: 'pending',
          prompt:
            'Walking skeleton "auth" completed.\nReview generated code (branch aidlc/i1--s1-unit-auth).',
          options: ['approve', 'request-changes'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
      units: [
        {
          sectionIndex: 1,
          slug: 'auth',
          dependsOn: [],
          state: 'MERGED',
          batchIndex: 0,
          branch: 'aidlc/i1--s1-unit-auth',
          startedAt: null,
          mergedAt: null,
          failureReason: null,
          blockedOn: null,
          updatedAt: null,
        },
      ],
    });
    answerGate.mockResolvedValue({});
    renderAt();
    // Gates offering request-changes render the free-text feedback field; the
    // feedback rides the answer so the engine can revise the increment and
    // re-ask instead of failing the run.
    const branchLink = await screen.findByRole('link', { name: 'aidlc/i1--s1-unit-auth' });
    expect(branchLink).toHaveAttribute(
      'href',
      'https://bitbucket.org/acme/repo/src/aidlc/i1--s1-unit-auth',
    );
    expect(branchLink).toHaveAttribute('target', '_blank');
    const feedback = await screen.findByPlaceholderText(/What should change/);
    await userEvent.type(feedback, 'wire real auth');
    await userEvent.click(screen.getByRole('button', { name: 'request-changes' }));
    expect(answerGate).toHaveBeenCalledWith(
      'p1',
      'i1',
      'eg-skeleton-s1-run1',
      expect.objectContaining({
        answer: { decision: 'request-changes', feedback: 'wire real auth' },
        status: 'rejected',
      }),
    );
  });

  it('shows plain branch text when a walking-skeleton branch URL cannot be built', async () => {
    get.mockResolvedValue({
      ...baseDetail({
        status: 'WAITING',
        pendingHumanTaskId: 'eg-skeleton-s1-run1',
        gitProvider: null,
      }),
      gates: [
        {
          humanTaskId: 'eg-skeleton-s1-run1',
          stageInstanceId: null,
          unitSlug: 'auth',
          sectionIndex: 1,
          kind: 'approval',
          status: 'pending',
          prompt: 'Walking skeleton "auth" completed.',
          options: ['approve'],
          questions: null,
          answer: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: null,
        },
      ],
      units: [
        {
          sectionIndex: 1,
          slug: 'auth',
          dependsOn: [],
          state: 'MERGED',
          batchIndex: 0,
          branch: 'aidlc/i1--s1-unit-auth',
          startedAt: null,
          mergedAt: null,
          failureReason: null,
          blockedOn: null,
          updatedAt: null,
        },
      ],
    });

    renderAt();

    expect(await screen.findByText('aidlc/i1--s1-unit-auth')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'aidlc/i1--s1-unit-auth' })).not.toBeInTheDocument();
  });
});

// ── Scalable UX: questions queue, question history, work products header ─────

describe('IntentView — pending questions tabs', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    start.mockReset();
    answerGate.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
    yjsMock.docs.clear();
  });

  const makeGates = (count: number, activeId?: string) => ({
    ...baseDetail({
      status: 'WAITING',
      pendingHumanTaskId: activeId ?? 'h1',
    }),
    gates: Array.from({ length: count }, (_, i) => ({
      humanTaskId: `h${i + 1}`,
      stageInstanceId: `si-${i + 1}`,
      status: 'pending',
      kind: 'question',
      questions: `[{"text":"Question ${i + 1}?","type":"single","options":[{"label":"Yes"}]}]`,
      createdAt: `2026-01-0${i + 1}T00:00:00Z`,
    })),
  });

  it('renders only the active gate selected by default (6 gates, tabs with overflow)', async () => {
    get.mockResolvedValue(makeGates(6, 'h3'));
    renderAt();
    expect(await screen.findByText('Questions for you')).toBeInTheDocument();
    // Only one gate panel is mounted at a time (the selected tab)
    const panel = screen.getByTestId('gate-panel-h3');
    expect(panel.querySelector('[data-testid="question-editor"]')).toBeInTheDocument();
    // Other gates are tabs, not panels
    expect(screen.queryByTestId('gate-panel-h1')).not.toBeInTheDocument();
  });

  it('switches tab selection when another tab is clicked', async () => {
    get.mockResolvedValue(makeGates(3, 'h1'));
    renderAt();
    await screen.findByText('Questions for you');
    expect(
      screen.getByTestId('gate-panel-h1').querySelector('[data-testid="question-editor"]'),
    ).toBeInTheDocument();
    // Click the second tab
    const h2Tab = screen.getByRole('tab', { name: /Question 2/ });
    await userEvent.click(h2Tab);
    expect(screen.queryByTestId('gate-panel-h1')).not.toBeInTheDocument();
    expect(
      screen.getByTestId('gate-panel-h2').querySelector('[data-testid="question-editor"]'),
    ).toBeInTheDocument();
  });

  it('preserves single-question behavior (1 gate expands immediately in queue)', async () => {
    get.mockResolvedValue(makeGates(1));
    renderAt();
    expect(await screen.findByTestId('question-editor')).toBeInTheDocument();
  });
});

describe('IntentView — compact history section', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    answerGate.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
    yjsMock.docs.clear();
  });

  it('groups questions by stage and shows stage headers when 2+ stages', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'requirements', state: 'SUCCEEDED', phase: '01' },
        { stageInstanceId: 'si-b', stageId: 'design', state: 'SUCCEEDED', phase: '02' },
      ],
      gates: [
        // Later-phase gate arrives FIRST — the section must still order groups
        // by plan position (Requirements before Design), not arrival order.
        {
          humanTaskId: 'h3',
          stageInstanceId: 'si-b',
          status: 'superseded',
          kind: 'question',
          questions: '[{"text":"Pattern?"}]',
          answer: null,
          answeredByName: null,
          answeredAt: null,
        },
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Scope?"}]',
          answer: { freeText: 'MVP' },
          answeredByName: 'U',
          answeredAt: '2026-01-01T00:00:00Z',
        },
        {
          humanTaskId: 'h2',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Priority?"}]',
          answer: { freeText: 'High' },
          answeredByName: 'U',
          answeredAt: '2026-01-01T01:00:00Z',
        },
      ],
    });
    renderAt();
    const trigger = await screen.findByText('Past questions & corrections');
    await userEvent.click(trigger);
    const scopeElements = await screen.findAllByText('Scope?');
    expect(scopeElements.length).toBeGreaterThanOrEqual(1);
    const reqHeader = screen.getAllByText('Requirements')[0];
    const designHeader = screen.getAllByText('Design')[0];
    expect(
      reqHeader.compareDocumentPosition(designHeader) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('does not render status filter pills (removed from simpler UX)', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [
        { stageInstanceId: 'si-a', stageId: 'requirements', state: 'SUCCEEDED', phase: '01' },
      ],
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Scope?"}]',
          answer: { freeText: 'MVP' },
          answeredByName: 'U',
          answeredAt: '2026-01-01T00:00:00Z',
        },
        {
          humanTaskId: 'h2',
          stageInstanceId: 'si-a',
          status: 'superseded',
          kind: 'question',
          questions: '[{"text":"Priority?"}]',
          answer: null,
          answeredByName: null,
          answeredAt: null,
        },
      ],
    });
    renderAt();
    await userEvent.click(await screen.findByText('Past questions & corrections'));
    expect(screen.getAllByText('Scope?').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Priority?').length).toBeGreaterThanOrEqual(1);
    expect(
      screen.queryByRole('group', { name: /Filter questions by status/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Answered' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Superseded' })).not.toBeInTheDocument();
  });
});

describe('IntentView — provenance tree and absence of rejected UI', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
    yjsMock.docs.clear();
  });

  it('does not render artifact count navigation chips (removed from simpler UX)', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [{ stageInstanceId: 'si-a', stageId: 'build', state: 'SUCCEEDED', phase: '01' }],
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Q?"}]',
          answer: { freeText: 'A' },
          answeredByName: 'U',
          answeredAt: '2026-01-01T00:00:00Z',
        },
      ],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: `# Reqs\n\n${'body '.repeat(200)}`,
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /1 doc/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /1 question/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\d+ code/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\d+ item/ })).not.toBeInTheDocument();
  });
});

describe('IntentView — tabs overflow and roving tabindex', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    answerGate.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
    yjsMock.docs.clear();
  });

  const makeGates = (count: number, activeId?: string) => ({
    ...baseDetail({
      status: 'WAITING',
      pendingHumanTaskId: activeId ?? 'h1',
    }),
    gates: Array.from({ length: count }, (_, i) => ({
      humanTaskId: `h${i + 1}`,
      stageInstanceId: `si-${i + 1}`,
      status: 'pending',
      kind: 'question',
      questions: `[{"text":"Question ${i + 1}?","type":"single","options":[{"label":"Yes"}]}]`,
      createdAt: `2026-01-0${(i % 9) + 1}T00:00:00Z`,
    })),
  });

  it('renders 20 gates with overflow menu and exactly one editor', async () => {
    get.mockResolvedValue(makeGates(20, 'h1'));
    renderAt();
    expect(await screen.findByText('Questions for you')).toBeInTheDocument();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.length).toBeLessThanOrEqual(5);
    expect(screen.getByLabelText(/more questions/)).toBeInTheDocument();
    const editors = screen.getAllByTestId('question-editor');
    expect(editors).toHaveLength(1);
  });

  it('selecting from overflow moves the gate into visible tabs', async () => {
    get.mockResolvedValue(makeGates(10, 'h1'));
    renderAt();
    await screen.findByText('Questions for you');
    expect(screen.getByTestId('gate-panel-h1')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText(/more questions/));
    await userEvent.click(await screen.findByText('Question 8?'));
    expect(screen.getByTestId('gate-panel-h8')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Question 8?' })).toBeInTheDocument();
  });

  it('applies roving tabindex: selected tab has tabIndex=0, others -1', async () => {
    get.mockResolvedValue(makeGates(3, 'h2'));
    renderAt();
    await screen.findByText('Questions for you');
    const tabs = screen.getAllByRole('tab');
    const selected = tabs.find((t) => t.getAttribute('aria-selected') === 'true')!;
    const others = tabs.filter((t) => t.getAttribute('aria-selected') !== 'true');
    expect(selected.tabIndex).toBe(0);
    others.forEach((t) => expect(t.tabIndex).toBe(-1));
  });

  it('initializes to activeGateId when it differs from first gate', async () => {
    get.mockResolvedValue(makeGates(4, 'h3'));
    renderAt();
    await screen.findByText('Questions for you');
    expect(screen.getByTestId('gate-panel-h3')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Question 3?' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});

describe('IntentView — provenance tree structure', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
    yjsMock.docs.clear();
  });

  it('document with no stage does not crash and appears under Other last', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [],
      artifacts: [
        {
          id: 'orphan-doc',
          artifactType: 'document',
          title: 'Orphan Doc',
          content: `# Orphan\n\n${'body '.repeat(200)}`,
          createdByStageInstanceId: null,
          createdByExecutionId: 'i1',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    expect(screen.getByText('Other')).toBeInTheDocument();
  });

  it('items linked to rendered docs appear under them; hidden types not counted', async () => {
    graph.mockResolvedValue({
      nodes: [
        {
          id: 'req-1',
          type: 'Requirement',
          label: 'MFA Required',
          graphLayer: 'derived',
          artifactId: 'a1',
        },
        {
          id: 'sme-1',
          type: 'StoryMapEntry',
          label: 'Hidden Entry',
          graphLayer: 'derived',
          artifactId: 'a1',
        },
      ],
      edges: [],
    });
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [{ stageInstanceId: 'si-a', stageId: 'reqs', state: 'SUCCEEDED', phase: '01' }],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: `# Reqs\n\n${'body '.repeat(200)}`,
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    await userEvent.click(await screen.findByLabelText(/Expand items for Reqs/));
    expect(await screen.findByText('MFA Required')).toBeInTheDocument();
    expect(screen.queryByText('Hidden Entry')).not.toBeInTheDocument();
  });

  it('item with artifactId pointing to a non-document artifact appears in Other items', async () => {
    graph.mockResolvedValue({
      nodes: [
        {
          id: 'item-x',
          type: 'Component',
          label: 'AuthService',
          graphLayer: 'derived',
          artifactId: 'non-doc',
        },
      ],
      edges: [],
    });
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [{ stageInstanceId: 'si-a', stageId: 'code', state: 'SUCCEEDED', phase: '01' }],
      artifacts: [
        {
          id: 'non-doc',
          artifactType: 'short-marker',
          title: 'marker',
          content: 'x',
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    await userEvent.click(await screen.findByText('Other items'));
    expect(await screen.findByText('AuthService')).toBeInTheDocument();
  });

  it('pending gates are absent from history section', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'h1' }),
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'pending',
          kind: 'question',
          questions: '[{"text":"Open?"}]',
        },
        {
          humanTaskId: 'h2',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Closed?"}]',
          answer: { freeText: 'Done' },
          answeredAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    renderAt();
    await screen.findByText('Questions for you');
    const historySection = screen.queryByTestId('history-section');
    if (historySection) {
      expect(historySection).not.toHaveTextContent('Open?');
    }
  });

  it('compact history row has no nested interactive button', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Scope?"}]',
          answer: { freeText: 'MVP' },
          answeredAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    renderAt();
    await userEvent.click(await screen.findByText('Past questions & corrections'));
    const row = await screen.findByTestId('history-row-h1');
    const toggleButton = row.querySelector('[aria-expanded]');
    expect(toggleButton?.tagName).toBe('BUTTON');
    const discussButton = row.querySelector('[data-testid="discuss"]');
    expect(discussButton).toBeInTheDocument();
    expect(toggleButton?.contains(discussButton!)).toBe(false);
    expect(discussButton).toHaveAttribute('data-question-index', '0');
  });

  it('opens individual discussions from the original positions in an answered set', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-a',
          status: 'answered',
          kind: 'question',
          questions: '[{"text":"Scope?"},{"text":"Audience?"}]',
          answer: { answers: [{ freeText: 'MVP' }, { freeText: 'Admins' }] },
        },
      ],
    });
    renderAt();
    await userEvent.click(await screen.findByText('Past questions & corrections'));
    await userEvent.click(await screen.findByRole('button', { name: /Scope\?/ }));
    const buttons = screen.getAllByTestId('discuss').filter((b) => b.dataset.entityId === 'h1');
    expect(buttons.map((b) => [b.dataset.questionIndex, b.dataset.entityTitle])).toEqual([
      ['0', 'Scope?'],
      ['1', 'Audience?'],
    ]);
  });

  it('does not render search input, Active hero, flat queue, filter chips, or category accordion', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'SUCCEEDED' }),
      stages: [{ stageInstanceId: 'si-a', stageId: 'build', state: 'SUCCEEDED', phase: '01' }],
      artifacts: [
        {
          id: 'a1',
          artifactType: 'requirements',
          title: 'Reqs',
          content: `# Reqs\n\n${'body '.repeat(200)}`,
          createdByStageInstanceId: 'si-a',
          createdByExecutionId: 'i1',
          createdAt: null,
        },
      ],
    });
    renderAt();
    expect(await screen.findByText('Work products')).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByText(/Active question/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /Filter/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /1 doc/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /\d+ item/ })).not.toBeInTheDocument();
  });
});

describe('IntentView — resume after a failed gate callback', () => {
  const marker = { humanTaskId: 'h1', callbackId: 'cb-h1', answeredAt: null };

  beforeEach(() => {
    clearIntentCache();
    get.mockReset();
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    compiled.mockReset().mockResolvedValue({ graph: { nodes: [], edges: [] } });
    workflowGet.mockReset().mockResolvedValue({ phases: [] });
  });

  const answered = (over: Record<string, unknown> = {}) => ({
    humanTaskId: 'h1',
    stageInstanceId: 'si-1',
    unitSlug: null,
    sectionIndex: null,
    kind: 'question',
    status: 'answered',
    resumeAvailable: true,
    prompt: null,
    options: null,
    questions: '[]',
    answer: { ok: 1 },
    answeredBy: 'u1',
    answeredByName: 'U',
    answeredAt: null,
    createdAt: null,
    ...over,
  });

  it('offers the resume while the intent waits on the answered gate', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'h1', resumeRequired: marker }),
      gates: [answered()],
    });
    renderAt();

    expect(
      await screen.findByText('Your answer was saved but the run did not continue'),
    ).toBeInTheDocument();
  });

  it('lets a member without decision rights resume a saved answer', async () => {
    projectCacheMock.role = 'member';
    get.mockResolvedValue({
      ...baseDetail({ status: 'WAITING', pendingHumanTaskId: 'h1', resumeRequired: marker }),
      gates: [answered()],
    });
    renderAt();

    expect(await screen.findByRole('button', { name: 'Resume run' })).toBeEnabled();
  });

  it('does not offer it once the intent is no longer waiting', async () => {
    get.mockResolvedValue(baseDetail({ status: 'CANCELLED', resumeRequired: marker }));
    renderAt();

    expect(await screen.findByText('My intent')).toBeInTheDocument();
    expect(
      screen.queryByText('Your answer was saved but the run did not continue'),
    ).not.toBeInTheDocument();
  });

  it('offers the resume of a lane question while the intent keeps running', async () => {
    get.mockResolvedValue({
      ...baseDetail({
        status: 'RUNNING',
        resumeRequired: { ...marker, humanTaskId: 'h-lane', callbackId: 'cb-lane' },
      }),
      gates: [answered({ humanTaskId: 'h-lane', unitSlug: 'billing', sectionIndex: 1 })],
    });
    renderAt();

    expect(
      await screen.findByText('Your answer was saved but the run did not continue'),
    ).toBeInTheDocument();
  });

  it('does not offer it when the server says no resume is owed', async () => {
    get.mockResolvedValue({
      ...baseDetail({ status: 'RUNNING', resumeRequired: marker }),
      gates: [answered({ resumeAvailable: false })],
    });
    renderAt();

    expect(await screen.findByText('My intent')).toBeInTheDocument();
    expect(
      screen.queryByText('Your answer was saved but the run did not continue'),
    ).not.toBeInTheDocument();
  });
});

describe('terminal completion diagnostics without terminal recovery', () => {
  it.each(['incomplete', 'unknown', 'partial'] as const)(
    'shows %s evidence without offering preservation recovery',
    async (state) => {
      graph.mockResolvedValue({ nodes: [], edges: [] });
      get.mockResolvedValue({
        ...baseDetail({ status: 'SUCCEEDED' }),
        unitCompletion: {
          state,
          reason: state === 'unknown' ? 'unit_plan_missing' : null,
          total: 2,
          integrated: 1,
          skipped: state === 'partial' ? 1 : 0,
          unresolved:
            state === 'partial'
              ? []
              : [
                  {
                    sectionIndex: 1,
                    slug: 'remaining',
                    state: 'BLOCKED',
                    reason: 'unit_unfinished',
                  },
                ],
          legacyPartial: false,
        },
      });
      renderAt();
      expect(
        await screen.findByText(
          state === 'incomplete'
            ? 'Incomplete work'
            : state === 'unknown'
              ? 'Completion unverified'
              : 'Partial delivery',
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Preview recovery|Confirm and continue/ }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/units verified integrated/)).toBeNull();
      if (state === 'unknown') {
        await userEvent.hover(screen.getByRole('button', { name: 'Completion unverified' }));
        expect(await screen.findByRole('tooltip')).toHaveTextContent(
          'The list of planned units is missing.',
        );
      }
      expect(repair).not.toHaveBeenCalled();
    },
  );
});
