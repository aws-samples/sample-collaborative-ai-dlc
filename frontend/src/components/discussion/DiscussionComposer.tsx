import { useEffect, useRef, useState } from 'react';
import { Paperclip, RotateCcw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AttachmentUploadProgress } from '@/components/AttachmentUploadProgress';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ATTACHMENT_TYPES, attachmentType } from '@/lib/attachment-policy';
import {
  discussionsService,
  type DiscussionAttachment,
  type DiscussionArtifact,
  type DiscussionScope,
} from '@/services/discussions';
import { uploadDiscussionFile } from '@/services/discussion-uploads';
import { ApiError } from '@/services/api';
import { DiscussionInput } from './DiscussionInput';
import { DiscussionAttachmentIcon } from './DiscussionAttachmentIcon';

type InputProps = React.ComponentProps<typeof DiscussionInput>;
interface Props extends Omit<InputProps, 'onSend'> {
  scope: DiscussionScope;
  discussionId: string;
  onSend: (content: string, mentions: string[], attachments: DiscussionAttachment[]) => void;
}
type DraftFile = {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  file?: File;
  attachment?: DiscussionAttachment;
  status: 'uploading' | 'ready' | 'failed';
  progress: number;
  error?: string;
};

export function DiscussionComposer({ scope, discussionId, onSend, ...inputProps }: Props) {
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const controllers = useRef(new Map<string, AbortController>());
  const uploadQueue = useRef(Promise.resolve());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const active = controllers.current;
    discussionsService
      .draftAttachments(scope, discussionId)
      .then((stored) => {
        if (!alive.current) return;
        // Merge with picks made while recovery was in flight.
        setFiles((current) => [
          ...current,
          ...stored
            .filter((file) => !current.some((entry) => entry.id === file.attachmentId))
            .map((file) => ({
              id: file.attachmentId,
              filename: file.filename,
              mimeType: file.mimeType,
              size: file.size,
              attachment: file.status === 'ready' ? file : undefined,
              status: file.status === 'ready' ? ('ready' as const) : ('failed' as const),
              progress: file.status === 'ready' ? 100 : 0,
              error:
                file.status === 'uploading'
                  ? 'Upload was interrupted. Remove this file and select it again.'
                  : undefined,
            })),
        ]);
      })
      .catch((reason) => {
        if (alive.current)
          setError(reason instanceof Error ? reason.message : 'Could not recover uploads');
      });
    return () => {
      alive.current = false;
      active.forEach((controller) => controller.abort());
    };
  }, [scope, discussionId]);

  const update = (id: string, value: Partial<DraftFile>) => {
    if (alive.current)
      setFiles((current) =>
        current.map((entry) => (entry.id === id ? { ...entry, ...value } : entry)),
      );
  };
  const upload = async (entry: DraftFile, controller: AbortController) => {
    if (!entry.file) return;
    try {
      if (controller.signal.aborted || !alive.current) return;
      const attachment = await uploadDiscussionFile(
        scope,
        discussionId,
        entry.id,
        entry.file,
        controller.signal,
        (progress) => update(entry.id, { progress }),
      );
      update(entry.id, {
        attachment,
        mimeType: attachment.mimeType,
        status: 'ready',
        progress: 100,
      });
    } catch (reason) {
      if (controller.signal.aborted) {
        // Reserve/commit can finish after cancellation. Its server-side owner
        // still has to release the reservation when that response arrives.
        await discussionsService.removeAttachment(scope, discussionId, entry.id).catch(() => {});
      } else {
        update(entry.id, {
          status: 'failed',
          error: reason instanceof Error ? reason.message : 'Upload failed',
        });
      }
    } finally {
      controllers.current.delete(entry.id);
    }
  };
  const queueUpload = (entry: DraftFile) => {
    const controller = new AbortController();
    controllers.current.set(entry.id, controller);
    update(entry.id, { status: 'uploading', progress: 0, error: undefined });
    // File reservations share one discussion quota row. Serialize all picks and
    // retries so a multi-file selection does not race against its own uploads.
    uploadQueue.current = uploadQueue.current.then(() => upload(entry, controller));
  };
  const pick = (selected: File[]) => {
    if (inputProps.disabled) return;
    setError(null);
    const uploadedFiles = files.filter((entry) => entry.attachment?.kind !== 'artifact');
    if (
      files.length + selected.length > 20 ||
      uploadedFiles.reduce((sum, entry) => sum + entry.size, 0) +
        selected.reduce((sum, file) => sum + file.size, 0) >
        10 * 1024 * 1024
    ) {
      setError('A discussion can hold at most 20 files and 10 MiB combined.');
      return;
    }
    const entries = selected.map((file) => ({
      id: crypto.randomUUID(),
      filename: file.name,
      mimeType: attachmentType(file) || file.type || 'Unknown format',
      size: file.size,
      file,
      status: 'uploading' as const,
      progress: 0,
    }));
    setFiles((current) => [...current, ...entries]);
    entries.forEach(queueUpload);
  };
  const remove = async (entry: DraftFile) => {
    setError(null);
    const active = controllers.current.get(entry.id);
    if (active) {
      active.abort();
      setFiles((current) => current.filter((file) => file.id !== entry.id));
      await discussionsService.removeAttachment(scope, discussionId, entry.id).catch(() => {});
      return;
    }
    if (entry.attachment?.kind !== 'artifact') {
      try {
        await discussionsService.removeAttachment(scope, discussionId, entry.id);
      } catch (reason) {
        if (
          !(reason instanceof ApiError) ||
          reason.status !== 409 ||
          reason.message !== 'File is already attached to a message'
        ) {
          setError(reason instanceof Error ? reason.message : 'Could not remove file');
          return;
        }
      }
    }
    setFiles((current) => current.filter((file) => file.id !== entry.id));
  };
  return (
    <div
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        pick([...event.dataTransfer.files]);
      }}
      onPaste={(event) => {
        const images = [...event.clipboardData.files].filter((file) =>
          file.type.startsWith('image/'),
        );
        if (!images.length) return;
        event.preventDefault();
        pick(images);
      }}
    >
      <DiscussionInput
        {...inputProps}
        onSend={(content, mentions) => {
          const attachments = files.flatMap((entry) =>
            entry.attachment ? [entry.attachment] : [],
          );
          onSend(content, mentions, attachments);
          setFiles([]);
          setError(null);
        }}
        hasAttachments={files.some((entry) => entry.status === 'ready')}
        sendBlocked={files.length > 20 || files.some((entry) => entry.status !== 'ready')}
        attachmentControls={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-muted-foreground hover:text-foreground"
                  disabled={inputProps.disabled || files.length >= 20}
                  aria-label="Add attachment"
                  title="Add attachment"
                >
                  <Paperclip className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" sideOffset={8}>
                <DropdownMenuItem onSelect={() => fileInput.current?.click()}>
                  <DiscussionAttachmentIcon type="document" /> Documents
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => imageInput.current?.click()}>
                  <DiscussionAttachmentIcon type="image" /> Images
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setPickerOpen(true)}>
                  <DiscussionAttachmentIcon type="artifact" /> Share existing artifact
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <input
              ref={fileInput}
              type="file"
              multiple
              disabled={inputProps.disabled}
              hidden
              aria-label="Choose discussion documents"
              accept={Object.entries(ATTACHMENT_TYPES)
                .filter(([, mimeType]) => !mimeType.startsWith('image/'))
                .map(([extension]) => `.${extension}`)
                .join(',')}
              onChange={(event) => {
                pick([...(event.target.files ?? [])]);
                event.target.value = '';
              }}
            />
            <input
              ref={imageInput}
              type="file"
              multiple
              disabled={inputProps.disabled}
              hidden
              aria-label="Choose discussion images"
              accept={Object.entries(ATTACHMENT_TYPES)
                .filter(([, mimeType]) => mimeType.startsWith('image/'))
                .map(([extension]) => `.${extension}`)
                .join(',')}
              onChange={(event) => {
                pick([...(event.target.files ?? [])]);
                event.target.value = '';
              }}
            />
          </>
        }
        attachmentPreview={
          (files.length > 0 || error) && (
            <div className="px-3 pt-2 space-y-2">
              <div className="max-h-48 overflow-y-auto space-y-2">
                {files.map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded-md border p-2 text-xs"
                    aria-label={`Attachment ${entry.filename}`}
                  >
                    <div className="flex items-start gap-2">
                      <DiscussionAttachmentIcon
                        type={
                          entry.attachment?.kind === 'artifact'
                            ? 'artifact'
                            : entry.mimeType.startsWith('image/')
                              ? 'image'
                              : 'document'
                        }
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate" title={entry.filename}>
                          {entry.filename}
                        </p>
                        <p className="text-muted-foreground">
                          {(entry.size / 1024).toFixed(1)} KiB
                          {` · ${entry.mimeType}`}
                        </p>
                        {entry.status === 'uploading' && (
                          <AttachmentUploadProgress
                            value={entry.progress}
                            label={`Uploading ${entry.filename}`}
                          />
                        )}
                        {entry.error && (
                          <p role="alert" className="text-destructive">
                            {entry.error}
                          </p>
                        )}
                      </div>
                      {entry.status === 'failed' && entry.file && (
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="h-6 w-6"
                          aria-label={`Retry ${entry.filename}`}
                          onClick={() => queueUpload(entry)}
                        >
                          <RotateCcw className="h-3 w-3" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-6 w-6"
                        aria-label={`${entry.status === 'uploading' ? 'Cancel' : 'Remove'} ${entry.filename}`}
                        onClick={() => void remove(entry)}
                      >
                        <X className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
              {files.length > 20 && (
                <p role="alert" className="text-xs text-destructive">
                  A message can reference at most 20 attachments. Remove some before sending.
                </p>
              )}
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>
          )
        }
      />
      <ArtifactPicker
        scope={scope}
        discussionId={discussionId}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onPick={(attachment) => {
          setFiles((current) =>
            current.some(
              (entry) =>
                entry.attachment?.kind === 'artifact' &&
                entry.attachment.versionId === attachment.versionId &&
                (entry.attachment.logicalKey || entry.attachment.artifactId) ===
                  (attachment.logicalKey || attachment.artifactId),
            )
              ? current
              : [
                  ...current,
                  {
                    id: crypto.randomUUID(),
                    filename: attachment.title,
                    mimeType: attachment.mimeType,
                    size: attachment.size,
                    attachment,
                    status: 'ready',
                    progress: 100,
                  },
                ],
          );
        }}
      />
    </div>
  );
}

function ArtifactPicker({
  scope,
  discussionId,
  open,
  onOpenChange,
  onPick,
}: {
  scope: DiscussionScope;
  discussionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (attachment: DiscussionArtifact) => void;
}) {
  const [artifacts, setArtifacts] = useState<
    Array<{ artifactId: string; logicalKey?: string; title: string }>
  >([]);
  const [artifactKey, setArtifactKey] = useState('');
  const selectedArtifact = artifacts.find(
    (row) => (row.logicalKey || row.artifactId) === artifactKey,
  );
  const [versions, setVersions] = useState<DiscussionArtifact[]>([]);
  const [versionId, setVersionId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    setArtifactKey('');
    setVersionId('');
    setVersions([]);
    discussionsService
      .listArtifacts(scope, discussionId)
      .then((rows) => {
        if (!cancelled) setArtifacts(rows);
      })
      .catch((reason) => {
        if (!cancelled) setError(String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [open, scope, discussionId]);
  useEffect(() => {
    if (!selectedArtifact) return;
    let cancelled = false;
    discussionsService
      .artifactVersions(
        scope,
        discussionId,
        selectedArtifact.artifactId,
        selectedArtifact.logicalKey,
      )
      .then((rows) => {
        if (!cancelled) {
          setVersions(rows);
          setVersionId(rows[0]?.versionId || '');
        }
      })
      .catch((reason) => {
        if (!cancelled) setError(String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedArtifact, scope, discussionId]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share existing artifact</DialogTitle>
          <DialogDescription>
            Choose the artifact version to reference in this discussion.
          </DialogDescription>
        </DialogHeader>
        <label className="text-sm">
          Artifact
          <select
            aria-label="Artifact"
            className="mt-1 block w-full rounded-md border bg-background p-2"
            value={artifactKey}
            onChange={(event) => {
              setArtifactKey(event.target.value);
              setVersions([]);
              setVersionId('');
            }}
          >
            <option value="">Choose an artifact</option>
            {artifacts.map((artifact) => (
              <option
                key={artifact.logicalKey || artifact.artifactId}
                value={artifact.logicalKey || artifact.artifactId}
              >
                {artifact.title}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Version
          <select
            aria-label="Artifact version"
            className="mt-1 block w-full rounded-md border bg-background p-2"
            value={versionId}
            onChange={(event) => setVersionId(event.target.value)}
            disabled={!versions.length}
          >
            <option value="">Choose a version</option>
            {versions.map((version) => (
              <option key={version.versionId} value={version.versionId}>
                {version.versionId === 'current' ? 'Current' : 'Archived'} · generation{' '}
                {version.generation}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button
          disabled={!selectedArtifact || !versionId || busy}
          onClick={async () => {
            if (!selectedArtifact) return;
            setBusy(true);
            setError(null);
            try {
              onPick(
                await discussionsService.pinArtifact(
                  scope,
                  discussionId,
                  selectedArtifact.artifactId,
                  versionId,
                  selectedArtifact.logicalKey,
                ),
              );
              onOpenChange(false);
            } catch (reason) {
              setError(String(reason));
            } finally {
              setBusy(false);
            }
          }}
        >
          Share version
        </Button>
      </DialogContent>
    </Dialog>
  );
}
