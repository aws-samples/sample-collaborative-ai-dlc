import { describe, expect, it, vi } from 'vitest';
import { skipToken } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: { get: api.get },
}));

import { isAgentRunning, isNativeIntent, nativeChoiceText } from './nativeIntent';
import {
  costSoFarSentence,
  nativeResumeAvailable,
  nativeResumeCannotWork,
  nativeStartOverAvailable,
  reshapeDisabledReason,
  startOverConfirmationCopy,
} from './intentActions';
import { intentCompiledQuery } from './intentEntry';
import { qk } from './queryKeys';
import type { Intent, IntentDetail } from '@/services/intents';

// What an intent without a workflow means for the helpers the pages share.

describe('isNativeIntent', () => {
  it('reads the engine of the intent', () => {
    expect(isNativeIntent({ engine: 'native' })).toBe(true);
    expect(isNativeIntent({})).toBe(false);
    expect(isNativeIntent(null)).toBe(false);
    expect(isNativeIntent(undefined)).toBe(false);
  });
});

describe('nativeChoiceText', () => {
  it('says a choice with its label and what it means', () => {
    expect(nativeChoiceText({ label: 'B', description: 'Night skyline' })).toBe(
      'B — Night skyline',
    );
    expect(nativeChoiceText({ label: 'B', description: '  Night skyline\n' })).toBe(
      'B — Night skyline',
    );
  });

  it.each([
    ['has none', {}],
    ['is empty', { description: '' }],
    ['is space alone', { description: ' \n' }],
    ['is no text', { description: 7 }],
  ])('says the label alone when the description %s', (_name, over) => {
    expect(nativeChoiceText({ label: 'Night skyline', ...over })).toBe('Night skyline');
  });

  it('says nothing for a choice without a label', () => {
    expect(nativeChoiceText({})).toBeUndefined();
    expect(nativeChoiceText({ description: 'Night skyline' })).toBeUndefined();
  });
});

describe('isAgentRunning', () => {
  it('follows the stage rows of a workflow intent', () => {
    expect(
      isAgentRunning([{ state: 'SUCCEEDED' }, { state: 'RUNNING' }], { status: 'RUNNING' }),
    ).toBe(true);
    // A workflow intent goes by its stage rows, not by its own status.
    expect(isAgentRunning([{ state: 'SUCCEEDED' }], { status: 'RUNNING' })).toBe(false);
  });

  it('follows the status of a native intent, which has no stage rows', () => {
    expect(isAgentRunning([], { engine: 'native', status: 'RUNNING' })).toBe(true);
    expect(isAgentRunning([], { engine: 'native', status: 'WAITING' })).toBe(false);
    expect(isAgentRunning([], null)).toBe(false);
  });
});

describe('reshapeDisabledReason', () => {
  const intent = (over: Partial<Intent>) =>
    ({ status: 'WAITING', workflowId: 'aidlc-v2', ...over }) as Intent;

  it('offers a reshape on a parked or failed run of a workflow', () => {
    expect(reshapeDisabledReason(intent({ status: 'WAITING' }))).toBeUndefined();
    expect(reshapeDisabledReason(intent({ status: 'FAILED' }))).toBeUndefined();
  });

  it.each(['WAITING', 'FAILED'] as const)(
    'offers none for a %s intent without a workflow',
    (status) => {
      expect(reshapeDisabledReason(intent({ status, workflowId: null, engine: 'native' }))).toBe(
        'Not available for an intent without a workflow',
      );
    },
  );

  it('keeps its reasons for an intent with a workflow', () => {
    expect(reshapeDisabledReason(intent({ status: 'RUNNING' }))).toBe(
      'Only while the run is waiting or has failed',
    );
    expect(reshapeDisabledReason(intent({ constructionAutonomyMode: 'autonomous' }))).toBe(
      'Not available for autonomous construction',
    );
  });
});

// The states in which the Start route begins a new run of a native intent.
describe('nativeResumeAvailable', () => {
  const CLAIMED = '2026-12-08T10:00:00.000Z';
  const intent = (status: Intent['status'], orchestratorStartedAt: string | null = CLAIMED) =>
    ({ status, engine: 'native', orchestratorStartedAt }) as Intent;

  it('offers a resume on a failed run, whether a run claimed the intent or not', () => {
    expect(nativeResumeAvailable(intent('FAILED'), false)).toBe(true);
    expect(nativeResumeAvailable(intent('FAILED', null), false)).toBe(true);
  });

  it('offers a resume on an intent that was started and never picked up', () => {
    expect(nativeResumeAvailable(intent('CREATED', null), true)).toBe(true);
    // The row of an intent that was never claimed may not hold the field at all.
    expect(nativeResumeAvailable({ status: 'CREATED' }, true)).toBe(true);
  });

  it('gives a start of a moment ago its time', () => {
    expect(nativeResumeAvailable(intent('CREATED', null), false)).toBe(false);
  });

  it('offers none on an intent that a run claimed, also once it is silent for hours', () => {
    expect(nativeResumeAvailable(intent('CREATED'), false)).toBe(false);
    expect(nativeResumeAvailable(intent('CREATED'), true)).toBe(false);
  });

  it.each(['DRAFT', 'RUNNING', 'WAITING', 'SUCCEEDED', 'CANCELLED'] as const)(
    'offers none on a %s intent, stalled or not, claimed or not',
    (status) => {
      for (const stalled of [false, true]) {
        expect(nativeResumeAvailable(intent(status), stalled)).toBe(false);
        expect(nativeResumeAvailable(intent(status, null), stalled)).toBe(false);
      }
    },
  );
});

const STATUSES = [
  'DRAFT',
  'CREATED',
  'RUNNING',
  'WAITING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;

// The states in which the Start route starts a native intent over.
describe('nativeStartOverAvailable', () => {
  it.each(['FAILED', 'CANCELLED'] as const)(
    'offers a start over on a %s native intent',
    (status) => {
      expect(nativeStartOverAvailable({ status, engine: 'native' })).toBe(true);
    },
  );

  it.each(['DRAFT', 'CREATED', 'RUNNING', 'WAITING', 'SUCCEEDED'] as const)(
    'offers none on a %s native intent',
    (status) => {
      expect(nativeStartOverAvailable({ status, engine: 'native' })).toBe(false);
    },
  );

  it.each(STATUSES)('offers none on a %s platform intent', (status) => {
    // A platform intent carries no engine on its row.
    expect(nativeStartOverAvailable({ status })).toBe(false);
    expect(nativeStartOverAvailable({ status, engine: undefined })).toBe(false);
  });
});

// The failure that a resume runs into again: the line offers a start over.
describe('nativeResumeCannotWork', () => {
  const failedWith = (code: string, over: Partial<Intent> = {}) =>
    ({
      status: 'FAILED',
      engine: 'native',
      failure: { code, message: code },
      failureReason: code,
      ...over,
    }) as Intent;

  it('is so for a failed native intent whose workspace lost a checkout', () => {
    expect(nativeResumeCannotWork(failedWith('native_checkout_missing'))).toBe(true);
  });

  it('reads the reason as the failure line does, also from the start of the recorded text', () => {
    const recorded = 'native_checkout_missing: the checkout of the second repository is gone';
    expect(
      nativeResumeCannotWork(
        failedWith('native_checkout_missing', {
          failure: { code: 'native_checkout_missing', message: recorded },
          failureReason: recorded,
        }),
      ),
    ).toBe(true);
    // A row that holds the reason as a text alone.
    expect(
      nativeResumeCannotWork(
        failedWith('native_checkout_missing', { failure: null, failureReason: recorded }),
      ),
    ).toBe(true);
  });

  it.each([
    'native_turn_timeout',
    'cli_nonzero_exit',
    'checkout_failed',
    'native_workspace_not_emptied',
    'native_workspace_invalid',
    'native_brand_new',
  ])('is not so for a run that failed with %s, which a resume can get past', (code) => {
    expect(nativeResumeCannotWork(failedWith(code))).toBe(false);
  });

  it('is not so for a failure without a reason', () => {
    expect(
      nativeResumeCannotWork(
        failedWith('native_checkout_missing', { failure: null, failureReason: null }),
      ),
    ).toBe(false);
  });

  it.each(STATUSES.filter((status) => status !== 'FAILED'))(
    'is not so for a %s native intent, whatever its row still says of a failure',
    (status) => {
      expect(nativeResumeCannotWork(failedWith('native_checkout_missing', { status }))).toBe(false);
    },
  );

  it.each(STATUSES)('is never so for a %s platform intent', (status) => {
    const platform = failedWith('native_checkout_missing', { status, engine: undefined });
    expect(nativeResumeCannotWork(platform)).toBe(false);
  });
});

// The words of the confirmation of a start over, for the menu and the failure line.
describe('startOverConfirmationCopy', () => {
  const DESCRIPTION =
    'The workspace is emptied and set up again, and the agent starts from the request of this intent. What the agent wrote and was not delivered is lost, the answers given so far are not passed on, and the agent spends again.';
  const metric = (cost: Partial<NonNullable<IntentDetail['metrics'][number]['cost']>> | null) =>
    ({
      metricId: 'm-1',
      stageInstanceId: null,
      metrics: { tokensInput: 1000, tokensOutput: 200 },
      timestamp: '2026-12-08T10:00:00.000Z',
      cost:
        cost === null
          ? null
          : {
              model: null,
              inputCost: 0.3,
              outputCost: 0.12,
              totalCost: 0.42,
              currency: 'USD',
              priced: true,
              estimated: false,
              ...cost,
            },
    }) as IntentDetail['metrics'][number];

  it('asks the question, says what is lost and what is kept, and repeats the verb', () => {
    expect(startOverConfirmationCopy()).toEqual({
      title: 'Start this intent over?',
      description: DESCRIPTION,
      keep: 'Keep workspace',
      confirm: 'Start over',
    });
    expect(startOverConfirmationCopy([])).toEqual(startOverConfirmationCopy());
  });

  it('names neither a stage nor a workflow, and no methodology by its name', () => {
    const { title, description } = startOverConfirmationCopy([metric({})]);
    for (const text of [title, description]) {
      expect(text).not.toMatch(/stage|workflow/i);
      expect(text).not.toMatch(/ai-?dlc|aidlc|\.md\b|\//i);
    }
  });

  it('ends with what the intent has cost so far, when that is priced', () => {
    expect(startOverConfirmationCopy([metric({})]).description).toBe(
      `${DESCRIPTION} So far this intent has cost $0.42.`,
    );
    // Two runs of the agent: the spend of the intent, not of one run.
    expect(startOverConfirmationCopy([metric({}), metric({})]).description).toBe(
      `${DESCRIPTION} So far this intent has cost $0.84.`,
    );
    expect(startOverConfirmationCopy([metric({ estimated: true })]).description).toBe(
      `${DESCRIPTION} So far this intent has cost about $0.42.`,
    );
  });

  it('says nothing of a cost that is not priced', () => {
    expect(startOverConfirmationCopy([metric({ priced: false })]).description).toBe(DESCRIPTION);
    expect(startOverConfirmationCopy([metric(null)]).description).toBe(DESCRIPTION);
    expect(costSoFarSentence([])).toBe('');
    expect(costSoFarSentence([metric({ priced: false })])).toBe('');
    expect(costSoFarSentence([metric({})])).toBe(' So far this intent has cost $0.42.');
  });
});

describe('intentCompiledQuery', () => {
  const detail = (workflowId: string | null) =>
    ({
      intent: { id: 'i1', projectId: 'p1', workflowId, workflowVersion: null, status: 'RUNNING' },
    }) as IntentDetail;

  it('stays idle for an intent without a workflow, as it does without a detail', () => {
    const native = intentCompiledQuery(detail(null));
    expect(native.queryFn).toBe(skipToken);
    expect(native.queryKey).toEqual(intentCompiledQuery(null).queryKey);
    expect(native.queryKey).toEqual(qk.compiled('', {}));
    expect(api.get).not.toHaveBeenCalled();
  });

  it('compiles the workflow of a platform intent', () => {
    const platform = intentCompiledQuery(detail('aidlc-v2'));
    expect(platform.queryFn).not.toBe(skipToken);
    expect(platform.queryKey).toEqual(qk.compiled('aidlc-v2', {}));
  });
});
