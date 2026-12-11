import { describe, expect, it, vi } from 'vitest';
import { skipToken } from '@tanstack/react-query';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api: { get: api.get },
}));

import { isNativeIntent, nativeChoiceText } from './nativeIntent';
import { reshapeDisabledReason } from './intentActions';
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
