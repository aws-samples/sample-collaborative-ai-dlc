import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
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
  it('supports tabbing from the attachment control to typing and sending', async () => {
    const input = props();
    render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Add attachment' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('textbox')).toHaveFocus();
    await user.keyboard('Please review these files.');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Send message' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input.onSend).toHaveBeenCalledWith('Please review these files.', [], []);
  });

  it('opens the document and image choosers from the attachment menu', async () => {
    render(<DiscussionComposer {...props()} />);
    const user = userEvent.setup();
    const documents = screen.getByLabelText('Choose discussion documents');
    const images = screen.getByLabelText('Choose discussion images');
    const chooseDocuments = vi.spyOn(documents, 'click');
    const chooseImages = vi.spyOn(images, 'click');

    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add attachment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Documents' }));
    expect(chooseDocuments).toHaveBeenCalledOnce();
    expect(documents.getAttribute('accept')).toContain('.pdf');
    expect(documents.getAttribute('accept')).not.toContain('.png');
    expect(screen.queryByRole('menuitem')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add attachment' }));
    await user.click(screen.getByRole('menuitem', { name: 'Images' }));
    expect(chooseImages).toHaveBeenCalledOnce();
    expect(images.getAttribute('accept')).toContain('.png');
    expect(images.getAttribute('accept')).not.toContain('.pdf');
  });

  it('opens the artifact picker from the attachment menu with the keyboard', async () => {
    vi.mocked(discussionsService.listArtifacts).mockResolvedValue([
      { artifactId: 'requirements', title: 'Requirements' },
    ]);
    render(<DiscussionComposer {...props()} />);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Add attachment' }).focus();
    await user.keyboard('{Enter}{End}{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Share existing artifact' })).toBeVisible();
    expect(await screen.findByRole('option', { name: 'Requirements' })).toBeInTheDocument();
    expect(discussionsService.listArtifacts).toHaveBeenCalledWith(scope, 'd1');
  });

  it('disables the attachment menu when the discussion is read-only', () => {
    render(<DiscussionComposer {...props()} disabled />);
    expect(screen.getByRole('button', { name: 'Add attachment' })).toBeDisabled();
  });

  it('uploads images selected through the image chooser', async () => {
    const image = { ...attachment, filename: 'screen.png', mimeType: 'image/png' };
    vi.mocked(uploadDiscussionFile).mockResolvedValue(image);
    const input = props();
    render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Choose discussion images'),
      new File(['image'], 'screen.png', { type: 'image/png' }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.onSend).toHaveBeenCalledWith('', [], [image]);
  });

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
      screen.getByLabelText('Choose discussion documents'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    const progress = screen.getByRole('progressbar', { name: 'Uploading spec.pdf' });
    expect(progress).toHaveAttribute('aria-valuenow', '0');
    act(() => vi.mocked(uploadDiscussionFile).mock.calls[0][5](37));
    expect(progress).toHaveAttribute('aria-valuenow', '37');
    finishUpload(attachment);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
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
      screen.getByLabelText('Choose discussion documents'),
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
      screen.getByLabelText('Choose discussion documents'),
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
