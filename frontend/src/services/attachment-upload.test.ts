import { beforeEach, expect, it, vi } from 'vitest';
import { uploadAttachment } from './attachment-upload';
import { api } from './api';

vi.mock('./api', () => ({ api: { putBinary: vi.fn() } }));
beforeEach(() => vi.clearAllMocks());

it('uses the authenticated application transport and reports completion only after acknowledgment', async () => {
  let complete!: () => void;
  vi.mocked(api.putBinary).mockReturnValue(
    new Promise<void>((resolve) => {
      complete = resolve;
    }),
  );
  const file = new File(['content'], 'notes.txt', { type: 'application/octet-stream' });
  const controller = new AbortController();
  const progress = vi.fn();
  const pending = uploadAttachment(
    {
      url: '/projects/p/intents/i/discussions/d/attachments/a/content',
      fields: {},
      transport: 'application',
      contentType: 'text/plain',
    },
    file,
    controller.signal,
    progress,
  );
  expect(api.putBinary).toHaveBeenCalledWith(
    '/projects/p/intents/i/discussions/d/attachments/a/content',
    file,
    'text/plain',
    controller.signal,
  );
  expect(progress.mock.calls).toEqual([[0]]);
  complete();
  await pending;
  expect(progress.mock.calls).toEqual([[0], [100]]);
});

it('does not report completion on failure or after cancellation', async () => {
  const input = {
    url: '/upload',
    fields: {},
    transport: 'application' as const,
    contentType: 'text/plain',
  };
  const file = new File(['content'], 'notes.txt');
  const progress = vi.fn();
  vi.mocked(api.putBinary).mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(
    uploadAttachment(input, file, new AbortController().signal, progress),
  ).rejects.toThrow('Storage unavailable');
  expect(progress).not.toHaveBeenCalledWith(100);
  const controller = new AbortController();
  vi.mocked(api.putBinary).mockImplementationOnce(async () => {
    controller.abort();
  });
  await expect(uploadAttachment(input, file, controller.signal, progress)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(progress).not.toHaveBeenCalledWith(100);
});
