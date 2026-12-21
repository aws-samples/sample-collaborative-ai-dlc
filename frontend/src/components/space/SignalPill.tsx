import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { TONE_CLASSES, type StatusTone } from '@/lib/statusModel';
import { plural } from '@/components/space/spaceSignals';

// One open-work signal of a space ("2 questions", "1 access request"), shared
// by the Spaces dashboard and the space page so both draw it the same way.
// min-h-6: the pill is a link, so it keeps a 24 px target.
const pillClass =
  'relative z-10 inline-flex min-h-6 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-2xs font-medium';

export function SignalPill({
  tone,
  to,
  children,
  hint,
}: {
  tone: StatusTone;
  to?: string;
  children: React.ReactNode;
  hint: string;
}) {
  const className = cn(
    pillClass,
    TONE_CLASSES[tone].pill,
    to &&
      'hover:ring-1 hover:ring-current/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
  );
  const dot = <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          {to ? (
            <Link to={to} className={className}>
              {dot}
              {children}
            </Link>
          ) : (
            <span tabIndex={0} className={cn(className, 'cursor-default')}>
              {dot}
              {children}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{hint}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// Requests to join are the Owner's to decide, not work on an intent, but they
// wait for an answer like a question does: same tone, linked to where they are
// decided.
export function AccessRequestsPill({ projectId, count }: { projectId: string; count: number }) {
  const { t } = useTranslation();
  return (
    <SignalPill
      tone="waiting"
      to={`/space/${projectId}/settings?tab=members`}
      hint={t('space.requestHint')}
    >
      {plural(count, 'accessRequest')}
    </SignalPill>
  );
}
