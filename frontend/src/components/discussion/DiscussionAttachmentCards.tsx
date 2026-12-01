import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Download, FileText, Image as ImageIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
          key={`${attachment.kind}:${attachment.kind === 'file' ? attachment.attachmentId : attachment.artifactId}:${attachment.versionId}`}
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
  const artifactId = attachment.kind === 'artifact' ? attachment.artifactId : null;
  const versionId = attachment.versionId;
  const image =
    attachment.kind === 'file' &&
    ['image/png', 'image/jpeg', 'image/webp'].includes(attachment.mimeType);
  useEffect(() => {
    if (!artifactId) return;
    let cancelled = false;
    const refresh = () => {
      discussionsService
        .readArtifact(scope, discussionId, { artifactId, versionId }, { includeContent: false })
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
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
  }, [artifactId, versionId, scope, discussionId]);
  const run = async (action: 'preview' | 'download') => {
    setBusy(true);
    setError(null);
    try {
      if (attachment.kind === 'artifact') {
        const result = await discussionsService.readArtifact(scope, discussionId, attachment);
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
        if (action === 'preview') {
          setPreview(url);
          setOpen(true);
        } else {
          const link = document.createElement('a');
          link.href = url;
          link.download = attachment.filename;
          link.rel = 'noopener noreferrer';
          link.click();
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'File access failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="not-prose rounded-md border bg-background p-2 text-xs">
      <div className="flex items-start gap-2">
        <FileText className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="break-words">
            {attachment.kind === 'artifact' ? attachment.title : attachment.filename}
          </p>
          <p className="text-muted-foreground">
            {attachment.mimeType} · {(attachment.size / 1024).toFixed(1)} KiB
          </p>
          {attachment.kind === 'artifact' && (
            <p className="text-muted-foreground">
              Artifact · generation {attachment.generation}
              {artifact?.hasNewerVersion && ' · Newer version available'}
              {artifact?.sourceAvailable === false && ' · No current artifact version'}
              {artifact?.available === false && ' · This version is no longer available'}
            </p>
          )}
          <div className="flex flex-wrap gap-1 mt-1">
            {image && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 text-xs"
                disabled={busy}
                onClick={() => void run('preview')}
              >
                <ImageIcon className="h-3 w-3 mr-1" /> Preview image
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 text-xs"
              disabled={busy || artifact?.available === false}
              onClick={() => void run('download')}
            >
              <Download className="h-3 w-3 mr-1" />
              {attachment.kind === 'artifact' ? 'View shared version' : 'Download'}
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
      </div>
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
        </DialogContent>
      </Dialog>
    </div>
  );
}
