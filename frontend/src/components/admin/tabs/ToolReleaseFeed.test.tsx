import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const update = vi.fn();
const checkReleases = vi.fn();

vi.mock('@/services/environments', () => ({
  toolsService: {
    update: (...args: unknown[]) => update(...args),
    checkReleases: (...args: unknown[]) => checkReleases(...args),
  },
}));

import { ToolReleaseFeedPanel } from './ToolReleaseFeed';
import type { ManagedTool, ToolReleaseFeed } from '@/services/environments';

const FEED: ToolReleaseFeed = {
  enabled: true,
  source: { type: 'github-tags', repository: 'example/tool' },
  tagPattern: String.raw`^v(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$`,
  track: 'minor',
  versionTemplate: '{major}.{minor}.{patch}',
  urlTemplate: 'https://example.com/{tag}/tool-{arch}.tar.gz',
  checksum: { algorithm: 'sha256', urlTemplate: '{url}.sha256' },
  architectures: {},
  autoPublish: true,
  autoRecommend: false,
};

const tool = (patch: Partial<ManagedTool> = {}): ManagedTool => ({
  toolId: 'tool',
  name: 'Tool',
  description: '',
  category: 'cli',
  publisher: 'Example',
  system: false,
  recommendedVersionId: 'tv-1',
  versions: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...patch,
});

describe('ToolReleaseFeedPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    update.mockResolvedValue(tool());
    checkReleases.mockResolvedValue(tool());
  });

  it('sets up a feed for a family without one', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn().mockResolvedValue(undefined);
    render(<ToolReleaseFeedPanel tool={tool()} disabled={false} onChanged={onChanged} />);

    expect(screen.getByText(/added by hand/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Set up feed' }));
    await user.type(screen.getByLabelText('Repository'), 'example/tool');
    await user.type(screen.getByLabelText('Download URL'), 'https://example.com/x.tar.gz');
    await user.click(screen.getByRole('button', { name: 'Save feed' }));

    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0][1].releaseFeed).toMatchObject({
      enabled: true,
      source: { type: 'github-tags', repository: 'example/tool' },
      track: 'patch',
      autoPublish: false,
      autoRecommend: false,
    });
    expect(onChanged).toHaveBeenCalled();
  });

  it('shows the feed and its last check, and checks on demand', async () => {
    const user = userEvent.setup();
    render(
      <ToolReleaseFeedPanel
        tool={tool({
          releaseFeed: FEED,
          releaseCheck: {
            checkedAt: '2026-12-01T10:00:00.000Z',
            results: [
              { architecture: 'arm64', current: '1.2.0', latest: '1.3.1', status: 'DRAFTED' },
              { status: 'FEED_FAILED', detail: 'api.github.com answered HTTP 403' },
            ],
          },
        })}
        disabled={false}
        onChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByText('Following')).toBeInTheDocument();
    expect(
      screen.getByText(/minor and patch releases .* publishes when ready/),
    ).toBeInTheDocument();
    expect(screen.getByText('arm64 · 1.2.0 → 1.3.1 · drafted')).toBeInTheDocument();
    expect(
      screen.getByText(/feed could not be read: api.github.com answered HTTP 403/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(checkReleases).toHaveBeenCalledWith('tool'));
  });

  it('shows the fields the API rejected', async () => {
    const { ApiError } = await import('@/services/api');
    update.mockRejectedValue(
      new ApiError(400, 'Invalid release feed', {
        issues: [{ path: 'tagPattern', message: 'tag pattern must be a valid regular expression' }],
      }),
    );
    const user = userEvent.setup();
    render(
      <ToolReleaseFeedPanel
        tool={tool({ releaseFeed: FEED })}
        disabled={false}
        onChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit feed' }));
    await user.click(screen.getByRole('button', { name: 'Save feed' }));
    expect(
      await screen.findByText(/tagPattern: tag pattern must be a valid regular expression/),
    ).toBeInTheDocument();
  });
});
