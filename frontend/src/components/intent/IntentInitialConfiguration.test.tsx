import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Project } from '@/services/projects';
import type { Intent } from '@/services/intents';
import { ApiError } from '@/services/api';
const mocks = vi.hoisted(() => ({
  channels: vi.fn(),
  releases: vi.fn(),
  configure: vi.fn(),
  state: vi.fn(),
  beforeSave: vi.fn(),
  configured: vi.fn(),
  nativeExecution: false,
  role: 'owner',
}));
vi.mock('@/contexts/SpacePermissionsContext', () => ({
  useSpacePermissions: () => ({ role: mocks.role, nativeExecution: mocks.nativeExecution }),
}));
vi.mock('@/services/aidlcReleases', async (original) => ({
  ...(await original<typeof import('@/services/aidlcReleases')>()),
  aidlcReleasesService: { sharedChannels: mocks.channels, list: mocks.releases },
}));
vi.mock('@/services/intents', () => ({
  intentsService: { configure: mocks.configure, draftEditState: mocks.state },
}));
import { IntentInitialConfiguration } from './IntentInitialConfiguration';
const project = {
  id: 'p1',
  repos: [
    { url: 'owner/api', role: 'primary' },
    { url: 'owner/web', role: 'secondary' },
  ],
} as Project;
const release = (releaseId = 'stable', extra = {}) => ({
  releaseId,
  upstreamVersion: releaseId,
  profileId: 'current-stable',
  supportState: 'selectable',
  visible: true,
  runnable: true,
  constructionAutonomy: true,
  ...extra,
});
const renderConfiguration = (extra = {}) =>
  render(
    <IntentInitialConfiguration
      project={project}
      intent={{ id: 'i1', configurationPending: true } as Intent}
      disabled={false}
      beforeSave={mocks.beforeSave}
      onConfigured={mocks.configured}
      {...extra}
    />,
  );
const ready = async () => {
  const button = screen.getByRole('button', { name: 'Use this configuration' });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};
beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  mocks.nativeExecution = false;
  mocks.role = 'owner';
  mocks.channels
    .mockReset()
    .mockResolvedValue({ pinningEnabled: true, stable: { releaseId: 'stable' } });
  mocks.releases.mockReset().mockResolvedValue({ releases: [release(), release('candidate')] });
  mocks.configure.mockReset().mockResolvedValue({ id: 'i1', scope: 'feature' });
  mocks.state.mockReset().mockResolvedValue({ draftRevision: 9 });
  mocks.beforeSave.mockReset().mockResolvedValue(undefined);
  mocks.configured.mockReset();
});
describe('AI-DLC wizard configuration', () => {
  it('exposes the required version and accepts the preselected platform default', async () => {
    mocks.channels.mockResolvedValue({ pinningEnabled: true, stable: null });
    renderConfiguration();
    const button = await ready();
    const version = screen.getByRole('combobox', { name: 'AI-DLC version' });
    expect(version).toBeRequired();
    expect(version).toHaveTextContent('Platform default');
    await userEvent.click(button);
    expect(mocks.configure).toHaveBeenCalledWith(
      'p1',
      'i1',
      9,
      expect.objectContaining({ initial: true, methodologyReleaseId: undefined }),
    );
  });

  it('edits the pinned version instead of silently following a changed stable channel', async () => {
    mocks.nativeExecution = true;
    renderConfiguration({
      intent: { id: 'i1', methodologyRelease: { releaseId: 'candidate' } } as Intent,
    });
    const button = screen.getByRole('button', { name: 'Save version' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByLabelText('AI-DLC version')).toHaveTextContent('candidate');
    expect(screen.queryByLabelText('Engine')).not.toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'stable (stable, default)' }));
    await userEvent.click(button);
    expect(mocks.configure.mock.calls[0][3].methodologyReleaseId).toBe('stable');
  });
  it('cancels version editing without saving the draft', async () => {
    const cancel = vi.fn();
    renderConfiguration({ intent: { id: 'i1' } as Intent, onCancel: cancel });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.beforeSave).not.toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });
  it('recovers from a rejected version change by returning to the original version without another save', async () => {
    const cancel = vi.fn();
    mocks.configure.mockRejectedValue(new Error('AI-DLC configuration is already selected'));
    renderConfiguration({
      intent: { id: 'i1', methodologyRelease: { releaseId: 'stable' } } as Intent,
      onCancel: cancel,
    });
    const save = screen.getByRole('button', { name: 'Save version' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'candidate' }));
    await userEvent.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent('already selected');
    expect(cancel).not.toHaveBeenCalled();
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'stable (stable, default)' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(save);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.configure).toHaveBeenCalledOnce();
    expect(mocks.beforeSave).toHaveBeenCalledOnce();
  });
  it('still saves an autonomy change when keeping the same version', async () => {
    renderConfiguration({
      intent: { id: 'i1', methodologyRelease: { releaseId: 'stable' } } as Intent,
    });
    const save = screen.getByRole('button', { name: 'Save version' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(screen.getByRole('checkbox', { name: 'Autonomous construction' }));
    await userEvent.click(save);
    expect(mocks.configure.mock.calls[0][3]).toMatchObject({
      methodologyReleaseId: 'stable',
      constructionGateAutonomy: 'autonomous',
    });
  });
  it.each(['candidate', 'Platform default'])(
    'turns off autonomy when changing to %s without an available autonomy option',
    async (version) => {
      mocks.releases.mockResolvedValue({
        releases: [release(), release('candidate', { constructionAutonomy: false })],
      });
      renderConfiguration({
        intent: {
          id: 'i1',
          methodologyRelease: { releaseId: 'stable' },
          constructionGateAutonomy: 'autonomous',
        } as Intent,
      });
      const save = screen.getByRole('button', { name: 'Save version' });
      await waitFor(() => expect(save).toBeEnabled());
      expect(screen.getByRole('checkbox', { name: 'Autonomous construction' })).toBeChecked();
      await userEvent.click(screen.getByLabelText('AI-DLC version'));
      await userEvent.click(screen.getByRole('option', { name: version }));
      expect(
        screen.queryByRole('checkbox', { name: 'Autonomous construction' }),
      ).not.toBeInTheDocument();
      await userEvent.click(save);
      expect(mocks.configure.mock.calls[0][3]).toMatchObject({
        methodologyReleaseId: version === 'candidate' ? 'candidate' : undefined,
        constructionGateAutonomy: 'gated',
      });
      expect(mocks.configured).toHaveBeenCalledOnce();
    },
  );
  it('does not transfer an autonomy grant when a contributor selects another version', async () => {
    mocks.role = 'contributor';
    renderConfiguration({
      intent: {
        id: 'i1',
        methodologyRelease: { releaseId: 'stable' },
        constructionGateAutonomy: 'autonomous',
      } as Intent,
    });
    const save = screen.getByRole('button', { name: 'Save version' });
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'candidate' }));
    expect(
      screen.queryByRole('checkbox', { name: 'Autonomous construction' }),
    ).not.toBeInTheDocument();
    await userEvent.click(save);
    expect(mocks.configure.mock.calls[0][3]).toMatchObject({
      methodologyReleaseId: 'candidate',
      constructionGateAutonomy: 'gated',
    });
  });
  it('does not silently unpin an existing version when selection is disabled', async () => {
    mocks.channels.mockResolvedValue({ pinningEnabled: false });
    renderConfiguration({
      intent: { id: 'i1', methodologyRelease: { releaseId: 'candidate' } } as Intent,
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('selection is disabled');
    expect(screen.getByRole('button', { name: 'Save version' })).toBeDisabled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });
  it('flushes business edits and uses the current revision to configure the same draft', async () => {
    renderConfiguration();
    await userEvent.click(await ready());
    expect(mocks.configure).toHaveBeenCalledWith('p1', 'i1', 9, {
      initial: true,
      kind: 'aidlc',
      constructionGateAutonomy: 'gated',
      methodologyReleaseId: undefined,
      methodologyReleaseTest: undefined,
    });
    expect(mocks.beforeSave.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.state.mock.invocationCallOrder[0],
    );
    expect(mocks.configured).toHaveBeenCalledWith(
      { id: 'i1', scope: 'feature' },
      { releaseSelectionFallback: false },
    );
  });
  it('retains an explicit version and its validation flag', async () => {
    renderConfiguration({ requestedReleaseId: 'candidate', testReleaseMode: true });
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3]).toMatchObject({
      methodologyReleaseId: 'candidate',
      methodologyReleaseTest: true,
    });
  });
  it('blocks an unavailable requested version rather than substituting the default', async () => {
    renderConfiguration({ requestedReleaseId: 'missing' });
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer available');
    expect(screen.getByRole('button', { name: 'Use this configuration' })).toBeDisabled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });
  it('blocks a requested version when pinning is disabled', async () => {
    mocks.channels.mockResolvedValue({ pinningEnabled: false });
    renderConfiguration({ requestedReleaseId: 'candidate' });
    expect(await screen.findByRole('alert')).toHaveTextContent('selection is disabled');
    expect(mocks.releases).not.toHaveBeenCalled();
  });
  it('allows the platform default when selection is disabled and no version was requested', async () => {
    mocks.channels.mockResolvedValue({ pinningEnabled: false });
    renderConfiguration();
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3].methodologyReleaseId).toBeUndefined();
  });
  it('surfaces failures and does not advance to the composer', async () => {
    mocks.configure.mockRejectedValue(new Error('Draft changed. Reload and retry.'));
    renderConfiguration();
    await userEvent.click(await ready());
    expect(await screen.findByRole('alert')).toHaveTextContent('Draft changed');
    expect(mocks.configured).not.toHaveBeenCalled();
  });
  it('does not silently replace an explicitly requested version if pinning is switched off', async () => {
    mocks.configure.mockRejectedValue(
      new ApiError(400, 'Disabled', { code: 'release_selection_disabled' }),
    );
    renderConfiguration({ requestedReleaseId: 'candidate' });
    await userEvent.click(await ready());
    await screen.findByRole('alert');
    expect(mocks.configure).toHaveBeenCalledTimes(1);
  });
  it('requires an explicit owner opt-in for autonomous construction', async () => {
    renderConfiguration();
    await ready();
    const checkbox = screen.getByRole('checkbox', { name: 'Autonomous construction' });
    expect(checkbox).not.toBeChecked();
    await userEvent.click(checkbox);
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3].constructionGateAutonomy).toBe('autonomous');
  });
  it('does not offer autonomous construction to a contributor', async () => {
    mocks.role = 'contributor';
    renderConfiguration();
    await ready();
    expect(
      screen.queryByRole('checkbox', { name: 'Autonomous construction' }),
    ).not.toBeInTheDocument();
  });
  it('does not offer native execution when the flag is disabled', async () => {
    renderConfiguration();
    await ready();
    expect(screen.queryByLabelText('Engine')).not.toBeInTheDocument();
  });
  it('offers native configuration without platform plan fields', async () => {
    mocks.nativeExecution = true;
    renderConfiguration();
    await ready();
    await userEvent.click(screen.getByLabelText('Engine'));
    await userEvent.click(screen.getByRole('option', { name: 'Native AI-DLC' }));
    expect(screen.queryByLabelText('AI-DLC version')).not.toBeInTheDocument();
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3]).toEqual({
      initial: true,
      kind: 'aidlc',
      engine: 'native',
      primaryRepo: 'owner/api',
    });
  });
  it('honors read-only mode', async () => {
    renderConfiguration({ disabled: true });
    await waitFor(() => expect(mocks.releases).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Use this configuration' })).toBeDisabled();
  });
  it.each(['channels', 'releases'] as const)(
    'allows the server default when %s cannot be loaded and retries in place',
    async (registryCall) => {
      mocks[registryCall].mockRejectedValueOnce(new Error('Registry unavailable'));
      renderConfiguration();
      await ready();
      expect(screen.getByRole('status')).toHaveTextContent('continue with the platform default');
      expect(screen.queryByLabelText('AI-DLC version')).not.toBeInTheDocument();
      await userEvent.click(await ready());
      expect(mocks.configure.mock.calls[0][3]).toMatchObject({
        initial: true,
        methodologyReleaseId: undefined,
        constructionGateAutonomy: 'gated',
      });
      await userEvent.click(screen.getByRole('button', { name: 'Retry version selection' }));
      await waitFor(() =>
        expect(screen.getByLabelText('AI-DLC version')).toHaveTextContent('stable'),
      );
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    },
  );
  it.each([
    { requestedReleaseId: 'candidate' },
    { intent: { id: 'i1', methodologyRelease: { releaseId: 'candidate' } } as Intent },
  ])('keeps a specific version blocked until the registry retry succeeds: %j', async (props) => {
    mocks.channels.mockRejectedValueOnce(new Error('Registry unavailable'));
    renderConfiguration(props);
    expect(await screen.findByRole('alert')).toHaveTextContent('Registry unavailable');
    expect(
      screen.getByRole('button', { name: /Use this configuration|Save version/ }),
    ).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Retry version selection' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Use this configuration|Save version/ }),
      ).toBeEnabled(),
    );
    expect(screen.getByLabelText('AI-DLC version')).toHaveTextContent('candidate');
  });
  it('reports a disabled-selection fallback and does not transfer autonomy to the default release', async () => {
    mocks.configure.mockRejectedValueOnce(
      new ApiError(400, 'Disabled', { code: 'release_selection_disabled' }),
    );
    renderConfiguration();
    await ready();
    await userEvent.click(screen.getByLabelText('AI-DLC version'));
    await userEvent.click(screen.getByRole('option', { name: 'candidate' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Autonomous construction' }));
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[1][3]).toMatchObject({
      initial: true,
      methodologyReleaseId: undefined,
      constructionGateAutonomy: 'gated',
    });
    expect(mocks.configured).toHaveBeenCalledWith(
      { id: 'i1', scope: 'feature' },
      { releaseSelectionFallback: true },
    );
  });
  it('keeps a requested stable release explicitly pinned', async () => {
    renderConfiguration({ requestedReleaseId: 'stable' });
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3].methodologyReleaseId).toBe('stable');
  });
  it('offers a hidden release only in version validation mode', async () => {
    mocks.releases.mockResolvedValue({
      releases: [release(), release('hidden', { visible: false })],
    });
    renderConfiguration({ requestedReleaseId: 'hidden', testReleaseMode: true });
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3]).toMatchObject({
      methodologyReleaseId: 'hidden',
      methodologyReleaseTest: true,
    });
  });
  it('does not offer native execution when copying another intent', async () => {
    mocks.nativeExecution = true;
    renderConfiguration({ fromIntentId: 'previous' });
    await ready();
    expect(screen.queryByLabelText('Engine')).not.toBeInTheDocument();
  });
  it('lets the member choose the native primary repository', async () => {
    mocks.nativeExecution = true;
    renderConfiguration();
    await ready();
    await userEvent.click(screen.getByLabelText('Engine'));
    await userEvent.click(screen.getByRole('option', { name: 'Native AI-DLC' }));
    await userEvent.click(screen.getByLabelText('Primary repository'));
    await userEvent.click(screen.getByRole('option', { name: 'owner/web' }));
    await userEvent.click(await ready());
    expect(mocks.configure.mock.calls[0][3].primaryRepo).toBe('owner/web');
  });
  it('blocks native configuration in a space without repositories', async () => {
    mocks.nativeExecution = true;
    renderConfiguration({ project: { id: 'p1', repos: [] } as unknown as Project });
    await ready();
    await userEvent.click(screen.getByLabelText('Engine'));
    await userEvent.click(screen.getByRole('option', { name: 'Native AI-DLC' }));
    expect(screen.getByRole('button', { name: 'Use this configuration' })).toBeDisabled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  describe('repository selection', () => {
    const threeRepos = {
      id: 'p1',
      repos: [
        { url: 'owner/api', role: 'primary' },
        { url: 'owner/web', role: 'secondary' },
        { url: 'owner/docs', role: 'secondary' },
      ],
    } as Project;
    it('marks every repository, locks the primary one and sends no selection by default', async () => {
      renderConfiguration({ project: threeRepos });
      await userEvent.click(await ready());
      const boxes = screen.getAllByRole('checkbox', { name: /owner\// });
      expect(boxes).toHaveLength(3);
      boxes.forEach((box) => expect(box).toBeChecked());
      expect(screen.getByRole('checkbox', { name: /owner\/api/ })).toBeDisabled();
      expect(mocks.configure.mock.calls[0][3]).not.toHaveProperty('repositories');
    });
    it('sends the chosen subset of a platform intent', async () => {
      renderConfiguration({ project: threeRepos });
      await ready();
      await userEvent.click(screen.getByRole('checkbox', { name: /owner\/web/ }));
      await userEvent.click(await ready());
      expect(mocks.configure.mock.calls[0][3].repositories).toEqual(['owner/api', 'owner/docs']);
    });
    it('keeps the chosen primary of a native intent selected', async () => {
      mocks.nativeExecution = true;
      renderConfiguration({ project: threeRepos });
      await ready();
      await userEvent.click(screen.getByRole('checkbox', { name: /owner\/docs/ }));
      await userEvent.click(screen.getByRole('checkbox', { name: /owner\/web/ }));
      await userEvent.click(screen.getByLabelText('Engine'));
      await userEvent.click(screen.getByRole('option', { name: 'Native AI-DLC' }));
      await userEvent.click(screen.getByLabelText('Primary repository'));
      await userEvent.click(screen.getByRole('option', { name: 'owner/docs' }));
      expect(screen.getByRole('checkbox', { name: /owner\/docs/ })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: /owner\/docs/ })).toBeDisabled();
      await userEvent.click(await ready());
      expect(mocks.configure.mock.calls[0][3]).toMatchObject({
        engine: 'native',
        primaryRepo: 'owner/docs',
        repositories: ['owner/api', 'owner/docs'],
      });
    });
    it('does not offer a choice for a space with one repository', async () => {
      renderConfiguration({
        project: { id: 'p1', repos: [{ url: 'owner/api', role: 'primary' }] },
      });
      await ready();
      expect(screen.queryByRole('checkbox', { name: /owner\// })).not.toBeInTheDocument();
    });
  });
});
