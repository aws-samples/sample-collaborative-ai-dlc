import { useRef, useState } from 'react';
import { Paperclip, Download, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ATTACHMENT_ACCEPT, formatAttachmentBytes } from '@/lib/attachment-policy';
import { intentsService, type IntentAttachment } from '@/services/intents';
import type { useGateAttachments } from '@/hooks/useGateAttachments';

export function GateAttachments({
  upload,
  disabled,
}: {
  upload: ReturnType<typeof useGateAttachments>;
  disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="space-y-2">
      <input
        ref={input}
        type="file"
        multiple
        accept={ATTACHMENT_ACCEPT}
        className="hidden"
        aria-label="Attach files to answer"
        disabled={disabled || upload.busy}
        onChange={(event) => {
          void upload.upload(Array.from(event.target.files ?? []));
          event.target.value = '';
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || upload.busy}
        onClick={() => input.current?.click()}
      >
        <Paperclip className="mr-1 h-3.5 w-3.5" /> Attach files
      </Button>
      <p className="text-xs text-muted-foreground">
        Same formats and limits as intent inputs: 5 MB per file, 50 files and 25 MB per intent. All
        files listed here are sent with the answer, whoever uploaded them.
      </p>
      {upload.busy && (
        <p role="status" className="text-xs">
          Uploading or processing files{upload.progress === null ? '…' : ` (${upload.progress}%)…`}
        </p>
      )}
      {upload.error && (
        <p role="alert" className="text-xs text-destructive">
          {upload.error}
        </p>
      )}
      {upload.files.length > 0 && (
        <ul className="space-y-1">
          {upload.files.map((file) => (
            <li key={file.attachmentId} className="flex items-center gap-2 text-xs">
              <span className="min-w-0 flex-1 truncate">
                {file.filename} ({formatAttachmentBytes(file.size)})
                <span className="block text-muted-foreground">
                  Uploaded by {file.uploadedByName || file.uploadedBy || 'Unknown user'}
                </span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={disabled || upload.busy}
                aria-label={`Remove ${file.filename}`}
                onClick={() => void upload.remove(file.attachmentId)}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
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
