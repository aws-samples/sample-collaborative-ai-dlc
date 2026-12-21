import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { intentsService, type IntentAttachment } from '@/services/intents';
import type { useGateAttachments } from '@/hooks/useGateAttachments';
import { FileAttachmentMenu } from '@/components/FileAttachmentMenu';
import { AttachmentUploadProgress } from '@/components/AttachmentUploadProgress';
import { MAX_ATTACHMENTS } from '@/lib/attachment-policy';
import { AttachmentFiles, AttachmentPicker } from './AttachmentPicker';

type Upload = ReturnType<typeof useGateAttachments>;

export function GateAttachmentControl({
  upload,
  disabled,
  questionIndex,
}: {
  upload: Upload;
  disabled: boolean;
  questionIndex: number;
}) {
  const { t } = useTranslation();
  const scope = uiI18n.t('gateAttachments.questionValue', { value: questionIndex + 1 });
  return (
    <FileAttachmentMenu
      label={t('gateAttachments.addAttachmentForScope', { scope })}
      inputLabel={t('gateAttachments.chooseScope', { scope })}
      align="end"
      disabled={disabled || upload.busy || upload.files.length >= MAX_ATTACHMENTS}
      onPick={(files) => upload.upload(files, questionIndex)}
    />
  );
}

export function GateAttachmentFiles({
  upload,
  disabled,
  questionIndex,
}: {
  upload: Upload;
  disabled: boolean;
  questionIndex: number;
}) {
  const { t } = useTranslation();
  const files = upload.files.filter((file) => file.questionIndex === questionIndex);
  const active = upload.activeQuestionIndex === questionIndex;
  return (
    <div
      className="space-y-2"
      aria-label={t('gateAttachments.attachmentsForQuestionValue', { value: questionIndex + 1 })}
    >
      <AttachmentFiles
        files={files.map((file) => ({
          ...file,
          description: t('gateAttachments.uploadedByValue', {
            value:
              file.uploadedByName || file.uploadedBy || uiI18n.t('gateAttachments.unknownUser'),
          }),
        }))}
        disabled={disabled || upload.busy}
        getFileUrl={upload.getFileUrl}
        onRemove={upload.remove}
      />
      {active && upload.busy && <AttachmentUploadProgress value={upload.progress} />}
      {active && upload.error && (
        <p role="alert" className="text-xs text-destructive">
          {upload.error}
        </p>
      )}
    </div>
  );
}

export function GateAttachments({ upload, disabled }: { upload: Upload; disabled: boolean }) {
  const { t } = useTranslation();
  const active = upload.activeQuestionIndex == null;
  return (
    <AttachmentPicker
      files={upload.files
        .filter((file) => file.questionIndex == null)
        .map((file) => ({
          ...file,
          description: t('gateAttachments.uploadedByValue', {
            value:
              file.uploadedByName || file.uploadedBy || uiI18n.t('gateAttachments.unknownUser'),
          }),
        }))}
      disabled={disabled || upload.busy}
      busy={upload.busy && active}
      progress={active ? upload.progress : null}
      error={active ? upload.error : null}
      onPick={upload.upload}
      getFileUrl={upload.getFileUrl}
      onRemove={upload.remove}
    />
  );
}

export function GateAttachmentHistory({
  files = [],
  projectId,
  intentId,
}: {
  files?: IntentAttachment[];
  projectId: string;
  intentId: string;
}) {
  const [error, setError] = useState<string | null>(null);
  if (!files.length) return null;
  const download = async (file: IntentAttachment) => {
    setError(null);
    try {
      const { url } = await intentsService.attachmentDownload(
        projectId,
        intentId,
        file.attachmentId,
      );
      const link = document.createElement('a');
      link.href = url;
      link.rel = 'noopener noreferrer';
      link.click();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  return (
    <div className="space-y-1">
      {files.map((file) => (
        <Button
          key={file.attachmentId}
          variant="outline"
          size="sm"
          className="mr-1 max-w-full"
          onClick={() => void download(file)}
        >
          <Download className="mr-1 h-3.5 w-3.5" />
          <span className="truncate">
            {file.questionIndex != null && `Q${file.questionIndex + 1}: `}
            {file.filename}
            {(file.uploadedByName || file.uploadedBy) &&
              ` — ${file.uploadedByName || file.uploadedBy}`}
          </span>
        </Button>
      ))}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
