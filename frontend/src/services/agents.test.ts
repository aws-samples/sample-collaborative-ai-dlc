import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
vi.mock('./api', () => ({
  api: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    put: (...a: unknown[]) => put(...a),
  },
}));

import { QueryObserver } from '@tanstack/react-query';
import { agentsService } from './agents';
import { environmentsService } from './environments';
import { projectsService } from './projects';
import { projectCapabilitiesQuery } from '@/hooks/useProjectCapabilities';
import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';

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

// Which CLIs a space can run follows the reader's effective credential, the
// platform agent settings and the runtime of the space's environment, so the
// pages' shared capability answer must not outlive a write to any of them.
describe('capability answers after a write', () => {
  const before = { available: [] };
  const after = { available: ['kiro'] };
  const read = (projectId = 'p1') => queryClient.fetchQuery(projectCapabilitiesQuery(projectId));

  beforeEach(() => {
    get.mockReset();
    put.mockReset().mockResolvedValue({ saved: true });
    post.mockReset().mockResolvedValue({});
  });

  it.each([
    ['a personal key save', () => agentsService.updatePersonalCredentials({ kiroApiKey: 'k' })],
    [
      'a key save in the space',
      () => agentsService.updateProjectCredentials('p1', { kiroApiKey: 'k' }),
    ],
    ['a platform settings save', () => agentsService.updateSettings({ disabledClis: ['codex'] })],
    ['an authentication change', () => agentsService.applyAuthenticationChange('review-1')],
    [
      'a sandbox change',
      () => agentsService.updateSandbox({ expectedRevision: 1, action: 'toggle', enabled: true }),
    ],
    // The space then runs on another runtime, with its own CLIs.
    ['another environment for the space', () => projectsService.assignEnvironment('p1', 'env-2')],
    ['another default environment', () => environmentsService.setDefault('env-2')],
    ['a published environment revision', () => environmentsService.publish('env-1', 'r-2')],
  ] as const)('%s makes the next reader ask again', async (_change, write) => {
    get.mockResolvedValueOnce(before).mockResolvedValue(after);

    await expect(read()).resolves.toEqual(before);
    await expect(read()).resolves.toEqual(before);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/projects/p1/agent-capabilities?models=1');

    await write();

    // Nothing is left for a page opened now to show while it asks again.
    expect(queryClient.getQueryData(qk.projectCapabilities('p1'))).toBeUndefined();
    await expect(read()).resolves.toEqual(after);
  });

  it('a page showing the answer during a key save goes back to loading and asks again', async () => {
    let answerNewRead: (value: unknown) => void = () => {};
    get.mockResolvedValueOnce(before).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerNewRead = resolve;
        }),
    );
    const page = new QueryObserver(queryClient, projectCapabilitiesQuery('p1'));
    const leave = page.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(page.getCurrentResult().data).toEqual(before));

      await agentsService.updatePersonalCredentials({ kiroApiKey: 'k' });

      expect(page.getCurrentResult()).toMatchObject({ isPending: true, data: undefined });
      answerNewRead(after);
      await vi.waitFor(() => expect(page.getCurrentResult().data).toEqual(after));
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      leave();
    }
  });

  it.each([
    ['a key save', () => agentsService.updateProjectCredentials('p2', { kiroApiKey: 'k' })],
    ['another environment', () => projectsService.assignEnvironment('p2', 'env-2')],
  ] as const)('%s in another space leaves the answer in place', async (_change, write) => {
    get.mockResolvedValue(before);
    await read();

    await write();

    await expect(read()).resolves.toEqual(before);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('a read started before a key save cannot bring the old answer back', async () => {
    let answerOldRead: (value: unknown) => void = () => {};
    get
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerOldRead = resolve;
          }),
      )
      .mockResolvedValue(after);

    const early = read();
    await agentsService.updatePersonalCredentials({ kiroApiKey: 'k' });
    answerOldRead(before);

    await expect(early).resolves.toEqual(after);
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(qk.projectCapabilities('p1'))).toEqual(after),
    );
  });
});
