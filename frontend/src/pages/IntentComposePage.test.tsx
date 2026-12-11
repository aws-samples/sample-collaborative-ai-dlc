import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@/test/query';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { act, StrictMode } from 'react';
import * as Y from 'yjs';
import { Link, MemoryRouter, Routes, Route, useLocation } from 'react-router';

beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

const useProjectCache = vi.fn();
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: (...a: unknown[]) => useProjectCache(...a),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { userId: 'alice', displayName: 'Alice', email: 'a@x' } }),
}));

const reloadIntent = vi.fn();
vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    mayControlStage: () => false,
    reload: (...a: unknown[]) => reloadIntent(...a),
  }),
}));

const permissions = { role: 'owner', readOnly: false };
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => permissions,
}));
const discussions = {
  scope: { kind: 'intent', projectId: 'p1', intentId: 'i1' },
  discussionFor: vi.fn(),
  openDiscussion: vi.fn(),
  openDiscussionById: vi.fn(),
  setAssistAgentCli: vi.fn(),
};
vi.mock('@/components/discussion/DiscussionProvider', () => ({
  useDiscussions: () => discussions,
}));
beforeEach(() => {
  permissions.role = 'owner';
  permissions.readOnly = false;
  discussions.discussionFor.mockReset().mockReturnValue(null);
  discussions.openDiscussion.mockReset();
  discussions.openDiscussionById.mockReset();
  discussions.setAssistAgentCli.mockReset();
});

const create = vi.fn();
const get = vi.fn();
vi.mock('@/routes/registry', () => ({ preloadRoute: vi.fn().mockResolvedValue(undefined) }));
const deleteIntent = vi.fn();
const configure = vi.fn().mockResolvedValue({});
const draftEditState = vi.fn().mockResolvedValue({ draftRevision: 0, status: 'DRAFT' });
vi.mock('@/services/aidlcReleases', async (original) => ({
  ...(await original<typeof import('@/services/aidlcReleases')>()),
  aidlcReleasesService: {
    sharedChannels: async () => ({ pinningEnabled: true, stable: { releaseId: 'release-new' } }),
    list: async () => ({
      releases: ['release-old', 'release-new'].map((releaseId) => ({
        releaseId,
        upstreamVersion: releaseId,
        profileId: 'current-stable',
        supportState: 'selectable',
        visible: true,
        runnable: true,
      })),
    }),
  },
}));
const start = vi.fn();
const update = vi.fn();
const compose = vi.fn();
const listComposes = vi.fn();
const composeReportUpload = vi.fn();
const attachments = vi.fn();
const attachmentUploadUrls = vi.fn();
const deleteAttachment = vi.fn();
const trackerAttachments = vi.fn();
const importTrackerAttachment = vi.fn();
const getIssue = vi.fn();
const listComments = vi.fn();
const listIssuePages = vi.fn();
const findBySource = vi.fn();
vi.mock('@/services/trackers', () => ({
  trackersService: {
    getIssue: (...a: unknown[]) => getIssue(...a),
    listComments: (...a: unknown[]) => listComments(...a),
    listIssuePages: (...a: unknown[]) => listIssuePages(...a),
  },
}));
vi.mock('@/services/intents', () => ({
  intentsService: {
    findBySource: (...a: unknown[]) => findBySource(...a),
    create: (...a: unknown[]) => create(...a),
    get: (...a: unknown[]) => get(...a),
    delete: (...a: unknown[]) => deleteIntent(...a),
    draftEditState: (...a: unknown[]) => draftEditState(...a),
    configure: (...a: unknown[]) => configure(...a),
    start: (...a: unknown[]) => start(...a),
    update: (...a: unknown[]) => update(...a),
    compose: (...a: unknown[]) => compose(...a),
    listComposes: (...a: unknown[]) => listComposes(...a),
    composeReportUpload: (...a: unknown[]) => composeReportUpload(...a),
    attachments: (...a: unknown[]) => attachments(...a),
    attachmentUploadUrls: (...a: unknown[]) => attachmentUploadUrls(...a),
    deleteAttachment: (...a: unknown[]) => deleteAttachment(...a),
    trackerAttachments: (...a: unknown[]) => trackerAttachments(...a),
    importTrackerAttachment: (...a: unknown[]) => importTrackerAttachment(...a),
  },
}));

const getProjectCapabilities = vi.fn();
const listBranches = vi.fn();
vi.mock('@/services/sourceControl', () => ({
  sourceControlService: { listBranches: (...a: unknown[]) => listBranches(...a) },
}));
vi.mock('@/services/agents', () => ({
  agentsService: {
    getProjectCapabilities: (...a: unknown[]) => getProjectCapabilities(...a),
  },
}));

const compiled = vi.fn();
const executionPreview = vi.fn();
const validateGrid = vi.fn();
const getWorkflow = vi.fn();
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: (...a: unknown[]) => compiled(...a),
    executionPreview: (...a: unknown[]) => executionPreview(...a),
    validateGrid: (...a: unknown[]) => validateGrid(...a),
    get: (...a: unknown[]) => getWorkflow(...a),
  },
}));

// The collaborative draft hook drags in the whole Yjs/WebSocket transport —
// substitute a deterministic local implementation that mirrors its contract.
const draftState: Record<string, unknown> = {};
const setSkipStageIds = vi.fn();
const setScope = vi.fn();
const setComposedGrid = vi.fn();
const setAidlcSetting = vi.fn();
const setCliModel = vi.fn();
const initFromIntent = vi.fn();
const applyComposedSelection = vi.fn();
const pruneAidlcSettings = vi.fn((..._a: unknown[]) => [] as string[]);
const flushDraft = vi.fn();
const setTitle = vi.fn();
const setPrompt = vi.fn();
vi.mock('@/hooks/useCollaborativeIntentDraft', () => ({
  useCollaborativeIntentDraft: () => ({
    title: (draftState.title as string) ?? '',
    prompt: (draftState.prompt as string) ?? '',
    titleText: draftState.titleText as Y.Text | undefined,
    promptText: draftState.promptText as Y.Text | undefined,
    scope: (draftState.scope as string) ?? null,
    composedGrid: (draftState.composedGrid as Record<string, 'EXECUTE' | 'SKIP'>) ?? null,
    policyScope: (draftState.policyScope as string) ?? null,
    skipStageIds: (draftState.skipStageIds as string[]) ?? null,
    aidlcSettings: (draftState.aidlcSettings as Record<string, string | boolean>) ?? null,
    cliModels: (draftState.cliModels as Record<string, string>) ?? {},
    synced: true,
    hydrated: (draftState.hydrated as boolean) ?? true,
    remoteUsers: new Map(),
    setCursor: vi.fn(),
    initFromIntent: (...a: unknown[]) => initFromIntent(...a),
    setTitle,
    setPrompt,
    setScope: (...a: unknown[]) => setScope(...a),
    setComposedGrid: (...a: unknown[]) => setComposedGrid(...a),
    setSkipStageIds: (...a: unknown[]) => setSkipStageIds(...a),
    setAidlcSetting: (...a: unknown[]) => setAidlcSetting(...a),
    setCliModel: (...a: unknown[]) => setCliModel(...a),
    setAidlcSettings: vi.fn(),
    pruneAidlcSettings: (...a: unknown[]) => pruneAidlcSettings(...a),
    applyComposedSelection: (...a: unknown[]) => applyComposedSelection(...a),
    flushDraft: (...a: unknown[]) => flushDraft(...a),
    conversationLanguageRejection: draftState.conversationLanguageRejection ?? null,
    isConversationLanguageRejected: () => Boolean(draftState.conversationLanguageRejection),
  }),
}));

import { ApiError, api } from '@/services/api';
import { TooltipProvider } from '@/components/ui/tooltip';
import IntentComposePage from './IntentComposePage';
import NewIntentPage from './NewIntentPage';
import { projectCapabilitiesQuery } from '@/hooks/useProjectCapabilities';
import { queryClient } from '@/lib/queryClient';

const baseProject = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  name: 'P',
  gitProvider: 'github',
  agentCli: 'kiro',
  createdAt: 'T',
  trackers: [],
  repos: [],
  workflowId: 'aidlc-v2',
  ...over,
});

const draftIntent = (over: Record<string, unknown> = {}) => ({
  intent: {
    id: 'i1',
    executionId: 'i1',
    projectId: 'p1',
    title: 'My intent',
    prompt: 'Build X',
    status: 'DRAFT',
    draftCreatorId: 'alice',
    workflowId: 'aidlc-v2',
    workflowVersion: 1,
    scope: 'feature',
    ...over,
  },
  stages: [],
  events: [],
  gates: [],
  steering: [],
  metrics: [],
  outputs: [],
  sensorRuns: [],
  artifacts: [],
});

const renderPage = (controls?: ReactNode, state?: Record<string, unknown>) =>
  render(
    <TooltipProvider>
      <MemoryRouter initialEntries={[{ pathname: '/space/p1/intent/i1/compose', state }]}>
        {controls}
        <Routes>
          <Route
            path="/space/:projectId/intent/:intentId/compose"
            element={<IntentComposePage />}
          />
          <Route path="/space/:projectId" element={<div data-testid="space-view" />} />
          <Route
            path="/space/:projectId/intent/:intentId"
            element={<div data-testid="intent-view" />}
          />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  );

const summaryPlan = (summary: Record<string, number>, stages: unknown[] = []) => ({
  valid: true,
  errors: [],
  warnings: [],
  plan: { stages, summary },
});

describe('IntentComposePage', () => {
  beforeEach(() => {
    create.mockReset();
    initFromIntent.mockReset();
    deleteIntent.mockReset().mockResolvedValue(undefined);
    getIssue.mockReset().mockResolvedValue({ title: 'Original issue', entityType: null });
    listComments.mockReset().mockResolvedValue([]);
    listIssuePages.mockReset();
    findBySource.mockReset().mockResolvedValue([]);
    setTitle.mockReset();
    setPrompt.mockReset();
    configure.mockReset().mockResolvedValue({});
    draftEditState.mockReset().mockResolvedValue({ draftRevision: 0, status: 'DRAFT' });
    listBranches
      .mockReset()
      .mockResolvedValue({ branches: ['main', 'release'], defaultBranch: 'main' });
    for (const k of Object.keys(draftState)) delete draftState[k];
    draftState.title = 'My intent';
    draftState.prompt = 'Build X';
    draftState.scope = 'feature';
    get.mockReset().mockResolvedValue(draftIntent());
    start.mockReset().mockResolvedValue({});
    update.mockReset().mockResolvedValue({});
    compose.mockReset().mockResolvedValue({ composeId: 'c1', state: 'PENDING', mode: 'front' });
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    composeReportUpload.mockReset();
    attachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
    attachmentUploadUrls.mockReset();
    deleteAttachment.mockReset().mockResolvedValue({});
    getProjectCapabilities.mockReset().mockResolvedValue({
      available: ['kiro', 'claude'],
      runtimeClis: [
        {
          cli: 'kiro',
          installed: true,
          authed: true,
          available: true,
          credentialSource: 'user',
        },
        {
          cli: 'claude',
          installed: true,
          authed: true,
          available: true,
          credentialSource: 'space',
        },
        { cli: 'opencode', installed: true, authed: false, available: false },
        { cli: 'codex', installed: false, authed: false, available: false },
      ],
    });
    flushDraft.mockReset().mockResolvedValue(undefined);
    reloadIntent.mockReset().mockResolvedValue(undefined);
    setSkipStageIds.mockReset();
    setScope.mockReset();
    setComposedGrid.mockReset();
    applyComposedSelection.mockReset();
    compiled.mockReset().mockResolvedValue({
      scopeGrid: {
        feature: { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' },
        bugfix: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      },
      autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
      graph: {
        nodes: [
          { stageId: 'init', phasePath: '01', order: 0 },
          { stageId: 'design', phasePath: '04', order: 1 },
          { stageId: 'build', phasePath: '04', order: 2 },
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
          name: 'Initialization',
          kind: 'phase',
          path: '01',
          parentPath: null,
          order: 0,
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
    executionPreview.mockReset().mockResolvedValue(
      summaryPlan({
        executedStages: 24,
        totalStages: 32,
        approvalGates: 18,
        perUnitStages: 5,
        skippedStages: 0,
        outOfScopeStages: 8,
      }),
    );
    validateGrid.mockReset();
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
  });

  it.each([
    { name: 'default', baseBranches: {}, sparseCheckout: {} },
    {
      name: 'saved',
      baseBranches: { 'owner/repo': 'release' },
      sparseCheckout: { 'owner/repo': ['services/api'] },
    },
  ])('starts from step 2 without rewriting $name Git settings', async (git) => {
    get.mockResolvedValue(
      draftIntent({ baseBranches: git.baseBranches, sparseCheckout: git.sparseCheckout }),
    );
    let finishFlush!: () => void;
    flushDraft.mockReturnValue(
      new Promise<void>((resolve) => {
        finishFlush = resolve;
      }),
    );
    renderPage(undefined, { wizardStep: 2 });
    const startButton = await screen.findByRole('button', { name: 'Start Intent' });
    const nextButton = screen.getByRole('button', { name: 'Next' });
    expect(startButton).toBeDisabled();
    expect(nextButton).toBeDisabled();

    await userEvent.click(await screen.findByTestId('agent-cli-kiro'));
    await waitFor(() => expect(startButton).toBeEnabled());
    expect(nextButton).toBeEnabled();
    await userEvent.click(startButton);
    expect(flushDraft).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(startButton).toBeDisabled();
    expect(nextButton).toBeDisabled();

    await act(async () => finishFlush());
    expect(start).toHaveBeenCalledWith('p1', 'i1', { agentCli: 'kiro' });
    expect(configure).not.toHaveBeenCalled();
    expect(reloadIntent).toHaveBeenCalledOnce();
    expect(await screen.findByTestId('intent-view')).toBeInTheDocument();
  });

  it('keeps the created issue visible through the intent read and draft hydration', async () => {
    const createdIntent = draftIntent({
      title: 'Imported title',
      prompt: 'Imported description',
      source: {
        bindingId: 'jira',
        provider: 'jira-cloud',
        resourceId: 'PROJ-1',
        resourceType: 'issue',
        resourceUrl: 'https://example.test/PROJ-1',
      },
    }).intent;
    let finishRead!: (detail: ReturnType<typeof draftIntent>) => void;
    get.mockReturnValue(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    draftState.hydrated = false;
    draftState.title = '';
    draftState.prompt = '';
    renderPage(undefined, { wizardStep: 1, createdIntent });
    expect(screen.getByLabelText('Title')).toHaveValue('Imported title');
    expect(screen.getByLabelText('Description')).toHaveValue('Imported description');
    expect(screen.getByLabelText('Description')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.queryByText('Write a description to continue')).not.toBeInTheDocument();
    expect(initFromIntent).not.toHaveBeenCalled();

    const latest = draftIntent({
      ...createdIntent,
      prompt: 'Persisted update',
      draftRevision: 2,
    });
    await act(async () => finishRead(latest));
    expect(screen.getByLabelText('Description')).toHaveValue('Persisted update');
    expect(initFromIntent).toHaveBeenCalledWith(latest.intent);
    expect(initFromIntent).not.toHaveBeenCalledWith(createdIntent);

    draftState.hydrated = true;
    draftState.title = 'Live title';
    draftState.prompt = 'A collaborator edited this';
    await userEvent.click(screen.getByRole('button', { name: 'Start from an issue' }));
    expect(screen.getByLabelText('Title')).toHaveValue('Live title');
    expect(screen.getByLabelText('Description')).toHaveValue('A collaborator edited this');
    expect(screen.getByLabelText('Description')).toBeEnabled();
    expect(setTitle).not.toHaveBeenCalled();
    expect(setPrompt).not.toHaveBeenCalled();
  });

  it('does not display a created draft handed off for another intent', () => {
    get.mockReturnValue(new Promise(() => {}));
    renderPage(undefined, {
      wizardStep: 1,
      createdIntent: draftIntent({ id: 'another-intent', title: 'Wrong intent' }).intent,
    });
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Wrong intent')).not.toBeInTheDocument();
    expect(initFromIntent).not.toHaveBeenCalled();
  });

  it('opens the intent discussion beside Description and supplies the explicitly selected CLI', async () => {
    draftState.title = 'My intent';
    const page = renderPage();
    await screen.findByTestId('agent-cli-kiro');
    expect(discussions.setAssistAgentCli).toHaveBeenLastCalledWith(null);

    await userEvent.click(screen.getByTestId('agent-cli-kiro'));
    expect(discussions.setAssistAgentCli).toHaveBeenLastCalledWith('kiro');
    await userEvent.click(screen.getByRole('button', { name: 'Previous' }));
    const discuss = screen.getByRole('button', { name: 'Discuss' });
    expect(discuss.parentElement).toHaveTextContent('Description');

    await userEvent.click(discuss);
    expect(discussions.openDiscussion).toHaveBeenCalledExactlyOnceWith({
      entityType: 'intent',
      entityId: undefined,
      entityTitle: 'My intent',
      questionIndex: undefined,
    });
    expect(discussions.openDiscussionById).not.toHaveBeenCalled();

    page.unmount();
    expect(discussions.setAssistAgentCli).toHaveBeenLastCalledWith(null);
  });

  it('reopens the existing intent discussion from its unread indicator', async () => {
    permissions.readOnly = true;
    discussions.discussionFor.mockReturnValue({
      id: 'existing-thread',
      messageCount: 3,
      unreadCount: 2,
    });
    renderPage(undefined, { wizardStep: 1 });
    await userEvent.click(await screen.findByRole('button', { name: 'Discuss (2 unread)' }));

    expect(discussions.discussionFor).toHaveBeenCalledWith('intent', undefined, undefined);
    expect(discussions.openDiscussionById).toHaveBeenCalledExactlyOnceWith('existing-thread');
    expect(discussions.openDiscussion).not.toHaveBeenCalled();
  });

  it('returns to the space immediately while deleting the draft in the background', async () => {
    let finishDelete!: () => void;
    deleteIntent.mockReturnValue(
      new Promise<void>((resolve) => {
        finishDelete = resolve;
      }),
    );
    renderPage(undefined, { wizardStep: 1, createdIntent: draftIntent().intent });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(deleteIntent).toHaveBeenCalledExactlyOnceWith('p1', 'i1');
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
    await act(async () => finishDelete());
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
  });

  it('returns to the space even if deleting the draft fails', async () => {
    deleteIntent.mockRejectedValue(new Error('Could not delete draft'));
    renderPage(undefined, { wizardStep: 1, createdIntent: draftIntent().intent });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(deleteIntent).toHaveBeenCalledExactlyOnceWith('p1', 'i1');
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
  });

  it('deletes an own draft reopened from a previous session', async () => {
    get.mockResolvedValue(
      draftIntent({ createdAt: '2026-11-01T08:00:00.000Z', draftCreatorId: 'alice' }),
    );
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Previous' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
    expect(deleteIntent).toHaveBeenCalledExactlyOnceWith('p1', 'i1');
  });

  it.each(['someone-else', null, undefined])(
    'leaves a reopened draft with creator %s intact when cancelling',
    async (draftCreatorId) => {
      get.mockResolvedValue(draftIntent({ draftCreatorId }));
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Previous' }));
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(await screen.findByTestId('space-view')).toBeInTheDocument();
      expect(deleteIntent).not.toHaveBeenCalled();
    },
  );

  it('uses the loaded creator instead of a stale creation handoff when cancelling', async () => {
    get.mockResolvedValue(draftIntent({ draftCreatorId: 'someone-else' }));
    renderPage(undefined, { wizardStep: 1, createdIntent: draftIntent().intent });
    await waitFor(() => expect(initFromIntent).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
    expect(deleteIntent).not.toHaveBeenCalled();
  });

  it('leaves a newly created draft intact when the member has no deletion rights', async () => {
    permissions.role = 'contributor';
    renderPage(undefined, { wizardStep: 1, createdIntent: draftIntent().intent });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
    expect(deleteIntent).not.toHaveBeenCalled();
  });

  it('leaves an own draft from a previous session intact when the member has no deletion rights', async () => {
    permissions.role = 'contributor';
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Previous' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('space-view')).toBeInTheDocument();
    expect(deleteIntent).not.toHaveBeenCalled();
  });

  it('reopens the issue picker and replaces the source and brief on the same draft', async () => {
    const source = {
      bindingId: 'b1',
      provider: 'github-issues',
      resourceType: 'issue',
      resourceId: '2',
      resourceUrl: 'https://github.com/owner/repo/issues/2',
    };
    const issue = {
      resourceId: '42',
      resourceType: 'issue',
      entityType: 'Task',
      title: 'Add search',
      body: 'Find books',
      labels: [],
      author: { handle: 'author' },
      resourceUrl: 'https://github.com/owner/repo/issues/42',
    };
    useProjectCache.mockReturnValue({
      loading: false,
      project: baseProject({
        trackers: [{ id: 'b1', provider: 'github-issues' }],
      }),
    });
    get.mockResolvedValue(draftIntent({ source }));
    trackerAttachments.mockReset().mockResolvedValue({ attachments: [] });
    listIssuePages.mockImplementation(async function* () {
      yield { items: [issue], done: true };
    });
    update.mockResolvedValue(
      draftIntent({
        source: { ...source, resourceId: '42', resourceUrl: issue.resourceUrl },
        draftRevision: 1,
      }).intent,
    );
    renderPage(undefined, {
      wizardStep: 1,
      sourceIssue: {
        bindingId: 'b1',
        resourceId: '2',
        entityType: null,
        title: 'Original issue',
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Start from an issue' }));
    expect(screen.getByRole('link', { name: 'Issue #2: Original issue' })).toHaveAttribute(
      'href',
      source.resourceUrl,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Change source issue' }));
    await userEvent.click(await screen.findByRole('button', { name: /#42 Add search/ }));
    await waitFor(() => expect(setPrompt).toHaveBeenCalledWith('# Add search\n\nFind books'));
    expect(findBySource).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ bindingId: 'b1', resourceId: '42' }),
      { excludeIntentId: 'i1', signal: expect.any(AbortSignal) },
    );
    expect(setTitle).toHaveBeenCalledWith('Add search');
    expect(update).toHaveBeenCalledExactlyOnceWith('p1', 'i1', {
      ifDraftRevision: 0,
      title: 'Add search',
      prompt: '# Add search\n\nFind books',
      source: {
        bindingId: 'b1',
        resourceId: '42',
        resourceType: 'issue',
        resourceUrl: issue.resourceUrl,
      },
    });
    expect(flushDraft.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]);
    expect(screen.getByRole('button', { name: 'Start from an issue' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start from an issue' }));
    expect(screen.getByRole('link', { name: 'Task #42: Add search' })).toHaveAttribute(
      'href',
      issue.resourceUrl,
    );
    await waitFor(() => expect(trackerAttachments).toHaveBeenCalledTimes(2));
    expect(configure).not.toHaveBeenCalled();
    expect(deleteIntent).not.toHaveBeenCalled();
  });

  it('keeps the old source and editable brief when changing the issue fails', async () => {
    const source = {
      bindingId: 'b1',
      provider: 'github-issues',
      resourceId: '2',
      resourceUrl: 'https://github.com/owner/repo/issues/2',
    };
    useProjectCache.mockReturnValue({
      loading: false,
      project: baseProject({
        trackers: [{ id: 'b1', provider: 'github-issues' }],
      }),
    });
    get.mockResolvedValue(draftIntent({ source }));
    trackerAttachments.mockReset().mockResolvedValue({ attachments: [] });
    listIssuePages.mockImplementation(async function* () {
      yield {
        items: [
          {
            resourceId: '42',
            resourceType: 'issue',
            title: 'Add search',
            body: 'Find books',
            labels: [],
            author: { handle: 'author' },
          },
        ],
        done: true,
      };
    });
    update.mockRejectedValue(new Error('Draft changed while saving'));
    renderPage(undefined, { wizardStep: 1 });
    await userEvent.click(await screen.findByRole('button', { name: 'Start from an issue' }));
    await userEvent.click(screen.getByRole('button', { name: 'Change source issue' }));
    await userEvent.click(await screen.findByRole('button', { name: /#42 Add search/ }));
    expect(await screen.findByText('Draft changed while saving')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Issue #2: Original issue' })).toHaveAttribute(
      'href',
      source.resourceUrl,
    );
    expect(setTitle).not.toHaveBeenCalled();
    expect(setPrompt).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /#42 Add search/ })).toBeEnabled();
  });

  it('reopens the version picker with the pen and reloads the stage catalog after saving', async () => {
    get.mockResolvedValue(
      draftIntent({
        methodologyRelease: { releaseId: 'release-old', importerRevision: 2 },
        draftRevision: 4,
        repos: ['owner/api'],
        baseBranches: { 'owner/api': 'release' },
        sparseCheckout: { 'owner/api': ['src'] },
      }),
    );
    configure.mockResolvedValue(
      draftIntent({
        methodologyRelease: { releaseId: 'release-new', importerRevision: 3 },
        draftRevision: 5,
        repos: ['owner/api'],
        baseBranches: { 'owner/api': 'release' },
        sparseCheckout: { 'owner/api': ['src'] },
      }).intent,
    );
    renderPage();
    await userEvent.click(await screen.findByTestId('agent-cli-kiro'));
    await userEvent.click(await screen.findByRole('button', { name: 'Edit AI-DLC version' }));
    const save = screen.getByRole('button', { name: 'Save version' });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.getByLabelText('AI-DLC version')).toHaveTextContent('release-old');
    expect(screen.getByRole('button', { name: /Next/ })).toBeDisabled();
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'release-new (stable, default)' }));
    await userEvent.click(save);
    await screen.findByRole('button', { name: 'Edit AI-DLC version' });
    expect(configure.mock.calls.at(-1)?.[3]).toMatchObject({ methodologyReleaseId: 'release-new' });
    await waitFor(() =>
      expect(compiled).toHaveBeenLastCalledWith('aidlc-v2', expect.anything(), 'release-new', 3, {
        projectId: 'p1',
        intentId: 'i1',
      }),
    );
    expect(setScope).not.toHaveBeenCalled();
    expect(setComposedGrid).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('release · src')).toBeVisible();
  });

  it('can retry importing the same issue after falling back to an incomplete brief', async () => {
    const source = {
      bindingId: 'b1',
      provider: 'jira-cloud',
      resourceType: 'issue',
      resourceId: 'PROJ-2',
      resourceUrl: 'https://example.atlassian.net/browse/PROJ-2',
    };
    const issue = {
      ...source,
      title: 'Add search',
      body: 'Available brief',
      labels: [],
      author: { handle: 'author' },
    };
    useProjectCache.mockReturnValue({
      loading: false,
      project: baseProject({ trackers: [{ id: 'b1', provider: 'jira-cloud' }] }),
    });
    get.mockResolvedValue(draftIntent({ source }));
    getIssue.mockResolvedValue({ ...issue, body: 'Complete description' });
    listIssuePages.mockImplementation(async function* () {
      yield { items: [issue], done: true };
    });
    update.mockResolvedValue(draftIntent({ source }).intent);
    renderPage(undefined, { wizardStep: 1, importWarning: 'Incomplete issue description' });
    await userEvent.click(await screen.findByRole('button', { name: 'Start from an issue' }));
    await userEvent.click(screen.getByRole('button', { name: 'Change source issue' }));
    await userEvent.click(await screen.findByRole('button', { name: /PROJ-2 Add search/ }));
    await waitFor(() =>
      expect(setPrompt).toHaveBeenCalledWith('# Add search\n\nComplete description'),
    );
    expect(screen.queryByText('Incomplete issue description')).not.toBeInTheDocument();
    expect(update).toHaveBeenCalledOnce();
  });

  it('consumes automatic import state so reloading does not restore removed files', async () => {
    const source = { bindingId: 'b1', resourceId: '42', provider: 'github-issues' };
    get.mockResolvedValue(draftIntent({ source, attachments: [] }));
    trackerAttachments.mockReset().mockResolvedValue({
      attachments: [
        {
          id: 'asset-1',
          filename: 'spec.pdf',
          url: 'https://github.com/user-attachments/files/1/spec.pdf',
        },
      ],
    });
    const attachment = {
      attachmentId: 'a1',
      filename: 'spec.pdf',
      size: 10,
      source: { ...source, attachmentId: 'asset-1' },
    };
    importTrackerAttachment.mockReset().mockImplementation(async () => {
      attachments.mockResolvedValue({ attachments: [attachment], attachmentRevision: 1 });
      return { status: 'imported', attachment };
    });
    const NavigationState = () => (
      <output data-testid="navigation-state">{JSON.stringify(useLocation().state)}</output>
    );
    const first = renderPage(<NavigationState />, {
      importTrackerAttachments: true,
      releaseSelectionFallback: true,
    });
    await screen.findByText('spec.pdf');
    expect(screen.getByTestId('attachment-list')).toHaveTextContent('spec.pdf');
    expect(screen.getByTestId('attachment-list')).toHaveTextContent('From source issue');
    expect(screen.queryByLabelText('Tracker attachment import')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry import' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(JSON.parse(screen.getByTestId('navigation-state').textContent || '{}')).toEqual({
        releaseSelectionFallback: true,
      });
    });
    const savedState = JSON.parse(screen.getByTestId('navigation-state').textContent || '{}');
    first.unmount();
    // The backend now has no attachment (the user removed it). Simulate a
    // reload using the history entry actually left by the first render.
    attachments.mockResolvedValue({ attachments: [], attachmentRevision: 2 });
    renderPage(<NavigationState />, savedState);
    await screen.findByText('spec.pdf: not imported');
    expect(trackerAttachments).toHaveBeenCalledTimes(2);
    expect(importTrackerAttachment).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['title', ''],
    ['title', '   '],
    ['prompt', ''],
    ['prompt', '   '],
  ])('blocks a reopened draft with a blank %s (%j)', async (field, value) => {
    draftState[field] = value;
    renderPage(<Link to="?edited=1">Refresh draft view</Link>);
    await userEvent.click(await screen.findByTestId('agent-cli-kiro'));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Start Intent' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Start Intent' }));
    expect(start).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(screen.getByRole('textbox', { name: 'Title' })).toBeRequired();
    expect(screen.getByRole('textbox', { name: 'Description' })).toBeRequired();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    // Simulate a collaborator completing the missing field, then re-render.
    draftState[field] = 'Complete brief';
    await userEvent.click(screen.getByRole('link', { name: 'Refresh draft view' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Start Intent' })).toBeEnabled();
  });

  it.each([
    ['title', 'Next'],
    ['prompt', 'Next'],
    ['title', 'Start Intent'],
    ['prompt', 'Start Intent'],
  ])('rechecks shared %s after the %s save completes', async (field, action) => {
    const doc = new Y.Doc();
    for (const name of ['title', 'prompt']) {
      const text = doc.getText(name);
      text.insert(0, draftState[name] as string);
      draftState[`${name}Text`] = text;
    }
    let finishSave!: () => void;
    flushDraft.mockReturnValue(
      new Promise<void>((resolve) => {
        finishSave = resolve;
      }),
    );
    const page = renderPage();
    await userEvent.click(await screen.findByTestId('agent-cli-kiro'));
    await userEvent.click(screen.getByRole('button', { name: action }));
    expect(flushDraft).toHaveBeenCalledOnce();
    // A peer clears the shared field while the persistence barrier is pending.
    await act(async () => {
      const text = doc.getText(field);
      text.delete(0, text.length);
      finishSave();
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Write a title and description to continue.',
    );
    expect(start).not.toHaveBeenCalled();
    expect(
      screen.getByRole('heading', { name: 'Step 2 of 3: AI-DLC configuration' }),
    ).toBeInTheDocument();
    await act(async () => {
      doc.getText(field).insert(0, 'Restored brief');
    });
    flushDraft.mockResolvedValue(undefined);
    await userEvent.click(screen.getByRole('button', { name: action }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    if (action === 'Next') {
      expect(
        screen.getByRole('heading', { name: 'Step 3 of 3: Git (optional)' }),
      ).toBeInTheDocument();
    } else {
      expect(await screen.findByTestId('intent-view')).toBeInTheDocument();
    }
    page.unmount();
    doc.destroy();
  });

  it('requires an explicit CLI while keeping the required scope default and optional options', async () => {
    renderPage();
    const cli = await screen.findByRole('radio', { name: /Kiro/ });
    expect(screen.getByRole('radiogroup', { name: 'Agent CLI' })).toHaveAttribute(
      'aria-required',
      'true',
    );
    expect(cli).toBeRequired();
    expect(cli).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Predefined' })).toBeRequired();
    expect(screen.getByRole('combobox', { name: 'Predefined' })).toHaveTextContent('feature');
    expect(screen.getByRole('button', { name: 'Start Intent' })).toBeDisabled();
    await userEvent.click(cli);
    expect(cli).toBeChecked();
    expect(screen.getByRole('button', { name: 'Start Intent' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: /AI-DLC options/ }));
    expect(screen.getByRole('combobox', { name: 'Output language' })).not.toBeRequired();
    expect(screen.getByTestId('compose-instructions')).not.toBeRequired();
  });

  it('reports a composed grid as the selected scope and lets a stock scope replace it', async () => {
    draftState.composedGrid = { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' };
    validateGrid.mockResolvedValue(summaryPlan({ executedStages: 2, totalStages: 3 }));
    renderPage();
    const scope = await screen.findByRole('combobox', { name: 'Predefined' });
    await waitFor(() => expect(scope).toHaveTextContent('composed grid (feature)'));
    expect(scope).toBeRequired();
    await userEvent.click(scope);
    await userEvent.click(screen.getByRole('option', { name: 'feature' }));
    expect(setScope).toHaveBeenCalledWith('feature');
    expect(setComposedGrid).toHaveBeenCalledWith(null);
  });

  it('focuses configuration after creating a draft without refocusing on hydration or shared updates', async () => {
    const user = userEvent.setup();
    const detail = draftIntent({ configurationPending: true, draftRevision: 0 });
    create.mockResolvedValue(detail.intent);
    let finishRead!: (value: typeof detail) => void;
    get.mockReturnValue(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    draftState.hydrated = false;
    function Wizard() {
      return (
        <StrictMode>
          <TooltipProvider>
            <MemoryRouter initialEntries={['/space/p1/intent/new']}>
              <Routes>
                <Route path="/space/:projectId/intent/new" element={<NewIntentPage />} />
                <Route
                  path="/space/:projectId/intent/:intentId/compose"
                  element={<IntentComposePage />}
                />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </StrictMode>
      );
    }
    const view = render(<Wizard />);
    await user.type(screen.getByLabelText('Title'), 'My intent');
    await user.type(screen.getByLabelText('Description'), 'Build X');
    screen.getByRole('button', { name: 'Next' }).focus();
    await user.keyboard('{Enter}');
    const heading = await screen.findByRole('heading', {
      name: 'Step 2 of 3: AI-DLC configuration',
    });
    expect(heading).toHaveFocus();
    expect(create).toHaveBeenCalledExactlyOnceWith('p1', {
      draftOnly: true,
      title: 'My intent',
      prompt: 'Build X',
    });
    expect(initFromIntent).not.toHaveBeenCalled();

    const previous = screen.getByRole('button', { name: 'Previous' });
    previous.focus();
    await act(async () => finishRead(detail));
    expect(initFromIntent).toHaveBeenCalledWith(detail.intent);
    expect(previous).toHaveFocus();

    draftState.hydrated = true;
    view.rerender(<Wizard />);
    expect(screen.getByLabelText('Description')).toBeEnabled();
    expect(previous).toHaveFocus();

    draftState.prompt = 'A collaborator edited this';
    view.rerender(<Wizard />);
    expect(screen.getByLabelText('Description')).toHaveValue('A collaborator edited this');
    expect(previous).toHaveFocus();

    const refreshed = draftIntent({ ...detail.intent, draftRevision: 1 });
    get.mockResolvedValue(refreshed);
    draftEditState.mockResolvedValue({ status: 'DRAFT', draftRevision: 1 });
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(initFromIntent).toHaveBeenCalledWith(refreshed.intent));
    expect(previous).toHaveFocus();
  });

  it.each([
    { wizardStep: 1, heading: 'Step 1 of 3: Intent definition' },
    { wizardStep: 2, heading: 'Step 2 of 3: AI-DLC configuration' },
    { wizardStep: undefined, heading: 'Step 2 of 3: AI-DLC configuration' },
  ])('focuses a delayed compose mount only for an explicit step ($wizardStep)', async (state) => {
    let finishRead!: (value: ReturnType<typeof draftIntent>) => void;
    get.mockReturnValue(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    renderPage(<button>Outside wizard</button>, { wizardStep: state.wizardStep });
    const outside = screen.getByRole('button', { name: 'Outside wizard' });
    outside.focus();
    expect(screen.queryByRole('heading', { name: state.heading })).not.toBeInTheDocument();

    await act(async () => finishRead(draftIntent()));
    const heading = screen.getByRole('heading', { name: state.heading });
    if (state.wizardStep) {
      expect(heading).toHaveFocus();
    } else {
      expect(outside).toHaveFocus();
    }
  });

  it('keeps business inputs on the first step and focuses each destination when navigating back', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(
      draftIntent({ attachments: [{ attachmentId: 'a1', filename: 'spec.pdf', size: 10 }] }),
    );
    renderPage(undefined, { wizardStep: 1 });
    expect(await screen.findByRole('button', { name: 'Remove spec.pdf' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-cli-kiro')).not.toBeVisible();
    expect(screen.getByTestId('start-intent')).not.toBeVisible();
    expect(screen.queryByRole('button', { name: /AI-DLC configuration/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(
      screen.getByRole('heading', { name: 'Step 2 of 3: AI-DLC configuration' }),
    ).toHaveFocus();
    await user.click(screen.getByTestId('agent-cli-kiro'));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Step 3 of 3: Git (optional)' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Previous' }));
    expect(
      screen.getByRole('heading', { name: 'Step 2 of 3: AI-DLC configuration' }),
    ).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: /AI-DLC configuration/ }));
    expect(
      screen.getByRole('heading', { name: 'Step 2 of 3: AI-DLC configuration' }),
    ).toHaveFocus();
    expect(screen.getByTestId('agent-cli-kiro')).toBeVisible();
    // The circle is part of the same button as the step label.
    await user.click(
      screen
        .getByRole('button', { name: /Intent definition/ })
        .querySelector('[aria-hidden="true"]')!,
    );
    expect(screen.getByRole('heading', { name: 'Step 1 of 3: Intent definition' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Remove spec.pdf' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument();
  });

  it('saves Git choices immediately and starts a reopened draft without rewriting them', async () => {
    const user = userEvent.setup();
    let persisted = draftIntent({
      repos: ['owner/api'],
      gitProvider: 'gitlab',
      repoProviders: { 'owner/api': 'gitlab' },
      draftRevision: 12,
    });
    get.mockImplementation(async () => persisted);
    configure.mockImplementation(async (_project, _intent, revision, selection) => {
      expect(revision).toBe(12);
      persisted = draftIntent({
        ...persisted.intent,
        baseBranches: selection.baseBranches,
        sparseCheckout: selection.sparseCheckout,
        draftRevision: 13,
      });
      return persisted.intent;
    });
    const first = renderPage();
    await user.click(await screen.findByTestId('agent-cli-kiro'));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(await screen.findByRole('button', { name: 'Change owner/api' }));
    expect(listBranches).toHaveBeenCalledWith('p1', 'gitlab', 'owner/api');
    await user.type(
      screen.getByLabelText('Directories for owner/api'),
      ' services/api \n\npackages/shared',
    );
    await user.click(screen.getByLabelText('Base branch for owner/api'));
    await user.click(screen.getByRole('option', { name: 'release' }));
    expect(screen.getByRole('button', { name: 'Start Intent' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save owner/api' }));
    await waitFor(() =>
      expect(screen.queryByLabelText('Directories for owner/api')).not.toBeInTheDocument(),
    );
    expect(configure).toHaveBeenCalledWith('p1', 'i1', 12, {
      kind: 'git',
      baseBranches: { 'owner/api': 'release' },
      sparseCheckout: { 'owner/api': ['services/api', 'packages/shared'] },
    });
    expect(start).not.toHaveBeenCalled();
    first.unmount();
    renderPage();
    await user.click(await screen.findByTestId('agent-cli-kiro'));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('release · services/api, packages/shared')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Start Intent' }));
    await screen.findByTestId('intent-view');
    expect(configure).toHaveBeenCalledTimes(1);
  });

  it('keeps Git edits visible and Start blocked when Save conflicts with another edit', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(draftIntent({ repos: ['owner/api'] }));
    configure.mockRejectedValueOnce(
      new ApiError(409, 'Draft changed. Reload and retry.', { code: 'edit_conflict' }),
    );
    renderPage();
    await user.click(await screen.findByTestId('agent-cli-kiro'));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Change owner/api' }));
    await user.type(screen.getByLabelText('Directories for owner/api'), 'src');
    await user.click(screen.getByRole('button', { name: 'Save owner/api' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Draft changed. Reload and retry.');
    expect(screen.getByLabelText('Directories for owner/api')).toHaveValue('src');
    expect(screen.getByRole('button', { name: 'Start Intent' })).toBeDisabled();
    expect(start).not.toHaveBeenCalled();
  });

  it('does not overwrite Git choices saved by another session while local edits were open', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(draftIntent({ repos: ['owner/api'], draftRevision: 1 }));
    renderPage();
    await user.click(await screen.findByTestId('agent-cli-kiro'));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Change owner/api' }));
    await user.type(screen.getByLabelText('Directories for owner/api'), 'src');
    get.mockResolvedValue(
      draftIntent({
        repos: ['owner/api'],
        baseBranches: { 'owner/api': 'teammate-branch' },
        draftRevision: 2,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Save owner/api' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Repository settings changed in another session',
    );
    expect(configure).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Directories for owner/api')).toHaveValue('src');
  });

  it('blocks Next with an explanation when the output language was rejected', async () => {
    draftState.conversationLanguageRejection = { tag: 'unknown', reason: 'unsupported' };
    renderPage();
    await userEvent.click(await screen.findByTestId('agent-cli-kiro'));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await userEvent.hover(screen.getByRole('button', { name: 'Next' }).parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Choose the output language again in AI-DLC options to continue',
    );
  });

  it('resumes an explicit validation release from the saved draft without router state', async () => {
    get.mockResolvedValue(
      draftIntent({
        configurationPending: true,
        draftSetup: {
          requestedReleaseId: 'release-old',
          testReleaseMode: true,
          fromIntentId: 'original',
        },
      }),
    );
    configure.mockResolvedValue(
      draftIntent({
        methodologyRelease: { releaseId: 'release-old' },
        methodologyReleaseTest: true,
      }).intent,
    );
    renderPage();
    const save = await screen.findByRole('button', { name: 'Use this configuration' });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.getByLabelText('AI-DLC version')).toHaveTextContent('release-old');
    expect(screen.getByText(/Version validation intent:/)).toBeVisible();
    expect(screen.getByText(/new intent copied from an existing intent/)).toBeVisible();
    await userEvent.click(save);
    expect(configure).toHaveBeenCalledWith(
      'p1',
      'i1',
      0,
      expect.objectContaining({
        initial: true,
        methodologyReleaseId: 'release-old',
        methodologyReleaseTest: true,
      }),
    );
  });

  it('shows the fallback notice after version selection is disabled during configuration', async () => {
    get.mockResolvedValue(draftIntent({ configurationPending: true }));
    configure
      .mockRejectedValueOnce(
        new ApiError(400, 'Selection disabled', { code: 'release_selection_disabled' }),
      )
      .mockResolvedValueOnce(
        draftIntent({ methodologyRelease: { releaseId: 'release-new' } }).intent,
      );
    renderPage();
    const save = await screen.findByRole('button', { name: 'Use this configuration' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'release-old' }));
    await userEvent.click(save);
    expect(
      await screen.findByText(/AI-DLC version selection was disabled while this page was open/),
    ).toBeVisible();
    expect(configure).toHaveBeenCalledTimes(2);
    expect(configure.mock.calls[1][3].methodologyReleaseId).toBeUndefined();
  });

  it('removes files using the current revision and keeps them visible if deletion fails', async () => {
    const first = { attachmentId: 'a1', filename: 'spec.pdf', size: 10 };
    const second = { attachmentId: 'a2', filename: 'notes.md', size: 20 };
    get.mockResolvedValue(draftIntent({ attachments: [first, second], attachmentRevision: 7 }));
    attachments.mockResolvedValue({ attachments: [second], attachmentRevision: 8 });
    const user = userEvent.setup();
    renderPage(undefined, { wizardStep: 1 });

    await user.click(await screen.findByRole('button', { name: 'Remove spec.pdf' }));
    expect(deleteAttachment).toHaveBeenCalledWith('p1', 'i1', 'a1', 7);
    await waitFor(() => expect(screen.queryByText('spec.pdf')).not.toBeInTheDocument());
    expect(screen.getByText('notes.md')).toBeInTheDocument();

    deleteAttachment.mockRejectedValueOnce(new Error('Could not remove file'));
    await user.click(screen.getByRole('button', { name: 'Remove notes.md' }));
    expect(deleteAttachment).toHaveBeenLastCalledWith('p1', 'i1', 'a2', 8);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not remove file');
    expect(screen.getByText('notes.md')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove notes.md' })).toBeEnabled();
  });

  it('uploads PDF, DOCX, and XLSX originals to reach the 50-file limit', async () => {
    const existing = Array.from({ length: 47 }, (_, index) => ({
      attachmentId: `existing-${index}`,
      filename: `notes-${index}.md`,
      mimeType: 'text/markdown',
      size: 1,
    }));
    get.mockResolvedValue(draftIntent({ attachments: existing }));
    const documents = [
      { filename: 'spec.PDF', mimeType: 'application/pdf' },
      {
        filename: 'brief.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
      {
        filename: 'budget.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    ];
    // Browsers may omit the MIME type; the filename determines the upload descriptor.
    const files = documents.map(
      ({ filename }) => new File([new Uint8Array([0, 128, 255])], filename),
    );
    const uploads = documents.map((document, index) => ({
      attachmentId: `a${index}`,
      url: `https://uploads.example.com/${index}`,
      fields: { key: `staging/${index}`, 'Content-Type': document.mimeType },
    }));
    attachmentUploadUrls.mockResolvedValue({ uploads });
    attachments.mockResolvedValue({
      attachments: [
        ...existing,
        ...documents.map((document, index) => ({
          ...document,
          attachmentId: uploads[index].attachmentId,
          size: files[index].size,
        })),
      ],
      attachmentRevision: 1,
    });
    const open = vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(() => {});
    const status = vi.spyOn(XMLHttpRequest.prototype, 'status', 'get').mockReturnValue(204);
    const send = vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (
      this: XMLHttpRequest,
    ) {
      this.dispatchEvent(new ProgressEvent('load'));
    });
    try {
      const user = userEvent.setup();
      renderPage();
      await user.upload(await screen.findByTestId('attachment-picker'), files);

      await waitFor(() => expect(screen.getByTestId('attachment-list').children).toHaveLength(50));
      expect(attachmentUploadUrls).toHaveBeenCalledWith(
        'p1',
        'i1',
        documents.map((document, index) => ({ ...document, size: files[index].size })),
      );
      for (const [index, file] of files.entries()) {
        expect(open).toHaveBeenNthCalledWith(index + 1, 'POST', uploads[index].url);
        const form = send.mock.calls[index][0] as FormData;
        expect(form.get('file')).toBe(file);
        expect(form.get('Content-Type')).toBe(documents[index].mimeType);
        expect(screen.getByText(file.name)).toBeInTheDocument();
      }
      expect(screen.queryByTestId('attachment-progress')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Attach files', hidden: true })).toBeDisabled();
    } finally {
      open.mockRestore();
      status.mockRestore();
      send.mockRestore();
    }
  });

  it('releases the reservation of an upload that failed', async () => {
    const files = [new File(['<svg/>'], 'diagram.svg'), new File(['# notes'], 'notes.md')];
    const uploads = files.map((_, index) => ({
      attachmentId: `a${index}`,
      url: `https://uploads.example.com/${index}`,
      fields: { key: `staging/${index}` },
    }));
    attachmentUploadUrls.mockResolvedValue({ uploads });
    deleteAttachment.mockResolvedValue(undefined);
    const open = vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(() => {});
    // The first upload is refused (S3 403), the second succeeds.
    let sent = 0;
    const status = vi.spyOn(XMLHttpRequest.prototype, 'status', 'get').mockImplementation(function (
      this: XMLHttpRequest & { sentIndex?: number },
    ) {
      return this.sentIndex === 0 ? 403 : 204;
    });
    const send = vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (
      this: XMLHttpRequest & { sentIndex?: number },
    ) {
      this.sentIndex = sent++;
      this.dispatchEvent(new ProgressEvent('load'));
    });
    try {
      const user = userEvent.setup();
      renderPage();
      await user.upload(await screen.findByTestId('attachment-picker'), files);

      expect(await screen.findByText('Failed to upload diagram.svg')).toBeInTheDocument();
      expect(deleteAttachment).toHaveBeenCalledTimes(1);
      expect(deleteAttachment).toHaveBeenCalledWith('p1', 'i1', 'a0', expect.any(Number));
    } finally {
      open.mockRestore();
      status.mockRestore();
      send.mockRestore();
    }
  });

  it('releases five failed uploads one at a time and says when one could not be released', async () => {
    const files = Array.from({ length: 5 }, (_, index) => new File(['x'], `${index}.md`));
    const uploads = files.map((_, index) => ({
      attachmentId: `a${index}`,
      url: `https://uploads.example.com/${index}`,
      fields: { key: `staging/${index}` },
    }));
    attachmentUploadUrls.mockResolvedValue({ uploads });
    let inFlight = 0;
    let maxInFlight = 0;
    deleteAttachment.mockImplementation(async (_p: string, _i: string, attachmentId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (attachmentId === 'a3') throw new ApiError(500, 'Internal server error');
      if (attachmentId === 'a4') throw new ApiError(404, 'Attachment not found');
    });
    const open = vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(() => {});
    const status = vi.spyOn(XMLHttpRequest.prototype, 'status', 'get').mockReturnValue(403);
    const send = vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (
      this: XMLHttpRequest,
    ) {
      this.dispatchEvent(new ProgressEvent('load'));
    });
    try {
      const user = userEvent.setup();
      renderPage();
      await user.upload(await screen.findByTestId('attachment-picker'), files);

      expect(
        await screen.findByText(
          'Failed to upload 0.md. Start may be refused for up to 5 minutes while the failed upload expires.',
        ),
      ).toBeInTheDocument();
      expect(deleteAttachment.mock.calls.map((call) => call[2])).toEqual([
        'a0',
        'a1',
        'a2',
        'a3',
        'a4',
      ]);
      expect(maxInFlight).toBe(1);
    } finally {
      open.mockRestore();
      status.mockRestore();
      send.mockRestore();
    }
  });

  it.each([
    {
      name: 'an oversized PDF',
      files: [new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.pdf')],
      error: 'Each file must be between 1 byte and 5 MB',
    },
    {
      name: 'more than 50 documents',
      files: Array.from({ length: 51 }, (_, index) => new File(['pdf'], `${index}.pdf`)),
      error: 'Attach up to 50 files.',
    },
    {
      name: 'documents exceeding 25 MB combined',
      files: Array.from(
        { length: 6 },
        (_, index) => new File([new Uint8Array(5 * 1024 * 1024)], `${index}.pdf`),
      ),
      error: 'Attachments cannot exceed 25 MB in total.',
    },
    {
      name: 'a macro-enabled document',
      files: [new File(['docm'], 'macros.docm')],
      error: 'Unsupported file format',
    },
  ])('rejects $name before requesting uploads', async ({ files, error }) => {
    const user = userEvent.setup({ applyAccept: false });
    renderPage();
    await user.upload(await screen.findByTestId('attachment-picker'), files);
    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(attachmentUploadUrls).not.toHaveBeenCalled();
  });

  it('renders the exact stage/gate counts from the preview summary', async () => {
    renderPage();
    const summary = await screen.findByTestId('scope-summary');
    expect(summary.textContent).toContain('Runs 24 of 32 stages');
    expect(summary.textContent).toContain('18 approval gates');
    expect(summary.textContent).toContain('5 stages fan out per unit of work');
  });

  it('keeps workflow reads stable when the intent reloads as an equivalent new object', async () => {
    // A trailing-slash link keeps the same route and params mounted but gives
    // useNavigate a new identity, which re-runs the page's intent load and
    // replaces `intent` with a new object carrying the same data.
    get.mockImplementation(() => Promise.resolve(draftIntent()));
    const user = userEvent.setup();
    renderPage(
      <Link to="/space/p1/intent/i1/compose/" data-testid="reload-intent">
        Reload
      </Link>,
    );

    await waitFor(() => expect(compiled).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(executionPreview).toHaveBeenCalledTimes(1));

    await user.click(screen.getByTestId('reload-intent'));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(compiled).toHaveBeenCalledTimes(1);
    expect(executionPreview).toHaveBeenCalledTimes(1);
  });

  it('polls lightweight draft state without reloading unchanged configuration', async () => {
    vi.useFakeTimers();
    try {
      const page = renderPage();
      await act(async () => {});
      expect(get).toHaveBeenCalledOnce();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(draftEditState).toHaveBeenCalledTimes(3);
      expect(attachments).toHaveBeenCalledTimes(3);
      expect(get).toHaveBeenCalledOnce();
      expect(screen.queryByTestId('intent-view')).not.toBeInTheDocument();
      page.unmount();
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(draftEditState).toHaveBeenCalledTimes(3);
      expect(attachments).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies a configuration refresh without postponing the next attachment poll', async () => {
    vi.useFakeTimers();
    try {
      get.mockResolvedValue(draftIntent({ draftRevision: 1 }));
      draftEditState.mockResolvedValue({ draftRevision: 2, status: 'DRAFT' });
      const page = renderPage();
      await act(async () => {});
      let finishRefresh!: (detail: ReturnType<typeof draftIntent>) => void;
      get.mockReturnValue(
        new Promise((resolve) => {
          finishRefresh = resolve;
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(get).toHaveBeenCalledTimes(2);
      expect(attachments).toHaveBeenCalledOnce();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
        finishRefresh(
          draftIntent({
            draftRevision: 2,
            methodologyRelease: { releaseId: 'release-new' },
          }),
        );
      });
      expect(screen.getByText(/AI-DLC version/).parentElement).toHaveTextContent('release-new');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(attachments).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledTimes(2);
      page.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('redirects on focus when another member has started the draft', async () => {
    renderPage();
    await screen.findByTestId('compose-panel');
    draftEditState.mockResolvedValue({ status: 'RUNNING', draftRevision: 1 });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await screen.findByTestId('intent-view')).toBeInTheDocument();
    expect(get).toHaveBeenCalledOnce();
  });

  it('retries a failed configuration check when focus returns', async () => {
    renderPage();
    await screen.findByTestId('compose-panel');
    draftEditState.mockRejectedValueOnce(new Error('Offline'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(screen.getByTestId('compose-panel')).toBeInTheDocument();
    draftEditState.mockResolvedValue({ status: 'DRAFT', draftRevision: 1 });
    get.mockResolvedValue(
      draftIntent({
        draftRevision: 1,
        methodologyRelease: { releaseId: 'release-new' },
      }),
    );
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(screen.getByText(/AI-DLC version/).parentElement).toHaveTextContent('release-new');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('previews a composed grid through validate-grid instead of the scope preview', async () => {
    draftState.composedGrid = { a: 'EXECUTE', b: 'SKIP' };
    draftState.scope = 'my-custom';
    get.mockReset().mockResolvedValue(
      draftIntent({
        workflowId: 'aidlc-v2',
        workflowVersion: 7,
        methodologyRelease: { releaseId: 'aidlc:demoted', importerRevision: 1 },
      }),
    );
    useProjectCache.mockReturnValue({
      project: baseProject({ workflowId: 'project-latest', workflowVersion: 9 }),
      loading: false,
    });
    validateGrid.mockResolvedValue(
      summaryPlan({
        executedStages: 2,
        totalStages: 3,
        approvalGates: 1,
        perUnitStages: 0,
        skippedStages: 0,
        outOfScopeStages: 1,
      }),
    );
    renderPage();
    await waitFor(() => expect(validateGrid).toHaveBeenCalled());
    expect(validateGrid.mock.calls[0][1]).toMatchObject({
      composedGrid: { a: 'EXECUTE', b: 'SKIP' },
      scope: 'my-custom',
    });
    await waitFor(() =>
      expect(
        validateGrid.mock.calls.some(
          ([, input]) => input.projectId === 'p1' && input.intentId === 'i1',
        ),
      ).toBe(true),
    );
    const authorizedGridCall = validateGrid.mock.calls.find(
      ([, input]) => input.projectId === 'p1' && input.intentId === 'i1',
    );
    expect(authorizedGridCall?.[1]).toMatchObject({
      composedGrid: { a: 'EXECUTE', b: 'SKIP' },
      scope: 'my-custom',
      version: 7,
    });
    expect(authorizedGridCall?.[1]).toMatchObject({ projectId: 'p1', intentId: 'i1' });
    expect(authorizedGridCall).toMatchObject([
      'aidlc-v2',
      {
        release: 'aidlc:demoted',
        releaseImporterRevision: 1,
        projectId: 'p1',
        intentId: 'i1',
      },
    ]);
    expect(executionPreview).not.toHaveBeenCalled();
    const summary = await screen.findByTestId('scope-summary');
    expect(summary.textContent).toContain('Customized scope');
    expect(summary.textContent).toContain('Runs 2 of 3 stages');
  });

  it('shows no skip-checkbox section — the stage grid is the single selection surface', async () => {
    renderPage();
    await screen.findByTestId('scope-summary');
    expect(screen.queryByText('Skip stages')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Customize stages' })).toBeInTheDocument();
  });

  it('disables draft-mutating controls until persisted state is hydrated', async () => {
    const user = userEvent.setup();
    draftState.hydrated = false;

    renderPage();

    expect(await screen.findByLabelText('Title')).toBeDisabled();
    expect(screen.getByLabelText('Description')).toBeDisabled();
    expect(document.getElementById('draft-scope')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /AI-DLC options/ }));
    expect(screen.getByRole('combobox', { name: 'Output language' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach files', hidden: true })).toBeDisabled();
    expect(screen.getByTestId('compose-instructions')).toBeDisabled();
    expect(screen.getByTestId('compose-start')).toBeDisabled();
    expect(screen.getByTestId('start-intent')).toBeDisabled();

    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    const designBox = (await screen.findByTestId('grid-stage-design')).querySelector(
      'input',
    ) as HTMLInputElement;
    expect(designBox).toBeDisabled();
  });

  it('legacy deselections render as SKIP in the grid and are absorbed on the first edit', async () => {
    const user = userEvent.setup();
    // A draft created through the API with the old skip overlay.
    draftState.skipStageIds = ['design'];
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    // The deselected stage shows unchecked even though the scope runs it.
    const designBox = screen
      .getByTestId('grid-stage-design')
      .querySelector('input') as HTMLInputElement;
    expect(designBox.checked).toBe(false);
    // Editing any stage folds the deselection into the grid and clears the overlay.
    await user.click(screen.getByTestId('grid-stage-build').querySelector('input')!);
    expect(setComposedGrid).toHaveBeenCalledWith(
      { init: 'EXECUTE', design: 'SKIP', build: 'SKIP' },
      // The stock scope the grid was built from, recorded on every release:
      // this one authors no per-intent setting, so the plan, the preview and
      // the save all ignore the base and the grid resolves exactly the policy
      // it resolved before.
      'feature',
    );
    expect(setSkipStageIds).toHaveBeenCalledWith(null);
  });

  it('lets a member without stage decision rights flush the draft and start the intent', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByTestId('agent-cli-kiro'));
    const startBtn = await screen.findByTestId('start-intent');
    await waitFor(() => expect(startBtn).toBeEnabled());
    await user.click(startBtn);
    await waitFor(() => expect(start).toHaveBeenCalledWith('p1', 'i1', { agentCli: 'kiro' }));
    expect(flushDraft.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0]);
    expect(start.mock.invocationCallOrder[0]).toBeLessThan(
      reloadIntent.mock.invocationCallOrder[0],
    );
    expect(await screen.findByTestId('intent-view')).toBeInTheDocument();
  });

  it('a non-DRAFT intent leaves the compose step for the intent view', async () => {
    get.mockResolvedValue(draftIntent({ status: 'RUNNING' }));
    renderPage();
    expect(await screen.findByTestId('intent-view')).toBeInTheDocument();
  });

  it('starts a compose session with the typed steering instructions', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('compose-panel');
    await user.click(screen.getByTestId('agent-cli-kiro'));
    await user.type(screen.getByTestId('compose-instructions'), 'keep it lean');
    await user.click(screen.getByTestId('compose-start'));
    await waitFor(() =>
      expect(compose).toHaveBeenCalledWith('p1', 'i1', {
        agentCli: 'kiro',
        instructions: 'keep it lean',
      }),
    );
  });

  it('requires an explicit CLI selection before Compose or Start', async () => {
    renderPage();
    expect(await screen.findByTestId('compose-start')).toBeDisabled();
    expect(screen.getByTestId('start-intent')).toBeDisabled();
    expect(discussions.setAssistAgentCli).toHaveBeenLastCalledWith(null);
    expect(screen.queryByText('Select an agent CLI to continue')).not.toBeInTheDocument();
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    await userEvent.hover(next.parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Select an agent CLI to continue');
    await userEvent.click(screen.getByTestId('agent-cli-kiro'));
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(next).toBeEnabled();
  });

  it('requires a fresh CLI selection when switching drafts in the same space', async () => {
    get.mockImplementation((_projectId, intentId) =>
      Promise.resolve(draftIntent({ id: intentId, executionId: intentId })),
    );
    const user = userEvent.setup();
    renderPage(
      <Link to="/space/p1/intent/i2/compose" data-testid="switch-draft">
        Switch draft
      </Link>,
    );

    await user.click(await screen.findByTestId('agent-cli-kiro'));
    expect(screen.getByTestId('start-intent')).toBeEnabled();

    await user.click(screen.getByTestId('switch-draft'));

    await waitFor(() => expect(get).toHaveBeenCalledWith('p1', 'i2'));
    expect(screen.getByTestId('agent-cli-kiro')).not.toBeChecked();
    expect(screen.getByTestId('start-intent')).toBeDisabled();
    screen.getByRole('button', { name: 'Next' }).parentElement!.focus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Select an agent CLI to continue');
  });

  it('reports missing credentials without claiming the CLIs are not installed', async () => {
    getProjectCapabilities.mockResolvedValue({
      available: [],
      runtimeClis: [],
      credentialSources: { bedrock: null, kiro: null },
    });

    renderPage();

    expect(
      await screen.findByText(
        'No agent credential is currently available. Add one before starting this draft.',
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText('no credential')).toHaveLength(4);
    expect(screen.queryByText('not installed')).not.toBeInTheDocument();
    expect(screen.getByTestId('start-intent')).toBeDisabled();
  });

  it('greys out a CLI the platform admin disabled', async () => {
    getProjectCapabilities.mockResolvedValue({
      available: ['kiro'],
      disabledClis: ['codex'],
      runtimeClis: [
        {
          cli: 'kiro',
          installed: true,
          authed: true,
          available: true,
          enabled: true,
          credentialSource: 'platform',
        },
        {
          cli: 'codex',
          installed: true,
          authed: true,
          available: false,
          enabled: false,
          credentialSource: 'platform',
        },
      ],
      credentialSources: { bedrock: 'platform', kiro: 'platform' },
    });

    renderPage();

    expect(await screen.findByText('disabled by admin')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('agent-cli-codex')).toBeDisabled());
    expect(screen.getByTestId('agent-cli-kiro')).toBeEnabled();
  });

  it('says a CLI is unavailable because of the Bedrock gateway, not for a missing credential', async () => {
    const cli = (name: string, available: boolean) => ({
      cli: name,
      installed: true,
      authed: true,
      available,
      enabled: true,
      credentialSource: 'platform',
      ...(available ? {} : { unavailableReason: 'bedrock-gateway' }),
    });
    getProjectCapabilities.mockResolvedValue({
      available: ['claude'],
      runtimeClis: [cli('claude', true), cli('opencode', false), cli('codex', false)],
      credentialSources: { bedrock: 'platform', kiro: null },
    });

    renderPage();

    expect(await screen.findAllByText('not supported by the Bedrock gateway')).toHaveLength(2);
    expect(screen.getByTestId('agent-cli-opencode')).toBeDisabled();
    expect(screen.getByTestId('agent-cli-codex')).toBeDisabled();
    expect(screen.getByTestId('agent-cli-claude')).toBeEnabled();
  });

  it('shows a loader and placeholders while agent CLIs are loading', async () => {
    let resolveCapabilities: (value: unknown) => void = () => {};
    getProjectCapabilities.mockReturnValue(
      new Promise((resolve) => {
        resolveCapabilities = resolve;
      }),
    );

    renderPage();

    expect(await screen.findByTestId('agent-cli-loader')).toBeInTheDocument();
    expect(screen.getByTestId('agent-cli-placeholders')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-kiro')).not.toBeInTheDocument();
    expect(screen.queryByText('no credential')).not.toBeInTheDocument();

    await act(async () => {
      resolveCapabilities({
        available: ['kiro', 'claude'],
        runtimeClis: [
          {
            cli: 'kiro',
            installed: true,
            authed: true,
            available: true,
            credentialSource: 'user',
          },
          {
            cli: 'claude',
            installed: true,
            authed: true,
            available: true,
            credentialSource: 'space',
          },
        ],
      });
    });

    expect(await screen.findByTestId('agent-cli-kiro')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-loader')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-placeholders')).not.toBeInTheDocument();
  });

  it('shows the CLIs at once from a capability read the New Intent page already finished', async () => {
    await queryClient.prefetchQuery(projectCapabilitiesQuery('p1'));
    expect(getProjectCapabilities).toHaveBeenCalledTimes(1);

    renderPage();

    expect(await screen.findByTestId('agent-cli-kiro')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-loader')).not.toBeInTheDocument();
    await screen.findByTestId('start-intent');
    expect(getProjectCapabilities).toHaveBeenCalledTimes(1);
  });

  // The answer read before a key was saved says the CLI has no credential.
  // Showing it while the next read runs would ask for the key just saved.
  it('shows the loader, not the answer from before a key was saved, until the new one arrives', async () => {
    const kiro = (available: boolean) => ({
      available: available ? ['kiro'] : [],
      runtimeClis: [
        {
          cli: 'kiro',
          installed: true,
          authed: available,
          available,
          credentialSource: available ? 'user' : null,
        },
      ],
      credentialSources: { bedrock: null, kiro: available ? 'user' : null },
    });
    let answerNewRead: (value: unknown) => void = () => {};
    getProjectCapabilities
      .mockReset()
      .mockResolvedValueOnce(kiro(false))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerNewRead = resolve;
          }),
      );
    // Read on an earlier visit; the key is then saved on the settings page.
    await queryClient.prefetchQuery(projectCapabilitiesQuery('p1'));
    const { agentsService: service } =
      await vi.importActual<typeof import('@/services/agents')>('@/services/agents');
    const put = vi.spyOn(api, 'put').mockResolvedValue({ saved: true });
    try {
      await service.updatePersonalCredentials({ kiroApiKey: 'k' });
    } finally {
      put.mockRestore();
    }

    renderPage();

    expect(await screen.findByTestId('agent-cli-loader')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-kiro')).not.toBeInTheDocument();
    expect(screen.queryByText('Add credential')).not.toBeInTheDocument();
    expect(getProjectCapabilities).toHaveBeenCalledTimes(2);

    await act(async () => {
      answerNewRead(kiro(true));
    });

    expect(await screen.findByTestId('agent-cli-kiro')).toBeEnabled();
    expect(screen.queryByTestId('agent-cli-loader')).not.toBeInTheDocument();
    expect(screen.queryByText('Add credential')).not.toBeInTheDocument();
  });

  it('reads the capabilities again while the model lists are being refreshed, and stops once they are', async () => {
    const answer = (refreshing?: boolean) => ({
      available: ['kiro'],
      runtimeClis: [
        { cli: 'kiro', installed: true, authed: true, available: true, credentialSource: 'user' },
      ],
      ...(refreshing === undefined ? {} : { refreshing }),
    });
    getProjectCapabilities
      .mockReset()
      .mockResolvedValueOnce(answer(true))
      .mockResolvedValueOnce(answer(true))
      .mockResolvedValue(answer(false));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      expect(await screen.findByTestId('agent-cli-kiro')).toBeInTheDocument();
      expect(getProjectCapabilities).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(2);
      // A re-read keeps the list on screen instead of falling back to the loader.
      expect(screen.getByTestId('agent-cli-kiro')).toBeInTheDocument();
      expect(screen.queryByTestId('agent-cli-loader')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // A failed re-read keeps the last answer, and with it its `refreshing` flag.
  it('stops reading the capabilities again when a re-read fails', async () => {
    getProjectCapabilities
      .mockReset()
      .mockResolvedValueOnce({
        available: ['kiro'],
        runtimeClis: [
          { cli: 'kiro', installed: true, authed: true, available: true, credentialSource: 'user' },
        ],
        refreshing: true,
      })
      .mockRejectedValue(new ApiError(500, 'Internal Server Error'));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      expect(await screen.findByTestId('agent-cli-kiro')).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(2);
      // The last answer stays on screen.
      expect(screen.getByTestId('agent-cli-kiro')).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  // The answer on screen still says why no CLI can be chosen; the error of the
  // re-read is not an answer to that.
  it('keeps the credential message when a re-read fails', async () => {
    getProjectCapabilities
      .mockReset()
      .mockResolvedValueOnce({
        available: [],
        runtimeClis: [],
        credentialSources: { bedrock: null, kiro: null },
        refreshing: true,
      })
      .mockRejectedValue(new ApiError(500, 'Internal Server Error'));
    const credentialMessage =
      'No agent credential is currently available. Add one before starting this draft.';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      expect(await screen.findByText(credentialMessage)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(2);
      expect(screen.getByText(credentialMessage)).toBeInTheDocument();
      expect(screen.queryByText('Internal Server Error')).not.toBeInTheDocument();
      expect(screen.getAllByText('no credential')).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds Start for a selected CLI that a later read reports unavailable', async () => {
    const answer = (available: boolean, refreshing: boolean) => ({
      available: available ? ['kiro'] : [],
      runtimeClis: [
        { cli: 'kiro', installed: true, authed: available, available, credentialSource: 'user' },
      ],
      credentialSources: { kiro: 'user' },
      refreshing,
    });
    getProjectCapabilities
      .mockReset()
      .mockResolvedValueOnce(answer(true, true))
      .mockResolvedValue(answer(false, false));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPage();
      await user.click(await screen.findByTestId('agent-cli-kiro'));
      expect(screen.getByTestId('agent-cli-kiro')).toBeChecked();
      expect(screen.getByTestId('start-intent')).toBeEnabled();

      // The re-read of the refreshed lists no longer offers the CLI.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(2);

      expect(screen.getByTestId('agent-cli-kiro')).not.toBeChecked();
      expect(screen.getByTestId('agent-cli-kiro')).toBeDisabled();
      expect(screen.getByTestId('start-intent')).toBeDisabled();
      expect(discussions.setAssistAgentCli).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not read again for an answer without the refresh flag', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderPage();
      expect(await screen.findByTestId('agent-cli-kiro')).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_000);
      });
      expect(getProjectCapabilities).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows why the CLIs could not be loaded', async () => {
    getProjectCapabilities.mockRejectedValue(new Error('Failed to resolve agent credentials'));

    renderPage();

    expect(await screen.findByText('Failed to resolve agent credentials')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-loader')).not.toBeInTheDocument();
    expect(screen.getByTestId('start-intent')).toBeDisabled();
  });

  it('shows a Stages loader while the compiled workflow is loading', async () => {
    let resolveCompiled: (value: unknown) => void = () => {};
    compiled.mockReturnValue(
      new Promise((resolve) => {
        resolveCompiled = resolve;
      }),
    );

    renderPage();

    expect(await screen.findByTestId('stages-loader')).toBeInTheDocument();
    expect(screen.getByTestId('stages-placeholders')).toBeInTheDocument();
    expect(screen.queryByTestId('scope-summary')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /predefined/i })).toBeDisabled();

    await act(async () => {
      resolveCompiled({
        scopeGrid: {
          feature: { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' },
        },
        autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
        graph: {
          nodes: [
            { stageId: 'init', phasePath: '01', order: 0 },
            { stageId: 'design', phasePath: '04', order: 1 },
            { stageId: 'build', phasePath: '04', order: 2 },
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
    });

    expect(await screen.findByTestId('scope-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('stages-loader')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stages-placeholders')).not.toBeInTheDocument();
  });

  it('applying a matched proposal writes the scope into the shared draft and clears any grid', async () => {
    const user = userEvent.setup();
    listComposes.mockResolvedValue({
      composes: [
        {
          composeId: 'c1',
          mode: 'front',
          state: 'COMPLETED',
          source: 'match',
          proposal: {
            mode: 'matched',
            scope: 'bugfix',
            grid: null,
            rationale: ['keyword match: hotfix'],
            confidence: 1,
          },
          validation: {
            valid: true,
            errors: [],
            warnings: [],
            summary: {
              executedStages: 2,
              totalStages: 3,
              approvalGates: 1,
              perUnitStages: 0,
              skippedStages: 0,
              outOfScopeStages: 1,
            },
          },
          failureReason: null,
        },
      ],
    });
    renderPage();
    expect(await screen.findByTestId('compose-proposal')).toBeInTheDocument();
    expect(screen.getByTestId('proposal-summary').textContent).toContain('Runs 2 of 3 stages');
    await user.click(screen.getByTestId('proposal-apply'));
    // ONE transaction, not a scope write and a grid write a peer could observe
    // between.
    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'bugfix',
      aidlcSettings: null,
    });
    expect(setScope).not.toHaveBeenCalled();
    expect(setComposedGrid).not.toHaveBeenCalled();
  });

  it('applying a custom proposal writes the grid + label into the shared draft', async () => {
    const user = userEvent.setup();
    listComposes.mockResolvedValue({
      composes: [
        {
          composeId: 'c2',
          mode: 'front',
          state: 'COMPLETED',
          source: 'llm',
          proposal: {
            mode: 'custom',
            scope: 'lean-fix',
            grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
            rationale: ['design not needed'],
            confidence: 0.8,
          },
          validation: { valid: true, errors: [], warnings: [], summary: null },
          failureReason: null,
        },
      ],
    });
    renderPage();
    await screen.findByTestId('compose-proposal');
    await user.click(screen.getByTestId('proposal-apply'));
    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'lean-fix',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      // No base scope on a release that authors no setting, so the save of a
      // classic draft carries exactly the fields it always carried.
      policyScope: null,
      aidlcSettings: null,
    });
  });

  it('surfaces a failed compose with its structured reason', async () => {
    listComposes.mockResolvedValue({
      composes: [
        {
          composeId: 'c3',
          mode: 'front',
          state: 'FAILED',
          source: 'llm',
          proposal: null,
          validation: null,
          failureReason: 'proposed grid does not resolve',
        },
      ],
    });
    renderPage();
    const failed = await screen.findByTestId('compose-failed');
    expect(failed.textContent).toContain('proposed grid does not resolve');
  });

  it('customizing the stage grid materializes the scope projection with locked initialization', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    // init is locked (initialization) — toggling it is a no-op.
    const initBox = screen
      .getByTestId('grid-stage-init')
      .querySelector('input') as HTMLInputElement;
    expect(initBox.disabled).toBe(true);
    // Toggling design flips the materialized feature projection to a grid.
    await user.click(screen.getByTestId('grid-stage-design').querySelector('input')!);
    expect(setComposedGrid).toHaveBeenCalledWith(
      { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      'feature',
    );
    expect(setScope).toHaveBeenCalledWith('feature-custom');
  });

  it('an invalid grid blocks Start and shows the resolver errors', async () => {
    draftState.composedGrid = { init: 'EXECUTE', design: 'EXECUTE' };
    draftState.scope = 'starved';
    validateGrid.mockResolvedValue({
      valid: false,
      errors: [{ code: 'dangling_consume', message: 'stage "build" consumes "x", …' }],
      warnings: [],
      plan: null,
    });
    renderPage();
    const errors = await screen.findByTestId('grid-errors');
    expect(errors.textContent).toContain('consumes');
    const startBtn = screen.getByTestId('start-intent');
    expect(startBtn).toBeDisabled();
  });
});

// ── Release access is gated on selectability ──
//
// A release-pinned intent compiles its compose views from the pinned closure. If
// that resolution fails (the release was demoted, or is no longer offered), the
// page must say so rather than quietly rendering the LIVE methodology — a preview
// of stages and scopes this intent will never execute.
// The per-intent AI-DLC settings on the real page: offered only for what the
// previewed scope authors, written straight into the shared draft selection, and
// pruned — with the withdrawal named — when the selection stops offering one.
describe('IntentComposePage — the per-intent AI-DLC settings', () => {
  beforeEach(() => {
    for (const k of Object.keys(draftState)) delete draftState[k];
    draftState.title = 'My intent';
    draftState.prompt = 'Build X';
    draftState.scope = 'feature';
    get.mockReset().mockResolvedValue(draftIntent());
    start.mockReset().mockResolvedValue({});
    update.mockReset().mockResolvedValue({});
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    attachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
    getProjectCapabilities.mockReset().mockResolvedValue({ available: ['kiro'], runtimeClis: [] });
    flushDraft.mockReset().mockResolvedValue(undefined);
    reloadIntent.mockReset().mockResolvedValue(undefined);
    setAidlcSetting.mockReset();
    pruneAidlcSettings.mockReset().mockReturnValue([]);
    compose.mockReset().mockResolvedValue({ composeId: 'c1', state: 'PENDING', mode: 'front' });
    composeReportUpload.mockReset();
    compiled.mockReset().mockResolvedValue({
      scopeGrid: { feature: { init: 'EXECUTE' } },
      autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
      graph: {
        nodes: [{ stageId: 'init', phasePath: '01', order: 0 }],
        edges: [],
        cycles: [],
        danglingConsumes: [],
        orphanProduces: [],
        unknownArtifacts: [],
        acyclic: true,
      },
      rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
      stages: { init: { id: 'init', phase: 'inception' } },
    });
    getWorkflow.mockReset().mockResolvedValue({
      phases: [
        {
          phaseId: 'initialization',
          name: 'Initialization',
          kind: 'phase',
          path: '01',
          parentPath: null,
          order: 0,
        },
      ],
    });
    validateGrid.mockReset();
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
    window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
    window.HTMLElement.prototype.setPointerCapture = vi.fn();
    window.HTMLElement.prototype.releasePointerCapture = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  const SUMMARY = {
    executedStages: 24,
    totalStages: 32,
    approvalGates: 18,
    perUnitStages: 5,
    skippedStages: 0,
    outOfScopeStages: 8,
  };

  const withAuthored = (authored: Record<string, string | boolean> | null) =>
    executionPreview.mockReset().mockResolvedValue({
      valid: true,
      errors: [],
      summary: SUMMARY,
      plan: { stages: [], summary: SUMMARY, aidlcSettingsAuthored: authored },
    });

  it('stays hidden for a release that authors no setting', async () => {
    withAuthored(null);

    renderPage();

    await screen.findByTestId('scope-summary');
    expect(screen.queryByTestId('aidlc-settings')).not.toBeInTheDocument();
  });

  it('offers the settings the previewed scope authors', async () => {
    withAuthored({ guardPolicy: 'off', planApproval: 'on' });

    renderPage();

    const options = await screen.findByRole('button', { name: /AI-DLC options/ });
    expect(options).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('combobox', { name: 'Guard Policy' })).not.toBeInTheDocument();
    await userEvent.click(options);
    await screen.findByTestId('aidlc-settings');
    expect(screen.getByRole('combobox', { name: 'Guard Policy' })).toHaveTextContent('Off');
    expect(screen.queryByRole('combobox', { name: 'Project type' })).toBeNull();
  });

  // A pick is a change to the shared draft selection, nothing else: no request
  // of its own, so there is no second operation Start has to wait for.
  it('writes a pick into the shared selection with no request of its own', async () => {
    withAuthored({ guardPolicy: 'off' });
    const user = userEvent.setup();

    renderPage();
    await user.click(await screen.findByRole('button', { name: /AI-DLC options/ }));
    await screen.findByTestId('aidlc-settings');
    await user.click(screen.getByRole('combobox', { name: 'Guard Policy' }));
    await user.click(screen.getByRole('option', { name: 'Strict' }));

    expect(setAidlcSetting).toHaveBeenCalledWith('guardPolicy', 'strict');
    expect(update).not.toHaveBeenCalled();
  });

  it('shows a chosen override against the scope default', async () => {
    withAuthored({ guardPolicy: 'off' });
    draftState.aidlcSettings = { guardPolicy: 'strict' };

    renderPage();

    await screen.findByTestId('aidlc-settings');
    expect(screen.getByTestId('aidlc-setting-source-guardPolicy')).toHaveTextContent(
      'Changed for this intent (scope default: Off)',
    );
  });

  // The selection decides which settings exist, so the page prunes against the
  // authored map of the selection now in force and names what it withdrew.
  it('prunes against the previewed selection and names what it withdrew', async () => {
    withAuthored({ guardPolicy: 'off', planApproval: 'on' });
    pruneAidlcSettings.mockReturnValue(['existingCode']);

    renderPage();

    const notice = await screen.findByTestId('aidlc-settings-dropped');
    expect(notice).toHaveTextContent('Project type');
    expect(pruneAidlcSettings).toHaveBeenCalledWith({ guardPolicy: 'off', planApproval: 'on' });
  });

  it('says nothing when the selection withdrew no setting', async () => {
    withAuthored({ guardPolicy: 'off' });

    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: /AI-DLC options/ }));
    await screen.findByTestId('aidlc-settings');
    expect(screen.queryByTestId('aidlc-settings-dropped')).not.toBeInTheDocument();
  });
});

// Accepting a composed plan's settings on the real page. One call, carrying the
// whole selection, so the card is Applied because a local transaction committed.
describe('IntentComposePage — applying a composed plan with its settings', () => {
  // The release of this describe authors the per-intent settings, which is the
  // only case in which a base scope resolves a policy or a setting can be
  // stored at all.
  const AUTHORED = { guardPolicy: 'off', planApproval: 'on', collaborators: 'off' };

  beforeEach(() => {
    for (const k of Object.keys(draftState)) delete draftState[k];
    draftState.title = 'My intent';
    draftState.prompt = 'Build X';
    draftState.scope = 'feature';
    get.mockReset().mockResolvedValue(draftIntent());
    start.mockReset().mockResolvedValue({});
    update.mockReset().mockResolvedValue({});
    compose.mockReset().mockResolvedValue({ composeId: 'c1', state: 'PENDING', mode: 'front' });
    composeReportUpload.mockReset();
    attachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
    getProjectCapabilities.mockReset().mockResolvedValue({ available: ['kiro'], runtimeClis: [] });
    flushDraft.mockReset().mockResolvedValue(undefined);
    reloadIntent.mockReset().mockResolvedValue(undefined);
    applyComposedSelection.mockReset();
    setScope.mockReset();
    setComposedGrid.mockReset();
    setSkipStageIds.mockReset();
    pruneAidlcSettings.mockReset().mockReturnValue([]);
    compiled.mockReset().mockResolvedValue({
      scopeGrid: { feature: { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' } },
      autonomy: { perStage: {}, rollup: { selfHalting: 0, mixed: 0, humanGated: 0, total: 0 } },
      graph: {
        nodes: [
          { stageId: 'init', phasePath: '01', order: 0 },
          { stageId: 'design', phasePath: '04', order: 1 },
          { stageId: 'build', phasePath: '04', order: 2 },
        ],
        edges: [],
        cycles: [],
        danglingConsumes: [],
        orphanProduces: [],
        unknownArtifacts: [],
        acyclic: true,
      },
      rules: { universal: [], phaseRules: {}, pairings: [], perStage: {}, unresolved: [] },
      stages: {
        init: { id: 'init', phase: 'initialization' },
        design: { id: 'design', phase: 'construction' },
        build: { id: 'build', phase: 'construction' },
      },
    });
    getWorkflow.mockReset().mockResolvedValue({ phases: [] });
    executionPreview.mockReset().mockResolvedValue({
      valid: true,
      errors: [],
      summary: null,
      plan: { stages: [], summary: null, aidlcSettingsAuthored: AUTHORED },
    });
    validateGrid.mockReset().mockResolvedValue({
      valid: true,
      errors: [],
      summary: null,
      plan: { stages: [], summary: null, aidlcSettingsAuthored: AUTHORED },
    });
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
  });

  const withProposal = (proposal: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    listComposes.mockReset().mockResolvedValue({
      composes: [
        {
          composeId: 'c9',
          mode: 'front',
          state: 'COMPLETED',
          source: 'llm',
          proposal: { grid: null, rationale: [], confidence: 0.8, ...proposal },
          validation: { valid: true, errors: [], warnings: [], summary: null },
          failureReason: null,
          ...extra,
        },
      ],
    });

  it('applies a matched proposal and its settings in one call', async () => {
    const user = userEvent.setup();
    withProposal(
      {
        mode: 'matched',
        scope: 'bugfix',
        guardPolicy: 'strict',
        scopeSettings: { collaborators: 'on' },
      },
      { settingsScope: 'bugfix' },
    );

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'bugfix',
      aidlcSettings: { guardPolicy: 'strict', collaborators: 'on' },
    });
  });

  it('applies a custom proposal with the settings scope it was validated against', async () => {
    const user = userEvent.setup();
    withProposal(
      {
        mode: 'custom',
        scope: 'lean-fix',
        grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
        guardPolicy: 'relaxed',
        baseScope: 'bugfix',
      },
      { settingsScope: 'bugfix' },
    );

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'lean-fix',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      policyScope: 'bugfix',
      aidlcSettings: { guardPolicy: 'relaxed' },
    });
  });

  // A proposal that omits the base scope keeps the one the selection already
  // runs on — never the display label, which names no scope block.
  it('keeps the current base scope when the proposal omits it', async () => {
    const user = userEvent.setup();
    draftState.scope = 'feature-custom';
    draftState.policyScope = 'feature';
    draftState.composedGrid = { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' };
    withProposal({
      mode: 'custom',
      scope: 'leaner',
      grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
    });

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'leaner',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      policyScope: 'feature',
      aidlcSettings: null,
    });
  });

  // Applying a proposal for the scope already selected changes no selection, so
  // no preview re-runs to prune it: a proposed value equal to that scope's
  // default would stay in the shared document as a choice and become a real
  // override of the next scope's own default.
  it('drops proposed values equal to the current scope default when the selection is unchanged', async () => {
    const user = userEvent.setup();
    withProposal(
      {
        mode: 'matched',
        scope: 'feature',
        guardPolicy: 'off',
        scopeSettings: { collaborators: 'on' },
      },
      { settingsScope: 'feature' },
    );

    renderPage();
    await screen.findByTestId('proposal-apply');
    await waitFor(() => expect(executionPreview).toHaveBeenCalled());
    await user.click(screen.getByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'feature',
      aidlcSettings: { collaborators: 'on' },
    });
  });

  it('stores nothing when every proposed value equals the current scope default', async () => {
    const user = userEvent.setup();
    withProposal(
      { mode: 'matched', scope: 'feature', guardPolicy: 'off' },
      { settingsScope: 'feature' },
    );

    renderPage();
    await screen.findByTestId('proposal-apply');
    await waitFor(() => expect(executionPreview).toHaveBeenCalled());
    await user.click(screen.getByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({ scope: 'feature', aidlcSettings: null });
  });

  // The proposal was validated against the defaults of ITS settings scope, which
  // the compose row records. Those are the defaults Apply normalizes against —
  // not the ones of whatever selection the page happens to be previewing. Here
  // the page previews `feature` (Guard Policy off by default) while the
  // proposal runs a custom grid on `bugfix` (strict by default): accepting
  // Guard Policy off is a real override of bugfix's strict default and must
  // reach the selection, or the run would execute strict.
  it('normalizes against the defaults the proposal was validated against, not the previewed ones', async () => {
    const user = userEvent.setup();
    const grid = { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' };
    draftState.scope = 'feature-custom';
    draftState.policyScope = 'feature';
    draftState.composedGrid = grid;
    withProposal(
      {
        mode: 'custom',
        scope: 'feature-custom',
        grid,
        baseScope: 'bugfix',
        guardPolicy: 'off',
        scopeSettings: { collaborators: 'off' },
      },
      {
        settingsScope: 'bugfix',
        settingsAuthored: { guardPolicy: 'strict', collaborators: 'off' },
      },
    );

    renderPage();
    await screen.findByTestId('proposal-apply');
    await waitFor(() => expect(validateGrid).toHaveBeenCalled());
    await user.click(screen.getByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'feature-custom',
      composedGrid: grid,
      policyScope: 'bugfix',
      aidlcSettings: { guardPolicy: 'off' },
    });
  });

  // A preview still loading — for instance just after a scope change — must
  // not decide what Apply keeps: the recorded defaults already answer it.
  it('normalizes a matched proposal while the preview is still loading', async () => {
    const user = userEvent.setup();
    executionPreview.mockReset().mockReturnValue(new Promise(() => {}));
    withProposal(
      {
        mode: 'matched',
        scope: 'feature',
        guardPolicy: 'off',
        scopeSettings: { collaborators: 'on' },
      },
      { settingsScope: 'feature', settingsAuthored: { guardPolicy: 'off', collaborators: 'off' } },
    );

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'feature',
      aidlcSettings: { collaborators: 'on' },
    });
  });

  it('sends no settings for a proposal that proposed none', async () => {
    const user = userEvent.setup();
    withProposal({ mode: 'matched', scope: 'bugfix' });

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'bugfix',
      aidlcSettings: null,
    });
  });

  // The first customization of a STOCK selection records the scope it was built
  // from: the display label it is about to take names no scope block, so
  // without this the whole policy and every settable switch would vanish on the
  // first toggle.
  it('records the stock scope a first customization was built from', async () => {
    const user = userEvent.setup();
    listComposes.mockReset().mockResolvedValue({ composes: [] });

    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    await user.click(screen.getByTestId('grid-stage-design').querySelector('input')!);

    expect(setComposedGrid).toHaveBeenCalledWith(
      { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      'feature',
    );
    expect(setScope).toHaveBeenCalledWith('feature-custom');
  });

  // A selection that is ALREADY a customization has a display label, not a
  // scope. Recording that label would record a base no catalog resolves, and
  // every later save — a title edit, a prompt edit, the Start flush — would be
  // refused for naming a scope that does not exist.
  it('records no base scope for a draft that is already customized', async () => {
    const user = userEvent.setup();
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    draftState.scope = 'feature-custom';
    draftState.composedGrid = { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' };

    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    await user.click(screen.getByTestId('grid-stage-design').querySelector('input')!);

    expect(setComposedGrid).toHaveBeenCalledWith(
      { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      null,
    );
    expect(setScope).not.toHaveBeenCalled();
  });

  // A second Apply onto an already-customized selection keeps the base the
  // compose was validated against; it never promotes the previous display
  // label, which is what made the next save refuse the whole draft.
  it('never promotes a display label to the base scope on a second apply', async () => {
    const user = userEvent.setup();
    draftState.scope = 'leaner';
    draftState.composedGrid = { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' };
    withProposal({
      mode: 'custom',
      scope: 'leanest',
      grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
    });

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'leanest',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      policyScope: null,
      aidlcSettings: null,
    });
  });

  // A release that authors no setting stores no setting, whatever a model
  // volunteered: the compose job records no settings scope there, which is the
  // catalog's own answer and the only one the page may trust.
  it('records nothing from a proposal on a release that authors no setting', async () => {
    const user = userEvent.setup();
    executionPreview.mockReset().mockResolvedValue({
      valid: true,
      errors: [],
      summary: null,
      plan: { stages: [], summary: null },
    });
    withProposal({
      mode: 'custom',
      scope: 'lean-fix',
      grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      guardPolicy: 'strict',
      baseScope: 'bugfix',
    });

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'lean-fix',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      policyScope: null,
      aidlcSettings: null,
    });
  });

  // The preview is what tells the page which settings a selection AUTHORS, and
  // it has not answered yet. The compose job already validated this proposal
  // against a settings scope, which only a settings-aware catalog has — so the
  // accepted values and their base land, instead of being dropped because a
  // request was still in flight.
  it('applies the proposed settings while the preview is still pending', async () => {
    const user = userEvent.setup();
    executionPreview.mockReset().mockReturnValue(new Promise(() => {}));
    validateGrid.mockReset().mockReturnValue(new Promise(() => {}));
    withProposal(
      {
        mode: 'custom',
        scope: 'lean-fix',
        grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
        guardPolicy: 'relaxed',
        baseScope: 'bugfix',
      },
      { settingsScope: 'bugfix' },
    );

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'lean-fix',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      policyScope: 'bugfix',
      aidlcSettings: { guardPolicy: 'relaxed' },
    });
  });

  // The same, after the preview FAILED: a transport error must not silently
  // turn an accepted policy into the scope default.
  it('applies the proposed settings after the preview failed', async () => {
    const user = userEvent.setup();
    executionPreview.mockReset().mockRejectedValue(new Error('offline'));
    withProposal(
      {
        mode: 'matched',
        scope: 'bugfix',
        guardPolicy: 'relaxed',
        scopeSettings: { collaborators: 'off' },
      },
      { settingsScope: 'bugfix' },
    );

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'bugfix',
      aidlcSettings: { guardPolicy: 'relaxed', collaborators: 'off' },
    });
  });

  // A 2.11 draft customized before the base was recorded — a fork draft, or one
  // that went through the pending-preview window above. The base is taken from
  // the proposal the job validated, so Apply does not store a value the server
  // would then resolve against a different scope.
  it('applies a proposal onto a customized draft that has no recorded base', async () => {
    const user = userEvent.setup();
    draftState.scope = 'feature-custom';
    draftState.policyScope = null;
    draftState.composedGrid = { init: 'EXECUTE', design: 'EXECUTE', build: 'EXECUTE' };
    withProposal(
      {
        mode: 'custom',
        scope: 'enterprise-custom',
        grid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
        guardPolicy: 'relaxed',
        baseScope: 'enterprise',
      },
      { settingsScope: 'enterprise' },
    );

    renderPage();
    await user.click(await screen.findByTestId('proposal-apply'));

    expect(applyComposedSelection).toHaveBeenCalledWith({
      scope: 'enterprise-custom',
      composedGrid: { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      policyScope: 'enterprise',
      aidlcSettings: { guardPolicy: 'relaxed' },
    });
  });

  // The toggle in the same window. The base comes from the SELECTION — a stock
  // scope is a stock scope whatever a preview says — so the first toggle cannot
  // withdraw the whole policy because a request had not come back.
  it('records the base scope on a first toggle while the preview is pending', async () => {
    const user = userEvent.setup();
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    executionPreview.mockReset().mockReturnValue(new Promise(() => {}));
    validateGrid.mockReset().mockReturnValue(new Promise(() => {}));

    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    await user.click(screen.getByTestId('grid-stage-design').querySelector('input')!);

    expect(setComposedGrid).toHaveBeenCalledWith(
      { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      'feature',
    );
  });

  // An older bundle cleared the grid without clearing the base it belonged to,
  // so the shared document can still hold one. Reading it without a grid would
  // run a feature-derived grid on Classic's policy and settings.
  it('ignores a base left in the document when the selection has no grid', async () => {
    const user = userEvent.setup();
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    draftState.scope = 'feature';
    draftState.policyScope = 'classic';
    draftState.composedGrid = null;

    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Customize stages' }));
    await user.click(screen.getByTestId('grid-stage-design').querySelector('input')!);

    expect(setComposedGrid).toHaveBeenCalledWith(
      { init: 'EXECUTE', design: 'SKIP', build: 'EXECUTE' },
      'feature',
    );
  });
});

describe('IntentComposePage — a pinned release that no longer resolves', () => {
  beforeEach(() => {
    for (const k of Object.keys(draftState)) delete draftState[k];
    draftState.title = 'My intent';
    draftState.prompt = 'Build X';
    draftState.scope = 'feature';
    start.mockReset().mockResolvedValue({});
    update.mockReset().mockResolvedValue({});
    compose.mockReset().mockResolvedValue({ composeId: 'c1', state: 'PENDING', mode: 'front' });
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    attachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
    getProjectCapabilities.mockReset().mockResolvedValue({ available: ['kiro'], runtimeClis: [] });
    flushDraft.mockReset().mockResolvedValue(undefined);
    reloadIntent.mockReset().mockResolvedValue(undefined);
    getWorkflow.mockReset().mockResolvedValue({ phases: [] });
    executionPreview.mockReset().mockRejectedValue(new Error('release not found'));
    validateGrid.mockReset().mockRejectedValue(new Error('release not found'));
    compiled.mockReset().mockRejectedValue(new Error('release not found'));
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
    get
      .mockReset()
      .mockResolvedValue(draftIntent({ methodologyRelease: { releaseId: 'aidlc:demoted' } }));
  });

  it('shows the inline notice instead of falling back to the live workflow', async () => {
    renderPage();

    const notice = await screen.findByTestId('release-view-unavailable');
    expect(notice.textContent).toContain('no longer offered');
    expect(notice.textContent).toContain('still runs on its pinned version');
    // The live-workflow read is the silent fallback that must NOT happen.
    expect(getWorkflow).not.toHaveBeenCalled();
  });

  it('uses the intent workflow id and version for compile and preview reads', async () => {
    useProjectCache.mockReturnValue({
      project: baseProject({ workflowId: 'project-latest', workflowVersion: 9 }),
      loading: false,
    });
    get.mockReset().mockResolvedValue(
      draftIntent({
        workflowId: 'aidlc-v2',
        workflowVersion: 7,
        methodologyRelease: { releaseId: 'aidlc:demoted', importerRevision: 1 },
      }),
    );
    renderPage();

    await waitFor(() =>
      expect(compiled).toHaveBeenCalledWith('aidlc-v2', 7, 'aidlc:demoted', 1, {
        projectId: 'p1',
        intentId: 'i1',
      }),
    );
    await waitFor(() =>
      expect(executionPreview).toHaveBeenCalledWith(
        'aidlc-v2',
        'feature',
        7,
        undefined,
        'aidlc:demoted',
        1,
        { projectId: 'p1', intentId: 'i1' },
      ),
    );
  });

  it("passes the pin's own importer revision so an upgraded release still compiles this intent's closure", async () => {
    get.mockResolvedValue(
      draftIntent({
        workflowVersion: 7,
        methodologyRelease: { releaseId: 'aidlc:demoted', importerRevision: 1 },
      }),
    );

    renderPage();

    await waitFor(() =>
      expect(compiled).toHaveBeenCalledWith('aidlc-v2', 7, 'aidlc:demoted', 1, {
        projectId: 'p1',
        intentId: 'i1',
      }),
    );
  });

  it('does not show the notice for an unpinned intent whose compile fails', async () => {
    get.mockResolvedValue(draftIntent());

    renderPage();

    // The unpinned failure keeps its existing generic error banner.
    await screen.findByText('release not found');
    expect(screen.queryByTestId('release-view-unavailable')).not.toBeInTheDocument();
  });
});

// A native draft runs AI-DLC itself: no workflow, no scope, no stage plan. Its
// page is the shared title and prompt, the attachments, Claude Code, the model,
// the output language and Start.
describe('IntentComposePage — a native draft', () => {
  const nativeIntent = (over: Record<string, unknown> = {}) =>
    draftIntent({
      engine: 'native',
      primaryRepo: 'owner/repo',
      workflowId: null,
      workflowVersion: null,
      scope: null,
      cliModels: { claude: 'model-a' },
      ...over,
    });
  const cli = (name: string, available: boolean, over: Record<string, unknown> = {}) => ({
    cli: name,
    installed: true,
    authed: available,
    available,
    ...(available ? { credentialSource: 'space' } : {}),
    ...over,
  });
  const capabilities = (over: Record<string, unknown> = {}) => ({
    available: ['kiro', 'claude'],
    runtimeClis: [cli('kiro', true), cli('claude', true), cli('opencode', false)],
    models: {
      claude: [
        { id: 'model-a', name: 'Model A' },
        { id: 'model-b', name: 'Model B', priced: false },
      ],
      kiro: [{ id: 'auto', name: 'Auto' }],
    },
    ...over,
  });

  beforeEach(() => {
    for (const k of Object.keys(draftState)) delete draftState[k];
    draftState.title = 'My intent';
    draftState.prompt = 'Build X';
    draftState.cliModels = { claude: 'model-a' };
    get.mockReset().mockResolvedValue(nativeIntent());
    configure.mockReset();
    start.mockReset().mockResolvedValue({});
    update.mockReset();
    compose.mockReset();
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    attachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
    trackerAttachments.mockReset().mockResolvedValue({ attachments: [] });
    getProjectCapabilities.mockReset().mockResolvedValue(capabilities());
    flushDraft.mockReset().mockResolvedValue(undefined);
    reloadIntent.mockReset().mockResolvedValue(undefined);
    setCliModel.mockReset();
    initFromIntent.mockReset();
    compiled.mockReset();
    getWorkflow.mockReset();
    executionPreview.mockReset();
    validateGrid.mockReset();
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
  });

  const ready = async () => {
    const startBtn = await screen.findByTestId('start-intent');
    await waitFor(() => expect(startBtn).toBeEnabled());
    return startBtn;
  };

  it('saves only base branches for a native draft and starts without rewriting Git settings', async () => {
    const user = userEvent.setup();
    const initial = nativeIntent({ repos: ['owner/repo'], draftRevision: 4 });
    get.mockResolvedValue(initial);
    configure.mockResolvedValue(
      nativeIntent({
        repos: ['owner/repo'],
        draftRevision: 5,
        baseBranches: { 'owner/repo': 'release' },
      }).intent,
    );
    listBranches.mockResolvedValue({ branches: ['main', 'release'], defaultBranch: 'main' });
    renderPage();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Change owner/repo' }));
    expect(screen.queryByLabelText('Directories for owner/repo')).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Base branch for owner/repo'));
    await user.click(await screen.findByRole('option', { name: 'release' }));
    await user.click(screen.getByRole('button', { name: 'Save owner/repo' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Intent' })).toBeEnabled());
    expect(configure).toHaveBeenCalledWith('p1', 'i1', 4, {
      kind: 'git',
      baseBranches: { 'owner/repo': 'release' },
    });
    await user.click(screen.getByRole('button', { name: 'Start Intent' }));
    await screen.findByTestId('intent-view');
    expect(configure).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith('p1', 'i1', { agentCli: 'claude' });
  });

  it('shows the CLI, the model and Start, and nothing of the stage plan', async () => {
    renderPage();
    await ready();

    expect(screen.getByRole('heading', { name: 'New Intent' })).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /attach files/i, hidden: true })).toBeEnabled();
    expect(screen.getByLabelText('Model')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /AI-DLC options/ }));
    expect(screen.getByTestId('conversation-language-field')).toBeInTheDocument();

    // No scope, no compose actions, no stage grid.
    expect(screen.queryByLabelText('Predefined')).not.toBeInTheDocument();
    expect(screen.queryByTestId('compose-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Customize stages' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('scope-summary')).not.toBeInTheDocument();
    expect(screen.queryByText('Pick a scope to continue')).not.toBeInTheDocument();
    // Nothing is left loading, because nothing of the plan was requested.
    expect(screen.queryByTestId('stages-loader')).not.toBeInTheDocument();
    expect(screen.queryByTestId('stages-placeholders')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-cli-placeholders')).not.toBeInTheDocument();
    expect(compiled).not.toHaveBeenCalled();
    expect(getWorkflow).not.toHaveBeenCalled();
    expect(executionPreview).not.toHaveBeenCalled();
    expect(validateGrid).not.toHaveBeenCalled();
    expect(listComposes).not.toHaveBeenCalled();
  });

  // The page starts with its stage views marked as loading and clears that in
  // an effect. A native draft must not show the loader in between. The loader
  // would be gone again before any query could see it, so the test records
  // every node that enters or leaves the document: a node that was shown for
  // one frame is reported when it is removed.
  it('never puts the Stages loader into the document, not even for one frame', async () => {
    const seen: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (!(node instanceof HTMLElement)) continue;
          for (const testId of ['stages-loader', 'stages-placeholders']) {
            const selector = `[data-testid="${testId}"]`;
            if (node.matches(selector) || node.querySelector(selector)) seen.push(testId);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    renderPage();
    await ready();
    observer.disconnect();

    expect(seen).toEqual([]);
  });

  it('shows one placeholder while the agent CLIs load', async () => {
    getProjectCapabilities.mockReturnValue(new Promise(() => {}));
    renderPage();
    await screen.findByLabelText('Description');
    expect(screen.getByTestId('agent-cli-placeholders').children).toHaveLength(1);
  });

  it('seeds the shared draft with the native intent, which is how the draft knows its engine', async () => {
    renderPage();
    await ready();
    expect(initFromIntent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'i1', engine: 'native', cliModels: { claude: 'model-a' } }),
    );
  });

  it('offers Claude Code only and selects it', async () => {
    renderPage();
    await ready();

    expect(screen.getByTestId('agent-cli-claude')).toBeChecked();
    for (const other of ['kiro', 'opencode', 'codex']) {
      expect(screen.queryByTestId(`agent-cli-${other}`)).not.toBeInTheDocument();
    }
  });

  it('holds Start while Claude Code is unavailable, whatever other CLI is', async () => {
    getProjectCapabilities.mockResolvedValue(
      capabilities({
        available: ['kiro'],
        runtimeClis: [cli('kiro', true), cli('claude', false)],
      }),
    );
    renderPage();
    const card = await screen.findByTestId('agent-cli-claude');

    expect(card).toBeDisabled();
    expect(card).not.toBeChecked();
    expect(card).toHaveAccessibleName(/no credential/);
    expect(screen.getByTestId('start-intent')).toBeDisabled();
    expect(
      screen.getByText(
        'No agent credential is currently available. Add one before starting this draft.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the model of the draft and writes a pick into the shared draft', async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    const model = screen.getByLabelText('Model');
    expect(model).toHaveTextContent('Model A');

    await user.click(model);
    // Only the models of Claude Code are offered.
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Default — runtime',
      'Model A',
      'Model B',
    ]);
    await user.click(screen.getByRole('option', { name: 'Model B' }));

    expect(setCliModel).toHaveBeenCalledExactlyOnceWith('claude', 'model-b');
    // The page itself sends nothing: the shared draft's save carries the model.
    expect(update).not.toHaveBeenCalled();
  });

  it('removes the model when the member picks the default', async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await user.click(screen.getByLabelText('Model'));
    await user.click(screen.getByRole('option', { name: 'Default — runtime' }));

    expect(setCliModel).toHaveBeenCalledExactlyOnceWith('claude', null);
  });

  it('shows the default for a draft without a model', async () => {
    draftState.cliModels = {};
    renderPage();
    await ready();
    expect(screen.getByLabelText('Model')).toHaveTextContent('Default — runtime');
  });

  it('keeps a model the list does not hold, and notes one without a price', async () => {
    draftState.cliModels = { claude: 'custom-model' };
    const user = userEvent.setup();
    const view = renderPage();
    await ready();
    expect(screen.getByLabelText('Model')).toHaveTextContent('custom-model (custom)');
    expect(screen.queryByTestId('native-model-unpriced')).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Model'));
    expect(screen.getAllByRole('option')).toHaveLength(4);
    view.unmount();

    draftState.cliModels = { claude: 'model-b' };
    renderPage();
    await ready();
    expect(screen.getByTestId('native-model-unpriced')).toBeInTheDocument();
  });

  it('says when the model list is not the current one', async () => {
    getProjectCapabilities.mockResolvedValue(
      capabilities({
        models: { claude: [{ id: 'model-a', name: 'Model A' }], sources: { claude: 'cached' } },
      }),
    );
    renderPage();
    await ready();
    expect(screen.getByTestId('native-model-source')).toBeInTheDocument();
  });

  it('keeps the model as it is when the runtime cannot override it', async () => {
    getProjectCapabilities.mockResolvedValue(
      capabilities({ runtimeModelOverride: { claude: false } }),
    );
    renderPage();
    await ready();
    expect(screen.getByLabelText('Model')).toBeDisabled();
  });

  it('shows the answer of the server while Start is unavailable', async () => {
    start.mockRejectedValue(new Error('Starting a native intent is not available yet'));
    const user = userEvent.setup();
    renderPage();
    await user.click(await ready());

    await waitFor(() => expect(start).toHaveBeenCalledWith('p1', 'i1', { agentCli: 'claude' }));
    expect(flushDraft.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0]);
    expect(
      await screen.findByText('Starting a native intent is not available yet'),
    ).toBeInTheDocument();
    // The draft stays open and can be started again.
    expect(screen.queryByTestId('intent-view')).not.toBeInTheDocument();
    expect(reloadIntent).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('start-intent')).toBeEnabled());
  });

  it('needs a prompt before Start', async () => {
    draftState.prompt = '';
    renderPage();
    await userEvent.hover((await screen.findByRole('button', { name: 'Next' })).parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Write a description to continue');
    await waitFor(() => expect(screen.getByTestId('agent-cli-claude')).toBeChecked());
    expect(screen.getByTestId('start-intent')).toBeDisabled();
  });

  it('lists the attachments and imports those of the source issue', async () => {
    const source = { bindingId: 'b1', resourceId: '42', provider: 'github-issues' };
    const attachment = { attachmentId: 'a1', filename: 'spec.pdf', size: 10 };
    get.mockResolvedValue(nativeIntent({ source, attachments: [attachment] }));
    // The page reloads the durable list after an import.
    attachments.mockResolvedValue({ attachments: [attachment], attachmentRevision: 1 });
    trackerAttachments.mockResolvedValue({
      attachments: [{ id: 'asset-1', filename: 'notes.md', url: 'https://tracker.example/n' }],
    });
    importTrackerAttachment.mockReset().mockResolvedValue({
      status: 'imported',
      attachment: { attachmentId: 'a2', filename: 'notes.md', size: 5 },
    });
    renderPage(undefined, { importTrackerAttachments: true });
    await ready();

    await waitFor(() => expect(importTrackerAttachment).toHaveBeenCalledTimes(1));
    expect(trackerAttachments).toHaveBeenCalledWith('p1', 'i1');
    expect(await screen.findByTestId('attachment-list')).toHaveTextContent('spec.pdf');
    await waitFor(() => expect(screen.getByTestId('attachment-picker')).toBeEnabled());
  });

  it('is read-only until the shared draft is hydrated', async () => {
    draftState.hydrated = false;
    renderPage();
    const model = await screen.findByLabelText('Model');
    await waitFor(() => expect(screen.getByTestId('agent-cli-claude')).toBeChecked());
    expect(model).toBeDisabled();
    expect(screen.getByTestId('start-intent')).toBeDisabled();
  });
});

describe('IntentComposePage — a platform draft next to native execution', () => {
  beforeEach(() => {
    for (const k of Object.keys(draftState)) delete draftState[k];
    draftState.title = 'My intent';
    draftState.prompt = 'Build X';
    draftState.scope = 'feature';
    get.mockReset().mockResolvedValue(draftIntent({ cliModels: { claude: 'model-a' } }));
    listComposes.mockReset().mockResolvedValue({ composes: [] });
    attachments.mockReset().mockResolvedValue({ attachments: [], attachmentRevision: 0 });
    getProjectCapabilities.mockReset().mockResolvedValue({
      available: ['kiro', 'claude'],
      models: { claude: [{ id: 'model-a', name: 'Model A' }] },
    });
    compiled.mockReset().mockResolvedValue({
      scopeGrid: { feature: { init: 'EXECUTE' } },
      graph: { nodes: [{ stageId: 'init', phasePath: '01', order: 0 }], edges: [] },
    });
    getWorkflow.mockReset().mockResolvedValue({ phases: [] });
    executionPreview.mockReset().mockResolvedValue(summaryPlan({ executedStages: 1 }));
    setCliModel.mockReset();
    useProjectCache.mockReset();
    useProjectCache.mockReturnValue({ project: baseProject(), loading: false });
  });

  it('keeps every CLI, no preselection and no model picker', async () => {
    renderPage();
    await screen.findByTestId('compose-panel');
    await screen.findByRole('button', { name: 'Customize stages' });

    expect(screen.getByRole('heading', { name: 'New Intent' })).toBeInTheDocument();
    for (const name of ['kiro', 'claude', 'opencode', 'codex']) {
      expect(screen.getByTestId(`agent-cli-${name}`)).not.toBeChecked();
    }
    expect(screen.queryByTestId('native-model')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Predefined')).toBeInTheDocument();
    await userEvent.hover(screen.getByRole('button', { name: 'Next' }).parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Select an agent CLI to continue');
    expect(setCliModel).not.toHaveBeenCalled();
  });
});
