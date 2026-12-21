import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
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
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [artifact, setArtifact] = useState<DiscussionArtifactRead | null>(null);
  const artifactId = attachment.kind === 'artifact' ? attachment.artifactId : null;
  const versionId = attachment.versionId;
  const image =
    attachment.kind === 'file' &&
    ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(attachment.mimeType);
  const artifactStatus = [
    artifact?.hasNewerVersion && t('discussionAttachmentCards.newerVersionAvailable'),
    artifact?.sourceAvailable === false && t('discussionAttachmentCards.noCurrentArtifactVersion'),
    artifact?.available === false && t('discussionAttachmentCards.thisVersionIsNoLongerAvailable'),
  ]
    .filter(Boolean)
    .join(' · ');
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
    return () => {
      cancelled = true;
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
      setError(
        reason instanceof Error ? reason.message : t('discussionAttachmentCards.fileAccessFailed'),
      );
    } finally {
      setBusy(false);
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
            ? t('discussionAttachmentCards.viewSharedVersionTitle', { title: attachment.title })
            : `${image ? t('aidlcReleasesTab.preview') : t('discussionAttachmentCards.download')} ${attachment.filename}`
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
                ? t('discussionAttachmentCards.sharedArtifactVersionVersionId', {
                    versionId: attachment.versionId,
                  })
                : attachment.mimeType}
            </DialogDescription>
          </DialogHeader>
          {preview && (
            <img
              src={preview}
              alt={attachment.filename}
              className="max-w-full"
              onError={() =>
                setError(t('discussionAttachmentCards.previewCouldNotBeLoadedCloseAnd'))
              }
            />
          )}
          {artifact?.content !== undefined && (
            <div className="prose prose-sm dark:prose-invert max-w-none break-words [&_pre]:overflow-x-auto">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                components={{
                  img: ({ alt }) => (
                    <span>{alt || t('discussionAttachmentCards.imageReference')}</span>
                  ),
                }}
              >
                {artifact.content}
              </ReactMarkdown>
            </div>
          )}
          {artifact?.available === false && (
            <p>{t('discussionAttachmentCards.thisArtifactVersionIsNoLongerAvailable')}</p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {image && (
            <DialogFooter>
              <Button type="button" size="sm" disabled={busy} onClick={() => void run('download')}>
                <Download aria-hidden="true" /> {t('discussionAttachmentCards.download')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
