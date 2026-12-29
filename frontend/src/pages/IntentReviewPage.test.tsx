import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';
import { invalidateIntentGraph } from '@/hooks/useIntentGraph';

// The page of one decision, through a real IntentProvider over mocked
// services. What a stage review shows and sends is covered next to its
// components (StageReview.test.tsx); here: the page around it, the other kinds
// of gate the route serves, and a link that outlived its gate.
const yjsMock = vi.hoisted(() => ({ docs: new Map<string, unknown>() }));
const projectCacheMock = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'member' }));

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
  }: {
    entityType: string;
    entityId?: string;
    entityTitle?: string;
  }) => (
    <button
      data-testid="discuss"
      data-entity={entityType}
      data-entity-id={entityId}
      data-entity-title={entityTitle}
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
  useProjectCache: () => ({ project: { name: 'Bookstore', userRole: projectCacheMock.role } }),
  getCachedIntentSummary: () => undefined,
}));

const getResponsibilities = vi.fn();
vi.mock('@/services/stageResponsibilities', () => ({
  stageResponsibilitiesService: { get: (...args: unknown[]) => getResponsibilities(...args) },
}));
const get = vi.fn();
const answerGate = vi.fn();
const resume = vi.fn();
const graph = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    gateAttachments: vi.fn(async () => ({ attachments: [], attachmentRevision: 0 })),
    get: (...a: unknown[]) => get(...a),
    answerGate: (...a: unknown[]) => answerGate(...a),
    resume: (...a: unknown[]) => resume(...a),
    outputs: () => Promise.resolve({ outputs: [], cursor: 0, more: false }),
    graph: (...a: unknown[]) => graph(...a),
  },
}));
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: async () => ({ graph: { nodes: [], edges: [] } }),
    get: async () => ({ phases: [] }),
  },
}));

import IntentReviewPage from './IntentReviewPage';
import { ApiError } from '@/services/api';
import { IntentProvider, clearIntentCache, useIntent } from '@/contexts/IntentContext';

// Which document the page last asked the activity panel to show.
function PreviewProbe() {
  const { previewArtifactId } = useIntent();
  return <span data-testid="preview-document">{previewArtifactId ?? ''}</span>;
}

const WORK = '/space/p1/intent/i1';
const reviewPath = (gateId: string) => `${WORK}/review/${gateId}`;

const renderAt = (gateId: string) =>
  render(
    <MemoryRouter initialEntries={[reviewPath(gateId)]}>
      <Routes>
        <Route
          path="/space/:projectId/intent/:intentId/review/:humanTaskId"
          element={
            <IntentProvider>
              <IntentReviewPage />
              <PreviewProbe />
            </IntentProvider>
          }
        />
        <Route
          path="/space/:projectId/intent/:intentId"
          element={<div data-testid="work-page" />}
        />
        <Route
          path="/space/:projectId/intent/:intentId/compose"
          element={<div data-testid="compose-page" />}
        />
        <Route path="/space/:projectId" element={<div data-testid="space-page" />} />
      </Routes>
    </MemoryRouter>,
  );

const baseDetail = (over: Record<string, unknown> = {}) => ({
  intent: {
    id: 'i1',
    executionId: 'i1',
    projectId: 'p1',
    title: 'My intent',
    prompt: 'Build X',
    status: 'WAITING',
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

const REVIEW_ID = 'eg-validation-si-a-0-run1';
const reviewGate = (over: Record<string, unknown> = {}) => ({
  humanTaskId: REVIEW_ID,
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
  ...over,
});
const stageA = {
  stageInstanceId: 'si-a',
  stageId: 'stage-a',
  state: 'WAITING_FOR_HUMAN',
  phase: 'build',
};
const reviewDetail = (
  over: Record<string, unknown> = {},
  gateOver: Record<string, unknown> = {},
) => ({
  ...baseDetail({ pendingHumanTaskId: REVIEW_ID }),
  stages: [stageA],
  gates: [reviewGate(gateOver)],
  ...over,
});
const document = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});

beforeEach(() => {
  clearIntentCache();
  invalidateIntentGraph('p1', 'i1');
  yjsMock.docs.clear();
  projectCacheMock.role = 'owner';
  get.mockReset();
  answerGate.mockReset().mockResolvedValue({});
  resume.mockReset().mockResolvedValue(undefined);
  graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
  getResponsibilities.mockReset().mockResolvedValue({
    unattributedAccess: { decide: true, edit: true },
    stages: [
      { stageInstanceId: 'si-a', reason: 'unmapped', access: { decide: true, edit: true } },
      { stageInstanceId: 'si-feas', reason: 'unmapped', access: { decide: true, edit: true } },
    ],
  });
});

describe('IntentReviewPage — the review of a stage', () => {
  it('is a page about the decision, without the controls of the intent page', async () => {
    get.mockResolvedValue(reviewDetail());
    renderAt(REVIEW_ID);

    // One h1, naming what is reviewed; the intent it belongs to stands above it.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Review: Stage a' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByText('My intent')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Review what the agent produced, then approve it or send it back with feedback.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to intent' })).toHaveAttribute('href', WORK);
    // What concerns the intent as a whole is one step back, on the intent page.
    expect(screen.queryByRole('button', { name: 'Intent actions' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('intent-phase-breadcrumb')).not.toBeInTheDocument();
    expect(screen.queryByTestId('waiting-for-review-badge')).not.toBeInTheDocument();
    // The discussion of the review itself.
    const discuss = screen.getByTestId('discuss');
    expect(discuss).toHaveAttribute('data-entity', 'review');
    expect(discuss).toHaveAttribute('data-entity-id', REVIEW_ID);
    expect(discuss).toHaveAttribute('data-entity-title', 'Review Stage a');
  });

  it('reads from the checks over what was produced to the decision', async () => {
    get.mockResolvedValue(reviewDetail());
    renderAt(REVIEW_ID);
    await screen.findByRole('heading', { level: 1, name: 'Review: Stage a' });
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Checks',
      'What the agent produced',
      'Decision',
    ]);
  });

  it('names the unit of a review inside a parallel lane', async () => {
    get.mockResolvedValue(reviewDetail({}, { unitSlug: 'billing' }));
    renderAt(REVIEW_ID);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Review: Stage a · billing' }),
    ).toBeInTheDocument();
  });

  it('shows the summaries, the checks and the items of the stage, then records the approval and returns to the intent', async () => {
    get.mockResolvedValue(
      reviewDetail({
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
          // A reviewer of another stage is not this review's.
          {
            sensorRunId: 'sr-other',
            stageInstanceId: 'si-b',
            sensorId: 'reviewer:qa',
            result: 'FAIL',
            detail: { verdict: 'NOT-READY', findings: 'Another stage' },
            timestamp: '2026-03-02T12:00:00Z',
          },
        ],
        artifacts: [document()],
      }),
    );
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
    renderAt(REVIEW_ID);

    // The summary is on the page; nothing has to be opened to read it.
    expect(
      await screen.findByText('Captures login requirements and MFA acceptance criteria.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Users must authenticate with MFA.')).toBeInTheDocument();

    // The newest reviewer run decides the line; the earlier one is folded away.
    const reviewer = screen.getByTestId('reviewer-check');
    expect(reviewer).toHaveTextContent('Reviewer agent: Ready');
    expect(screen.getByRole('status')).toHaveTextContent(
      'The reviewer agent found this stage ready, and nothing else was flagged.',
    );
    expect(screen.queryByText('Looks complete')).not.toBeInTheDocument();
    await userEvent.click(within(reviewer).getByRole('button', { name: "Reviewer's report" }));
    expect(screen.getByText('Looks complete')).toBeInTheDocument();
    expect(screen.queryByText('Earlier finding')).not.toBeInTheDocument();
    await userEvent.click(within(reviewer).getByRole('button', { name: /Earlier reviews/ }));
    await userEvent.click(
      within(screen.getByTestId('reviewer-run-sr-old')).getByRole('button', {
        name: /^Not ready/,
      }),
    );
    expect(screen.getByText('Earlier finding')).toBeInTheDocument();
    expect(screen.queryByText('Another stage')).not.toBeInTheDocument();

    const items = await screen.findByRole('button', { name: /Identified items/ });
    expect(items).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(items);
    expect(await screen.findByText('MFA is required for sign in')).toBeInTheDocument();
    const itemDiscuss = screen
      .getAllByTestId('discuss')
      .find((button) => button.getAttribute('data-entity') === 'item');
    expect(itemDiscuss).toHaveAttribute('data-entity-id', 'req-1');

    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));
    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', REVIEW_ID, {
      answer: { decision: 'approve' },
      status: 'approved',
    });
    // The decision is taken: the reader is back on the intent.
    expect(await screen.findByTestId('work-page')).toBeInTheDocument();
  });

  it('opens a document in the preview of the activity panel', async () => {
    get.mockResolvedValue(reviewDetail({ artifacts: [document()] }));
    renderAt(REVIEW_ID);
    await userEvent.click(await screen.findByRole('button', { name: 'Open Reqs' }));
    expect(screen.getByTestId('preview-document')).toHaveTextContent('a1');
    // The review stays where it is.
    expect(screen.getByRole('heading', { level: 1, name: 'Review: Stage a' })).toBeInTheDocument();
  });

  it('submits the collaborative review feedback value when requesting changes', async () => {
    get.mockResolvedValue(reviewDetail());
    renderAt(REVIEW_ID);

    const feedback = await screen.findByLabelText('Feedback for the agent');
    await userEvent.type(feedback, 'Please tighten the acceptance criteria');
    await userEvent.click(screen.getByRole('button', { name: 'Request changes' }));

    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', REVIEW_ID, {
      answer: {
        decision: 'request-changes',
        feedback: 'Please tighten the acceptance criteria',
      },
      status: 'rejected',
    });
    expect(await screen.findByTestId('work-page')).toBeInTheDocument();
  });

  it('stays on the review and says why when the answer is refused', async () => {
    get.mockResolvedValue(reviewDetail());
    answerGate.mockRejectedValue(new ApiError(409, 'This gate was already answered.'));
    renderAt(REVIEW_ID);

    await userEvent.click(await screen.findByRole('button', { name: 'Approve stage' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your decision was not recorded: This gate was already answered.',
    );
    expect(screen.queryByTestId('work-page')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Review: Stage a' })).toBeInTheDocument();
  });

  it('says a real review has nothing to show and demotes Approve to an outline button', async () => {
    get.mockResolvedValue(reviewDetail());
    renderAt(REVIEW_ID);

    expect(
      await screen.findByText('No documents or extracted items to review for Stage a.'),
    ).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve stage' });
    expect(approve).toHaveClass('border-input');
    expect(approve).not.toHaveClass('bg-primary');
  });

  it('keeps Approve as the primary action when the review has content', async () => {
    get.mockResolvedValue(
      reviewDetail({ artifacts: [document({ summaryGist: null, summaryClaims: [] })] }),
    );
    renderAt(REVIEW_ID);

    expect(await screen.findByRole('button', { name: 'Approve stage' })).toHaveClass('bg-primary');
    expect(screen.queryByText(/No documents or extracted items/)).not.toBeInTheDocument();
    expect(screen.getByTestId('review-document-a1')).toBeInTheDocument();
  });
});

// The /review/:humanTaskId link told the truth about the gate only when it WAS
// a validation gate. A question gate opened an empty approval form with
// "Approve stage" live; a retired task showed a generic "not found".
describe('IntentReviewPage — other gates and links that outlived their gate', () => {
  const questionGate = (status: 'pending' | 'answered' | 'superseded' = 'pending') => ({
    humanTaskId: 'q-e8d7011b',
    stageInstanceId: 'si-feas',
    unitSlug: null,
    kind: 'question',
    status,
    prompt: null,
    options: null,
    questions:
      '[{"text":"Which payment provider should the MVP target?","type":"single","options":[{"label":"Stripe"},{"label":"Adyen"}]}]',
    answer: null,
    answeredBy: status === 'answered' ? 'ada' : null,
    answeredByName: status === 'answered' ? 'Ada' : null,
    answeredAt: status === 'answered' ? '2026-03-01T12:00:00Z' : null,
    createdAt: '2026-03-01T10:00:00Z',
  });

  const withGate = (gate: Record<string, unknown>, status = 'WAITING') => ({
    ...baseDetail({
      status,
      pendingHumanTaskId: status === 'WAITING' ? (gate.humanTaskId as string) : null,
    }),
    stages: [
      {
        stageInstanceId: 'si-feas',
        stageId: 'feasibility',
        state: status === 'WAITING' ? 'WAITING_FOR_HUMAN' : 'SUCCEEDED',
        phase: 'inception',
      },
    ],
    gates: [gate],
  });

  it('renders the question experience, never an approval form, for a question gate', async () => {
    get.mockResolvedValue(withGate(questionGate()));
    renderAt('q-e8d7011b');

    // The title names the stage, without a count (the card numbers its
    // questions); the question text belongs to the card.
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Feasibility — question' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Which payment provider should the MVP target?')).toBeNull();
    // The same editor the intent page mounts for pending questions.
    expect(screen.getByTestId('question-editor')).toHaveAttribute('data-gate', 'q-e8d7011b');
    expect(
      screen.getByText('The agent needs an answer before this stage can continue.'),
    ).toBeInTheDocument();
    // No approval affordance of any kind, and none of the review's sections.
    expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /request changes/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Review: /)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Checks' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('discuss')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to intent' })).toHaveAttribute('href', WORK);
  });

  it.each([
    ['approval', 'Feasibility — approval', 'This stage needs your approval to continue.'],
    [
      'review-verdict',
      'Feasibility — reviewer verdict',
      'A reviewer verdict is needed before this stage can continue.',
    ],
  ])('explains what a pending %s gate needs', async (kind, title, needs) => {
    get.mockResolvedValue(
      withGate({ ...questionGate(), humanTaskId: 'g-1', kind, questions: null, prompt: 'Go?' }),
    );
    renderAt('g-1');

    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByText(needs)).toBeInTheDocument();
    expect(screen.queryByText(/needs an answer/)).not.toBeInTheDocument();
  });

  it('returns to the intent after answering on the review page, not to "no longer pending"', async () => {
    get.mockResolvedValue(
      withGate({
        ...questionGate(),
        humanTaskId: 'g-1',
        kind: 'approval',
        questions: null,
        prompt: 'Go?',
      }),
    );
    renderAt('g-1');

    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(answerGate).toHaveBeenCalledWith('p1', 'i1', 'g-1', expect.anything());
    expect(await screen.findByTestId('work-page')).toBeInTheDocument();
    expect(screen.queryByText('This review is no longer pending')).not.toBeInTheDocument();
  });

  it('tells the reader an answered task is no longer pending and links back', async () => {
    get.mockResolvedValue(withGate(questionGate('answered'), 'RUNNING'));
    renderAt('q-e8d7011b');

    const notice = await screen.findByText('This review is no longer pending');
    // Somebody else answering is no failure: the notice is a warning.
    expect(notice.closest('[data-tone]')).toHaveAttribute('data-tone', 'warning');
    expect(screen.getByText(/It was answered by Ada\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('question-editor')).not.toBeInTheDocument();
    // One way back, where it is on every state of the page.
    expect(screen.getByRole('link', { name: 'Back to intent' })).toHaveAttribute('href', WORK);
    expect(screen.queryByRole('button', { name: 'Back to intent' })).not.toBeInTheDocument();
  });

  it('describes a superseded review as retired without an answer', async () => {
    get.mockResolvedValue(withGate(questionGate('superseded'), 'CANCELLED'));
    renderAt('q-e8d7011b');

    expect(await screen.findByText('This review is no longer pending')).toBeInTheDocument();
    expect(
      screen.getByText(/It was retired without an answer when the run was cancelled or rewound\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/It was answered/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('question-editor')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve|resume run/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Back to intent' }));
    expect(await screen.findByTestId('work-page')).toBeInTheDocument();
    expect(answerGate).not.toHaveBeenCalled();
  });

  it('treats an unknown task id the same way', async () => {
    get.mockResolvedValue(withGate(questionGate()));
    renderAt('q-does-not-exist');

    expect(await screen.findByText('This review is no longer pending')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Review' })).toBeInTheDocument();
    expect(screen.queryByText('Review gate not found')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to intent' })).toBeInTheDocument();
  });

  // A recorded answer whose callback failed is resumed from the page its link
  // leads to, by anyone who may write in the space.
  it('offers to resume the run on the page of an answered gate', async () => {
    projectCacheMock.role = 'member';
    get.mockResolvedValue({
      ...baseDetail({ pendingHumanTaskId: 'h1' }),
      gates: [
        {
          humanTaskId: 'h1',
          stageInstanceId: 'si-1',
          unitSlug: null,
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
        },
      ],
    });
    renderAt('h1');

    expect(await screen.findByText('This review is no longer pending')).toBeInTheDocument();
    expect(screen.getByText('Your answer was saved but the run did not continue')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(resume).toHaveBeenCalledWith('p1', 'i1');
  });

  it('says why a resume failed, next to the button', async () => {
    resume.mockRejectedValue(new Error('The orchestrator is not reachable'));
    get.mockResolvedValue({
      ...baseDetail({ pendingHumanTaskId: 'h1' }),
      gates: [{ ...questionGate('answered'), humanTaskId: 'h1', resumeAvailable: true }],
    });
    renderAt('h1');

    await userEvent.click(await screen.findByRole('button', { name: 'Resume run' }));
    const failure = await screen.findByRole('alert');
    expect(failure).toHaveTextContent('The run could not be resumed');
    expect(failure).toHaveTextContent('The orchestrator is not reachable');
    await userEvent.click(within(failure).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('IntentReviewPage — an intent that cannot be shown', () => {
  it('a 404 reads "This intent no longer exists" with a way back and no Retry', async () => {
    get.mockRejectedValue(new ApiError(404, 'Intent not found'));
    renderAt(REVIEW_ID);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'This intent no longer exists' }),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to space' })).toHaveAttribute(
      'href',
      '/space/p1',
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a network failure offers a Retry that loads the review', async () => {
    get.mockRejectedValueOnce(new Error('Temporary network failure'));
    renderAt(REVIEW_ID);
    expect(
      await screen.findByRole('heading', { level: 1, name: "Couldn't load this review" }),
    ).toBeVisible();
    get.mockResolvedValueOnce(reviewDetail());
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Review: Stage a' }),
    ).toBeInTheDocument();
  });

  it('sends a draft to its compose page', async () => {
    get.mockResolvedValue(baseDetail({ status: 'DRAFT' }));
    renderAt(REVIEW_ID);
    await waitFor(() => expect(screen.getByTestId('compose-page')).toBeInTheDocument());
  });
});
