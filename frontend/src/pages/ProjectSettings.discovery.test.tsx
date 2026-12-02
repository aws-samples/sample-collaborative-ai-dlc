import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';

// The real page, General tab and Discovery card, so saved values and the
// page's cached copy are exercised together. The other tabs are stubbed.
vi.mock('@/components/project-settings/MembersTab', () => ({ MembersTab: () => null }));
vi.mock('@/components/project-settings/AgentTab', () => ({ AgentTab: () => null }));
vi.mock('@/components/project-settings/EnvironmentTab', () => ({ EnvironmentTab: () => null }));
vi.mock('@/components/project-settings/RepositoriesTab', () => ({ RepositoriesTab: () => null }));
vi.mock('@/components/project-settings/TrackersTab', () => ({ TrackersTab: () => null }));
vi.mock('@/hooks/useProjectsCache', () => ({ invalidateProjects: vi.fn() }));

const service = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock('@/services/projects', () => ({ projectsService: service }));

import ProjectSettings, { clearSettingsCacheForTests } from './ProjectSettings';

const SPACE = {
  id: 'p1',
  name: 'Payments',
  description: '',
  discoverable: false,
  gitProvider: 'github',
  gitRepo: 'owner/repo',
  agentCli: 'kiro',
  kind: 'v2',
  userRole: 'owner',
  trackers: [],
  repos: [],
};

const renderSettings = () =>
  render(
    <MemoryRouter initialEntries={['/space/p1/settings']}>
      <Routes>
        <Route path="/space/:projectId/settings" element={<ProjectSettings />} />
      </Routes>
    </MemoryRouter>,
  );

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

beforeEach(() => {
  clearSettingsCacheForTests();
  service.get.mockReset().mockResolvedValue(SPACE);
  service.update
    .mockReset()
    .mockImplementation((id: string, input: object) => Promise.resolve({ id, ...input }));
});

describe('Space Settings → General: description and discovery', () => {
  it('keeps discovery on when only the description is edited after leaving and returning', async () => {
    const user = userEvent.setup();
    const first = renderSettings();
    await user.click(await screen.findByRole('switch', { name: 'Discoverable' }));
    await user.click(screen.getByRole('button', { name: 'Save Discovery' }));
    expect(service.update).toHaveBeenLastCalledWith('p1', { discoverable: true });
    first.unmount();

    // Return: the page starts from its cached copy while a fresh read is in flight.
    const fresh = deferred<typeof SPACE>();
    service.get.mockReturnValueOnce(fresh.promise);
    renderSettings();
    expect(await screen.findByRole('switch', { name: 'Discoverable' })).toBeChecked();
    fresh.resolve({ ...SPACE, discoverable: true });

    await user.type(screen.getByLabelText('Description'), 'Card payments');
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(service.update).toHaveBeenLastCalledWith('p1', { description: 'Card payments' });
    expect(screen.getByRole('switch', { name: 'Discoverable' })).toBeChecked();
  });

  it('shows a fresher setting than its cached copy and never saves the stale one', async () => {
    const user = userEvent.setup();
    const first = renderSettings();
    await screen.findByRole('switch', { name: 'Discoverable' });
    first.unmount(); // caches the space as private

    // Another Owner made it discoverable meanwhile.
    const fresh = deferred<typeof SPACE>();
    service.get.mockReturnValueOnce(fresh.promise);
    renderSettings();
    expect(await screen.findByRole('switch', { name: 'Discoverable' })).not.toBeChecked();
    fresh.resolve({ ...SPACE, discoverable: true, description: 'Card API' });
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Discoverable' })).toBeChecked());
    expect(screen.getByLabelText('Description')).toHaveValue('Card API');
    expect(screen.getByRole('button', { name: 'Save Discovery' })).toBeDisabled();

    await user.clear(screen.getByLabelText('Space Name'));
    await user.type(screen.getByLabelText('Space Name'), 'Payments platform');
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    expect(service.update).toHaveBeenCalledTimes(1);
    expect(service.update).toHaveBeenLastCalledWith('p1', { name: 'Payments platform' });
  });

  it('keeps saves that finish after leaving settings', async () => {
    const user = userEvent.setup();
    const discoverySaved = deferred<object>();
    const nameSaved = deferred<object>();
    service.update
      .mockReturnValueOnce(discoverySaved.promise)
      .mockReturnValueOnce(nameSaved.promise);
    const first = renderSettings();
    await user.click(await screen.findByRole('switch', { name: 'Discoverable' }));
    await user.click(screen.getByRole('button', { name: 'Save Discovery' }));
    await user.type(screen.getByLabelText('Space Name'), ' platform');
    await user.click(screen.getByRole('button', { name: 'Save Changes' }));
    first.unmount(); // left before either save came back
    await act(async () => {
      discoverySaved.resolve({ id: 'p1', discoverable: true });
      nameSaved.resolve({ id: 'p1', name: 'Payments platform' });
    });

    const fresh = deferred<typeof SPACE>();
    service.get.mockReturnValueOnce(fresh.promise);
    renderSettings();
    expect(await screen.findByRole('switch', { name: 'Discoverable' })).toBeChecked();
    expect(screen.getByLabelText('Space Name')).toHaveValue('Payments platform');
  });
});
