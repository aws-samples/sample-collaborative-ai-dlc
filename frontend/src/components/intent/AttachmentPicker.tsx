import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Paperclip, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { AttachmentUploadProgress } from '@/components/AttachmentUploadProgress';
import { DiscussionAttachmentIcon } from '@/components/discussion/DiscussionAttachmentIcon';
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENTS, formatAttachmentBytes } from '@/lib/attachment-policy';

interface AttachmentItem {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
  description?: ReactNode;
}

interface AttachmentFilesProps {
  files: AttachmentItem[];
  getFileUrl: (attachmentId: string, preview: boolean) => Promise<{ url: string }>;
  onRemove: (attachmentId: string) => void | Promise<void>;
  disabled?: boolean;
  removingId?: string | null;
}

interface AttachmentPickerProps extends AttachmentFilesProps {
  onPick: (files: File[]) => void | Promise<void>;
  busy?: boolean;
  progress?: number | null;
  error?: string | null;
  children?: ReactNode;
}

export function AttachmentPicker({
  files,
  getFileUrl,
  onPick,
  onRemove,
  disabled = false,
  busy = false,
  progress = null,
  removingId = null,
  error = null,
  children,
}: AttachmentPickerProps) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const cannotPick = disabled || busy || files.length >= MAX_ATTACHMENTS;
  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <Label className="block text-sm font-medium">
            {t('attachmentPicker.attachmentsOptional')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t('attachmentPicker.pdfDOCXXLSXTextMarkdownCSVHTML')}
          </p>
        </div>
        <input
          ref={input}
          type="file"
          className="hidden"
          data-testid="attachment-picker"
          aria-label={t('attachmentPicker.chooseAttachmentFiles')}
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
          {t('attachmentPicker.attachFiles')}
        </Button>
      </div>
      {(busy || progress !== null) && <AttachmentUploadProgress value={progress} />}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {children}
      <AttachmentFiles
        files={files}
        getFileUrl={getFileUrl}
        onRemove={onRemove}
        disabled={disabled || busy}
        removingId={removingId}
      />
    </div>
  );
}

export function AttachmentFiles({
  files,
  getFileUrl,
  onRemove,
  disabled = false,
  removingId = null,
}: AttachmentFilesProps) {
  if (!files.length) return null;
  return (
    <ul className="space-y-2" data-testid="attachment-list">
      {files.map((file) => (
        <AttachmentFile
          key={file.attachmentId}
          file={file}
          getFileUrl={getFileUrl}
          onRemove={onRemove}
          disabled={disabled}
          removing={removingId === file.attachmentId}
        />
      ))}
    </ul>
  );
}

function AttachmentFile({
  file,
  getFileUrl,
  onRemove,
  disabled,
  removing,
}: Pick<AttachmentFilesProps, 'getFileUrl' | 'onRemove' | 'disabled'> & {
  file: AttachmentItem;
  removing: boolean;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const image = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(file.mimeType);
  const openFile = async (inline: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await getFileUrl(file.attachmentId, inline);
      if (!mounted.current) return;
      if (inline) {
        setPreview(url);
      } else {
        const link = document.createElement('a');
        link.href = url;
        link.download = file.filename;
        link.rel = 'noopener noreferrer';
        link.click();
      }
    } catch (reason) {
      if (mounted.current)
        setError(
          reason instanceof Error
            ? reason.message
            : t('discussionAttachmentCards.fileAccessFailed'),
        );
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <li
      className="rounded-md border text-xs"
      aria-label={t('discussionComposer.attachmentFilename', { filename: file.filename })}
    >
      <div className="flex items-start">
        <button
          ref={trigger}
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md p-2 text-left transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
          disabled={busy || removing}
          aria-busy={busy}
          aria-label={`${image ? t('aidlcReleasesTab.preview') : t('discussionAttachmentCards.download')} ${file.filename}`}
          onClick={() => void openFile(image)}
        >
          <DiscussionAttachmentIcon
            type={file.mimeType?.startsWith('image/') ? 'image' : 'document'}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate" title={file.filename}>
              {file.filename}
            </p>
            <p className="text-muted-foreground">
              {formatAttachmentBytes(file.size)} · {file.mimeType}
            </p>
            {file.description && <p className="text-muted-foreground">{file.description}</p>}
          </div>
        </button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="m-2 h-6 w-6 shrink-0"
          disabled={disabled || removing}
          aria-label={t('attachmentPicker.removeFilename', { filename: file.filename })}
          onClick={() => void onRemove(file.attachmentId)}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>
      {error && !preview && (
        <p role="alert" className="px-2 pb-2 text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        <DialogContent
          className="max-w-3xl max-h-[85vh] overflow-y-auto"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="break-all pr-4">{file.filename}</DialogTitle>
            <DialogDescription>{file.mimeType}</DialogDescription>
          </DialogHeader>
          {preview && (
            <img
              src={preview}
              alt={file.filename}
              className="max-w-full"
              onError={() =>
                setError(t('discussionAttachmentCards.previewCouldNotBeLoadedCloseAnd'))
              }
            />
          )}
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" size="sm" disabled={busy} onClick={() => void openFile(false)}>
              <Download aria-hidden="true" /> {t('discussionAttachmentCards.download')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}
