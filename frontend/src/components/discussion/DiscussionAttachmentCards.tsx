import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DiscussionAttachmentIcon } from './DiscussionAttachmentIcon';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  discussionsService,
  type DiscussionAttachment,
  type DiscussionArtifactRead,
  type DiscussionScope,
} from '@/services/discussions';

export function DiscussionAttachmentCards({
  scope,
  discussionId,
  messageId,
  attachments,
}: {
  scope: DiscussionScope;
  discussionId: string;
  messageId: string;
  attachments: DiscussionAttachment[];
}) {
  return (
    <div className="my-1 space-y-1">
      {attachments.map((attachment) => (
        <AttachmentCard
          key={JSON.stringify([
            scope.kind,
            scope.kind === 'intent' ? scope.projectId : null,
            scope.kind === 'intent' ? scope.intentId : scope.sprintId,
            discussionId,
            messageId,
            attachment.kind,
            attachment.kind === 'file'
              ? attachment.attachmentId
              : attachment.logicalKey || attachment.artifactId,
            attachment.versionId,
          ])}
          scope={scope}
          discussionId={discussionId}
          messageId={messageId}
          attachment={attachment}
        />
      ))}
    </div>
  );
}

function AttachmentCard({
  scope,
  discussionId,
  messageId,
  attachment,
}: {
  scope: DiscussionScope;
  discussionId: string;
  messageId: string;
  attachment: DiscussionAttachment;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [artifact, setArtifact] = useState<DiscussionArtifactRead | null>(null);
  const lifetime = useRef(0);
  useEffect(
    () => () => {
      lifetime.current++;
    },
    [],
  );
  useEffect(
    () => () => {
      if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const artifactId = attachment.kind === 'artifact' ? attachment.artifactId : null;
  const logicalKey = attachment.kind === 'artifact' ? attachment.logicalKey : undefined;
  const versionId = attachment.versionId;
  const image =
    attachment.kind === 'file' &&
    attachment.previewSupported !== false &&
    ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(attachment.mimeType);
  const artifactStatus = [
    artifact?.hasNewerVersion && 'Newer version available',
    artifact?.sourceAvailable === false && 'No current artifact version',
    artifact?.available === false && 'This version is no longer available',
  ]
    .filter(Boolean)
    .join(' · ');
  useEffect(() => {
    if (!artifactId) return;
    let cancelled = false;
    const refresh = () => {
      discussionsService
        .readArtifact(
          scope,
          discussionId,
          { artifactId, versionId, ...(logicalKey ? { logicalKey } : {}) },
          { includeContent: false },
        )
        .then((result) => {
          if (!cancelled) {
            setArtifact((previous) => ({
              ...result,
              content: result.available ? previous?.content : undefined,
            }));
            setError(null);
          }
        })
        .catch((reason) => {
          if (!cancelled) setError(String(reason));
        });
    };
    refresh();
    return () => {
      cancelled = true;
    };
  }, [artifactId, logicalKey, versionId, scope, discussionId]);
  const run = async (action: 'preview' | 'download') => {
    const active = lifetime.current;
    setBusy(true);
    setError(null);
    try {
      if (attachment.kind === 'artifact') {
        const result = await discussionsService.readArtifact(scope, discussionId, attachment);
        if (active !== lifetime.current) return;
        setArtifact(result);
        setOpen(true);
      } else {
        const { url } = await discussionsService.downloadAttachment(
          scope,
          discussionId,
          messageId,
          attachment.attachmentId,
          action === 'preview',
        );
        if (active !== lifetime.current) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
          return;
        }
        if (action === 'preview') {
          setPreview(url);
          setOpen(true);
        } else {
          const link = document.createElement('a');
          link.href = url;
          link.download = attachment.filename;
          link.rel = 'noopener noreferrer';
          link.click();
          if (url.startsWith('blob:')) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      }
    } catch (reason) {
      if (active === lifetime.current)
        setError(reason instanceof Error ? reason.message : 'File access failed');
    } finally {
      if (active === lifetime.current) setBusy(false);
    }
  };
  return (
    <div className="not-prose rounded-md border bg-background text-xs">
      <button
        type="button"
        className="flex w-full cursor-pointer items-start gap-2 rounded-md p-2 text-left transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
        disabled={busy || artifact?.available === false}
        aria-busy={busy}
        aria-label={
          attachment.kind === 'artifact'
            ? `View shared version: ${attachment.title}`
            : `${image ? 'Preview' : 'Download'} ${attachment.filename}`
        }
        onClick={() => void run(image ? 'preview' : 'download')}
      >
        <DiscussionAttachmentIcon
          type={
            attachment.kind === 'artifact'
              ? 'artifact'
              : attachment.mimeType.startsWith('image/')
                ? 'image'
                : 'document'
          }
        />
        <span className="min-w-0 flex-1">
          <span className="block break-words">
            {attachment.kind === 'artifact' ? attachment.title : attachment.filename}
          </span>
          <span className="block text-muted-foreground">
            {attachment.mimeType} · {(attachment.size / 1024).toFixed(1)} KiB
          </span>
          {attachment.kind === 'artifact' && artifactStatus && (
            <span className="block text-muted-foreground">{artifactStatus}</span>
          )}
        </span>
      </button>
      {error && (
        <p role="alert" className="px-2 pb-2 text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={open}
        onOpenChange={(value) => {
          setOpen(value);
          if (!value) setPreview(null);
        }}
      >
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {attachment.kind === 'artifact' ? attachment.title : attachment.filename}
            </DialogTitle>
            <DialogDescription>
              {attachment.kind === 'artifact'
                ? `Shared artifact version ${attachment.versionId}`
                : attachment.mimeType}
            </DialogDescription>
          </DialogHeader>
          {preview && (
            <img
              src={preview}
              alt={attachment.filename}
              className="max-w-full"
              onError={() =>
                setError('Preview could not be loaded. Close and reopen it to refresh access.')
              }
            />
          )}
          {artifact?.content !== undefined && (
            <div className="prose prose-sm dark:prose-invert max-w-none break-words [&_pre]:overflow-x-auto">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                components={{ img: ({ alt }) => <span>{alt || 'Image reference'}</span> }}
              >
                {artifact.content}
              </ReactMarkdown>
            </div>
          )}
          {artifact?.available === false && <p>This artifact version is no longer available.</p>}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {image && (
            <DialogFooter>
              <Button type="button" size="sm" disabled={busy} onClick={() => void run('download')}>
                <Download aria-hidden="true" /> Download
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
