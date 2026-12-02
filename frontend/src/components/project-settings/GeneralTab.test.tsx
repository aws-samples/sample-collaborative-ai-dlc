import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Project } from '@/services/projects';

const update = vi.hoisted(() => vi.fn());
vi.mock('@/services/projects', () => ({ projectsService: { update } }));
vi.mock('@/hooks/useProjectsCache', () => ({ invalidateProjects: vi.fn() }));

import { GeneralTab } from './GeneralTab';

const project = {
  id: 'p1',
  name: 'Payments',
  description: 'Card payments',
  kind: 'v2',
  trackers: [],
} as unknown as Project;
const onProjectUpdated = vi.fn();
const saveButton = () => screen.getByRole('button', { name: 'Save Changes' });

beforeEach(() => {
  update.mockReset().mockImplementation((_id, input) => Promise.resolve({ id: 'p1', ...input }));
  onProjectUpdated.mockReset();
});

describe('GeneralTab: name and description', () => {
  it('is read-only for Members', () => {
    render(<GeneralTab project={project} canEdit={false} onProjectUpdated={onProjectUpdated} />);
    expect(screen.getByLabelText('Description')).toHaveValue('Card payments');
    expect(screen.getByLabelText('Description')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
  });

  it('describes the field and ignores edits that only add spaces', async () => {
    render(<GeneralTab project={project} canEdit onProjectUpdated={onProjectUpdated} />);
    const field = screen.getByLabelText('Description');
    expect(field).toHaveAccessibleDescription(/Shown with the space in Browse spaces/);
    await userEvent.type(field, '  ');
    expect(saveButton()).toBeDisabled();
  });

  it('saves name and description together, and can clear the description', async () => {
    render(<GeneralTab project={project} canEdit onProjectUpdated={onProjectUpdated} />);
    await userEvent.type(screen.getByLabelText('Space Name'), ' API');
    await userEvent.clear(screen.getByLabelText('Description'));
    await userEvent.click(saveButton());
    expect(update).toHaveBeenCalledWith('p1', { name: 'Payments API', description: '' });
    expect(onProjectUpdated).toHaveBeenCalledWith({ name: 'Payments API', description: '' });
  });

  it('keeps what was typed when the save fails', async () => {
    update.mockRejectedValueOnce(new Error('Network down'));
    render(<GeneralTab project={project} canEdit onProjectUpdated={onProjectUpdated} />);
    await userEvent.type(screen.getByLabelText('Description'), ' team');
    await userEvent.click(saveButton());
    expect(await screen.findByText('Network down')).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toHaveValue('Card payments team');
    expect(onProjectUpdated).not.toHaveBeenCalled();
  });
});
