import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DiscussionComposer } from './DiscussionComposer';
import { discussionsService, type DiscussionFile } from '@/services/discussions';
import { uploadDiscussionFile } from '@/services/discussion-uploads';
import { ApiError } from '@/services/api';

vi.mock('@/services/discussions', () => ({
  discussionsService: {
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
  vi.mocked(discussionsService.removeAttachment).mockResolvedValue();
});

describe('discussion composer files', () => {
  it('groups files by draft and starts independent drafts in other tabs and after sending', async () => {
    vi.mocked(uploadDiscussionFile).mockImplementation(
      async (_scope, _discussionId, attachmentId, file) => ({
        ...attachment,
        attachmentId,
        filename: file.name,
      }),
    );
    const user = userEvent.setup();
    const first = render(<DiscussionComposer {...props()} />);
    const second = render(<DiscussionComposer {...props()} />);
    await user.upload(within(first.container).getByLabelText('Choose discussion documents'), [
      new File(['one'], 'one.pdf', { type: 'application/pdf' }),
      new File(['two'], 'two.pdf', { type: 'application/pdf' }),
    ]);
    await user.upload(
      within(second.container).getByLabelText('Choose discussion documents'),
      new File(['three'], 'three.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(uploadDiscussionFile).toHaveBeenCalledTimes(3));
    const ids = vi.mocked(uploadDiscussionFile).mock.calls.map((call) => call[2]);
    const draft = (id: string) => id.split('.')[0];
    expect(ids[0]).toMatch(/^[a-f0-9-]{36}\.[a-f0-9-]{36}$/);
    expect(draft(ids[0])).toBe(draft(ids[1]));
    expect(draft(ids[0])).not.toBe(draft(ids[2]));
    await waitFor(() =>
      expect(within(first.container).getByRole('button', { name: 'Send message' })).toBeEnabled(),
    );
    await user.click(within(first.container).getByRole('button', { name: 'Send message' }));
    await user.upload(
      within(first.container).getByLabelText('Choose discussion documents'),
      new File(['next'], 'next.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(uploadDiscussionFile).toHaveBeenCalledTimes(4));
    expect(draft(vi.mocked(uploadDiscussionFile).mock.calls[3][2])).not.toBe(draft(ids[0]));
    expect(within(second.container).getByLabelText('Attachment three.pdf')).toBeInTheDocument();
  });

  it('starts a fresh draft when reopened even if deleting the old uploads failed', async () => {
    vi.mocked(uploadDiscussionFile).mockResolvedValue(attachment);
    vi.mocked(discussionsService.removeAttachment).mockRejectedValue(new Error('Offline'));
    const user = userEvent.setup();
    const first = render(<DiscussionComposer {...props()} />);
    await user.upload(
      within(first.container).getByLabelText('Choose discussion documents'),
      new File(['old'], 'old.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() =>
      expect(within(first.container).getByRole('button', { name: 'Send message' })).toBeEnabled(),
    );
    const firstDraft = vi.mocked(uploadDiscussionFile).mock.calls[0][2].split('.')[0];
    first.unmount();
    const reopened = render(<DiscussionComposer {...props()} />);
    await user.upload(
      within(reopened.container).getByLabelText('Choose discussion documents'),
      new File(['new'], 'new.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(uploadDiscussionFile).toHaveBeenCalledTimes(2));
    expect(vi.mocked(uploadDiscussionFile).mock.calls[1][2].split('.')[0]).not.toBe(firstDraft);
  });

  it('supports tabbing from the attachment control to typing and sending', async () => {
    const input = props();
    const view = render(<DiscussionComposer {...input} />);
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
    view.unmount();
    expect(discussionsService.removeAttachment).not.toHaveBeenCalled();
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

  it('pins each selected unit when two artifacts share the same public id', async () => {
    const artifacts = [
      { artifactId: 'design', logicalKey: 'api-design', title: 'API design' },
      { artifactId: 'design', logicalKey: 'ui-design', title: 'UI design' },
    ];
    vi.mocked(discussionsService.listArtifacts).mockResolvedValue(artifacts);
    vi.mocked(discussionsService.artifactVersions).mockImplementation(
      async (_scope, _discussionId, artifactId, logicalKey) => [
        {
          kind: 'artifact',
          artifactId,
          logicalKey,
          versionId: 'current',
          title: logicalKey === 'api-design' ? 'API design' : 'UI design',
          filename: 'design.md',
          mimeType: 'text/markdown',
          size: 4,
          generation: 1,
          contentHash: 'hash',
        },
      ],
    );
    vi.mocked(discussionsService.pinArtifact).mockImplementation(
      async (_scope, _discussionId, artifactId, _versionId, logicalKey) => ({
        kind: 'artifact',
        artifactId,
        logicalKey,
        versionId: `${logicalKey}:v1`,
        title: logicalKey === 'api-design' ? 'API design' : 'UI design',
        filename: 'design.md',
        mimeType: 'text/markdown',
        size: 4,
        generation: 1,
        contentHash: 'hash',
      }),
    );
    const input = props();
    render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    for (const artifact of artifacts) {
      screen.getByRole('button', { name: 'Add attachment' }).focus();
      await user.keyboard('{Enter}{End}{Enter}');
      await screen.findByRole('option', { name: artifact.title });
      await user.selectOptions(screen.getByLabelText('Artifact'), artifact.logicalKey);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Share version' })).toBeEnabled(),
      );
      expect(discussionsService.artifactVersions).toHaveBeenLastCalledWith(
        scope,
        'd1',
        'design',
        artifact.logicalKey,
      );
      await user.click(screen.getByRole('button', { name: 'Share version' }));
      expect(discussionsService.pinArtifact).toHaveBeenLastCalledWith(
        scope,
        'd1',
        'design',
        'current',
        artifact.logicalKey,
      );
    }
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.onSend).toHaveBeenCalledWith(
      '',
      [],
      [
        expect.objectContaining({ logicalKey: 'api-design', versionId: 'api-design:v1' }),
        expect.objectContaining({ logicalKey: 'ui-design', versionId: 'ui-design:v1' }),
      ],
    );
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
  it('queues all 20 selected files and keeps Send disabled until every upload completes', async () => {
    const completeUploads: Array<() => void> = [];
    const readyFiles: DiscussionFile[] = [];
    vi.mocked(uploadDiscussionFile).mockImplementation(
      async (_scope, _discussionId, attachmentId, file) => {
        const ready = { ...attachment, attachmentId, filename: file.name, size: file.size };
        readyFiles.push(ready);
        await new Promise<void>((resolve) => completeUploads.push(resolve));
        return ready;
      },
    );
    const input = props();
    render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Choose discussion documents'),
      Array.from(
        { length: 20 },
        (_, i) => new File(['spec'], `spec-${i}.pdf`, { type: 'application/pdf' }),
      ),
    );
    for (let i = 0; i < 20; i++) {
      expect(uploadDiscussionFile).toHaveBeenCalledTimes(i + 1);
      expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
      await act(async () => completeUploads[i]());
    }
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.onSend).toHaveBeenCalledWith('', [], readyFiles);
  });
  it('allows a queued file from a later selection to be cancelled before reserving it', async () => {
    let finishUpload!: (file: DiscussionFile) => void;
    vi.mocked(uploadDiscussionFile).mockReturnValue(
      new Promise((resolve) => {
        finishUpload = resolve;
      }),
    );
    render(<DiscussionComposer {...props()} />);
    const user = userEvent.setup();
    const chooser = screen.getByLabelText('Choose discussion documents');
    await user.upload(chooser, new File(['spec'], 'spec.pdf', { type: 'application/pdf' }));
    await user.upload(chooser, new File(['next'], 'next.pdf', { type: 'application/pdf' }));
    expect(uploadDiscussionFile).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Cancel next.pdf' }));
    await act(async () => finishUpload(attachment));
    expect(uploadDiscussionFile).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('Attachment next.pdf')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
  });
  it('queues a retry behind the remaining uploads without blocking the queue on failure', async () => {
    let finishSecond!: (file: DiscussionFile) => void;
    vi.mocked(uploadDiscussionFile)
      .mockRejectedValueOnce(new Error('Network interrupted'))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishSecond = resolve;
        }),
      )
      .mockResolvedValueOnce(attachment);
    render(<DiscussionComposer {...props()} />);
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Choose discussion documents'), [
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
      new File(['next'], 'next.pdf', { type: 'application/pdf' }),
    ]);
    expect(uploadDiscussionFile).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Retry spec.pdf' }));
    expect(uploadDiscussionFile).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await act(async () =>
      finishSecond({ ...attachment, attachmentId: 'a2', filename: 'next.pdf' }),
    );
    expect(uploadDiscussionFile).toHaveBeenCalledTimes(3);
    expect(vi.mocked(uploadDiscussionFile).mock.calls[2][2]).toBe(
      vi.mocked(uploadDiscussionFile).mock.calls[0][2],
    );
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled();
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
  it('keeps unsent text and files in the tab that selected them', async () => {
    vi.mocked(uploadDiscussionFile).mockResolvedValue(attachment);
    const firstInput = props();
    const first = render(<DiscussionComposer {...firstInput} />);
    const user = userEvent.setup();
    await user.type(within(first.container).getByRole('textbox'), 'First tab draft');
    await user.upload(
      within(first.container).getByLabelText('Choose discussion documents'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() =>
      expect(within(first.container).getByRole('button', { name: 'Send message' })).toBeEnabled(),
    );

    const secondInput = props();
    const second = render(<DiscussionComposer {...secondInput} />);
    expect(within(second.container).getByRole('textbox')).toHaveValue('');
    expect(
      within(second.container).queryByLabelText('Attachment spec.pdf'),
    ).not.toBeInTheDocument();
    await user.type(within(second.container).getByRole('textbox'), 'Second tab message');
    await user.click(within(second.container).getByRole('button', { name: 'Send message' }));
    expect(secondInput.onSend).toHaveBeenCalledWith('Second tab message', [], []);
    expect(within(first.container).getByRole('textbox')).toHaveValue('First tab draft');
    expect(within(first.container).getByLabelText('Attachment spec.pdf')).toBeInTheDocument();

    first.unmount();
    expect(discussionsService.removeAttachment).toHaveBeenCalledWith(
      scope,
      'd1',
      vi.mocked(uploadDiscussionFile).mock.calls[0][2],
    );
    const reopened = render(<DiscussionComposer {...props()} />);
    expect(within(reopened.container).getByRole('textbox')).toHaveValue('');
    expect(
      within(reopened.container).queryByLabelText('Attachment spec.pdf'),
    ).not.toBeInTheDocument();
  });
  it('does not remove a sent file when the composer closes', async () => {
    vi.mocked(uploadDiscussionFile).mockResolvedValue(attachment);
    const input = props();
    const view = render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    await user.upload(
      screen.getByLabelText('Choose discussion documents'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    view.unmount();
    expect(input.onSend).toHaveBeenCalledWith('', [], [attachment]);
    expect(discussionsService.removeAttachment).not.toHaveBeenCalled();
  });
  it('removes a selected file and sends the remaining text', async () => {
    vi.mocked(uploadDiscussionFile).mockResolvedValue(attachment);
    const input = props();
    render(<DiscussionComposer {...input} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox'), 'Send without the file');
    await user.upload(
      screen.getByLabelText('Choose discussion documents'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Remove spec.pdf' }));
    expect(screen.queryByLabelText('Attachment spec.pdf')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.onSend).toHaveBeenCalledWith('Send without the file', [], []);
  });
  it.each([
    new ApiError(403, 'Forbidden'),
    new ApiError(409, 'Another file operation is in progress'),
    new Error('File is already attached to a message'),
  ])('retains a draft and reports other removal errors: $message', async (error) => {
    vi.mocked(uploadDiscussionFile).mockResolvedValue(attachment);
    vi.mocked(discussionsService.removeAttachment).mockRejectedValue(error);
    render(<DiscussionComposer {...props()} />);
    await userEvent.upload(
      screen.getByLabelText('Choose discussion documents'),
      new File(['spec'], 'spec.pdf', { type: 'application/pdf' }),
    );
    await screen.findByRole('button', { name: 'Remove spec.pdf' });
    await userEvent.click(screen.getByRole('button', { name: 'Remove spec.pdf' }));
    expect(screen.getByLabelText('Attachment spec.pdf')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(error.message);
  });
});
