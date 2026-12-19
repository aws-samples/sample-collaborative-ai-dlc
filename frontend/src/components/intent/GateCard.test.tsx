import { I18nextProvider } from 'react-i18next';
import { createUiI18n, type UiLanguage } from '@/lib/i18n';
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
vi.mock('@/hooks/useCollaborativeStructuredAnswer', async () => {
  const Y = await import('yjs');
  const { useEffect, useState } = await import('react');
  return {
    useCollaborativeStructuredAnswer: () => {
      // The note lives in the shared document, as in the real hook.
      const [doc] = useState(() => new Y.Doc());
      const [agentNote, setAgentNote] = useState('');
      useEffect(() => {
        const text = doc.getText('agentNote');
        const update = () => setAgentNote(text.toString());
        text.observe(update);
        return () => text.unobserve(update);
      }, [doc]);
      return {
        doc,
        agentNote,
        getAgentNoteText: () => doc.getText('agentNote'),
        addContributor: () => {},
        selections: new Map([[0, [0]]]),
        freeTexts: new Map(),
        getFreeText: () => null,
        synced: true,
        connection: 'synced',
        remoteUsers: new Map(),
        documentReadOnly: false,
        toStructuredAnswer: () => ({ answers: [{ selectedOptions: [0], freeText: '' }] }),
      };
    },
  };
});
vi.mock('@/components/discussion', () => ({ DiscussButton: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  state.supported = true;
  Object.assign(state.access, { edit: true, decide: true });
  state.upload.busy = false;
});

const renderGate = (
  kind: IntentGate['kind'],
  overrides: Partial<IntentGate> = {},
  language: UiLanguage = 'en',
) => {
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
    ...overrides,
  } as IntentGate;
  render(
    <MemoryRouter>
      <I18nextProvider i18n={createUiI18n(language)}>
        <GateCard gate={gate} projectId="p1" intentId="i1" userName="Ada" onAnswer={onAnswer} />
      </I18nextProvider>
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
      screen.getByRole('button', { name: kind === 'question' ? 'Submit answer' : 'Approve' }),
    );
    expect(onAnswer).toHaveBeenCalledOnce();
    expect(onAnswer.mock.calls[0][1]).not.toHaveProperty('attachmentIds');
  },
);

it.each(['approval', 'review-verdict'] as const)(
  'formats %s action labels while submitting the original option values',
  async (kind) => {
    const options = [
      ['approve', 'Approve'],
      ['request-changes', 'Request changes'],
      ['retry_stage', 'Retry stage'],
    ];
    const onAnswer = renderGate(kind, { options: options.map(([value]) => value) });
    for (const [value, label] of options) {
      await userEvent.click(screen.getByRole('button', { name: label }));
      expect(onAnswer).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind }),
        expect.objectContaining({
          answer: kind === 'approval' ? { decision: value } : value,
        }),
      );
    }
  },
);

it('uses readable action names in the approval prompt without changing unit identifiers', () => {
  renderGate('approval', {
    prompt: 'Review [bookstore-api, bookstore-ui]. Choose approve or request-changes.',
    options: ['approve', 'request-changes'],
  });
  expect(
    screen.getByText('Review [bookstore-api, bookstore-ui]. Choose Approve or Request changes.'),
  ).toBeVisible();
  expect(
    screen.getByRole('textbox', { name: 'Feedback for requested changes (optional)' }),
  ).toHaveAttribute(
    'placeholder',
    'Describe what should change. Sent when you choose “Request changes” so the agent can revise the work.',
  );
});

it('shows the supported shared attachment picker only while the note is expanded', async () => {
  renderGate('question');
  expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument();
  const toggle = screen.getByRole('button', { name: 'Add a note to the agent (optional)' });
  await userEvent.click(toggle);
  expect(screen.getByRole('button', { name: 'Attach files' })).toBeEnabled();
  expect(screen.getByText('Uploaded by Ada')).toBeInTheDocument();
  await userEvent.click(toggle);
  expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument();
  expect(screen.queryByText('Uploaded by Ada')).not.toBeInTheDocument();
  await userEvent.click(toggle);
  expect(screen.getByText('Uploaded by Ada')).toBeInTheDocument();
  expect(useUploads).toHaveBeenCalledWith('p1', 'i1', 'h1', true, 0);
});

it('keeps the optional note and attachments inside the question block before submission', async () => {
  const onAnswer = renderGate('question');
  const title = screen.getByText('Which design?');
  const toggle = screen.getByRole('button', { name: 'Add a note to the agent (optional)' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(
    screen.queryByRole('textbox', { name: 'Add a note to the agent (optional)' }),
  ).not.toBeInTheDocument();
  await userEvent.click(toggle);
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
  await userEvent.click(toggle);
  await userEvent.click(toggle);
  expect(screen.getByRole('textbox', { name: 'Add a note to the agent (optional)' })).toHaveValue(
    '  Keep the existing event bus.  ',
  );
  await userEvent.click(toggle);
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

it('insets the optional note inside a bordered box so the caret clears its edge', async () => {
  renderGate('question');
  await userEvent.click(screen.getByRole('button', { name: 'Add a note to the agent (optional)' }));
  expect(screen.getByRole('textbox', { name: 'Add a note to the agent (optional)' })).toHaveClass(
    'border',
    'px-3',
    'py-2',
  );
});

it('blocks supported gate decisions while files are processing', () => {
  state.upload.busy = true;
  renderGate('approval');
  expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
});

it('sends no steering when the optional note is empty', async () => {
  const onAnswer = renderGate('question');
  await userEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
  expect(onAnswer.mock.calls[0][1]).not.toHaveProperty('steering');
});

it('keeps stage permissions: a contributor can edit answers but cannot submit or steer', async () => {
  state.access.decide = false;
  renderGate('question');
  expect(screen.getByText('You can edit answers.')).toBeVisible();
  expect(screen.getByRole('radio', { name: 'Use the design' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: 'Add a note to the agent (optional)' }));
  expect(
    screen.getByRole('textbox', { name: 'Add a note to the agent (optional)' }),
  ).toBeDisabled();
});

it('localizes approval controls without changing the decision recorded by the engine', async () => {
  const prompt = 'Review the synthetic CSV export.';
  const onAnswer = renderGate(
    'approval',
    { prompt, options: ['approve', 'request-changes'] },
    'ja',
  );
  expect(screen.getByText(prompt)).toBeVisible();
  expect(screen.getByRole('button', { name: '変更を依頼' })).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: '承認' }));
  expect(onAnswer).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'approval' }),
    expect.objectContaining({ answer: { decision: 'approve' }, status: 'approved' }),
  );
});
