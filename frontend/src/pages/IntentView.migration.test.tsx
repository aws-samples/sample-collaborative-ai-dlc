import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router';

// C2 opt-in migration entry point (issue #482): the intent actions menu offers
// "Rerun intent with another AI-DLC version", which only navigates to the
// prefilled create page — it never mutates the current intent. Mock setup
// mirrors IntentView.test.tsx (on origin/main, therefore not extended there).
vi.mock('@/components/QuestionEditor', () => ({
  default: () => <div data-testid="question-editor" />,
}));
vi.mock('@/components/discussion/DiscussButton', () => ({
  DiscussButton: () => <button data-testid="discuss" />,
}));
vi.mock('@/hooks/useYjsDocument', () => ({
  useYjsDocument: () => ({ doc: null, synced: false, remoteUsers: new Map(), setCursor: vi.fn() }),
}));
vi.mock('@/hooks/useIntentEvents', () => ({ useIntentEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { displayName: 'U', email: 'u@x' } }),
}));
vi.mock('@/hooks/useProjectsCache', () => ({
  useProjectCache: () => ({ project: { name: 'P', userRole: 'owner' } }),
  getCachedIntentSummary: () => undefined,
}));

const get = vi.fn();
const graph = vi.fn();
const listChannels = vi.fn();
vi.mock('@/services/intents', () => ({
  intentsService: {
    gateAttachments: vi.fn(async () => ({ attachments: [], attachmentRevision: 0 })),
    get: (...a: unknown[]) => get(...a),
    graph: (...a: unknown[]) => graph(...a),
  },
}));
vi.mock('@/services/workflows', () => ({
  workflowsService: {
    compiled: vi.fn().mockResolvedValue({ graph: { nodes: [], edges: [] } }),
    get: vi.fn().mockResolvedValue({ phases: [] }),
  },
}));
vi.mock('@/services/aidlcReleases', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/aidlcReleases')>()),
  aidlcReleasesService: {
    sharedChannels: (...a: unknown[]) => listChannels(...a),
  },
}));

import IntentView from './IntentView';
import { IntentProvider, clearIntentCache } from '@/contexts/IntentContext';

const detail = {
  intent: {
    id: 'i1',
    executionId: 'i1',
    projectId: 'p1',
    title: 'My intent',
    prompt: 'Build X',
    status: 'SUCCEEDED',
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
  },
  stages: [],
  events: [],
  gates: [],
  metrics: [],
  outputs: [],
  sensorRuns: [],
  artifacts: [],
};

describe('IntentView — rerun intent with another AI-DLC version', () => {
  beforeEach(() => {
    clearIntentCache();
    get.mockReset().mockResolvedValue(detail);
    graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
    listChannels.mockReset().mockResolvedValue({
      pinningEnabled: true,
      stable: null,
      candidate: null,
      preview: null,
    });
  });

  it('shows the migration action and navigates when pinning is enabled', async () => {
    const user = userEvent.setup();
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
            path="/space/:projectId/intent/new"
            element={<div data-testid="new-intent-page" />}
          />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(await screen.findByRole('button', { name: 'Intent actions' }));
    await user.click(
      await screen.findByRole('menuitem', {
        name: 'Rerun intent with another AI-DLC version',
      }),
    );
    expect(await screen.findByTestId('new-intent-page')).toBeInTheDocument();
  });

  it('hides the migration action when pinning is disabled', async () => {
    listChannels.mockResolvedValue({
      pinningEnabled: false,
      stable: null,
      candidate: null,
      preview: null,
    });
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
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
    expect(
      screen.queryByRole('menuitem', {
        name: 'Rerun intent with another AI-DLC version',
      }),
    ).not.toBeInTheDocument();
  });

  it('hides the migration action when the channels read is unavailable', async () => {
    listChannels.mockRejectedValue(new Error('unavailable'));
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
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Intent actions' }));
    expect(
      screen.queryByRole('menuitem', {
        name: 'Rerun intent with another AI-DLC version',
      }),
    ).not.toBeInTheDocument();
  });
});
