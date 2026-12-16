import { useUiLanguage } from '@/lib/uiLanguage';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { Loader2, Ticket } from 'lucide-react';
import { useSpacePermissions } from '@/contexts/SpacePermissionsContext';
import { useProjectCache } from '@/hooks/useProjectsCache';
import { useProjectCapabilities } from '@/hooks/useProjectCapabilities';
import { intentsService, type CreateIntentInput, type Intent } from '@/services/intents';
import type { TrackerIssue } from '@/services/trackers';
import type { TrackerBinding } from '@/services/projects';
import { importTrackerIssue } from '@/services/trackerIssueImport';
import {
  attachmentType,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_TOTAL_BYTES,
  validateAttachmentFile,
} from '@/lib/attachment-policy';
import { IntentSourcePicker } from '@/components/IntentSourcePicker';
import { AttachmentPicker } from '@/components/intent/AttachmentPicker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Disclosure } from '@/components/ui/disclosure';
import { PageHeader } from '@/components/ui/page-header';
import { Textarea } from '@/components/ui/textarea';
import { IntentWizardProgress } from '@/components/intent/IntentWizardProgress';
import { formatTrackerSourceLabel } from '@/lib/trackerSourceLabel';
import { preloadRoute } from '@/routes/registry';

type SelectedSource = NonNullable<CreateIntentInput['source']> & {
  provider: string;
  entityType: string | null;
};

export default function NewIntentPage() {
  const { t } = useUiLanguage();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { projectId } = useParams<{ projectId: string }>();
  const { readOnly } = useSpacePermissions();
  const { project, loading } = useProjectCache(projectId ?? null);
  // Nothing here shows it: the compose page this form leads to needs the CLI
  // list at once, and a cold backend takes seconds to answer. Starting the
  // read here lets that wait pass while the form is filled in. A viewer cannot
  // create an intent, so nothing is read (or probed) ahead for one.
  useProjectCapabilities(readOnly ? null : projectId);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [source, setSource] = useState<SelectedSource>();
  const [attachments, setAttachments] = useState<{ id: string; file: File }[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const attachmentUrls = useRef(new Map<string, string>());
  const [showIssues, setShowIssues] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const creatingRef = useRef(false);
  const fromIntentId =
    searchParams.get('fromIntent') ??
    (location.state as { fromIntentId?: string } | null)?.fromIntentId;
  const requestedReleaseId = searchParams.get('release');
  const testReleaseMode = searchParams.get('testRelease') === '1';
  const [sourceIntent, setSourceIntent] = useState<Intent | null>(null);
  const [sourceIntentFailed, setSourceIntentFailed] = useState(false);
  const [importWarning, setImportWarning] = useState<string | undefined>();

  useEffect(() => {
    const urls = attachmentUrls.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  const pickAttachments = (selected: File[]) => {
    if (busy || readOnly || !selected.length) return;
    setAttachmentError(null);
    try {
      selected.forEach(validateAttachmentFile);
      if (attachments.length + selected.length > MAX_ATTACHMENTS) {
        throw new Error('Attach up to 50 files.');
      }
      const totalBytes =
        attachments.reduce((sum, { file }) => sum + file.size, 0) +
        selected.reduce((sum, file) => sum + file.size, 0);
      if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
        throw new Error('Attachments cannot exceed 25 MB in total.');
      }
      setAttachments((current) => [
        ...current,
        ...selected.map((file) => ({ id: crypto.randomUUID(), file })),
      ]);
    } catch (cause) {
      setAttachmentError(cause instanceof Error ? cause.message : 'Could not attach files');
    }
  };

  const removeAttachment = (id: string) => {
    const url = attachmentUrls.current.get(id);
    if (url) URL.revokeObjectURL(url);
    attachmentUrls.current.delete(id);
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentError(null);
  };

  useEffect(() => {
    const request = ++requestRef.current;
    setSourceIntent(null);
    setSourceIntentFailed(false);
    if (projectId && fromIntentId) {
      setBusy(true);
      intentsService
        .get(projectId, fromIntentId)
        .then(({ intent }) => {
          if (request !== requestRef.current) return;
          setSourceIntent(intent);
          setTitle(intent.title ?? '');
          setPrompt(intent.prompt ?? '');
        })
        .catch(() => {
          if (request === requestRef.current) setSourceIntentFailed(true);
        })
        .finally(() => {
          if (request === requestRef.current) setBusy(false);
        });
    }
    return () => {
      requestRef.current += 1;
    };
  }, [projectId, fromIntentId]);

  const create = async (
    nextStep: number,
    seed = { title, prompt, source },
    warning = importWarning,
  ) => {
    if (!projectId || creatingRef.current || readOnly || !seed.title.trim() || !seed.prompt.trim())
      return;
    creatingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const intent = await intentsService.create(projectId, {
        draftOnly: true,
        title: seed.title.trim(),
        prompt: seed.prompt.trim(),
        ...(requestedReleaseId || testReleaseMode || fromIntentId
          ? {
              draftSetup: {
                ...(requestedReleaseId ? { requestedReleaseId } : {}),
                ...(testReleaseMode ? { testReleaseMode: true } : {}),
                ...(fromIntentId ? { fromIntentId } : {}),
              },
            }
          : {}),
        ...(seed.source
          ? {
              source: {
                bindingId: seed.source.bindingId,
                resourceType: seed.source.resourceType,
                resourceId: seed.source.resourceId,
                resourceUrl: seed.source.resourceUrl,
              },
            }
          : {}),
      });
      const composePath = `/space/${projectId}/intent/${intent.id}/compose`;
      // Keep the completed form visible while the destination chunk loads.
      await preloadRoute(composePath);
      navigate(composePath, {
        state: {
          createdIntent: intent,
          wizardStep: nextStep,
          requestedReleaseId,
          testReleaseMode,
          fromIntentId,
          importWarning: warning,
          importTrackerAttachments: Boolean(seed.source),
          incomingFiles: attachments.map(({ file }) => file),
          sourceIssue: seed.source
            ? {
                bindingId: seed.source.bindingId,
                resourceId: seed.source.resourceId,
                entityType: seed.source.entityType,
                title: seed.title,
              }
            : undefined,
        },
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Failed to create draft');
    } finally {
      creatingRef.current = false;
      setBusy(false);
    }
  };

  const selectIssue = async (issue: TrackerIssue, binding: TrackerBinding) => {
    if (!projectId || busy || readOnly) return;
    const request = ++requestRef.current;
    setBusy(true);
    setShowIssues(false);
    setError(null);
    setImportWarning(undefined);
    const selectedSource = {
      bindingId: binding.id,
      provider: binding.provider,
      entityType: issue.entityType ?? null,
      resourceType: issue.resourceType,
      resourceId: issue.resourceId,
      resourceUrl: issue.resourceUrl,
    };
    setSource(selectedSource);
    setTitle(issue.title);
    setPrompt('');
    try {
      const {
        issue: fullIssue,
        prompt: importedPrompt,
        warning,
      } = await importTrackerIssue(projectId, binding, issue);
      if (request !== requestRef.current) return;
      setPrompt(importedPrompt);
      setImportWarning(warning);
      const importedSource = {
        ...selectedSource,
        entityType: fullIssue.entityType ?? selectedSource.entityType,
      };
      setSource(importedSource);
      // Stay on Intent: the persisted draft supports normal attachment imports.
      await create(
        1,
        { title: issue.title, prompt: importedPrompt, source: importedSource },
        warning,
      );
    } catch (cause) {
      if (request === requestRef.current)
        setError(cause instanceof Error ? cause.message : 'Could not import issue');
    } finally {
      if (request === requestRef.current) setBusy(false);
    }
  };

  if (loading) return <Skeleton className="h-[400px] rounded-lg" />;
  if (!project) return <p className="text-destructive">Space not found</p>;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <PageHeader title={t('New Intent')} />
      <IntentWizardProgress step={1} />
      {testReleaseMode && (
        <p role="status" className="rounded-md border bg-muted p-3 text-sm">
          Version validation: this draft uses the selected release without publishing it to other
          users. Platform administrator access is required.
        </p>
      )}
      {sourceIntent && (
        <p
          role="status"
          className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground"
        >
          Started from{' '}
          <span className="font-medium text-foreground">
            {sourceIntent.title || sourceIntent.id}
          </span>
          {sourceIntent.methodologyRelease?.upstreamVersion
            ? ` (AI-DLC ${sourceIntent.methodologyRelease.upstreamVersion})`
            : ''}
          . The original intent is unchanged and stays on its version; this new intent recomputes
          its plan on the version you choose in the next step.
        </p>
      )}
      {sourceIntentFailed && (
        <p
          role="status"
          className="rounded-md border bg-muted/30 p-3 text-sm text-muted-foreground"
        >
          Could not load the source intent — starting from a blank intent instead.
        </p>
      )}
      {importWarning && (
        <p role="status" className="text-sm text-muted-foreground">
          {importWarning}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!!project.trackers.length && (
        <Disclosure
          variant="card"
          icon={<Ticket aria-hidden="true" />}
          title={t('Start from an issue')}
          summary={source ? formatTrackerSourceLabel(source) : undefined}
          description={t(
            'The issue title and description seed this intent. You can edit both afterwards.',
          )}
          headingLevel={2}
          open={showIssues}
          onOpenChange={setShowIssues}
          contentClassName="flex max-h-[min(50vh,28rem)] min-h-0 flex-col"
        >
          <IntentSourcePicker
            project={project}
            selected={source ?? null}
            disabled={busy || readOnly}
            onSelect={selectIssue}
          />
        </Disclosure>
      )}
      <div className="space-y-5">
        <div className="space-y-1.5">
          <div className="flex items-center gap-1">
            <Label htmlFor="intent-title">{t('Title')}</Label>
            <span className="text-destructive" title={t('Required')} aria-hidden="true">
              *
            </span>
          </div>
          <Input
            id="intent-title"
            required
            className="bg-card"
            value={title}
            disabled={busy || readOnly}
            placeholder={t('e.g. Add user authentication')}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="intent-prompt">{t('Description')}</Label>
              <span className="text-destructive" title={t('Required')} aria-hidden="true">
                *
              </span>
            </div>
            {busy && source && (
              <span
                role="status"
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                {t('Importing issue…')}
              </span>
            )}
          </div>
          <Textarea
            id="intent-prompt"
            required
            rows={10}
            className="min-h-24 resize-y bg-card"
            value={prompt}
            disabled={busy || readOnly}
            placeholder={t('Describe what to build — e.g. Implement authentication with SSO…')}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </div>
        <AttachmentPicker
          files={attachments.map(({ id, file }) => ({
            attachmentId: id,
            filename: file.name,
            mimeType: attachmentType(file),
            size: file.size,
          }))}
          disabled={busy || readOnly}
          error={attachmentError}
          onPick={pickAttachments}
          onRemove={removeAttachment}
          getFileUrl={async (id) => {
            const attachment = attachments.find((item) => item.id === id);
            if (!attachment) throw new Error('Attachment not found');
            let url = attachmentUrls.current.get(id);
            if (!url) {
              url = URL.createObjectURL(attachment.file);
              attachmentUrls.current.set(id, url);
            }
            return { url };
          }}
        />
      </div>
      <div className="flex justify-between">
        <Button variant="outline" disabled={busy} onClick={() => navigate(`/space/${projectId}`)}>
          {t('Cancel')}
        </Button>
        <Button
          disabled={busy || readOnly || !title.trim() || !prompt.trim()}
          onClick={() => create(2)}
        >
          {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {t('Next')}
        </Button>
      </div>
    </div>
  );
}
