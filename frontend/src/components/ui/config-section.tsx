import * as React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Disclosure, type DisclosureVariant } from '@/components/ui/disclosure';
import { StatusPill } from '@/components/ui/status-pill';
import type { ConfigStatusKey } from '@/lib/statusModel';

export interface ConfigSectionItem {
  id: string;
  title: React.ReactNode;
  icon?: React.ReactNode;
  status: ConfigStatusKey;
  /** Compact truthful value shown in the header, e.g. "GitLab · 3 repositories". */
  summary?: React.ReactNode;
  description?: React.ReactNode;
  /**
   * The body mounts when the item first opens and stays mounted (hidden)
   * after the user collapses it, so a typed draft and its unsaved-changes
   * guard survive. An item never opened never mounts (or fetches).
   */
  render: () => React.ReactNode;
  /** Shown as a Retry button while collapsed for `unknown` and `error` items. */
  onRetry?: () => void;
}

export interface ConfigSectionEmptyState {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Exactly one primary action. */
  action: React.ReactNode;
}

export interface ConfigSectionProps {
  items: ConfigSectionItem[];
  emptyState: ConfigSectionEmptyState;
  /** Title of the collapsed group holding the `none` items, e.g. "Other trackers". */
  otherLabel: string;
}

const RANK: Record<Exclude<ConfigStatusKey, 'none'>, number> = {
  error: 0,
  configured: 1,
  incomplete: 2,
  unknown: 3,
};

const OPEN_BY_DEFAULT: ReadonlySet<ConfigStatusKey> = new Set(['error', 'configured']);
const RETRYABLE: ReadonlySet<ConfigStatusKey> = new Set(['unknown', 'error']);

// A status change resets the item to its default open state.
const openKey = (item: ConfigSectionItem) => `${item.id}:${item.status}`;

export function ConfigSection({ items, emptyState, otherLabel }: ConfigSectionProps) {
  const [overrides, setOverrides] = React.useState<Record<string, boolean>>({});
  // Toggling means the item is or was open: keep its body mounted from then on.
  const [kept, setKept] = React.useState<ReadonlySet<string>>(() => new Set());
  const isOpen = (item: ConfigSectionItem) =>
    overrides[openKey(item)] ?? OPEN_BY_DEFAULT.has(item.status);
  const setOpen = (item: ConfigSectionItem, open: boolean) => {
    setOverrides((prev) => ({ ...prev, [openKey(item)]: open }));
    setKept((prev) => (prev.has(item.id) ? prev : new Set(prev).add(item.id)));
  };

  const indexed = items.map((item, index) => ({ item, index }));
  const featured = indexed
    .filter(({ item }) => item.status !== 'none')
    .toSorted(
      (a, b) =>
        RANK[a.item.status as keyof typeof RANK] - RANK[b.item.status as keyof typeof RANK] ||
        a.index - b.index,
    )
    .map(({ item }) => item);
  const others = indexed.filter(({ item }) => item.status === 'none').map(({ item }) => item);
  const showEmptyState = featured.length === 0;

  const renderItem = (item: ConfigSectionItem, variant: DisclosureVariant) => (
    <Disclosure
      key={item.id}
      variant={variant}
      title={item.title}
      icon={item.icon}
      summary={item.summary}
      description={item.description}
      status={
        item.status === 'none' ? undefined : <StatusPill kind="config" status={item.status} />
      }
      actions={
        item.onRetry && RETRYABLE.has(item.status) ? (
          <Button size="xs" variant="outline" onClick={item.onRetry}>
            <RefreshCw aria-hidden="true" />
            Retry
          </Button>
        ) : undefined
      }
      open={isOpen(item)}
      onOpenChange={(open) => setOpen(item, open)}
      forceMount={kept.has(item.id)}
    >
      {item.render()}
    </Disclosure>
  );

  return (
    <div data-slot="config-section" className="space-y-3">
      {showEmptyState ? (
        <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed bg-muted/30 px-4 py-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-medium">{emptyState.title}</p>
            {emptyState.description ? (
              <p className="text-xs text-muted-foreground">{emptyState.description}</p>
            ) : null}
          </div>
          <div className="shrink-0">{emptyState.action}</div>
        </div>
      ) : null}
      {featured.map((item) => renderItem(item, 'card'))}
      {others.length > 0 ? (
        // Stays mounted while an item inside keeps a typed draft.
        <Disclosure
          variant="section"
          title={otherLabel}
          forceMount={others.some((item) => kept.has(item.id))}
        >
          <div className="divide-y">{others.map((item) => renderItem(item, 'row'))}</div>
        </Disclosure>
      ) : null}
    </div>
  );
}
