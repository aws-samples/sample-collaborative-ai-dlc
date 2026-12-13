import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ cleanup: vi.fn(), close: vi.fn(), openGraph: vi.fn() }));
vi.mock('../../shared/user-deletion.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createUserDeletionService: () => ({ cleanup: mocks.cleanup }),
}));
vi.mock('../../shared/user-deletion-clients.js', () => ({
  deletionDdb: {},
  openUserDeletionGraph: mocks.openGraph,
}));
import { handler } from '../index.js';

const scheduledEvent = { scheduledTime: '2026-11-29T01:00:00Z' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cleanup.mockReset();
  mocks.openGraph.mockResolvedValue({ g: {}, close: mocks.close });
  vi.stubEnv('NOTIFICATION_SETTINGS_TABLE', 'notification-settings-test');
});
afterEach(() => vi.unstubAllEnvs());

describe('scheduled user access cleanup', () => {
  it('surfaces partial failures as Lambda errors so the CloudWatch alarm detects them', async () => {
    mocks.cleanup.mockResolvedValue({ failures: 1, usersRemoved: 2 });
    await expect(handler(scheduledEvent)).rejects.toThrow('1 user access cleanups failed');
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('propagates directory failures and closes the graph connection', async () => {
    mocks.cleanup.mockRejectedValue(new Error('Directory unavailable'));
    await expect(handler(scheduledEvent)).rejects.toThrow('Directory unavailable');
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('returns the completed cleanup counts', async () => {
    mocks.cleanup.mockResolvedValue({ failures: 0, usersRemoved: 2, membershipsRemoved: 3 });
    await expect(handler(scheduledEvent)).resolves.toMatchObject({ failures: 0, usersRemoved: 2 });
    expect(mocks.cleanup).toHaveBeenCalledWith(scheduledEvent);
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('rejects an unsubstituted Scheduler placeholder before opening the graph', async () => {
    const event = { scheduledTime: '<aws.scheduler.scheduled-time>' };
    await expect(handler(event)).rejects.toThrow('A valid scheduledTime is required');
    expect(mocks.openGraph).not.toHaveBeenCalled();
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });
});
