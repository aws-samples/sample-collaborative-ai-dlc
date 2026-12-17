import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

it('offers a download when the storage profile disallows an active-image preview', () => {
  render(
    <DiscussionAttachmentCards
      scope={scope}
      discussionId="d1"
      messageId="m1"
      attachments={[{ ...file, previewSupported: false }]}
    />,
  );
  expect(screen.getByRole('button', { name: 'Download image.svg' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Preview image.svg' })).not.toBeInTheDocument();
});

it('releases authenticated preview URLs on close and after an abandoned request', async () => {
  const original = URL.revokeObjectURL;
  const revoke = vi.fn();
  URL.revokeObjectURL = revoke;
  try {
    vi.mocked(discussionsService.downloadAttachment).mockResolvedValueOnce({
      url: 'blob:preview',
      expiresIn: 0,
    });
    const image = { ...file, filename: 'image.png', mimeType: 'image/png', previewSupported: true };
    const shown = render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[image]}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Preview image.png' }));
    const dialog = await screen.findByRole('dialog', { name: 'image.png' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:preview'));
    let finish!: (value: { url: string; expiresIn: number }) => void;
    vi.mocked(discussionsService.downloadAttachment).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Preview image.png' }));
    shown.unmount();
    finish({ url: 'blob:abandoned', expiresIn: 0 });
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:abandoned'));
  } finally {
    URL.revokeObjectURL = original;
  }
});
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());
describe('discussion attachment cards', () => {
  it('keeps same-named artifact references in different lanes distinct during metadata reads', async () => {
    vi.mocked(discussionsService.readArtifact).mockResolvedValue({
      available: true,
      hasNewerVersion: false,
    });
    const references = ['lane-a', 'lane-b'].map((lane) => ({
      kind: 'artifact' as const,
      artifactId: 'plan',
      logicalKey: `intent-i1-${lane}-plan`,
      versionId: `${lane}:v1`,
      title: `${lane} plan`,
      filename: 'plan.md',
      mimeType: 'text/markdown',
      size: 10,
      generation: 1,
      contentHash: 'hash',
    }));
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={references}
      />,
    );
    await waitFor(() => expect(discussionsService.readArtifact).toHaveBeenCalledTimes(2));
    for (const { artifactId, logicalKey, versionId } of references)
      expect(discussionsService.readArtifact).toHaveBeenCalledWith(
        scope,
        'd1',
        { artifactId, logicalKey, versionId },
        { includeContent: false },
      );
  });
  it('offers downloads for HTML without embedding an active-content preview', () => {
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[{ ...file, filename: 'page.html', mimeType: 'text/html' }]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Download page.html' })).toHaveTextContent(
      'page.html',
    );
    expect(screen.queryByText('Download')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Preview image' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
  it('downloads a document by activating its card with the keyboard', async () => {
    vi.mocked(discussionsService.downloadAttachment).mockResolvedValue({
      url: 'https://example.test/authorized.pdf',
      expiresIn: 300,
    });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[{ ...file, filename: 'spec.pdf', mimeType: 'application/pdf' }]}
      />,
    );
    const card = screen.getByRole('button', { name: 'Download spec.pdf' });
    expect(card).toHaveTextContent('application/pdf');
    expect(discussionsService.downloadAttachment).not.toHaveBeenCalled();
    card.focus();
    await userEvent.keyboard('{Enter}');
    expect(discussionsService.downloadAttachment).toHaveBeenCalledWith(
      scope,
      'd1',
      'm1',
      'a1',
      false,
    );
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(download.mock.instances[0]).toHaveProperty(
      'href',
      'https://example.test/authorized.pdf',
    );
    expect(download.mock.instances[0]).toHaveProperty('download', 'spec.pdf');
  });
  it('allows a failed card download to be retried', async () => {
    vi.mocked(discussionsService.downloadAttachment)
      .mockRejectedValueOnce(new Error('File access denied'))
      .mockResolvedValueOnce({ url: 'https://example.test/authorized.pdf', expiresIn: 300 });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[{ ...file, filename: 'spec.pdf', mimeType: 'application/pdf' }]}
      />,
    );
    const card = screen.getByRole('button', { name: 'Download spec.pdf' });
    await userEvent.click(card);
    expect(await screen.findByRole('alert')).toHaveTextContent('File access denied');
    expect(card).toBeEnabled();
    await userEvent.click(card);
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it.each([
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['webp', 'image/webp'],
    ['svg', 'image/svg+xml'],
  ])('opens the preview directly from a %s image card', async (extension, mimeType) => {
    const filename = `image.${extension}`;
    const url = `https://example.test/authorized.${extension}`;
    vi.mocked(discussionsService.downloadAttachment).mockResolvedValue({ url, expiresIn: 300 });
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[{ ...file, filename, mimeType }]}
      />,
    );
    expect(discussionsService.downloadAttachment).not.toHaveBeenCalled();
    expect(screen.queryByText('Preview image')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: `Preview ${filename}` }));
    expect(discussionsService.downloadAttachment).toHaveBeenCalledWith(
      scope,
      'd1',
      'm1',
      'a1',
      true,
    );
    const dialog = await screen.findByRole('dialog', { name: filename });
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', url);
    expect(within(dialog).getByRole('button', { name: 'Download' })).toBeEnabled();
  });
  it('authorizes SVG downloads from the preview dialog and allows retry without closing it', async () => {
    vi.mocked(discussionsService.downloadAttachment)
      .mockResolvedValueOnce({ url: 'https://example.test/preview.svg', expiresIn: 300 })
      .mockRejectedValueOnce(new Error('Download failed'))
      .mockResolvedValueOnce({ url: 'https://example.test/download.svg', expiresIn: 300 });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(
      <DiscussionAttachmentCards
        scope={scope}
        discussionId="d1"
        messageId="m1"
        attachments={[file]}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Preview image.svg' }));
    const dialog = await screen.findByRole('dialog', { name: 'image.svg' });
    expect(download).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Download failed');
    expect(within(dialog).getByRole('img')).toHaveAttribute(
      'src',
      'https://example.test/preview.svg',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Download' }));
    expect(discussionsService.downloadAttachment).toHaveBeenLastCalledWith(
      scope,
      'd1',
      'm1',
      'a1',
      false,
    );
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(download.mock.instances[0]).toHaveProperty('href', 'https://example.test/download.svg');
    expect(download.mock.instances[0]).toHaveProperty('download', 'image.svg');
    expect(dialog).toBeVisible();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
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
    await userEvent.click(
      screen.getByRole('button', { name: 'View shared version: Requirements' }),
    );
    expect(await screen.findByText('Shared version content')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });
});
