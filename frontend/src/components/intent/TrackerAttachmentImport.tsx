import { uiI18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  intentsService,
  type TrackerAttachmentCandidate,
  type TrackerAttachmentImportResult,
} from '@/services/intents';
import { Button } from '@/components/ui/button';
import { Loader2 } from 'lucide-react';

type Result = TrackerAttachmentCandidate &
  (TrackerAttachmentImportResult | { status: 'pending' | 'importing' });

export function TrackerAttachmentImport({
  projectId,
  intentId,
  autoImport,
  disabled,
  onAutoImportStarted,
  onBusyChange,
  onImported,
}: {
  projectId: string;
  intentId: string;
  autoImport: boolean;
  disabled: boolean;
  onAutoImportStarted: () => void;
  onBusyChange: (busy: boolean) => void;
  onImported: () => void;
}) {
  const { t } = useTranslation();
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const running = useRef(false);
  const initialized = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (importFiles = true) => {
      if (running.current) return;
      running.current = true;
      setBusy(importFiles);
      if (importFiles) onBusyChange(true);
      setMessage(null);
      setResults([]);
      try {
        const discovery = await intentsService.trackerAttachments(projectId, intentId);
        if (!mounted.current) return;
        if (!discovery.attachments) {
          setMessage(
            discovery.reason ||
              uiI18n.t('trackerAttachmentImport.couldNotDiscoverIssueAttachments'),
          );
          return;
        }
        const candidates = discovery.attachments;
        setResults(
          candidates.map((file) =>
            file.skipReason
              ? { ...file, status: 'skipped', reason: file.skipReason }
              : { ...file, status: 'pending' },
          ),
        );
        if (!importFiles) return;
        for (const file of candidates) {
          if (!mounted.current) break;
          setResults((current) =>
            current.map((row) => (row.id === file.id ? { ...file, status: 'importing' } : row)),
          );
          let result: TrackerAttachmentImportResult;
          try {
            result = file.skipReason
              ? { status: 'skipped', reason: file.skipReason }
              : await intentsService.importTrackerAttachment(projectId, intentId, file.id);
          } catch (error) {
            result = {
              status: 'failed',
              reason:
                error instanceof Error
                  ? error.message
                  : uiI18n.t('trackerAttachmentImport.importFailedRetryToCheckWhetherThe'),
            };
          }
          if (!mounted.current) break;
          setResults((current) =>
            current.map((row) => (row.id === file.id ? { ...file, ...result } : row)),
          );
          if (result.status === 'imported') onImported();
        }
      } catch (error) {
        if (mounted.current)
          setMessage(
            error instanceof Error
              ? error.message
              : uiI18n.t('trackerAttachmentImport.couldNotImportIssueAttachments'),
          );
      } finally {
        running.current = false;
        if (mounted.current) {
          setBusy(false);
          if (importFiles) onBusyChange(false);
        }
      }
    },
    [projectId, intentId, onBusyChange, onImported],
  );

  useEffect(() => {
    if (initialized.current || disabled) return;
    initialized.current = true;
    if (autoImport) onAutoImportStarted();
    void run(autoImport);
  }, [autoImport, disabled, onAutoImportStarted, run]);

  const unresolvedResults = results.filter((file) => file.status !== 'imported');
  if (!busy && !message && unresolvedResults.length === 0) return null;

  return (
    <div
      className="space-y-2 rounded-md border p-3"
      aria-label={t('trackerAttachmentImport.trackerAttachmentImport')}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">
          {t('trackerAttachmentImport.filesFromTheSourceIssue')}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || busy}
          onClick={() => void run()}
        >
          {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
          {busy
            ? t('trackerAttachmentImport.importing')
            : results.length
              ? t('trackerAttachmentImport.retryImport')
              : t('trackerAttachmentImport.importAttachments')}
        </Button>
      </div>
      {message && (
        <p className="text-xs text-muted-foreground" role="status">
          {message}
        </p>
      )}
      {unresolvedResults.length > 0 && (
        <ul className="space-y-1 text-xs" aria-live="polite">
          {unresolvedResults.map((file) => (
            <li key={file.id}>
              {file.filename}:{' '}
              {file.status === 'pending'
                ? uiI18n.t('trackerAttachmentImport.notImported')
                : uiI18n.resolvedLanguage === 'ja'
                  ? t(
                      (
                        {
                          importing: 'trackerAttachmentImport.importingStatus',
                          imported: 'work.completed',
                          skipped: 'status.skipped',
                          failed: 'work.failed',
                        } as const
                      )[file.status],
                    )
                  : file.status}
              {'reason' in file && file.reason ? ` — ${file.reason}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
