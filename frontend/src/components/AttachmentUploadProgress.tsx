/** The progress indicator used by attachment pickers and composers. */
export function AttachmentUploadProgress({
  value,
  label = 'Attachment upload progress',
}: {
  value: number | null;
  label?: string;
}) {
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
