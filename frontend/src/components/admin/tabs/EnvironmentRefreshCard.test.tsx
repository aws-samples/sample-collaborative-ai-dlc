import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const getRefresh = vi.fn();
const saveRefresh = vi.fn();
const runRefresh = vi.fn();

vi.mock('@/services/environments', () => ({
  environmentsService: {
    getRefresh: (...args: unknown[]) => getRefresh(...args),
    saveRefresh: (...args: unknown[]) => saveRefresh(...args),
    runRefresh: (...args: unknown[]) => runRefresh(...args),
  },
}));

import { EnvironmentRefreshCard } from './EnvironmentRefreshCard';

const RUN = {
  runId: 'manual:1',
  trigger: 'manual',
  requestedBy: 'admin@example.com',
  startedAt: '2026-12-16T10:00:00.000Z',
  completedAt: '2026-12-16T10:00:05.000Z',
  targets: [
    {
      environmentId: 'standard',
      outcome: 'started',
      revisionId: 'r-req-1',
      status: 'BUILDING',
      buildLogUrl: 'https://logs.example/standard',
    },
    { environmentId: 'go', outcome: 'busy', revisionId: 'r-draft', status: 'DRAFT' },
  ],
};

const SETTINGS = {
  enabled: true,
  frequency: 'weekly',
  day: 1,
  time: '03:00',
  timeZone: 'Europe/London',
  patchStandard: true,
  lastRun: RUN,
  updatedAt: '2026-12-15T09:00:00.000Z',
  updatedBy: 'admin@example.com',
};

const INPUT = {
  enabled: true,
  frequency: 'weekly',
  day: 1,
  time: '03:00',
  timeZone: 'Europe/London',
  patchStandard: true,
};

describe('EnvironmentRefreshCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRefresh.mockResolvedValue(SETTINGS);
    saveRefresh.mockImplementation(async (input) => ({ ...SETTINGS, ...input }));
    runRefresh.mockResolvedValue({ ...RUN, runId: 'manual:2' });
  });

  it('shows the schedule and what the last run did for each environment', async () => {
    render(<EnvironmentRefreshCard />);

    expect(await screen.findByText('Scheduled Refresh')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Refresh on a schedule' })).toBeChecked();
    expect(screen.getByLabelText('Time')).toHaveValue('03:00');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/London');
    expect(screen.getByText(/standard: build started/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'build log' })).toHaveAttribute(
      'href',
      'https://logs.example/standard',
    );
    expect(screen.getByText(/go: kept its current work/)).toBeInTheDocument();
  });

  it('saves a changed schedule', async () => {
    const user = userEvent.setup();
    render(<EnvironmentRefreshCard />);

    const enabled = await screen.findByRole('switch', { name: 'Refresh on a schedule' });
    const save = screen.getByRole('button', { name: 'Save schedule' });
    expect(save).toBeDisabled();
    await user.click(enabled);
    await user.click(save);

    await waitFor(() => expect(saveRefresh).toHaveBeenCalledWith({ ...INPUT, enabled: false }));
  });

  it('runs a refresh straight away and shows its outcome', async () => {
    const user = userEvent.setup();
    runRefresh.mockResolvedValue({
      ...RUN,
      runId: 'manual:2',
      targets: [{ environmentId: 'node', outcome: 'failed', error: 'compute disabled' }],
    });
    render(<EnvironmentRefreshCard />);

    await user.click(await screen.findByRole('button', { name: 'Run now' }));

    expect(runRefresh).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/node: not rebuilt, compute disabled/)).toBeInTheDocument();
  });

  it('asks for unsaved changes to be saved before Run now', async () => {
    const user = userEvent.setup();
    render(<EnvironmentRefreshCard />);

    await user.click(await screen.findByRole('switch', { name: 'Patch Standard' }));

    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  });

  it('shows an error when the schedule cannot be saved', async () => {
    const user = userEvent.setup();
    saveRefresh.mockRejectedValue(new Error('Unable to update the refresh schedule: denied'));
    render(<EnvironmentRefreshCard />);

    await user.click(await screen.findByRole('switch', { name: 'Refresh on a schedule' }));
    await user.click(screen.getByRole('button', { name: 'Save schedule' }));

    expect(
      await screen.findByText('Unable to update the refresh schedule: denied'),
    ).toBeInTheDocument();
  });
});
