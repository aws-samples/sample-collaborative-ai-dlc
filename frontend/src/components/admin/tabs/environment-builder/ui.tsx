import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { TONE_CLASSES, type StatusTone } from '@/lib/statusModel';
import type { EnvironmentScanFinding } from '@/services/environments';
import { cn } from '@/lib/utils';

/** Master/detail lists stay scannable below this size; search and filter appear from here. */
export const LIST_CONTROLS_MIN_ITEMS = 6;

export const ACTIVE_REVISION_STATUSES = new Set(['QUEUED', 'BUILDING', 'SCANNING', 'VERIFYING']);

const SEVERITY_TONES: Record<string, StatusTone> = {
  CRITICAL: 'danger',
  HIGH: 'warning',
  MEDIUM: 'waiting',
};

export const severityTone = (severity: string): StatusTone =>
  SEVERITY_TONES[severity.toUpperCase()] ?? 'neutral';

export const severityClass = (severity: string) => TONE_CLASSES[severityTone(severity)].pill;

export const severityLabel = (severity: string) =>
  severity.charAt(0).toUpperCase() + severity.slice(1).toLowerCase();

export const SEVERITIES = [
  ['CRITICAL', 'Critical'],
  ['HIGH', 'High'],
  ['MEDIUM', 'Medium'],
  ['LOW', 'Low'],
  ['INFORMATIONAL', 'Informational'],
  ['UNTRIAGED', 'Untriaged'],
  ['UNDEFINED', 'Undefined'],
] as const;
export const severityRank = (severity: string) => {
  const rank = SEVERITIES.findIndex(([key]) => key === severity);
  return rank === -1 ? SEVERITIES.length : rank;
};
const findingCollator = new Intl.Collator('en', { numeric: true });

// The severity and ID rule of compareScanFindings in the API, for revisions
// scanned before it ordered IDs by number (CVE-2026-58055 before
// CVE-2026-6238). The sort is stable, so the stored package order stays.
export const sortedFindings = (findings: EnvironmentScanFinding[]) =>
  findings.toSorted(
    (left, right) =>
      severityRank(left.severity) - severityRank(right.severity) ||
      findingCollator.compare(left.id, right.id),
  );

const packageLabel = (finding: EnvironmentScanFinding) =>
  `${finding.packageName ?? 'Unknown package'}${finding.packageVersion ? ` ${finding.packageVersion}` : ''}`;

export function FindingsPreview({
  findings,
  max = 6,
}: {
  findings: EnvironmentScanFinding[];
  max?: number;
}) {
  if (findings.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        The finding list is in Details and evidence below the lifecycle.
      </p>
    );
  }
  const shown = sortedFindings(findings).slice(0, max);
  const remaining = findings.length - shown.length;
  return (
    <div className="space-y-2">
      <ul aria-label="Package findings" className="divide-y rounded-lg border text-xs">
        {shown.map((finding, index) => (
          <li
            key={`${finding.id}-${index}`}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2"
          >
            <Badge
              variant="outline"
              size="sm"
              className={cn('border-transparent', severityClass(finding.severity))}
            >
              {severityLabel(finding.severity)}
            </Badge>
            <span className="font-medium">{packageLabel(finding)}</span>
            {finding.id && (
              <span className="ml-auto font-mono text-2xs text-muted-foreground">{finding.id}</span>
            )}
          </li>
        ))}
      </ul>
      {remaining > 0 && (
        <p className="text-2xs text-muted-foreground">
          {remaining} more in Details and evidence below the lifecycle.
        </p>
      )}
    </div>
  );
}

export function Section({
  title,
  description,
  badge,
  children,
}: {
  title: string;
  description?: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border bg-card">
      <div className="flex items-start justify-between gap-3 border-b px-4 py-3.5">
        <div>
          <h4 className="text-sm font-semibold">{title}</h4>
          {description && (
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
          )}
        </div>
        {badge}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

export function ProcessOverview({
  title = 'How this works',
  steps,
  activeIndex = 0,
}: {
  title?: string;
  steps: { label: string; description: string }[];
  activeIndex?: number;
}) {
  const activeStep = steps[activeIndex] ?? steps[0];
  return (
    <section aria-label={title} className="rounded-lg border bg-muted/10 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="text-2xs font-medium text-muted-foreground">{title}</p>
        <ol className="flex flex-wrap items-center gap-1.5">
          {steps.map((step, index) => (
            <li key={step.label} className="flex items-center gap-1.5">
              <span
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-2xs font-semibold text-muted-foreground',
                  index === activeIndex && 'border-primary bg-primary text-primary-foreground',
                )}
              >
                {index + 1}
              </span>
              <span
                className={cn(
                  'text-2xs text-muted-foreground',
                  index === activeIndex && 'font-semibold text-foreground',
                )}
              >
                {step.label}
              </span>
              {index < steps.length - 1 && (
                <span aria-hidden="true" className="text-2xs text-muted-foreground/60">
                  →
                </span>
              )}
            </li>
          ))}
        </ol>
      </div>
      {activeStep && (
        <p className="mt-2 border-t pt-2 text-2xs leading-relaxed text-muted-foreground">
          <span className="font-medium text-foreground">Current: {activeStep.label}.</span>{' '}
          {activeStep.description}
        </p>
      )}
    </section>
  );
}

export function Disclosure({
  title,
  icon,
  children,
  defaultOpen = false,
  className,
  contentClassName,
}: {
  title: string;
  icon?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  className?: string;
  contentClassName?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className={className}>
      <div className="overflow-hidden rounded-xl border bg-background">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            aria-label={title}
            className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left"
          >
            <span className="flex items-center gap-2 text-xs font-semibold">
              {icon}
              {title}
            </span>
            <ChevronDown
              className={cn(
                'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform',
                open && 'rotate-180',
              )}
            />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className={cn('border-t p-3', contentClassName)}>{children}</div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}
