import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AttachmentPicker } from './AttachmentPicker';

it('passes selected files to the owner and allows selecting the same file again', async () => {
  const onPick = vi.fn();
  render(<AttachmentPicker files={[]} getFileUrl={vi.fn()} onPick={onPick} onRemove={vi.fn()} />);
  const user = userEvent.setup();
  const input = screen.getByLabelText('Choose attachment files');
  const file = new File(['document'], 'design.pdf', { type: 'application/pdf' });
  await user.upload(input, file);
  await user.upload(input, file);
  expect(onPick).toHaveBeenCalledTimes(2);
  expect(onPick).toHaveBeenNthCalledWith(1, [file]);
  expect(onPick).toHaveBeenNthCalledWith(2, [file]);
});

it('keeps existing files removable at the upload limit and blocks changes while busy', async () => {
  const onRemove = vi.fn();
  const props = {
    files: Array.from({ length: 50 }, (_, i) => ({
      attachmentId: String(i),
      filename: `file-${i}.pdf`,
      mimeType: 'application/pdf',
      size: 42,
    })),
    onPick: vi.fn(),
    getFileUrl: vi.fn(),
    onRemove,
  };
  const { rerender } = render(<AttachmentPicker {...props} />);
  expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: 'Remove file-0.pdf' }));
  expect(onRemove).toHaveBeenCalledWith('0');
  rerender(<AttachmentPicker {...props} busy />);
  expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
  rerender(<AttachmentPicker {...props} busy progress={25} />);
  expect(screen.getByRole('button', { name: 'Remove file-0.pdf' })).toBeDisabled();
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
  rerender(<AttachmentPicker {...props} />);
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
});

it.each([
  ['diagram.png', 'image/png'],
  ['diagram.svg', 'image/svg+xml'],
])(
  'previews %s, downloads separately, and refreshes access when reopened',
  async (filename, mimeType) => {
    const user = userEvent.setup();
    const getFileUrl = vi
      .fn()
      .mockResolvedValueOnce({ url: 'https://files.test/preview-1' })
      .mockResolvedValueOnce({ url: 'https://files.test/download' })
      .mockResolvedValueOnce({ url: 'https://files.test/preview-2' });
    const onRemove = vi.fn();
    render(
      <AttachmentPicker
        files={[{ attachmentId: 'a1', filename, mimeType, size: 4915 }]}
        getFileUrl={getFileUrl}
        onPick={vi.fn()}
        onRemove={onRemove}
        disabled
      />,
    );
    // Read-only users can still preview/download; opening never removes the file.
    const trigger = screen.getByRole('button', { name: `Preview ${filename}` });
    expect(screen.getByRole('button', { name: `Remove ${filename}` })).toBeDisabled();
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: filename });
    expect(getFileUrl).toHaveBeenLastCalledWith('a1', true);
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', 'https://files.test/preview-1');
    fireEvent.error(within(dialog).getByRole('img'));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Close and reopen');

    const downloads: HTMLAnchorElement[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this);
    });
    try {
      await user.click(within(dialog).getByRole('button', { name: 'Download' }));
      expect(getFileUrl).toHaveBeenLastCalledWith('a1', false);
      expect(downloads[0].href).toBe('https://files.test/download');
      expect(downloads[0].download).toBe(filename);
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(trigger).toHaveFocus());
      await user.keyboard('{Enter}');
      expect(await screen.findByRole('img')).toHaveAttribute('src', 'https://files.test/preview-2');
      expect(onRemove).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  },
);

it.each(['application/pdf', 'text/html'])(
  'downloads %s without opening an inline preview',
  async (mimeType) => {
    const getFileUrl = vi.fn().mockResolvedValue({ url: 'https://files.test/download' });
    const onRemove = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(
        <AttachmentPicker
          files={[{ attachmentId: 'a1', filename: 'reference', mimeType, size: 42 }]}
          getFileUrl={getFileUrl}
          onPick={vi.fn()}
          onRemove={onRemove}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Download reference' }));
      expect(getFileUrl).toHaveBeenCalledWith('a1', false);
      expect(click).toHaveBeenCalledOnce();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Remove reference' }));
      expect(onRemove).toHaveBeenCalledWith('a1');
      expect(getFileUrl).toHaveBeenCalledOnce();
    } finally {
      click.mockRestore();
    }
  },
);

it('prevents repeated access while loading and lets the user retry a failed request', async () => {
  let reject!: (error: Error) => void;
  const getFileUrl = vi.fn().mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  render(
    <AttachmentPicker
      files={[{ attachmentId: 'a1', filename: 'diagram.png', mimeType: 'image/png', size: 42 }]}
      getFileUrl={getFileUrl}
      onPick={vi.fn()}
      onRemove={vi.fn()}
    />,
  );
  const trigger = screen.getByRole('button', { name: 'Preview diagram.png' });
  await userEvent.click(trigger);
  expect(trigger).toBeDisabled();
  await userEvent.click(trigger);
  expect(getFileUrl).toHaveBeenCalledOnce();
  await act(async () => reject(new Error('Attachment not found')));
  expect(screen.getByRole('alert')).toHaveTextContent('Attachment not found');
  expect(trigger).toBeEnabled();
  getFileUrl.mockResolvedValueOnce({ url: 'https://files.test/preview' });
  await userEvent.click(trigger);
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('does not start a delayed download after the file is removed from view', async () => {
  let resolve!: (value: { url: string }) => void;
  const getFileUrl = vi.fn().mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  try {
    const { unmount } = render(
      <AttachmentPicker
        files={[
          { attachmentId: 'a1', filename: 'design.pdf', mimeType: 'application/pdf', size: 42 },
        ]}
        getFileUrl={getFileUrl}
        onPick={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Download design.pdf' }));
    unmount();
    await act(async () => resolve({ url: 'https://files.test/download' }));
    expect(click).not.toHaveBeenCalled();
  } finally {
    click.mockRestore();
  }
});
