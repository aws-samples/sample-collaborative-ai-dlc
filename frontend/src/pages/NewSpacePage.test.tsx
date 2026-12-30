import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { act, render, screen, waitFor } from '@/test/query';
import { queryClient } from '@/lib/queryClient';
import { refreshProjects, useProjectsCache } from '@/hooks/useProjectsCache';
import { projectsService, type Project } from '@/services/projects';
import NewSpacePage from './NewSpacePage';

vi.mock('@/services/projects', () => ({
  projectsService: { list: vi.fn(), get: vi.fn() },
}));
vi.mock('@/services/intents', () => ({
  intentsService: { list: vi.fn(async () => []) },
}));
vi.mock('@/components/CreateSpaceWizard', () => ({
  CreateSpaceWizard: ({ onCreated }: { onCreated: (projectId: string) => void }) => (
    <button type="button" onClick={() => onCreated('new')}>
      finish
    </button>
  ),
}));

const space = (id: string): Project => ({
  id,
  name: `Space ${id}`,
  kind: 'v2',
  gitProvider: 'github',
  gitRepo: `example/${id}`,
  agentCli: 'codex',
  trackers: [],
  createdAt: '2026-12-30T10:00:00.000Z',
});

function SpaceNames() {
  const { projects } = useProjectsCache();
  return <output>{projects.map(({ project }) => project.name).join(', ')}</output>;
}

describe('NewSpacePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    sessionStorage.clear();
  });

  it('lists a created space while the space list does not return it yet', async () => {
    vi.mocked(projectsService.list).mockResolvedValue([space('old')]);
    vi.mocked(projectsService.get).mockImplementation(async (id) => space(id));
    render(
      <MemoryRouter>
        <NewSpacePage />
        <SpaceNames />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Space old'));

    await act(async () => screen.getByRole('button', { name: 'finish' }).click());
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Space old, Space new'),
    );

    // The list caught up: the space is there once.
    vi.mocked(projectsService.list).mockResolvedValue([space('old'), space('new')]);
    await act(() => refreshProjects());
    expect(screen.getByRole('status').textContent).toBe('Space old, Space new');

    // Deleted (or access lost) right after creation: it does not come back.
    vi.mocked(projectsService.list).mockResolvedValue([space('old')]);
    vi.mocked(projectsService.get).mockRejectedValue(
      Object.assign(new Error('Access denied'), { status: 403 }),
    );
    await act(() => refreshProjects());
    expect(screen.getByRole('status').textContent).toBe('Space old');
  });
});
