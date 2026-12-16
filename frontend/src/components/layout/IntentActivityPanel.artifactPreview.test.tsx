import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntentActivityEvent, IntentArtifact } from '@/services/intents';

const mocks = vi.hoisted(() => ({
  artifact: null as IntentArtifact | null,
  events: [] as IntentActivityEvent[],
  previewSeq: 1,
  openArtifactPreview: vi.fn(),
  otherArtifacts: [] as IntentArtifact[],
  previewArtifactId: 'design',
  reload: vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/contexts/IntentContext', () => ({
  INTENT_OUTPUT_KEY: 'intent',
  useIntent: () => ({
    detail: {
      intent: { id: 'i1' },
      events: mocks.events,
      artifacts: [...mocks.otherArtifacts, ...(mocks.artifact ? [mocks.artifact] : [])],
    },
    projectId: 'p1',
    intentId: 'i1',
    stageRows: [],
    agentFocus: null,
    previewSeq: mocks.previewSeq,
    previewArtifactId: mocks.previewArtifactId,
    previewItemId: null,
    previewAnchor: null,
    clearPreviewAnchor: vi.fn(),
    openArtifactPreview: mocks.openArtifactPreview,
    openItemPreview: vi.fn(),
    reload: mocks.reload,
    outputBuffers: new Map(),
    outputRows: new Map(),
    outputVersion: 0,
    stageNameOf: (key: string) => key,
    ensureOutputs: vi.fn(),
    outputPaneStatus: () => 'seeded',
  }),
}));
vi.mock('@/hooks/useIntentGraph', () => ({
  useIntentGraph: () => ({ derivedItems: [], getNeighbors: () => [] }),
}));
vi.mock('@/components/discussion', () => ({
  DiscussionPanel: () => <div />,
  useDiscussions: () => null,
}));
vi.mock('@/components/discussion/DiscussionsTab', () => ({ DiscussionsTab: () => <div /> }));
vi.mock('@/components/intent/ArtifactEditControls', () => ({
  ArtifactEditControls: () => null,
  ArtifactStaleBadge: () => null,
}));
vi.mock('@/components/intent/ArtifactHistoryDrawer', () => ({ ArtifactHistoryDrawer: () => null }));
vi.mock('@/components/intent/ArtifactContentEditor', () => ({ ArtifactContentEditor: () => null }));
vi.mock('@/components/intent/ArtifactContent', () => ({
  ArtifactContent: ({ content }: { content: string }) => <div>{content}</div>,
}));

import { IntentActivityPanel } from './IntentActivityPanel';

const artifact: IntentArtifact = {
  id: 'design',
  artifactType: 'design',
  title: 'Design',
  createdByExecutionId: 'i1',
  createdByStageInstanceId: 'si-design',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('IntentActivityPanel artifact preview body states', () => {
  beforeAll(() => {
    // The preview's ScrollArea observes its size; jsdom has no ResizeObserver.
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  beforeEach(() => {
    mocks.reload.mockReset();
    mocks.otherArtifacts = [];
    mocks.previewArtifactId = 'design';
    mocks.events = [];
    mocks.previewSeq = 1;
    mocks.openArtifactPreview.mockReset();
  });

  it('opens the document from a timeline write in the existing Preview tab', async () => {
    mocks.previewSeq = 0;
    mocks.artifact = {
      ...artifact,
      contentKey: 'requirements-key',
      title: 'requirements.md',
      content: '# The requirements',
    };
    mocks.events = [
      {
        eventId: 'write',
        type: 'v2.artifact.stamped',
        summary: 'Artifact requirements written under recorded authorization',
        stageInstanceId: 'si-design',
        actor: 'agent',
        timestamp: '2026-12-02T14:14:08Z',
        detail: { artifactId: 'requirements-key' },
      },
    ];
    const view = render(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.queryByText('Document')).not.toBeInTheDocument();
    expect(screen.queryByText(/Under recorded authorization/i)).not.toBeInTheDocument();
    // The document action is visible without expanding technical Details.
    await userEvent.click(screen.getByRole('button', { name: 'requirements.md' }));
    expect(mocks.openArtifactPreview).toHaveBeenCalledWith('requirements-key');
    // Reflect the provider's previewSeq update; the real panel handles the switch.
    mocks.previewSeq = 1;
    view.rerender(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Preview' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('# The requirements')).toBeVisible();
  });

  it('opens the selected lane when two artifacts share an authored id', () => {
    mocks.otherArtifacts = [{ ...artifact, contentKey: 'alpha-key', content: '# Alpha' }];
    mocks.artifact = { ...artifact, contentKey: 'beta-key', content: '# Beta' };
    mocks.previewArtifactId = 'beta-key';
    render(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.getByText('# Beta')).toBeInTheDocument();
    expect(screen.queryByText('# Alpha')).not.toBeInTheDocument();
  });

  it('says the body is loading, then shows it', () => {
    mocks.artifact = artifact;
    const { rerender } = render(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading document…');

    mocks.artifact = { ...artifact, content: '# Design' };
    rerender(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('# Design')).toBeInTheDocument();
  });

  it('explains a body too large to display', () => {
    mocks.artifact = { ...artifact, content: null, contentUnavailable: 'too_large' };
    render(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.getByRole('status')).toHaveTextContent('too large to display');
  });

  it('retries a body that failed to load', async () => {
    mocks.artifact = { ...artifact, content: null, contentUnavailable: 'error' };
    render(<IntentActivityPanel onClose={() => {}} />);
    expect(screen.getByRole('alert')).toHaveTextContent("couldn't be loaded");
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  it('labels the document type in sentence case, not as an uppercase slug', () => {
    mocks.artifact = { ...artifact, artifactType: 'intent-statement', content: 'x' };
    render(<IntentActivityPanel onClose={() => {}} />);
    const eyebrow = screen.getByText('Intent statement');
    expect(eyebrow).not.toHaveClass('uppercase');
    expect(screen.queryByText('intent-statement')).not.toBeInTheDocument();
  });
});
