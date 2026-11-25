import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { GateAnswer, IntentGate } from '@/services/intents';
import { GateCard } from './GateCard';

const state = vi.hoisted(() => ({
  supported: true as boolean | undefined,
  access: { edit: true, decide: true },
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
    gateAccess: () => ({ stage: { reason: 'unmapped' }, access: state.access }),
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
vi.mock('@/hooks/useCollaborativeStructuredAnswer', () => ({
  useCollaborativeStructuredAnswer: () => ({
    doc: {},
    selections: new Map([[0, [0]]]),
    freeTexts: new Map(),
    getFreeText: () => null,
    synced: true,
    connection: 'synced',
    remoteUsers: new Map(),
    documentReadOnly: false,
    toStructuredAnswer: () => ({ answers: [{ selectedOptions: [0], freeText: '' }] }),
  }),
}));
vi.mock('@/components/discussion', () => ({ DiscussButton: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  state.supported = true;
  Object.assign(state.access, { edit: true, decide: true });
  state.upload.busy = false;
});

const renderGate = (kind: IntentGate['kind']) => {
  const onAnswer = vi.fn(async (_gate: IntentGate, _answer: GateAnswer) => {});
  const gate = {
    humanTaskId: 'h1',
    kind,
    status: 'pending',
    options: ['approve'],
    questions:
      kind === 'question'
        ? JSON.stringify([
            { text: 'Which design?', type: 'single', options: [{ label: 'Use the design' }] },
          ])
        : null,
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

it('keeps the optional note and attachments inside the question block before submission', async () => {
  const onAnswer = renderGate('question');
  const title = screen.getByText('Which design?');
  const note = screen.getByRole('textbox', { name: 'Add a note to the agent (optional)' });
  const attach = screen.getByRole('button', { name: 'Attach files' });
  const submit = screen.getByRole('button', { name: 'Submit answer' });
  const questionBlock = submit.closest('[data-slot="question-editor"]')!;
  expect(questionBlock).toContainElement(title);
  expect(questionBlock).toContainElement(note);
  expect(questionBlock).toContainElement(attach);
  expect(title.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(note.compareDocumentPosition(attach) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(attach.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(note).toHaveAttribute(
    'placeholder',
    "Redirect the agent if it is heading the wrong way — e.g. 'Stop building the REST layer; integrate with the existing event bus instead.' Sent with your answer and overrides the agent's current plan.",
  );
  await userEvent.type(note, '  Keep the existing event bus.  ');
  await userEvent.click(submit);
  expect(onAnswer).toHaveBeenCalledWith(
    expect.objectContaining({ humanTaskId: 'h1' }),
    expect.objectContaining({
      answer: { answers: [{ selectedOptions: [0], freeText: '' }] },
      steering: 'Keep the existing event bus.',
      attachmentIds: ['a1'],
    }),
  );
});

it('blocks supported gate decisions while files are processing', () => {
  state.upload.busy = true;
  renderGate('approval');
  expect(screen.getByRole('button', { name: 'approve' })).toBeDisabled();
});

it('sends no steering when the optional note is empty', async () => {
  const onAnswer = renderGate('question');
  await userEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
  expect(onAnswer.mock.calls[0][1]).not.toHaveProperty('steering');
});

it('keeps stage permissions: a contributor can edit answers but cannot submit or steer', () => {
  state.access.decide = false;
  renderGate('question');
  expect(screen.getByText('You can edit answers.')).toBeVisible();
  expect(screen.getByRole('radio', { name: 'Use the design' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
  expect(
    screen.getByRole('textbox', { name: 'Add a note to the agent (optional)' }),
  ).toBeDisabled();
});
