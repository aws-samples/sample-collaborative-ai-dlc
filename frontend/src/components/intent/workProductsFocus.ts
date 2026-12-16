// In-page navigation bus for the intent workbench's Work products panel.
// The graph-context popover (and the per-artifact items chip) navigate WITHOUT
// leaving the page: they emit a focus request; WorkProductsPanel expands the
// right accordion group, scrolls to the anchor, and flashes it. A tiny module
// event bus (not context) because emitters and the listener live in sibling
// trees and no render state is shared.

import { useCallback, useEffect, useRef } from 'react';

export interface WorkProductFocus {
  kind: 'artifact' | 'item';
  /** Node/artifact id — anchors are `artifact-<id>` / `item-<id>`. */
  id: string;
  /** For items: filter the derived section to one source artifact. */
  filterArtifactId?: string;
}

type Listener = (focus: WorkProductFocus) => void;

const listeners = new Set<Listener>();

export function onWorkProductFocus(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function focusWorkProduct(focus: WorkProductFocus): void {
  listeners.forEach((l) => l(focus));
}

// Scroll an anchored element into view and flash it. The target may live
// inside a just-expanded Radix accordion whose content mounts a render (and an
// expand animation) later — retry briefly until the anchor exists. Best-effort:
// still missing after the retries → no-op. Scrolls programmatically (no hash
// mutation) so in-page navigation never pollutes browser history.
// `wanted` is asked before every lookup: a retry outlives the click that
// started it, so it must stop once the component that asked is gone.
function scrollAndFlash(elementId: string, wanted: () => boolean, attempt = 0): void {
  if (!wanted()) return;
  const el = document.getElementById(elementId);
  if (!el) {
    if (attempt < 10) {
      window.setTimeout(() => scrollAndFlash(elementId, wanted, attempt + 1), 80);
    }
    return;
  }
  el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  el.classList.add('ring-2', 'ring-primary/60', 'transition-shadow', 'rounded-md');
  window.setTimeout(() => {
    el.classList.remove('ring-2', 'ring-primary/60');
  }, 1600);
}

// The scroll for a component. Its retries end when the component unmounts, so
// none of them looks for the anchor in a page the member has already left.
export function useScrollAndFlash(): (elementId: string) => void {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback((elementId: string) => scrollAndFlash(elementId, () => mounted.current), []);
}
