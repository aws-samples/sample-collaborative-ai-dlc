import { beforeEach, describe, expect, it } from 'vitest';
import { getCachedIntentSummary } from './useProjectsCache';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';

// The summary of an intent, which the shell keeps for its lists and My work
// reads, says whether the intent is native.

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Intent ${id}`,
  status: 'RUNNING',
  createdAt: '2026-12-04T10:00:00Z',
  updatedAt: '2026-12-04T11:00:00Z',
  completedAt: null,
  scope: null,
  workflowId: 'aidlc-v2',
  prompt: 'not part of a summary',
  ...extra,
});

beforeEach(() => {
  queryClient.clear();
});

describe('the summary of an intent', () => {
  it('carries the engine of a native intent and nothing more of the row', () => {
    queryClient.setQueryData(qk.projectIntents('p1'), [
      row('native-1', { engine: 'native', workflowId: null, primaryRepo: 'acme/shop' }),
    ]);

    expect(getCachedIntentSummary('p1', 'native-1')).toEqual({
      id: 'native-1',
      title: 'Intent native-1',
      engine: 'native',
      status: 'RUNNING',
      createdAt: '2026-12-04T10:00:00Z',
      updatedAt: '2026-12-04T11:00:00Z',
      completedAt: null,
      scope: null,
      pendingHumanTaskId: null,
      orchestratorStartedAt: null,
      resumeRequired: false,
    });
  });

  it('has no engine for a platform intent', () => {
    queryClient.setQueryData(qk.projectIntents('p1'), [row('platform-1')]);
    expect(getCachedIntentSummary('p1', 'platform-1')).not.toHaveProperty('engine');
  });
});
