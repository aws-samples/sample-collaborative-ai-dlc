import { api } from './api';

export interface AttachmentUpload {
  url: string;
  fields: Record<string, string>;
  transport?: 'application';
  contentType?: string;
}

export function uploadAttachment(
  upload: AttachmentUpload,
  file: File,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<void> {
  signal.throwIfAborted();
  if (upload.transport !== undefined) {
    if (upload.transport !== 'application' || !upload.contentType)
      return Promise.reject(new Error('Unsupported attachment upload transport'));
    onProgress(0);
    return api.putBinary(upload.url, file, upload.contentType, signal).then(() => {
      signal.throwIfAborted();
      onProgress(100);
    });
  }
  return new Promise((resolve, reject) => {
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
}
