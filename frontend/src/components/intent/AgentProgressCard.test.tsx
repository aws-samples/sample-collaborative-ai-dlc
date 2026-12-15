import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test/query';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({
  focusOutput: vi.fn(),
  ensureOutputs: vi.fn(),
  useVisibleOutputPanes: vi.fn(),
  rawNames: false,
  events: [] as { type: string; stageInstanceId: string | null; summary: string }[],
  outputs: true,
  // What the intent is beside running: `{ engine: 'native' }` for a native one.
  intent: {} as Record<string, unknown>,
  // What the agent of the run printed without a stage.
  runOutput: [] as Record<string, unknown>[],
}));

vi.mock('@/contexts/IntentContext', () => ({
  INTENT_OUTPUT_KEY: 'intent',
  useVisibleOutputPanes: mocks.useVisibleOutputPanes,
  useIntent: () => ({
    detail: {
      intent: { id: 'i1', status: 'RUNNING', pendingHumanTaskId: null, ...mocks.intent },
      events: mocks.events,
    },
    stageRows: [
      {
        stageId: 'requirements-analysis',
        stageInstanceId: 'si-1',
        state: 'RUNNING',
        phase: 'inception',
        startedAt: '2026-07-18T10:00:00Z',
      },
    ],
    stageNameOf: (key: string) =>
      key === 'si-1' ? (mocks.rawNames ? 'requirements-analysis' : 'Requirements Analysis') : key,
    phaseNameOf: (phase: string) => phase,
    gates: [],
    outputRows: new Map<string, Record<string, unknown>[]>(
      mocks.outputs
        ? [
            ['intent', mocks.runOutput],
            [
              'si-1',
              [
                {
                  seq: 1,
                  stageInstanceId: 'si-1',
                  kind: 'stdout',
                  content: '> Drafting the requirements document now.\n',
                  timestamp: '2026-07-18T10:00:01Z',
                  display: {
                    type: 'message',
                    summary: '> Drafting the requirements document now.',
                  },
                },
                {
                  seq: 2,
                  stageInstanceId: 'si-1',
                  kind: 'stdout',
                  content:
                    'Running tool get_artifact with the param\n ... { "id": "intent-statement", "mode": "full" }\n',
                  timestamp: '2026-07-18T10:00:02Z',
                },
                {
                  seq: 3,
                  stageInstanceId: 'si-1',
                  kind: 'stdout',
                  content: ': "label": "No enforcement - trust the developer",\n',
                  timestamp: '2026-07-18T10:00:03Z',
                },
              ],
            ],
          ]
        : [],
    ),
    outputVersion: 1,
    ensureOutputs: mocks.ensureOutputs,
    focusOutput: mocks.focusOutput,
    rewindIntent: vi.fn(),
  }),
}));

vi.mock('@/components/intent/WaitingCard', () => ({ WaitingCard: () => <div /> }));

import { AgentProgressCard } from './AgentProgressCard';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rawNames = false;
  mocks.events = [];
  mocks.outputs = true;
  mocks.intent = {};
  mocks.runOutput = [];
});

describe('AgentProgressCard', () => {
  it('shows the latest readable progress line, never raw tool JSON', () => {
    render(<AgentProgressCard />);
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('Requirements Analysis')).toBeInTheDocument();
    expect(screen.getByText('Drafting the requirements document now.')).toBeInTheDocument();
    expect(screen.queryByText(/"mode": "full"/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No enforcement/)).not.toBeInTheDocument();
    expect(document.querySelector('pre')).toBeNull();
    expect(mocks.useVisibleOutputPanes).toHaveBeenCalledWith(['si-1']);
  });

  it('names the running stage, never its slug, in the title and the status line', () => {
    mocks.rawNames = true;
    mocks.outputs = false;
    mocks.events = [
      {
        type: 'v2.stage.running',
        stageInstanceId: 'si-1',
        summary: 'Stage requirements-analysis running',
      },
    ];
    render(<AgentProgressCard />);
    expect(screen.getByText('Requirements Analysis')).toBeInTheDocument();
    expect(screen.getByText('Stage Requirements Analysis running')).toBeInTheDocument();
    expect(screen.queryByText(/requirements-analysis/)).not.toBeInTheDocument();
  });

  it('opens the pane of the running stage of a platform intent', async () => {
    render(<AgentProgressCard />);
    await userEvent.click(screen.getByRole('button', { name: 'View live output' }));
    expect(mocks.focusOutput).toHaveBeenCalledWith('si-1');
  });

  // A stage row of a native intent holds no output: its agent prints into the
  // one pane of the run, whatever stage runs.
  describe('for a native intent with a stage that runs', () => {
    const printed = {
      seq: 1,
      stageInstanceId: null,
      kind: 'stdout',
      content: 'Reading the repository\n',
      timestamp: '2026-07-18T10:00:01Z',
      display: { type: 'note', title: 'Reading the repository' },
    };

    it('names the stage and quotes the last line of the run, not of a pane of the stage', () => {
      mocks.intent = { engine: 'native' };
      mocks.runOutput = [printed];
      render(<AgentProgressCard />);

      expect(screen.getByText('Running')).toBeInTheDocument();
      expect(screen.getByText('Requirements Analysis')).toBeInTheDocument();
      expect(screen.getByText('Reading the repository')).toBeInTheDocument();
      // What stands in the pane of the stage instance is not its output.
      expect(screen.queryByText('Drafting the requirements document now.')).toBeNull();
      expect(mocks.useVisibleOutputPanes).toHaveBeenCalledWith(['intent']);
    });

    it('says that the agent starts while the run has printed nothing', () => {
      mocks.intent = { engine: 'native' };
      render(<AgentProgressCard />);

      expect(screen.getByText('Starting the agent…')).toBeInTheDocument();
      expect(screen.queryByText('Drafting the requirements document now.')).toBeNull();
    });

    it('opens the pane of the run', async () => {
      mocks.intent = { engine: 'native' };
      render(<AgentProgressCard />);

      await userEvent.click(screen.getByRole('button', { name: 'View live output' }));

      expect(mocks.focusOutput).toHaveBeenCalledWith(null);
      expect(mocks.focusOutput).not.toHaveBeenCalledWith('si-1');
    });
  });
});
