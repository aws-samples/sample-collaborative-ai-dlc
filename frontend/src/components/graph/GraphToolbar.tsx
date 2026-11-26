import { useId, useState, type ReactNode, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import { Search, X, Filter, Network, SlidersHorizontal } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuShortcut,
} from '@/components/ui/dropdown-menu';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { type LayoutMode } from './graphTypes';
import { useGraphPageChrome, type GraphViewToggle } from './GraphPageContext';

export interface GraphToolbarProps {
  title: string | undefined;
  headerLeading: ReactNode;
  showLocalSearch: boolean;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
  showFilters: boolean;
  onToggleFilters: () => void;
  showClusters: boolean;
  onToggleClusters: () => void;
  showLegend: boolean;
  onToggleLegend: () => void;
  showMinimap: boolean;
  onToggleMinimap: () => void;
  showStats: boolean;
  onToggleStats: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
}

const DESKTOP_QUERY = '(min-width: 640px)';

export function GraphToolbar(props: GraphToolbarProps) {
  const { title, headerLeading, showLocalSearch, search, onSearchChange, searchRef } = props;
  const chrome = useGraphPageChrome();
  const desktop = useMediaQuery(DESKTOP_QUERY);
  const ownsLegend = chrome?.ownsLegend ?? false;

  const overlayToggles: GraphViewToggle[] = [
    {
      id: 'clusters',
      label: 'Group by type',
      checked: props.showClusters,
      onCheckedChange: props.onToggleClusters,
      shortcut: 'C',
      hint: 'Draw a hull around records of the same type',
    },
    {
      id: 'minimap',
      label: 'Minimap',
      checked: props.showMinimap,
      onCheckedChange: props.onToggleMinimap,
      shortcut: 'M',
    },
    {
      id: 'stats',
      label: 'Statistics',
      checked: props.showStats,
      onCheckedChange: props.onToggleStats,
      shortcut: 'S',
    },
    ...(ownsLegend
      ? []
      : [
          {
            id: 'legend',
            label: 'Legend',
            checked: props.showLegend,
            onCheckedChange: props.onToggleLegend,
          },
        ]),
  ];
  const pageToggles = chrome?.viewToggles ?? [];

  return (
    <div className="shrink-0 border-b bg-background/95 z-10 min-w-0">
      <div className="flex min-w-0 items-center gap-2 px-2 py-2 sm:flex-wrap sm:px-4">
        <div className="flex min-w-0 shrink-0 items-center gap-2 sm:mr-1">
          <div className="hidden h-6 w-6 items-center justify-center rounded-lg bg-primary/10 lg:flex">
            <Network className="h-3.5 w-3.5 text-primary" />
          </div>
          <h2 className="truncate text-sm font-semibold leading-none">
            {title || 'Knowledge graph'}
          </h2>
        </div>

        {desktop && chrome?.viewControls}

        {showLocalSearch && (
          <div className="relative min-w-24 flex-1 sm:ml-auto sm:max-w-48">
            <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Find a node…"
              aria-label="Search nodes"
              className="h-8 w-full pl-7 pr-6 text-xs"
            />
            {search && (
              <button
                onClick={() => onSearchChange('')}
                aria-label="Clear search"
                className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {headerLeading}

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {!ownsLegend && (
            <Button
              variant={props.showFilters ? 'secondary' : 'ghost'}
              size="sm"
              className="gap-1 px-2 sm:px-3"
              onClick={props.onToggleFilters}
              aria-expanded={props.showFilters}
              aria-label="Filter by type"
            >
              <Filter className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Filter by type</span>
            </Button>
          )}

          {desktop ? (
            <ViewMenu {...props} overlayToggles={overlayToggles} pageToggles={pageToggles} />
          ) : (
            <ViewSheet {...props} overlayToggles={overlayToggles} pageToggles={pageToggles} />
          )}
        </div>
      </div>
      {!desktop && chrome?.viewControls && (
        <div className="flex items-center gap-2 px-2 pb-2">{chrome.viewControls}</div>
      )}
      {chrome?.summaryBar}
    </div>
  );
}

interface ViewProps extends GraphToolbarProps {
  overlayToggles: GraphViewToggle[];
  pageToggles: GraphViewToggle[];
}

function ViewMenu({ layoutMode, onLayoutModeChange, overlayToggles, pageToggles }: ViewProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1.5 px-2.5">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          View
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label="View" className="min-w-56">
        <DropdownMenuLabel>Layout</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={layoutMode}
          onValueChange={(v) => onLayoutModeChange(v === 'hierarchical' ? 'hierarchical' : 'force')}
        >
          <DropdownMenuRadioItem value="force">
            Automatic layout
            <DropdownMenuShortcut>1</DropdownMenuShortcut>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="hierarchical">
            Hierarchy
            <DropdownMenuShortcut>2</DropdownMenuShortcut>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        {pageToggles.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Show</DropdownMenuLabel>
            {pageToggles.map((toggle) => (
              <DropdownMenuCheckboxItem
                key={toggle.id}
                checked={toggle.checked}
                onCheckedChange={toggle.onCheckedChange}
              >
                {toggle.label}
                {toggle.shortcut && <DropdownMenuShortcut>{toggle.shortcut}</DropdownMenuShortcut>}
              </DropdownMenuCheckboxItem>
            ))}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Overlays</DropdownMenuLabel>
        {overlayToggles.map((toggle) => (
          <DropdownMenuCheckboxItem
            key={toggle.id}
            checked={toggle.checked}
            onCheckedChange={toggle.onCheckedChange}
          >
            {toggle.label}
            {toggle.shortcut && <DropdownMenuShortcut>{toggle.shortcut}</DropdownMenuShortcut>}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ViewSheet({ layoutMode, onLayoutModeChange, overlayToggles, pageToggles }: ViewProps) {
  const [open, setOpen] = useState(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1.5 px-2.5">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          View
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto rounded-t-xl pb-8">
        <SheetHeader className="text-left">
          <SheetTitle>View</SheetTitle>
          <SheetDescription>Choose what the graph shows and how it is laid out.</SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-5">
          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-muted-foreground">Layout</h3>
            <ToggleGroup
              type="single"
              value={layoutMode}
              onValueChange={(value) => {
                if (value) onLayoutModeChange(value === 'hierarchical' ? 'hierarchical' : 'force');
              }}
              aria-label="Layout"
              className="w-full"
            >
              <ToggleGroupItem value="force" className="flex-1 text-xs">
                Automatic
              </ToggleGroupItem>
              <ToggleGroupItem value="hierarchical" className="flex-1 text-xs">
                Hierarchy
              </ToggleGroupItem>
            </ToggleGroup>
          </section>
          {pageToggles.length > 0 && <SwitchList title="Show" toggles={pageToggles} />}
          <SwitchList title="Overlays" toggles={overlayToggles} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function SwitchList({ title, toggles }: { title: string; toggles: GraphViewToggle[] }) {
  const baseId = useId();
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-semibold text-muted-foreground">{title}</h3>
      <div className="divide-y rounded-md border">
        {toggles.map((toggle) => {
          const id = `${baseId}-${toggle.id}`;
          return (
            <div
              key={toggle.id}
              className="flex min-h-11 items-center justify-between gap-3 px-3 py-2"
            >
              <Label htmlFor={id} className="min-w-0 flex-1 text-sm font-normal">
                {toggle.label}
                {toggle.hint && (
                  <span className="mt-0.5 block text-xs text-muted-foreground">{toggle.hint}</span>
                )}
              </Label>
              <Switch
                id={id}
                checked={toggle.checked}
                onCheckedChange={toggle.onCheckedChange}
                aria-label={toggle.label}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}
