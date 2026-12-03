import { describe, expect, it, vi } from 'vitest';
import { inspect } from '../commands/inspect.js';

describe('inspect maintenance gate', () => {
  it.each([
    ['drop', { drop: true }],
    ['cleanup', { cleanup: true }],
    ['cleanup apply', { cleanup: true, apply: true }],
  ])('refuses %s unless the runtime is in maintenance', async (_name, flags) => {
    const openGraph = vi.fn();
    expect(await inspect({ intentId: 'any', ...flags }, { openGraph })).toEqual({
      ok: false,
      reason: 'maintenance_disabled',
    });
    expect(openGraph).not.toHaveBeenCalled();
  });

  it('leaves the engine-data refusal first and the read path alone', async () => {
    const openGraph = vi.fn();
    expect(await inspect({ intentId: 'any', drop: true }, { openGraph, engineData: true })).toEqual(
      { ok: false, reason: 'maintenance_not_supported' },
    );
    expect(
      await inspect(
        { intentId: 'any', drop: true },
        { openGraph, engineData: true, maintenance: true },
      ),
    ).toEqual({ ok: false, reason: 'maintenance_not_supported' });
    const openEngineGraph = vi.fn(async () => ({
      inspect: async () => ({ ok: true }),
      close() {},
    }));
    expect(await inspect({ intentId: 'any' }, { openGraph, openEngineGraph })).toMatchObject({
      ok: true,
    });
  });
});
