import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateSpaceDraft } from './createSpaceDraft';

const draft: CreateSpaceDraft = {
  provider: 'bitbucket',
  repos: ['acme/service', 'acme/docs'],
  primaryRepo: 'acme/service',
  name: 'Payments',
  description: 'Team services',
  authType: 'bitbucket-oauth',
  delegationConfirmed: true,
  issueIntegrationEnabled: false,
  enableAzureBoards: false,
  workflowId: 'custom',
  environmentId: 'java',
};

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
});

describe('space choices saved for authorization', () => {
  it('saves a first Git connection before any repositories have been selected', async () => {
    (await import('@/lib/persistentCache')).bindUserCache('user-a');
    const storage = await import('./createSpaceDraft');
    const initial: CreateSpaceDraft = {
      ...draft,
      oauthTarget: 'git',
      repos: [],
      primaryRepo: '',
      name: '',
    };
    storage.saveCreateSpaceDraft(initial);
    expect(storage.readCreateSpaceDraft()).toEqual(initial);
  });

  it('preserves a chosen Jira project through Git reauthorization', async () => {
    (await import('@/lib/persistentCache')).bindUserCache('user-a');
    const storage = await import('./createSpaceDraft');
    const saved: CreateSpaceDraft = {
      ...draft,
      oauthTarget: 'git',
      jiraProject: { key: 'ROAD', name: 'Roadmap', id: '10001' },
    };
    storage.saveCreateSpaceDraft(saved);
    expect(storage.readCreateSpaceDraft()).toEqual(saved);
  });

  it('restores all choices for the same user after navigation and clears on completion', async () => {
    const cache = await import('@/lib/persistentCache');
    cache.bindUserCache('user-a');
    const { saveCreateSpaceDraft } = await import('./createSpaceDraft');
    saveCreateSpaceDraft(draft);
    vi.resetModules();
    (await import('@/lib/persistentCache')).bindUserCache('user-a');
    const restored = await import('./createSpaceDraft');
    expect(restored.readCreateSpaceDraft()).toEqual(draft);
    restored.clearCreateSpaceDraft();
    expect(restored.readCreateSpaceDraft()).toBeNull();
  });

  it('does not restore another user’s choices or survive logout', async () => {
    const cache = await import('@/lib/persistentCache');
    cache.bindUserCache('user-a');
    const storage = await import('./createSpaceDraft');
    storage.saveCreateSpaceDraft(draft);
    vi.resetModules();
    (await import('@/lib/persistentCache')).bindUserCache('user-b');
    expect((await import('./createSpaceDraft')).readCreateSpaceDraft()).toBeNull();
    cache.endUserCache();
    expect(storage.readCreateSpaceDraft()).toBeNull();
  });

  it('refuses to redirect if storage could not retain the choices', async () => {
    const { saveCreateSpaceDraft } = await import('./createSpaceDraft');
    expect(() => saveCreateSpaceDraft(draft)).toThrow('Could not save your space choices');
  });

  it('rejects expired, malformed, or mismatched provider choices', async () => {
    const cache = await import('@/lib/persistentCache');
    cache.bindUserCache('user-a');
    const { readCreateSpaceDraft } = await import('./createSpaceDraft');
    for (const data of [
      { ...draft, repos: [] },
      { ...draft, authType: 'github-app' },
      { ...draft, name: 3 },
      { ...draft, oauthTarget: 'unknown' },
      { ...draft, jiraProject: { key: 'ROAD' } },
    ]) {
      cache.persist('create-space-jira-draft', { data, fetchedAt: Date.now() });
      expect(readCreateSpaceDraft()).toBeNull();
    }
    cache.persist('create-space-jira-draft', {
      data: draft,
      fetchedAt: Date.now() - 11 * 60_000,
    });
    expect(readCreateSpaceDraft()).toBeNull();
  });
});
