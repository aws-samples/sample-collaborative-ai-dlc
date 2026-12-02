import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useScrollAndFlash } from './workProductsFocus';

describe('useScrollAndFlash', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('scrolls to an anchor that mounts after the request and flashes it', () => {
    const { result } = renderHook(() => useScrollAndFlash());
    result.current('late-anchor');

    vi.advanceTimersByTime(200);
    const anchor = document.createElement('div');
    anchor.id = 'late-anchor';
    anchor.scrollIntoView = vi.fn();
    document.body.append(anchor);
    vi.advanceTimersByTime(80);

    expect(anchor.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(anchor).toHaveClass('ring-2');

    vi.advanceTimersByTime(1600);
    expect(anchor).not.toHaveClass('ring-2');
  });

  it('stops looking for the anchor once its component has unmounted', () => {
    const lookups = vi.spyOn(document, 'getElementById');
    const { result, unmount } = renderHook(() => useScrollAndFlash());

    result.current('missing-anchor');
    expect(lookups).toHaveBeenCalledWith('missing-anchor');

    unmount();
    lookups.mockClear();
    vi.advanceTimersByTime(2000);

    expect(lookups).not.toHaveBeenCalledWith('missing-anchor');
  });
});
