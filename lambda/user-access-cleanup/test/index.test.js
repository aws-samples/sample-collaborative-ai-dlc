import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ cleanup: vi.fn(), close: vi.fn() }));
vi.mock('../../shared/user-deletion.js', () => ({
  createUserDeletionService: () => ({ cleanup: mocks.cleanup }),
}));
vi.mock('../../shared/user-deletion-clients.js', () => ({
  deletionDdb: {},
  openUserDeletionGraph: async () => ({ g: {}, close: mocks.close }),
}));
import { handler } from '../index.js';

beforeEach(() => vi.clearAllMocks());

describe('scheduled user access cleanup', () => {
  it('surfaces partial failures as Lambda errors so the CloudWatch alarm detects them', async () => {
    mocks.cleanup.mockResolvedValue({ failures: 1, usersRemoved: 2 });
    await expect(handler({})).rejects.toThrow('1 user access cleanups failed');
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('propagates directory failures and closes the graph connection', async () => {
    mocks.cleanup.mockRejectedValue(new Error('Directory unavailable'));
    await expect(handler({})).rejects.toThrow('Directory unavailable');
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('returns the completed cleanup counts', async () => {
    mocks.cleanup.mockResolvedValue({ failures: 0, usersRemoved: 2, membershipsRemoved: 3 });
    const event = { scheduledTime: '2026-11-29T01:00:00Z' };
    await expect(handler(event)).resolves.toMatchObject({ failures: 0, usersRemoved: 2 });
    expect(mocks.cleanup).toHaveBeenCalledWith(event);
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});
