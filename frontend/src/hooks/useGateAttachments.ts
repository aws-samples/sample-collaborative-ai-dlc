import { useEffect, useRef, useState } from 'react';
import { attachmentType, validateAttachmentFile } from '@/lib/attachment-policy';
import { intentsService, type IntentAttachment } from '@/services/intents';
import { uploadAttachment } from '@/services/attachment-upload';

export function useGateAttachments(
  projectId: string,
  intentId: string,
  humanTaskId: string,
  enabled = true,
) {
  const [files, setFiles] = useState<IntentAttachment[]>([]);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const scope = `${projectId}/${intentId}/${humanTaskId}`;

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    setFiles([]);
    setBusy(false);
    setProgress(null);
    setError(null);
    if (!enabled) {
      setLoadedScope(scope);
      return () => abort.abort();
    }
    intentsService.gateAttachments(projectId, intentId, humanTaskId).then(
      (result) => {
        if (!abort.signal.aborted) {
          setFiles(result.attachments);
          setLoadedScope(scope);
        }
      },
      (reason) => {
        if (!abort.signal.aborted) {
          setError(String(reason));
          setLoadedScope(scope);
        }
      },
    );
    return () => abort.abort();
  }, [projectId, intentId, humanTaskId, enabled, scope]);

  const upload = async (selected: File[]) => {
    if (busy || !selected.length) return;
    const signal = controller.current!.signal;
    setBusy(true);
    setError(null);
    try {
      selected.forEach(validateAttachmentFile);
      const { uploads } = await intentsService.attachmentUploadUrls(
        projectId,
        intentId,
        selected.map((file) => ({
          filename: file.name,
          mimeType: attachmentType(file),
          size: file.size,
        })),
        humanTaskId,
      );
      signal.throwIfAborted();
      const results = await Promise.allSettled(
        uploads.map((reservation, index) =>
          uploadAttachment(reservation, selected[index], signal, setProgress),
        ),
      );
      const failed = selected.filter((_, index) => results[index].status === 'rejected');
      const expected = new Set(
        uploads
          .filter((_, index) => results[index].status === 'fulfilled')
          .map((entry) => entry.attachmentId),
      );
      const failureMessage = failed.length
        ? `Could not upload: ${failed.map((file) => file.name).join(', ')}. Select those files again to retry.`
        : null;
      if (!expected.size) throw new Error(failureMessage ?? 'File upload failed');
      for (let attempt = 0; attempt < 60; attempt++) {
        signal.throwIfAborted();
        const result = await intentsService.gateAttachments(projectId, intentId, humanTaskId);
        signal.throwIfAborted();
        setFiles(result.attachments);
        if (
          [...expected].every((id) => result.attachments.some((file) => file.attachmentId === id))
        ) {
          if (failureMessage) setError(failureMessage);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new Error(
        'Files are still processing. Reopen this question to check before submitting.',
      );
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        setProgress(null);
      }
    }
  };

  const remove = async (attachmentId: string) => {
    if (busy) return;
    const signal = controller.current!.signal;
    setBusy(true);
    setError(null);
    try {
      const current = await intentsService.gateAttachments(projectId, intentId, humanTaskId);
      signal.throwIfAborted();
      await intentsService.deleteAttachment(
        projectId,
        intentId,
        attachmentId,
        current.attachmentRevision,
        humanTaskId,
      );
      if (!signal.aborted)
        setFiles((existing) => existing.filter((file) => file.attachmentId !== attachmentId));
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const currentFiles = loadedScope === scope ? files : [];
  return {
    files: currentFiles,
    busy: busy || (enabled && loadedScope !== scope),
    progress,
    error,
    upload,
    remove,
    attachmentIds: currentFiles.map((file) => file.attachmentId),
  };
}
