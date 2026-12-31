import { useTranslation } from 'react-i18next';
import { uiI18n } from '@/lib/i18n';
/** The progress indicator used by attachment pickers and composers. */
export function AttachmentUploadProgress({
  value,
  label = uiI18n.t('attachmentUploadProgress.attachmentUploadProgress'),
}: {
  value: number | null;
  label?: string;
}) {
  useTranslation();
  return (
    <div
      className="h-1.5 overflow-hidden rounded bg-muted"
      data-testid="attachment-progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value ?? undefined}
    >
      <div
        className={`h-full bg-primary ${value === null ? 'animate-pulse' : 'transition-all'}`}
        style={{ width: `${value ?? 100}%` }}
      />
    </div>
  );
}
