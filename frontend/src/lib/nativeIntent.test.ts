import { describe, expect, it, vi } from 'vitest';
import { skipToken } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: { get: api.get },
}));

import { isAgentRunning, isNativeIntent, nativeChoiceText } from './nativeIntent';
import { nativeResumeAvailable, reshapeDisabledReason } from './intentActions';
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
