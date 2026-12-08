import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GateCard } from './GateCard';
import type { IntentGate } from '@/services/intents';
import type { DraftAnswer, Question, StructuredAnswer } from '@/services/questions';

interface EditorProps {
  question: Question;
  children?: unknown;
  onAnswer: (answer: StructuredAnswer, agentNote: string) => Promise<void>;
  onAutoSave?: (draft: DraftAnswer) => Promise<void>;
}
const editor = vi.hoisted(() => ({ props: null as EditorProps | null }));
const saveGateDraft = vi.fn();
vi.mock('@/components/QuestionEditor', () => ({
  default: (props: EditorProps) => {
    editor.props = props;
    return null;
  },
}));
vi.mock('@/services/intents', () => ({
  intentsService: { saveGateDraft: (...a: unknown[]) => saveGateDraft(...a) },
}));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => ({ readOnly: false, role: 'member' }),
}));
vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    gateAccess: () => ({ access: { decide: true, edit: true } }),
    stageNameOf: (id: string) => id,
    detail: null,
    openArtifactPreview: vi.fn(),
    openItemPreview: vi.fn(),
  }),
}));
vi.mock('@/hooks/useIntentGraph', () => ({ useIntentGraph: () => ({ derivedItems: [] }) }));
vi.mock('@/hooks/useCollaborativeReviewFeedback', () => ({
  useCollaborativeReviewFeedback: () => ({
    feedback: '',
    getFeedback: () => '',
    setFeedback: vi.fn(),
    feedbackText: null,
    awareness: null,
    synced: true,
    documentReadOnly: false,
  }),
}));
vi.mock('./StagePermissionNotice', () => ({ StagePermissionNotice: () => null }));

const draftAnswer: DraftAnswer = {
  answers: [{ selectedOptions: [0], freeText: 'half typed' }],
  agentNote: 'Use the event bus',
};
const gate: IntentGate = {
  humanTaskId: 'h1',
  stageInstanceId: 'si-1',
  kind: 'question',
  status: 'pending',
  prompt: null,
  options: null,
  questions: '[{"text":"?","type":"single","options":[{"label":"Yes"}]}]',
  draftAnswer,
  answer: null,
  answeredBy: null,
  answeredAt: null,
} as IntentGate;

describe('GateCard question drafts', () => {
  beforeEach(() => {
    editor.props = null;
    saveGateDraft.mockReset().mockResolvedValue({});
  });

  it('restores the saved draft, saves edits through the draft route, and sends the note as steering', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    render(
      <MemoryRouter>
        <GateCard gate={gate} projectId="p1" intentId="i1" userName="Ada" onAnswer={onAnswer} />
      </MemoryRouter>,
    );
    const props = editor.props!;
    expect(props.question.draftAnswer).toEqual(draftAnswer);
    // The note's text box is bound to the shared note the editor hands over.
    expect(typeof props.children).toBe('function');

    await props.onAutoSave!(draftAnswer);
    expect(saveGateDraft).toHaveBeenCalledWith('p1', 'i1', 'h1', draftAnswer);

    const answer = { answers: [{ selectedOptions: [0] }] };
    await props.onAnswer(answer, 'Use the event bus');
    expect(onAnswer).toHaveBeenLastCalledWith(gate, { answer, steering: 'Use the event bus' });
    await props.onAnswer(answer, '');
    expect(onAnswer).toHaveBeenLastCalledWith(gate, { answer });
  });
});
