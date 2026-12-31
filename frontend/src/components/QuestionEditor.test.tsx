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
import { I18nextProvider } from 'react-i18next';
import { createUiI18n } from '@/lib/i18n';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';

const setSelection = vi.fn();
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
    setFreeText: vi.fn(),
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
  }: {
    'aria-label'?: string;
    className?: string;
    disabled?: boolean;
    placeholder?: string;
  }) => (
    <textarea
      readOnly
      aria-label={ariaLabel}
      className={className}
      disabled={disabled}
      placeholder={placeholder}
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

describe('QuestionEditor multiple-choice translations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    access.readOnly = false;
    collaboration.documentReadOnly = false;
    collaboration.synced = true;
    hookState.connection = 'synced';
    hookState.selections = new Map();
    hookState.freeTexts = new Map();
  });

  it.each(['en', 'ja'] as const)(
    'keeps distinct multiple-choice and dash messages in %s',
    (language) => {
      const catalogs = { en, ja };
      const catalog: Record<string, string | undefined> = catalogs[language].questionEditor;
      for (const key of ['selectAllThatApply', 'text'] as const) {
        expect(typeof catalog[key], key).toBe('string');
        expect(catalog[key]?.trim().length ?? 0, key).toBeGreaterThan(0);
      }
      expect(catalog.selectAllThatApply).not.toBe(catalog.text);
    },
  );

  it('translates the multiple-choice hint into Japanese and preserves the dash message', () => {
    expect(en.questionEditor.selectAllThatApply).toBe('Select all that apply');
    expect(en.questionEditor.text).toBe('—');
    expect(ja.questionEditor.selectAllThatApply).not.toMatch(/^[\s\-‐‑‒–—―ー−.]*$/u);
    expect(ja.questionEditor.selectAllThatApply).toBe('該当するものをすべて選択');
    expect(ja.questionEditor.text).not.toMatch(/すべて選択|全て選択|select all/i);
    expect(ja.questionEditor.text).toBe(en.questionEditor.text);
  });

  it.each([
    ['ja', '該当するものをすべて選択', 'Select all that apply'],
    ['en', 'Select all that apply', '該当するものをすべて選択'],
  ] as const)('shows the multiple-choice hint in %s', (language, expected, other) => {
    const localizedQuestion: Question = {
      ...question,
      questions: [
        {
          text: 'Choose storage options',
          type: 'multi',
          options: [{ label: 'Browser' }, { label: 'Server' }],
        },
        {
          text: 'Choose one storage option',
          type: 'single',
          options: [{ label: 'Cloud' }, { label: 'Local' }],
        },
      ],
    };
    const { container } = render(
      <I18nextProvider i18n={createUiI18n(language)}>
        <QuestionEditor
          question={localizedQuestion}
          scope={{ kind: 'intent', id: 'i1', projectId: 'p1' }}
          userName="Ada"
          onAnswer={vi.fn()}
        />
      </I18nextProvider>,
    );
    const renderedQuestions = container.querySelectorAll<HTMLElement>(
      '[data-slot="structured-question"]',
    );
    expect(renderedQuestions).toHaveLength(2);
    expect(within(renderedQuestions[0]).queryByText(expected)).toBeInTheDocument();
    expect(within(renderedQuestions[0]).queryByText(other)).not.toBeInTheDocument();
    expect(within(renderedQuestions[0]).queryByText('—')).not.toBeInTheDocument();
    expect(within(renderedQuestions[1]).queryByText(expected)).not.toBeInTheDocument();
  });
});
