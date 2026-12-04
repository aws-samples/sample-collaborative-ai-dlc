import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import type * as Y from 'yjs';

// A native intent on its page: Work, Overview, Graph and the activity panel,
// in every state, through the real IntentProvider. A native intent has no
// workflow and, until its stages are synced, no stage rows. The details below
// have the shape the real handlers answer with for such an intent; the tests
// that say "platform" put the same state on an intent with a workflow, to
// show that only the native intent is treated differently.

const yjsDocs = vi.hoisted(() => new Map<string, unknown>());
const space = vi.hoisted(() => ({
  role: 'owner' as 'owner' | 'member' | 'viewer',
}));

vi.mock('@/components/discussion/DiscussButton', () => ({
  DiscussButton: () => <button type="button" data-testid="discuss" aria-label="Discuss" />,
}));
vi.mock('@/hooks/useYjsDocument', async () => {
  const Y = await import('yjs');
  return {
    useYjsDocument: (documentId: string | null) => {
      if (!documentId) {
        return { doc: null, synced: false, remoteUsers: new Map(), setCursor: vi.fn() };
      }
      let doc = yjsDocs.get(documentId);
      if (!doc) {
        doc = new Y.Doc();
        yjsDocs.set(documentId, doc);
      }
      return { doc, synced: true, remoteUsers: new Map(), setCursor: vi.fn() };
    },
  };
});
vi.mock('@/hooks/useIntentEvents', () => ({ useIntentEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'Alex', email: 'alex@example.test' } }),
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: () => ({ project: { name: 'Shop', userRole: space.role } }),
  getCachedIntentSummary: () => undefined,
}));
vi.mock('@/contexts/SpacePermissionsContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/contexts/SpacePermissionsContext')>();
  return {
    ...actual,
    useSpacePermissions: () => ({
      readOnly: space.role === 'viewer',
      loading: false,
      documentEpoch: 0,
      canManage: space.role === 'owner',
      role: space.role,
      refresh: () => {},
      denyWrites: () => {},
    }),
  };
});
// The canvas draws with layout the test DOM does not have. The page decides
// what it gets: whether it still loads, and which nodes.
vi.mock('@/components/graph/GraphCanvas', () => ({
  GraphCanvas: ({ nodes, loading }: { nodes: unknown[]; loading: boolean }) => (
    <div data-testid="graph-canvas" data-loading={String(loading)} data-nodes={nodes.length} />
  ),
}));

const getResponsibilities = vi.fn();
vi.mock('@/services/stageResponsibilities', () => ({
  stageResponsibilitiesService: { get: (...a: unknown[]) => getResponsibilities(...a) },
}));
const sharedChannels = vi.fn();
vi.mock('@/services/aidlcReleases', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/aidlcReleases')>()),
  aidlcReleasesService: { sharedChannels: (...a: unknown[]) => sharedChannels(...a) },
}));
const get = vi.fn();
const outputs = vi.fn();
const graph = vi.fn();
const start = vi.fn();
const answerGate = vi.fn();
const cancel = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    get: (...a: unknown[]) => get(...a),
    outputs: (...a: unknown[]) => outputs(...a),
    graph: (...a: unknown[]) => graph(...a),
    start: (...a: unknown[]) => start(...a),
    answerGate: (...a: unknown[]) => answerGate(...a),
    cancel: (...a: unknown[]) => cancel(...a),
  },
}));
const compiled = vi.fn();
const workflowGet = vi.fn();
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: (...a: unknown[]) => compiled(...a),
    get: (...a: unknown[]) => workflowGet(...a),
  },
}));

import IntentView from './IntentView';
import IntentObservabilityPage from './IntentObservabilityPage';
import IntentGraphPage from './IntentGraphPage';
import { IntentActivityPanel } from '@/components/layout/IntentActivityPanel';
import { IntentProvider, clearIntentCache } from '@/contexts/IntentContext';
import { TooltipProvider } from '@/components/ui/tooltip';

const BASE = '/space/p1/intent/i1';
const SECTIONS = {
  Work: BASE,
  Overview: `${BASE}/observability`,
  Graph: `${BASE}/graph`,
  // The page of one question, which Overview links to.
  Review: `${BASE}/review/native-question`,
} as const;
type Section = keyof typeof SECTIONS;

const renderSection = (section: Section, search = '') =>
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[`${SECTIONS[section]}${search}`]}>
        <Routes>
          <Route
            path="/space/:projectId/intent/:intentId"
            element={
              <IntentProvider>
                <IntentView />
                <aside data-testid="activity-panel" className="flex h-96 flex-col">
                  <IntentActivityPanel onClose={() => {}} />
                </aside>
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
          <Route
            path="/space/:projectId/intent/:intentId/observability"
            element={
              <IntentProvider>
                <IntentObservabilityPage />
              </IntentProvider>
            }
          />
          <Route
            path="/space/:projectId/intent/:intentId/graph"
            element={
              <IntentProvider>
                <IntentGraphPage />
              </IntentProvider>
            }
          />
          <Route
            path="/space/:projectId/intent/:intentId/compose"
            element={
              <IntentProvider>
                <div data-testid="compose-page" />
                <aside data-testid="activity-panel" className="flex h-96 flex-col">
                  <IntentActivityPanel onClose={() => {}} />
                </aside>
              </IntentProvider>
            }
          />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Status = 'DRAFT' | 'CREATED' | 'RUNNING' | 'WAITING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
const TERMINAL: Status[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

// What the intents Lambda answers for a native intent past its draft.
function nativeDetail(
  status: Status,
  detailOver: Record<string, unknown> = {},
  pendingHumanTaskId: string | null = null,
) {
  const failed = status === 'FAILED';
  return {
    intent: {
      id: 'i1',
      executionId: 'i1',
      projectId: 'p1',
      title: 'Health endpoint',
      prompt: 'Add a health endpoint to the shop service',
      status,
      engine: 'native',
      primaryRepo: 'acme/shop',
      branch: 'aidlc/health-endpoint',
      baseBranch: null,
      baseBranches: null,
      repos: ['acme/shop'],
      repoProviders: { 'acme/shop': 'github' },
      gitProvider: 'github',
      workflowId: null,
      workflowVersion: null,
      methodologyRelease: null,
      scope: null,
      currentPhase: null,
      currentStage: null,
      pendingHumanTaskId,
      failureReason: failed ? 'native_turn_timeout' : null,
      failure: failed ? { code: 'native_turn_timeout', message: 'The turn ran out of time' } : null,
      agentCli: 'claude',
      cliModels: { claude: 'model-x' },
      environment: null,
      parkReleaseSeconds: 120,
      prStrategy: 'intent-pr',
      composedGrid: null,
      skipStageIds: null,
      createdAt: ago(30 * MINUTE),
      updatedAt: ago(MINUTE),
      completedAt: TERMINAL.includes(status) ? ago(MINUTE) : null,
      orchestratorStartedAt: status === 'DRAFT' ? null : ago(20 * MINUTE),
    },
    stages: [],
    events: [
      {
        eventId: 'e1',
        type: 'v2.native.prepared',
        stageInstanceId: null,
        unitSlug: null,
        sectionIndex: null,
        actor: 'orchestrator',
        summary: 'Workspace prepared',
        timestamp: ago(19 * MINUTE),
      },
    ],
    gates: [],
    steering: [],
    metrics: [],
    outputs: [],
    sensorRuns: [],
    artifacts: [],
    pullRequests: [],
    quorumEdits: [],
    composes: [],
    unitCompletion:
      status === 'CANCELLED'
        ? {
            state: 'aborted',
            reason: 'execution_aborted',
            total: 0,
            integrated: 0,
            skipped: 0,
            unresolved: [],
            legacyPartial: false,
          }
        : null,
    unitPlan: null,
    delivery: {
      status: 'unknown',
      repositories: [],
      message: 'Couldn’t confirm whether a pull request was opened.',
    },
    units: [],
    unitPrs: [],
    feedbackBatches: [],
    ...detailOver,
  };
}

// The same state on a platform intent whose workflow has not answered yet.
function platformDetail(status: Status, detailOver: Record<string, unknown> = {}) {
  const native = nativeDetail(status, detailOver);
  const { engine: _engine, primaryRepo: _primaryRepo, ...intent } = native.intent;
  return { ...native, intent: { ...intent, workflowId: 'aidlc-v2', workflowVersion: 1 } };
}

const MESSAGE =
  'Which plan should this run?\n\nI propose the plan **poc**: five stages, from the request to working code.';

// A question of a native turn: a gate that names no stage, in the shape the
// question editor reads. Without choices the answer is free text.
function nativeGate(options: { label: string; description?: string }[] = []) {
  return {
    humanTaskId: 'native-question',
    stageInstanceId: null,
    unitSlug: null,
    sectionIndex: null,
    kind: 'question',
    status: 'pending',
    resumeAvailable: false,
    prompt: 'Which plan should this run?',
    options: null,
    skipTargets: null,
    recomposeTargets: null,
    findings: null,
    questions: JSON.stringify([{ text: MESSAGE, type: 'single', options }]),
    answer: null,
    answeredBy: null,
    answeredByName: null,
    answeredAt: null,
    createdAt: ago(5 * MINUTE),
    revisedAt: null,
    revisionSteerId: null,
    supersededAt: null,
    supersededBy: null,
  };
}

const waiting = (options?: Parameters<typeof nativeGate>[0]) =>
  nativeDetail('WAITING', { gates: [nativeGate(options)] }, 'native-question');

// The answer field is an editor on the shared draft of the answer, which
// members write together. The test writes into that draft, as the editor does.
const writeIntoAnswerDraft = (text: string) => {
  const draft = [...yjsDocs.entries()].find(([id]) => id.includes('native-question'));
  expect(draft).toBeDefined();
  act(() => {
    (draft![1] as Y.Doc).getText('freeText:0').insert(0, text);
  });
};

// Created, and not claimed by the orchestrator within its time.
function neverPickedUp<T extends { intent: Record<string, unknown> }>(detail: T): T {
  return {
    ...detail,
    intent: {
      ...detail.intent,
      createdAt: ago(60 * MINUTE),
      updatedAt: ago(60 * MINUTE),
      orchestratorStartedAt: null,
    },
  };
}

const outputRow = (seq: number, content: string) => ({
  seq,
  stageInstanceId: null,
  unitSlug: null,
  sectionIndex: null,
  kind: 'stdout',
  content,
  timestamp: ago(2 * MINUTE),
  display: { type: 'note', title: content.trim() },
});

// The name of the pane that holds the output of a native intent. How the
// panel writes a pane's name in capitals is its own rule, and not held here.
const PANE = /^Agent output$/i;
const FOLLOWED_PANE = /^Follow run — Agent output$/i;

// A skeleton is the only element that carries both classes.
const skeletons = (container: HTMLElement) =>
  container.querySelectorAll('.animate-pulse.bg-primary\\/10, [aria-busy="true"]');

beforeEach(() => {
  clearIntentCache();
  yjsDocs.clear();
  space.role = 'owner';
  get.mockReset();
  outputs.mockReset().mockResolvedValue({ outputs: [] });
  graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
  start.mockReset();
  answerGate.mockReset().mockResolvedValue({});
  cancel.mockReset().mockResolvedValue({});
  // A workflow that never answers: nothing on the page of a native intent may wait for it.
  compiled.mockReset().mockReturnValue(new Promise(() => {}));
  workflowGet.mockReset().mockReturnValue(new Promise(() => {}));
  sharedChannels.mockReset().mockResolvedValue({ pinningEnabled: false });
  // What the access route answers for a native intent: no stage, the rights of the space.
  getResponsibilities.mockReset().mockImplementation(async () => ({
    workflowId: null,
    workflowVersion: null,
    previewOnly: true,
    enforceStageRoles: true,
    roles: [],
    stages: [],
    unattributedAccess: { edit: space.role !== 'viewer', decide: space.role !== 'viewer' },
  }));
});

describe('a native intent in every state', () => {
  const STATES: Status[] = ['RUNNING', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'];
  const cases = STATES.flatMap((status) =>
    (Object.keys(SECTIONS) as Section[]).map((section) => [status, section] as const),
  );

  it.each(cases)('%s opens on %s and waits for nothing', async (status, section) => {
    get.mockResolvedValue(status === 'WAITING' ? waiting() : nativeDetail(status));

    const { container } = renderSection(section);

    if (section === 'Graph') {
      const canvas = await screen.findByTestId('graph-canvas');
      await waitFor(() => expect(canvas).toHaveAttribute('data-loading', 'false'));
      expect(canvas).toHaveAttribute('data-nodes', '0');
    } else {
      expect(await screen.findByRole('heading', { name: 'Health endpoint' })).toBeInTheDocument();
      expect(screen.getByTestId('native-intent-badge')).toHaveTextContent('Native');
    }
    await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());

    expect(skeletons(container)).toHaveLength(0);
    expect(screen.queryByTestId('intent-phase-breadcrumb-placeholder')).toBeNull();
    expect(screen.queryByTestId('intent-phase-breadcrumb')).toBeNull();
    expect(screen.queryByText(/Setting up workspace/)).toBeNull();
    expect(screen.queryByText('Execution progress')).toBeNull();
    expect(screen.queryByText('No stages resolved yet.')).toBeNull();
    // No workflow is asked for: the intent names none.
    expect(compiled).not.toHaveBeenCalled();
    expect(workflowGet).not.toHaveBeenCalled();
  });

  it('a draft goes to its compose page from Work', async () => {
    get.mockResolvedValue(nativeDetail('DRAFT'));
    renderSection('Work');
    expect(await screen.findByTestId('compose-page')).toBeInTheDocument();
  });

  it('a draft opens on Overview with the way back to composing', async () => {
    get.mockResolvedValue(nativeDetail('DRAFT'));
    const { container } = renderSection('Overview');
    expect(await screen.findByText('Draft — not started yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Continue composing' })).toHaveAttribute(
      'href',
      `${BASE}/compose`,
    );
    expect(skeletons(container)).toHaveLength(0);
    expect(screen.queryByText('Execution progress')).toBeNull();
  });

  it('a platform intent still waits for its workflow and lists its stages', async () => {
    get.mockResolvedValue(platformDetail('RUNNING'));
    const work = renderSection('Work');
    expect(await screen.findByTestId('intent-phase-breadcrumb-placeholder')).toBeInTheDocument();
    expect(screen.getByText(/Setting up workspace/)).toBeInTheDocument();
    expect(screen.queryByTestId('native-intent-badge')).toBeNull();
    expect(compiled).toHaveBeenCalled();
    work.unmount();

    clearIntentCache();
    renderSection('Overview');
    expect(await screen.findByText('Execution progress')).toBeInTheDocument();
    expect(screen.getByText('No stages resolved yet.')).toBeInTheDocument();
    expect(screen.queryByTestId('native-intent-badge')).toBeNull();
  });
});

describe('Work of a native intent', () => {
  it('shows the running agent with its last line of output, loaded from the pane without a stage', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    outputs.mockResolvedValue({
      outputs: [outputRow(1, 'Reading the repository\n'), outputRow(2, 'Drafting the plan\n')],
    });

    renderSection('Work');

    expect(await screen.findByText('Drafting the plan')).toBeInTheDocument();
    // The pill of the header says it, and so does the card.
    expect(screen.getAllByText('Running')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'View live output' })).toBeInTheDocument();
    expect(outputs).toHaveBeenCalledWith('p1', 'i1', { stageInstanceId: 'intent' });
  });

  it('says that the agent starts while nothing is printed yet', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    renderSection('Work');
    expect(await screen.findByText('Starting the agent…')).toBeInTheDocument();
  });

  it('opens the output of the run from the running card', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    outputs.mockResolvedValue({ outputs: [outputRow(1, 'Drafting the plan\n')] });
    renderSection('Work');

    await userEvent.click(await screen.findByRole('button', { name: 'View live output' }));

    const panel = within(screen.getByTestId('activity-panel'));
    expect(await panel.findByText('Drafting the plan')).toBeInTheDocument();
    // The card pins the pane it opens.
    expect(panel.getByRole('combobox')).toHaveTextContent(PANE);
  });

  it('shows the open question in the gate card, with a free-text answer', async () => {
    space.role = 'member';
    get.mockResolvedValue(waiting());

    renderSection('Work');

    expect(await screen.findByText('Which plan should this run?')).toBeInTheDocument();
    expect(screen.getByText(/five stages, from the request to working code/)).toBeInTheDocument();
    expect(screen.getByText('You can edit and submit answers.')).toBeInTheDocument();
    // The running card and the setup strip give way to the question.
    expect(screen.queryByText('Running')).toBeNull();
    expect(screen.queryByRole('button', { name: 'View live output' })).toBeNull();

    const submit = screen.getByRole('button', { name: 'Submit answer' });
    expect(submit).toBeDisabled();
    // The answer is the only field: a note to the agent is not offered.
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.queryByText('Add a note to the agent (optional)')).toBeNull();
    writeIntoAnswerDraft('the small plan');
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);

    await waitFor(() => expect(answerGate).toHaveBeenCalledTimes(1));
    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', 'native-question', {
      answer: { answers: [{ selectedOptions: [], freeText: 'the small plan' }] },
    });
  });

  it('shows the choices of a question and sends the one that was picked', async () => {
    get.mockResolvedValue(
      waiting([
        { label: 'poc', description: 'Five stages' },
        { label: 'full', description: 'Every stage' },
      ]),
    );

    renderSection('Work');

    await userEvent.click(await screen.findByText('full'));
    expect(screen.getByText(/Every stage/)).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Submit answer' });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);

    await waitFor(() => expect(answerGate).toHaveBeenCalledTimes(1));
    expect(answerGate.mock.calls[0][3]).toEqual({
      answer: { answers: [{ selectedOptions: [1] }] },
    });
  });

  it('keeps the question read-only for a viewer', async () => {
    space.role = 'viewer';
    get.mockResolvedValue(waiting());

    renderSection('Work');

    expect(await screen.findByText('Which plan should this run?')).toBeInTheDocument();
    expect(screen.getByText('You have read-only access to this stage.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
    expect(screen.getByRole('textbox')).toBeDisabled();
  });

  it('names who can act without a table of stages', async () => {
    get.mockResolvedValue(waiting());
    renderSection('Work');
    await screen.findByText('Which plan should this run?');

    await userEvent.click(screen.getByRole('button', { name: 'Who can act?' }));

    expect(
      await screen.findByText(
        'No roles are configured. Space Owners and Members can edit and decide.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Stage responsibilities')).toBeNull();
    // The table of a platform intent is asked without `actorAccess`.
    expect(getResponsibilities.mock.calls.every(([, selection]) => selection.actorAccess)).toBe(
      true,
    );
  });

  it('lets a member cancel, and does not offer to reshape stages', async () => {
    space.role = 'member';
    get.mockResolvedValue(waiting());
    renderSection('Work');
    await screen.findByText('Which plan should this run?');

    await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Cancel run' })).toBeEnabled();
    const reshape = screen.getByRole('menuitem', { name: /Reshape remaining stages/ });
    expect(reshape).toHaveAttribute('aria-disabled', 'true');
    expect(compiled).not.toHaveBeenCalled();
    expect(workflowGet).not.toHaveBeenCalled();
  });

  const openConfiguration = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Intent configuration' }));
    return within(await screen.findByRole('dialog', { name: 'Intent configuration' }));
  };

  it('describes its configuration without a scope or a selection of stages', async () => {
    get.mockResolvedValue(waiting());
    renderSection('Work');

    const dialog = await openConfiguration();

    expect(dialog.getByText('(Native)')).toBeInTheDocument();
    expect(dialog.getByText('Primary repository')).toBeInTheDocument();
    expect(dialog.getByText('acme/shop')).toBeInTheDocument();
    expect(dialog.getByText('model-x')).toBeInTheDocument();
    expect(dialog.queryByText('Scope')).toBeNull();
    expect(dialog.queryByText('Selected stages')).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Reshape' })).toBeNull();
  });

  it('still describes the scope and stages of a platform intent', async () => {
    get.mockResolvedValue(platformDetail('WAITING'));
    renderSection('Work');

    const dialog = await openConfiguration();

    expect(dialog.getByText('(aidlc-v2)')).toBeInTheDocument();
    expect(dialog.getByText('Scope')).toBeInTheDocument();
    expect(dialog.getByText('Selected stages')).toBeInTheDocument();
    expect(dialog.queryByText('Primary repository')).toBeNull();
  });

  it('reports a finished intent without a pull-request card', async () => {
    get.mockResolvedValue(nativeDetail('SUCCEEDED'));
    renderSection('Work');
    expect(await screen.findByText('Completed')).toBeInTheDocument();
    await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());
    expect(screen.queryByText('Pull request status unknown')).toBeNull();
    expect(screen.queryByRole('button', { name: /Check for pull requests/ })).toBeNull();
  });

  it('still reports the pull requests of a finished platform intent', async () => {
    get.mockResolvedValue(platformDetail('SUCCEEDED'));
    renderSection('Work');
    expect(await screen.findByText('Pull request status unknown')).toBeInTheDocument();
  });

  it('shows why a run failed, without an offer to restart a workflow', async () => {
    get.mockResolvedValue(nativeDetail('FAILED'));
    renderSection('Work');
    expect(await screen.findByText(/^Failed — /)).toBeInTheDocument();
    expect(screen.queryByText(/before the first stage/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps the recorded reason of a failure on the page, which no stage holds', async () => {
    get.mockResolvedValue(nativeDetail('FAILED'));
    renderSection('Work');
    await screen.findByText(/^Failed — /);

    await userEvent.click(screen.getByRole('button', { name: 'Technical details' }));

    expect(
      await screen.findByText('native_turn_timeout: The turn ran out of time'),
    ).toBeInTheDocument();
    expect(screen.getByText('native_turn_timeout')).toBeInTheDocument();
  });

  it('names no restart where it points a rejected credential to its settings', async () => {
    const rejected = <T extends { intent: Record<string, unknown> }>(detail: T): T => ({
      ...detail,
      intent: {
        ...detail.intent,
        credentialSource: 'space',
        failureReason: 'credential_invalid',
        failure: { code: 'credential_invalid', message: 'The credential was rejected' },
      },
    });
    get.mockResolvedValue(rejected(nativeDetail('FAILED')));
    const native = renderSection('Work');
    expect(await screen.findByText('Fix the agent credential')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Credential settings' })).toBeInTheDocument();
    native.unmount();

    clearIntentCache();
    get.mockResolvedValue(rejected(platformDetail('FAILED')));
    renderSection('Work');
    expect(
      await screen.findByText('Fix the agent credential before restarting'),
    ).toBeInTheDocument();
  });

  it('still offers a failed platform intent its restart', async () => {
    get.mockResolvedValue(platformDetail('FAILED'));
    renderSection('Work');
    expect(await screen.findByRole('button', { name: /Restart workflow/ })).toBeInTheDocument();
  });

  it('reports an intent that was never picked up, without an offer to restart', async () => {
    get.mockResolvedValue(neverPickedUp(nativeDetail('CREATED')));
    renderSection('Work');
    expect(
      await screen.findByText(/^Stalled before the run started — never picked up/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
  });

  it('still tells a platform intent that was never picked up to restart', async () => {
    get.mockResolvedValue(neverPickedUp(platformDetail('CREATED')));
    renderSection('Work');
    expect(
      await screen.findByText(/^Stalled before the first stage — never picked up/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Restart workflow/ })).toBeInTheDocument();
  });
});

describe('the output of a native intent in the activity panel', () => {
  const openAgentTab = async () => {
    const panel = within(await screen.findByTestId('activity-panel'));
    await userEvent.click(panel.getByRole('tab', { name: /Agent/ }));
    return panel;
  };

  it.each(['WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'] as Status[])(
    'loads what is stored when the tab opens on a %s intent',
    async (status) => {
      get.mockResolvedValue(status === 'WAITING' ? waiting() : nativeDetail(status));
      outputs.mockResolvedValue({ outputs: [outputRow(1, 'Wrote the health endpoint\n')] });
      renderSection('Work');
      await screen.findByRole('heading', { name: 'Health endpoint' });
      // Nothing is read before the tab is shown.
      expect(outputs).not.toHaveBeenCalled();

      const panel = await openAgentTab();

      expect(await panel.findByText('Wrote the health endpoint')).toBeInTheDocument();
      expect(outputs).toHaveBeenCalledWith('p1', 'i1', { stageInstanceId: 'intent' });
      expect(panel.getByRole('combobox')).toHaveTextContent(FOLLOWED_PANE);
      expect(panel.queryByText(/Workspace setup/i)).toBeNull();
    },
  );

  it('says that there is no output once a finished intent turns out to have none', async () => {
    get.mockResolvedValue(nativeDetail('FAILED'));
    renderSection('Work');
    await screen.findByText(/^Failed — /);

    const panel = await openAgentTab();

    expect(await panel.findByText('No agent output yet')).toBeInTheDocument();
    expect(panel.getByText('Output streams here while the agent runs')).toBeInTheDocument();
    expect(outputs).toHaveBeenCalledTimes(1);
    expect(panel.queryByText(/Waiting for output/)).toBeNull();
  });

  it('keeps the pane of a running intent open while nothing is printed', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    renderSection('Work');
    await screen.findByText('Starting the agent…');

    const panel = await openAgentTab();

    expect(await panel.findByText(/Waiting for output/)).toBeInTheDocument();
    expect(panel.getByRole('combobox')).toHaveTextContent(FOLLOWED_PANE);
  });

  it('offers no pane on a draft, which has run nothing', async () => {
    get.mockResolvedValue(nativeDetail('DRAFT'));
    renderSection('Work');
    await screen.findByTestId('compose-page');

    const panel = await openAgentTab();

    expect(await panel.findByText('No agent output yet')).toBeInTheDocument();
    expect(outputs).not.toHaveBeenCalled();
  });

  it('marks the tab while the intent runs, and not while it waits', async () => {
    const liveDot = () =>
      within(screen.getByTestId('activity-panel'))
        .getByRole('tab', { name: /Agent/ })
        .querySelector('.animate-ping');

    get.mockResolvedValue(nativeDetail('RUNNING'));
    const running = renderSection('Work');
    await screen.findByText('Starting the agent…');
    expect(liveDot()).not.toBeNull();
    running.unmount();

    clearIntentCache();
    get.mockResolvedValue(waiting());
    renderSection('Work');
    await screen.findByText('Which plan should this run?');
    expect(liveDot()).toBeNull();
  });

  it('does not read a pane for a platform intent that has no stage row', async () => {
    get.mockResolvedValue(platformDetail('FAILED'));
    renderSection('Work');
    await screen.findByText(/^Failed before the first stage — /);

    const panel = await openAgentTab();

    expect(await panel.findByText('No agent output yet')).toBeInTheDocument();
    expect(
      panel.getByText('Stage output streams here while the run is active'),
    ).toBeInTheDocument();
    expect(outputs).not.toHaveBeenCalled();
  });
});

describe('Overview of a native intent', () => {
  it('says that a running intent is working', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    renderSection('Overview');
    expect(await screen.findByText(/^Working · last activity/)).toBeInTheDocument();
  });

  it('points a waiting intent at its question on Work', async () => {
    get.mockResolvedValue(waiting());
    renderSection('Overview');
    expect(await screen.findByText('Questions need your answers')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Answer/ })).toHaveAttribute('href', SECTIONS.Review);
  });

  it('opens that question on a page of its own, which names no stage', async () => {
    space.role = 'member';
    get.mockResolvedValue(waiting());

    renderSection('Review');

    expect(await screen.findByRole('heading', { name: 'Question' })).toBeInTheDocument();
    expect(
      screen.getByText('The agent needs an answer before the run can continue.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/this stage can continue/)).toBeNull();
    expect(screen.getByText('Which plan should this run?')).toBeInTheDocument();
    expect(screen.queryByText('Add a note to the agent (optional)')).toBeNull();

    writeIntoAnswerDraft('the small plan');
    const submit = screen.getByRole('button', { name: 'Submit answer' });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);

    await waitFor(() => expect(answerGate).toHaveBeenCalledTimes(1));
    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', 'native-question', {
      answer: { answers: [{ selectedOptions: [], freeText: 'the small plan' }] },
    });
  });

  it('reports a failure without placing it at a stage or offering a restart', async () => {
    get.mockResolvedValue(nativeDetail('FAILED'));
    renderSection('Overview');
    expect(await screen.findByText(/^Failed — /)).toBeInTheDocument();
    expect(screen.queryByText(/before the first stage/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('still places the failure of a platform intent and offers its restart', async () => {
    get.mockResolvedValue(platformDetail('FAILED'));
    renderSection('Overview');
    expect(await screen.findByText(/^Failed before the first stage — /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Restart workflow/ })).toBeInTheDocument();
  });

  it('reports an intent that was never picked up without placing it before a stage', async () => {
    get.mockResolvedValue(neverPickedUp(nativeDetail('CREATED')));
    renderSection('Overview');
    expect(
      await screen.findByText(/^Stalled before the run started — never picked up/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
  });

  it('still places a platform intent that was never picked up before its first stage', async () => {
    get.mockResolvedValue(neverPickedUp(platformDetail('CREATED')));
    renderSection('Overview');
    expect(
      await screen.findByText(/^Stalled before the first stage — never picked up/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Restart workflow/ })).toBeInTheDocument();
  });

  it('reports a finished intent without a delivery to check', async () => {
    get.mockResolvedValue(nativeDetail('SUCCEEDED'));
    renderSection('Overview');
    expect(await screen.findByText(/^Completed in /)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check delivery' })).toBeNull();
  });

  it('still lets a finished platform intent check its delivery', async () => {
    get.mockResolvedValue(platformDetail('SUCCEEDED'));
    renderSection('Overview');
    expect(await screen.findByRole('button', { name: 'Check delivery' })).toBeInTheDocument();
  });

  it('reports a cancelled intent', async () => {
    get.mockResolvedValue(nativeDetail('CANCELLED'));
    renderSection('Overview');
    expect(await screen.findByText(/^Cancelled .* · nothing was delivered$/)).toBeInTheDocument();
  });

  const metric = {
    stageInstanceId: null,
    tokensInput: 1200,
    tokensOutput: 300,
    costUsd: 0.25,
    cli: 'claude',
    model: 'model-x',
    timestamp: ago(2 * MINUTE),
  };

  it('shows the usage of the run without a count of stages', async () => {
    get.mockResolvedValue(nativeDetail('SUCCEEDED', { metrics: [metric] }));
    renderSection('Overview');
    expect(await screen.findByText('Run cost and usage')).toBeInTheDocument();
    expect(screen.queryByText('Stages run')).toBeNull();
  });

  it('still counts the stages of a platform intent', async () => {
    get.mockResolvedValue(platformDetail('SUCCEEDED', { metrics: [metric] }));
    renderSection('Overview');
    expect(await screen.findByText('Run cost and usage')).toBeInTheDocument();
    expect(screen.getByText('Stages run')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// A native intent that runs: what the loop of the orchestrator writes for it.
// ---------------------------------------------------------------------------

// What the loop records when a run fails: the reason as the code, and what was
// recorded beside it as the message, or the code again when there is nothing.
const failedWith = <T extends { intent: Record<string, unknown> }>(
  detail: T,
  code: string,
  recorded?: string,
): T => ({
  ...detail,
  intent: {
    ...detail.intent,
    failure: { code, message: recorded ?? code },
    failureReason: recorded ? `${code}: ${recorded}` : code,
  },
});

const openTechnicalDetails = () =>
  userEvent.click(screen.getByRole('button', { name: 'Technical details' }));

// An element that holds exactly this text, with its line breaks.
const withExactText = (text: string) => (_content: string, element: Element | null) =>
  element?.textContent === text;

describe('why a native intent failed', () => {
  const PRINTED = 'npm error code E404\nnpm error 404 Not Found\nexit 1';
  const PAGES = ['Work', 'Overview'] as const;

  it.each(PAGES)(
    'says on %s that the install failed, and keeps what the script printed',
    async (section) => {
      get.mockResolvedValue(
        failedWith(nativeDetail('FAILED'), 'native_methodology_install_failed', PRINTED),
      );
      renderSection(section);

      expect(
        await screen.findByText(
          'Failed — The methodology could not be installed into the workspace.',
        ),
      ).toBeInTheDocument();
      // The recorded text is one action away, and not on the line.
      expect(screen.queryByText(/npm error/)).toBeNull();

      await openTechnicalDetails();

      const recorded = await screen.findByText(
        withExactText(`native_methodology_install_failed: ${PRINTED}`),
      );
      // Three lines stay three lines.
      expect(recorded).toHaveClass('whitespace-pre-wrap');
      expect(screen.getByRole('button', { name: 'Copy Error' })).toBeInTheDocument();
      expect(screen.getByText('native_methodology_install_failed')).toBeInTheDocument();
    },
  );

  it.each(PAGES)(
    'reads a reason it shares with a platform stage without a stage, on %s',
    async (section) => {
      get.mockResolvedValue(failedWith(nativeDetail('FAILED'), 'cli_nonzero_exit', 'exit code 1'));
      const native = renderSection(section);
      expect(
        await screen.findByText('Failed — The agent exited with an error before it finished.'),
      ).toBeInTheDocument();
      expect(screen.queryByText(/stage/i)).toBeNull();
      native.unmount();

      clearIntentCache();
      get.mockResolvedValue(
        failedWith(platformDetail('FAILED'), 'cli_nonzero_exit', 'exit code 1'),
      );
      renderSection(section);
      expect(
        await screen.findByText(
          'Failed before the first stage — The agent exited with an error before finishing the stage.',
        ),
      ).toBeInTheDocument();
    },
  );

  it.each(PAGES)(
    'falls back to the general sentence for a reason it does not know, with the reason one action away, on %s',
    async (section) => {
      get.mockResolvedValue(
        failedWith(nativeDetail('FAILED'), 'native_brand_new', 'something odd'),
      );
      renderSection(section);

      expect(
        await screen.findByText('Failed — The run stopped because of an internal error.'),
      ).toBeInTheDocument();

      await openTechnicalDetails();

      expect(await screen.findByText('native_brand_new: something odd')).toBeInTheDocument();
      expect(screen.getByText('native_brand_new')).toBeInTheDocument();
    },
  );

  it.each(PAGES)(
    'shows the reason alone on %s when nothing was recorded beside it',
    async (section) => {
      get.mockResolvedValue(failedWith(nativeDetail('FAILED'), 'native_storage_unavailable'));
      renderSection(section);

      expect(
        await screen.findByText(
          'Failed — The agent runtime has no workspace storage for native intents.',
        ),
      ).toBeInTheDocument();

      await openTechnicalDetails();

      expect(await screen.findByText('native_storage_unavailable')).toBeInTheDocument();
      expect(screen.getByText('Code')).toBeInTheDocument();
      // The reason is not repeated as its own detail.
      expect(screen.queryByText('Error')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Copy Error' })).toBeNull();
    },
  );

  it.each(PAGES)(
    'does not repeat on %s a record that says what the sentence says',
    async (section) => {
      get.mockResolvedValue(
        failedWith(
          nativeDetail('FAILED'),
          'native_turn_timeout',
          'The agent did not finish its work within the time allowed.',
        ),
      );
      renderSection(section);
      expect(
        await screen.findByText(
          'Failed — The agent did not finish its work within the time allowed.',
        ),
      ).toBeInTheDocument();

      await openTechnicalDetails();

      expect(await screen.findByText('native_turn_timeout')).toBeInTheDocument();
      expect(screen.queryByText('Error')).toBeNull();
    },
  );

  it.each(PAGES)('leaves the failure of a platform intent as it was, on %s', async (section) => {
    get.mockResolvedValue(
      failedWith(platformDetail('FAILED'), 'native_methodology_install_failed', PRINTED),
    );
    renderSection(section);

    // A platform intent does not read the reasons of a native run.
    expect(
      await screen.findByText(
        'Failed before the first stage — The run stopped because of an internal error.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Technical details' })).toBeNull();
  });
});

describe('Cancel while a native intent runs', () => {
  const STOPS_THE_AGENT =
    'The running agent will be stopped and "Health endpoint" will end as cancelled. What the agent wrote stays in the workspace and is not delivered.';
  const openActions = async () => {
    await screen.findByRole('heading', { name: 'Health endpoint' });
    await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));
    return screen.findByRole('menuitem', { name: /Cancel run/ });
  };

  it.each(['Work', 'Overview'] as const)(
    'stops the running agent from %s after a confirmation that says what happens',
    async (section) => {
      space.role = 'member';
      get.mockResolvedValue(nativeDetail('RUNNING'));
      renderSection(section);

      const item = await openActions();
      expect(item).not.toHaveAttribute('aria-disabled');
      expect(item).not.toHaveTextContent('The engine still reports this run as running.');
      await userEvent.click(item);

      const dialog = within(await screen.findByRole('alertdialog'));
      expect(dialog.getByText('Cancel this run?')).toBeInTheDocument();
      expect(dialog.getByText(STOPS_THE_AGENT)).toBeInTheDocument();
      expect(cancel).not.toHaveBeenCalled();
      await userEvent.click(dialog.getByRole('button', { name: 'Cancel run' }));

      await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      expect(cancel).toHaveBeenCalledWith('p1', 'i1');
    },
  );

  it.each(['Work', 'Overview'] as const)(
    'still refuses a running platform intent on %s, with the reason',
    async (section) => {
      space.role = 'member';
      // A stage that runs, so the page is past its setup.
      get.mockResolvedValue(platformDetail('RUNNING'));
      renderSection(section);

      const item = await openActions();
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent('The engine still reports this run as running.');
      await userEvent.click(item);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(cancel).not.toHaveBeenCalled();
    },
  );

  it('keeps the confirmation of a native intent that waits, where no agent runs', async () => {
    space.role = 'member';
    get.mockResolvedValue(waiting());
    renderSection('Work');

    await userEvent.click(await openActions());

    const dialog = within(await screen.findByRole('alertdialog'));
    expect(
      dialog.getByText(
        '"Health endpoint" will stop and its pending questions will be retired. History and documents are preserved.',
      ),
    ).toBeInTheDocument();
    expect(dialog.queryByText(STOPS_THE_AGENT)).toBeNull();
  });

  it('offers a viewer no Cancel on a running native intent', async () => {
    space.role = 'viewer';
    get.mockResolvedValue(nativeDetail('RUNNING'));
    renderSection('Work');
    await screen.findByRole('heading', { name: 'Health endpoint' });

    await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));

    expect(await screen.findByRole('menuitem', { name: 'Intent configuration' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /Cancel run/ })).toBeNull();
  });
});

// An event of the run, which names no stage.
const runEvent = (
  eventId: string,
  type: string,
  summary: string,
  minutesAgo: number,
  actor = 'orchestrator',
) => ({
  eventId,
  type,
  stageInstanceId: null,
  unitSlug: null,
  sectionIndex: null,
  actor,
  summary,
  timestamp: ago(minutesAgo * MINUTE),
});

// The texts the backend writes; the page shows them as they are.
const PREPARING = 'Preparing the workspace (2 repositories)…';
const INSTALLED = 'AI-DLC 2.11.5 installed from awslabs/aidlc-workflows at 30d674ed';

describe('Work while the workspace of a native intent is prepared', () => {
  // The box of the running card: the status, its line and the way to the output.
  const runningCard = async () =>
    within(
      (await screen.findByRole('button', { name: 'View live output' }))
        .parentElement as HTMLElement,
    );
  const preparing = (events: ReturnType<typeof runEvent>[] = []) =>
    nativeDetail('CREATED', { events });

  it('shows the running card before the first event arrives', async () => {
    get.mockResolvedValue(preparing());
    renderSection('Work');

    const card = await runningCard();
    expect(card.getByText('Preparing the workspace…')).toBeInTheDocument();
    // The card uses the word of the header's pill, and does not say that an agent runs.
    expect(card.getByText('Starting')).toBeInTheDocument();
    expect(screen.getByText(/^Starting · /)).toBeInTheDocument();
    expect(screen.queryByText('Running')).toBeNull();
    expect(screen.queryByText('Starting the agent…')).toBeNull();
    expect(screen.queryByText(/Setting up workspace/)).toBeNull();
  });

  it('shows it for an intent that was started a moment ago and is not claimed yet', async () => {
    const detail = preparing();
    get.mockResolvedValue({
      ...detail,
      intent: {
        ...detail.intent,
        createdAt: ago(MINUTE / 2),
        updatedAt: ago(MINUTE / 2),
        orchestratorStartedAt: null,
      },
    });
    renderSection('Work');
    expect((await runningCard()).getByText('Preparing the workspace…')).toBeInTheDocument();
  });

  it('quotes the event that says the workspace is being prepared', async () => {
    get.mockResolvedValue(preparing([runEvent('w1', 'v2.workspace.initializing', PREPARING, 1)]));
    renderSection('Work');
    expect((await runningCard()).getByText(PREPARING)).toBeInTheDocument();
    expect(screen.queryByText('Preparing the workspace…')).toBeNull();
  });

  it('quotes the newest step of the preparation, and no other event', async () => {
    get.mockResolvedValue(
      preparing([
        runEvent('w1', 'v2.workspace.initializing', PREPARING, 3),
        runEvent('w2', 'v2.workspace.initialized', 'Workspace prepared', 2),
        runEvent('w3', 'v2.native.installed', INSTALLED, 1),
        runEvent('n1', 'progress', 'A note that is no step of the preparation', 0.5),
      ]),
    );
    renderSection('Work');

    const card = await runningCard();
    expect(card.getByText(INSTALLED)).toBeInTheDocument();
    expect(card.queryByText('Workspace prepared')).toBeNull();
    expect(card.queryByText(/no step of the preparation/)).toBeNull();
  });

  it('opens the pane of the output from the card', async () => {
    get.mockResolvedValue(preparing());
    renderSection('Work');

    await userEvent.click(await screen.findByRole('button', { name: 'View live output' }));

    const panel = within(screen.getByTestId('activity-panel'));
    expect(await panel.findByText(/Waiting for output/)).toBeInTheDocument();
    expect(panel.getByRole('combobox')).toHaveTextContent(PANE);
  });

  it('goes back to the output of the agent once the intent runs', async () => {
    get.mockResolvedValue(
      nativeDetail('RUNNING', { events: [runEvent('w3', 'v2.native.installed', INSTALLED, 1)] }),
    );
    renderSection('Work');

    const card = await runningCard();
    expect(card.getByText('Starting the agent…')).toBeInTheDocument();
    expect(card.getByText('Running')).toBeInTheDocument();
    expect(card.queryByText(INSTALLED)).toBeNull();
  });

  it('does not quote what an earlier run printed while the workspace is prepared', async () => {
    get.mockResolvedValue(preparing());
    outputs.mockResolvedValue({ outputs: [outputRow(1, 'Drafting the plan\n')] });
    renderSection('Work');
    await runningCard();
    // The Agent tab loads the stored output; the card stays with the preparation.
    const panel = within(screen.getByTestId('activity-panel'));
    await userEvent.click(panel.getByRole('tab', { name: /Agent/ }));
    expect(await panel.findByText('Drafting the plan')).toBeInTheDocument();

    const card = await runningCard();
    expect(card.getByText('Preparing the workspace…')).toBeInTheDocument();
    expect(card.queryByText('Drafting the plan')).toBeNull();
  });

  it('shows no card for a platform intent that is starting', async () => {
    get.mockResolvedValue(platformDetail('CREATED'));
    renderSection('Work');
    await screen.findByRole('heading', { name: 'Health endpoint' });
    await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'View live output' })).toBeNull();
    expect(screen.queryByText('Preparing the workspace…')).toBeNull();
  });

  it('keeps the card away from an intent that was never picked up', async () => {
    get.mockResolvedValue(neverPickedUp(preparing()));
    renderSection('Work');
    expect(
      await screen.findByText(/^Stalled before the run started — never picked up/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View live output' })).toBeNull();
    expect(screen.queryByText('Preparing the workspace…')).toBeNull();
  });

  it('keeps the card away from an intent that stalled while its workspace was prepared', async () => {
    const detail = preparing([runEvent('w1', 'v2.workspace.initializing', PREPARING, 200)]);
    get.mockResolvedValue({
      ...detail,
      intent: {
        ...detail.intent,
        createdAt: ago(201 * MINUTE),
        updatedAt: ago(200 * MINUTE),
        orchestratorStartedAt: ago(200 * MINUTE),
      },
    });
    renderSection('Work');
    expect(
      await screen.findByText(/^Stalled while preparing the workspace — no activity for/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View live output' })).toBeNull();
  });
});

describe('the timeline of a native intent', () => {
  // The dot in front of an entry of the timeline.
  const dotOf = (entry: HTMLElement) =>
    entry.closest('.flex.gap-3.py-2')?.querySelector('.h-2.w-2.rounded-full') as HTMLElement;
  const WORKSPACE_DOT = 'bg-phase-inception';
  const WAITING_DOT = 'bg-agent-waiting';
  const NEUTRAL_DOT = 'bg-muted-foreground';

  it('shows the install with the colour of the workspace, and what was installed', async () => {
    get.mockResolvedValue(
      nativeDetail('RUNNING', {
        events: [
          runEvent('w1', 'v2.workspace.initializing', PREPARING, 3),
          runEvent('w2', 'v2.workspace.initialized', 'Workspace prepared', 2),
          runEvent('w3', 'v2.native.installed', INSTALLED, 1),
        ],
      }),
    );
    renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));

    const installed = await panel.findByText('Methodology installed');
    expect(dotOf(installed)).toHaveClass(WORKSPACE_DOT);
    // The version and the commit are the backend's words, shown as they are.
    expect(panel.getByText(INSTALLED)).toBeInTheDocument();
    // The same colour as the event that says the workspace is ready.
    expect(dotOf(panel.getByText('Workspace ready'))).toHaveClass(WORKSPACE_DOT);
    expect(panel.queryByText(/^Native: /)).toBeNull();
  });

  it('shows a run that needs a member with the colour of a question that waits', async () => {
    get.mockResolvedValue(
      nativeDetail('WAITING', {
        events: [
          runEvent('q1', 'v2.question.asked', 'The agent asked: Which plan should this run?', 3),
          runEvent(
            'a1',
            'v2.native.attention',
            'The run needs a member: the agent stopped without a question',
            1,
          ),
        ],
      }),
    );
    renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));

    const attention = await panel.findByText('The run needs attention');
    expect(dotOf(attention)).toHaveClass(WAITING_DOT);
    expect(
      panel.getByText('The run needs a member: the agent stopped without a question'),
    ).toBeInTheDocument();
    expect(dotOf(panel.getByText('Agent asked 1 question'))).toHaveClass(WAITING_DOT);
    // It is listed with the questions, which is where a member looks for what waits.
    await userEvent.click(panel.getByRole('radio', { name: 'Questions' }));
    expect(panel.getByText('The run needs attention')).toBeInTheDocument();
  });

  it('reads the failure on the timeline without a stage, and as before for a platform intent', async () => {
    const failed = [runEvent('f1', 'v2.execution.failed', 'cli_nonzero_exit: exit code 1', 1)];
    get.mockResolvedValue(nativeDetail('FAILED', { events: failed }));
    const native = renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));
    expect(await panel.findByText('Run failed')).toBeInTheDocument();
    expect(
      panel.getByText('The agent exited with an error before it finished.'),
    ).toBeInTheDocument();
    native.unmount();

    clearIntentCache();
    get.mockResolvedValue(platformDetail('FAILED', { events: failed }));
    renderSection('Work');
    const platformPanel = within(await screen.findByTestId('activity-panel'));
    expect(
      await platformPanel.findByText('The agent exited with an error before finishing the stage.'),
    ).toBeInTheDocument();
  });

  it('shows a cancelled run with the neutral dot, which is neither success nor failure', async () => {
    get.mockResolvedValue(
      nativeDetail('CANCELLED', {
        events: [runEvent('c1', 'v2.execution.cancelled', 'Run cancelled', 1, 'alex@example.test')],
      }),
    );
    renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));

    expect(dotOf(await panel.findByText('Run cancelled by you'))).toHaveClass(NEUTRAL_DOT);
  });
});

describe('a native intent whose agent works for a long time', () => {
  // A run that writes nothing a page reads but the row of the intent, which
  // the loop touches while the agent works: no event, no stage and no output.
  const quiet = (touchedMinutesAgo: number) => {
    const detail = nativeDetail('RUNNING', { events: [] });
    return {
      ...detail,
      intent: {
        ...detail.intent,
        createdAt: ago(120 * MINUTE),
        orchestratorStartedAt: ago(119 * MINUTE),
        updatedAt: ago(touchedMinutesAgo * MINUTE),
      },
    };
  };

  it('is running on Work and on Overview while its row was touched five minutes ago', async () => {
    get.mockResolvedValue(quiet(5));
    const work = renderSection('Work');
    expect(await screen.findByText('Starting the agent…')).toBeInTheDocument();
    expect(screen.getAllByText('Running')).toHaveLength(2);
    expect(screen.queryByText(/Stalled/)).toBeNull();
    work.unmount();

    clearIntentCache();
    renderSection('Overview');
    expect(await screen.findByText(/^Working · last activity 5 min ago/)).toBeInTheDocument();
    expect(screen.queryByText(/Stalled/)).toBeNull();
  });

  it('is stalled on Work and on Overview once its row was last touched forty minutes ago', async () => {
    get.mockResolvedValue(quiet(40));
    const work = renderSection('Work');
    expect(await screen.findByText('Stalled · no activity for 40 min')).toBeInTheDocument();
    expect(screen.queryByText('Running')).toBeNull();
    // A stalled run does not look live.
    expect(screen.queryByRole('button', { name: 'View live output' })).toBeNull();
    work.unmount();

    clearIntentCache();
    renderSection('Overview');
    expect(await screen.findByText('Stalled — no activity for 40 min')).toBeInTheDocument();
    expect(screen.getByText('Stalled · no activity for 40 min')).toBeInTheDocument();
  });
});
