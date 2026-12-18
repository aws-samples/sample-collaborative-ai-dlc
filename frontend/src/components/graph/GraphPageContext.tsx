import { createContext, useContext, type ReactNode } from 'react';
import type { GraphNode } from '@/services/sprintGraph';

// Page-provided chrome for the components GraphCanvas mounts (toolbar,
// summary row, details panel). GraphCanvas itself stays page-agnostic.

export interface GraphViewToggle {
  id: string;
  /** Plain-language label, e.g. "Show requirements & work units". */
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** Keyboard shortcut shown in the menu (DropdownMenuShortcut). */
  shortcut?: string;
  /** Short explanation shown under the label in the mobile sheet. */
  hint?: string;
}

export interface GraphProducedBy {
  /** Human stage name ("Reverse engineering"); null when unknown. */
  stage: string | null;
  /** ISO timestamp the record was produced at. */
  at: string | null;
}

export interface GraphDocumentAction {
  /** Names the document when the record has several (one per unit lane); null otherwise. */
  label: string | null;
  open: () => void;
}

export interface GraphNodeActions {
  /** Actions that open the record's documents in the existing preview; empty when it has none. */
  openDocuments?: (node: GraphNode) => GraphDocumentAction[];
  /** Handler that opens the discussion thread for this record, or null when it has none. */
  discuss?: (node: GraphNode) => (() => void) | null;
  /** Stage and time that produced the record; null for records the intent did not produce. */
  producedBy?: (node: GraphNode) => GraphProducedBy | null;
}

export interface GraphPageChrome {
  /** Scope controls shown after the title on desktop and in the View sheet on mobile. */
  viewControls?: ReactNode;
  /** Page-level show/hide toggles listed in the View menu / sheet. */
  viewToggles?: GraphViewToggle[];
  /** Row under the toolbar: summary counts, legend chips, "Show N more". */
  summaryBar?: ReactNode;
  /** The page shows its own legend and type filters; the canvas hides its duplicates. */
  ownsLegend?: boolean;
  nodeActions?: GraphNodeActions;
}

const GraphPageContext = createContext<GraphPageChrome | null>(null);

export function GraphPageProvider({
  value,
  children,
}: {
  value: GraphPageChrome;
  children: ReactNode;
}) {
  return <GraphPageContext.Provider value={value}>{children}</GraphPageContext.Provider>;
}

export function useGraphPageChrome(): GraphPageChrome | null {
  return useContext(GraphPageContext);
}
