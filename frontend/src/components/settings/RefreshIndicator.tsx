import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

// Shown only while a section that already has values reads newer ones; the
// values stay on screen. A first read uses the section skeleton instead.
export function RefreshIndicator({
  active,
  label = 'Refreshing',
  className,
}: {
  active: boolean;
  label?: string;
  className?: string;
}) {
  if (!active) return null;
  return (
    <span
      role="status"
      className={cn('inline-flex items-center gap-1 text-xs text-muted-foreground', className)}
    >
      <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
      {label}…
    </span>
  );
}
