// What a change to the Microsoft Teams connection makes the open screens read
// again.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ api, ApiError: class ApiError extends Error {} }));

import { queryClient } from '@/lib/queryClient';
import { qk } from '@/lib/queryKeys';
import { teamsNotificationSettingsService } from './notificationSettings';

const isOutdated = (queryKey: readonly unknown[]) =>
  queryClient.getQueryState(queryKey)?.isInvalidated === true;

beforeEach(() => {
  queryClient.clear();
  api.post.mockResolvedValue({});
});

describe('a change to the Microsoft Teams connection', () => {
  it('makes the notification settings of every space and of the person outdated', async () => {
    queryClient.setQueryData(qk.spaceNotificationSettings('space1'), {});
    queryClient.setQueryData(qk.spaceNotificationSettings('space2'), {});
    queryClient.setQueryData(qk.personalNotificationSettings(), {});

    await teamsNotificationSettingsService.check(1);

    expect(isOutdated(qk.spaceNotificationSettings('space1'))).toBe(true);
    expect(isOutdated(qk.spaceNotificationSettings('space2'))).toBe(true);
    expect(isOutdated(qk.personalNotificationSettings())).toBe(true);
  });
});
