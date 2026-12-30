import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  updateSettings: vi.fn(),
  listArchived: vi.fn(),
  restore: vi.fn(),
  deletePermanently: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('@/services/agents', () => ({
  agentsService: {
    getArchiveDeletedSpaces: mocks.getSetting,
    updateSettings: mocks.updateSettings,
  },
}));
vi.mock('@/services/projects', () => ({
  projectsService: {
    listArchived: mocks.listArchived,
    restore: mocks.restore,
    deletePermanently: mocks.deletePermanently,
  },
}));
vi.mock('@/hooks/useProjectsCache', () => ({ invalidateProjects: mocks.invalidate }));

import { SpaceDeletionCard } from './SpaceDeletionCard';

const RETAIL = {
  id: 'retail',
  name: 'Retail',
  archivedAt: '2026-12-01T10:00:00.000Z',
  archivedBy: 'owner@example.com',
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSetting.mockResolvedValue({ archiveDeletedSpaces: false });
  mocks.listArchived.mockResolvedValue([RETAIL]);
});

describe('SpaceDeletionCard', () => {
  it('turns archiving on and keeps the saved value when a save fails', async () => {
    mocks.updateSettings
      .mockResolvedValueOnce({ saved: true })
      .mockRejectedValueOnce(new Error('unavailable'));
    render(<SpaceDeletionCard />);
    const toggle = await screen.findByRole('switch', { name: /Archive spaces instead/ });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(mocks.updateSettings).toHaveBeenCalledWith({ archiveDeletedSpaces: true });
    await userEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
    expect(toggle).toBeChecked();
  });

  it('restores a space and refreshes the space list', async () => {
    render(<SpaceDeletionCard />);
    expect(await screen.findByText(/by owner@example.com/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restore Retail' }));
    expect(await screen.findByText('No archived spaces.')).toBeInTheDocument();
    expect(mocks.restore).toHaveBeenCalledExactlyOnceWith('retail');
    expect(mocks.invalidate).toHaveBeenCalledOnce();
  });

  it('deletes permanently only after confirmation and keeps the space when that fails', async () => {
    mocks.deletePermanently
      .mockRejectedValueOnce(new Error('Retry the delete.'))
      .mockResolvedValueOnce(undefined);
    render(<SpaceDeletionCard />);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Retail permanently' }));
    expect(mocks.deletePermanently).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog', { name: 'Delete Retail permanently?' });
    const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' });
    await userEvent.click(confirm);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Retry the delete.');
    await userEvent.click(confirm);
    expect(await screen.findByText('No archived spaces.')).toBeInTheDocument();
  });

  it('does not report a failed read as an empty archive', async () => {
    mocks.listArchived.mockRejectedValue(new Error('down'));
    render(<SpaceDeletionCard />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load archived spaces.');
    expect(screen.queryByText('No archived spaces.')).not.toBeInTheDocument();
  });
});
