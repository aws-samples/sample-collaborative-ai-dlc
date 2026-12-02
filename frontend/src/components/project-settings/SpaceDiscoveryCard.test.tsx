import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Project } from '@/services/projects';

const update = vi.hoisted(() => vi.fn());
vi.mock('@/services/projects', () => ({ projectsService: { update } }));
vi.mock('@/hooks/useProjectsCache', () => ({ invalidateProjects: vi.fn() }));

import { SpaceDiscoveryCard } from './SpaceDiscoveryCard';

const project = { id: 'p1', name: 'Payments', trackers: [] } as unknown as Project;
const onProjectUpdated = vi.fn();

beforeEach(() => {
  update.mockReset().mockImplementation((_id, input) => Promise.resolve({ id: 'p1', ...input }));
  onProjectUpdated.mockReset();
});

describe('SpaceDiscoveryCard', () => {
  it('starts private and saves only the switch', async () => {
    render(<SpaceDiscoveryCard project={project} canEdit onProjectUpdated={onProjectUpdated} />);
    const toggle = screen.getByRole('switch', { name: 'Discoverable' });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByLabelText('Description')).not.toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save Discovery' });
    expect(save).toBeDisabled();
    await userEvent.click(toggle);
    await userEvent.click(save);
    expect(update).toHaveBeenCalledWith('p1', { discoverable: true });
    expect(onProjectUpdated).toHaveBeenCalledWith({ discoverable: true });
  });

  it('is read-only for Members', () => {
    render(
      <SpaceDiscoveryCard
        project={{ ...project, discoverable: true }}
        canEdit={false}
        onProjectUpdated={onProjectUpdated}
      />,
    );
    expect(screen.getByRole('switch', { name: 'Discoverable' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Discoverable' })).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Save Discovery' })).not.toBeInTheDocument();
  });

  it('follows a fresher copy of the space until the Owner flips the switch', () => {
    const { rerender } = render(
      <SpaceDiscoveryCard project={project} canEdit onProjectUpdated={onProjectUpdated} />,
    );
    expect(screen.getByRole('switch', { name: 'Discoverable' })).not.toBeChecked();
    rerender(
      <SpaceDiscoveryCard
        project={{ ...project, discoverable: true }}
        canEdit
        onProjectUpdated={onProjectUpdated}
      />,
    );
    expect(screen.getByRole('switch', { name: 'Discoverable' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save Discovery' })).toBeDisabled();
  });
});
