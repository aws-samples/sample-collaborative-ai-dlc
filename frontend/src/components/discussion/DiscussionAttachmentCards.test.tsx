import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiscussionAttachmentCards } from './DiscussionAttachmentCards';
import { discussionsService, type DiscussionFile } from '@/services/discussions';

vi.mock('@/services/discussions', () => ({
  discussionsService: { downloadAttachment: vi.fn(), readArtifact: vi.fn() },
}));
const scope = { kind: 'intent' as const, projectId: 'p1', intentId: 'i1' };
const file: DiscussionFile = {
  kind: 'file',
  attachmentId: 'a1',
  versionId: 'v1',
  filename: 'image.svg',
  mimeType: 'image/svg+xml',
  size: 10,
};
beforeEach(() => vi.resetAllMocks());
describe('discussion attachment cards', () => {
  it('offers downloads for SVG without embedding an active-content preview', () => {
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[file]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Preview image' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
  it('authorizes raster previews on demand against their message reference', async () => {
    vi.mocked(discussionsService.downloadAttachment).mockResolvedValue({
      url: 'https://example.test/authorized.png',
      expiresIn: 300,
    });
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[{ ...file, filename: 'image.png', mimeType: 'image/png' }]}
      />,
    );
    expect(discussionsService.downloadAttachment).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Preview image' }));
    expect(discussionsService.downloadAttachment).toHaveBeenCalledWith(
      scope,
      'd1',
      'm1',
      'a1',
      true,
    );
    expect(await screen.findByRole('img')).toHaveAttribute(
      'src',
      'https://example.test/authorized.png',
    );
  });
  it('checks artifact version metadata and renders shared Markdown without fetching embedded images', async () => {
    vi.mocked(discussionsService.readArtifact)
      .mockResolvedValueOnce({ available: true, hasNewerVersion: true })
      .mockResolvedValueOnce({
        available: true,
        hasNewerVersion: true,
        content: 'Shared version content\n\n![external image](https://example.test/tracker.png)',
      });
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[
          {
            kind: 'artifact',
            artifactId: 'a1',
            versionId: 'a1:v1',
            title: 'Requirements',
            filename: 'Requirements.md',
            mimeType: 'text/markdown',
            size: 100,
            generation: 1,
            contentHash: 'hash',
          },
        ]}
      />,
    );
    expect(await screen.findByText(/Newer version available/)).toBeInTheDocument();
    expect(discussionsService.readArtifact).toHaveBeenCalledWith(
      scope,
      'd1',
      { artifactId: 'a1', versionId: 'a1:v1' },
      { includeContent: false },
    );
    fireEvent.focus(window);
    expect(discussionsService.readArtifact).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'View shared version' }));
    expect(await screen.findByText('Shared version content')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});
