import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { render, screen, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { StageReview } from './StageReview';
import type {
  GateAnswer,
  IntentDetail,
  IntentGate,
  IntentGraphNode,
  IntentSensorRun,
} from '@/services/intents';

const permissions = vi.hoisted(() => ({ readOnly: false, role: 'owner' as 'owner' | 'member' }));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => permissions,
}));
const uploads = vi.hoisted(() => ({
  files: [] as { attachmentId: string; filename: string; size: number }[],
  attachmentIds: [] as string[],
  busy: false,
  progress: null,
  error: null,
  upload: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('@/hooks/useGateAttachments', () => ({ useGateAttachments: () => uploads }));

// The review reads the intent context, the graph and a Yjs-backed textarea.
// None of that is under test here, so each is stubbed to the smallest shape the
// components read.
const access = vi.hoisted(() => ({ edit: true, decide: true }));
const intent = vi.hoisted(() => ({
  openArtifactPreview: vi.fn(),
  openItemPreview: vi.fn(),
  previewArtifactId: null as string | null,
}));
vi.mock('@/contexts/IntentContext', () => ({
  useIntent: () => ({
    gateAccess: () => ({ stage: { reason: 'unmapped' }, access }),
    stageAccess: () => access,
    reload: async () => {},
    ...intent,
  }),
}));
const graph = vi.hoisted(() => ({ itemsByArtifact: new Map<string, unknown[]>() }));
vi.mock('@/hooks/useIntentGraph', () => ({
  useIntentGraph: () => ({ itemsByArtifact: graph.itemsByArtifact, getNeighbors: () => [] }),
}));
// A minimal in-memory stand-in for the Y.Text the feedback box binds to: enough
// of observe / toString / insert / delete for the component's own diff-apply path.
const fakeYDoc = () => {
  const observers = new Set<() => void>();
  let value = '';
  const text = {
    toString: () => value,
    observe: (fn: () => void) => observers.add(fn),
    unobserve: (fn: () => void) => observers.delete(fn),
    insert: (index: number, chunk: string) => {
      value = value.slice(0, index) + chunk + value.slice(index);
    },
    delete: (index: number, length: number) => {
      value = value.slice(0, index) + value.slice(index + length);
    },
  };
  return {
    getText: () => text,
    transact: (fn: () => void) => {
      fn();
      for (const observer of observers) observer();
    },
  };
};
// One doc per test, not per render: a fresh instance on every render would drop
// the observers the component registered and silently reset the text.
let sharedDoc = fakeYDoc();
vi.mock('@/hooks/useYjsDocument', () => ({
  useYjsDocument: () => ({
    doc: sharedDoc,
    synced: true,
    awareness: null,
    remoteUsers: new Map(),
  }),
}));
vi.mock('@/components/CollaborativeTextarea', () => ({
  CollaborativeTextarea: (props: Record<string, unknown>) => (
    <textarea
      id={props.id as string}
      disabled={props.disabled as boolean}
      value={props.value as string}
      data-rows={props.rows as number}
      data-full-size-title={props.fullSizeTitle as string}
      onChange={(e) => (props.onChange as (v: string) => void)(e.target.value)}
    />
  ),
}));
vi.mock('@/components/discussion/DiscussButton', () => ({ DiscussButton: () => null }));

const gate = (over: Partial<IntentGate> = {}): IntentGate =>
  ({
    humanTaskId: 'h1',
    stageInstanceId: 'si-1',
    kind: 'validation',
    status: 'pending',
    prompt: 'Review stage requirements-analysis.',
    options: ['approve', 'request-changes'],
    questions: null,
    answer: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: null,
    ...over,
  }) as IntentGate;

const artifact = (over: Record<string, unknown> = {}) =>
  ({
    id: 'a1',
    artifactType: 'requirements',
    title: 'Requirements',
    content: '# Requirements',
    createdByStageInstanceId: 'si-1',
    createdByExecutionId: 'exec-1',
    createdAt: null,
    ...over,
  }) as unknown as IntentDetail['artifacts'][number];

const detail = (over: Partial<IntentDetail> = {}): IntentDetail =>
  ({
    stages: [{ stageInstanceId: 'si-1', stageId: 'requirements-analysis' }],
    artifacts: [],
    sensorRuns: [],
    gates: [],
    ...over,
  }) as unknown as IntentDetail;

const run = (over: Partial<IntentSensorRun> = {}): IntentSensorRun =>
  ({
    sensorRunId: 'sr-1',
    stageInstanceId: 'si-1',
    sensorId: 'reviewer:architecture-reviewer',
    result: 'PASS',
    severity: 'info',
    held: false,
    detail: null,
    timestamp: '2026-01-01T00:00:00Z',
    ...over,
  }) as IntentSensorRun;

let onAnswer: Mock<(gate: IntentGate, input: GateAnswer) => Promise<void>>;
let onDecided: Mock<() => void>;

const renderReview = (
  g: IntentGate,
  d: IntentDetail = detail(),
  gateAttachmentsSupported: boolean | null = true,
) => {
  onAnswer = vi.fn<(gate: IntentGate, input: GateAnswer) => Promise<void>>(async () => {});
  onDecided = vi.fn<() => void>();
  return render(
    <StageReview
      gate={g}
      detail={{
        ...d,
        intent: {
          ...d.intent,
          ...(gateAttachmentsSupported === null ? {} : { gateAttachmentsSupported }),
        },
      }}
      projectId="p1"
      intentId="i1"
      userName="Ada"
      onAnswer={onAnswer}
      onDecided={onDecided}
    />,
  );
};

const feedbackField = () => screen.getByLabelText('Feedback for the agent');
const learningsField = () =>
  screen.getByRole('textbox', { name: 'Anything to add for next time? (optional)' });
const openLearnings = () =>
  userEvent.click(screen.getByRole('button', { name: /Anything to add for next time/ }));
const openApproveMenu = () =>
  userEvent.click(screen.getByRole('button', { name: 'More ways to approve' }));
const headline = () => screen.getByRole('status');

beforeEach(() => {
  vi.clearAllMocks();
  sharedDoc = fakeYDoc();
  Object.assign(access, { edit: true, decide: true });
  Object.assign(permissions, { readOnly: false, role: 'owner' });
  Object.assign(uploads, { files: [], attachmentIds: [], busy: false });
  Object.assign(intent, { previewArtifactId: null });
  graph.itemsByArtifact = new Map();
});

describe('StageReview — the decision', () => {
  it.each(['approve', 'request-changes'])(
    'includes file references with %s and feedback',
    async (decision) => {
      uploads.files = [{ attachmentId: 'a1', filename: 'design.pdf', size: 42 }];
      uploads.attachmentIds = ['a1'];
      renderReview(gate());
      await userEvent.type(feedbackField(), 'See this design');
      await userEvent.click(
        screen.getByRole('button', {
          name: decision === 'approve' ? /^Approve/ : 'Request changes',
        }),
      );
      expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
        status: decision === 'approve' ? 'approved' : 'rejected',
        answer: { decision, feedback: 'See this design' },
        attachmentIds: ['a1'],
      });
    },
  );

  it.each([false, null])(
    'hides unsupported review attachments and still accepts text feedback (%s)',
    async (supported) => {
      uploads.files = [{ attachmentId: 'a1', filename: 'design.pdf', size: 42 }];
      uploads.attachmentIds = ['a1'];
      renderReview(gate(), detail(), supported);
      expect(screen.queryByRole('button', { name: 'Attach files' })).not.toBeInTheDocument();
      // The hint names a file only where one can be attached.
      expect(screen.getByText(/Needed to request changes\.$/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Request changes' })).toBeDisabled();
      await userEvent.type(feedbackField(), 'Revise the design');
      await userEvent.click(screen.getByRole('button', { name: 'Request changes' }));
      expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
        status: 'rejected',
        answer: { decision: 'request-changes', feedback: 'Revise the design' },
      });
    },
  );

  it('blocks decisions until file processing finishes', () => {
    uploads.busy = true;
    renderReview(gate());
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('lets a Contributor write shared feedback while reserving submission for a Decision Maker', async () => {
    access.decide = false;
    renderReview(gate());
    await userEvent.type(feedbackField(), 'Please review this risk');
    expect(feedbackField()).toHaveValue('Please review this risk');
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeDisabled();
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('emphasizes requesting changes only while there is review feedback', async () => {
    renderReview(gate(), detail({ artifacts: [artifact()] }));
    const approve = screen.getByRole('button', { name: /^Approve/ });
    const requestChanges = screen.getByRole('button', { name: 'Request changes' });

    expect(approve).toHaveClass('bg-primary');
    expect(requestChanges).toBeDisabled();
    await userEvent.type(feedbackField(), '   ');
    expect(approve).toHaveClass('bg-primary');
    expect(requestChanges).toBeDisabled();

    await userEvent.type(feedbackField(), 'Please clarify the requirements.');
    expect(requestChanges).toBeEnabled();
    expect(requestChanges).toHaveClass('bg-primary');
    expect(approve).toBeEnabled();
    expect(approve).not.toHaveClass('bg-primary');

    await userEvent.clear(feedbackField());
    expect(approve).toHaveClass('bg-primary');
    expect(requestChanges).toBeDisabled();
    expect(requestChanges).not.toHaveClass('bg-primary');
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('emphasizes requesting changes with only an attached file', () => {
    uploads.files = [{ attachmentId: 'a1', filename: 'review.pdf', size: 42 }];
    uploads.attachmentIds = ['a1'];
    renderReview(gate());

    const requestChanges = screen.getByRole('button', { name: 'Request changes' });
    expect(requestChanges).toBeEnabled();
    expect(requestChanges).toHaveClass('bg-primary');
  });

  it.each([
    ['requirements-analysis', 'Approve — continue to Requirements Analysis'],
    // Final stage: null = approving completes the workflow.
    [null, 'Approve — complete workflow'],
    // A legacy gate does not carry the field.
    [undefined, 'Approve stage'],
  ])('says on the approve button what approving does (%s)', (nextStageId, label) => {
    renderReview(gate({ nextStageId }));
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    expect(screen.queryByText(/requirements-analysis$/)).toBeNull();
  });

  it('offers plain approve alone when the engine offers nothing rarer', () => {
    renderReview(gate());
    expect(screen.queryByRole('button', { name: 'More ways to approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Send back to/ })).toBeNull();
  });

  it('reports the decision as taken only once it is recorded', async () => {
    renderReview(gate());
    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  // A refused answer (the gate was answered meanwhile, a lost connection) used
  // to leave the page as it was, with nothing said.
  it('says so when the decision could not be recorded, and keeps the review open', async () => {
    renderReview(gate());
    onAnswer.mockRejectedValueOnce(new Error('This gate was already answered.'));
    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your decision was not recorded: This gate was already answered.',
    );
    expect(onDecided).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Approve stage' })).toBeEnabled();

    // The next attempt clears the message.
    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onDecided).toHaveBeenCalledTimes(1);
  });
});

describe('StageReview — the feedback field', () => {
  it('can be opened at full size, and is tall enough to show who else is writing', () => {
    renderReview(gate());
    // Long feedback is written in the full-size editor of the shared field
    // (#1235); from four rows up that field shows where others are writing.
    expect(feedbackField()).toHaveAttribute('data-full-size-title', 'Feedback for the agent');
    expect(feedbackField()).toHaveAttribute('data-rows', '4');
  });
});

describe('StageReview — learnings ritual', () => {
  it('offers no learnings field unless the engine flagged the gate', () => {
    const first = renderReview(gate());
    expect(screen.queryByRole('button', { name: /Anything to add for next time/ })).toBeNull();
    first.unmount();
    renderReview(gate({ learningsRitual: false }));
    expect(screen.queryByRole('button', { name: /Anything to add for next time/ })).toBeNull();
  });

  it('keeps the field folded until it is asked for', async () => {
    renderReview(gate({ learningsRitual: true }));
    expect(screen.queryByRole('textbox', { name: /Anything to add for next time/ })).toBeNull();
    await openLearnings();
    expect(learningsField()).toBeInTheDocument();
  });

  it('carries the text on the approve answer when the ritual is on', async () => {
    renderReview(gate({ learningsRitual: true }));
    await openLearnings();
    await userEvent.type(learningsField(), 'NEVER store plaintext secrets');
    await userEvent.click(screen.getByRole('button', { name: /^Approve/ }));

    expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ humanTaskId: 'h1' }), {
      status: 'approved',
      answer: { decision: 'approve', learnings: 'NEVER store plaintext secrets' },
    });
  });

  it('keeps the text when the field is folded again', async () => {
    renderReview(gate({ learningsRitual: true }));
    await openLearnings();
    await userEvent.type(learningsField(), 'Tokens only');
    await openLearnings();
    expect(screen.queryByRole('textbox', { name: /Anything to add for next time/ })).toBeNull();
    expect(screen.getByText('Added')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve', learnings: 'Tokens only' },
    });
  });

  // An empty field is a valid answer — "nothing to add" — so it must not block
  // approval and must not send an empty string the backend would have to filter.
  it('approves with no learnings key when the field is left empty', async () => {
    renderReview(gate({ learningsRitual: true }));
    await userEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve' },
    });
  });

  it('caps the learning at 4000 characters and shows the count', async () => {
    renderReview(gate({ learningsRitual: true }));
    await openLearnings();
    expect(learningsField()).toHaveAttribute('maxLength', '4000');
    await userEvent.type(learningsField(), 'abc');
    expect(screen.getByTestId('review-learnings-count')).toHaveTextContent('3/4000');
  });

  it('never attaches learnings to a request-changes answer', async () => {
    renderReview(gate({ learningsRitual: true }));
    await openLearnings();
    await userEvent.type(learningsField(), 'later');
    await userEvent.type(feedbackField(), 'fix the headings');
    await userEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'rejected',
      answer: { decision: 'request-changes', feedback: 'fix the headings' },
    });
  });
});

describe('StageReview — loop-back', () => {
  // The reason is the agent's own words. Before it was exposed the review showed
  // a generic sentence instead, whatever the agent had actually found.
  it("shows the agent's reason and what sending back costs when the option is offered", () => {
    renderReview(
      gate({
        options: ['approve', 'request-changes', 'loop-back'],
        loopBackTarget: 'code-generation',
        loopBackReason: 'the payment integration tests fail',
        loopBackStatus: 'offered',
        loopBackNote: 'Choose loop-back to send this work back to code-generation.',
      }),
    );
    const row = screen.getByTestId('loop-back-check');
    expect(row).toHaveTextContent('The agent recommends revising the generated code');
    expect(row).toHaveTextContent("The agent's reason: the payment integration tests fail");
    expect(row).toHaveTextContent(
      'Sending this back re-runs Code Generation and this stage from scratch',
    );
    // A recommendation is a point to look at before deciding.
    expect(headline()).toHaveTextContent('1 point needs your attention before you decide');
    expect(screen.getByRole('button', { name: 'Send back to Code Generation…' })).toBeEnabled();
  });

  // The withheld cases are the ones a reviewer was shown NOTHING about: the cap
  // being spent, and every per-unit build-and-test cell. The engine's note is the
  // only explanation that survives, because the recommendation is cleared off the
  // stage row as soon as the gate opens.
  it.each([
    ['at-cap' as const, 'This intent has already used all 3 loop-backs.'],
    ['unavailable' as const, 'Loop-back is not offered here: it goes back only to a stage.'],
  ])('explains a recommendation the engine withheld (%s)', (loopBackStatus, loopBackNote) => {
    renderReview(
      gate({
        options: ['approve', 'request-changes'],
        loopBackReason: 'the payment integration tests fail',
        loopBackStatus,
        loopBackNote,
      }),
    );
    const row = screen.getByTestId('loop-back-check');
    expect(row).toHaveTextContent('the payment integration tests fail');
    expect(row).toHaveTextContent(loopBackNote);
    expect(screen.queryByRole('button', { name: /^Send back to/ })).not.toBeInTheDocument();
  });

  it('says nothing about a loop-back on a gate with no recommendation', () => {
    renderReview(gate({ options: ['approve', 'request-changes'] }));
    expect(screen.queryByTestId('loop-back-check')).not.toBeInTheDocument();
    expect(screen.queryByText(/recommends revising the generated code/)).not.toBeInTheDocument();
  });

  // Every consequential decision confirms through the design-system
  // AlertDialog (consequence sentence, the keeping button focused), never
  // window.confirm.
  it('sends the feedback with a loop-back, recorded as rejected, once confirmed in the dialog', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    renderReview(
      gate({
        options: ['approve', 'request-changes', 'loop-back'],
        loopBackTarget: 'code-generation',
      }),
    );
    await userEvent.type(feedbackField(), 'check the refund path');
    await userEvent.click(screen.getByRole('button', { name: 'Send back to Code Generation…' }));

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Send this work back to Code Generation?',
    });
    expect(dialog).toHaveTextContent('Code Generation and this stage re-run from scratch');
    expect(dialog).toHaveTextContent('earlier plan approvals and reviews will be invalidated');
    expect(onAnswer).not.toHaveBeenCalled();
    // Irreversible: the keeping button takes focus, the action is the destructive one.
    expect(screen.getByRole('button', { name: 'Keep reviewing' })).toHaveFocus();
    const action = screen.getByRole('button', { name: 'Send back and re-run' });
    expect(action).toHaveClass('bg-destructive');

    await userEvent.click(action);
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'rejected',
      answer: { decision: 'loop-back', feedback: 'check the refund path' },
    });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('sends nothing when the loop-back dialog is cancelled', async () => {
    renderReview(
      gate({
        options: ['approve', 'request-changes', 'loop-back'],
        loopBackTarget: 'code-generation',
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send back to Code Generation…' }));
    await screen.findByRole('alertdialog');
    await userEvent.click(screen.getByRole('button', { name: 'Keep reviewing' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onAnswer).not.toHaveBeenCalled();
  });
});

describe('StageReview — rarer ways to approve', () => {
  it('records grant-autonomy as an approval after the dialog states the consequence', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    renderReview(gate({ options: ['approve', 'request-changes', 'grant-autonomy'] }));

    // Not a button next to Approve: one step away, in its menu.
    expect(
      screen.queryByRole('button', { name: /Approve and continue autonomously/ }),
    ).not.toBeInTheDocument();
    await openApproveMenu();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Approve and continue autonomously…' }),
    );

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('without stopping');
    expect(dialog).toHaveTextContent(
      'This applies for the rest of the intent, rewinds included, until the intent is cancelled.',
    );
    expect(onAnswer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Approve and run autonomously' }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'grant-autonomy' },
    });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('sends nothing when the autonomy dialog is dismissed, and returns focus to the menu button', async () => {
    renderReview(gate({ options: ['approve', 'request-changes', 'grant-autonomy'] }));

    await openApproveMenu();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Approve and continue autonomously…' }),
    );
    await screen.findByRole('alertdialog');
    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'More ways to approve' })).toHaveFocus();
  });

  it('offers autonomy to a space owner only', () => {
    permissions.role = 'member';
    renderReview(gate({ options: ['approve', 'request-changes', 'grant-autonomy'] }));
    expect(screen.queryByRole('button', { name: 'More ways to approve' })).toBeNull();
  });

  it('approves and skips ahead to the stage picked in the menu, once confirmed', async () => {
    renderReview(
      gate({
        nextStageId: 'functional-design',
        skipTargets: ['nfr-design', 'code-generation'],
      }),
    );
    await openApproveMenu();
    expect(
      await screen.findByRole('menuitem', { name: 'Approve and skip ahead to NFR Design…' }),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Approve and skip ahead to Code Generation…' }),
    );

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Approve and skip ahead to Code Generation?',
    });
    expect(onAnswer).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and skip ahead' }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve', skipTo: 'code-generation' },
    });
  });

  it('never sends a skip target with a plain approval', async () => {
    renderReview(gate({ skipTargets: ['code-generation'] }));
    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve' },
    });
  });

  const reshapeGate = (over: Partial<IntentGate> = {}) =>
    gate({ recomposeTargets: ['user-stories', 'nfr-requirements', 'nfr-design'], ...over });
  const openReshape = async () => {
    await openApproveMenu();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Approve and reshape upcoming stages…' }),
    );
    return screen.findByRole('alertdialog', { name: 'Approve and reshape upcoming stages?' });
  };

  it('leaves the chosen upcoming stages out with the approval, in the order of the plan', async () => {
    renderReview(reshapeGate());
    // Not a control of its own on the page: one step away, in the approve menu.
    expect(screen.queryByText(/reshape/i)).not.toBeInTheDocument();

    const dialog = await openReshape();
    expect(dialog).toHaveTextContent('later stages treat their outputs as absent');
    expect(dialog).toHaveTextContent('brought back later by rewinding to it');
    // Nothing is preselected, and nothing can be sent until a stage is chosen.
    for (const box of within(dialog).getAllByRole('checkbox')) expect(box).not.toBeChecked();
    expect(within(dialog).getByRole('button', { name: 'Approve and skip stages' })).toBeDisabled();

    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'NFR Design' }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'User Stories' }));
    expect(onAnswer).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Approve and skip 2 stages' }),
    );

    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve', recompose: { skip: ['user-stories', 'nfr-design'] } },
    });
    expect(onDecided).toHaveBeenCalled();
  });

  it('sends the feedback along with a reshaped approval', async () => {
    renderReview(reshapeGate());
    await userEvent.type(feedbackField(), 'No stories needed for this fix');
    const dialog = await openReshape();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'User Stories' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Approve and skip 1 stage' }));

    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: {
        decision: 'approve',
        feedback: 'No stories needed for this fix',
        recompose: { skip: ['user-stories'] },
      },
    });
  });

  it('forgets a selection that was dismissed: a plain approval drops no stage', async () => {
    renderReview(reshapeGate());
    const dialog = await openReshape();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'User Stories' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep reviewing' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onAnswer).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'More ways to approve' })).toHaveFocus();

    // Opened again, the dialog starts empty.
    const reopened = await openReshape();
    expect(within(reopened).getByRole('checkbox', { name: 'User Stories' })).not.toBeChecked();
    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByRole('button', { name: 'Approve stage' }));
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve' },
    });
  });

  it('offers no reshape when the engine lists no stage for it', () => {
    renderReview(gate({ recomposeTargets: null }));
    expect(screen.queryByRole('button', { name: 'More ways to approve' })).toBeNull();
  });

  it('offers no reshape while a blocking finding withholds the approval', () => {
    renderReview(
      reshapeGate({
        options: ['request-changes', 'override-and-approve'],
        findings: [
          { code: 'F1', title: 'Unsourced claim', severity: 'blocking', overridable: true },
        ],
      }),
    );
    expect(screen.queryByRole('button', { name: /reshape/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More ways to approve' })).toBeNull();
  });

  const blockedGate = (over: Partial<IntentGate> = {}) =>
    gate({
      // A block is open: the engine withholds plain approve.
      options: ['request-changes', 'override-and-approve'],
      findings: [
        { code: 'F1', title: 'Unsourced claim', severity: 'blocking', overridable: true },
        { code: 'F2', title: 'Missing NFR', severity: 'blocking', overridable: true },
      ],
      ...over,
    });

  it('names the blocking findings waived in the override dialog and records the reason', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    renderReview(blockedGate());
    // No plain approve, and the page says why.
    expect(screen.queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
    expect(
      screen.getByText(/Approving is not offered while a blocking finding is open/),
    ).toHaveTextContent('or accept it on the record.');

    await userEvent.click(
      screen.getByRole('button', { name: 'Accept 2 blocking findings and approve…' }),
    );
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Accept 2 blocking findings and approve?',
    });
    expect(dialog).toHaveTextContent('Your name and the finding codes are recorded');
    expect(dialog).toHaveTextContent('Unsourced claim');
    expect(dialog).toHaveTextContent('Missing NFR');
    // The waiver says why, not just who: no reason, no approval.
    const action = within(dialog).getByRole('button', { name: 'Accept and approve' });
    expect(action).toBeDisabled();
    await userEvent.type(
      within(dialog).getByLabelText(/Why are you accepting/),
      'Sourced in ADR-7',
    );
    expect(action).toBeEnabled();
    expect(onAnswer).not.toHaveBeenCalled();

    await userEvent.click(action);
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'override-and-approve', reason: 'Sourced in ADR-7' },
    });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('points a member to a space owner for the override', () => {
    permissions.role = 'member';
    renderReview(blockedGate());
    expect(screen.queryByRole('button', { name: /blocking findings and approve/ })).toBeNull();
    expect(
      screen.getByText(/Approving is not offered while a blocking finding is open/),
    ).toHaveTextContent('or ask a space owner to accept it on the record.');
  });
});

describe('StageReview — checks', () => {
  it('says in one line that nothing was flagged, and keeps the passed report folded', async () => {
    renderReview(
      gate(),
      detail({
        sensorRuns: [
          run({ detail: { verdict: 'READY', findings: 'Looks complete.' } }),
        ] as IntentDetail['sensorRuns'],
      }),
    );
    expect(headline()).toHaveTextContent(
      'The reviewer agent found this stage ready, and nothing else was flagged.',
    );
    expect(headline()).toHaveAttribute('data-tone', 'success');
    const reviewer = screen.getByTestId('reviewer-check');
    // The page's words, not the recorded values.
    expect(reviewer).toHaveTextContent('Reviewer agent: Ready');
    expect(reviewer).toHaveTextContent('Architecture reviewer');
    expect(reviewer).not.toHaveTextContent('READY');
    expect(reviewer).not.toHaveTextContent('reviewer:');
    expect(screen.queryByText('Looks complete.')).not.toBeInTheDocument();
    await userEvent.click(within(reviewer).getByRole('button', { name: "Reviewer's report" }));
    expect(screen.getByText('Looks complete.')).toBeInTheDocument();
  });

  it('opens the report of a reviewer that is not ready, newest run first', async () => {
    renderReview(
      gate(),
      detail({
        sensorRuns: [
          run({
            sensorRunId: 'old',
            timestamp: '2026-01-01T00:00:00Z',
            result: 'FAIL',
            detail: { verdict: 'NOT-READY', findings: 'Round one.' },
          }),
          run({
            sensorRunId: 'new',
            timestamp: '2026-02-01T00:00:00Z',
            result: 'FAIL',
            detail: { verdict: 'NOT-READY', findings: '## Findings\n\nRound two.' },
          }),
        ] as IntentDetail['sensorRuns'],
      }),
    );
    expect(headline()).toHaveTextContent('1 point needs your attention before you decide');
    expect(headline()).toHaveAttribute('data-tone', 'warning');
    // The report's own headings stay below the sections of the page.
    expect(screen.getByRole('heading', { name: 'Findings' }).tagName).toBe('H3');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Checks',
      'What the agent produced',
      'Decision',
    ]);
    expect(screen.getByTestId('reviewer-check')).toHaveTextContent('Reviewer agent: Not ready');
    // What has to change is on the page without a click.
    expect(screen.getByTestId('reviewer-run-new')).toHaveTextContent('Round two.');
    expect(screen.queryByText('Round one.')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Earlier reviews/ }));
    await userEvent.click(
      within(screen.getByTestId('reviewer-run-old')).getByRole('button', { name: /^Not ready/ }),
    );
    expect(screen.getByTestId('reviewer-run-old')).toHaveTextContent('Round one.');
  });

  it('says so when no reviewer agent looked at the stage', () => {
    renderReview(gate());
    expect(headline()).toHaveTextContent(
      'Nothing was flagged for this stage. No reviewer agent reviewed it.',
    );
    expect(headline()).toHaveAttribute('data-tone', 'neutral');
    expect(screen.queryByTestId('reviewer-check')).not.toBeInTheDocument();
  });

  it('lists blocking findings first, each with what to do about it', () => {
    renderReview(
      gate({
        options: ['request-changes', 'override-and-approve'],
        findings: [
          {
            code: 'DISSENT',
            title: 'Maintained dissent',
            severity: 'advisory',
            overridable: false,
            quote: 'The token is deleted first.',
          },
          {
            code: 'COVERAGE',
            title: 'NFR-3 is not covered',
            severity: 'blocking',
            remediation: 'Assign it to a component.',
            overridable: true,
          },
        ],
      }),
      detail({
        sensorRuns: [
          run({ detail: { verdict: 'READY', findings: 'Fine.' } }),
        ] as IntentDetail['sensorRuns'],
      }),
    );
    expect(headline()).toHaveTextContent('2 points need your attention before you decide');
    expect(headline()).toHaveAttribute('data-tone', 'danger');
    const rows = within(screen.getByRole('region', { name: 'Checks' }))
      .getAllByRole('listitem')
      .map((row) => row.textContent ?? '');
    expect(rows[0]).toContain('NFR-3 is not covered');
    expect(rows[0]).toContain('Blocking');
    expect(rows[0]).toContain('Assign it to a component.');
    expect(rows[1]).toContain('Maintained dissent');
    expect(rows[1]).toContain('Advisory');
    // Dissent is quoted verbatim.
    expect(rows[1]).toContain('The token is deleted first.');
    // A reviewer that passed comes after everything that needs a look.
    expect(rows[2]).toContain('Reviewer agent: Ready');
  });

  it('points at a document built from a source that changed afterwards', () => {
    renderReview(
      gate(),
      detail({
        artifacts: [
          artifact({ staleSince: '2026-03-01T00:00:00Z' }),
          // A superseded document is going to be replaced: not a point to check.
          artifact({
            id: 'a2',
            title: 'Old draft',
            staleSince: '2026-03-01T00:00:00Z',
            supersededAt: '2026-03-02T00:00:00Z',
          }),
        ],
      }),
    );
    expect(screen.getByTestId('stale-check')).toHaveTextContent('One document may be out of date');
    expect(screen.getByTestId('stale-check')).toHaveTextContent(
      'Requirements was built from a document that was edited afterwards.',
    );
    expect(headline()).toHaveTextContent('1 point needs your attention');
  });

  // The second round is judged against what the first one asked for.
  it('shows what the previous round asked for', () => {
    const current = gate({ humanTaskId: 'r1', createdAt: '2026-03-02T10:00:00Z' });
    renderReview(
      current,
      detail({
        gates: [
          gate({
            humanTaskId: 'r0',
            status: 'rejected',
            answer: { decision: 'request-changes', feedback: 'Name the owner of NFR-3.' },
            answeredByName: 'Priya',
            answeredAt: '2026-03-02T09:00:00Z',
          }),
          current,
        ],
      }),
    );
    const note = screen.getByTestId('previous-round');
    expect(note).toHaveTextContent('Changes were requested in the previous round');
    expect(note).toHaveTextContent('Priya');
    expect(note).toHaveTextContent('Name the owner of NFR-3.');
  });

  it('shows no such note on a first round', () => {
    renderReview(gate());
    expect(screen.queryByTestId('previous-round')).not.toBeInTheDocument();
  });
});

describe('StageReview — findings for other units', () => {
  const withRuns = (sensorRuns: IntentSensorRun[]): IntentDetail =>
    detail({ sensorRuns: sensorRuns as IntentDetail['sensorRuns'] });

  // The timeline event is cut at 4000 characters; the review is where the human
  // reads the whole report, so it must render past that bound, without a click.
  it('renders a report longer than 4000 characters in full on a READY verdict', () => {
    const tail = 'END-OF-CROSS-UNIT-REPORT';
    const report = `The billing unit owns the shared invoice schema. ${'x'.repeat(4500)} ${tail}`;
    expect(report.length).toBeGreaterThan(4000);
    renderReview(
      gate(),
      withRuns([
        run({
          sensorRunId: 'sr-ready',
          result: 'PASS',
          detail: { verdict: 'READY', findings: 'Lane is fine.', crossUnitFindings: report },
        }),
      ]),
    );

    expect(screen.getByTestId('cross-unit-check')).toHaveTextContent('Findings for other units');
    const section = screen.getByTestId('cross-unit-run-sr-ready');
    expect(section.textContent).toContain(tail);
    expect(section.textContent).toContain('x'.repeat(4500));
    expect(screen.getByText(/not counted towards the\s+verdict/)).toBeInTheDocument();
    // They do not turn a ready verdict into a problem, but they are a point to look at.
    expect(headline()).toHaveTextContent('1 point needs your attention');
  });

  it("keeps the findings out of the reviewer's report and lists runs newest first", () => {
    renderReview(
      gate(),
      withRuns([
        run({
          sensorRunId: 'old',
          timestamp: '2026-01-01T00:00:00Z',
          detail: { verdict: 'READY', findings: 'Round one.', crossUnitFindings: 'Older note.' },
        }),
        run({
          sensorRunId: 'new',
          timestamp: '2026-02-01T00:00:00Z',
          result: 'FAIL',
          detail: {
            verdict: 'NOT-READY',
            findings: 'Round two.',
            crossUnitFindings: 'Newer note.',
          },
        }),
      ]),
    );

    const ids = screen
      .getAllByTestId(/^cross-unit-run-/)
      .map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual(['cross-unit-run-new', 'cross-unit-run-old']);
    // The author-facing findings are in the report, the other units' are not.
    const verdictRun = screen.getByTestId('reviewer-run-new');
    expect(verdictRun.textContent).toContain('Round two.');
    expect(verdictRun.textContent).not.toContain('Newer note.');
  });

  it('shows no row when no run recorded findings for other units', () => {
    renderReview(
      gate(),
      withRuns([
        run({ detail: { verdict: 'READY', findings: 'Lane is fine.', crossUnitFindings: '  ' } }),
      ]),
    );
    expect(screen.queryByTestId('cross-unit-check')).toBeNull();
  });
});

describe('StageReview — what the agent produced', () => {
  const item = (over: Partial<IntentGraphNode>): IntentGraphNode =>
    ({ id: 'n1', type: 'Requirement', label: 'MFA is required', ...over }) as IntentGraphNode;

  it('lists every document with its summary, also one that has none', () => {
    renderReview(
      gate(),
      detail({
        artifacts: [
          artifact({
            summaryGist: 'Captures login requirements.',
            summaryClaims: ['Users must authenticate with MFA.', 'Lockout rules are defined.'],
          }),
          artifact({ id: 'a2', title: 'Glossary', artifactType: 'glossary' }),
          // Another stage's document is not this review's.
          artifact({ id: 'a3', title: 'Elsewhere', createdByStageInstanceId: 'si-2' }),
        ],
      }),
    );
    expect(screen.getByText('2 documents')).toBeInTheDocument();
    const summarized = screen.getByTestId('review-document-a1');
    expect(summarized).toHaveTextContent('Captures login requirements.');
    expect(summarized).toHaveTextContent('Users must authenticate with MFA.');
    expect(summarized).toHaveTextContent('Lockout rules are defined.');
    // Left out of the old "at a glance" list, so it could be approved unseen.
    expect(screen.getByTestId('review-document-a2')).toHaveTextContent(
      'No summary is available for this document. Open it to read it.',
    );
    expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();
  });

  it('names the type of a document only where the title does not already say it', () => {
    renderReview(
      gate(),
      detail({
        artifacts: [
          artifact({ artifactType: 'requirements-analysis', title: 'Requirements Analysis' }),
          artifact({ id: 'a2', artifactType: 'component-methods', title: 'Vault operations' }),
        ],
      }),
    );
    expect(screen.getByTestId('review-document-a1')).toHaveTextContent(/^Requirements Analysis/);
    expect(screen.getByTestId('review-document-a1')).not.toHaveTextContent('Requirements analysis');
    expect(screen.getByTestId('review-document-a2')).toHaveTextContent('Component methods');
  });

  const questionsFile = (over: Record<string, unknown> = {}) =>
    artifact({
      id: 'q1',
      artifactType: 'requirements-analysis-questions',
      title: 'Requirements analysis questions',
      summaryGist: 'Asks whether sign-in needs a second factor.',
      ...over,
    });

  it('folds the questions file of the stage away from the documents to review', async () => {
    renderReview(gate(), detail({ artifacts: [artifact(), questionsFile()] }));

    // People answered those questions: it is not counted as work to check.
    expect(screen.getByText('1 document')).toBeInTheDocument();
    const trigger = screen.getByRole('button', { name: /Questions and answers \(1\)/ });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('review-document-q1')).not.toBeInTheDocument();
    expect(screen.queryByText('Asks whether sign-in needs a second factor.')).toBeNull();

    // Still one click away, and readable in full like any document.
    await userEvent.click(trigger);
    const entry = within(screen.getByTestId('review-questions')).getByTestId('review-document-q1');
    expect(entry).toHaveTextContent('Asks whether sign-in needs a second factor.');
    await userEvent.click(
      within(entry).getByRole('button', { name: 'Open Requirements analysis questions' }),
    );
    expect(intent.openArtifactPreview).toHaveBeenCalledWith('q1');
  });

  it('keeps the questions file folded when it is all the stage produced', () => {
    renderReview(gate(), detail({ artifacts: [questionsFile()] }));
    expect(screen.queryByText('Nothing to review')).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ documents?$/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Questions and answers/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('says in the folded header that a questions file may be out of date', () => {
    renderReview(
      gate(),
      detail({ artifacts: [artifact(), questionsFile({ staleSince: '2026-03-02T00:00:00Z' })] }),
    );
    // The check names it; the header says where it is without unfolding.
    expect(screen.getByTestId('stale-check')).toHaveTextContent('Requirements analysis questions');
    expect(screen.getByText('1 may be out of date')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Questions and answers/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('opens a document beside the review, where it is read in full', async () => {
    intent.previewArtifactId = 'a2';
    renderReview(
      gate(),
      detail({ artifacts: [artifact(), artifact({ id: 'a2', title: 'Glossary' })] }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Open Requirements' }));
    expect(intent.openArtifactPreview).toHaveBeenCalledWith('a1');
    // The document already showing is marked.
    expect(screen.getByRole('button', { name: 'Open Glossary' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Open Requirements' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('marks a document a rewind superseded', () => {
    renderReview(
      gate(),
      detail({ artifacts: [artifact({ supersededAt: '2026-03-02T00:00:00Z' })] }),
    );
    expect(screen.getByTestId('review-document-a1')).toHaveTextContent('Superseded');
  });

  it('keeps the identified items one click away, grouped by kind', async () => {
    graph.itemsByArtifact = new Map([
      [
        'a1',
        [
          item({ id: 'd1', type: 'Decision', label: 'Tokens, not card numbers' }),
          item({ id: 'r1' }),
          item({ id: 'r2', label: 'Lockout after five attempts' }),
          // A slug-only view of a story: not an item to review.
          item({ id: 's1', type: 'StoryMapEntry', label: 'story-map-entry' }),
        ],
      ],
    ]);
    renderReview(gate(), detail({ artifacts: [artifact()] }));
    expect(screen.getByText('1 document · 3 identified items')).toBeInTheDocument();
    const trigger = screen.getByRole('button', { name: /Identified items/ });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('2 requirements · 1 decision')).toBeInTheDocument();
    expect(screen.queryByText('MFA is required')).not.toBeInTheDocument();

    await userEvent.click(trigger);
    expect(screen.getByText('MFA is required')).toBeInTheDocument();
    expect(screen.getByText('Tokens, not card numbers')).toBeInTheDocument();
    expect(screen.queryByText('story-map-entry')).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('Lockout after five attempts'));
    expect(intent.openItemPreview).toHaveBeenCalledWith('r2');
  });

  it('says a review has nothing to show and demotes Approve to an outline button', async () => {
    renderReview(gate());
    expect(screen.getByText('Nothing to review')).toBeInTheDocument();
    expect(
      screen.getByText('No documents or extracted items to review for Requirements Analysis.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Identified items/ })).not.toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve stage' });
    expect(approve).toHaveClass('border-input');
    expect(approve).not.toHaveClass('bg-primary');
    // Still available: the action is demoted, not removed.
    await userEvent.click(approve);
    expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
      status: 'approved',
      answer: { decision: 'approve' },
    });
  });
});
