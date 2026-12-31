import { useTranslation } from 'react-i18next';
import { useId, useState, type ReactNode, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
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

interface GraphViewToggle {
  id: string;
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Keyboard shortcut shown in the menu (DropdownMenuShortcut). */
  shortcut?: string;
  /** Short explanation shown under the label in the mobile sheet. */
  hint?: string;
}

export interface GraphToolbarProps {
  title: string | undefined;
  headerLeading: ReactNode;
  layoutMode: LayoutMode;
  onLayoutModeChange: (mode: LayoutMode) => void;
  showFilters: boolean;
  onToggleFilters: () => void;
  typeFilterCount: number;
  showClusters: boolean;
  onToggleClusters: () => void;
  showLegend: boolean;
  onToggleLegend: () => void;
  showMinimap: boolean;
  /** Absent where the canvas has no room for a minimap. */
  onToggleMinimap?: () => void;
  showStats: boolean;
  onToggleStats: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
}

const DESKTOP_QUERY = '(min-width: 640px)';

export function GraphToolbar(props: GraphToolbarProps) {
  const { title, headerLeading, search, onSearchChange, searchRef, onToggleMinimap } = props;
  const desktop = useMediaQuery(DESKTOP_QUERY);
  const { t } = useTranslation();

  const overlayToggles: GraphViewToggle[] = [
    {
      id: 'clusters',
      label: t('graphKeyboardHelp.groupByType'),
      checked: props.showClusters,
      onCheckedChange: props.onToggleClusters,
      shortcut: 'C',
      hint: t('graphToolbar.drawAHullAroundRecords'),
    },
    ...(onToggleMinimap
      ? [
          {
            id: 'minimap',
            label: t('graphMinimap.minimap'),
            checked: props.showMinimap,
            onCheckedChange: onToggleMinimap,
            shortcut: 'M',
          },
        ]
      : []),
    {
      id: 'stats',
      label: t('graphToolbar.statistics'),
      checked: props.showStats,
      onCheckedChange: props.onToggleStats,
      shortcut: 'S',
    },
    {
      id: 'legend',
      label: t('graphLegend.legend'),
      checked: props.showLegend,
      onCheckedChange: props.onToggleLegend,
    },
  ];

  return (
    <div className="shrink-0 border-b bg-background/95 z-10 min-w-0">
      {/* The row wraps instead of running out of the canvas. On a phone the
          title gives way to the controls beside it and the search field takes
          a second row. */}
      <div className="flex min-w-0 flex-wrap items-center gap-2 px-2 py-2 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 max-sm:flex-1 sm:mr-1 sm:shrink-0">
          <div className="hidden h-6 w-6 items-center justify-center rounded-lg bg-primary/10 lg:flex">
            <Network className="h-3.5 w-3.5 text-primary" />
          </div>
          <h2 className="truncate text-sm font-semibold leading-none">
            {title || t('graphToolbar.knowledgeGraph')}
          </h2>
        </div>

        <div className="relative min-w-24 flex-1 max-sm:order-last max-sm:basis-full sm:ml-auto sm:max-w-48">
          <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t('graphToolbar.findANode')}
            aria-label={t('graphKeyboardHelp.searchNodes')}
            className="h-8 w-full pl-7 pr-6 text-xs"
          />
          {search && (
            <button
              onClick={() => onSearchChange('')}
              aria-label={t('space.clearSearch')}
              className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {headerLeading}

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <Button
            variant={props.showFilters ? 'secondary' : 'ghost'}
            size="sm"
            className="gap-1 px-2 sm:px-3"
            onClick={props.onToggleFilters}
            aria-expanded={props.showFilters}
            aria-label={t('graphToolbar.filterByType')}
          >
            <Filter className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t('graphToolbar.filterByType')}</span>
            {props.typeFilterCount > 0 && (
              <Badge variant="default" size="sm" className="ml-0.5 h-4 min-w-4 justify-center px-1">
                {props.typeFilterCount}
              </Badge>
            )}
          </Button>

          {desktop ? (
            <ViewMenu {...props} overlayToggles={overlayToggles} />
          ) : (
            <ViewSheet {...props} overlayToggles={overlayToggles} />
          )}
        </div>
      </div>
    </div>
  );
}

interface ViewProps extends GraphToolbarProps {
  overlayToggles: GraphViewToggle[];
}

function ViewMenu({ layoutMode, onLayoutModeChange, overlayToggles }: ViewProps) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1.5 px-2.5">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {t('graphToolbar.view')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label={t('graphToolbar.view')} className="min-w-56">
        <DropdownMenuLabel>{t('graphToolbar.layout')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={layoutMode}
          onValueChange={(v) => onLayoutModeChange(v === 'hierarchical' ? 'hierarchical' : 'force')}
        >
          <DropdownMenuRadioItem value="force">
            {t('graphKeyboardHelp.automaticLayout')}
            <DropdownMenuShortcut>1</DropdownMenuShortcut>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="hierarchical">
            {t('graphToolbar.hierarchy')}
            <DropdownMenuShortcut>2</DropdownMenuShortcut>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t('graphToolbar.overlays')}</DropdownMenuLabel>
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

function ViewSheet({ layoutMode, onLayoutModeChange, overlayToggles }: ViewProps) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="outline" size="sm" className="gap-1.5 px-2.5">
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {t('graphToolbar.view')}
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto rounded-t-xl pb-8">
        <SheetHeader className="text-left">
          <SheetTitle>{t('graphToolbar.view')}</SheetTitle>
          <SheetDescription>{t('graphToolbar.chooseWhatTheGraphShows')}</SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-5">
          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-muted-foreground">
              {t('graphToolbar.layout')}
            </h3>
            <ToggleGroup
              type="single"
              value={layoutMode}
              onValueChange={(value) => {
                if (value) onLayoutModeChange(value === 'hierarchical' ? 'hierarchical' : 'force');
              }}
              aria-label={t('graphToolbar.layout')}
              className="w-full"
            >
              <ToggleGroupItem value="force" className="flex-1 text-xs">
                {t('graphToolbar.automatic')}
              </ToggleGroupItem>
              <ToggleGroupItem value="hierarchical" className="flex-1 text-xs">
                {t('graphToolbar.hierarchy')}
              </ToggleGroupItem>
            </ToggleGroup>
          </section>
          <SwitchList title={t('graphToolbar.overlays')} toggles={overlayToggles} />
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
