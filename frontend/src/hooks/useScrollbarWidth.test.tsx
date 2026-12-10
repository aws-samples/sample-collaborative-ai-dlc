import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useScrollbarWidth } from './useScrollbarWidth';

// jsdom lays nothing out: the test says how wide the element is with and
// without its scrollbar, and stands in for the observer that reports a resize.
const BOX_WIDTH = 800;
const layout = { scrollbar: 0 };
const observers: { notify: () => void; observed: Element[]; disconnected: boolean }[] = [];

function Probe() {
  const [ref, width] = useScrollbarWidth();
  return <div ref={ref} data-testid="scroller" data-scrollbar={width} />;
}
const measured = () => Number(screen.getByTestId('scroller').dataset.scrollbar);

beforeEach(() => {
  layout.scrollbar = 0;
  observers.length = 0;
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => BOX_WIDTH);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(
    () => BOX_WIDTH - layout.scrollbar,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useScrollbarWidth', () => {
  it('follows the scrollbar as it comes and goes', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private record = { notify: () => {}, observed: [] as Element[], disconnected: false };
        constructor(callback: () => void) {
          this.record.notify = callback;
          observers.push(this.record);
        }
        observe(element: Element) {
          this.record.observed.push(element);
        }
        disconnect() {
          this.record.disconnected = true;
        }
      },
    );
    const { unmount } = render(<Probe />);
    expect(measured()).toBe(0);
    expect(observers).toHaveLength(1);
    expect(observers[0].observed).toEqual([screen.getByTestId('scroller')]);

    // The content outgrows the element: the scrollbar takes 6 px of its box.
    layout.scrollbar = 6;
    act(() => observers[0].notify());
    expect(measured()).toBe(6);

    layout.scrollbar = 0;
    act(() => observers[0].notify());
    expect(measured()).toBe(0);

    unmount();
    expect(observers[0].disconnected).toBe(true);
  });

  it('reports the scrollbar it finds where nothing reports a resize', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    layout.scrollbar = 15;
    render(<Probe />);
    expect(measured()).toBe(15);
  });
});
