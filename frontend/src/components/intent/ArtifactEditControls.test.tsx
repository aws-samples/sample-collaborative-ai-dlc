import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactImpact, Intent, IntentArtifact } from '@/services/intents';

const artifactImpact = vi.fn();
const startQuorumEdit = vi.fn();
const verifyArtifact = vi.fn();
// The intent the context holds: a waiting platform intent until a test sets another.
const context = vi.hoisted(() => ({
  intent: { status: 'WAITING' } as Pick<Intent, 'status' | 'engine'>,
}));

vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    projectId: 'p1',
    intentId: 'i1',
    reload: vi.fn(),
    detail: { intent: context.intent, quorumEdits: [] },
    compiled: null,
    stageAccess: () => ({ edit: true, decide: true }),
  }),
}));

vi.mock('@/services/intents', () => ({
  intentsService: {
    artifactImpact: (...args: unknown[]) => artifactImpact(...args),
    startQuorumEdit: (...args: unknown[]) => startQuorumEdit(...args),
    verifyArtifact: (...args: unknown[]) => verifyArtifact(...args),
  },
}));

import { ArtifactEditControls, ArtifactStaleBadge } from './ArtifactEditControls';

const artifact: IntentArtifact = {
  id: 'architecture',
  artifactType: 'architecture',
  title: 'Architecture — Retail store',
  createdByExecutionId: 'i1',
  createdByStageInstanceId: 'si-arch',
  createdAt: '2026-01-03T00:00:00.000Z',
};

const impact: ArtifactImpact = {
  artifactId: 'architecture',
  artifactType: 'architecture',
  consumingStages: [
    { stageId: 'requirements-analysis', via: ['declared', 'read'] },
    { stageId: 'user-stories', via: ['declared'] },
  ],
  downstream: [
    {
      id: 'fx-req',
      title: 'Requirements — Cart quantity',
      artifactType: 'requirements',
      depth: 1,
      via: ['CONSUMES'],
      stale: false,
    },
    {
      id: 'fx-stories',
      title: null,
      artifactType: 'user-stories',
      depth: 2,
      via: ['DERIVED_FROM'],
      stale: true,
    },
  ],
  executionActive: false,
  editBlocked: false,
  blockReason: null,
  activeQuorumEditId: null,
};

beforeEach(() => {
  context.intent = { status: 'WAITING' };
  artifactImpact.mockReset().mockResolvedValue(impact);
  startQuorumEdit.mockReset();
  verifyArtifact.mockReset().mockResolvedValue({});
});

describe('ArtifactEditControls — impact dialog', () => {
  it('describes the impact with display names and plain sentences, not slugs or edge labels', async () => {
    const user = userEvent.setup();
    render(<ArtifactEditControls artifact={artifact} onStartEdit={() => {}} />);

    await user.click(screen.getByRole('button', { name: 'Edit document' }));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('Read by Requirements Analysis')).toBeInTheDocument();
    expect(within(dialog).getByText('Listed as an input of User Stories')).toBeInTheDocument();
    expect(within(dialog).getByText('2 documents were built from it')).toBeInTheDocument();
    expect(within(dialog).getByText('Requirements — Cart quantity')).toBeInTheDocument();
    expect(within(dialog).getByText(/User Stories · indirectly/)).toBeInTheDocument();
    expect(within(dialog).getByText(/already marked possibly stale/)).toBeInTheDocument();

    expect(within(dialog).queryByText(/requirements-analysis/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/declared \+ read/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/consumes|derived_from|depth \d/i)).not.toBeInTheDocument();
    expect(within(dialog).queryByText('fx-stories')).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /technical details/i }));
    expect(within(dialog).getByText(/requirements-analysis/)).toBeInTheDocument();
    expect(within(dialog).getByText(/fx-stories/)).toBeInTheDocument();
  });

  it('makes Edit with Quorum the primary action and Edit anyway the secondary one', async () => {
    const user = userEvent.setup();
    const onStartEdit = vi.fn();
    render(<ArtifactEditControls artifact={artifact} onStartEdit={onStartEdit} />);

    await user.click(screen.getByRole('button', { name: 'Edit document' }));
    const dialog = await screen.findByRole('dialog');
    const quorum = within(dialog).getByRole('button', { name: 'Edit with Quorum' });
    const anyway = within(dialog).getByRole('button', { name: 'Edit anyway' });

    expect(quorum).toHaveClass('bg-primary');
    expect(anyway).not.toHaveClass('bg-primary');
    expect(quorum.compareDocumentPosition(anyway)).toBe(Node.DOCUMENT_POSITION_PRECEDING);

    await user.click(anyway);
    expect(onStartEdit).toHaveBeenCalledTimes(1);
  });

  it('says so when nothing downstream depends on the document', async () => {
    const user = userEvent.setup();
    artifactImpact.mockResolvedValue({ ...impact, consumingStages: [], downstream: [] });
    render(<ArtifactEditControls artifact={artifact} onStartEdit={() => {}} />);

    await user.click(screen.getByRole('button', { name: 'Edit document' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/No other work depends on this document/)).toBeInTheDocument();
  });
});

// The edit of a document, a Quorum edit and the verification of a document
// that may be stale are carried into a run by the stage engine. A native
// intent has none, and the API refuses the three: a document of it shows none
// of their controls. The reader may decide on the document in every case.
describe('the controls of a document of a native intent', () => {
  // Every status past the draft: the controls of a platform intent render in
  // each, disabled with the reason while the run is executing.
  const STATUSES = ['CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED', 'FAILED', 'CANCELLED'] as const;
  const stale: IntentArtifact = { ...artifact, staleSince: '2026-01-04T00:00:00.000Z' };
  const edit = () => screen.queryByRole('button', { name: 'Edit document' });
  const quorum = () => screen.queryByRole('button', { name: 'Edit with Quorum' });
  const markVerified = () => screen.queryByRole('button', { name: 'Mark verified' });

  it.each(STATUSES)(
    'renders "Edit document" and "Edit with Quorum" for a %s platform intent',
    (status) => {
      context.intent = { status };
      render(<ArtifactEditControls artifact={artifact} onStartEdit={() => {}} />);
      expect(edit()).toBeInTheDocument();
      expect(quorum()).toBeInTheDocument();
    },
  );

  it.each(STATUSES)('renders nothing for the same document of a %s native intent', (status) => {
    context.intent = { status, engine: 'native' };
    const onStartEdit = vi.fn();
    const { container } = render(
      <ArtifactEditControls artifact={artifact} onStartEdit={onStartEdit} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(edit()).toBeNull();
    expect(quorum()).toBeNull();
    expect(artifactImpact).not.toHaveBeenCalled();
    expect(onStartEdit).not.toHaveBeenCalled();
  });

  it.each(STATUSES)(
    'offers "Mark verified" on a document of a %s platform intent that may be stale',
    async (status) => {
      context.intent = { status };
      render(<ArtifactStaleBadge artifact={stale} />);
      expect(screen.getByText('possibly stale')).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: 'Mark verified' }));
      expect(verifyArtifact).toHaveBeenCalledWith('p1', 'i1', 'architecture');
    },
  );

  it.each(STATUSES)(
    'keeps the badge of the same document of a %s native intent, without "Mark verified"',
    (status) => {
      context.intent = { status, engine: 'native' };
      render(<ArtifactStaleBadge artifact={stale} />);
      expect(screen.getByText('possibly stale')).toBeInTheDocument();
      expect(markVerified()).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      expect(verifyArtifact).not.toHaveBeenCalled();
    },
  );

  it('shows no badge for a document that is not stale, native or not', () => {
    const platform = render(<ArtifactStaleBadge artifact={artifact} />);
    expect(platform.container).toBeEmptyDOMElement();
    platform.unmount();

    context.intent = { status: 'WAITING', engine: 'native' };
    expect(render(<ArtifactStaleBadge artifact={artifact} />).container).toBeEmptyDOMElement();
  });
});
