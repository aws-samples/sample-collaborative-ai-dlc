import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useGateAttachments } from './useGateAttachments';
import { intentsService, type IntentAttachment } from '@/services/intents';
import { uploadAttachment } from '@/services/attachment-upload';

vi.mock('@/services/intents', () => ({
  intentsService: {
    gateAttachments: vi.fn(),
    attachmentUploadUrls: vi.fn(),
    attachmentDownload: vi.fn(),
    deleteAttachment: vi.fn(),
  },
}));
vi.mock('@/services/attachment-upload', () => ({ uploadAttachment: vi.fn() }));
const file = { attachmentId: 'a1', filename: 'design.pdf', size: 3 } as IntentAttachment;
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [],
    attachmentRevision: 0,
  });
  vi.mocked(intentsService.attachmentUploadUrls).mockResolvedValue({
    uploads: [{ attachmentId: 'a1', url: 'https://upload.test', fields: {} }] as never,
  });
  vi.mocked(uploadAttachment).mockResolvedValue();
});

it('requests preview and download URLs in the current intent', async () => {
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.busy).toBe(false));
  vi.mocked(intentsService.attachmentDownload).mockResolvedValue({ url: 'https://files.test/a1' });
  for (const preview of [true, false]) {
    expect(await result.current.getFileUrl('a1', preview)).toEqual({
      url: 'https://files.test/a1',
    });
    expect(intentsService.attachmentDownload).toHaveBeenLastCalledWith('p1', 'i1', 'a1', preview);
  }
});

it('waits for immutable metadata and scopes uploads to the current question', async () => {
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.busy).toBe(false));
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [file],
    attachmentRevision: 2,
  });
  await act(() =>
    result.current.upload([new File(['pdf'], 'design.pdf', { type: 'application/pdf' })]),
  );
  expect(intentsService.attachmentUploadUrls).toHaveBeenCalledWith(
    'p1',
    'i1',
    [{ filename: 'design.pdf', mimeType: 'application/pdf', size: 3 }],
    'h1',
    null,
  );
  expect(result.current.attachmentIds).toEqual(['a1']);
  expect(result.current.busy).toBe(false);
});

it('rejects unsupported and oversized files before reserving storage', async () => {
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.busy).toBe(false));
  for (const invalid of [
    new File(['bad'], 'program.exe'),
    new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.pdf'),
  ]) {
    await act(() => result.current.upload([invalid]));
    expect(result.current.error).toBeTruthy();
  }
  expect(intentsService.attachmentUploadUrls).not.toHaveBeenCalled();
  expect(result.current.files).toEqual([]);
});

it('preserves committed files when a later upload fails', async () => {
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [file],
    attachmentRevision: 1,
  });
  vi.mocked(uploadAttachment).mockRejectedValue(new Error('Disconnected'));
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.files).toHaveLength(1));
  await act(() => result.current.upload([new File(['abc'], 'next.pdf')]));
  expect(result.current.error).toContain('next.pdf');
  expect(result.current.attachmentIds).toEqual(['a1']);
});

it('keeps successful uploads when one file in a selection fails', async () => {
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.busy).toBe(false));
  vi.mocked(intentsService.attachmentUploadUrls).mockResolvedValue({
    uploads: [
      { attachmentId: 'a1', url: 'https://upload.test', fields: {} },
      { attachmentId: 'a2', url: 'https://upload.test', fields: {} },
    ] as never,
  });
  vi.mocked(uploadAttachment)
    .mockResolvedValueOnce()
    .mockRejectedValueOnce(new Error('Disconnected'));
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [file],
    attachmentRevision: 2,
  });
  await act(() =>
    result.current.upload([new File(['pdf'], 'design.pdf'), new File(['png'], 'failed.png')]),
  );
  expect(result.current.attachmentIds).toEqual(['a1']);
  expect(result.current.error).toContain('failed.png');
  expect(result.current.busy).toBe(false);
});

it('aborts old uploads and never carries files into another parallel question', async () => {
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [file],
    attachmentRevision: 1,
  });
  const { result, rerender } = renderHook(({ gate }) => useGateAttachments('p1', 'i1', gate), {
    initialProps: { gate: 'h1' },
  });
  await waitFor(() => expect(result.current.files).toHaveLength(1));
  let finish!: () => void;
  vi.mocked(uploadAttachment).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  let uploading!: Promise<void>;
  act(() => {
    uploading = result.current.upload([new File(['abc'], 'next.pdf')]);
  });
  await waitFor(() => expect(uploadAttachment).toHaveBeenCalled());
  const signal = vi.mocked(uploadAttachment).mock.calls[0][2];
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [],
    attachmentRevision: 2,
  });
  rerender({ gate: 'h2' });
  expect(signal.aborted).toBe(true);
  await act(async () => {
    finish();
    await uploading;
  });
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(result.current.files).toEqual([]);
});

it('shows the files of one gate in no render for another gate, also before the list of that gate is read', async () => {
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [file],
    attachmentRevision: 1,
  });
  // Every render, as a card would draw it: the gate with the files it is given.
  const renders: { gate: string; files: string[]; attachmentIds: string[] }[] = [];
  const { result, rerender } = renderHook(
    ({ gate }) => {
      const upload = useGateAttachments('p1', 'i1', gate);
      renders.push({
        gate,
        files: upload.files.map((entry) => entry.attachmentId),
        attachmentIds: upload.attachmentIds,
      });
      return upload;
    },
    { initialProps: { gate: 'h1' } },
  );
  await waitFor(() => expect(result.current.attachmentIds).toEqual(['a1']));

  // The list of the second gate does not answer yet.
  vi.mocked(intentsService.gateAttachments).mockReturnValue(new Promise(() => {}));
  rerender({ gate: 'h2' });

  const second = renders.filter((render) => render.gate === 'h2');
  expect(second.length).toBeGreaterThan(0);
  for (const render of second) {
    expect(render.files).toEqual([]);
    expect(render.attachmentIds).toEqual([]);
  }
  // And an answer waits until the list of the gate is read.
  expect(result.current.busy).toBe(true);
  expect(intentsService.gateAttachments).toHaveBeenLastCalledWith('p1', 'i1', 'h2');
});

it('removes a file with the latest attachment revision and its owning gate', async () => {
  const sharedFile = { ...file, uploadedBy: 'someone-else', uploadedByName: 'Ada' };
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [sharedFile],
    attachmentRevision: 7,
  });
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.files).toHaveLength(1));
  await act(() => result.current.remove('a1'));
  expect(intentsService.deleteAttachment).toHaveBeenCalledWith('p1', 'i1', 'a1', 7, 'h1');
  expect(result.current.files).toEqual([]);
});

it('refreshes the shared list when the existing intent subscription version changes', async () => {
  const { result, rerender } = renderHook(
    ({ version }) => useGateAttachments('p1', 'i1', 'h1', true, version),
    { initialProps: { version: 0 } },
  );
  await waitFor(() => expect(result.current.busy).toBe(false));
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [{ ...file, uploadedBy: 'other' }],
    attachmentRevision: 1,
  });
  rerender({ version: 1 });
  await waitFor(() => expect(result.current.attachmentIds).toEqual(['a1']));
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [],
    attachmentRevision: 2,
  });
  rerender({ version: 2 });
  await waitFor(() => expect(result.current.files).toEqual([]));
});

it('retains per-question scope through upload and recovery without partitioning the gate list', async () => {
  const questionFile = { ...file, humanTaskId: 'h1', questionIndex: 0 };
  const shared = { ...file, attachmentId: 'shared' };
  const { result } = renderHook(() => useGateAttachments('p1', 'i1', 'h1'));
  await waitFor(() => expect(result.current.busy).toBe(false));
  vi.mocked(intentsService.gateAttachments).mockResolvedValue({
    attachments: [shared, questionFile],
    attachmentRevision: 2,
  });
  await act(() =>
    result.current.upload([new File(['pdf'], 'design.pdf', { type: 'application/pdf' })], 0),
  );
  expect(intentsService.attachmentUploadUrls).toHaveBeenCalledWith(
    'p1',
    'i1',
    [{ filename: 'design.pdf', mimeType: 'application/pdf', size: 3 }],
    'h1',
    0,
  );
  expect(result.current.files).toEqual([shared, questionFile]);
  expect(result.current.attachmentIds).toEqual(['shared', 'a1']);
});
