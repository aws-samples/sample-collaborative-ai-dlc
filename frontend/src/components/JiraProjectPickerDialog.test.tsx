import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/services/api';
import { trackersService } from '@/services/trackers';

const listExternalProjects = vi.hoisted(() => vi.fn());
vi.mock('@/services/trackers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/trackers')>();
  return { ...actual, trackersService: { listExternalProjects } };
});

import { JiraProjectPickerDialog, type JiraProjectSelection } from './JiraProjectPickerDialog';

const PROJECTS = [
  { key: 'ENG', name: 'Engineering', displayKey: 'ENG', projectTypeKey: 'software' },
  { key: 'IDEAS', name: 'Product Ideas', displayKey: 'IDEAS', projectTypeKey: 'product_discovery' },
  { key: 'OPS', name: 'Operations', displayKey: 'OPS', projectTypeKey: 'service_desk' },
];

beforeEach(() => {
  listExternalProjects.mockReset();
  listExternalProjects.mockResolvedValue(PROJECTS);
});

describe('JiraProjectPickerDialog', () => {
  it('reconnects a renamed project by ID and excludes other projects', async () => {
    const renamed = { id: '10000', key: 'NEW', name: 'Renamed project' };
    listExternalProjects.mockResolvedValue([
      renamed,
      { id: '20000', key: 'OLD', name: 'Different project' },
    ]);
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    render(
      <JiraProjectPickerDialog
        open
        projectKey="OLD"
        projectId="10000"
        onOpenChange={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    await userEvent.click(await screen.findByRole('radio', { name: /Renamed project/ }));
    expect(screen.queryByText('Different project')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onConfirm).toHaveBeenCalledWith(renamed);
  });

  it('searches by name or key, labels project types and binds the chosen one', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    render(<JiraProjectPickerDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} />);

    const search = await screen.findByRole('textbox', { name: 'Search Jira projects' });
    await userEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByText(/· Product Discovery/)).toBeInTheDocument();
    // Nothing is preselected, so Add can't bind an unseen first project.
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();

    await userEvent.type(search, 'idea');
    expect(screen.queryByText('Engineering')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio'));
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(onConfirm).toHaveBeenCalledWith(PROJECTS[1]);

    await userEvent.clear(search);
    await userEvent.type(search, 'ops');
    expect(screen.getByText('Operations')).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, 'zzz');
    expect(screen.getByText('No projects match "zzz".')).toBeInTheDocument();
  });
  it('clears a selection the search hides, so Add cannot submit an unseen project', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    render(<JiraProjectPickerDialog open onOpenChange={vi.fn()} onConfirm={onConfirm} />);
    const search = await screen.findByRole('textbox', { name: 'Search Jira projects' });
    await userEvent.click(screen.getByRole('checkbox'));
    const add = screen.getByRole('button', { name: 'Add' });

    await userEvent.click(screen.getByRole('radio', { name: /Engineering/ }));
    expect(add).toBeEnabled();

    await userEvent.type(search, 'ops');
    expect(screen.queryByText('Engineering')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Operations/ })).not.toBeChecked();
    expect(add).toBeDisabled();

    await userEvent.clear(search);
    await userEvent.type(search, 'zzz');
    expect(add).toBeDisabled();

    await userEvent.clear(search);
    await userEvent.type(search, 'ops');
    await userEvent.click(screen.getByRole('radio', { name: /Operations/ }));
    await userEvent.click(add);
    expect(onConfirm).toHaveBeenCalledWith(PROJECTS[2]);
  });

  it('keeps a selection the search still shows', async () => {
    render(<JiraProjectPickerDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} />);
    const search = await screen.findByRole('textbox', { name: 'Search Jira projects' });
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('radio', { name: /Engineering/ }));
    await userEvent.type(search, 'eng');
    expect(screen.getByRole('radio', { name: /Engineering/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
  });
});

const project = { key: 'CAREER', name: 'Career Compass' };
const expiredGrant = () => new ApiError(401, 'Jira authorization required', { reconnect: true });

describe('optional inline Jira picker', () => {
  it.each([{ projects: PROJECTS }, { projects: [] }])(
    'does not offer to connect when projects load successfully: %j',
    async ({ projects }) => {
      listExternalProjects.mockResolvedValue(projects);
      const onAuthorize = vi.fn();
      render(
        <JiraProjectPickerDialog
          inline
          open
          selection={{ project: null, confirmed: false }}
          onSelectionChange={vi.fn()}
          onAuthorize={onAuthorize}
        />,
      );
      expect(screen.queryByRole('button', { name: 'Connect Jira' })).not.toBeInTheDocument();
      if (projects.length) await screen.findByRole('radio', { name: /Engineering/ });
      else await screen.findByText(/No Jira projects accessible/);
      expect(screen.queryByRole('button', { name: 'Connect Jira' })).not.toBeInTheDocument();
      expect(onAuthorize).not.toHaveBeenCalled();
    },
  );

  it('requests delegation only for a selected project and clears consent when the project changes', async () => {
    function Picker() {
      const [selection, setSelection] = useState<JiraProjectSelection>({
        project: null,
        confirmed: false,
      });
      return (
        <JiraProjectPickerDialog
          inline
          open
          selection={selection}
          onSelectionChange={setSelection}
        />
      );
    }
    render(<Picker />);
    await screen.findByRole('radio', { name: /Engineering/ });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: /Engineering/ }));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('checkbox')).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: /Operations/ }));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    await userEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('checkbox')).toBeChecked();
    await userEvent.type(screen.getByRole('textbox', { name: 'Search Jira projects' }), 'eng');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('offers Connect Jira when the returned connection still needs authorization', async () => {
    listExternalProjects.mockRejectedValue(expiredGrant());
    const onAuthorize = vi.fn().mockResolvedValue(undefined);
    render(
      <JiraProjectPickerDialog
        inline
        open
        autoAuthorize={false}
        selection={{ project: null, confirmed: false }}
        onSelectionChange={vi.fn()}
        onAuthorize={onAuthorize}
      />,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Connect Jira' }));
    expect(onAuthorize).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('does not offer to connect for an unrelated loading error', async () => {
    listExternalProjects.mockRejectedValue(new ApiError(503, 'Jira unavailable'));
    render(
      <JiraProjectPickerDialog
        inline
        open
        selection={{ project: null, confirmed: false }}
        onSelectionChange={vi.fn()}
        onAuthorize={vi.fn()}
      />,
    );
    await screen.findByText('Jira unavailable');
    expect(screen.queryByRole('button', { name: 'Connect Jira' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });
});

describe('Jira project picker authorization', () => {
  beforeEach(() => {
    vi.mocked(trackersService.listExternalProjects).mockReset().mockResolvedValue([project]);
  });
  it('preserves dialog choices when the authorization callback changes and uses the latest callback', async () => {
    const user = userEvent.setup();
    const onAuthorize = vi.fn().mockResolvedValue(undefined);
    const nextOnAuthorize = vi.fn().mockResolvedValue(undefined);
    const props = { open: true, onOpenChange: vi.fn(), onConfirm: vi.fn() };
    const view = render(<JiraProjectPickerDialog {...props} onAuthorize={onAuthorize} />);
    await user.type(await screen.findByRole('textbox', { name: 'Search Jira projects' }), 'career');
    await user.click(screen.getByRole('radio', { name: /Career Compass/ }));
    await user.click(screen.getByRole('checkbox'));

    view.rerender(<JiraProjectPickerDialog {...props} onAuthorize={nextOnAuthorize} />);
    expect(trackersService.listExternalProjects).toHaveBeenCalledOnce();
    expect(screen.getByRole('textbox', { name: 'Search Jira projects' })).toHaveValue('career');
    expect(screen.getByRole('radio', { name: /Career Compass/ })).toBeChecked();
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Connect another Jira account' }));
    expect(nextOnAuthorize).toHaveBeenCalledOnce();
    expect(onAuthorize).not.toHaveBeenCalled();
  });

  it('uses the latest authorization callback if an in-flight project request requires a new grant', async () => {
    let rejectProjects!: (error: Error) => void;
    vi.mocked(trackersService.listExternalProjects).mockReturnValue(
      new Promise((_, reject) => {
        rejectProjects = reject;
      }),
    );
    const onAuthorize = vi.fn().mockResolvedValue(undefined);
    const nextOnAuthorize = vi.fn().mockResolvedValue(undefined);
    const props = { open: true, onOpenChange: vi.fn(), onConfirm: vi.fn() };
    const view = render(<JiraProjectPickerDialog {...props} onAuthorize={onAuthorize} />);
    view.rerender(<JiraProjectPickerDialog {...props} onAuthorize={nextOnAuthorize} />);
    expect(trackersService.listExternalProjects).toHaveBeenCalledOnce();

    await act(async () => rejectProjects(expiredGrant()));
    expect(nextOnAuthorize).toHaveBeenCalledOnce();
    expect(nextOnAuthorize.mock.calls[0][0].aborted).toBe(false);
    expect(onAuthorize).not.toHaveBeenCalled();
    expect(screen.getByText('Connecting to Jira…')).toBeInTheDocument();
    view.unmount();
    expect(nextOnAuthorize.mock.calls[0][0].aborted).toBe(true);
  });

  it('authorizes automatically when listing projects requires a new grant', async () => {
    vi.mocked(trackersService.listExternalProjects).mockRejectedValue(expiredGrant());
    const onAuthorize = vi.fn().mockResolvedValue(undefined);
    render(
      <JiraProjectPickerDialog
        open
        onOpenChange={vi.fn()}
        onConfirm={vi.fn()}
        onAuthorize={onAuthorize}
      />,
    );
    await screen.findByText('Connecting to Jira…');
    expect(onAuthorize).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: /Reconnect/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  });

  it('shows an add-project failure and lets the user retry without starting OAuth', async () => {
    const onAuthorize = vi.fn();
    const onOpenChange = vi.fn();
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to save tracker binding'))
      .mockResolvedValueOnce(undefined);
    render(
      <JiraProjectPickerDialog
        open
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
        onAuthorize={onAuthorize}
      />,
    );
    await screen.findByText(project.name);
    fireEvent.click(screen.getByRole('radio'));
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('Failed to save tracker binding');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onAuthorize).not.toHaveBeenCalled();
  });

  it.each([
    new ApiError(503, 'Jira unavailable', { reconnect: false }),
    new ApiError(403, 'Access denied'),
    new Error('Network unavailable'),
  ])('does not start authorization for an unrelated failure: %s', async (error) => {
    vi.mocked(trackersService.listExternalProjects).mockRejectedValue(error);
    const onAuthorize = vi.fn();
    render(
      <JiraProjectPickerDialog
        open
        onOpenChange={vi.fn()}
        onConfirm={vi.fn()}
        onAuthorize={onAuthorize}
      />,
    );
    await screen.findByText(error.message);
    expect(onAuthorize).not.toHaveBeenCalled();
  });

  it('shows an OAuth-start failure and lets the user close the picker', async () => {
    vi.mocked(trackersService.listExternalProjects).mockRejectedValue(expiredGrant());
    const onAuthorize = vi.fn().mockRejectedValue(new Error('OAuth app unavailable'));
    render(
      <JiraProjectPickerDialog
        open
        onOpenChange={vi.fn()}
        onConfirm={vi.fn()}
        onAuthorize={onAuthorize}
      />,
    );
    await screen.findByText('OAuth app unavailable');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(onAuthorize).toHaveBeenCalledOnce();
  });

  it('adds a project with a valid connection without starting OAuth', async () => {
    const onAuthorize = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    render(
      <JiraProjectPickerDialog
        open
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
        onAuthorize={onAuthorize}
      />,
    );
    await screen.findByText(project.name);
    expect(screen.getByRole('button', { name: 'Connect another Jira account' })).toBeEnabled();
    fireEvent.click(screen.getByRole('radio'));
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onConfirm).toHaveBeenCalledWith(project);
    expect(onAuthorize).not.toHaveBeenCalled();
  });
});
