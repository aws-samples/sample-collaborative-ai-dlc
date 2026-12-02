import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AttachmentPicker } from './AttachmentPicker';

it('passes selected files to the owner and allows selecting the same file again', async () => {
  const onPick = vi.fn();
  render(<AttachmentPicker files={[]} onPick={onPick} onRemove={vi.fn()} />);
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
      size: 42,
    })),
    onPick: vi.fn(),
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
