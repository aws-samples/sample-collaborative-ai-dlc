import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiscussionComposer } from './DiscussionComposer';
import { discussionsService, type DiscussionFile } from '@/services/discussions';
import { uploadDiscussionFile } from '@/services/discussion-uploads';

vi.mock('@/services/discussions', () => ({
  discussionsService: {
    draftAttachments: vi.fn(),
    removeAttachment: vi.fn(),
    listArtifacts: vi.fn(),
    artifactVersions: vi.fn(),
    pinArtifact: vi.fn(),
  },
}));
vi.mock('@/services/discussion-uploads', () => ({ uploadDiscussionFile: vi.fn() }));
const scope = { kind: 'intent' as const, projectId: 'p1', intentId: 'i1' };
const attachment: DiscussionFile = {
  kind: 'file',
  attachmentId: 'a1',
  versionId: 'immutable-v1',
  filename: 'spec.pdf',
  mimeType: 'application/pdf',
  size: 4,
};
const props = () => ({
  scope,
  discussionId: 'd1',
  members: [],
  onTyping: vi.fn(),
  onSend: vi.fn(),
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(discussionsService.draftAttachments).mockResolvedValue([]);
  vi.mocked(discussionsService.removeAttachment).mockResolvedValue();
});

describe('discussion composer files', () => {
  it('sends an attachment-only message only after the immutable upload is ready', async () => {
    let finishUpload!: (file: DiscussionFile) => void;
    const pending = new Promise<DiscussionFile>((resolve) => {
      finishUpload = resolve;
    });
    vi.mocked(uploadDiscussionFile).mockReturnValue(pending);
    const input = props();
    render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Choose discussion files'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    finishUpload(attachment);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.onSend).toHaveBeenCalledWith('', [], [attachment]);
    expect(screen.queryByLabelText('Attachment spec.pdf')).not.toBeInTheDocument();
  });
  it('keeps failed files out of sends and retries with the same attachment id', async () => {
    vi.mocked(uploadDiscussionFile)
      .mockRejectedValueOnce(new Error('Network interrupted'))
      .mockResolvedValueOnce(attachment);
    render(<DiscussionComposer {...props()} />);
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Choose discussion files'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Network interrupted');
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Retry spec.pdf' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    expect(vi.mocked(uploadDiscussionFile).mock.calls[0][2]).toBe(
      vi.mocked(uploadDiscussionFile).mock.calls[1][2],
    );
  });
  it('cancels an upload and releases its reservation', async () => {
    vi.mocked(uploadDiscussionFile).mockReturnValue(new Promise(() => {}));
    render(<DiscussionComposer {...props()} />);
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Choose discussion files'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    const call = vi.mocked(uploadDiscussionFile).mock.calls[0];
    await user.click(screen.getByRole('button', { name: 'Cancel spec.pdf' }));
    expect(call[4].aborted).toBe(true);
    expect(discussionsService.removeAttachment).toHaveBeenCalledWith(scope, 'd1', call[2]);
    expect(screen.queryByLabelText('Attachment spec.pdf')).not.toBeInTheDocument();
  });
  it('recovers finalized unsent files after reconnect without uploading a second copy', async () => {
    vi.mocked(discussionsService.draftAttachments).mockResolvedValue([
      { ...attachment, status: 'ready' },
    ]);
    const input = props();
    render(<DiscussionComposer {...input} />);
    await screen.findByLabelText('Attachment spec.pdf');
    await userEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.onSend).toHaveBeenCalledWith(
      '',
      [],
      [expect.objectContaining({ versionId: 'immutable-v1' })],
    );
    expect(uploadDiscussionFile).not.toHaveBeenCalled();
  });
});
