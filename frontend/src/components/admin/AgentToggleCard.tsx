import type { ReactNode } from 'react';
import { Disclosure } from '@/components/ui/disclosure';
import { Switch } from '@/components/ui/switch';

// Nested inside the "Advanced agent settings" Disclosure, whose open state
// would otherwise rotate every descendant chevron (shared `group/disclosure`).
export const NESTED_DISCLOSURE_CLASS =
  '[&[data-state=closed]>[data-slot=disclosure-header]>svg]:rotate-0 [&[data-state=open]>[data-slot=disclosure-header]>svg]:rotate-180';

interface AgentToggleCardProps {
  icon: ReactNode;
  title: string;
  /** The stored value as read in the collapsed header, e.g. "On". */
  summary: string;
  description: ReactNode;
  switchId: string;
  switchLabel: string;
  help: ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  defaultOpen: boolean;
}

/** One platform-wide switch in a collapsible card; the page owns the draft and the save. */
export function AgentToggleCard({
  icon,
  title,
  summary,
  description,
  switchId,
  switchLabel,
  help,
  checked,
  onCheckedChange,
  disabled,
  defaultOpen,
}: AgentToggleCardProps) {
  return (
    <Disclosure
      variant="card"
      icon={icon}
      title={title}
      summary={summary}
      description={description}
      defaultOpen={defaultOpen}
      headingLevel={3}
      className={NESTED_DISCLOSURE_CLASS}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <label htmlFor={switchId} className="text-xs font-medium">
            {switchLabel}
          </label>
          <p className="text-2xs leading-relaxed text-muted-foreground">{help}</p>
        </div>
        <Switch
          id={switchId}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onCheckedChange}
        />
      </div>
    </Disclosure>
  );
}
