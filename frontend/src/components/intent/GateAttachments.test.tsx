import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { GateAttachments } from './GateAttachments';
import type { useGateAttachments } from '@/hooks/useGateAttachments';

it('shows the uploader and lets a decision maker remove another person’s file', async () => {
  const remove = vi.fn();
  const upload = {
    files: [
      {
        attachmentId: 'other-file',
        filename: 'design.pdf',
        size: 42,
        uploadedBy: 'other',
        uploadedByName: 'Ada',
      },
    ],
    busy: false,
    progress: null,
    error: null,
    remove,
    upload: vi.fn(),
    attachmentIds: ['other-file'],
  } as unknown as ReturnType<typeof useGateAttachments>;
  const { rerender } = render(<GateAttachments upload={upload} disabled={false} />);
  expect(screen.getByText('Uploaded by Ada')).toBeInTheDocument();
  expect(
    screen.getByText(
      'PDF, DOCX, XLSX, text, Markdown, CSV, HTML, or images (PNG, JPEG, WebP, SVG). Up to 50 files, 5 MB each, 25 MB total.',
    ),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Remove design.pdf' }));
  expect(remove).toHaveBeenCalledWith('other-file');
  rerender(<GateAttachments upload={upload} disabled />);
  expect(screen.getByRole('button', { name: 'Remove design.pdf' })).toBeDisabled();
});
