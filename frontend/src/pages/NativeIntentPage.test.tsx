import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import { Array as YArray, type Doc as YDoc } from 'yjs';

// A native intent on its page: Work, Overview, Graph and the activity panel,
// in every state, through the real IntentProvider. A native intent has no
// workflow. Its plan and its stage rows are what its run reported, and it has
// neither before a turn reported them: most details below are of such an
// intent, and the last part of the file gives it a plan and rows. The details
// have the shape the real handlers answer with; the tests that say "platform"
// put the same state on an intent with a workflow, to show that only the
// native intent is treated differently.

const yjsDocs = vi.hoisted(() => new Map<string, unknown>());
const space = vi.hoisted(() => ({
  role: 'owner' as 'owner' | 'member' | 'viewer',
}));
// The handler the provider gives to the channel of the intent, so a test can
// deliver an event as the channel would.
const channel = vi.hoisted(() => ({
  deliver: null as ((event: Record<string, unknown>) => void) | null,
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
vi.mock('@/hooks/useIntentEvents', () => ({
  useIntentEvents: (
    _projectId: string,
    _intentId: string,
    onEvent: (event: Record<string, unknown>) => void,
  ) => {
    channel.deliver = onEvent;
  },
}));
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
// The files of an answer: what the card of a gate reads, stores and takes away.
const gateAttachments = vi.fn();
const attachmentUploadUrls = vi.fn();
const deleteAttachment = vi.fn();
const attachmentDownload = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    get: (...a: unknown[]) => get(...a),
    outputs: (...a: unknown[]) => outputs(...a),
    graph: (...a: unknown[]) => graph(...a),
    start: (...a: unknown[]) => start(...a),
    answerGate: (...a: unknown[]) => answerGate(...a),
    cancel: (...a: unknown[]) => cancel(...a),
    gateAttachments: (...a: unknown[]) => gateAttachments(...a),
    attachmentUploadUrls: (...a: unknown[]) => attachmentUploadUrls(...a),
    deleteAttachment: (...a: unknown[]) => deleteAttachment(...a),
    attachmentDownload: (...a: unknown[]) => attachmentDownload(...a),
  },
}));
// The transfer of a file to its store, which no test makes.
const uploadAttachment = vi.fn();
vi.mock('@/services/attachment-upload', () => ({
  uploadAttachment: (...a: unknown[]) => uploadAttachment(...a),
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
import { ApiError } from '@/services/api';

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

// What the intents Lambda answers for a native intent past its draft, while
// it has no plan: `plan` is null, and it has no stage rows.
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
    plan: null,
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

// The same state on a platform intent whose workflow has not answered yet. Its
// detail has no `plan`: its plan is its compiled workflow.
function platformDetail(status: Status, detailOver: Record<string, unknown> = {}) {
  const { plan: _plan, ...native } = nativeDetail(status, detailOver);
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
// The draft holds the text of each question by the position of the question.
const answerDraft = () => {
  const draft = [...yjsDocs.entries()].find(([id]) => id.includes('native-question'));
  expect(draft).toBeDefined();
  return draft![1] as YDoc;
};
const writeIntoAnswerDraft = (text: string, question = 0) => {
  const draft = answerDraft();
  act(() => {
    draft.getText(`freeText:${question}`).insert(0, text);
  });
};
// The choices of a question in the draft, as the editor of another member
// writes them: the positions of the options, replaced as a whole.
const pickInAnswerDraft = (question: number, picked: number[]) => {
  const draft = answerDraft();
  act(() => {
    const choices = new YArray<number>();
    choices.insert(0, picked);
    draft.getMap('selections').set(String(question), choices);
  });
};

type GateQuestion = {
  text: string;
  type: 'single' | 'multi';
  options: { label: string; description?: string }[];
};

// What the agent said when it asked, apart from its questions: Markdown with
// a heading and a table, as the summary of a finished stage has.
const AGENT_MESSAGE = [
  '## Requirements are drafted',
  '',
  'I read the request and the repository. Three points are open.',
  '',
  '| Area | Finding |',
  '| --- | --- |',
  '| Endpoint | No health route exists |',
  '| Tests | The suite runs with `npm test` |',
].join('\n');

const THREE_QUESTIONS: GateQuestion[] = [
  {
    text: 'Which path should the endpoint have?',
    type: 'single',
    options: [
      { label: '/health', description: 'The short form' },
      { label: '/healthz', description: 'As the probes of the cluster name it' },
      { label: '/status' },
    ],
  },
  {
    text: 'Which parts should it check?',
    type: 'multi',
    options: [{ label: 'Database' }, { label: 'Cache' }, { label: 'Queue' }],
  },
  {
    text: 'Who may call it?',
    type: 'single',
    options: [
      { label: 'Everyone', description: 'No sign-in' },
      { label: 'Signed-in users', description: 'With the session of the shop' },
    ],
  },
];

// The gate of a turn that reported its questions apart from its message.
const structuredGate = (questions: GateQuestion[], message?: string) => ({
  ...nativeGate(),
  prompt: questions[0].text,
  questions: JSON.stringify(questions),
  ...(message === undefined ? {} : { message }),
});

const waitingAt = (gate: ReturnType<typeof nativeGate>) =>
  nativeDetail('WAITING', { gates: [gate] }, 'native-question');

// The block of the agent's message, and the questions below it, on the page.
const messageBlocks = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="gate-message"]'),
];
const questionBlocks = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="structured-question"]'),
];
// The choices of one question as a member reads them, top to bottom. A choice
// with a description reads "label — description".
const choicesOf = (block: HTMLElement) =>
  [...block.querySelectorAll('input[type="radio"], input[type="checkbox"]')].map((input) =>
    (input.closest('label')?.textContent ?? '').split('—')[0].trim(),
  );
const isAbove = (upper: Element, lower: Element) =>
  Boolean(upper.compareDocumentPosition(lower) & Node.DOCUMENT_POSITION_FOLLOWING);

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
  channel.deliver = null;
  get.mockReset();
  outputs.mockReset().mockResolvedValue({ outputs: [] });
  graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
  start.mockReset();
  answerGate.mockReset().mockResolvedValue({});
  cancel.mockReset().mockResolvedValue({});
  gateAttachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
  attachmentUploadUrls.mockReset();
  deleteAttachment.mockReset().mockResolvedValue({});
  attachmentDownload.mockReset().mockResolvedValue({ url: 'https://files.example.test/file' });
  uploadAttachment.mockReset().mockResolvedValue(undefined);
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
    // The message is the text of the question: no block of its own above it.
    expect(messageBlocks()).toHaveLength(0);
    expect(questionBlocks()).toHaveLength(1);
    expect(choicesOf(questionBlocks()[0])).toEqual(['Other (free text)']);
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
    expect(screen.queryByRole('menuitem', { name: /Reshape remaining stages/ })).toBeNull();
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

  it('points a rejected credential to its settings before the run is resumed', async () => {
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
    expect(await screen.findByText('Fix the agent credential before resuming')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Credential settings' })).toBeInTheDocument();
    // The notice says what comes after the fix, and the line above it offers that.
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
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

  it('still tells a platform intent that was never picked up to restart', async () => {
    get.mockResolvedValue(neverPickedUp(platformDetail('CREATED')));
    renderSection('Work');
    expect(
      await screen.findByText(/^Stalled before the first stage — never picked up/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Restart workflow/ })).toBeInTheDocument();
  });
});

// A turn that reports its questions apart from its message: the gate holds
// the message beside the questions, each question with its choices.
describe('the questions of a native turn, apart from its message', () => {
  const submitAll = () => screen.getByRole('button', { name: 'Submit all answers' });
  const sentAnswer = async () => {
    await waitFor(() => expect(answerGate).toHaveBeenCalledTimes(1));
    expect(answerGate.mock.calls[0].slice(0, 3)).toEqual(['p1', 'i1', 'native-question']);
    return answerGate.mock.calls[0][3];
  };

  it('shows the message once, above the questions with their choices, and sends one answer for each', async () => {
    space.role = 'member';
    get.mockResolvedValue(waitingAt(structuredGate(THREE_QUESTIONS, AGENT_MESSAGE)));

    renderSection('Work');

    expect(
      await screen.findByRole('heading', { name: 'Requirements are drafted' }),
    ).toBeInTheDocument();
    const [message, ...noOther] = messageBlocks();
    expect(noOther).toHaveLength(0);
    // Markdown, with its table.
    const table = within(message).getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Finding' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: 'No health route exists' })).toBeInTheDocument();
    expect(message).not.toHaveTextContent('| Area |');

    // One card: the message, then the questions, then the bar that submits.
    const blocks = questionBlocks();
    expect(blocks).toHaveLength(3);
    const card = message.closest('[data-slot="question-editor"]');
    expect(card).not.toBeNull();
    expect(blocks.every((block) => card!.contains(block))).toBe(true);
    expect(isAbove(message, blocks[0])).toBe(true);
    expect(
      isAbove(blocks[2], card!.querySelector('[data-slot="question-editor-submit-bar"]')!),
    ).toBe(true);

    expect(within(blocks[0]).getByText('Which path should the endpoint have?')).toBeInTheDocument();
    expect(choicesOf(blocks[0])).toEqual(['/health', '/healthz', '/status', 'Other (free text)']);
    expect(within(blocks[0]).getByText(/As the probes of the cluster name it/)).toBeInTheDocument();
    expect(within(blocks[1]).getByText('Which parts should it check?')).toBeInTheDocument();
    expect(choicesOf(blocks[1])).toEqual(['Database', 'Cache', 'Queue', 'Other (free text)']);
    expect(within(blocks[2]).getByText('Who may call it?')).toBeInTheDocument();
    expect(choicesOf(blocks[2])).toEqual(['Everyone', 'Signed-in users', 'Other (free text)']);
    // The message stands once on the page: no question repeats it.
    expect(screen.getAllByText(/Three points are open/)).toHaveLength(1);

    expect(screen.getByText('0 of 3 answered')).toBeInTheDocument();
    expect(submitAll()).toBeDisabled();
    await userEvent.click(within(blocks[0]).getByText('/healthz'));
    expect(await screen.findByText('1 of 3 answered')).toBeInTheDocument();
    expect(submitAll()).toBeDisabled();
    await userEvent.click(within(blocks[1]).getByText('Database'));
    expect(await screen.findByText('2 of 3 answered')).toBeInTheDocument();
    expect(submitAll()).toBeDisabled();
    await userEvent.click(within(blocks[2]).getByText('Signed-in users'));
    expect(await screen.findByText('3 of 3 answered')).toBeInTheDocument();
    await waitFor(() => expect(submitAll()).toBeEnabled());
    await userEvent.click(submitAll());

    expect(await sentAnswer()).toEqual({
      answer: {
        answers: [{ selectedOptions: [1] }, { selectedOptions: [0] }, { selectedOptions: [1] }],
      },
    });
  });

  it('still shows the question of a platform intent without a block for a message', async () => {
    // A platform agent has no message apart from its question: what it says is
    // the text of the question, title and body, as a checkpoint writes it.
    get.mockResolvedValue(
      platformDetail('WAITING', {
        gates: [
          {
            ...nativeGate(),
            humanTaskId: 'platform-question',
            questions: JSON.stringify([
              {
                text: 'Requirements are drafted\n\nDo you approve the summary?',
                type: 'single',
                options: [{ label: 'Approve' }, { label: 'Revise' }],
              },
            ]),
          },
        ],
      }),
    );

    renderSection('Work');

    expect(await screen.findByText('Requirements are drafted')).toBeInTheDocument();
    expect(screen.getByText('Do you approve the summary?')).toBeInTheDocument();
    expect(questionBlocks()).toHaveLength(1);
    expect(choicesOf(questionBlocks()[0])).toEqual(['Approve', 'Revise', 'Other (free text)']);
    expect(messageBlocks()).toHaveLength(0);
  });

  it('sends every choice of a question that allows several', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([THREE_QUESTIONS[1]], AGENT_MESSAGE)));

    renderSection('Work');

    expect(await screen.findByText('Select all that apply')).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(4);
    await userEvent.click(screen.getByText('Database'));
    await userEvent.click(screen.getByText('Queue'));
    expect(screen.getByRole('checkbox', { name: 'Database' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Cache' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Queue' })).toBeChecked();
    const submit = screen.getByRole('button', { name: 'Submit answer' });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);

    expect(await sentAnswer()).toEqual({ answer: { answers: [{ selectedOptions: [0, 2] }] } });
  });

  it('opens a field under "Request Changes" of an approval, and adds no row of its own', async () => {
    get.mockResolvedValue(
      waitingAt(
        structuredGate(
          [
            {
              text: 'Do you approve the requirements?',
              type: 'single',
              options: [
                { label: 'Approve', description: 'Continue to Code Generation' },
                { label: 'Request Changes', description: 'Provide revision feedback' },
              ],
            },
          ],
          AGENT_MESSAGE,
        ),
      ),
    );

    renderSection('Work');

    expect(await screen.findByText('Do you approve the requirements?')).toBeInTheDocument();
    expect(choicesOf(questionBlocks()[0])).toEqual(['Approve', 'Request Changes']);
    expect(screen.getByText(/Continue to Code Generation/)).toBeInTheDocument();
    expect(screen.getByText(/Provide revision feedback/)).toBeInTheDocument();
    // The choice that takes a text is the agent's: the editor adds none. The
    // one field before a choice is picked is that of a comment (D185).
    expect(screen.queryByText('Other (free text)')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getByRole('textbox')).toHaveAttribute(
      'placeholder',
      'Add a comment (optional)...',
    );

    await userEvent.click(screen.getByText('Request Changes'));
    const field = await screen.findByRole('textbox', {
      name: 'Answer for: Do you approve the requirements?',
    });
    expect(screen.getAllByRole('textbox')).toEqual([field]);
    expect(field).toHaveAttribute('placeholder', 'Describe what needs to change...');
    // Under the choice it belongs to, inside the question.
    expect(questionBlocks()[0]).toContainElement(field);
    expect(isAbove(screen.getByRole('radio', { name: /Request Changes/ }), field)).toBe(true);
    writeIntoAnswerDraft('Name the route /healthz');
    await waitFor(() => expect(field).toHaveValue('Name the route /healthz'));
    await userEvent.click(screen.getByRole('button', { name: 'Submit answer' }));

    expect(await sentAnswer()).toEqual({
      answer: { answers: [{ selectedOptions: [1], freeText: 'Name the route /healthz' }] },
    });
  });

  it('takes a text for a question without choices, beside questions with choices', async () => {
    get.mockResolvedValue(
      waitingAt(
        structuredGate(
          [
            THREE_QUESTIONS[0],
            { text: 'What should the answer of the endpoint say?', type: 'single', options: [] },
            THREE_QUESTIONS[2],
          ],
          AGENT_MESSAGE,
        ),
      ),
    );

    renderSection('Work');

    await screen.findByText('What should the answer of the endpoint say?');
    const blocks = questionBlocks();
    expect(choicesOf(blocks[1])).toEqual(['Other (free text)']);
    expect(within(blocks[1]).getByRole('textbox')).toBeEnabled();

    await userEvent.click(within(blocks[0]).getByText('/health'));
    writeIntoAnswerDraft('The version and the time', 1);
    await userEvent.click(within(blocks[2]).getByText('Everyone'));
    await waitFor(() => expect(submitAll()).toBeEnabled());
    await userEvent.click(submitAll());

    expect(await sentAnswer()).toEqual({
      answer: {
        answers: [
          { selectedOptions: [0] },
          { selectedOptions: [], freeText: 'The version and the time' },
          { selectedOptions: [0] },
        ],
      },
    });
  });

  it('offers "Other (free text)" beside choices, and sends its text without a choice', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([THREE_QUESTIONS[2]], AGENT_MESSAGE)));

    renderSection('Work');

    // A choice first, then the other answer: the choice does not stay.
    await userEvent.click(await screen.findByText('Everyone'));
    expect(screen.getByRole('radio', { name: /Everyone/ })).toBeChecked();
    await userEvent.click(screen.getByText('Other (free text)'));
    expect(screen.getByRole('radio', { name: /Everyone/ })).not.toBeChecked();
    writeIntoAnswerDraft('Only the gateway');
    const submit = screen.getByRole('button', { name: 'Submit answer' });
    await waitFor(() => expect(submit).toBeEnabled());
    expect(screen.getByRole('radio', { name: 'Other (free text)' })).toBeChecked();
    await userEvent.click(submit);

    expect(await sentAnswer()).toEqual({
      answer: { answers: [{ selectedOptions: [], freeText: 'Only the gateway' }] },
    });
  });

  // A run describes its choices in its own words. One that only mentions
  // "other" is a choice like the rest: the row for the member's own words
  // stays, and a pick of that choice opens no field.
  const SHARED_TABLE: GateQuestion = {
    text: 'Where do the limits live?',
    type: 'single',
    options: [
      { label: 'A', description: 'A table of its own' },
      { label: 'B', description: 'Share the table with the other services' },
    ],
  };

  it('keeps "Other (free text)" beside a choice whose description only mentions other things', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([SHARED_TABLE], AGENT_MESSAGE)));

    renderSection('Work');

    await userEvent.click(await screen.findByRole('radio', { name: /Share the table/ }));
    expect(choicesOf(questionBlocks()[0])).toEqual(['A', 'B', 'Other (free text)']);
    // The pick is the answer: no field opens below it for a text that would
    // be sent as that choice.
    expect(screen.queryByRole('textbox', { name: /Answer for/ })).not.toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Submit answer' });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);
    expect(await sentAnswer()).toEqual({ answer: { answers: [{ selectedOptions: [1] }] } });
  });

  it('still opens a field under a choice that is labelled as the other answer', async () => {
    get.mockResolvedValue(
      waitingAt(
        structuredGate(
          [
            {
              ...SHARED_TABLE,
              options: [...SHARED_TABLE.options, { label: 'X. Other (please specify)' }],
            },
          ],
          AGENT_MESSAGE,
        ),
      ),
    );

    renderSection('Work');

    await userEvent.click(await screen.findByText('X. Other (please specify)'));
    expect(choicesOf(questionBlocks()[0])).toEqual(['A', 'B', 'X. Other (please specify)']);
    expect(screen.getByRole('textbox', { name: /Answer for/ })).toBeInTheDocument();
  });

  it('leaves the rule of a platform intent as it was: a description that mentions other things takes the row', async () => {
    get.mockResolvedValue(
      platformDetail('WAITING', {
        gates: [
          {
            ...nativeGate(),
            humanTaskId: 'platform-question',
            questions: JSON.stringify([SHARED_TABLE]),
          },
        ],
      }),
    );

    renderSection('Work');

    await userEvent.click(await screen.findByRole('radio', { name: /Share the table/ }));
    expect(choicesOf(questionBlocks()[0])).toEqual(['A', 'B']);
    expect(screen.getByRole('textbox', { name: /Answer for/ })).toBeInTheDocument();
  });

  it('lets a viewer read the message, the questions and their choices, and answer nothing', async () => {
    space.role = 'viewer';
    get.mockResolvedValue(waitingAt(structuredGate(THREE_QUESTIONS, AGENT_MESSAGE)));

    renderSection('Work');

    expect(
      await screen.findByRole('heading', { name: 'Requirements are drafted' }),
    ).toBeInTheDocument();
    expect(within(messageBlocks()[0]).getByRole('table')).toBeInTheDocument();
    const blocks = questionBlocks();
    expect(choicesOf(blocks[0])).toEqual(['/health', '/healthz', '/status', 'Other (free text)']);
    expect(choicesOf(blocks[1])).toEqual(['Database', 'Cache', 'Queue', 'Other (free text)']);
    expect(choicesOf(blocks[2])).toEqual(['Everyone', 'Signed-in users', 'Other (free text)']);
    expect(screen.getByText('You have read-only access to this stage.')).toBeInTheDocument();

    const card = within(blocks[0].closest<HTMLElement>('[data-slot="question-editor"]')!);
    const choices = [...card.getAllByRole('radio'), ...card.getAllByRole('checkbox')];
    expect(choices).toHaveLength(11);
    for (const choice of choices) expect(choice).toBeDisabled();
    for (const field of card.getAllByRole('textbox')) expect(field).toBeDisabled();
    await userEvent.click(within(blocks[0]).getByText('/healthz'));
    await userEvent.click(within(blocks[1]).getByText('Database'));
    for (const choice of choices) expect(choice).not.toBeChecked();
    expect(screen.getByText('0 of 3 answered')).toBeInTheDocument();
    expect(submitAll()).toBeDisabled();
    await userEvent.click(submitAll());
    expect(answerGate).not.toHaveBeenCalled();
  });

  it('shows a question that arrives while the page is open, with its message, before any reload', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    renderSection('Work');
    expect(await screen.findByText('Starting the agent…')).toBeInTheDocument();
    expect(questionBlocks()).toHaveLength(0);

    // What the orchestrator broadcasts when it opens the gate.
    act(() => {
      channel.deliver!({
        action: 'agent.question',
        intentId: 'i1',
        executionId: 'i1',
        humanTaskId: 'native-question',
        stageInstanceId: null,
        unitSlug: null,
        sectionIndex: null,
        kind: 'question',
        prompt: THREE_QUESTIONS[0].text,
        options: null,
        questions: JSON.stringify(THREE_QUESTIONS),
        message: AGENT_MESSAGE,
      });
    });

    expect(
      await screen.findByRole('heading', { name: 'Requirements are drafted' }),
    ).toBeInTheDocument();
    expect(messageBlocks()).toHaveLength(1);
    expect(within(messageBlocks()[0]).getByRole('table')).toBeInTheDocument();
    const blocks = questionBlocks();
    expect(blocks).toHaveLength(3);
    expect(isAbove(messageBlocks()[0], blocks[0])).toBe(true);
    expect(choicesOf(blocks[1])).toEqual(['Database', 'Cache', 'Queue', 'Other (free text)']);
    // The intent was read once, when the page opened: the event alone shows this.
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('keeps the message it holds when the question is announced again without it', async () => {
    get.mockResolvedValue(waitingAt(structuredGate(THREE_QUESTIONS, AGENT_MESSAGE)));
    renderSection('Work');
    expect(
      await screen.findByRole('heading', { name: 'Requirements are drafted' }),
    ).toBeInTheDocument();

    act(() => {
      channel.deliver!({
        action: 'agent.question',
        intentId: 'i1',
        humanTaskId: 'native-question',
        stageInstanceId: null,
        kind: 'question',
        prompt: THREE_QUESTIONS[0].text,
        options: null,
        questions: JSON.stringify(THREE_QUESTIONS),
      });
    });

    expect(questionBlocks()).toHaveLength(3);
    expect(messageBlocks()).toHaveLength(1);
    expect(within(messageBlocks()[0]).getByRole('table')).toBeInTheDocument();
  });

  it('shows what another member put into the draft, for each question', async () => {
    get.mockResolvedValue(waitingAt(structuredGate(THREE_QUESTIONS, AGENT_MESSAGE)));
    renderSection('Work');
    await screen.findByText('Which path should the endpoint have?');
    const blocks = questionBlocks();
    expect(screen.getByText('0 of 3 answered')).toBeInTheDocument();

    pickInAnswerDraft(0, [1]);
    writeIntoAnswerDraft('The storage of the uploads', 1);

    // The first question: its second choice, and no other.
    const first = within(blocks[0]).getAllByRole<HTMLInputElement>('radio');
    await waitFor(() => expect(first[1]).toBeChecked());
    expect(first.map((choice) => choice.checked)).toEqual([false, true, false, false]);
    expect(within(blocks[1]).getByRole('textbox')).toHaveValue('The storage of the uploads');
    expect(within(blocks[1]).getByRole('checkbox', { name: 'Other (free text)' })).toBeChecked();
    // The third question is still open, and its field holds nothing of the others.
    expect(within(blocks[2]).getByRole('textbox')).toHaveValue('');
    expect(screen.getByText('2 of 3 answered')).toBeInTheDocument();
    expect(submitAll()).toBeDisabled();

    await userEvent.click(within(blocks[2]).getByText('Everyone'));
    await waitFor(() => expect(submitAll()).toBeEnabled());
    await userEvent.click(submitAll());

    expect(await sentAnswer()).toEqual({
      answer: {
        answers: [
          { selectedOptions: [1] },
          { selectedOptions: [], freeText: 'The storage of the uploads' },
          { selectedOptions: [0] },
        ],
      },
    });
  });

  it('shows the message on the page of the one question', async () => {
    get.mockResolvedValue(waitingAt(structuredGate(THREE_QUESTIONS, AGENT_MESSAGE)));

    renderSection('Review');

    expect(await screen.findByRole('heading', { name: 'Questions' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Requirements are drafted' })).toBeInTheDocument();
    expect(messageBlocks()).toHaveLength(1);
    expect(within(messageBlocks()[0]).getByRole('table')).toBeInTheDocument();
    const blocks = questionBlocks();
    expect(blocks).toHaveLength(3);
    expect(isAbove(messageBlocks()[0], blocks[0])).toBe(true);
  });

  it('keeps the message with an answered question under the past questions', async () => {
    get.mockResolvedValue(
      nativeDetail('RUNNING', {
        gates: [
          {
            ...structuredGate(THREE_QUESTIONS, AGENT_MESSAGE),
            status: 'answered',
            answer: {
              answers: [
                { selectedOptions: [1] },
                { selectedOptions: [0, 2] },
                { selectedOptions: [], freeText: 'Only the gateway' },
              ],
            },
            answeredBy: 'u1',
            answeredByName: 'Alex',
            answeredAt: ago(2 * MINUTE),
          },
        ],
      }),
    );
    renderSection('Work');

    await userEvent.click(
      await screen.findByRole('button', { name: /Past questions & corrections/ }),
    );
    const row = within(await screen.findByTestId('history-row-native-question'));
    // Closed, the row is one line: the first question.
    const toggle = row.getByRole('button', { name: /Which path should the endpoint have\?/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(messageBlocks()).toHaveLength(0);

    await userEvent.click(toggle);

    expect(row.getByRole('heading', { name: 'Requirements are drafted' })).toBeInTheDocument();
    const [message, ...noOther] = messageBlocks();
    expect(noOther).toHaveLength(0);
    expect(within(message).getByRole('table')).toBeInTheDocument();
    // Then the questions, numbered.
    expect(isAbove(message, row.getByText('Q1.'))).toBe(true);
    const second = row.getByText('Which parts should it check?');
    expect(isAbove(row.getByText('Q1.'), second)).toBe(true);
    expect(row.getByText('Who may call it?')).toBeInTheDocument();
    // The answer names the choices by their labels, and by what they mean
    // where they say it, one line for each question.
    const answer = row.getByText(/^Q1: /);
    expect(answer.textContent).toBe(
      'Q1: /healthz — As the probes of the cluster name it\nQ2: Database; Queue\nQ3: Only the gateway',
    );
    expect(isAbove(second, answer)).toBe(true);
    expect(row.getByText(/^by Alex/)).toBeInTheDocument();
  });

  // A run may label its choices "A" to "D" and say in the description what
  // each one means. The label alone does not say what was decided, so an
  // answer names a picked choice with its description. A platform intent
  // reads as before: the label.
  const LETTERED: GateQuestion[] = [
    {
      text: 'Which skyline should the game show?',
      type: 'single',
      options: [
        { label: 'A', description: 'Daytime skyline' },
        { label: 'B', description: 'Night skyline' },
      ],
    },
    {
      text: 'What should fly past?',
      type: 'multi',
      options: [
        { label: 'A', description: 'Pigeons' },
        { label: 'B' },
        { label: 'C', description: 'Balloons, in three colours' },
      ],
    },
  ];
  const lettered = (detail: typeof nativeDetail | typeof platformDetail) => {
    const answer = {
      answers: [{ selectedOptions: [1] }, { selectedOptions: [0, 1, 2], freeText: 'and a kite' }],
    };
    return detail('RUNNING', {
      gates: [
        {
          ...structuredGate(LETTERED, AGENT_MESSAGE),
          status: 'answered',
          answer,
          answeredBy: 'u1',
          answeredByName: 'Alex',
          answeredAt: ago(2 * MINUTE),
        },
      ],
      events: [
        {
          ...runEvent('a1', 'v2.question.answered', 'Alex answered', 2, 'Alex'),
          humanTaskId: 'native-question',
          questions: JSON.stringify(LETTERED),
          answer,
        },
      ],
    });
  };

  it.each([
    [
      'with what it means, for a native intent',
      nativeDetail,
      ['B — Night skyline', 'A — Pigeons; B; C — Balloons, in three colours · and a kite'],
    ],
    [
      'by its label, as before, for a platform intent',
      platformDetail,
      ['B', 'A, B, C · and a kite'],
    ],
  ])(
    'names a picked choice %s, under the past questions and on the timeline',
    async (_name, detail, [first, second]) => {
      get.mockResolvedValue(lettered(detail));
      renderSection('Work');

      await userEvent.click(
        await screen.findByRole('button', { name: /Past questions & corrections/ }),
      );
      const row = within(await screen.findByTestId('history-row-native-question'));
      await userEvent.click(
        row.getByRole('button', { name: /Which skyline should the game show\?/ }),
      );
      expect(row.getByText(/^Q1: /).textContent).toBe(`Q1: ${first}\nQ2: ${second}`);

      const panel = within(await screen.findByTestId('activity-panel'));
      const entry = (
        await panel.findByText('Which skyline should the game show?', { exact: false })
      ).parentElement as HTMLElement;
      expect(within(entry).getByText(/and a kite$/).textContent).toBe(`${first}\n${second}`);
    },
  );
});

// A member may answer with files: for one question, through the paperclip in
// its field, or for the whole answer, in a block below the questions. A run
// records whether it takes them. What the page reads and stores goes through
// the real card, editor and hook; only the calls to the backend are scripted.
describe('files and a comment with the answer of a native intent', () => {
  const NOTE = 'Add a note to the agent (optional)';
  // What the detail of a run says about files: `true` once its image takes them.
  const withSupport = <T extends { intent: Record<string, unknown> }>(
    detail: T,
    supported: { is: boolean | undefined } = { is: true },
  ): T => ({
    ...detail,
    intent: { ...detail.intent, gateAttachmentsSupported: supported.is },
  });
  // A stored file of an answer, as the list of a gate and an answered gate hold it.
  const answerFile = (
    attachmentId: string,
    filename: string,
    over: Record<string, unknown> = {},
  ) => ({
    attachmentId,
    humanTaskId: 'native-question',
    filename,
    mimeType: 'text/markdown',
    size: 2048,
    s3Key: `attachments/i1/${attachmentId}`,
    s3VersionId: 'v1',
    uploadedBy: 'u1',
    uploadedByName: 'Alex',
    uploadedAt: ago(3 * MINUTE),
    ...over,
  });
  const listOf = (...attachments: ReturnType<typeof answerFile>[]) => ({
    attachments,
    attachmentRevision: attachments.length,
  });
  const APPROVAL: GateQuestion = {
    text: 'Do you approve the requirements?',
    type: 'single',
    options: [
      { label: 'Approve', description: 'Continue to Code Generation' },
      { label: 'Request Changes', description: 'Provide revision feedback' },
    ],
  };
  const COMMENT = 'Comment for: Do you approve the requirements?';
  const stored = (name: string) => screen.queryByRole('listitem', { name: `Attachment ${name}` });
  const paperclips = () =>
    screen.queryAllByRole('button', { name: /^Add attachment for question/ });
  const submit = () => screen.getByRole('button', { name: /^Submit (answer|all answers)$/ });
  const sent = async (calls = 1) => {
    await waitFor(() => expect(answerGate).toHaveBeenCalledTimes(calls));
    return answerGate.mock.calls[calls - 1];
  };
  // A promise a test settles when it wants the backend to have answered.
  const pending = <T,>() => {
    let settle!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
      settle = resolve;
    });
    return { promise, settle };
  };
  const pickFile = (input: HTMLElement, name: string) => {
    const file = new File(['# Notes\n'], name, { type: 'text/markdown' });
    fireEvent.change(input, { target: { files: [file] } });
    return file;
  };

  it('lists the files of the gate where they belong, and sends them with an answer for each question', async () => {
    get.mockResolvedValue(withSupport(waitingAt(structuredGate(THREE_QUESTIONS, AGENT_MESSAGE))));
    gateAttachments.mockResolvedValue(
      listOf(
        answerFile('whole', 'review-notes.md'),
        answerFile('first', 'team-conventions.md', { questionIndex: 0 }),
      ),
    );

    renderSection('Work');

    const whole = await screen.findByRole('listitem', { name: 'Attachment review-notes.md' });
    expect(gateAttachments).toHaveBeenCalledWith('p1', 'i1', 'native-question');
    const blocks = questionBlocks();
    const card = blocks[0].closest<HTMLElement>('[data-slot="question-editor"]')!;
    // The block for the whole answer: below the last question, above the bar
    // that submits, open, and without a note to the agent.
    const heading = within(card).getByText('Attachments (optional)');
    const attach = within(card).getByRole('button', { name: 'Attach files' });
    expect(attach).toBeEnabled();
    expect(isAbove(blocks[2], heading)).toBe(true);
    expect(isAbove(attach, card.querySelector('[data-slot="question-editor-submit-bar"]')!)).toBe(
      true,
    );
    expect(blocks.some((block) => block.contains(attach) || block.contains(whole))).toBe(false);
    expect(whole).toHaveTextContent('Uploaded by Alex');
    expect(screen.queryByText(NOTE)).toBeNull();

    // The file of the first question stands below that question, and nowhere else.
    const first = within(blocks[0]).getByRole('listitem', {
      name: 'Attachment team-conventions.md',
    });
    expect(within(blocks[0]).getByLabelText('Attachments for question 1')).toContainElement(first);
    expect(screen.getAllByRole('listitem', { name: /^Attachment / })).toEqual([first, whole]);
    // A paperclip in the field of each question that shows one.
    expect(
      within(blocks[0]).getByRole('button', { name: 'Add attachment for question 1' }),
    ).toBeEnabled();
    expect(
      within(blocks[2]).getByRole('button', { name: 'Add attachment for question 3' }),
    ).toBeEnabled();

    // Its file answers the first question. The file of the whole answer
    // answers none of the others.
    expect(screen.getByText('1 of 3 answered')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    await userEvent.click(within(blocks[1]).getByText('Database'));
    expect(await screen.findByText('2 of 3 answered')).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    await userEvent.click(submit());
    expect(answerGate).not.toHaveBeenCalled();
    await userEvent.click(within(blocks[2]).getByText('Signed-in users'));
    expect(await screen.findByText('3 of 3 answered')).toBeInTheDocument();
    await waitFor(() => expect(submit()).toBeEnabled());
    await userEvent.click(submit());

    // The whole of what is sent: the answers and the files, and no `steering`.
    expect(await sent()).toEqual([
      'p1',
      'i1',
      'native-question',
      {
        answer: {
          answers: [{ selectedOptions: [] }, { selectedOptions: [0] }, { selectedOptions: [1] }],
        },
        attachmentIds: ['whole', 'first'],
      },
    ]);
  });

  it.each([
    ['for the whole answer', {}],
    ['of the question', { questionIndex: 0 }],
  ])('takes a file %s alone as the answer to one question', async (_name, scope) => {
    get.mockResolvedValue(withSupport(waitingAt(structuredGate([THREE_QUESTIONS[2]]))));
    const list = pending<ReturnType<typeof listOf>>();
    gateAttachments.mockReturnValue(list.promise);

    renderSection('Work');

    // Until the files of the gate are read, nothing is known to answer it.
    await screen.findByText('Who may call it?');
    expect(submit()).toBeDisabled();
    await act(async () => list.settle(listOf(answerFile('only', 'review-notes.md', scope))));
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(stored('review-notes.md')).toBeInTheDocument();
    const question = within(questionBlocks()[0]);
    expect(question.getAllByRole('radio')).toHaveLength(3);
    for (const choice of question.getAllByRole('radio')) expect(choice).not.toBeChecked();
    expect(question.getByRole('textbox')).toHaveValue('');
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: { answers: [{ selectedOptions: [] }] },
      attachmentIds: ['only'],
    });
  });

  it('leaves Submit off for one question that has neither a choice, a text nor a file', async () => {
    get.mockResolvedValue(withSupport(waitingAt(structuredGate([THREE_QUESTIONS[2]]))));

    renderSection('Work');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Attach files' })).toBeEnabled());
    expect(gateAttachments).toHaveBeenCalledWith('p1', 'i1', 'native-question');
    expect(screen.queryByRole('listitem', { name: /^Attachment / })).toBeNull();
    expect(submit()).toBeDisabled();
    await userEvent.click(submit());
    expect(answerGate).not.toHaveBeenCalled();
  });

  it('takes the answer back when the file that was the answer is removed', async () => {
    get.mockResolvedValue(withSupport(waitingAt(structuredGate([THREE_QUESTIONS[2]]))));
    gateAttachments.mockResolvedValue({
      attachments: [answerFile('only', 'review-notes.md')],
      attachmentRevision: 4,
    });
    renderSection('Work');
    await screen.findByRole('listitem', { name: 'Attachment review-notes.md' });
    await waitFor(() => expect(submit()).toBeEnabled());

    await userEvent.click(screen.getByRole('button', { name: 'Remove review-notes.md' }));

    await waitFor(() => expect(stored('review-notes.md')).toBeNull());
    // With the revision of the list it was read from, and for its gate.
    expect(deleteAttachment).toHaveBeenCalledExactlyOnceWith(
      'p1',
      'i1',
      'only',
      4,
      'native-question',
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Attach files' })).toBeEnabled());
    expect(submit()).toBeDisabled();
    await userEvent.click(submit());
    expect(answerGate).not.toHaveBeenCalled();
  });

  it('shows a viewer the files of the gate, and lets them attach or remove none', async () => {
    space.role = 'viewer';
    get.mockResolvedValue(withSupport(waitingAt(structuredGate([THREE_QUESTIONS[2]]))));
    gateAttachments.mockResolvedValue(
      listOf(
        answerFile('whole', 'review-notes.md'),
        answerFile('first', 'team-conventions.md', { questionIndex: 0 }),
      ),
    );
    renderSection('Work');

    await screen.findByRole('listitem', { name: 'Attachment review-notes.md' });
    expect(stored('team-conventions.md')).toBeInTheDocument();
    expect(screen.getByText('You have read-only access to this stage.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
    expect(screen.getByLabelText('Choose attachment files')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add attachment for question 1' })).toBeDisabled();
    expect(screen.getByLabelText('Choose question 1 documents')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove review-notes.md' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove team-conventions.md' })).toBeDisabled();
    // A file can still be opened by a member who only reads.
    expect(screen.getByRole('button', { name: 'Download review-notes.md' })).toBeEnabled();
    // The files do not make an answer the viewer could send.
    expect(submit()).toBeDisabled();
    await userEvent.click(submit());
    expect(answerGate).not.toHaveBeenCalled();
    expect(attachmentUploadUrls).not.toHaveBeenCalled();
    expect(deleteAttachment).not.toHaveBeenCalled();
  });

  it('holds Submit while a file for the whole answer is stored, then sends it with the choice', async () => {
    get.mockResolvedValue(withSupport(waitingAt(structuredGate([THREE_QUESTIONS[2]]))));
    attachmentUploadUrls.mockResolvedValue({
      uploads: [{ attachmentId: 'up1', url: 'https://store.example.test/up1', fields: {} }],
    });
    const transfer = pending<void>();
    uploadAttachment.mockReturnValue(transfer.promise);

    renderSection('Work');

    const attach = await screen.findByRole('button', { name: 'Attach files' });
    await waitFor(() => expect(attach).toBeEnabled());
    const file = pickFile(screen.getByLabelText('Choose attachment files'), 'review-notes.md');
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    expect(attachmentUploadUrls).toHaveBeenCalledWith(
      'p1',
      'i1',
      [{ filename: 'review-notes.md', mimeType: 'text/markdown', size: file.size }],
      'native-question',
      null,
    );
    expect(screen.getByRole('progressbar', { name: 'Attachment upload progress' })).toBeVisible();
    expect(attach).toBeDisabled();
    // The choice can be made meanwhile. The answer waits for the file.
    await userEvent.click(screen.getByText('Everyone'));
    await waitFor(() => expect(screen.getByRole('radio', { name: /Everyone/ })).toBeChecked());
    expect(submit()).toBeDisabled();
    await userEvent.click(submit());
    expect(answerGate).not.toHaveBeenCalled();

    gateAttachments.mockResolvedValue(listOf(answerFile('up1', 'review-notes.md')));
    await act(async () => transfer.settle());
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(stored('review-notes.md')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: { answers: [{ selectedOptions: [0] }] },
      attachmentIds: ['up1'],
    });
  });

  it.each([
    ['records none', false],
    ['says nothing about it', undefined],
  ] as const)(
    'offers no file for a run that %s, reads none, and sends the answer without one',
    async (_name, supported) => {
      get.mockResolvedValue(
        withSupport(waitingAt(structuredGate([THREE_QUESTIONS[2]], AGENT_MESSAGE)), {
          is: supported,
        }),
      );
      // What a list would hold, were it asked for.
      gateAttachments.mockResolvedValue(listOf(answerFile('stray', 'review-notes.md')));

      renderSection('Work');

      await screen.findByText('Who may call it?');
      // The field of the answer in own words is there, without a paperclip.
      expect(screen.getAllByRole('textbox')).toHaveLength(1);
      expect(paperclips()).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull();
      expect(screen.queryByText('Attachments (optional)')).toBeNull();
      expect(screen.queryByText(NOTE)).toBeNull();
      expect(submit()).toBeDisabled();

      await userEvent.click(screen.getByText('Signed-in users'));
      // The field of the comment is there, without a paperclip either.
      expect(
        await screen.findByRole('textbox', { name: 'Comment for: Who may call it?' }),
      ).toBeInTheDocument();
      expect(paperclips()).toHaveLength(0);
      await waitFor(() => expect(submit()).toBeEnabled());
      await userEvent.click(submit());

      expect((await sent())[3]).toEqual({ answer: { answers: [{ selectedOptions: [1] }] } });
      expect(stored('review-notes.md')).toBeNull();
      expect(gateAttachments).not.toHaveBeenCalled();
    },
  );

  it('takes a comment with "Approve" of an approval, and sends the choice with it', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([APPROVAL], AGENT_MESSAGE)));

    renderSection('Work');

    expect(await screen.findByText('Do you approve the requirements?')).toBeInTheDocument();
    // Before a choice is picked the field stands below both choices: a member
    // looks for the place of a remark before picking "Approve".
    const ahead = screen.getByRole('textbox', { name: COMMENT });
    expect(ahead).toHaveAttribute('placeholder', 'Add a comment (optional)...');
    expect(questionBlocks()[0]).toContainElement(ahead);
    expect(isAbove(screen.getByRole('radio', { name: /^Request Changes/ }), ahead)).toBe(true);
    expect(screen.getAllByRole('textbox')).toEqual([ahead]);
    await userEvent.click(screen.getByText('Approve'));

    const field = await screen.findByRole('textbox', { name: COMMENT });
    expect(field).toHaveAttribute('placeholder', 'Add a comment (optional)...');
    expect(field).toHaveAttribute('rows', '2');
    // Below the choice it comments, inside the question, and the only field.
    expect(questionBlocks()[0]).toContainElement(field);
    expect(isAbove(screen.getByRole('radio', { name: /^Approve/ }), field)).toBe(true);
    expect(isAbove(field, screen.getByRole('radio', { name: /^Request Changes/ }))).toBe(true);
    expect(screen.getAllByRole('textbox')).toEqual([field]);
    expect(choicesOf(questionBlocks()[0])).toEqual(['Approve', 'Request Changes']);
    // The comment is optional: the choice alone can be sent.
    await waitFor(() => expect(submit()).toBeEnabled());
    writeIntoAnswerDraft('Good to go. Keep the route short.');
    await waitFor(() => expect(field).toHaveValue('Good to go. Keep the route short.'));
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: {
        answers: [{ selectedOptions: [0], freeText: 'Good to go. Keep the route short.' }],
      },
    });
  });

  it('keeps a comment that is written before "Approve" is picked, and sends both', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([APPROVAL], AGENT_MESSAGE)));
    renderSection('Work');
    const ahead = await screen.findByRole('textbox', { name: COMMENT });
    writeIntoAnswerDraft('Go on, and mind the attached note.');
    await waitFor(() => expect(ahead).toHaveValue('Go on, and mind the attached note.'));

    await userEvent.click(screen.getByText('Approve'));

    const field = await screen.findByRole('textbox', { name: COMMENT });
    expect(isAbove(field, screen.getByRole('radio', { name: /^Request Changes/ }))).toBe(true);
    expect(field).toHaveValue('Go on, and mind the attached note.');
    expect(screen.getAllByRole('textbox')).toEqual([field]);
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: {
        answers: [{ selectedOptions: [0], freeText: 'Go on, and mind the attached note.' }],
      },
    });
  });

  it("sends what is written before a choice is picked as the member's own words when none is picked", async () => {
    get.mockResolvedValue(waitingAt(structuredGate([APPROVAL], AGENT_MESSAGE)));
    renderSection('Work');
    const ahead = await screen.findByRole('textbox', { name: COMMENT });
    expect(submit()).toBeDisabled();
    writeIntoAnswerDraft('Wait for the review of the security team');
    await waitFor(() => expect(ahead).toHaveValue('Wait for the review of the security team'));

    await waitFor(() => expect(submit()).toBeEnabled());
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: {
        answers: [{ selectedOptions: [], freeText: 'Wait for the review of the security team' }],
      },
    });
  });

  it('gives the words of a comment to "Request Changes" when that is picked instead, in its own field', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([APPROVAL], AGENT_MESSAGE)));
    renderSection('Work');
    await userEvent.click(await screen.findByText('Approve'));
    await screen.findByRole('textbox', { name: COMMENT });
    writeIntoAnswerDraft('The route should be /healthz');

    await userEvent.click(screen.getByText('Request Changes'));

    const field = await screen.findByRole('textbox', {
      name: 'Answer for: Do you approve the requirements?',
    });
    expect(field).toHaveAttribute('placeholder', 'Describe what needs to change...');
    expect(field).toHaveAttribute('rows', '4');
    expect(field).toHaveValue('The route should be /healthz');
    expect(isAbove(screen.getByRole('radio', { name: /^Request Changes/ }), field)).toBe(true);
    expect(screen.getAllByRole('textbox')).toEqual([field]);
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: { answers: [{ selectedOptions: [1], freeText: 'The route should be /healthz' }] },
    });
  });

  it('sends "Approve" without the words of a change request that was written first', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([APPROVAL], AGENT_MESSAGE)));
    renderSection('Work');
    await userEvent.click(await screen.findByText('Request Changes'));
    await screen.findByRole('textbox', { name: 'Answer for: Do you approve the requirements?' });
    writeIntoAnswerDraft('Store the items in the home directory');

    await userEvent.click(screen.getByText('Approve'));

    // The field of the comment opens empty: the change request went with its choice.
    expect(await screen.findByRole('textbox', { name: COMMENT })).toHaveValue('');
    await userEvent.click(submit());
    expect((await sent())[3]).toEqual({ answer: { answers: [{ selectedOptions: [0] }] } });
  });

  it('keeps the comment when another choice is picked, and drops a text that stood in the place of a choice', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([THREE_QUESTIONS[0]], AGENT_MESSAGE)));
    renderSection('Work');
    const other = await screen.findByRole('radio', { name: 'Other (free text)' });
    const otherRow = other.closest('label')!.parentElement!;
    const picked = (name: RegExp) => screen.getByRole('radio', { name });
    const comment = () =>
      screen.getByRole('textbox', { name: 'Comment for: Which path should the endpoint have?' });

    // An answer in own words, with nothing picked.
    writeIntoAnswerDraft('Under /status');
    await waitFor(() => expect(other).toBeChecked());
    expect(within(otherRow).getByRole('textbox')).toHaveValue('Under /status');

    // A choice instead: the text does not become a comment on it.
    await userEvent.click(screen.getByText('/health'));
    await waitFor(() => expect(picked(/^\/health\b.*short form/)).toBeChecked());
    expect(comment()).toHaveValue('');
    expect(other).not.toBeChecked();

    // A comment on the choice stays when the member picks another one.
    writeIntoAnswerDraft('The probes of the cluster expect it');
    await waitFor(() => expect(comment()).toHaveValue('The probes of the cluster expect it'));
    expect(isAbove(comment(), picked(/^\/healthz/))).toBe(true);
    await userEvent.click(screen.getByText('/healthz'));
    await waitFor(() => expect(picked(/^\/healthz/)).toBeChecked());
    expect(comment()).toHaveValue('The probes of the cluster expect it');
    expect(isAbove(picked(/^\/healthz/), comment())).toBe(true);
    expect(isAbove(comment(), picked(/^\/status/))).toBe(true);
    // "Other (free text)" is not an answer beside the choice: not marked, no field.
    expect(other).not.toBeChecked();
    expect(otherRow).not.toHaveClass('border-primary');
    expect(within(otherRow).queryByRole('textbox')).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: {
        answers: [{ selectedOptions: [1], freeText: 'The probes of the cluster expect it' }],
      },
    });
  });

  it('opens no field for a comment on a question that takes several choices', async () => {
    get.mockResolvedValue(waitingAt(structuredGate([THREE_QUESTIONS[1]], AGENT_MESSAGE)));
    renderSection('Work');

    await userEvent.click(await screen.findByText('Database'));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Database' })).toBeChecked());

    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('opens no field for a comment on the card of a platform intent', async () => {
    get.mockResolvedValue(
      platformDetail('WAITING', {
        gates: [
          {
            ...nativeGate(),
            humanTaskId: 'platform-question',
            questions: JSON.stringify([
              { ...APPROVAL, options: [{ label: 'Approve' }, { label: 'Revise' }] },
            ]),
          },
        ],
      }),
    );
    renderSection('Work');

    await userEvent.click(await screen.findByText('Approve'));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Approve' })).toBeChecked());

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('button', { name: NOTE })).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(submit()).toBeEnabled());
    await userEvent.click(submit());
    await waitFor(() => expect(answerGate).toHaveBeenCalledTimes(1));
    expect(answerGate.mock.calls[0].slice(2)).toEqual([
      'platform-question',
      { answer: { answers: [{ selectedOptions: [0] }] } },
    ]);
  });

  it('stores a file through the paperclip in the field of the comment with its question, and sends choice, comment and file', async () => {
    get.mockResolvedValue(withSupport(waitingAt(structuredGate([APPROVAL], AGENT_MESSAGE))));
    attachmentUploadUrls.mockResolvedValue({
      uploads: [{ attachmentId: 'up1', url: 'https://store.example.test/up1', fields: {} }],
    });
    renderSection('Work');

    // An approval has no row for an own answer. The field of the comment
    // below its choices holds the paperclip before a choice is picked.
    await screen.findByText('Do you approve the requirements?');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Attach files' })).toBeEnabled());
    const [ahead, ...none] = paperclips();
    expect(none).toHaveLength(0);
    expect(ahead).toHaveAccessibleName('Add attachment for question 1');
    expect(ahead.parentElement?.parentElement).toContainElement(
      screen.getByRole('textbox', { name: COMMENT }),
    );
    await userEvent.click(screen.getByText('Approve'));
    const field = await screen.findByRole('textbox', { name: COMMENT });
    const [control, ...noOther] = paperclips();
    expect(noOther).toHaveLength(0);
    expect(control).toHaveAccessibleName('Add attachment for question 1');
    expect(control).toBeEnabled();
    expect(control.parentElement?.parentElement).toContainElement(field);

    gateAttachments.mockResolvedValue(
      listOf(answerFile('up1', 'team-conventions.md', { questionIndex: 0 })),
    );
    const file = pickFile(
      screen.getByLabelText('Choose question 1 documents'),
      'team-conventions.md',
    );
    const ofQuestion = within(questionBlocks()[0]).getByLabelText('Attachments for question 1');
    expect(
      await within(ofQuestion).findByRole('listitem', { name: 'Attachment team-conventions.md' }),
    ).toBeInTheDocument();
    expect(attachmentUploadUrls).toHaveBeenCalledWith(
      'p1',
      'i1',
      [{ filename: 'team-conventions.md', mimeType: 'text/markdown', size: file.size }],
      'native-question',
      0,
    );
    writeIntoAnswerDraft('Approved with the conventions of the team');
    await waitFor(() => expect(field).toHaveValue('Approved with the conventions of the team'));
    await waitFor(() => expect(submit()).toBeEnabled());
    await userEvent.click(submit());

    expect((await sent())[3]).toEqual({
      answer: {
        answers: [{ selectedOptions: [0], freeText: 'Approved with the conventions of the team' }],
      },
      attachmentIds: ['up1'],
    });
  });

  // An answered gate comes back with the files of its answer.
  const answered = (
    questions: GateQuestion[],
    answer: unknown,
    attachments: ReturnType<typeof answerFile>[],
  ) =>
    withSupport(
      nativeDetail('RUNNING', {
        gates: [
          {
            ...structuredGate(questions, AGENT_MESSAGE),
            status: 'answered',
            answer,
            attachments,
            answeredBy: 'u1',
            answeredByName: 'Alex',
            answeredAt: ago(2 * MINUTE),
          },
        ],
      }),
    );
  const openPastQuestion = async (title: RegExp) => {
    await userEvent.click(
      await screen.findByRole('button', { name: /Past questions & corrections/ }),
    );
    const row = within(await screen.findByTestId('history-row-native-question'));
    await userEvent.click(row.getByRole('button', { name: title }));
    return row;
  };
  // A download is a link that is followed, which the test DOM does not do.
  const followedLinks = () => {
    const followed: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      followed.push(this.href);
    });
    return { followed, restore: () => click.mockRestore() };
  };

  it('lists the files of an answer under the past questions, each for download', async () => {
    get.mockResolvedValue(
      answered(
        THREE_QUESTIONS,
        {
          answers: [{ selectedOptions: [1] }, { selectedOptions: [] }, { selectedOptions: [0] }],
        },
        [
          answerFile('whole', 'review-notes.md'),
          answerFile('second', 'team-conventions.md', { questionIndex: 1 }),
        ],
      ),
    );
    renderSection('Work');

    const row = await openPastQuestion(/Which path should the endpoint have\?/);

    const whole = row.getByRole('button', { name: 'review-notes.md — Alex' });
    const second = row.getByRole('button', { name: 'Q2: team-conventions.md — Alex' });
    // Below the answer they belong to.
    expect(isAbove(row.getByText(/^Q1: /), whole)).toBe(true);
    expect(isAbove(whole, second)).toBe(true);
    // The files of a past answer are read with the gate, not asked for again.
    expect(gateAttachments).not.toHaveBeenCalled();

    attachmentDownload.mockResolvedValue({ url: 'https://files.example.test/second' });
    const links = followedLinks();
    try {
      await userEvent.click(second);
      await waitFor(() => expect(links.followed).toEqual(['https://files.example.test/second']));
    } finally {
      links.restore();
    }
    expect(attachmentDownload).toHaveBeenCalledExactlyOnceWith('p1', 'i1', 'second');
  });

  it.each([
    ['for the whole answer', {}, 'review-notes.md — Alex'],
    ['of the question', { questionIndex: 0 }, 'Q1: review-notes.md — Alex'],
  ])('lists the file of an answer that was a file %s alone', async (_name, scope, button) => {
    // What is stored for an answer without a choice and without a text.
    get.mockResolvedValue(
      answered([THREE_QUESTIONS[2]], { answers: [{ selectedOptions: [] }] }, [
        answerFile('only', 'review-notes.md', scope),
      ]),
    );
    renderSection('Work');

    const row = await openPastQuestion(/Who may call it\?/);

    expect(row.getByRole('button', { name: button })).toBeEnabled();
    // No answer in words stands above it.
    expect(row.queryByText('Answer')).toBeNull();
    attachmentDownload.mockResolvedValue({ url: 'https://files.example.test/only' });
    const links = followedLinks();
    try {
      await userEvent.click(row.getByRole('button', { name: button }));
      await waitFor(() => expect(links.followed).toEqual(['https://files.example.test/only']));
    } finally {
      links.restore();
    }
    expect(attachmentDownload).toHaveBeenCalledExactlyOnceWith('p1', 'i1', 'only');
  });

  it('never shows the files of one gate on the card of another', async () => {
    const SECOND = 'What should the answer of the endpoint say?';
    const secondGate = {
      ...structuredGate([{ text: SECOND, type: 'single', options: [] }]),
      humanTaskId: 'native-question-2',
    };
    get.mockResolvedValue(
      withSupport(
        nativeDetail(
          'WAITING',
          { gates: [structuredGate([THREE_QUESTIONS[2]]), secondGate] },
          'native-question',
        ),
      ),
    );
    const secondList = pending<ReturnType<typeof listOf>>();
    gateAttachments.mockImplementation((_project: string, _intent: string, gate: string) =>
      gate === 'native-question'
        ? Promise.resolve(listOf(answerFile('a1', 'team-conventions.md')))
        : secondList.promise,
    );

    renderSection('Work');

    // The card of the first gate, with its file.
    const region = within(await screen.findByRole('region', { name: 'Pending questions' }));
    expect(
      await region.findByRole('listitem', { name: 'Attachment team-conventions.md' }),
    ).toBeInTheDocument();
    await waitFor(() => expect(submit()).toBeEnabled());

    // The card of the second gate, before the list of its files is read: the
    // file of the first is gone at once, and answers nothing here.
    await userEvent.click(region.getByRole('tab', { name: SECOND }));
    expect(await region.findByText(SECOND, { selector: 'p' })).toBeInTheDocument();
    expect(region.queryByText('Who may call it?', { selector: 'p' })).toBeNull();
    expect(region.queryByRole('listitem', { name: /^Attachment / })).toBeNull();
    expect(region.queryByText('team-conventions.md')).toBeNull();
    expect(submit()).toBeDisabled();
    expect(gateAttachments).toHaveBeenLastCalledWith('p1', 'i1', 'native-question-2');

    // Its own file arrives.
    await act(async () =>
      secondList.settle(
        listOf(answerFile('b1', 'review-notes.md', { humanTaskId: 'native-question-2' })),
      ),
    );
    expect(
      await region.findByRole('listitem', { name: 'Attachment review-notes.md' }),
    ).toBeInTheDocument();
    expect(region.queryByText('team-conventions.md')).toBeNull();
    await waitFor(() => expect(submit()).toBeEnabled());
    await userEvent.click(submit());
    expect(await sent()).toEqual([
      'p1',
      'i1',
      'native-question-2',
      { answer: { answers: [{ selectedOptions: [] }] }, attachmentIds: ['b1'] },
    ]);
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

  it('still places the failure of a platform intent and offers its restart', async () => {
    get.mockResolvedValue(platformDetail('FAILED'));
    renderSection('Overview');
    expect(await screen.findByText(/^Failed before the first stage — /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Restart workflow/ })).toBeInTheDocument();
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

// ---------------------------------------------------------------------------
// Resume. A native intent that failed, or that was started and never picked
// up, is started again by the route that started it: a new run goes on in the
// same workspace. The route refuses every other state, so the pages offer the
// action in these two only.
// ---------------------------------------------------------------------------

describe('Resume of a native intent', () => {
  const PAGES = ['Work', 'Overview'] as const;
  const WHY_IT_FAILED = 'Failed — The agent did not finish its work within the time allowed.';
  const NEVER_PICKED_UP = /^Stalled before the run started — never picked up/;
  const RESUME_TITLE = 'Resume this run?';
  const RESUME_DESCRIPTION =
    'The agent starts again in the same workspace and carries on from what it has recorded. It spends again.';

  const resumeButton = () => screen.getByRole('button', { name: 'Resume' });
  const expectNoResume = () => expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  const expectNoRestart = () =>
    expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
  // The button of the page, and the question it asks before anything starts.
  const pressResume = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    return within(await screen.findByRole('alertdialog', { name: RESUME_TITLE }));
  };
  const confirmResume = async () => {
    const dialog = await pressResume();
    await userEvent.click(dialog.getByRole('button', { name: 'Resume' }));
  };
  // An error of the kind a caller cannot read a message from.
  const WITHOUT_MESSAGE = { status: 500 };

  // What the route leaves behind: the intent starts, and no run has claimed it.
  const startingAgain = () => {
    const detail = nativeDetail('CREATED', { events: [] });
    return {
      ...detail,
      intent: {
        ...detail.intent,
        updatedAt: ago(MINUTE / 6),
        orchestratorStartedAt: null,
      },
    };
  };

  // Claimed by a run that then went silent, for longer than a workspace takes.
  const claimedAndSilent = () => {
    const detail = nativeDetail('CREATED', { events: [] });
    return {
      ...detail,
      intent: {
        ...detail.intent,
        createdAt: ago(201 * MINUTE),
        updatedAt: ago(200 * MINUTE),
        orchestratorStartedAt: ago(200 * MINUTE),
      },
    };
  };

  it.each(PAGES)(
    'is offered on %s for a run that failed, beside why it failed',
    async (section) => {
      get.mockResolvedValue(nativeDetail('FAILED'));
      renderSection(section);

      expect(await screen.findByText(WHY_IT_FAILED)).toBeInTheDocument();
      expect(screen.queryByText(/before the first stage/)).toBeNull();
      expect(resumeButton()).toBeEnabled();
      expectNoRestart();
      expect(start).not.toHaveBeenCalled();
    },
  );

  it.each(PAGES)(
    'asks on %s before anything starts, and "Keep run" leaves the run as it is',
    async (section) => {
      get.mockResolvedValue(nativeDetail('FAILED'));
      renderSection(section);

      const dialog = await pressResume();
      expect(dialog.getByText(RESUME_DESCRIPTION)).toBeInTheDocument();
      // It names nothing a native intent does not have.
      expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/stage|workflow/i);
      await userEvent.click(dialog.getByRole('button', { name: 'Keep run' }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(start).not.toHaveBeenCalled();
      expect(screen.getByText(WHY_IT_FAILED)).toBeInTheDocument();
      expect(resumeButton()).toBeEnabled();
    },
  );

  it.each(PAGES)(
    'starts the intent again from %s for a member who confirms, and reads it again',
    async (section) => {
      space.role = 'member';
      get.mockResolvedValue(nativeDetail('FAILED'));
      start.mockImplementation(async () => {
        get.mockResolvedValue(startingAgain());
        return {};
      });
      renderSection(section);
      await screen.findByText(WHY_IT_FAILED);
      const reads = get.mock.calls.length;

      await confirmResume();

      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      // The route takes the intent and nothing else: it resumes what is there.
      expect(start.mock.calls[0]).toEqual(['p1', 'i1']);
      await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
      // The page shows what it read: the run starts, and nothing is left to resume.
      await waitFor(expectNoResume);
      expect(screen.queryByText(WHY_IT_FAILED)).toBeNull();
      expect(screen.getAllByText(/^Starting/).length).toBeGreaterThan(0);
      expect(start).toHaveBeenCalledTimes(1);
    },
  );

  it.each(PAGES)(
    'shows on %s what the server answers to a resume it refuses, and can be pressed again',
    async (section) => {
      get.mockResolvedValue(nativeDetail('FAILED'));
      start.mockRejectedValueOnce(new ApiError(409, 'Intent is RUNNING, cannot start'));
      renderSection(section);

      await confirmResume();

      expect(await screen.findByText('Intent is RUNNING, cannot start')).toBeInTheDocument();
      expect(screen.queryByText('Failed to resume the run')).toBeNull();
      // The failure stays on the page, and so does the way out of it.
      expect(screen.getByText(WHY_IT_FAILED)).toBeInTheDocument();
      await waitFor(() => expect(resumeButton()).toBeEnabled());

      start.mockResolvedValue({});
      await confirmResume();
      await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText('Intent is RUNNING, cannot start')).toBeNull());
    },
  );

  it.each(PAGES)(
    'says on %s that the resume failed when the refusal carries no message',
    async (section) => {
      get.mockResolvedValue(nativeDetail('FAILED'));
      start.mockRejectedValue(WITHOUT_MESSAGE);
      renderSection(section);

      await confirmResume();

      expect(await screen.findByText('Failed to resume the run')).toBeInTheDocument();
      await waitFor(() => expect(resumeButton()).toBeEnabled());
    },
  );

  it.each(PAGES)('shows a viewer the button on %s, and a press starts nothing', async (section) => {
    space.role = 'viewer';
    get.mockResolvedValue(nativeDetail('FAILED'));
    renderSection(section);

    const button = await screen.findByRole('button', { name: 'Resume' });
    expect(button).toBeDisabled();
    await userEvent.click(button);

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it.each(PAGES)(
    'is offered on %s for an intent that was started and never picked up',
    async (section) => {
      get.mockResolvedValue(neverPickedUp(nativeDetail('CREATED')));
      renderSection(section);

      expect(await screen.findByText(NEVER_PICKED_UP)).toBeInTheDocument();
      expectNoRestart();
      await confirmResume();

      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(start.mock.calls[0]).toEqual(['p1', 'i1']);
    },
  );

  it.each(PAGES)(
    'is not offered on %s for an intent that a run claimed and that is silent for hours',
    async (section) => {
      get.mockResolvedValue(claimedAndSilent());
      renderSection(section);

      // The page says that it stalled, and the route would refuse to start it.
      expect(
        await screen.findByText(/^Stalled while preparing the workspace — no activity for/),
      ).toBeInTheDocument();
      expectNoResume();
      expectNoRestart();
    },
  );

  const NOT_RESUMABLE = [
    ['is being prepared', () => nativeDetail('CREATED')],
    ['was started a moment ago', startingAgain],
    ['runs', () => nativeDetail('RUNNING')],
    ['waits for an answer', () => waiting()],
    ['is completed', () => nativeDetail('SUCCEEDED')],
    ['is cancelled', () => nativeDetail('CANCELLED')],
  ] as const;

  it.each(
    NOT_RESUMABLE.flatMap(([state, detail]) => PAGES.map((page) => [state, page, detail] as const)),
  )('is not offered for an intent that %s, on %s', async (_state, section, detail) => {
    get.mockResolvedValue(detail());
    renderSection(section);
    await screen.findByRole('heading', { name: 'Health endpoint' });
    await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());

    expectNoResume();
    expectNoRestart();
    expect(start).not.toHaveBeenCalled();
  });

  it.each(PAGES)(
    'still restarts the workflow of a platform intent from %s, in the words of a workflow',
    async (section) => {
      get.mockResolvedValue(platformDetail('FAILED'));
      start.mockResolvedValue({});
      renderSection(section);

      await userEvent.click(await screen.findByRole('button', { name: 'Restart workflow' }));
      const dialog = within(
        await screen.findByRole('alertdialog', {
          name: 'Restart this workflow from the beginning?',
        }),
      );
      expect(
        dialog.getByText(
          'A new run starts and agents begin working — and spending — again. The failed run stays in history.',
        ),
      ).toBeInTheDocument();
      expectNoResume();
      await userEvent.click(dialog.getByRole('button', { name: 'Restart workflow' }));

      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      expect(start.mock.calls[0]).toEqual(['p1', 'i1']);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expectNoResume();
    },
  );

  it.each([
    ['Work', 'Failed to recover intent'],
    ['Overview', 'Failed to restart'],
  ] as const)(
    'still reports a restart of a platform intent that failed without a message on %s as "%s"',
    async (section, message) => {
      get.mockResolvedValue(platformDetail('FAILED'));
      start.mockRejectedValue(WITHOUT_MESSAGE);
      renderSection(section);

      await userEvent.click(await screen.findByRole('button', { name: 'Restart workflow' }));
      const dialog = within(await screen.findByRole('alertdialog'));
      await userEvent.click(dialog.getByRole('button', { name: 'Restart workflow' }));

      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.queryByText('Failed to resume the run')).toBeNull();
    },
  );
});

// ---------------------------------------------------------------------------
// Start over. A native intent that failed or was cancelled is started over by
// the same route, with one word more: its workspace is emptied and set up
// again, and the agent starts with the request of the intent. The action is in
// the menu of the intent, and on the failure line where a resume cannot work.
// ---------------------------------------------------------------------------

describe('Start over of a native intent', () => {
  const PAGES = ['Work', 'Overview'] as const;
  const START_OVER_TITLE = 'Start this intent over?';
  const START_OVER_DESCRIPTION =
    'The workspace is emptied and set up again, and the agent starts from the request of this intent. What the agent wrote and was not delivered is lost, the answers given so far are not passed on, and the agent spends again.';
  const RESUME_DESCRIPTION =
    'The agent starts again in the same workspace and carries on from what it has recorded. It spends again.';
  const WHY_IT_FAILED = 'Failed — The agent did not finish its work within the time allowed.';
  const CHECKOUT_MISSING =
    'Failed — A repository checkout is missing from the workspace of this intent, so the run cannot be resumed.';
  const VIEW_ONLY = 'You have view-only access to this space.';
  const REFUSED = 'Intent is RUNNING, cannot start over';
  const FALLBACK = 'Failed to start the intent over';
  // The route gets the intent and the one word that tells a start over from a resume.
  const STARTS_OVER = ['p1', 'i1', { startOver: true }];
  // An error of the kind a caller cannot read a message from.
  const WITHOUT_MESSAGE = { status: 500 };

  // A run of the agent that was priced, so the confirmation can say what was spent.
  const spent = {
    metricId: 'm-1',
    stageInstanceId: null,
    metrics: { tokensInput: 1000, tokensOutput: 200 },
    timestamp: ago(2 * MINUTE),
    cost: {
      model: null,
      inputCost: 0.3,
      outputCost: 0.12,
      totalCost: 0.42,
      currency: 'USD',
      priced: true,
      estimated: false,
    },
  };
  const checkoutMissing = (detailOver: Record<string, unknown> = {}) =>
    failedWith(nativeDetail('FAILED', detailOver), 'native_checkout_missing');
  // What the route leaves behind: the intent starts, and no run has claimed it.
  const startedOver = () => {
    const detail = nativeDetail('CREATED', { events: [] });
    return {
      ...detail,
      intent: { ...detail.intent, updatedAt: ago(MINUTE / 6), orchestratorStartedAt: null },
    };
  };
  // A request that stays open until the test lets it answer.
  const heldStart = () => {
    let answer!: () => void;
    start.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => {
            get.mockResolvedValue(startedOver());
            resolve({});
          };
        }),
    );
    return () => answer();
  };

  const openMenu = async () => {
    await screen.findByRole('heading', { name: 'Health endpoint' });
    await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));
    await screen.findByRole('menuitem', { name: 'Intent configuration' });
  };
  const menuItems = () => screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());
  const startOverItem = () => screen.queryByRole('menuitem', { name: /^Start over/ });
  // The item of the menu, and the question it asks before anything is sent.
  const pressItem = async () => {
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /^Start over/ }));
    return within(await screen.findByRole('alertdialog', { name: START_OVER_TITLE }));
  };
  // The line that says where the run stands, with its one action.
  const failureLine = () => document.querySelector<HTMLElement>('[data-slot="intent-outcome"]');
  const lineActions = () => {
    const line = within(failureLine() as HTMLElement);
    return [...line.queryAllByRole('button'), ...line.queryAllByRole('link')].map((action) =>
      action.textContent?.trim(),
    );
  };
  const lineButton = () => within(failureLine() as HTMLElement).getByRole('button');
  // The button of the failure line, and the same question.
  const pressLine = async () => {
    await screen.findByText(CHECKOUT_MISSING);
    await userEvent.click(lineButton());
    return within(await screen.findByRole('alertdialog', { name: START_OVER_TITLE }));
  };
  const expectNothingSent = () => expect(start).not.toHaveBeenCalled();

  describe('in the menu of the intent', () => {
    it.each(PAGES)(
      'stands on %s before the items that close and delete a failed intent',
      async (section) => {
        get.mockResolvedValue(nativeDetail('FAILED'));
        renderSection(section);

        await openMenu();
        expect(menuItems().slice(-3)).toEqual(['Start over', 'Close failed run', 'Delete intent']);
        expect(startOverItem()).not.toHaveAttribute('aria-disabled');
        expectNothingSent();
      },
    );

    it.each(PAGES)(
      'is offered on %s for a cancelled intent, and the page shows what it showed before',
      async (section) => {
        get.mockResolvedValue(nativeDetail('CANCELLED'));
        renderSection(section);

        await openMenu();
        // Nothing is left to cancel, so the start over stands before Delete alone.
        expect(menuItems().slice(-2)).toEqual(['Start over', 'Delete intent']);
        expect(screen.queryByRole('menuitem', { name: /Cancel run|Close failed run/ })).toBeNull();
        expect(startOverItem()).not.toHaveAttribute('aria-disabled');
        await userEvent.keyboard('{Escape}');

        // No button beside the menu: a cancelled intent has no line that offers one.
        expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
        if (section === 'Overview') {
          expect(screen.getByText(/^Cancelled .* · nothing was delivered$/)).toBeInTheDocument();
          expect(lineActions()).toEqual([]);
        } else {
          expect(failureLine()).toBeNull();
        }
        expectNothingSent();
      },
    );

    const NOT_OFFERED = [
      ['is being prepared', () => nativeDetail('CREATED')],
      ['was started a moment ago', startedOver],
      ['was started and never picked up', () => neverPickedUp(nativeDetail('CREATED'))],
      ['runs', () => nativeDetail('RUNNING')],
      ['waits for an answer', () => waiting()],
      ['is completed', () => nativeDetail('SUCCEEDED')],
    ] as const;

    it.each(
      NOT_OFFERED.flatMap(([state, detail]) => PAGES.map((page) => [state, page, detail] as const)),
    )('is not offered for an intent that %s, on %s', async (_state, section, detail) => {
      get.mockResolvedValue(detail());
      renderSection(section);

      await openMenu();
      expect(startOverItem()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
      expectNothingSent();
    });

    it('is not offered for a draft, which has nothing to start over', async () => {
      get.mockResolvedValue(nativeDetail('DRAFT'));
      renderSection('Overview');
      await screen.findByText('Draft — not started yet');

      await openMenu();
      expect(startOverItem()).toBeNull();
      expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
    });

    const PLATFORM = ['CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'] as const;

    it.each(PLATFORM.flatMap((status) => PAGES.map((page) => [status, page] as const)))(
      'is not offered for a %s platform intent on %s, whatever reason its row holds',
      async (status, section) => {
        // The reason for which a native intent is offered a start over on its line.
        get.mockResolvedValue(failedWith(platformDetail(status), 'native_checkout_missing'));
        renderSection(section);

        await openMenu();
        expect(startOverItem()).toBeNull();
        expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
        expectNothingSent();
      },
    );

    it('is not offered for a platform draft', async () => {
      get.mockResolvedValue(platformDetail('DRAFT'));
      renderSection('Overview');
      await screen.findByText('Draft — not started yet');

      await openMenu();
      expect(startOverItem()).toBeNull();
    });

    it.each(PAGES)(
      'asks on %s before anything is sent, and "Keep workspace" leaves everything as it is',
      async (section) => {
        get.mockResolvedValue(nativeDetail('FAILED', { metrics: [spent] }));
        renderSection(section);
        await screen.findByText(WHY_IT_FAILED);

        const dialog = await pressItem();
        // What is lost is said before it is lost, and what was spent closes it.
        expect(
          dialog.getByText(`${START_OVER_DESCRIPTION} So far this intent has cost $0.42.`),
        ).toBeInTheDocument();
        expect(screen.getByRole('alertdialog')).toHaveTextContent(
          'What the agent wrote and was not delivered is lost',
        );
        // It names nothing a native intent does not have.
        expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/stage|workflow/i);
        const keep = dialog.getByRole('button', { name: 'Keep workspace' });
        await waitFor(() => expect(keep).toHaveFocus());
        expect(dialog.getByRole('button', { name: 'Start over' })).toHaveClass('bg-destructive');
        expectNothingSent();

        await userEvent.click(keep);

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        expectNothingSent();
        expect(screen.getByText(WHY_IT_FAILED)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
        await openMenu();
        expect(startOverItem()).not.toHaveAttribute('aria-disabled');
      },
    );

    it.each(PAGES)('says on %s nothing of a cost when nothing was priced', async (section) => {
      get.mockResolvedValue(nativeDetail('FAILED'));
      renderSection(section);

      const dialog = await pressItem();
      expect(dialog.getByText(START_OVER_DESCRIPTION)).toBeInTheDocument();
    });

    it.each(
      (['FAILED', 'CANCELLED'] as const).flatMap((status) =>
        PAGES.map((page) => [status, page] as const),
      ),
    )(
      'starts a %s intent over from %s for a member who confirms, and reads it again',
      async (status, section) => {
        space.role = 'member';
        get.mockResolvedValue(nativeDetail(status));
        const answer = heldStart();
        renderSection(section);
        await screen.findByRole('heading', { name: 'Health endpoint' });
        const reads = get.mock.calls.length;

        const dialog = await pressItem();
        await userEvent.click(dialog.getByRole('button', { name: 'Start over' }));

        await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        expect(start.mock.calls[0]).toEqual(STARTS_OVER);
        // While the request is open the dialog stays, and takes no second press.
        expect(dialog.getByRole('button', { name: 'Start over' })).toHaveAttribute(
          'aria-busy',
          'true',
        );
        expect(dialog.getByRole('button', { name: 'Start over' })).toBeDisabled();
        expect(dialog.getByRole('button', { name: 'Keep workspace' })).toBeDisabled();

        answer();

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
        // The page shows what it read: the intent starts, and nothing is left to start over.
        await waitFor(() => expect(screen.getAllByText(/^Starting/).length).toBeGreaterThan(0));
        expect(screen.queryByText(/^Failed — /)).toBeNull();
        expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
        await openMenu();
        expect(startOverItem()).toBeNull();
        expect(start).toHaveBeenCalledTimes(1);
      },
    );

    it.each(PAGES)(
      'holds the Resume of the line on %s while the start over runs, and does not show it as running',
      async (section) => {
        get.mockResolvedValue(nativeDetail('FAILED'));
        const answer = heldStart();
        renderSection(section);
        await screen.findByText(WHY_IT_FAILED);

        const dialog = await pressItem();
        await userEvent.click(dialog.getByRole('button', { name: 'Start over' }));
        await waitFor(() => expect(start).toHaveBeenCalledTimes(1));

        // The page is behind the dialog, so it is read with what is hidden.
        const resume = screen.getByRole('button', { name: 'Resume', hidden: true });
        expect(resume).toBeDisabled();
        expect(resume).not.toHaveAttribute('aria-busy', 'true');

        answer();
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      },
    );

    it.each(PAGES)(
      'shows on %s what the server answers to a start over it refuses, and can be pressed again',
      async (section) => {
        get.mockResolvedValue(nativeDetail('FAILED'));
        start.mockRejectedValueOnce(new ApiError(409, REFUSED));
        renderSection(section);

        await userEvent.click((await pressItem()).getByRole('button', { name: 'Start over' }));

        expect(await screen.findByText(REFUSED)).toBeInTheDocument();
        expect(screen.queryByText(FALLBACK)).toBeNull();
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        // The failure stays on the page, and so do both ways out of it.
        expect(screen.getByText(WHY_IT_FAILED)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled());

        start.mockResolvedValue({});
        await userEvent.click((await pressItem()).getByRole('button', { name: 'Start over' }));
        await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
        expect(start.mock.calls[1]).toEqual(STARTS_OVER);
        await waitFor(() => expect(screen.queryByText(REFUSED)).toBeNull());
      },
    );

    it.each(PAGES)(
      'says on %s that the start over failed when the refusal carries no message',
      async (section) => {
        get.mockResolvedValue(nativeDetail('CANCELLED'));
        start.mockRejectedValue(WITHOUT_MESSAGE);
        renderSection(section);

        await userEvent.click((await pressItem()).getByRole('button', { name: 'Start over' }));

        expect(await screen.findByText(FALLBACK)).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await openMenu();
        expect(startOverItem()).not.toHaveAttribute('aria-disabled');
      },
    );

    it.each(
      (['FAILED', 'CANCELLED'] as const).flatMap((status) =>
        PAGES.map((page) => [status, page] as const),
      ),
    )(
      'shows a viewer the item of a %s intent on %s, disabled with the reason, and a press sends nothing',
      async (status, section) => {
        space.role = 'viewer';
        get.mockResolvedValue(nativeDetail(status));
        renderSection(section);

        await openMenu();
        const item = screen.getByRole('menuitem', { name: /^Start over/ });
        expect(item).toHaveAttribute('aria-disabled', 'true');
        expect(item).toHaveTextContent(VIEW_ONLY);
        await userEvent.click(item);

        expect(screen.queryByRole('alertdialog')).toBeNull();
        expectNothingSent();
      },
    );
  });

  describe('on the failure line', () => {
    it.each(PAGES)(
      'stands on %s in the place of Resume for a workspace that lost a checkout',
      async (section) => {
        get.mockResolvedValue(checkoutMissing());
        renderSection(section);

        expect(await screen.findByText(CHECKOUT_MISSING)).toBeInTheDocument();
        // One action, as the line always has.
        expect(lineActions()).toEqual(['Start over']);
        expect(lineButton()).toBeEnabled();
        expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
        expectNothingSent();
      },
    );

    it.each(PAGES)(
      'asks on %s the question of the menu, and "Keep workspace" leaves everything as it is',
      async (section) => {
        get.mockResolvedValue(checkoutMissing({ metrics: [spent] }));
        renderSection(section);

        const dialog = await pressLine();
        expect(
          dialog.getByText(`${START_OVER_DESCRIPTION} So far this intent has cost $0.42.`),
        ).toBeInTheDocument();
        expect(screen.getByRole('alertdialog')).not.toHaveTextContent(/stage|workflow/i);
        const keep = dialog.getByRole('button', { name: 'Keep workspace' });
        await waitFor(() => expect(keep).toHaveFocus());
        expect(dialog.getByRole('button', { name: 'Start over' })).toHaveClass('bg-destructive');
        expectNothingSent();

        await userEvent.click(keep);

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        expectNothingSent();
        expect(screen.getByText(CHECKOUT_MISSING)).toBeInTheDocument();
        expect(lineActions()).toEqual(['Start over']);
        expect(lineButton()).toBeEnabled();
      },
    );

    it.each(PAGES)(
      'starts the intent over from the line on %s for a member who confirms, and reads it again',
      async (section) => {
        space.role = 'member';
        get.mockResolvedValue(checkoutMissing());
        const answer = heldStart();
        renderSection(section);
        await screen.findByText(CHECKOUT_MISSING);
        const reads = get.mock.calls.length;

        const dialog = await pressLine();
        await userEvent.click(dialog.getByRole('button', { name: 'Start over' }));

        await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        expect(start.mock.calls[0]).toEqual(STARTS_OVER);
        // The button of the line runs, and takes no second press meanwhile.
        await waitFor(() => expect(lineButton()).toHaveAttribute('aria-busy', 'true'));
        expect(lineButton()).toBeDisabled();

        answer();

        await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
        await waitFor(() => expect(screen.queryByText(CHECKOUT_MISSING)).toBeNull());
        expect(screen.getAllByText(/^Starting/).length).toBeGreaterThan(0);
        expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
        expect(start).toHaveBeenCalledTimes(1);
      },
    );

    it.each(PAGES)(
      'shows on %s what the server answers to a start over it refuses, and can be pressed again',
      async (section) => {
        get.mockResolvedValue(checkoutMissing());
        start.mockRejectedValueOnce(new ApiError(409, REFUSED));
        renderSection(section);

        await userEvent.click((await pressLine()).getByRole('button', { name: 'Start over' }));

        expect(await screen.findByText(REFUSED)).toBeInTheDocument();
        expect(screen.queryByText(FALLBACK)).toBeNull();
        expect(screen.getByText(CHECKOUT_MISSING)).toBeInTheDocument();
        await waitFor(() => expect(lineButton()).toBeEnabled());

        start.mockResolvedValue({});
        await userEvent.click((await pressLine()).getByRole('button', { name: 'Start over' }));
        await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
        expect(start.mock.calls[1]).toEqual(STARTS_OVER);
        await waitFor(() => expect(screen.queryByText(REFUSED)).toBeNull());
      },
    );

    it.each(PAGES)(
      'says on %s that the start over failed when the refusal carries no message',
      async (section) => {
        get.mockResolvedValue(checkoutMissing());
        start.mockRejectedValue(WITHOUT_MESSAGE);
        renderSection(section);

        await userEvent.click((await pressLine()).getByRole('button', { name: 'Start over' }));

        expect(await screen.findByText(FALLBACK)).toBeInTheDocument();
        expect(screen.queryByText('Failed to resume the run')).toBeNull();
        await waitFor(() => expect(lineButton()).toBeEnabled());
      },
    );

    it.each(PAGES)(
      'shows a viewer the button on %s, and a press sends nothing',
      async (section) => {
        space.role = 'viewer';
        get.mockResolvedValue(checkoutMissing());
        renderSection(section);
        await screen.findByText(CHECKOUT_MISSING);

        expect(lineActions()).toEqual(['Start over']);
        expect(lineButton()).toBeDisabled();
        await userEvent.click(lineButton());

        expect(screen.queryByRole('alertdialog')).toBeNull();
        expectNothingSent();
      },
    );

    it.each(
      (['native_turn_timeout', 'checkout_failed', 'native_workspace_not_emptied'] as const).flatMap(
        (code) => PAGES.map((page) => [code, page] as const),
      ),
    )(
      'leaves Resume as it was for a run that failed with %s, on %s, beside the item of the menu',
      async (code, section) => {
        get.mockResolvedValue(failedWith(nativeDetail('FAILED'), code));
        start.mockResolvedValue({});
        renderSection(section);
        await screen.findByText(/^Failed — /);

        // The start over of such a run is in the menu, and not on the line.
        expect(lineActions()).toEqual(['Resume']);
        await openMenu();
        expect(startOverItem()).not.toBeNull();
        await userEvent.keyboard('{Escape}');
        expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();

        await userEvent.click(lineButton());
        const dialog = within(await screen.findByRole('alertdialog', { name: 'Resume this run?' }));
        expect(dialog.getByText(RESUME_DESCRIPTION)).toBeInTheDocument();
        // A resume discards nothing: its cancel and its action are the plain ones.
        expect(dialog.getByRole('button', { name: 'Keep run' })).toBeInTheDocument();
        expect(dialog.queryByRole('button', { name: 'Keep workspace' })).toBeNull();
        const resume = dialog.getByRole('button', { name: 'Resume' });
        expect(resume).not.toHaveClass('bg-destructive');
        await userEvent.click(resume);

        await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        // The route takes the intent and nothing else: no word of a start over.
        expect(start.mock.calls[0]).toEqual(['p1', 'i1']);
      },
    );

    it.each(PAGES)(
      'keeps Resume on %s for an intent that was started and never picked up',
      async (section) => {
        get.mockResolvedValue(neverPickedUp(nativeDetail('CREATED')));
        renderSection(section);
        await screen.findByText(/^Stalled before the run started — never picked up/);

        expect(lineActions()).toEqual(['Resume']);
      },
    );

    it.each(PAGES)(
      'leaves a failed platform intent its restart on %s, in its words, for the same reason',
      async (section) => {
        get.mockResolvedValue(failedWith(platformDetail('FAILED'), 'native_checkout_missing'));
        start.mockResolvedValue({});
        renderSection(section);

        // A platform intent does not read the reasons of a native run.
        expect(
          await screen.findByText(
            'Failed before the first stage — The run stopped because of an internal error.',
          ),
        ).toBeInTheDocument();
        expect(lineActions()).toEqual(['Restart workflow']);
        await userEvent.click(lineButton());
        const dialog = within(
          await screen.findByRole('alertdialog', {
            name: 'Restart this workflow from the beginning?',
          }),
        );
        expect(
          dialog.getByText(
            'A new run starts and agents begin working — and spending — again. The failed run stays in history.',
          ),
        ).toBeInTheDocument();
        expect(dialog.getByRole('button', { name: 'Keep run' })).toBeInTheDocument();
        const restart = dialog.getByRole('button', { name: 'Restart workflow' });
        expect(restart).not.toHaveClass('bg-destructive');
        await userEvent.click(restart);

        await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        expect(start.mock.calls[0]).toEqual(['p1', 'i1']);
      },
    );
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
  const RUNNING_DOT = 'bg-agent-running';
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

  it('says that the progress of a run could not be read, which is why its pages show no stages', async () => {
    const UNREAD = 'The progress of the run could not be read, so its stages are not shown';
    get.mockResolvedValue(
      nativeDetail('RUNNING', {
        events: [
          runEvent('w2', 'v2.workspace.initialized', 'Workspace prepared', 3),
          runEvent('u1', 'v2.native.progressUnread', UNREAD, 1),
        ],
      }),
    );
    renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));

    // The words of the backend are the line, said once, with the dot of a notice.
    const unread = await panel.findByText(UNREAD);
    expect(panel.getAllByText(UNREAD)).toHaveLength(1);
    expect(dotOf(unread)).toHaveClass(WAITING_DOT);
    expect(panel.queryByText(/^Native: /)).toBeNull();
    // The run goes on: it is no error of it, and nothing a member answers.
    await userEvent.click(panel.getByRole('radio', { name: 'Errors' }));
    expect(panel.queryByText(UNREAD)).toBeNull();
    await userEvent.click(panel.getByRole('radio', { name: 'Questions' }));
    expect(panel.queryByText(UNREAD)).toBeNull();
    // An intent whose progress cannot be read has no plan.
    expect(screen.queryByTestId('intent-phase-breadcrumb')).toBeNull();
    expect(screen.queryByTestId('intent-phase-breadcrumb-placeholder')).toBeNull();
  });

  it('shows who resumed a run as the line of its entry, with the colour of work that goes on', async () => {
    get.mockResolvedValue(
      nativeDetail('RUNNING', {
        events: [
          runEvent('f1', 'v2.execution.failed', 'native_turn_timeout', 3),
          runEvent('r1', 'v2.native.resumed', 'Run resumed by Ada Lovelace', 1),
        ],
      }),
    );
    renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));

    const resumed = await panel.findByText('Run resumed by Ada Lovelace');
    expect(dotOf(resumed)).toHaveClass(RUNNING_DOT);
    // The summary is the line and is said once: no second line repeats it.
    expect(panel.getAllByText(/Run resumed/)).toHaveLength(1);
    expect(panel.queryByText(/^Native: /)).toBeNull();
    // It stands with the run it follows.
    expect(panel.getByText('Run failed')).toBeInTheDocument();
  });

  it('shows who started a run over as the line of its entry, with the colour of work that goes on', async () => {
    get.mockResolvedValue(
      nativeDetail('SUCCEEDED', {
        events: [
          runEvent('f1', 'v2.execution.failed', 'native_checkout_missing', 9),
          runEvent('o1', 'v2.native.startedOver', 'Run started over by Ada Lovelace', 7),
          runEvent('w1', 'v2.workspace.initializing', PREPARING, 6),
          runEvent('w2', 'v2.workspace.initialized', 'Workspace prepared', 5),
          runEvent('w3', 'v2.native.installed', INSTALLED, 4),
          runEvent(
            's1',
            'v2.execution.succeeded',
            'Completed after 1 run of the agent since it was started over',
            1,
          ),
        ],
      }),
    );
    renderSection('Work');
    const panel = within(await screen.findByTestId('activity-panel'));

    const startedOver = await panel.findByText('Run started over by Ada Lovelace');
    expect(dotOf(startedOver)).toHaveClass(RUNNING_DOT);
    // The summary is the line and is said once: no second line repeats it.
    expect(panel.getAllByText(/Run started over/)).toHaveLength(1);
    expect(panel.queryByText(/^Native: /)).toBeNull();
    // It stands between the failure it follows and the work that came after it.
    const failed = panel.getByText('Run failed');
    const installed = panel.getByText('Methodology installed');
    const completed = panel.getByText('Run completed');
    expect(isAbove(completed, installed)).toBe(true);
    expect(isAbove(installed, startedOver)).toBe(true);
    expect(isAbove(startedOver, failed)).toBe(true);
    expect(
      panel.getByText(
        'A repository checkout is missing from the workspace of this intent, so the run cannot be resumed.',
      ),
    ).toBeInTheDocument();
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
    // Its agent may still work: the route refuses to start it again, so the
    // line that says it stalled offers no Resume.
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// What only the stage engine of a platform intent serves. The API refuses
// these actions for a native intent, and its pages do not render their
// controls. Each case gives the native intent what makes the control render
// for a platform intent, and the platform intent beside it shows that it does.
// ---------------------------------------------------------------------------
describe('the actions of the stage engine on the pages of a native intent', () => {
  const PAGES = ['Work', 'Overview'] as const;
  const PAST_DRAFT: Status[] = [
    'CREATED',
    'RUNNING',
    'WAITING',
    'FAILED',
    'SUCCEEDED',
    'CANCELLED',
  ];

  describe('in the menu of the intent', () => {
    const RESHAPE_REFUSED = 'Only while the run is waiting or has failed';
    const EXPORT_REFUSED = 'Not available before the workflow starts';
    const STILL_RUNNING = 'The engine still reports this run as running.';

    // The menu of an owner, opened once the page has read that release pinning is on.
    const openMenu = async () => {
      await screen.findByRole('heading', { name: 'Health endpoint' });
      await waitFor(() => expect(sharedChannels).toHaveBeenCalled());
      await act(async () => {
        await sharedChannels.mock.results[0].value;
      });
      await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));
      await screen.findByRole('menuitem', { name: 'Intent configuration' });
    };
    // Every item as a member reads it: its label, and its reason where it is disabled.
    const menuItems = () => screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());

    const NATIVE_MENU: [Status, string[]][] = [
      ['CREATED', ['Intent configuration', 'Audit', 'Cancel run', 'Delete intent']],
      ['RUNNING', ['Intent configuration', 'Audit', 'Cancel run']],
      ['WAITING', ['Intent configuration', 'Audit', 'Cancel run', 'Delete intent']],
      [
        'FAILED',
        ['Intent configuration', 'Audit', 'Start over', 'Close failed run', 'Delete intent'],
      ],
      ['SUCCEEDED', ['Intent configuration', 'Audit', 'Delete intent']],
      ['CANCELLED', ['Intent configuration', 'Audit', 'Start over', 'Delete intent']],
    ];

    it.each(
      NATIVE_MENU.flatMap(([status, items]) => PAGES.map((page) => [status, page, items] as const)),
    )(
      'offers a %s native intent on %s neither the reshape, the download nor the rerun',
      async (status, section, items) => {
        sharedChannels.mockResolvedValue({ pinningEnabled: true });
        get.mockResolvedValue(nativeDetail(status));
        renderSection(section);

        await openMenu();
        expect(menuItems()).toEqual(items);
        expect(screen.getAllByRole('separator')).toHaveLength(1);
      },
    );

    it('offers a native draft on Overview none of the three', async () => {
      sharedChannels.mockResolvedValue({ pinningEnabled: true });
      get.mockResolvedValue(nativeDetail('DRAFT'));
      renderSection('Overview');
      await screen.findByText('Draft — not started yet');

      await openMenu();
      expect(menuItems()).toEqual(['Intent configuration', 'Audit', 'Delete intent']);
    });

    // The menu of a platform intent, as it was: the same items, in the same
    // order, with the same reasons.
    const platformMenu = (reshape: string, download: string, runItems: string[]) => [
      'Intent configuration',
      `Reshape remaining stages${reshape}`,
      `Download workspace${download}`,
      'Audit',
      'Rerun intent with another AI-DLC version',
      ...runItems,
    ];
    const PLATFORM_MENU: [Status, string[]][] = [
      ['CREATED', platformMenu(RESHAPE_REFUSED, EXPORT_REFUSED, ['Cancel run', 'Delete intent'])],
      ['RUNNING', platformMenu(RESHAPE_REFUSED, '', [`Cancel run${STILL_RUNNING}`])],
      ['WAITING', platformMenu('', '', ['Cancel run', 'Delete intent'])],
      ['FAILED', platformMenu('', '', ['Close failed run', 'Delete intent'])],
      ['SUCCEEDED', platformMenu(RESHAPE_REFUSED, '', ['Delete intent'])],
      ['CANCELLED', platformMenu(RESHAPE_REFUSED, '', ['Delete intent'])],
    ];

    it.each(
      PLATFORM_MENU.flatMap(([status, items]) =>
        PAGES.map((page) => [status, page, items] as const),
      ),
    )('keeps the menu of a %s platform intent on %s as it was', async (status, section, items) => {
      sharedChannels.mockResolvedValue({ pinningEnabled: true });
      get.mockResolvedValue(platformDetail(status));
      renderSection(section);

      await openMenu();
      expect(menuItems()).toEqual(items);
      expect(screen.getAllByRole('separator')).toHaveLength(1);
    });

    it('keeps the menu of a platform draft on Overview as it was', async () => {
      sharedChannels.mockResolvedValue({ pinningEnabled: true });
      get.mockResolvedValue(platformDetail('DRAFT'));
      renderSection('Overview');
      await screen.findByText('Draft — not started yet');

      await openMenu();
      expect(menuItems()).toEqual(platformMenu(RESHAPE_REFUSED, EXPORT_REFUSED, ['Delete intent']));
    });

    it.each(PAGES)(
      'keeps the rerun out of the menu of a platform intent on %s while release pinning is off',
      async (section) => {
        get.mockResolvedValue(platformDetail('WAITING'));
        renderSection(section);

        await openMenu();
        expect(menuItems()).toEqual([
          'Intent configuration',
          'Reshape remaining stages',
          'Download workspace',
          'Audit',
          'Cancel run',
          'Delete intent',
        ]);
      },
    );
  });

  // An answered question that the reader may decide on: a platform intent
  // offers to correct the answer until it has ended.
  describe('a correction of an answer', () => {
    const REVISABLE: Status[] = ['CREATED', 'RUNNING', 'WAITING', 'FAILED'];
    const answered = (detail: typeof nativeDetail | typeof platformDetail, status: Status) =>
      detail(status, {
        gates: [
          {
            ...nativeGate(),
            status: 'answered',
            answer: { answers: [{ selectedOptions: [], freeText: 'the small plan' }] },
            answeredBy: 'u1',
            answeredByName: 'Alex',
            answeredAt: ago(2 * MINUTE),
          },
        ],
      });
    // The answer as a member opens it under the past questions.
    const openAnswer = async () => {
      await userEvent.click(
        await screen.findByRole('button', { name: /Past questions & corrections/ }),
      );
      const row = within(await screen.findByTestId('history-row-native-question'));
      await userEvent.click(row.getByRole('button', { name: /Which plan should this run\?/ }));
      expect(row.getByText('the small plan')).toBeInTheDocument();
      await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());
      return row;
    };

    it.each(REVISABLE)('is not offered on Work of a %s native intent', async (status) => {
      space.role = 'member';
      get.mockResolvedValue(answered(nativeDetail, status));
      renderSection('Work');

      const row = await openAnswer();
      // The member may decide on the question: that is not what holds it back.
      await act(async () => {
        await getResponsibilities.mock.results[0].value;
      });
      expect(row.queryByRole('button', { name: 'Revise answer' })).toBeNull();
      expect(row.queryByPlaceholderText('What should the agent do differently?')).toBeNull();
    });

    it.each(REVISABLE)('is still offered on Work of a %s platform intent', async (status) => {
      space.role = 'member';
      get.mockResolvedValue(answered(platformDetail, status));
      renderSection('Work');

      const row = await openAnswer();
      expect(await row.findByRole('button', { name: 'Revise answer' })).toBeEnabled();
    });
  });

  // A unit whose pull request is in review: a platform intent offers to hand
  // the comments of the review to the agent.
  describe('the feedback of a review on a unit', () => {
    const inReview = {
      unitPlan: {
        units: [{ slug: 'health-route', dependsOn: [] }],
        batches: [['health-route']],
        unitCount: 1,
        skipMatrix: {},
        walkingSkeleton: 'health-route',
        autonomyMode: 'autonomous',
        promotedAt: null,
      },
      units: [
        {
          sectionIndex: 1,
          slug: 'health-route',
          dependsOn: [],
          state: 'PR_READY',
          batchIndex: 0,
          branch: 'aidlc/health-endpoint--s1-unit-health-route',
          startedAt: ago(15 * MINUTE),
          mergedAt: null,
          failureReason: null,
          blockedOn: null,
          updatedAt: ago(3 * MINUTE),
        },
      ],
      unitPrs: [
        {
          sectionIndex: 1,
          unitSlug: 'health-route',
          repository: 'acme/shop',
          provider: 'github',
          providerId: '101',
          number: 7,
          url: 'https://example.test/acme/shop/pull/7',
          sourceBranch: 'aidlc/health-endpoint--s1-unit-health-route',
          targetBranch: 'aidlc/health-endpoint',
          headSha: 'a',
          readyHeadSha: 'a',
          targetSha: 'b',
          state: 'READY',
          mergeable: true,
          commentCount: 2,
          repositoryOutcome: null,
          createdAt: ago(10 * MINUTE),
          updatedAt: ago(3 * MINUTE),
          mergedAt: null,
          closedAt: null,
        },
      ],
    };
    // The card of the unit is on the page, with its pull request.
    const unitCard = async () => {
      expect(await screen.findByText('Health Route')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open acme/shop pull request' })).toBeInTheDocument();
    };

    it.each(PAST_DRAFT)('is not offered on Work of a %s native intent', async (status) => {
      get.mockResolvedValue(nativeDetail(status, inReview));
      renderSection('Work');

      await unitCard();
      expect(screen.queryByRole('button', { name: 'Address feedback' })).toBeNull();
    });

    it.each(PAST_DRAFT)('is still offered on Work of a %s platform intent', async (status) => {
      get.mockResolvedValue(platformDetail(status, inReview));
      renderSection('Work');

      await unitCard();
      expect(screen.getByRole('button', { name: 'Address feedback' })).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// A native intent with a plan and stage rows. At the end of a turn the backend
// writes what the run reported: the plan onto the intent, and one row for
// every stage the plan runs. The pages then show the stages in the views that
// show the stages of a platform intent, and keep the controls of the stage
// engine away. The plan below is what a run with the scope "poc" reports: it
// runs 8 of 33 stages. The pages take the names of phases and stages from it.
// ---------------------------------------------------------------------------

type RowState = 'PENDING' | 'RUNNING' | 'WAITING_FOR_HUMAN' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';

const PLAN_PHASES = [
  ['initialization', 'Initialization'],
  ['ideation', 'Ideation'],
  ['inception', 'Inception'],
  ['construction', 'Construction'],
  ['operation', 'Operation'],
].map(([phaseId, name], index) => ({
  phaseId,
  name,
  kind: 'phase',
  path: `0${index + 1}`,
  parentPath: null,
  order: index + 1,
}));

// Every stage of the plan in its order: the path of its phase, its id, and
// whether the scope "poc" runs it.
const PLAN_STAGES: [phasePath: string, stageId: string, runs: boolean][] = [
  ['01', 'workspace-scaffold', true],
  ['01', 'workspace-detection', true],
  ['01', 'state-init', true],
  ['02', 'intent-capture', true],
  ['02', 'market-research', false],
  ['02', 'feasibility', false],
  ['02', 'scope-definition', false],
  ['02', 'team-formation', false],
  ['02', 'rough-mockups', false],
  ['02', 'approval-handoff', false],
  ['03', 'reverse-engineering', true],
  ['03', 'practices-discovery', false],
  ['03', 'requirements-analysis', true],
  ['03', 'user-stories', false],
  ['03', 'refined-mockups', false],
  ['03', 'domain-design', false],
  ['03', 'units-generation', false],
  ['03', 'contract-design', false],
  ['03', 'delivery-planning', false],
  ['04', 'functional-design', false],
  ['04', 'nfr-requirements', false],
  ['04', 'nfr-design', false],
  ['04', 'infrastructure-design', false],
  ['04', 'code-generation', true],
  ['04', 'build-and-test', true],
  ['04', 'ci-pipeline', false],
  ['05', 'deployment-pipeline', false],
  ['05', 'environment-provisioning', false],
  ['05', 'deployment-execution', false],
  ['05', 'observability-setup', false],
  ['05', 'incident-response', false],
  ['05', 'performance-validation', false],
  ['05', 'feedback-optimization', false],
];
const RUN_STAGES = PLAN_STAGES.filter(([, , runs]) => runs).map(([, stageId]) => stageId);

const planNodes = () =>
  PLAN_STAGES.map(([phasePath, stageId], index) => ({ stageId, phasePath, order: index + 1 }));
const planGrid = () => ({
  poc: Object.fromEntries(
    PLAN_STAGES.map(([, stageId, runs]) => [stageId, runs ? 'EXECUTE' : 'SKIP']),
  ),
});

// The plan on the detail of a native intent.
const nativePlan = () => ({
  phases: PLAN_PHASES,
  scopeGrid: planGrid(),
  graph: { nodes: planNodes(), edges: [] },
});

// The row the backend writes for a stage: its state, and nothing else of it.
const stageRow = (stageId: string, state: RowState) => {
  const index = PLAN_STAGES.findIndex(([, id]) => id === stageId);
  const phasePath = PLAN_STAGES[index][0];
  return {
    stageInstanceId: `si-${(index + 1).toString(16).padStart(16, '0')}`,
    stageId,
    phase: PLAN_PHASES.find((phase) => phase.path === phasePath)!.phaseId,
    state,
    attempt: 0,
    cli: null,
    resolvedModel: null,
    runtimeError: null,
    startedAt: null,
    completedAt: null,
    updatedAt: ago(2 * MINUTE),
    waitMs: 0,
    parkedAt: null,
    pendingHumanTaskId: null,
    unitSlug: null,
    sectionIndex: null,
  };
};

// The rows of a run that is at one stage: every stage before it is done, the
// ones after it have not started. `others` puts single stages in another state.
const rowsAt = (stageId: string, state: RowState, others: Record<string, RowState> = {}) => {
  const at = RUN_STAGES.indexOf(stageId);
  return RUN_STAGES.map((id, index) =>
    stageRow(id, others[id] ?? (index < at ? 'SUCCEEDED' : index === at ? state : 'PENDING')),
  );
};

// A detail whose run is at that stage: the stage the intent names as current,
// with the rows that go with it.
type AnyDetail = { intent: Record<string, unknown>; [key: string]: unknown };
function atStage(
  detail: AnyDetail,
  stageId: string,
  state: RowState,
  others: Record<string, RowState> = {},
) {
  const row = stageRow(stageId, state);
  return {
    ...detail,
    intent: { ...detail.intent, scope: 'poc', currentPhase: row.phase, currentStage: stageId },
    stages: rowsAt(stageId, state, others),
  };
}

// A native intent with that plan, at that stage.
const planned = (
  status: Status,
  stageId: string,
  state: RowState,
  detailOver: Record<string, unknown> = {},
  others: Record<string, RowState> = {},
  pendingHumanTaskId: string | null = null,
) => ({
  ...atStage(nativeDetail(status, detailOver, pendingHumanTaskId), stageId, state, others),
  plan: nativePlan(),
});

// The same question, and the stage that waits for its answer.
const plannedWaiting = (stageId = 'requirements-analysis', others: Record<string, RowState> = {}) =>
  planned(
    'WAITING',
    stageId,
    'WAITING_FOR_HUMAN',
    { gates: [nativeGate()] },
    others,
    'native-question',
  );

// What the workflow of a platform intent compiles to, with the same stages.
const compiledPlan = (scopeGrid: Record<string, unknown> = planGrid()) => ({
  scopeGrid,
  autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
  graph: {
    nodes: planNodes(),
    edges: [],
    cycles: [],
    danglingConsumes: [],
    orphanProduces: [],
    unknownArtifacts: [],
    acyclic: true,
  },
  rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
});

// The same stages on a platform intent: its workflow answers with that plan,
// and its rows are those of the stage engine.
const platformPlanned = (
  status: Status,
  stageId: string,
  state: RowState,
  detailOver: Record<string, unknown> = {},
  others: Record<string, RowState> = {},
) => {
  compiled.mockResolvedValue(compiledPlan());
  workflowGet.mockResolvedValue({ id: 'aidlc-v2', phases: PLAN_PHASES });
  return atStage(platformDetail(status, detailOver), stageId, state, others);
};

// The phases of the bar as a member reads them: the name, and what is done.
const barPhases = () =>
  within(screen.getByTestId('intent-phase-breadcrumb'))
    .getAllByRole('button')
    .map((phase) => phase.textContent);
// The popover of one phase of the bar.
const openBarPhase = async (name: string) => {
  const bar = within(await screen.findByTestId('intent-phase-breadcrumb'));
  await userEvent.click(bar.getByRole('button', { name: new RegExp(`^${name}`) }));
  return within(await screen.findByRole('dialog'));
};
// What the popover says of one stage: its name, and where it stands.
const barStage = (popover: ReturnType<typeof within>, name: string) =>
  popover.getByText(name).closest('div') as HTMLElement;

// The stage list of Overview. A phase that holds nothing to act on is folded.
const stageList = async () => {
  const heading = await screen.findByText('Execution progress');
  return within(heading.closest('[class*="rounded"]')!.parentElement as HTMLElement);
};
const stageButton = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
// The name of a phase follows the mark of what its stages need, where it has one.
const openPhase = async (name: string) => {
  const phase = screen.getByRole('button', { name: new RegExp(`${name}$`) });
  if (phase.getAttribute('aria-expanded') !== 'true') await userEvent.click(phase);
};

// A stage of the list with what it shows below its row once it is open.
const stageOf = (name: string) =>
  within(stageButton(name).parentElement!.parentElement as HTMLElement);
const openStage = async (name: string) => {
  if (stageButton(name).getAttribute('aria-expanded') !== 'true') {
    await userEvent.click(stageButton(name));
  }
  return stageOf(name);
};

const NOT_FOR_EACH_STAGE =
  'Output and usage of this run are kept for the run as a whole, not for each stage.';
const noWorkflowIsRead = () => {
  expect(compiled).not.toHaveBeenCalled();
  expect(workflowGet).not.toHaveBeenCalled();
};

describe('the stages of a native intent that has a plan', () => {
  const usage = {
    stageInstanceId: null,
    tokensInput: 1200,
    tokensOutput: 300,
    costUsd: 0.25,
    cli: 'claude',
    model: 'model-x',
    timestamp: ago(2 * MINUTE),
  };
  const running = (detailOver: Record<string, unknown> = {}) =>
    planned('RUNNING', 'requirements-analysis', 'RUNNING', detailOver);

  it('shows the phases of its plan on Work, with what is done in each, and waits for nothing', async () => {
    get.mockResolvedValue(running());

    const { container } = renderSection('Work');

    await screen.findByTestId('intent-phase-breadcrumb');
    // The phase of the workspace is left out, and so is the phase the scope
    // runs no stage of. Each phase reads its name, then its count.
    expect(barPhases()).toEqual([
      'Ideation1 of 1 stage done',
      'Inception1 of 2 stages done',
      'Construction0 of 2 stages done',
    ]);
    expect(screen.getByLabelText('Scope: POC')).toBeInTheDocument();
    expect(skeletons(container)).toHaveLength(0);
    expect(screen.queryByTestId('intent-phase-breadcrumb-placeholder')).toBeNull();
    expect(screen.queryByText(/Setting up workspace/)).toBeNull();

    const popover = await openBarPhase('Inception');
    expect(popover.getByRole('heading', { name: 'Inception' })).toBeInTheDocument();
    expect(popover.getByText('1 resolved · 1 running · 0 pending')).toBeInTheDocument();
    expect(barStage(popover, 'Reverse Engineering')).toHaveTextContent(/done$/);
    expect(barStage(popover, 'Requirements Analysis')).toHaveTextContent(/running$/);
    // The stages the scope leaves out are counted, and not listed.
    expect(popover.getByText('7 stages are outside this selection.')).toBeInTheDocument();
    expect(popover.queryByText('User Stories')).toBeNull();
    noWorkflowIsRead();
  });

  it('lists its stages on Overview in their states, with the ones its scope leaves out folded', async () => {
    get.mockResolvedValue(running({ metrics: [usage] }));

    const { container } = renderSection('Overview');

    await stageList();
    expect(skeletons(container)).toHaveLength(0);
    expect(screen.queryByText('No stages resolved yet.')).toBeNull();
    // The phase the run is in is open. The others open on a click.
    expect(stageButton('Reverse Engineering')).toHaveTextContent('Completed');
    expect(stageButton('Requirements Analysis')).toHaveTextContent('Running');
    await openPhase('Initialization');
    for (const name of ['Workspace Scaffold', 'Workspace Detection', 'State Init']) {
      expect(stageButton(name)).toHaveTextContent('Completed');
    }
    await openPhase('Ideation');
    expect(stageButton('Intent Capture')).toHaveTextContent('Completed');
    await openPhase('Construction');
    expect(stageButton('Code Generation')).toHaveTextContent('Not started');
    expect(stageButton('Build and Test')).toHaveTextContent('Not started');
    // No phase for the one the scope runs nothing of.
    expect(screen.queryByRole('button', { name: /^Operation/ })).toBeNull();

    const fold = screen.getByRole('button', { name: /25 stages not selected/ });
    expect(screen.getByText('Left out by the POC scope')).toBeInTheDocument();
    expect(screen.queryByText('Market Research')).toBeNull();
    await userEvent.click(fold);
    expect(screen.getByText('Market Research')).toBeInTheDocument();
    expect(screen.getByText('Feedback Optimization')).toBeInTheDocument();

    // The stages of the workspace are not counted, as for a platform intent.
    const stagesRun = screen.getByText('Stages run').parentElement as HTMLElement;
    expect(stagesRun).toHaveTextContent('2 of 5');
    noWorkflowIsRead();
  });

  it('opens its stages by phase from the stage list, and calls them no dependencies', async () => {
    get.mockResolvedValue(running());
    renderSection('Overview');
    await stageList();

    expect(screen.queryByRole('button', { name: 'View stage dependencies' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'View stages by phase' }));

    const sheet = within(await screen.findByRole('dialog', { name: 'Stages by phase' }));
    expect(sheet.getByText('2 of 5 stages completed · 25 stages not selected')).toBeInTheDocument();
    expect(sheet.queryByText(/dependenc/i)).toBeNull();
    // The phases of the plan are the columns: none of a workflow stands in.
    expect(await sheet.findByText('Requirements Analysis')).toBeInTheDocument();
    for (const column of ['Ideation', 'Inception', 'Construction']) {
      expect(sheet.getByText(column)).toBeInTheDocument();
    }
    for (const absent of ['Initialization', 'Operation', '1 · Init', '5 · Operation']) {
      expect(sheet.queryByText(absent)).toBeNull();
    }
    expect(sheet.queryByText('Workspace Scaffold')).toBeNull();
  });

  const openConfiguration = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Intent configuration' }));
    return within(await screen.findByRole('dialog', { name: 'Intent configuration' }));
  };
  // The value that stands under a label of the dialog.
  const valueOf = (dialog: ReturnType<typeof within>, label: string) =>
    dialog.getByText(label).parentElement as HTMLElement;

  it.each(['Work', 'Overview'] as const)(
    'describes its scope and its selection of stages in the configuration on %s, without a way to reshape',
    async (section) => {
      get.mockResolvedValue(plannedWaiting());
      renderSection(section);

      const dialog = await openConfiguration();

      expect(dialog.getByText('(Native)')).toBeInTheDocument();
      expect(valueOf(dialog, 'Primary repository')).toHaveTextContent('acme/shop');
      expect(valueOf(dialog, 'Scope')).toHaveTextContent('poc');
      expect(valueOf(dialog, 'Selected stages')).toHaveTextContent('5 of 30');
      expect(dialog.queryByRole('button', { name: 'Reshape' })).toBeNull();
      noWorkflowIsRead();
    },
  );

  it('still offers a waiting platform intent with the same stages to reshape them', async () => {
    get.mockResolvedValue(platformPlanned('WAITING', 'requirements-analysis', 'WAITING_FOR_HUMAN'));
    renderSection('Work');
    await screen.findByTestId('intent-phase-breadcrumb');

    const dialog = await openConfiguration();

    expect(valueOf(dialog, 'Scope')).toHaveTextContent('poc');
    expect(valueOf(dialog, 'Selected stages')).toHaveTextContent('5 of 30');
    expect(dialog.getByRole('button', { name: 'Reshape' })).toBeInTheDocument();
    expect(dialog.queryByText('Primary repository')).toBeNull();
  });

  // A run whose methodology names no scope: the grid of its plan is empty, and
  // the run takes every stage.
  const withoutScope = () => {
    const detail = nativeDetail('RUNNING');
    return {
      ...detail,
      intent: {
        ...detail.intent,
        currentPhase: 'inception',
        currentStage: 'requirements-analysis',
      },
      plan: { ...nativePlan(), scopeGrid: {} },
      stages: PLAN_STAGES.map(([, stageId], index) =>
        stageRow(stageId, index < 12 ? 'SUCCEEDED' : index === 12 ? 'RUNNING' : 'PENDING'),
      ),
    };
  };

  it('shows every stage of a plan that names no scope, and speaks of no workflow', async () => {
    get.mockResolvedValue(withoutScope());
    const work = renderSection('Work');

    await screen.findByTestId('intent-phase-breadcrumb');
    expect(barPhases()).toEqual([
      'Ideation7 of 7 stages done',
      'Inception2 of 9 stages done',
      'Construction0 of 7 stages done',
      'Operation0 of 7 stages done',
    ]);
    expect(screen.queryByLabelText(/^Scope:/)).toBeNull();
    const popover = await openBarPhase('Operation');
    expect(popover.getByText('All stages of this phase are selected.')).toBeInTheDocument();
    expect(popover.queryByText(/workflow/i)).toBeNull();
    await userEvent.keyboard('{Escape}');

    const dialog = await openConfiguration();
    expect(valueOf(dialog, 'Scope')).toHaveTextContent('None');
    expect(valueOf(dialog, 'Selected stages')).toHaveTextContent('30 of 30');
    work.unmount();

    clearIntentCache();
    renderSection('Overview');
    await stageList();
    expect(screen.queryByRole('button', { name: /not selected/ })).toBeNull();
    noWorkflowIsRead();
  });

  it('still says of a platform intent that all workflow stages of a phase are selected', async () => {
    const platform = platformPlanned('RUNNING', 'requirements-analysis', 'RUNNING');
    compiled.mockResolvedValue(compiledPlan({}));
    get.mockResolvedValue({
      ...platform,
      intent: { ...platform.intent, scope: null },
      stages: withoutScope().stages,
    });
    renderSection('Work');

    const popover = await openBarPhase('Operation');

    expect(
      popover.getByText('All workflow stages in this phase are selected.'),
    ).toBeInTheDocument();
  });

  it('shows the stages again when a turn that ends reports them, without a reload of the page', async () => {
    get.mockResolvedValue(nativeDetail('RUNNING'));
    renderSection('Overview');
    expect(await screen.findByText(/^Working · last activity/)).toBeInTheDocument();
    expect(screen.queryByText('Execution progress')).toBeNull();

    // The backend wrote the plan and the rows, and says so on the channel.
    get.mockResolvedValue(running());
    act(() => channel.deliver?.({ action: 'agent.stage', intentId: 'i1' }));

    expect(await screen.findByText('Execution progress')).toBeInTheDocument();
    expect(await screen.findByText(/^Working on Requirements Analysis/)).toBeInTheDocument();
    expect(stageButton('Requirements Analysis')).toHaveTextContent('Running');
    noWorkflowIsRead();
  });

  it('takes the stage views away again when the intent is started over and has no plan', async () => {
    get.mockResolvedValue(running());
    renderSection('Overview');
    await stageList();

    get.mockResolvedValue(nativeDetail('CREATED', { events: [] }));
    act(() => channel.deliver?.({ action: 'agent.stage', intentId: 'i1' }));

    await waitFor(() => expect(screen.queryByText('Execution progress')).toBeNull());
    expect(screen.queryByText('No stages resolved yet.')).toBeNull();
    expect(screen.queryByRole('button', { name: /not selected/ })).toBeNull();
  });
});

describe('a stage row of a native intent in every state', () => {
  // The state of the stage "Requirements Analysis", the intent it is found on,
  // and what a member reads: the pill of its row in the stage list, its word in
  // the popover of the bar, and the line of its phase in the bar.
  const CASES: [RowState, () => ReturnType<typeof planned>, string, string, string][] = [
    [
      'PENDING',
      () => planned('RUNNING', 'reverse-engineering', 'RUNNING'),
      'Not started',
      'pending',
      'Inception0 of 2 stages done',
    ],
    [
      'RUNNING',
      () => planned('RUNNING', 'requirements-analysis', 'RUNNING'),
      'Running',
      'running',
      'Inception1 of 2 stages done',
    ],
    [
      'WAITING_FOR_HUMAN',
      () => plannedWaiting(),
      'Waiting for input',
      'running',
      'Inception1 of 2 stages done',
    ],
    [
      'SUCCEEDED',
      () => planned('RUNNING', 'code-generation', 'RUNNING'),
      'Completed',
      'done',
      'Inception2 of 2 stages done',
    ],
    [
      'SKIPPED',
      () =>
        planned(
          'RUNNING',
          'code-generation',
          'RUNNING',
          {},
          { 'requirements-analysis': 'SKIPPED' },
        ),
      'Skipped',
      'done',
      'Inception2 of 2 stages done',
    ],
    [
      'FAILED',
      () => planned('FAILED', 'requirements-analysis', 'FAILED'),
      'Failed',
      'failed',
      'InceptionFailed at Requirements Analysis',
    ],
  ];

  it.each(CASES)(
    '%s: the bar and the stage list say so',
    async (_state, detail, pill, word, phase) => {
      get.mockResolvedValue(detail());
      const work = renderSection('Work');
      await screen.findByTestId('intent-phase-breadcrumb');
      expect(barPhases()).toContain(phase);
      const popover = await openBarPhase('Inception');
      expect(barStage(popover, 'Requirements Analysis')).toHaveTextContent(new RegExp(`${word}$`));
      work.unmount();

      clearIntentCache();
      renderSection('Overview');
      await stageList();
      await openPhase('Inception');
      expect(stageButton('Requirements Analysis')).toHaveTextContent(pill);
      noWorkflowIsRead();
    },
  );

  // A cancel, or a watchdog that ends the intent, writes no row: a stage that
  // ran or waited then stays as it was. A platform intent has the same rows
  // left over, and both are shown alike.
  describe.each([
    ['RUNNING', 'Running'],
    ['WAITING_FOR_HUMAN', 'Waiting for input'],
  ] as [RowState, string][])('a row left %s by a cancelled intent', (state, pill) => {
    it.each([
      ['a native intent', () => planned('CANCELLED', 'requirements-analysis', state)],
      ['a platform intent', () => platformPlanned('CANCELLED', 'requirements-analysis', state)],
    ])('reads as stopped in the bar and keeps its state in the list, for %s', async (_, detail) => {
      get.mockResolvedValue(detail());
      const work = renderSection('Work');
      await screen.findByTestId('intent-phase-breadcrumb');
      expect(barPhases()).toContain('Inception1 of 2 stages · stopped');
      const popover = await openBarPhase('Inception');
      expect(barStage(popover, 'Requirements Analysis')).toHaveTextContent(/stopped$/);
      work.unmount();

      clearIntentCache();
      renderSection('Overview');
      await stageList();
      await openPhase('Inception');
      expect(stageButton('Requirements Analysis')).toHaveTextContent(pill);
    });
  });
});

describe('a stage of a native intent that waits', () => {
  const answerable = () => plannedWaiting();
  // A gate of a platform intent names the stage instance it belongs to.
  const platformWaiting = () => {
    const row = stageRow('requirements-analysis', 'WAITING_FOR_HUMAN');
    return platformPlanned('WAITING', 'requirements-analysis', 'WAITING_FOR_HUMAN', {
      gates: [{ ...nativeGate(), stageInstanceId: row.stageInstanceId }],
    });
  };

  it('is open in the stage list and links to the open question of the intent', async () => {
    space.role = 'member';
    get.mockResolvedValue(answerable());
    renderSection('Overview');
    await stageList();

    expect(stageButton('Requirements Analysis')).toHaveAttribute('aria-expanded', 'true');
    const stage = stageOf('Requirements Analysis');
    expect(stage.getByText('1 question waiting for you')).toBeInTheDocument();
    expect(stage.getByRole('link', { name: 'Answer' })).toHaveAttribute('href', SECTIONS.Review);
    // The line is what the stage has to show: nothing else stands below it.
    expect(stage.queryByText(NOT_FOR_EACH_STAGE)).toBeNull();
    // The header counts the wait from the question, not from the row.
    expect(screen.getByText('Waiting for input · 5 min')).toBeInTheDocument();
  });

  it('shows a viewer that a question waits, with a link to read it', async () => {
    space.role = 'viewer';
    get.mockResolvedValue(answerable());
    renderSection('Overview');
    await stageList();

    const stage = stageOf('Requirements Analysis');
    expect(stage.getByText('1 question waiting for an answer')).toBeInTheDocument();
    expect(stage.getByRole('link', { name: 'View' })).toHaveAttribute('href', SECTIONS.Review);
    expect(stage.queryByRole('link', { name: 'Answer' })).toBeNull();
  });

  it('links every stage that waits to that one question', async () => {
    get.mockResolvedValue(
      plannedWaiting('requirements-analysis', { 'reverse-engineering': 'WAITING_FOR_HUMAN' }),
    );
    renderSection('Overview');
    await stageList();

    // The first one is open, as the first waiting stage of a platform intent is.
    expect(stageButton('Reverse Engineering')).toHaveAttribute('aria-expanded', 'true');
    expect(stageOf('Reverse Engineering').getByRole('link', { name: 'Answer' })).toHaveAttribute(
      'href',
      SECTIONS.Review,
    );
    const second = await openStage('Requirements Analysis');
    expect(second.getByText('1 question waiting for you')).toBeInTheDocument();
    expect(second.getByRole('link', { name: 'Answer' })).toHaveAttribute('href', SECTIONS.Review);
  });

  it('opens the question from the link, on the page of the one question', async () => {
    space.role = 'member';
    get.mockResolvedValue(answerable());
    renderSection('Review');

    expect(await screen.findByRole('heading', { name: 'Question' })).toBeInTheDocument();
    expect(screen.getByText('Which plan should this run?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeInTheDocument();
  });

  it('shows no line for a stage that was left waiting by a cancel, whose question is closed', async () => {
    get.mockResolvedValue(
      planned('CANCELLED', 'requirements-analysis', 'WAITING_FOR_HUMAN', {
        gates: [{ ...nativeGate(), status: 'superseded' }],
      }),
    );
    renderSection('Overview');
    await stageList();
    await openPhase('Inception');

    // Nothing of the stage is worth reading without a click.
    expect(stageButton('Requirements Analysis')).toHaveAttribute('aria-expanded', 'false');
    const stage = await openStage('Requirements Analysis');
    expect(stage.getByText(NOT_FOR_EACH_STAGE)).toBeInTheDocument();
    expect(stage.queryByText(/waiting for/)).toBeNull();
    expect(stage.queryByRole('link')).toBeNull();
  });

  it('says that a stage waits with nothing to answer once its question is answered, and offers no repair', async () => {
    const answered = planned('WAITING', 'requirements-analysis', 'WAITING_FOR_HUMAN', {
      gates: [{ ...nativeGate(), status: 'answered', answeredAt: ago(MINUTE) }],
    });
    get.mockResolvedValue(answered);
    const overview = renderSection('Overview');

    expect(
      await screen.findByText('Waiting at Requirements Analysis — nothing to answer'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Parked at/)).toBeNull();
    await stageList();
    expect(stageButton('Requirements Analysis')).toHaveAttribute('aria-expanded', 'false');
    // Without a question the wait is counted from the row, which has no time
    // of a start: from when it was last written.
    expect(screen.getByText('Waiting for input · 2 min')).toBeInTheDocument();
    overview.unmount();

    clearIntentCache();
    renderSection('Work');
    // The card of the agent says that the run goes on.
    expect(await screen.findByText('Resuming')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Repair units' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Restart/ })).toBeNull();
  });

  it('still parks a platform intent at such a stage, in the words of the stage engine', async () => {
    get.mockResolvedValue(
      platformPlanned('WAITING', 'requirements-analysis', 'WAITING_FOR_HUMAN', {
        gates: [{ ...nativeGate(), status: 'answered', answeredAt: ago(MINUTE) }],
      }),
    );
    renderSection('Overview');

    expect(
      await screen.findByText('Parked at Requirements Analysis — nothing to answer'),
    ).toBeInTheDocument();
  });

  it('still links a waiting stage of a platform intent to the question of that stage', async () => {
    space.role = 'member';
    get.mockResolvedValue(platformWaiting());
    renderSection('Overview');
    await stageList();

    expect(stageButton('Requirements Analysis')).toHaveAttribute('aria-expanded', 'true');
    const stage = stageOf('Requirements Analysis');
    expect(stage.getByText('1 question waiting for you')).toBeInTheDocument();
    expect(stage.getByRole('link', { name: 'Answer' })).toHaveAttribute('href', SECTIONS.Review);
  });

  it('shows no line on a platform stage for a question that names no stage', async () => {
    get.mockResolvedValue(
      platformPlanned('WAITING', 'requirements-analysis', 'WAITING_FOR_HUMAN', {
        gates: [nativeGate()],
      }),
    );
    renderSection('Overview');
    await stageList();

    const stage = await openStage('Requirements Analysis');
    expect(stage.queryByText(/waiting for you/)).toBeNull();
    expect(stage.queryByRole('link', { name: 'Answer' })).toBeNull();
  });
});

describe('the detail of a stage of a native intent', () => {
  it.each([
    ['done', () => planned('RUNNING', 'code-generation', 'RUNNING'), 'Requirements Analysis'],
    ['running', () => planned('RUNNING', 'code-generation', 'RUNNING'), 'Code Generation'],
    ['not started', () => planned('RUNNING', 'code-generation', 'RUNNING'), 'Build and Test'],
    ['failed', () => planned('FAILED', 'code-generation', 'FAILED'), 'Code Generation'],
  ] as const)(
    'a stage that is %s stays folded, and says on a click where its output and usage are',
    async (_state, detail, name) => {
      get.mockResolvedValue(detail());
      renderSection('Overview');
      await stageList();
      await openPhase(name === 'Requirements Analysis' ? 'Inception' : 'Construction');

      expect(stageButton(name)).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByText(NOT_FOR_EACH_STAGE)).toBeNull();

      const stage = await openStage(name);
      expect(stage.getByText(NOT_FOR_EACH_STAGE)).toBeInTheDocument();
      // The plan is that of the run: nothing was compiled for it.
      expect(stage.queryByText(/compiled plan/)).toBeNull();
      expect(stage.queryByText(/not in the plan/)).toBeNull();
      // Nothing is recorded for the stage alone, and nothing restarts it.
      expect(stage.queryByRole('button', { name: 'Details' })).toBeNull();
      expect(stage.queryByRole('button', { name: 'View output' })).toBeNull();
      expect(stage.queryByRole('button', { name: /Retry|Restart/ })).toBeNull();
    },
  );

  it('still opens the running stage of a platform intent, which has no such sentence', async () => {
    get.mockResolvedValue(platformPlanned('RUNNING', 'code-generation', 'RUNNING'));
    renderSection('Overview');
    await stageList();

    expect(stageButton('Code Generation')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText(NOT_FOR_EACH_STAGE)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The controls of the stage engine, now that a native intent has stage rows.
// Each case gives the native intent the row that makes a control render for a
// platform intent, through the page, and the platform intent beside it has
// the same stages in the same states and shows the control.
// ---------------------------------------------------------------------------
describe('the controls of the stage engine on a native intent with stage rows', () => {
  const PAGES = ['Work', 'Overview'] as const;
  const FAILED_AT = /^Failed at Code Generation — /;
  const openMenu = async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
    await screen.findByRole('menuitem', { name: 'Intent configuration' });
  };

  describe('a stage that failed', () => {
    const native = () => planned('FAILED', 'code-generation', 'FAILED');
    const platform = () => platformPlanned('FAILED', 'code-generation', 'FAILED');

    it.each(PAGES)(
      'is resumed from the failure line on %s, and not restarted from',
      async (section) => {
        get.mockResolvedValue(native());
        renderSection(section);

        expect(await screen.findByText(FAILED_AT)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
        expect(screen.queryByRole('button', { name: /^Restart from/ })).toBeNull();
        expect(screen.queryByRole('button', { name: /Restart workflow/ })).toBeNull();
      },
    );

    it.each(PAGES)('is still restarted from on %s of a platform intent', async (section) => {
      get.mockResolvedValue(platform());
      renderSection(section);

      expect(await screen.findByText(FAILED_AT)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restart from Code Generation' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    });

    it('offers no retry and no restart in the stage list, folded or open', async () => {
      get.mockResolvedValue(native());
      renderSection('Overview');
      await stageList();

      expect(stageButton('Code Generation')).toHaveTextContent('Failed');
      expect(screen.queryByRole('button', { name: /^Retry stage/ })).toBeNull();
      const stage = await openStage('Code Generation');
      expect(stage.queryByRole('button', { name: /^Retry stage/ })).toBeNull();
      expect(stage.queryByRole('button', { name: 'Restart from this stage' })).toBeNull();
    });

    it('still offers both in the stage list of a platform intent, folded and open', async () => {
      get.mockResolvedValue(platform());
      renderSection('Overview');
      await stageList();

      // The failed stage is open: its detail holds the two actions.
      const stage = stageOf('Code Generation');
      expect(stage.getByRole('button', { name: 'Retry stage' })).toBeInTheDocument();
      expect(stage.getByRole('button', { name: 'Restart from this stage' })).toBeInTheDocument();
      await userEvent.click(stageButton('Code Generation'));
      expect(
        screen.getByRole('button', { name: 'Retry stage Code Generation' }),
      ).toBeInTheDocument();
    });
  });

  describe('a stage that waits', () => {
    const native = () => plannedWaiting();
    const platform = () => {
      const row = stageRow('requirements-analysis', 'WAITING_FOR_HUMAN');
      return platformPlanned('WAITING', 'requirements-analysis', 'WAITING_FOR_HUMAN', {
        gates: [{ ...nativeGate(), stageInstanceId: row.stageInstanceId }],
      });
    };

    it('has no way to the scope definition, in the bar or in the menu, on Work', async () => {
      get.mockResolvedValue(native());
      renderSection('Work');
      await screen.findByText('Which plan should this run?');

      const popover = await openBarPhase('Inception');
      expect(popover.getByText('7 stages are outside this selection.')).toBeInTheDocument();
      expect(popover.queryByRole('button', { name: 'Scope definition' })).toBeNull();
      await userEvent.keyboard('{Escape}');

      await openMenu();
      expect(screen.queryByRole('menuitem', { name: /Reshape remaining stages/ })).toBeNull();
      noWorkflowIsRead();
    });

    it('still opens the scope definition of a platform intent from the bar and the menu', async () => {
      get.mockResolvedValue(platform());
      renderSection('Work');
      await screen.findByText('Which plan should this run?');

      const popover = await openBarPhase('Inception');
      expect(popover.getByRole('button', { name: 'Scope definition' })).toBeInTheDocument();
      await userEvent.keyboard('{Escape}');

      await openMenu();
      expect(screen.getByRole('menuitem', { name: /Reshape remaining stages/ })).toBeEnabled();
    });

    it('names who can act on its question without a table of stages', async () => {
      get.mockResolvedValue(native());
      renderSection('Work');
      await screen.findByText('Which plan should this run?');

      await userEvent.click(screen.getByRole('button', { name: 'Who can act?' }));

      expect(
        await screen.findByText(
          'No roles are configured. Space Owners and Members can edit and decide.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText('Stage responsibilities')).toBeNull();
    });

    it('still offers the table of stage responsibilities on a platform intent', async () => {
      get.mockResolvedValue(platform());
      renderSection('Work');
      await screen.findByText('Which plan should this run?');

      await userEvent.click(screen.getByRole('button', { name: 'Who can act?' }));

      expect(await screen.findByText('Stage responsibilities')).toBeInTheDocument();
    });

    it('is not restarted from in the stage list, and neither is a stage that is done', async () => {
      get.mockResolvedValue(native());
      renderSection('Overview');
      await stageList();

      expect(
        stageOf('Requirements Analysis').queryByRole('button', { name: /Restart/ }),
      ).toBeNull();
      const done = await openStage('Reverse Engineering');
      expect(done.queryByRole('button', { name: /Restart/ })).toBeNull();
    });

    it('is still restarted from in the stage list of a platform intent, as a stage that is done is', async () => {
      get.mockResolvedValue(platform());
      renderSection('Overview');
      await stageList();

      expect(
        stageOf('Requirements Analysis').getByRole('button', { name: 'Restart from this stage' }),
      ).toBeInTheDocument();
      const done = await openStage('Reverse Engineering');
      expect(done.getByRole('button', { name: 'Restart from this stage' })).toBeInTheDocument();
    });
  });

  describe('a stage that runs', () => {
    it.each(PAGES)('shows nothing that restarts or retries it on %s', async (section) => {
      get.mockResolvedValue(planned('RUNNING', 'requirements-analysis', 'RUNNING'));
      renderSection(section);
      await screen.findByRole('heading', { name: 'Health endpoint' });
      await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());

      expect(screen.queryByRole('button', { name: /Restart|Retry|Repair/ })).toBeNull();
    });

    // A cancel leaves the row as it was. The stage engine restarts a platform
    // intent from such a stage; a native intent is started over as a whole.
    it('is not restarted from once its intent was cancelled, and the intent is started over', async () => {
      get.mockResolvedValue(planned('CANCELLED', 'requirements-analysis', 'RUNNING'));
      renderSection('Overview');
      await stageList();
      await openPhase('Inception');

      const stage = await openStage('Requirements Analysis');
      expect(stage.queryByRole('button', { name: /Restart/ })).toBeNull();
      await openMenu();
      expect(screen.getByRole('menuitem', { name: 'Start over' })).toBeEnabled();
    });

    it('is still restarted from once a platform intent was cancelled', async () => {
      get.mockResolvedValue(platformPlanned('CANCELLED', 'requirements-analysis', 'RUNNING'));
      renderSection('Overview');
      await stageList();

      // The stage that was left running is open.
      expect(
        stageOf('Requirements Analysis').getByRole('button', { name: 'Restart from this stage' }),
      ).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// The output of a native intent stays in one pane. A stage row of it has an
// id of its own, and nothing is printed, counted or stored for it.
// ---------------------------------------------------------------------------
describe('the output of a native intent that has stage rows', () => {
  const running = () => planned('RUNNING', 'requirements-analysis', 'RUNNING');
  const liveDot = () =>
    within(screen.getByTestId('activity-panel'))
      .getByRole('tab', { name: /Agent/ })
      .querySelector('.animate-ping');
  const openAgentTab = async () => {
    const panel = within(await screen.findByTestId('activity-panel'));
    await userEvent.click(panel.getByRole('tab', { name: /Agent/ }));
    return panel;
  };
  // The list of the selector opens with two methods a browser has and the
  // test DOM lacks. They are lent to the tests of this block only.
  const lent = ['hasPointerCapture', 'scrollIntoView'] as const;
  const own = lent.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
  beforeEach(() => {
    for (const name of lent) {
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        writable: true,
        value: () => false,
      });
    }
  });
  afterEach(() => {
    lent.forEach((name, index) => {
      const descriptor = own[index];
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    });
  });
  // The panes the Agent tab offers, as the list of its selector reads. How
  // the panel writes a name in capitals is its own rule, and not held here.
  const offeredPanes = async (panel: ReturnType<typeof within>) => {
    await userEvent.click(panel.getByRole('combobox'));
    return (await screen.findAllByRole('option')).map((option) =>
      option.textContent?.toLowerCase(),
    );
  };
  const ONE_PANE = ['follow run — agent output', 'agent output'];
  // Every pane the page asked the output of.
  const panesRead = () =>
    outputs.mock.calls.map(
      ([, , selection]) => (selection as { stageInstanceId: string }).stageInstanceId,
    );

  it('shows the running agent with the stage it is at, and its last line from the pane of the run', async () => {
    get.mockResolvedValue(running());
    outputs.mockResolvedValue({
      outputs: [outputRow(1, 'Reading the repository\n'), outputRow(2, 'Drafting the plan\n')],
    });

    renderSection('Work');

    expect(await screen.findByText('Drafting the plan')).toBeInTheDocument();
    // The pill of the header says it, and so does the card, which names the
    // stage and its phase as the card of a platform intent does.
    expect(screen.getAllByText('Running')).toHaveLength(2);
    const card = within(
      screen.getByRole('button', { name: 'View live output' }).parentElement as HTMLElement,
    );
    expect(card.getByText('Requirements Analysis')).toBeInTheDocument();
    expect(card.getByText('Inception')).toBeInTheDocument();
    expect(liveDot()).not.toBeNull();
    expect(panesRead()).toEqual(['intent']);
  });

  it('opens the one pane from the running card, and offers no pane for a stage', async () => {
    get.mockResolvedValue(running());
    outputs.mockResolvedValue({ outputs: [outputRow(1, 'Drafting the plan\n')] });
    renderSection('Work');

    await userEvent.click(await screen.findByRole('button', { name: 'View live output' }));

    const panel = within(screen.getByTestId('activity-panel'));
    expect(await panel.findByText('Drafting the plan')).toBeInTheDocument();
    expect(panel.getByRole('combobox')).toHaveTextContent(PANE);
    expect(await offeredPanes(panel)).toEqual(ONE_PANE);
    expect(panesRead()).toEqual(['intent']);
  });

  it('follows the run in that pane when the tab is opened', async () => {
    get.mockResolvedValue(running());
    outputs.mockResolvedValue({ outputs: [outputRow(1, 'Drafting the plan\n')] });
    renderSection('Work');
    await screen.findByText('Drafting the plan');

    const panel = await openAgentTab();

    expect(panel.getByRole('combobox')).toHaveTextContent(FOLLOWED_PANE);
    expect(await offeredPanes(panel)).toEqual(ONE_PANE);
  });

  it('still gives the running stage of a platform intent a pane of its own', async () => {
    const row = stageRow('requirements-analysis', 'RUNNING');
    get.mockResolvedValue(platformPlanned('RUNNING', 'requirements-analysis', 'RUNNING'));
    renderSection('Work');
    await screen.findByRole('button', { name: 'View live output' });

    const panel = await openAgentTab();

    expect(panel.getByRole('combobox')).toHaveTextContent(/^Follow run — Requirements Analysis$/i);
    await waitFor(() => expect(panesRead()).toContain(row.stageInstanceId));
  });

  // A cancel writes no row, so the stage that ran stays "running".
  it('shows no running agent for a cancelled intent whose stage was left running', async () => {
    get.mockResolvedValue(planned('CANCELLED', 'requirements-analysis', 'RUNNING'));
    outputs.mockResolvedValue({ outputs: [outputRow(1, 'Wrote the health endpoint\n')] });
    renderSection('Work');
    await screen.findByTestId('intent-phase-breadcrumb');

    expect(liveDot()).toBeNull();
    expect(screen.queryByRole('button', { name: 'View live output' })).toBeNull();
    const panel = await openAgentTab();
    expect(await panel.findByText('Wrote the health endpoint')).toBeInTheDocument();
    expect(panel.getByRole('combobox')).toHaveTextContent(FOLLOWED_PANE);
    expect(panesRead()).toEqual(['intent']);
  });

  it('still marks the tab of a cancelled platform intent whose stage was left running', async () => {
    get.mockResolvedValue(platformPlanned('CANCELLED', 'requirements-analysis', 'RUNNING'));
    renderSection('Work');
    await screen.findByTestId('intent-phase-breadcrumb');

    expect(liveDot()).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The lines that say where the run stands name the stage of a native intent
// as they name the stage of a platform intent, once it has one.
// ---------------------------------------------------------------------------
describe('where a native intent with stage rows stands', () => {
  const PAGES = ['Work', 'Overview'] as const;

  it('says on Overview which stage the agent works on', async () => {
    get.mockResolvedValue(planned('RUNNING', 'requirements-analysis', 'RUNNING'));
    renderSection('Overview');
    expect(
      await screen.findByText(/^Working on Requirements Analysis · last activity/),
    ).toBeInTheDocument();
  });

  it.each(PAGES)('says on %s at which stage the run failed, and why', async (section) => {
    get.mockResolvedValue(planned('FAILED', 'code-generation', 'FAILED'));
    renderSection(section);
    expect(
      await screen.findByText(
        'Failed at Code Generation — The agent did not finish its work within the time allowed.',
      ),
    ).toBeInTheDocument();
  });

  // The rows of a native intent carry the time they were written, and no time
  // of a start or an end. The run below wrote nothing else for forty minutes.
  const quiet = (rowsWrittenMinutesAgo: number) => {
    const detail = planned('RUNNING', 'requirements-analysis', 'RUNNING', { events: [] });
    return {
      ...detail,
      intent: {
        ...detail.intent,
        createdAt: ago(120 * MINUTE),
        orchestratorStartedAt: ago(119 * MINUTE),
        updatedAt: ago(40 * MINUTE),
      },
      stages: detail.stages.map((row) => ({
        ...row,
        updatedAt: ago(rowsWrittenMinutesAgo * MINUTE),
      })),
    };
  };

  it('says at which stage a run stalled, in the line and in the stage list', async () => {
    get.mockResolvedValue(quiet(45));
    renderSection('Overview');

    expect(
      await screen.findByText('Stalled at Requirements Analysis — no activity for 40 min'),
    ).toBeInTheDocument();
    expect(screen.getByText('Stalled · no activity for 40 min')).toBeInTheDocument();
    await stageList();
    expect(stageButton('Requirements Analysis')).toHaveTextContent(/Stalled since/);
    // The stage has nothing of its own to read, so it stays folded.
    expect(stageButton('Requirements Analysis')).toHaveAttribute('aria-expanded', 'false');
  });

  it('counts rows that were written five minutes ago as activity of the run', async () => {
    get.mockResolvedValue(quiet(5));
    renderSection('Overview');

    expect(
      await screen.findByText(/^Working on Requirements Analysis · last activity 5 min ago/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Stalled/)).toBeNull();
  });
});

describe('Cancel of a native intent that has active stage rows', () => {
  const PAGES = ['Work', 'Overview'] as const;
  // The access route answers a native intent without a stage: the rights of
  // the space decide, for the stage that runs and for the one that waits.
  const ACTIVE: [string, () => ReturnType<typeof planned>][] = [
    ['runs', () => planned('RUNNING', 'requirements-analysis', 'RUNNING')],
    ['waits', () => plannedWaiting()],
  ];
  const cases = ACTIVE.flatMap(([what, detail]) =>
    PAGES.map((section) => [what, section, detail] as const),
  );
  const openActions = async () => {
    await screen.findByRole('heading', { name: 'Health endpoint' });
    await waitFor(() => expect(getResponsibilities).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: 'Intent actions' }));
    await screen.findByRole('menuitem', { name: 'Intent configuration' });
  };

  it.each(
    cases.flatMap((c) => (['owner', 'member'] as const).map((role) => [role, ...c] as const)),
  )(
    'is offered to the %s of the space while a stage %s, on %s',
    async (role, _what, section, detail) => {
      space.role = role;
      get.mockResolvedValue(detail());
      renderSection(section);

      await openActions();

      const item = await screen.findByRole('menuitem', { name: /Cancel run/ });
      expect(item).not.toHaveAttribute('aria-disabled');
      await userEvent.click(item);
      const dialog = within(await screen.findByRole('alertdialog'));
      await userEvent.click(dialog.getByRole('button', { name: 'Cancel run' }));
      await waitFor(() => expect(cancel).toHaveBeenCalledWith('p1', 'i1'));
    },
  );

  it.each(cases)(
    'is not offered to a viewer while a stage %s, on %s',
    async (_what, section, detail) => {
      space.role = 'viewer';
      get.mockResolvedValue(detail());
      renderSection(section);

      await openActions();

      expect(screen.queryByRole('menuitem', { name: /Cancel run/ })).toBeNull();
    },
  );
});
