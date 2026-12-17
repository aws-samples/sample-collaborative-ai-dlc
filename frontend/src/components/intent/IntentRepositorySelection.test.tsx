import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Project } from '@/services/projects';
import type { Intent } from '@/services/intents';
import { ApiError } from '@/services/api';
import { IntentRepositorySelection } from './IntentRepositorySelection';

const project = {
  id: 'p1',
  repos: [
    { url: 'owner/api', role: 'primary' },
    { url: 'owner/web', role: 'secondary' },
    { url: 'owner/docs', role: 'secondary' },
  ],
} as Project;
const renderSelection = (
  intent: Partial<Intent> = {},
  onSave = vi.fn().mockResolvedValue(undefined),
) => {
  render(
    <IntentRepositorySelection
      project={project}
      intent={{ id: 'i1', status: 'DRAFT', ...intent } as Intent}
      disabled={false}
      onSave={onSave}
    />,
  );
  return onSave;
};
const save = () => screen.getByRole('button', { name: 'Save repositories' });

describe('draft repository selection', () => {
  it('marks every repository when the draft has no selection and locks the primary one', () => {
    renderSelection();
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(3);
    boxes.forEach((box) => expect(box).toBeChecked());
    expect(screen.getByRole('checkbox', { name: /owner\/api/ })).toBeDisabled();
    expect(save()).toBeDisabled();
  });
  it('shows the saved selection and sends only a change', async () => {
    const onSave = renderSelection({ repos: ['owner/api', 'owner/docs'] });
    expect(screen.getByRole('checkbox', { name: /owner\/web/ })).not.toBeChecked();
    expect(save()).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /owner\/web/ }));
    await userEvent.click(save());
    expect(onSave).toHaveBeenCalledWith(['owner/api', 'owner/web', 'owner/docs']);
    await userEvent.click(screen.getByRole('checkbox', { name: /owner\/web/ }));
    expect(save()).toBeDisabled();
    expect(onSave).toHaveBeenCalledTimes(1);
  });
  it('keeps the primary repository of a native intent selected', async () => {
    const onSave = renderSelection({
      engine: 'native',
      primaryRepo: 'owner/docs',
      repos: ['owner/docs', 'owner/web'],
    });
    expect(screen.getByRole('checkbox', { name: /owner\/docs/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /owner\/api/ })).toBeEnabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /owner\/web/ }));
    await userEvent.click(save());
    expect(onSave).toHaveBeenCalledWith(['owner/docs']);
  });
  it('explains a settings_locked refusal', async () => {
    const onSave = vi
      .fn()
      .mockRejectedValue(new ApiError(409, 'locked', { code: 'settings_locked' }));
    renderSelection({}, onSave);
    await userEvent.click(screen.getByRole('checkbox', { name: /owner\/web/ }));
    await userEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The repositories are fixed once the intent starts.',
    );
    await waitFor(() => expect(save()).toBeEnabled());
  });
  it('is read-only after the start and lists the saved repositories only', () => {
    renderSelection({ status: 'RUNNING', repos: ['owner/api', 'owner/docs'] });
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    boxes.forEach((box) => {
      expect(box).toBeChecked();
      expect(box).toBeDisabled();
    });
    expect(screen.queryByRole('checkbox', { name: /owner\/web/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save repositories' })).not.toBeInTheDocument();
  });
  it('offers no choice for a space with one repository', () => {
    render(
      <IntentRepositorySelection
        project={
          {
            id: 'p1',
            repos: [{ url: 'owner/api', role: 'primary' }],
          } as Project
        }
        intent={{ id: 'i1', status: 'DRAFT' } as Intent}
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
