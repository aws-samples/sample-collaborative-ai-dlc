import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
const put = vi.fn();
const get = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    put: (...a: unknown[]) => put(...a),
  },
}));

import { agentsService } from './agents';
import { projectsService } from './projects';
import { queryClient } from '../lib/queryClient';
import { qk } from '../lib/queryKeys';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('agentsService authentication wire', () => {
  beforeEach(() => {
    post.mockReset().mockResolvedValue({ ok: true });
    put.mockReset().mockResolvedValue({});
  });

  it('sends a change request as the preview candidate', async () => {
    const request = {
      kind: 'connection-draft',
      mode: 'test-connection',
      projectId: 'p1',
      configuration: { endpoint: 'https://gateway.example' },
    } as const;
    await agentsService.previewAuthenticationChange(request);
    expect(put).toHaveBeenCalledWith('/agents/settings', {
      authenticationChange: { action: 'preview', candidate: request },
    });
  });

  it('posts provider actions to the single setup route with mode and action winning', async () => {
    await expect(
      agentsService.authenticationProviderAction('test-connection', 'verify', {
        projectId: 'p1',
        mode: 'other',
        action: 'other',
      }),
    ).resolves.toEqual({ ok: true });
    expect(post).toHaveBeenCalledWith('/agents/authentication-setup', {
      projectId: 'p1',
      mode: 'test-connection',
      action: 'verify',
    });
    await agentsService.authenticationProviderAction('test-connection', 'defaults');
    expect(post).toHaveBeenLastCalledWith('/agents/authentication-setup', {
      mode: 'test-connection',
      action: 'defaults',
    });
  });
});

describe('agentsService settings cache', () => {
  beforeEach(() => {
    queryClient.clear();
    get.mockReset();
    put.mockReset().mockResolvedValue({ saved: true });
  });

  it('serves eight concurrent cards with one GET /agents/settings', async () => {
    const response = deferred<unknown>();
    get.mockReturnValue(response.promise);
    const reads = Array.from({ length: 8 }, () => agentsService.getSettings());
    response.resolve({ stageSkipping: 'enabled' });
    const results = await Promise.all(reads);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe('/agents/settings');
    expect(get.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(results.every((r) => r === results[0])).toBe(true);
    // Fresh for 30 s: a card mounting later reuses the value.
    await agentsService.getSettings();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rereads the saved value after updateSettings', async () => {
    get.mockResolvedValueOnce({ stageSkipping: 'enabled' });
    await agentsService.getSettings();
    get.mockResolvedValueOnce({ stageSkipping: 'disabled' });
    await agentsService.updateSettings({ stageSkipping: 'disabled' });
    expect(put).toHaveBeenCalledWith('/agents/settings', { stageSkipping: 'disabled' });
    expect(await agentsService.getSettings()).toEqual({ stageSkipping: 'disabled' });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('does not let a read started before the save win', async () => {
    const stale = deferred<unknown>();
    get.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ prStrategy: 'pr-per-unit' });
    const before = agentsService.getSettings();
    await agentsService.updateSettings({ prStrategy: 'pr-per-unit' });
    stale.resolve({ prStrategy: 'intent-pr' });
    expect(await before).toEqual({ prStrategy: 'pr-per-unit' });
    expect(await agentsService.getSettings()).toEqual({ prStrategy: 'pr-per-unit' });
  });

  it('invalidates even when the save fails', async () => {
    get.mockResolvedValueOnce({ composeLlmBypass: 'disabled' });
    await agentsService.getSettings();
    put.mockRejectedValueOnce(new Error('conflict'));
    await expect(agentsService.updateSettings({ composeLlmBypass: 'enabled' })).rejects.toThrow(
      'conflict',
    );
    get.mockResolvedValueOnce({ composeLlmBypass: 'enabled' });
    expect(await agentsService.getSettings()).toEqual({ composeLlmBypass: 'enabled' });
  });

  it('rereads settings after updateSandbox instead of patching the cached record', async () => {
    get.mockResolvedValueOnce({ stageSkipping: 'enabled', sandbox: { revision: 1 } });
    await agentsService.getSettings();
    put.mockResolvedValueOnce({ sandbox: { revision: 2 } });
    expect(await agentsService.updateSandbox({ draft: {} } as never)).toEqual({ revision: 2 });
    get.mockResolvedValueOnce({ stageSkipping: 'enabled', sandbox: { revision: 2 } });
    expect(await agentsService.getSettings()).toEqual({
      stageSkipping: 'enabled',
      sandbox: { revision: 2 },
    });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('does not resurrect fields saved before a sandbox write', async () => {
    get.mockResolvedValueOnce({ stageSkipping: 'enabled', sandbox: { revision: 1 } });
    await agentsService.getSettings();
    await agentsService.updateSettings({ stageSkipping: 'disabled' });
    put.mockResolvedValueOnce({ sandbox: { revision: 2 } });
    await agentsService.updateSandbox({ draft: {} } as never);
    get.mockResolvedValueOnce({ stageSkipping: 'disabled', sandbox: { revision: 2 } });
    expect(await agentsService.getSettings()).toEqual({
      stageSkipping: 'disabled',
      sandbox: { revision: 2 },
    });
  });

  it('rereads settings when a sandbox write fails', async () => {
    get.mockResolvedValueOnce({ sandbox: { revision: 1 } });
    await agentsService.getSettings();
    put.mockRejectedValueOnce(new Error('conflict'));
    await expect(agentsService.updateSandbox({ draft: {} } as never)).rejects.toThrow('conflict');
    get.mockResolvedValueOnce({ sandbox: { revision: 3 } });
    expect(await agentsService.getSettings()).toEqual({ sandbox: { revision: 3 } });
  });

  it('rereads after an applied authentication change', async () => {
    get.mockResolvedValue({});
    await agentsService.getSettings();
    await agentsService.applyAuthenticationChange('r1');
    await agentsService.getSettings();
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('agentsService project capabilities cache', () => {
  beforeEach(() => {
    queryClient.clear();
    get.mockReset().mockResolvedValue({ available: ['codex'] });
    put.mockReset().mockResolvedValue({ saved: true });
  });

  it('runs one probe for concurrent and repeated reads', async () => {
    const response = deferred<unknown>();
    get.mockReturnValueOnce(response.promise);
    const first = agentsService.getProjectCapabilities('p1', true);
    const second = agentsService.getProjectCapabilities('p1', true);
    response.resolve({ available: ['codex'] });
    await Promise.all([first, second]);
    await agentsService.getProjectCapabilities('p1', true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe('/projects/p1/agent-capabilities?models=1');
  });

  it('keys the cache by space and models', async () => {
    await agentsService.getProjectCapabilities('p1', true);
    await agentsService.getProjectCapabilities('p1', false);
    await agentsService.getProjectCapabilities('p2', true);
    await agentsService.getProjectCapabilities('p1', true);
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[1][0]).toBe('/projects/p1/agent-capabilities');
  });

  it('force always probes again', async () => {
    await agentsService.getProjectCapabilities('p1', true);
    await agentsService.getProjectCapabilities('p1', true, { force: true });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reprobes after credential or platform settings changes', async () => {
    await agentsService.getProjectCapabilities('p1', true);
    await agentsService.updateProjectCredentials('p1', {} as never);
    await agentsService.getProjectCapabilities('p1', true);
    await agentsService.updatePersonalCredentials({} as never);
    await agentsService.getProjectCapabilities('p1', true);
    await agentsService.updateSettings({ disabledClis: ['kiro'] });
    await agentsService.getProjectCapabilities('p1', true);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('reprobes after the space is assigned another environment', async () => {
    await agentsService.getProjectCapabilities('p1', true);
    await projectsService.assignEnvironment('p1', 'env-2');
    await agentsService.getProjectCapabilities('p1', true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a probe in flight during a credential save is not cached as fresh', async () => {
    const stale = deferred<unknown>();
    get.mockReturnValueOnce(stale.promise).mockResolvedValue({ available: ['kiro'] });
    const early = agentsService.getProjectCapabilities('p1', true);
    await agentsService.updatePersonalCredentials({} as never);
    stale.resolve({ available: [] });

    await expect(early).resolves.toEqual({ available: ['kiro'] });
    await expect(agentsService.getProjectCapabilities('p1', true)).resolves.toEqual({
      available: ['kiro'],
    });
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('agentsService credential writes', () => {
  const configured = { bedrockBearerTokenSet: true, kiroApiKeySet: false };
  const cleared = { bedrockBearerTokenSet: false, kiroApiKeySet: false };

  beforeEach(() => {
    get.mockReset();
    put.mockReset().mockResolvedValue({ saved: true });
  });

  it.each([
    [
      'personal',
      () => agentsService.getPersonalCredentials(),
      () => agentsService.updatePersonalCredentials({ bedrockBearerToken: '' }),
      qk.personalCredentials(),
    ],
    [
      'space',
      () => agentsService.getProjectCredentials('p1'),
      () => agentsService.updateProjectCredentials('p1', { bedrockBearerToken: '' }),
      qk.projectCredentials('p1'),
    ],
  ] as const)(
    '%s: a read started before Clear cannot bring the old status back',
    async (_scope, read, clear, key) => {
      let answerOldRead: (value: unknown) => void = () => {};
      get
        .mockImplementationOnce(
          (_path: string, { signal }: { signal: AbortSignal }) =>
            new Promise((resolve, reject) => {
              answerOldRead = resolve;
              signal.addEventListener('abort', () => reject(signal.reason));
            }),
        )
        .mockResolvedValue(cleared);

      const early = read();
      await clear();
      answerOldRead(configured);

      await expect(early).resolves.toEqual(cleared);
      await vi.waitFor(() => expect(queryClient.getQueryData(key)).toEqual(cleared));
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  // A platform write changes every credential view: each carries the platform
  // mode and the connection in use, and a space view the platform fallback keys.
  const beforeChange = { authentication: { hasOverride: true } };
  const afterChange = { authentication: { hasOverride: false } };
  const readPersonal = () => agentsService.getPersonalCredentials();
  const readSpace = () => agentsService.getProjectCredentials('p1');
  const changeAuthentication = () => agentsService.applyAuthenticationChange('review-1');
  const savePlatformKey = () => agentsService.updateSettings({ bedrockBearerToken: '' });

  it.each([
    [
      'personal',
      'an authentication change',
      readPersonal,
      changeAuthentication,
      qk.personalCredentials(),
    ],
    [
      'space',
      'an authentication change',
      readSpace,
      changeAuthentication,
      qk.projectCredentials('p1'),
    ],
    ['personal', 'a platform key save', readPersonal, savePlatformKey, qk.personalCredentials()],
    ['space', 'a platform key save', readSpace, savePlatformKey, qk.projectCredentials('p1')],
  ] as const)(
    '%s: a read started before %s cannot bring the old status back',
    async (_scope, _change, read, change, key) => {
      let answerOldRead: (value: unknown) => void = () => {};
      get
        .mockImplementationOnce(
          (_path: string, { signal }: { signal: AbortSignal }) =>
            new Promise((resolve, reject) => {
              answerOldRead = resolve;
              signal.addEventListener('abort', () => reject(signal.reason));
            }),
        )
        .mockResolvedValue(afterChange);

      const early = read();
      await change();
      // The page rereads once the change is applied, and joins a read in flight.
      const reread = read();
      answerOldRead(beforeChange);

      await expect(early).resolves.toEqual(afterChange);
      await expect(reread).resolves.toEqual(afterChange);
      expect(queryClient.getQueryData(key)).toEqual(afterChange);
      expect(get).toHaveBeenCalledTimes(2);
    },
  );
});
