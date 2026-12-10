import { useLayoutEffect, useState } from 'react';

/**
 * Width in px of the vertical scrollbar an element shows right now: 0 while
 * its content fits, and with overlay scrollbars, which take no room. Meant for
 * an element without side borders: they would be counted in.
 *
 * Returns the ref to put on the element, and the width.
 */
export function useScrollbarWidth(): [(element: HTMLElement | null) => void, number] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setWidth(element.offsetWidth - element.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    // A scrollbar takes its lane out of the content box: its coming and going
    // is a resize.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  return [setElement, width];
}
