import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { GateAnswer, IntentGate } from '@/services/intents';
import { GateCard } from './GateCard';

const state = vi.hoisted(() => ({
  supported: true as boolean | undefined,
  // What the intent runs with: absent for a platform intent.
  engine: undefined as 'native' | undefined,
  // The choices of the one question that are picked in the shared answer.
  picked: [0] as number[],
  access: { edit: true, decide: true },
  upload: {
    files: [
      { attachmentId: 'a1', filename: 'design.pdf', size: 42, uploadedByName: 'Ada' },
    ] as Record<string, unknown>[],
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
    detail: {
      intent: { engine: state.engine, gateAttachmentsSupported: state.supported },
      artifacts: [],
    },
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
        selections: new Map(state.picked.length ? [[0, state.picked]] : []),
        freeTexts: new Map(),
        getFreeText: () => null,
        synced: true,
        connection: 'synced',
        remoteUsers: new Map(),
        documentReadOnly: false,
        toStructuredAnswer: () => ({ answers: [{ selectedOptions: state.picked, freeText: '' }] }),
      };
    },
  };
});
vi.mock('@/components/discussion', () => ({ DiscussButton: () => null }));

const SHARED_FILE = state.upload.files[0];

beforeEach(() => {
  vi.clearAllMocks();
  state.supported = true;
  state.engine = undefined;
  state.picked = [0];
  Object.assign(state.access, { edit: true, decide: true });
  state.upload.busy = false;
  state.upload.files = [SHARED_FILE];
  state.upload.attachmentIds = ['a1'];
});

const renderGate = (kind: IntentGate['kind'], overrides: Partial<IntentGate> = {}) => {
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

// A native intent has no stage whose conversation a note would reach. Its card
// offers the files of an answer where the note of a platform card would be.
describe('the card of a native intent', () => {
  const NOTE = 'Add a note to the agent (optional)';
  const QUESTION_FILE = {
    attachmentId: 'q1',
    filename: 'team-conventions.md',
    mimeType: 'text/markdown',
    size: 2048,
    questionIndex: 0,
    uploadedByName: 'Ada',
  };
  const paperclip = () => screen.queryByRole('button', { name: /^Add attachment for question/ });

  beforeEach(() => {
    state.engine = 'native';
  });

  it('offers the files of the whole answer in an open block below the question, without a note to the agent', () => {
    renderGate('question');

    expect(screen.queryByRole('button', { name: NOTE })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: NOTE })).not.toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    // Open as the card is: nothing has to be unfolded first.
    const heading = screen.getByText('Attachments (optional)');
    const attach = screen.getByRole('button', { name: 'Attach files' });
    expect(heading).toBeVisible();
    expect(attach).toBeEnabled();
    expect(screen.getByRole('listitem', { name: 'Attachment design.pdf' })).toHaveTextContent(
      'Uploaded by Ada',
    );
    // Inside the card of the question: below the question, above Submit.
    const title = screen.getByText('Which design?');
    const submit = screen.getByRole('button', { name: 'Submit answer' });
    const card = submit.closest('[data-slot="question-editor"]')!;
    expect(card).toContainElement(title);
    expect(card).toContainElement(heading);
    expect(card).toContainElement(attach);
    expect(title.compareDocumentPosition(attach) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(attach.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(useUploads).toHaveBeenCalledWith('p1', 'i1', 'h1', true, 0);
  });

  it.each([
    ['the comment on the picked choice', [0], 'Comment for: Which design?'],
    ['the answer in own words, while nothing is picked', [], 'Answer for: Which design?'],
  ] as const)(
    'offers the paperclip of the question in the field for %s, and lists the files of the question below it',
    (_name, picked, fieldName) => {
      state.picked = [...picked];
      state.upload.files = [SHARED_FILE, QUESTION_FILE];
      state.upload.attachmentIds = ['a1', 'q1'];
      renderGate('question');

      const field = screen.getByRole('textbox', { name: fieldName });
      const control = screen.getByRole('button', { name: 'Add attachment for question 1' });
      expect(control).toBeEnabled();
      // The paperclip sits in the corner of that field.
      expect(control.parentElement?.parentElement).toContainElement(field);
      expect(screen.getAllByRole('textbox')).toHaveLength(1);

      // Each file where it belongs: the one of the question below the question,
      // the one of the whole answer in the block.
      const ofQuestion = within(screen.getByLabelText('Attachments for question 1'));
      expect(ofQuestion.getByRole('listitem', { name: 'Attachment team-conventions.md' })).toBe(
        screen.getByRole('listitem', { name: 'Attachment team-conventions.md' }),
      );
      expect(ofQuestion.queryByText('design.pdf')).not.toBeInTheDocument();
      expect(screen.getAllByRole('listitem', { name: /^Attachment / })).toHaveLength(2);
      const question = screen
        .getByText('Which design?')
        .closest('[data-slot="structured-question"]')!;
      expect(question).toContainElement(control);
      expect(question).not.toContainElement(screen.getByRole('button', { name: 'Attach files' }));
      expect(question).not.toContainElement(
        screen.getByRole('listitem', { name: 'Attachment design.pdf' }),
      );
    },
  );

  it('sends the files with the answer, and no note', async () => {
    state.upload.files = [SHARED_FILE, QUESTION_FILE];
    state.upload.attachmentIds = ['a1', 'q1'];
    const onAnswer = renderGate('question');

    await userEvent.click(screen.getByRole('button', { name: 'Submit answer' }));

    expect(onAnswer).toHaveBeenCalledOnce();
    expect(onAnswer.mock.calls[0][0]).toMatchObject({ humanTaskId: 'h1' });
    // The whole of what is sent: no `steering` beside the answer and its files.
    expect(onAnswer.mock.calls[0][1]).toEqual({
      answer: { answers: [{ selectedOptions: [0], freeText: '' }] },
      attachmentIds: ['a1', 'q1'],
    });
  });

  it('holds the answer back while a file is uploaded', async () => {
    state.upload.busy = true;
    const onAnswer = renderGate('question');

    const submit = screen.getByRole('button', { name: 'Submit answer' });
    expect(submit).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
    expect(paperclip()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove design.pdf' })).toBeDisabled();
    await userEvent.click(submit);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  // A run whose image was built before files were taken records no support.
  it.each([
    ['records none', false, [0]],
    ['records none', false, []],
    ['says nothing about it', undefined, [0]],
    ['says nothing about it', undefined, []],
  ] as const)(
    'offers no file for a run that %s (support %s, picked %j), and sends the answer without one',
    async (_name, supported, picked) => {
      state.supported = supported;
      state.picked = [...picked];
      // What a list of files would hold is not read, and holds nothing back.
      state.upload.busy = true;
      const onAnswer = renderGate('question');

      // The field a paperclip would sit in is there, and holds none.
      expect(screen.getAllByRole('textbox')).toHaveLength(1);
      expect(paperclip()).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument();
      expect(screen.queryByText('Attachments (optional)')).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/^Attachments for question/)).not.toBeInTheDocument();
      expect(screen.queryByText('design.pdf')).not.toBeInTheDocument();
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
      // The files of the gate are not asked for.
      expect(useUploads).toHaveBeenCalledWith('p1', 'i1', 'h1', false, 0);
      expect(useUploads).not.toHaveBeenCalledWith('p1', 'i1', 'h1', true, 0);

      const submit = screen.getByRole('button', { name: 'Submit answer' });
      if (picked.length === 0) {
        // Nothing picked, nothing written, and no file counts as an answer.
        expect(submit).toBeDisabled();
        return;
      }
      await userEvent.click(submit);
      expect(onAnswer).toHaveBeenCalledOnce();
      expect(onAnswer.mock.calls[0][1]).toEqual({
        answer: { answers: [{ selectedOptions: [0], freeText: '' }] },
      });
    },
  );
});
