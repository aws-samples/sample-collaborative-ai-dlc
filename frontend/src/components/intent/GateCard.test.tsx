import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { ReactNode } from 'react';
import type { GateAnswer, IntentGate } from '@/services/intents';
import { GateCard } from './GateCard';

const state = vi.hoisted(() => ({
  supported: true as boolean | undefined,
  upload: {
    files: [{ attachmentId: 'a1', filename: 'design.pdf', size: 42, uploadedByName: 'Ada' }],
    attachmentIds: ['a1'],
    busy: false,
    progress: null,
    error: null,
    upload: vi.fn(),
    remove: vi.fn(),
  },
}));
const useUploads = vi.hoisted(() => vi.fn(() => state.upload));
vi.mock('@/hooks/useGateAttachments', () => ({ useGateAttachments: useUploads }));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => ({ readOnly: false, role: 'owner' }),
}));
vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    detail: { intent: { gateAttachmentsSupported: state.supported }, artifacts: [] },
    attachmentVersion: 0,
    gateAccess: () => ({ access: { edit: true, decide: true } }),
    stageNameOf: () => 'Design',
  }),
}));
vi.mock('@/hooks/useIntentGraph', () => ({
  useIntentGraph: () => ({ derivedItems: [] }),
}));
vi.mock('@/hooks/useCollaborativeReviewFeedback', () => ({
  useCollaborativeReviewFeedback: () => ({
    feedback: '',
    getFeedback: () => '',
    synced: true,
    documentReadOnly: false,
  }),
}));
vi.mock('./StagePermissionNotice', () => ({ StagePermissionNotice: () => null }));
vi.mock('@/components/QuestionEditor', () => ({
  default: ({
    attachments,
    onAnswer,
  }: {
    attachments: ReactNode;
    onAnswer: (answer: unknown) => void;
  }) => (
    <>
      {attachments}
      <button onClick={() => onAnswer({ answers: [{ freeText: 'Use the design' }] })}>
        Submit answer
      </button>
    </>
  ),
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.supported = true;
  state.upload.busy = false;
});

const renderGate = (kind: IntentGate['kind']) => {
  const onAnswer = vi.fn(async (_gate: IntentGate, _answer: GateAnswer) => {});
  const gate = {
    humanTaskId: 'h1',
    kind,
    status: 'pending',
    options: ['approve'],
    questions: kind === 'question' ? JSON.stringify([{ text: 'Which design?' }]) : null,
  } as IntentGate;
  render(
    <MemoryRouter>
      <GateCard gate={gate} projectId="p1" intentId="i1" userName="Ada" onAnswer={onAnswer} />
    </MemoryRouter>,
  );
  return onAnswer;
};

it.each(['question', 'approval', 'review-verdict'] as const)(
  'hides the unsupported %s picker and submits text without stale file references',
  async (kind) => {
    state.supported = undefined;
    state.upload.busy = true;
    const onAnswer = renderGate(kind);
    expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument();
    expect(useUploads).toHaveBeenCalledWith('p1', 'i1', 'h1', false, 0);
    await userEvent.click(
      screen.getByRole('button', { name: kind === 'question' ? 'Submit answer' : 'approve' }),
    );
    expect(onAnswer).toHaveBeenCalledOnce();
    expect(onAnswer.mock.calls[0][1]).not.toHaveProperty('attachmentIds');
  },
);

it('shows the shared attachment picker when this execution supports it', () => {
  renderGate('question');
  expect(screen.getByRole('button', { name: 'Attach files' })).toBeEnabled();
  expect(screen.getByText('Uploaded by Ada')).toBeInTheDocument();
  expect(useUploads).toHaveBeenCalledWith('p1', 'i1', 'h1', true, 0);
});

it('blocks supported gate decisions while files are processing', () => {
  state.upload.busy = true;
  renderGate('approval');
  expect(screen.getByRole('button', { name: 'approve' })).toBeDisabled();
});
