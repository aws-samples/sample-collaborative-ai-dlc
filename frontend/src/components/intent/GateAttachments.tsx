import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { intentsService, type IntentAttachment } from '@/services/intents';
import type { useGateAttachments } from '@/hooks/useGateAttachments';
import { AttachmentPicker } from './AttachmentPicker';

export function GateAttachments({
  upload,
  disabled,
}: {
  upload: ReturnType<typeof useGateAttachments>;
  disabled: boolean;
}) {
  return (
    <AttachmentPicker
      files={upload.files.map((file) => ({
        ...file,
        description: `Uploaded by ${file.uploadedByName || file.uploadedBy || 'Unknown user'}`,
      }))}
      disabled={disabled}
      busy={upload.busy}
      progress={upload.progress}
      error={upload.error}
      onPick={upload.upload}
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
