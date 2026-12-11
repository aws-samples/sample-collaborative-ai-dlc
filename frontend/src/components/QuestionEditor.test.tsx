import { act, fireEvent, render, screen, within } from '@/test/query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import QuestionEditor, { type QuestionReferences } from '@/components/QuestionEditor';
import type { Question, StructuredAnswer } from '@/services/questions';
import { MemoryRouter, Route, Routes } from 'react-router';
import { DiscussionProvider, useDiscussions } from '@/components/discussion/DiscussionProvider';
import { DiscussionsTab } from '@/components/discussion/DiscussionsTab';
import { TooltipProvider } from '@/components/ui/tooltip';
import { discussionsService, type Discussion } from '@/services/discussions';
import { GateAttachmentControl, GateAttachmentFiles } from '@/components/intent/GateAttachments';
import type { useGateAttachments } from '@/hooks/useGateAttachments';
import userEvent from '@testing-library/user-event';
import { projectsService } from '@/services/projects';

const setSelection = vi.fn();
const setFreeText = vi.fn();
const initFromDraft = vi.fn();
const collaboration = { doc: new Y.Doc(), synced: true, documentReadOnly: false };
const access = vi.hoisted(() => ({ readOnly: false }));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => access,
}));
const hookState = vi.hoisted(() => ({
  connection: 'synced' as 'connecting' | 'synced' | 'unavailable',
  retryNow: vi.fn(),
  selections: new Map<number, number[]>(),
  freeTexts: new Map<number, string>(),
}));
// Main's tests set selections through `answer`; they share the hook's map.
const answer = {
  snapshot: { answers: [] } as StructuredAnswer,
  agentNote: '',
  get selections() {
    return hookState.selections;
  },
};

vi.mock('@/hooks/useCollaborativeStructuredAnswer', () => ({
  useCollaborativeStructuredAnswer: () => ({
    selections: hookState.selections,
    freeTexts: hookState.freeTexts,
    setSelection,
    setFreeText,
    getFreeText: () => collaboration.doc.getText('t'),
    addContributor: vi.fn(),
    ...collaboration,
    synced: hookState.connection === 'synced',
    connection: hookState.connection,
    retryNow: hookState.retryNow,
    awareness: {},
    remoteUsers: new Map(),
    agentNote: answer.agentNote,
    getAgentNoteText: () => collaboration.doc.getText('agentNote'),
    initFromDraft,
    toStructuredAnswer: () => answer.snapshot,
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/CollaborativeTextarea', () => ({
  CollaborativeTextarea: ({
    'aria-label': ariaLabel,
    className,
    disabled,
    placeholder,
    rows,
    value,
  }: {
    'aria-label'?: string;
    className?: string;
    disabled?: boolean;
    placeholder?: string;
    rows?: number;
    value?: string;
  }) => (
    <textarea
      readOnly
      aria-label={ariaLabel}
      className={className}
      disabled={disabled}
      placeholder={placeholder}
      rows={rows}
      value={value}
    />
  ),
}));

const question: Question = {
  id: 'h1',
  agent: 'agent',
  sprintId: '',
  createdAt: '',
  questions: [
    {
      text: 'How should sessions be kept? FR2.4 and [[requirements]] apply.',
      type: 'single',
      options: [
        {
          label: 'Keep tokens (dec-session-tokens as written)',
          description: 'No change to FR2.4.',
        },
        { label: 'Use server sessions' },
      ],
    },
  ],
};

const items = [
  { id: 'fr-node', slug: 'fr2-4', label: 'Sessions survive restarts' },
  { id: 'dec-node', slug: 'dec-session-tokens', label: 'Use short-lived session tokens' },
];

// What an agent says when it asks, apart from its questions.
const AGENT_MESSAGE = [
  '## Sessions are reviewed',
  '',
  '| Requirement | State |',
  '| --- | --- |',
  '| FR2.4 | Open |',
].join('\n');

function ActiveDiscussion() {
  return <output>{useDiscussions()?.activeDiscussion?.id}</output>;
}

describe('QuestionEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    access.readOnly = false;
    collaboration.documentReadOnly = false;
    collaboration.synced = true;
    answer.selections.clear();
    answer.snapshot = { answers: [] };
    answer.agentNote = '';
  });

  it('allows a file-only answer to one question and blocks submission during upload', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const props = {
      question,
      scope: { kind: 'intent' as const, id: 'i1', projectId: 'p1' },
      userName: 'Ada',
      onAnswer,
      hasAttachments: true,
    };
    const { rerender } = render(<QuestionEditor {...props} attachmentsBusy />);
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
    rerender(<QuestionEditor {...props} attachmentsBusy={false} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    });
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'offers only documents and images in the question field (agent Other: %s)',
    async (agentOther) => {
      if (agentOther) answer.selections.set(0, [1]);
      const upload = {
        files: [
          {
            attachmentId: 'q-file',
            filename: 'design.pdf',
            mimeType: 'application/pdf',
            size: 42,
            questionIndex: 0,
          },
          { attachmentId: 'shared', filename: 'requirements.pdf', size: 42 },
        ],
        busy: false,
        progress: null,
        error: null,
        upload: vi.fn(),
        remove: vi.fn(),
        attachmentIds: ['q-file', 'shared'],
      } as unknown as ReturnType<typeof useGateAttachments>;
      const props = {
        question: {
          ...question,
          questions: [
            {
              ...question.questions[0],
              options: agentOther
                ? [{ label: 'Use existing' }, { label: 'Other (please specify)' }]
                : question.questions[0].options,
            },
          ],
        },
        scope: { kind: 'intent' as const, id: 'i1', projectId: 'p1' },
        userName: 'Ada',
        onAnswer: vi.fn(),
        renderAnswerAttachmentControl: (index: number, disabled: boolean) => (
          <GateAttachmentControl upload={upload} questionIndex={index} disabled={disabled} />
        ),
        renderAnswerAttachmentFiles: (index: number, disabled: boolean) => (
          <GateAttachmentFiles upload={upload} questionIndex={index} disabled={disabled} />
        ),
      };
      const { rerender } = render(<QuestionEditor {...props} />);
      const control = screen.getByRole('button', { name: 'Add attachment for question 1' });
      expect(control.parentElement?.parentElement).toContainElement(screen.getByRole('textbox'));
      await userEvent.click(control);
      expect(screen.getByRole('menuitem', { name: 'Documents' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'Images' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /artifact/i })).not.toBeInTheDocument();
      await userEvent.keyboard('{Escape}');
      const file = new File(['pdf'], 'spec.pdf', { type: 'application/pdf' });
      fireEvent.change(screen.getByLabelText('Choose question 1 documents'), {
        target: { files: [file] },
      });
      expect(upload.upload).toHaveBeenCalledWith([file], 0);
      expect(
        within(screen.getByLabelText('Attachments for question 1')).getByText('design.pdf'),
      ).toBeInTheDocument();
      expect(screen.queryByText('requirements.pdf')).not.toBeInTheDocument();
      answer.selections.set(0, [0]);
      rerender(<QuestionEditor {...props} />);
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(screen.getByText('design.pdf')).toBeInTheDocument();
      rerender(<QuestionEditor {...props} canSubmit={false} />);
      expect(screen.getByRole('button', { name: 'Remove design.pdf' })).toBeDisabled();
    },
  );

  it('counts a file-only answer for its question without letting shared files answer the rest', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    answer.snapshot = { answers: [{ selectedOptions: [] }, { selectedOptions: [] }] };
    const props = {
      question: {
        ...question,
        questions: [question.questions[0], { ...question.questions[0], text: 'Availability?' }],
      },
      scope: { kind: 'intent' as const, id: 'i1', projectId: 'p1' },
      userName: 'Ada',
      onAnswer,
      hasAttachments: true,
    };
    const { rerender } = render(
      <QuestionEditor {...props} hasQuestionAttachments={(index) => index === 0} />,
    );
    expect(screen.getByText('1 of 2 answered')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit all answers' })).toBeDisabled();
    rerender(<QuestionEditor {...props} hasQuestionAttachments={() => true} attachmentsBusy />);
    expect(screen.getByText('2 of 2 answered')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit all answers' })).toBeDisabled();
    rerender(<QuestionEditor {...props} hasQuestionAttachments={() => true} />);
    await userEvent.click(screen.getByRole('button', { name: 'Submit all answers' }));
    expect(onAnswer).toHaveBeenCalledWith(answer.snapshot, '');
  });

  it('opens and reopens each question with its own title and unread badge even when the first open finishes last', async () => {
    const base = {
      entityType: 'question',
      entityId: question.id,
      status: 'open',
      sprintId: 'i',
      createdAt: '',
      createdBy: '',
      createdByName: '',
      lastMessageAt: '2026-01-01T00:00:00Z',
      title: null,
    } as const;
    const first: Discussion = {
      ...base,
      id: 'thread-one',
      questionIndex: 0,
      entityTitle: question.questions[0].text,
    };
    const second: Discussion = {
      ...base,
      id: 'thread-two',
      questionIndex: 1,
      entityTitle: 'Which region?',
      unreadCount: 3,
    };
    const legacy: Discussion = {
      ...base,
      id: 'thread-set',
      entityTitle: 'Question set',
      unreadCount: 7,
    };
    const threads = [legacy, second];
    vi.spyOn(projectsService, 'listMembers').mockResolvedValue([]);
    vi.spyOn(discussionsService, 'list').mockImplementation(async () => [...threads]);
    let finishOpen!: (thread: Discussion) => void;
    const create = vi.spyOn(discussionsService, 'getOrCreate').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        }),
    );
    const scope = { kind: 'intent', id: 'i', projectId: 'p' } as const;
    const onAnswer = vi.fn();
    render(
      <MemoryRouter initialEntries={['/space/p/intent/i']}>
        <Routes>
          <Route
            path="/space/:projectId/intent/:intentId"
            element={
              <DiscussionProvider>
                <TooltipProvider>
                  <QuestionEditor
                    question={{
                      ...question,
                      questions: [
                        ...question.questions,
                        { ...question.questions[0], text: second.entityTitle },
                      ],
                    }}
                    scope={scope}
                    userName="u"
                    onAnswer={onAnswer}
                  />
                  <ActiveDiscussion />
                  <DiscussionsTab />
                </TooltipProvider>
              </DiscussionProvider>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    const q2 = await screen.findByRole('button', { name: 'Discuss (3 unread) — question 2' });
    const q1 = screen.getByRole('button', { name: 'Discuss — question 1' });
    fireEvent.click(q1);
    expect(create).toHaveBeenCalledWith(
      { kind: 'intent', projectId: 'p', intentId: 'i' },
      {
        entityType: 'question',
        entityId: question.id,
        entityTitle: first.entityTitle,
        questionIndex: 0,
      },
    );
    fireEvent.click(q2);
    expect(await screen.findByText(second.id)).toBeVisible();
    await act(async () => {
      threads.push(first);
      finishOpen(first);
    });
    expect(screen.getByText(second.id)).toBeVisible();
    fireEvent.click(q1);
    expect(await screen.findByText(first.id)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Question set/ }));
    expect(await screen.findByText(legacy.id)).toBeVisible();
    expect(create).toHaveBeenCalledTimes(1);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it.each(['stage', 'document', 'space'] as const)(
    'restores the saved draft once when %s edit access arrives after sync',
    (permission) => {
      const draftAnswer = { answers: [{ selectedOptions: [1] }] };
      const props = {
        question: { ...question, draftAnswer },
        scope: { kind: 'intent' as const, id: 'i', projectId: 'p' },
        userName: 'u',
        onAnswer: vi.fn(),
      };
      collaboration.synced = false;
      collaboration.documentReadOnly = permission === 'document';
      access.readOnly = permission === 'space';
      const { rerender } = render(<QuestionEditor {...props} canEdit={permission !== 'stage'} />);
      collaboration.synced = true;
      rerender(<QuestionEditor {...props} canEdit={permission !== 'stage'} />);
      expect(initFromDraft).not.toHaveBeenCalled();

      collaboration.documentReadOnly = false;
      access.readOnly = false;
      rerender(<QuestionEditor {...props} canEdit />);
      expect(initFromDraft).toHaveBeenCalledExactlyOnceWith(draftAnswer);

      const updatedDraft = { answers: [{ selectedOptions: [0] }] };
      rerender(<QuestionEditor {...props} question={{ ...question, draftAnswer: updatedDraft }} />);
      expect(initFromDraft).toHaveBeenCalledTimes(1);
    },
  );

  it('gives function children the shared note, and submits it trimmed with the answer', async () => {
    answer.selections.set(0, [1]);
    answer.snapshot = { answers: [{ selectedOptions: [1] }] };
    answer.agentNote = '  Use the event bus  ';
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const children = vi.fn((agentNote) => <p>Note: {agentNote.value}</p>);
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={onAnswer}
      >
        {children}
      </QuestionEditor>,
    );
    expect(screen.getByText('Note: Use the event bus')).toBeVisible();
    expect(children).toHaveBeenLastCalledWith(
      expect.objectContaining({
        yText: collaboration.doc.getText('agentNote'),
        disabled: false,
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Submit answer/i }));
    });
    expect(onAnswer).toHaveBeenLastCalledWith(answer.snapshot, 'Use the event bus');
  });
  it('keeps questions readable while denying selection and submission for a Viewer', () => {
    access.readOnly = true;
    const onAnswer = vi.fn();
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getByText('Use server sessions')).toBeVisible();
    fireEvent.click(screen.getByText('Use server sessions'));
    expect(setSelection).not.toHaveBeenCalled();
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('marks the chosen answer with a strong border and a theme-aware indicator', () => {
    answer.selections.set(0, [1]);
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );
    const chosen = screen.getByText('Use server sessions').closest('label');
    const other = screen.getByText(/Keep tokens/).closest('label');
    // A 2 px border is the cue that survives forced colours; the tint alone was
    // below 3:1 on a white card.
    expect(chosen).toHaveClass('border-2', 'border-primary');
    expect(other).not.toHaveClass('border-primary');
    // The dot must follow the theme: white on the white dark-theme primary vanished.
    const dot = chosen!.querySelector('.rounded-full .rounded-full');
    expect(dot).toHaveClass('bg-primary-foreground');
    expect(dot).not.toHaveClass('bg-white');
  });

  it('keeps question and option text unlinked without references', () => {
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText('Keep tokens (dec-session-tokens as written)')).toBeInTheDocument();
  });

  it('links references in the question and its options to their previews', () => {
    const references: QuestionReferences = {
      artifacts: [{ id: 'requirements', title: 'Requirements' }],
      derivedItems: items,
      onOpenArtifact: vi.fn(),
      onOpenItem: vi.fn(),
    };
    render(
      <QuestionEditor
        question={question}
        references={references}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const requirementLinks = screen.getAllByRole('link', { name: 'FR2.4' });
    expect(requirementLinks).toHaveLength(2);
    expect(requirementLinks[0]).toHaveAttribute('title', 'Sessions survive restarts');

    fireEvent.click(screen.getByRole('link', { name: 'Requirements' }));
    expect(references.onOpenArtifact).toHaveBeenCalledWith('requirements');

    fireEvent.click(screen.getByRole('link', { name: 'dec-session-tokens' }));
    expect(references.onOpenItem).toHaveBeenCalledWith('dec-node');
    expect(setSelection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Use server sessions'));
    expect(setSelection).toHaveBeenCalledWith(0, [1]);
  });

  it('links identifiers defined in the intent documents, in text and options', () => {
    const references: QuestionReferences = {
      artifacts: [
        {
          id: 'unit-of-work',
          title: 'Units of work',
          content: '| Unit ID | Directory |\n|---|---|\n| U2 | u2-reporting |',
        },
      ],
      derivedItems: [],
      onOpenArtifact: vi.fn(),
      onOpenItem: vi.fn(),
    };
    render(
      <QuestionEditor
        question={{
          ...question,
          questions: [
            {
              text: 'Should U2 own the export?',
              type: 'single',
              options: [{ label: 'Yes', description: 'U2 owns it' }, { label: 'No' }],
            },
          ],
        }}
        references={references}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const links = screen.getAllByRole('link', { name: 'U2' });
    expect(links).toHaveLength(2);
    fireEvent.click(links[1]);
    expect(references.onOpenArtifact).toHaveBeenCalledWith('unit-of-work', 'ref-unit-of-work--u2');
    expect(setSelection).not.toHaveBeenCalled();
  });
});

const multiQuestion: Question = {
  id: 'h5',
  agent: 'agent',
  sprintId: '',
  createdAt: '',
  questions: [
    { text: 'Where is history stored?', type: 'single', options: [{ label: 'A) Browser' }] },
    { text: 'Who is the user?', type: 'single', options: [{ label: 'A) Anonymous' }] },
    { text: 'What counts as viewed?', type: 'single', options: [{ label: 'A) PDP' }] },
  ],
};

describe('QuestionEditor progress and submit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookState.connection = 'synced';
    hookState.selections = new Map();
    hookState.freeTexts = new Map();
  });

  it('shows how many questions are answered next to the submit button', () => {
    hookState.selections = new Map([[0, [0]]]);
    hookState.freeTexts = new Map([[2, 'dwell time']]);
    render(
      <QuestionEditor
        question={multiQuestion}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText('2 of 3 answered')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit all answers' })).toBeDisabled();
  });

  it('enables submit once every question has an answer', () => {
    hookState.selections = new Map([
      [0, [0]],
      [1, [0]],
      [2, [0]],
    ]);
    render(
      <QuestionEditor
        question={multiQuestion}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText('3 of 3 answered')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit all answers' })).toBeEnabled();
  });

  it('shows what the agent said above the questions, as Markdown with its references linked', () => {
    const references: QuestionReferences = {
      artifacts: [],
      derivedItems: items,
      onOpenArtifact: vi.fn(),
      onOpenItem: vi.fn(),
    };
    const { container } = render(
      <QuestionEditor
        question={multiQuestion}
        message={AGENT_MESSAGE}
        references={references}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const editor = container.querySelector('[data-slot="question-editor"]')!;
    const messages = editor.querySelectorAll<HTMLElement>('[data-slot="gate-message"]');
    expect(messages).toHaveLength(1);
    const message = within(messages[0]);
    expect(message.getByRole('heading', { name: 'Sessions are reviewed' })).toBeInTheDocument();
    expect(message.getByRole('columnheader', { name: 'State' })).toBeInTheDocument();
    fireEvent.click(message.getByRole('link', { name: 'FR2.4' }));
    expect(references.onOpenItem).toHaveBeenCalledWith('fr-node');

    // One card: the message is its first part, the questions follow.
    expect(editor.firstElementChild).toBe(messages[0]);
    const blocks = editor.querySelectorAll('[data-slot="structured-question"]');
    expect(blocks).toHaveLength(3);
    expect(
      messages[0].compareDocumentPosition(blocks[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('renders the table of a message without references as well', () => {
    const { container } = render(
      <QuestionEditor
        question={question}
        message={AGENT_MESSAGE}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const message = within(container.querySelector<HTMLElement>('[data-slot="gate-message"]')!);
    expect(message.getByRole('cell', { name: 'FR2.4' })).toBeInTheDocument();
    expect(message.queryByRole('link')).not.toBeInTheDocument();
  });

  it.each([undefined, null, '', ' \n '])(
    'adds nothing to the card for the message %j',
    (message) => {
      const { container } = render(
        <QuestionEditor
          question={multiQuestion}
          message={message}
          scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
          userName="u"
          onAnswer={vi.fn()}
        />,
      );

      const editor = container.querySelector('[data-slot="question-editor"]')!;
      expect(editor.querySelector('[data-slot="gate-message"]')).toBeNull();
      // The questions and the bar that submits them, and nothing else.
      expect(editor.children).toHaveLength(2);
      expect(
        editor.firstElementChild!.querySelectorAll('[data-slot="structured-question"]'),
      ).toHaveLength(3);
    },
  );

  it('paints the sticky submit bar opaque, flush with the page scroller, as the last child', () => {
    const { container } = render(
      <QuestionEditor
        question={multiQuestion}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const editor = container.querySelector('[data-slot="question-editor"]')!;
    const bar = editor.querySelector('[data-slot="question-editor-submit-bar"]')!;
    expect(editor.lastElementChild).toBe(bar);
    expect(bar).toHaveClass('sticky', '-bottom-6', 'bg-card');
    expect(bar.className).not.toMatch(/bg-card\/|backdrop-blur/);
    for (const block of editor.querySelectorAll('[data-slot="structured-question"]')) {
      expect(block).toHaveClass('scroll-mb-24');
    }
    expect(editor.querySelectorAll('[data-slot="structured-question"]')).toHaveLength(3);
  });
});

describe('QuestionEditor when live collaboration is unavailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookState.connection = 'unavailable';
    hookState.selections = new Map();
    hookState.freeTexts = new Map();
  });

  it('explains why options are locked and offers a retry', () => {
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Live collaboration is unavailable');
    expect(screen.getByRole('alert')).toHaveTextContent("Answers can't be submitted");
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(hookState.retryNow).toHaveBeenCalledTimes(1);

    const option = screen.getByRole('radio', { name: /Use server sessions/ });
    expect(option).toBeDisabled();
    // One message: the alert. The submit bar does not repeat the lock reason.
    expect(screen.queryByText(/Options are locked/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
  });

  it('keeps the notice above what the agent said', () => {
    const { container } = render(
      <QuestionEditor
        question={question}
        message={AGENT_MESSAGE}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const message = container.querySelector('[data-slot="gate-message"]')!;
    expect(
      screen.getByRole('alert').compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      message.compareDocumentPosition(screen.getByRole('radio', { name: /Use server sessions/ })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('does not lock options while synced', () => {
    hookState.connection = 'synced';
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Use server sessions/ })).toBeEnabled();
  });

  it('lets a parent own the alert and still locks the options', () => {
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
        connection="unavailable"
        onRetry={vi.fn()}
        hideConnectionAlert
      />,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Use server sessions/ })).toBeDisabled();
  });
});

describe('QuestionEditor option contrast', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookState.connection = 'synced';
    hookState.selections = new Map([[0, [0]]]);
    hookState.freeTexts = new Map();
  });

  it('uses the on-tint secondary text token for the selected option rationale', () => {
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const selectedRationale = screen.getByText(/No change to FR2\.4\./).closest('span');
    expect(selectedRationale?.className).toContain('text-muted-foreground-on-tint');
  });
});

describe('QuestionEditor free-text answer field', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hookState.connection = 'synced';
    hookState.selections = new Map();
    hookState.freeTexts = new Map();
  });

  it('names the "Other" answer field after its question instead of the placeholder', () => {
    hookState.freeTexts = new Map([[0, 'Use cookies']]);
    render(
      <QuestionEditor
        question={question}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    const field = screen.getByRole('textbox', {
      name: 'Answer for: How should sessions be kept? FR2.4 and requirements apply.',
    });
    expect(field).toHaveAttribute('placeholder', 'Type your answer...');
  });

  it('names the answer field of an agent option that asks for free text', () => {
    hookState.selections = new Map([[0, [1]]]);
    render(
      <QuestionEditor
        question={{
          ...question,
          questions: [
            {
              text: '**Approve the design?**',
              type: 'single',
              options: [{ label: 'Approve' }, { label: 'Request changes' }],
            },
          ],
        }}
        scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
        userName="u"
        onAnswer={vi.fn()}
      />,
    );

    expect(
      screen.getByRole('textbox', { name: 'Answer for: Approve the design?' }),
    ).toHaveAttribute('placeholder', 'Describe what needs to change...');
  });
});

// A card may let the one choice of a question take a comment in the member's
// own words (`commentOnChoice`): an approval with a remark. The text of the
// question is then a comment while a choice is picked, and an answer of its
// own while none is.
describe('QuestionEditor comment on the picked choice', () => {
  const PATH = 'Which path should the endpoint have?';
  const pathQuestion: Question = {
    ...question,
    questions: [
      {
        text: `**${PATH}**\n\nThe probes of the cluster call it every ten seconds.`,
        type: 'single',
        options: [{ label: '/health', description: 'The short form' }, { label: '/healthz' }],
      },
    ],
  };
  const approval: Question = {
    ...question,
    questions: [
      {
        text: 'Do you approve the requirements?',
        type: 'single',
        options: [
          { label: 'Approve', description: 'Continue to Code Generation' },
          { label: 'Request Changes', description: 'Provide revision feedback' },
        ],
      },
    ],
  };
  const editor = (asked: Question, props: Partial<Parameters<typeof QuestionEditor>[0]> = {}) => (
    <QuestionEditor
      question={asked}
      scope={{ kind: 'intent', id: 'i', projectId: 'p' }}
      userName="u"
      onAnswer={vi.fn()}
      commentOnChoice
      {...props}
    />
  );
  // The row of a choice with the field that belongs to it.
  const rowOf = (choice: RegExp | string) =>
    screen.getByRole('radio', { name: choice }).closest('label')!.parentElement!;
  const other = () => screen.getByRole('radio', { name: 'Other (free text)' });

  beforeEach(() => {
    vi.clearAllMocks();
    hookState.connection = 'synced';
    hookState.selections = new Map();
    hookState.freeTexts = new Map();
  });

  it('opens a field for a comment below the choice that is picked, named after the question', () => {
    hookState.selections = new Map([[0, [1]]]);
    render(editor(pathQuestion));

    const field = screen.getByRole('textbox', { name: `Comment for: ${PATH}` });
    expect(field).toHaveAttribute('placeholder', 'Add a comment (optional)...');
    // Smaller than the field of an answer in own words: a remark, two rows.
    expect(field).toHaveAttribute('rows', '2');
    expect(rowOf('/healthz')).toContainElement(field);
    expect(rowOf(/The short form/)).not.toContainElement(field);
    // The one field of the question: the row for an own answer opens none.
    expect(screen.getAllByRole('textbox')).toEqual([field]);
    expect(screen.queryByRole('textbox', { name: /^Answer for/ })).not.toBeInTheDocument();
  });

  it('shows no field for a comment while no choice is picked', () => {
    render(editor(pathQuestion));

    expect(screen.queryByRole('textbox', { name: /^Comment for/ })).not.toBeInTheDocument();
    // What stands there is the field of an answer in own words, as before.
    const field = screen.getByRole('textbox', { name: `Answer for: ${PATH}` });
    expect(field).toHaveAttribute('placeholder', 'Type your answer...');
    expect(field).toHaveAttribute('rows', '4');
    expect(other().closest('label')!.parentElement).toContainElement(field);
  });

  // An approval has a choice that asks for words, so the editor adds no row
  // "Other (free text)" and no field would show before a choice is picked. A
  // member looks for the place of a remark before picking "Approve".
  describe('before a choice is picked, where no row "Other (free text)" stands', () => {
    const APPROVAL = 'Do you approve the requirements?';
    const ahead = () => screen.getByRole('textbox', { name: `Comment for: ${APPROVAL}` });

    it('shows the field for a comment below the choices', () => {
      render(editor(approval, { ownWordsByLabel: true }));

      const field = ahead();
      expect(field).toHaveAttribute('placeholder', 'Add a comment (optional)...');
      expect(field).toHaveAttribute('rows', '2');
      expect(screen.getAllByRole('textbox')).toEqual([field]);
      // Below both choices and inside neither row, and no row is added for it.
      expect(rowOf(/^Approve/)).not.toContainElement(field);
      expect(rowOf(/^Request Changes/)).not.toContainElement(field);
      const lastChoice = screen.getByRole('radio', { name: /^Request Changes/ });
      expect(
        lastChoice.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.queryByText('Other (free text)')).not.toBeInTheDocument();
      expect(screen.getAllByRole('radio')).toHaveLength(2);
    });

    it('keeps what is written there as the comment on "Approve"', () => {
      hookState.freeTexts = new Map([[0, 'Go on, and mind the attached note.']]);
      const { rerender } = render(editor(approval, { ownWordsByLabel: true }));
      expect(ahead()).toHaveValue('Go on, and mind the attached note.');

      fireEvent.click(screen.getByRole('radio', { name: /^Approve/ }));

      expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [0]);
      expect(setFreeText).not.toHaveBeenCalled();
      // The one field moves below the choice it comments.
      hookState.selections = new Map([[0, [0]]]);
      rerender(editor(approval, { ownWordsByLabel: true }));
      const field = ahead();
      expect(field).toHaveValue('Go on, and mind the attached note.');
      expect(rowOf(/^Approve/)).toContainElement(field);
      expect(screen.getAllByRole('textbox')).toEqual([field]);
    });

    it('keeps what is written there as the words of "Request Changes"', () => {
      hookState.freeTexts = new Map([[0, 'Store the items in the home directory']]);
      const { rerender } = render(editor(approval, { ownWordsByLabel: true }));

      fireEvent.click(screen.getByRole('radio', { name: /^Request Changes/ }));

      expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [1]);
      expect(setFreeText).not.toHaveBeenCalled();
      hookState.selections = new Map([[0, [1]]]);
      rerender(editor(approval, { ownWordsByLabel: true }));
      const field = screen.getByRole('textbox', { name: `Answer for: ${APPROVAL}` });
      expect(field).toHaveValue('Store the items in the home directory');
      expect(rowOf(/^Request Changes/)).toContainElement(field);
      expect(screen.getAllByRole('textbox')).toEqual([field]);
    });

    it('puts the paperclip of the question into that field', () => {
      render(
        editor(approval, {
          ownWordsByLabel: true,
          renderAnswerAttachmentControl: (index) => (
            <button type="button">{`Attach to question ${index + 1}`}</button>
          ),
        }),
      );

      const field = ahead();
      const control = screen.getByRole('button', { name: 'Attach to question 1' });
      expect(control.parentElement?.parentElement).toContainElement(field);
      expect(field).toHaveClass('pr-11', 'min-h-16');
    });

    it('stands also where the agent wrote a choice for another answer itself', () => {
      render(
        editor({
          ...question,
          questions: [
            {
              text: PATH,
              type: 'single',
              options: [{ label: '/health' }, { label: 'Other (please specify)' }],
            },
          ],
        }),
      );

      expect(screen.getByRole('textbox', { name: `Comment for: ${PATH}` })).toHaveAttribute(
        'placeholder',
        'Add a comment (optional)...',
      );
      expect(screen.getAllByRole('textbox')).toHaveLength(1);
    });

    it('is left out where the row "Other (free text)" shows the field of an own answer', () => {
      render(editor(pathQuestion));

      expect(screen.queryByRole('textbox', { name: /^Comment for/ })).not.toBeInTheDocument();
      expect(screen.getAllByRole('textbox')).toHaveLength(1);
    });

    it('is left out on a question that takes several choices', () => {
      render(
        editor({
          ...question,
          questions: [
            {
              text: 'Which parts should it check?',
              type: 'multi',
              options: [{ label: 'Database' }, { label: 'Other (please specify)' }],
            },
          ],
        }),
      );

      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });
  });

  it('keeps the comment when the member picks another choice', () => {
    hookState.selections = new Map([[0, [0]]]);
    hookState.freeTexts = new Map([[0, 'The probes expect the short form']]);
    const { rerender } = render(editor(pathQuestion));
    expect(screen.getByRole('textbox', { name: `Comment for: ${PATH}` })).toHaveValue(
      'The probes expect the short form',
    );

    fireEvent.click(screen.getByRole('radio', { name: '/healthz' }));

    expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [1]);
    expect(setFreeText).not.toHaveBeenCalled();
    // The comment moves below the choice that is picked now.
    hookState.selections = new Map([[0, [1]]]);
    rerender(editor(pathQuestion));
    const field = screen.getByRole('textbox', { name: `Comment for: ${PATH}` });
    expect(field).toHaveValue('The probes expect the short form');
    expect(rowOf('/healthz')).toContainElement(field);
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('keeps the comment as the answer in own words when "Other (free text)" is picked instead', () => {
    hookState.selections = new Map([[0, [0]]]);
    hookState.freeTexts = new Map([[0, 'The probes expect the short form']]);
    const { rerender } = render(editor(pathQuestion));

    fireEvent.click(other());

    // The choice goes and the words stay: they are shown in the field of the
    // own answer, where the member reads them before sending.
    expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, []);
    expect(setFreeText).not.toHaveBeenCalled();
    hookState.selections = new Map();
    rerender(editor(pathQuestion));
    const field = screen.getByRole('textbox', { name: `Answer for: ${PATH}` });
    expect(field).toHaveValue('The probes expect the short form');
    expect(other().closest('label')!.parentElement).toContainElement(field);
    expect(screen.getAllByRole('textbox')).toEqual([field]);
  });

  it('clears a text that stood in the place of a choice when a choice is picked', () => {
    hookState.freeTexts = new Map([[0, 'Under /status, as the old service has it']]);
    render(editor(pathQuestion));
    expect(other()).toBeChecked();
    expect(screen.getByRole('textbox', { name: `Answer for: ${PATH}` })).toHaveValue(
      'Under /status, as the old service has it',
    );

    fireEvent.click(screen.getByRole('radio', { name: '/healthz' }));

    expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [1]);
    expect(setFreeText).toHaveBeenCalledExactlyOnceWith(0, '', undefined);
  });

  it('does not mark "Other (free text)" and opens no second field while a choice has a comment', () => {
    hookState.selections = new Map([[0, [0]]]);
    hookState.freeTexts = new Map([[0, 'The probes expect the short form']]);
    render(editor(pathQuestion));

    expect(screen.getByRole('radio', { name: /The short form/ })).toBeChecked();
    expect(other()).not.toBeChecked();
    const otherRow = other().closest('label')!.parentElement!;
    expect(otherRow).not.toHaveClass('border-primary');
    expect(otherRow).toHaveClass('border-border');
    expect(within(otherRow).queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('keeps the field of a choice that asks for words, with its name, its hint and its size', () => {
    hookState.selections = new Map([[0, [1]]]);
    const { rerender } = render(editor(approval, { ownWordsByLabel: true }));

    const changes = screen.getByRole('textbox', {
      name: 'Answer for: Do you approve the requirements?',
    });
    expect(changes).toHaveAttribute('placeholder', 'Describe what needs to change...');
    expect(changes).toHaveAttribute('rows', '4');
    expect(rowOf(/^Request Changes/)).toContainElement(changes);
    expect(screen.queryByRole('textbox', { name: /^Comment for/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);

    // "Approve" beside it takes a comment.
    hookState.selections = new Map([[0, [0]]]);
    rerender(editor(approval, { ownWordsByLabel: true }));
    const comment = screen.getByRole('textbox', {
      name: 'Comment for: Do you approve the requirements?',
    });
    expect(comment).toHaveAttribute('placeholder', 'Add a comment (optional)...');
    expect(comment).toHaveAttribute('rows', '2');
    expect(rowOf(/^Approve/)).toContainElement(comment);
    expect(screen.queryByRole('textbox', { name: /^Answer for/ })).not.toBeInTheDocument();
  });

  it('clears the words of a change request when "Approve" is picked instead', () => {
    // The words a choice asked for are its answer and no comment: an approval
    // must not go out with a change request that the member turned away from.
    hookState.selections = new Map([[0, [1]]]);
    hookState.freeTexts = new Map([[0, 'Store the items in the home directory']]);
    render(editor(approval, { ownWordsByLabel: true }));
    expect(
      screen.getByRole('textbox', { name: 'Answer for: Do you approve the requirements?' }),
    ).toHaveValue('Store the items in the home directory');

    fireEvent.click(screen.getByRole('radio', { name: /^Approve/ }));

    expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [0]);
    expect(setFreeText).toHaveBeenCalledExactlyOnceWith(0, '', undefined);
  });

  it('keeps the comment on "Approve" as the words of "Request Changes" when that is picked instead', () => {
    hookState.selections = new Map([[0, [0]]]);
    hookState.freeTexts = new Map([[0, 'The route should be /healthz']]);
    render(editor(approval, { ownWordsByLabel: true }));

    fireEvent.click(screen.getByRole('radio', { name: /^Request Changes/ }));

    expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [1]);
    expect(setFreeText).not.toHaveBeenCalled();
  });

  it('keeps the field of a choice that is labelled as the other answer', () => {
    hookState.selections = new Map([[0, [1]]]);
    render(
      editor({
        ...question,
        questions: [
          {
            text: PATH,
            type: 'single',
            options: [{ label: '/health' }, { label: 'Other (please specify)' }],
          },
        ],
      }),
    );

    const field = screen.getByRole('textbox', { name: `Answer for: ${PATH}` });
    expect(field).toHaveAttribute('placeholder', 'Type your answer...');
    expect(field).toHaveAttribute('rows', '4');
    expect(screen.queryByRole('textbox', { name: /^Comment for/ })).not.toBeInTheDocument();
  });

  it('puts the paperclip of the question into the field of the comment', () => {
    hookState.selections = new Map([[0, [0]]]);
    render(
      editor(pathQuestion, {
        renderAnswerAttachmentControl: (index) => (
          <button type="button">{`Attach to question ${index + 1}`}</button>
        ),
      }),
    );

    const field = screen.getByRole('textbox', { name: `Comment for: ${PATH}` });
    const control = screen.getByRole('button', { name: 'Attach to question 1' });
    expect(control.parentElement?.parentElement).toContainElement(field);
    expect(rowOf(/The short form/)).toContainElement(control);
    // Room for the control in the corner of a field of two rows.
    expect(field).toHaveClass('pr-11', 'min-h-16');
  });

  describe('without it, as on the card of a platform intent', () => {
    it('opens no field below a picked choice', () => {
      hookState.selections = new Map([[0, [1]]]);
      render(editor(pathQuestion, { commentOnChoice: false }));

      expect(screen.getByRole('radio', { name: '/healthz' })).toBeChecked();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('is the default', () => {
      hookState.selections = new Map([[0, [1]]]);
      render(editor(pathQuestion, { commentOnChoice: undefined }));

      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('still clears a text another member wrote when a second choice is picked', () => {
      hookState.selections = new Map([[0, [0]]]);
      hookState.freeTexts = new Map([[0, 'Under /status']]);
      render(editor(pathQuestion, { commentOnChoice: false }));
      // A text beside a choice reads as an own answer: its row is marked.
      const otherRow = other().closest('label')!.parentElement!;
      expect(otherRow).toHaveClass('border-primary');
      expect(within(otherRow).getByRole('textbox', { name: `Answer for: ${PATH}` })).toHaveValue(
        'Under /status',
      );
      expect(screen.queryByRole('textbox', { name: /^Comment for/ })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('radio', { name: '/healthz' }));

      expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [1]);
      expect(setFreeText).toHaveBeenCalledExactlyOnceWith(0, '', undefined);
    });

    it('shows no field below the choices of an approval before one is picked', () => {
      render(editor(approval, { commentOnChoice: false }));

      expect(screen.getAllByRole('radio')).toHaveLength(2);
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('still clears a text beside an approval when a choice is picked', () => {
      // No field shows such a text on this card; it reached the document
      // another way, and a choice alone is the answer here.
      hookState.freeTexts = new Map([[0, 'Go on']]);
      render(editor(approval, { commentOnChoice: false }));

      fireEvent.click(screen.getByRole('radio', { name: /^Approve/ }));

      expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [0]);
      expect(setFreeText).toHaveBeenCalledExactlyOnceWith(0, '', undefined);
    });

    it('still opens the field of "Request changes" with its own name', () => {
      hookState.selections = new Map([[0, [0]]]);
      const { rerender } = render(editor(approval, { commentOnChoice: false }));
      // "Approve" alone is the answer.
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

      hookState.selections = new Map([[0, [1]]]);
      rerender(editor(approval, { commentOnChoice: false }));
      expect(
        screen.getByRole('textbox', { name: 'Answer for: Do you approve the requirements?' }),
      ).toHaveAttribute('rows', '4');
    });
  });

  it('opens no field for a comment on a question that takes several choices', () => {
    hookState.selections = new Map([[0, [0, 2]]]);
    hookState.freeTexts = new Map();
    const several: Question = {
      ...question,
      questions: [
        {
          text: 'Which parts should it check?',
          type: 'multi',
          options: [{ label: 'Database' }, { label: 'Cache' }, { label: 'Queue' }],
        },
      ],
    };
    const { rerender } = render(editor(several));

    expect(screen.getByRole('checkbox', { name: 'Database' })).toBeChecked();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    // A pick beside a text takes nothing away, and the text stays an answer
    // of its own in the row "Other (free text)".
    hookState.freeTexts = new Map([[0, 'And the search index']]);
    rerender(editor(several));
    const otherBox = screen.getByRole('checkbox', { name: 'Other (free text)' });
    expect(otherBox).toBeChecked();
    expect(
      within(otherBox.closest('label')!.parentElement!).getByRole('textbox', {
        name: 'Answer for: Which parts should it check?',
      }),
    ).toHaveValue('And the search index');
    expect(screen.queryByRole('textbox', { name: /^Comment for/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Cache' }));
    expect(setSelection).toHaveBeenCalledExactlyOnceWith(0, [0, 2, 1]);
    expect(setFreeText).not.toHaveBeenCalled();
  });
});
