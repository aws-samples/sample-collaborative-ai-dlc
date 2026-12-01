import { attachmentType } from '@/lib/attachment-policy';
import { discussionsService, type DiscussionFile, type DiscussionScope } from './discussions';

export async function uploadDiscussionFile(
  scope: DiscussionScope,
  discussionId: string,
  attachmentId: string,
  file: File,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<DiscussionFile> {
  const mimeType = attachmentType(file);
  if (!mimeType) throw new Error('Unsupported file format');
  if (!file.size || file.size > 5 * 1024 * 1024) {
    throw new Error('Each file must be between 1 byte and 5 MiB');
  }
  const upload = await discussionsService.reserveAttachment(scope, discussionId, {
    attachmentId,
    filename: file.name,
    mimeType,
    size: file.size,
  });
  signal.throwIfAborted();
  if (upload.attachment) return upload.attachment;
  await new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    const finish = (error?: Error) => {
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    request.open('POST', upload.url);
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    });
    request.addEventListener('load', () =>
      finish(
        request.status >= 200 && request.status < 300 ? undefined : new Error('File upload failed'),
      ),
    );
    request.addEventListener('error', () => finish(new Error('File upload failed')));
    request.addEventListener('abort', () =>
      finish(new DOMException('Upload cancelled', 'AbortError')),
    );
    signal.addEventListener('abort', abort, { once: true });
    const form = new FormData();
    for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
    form.append('file', file);
    request.send(form);
    if (signal.aborted) request.abort();
  });
  signal.throwIfAborted();
  const committed = await discussionsService.commitAttachment(scope, discussionId, attachmentId);
  signal.throwIfAborted();
  return committed;
}
