import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@/test/query';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { Intent, IntentDetail, IntentGate, IntentStage, IntentUnit } from '@/services/intents';
import {
  IntentOutcomeCallout,
  openDecisions,
  type IntentOutcomeCalloutProps,
} from './IntentOutcomeCallout';

// Fixtures: one
// waiting gate, two gates of 108/136 days, a run hung RUNNING since July,
// a SUCCEEDED run with PR #57, a FAILED not_implemented run, a CANCELLED run with
// two integrated units. The clock is fixed to 21 Nov 2026 15:00 UTC.
const NOW = new Date('2026-11-21T15:00:00Z');
const daysAgo = (days: number, hours = 0) =>
  new Date(NOW.getTime() - days * 86_400_000 - hours * 3_600_000).toISOString();
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function makeIntent(overrides: Partial<Intent> = {}): Intent {
  return {
    id: 'c9376317-0000-4000-8000-000000000001',
    executionId: 'exec-1',
    projectId: 'retail-v2',
    title: 'Add a low-stock warning badge',
    prompt: 'Add a low-stock warning badge to the catalog.',
    status: 'RUNNING',
    branch: 'aidlc/low-stock-badge',
    baseBranch: 'main',
    baseBranches: null,
    repos: ['acme/retail-store-catalog'],
    gitProvider: 'github',
    workflowId: 'wf-1',
    workflowVersion: 3,
    scope: 'express',
    currentPhase: 'inception',
    currentStage: 'intent-capture',
    pendingHumanTaskId: null,
    failureReason: null,
    failure: null,
    cliModels: null,
    environment: null,
    parkReleaseSeconds: null,
    source: null,
    createdAt: daysAgo(130),
    updatedAt: daysAgo(122),
    completedAt: null,
    ...overrides,
  };
}

function makeStage(overrides: Partial<IntentStage> = {}): IntentStage {
  return {
    stageInstanceId: `si-${overrides.stageId ?? 'stage'}`,
    stageId: 'intent-capture',
    phase: 'inception',
    state: 'RUNNING',
    attempt: 1,
    cli: 'codex',
    runtimeError: null,
    startedAt: daysAgo(122),
    completedAt: null,
    updatedAt: daysAgo(122),
    ...overrides,
  };
}

function makeGate(overrides: Partial<IntentGate> = {}): IntentGate {
  return {
    humanTaskId: 'q-1',
    stageInstanceId: 'si-feasibility',
    kind: 'question',
    status: 'pending',
    prompt: null,
    options: null,
    questions: JSON.stringify([{ text: 'Which LLM router should the cart use?' }]),
    answer: null,
    answeredBy: null,
    answeredAt: null,
    createdAt: daysAgo(108, 12),
    ...overrides,
  };
}

function makeDetail(overrides: Partial<IntentDetail> = {}): IntentDetail {
  return {
    intent: makeIntent(),
    stages: [],
    events: [],
    gates: [],
    steering: [],
    metrics: [],
    outputs: [],
    sensorRuns: [],
    artifacts: [],
    ...overrides,
  };
}

const unit = (slug: string, state: IntentUnit['state']): IntentUnit => ({
  slug,
  dependsOn: [],
  state,
  batchIndex: 0,
  branch: `aidlc/cart-badge/${slug}`,
  startedAt: daysAgo(40),
  mergedAt: state === 'MERGED' ? daysAgo(39) : null,
  failureReason: null,
  blockedOn: null,
  updatedAt: daysAgo(39),
});

// One question gate waiting for 108 days.
const I1_WAITING = makeDetail({
  intent: makeIntent({
    status: 'WAITING',
    title: 'Cart quantity stepper',
    currentStage: 'feasibility',
    pendingHumanTaskId: 'q-1',
    updatedAt: daysAgo(108, 12),
  }),
  stages: [
    makeStage({ stageId: 'intent-capture', state: 'SUCCEEDED', completedAt: daysAgo(109) }),
    makeStage({
      stageId: 'feasibility',
      state: 'WAITING_FOR_HUMAN',
      parkedAt: daysAgo(108, 12),
      pendingHumanTaskId: 'q-1',
    }),
  ],
  gates: [makeGate()],
});

// Two gates on two stages, 108 and 136 days old.
const I3_TWO_GATES = makeDetail({
  intent: makeIntent({
    status: 'WAITING',
    title: 'LLM router',
    currentStage: 'feasibility',
    pendingHumanTaskId: 'q-1',
    updatedAt: daysAgo(108, 12),
  }),
  stages: [
    makeStage({
      stageId: 'scope-definition',
      state: 'WAITING_FOR_HUMAN',
      parkedAt: daysAgo(136, 10),
    }),
    makeStage({ stageId: 'feasibility', state: 'WAITING_FOR_HUMAN', parkedAt: daysAgo(108, 12) }),
  ],
  gates: [
    makeGate(),
    makeGate({
      humanTaskId: 'q-2',
      stageInstanceId: 'si-scope-definition',
      kind: 'validation',
      questions: null,
      createdAt: daysAgo(136, 10),
    }),
  ],
});

// RUNNING with the last event on 22 July (4 months).
const I5_STALLED = makeDetail({
  intent: makeIntent({ status: 'RUNNING', updatedAt: '2026-07-22T09:12:00Z' }),
  stages: [makeStage({ state: 'RUNNING', updatedAt: '2026-07-22T09:12:00Z' })],
  events: [
    {
      eventId: 'e-1',
      type: 'stage_started',
      stageInstanceId: 'si-intent-capture',
      actor: null,
      summary: 'intent-capture started',
      timestamp: '2026-07-22T09:12:00Z',
    },
  ],
});

// RUNNING-healthy fixture: last activity 3 minutes ago.
const RUNNING_HEALTHY = makeDetail({
  intent: makeIntent({
    status: 'RUNNING',
    currentStage: 'reverse-engineering',
    updatedAt: minutesAgo(3),
    createdAt: minutesAgo(20),
  }),
  stages: [
    makeStage({ stageId: 'reverse-engineering', state: 'RUNNING', updatedAt: minutesAgo(3) }),
  ],
});

// SUCCEEDED, one PR, 2 h 14 min wall clock, 7 documents.
const I6_SUCCEEDED = makeDetail({
  intent: makeIntent({
    status: 'SUCCEEDED',
    title: 'cf2-v2618-express',
    branch: 'aidlc/cf2-v2618-express',
    currentStage: null,
    createdAt: '2026-11-19T10:00:00Z',
    orchestratorStartedAt: '2026-11-19T10:01:00Z',
    completedAt: '2026-11-19T12:15:00Z',
    updatedAt: '2026-11-19T12:15:00Z',
  }),
  artifacts: Array.from({ length: 7 }, (_, i) => ({
    id: `a-${i}`,
    artifactType: 'document',
    title: `Document ${i + 1}`,
    createdByExecutionId: 'exec-1',
    createdByStageInstanceId: null,
    createdAt: '2026-11-19T11:00:00Z',
  })),
  pullRequests: [
    {
      id: 'pr-1',
      repository: 'acme/retail-store-cart',
      prUrl: 'https://github.com/acme/retail-store-cart/pull/57',
      prNumber: '57',
      branch: 'aidlc/cf2-v2618-express',
      baseBranch: 'main',
      createdAt: '2026-11-19T12:14:00Z',
    },
  ],
});

// FAILED in reverse-engineering with the legacy failureReason string.
const I8_FAILED = makeDetail({
  intent: makeIntent({
    status: 'FAILED',
    title: 'cf2-express',
    currentStage: 'reverse-engineering',
    failureReason: 'stage_failed: reverse-engineering: not_implemented: mode pipeline',
    failure: null,
    updatedAt: daysAgo(2),
  }),
  stages: [
    makeStage({ stageId: 'state-init', state: 'SUCCEEDED', completedAt: daysAgo(2, 1) }),
    makeStage({
      stageId: 'reverse-engineering',
      state: 'FAILED',
      runtimeError: 'not_implemented: mode pipeline',
      completedAt: daysAgo(2),
    }),
  ],
});

// CANCELLED after two units were integrated.
const I4_CANCELLED = makeDetail({
  intent: makeIntent({
    status: 'CANCELLED',
    title: 'Cart badge',
    branch: 'aidlc/cart-badge',
    completedAt: daysAgo(38),
  }),
  units: [unit('badge-ui', 'MERGED'), unit('badge-api', 'MERGED'), unit('badge-docs', 'BLOCKED')],
  unitCompletion: {
    state: 'aborted',
    total: 3,
    integrated: 2,
    skipped: 0,
    unresolved: [{ sectionIndex: 0, slug: 'badge-docs', state: 'BLOCKED' }],
    legacyPartial: false,
  },
});

function renderCallout(props: Partial<IntentOutcomeCalloutProps> & { detail: IntentDetail }) {
  return render(
    <MemoryRouter>
      <IntentOutcomeCallout now={NOW} links={{}} {...props} />
    </MemoryRouter>,
  );
}

const status = () => {
  const callout = screen.getAllByRole('status').find((node) => node.hasAttribute('data-outcome'));
  if (!callout) throw new Error('IntentOutcomeCallout did not render');
  return callout;
};

// Two gates as the API serves them: one pending gate (108 days) and a second
// stage still WAITING_FOR_HUMAN since 136 days whose gate was answered but
// never resumed. Both rows are yellow in the stage list.
const I3_ORPHAN_STAGE = makeDetail({
  intent: I3_TWO_GATES.intent,
  stages: I3_TWO_GATES.stages,
  gates: [
    makeGate(),
    makeGate({
      humanTaskId: 'q-2',
      stageInstanceId: 'si-scope-definition',
      status: 'answered',
      answeredAt: daysAgo(136, 9),
      createdAt: daysAgo(136, 10),
    }),
  ],
});

// One line and at most one action: every test checks the title and that the
// callout never grows a list, a fact row or a second button.
const actionCount = () =>
  within(status()).queryAllByRole('button').length + within(status()).queryAllByRole('link').length;

describe('IntentOutcomeCallout — WAITING', () => {
  it.each([1, 7])(
    'offers one Answer action for a group of %i questions without a misleading count',
    async (count) => {
      const onAnswer = vi.fn();
      const questions = Array.from({ length: count }, () => ({
        text: 'Which LLM router should the cart use?',
      }));
      renderCallout({
        detail: { ...I1_WAITING, gates: [makeGate({ questions: JSON.stringify(questions) })] },
        onAnswer,
      });
      expect(status()).toHaveTextContent('Questions need your answers');
      // The header pill carries the age; the callout never repeats it.
      expect(status()).not.toHaveTextContent(/108 days/);
      expect(screen.queryByRole('list')).toBeNull();
      const answer = screen.getByRole('button', { name: /^Answer/ });
      expect(answer).toHaveAccessibleName('Answer: Which LLM router should the cart use?');
      expect(actionCount()).toBe(1);
      await userEvent.click(answer);
      expect(onAnswer).toHaveBeenCalledWith('q-1');
    },
  );

  it('counts two decisions and opens the oldest one through its link, no ages, no rows', () => {
    renderCallout({
      detail: I3_TWO_GATES,
      links: { gate: (gate) => `/review/${gate.humanTaskId}` },
    });
    expect(status()).toHaveTextContent('2 decisions need your answer');
    expect(status()).not.toHaveTextContent(/days|Scope Definition|Feasibility/);
    // Oldest first: the 136-day validation gate.
    expect(screen.getByRole('link', { name: 'Review: Scope Definition' })).toHaveAttribute(
      'href',
      '/review/q-2',
    );
    expect(actionCount()).toBe(1);
    expect(status().textContent).not.toMatch(/si-scope-definition|q-1|q-2/);
  });

  it('a stage still parked next to an open question is not a second decision', () => {
    renderCallout({
      detail: I3_ORPHAN_STAGE,
      links: { details: '/space/llm/intent/675', gate: () => '/review' },
    });
    expect(status()).toHaveTextContent('Questions need your answers');
    expect(status()).not.toHaveTextContent(/stages|Parked/);
    expect(screen.getByRole('link', { name: /^Answer/ })).toHaveAttribute('href', '/review');
    expect(screen.queryByRole('link', { name: /View activity/ })).toBeNull();
    expect(actionCount()).toBe(1);
  });

  it('a stage parked with nothing to answer says so and points at the activity', () => {
    renderCallout({
      detail: makeDetail({
        intent: I3_TWO_GATES.intent,
        stages: I3_TWO_GATES.stages,
        gates: [makeGate({ status: 'superseded' })],
      }),
      links: { details: '/space/llm/intent/675' },
    });
    expect(status()).toHaveTextContent('Parked at Scope Definition — nothing to answer');
    expect(screen.getByRole('link', { name: 'View activity' })).toHaveAttribute(
      'href',
      '/space/llm/intent/675',
    );
    expect(actionCount()).toBe(1);
  });

  it('openDecisions: pending gates oldest first; parked stages only when no gate is open', () => {
    const decisions = openDecisions(I3_ORPHAN_STAGE);
    expect(decisions.map((d) => d.kind)).toEqual(['gate']);
    expect(decisions[0].since).toBe(daysAgo(108, 12));
    expect(openDecisions(I3_TWO_GATES).map((d) => d.since)).toEqual([
      daysAgo(136, 10),
      daysAgo(108, 12),
    ]);
    expect(openDecisions(I1_WAITING)).toHaveLength(1);
    const parked = openDecisions({ stages: I3_TWO_GATES.stages, gates: [] });
    expect(parked.map((d) => d.kind)).toEqual(['stage', 'stage']);
    expect(parked[0].since).toBe(daysAgo(136, 10));
  });

  it('does not speculate about expiry: no "may not resume" without a backend signal', () => {
    renderCallout({ detail: I3_TWO_GATES });
    expect(status()).not.toHaveTextContent(/may not resume|expired|will fail/i);
  });

  it('resumeRequired: says the answer was saved and offers Resume when provided', async () => {
    const onClick = vi.fn();
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({
          status: 'WAITING',
          resumeRequired: { humanTaskId: 'q-1', answeredAt: daysAgo(1) },
        }),
        gates: [makeGate({ status: 'answered', resumeAvailable: true, answeredAt: daysAgo(1) })],
      }),
      actions: { resume: { onClick } },
    });
    expect(status()).toHaveTextContent('Your answer was saved but the run did not continue');
    await userEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(actionCount()).toBe(1);
  });

  it.each([false, true])(
    "keeps the other lane's answerable question ahead of Resume (disabled: %s)",
    async (disabled) => {
      const resume = vi.fn();
      const onAnswer = vi.fn();
      renderCallout({
        detail: makeDetail({
          intent: makeIntent({
            status: 'WAITING',
            pendingHumanTaskId: 'q-2',
            resumeRequired: { humanTaskId: 'q-1', answeredAt: daysAgo(1) },
          }),
          stages: [
            makeStage({ stageId: 'build-unit', unitSlug: 'badge-ui', stageInstanceId: 'si-ui' }),
            makeStage({
              stageId: 'build-unit',
              unitSlug: 'badge-api',
              stageInstanceId: 'si-api',
              state: 'WAITING_FOR_HUMAN',
            }),
          ],
          gates: [
            makeGate({
              humanTaskId: 'q-1',
              stageInstanceId: 'si-ui',
              unitSlug: 'badge-ui',
              status: 'answered',
              resumeAvailable: true,
              answeredAt: daysAgo(1),
            }),
            makeGate({
              humanTaskId: 'q-2',
              stageInstanceId: 'si-api',
              unitSlug: 'badge-api',
              questions: JSON.stringify([{ text: 'Which API version?' }]),
              createdAt: daysAgo(2),
            }),
          ],
        }),
        actions: { resume: { onClick: resume, disabled } },
        onAnswer,
      });
      expect(status()).toHaveTextContent(
        'Questions need your answers · a saved answer did not continue',
      );
      await userEvent.click(screen.getByRole('button', { name: 'Answer: Which API version?' }));
      expect(onAnswer).toHaveBeenCalledWith('q-2');
      expect(resume).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Resume run' })).toBeNull();
      expect(actionCount()).toBe(1);
    },
  );

  it.each([false, true])(
    'offers recovery before a read-only question only when Resume is available (disabled: %s)',
    async (disabled) => {
      const resume = vi.fn();
      const onAnswer = vi.fn();
      renderCallout({
        detail: makeDetail({
          intent: I1_WAITING.intent,
          gates: [
            makeGate(),
            makeGate({ humanTaskId: 'q-2', status: 'answered', resumeAvailable: true }),
          ],
        }),
        canAnswer: () => false,
        onAnswer,
        actions: { resume: { onClick: resume, disabled } },
      });
      if (disabled) {
        await userEvent.click(screen.getByRole('button', { name: /^View:/ }));
        expect(onAnswer).toHaveBeenCalledWith('q-1');
        expect(resume).not.toHaveBeenCalled();
      } else {
        await userEvent.click(screen.getByRole('button', { name: 'Resume run' }));
        expect(resume).toHaveBeenCalledTimes(1);
        expect(onAnswer).not.toHaveBeenCalled();
      }
      expect(actionCount()).toBe(1);
    },
  );

  it('WAITING with no pending gate and no resume reads as automatic, not as a human task', () => {
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({
          status: 'WAITING',
          pendingHumanTaskId: null,
          updatedAt: minutesAgo(5),
        }),
      }),
    });
    const callout = status();
    expect(callout).toHaveTextContent('Waiting on the engine — no action needed from you');
    expect(callout).not.toHaveTextContent(/your answer|someone answers/i);
    expect(callout).toHaveAttribute('data-outcome', 'waiting_engine');
    expect(actionCount()).toBe(0);
  });
});

describe('IntentOutcomeCallout — RUNNING', () => {
  it.each([3, 45])(
    "opens a waiting lane's question while its sibling's last activity was %s minutes ago",
    async (lastActivity) => {
      const onAnswer = vi.fn();
      renderCallout({
        detail: makeDetail({
          intent: {
            ...RUNNING_HEALTHY.intent,
            updatedAt: minutesAgo(lastActivity),
          },
          stages: [
            makeStage({
              stageId: 'code-generation',
              unitSlug: 'search',
              updatedAt: minutesAgo(lastActivity),
            }),
            makeStage({
              stageId: 'feasibility',
              unitSlug: 'billing',
              state: 'WAITING_FOR_HUMAN',
            }),
          ],
          gates: [makeGate({ unitSlug: 'billing' })],
        }),
        onAnswer,
      });
      expect(status()).toHaveTextContent('Questions need your answers');
      expect(status()).not.toHaveTextContent(/Working|Stalled/);
      await userEvent.click(screen.getByRole('button', { name: /^Answer:/ }));
      expect(onAnswer).toHaveBeenCalledWith('q-1');
      expect(actionCount()).toBe(1);
    },
  );

  it('offers Resume for an answered lane while another unit keeps running', async () => {
    const resume = vi.fn();
    renderCallout({
      detail: makeDetail({
        intent: RUNNING_HEALTHY.intent,
        stages: [
          ...RUNNING_HEALTHY.stages,
          makeStage({
            stageId: 'feasibility',
            unitSlug: 'billing',
            state: 'WAITING_FOR_HUMAN',
          }),
        ],
        gates: [makeGate({ unitSlug: 'billing', status: 'answered', resumeAvailable: true })],
      }),
      actions: { resume: { onClick: resume } },
    });
    expect(status()).toHaveTextContent('Your answer was saved but the run did not continue');
    await userEvent.click(screen.getByRole('button', { name: 'Resume run' }));
    expect(resume).toHaveBeenCalledTimes(1);
    expect(actionCount()).toBe(1);
  });

  it('healthy: says what it works on and when it was last active, running tone, no action', () => {
    renderCallout({ detail: RUNNING_HEALTHY, links: { details: '/work' } });
    expect(status()).toHaveTextContent('Working on Reverse Engineering · last activity 3 min ago');
    expect(status()).toHaveAttribute('data-outcome', 'running');
    expect(actionCount()).toBe(0);
  });

  it('stalled: warning, coarse age, no pulse, nothing more than the line without a restart', () => {
    renderCallout({ detail: I5_STALLED, links: { details: '/space/retail-v2/intent/c93' } });
    const callout = status();
    expect(callout).toHaveTextContent('Stalled at Intent Capture — no activity for 4 months');
    expect(callout).toHaveAttribute('data-tone', 'warning');
    expect(callout).toHaveAttribute('data-outcome', 'stalled');
    expect(callout.querySelector('[data-pulse]')).toBeNull();
    expect(callout.querySelector('.animate-pulse, .motion-safe\\:animate-pulse')).toBeNull();
    expect(actionCount()).toBe(0);
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
  });

  it('stalled: offers Restart from the current stage only when the callback is provided', async () => {
    const onClick = vi.fn();
    const { rerender } = renderCallout({ detail: I5_STALLED });
    expect(screen.queryByRole('button', { name: /Restart/ })).toBeNull();
    rerender(
      <MemoryRouter>
        <IntentOutcomeCallout
          now={NOW}
          links={{}}
          detail={I5_STALLED}
          actions={{ restartFromStage: { stageId: 'intent-capture', onClick } }}
        />
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Restart from Intent Capture' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Restart from Intent Capture?' });
    expect(dialog).toHaveTextContent(/new run|agents/i);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restart from this stage' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('uses lastActivityAt from the caller over the intent timestamps', () => {
    renderCallout({ detail: I5_STALLED, lastActivityAt: minutesAgo(2) });
    expect(status()).toHaveTextContent('last activity 2 min ago');
    expect(status()).toHaveAttribute('data-outcome', 'running');
  });
});

describe('IntentOutcomeCallout — FAILED', () => {
  it('names the failed stage and the plain reason, never the raw code', () => {
    renderCallout({ detail: I8_FAILED });
    expect(status()).toHaveTextContent(
      'Failed at Reverse Engineering — This stage uses a mode this platform version does not support yet.',
    );
    expect(status()).toHaveAttribute('data-tone', 'danger');
    expect(screen.queryByText('not_implemented', { exact: false })).toBeNull();
    expect(screen.queryByRole('button', { name: /Technical details/ })).toBeNull();
    expect(actionCount()).toBe(0);
  });

  it('one recovery action — the stage restart when allowed, behind a confirmation', async () => {
    const restart = vi.fn();
    const startAgain = vi.fn();
    renderCallout({
      detail: I8_FAILED,
      actions: {
        restartFromStage: { stageId: 'reverse-engineering', onClick: restart },
        startAgain: { onClick: startAgain },
      },
      links: { logs: '/space/retail-v2/intent/56d#output', details: '/space/retail-v2/intent/56d' },
    });
    expect(actionCount()).toBe(1);
    expect(screen.queryByRole('button', { name: 'Restart workflow' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open logs' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Restart from Reverse Engineering' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Restart from Reverse Engineering?',
    });
    expect(dialog).toHaveTextContent(/completed stages are kept/i);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restart from this stage' }));
    expect(restart).toHaveBeenCalledTimes(1);
    expect(startAgain).not.toHaveBeenCalled();
  });

  it('falls back to Restart workflow, then to the logs link, when no stage restart is allowed', () => {
    const { rerender } = renderCallout({
      detail: I8_FAILED,
      actions: { startAgain: { onClick: vi.fn() } },
      links: { logs: '/space/retail-v2/intent/56d#output' },
    });
    expect(screen.getByRole('button', { name: 'Restart workflow' })).toBeInTheDocument();
    expect(actionCount()).toBe(1);
    rerender(
      <MemoryRouter>
        <IntentOutcomeCallout
          now={NOW}
          detail={I8_FAILED}
          links={{ logs: '/space/retail-v2/intent/56d#output' }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Open logs' })).toHaveAttribute(
      'href',
      '/space/retail-v2/intent/56d#output',
    );
    expect(actionCount()).toBe(1);
  });

  it('Restart workflow: Keep run leaves the run untouched and quotes the previous cost', async () => {
    const startAgain = vi.fn();
    renderCallout({
      detail: makeDetail({
        intent: I8_FAILED.intent,
        metrics: [
          {
            metricId: 'm-1',
            stageInstanceId: 'si-reverse-engineering',
            metrics: { tokensInput: 1000, tokensOutput: 200 },
            timestamp: daysAgo(2),
            cost: {
              model: null,
              inputCost: 0.3,
              outputCost: 0.12,
              totalCost: 0.42,
              currency: 'USD',
              priced: true,
              estimated: false,
            },
          },
        ],
      }),
      actions: { startAgain: { onClick: startAgain } },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Restart workflow' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('$0.42');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep run' }));
    expect(startAgain).not.toHaveBeenCalled();
  });

  it('Restart workflow: focus returns to the Restart button when the dialog is dismissed (WCAG 2.4.3)', async () => {
    renderCallout({ detail: I8_FAILED, actions: { startAgain: { onClick: vi.fn() } } });
    const restart = screen.getByRole('button', { name: 'Restart workflow' });
    await userEvent.click(restart);
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep run' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(restart).toHaveFocus());

    await userEvent.click(restart);
    await screen.findByRole('alertdialog');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(restart).toHaveFocus());
  });

  it('shows a pending recovery action as busy', () => {
    renderCallout({
      detail: I8_FAILED,
      actions: {
        restartFromStage: { stageId: 'reverse-engineering', onClick: vi.fn(), pending: true },
      },
    });
    expect(
      screen.getByRole('button', { name: 'Restart from Reverse Engineering' }),
    ).toHaveAttribute('aria-busy', 'true');
  });

  it('prefers the structured failure over the legacy string and names the compiled stage', () => {
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({
          status: 'FAILED',
          currentStage: null,
          failureReason: null,
          failure: { code: 'init_ws_failed', message: 'git clone exited 128' },
        }),
      }),
      stageNameOf: () => null,
    });
    expect(status()).toHaveTextContent(
      'Failed before the first stage — The workspace could not be prepared, for example the repository checkout failed.',
    );
  });
});

describe('IntentOutcomeCallout — SUCCEEDED', () => {
  it('points to the failed repository delivery even when another repository has its PR', async () => {
    const check = vi.fn();
    renderCallout({
      detail: {
        ...I6_SUCCEEDED,
        delivery: {
          status: 'partial',
          repositories: [
            {
              repoId: 'acme/retail-store-cart',
              provider: 'github',
              branch: 'aidlc/cf2-v2618-express',
              baseBranch: 'main',
              status: 'succeeded',
              pr: {
                prUrl: 'https://github.com/acme/retail-store-cart/pull/57',
                prNumber: 57,
                branch: 'aidlc/cf2-v2618-express',
                baseBranch: 'main',
              },
            },
            {
              repoId: 'acme/retail-store-billing',
              provider: 'github',
              branch: 'aidlc/cf2-v2618-express',
              baseBranch: 'main',
              status: 'failed',
              retryable: true,
            },
          ],
        },
      },
      actions: { checkDelivery: { onClick: check } },
    });
    expect(status()).toHaveTextContent('retail-store-billing still needs a pull request');
    expect(status()).toHaveAttribute('data-tone', 'warning');
    expect(screen.queryByRole('link', { name: /^PR #/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Check delivery' }));
    expect(check).toHaveBeenCalledTimes(1);
    expect(actionCount()).toBe(1);
  });

  it('keeps the PR action when the other repository has no changes to deliver', () => {
    renderCallout({
      detail: {
        ...I6_SUCCEEDED,
        delivery: {
          status: 'succeeded',
          repositories: [
            {
              repoId: 'acme/retail-store-billing',
              provider: 'github',
              branch: 'aidlc/cf2-v2618-express',
              baseBranch: 'main',
              status: 'no_change',
            },
          ],
        },
      },
      actions: { checkDelivery: { onClick: vi.fn() } },
    });
    expect(screen.getByRole('link', { name: 'PR #57 · retail-store-cart' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check delivery' })).toBeNull();
    expect(status()).not.toHaveTextContent(/still needs/);
    expect(actionCount()).toBe(1);
  });

  it('the duration and the pull request as the one action; no branch, no document count', () => {
    renderCallout({ detail: I6_SUCCEEDED, actions: { checkDelivery: { onClick: vi.fn() } } });
    expect(within(status()).getByRole('heading')).toHaveTextContent(/^Completed in 2 h 14 min$/);
    expect(status()).toHaveAttribute('data-tone', 'success');
    const pr = screen.getByRole('link', { name: 'PR #57 · retail-store-cart' });
    expect(pr).toHaveAttribute('href', 'https://github.com/acme/retail-store-cart/pull/57');
    expect(pr).toHaveAttribute('target', '_blank');
    expect(status()).not.toHaveTextContent(/aidlc\/cf2-v2618-express|documents/);
    expect(screen.queryByRole('button', { name: 'Check delivery' })).toBeNull();
    expect(actionCount()).toBe(1);
  });

  it('falls back to the delivery record when pullRequests is absent', () => {
    renderCallout({
      detail: makeDetail({
        intent: I6_SUCCEEDED.intent,
        delivery: {
          status: 'succeeded',
          repositories: [
            {
              repoId: 'acme/retail-store-cart',
              provider: 'github',
              branch: 'aidlc/cf2-v2618-express',
              baseBranch: 'main',
              status: 'pr_opened',
              pr: {
                prUrl: 'https://github.com/acme/retail-store-cart/pull/57',
                prNumber: 57,
                branch: 'aidlc/cf2-v2618-express',
                baseBranch: 'main',
              },
            },
          ],
        },
      }),
    });
    expect(screen.getByRole('link', { name: 'PR #57 · retail-store-cart' })).toBeInTheDocument();
  });

  it('offers Check delivery only without a pull request to open', async () => {
    const onClick = vi.fn();
    renderCallout({
      detail: makeDetail({ intent: I6_SUCCEEDED.intent }),
      actions: { checkDelivery: { onClick } },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Check delivery' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(actionCount()).toBe(1);
  });

  it('adds the partial integration to the line', () => {
    renderCallout({
      detail: makeDetail({
        intent: I6_SUCCEEDED.intent,
        unitCompletion: {
          state: 'partial',
          total: 3,
          integrated: 2,
          skipped: 1,
          unresolved: [],
          legacyPartial: false,
        },
      }),
    });
    expect(status()).toHaveTextContent('Completed in 2 h 14 min · 2 of 3 units integrated');
  });
});

describe('IntentOutcomeCallout — CANCELLED, DRAFT, CREATED', () => {
  it('says what was delivered before the cancel, in the line', () => {
    renderCallout({ detail: I4_CANCELLED });
    expect(status()).toHaveTextContent(
      'Cancelled 38 days ago · 2 of 3 units integrated before the run stopped',
    );
    expect(status()).not.toHaveTextContent(/aidlc\/cart-badge|nothing was delivered/);
    expect(actionCount()).toBe(0);
  });

  it('cancelled with nothing integrated says so', () => {
    renderCallout({
      detail: makeDetail({ intent: makeIntent({ status: 'CANCELLED', completedAt: daysAgo(1) }) }),
    });
    expect(status()).toHaveTextContent('Cancelled 1 day ago · nothing was delivered');
  });

  it('DRAFT points at the compose page', () => {
    renderCallout({
      detail: makeDetail({ intent: makeIntent({ status: 'DRAFT' }) }),
      links: { compose: '/space/retail-v2/intent/d1/compose' },
    });
    expect(status()).toHaveTextContent('Draft — not started yet');
    expect(screen.getByRole('link', { name: 'Continue composing' })).toHaveAttribute(
      'href',
      '/space/retail-v2/intent/d1/compose',
    );
    expect(actionCount()).toBe(1);
  });

  it('CREATED reads as starting with its age', () => {
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({
          status: 'CREATED',
          createdAt: minutesAgo(2),
          updatedAt: minutesAgo(2),
        }),
      }),
    });
    expect(status()).toHaveTextContent('Starting · requested 2 min ago');
    expect(status()).toHaveAttribute('data-outcome', 'created');
  });
});

describe('IntentOutcomeCallout — restart target', () => {
  it('names the stage the caller rewinds, not the first FAILED row of the detail', async () => {
    const onClick = vi.fn();
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({ status: 'FAILED', currentStage: 'build-and-test' }),
        stages: [
          makeStage({ stageId: 'build-and-test', state: 'FAILED' }),
          makeStage({ stageId: 'code-generation', state: 'FAILED' }),
        ],
      }),
      actions: { restartFromStage: { stageId: 'code-generation', onClick } },
    });
    expect(status()).toHaveTextContent(/^Failed at Code Generation — /);
    await userEvent.click(screen.getByRole('button', { name: 'Restart from Code Generation' }));
    expect(
      await screen.findByRole('alertdialog', { name: 'Restart from Code Generation?' }),
    ).toBeInTheDocument();
  });
});

describe('IntentOutcomeCallout — stalled hand-off', () => {
  const created = (over: Partial<Intent>) =>
    makeDetail({
      intent: makeIntent({
        status: 'CREATED',
        currentStage: null,
        createdAt: minutesAgo(46),
        updatedAt: minutesAgo(45),
        ...over,
      }),
    });

  it('a 45-minute claimed initialization is still starting', () => {
    renderCallout({ detail: created({ orchestratorStartedAt: minutesAgo(45) }) });
    expect(status()).toHaveTextContent('Starting');
    expect(status()).not.toHaveTextContent(/Stalled|never picked up/);
  });

  it('a claimed initialization that exceeded the recovery threshold names workspace preparation', () => {
    renderCallout({
      detail: created({
        orchestratorStartedAt: minutesAgo(131),
        createdAt: minutesAgo(132),
        updatedAt: minutesAgo(131),
      }),
    });
    expect(status()).toHaveTextContent('Stalled while preparing the workspace — no activity for');
    expect(status()).not.toHaveTextContent(/never picked up|requested/);
  });

  it('an unclaimed run says it was never picked up, with the time since its last activity', () => {
    renderCallout({ detail: created({}) });
    expect(status()).toHaveTextContent(
      'Stalled before the first stage — never picked up, no activity for',
    );
    expect(status()).not.toHaveTextContent(/requested/);
  });

  it('offers the supplied restart for a stranded CREATED hand-off behind its confirmation', async () => {
    const startAgain = vi.fn();
    renderCallout({
      detail: created({ createdAt: minutesAgo(4), updatedAt: minutesAgo(3) }),
      actions: { startAgain: { onClick: startAgain } },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Restart workflow' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Restart this workflow from the beginning?',
    });
    expect(startAgain).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restart workflow' }));
    expect(startAgain).toHaveBeenCalledTimes(1);
  });
});

// A native intent has no workflow and no stages: where a platform intent is
// restarted, its run is resumed, and the words say so.
describe('IntentOutcomeCallout — a native intent is resumed', () => {
  const RESUME_DESCRIPTION =
    'The agent starts again in the same workspace and carries on from what it has recorded. It spends again.';
  const nativeIntent = (over: Partial<Intent>) =>
    makeIntent({
      engine: 'native',
      workflowId: null,
      workflowVersion: null,
      scope: null,
      currentPhase: null,
      currentStage: null,
      ...over,
    });
  const failed = (over: Partial<IntentDetail> = {}) =>
    makeDetail({
      intent: nativeIntent({
        status: 'FAILED',
        failureReason: 'native_turn_timeout',
        failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
        updatedAt: daysAgo(2),
      }),
      ...over,
    });
  const neverPickedUp = makeDetail({
    intent: nativeIntent({
      status: 'CREATED',
      createdAt: minutesAgo(4),
      updatedAt: minutesAgo(3),
    }),
  });
  const spent = {
    metricId: 'm-1',
    stageInstanceId: null,
    metrics: { tokensInput: 1000, tokensOutput: 200 },
    timestamp: daysAgo(2),
    cost: {
      model: null,
      inputCost: 0.3,
      outputCost: 0.12,
      totalCost: 0.42,
      currency: 'USD',
      priced: true,
      estimated: false,
    },
  };

  it('a failed run: "Resume" behind a confirmation that says what a resume does', async () => {
    const startAgain = vi.fn();
    renderCallout({ detail: failed(), actions: { startAgain: { onClick: startAgain } } });
    expect(status()).toHaveTextContent(
      'Failed — The agent did not finish its work within the time allowed.',
    );
    expect(actionCount()).toBe(1);
    expect(screen.queryByRole('button', { name: 'Restart workflow' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Resume this run?' });
    // Nothing was spent yet, so the description ends with what a resume does.
    expect(within(dialog).getByText(RESUME_DESCRIPTION)).toBeInTheDocument();
    expect(startAgain).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resume' }));
    expect(startAgain).toHaveBeenCalledTimes(1);
  });

  it('Resume: Keep run leaves the run untouched and quotes the previous cost', async () => {
    const startAgain = vi.fn();
    renderCallout({
      detail: failed({ metrics: [spent] }),
      actions: { startAgain: { onClick: startAgain } },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Resume this run?' });
    expect(
      within(dialog).getByText(`${RESUME_DESCRIPTION} So far this intent has cost $0.42.`),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep run' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(startAgain).not.toHaveBeenCalled();
  });

  it('an intent that was never picked up: "Resume" with the same confirmation', async () => {
    const startAgain = vi.fn();
    renderCallout({ detail: neverPickedUp, actions: { startAgain: { onClick: startAgain } } });
    expect(status()).toHaveTextContent(
      'Stalled before the run started — never picked up, no activity for',
    );
    expect(screen.queryByRole('button', { name: 'Restart workflow' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Resume this run?' });
    expect(within(dialog).getByText(RESUME_DESCRIPTION)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resume' }));
    expect(startAgain).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a failed run', failed({ metrics: [spent] })],
    ['an intent that was never picked up', neverPickedUp],
  ])('%s: neither the line nor the confirmation names a stage or a workflow', async (_, detail) => {
    renderCallout({ detail, actions: { startAgain: { onClick: vi.fn() } } });
    expect(status()).not.toHaveTextContent(/stage|workflow/i);
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(await screen.findByRole('alertdialog')).not.toHaveTextContent(/stage|workflow/i);
  });

  it('shows the busy and the disabled state of the action it is given', () => {
    const { rerender } = renderCallout({
      detail: failed(),
      actions: { startAgain: { onClick: vi.fn(), pending: true } },
    });
    expect(screen.getByRole('button', { name: 'Resume' })).toHaveAttribute('aria-busy', 'true');
    rerender(
      <MemoryRouter>
        <IntentOutcomeCallout
          now={NOW}
          detail={failed()}
          actions={{ startAgain: { onClick: vi.fn(), disabled: true } }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled();
  });

  it('offers nothing without the action: the caller decides when a run can be resumed', () => {
    renderCallout({ detail: failed() });
    expect(status()).toHaveTextContent(/^Failed — /);
    expect(actionCount()).toBe(0);
  });

  it('keeps the words of a workflow for the same states of a platform intent', async () => {
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({ status: 'FAILED', currentStage: null, updatedAt: daysAgo(2) }),
      }),
      actions: { startAgain: { onClick: vi.fn() } },
    });
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Restart workflow' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Restart this workflow from the beginning?',
    });
    expect(
      within(dialog).getByText(
        'A new run starts and agents begin working — and spending — again. The failed run stays in history.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Restart workflow' })).toBeInTheDocument();
  });
});

// A workspace that lost a checkout is not repaired by a resume, which goes on
// in that workspace. The line then offers a start over in the place of Resume;
// every other failure keeps Resume there.
describe('IntentOutcomeCallout — a native intent is started over', () => {
  const CHECKOUT_MISSING =
    'Failed — A repository checkout is missing from the workspace of this intent, so the run cannot be resumed.';
  const START_OVER_DESCRIPTION =
    'The workspace is emptied and set up again, and the agent starts from the request of this intent. What the agent wrote and was not delivered is lost, the answers given so far are not passed on, and the agent spends again.';
  const RESUME_DESCRIPTION =
    'The agent starts again in the same workspace and carries on from what it has recorded. It spends again.';
  const nativeIntent = (over: Partial<Intent>) =>
    makeIntent({
      engine: 'native',
      workflowId: null,
      workflowVersion: null,
      scope: null,
      currentPhase: null,
      currentStage: null,
      ...over,
    });
  const failedWith = (code: string, over: Partial<IntentDetail> = {}) =>
    makeDetail({
      intent: nativeIntent({
        status: 'FAILED',
        failureReason: code,
        failure: { code, message: code },
        updatedAt: daysAgo(2),
      }),
      ...over,
    });
  const spent = {
    metricId: 'm-1',
    stageInstanceId: null,
    metrics: { tokensInput: 1000, tokensOutput: 200 },
    timestamp: daysAgo(2),
    cost: {
      model: null,
      inputCost: 0.3,
      outputCost: 0.12,
      totalCost: 0.42,
      currency: 'USD',
      priced: true,
      estimated: false,
    },
  };
  // What both pages hand to the line: the resume and the start over.
  const both = () => {
    const startAgain = vi.fn();
    const startOver = vi.fn();
    return {
      startAgain,
      startOver,
      actions: { startAgain: { onClick: startAgain }, startOver: { onClick: startOver } },
    };
  };

  it('a workspace that lost a checkout: "Start over" in the place of "Resume", as the one action', async () => {
    const { actions, startAgain, startOver } = both();
    renderCallout({ detail: failedWith('native_checkout_missing'), actions });

    expect(status()).toHaveTextContent(CHECKOUT_MISSING);
    expect(actionCount()).toBe(1);
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart workflow' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Start over' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Start this intent over?' });
    // Nothing was spent yet, so the description ends with what a start over does.
    expect(within(dialog).getByText(START_OVER_DESCRIPTION)).toBeInTheDocument();
    expect(startOver).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Start over' }));

    expect(startOver).toHaveBeenCalledTimes(1);
    expect(startAgain).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('the confirmation is the destructive one: "Keep workspace" has the focus and leaves everything as it is', async () => {
    const { actions, startAgain, startOver } = both();
    renderCallout({ detail: failedWith('native_checkout_missing', { metrics: [spent] }), actions });
    const button = screen.getByRole('button', { name: 'Start over' });
    await userEvent.click(button);

    const dialog = await screen.findByRole('alertdialog', { name: 'Start this intent over?' });
    // The cost sentence of the Resume confirmation closes this one as well.
    expect(
      within(dialog).getByText(`${START_OVER_DESCRIPTION} So far this intent has cost $0.42.`),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent('What the agent wrote and was not delivered is lost');
    const keep = within(dialog).getByRole('button', { name: 'Keep workspace' });
    await waitFor(() => expect(keep).toHaveFocus());
    expect(within(dialog).queryByRole('button', { name: 'Keep run' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Start over' })).toHaveClass(
      'bg-destructive',
    );

    await userEvent.click(keep);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(startOver).not.toHaveBeenCalled();
    expect(startAgain).not.toHaveBeenCalled();
    expect(status()).toHaveTextContent(CHECKOUT_MISSING);
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('reads the reason from the start of the recorded text as well', () => {
    const recorded = 'native_checkout_missing: the checkout of the second repository is gone';
    renderCallout({
      detail: makeDetail({
        intent: nativeIntent({ status: 'FAILED', failure: null, failureReason: recorded }),
      }),
      actions: both().actions,
    });
    expect(status()).toHaveTextContent(CHECKOUT_MISSING);
    expect(screen.getByRole('button', { name: 'Start over' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('neither the line nor the confirmation names a stage or a workflow', async () => {
    renderCallout({
      detail: failedWith('native_checkout_missing', { metrics: [spent] }),
      actions: both().actions,
    });
    expect(status()).not.toHaveTextContent(/stage|workflow/i);
    await userEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(await screen.findByRole('alertdialog')).not.toHaveTextContent(/stage|workflow/i);
  });

  it.each(['native_turn_timeout', 'checkout_failed', 'native_workspace_not_emptied'])(
    'a run that failed with %s keeps "Resume", with its confirmation as it was',
    async (code) => {
      const { actions, startAgain, startOver } = both();
      renderCallout({ detail: failedWith(code, { metrics: [spent] }), actions });

      expect(actionCount()).toBe(1);
      expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Resume this run?' });
      expect(
        within(dialog).getByText(`${RESUME_DESCRIPTION} So far this intent has cost $0.42.`),
      ).toBeInTheDocument();
      // A resume discards nothing: its cancel and its action are the plain ones.
      expect(within(dialog).getByRole('button', { name: 'Keep run' })).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: 'Keep workspace' })).toBeNull();
      const resume = within(dialog).getByRole('button', { name: 'Resume' });
      expect(resume).not.toHaveClass('bg-destructive');
      await userEvent.click(resume);

      expect(startAgain).toHaveBeenCalledTimes(1);
      expect(startOver).not.toHaveBeenCalled();
    },
  );

  it('an intent that was never picked up keeps "Resume"', () => {
    renderCallout({
      detail: makeDetail({
        intent: nativeIntent({
          status: 'CREATED',
          createdAt: minutesAgo(4),
          updatedAt: minutesAgo(3),
          // A row that still names the failure of the run before.
          failureReason: 'native_checkout_missing',
        }),
      }),
      actions: both().actions,
    });
    expect(status()).toHaveTextContent('Stalled before the run started — never picked up');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
    expect(actionCount()).toBe(1);
  });

  it('shows the busy and the disabled state of the action it is given', () => {
    const detail = failedWith('native_checkout_missing');
    const { rerender } = renderCallout({
      detail,
      actions: { startAgain: { onClick: vi.fn() }, startOver: { onClick: vi.fn(), pending: true } },
    });
    expect(screen.getByRole('button', { name: 'Start over' })).toHaveAttribute('aria-busy', 'true');
    rerender(
      <MemoryRouter>
        <IntentOutcomeCallout
          now={NOW}
          detail={detail}
          actions={{
            startAgain: { onClick: vi.fn() },
            startOver: { onClick: vi.fn(), disabled: true },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Start over' })).toBeDisabled();
  });

  it('a cancelled intent keeps its line without an action: its start over is in the menu', () => {
    renderCallout({
      detail: makeDetail({
        intent: nativeIntent({
          status: 'CANCELLED',
          completedAt: daysAgo(2),
          failureReason: 'native_checkout_missing',
        }),
      }),
      actions: both().actions,
    });
    expect(status()).toHaveTextContent(/^Cancelled .* · nothing was delivered$/);
    expect(actionCount()).toBe(0);
  });

  it('a platform intent keeps "Restart workflow" for the same reason, and is offered no start over', async () => {
    const { actions, startAgain, startOver } = both();
    renderCallout({
      detail: makeDetail({
        intent: makeIntent({
          status: 'FAILED',
          currentStage: null,
          failureReason: 'native_checkout_missing',
          failure: { code: 'native_checkout_missing', message: 'native_checkout_missing' },
          updatedAt: daysAgo(2),
        }),
      }),
      actions,
    });
    expect(status()).toHaveTextContent(
      'Failed before the first stage — The run stopped because of an internal error.',
    );
    expect(screen.queryByRole('button', { name: 'Start over' })).toBeNull();
    expect(actionCount()).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Restart workflow' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Restart this workflow from the beginning?',
    });
    expect(within(dialog).getByRole('button', { name: 'Keep run' })).toBeInTheDocument();
    const restart = within(dialog).getByRole('button', { name: 'Restart workflow' });
    expect(restart).not.toHaveClass('bg-destructive');
    await userEvent.click(restart);
    expect(startAgain).toHaveBeenCalledTimes(1);
    expect(startOver).not.toHaveBeenCalled();
  });
});

// A restart from a stage is an action of the stage engine. A native intent has
// none, and the API refuses the rewind: the line never offers it, whatever the
// page hands in. Each case gives the native intent what makes the line offer
// it to a platform intent: a stage row that failed, and the action for it.
describe('IntentOutcomeCallout — a native intent is not restarted from a stage', () => {
  const asNative = (detail: IntentDetail): IntentDetail => ({
    ...detail,
    intent: { ...detail.intent, engine: 'native', workflowId: null, workflowVersion: null },
  });
  const failedAtStage = (over: Partial<Intent> = {}) =>
    makeDetail({
      intent: makeIntent({
        status: 'FAILED',
        currentStage: 'code-generation',
        failureReason: 'native_turn_timeout',
        failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
        updatedAt: daysAgo(2),
        ...over,
      }),
      stages: [
        makeStage({ stageId: 'requirements-analysis', state: 'SUCCEEDED' }),
        makeStage({ stageId: 'code-generation', state: 'FAILED', runtimeError: 'exit 1' }),
      ],
    });
  // What both pages hand to the line once a planned stage row has failed.
  const handedIn = () => {
    const restart = vi.fn();
    const startAgain = vi.fn();
    const startOver = vi.fn();
    return {
      restart,
      startAgain,
      startOver,
      actions: {
        restartFromStage: { stageId: 'code-generation', onClick: restart },
        startAgain: { onClick: startAgain },
        startOver: { onClick: startOver },
      },
    };
  };
  const restartFromStage = () => screen.queryByRole('button', { name: /^Restart from/ });

  it('a failed run: "Resume" where a platform intent is restarted from the stage that failed', async () => {
    const { actions, restart, startAgain, startOver } = handedIn();
    renderCallout({ detail: asNative(failedAtStage()), actions });

    expect(restartFromStage()).toBeNull();
    expect(actionCount()).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Resume this run?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resume' }));

    expect(startAgain).toHaveBeenCalledTimes(1);
    expect(restart).not.toHaveBeenCalled();
    expect(startOver).not.toHaveBeenCalled();
  });

  it('the same failed run of a platform intent: "Restart from" the stage, as before', async () => {
    const { actions, restart, startAgain } = handedIn();
    renderCallout({ detail: failedAtStage(), actions });

    expect(actionCount()).toBe(1);
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Restart from Code Generation' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Restart from Code Generation?',
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restart from this stage' }));

    expect(restart).toHaveBeenCalledTimes(1);
    expect(startAgain).not.toHaveBeenCalled();
  });

  it('a workspace that lost a checkout: "Start over", and no restart from the stage beside it', () => {
    const lostCheckout = {
      failureReason: 'native_checkout_missing',
      failure: { code: 'native_checkout_missing', message: 'native_checkout_missing' },
    };
    renderCallout({ detail: asNative(failedAtStage(lostCheckout)), actions: handedIn().actions });

    expect(restartFromStage()).toBeNull();
    expect(screen.getByRole('button', { name: 'Start over' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(actionCount()).toBe(1);
  });

  it('offers nothing when the restart from a stage is all the page hands in', () => {
    const { actions } = handedIn();
    renderCallout({
      detail: asNative(failedAtStage()),
      actions: { restartFromStage: actions.restartFromStage },
    });

    expect(status()).toHaveAttribute('data-outcome', 'failed');
    expect(actionCount()).toBe(0);
  });

  // The line offers its restart for a run that stalled as well.
  const NEVER_PICKED_UP = makeDetail({
    intent: makeIntent({
      status: 'CREATED',
      currentStage: null,
      createdAt: minutesAgo(46),
      updatedAt: minutesAgo(45),
    }),
  });

  it.each([
    ['a run that stalled while it ran', I5_STALLED, 'intent-capture', 'Intent Capture'],
    [
      'an intent that was never picked up',
      NEVER_PICKED_UP,
      'workspace-detection',
      'Workspace Detection',
    ],
  ])(
    '%s: no restart from a stage for a native intent, and the one of a platform intent as before',
    (_name, detail, stageId, stageName) => {
      const actions = { restartFromStage: { stageId, onClick: vi.fn() } };
      const native = renderCallout({ detail: asNative(detail), actions });
      expect(status()).toHaveAttribute('data-outcome', 'stalled');
      expect(restartFromStage()).toBeNull();
      expect(actionCount()).toBe(0);
      native.unmount();

      renderCallout({ detail, actions });
      expect(status()).toHaveAttribute('data-outcome', 'stalled');
      expect(screen.getByRole('button', { name: `Restart from ${stageName}` })).toBeInTheDocument();
    },
  );
});

// A native intent names a stage once its run reported one: `currentStage` on
// the intent, and a row for every stage of its plan. The line then places it
// at that stage as it places a platform intent, and still speaks of no
// workflow, no restart from a stage and no stage engine that parks a run.
describe('IntentOutcomeCallout — a native intent that has a stage', () => {
  // A row as the backend writes it: a state, the time of the write, and no
  // time of a start or an end.
  const nativeStage = (stageId: string, state: IntentStage['state'], updatedAt = minutesAgo(3)) =>
    makeStage({
      stageId,
      state,
      attempt: 0,
      cli: null,
      startedAt: null,
      completedAt: null,
      updatedAt,
    });
  const nativeAt = (
    over: Partial<Intent>,
    stages: IntentStage[],
    rest: Partial<IntentDetail> = {},
  ) =>
    makeDetail({
      intent: makeIntent({
        engine: 'native',
        workflowId: null,
        workflowVersion: null,
        scope: 'poc',
        currentPhase: 'construction',
        currentStage: 'code-generation',
        createdAt: minutesAgo(90),
        updatedAt: minutesAgo(3),
        ...over,
      }),
      stages,
      ...rest,
    });
  const done = nativeStage('requirements-analysis', 'SUCCEEDED');

  it('a running intent: "Working on" the stage', () => {
    renderCallout({
      detail: nativeAt({ status: 'RUNNING' }, [done, nativeStage('code-generation', 'RUNNING')]),
    });
    expect(status()).toHaveTextContent('Working on Code Generation · last activity 3 min ago');
  });

  it('a failed intent: "Failed at" the stage, with the reason and a Resume', () => {
    renderCallout({
      detail: nativeAt(
        {
          status: 'FAILED',
          failureReason: 'native_turn_timeout',
          failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
        },
        [done, nativeStage('code-generation', 'FAILED')],
      ),
      actions: {
        restartFromStage: { stageId: 'code-generation', onClick: vi.fn() },
        startAgain: { onClick: vi.fn() },
      },
    });
    expect(status()).toHaveTextContent(
      'Failed at Code Generation — The agent did not finish its work within the time allowed.',
    );
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Restart/ })).toBeNull();
    expect(status()).not.toHaveTextContent(/workflow/i);
  });

  it('a failed intent without a failed row: the stage it was at', () => {
    renderCallout({
      detail: nativeAt(
        {
          status: 'FAILED',
          failureReason: 'native_turn_timeout',
          failure: { code: 'native_turn_timeout', message: 'native_turn_timeout' },
        },
        // A watchdog ended the intent: the row was left running.
        [done, nativeStage('code-generation', 'RUNNING')],
      ),
    });
    expect(status()).toHaveTextContent(/^Failed at Code Generation — /);
  });

  it('a stalled intent: "Stalled at" the stage, counted from the last write of a row', () => {
    renderCallout({
      detail: nativeAt({ status: 'RUNNING', updatedAt: minutesAgo(50) }, [
        nativeStage('requirements-analysis', 'SUCCEEDED', minutesAgo(70)),
        nativeStage('code-generation', 'RUNNING', minutesAgo(45)),
      ]),
    });
    expect(status()).toHaveAttribute('data-outcome', 'stalled');
    expect(status()).toHaveTextContent('Stalled at Code Generation — no activity for 45 min');
  });

  it('a row that was written a moment ago keeps a quiet intent from reading as stalled', () => {
    renderCallout({
      detail: nativeAt({ status: 'RUNNING', updatedAt: minutesAgo(50) }, [
        nativeStage('code-generation', 'RUNNING', minutesAgo(4)),
      ]),
    });
    expect(status()).toHaveAttribute('data-outcome', 'running');
    expect(status()).toHaveTextContent('Working on Code Generation · last activity 4 min ago');
  });

  it('a waiting intent whose question is closed: the stage waits, and nothing parks it', () => {
    renderCallout({
      detail: nativeAt(
        { status: 'WAITING' },
        [done, nativeStage('code-generation', 'WAITING_FOR_HUMAN')],
        { gates: [makeGate({ stageInstanceId: null, status: 'answered' })] },
      ),
      links: { details: '/space/shop/intent/1' },
    });
    expect(status()).toHaveTextContent('Waiting at Code Generation — nothing to answer');
    expect(status()).not.toHaveTextContent(/Parked/);
    expect(screen.getByRole('link', { name: 'View activity' })).toHaveAttribute(
      'href',
      '/space/shop/intent/1',
    );
  });

  it('a waiting intent with its question open: the question, as without a stage', () => {
    renderCallout({
      detail: nativeAt(
        { status: 'WAITING', pendingHumanTaskId: 'q-1' },
        [done, nativeStage('code-generation', 'WAITING_FOR_HUMAN')],
        { gates: [makeGate({ stageInstanceId: null })] },
      ),
      links: { gate: (gate) => `/review/${gate.humanTaskId}` },
    });
    expect(status()).toHaveTextContent('Questions need your answers');
    expect(
      screen.getByRole('link', { name: 'Answer: Which LLM router should the cart use?' }),
    ).toHaveAttribute('href', '/review/q-1');
  });

  it('keeps the words of the stage engine for the same waiting stage of a platform intent', () => {
    const native = nativeAt(
      { status: 'WAITING' },
      [done, nativeStage('code-generation', 'WAITING_FOR_HUMAN')],
      { gates: [makeGate({ stageInstanceId: null, status: 'answered' })] },
    );
    renderCallout({
      detail: {
        ...native,
        intent: makeIntent({ ...native.intent, engine: undefined, workflowId: 'wf-1' }),
      },
    });
    expect(status()).toHaveTextContent('Parked at Code Generation — nothing to answer');
  });
});

describe('IntentOutcomeCallout — a reader who cannot answer', () => {
  it('says what is open and offers View instead of Answer', () => {
    renderCallout({
      detail: I1_WAITING,
      canAnswer: () => false,
      links: { gate: (gate) => `/review/${gate.humanTaskId}` },
    });
    expect(status()).toHaveTextContent('Questions are waiting for answers');
    expect(status()).not.toHaveTextContent(/your answer/);
    expect(screen.queryByRole('link', { name: /^Answer/ })).toBeNull();
    expect(
      screen.getByRole('link', { name: 'View: Which LLM router should the cart use?' }),
    ).toHaveAttribute('href', '/review/q-1');
    expect(actionCount()).toBe(1);
  });

  it('counts and opens only the gates the reader may answer', () => {
    renderCallout({
      detail: I3_TWO_GATES,
      canAnswer: (gate) => gate.humanTaskId === 'q-1',
      links: { gate: (gate) => `/review/${gate.humanTaskId}` },
    });
    expect(status()).toHaveTextContent('Questions need your answers');
    expect(screen.getByRole('link', { name: /^Answer: / })).toHaveAttribute('href', '/review/q-1');
  });
});
