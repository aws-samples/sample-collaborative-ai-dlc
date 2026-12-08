import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { fetchProjectInfos } from '../lib/observability/fetchProjectInfos';
import { useObservability } from './useObservability';

vi.mock('../lib/observability/fetchProjectInfos', () => ({ fetchProjectInfos: vi.fn() }));
vi.mock('../lib/observability/useObservabilityEvents', () => ({ useObservabilityEvents: vi.fn() }));
const fetchInfos = vi.mocked(fetchProjectInfos);

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function tick(ms: number) {
  await act(async () => await vi.advanceTimersByTimeAsync(ms));
}

describe('useObservability polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchInfos.mockReset();
    fetchInfos.mockResolvedValue([]);
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'visibilityState');
    vi.useRealTimers();
  });

  it('refreshes the spaces every 20 seconds while the tab is visible', async () => {
    renderHook(() => useObservability());
    await tick(0);
    expect(fetchInfos).toHaveBeenCalledTimes(1);
    await tick(20_000);
    expect(fetchInfos).toHaveBeenCalledTimes(2);
  });

  it('stops refreshing while the tab is hidden and catches up on return', async () => {
    renderHook(() => useObservability());
    await tick(0);
    expect(fetchInfos).toHaveBeenCalledTimes(1);

    act(() => setVisibility('hidden'));
    await tick(120_000);
    expect(fetchInfos).toHaveBeenCalledTimes(1);

    act(() => setVisibility('visible'));
    await tick(0);
    expect(fetchInfos).toHaveBeenCalledTimes(2);
  });
});
