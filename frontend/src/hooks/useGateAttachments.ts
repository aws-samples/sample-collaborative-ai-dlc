import { uiI18n } from '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { attachmentType, validateAttachmentFile } from '@/lib/attachment-policy';
import { intentsService, type IntentAttachment } from '@/services/intents';
import { uploadAttachment } from '@/services/attachment-upload';

export function useGateAttachments(
  projectId: string,
  intentId: string,
  humanTaskId: string,
  enabled = true,
  attachmentVersion = 0,
) {
  const [files, setFiles] = useState<IntentAttachment[]>([]);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeQuestionIndex, setActiveQuestionIndex] = useState<number | null>(null);
  const controller = useRef<AbortController | null>(null);
  const scope = `${projectId}/${intentId}/${humanTaskId}`;
  const revision = useRef(-1);
  const applyFiles = useCallback(
    (
      result: { attachments: IntentAttachment[]; attachmentRevision: number },
      signal: AbortSignal,
    ) => {
      if (!signal.aborted && result.attachmentRevision >= revision.current) {
        revision.current = result.attachmentRevision;
        setFiles(result.attachments);
      }
    },
    [],
  );

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    revision.current = -1;
    setFiles([]);
    setBusy(false);
    setProgress(null);
    setError(null);
    setActiveQuestionIndex(null);
    if (!enabled) {
      setLoadedScope(scope);
      return () => abort.abort();
    }
    intentsService.gateAttachments(projectId, intentId, humanTaskId).then(
      (result) => {
        if (!abort.signal.aborted) {
          applyFiles(result, abort.signal);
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
  }, [projectId, intentId, humanTaskId, enabled, scope, applyFiles]);

  useEffect(() => {
    if (!enabled || !attachmentVersion) return;
    const signal = controller.current!.signal;
    intentsService.gateAttachments(projectId, intentId, humanTaskId).then(
      (result) => applyFiles(result, signal),
      (reason) => {
        if (!signal.aborted) setError(String(reason));
      },
    );
  }, [attachmentVersion, projectId, intentId, humanTaskId, enabled, applyFiles]);

  const upload = async (selected: File[], questionIndex: number | null = null) => {
    if (busy || !selected.length) return;
    const signal = controller.current!.signal;
    setBusy(true);
    setActiveQuestionIndex(questionIndex);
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
        questionIndex,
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
        ? uiI18n.t('useGateAttachments.couldNotUploadValueSelectThoseFiles', {
            value: failed.map((file) => file.name).join(', '),
          })
        : null;
      if (!expected.size)
        throw new Error(failureMessage ?? uiI18n.t('useGateAttachments.fileUploadFailed'));
      for (let attempt = 0; attempt < 60; attempt++) {
        signal.throwIfAborted();
        const result = await intentsService.gateAttachments(projectId, intentId, humanTaskId);
        signal.throwIfAborted();
        applyFiles(result, signal);
        if (
          [...expected].every((id) => result.attachments.some((file) => file.attachmentId === id))
        ) {
          if (failureMessage) setError(failureMessage);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      throw new Error(uiI18n.t('useGateAttachments.filesAreStillProcessingReopenThisQuestion'));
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
    setActiveQuestionIndex(
      files.find((file) => file.attachmentId === attachmentId)?.questionIndex ?? null,
    );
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
      if (!signal.aborted) {
        revision.current = Math.max(revision.current, current.attachmentRevision + 1);
        setFiles((existing) => existing.filter((file) => file.attachmentId !== attachmentId));
      }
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
    activeQuestionIndex,
    getFileUrl: (attachmentId: string, preview: boolean) =>
      intentsService.attachmentDownload(projectId, intentId, attachmentId, preview),
    upload,
    remove,
    attachmentIds: currentFiles.map((file) => file.attachmentId),
  };
}
