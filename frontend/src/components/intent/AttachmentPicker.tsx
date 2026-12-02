import { useRef, type ReactNode } from 'react';
import { Paperclip, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENTS, formatAttachmentBytes } from '@/lib/attachment-policy';

interface AttachmentItem {
  attachmentId: string;
  filename: string;
  size: number;
  description?: ReactNode;
}

interface AttachmentPickerProps {
  files: AttachmentItem[];
  onPick: (files: File[]) => void | Promise<void>;
  onRemove: (attachmentId: string) => void | Promise<void>;
  disabled?: boolean;
  busy?: boolean;
  progress?: number | null;
  removingId?: string | null;
  error?: string | null;
  children?: ReactNode;
}

export function AttachmentPicker({
  files,
  onPick,
  onRemove,
  disabled = false,
  busy = false,
  progress = null,
  removingId = null,
  error = null,
  children,
}: AttachmentPickerProps) {
  const input = useRef<HTMLInputElement>(null);
  const cannotPick = disabled || busy || files.length >= MAX_ATTACHMENTS;
  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <Label className="block text-sm font-medium">Attachments (optional)</Label>
          <p className="text-xs text-muted-foreground">
            PDF, DOCX, XLSX, text, Markdown, CSV, HTML, or images (PNG, JPEG, WebP, SVG). Up to 50
            files, 5 MB each, 25 MB total.
          </p>
        </div>
        <input
          ref={input}
          type="file"
          className="hidden"
          data-testid="attachment-picker"
          aria-label="Choose attachment files"
          accept={ATTACHMENT_ACCEPT}
          multiple
          disabled={cannotPick}
          onChange={(event) => {
            const selected = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (selected.length) void onPick(selected);
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={cannotPick}
          onClick={() => input.current?.click()}
        >
          <Paperclip className="mr-1.5 h-3.5 w-3.5" />
          Attach files
        </Button>
      </div>
      {(busy || progress !== null) && (
        <div
          className="h-1.5 overflow-hidden rounded bg-muted"
          data-testid="attachment-progress"
          role="progressbar"
          aria-label="Attachment upload progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress ?? undefined}
        >
          <div
            className={`h-full bg-primary ${progress === null ? 'animate-pulse' : 'transition-all'}`}
            style={{ width: `${progress ?? 100}%` }}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {children}
      {files.length > 0 && (
        <ul className="divide-y rounded-md border" data-testid="attachment-list">
          {files.map((file) => (
            <li key={file.attachmentId} className="flex items-center gap-3 px-3 py-2 text-sm">
              <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">
                {file.filename}
                {file.description && (
                  <span className="ml-2 text-xs text-muted-foreground">{file.description}</span>
                )}
              </span>
              <span className="text-xs text-muted-foreground">
                {formatAttachmentBytes(file.size)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={disabled || busy || removingId === file.attachmentId}
                onClick={() => void onRemove(file.attachmentId)}
                aria-label={`Remove ${file.filename}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
