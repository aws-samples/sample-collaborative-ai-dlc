import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import QuestionEditor, { type QuestionReferences } from '@/components/QuestionEditor';
import type { Question } from '@/services/questions';
import { MemoryRouter, Route, Routes } from 'react-router';
import { DiscussionProvider, useDiscussions } from '@/components/discussion/DiscussionProvider';
import { DiscussionsTab } from '@/components/discussion/DiscussionsTab';
import { TooltipProvider } from '@/components/ui/tooltip';
import { discussionsService, type Discussion } from '@/services/discussions';
import { projectsService } from '@/services/projects';

const setSelection = vi.fn();
const initFromDraft = vi.fn();
const collaboration = { doc: new Y.Doc(), synced: true, documentReadOnly: false };
const access = vi.hoisted(() => ({ readOnly: false }));
const answer = vi.hoisted(() => ({ selections: new Map<number, number[]>(), agentNote: '' }));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => access,
}));

vi.mock('@/hooks/useCollaborativeStructuredAnswer', () => ({
  useCollaborativeStructuredAnswer: () => ({
    selections: answer.selections,
    freeTexts: new Map(),
    setSelection,
    setFreeText: vi.fn(),
    getFreeText: () => collaboration.doc.getText('t'),
    addContributor: vi.fn(),
    ...collaboration,
    awareness: {},
    remoteUsers: new Map(),
    agentNote: answer.agentNote,
    getAgentNoteText: () => collaboration.doc.getText('agentNote'),
    initFromDraft,
    toStructuredAnswer: () => ({
      answers: [{ selectedOptions: answer.selections.get(0) ?? [] }],
    }),
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/CollaborativeTextarea', () => ({ CollaborativeTextarea: () => null }));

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
    answer.agentNote = '';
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

  it('shows the shared note only when asked, and submits it trimmed with the answer', async () => {
    answer.selections.set(0, [1]);
    answer.agentNote = '  Use the event bus  ';
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const props = {
      question,
      scope: { kind: 'intent' as const, id: 'i', projectId: 'p' },
      userName: 'u',
      onAnswer,
    };
    const { unmount } = render(<QuestionEditor {...props} />);
    expect(screen.queryByText('Add a note')).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Submit Answer/ }));
    });
    expect(onAnswer).toHaveBeenLastCalledWith({ answers: [{ selectedOptions: [1] }] }, '');
    unmount();

    render(
      <QuestionEditor {...props} agentNoteField={{ label: 'Add a note', placeholder: 'Note' }} />,
    );
    expect(screen.getByText('Add a note')).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Submit Answer/ }));
    });
    expect(onAnswer).toHaveBeenLastCalledWith(
      { answers: [{ selectedOptions: [1] }] },
      'Use the event bus',
    );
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
