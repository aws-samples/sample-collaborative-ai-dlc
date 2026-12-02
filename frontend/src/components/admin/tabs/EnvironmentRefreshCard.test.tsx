import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const capabilities = vi.fn();
const getRefresh = vi.fn();
const saveRefresh = vi.fn();
const runRefresh = vi.fn();

vi.mock('@/services/environments', () => ({
  environmentsService: {
    capabilities: (...args: unknown[]) => capabilities(...args),
    getRefresh: (...args: unknown[]) => getRefresh(...args),
    saveRefresh: (...args: unknown[]) => saveRefresh(...args),
    runRefresh: (...args: unknown[]) => runRefresh(...args),
  },
}));

import { EnvironmentRefreshCard } from './EnvironmentRefreshCard';

const SETTINGS = {
  schedule: { frequency: 'weekly', day: 1, time: '03:00', timeZone: 'Europe/London' },
  patchStandard: true,
  rebuildDependents: true,
  publishMode: 'off',
  nextRunAt: '2026-11-30T03:00:00.000Z',
  pendingRun: null,
  lastRun: {
    runId: 'run-1',
    trigger: 'manual',
    requestedBy: 'admin@example.com',
    startedAt: '2026-11-27T10:00:00.000Z',
    started: [{ environmentId: 'standard', revisionId: 'r-1', reason: 'os-patch' }],
    skipped: [],
  },
  lastFollow: null,
  updatedAt: '2026-11-26T09:00:00.000Z',
  updatedBy: 'admin@example.com',
};

describe('EnvironmentRefreshCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capabilities.mockResolvedValue({ refresh: true, combinations: [] });
    getRefresh.mockResolvedValue(SETTINGS);
    saveRefresh.mockImplementation(async (input) => ({ ...SETTINGS, ...input }));
    runRefresh.mockResolvedValue({
      ...SETTINGS,
      pendingRun: { requestedBy: 'admin@example.com', requestedAt: '2026-11-27T12:00:00.000Z' },
    });
  });

  it('renders nothing when the deployment does not enable refresh', async () => {
    capabilities.mockResolvedValue({ refresh: false, combinations: [] });
    const { container } = render(<EnvironmentRefreshCard />);

    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    expect(getRefresh).not.toHaveBeenCalled();
  });

  it('shows the schedule and the last run', async () => {
    render(<EnvironmentRefreshCard />);

    expect(await screen.findByText('Scheduled Refresh')).toBeInTheDocument();
    expect(screen.getByLabelText('Time')).toHaveValue('03:00');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/London');
    expect(screen.getByText(/1 build started/)).toBeInTheDocument();
  });

  it('saves a changed setting', async () => {
    const user = userEvent.setup();
    render(<EnvironmentRefreshCard />);

    const rebuild = await screen.findByRole('switch', { name: 'Rebuild dependents' });
    const save = screen.getByRole('button', { name: 'Save schedule' });
    expect(save).toBeDisabled();
    await user.click(rebuild);
    await user.click(save);

    await waitFor(() =>
      expect(saveRefresh).toHaveBeenCalledWith({
        schedule: SETTINGS.schedule,
        patchStandard: true,
        rebuildDependents: false,
        publishMode: 'off',
      }),
    );
  });

  it('offers to save settings that were never saved', async () => {
    getRefresh.mockResolvedValue({ ...SETTINGS, updatedAt: null, updatedBy: null });
    render(<EnvironmentRefreshCard />);

    expect(await screen.findByText(/Not saved yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  });

  it('shows the environments a base update could not rebuild', async () => {
    getRefresh.mockResolvedValue({
      ...SETTINGS,
      lastFollow: {
        completedAt: '2026-11-27T11:00:00.000Z',
        started: [],
        skipped: [
          {
            environmentId: 'team-instances',
            reason: 'failed',
            code: 'INSTANCES_COMPUTE_NOT_CONFIGURED',
            error: 'Instances compute is not configured',
            baseRevisionId: 'r-std-2',
          },
        ],
      },
    });
    render(<EnvironmentRefreshCard />);

    expect(await screen.findByText(/0 rebuilds started/)).toBeInTheDocument();
    expect(
      screen.getByText(/team-instances could not be rebuilt on its base: Instances compute/),
    ).toBeInTheDocument();
  });

  it('explains the selected publish mode', async () => {
    getRefresh.mockResolvedValue({ ...SETTINGS, publishMode: 'known-findings' });
    render(<EnvironmentRefreshCard />);

    expect(await screen.findByLabelText('Publish automatically')).toHaveTextContent(
      'When no new findings',
    );
    expect(screen.getByText(/matched by CVE and package/)).toBeInTheDocument();
  });

  it('runs a refresh on demand, but not over unsaved changes', async () => {
    const user = userEvent.setup();
    render(<EnvironmentRefreshCard />);

    const run = await screen.findByRole('button', { name: 'Run now' });
    await user.click(run);
    await waitFor(() => expect(runRefresh).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/starts within five minutes/)).toBeInTheDocument();

    await user.click(screen.getByRole('switch', { name: 'Patch Standard' }));
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  });
});
