import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBranding, getBranding } from './branding';

const brandLink = () => document.head.querySelector<HTMLLinkElement>('link[data-brand]');

describe('getBranding', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to the stock logo and name', () => {
    expect(getBranding()).toEqual({
      name: 'AI-DLC',
      logo: '/logo.svg',
      logoDark: '/logo-dark.svg',
      wordmark: undefined,
      wordmarkDark: undefined,
      stylesheet: undefined,
      favicon: undefined,
      title: undefined,
      manifest: '/manifest.webmanifest',
      appIcon: '/apple-touch-icon.png',
    });
  });

  it('uses a custom logo as the favicon unless one is set', () => {
    vi.stubEnv('VITE_BRAND_LOGO', '/branding/logo.svg');
    expect(getBranding()).toMatchObject({
      logo: '/branding/logo.svg',
      favicon: '/branding/logo.svg',
    });
    vi.stubEnv('VITE_BRAND_FAVICON', '/branding/icon.png');
    expect(getBranding().favicon).toBe('/branding/icon.png');
  });

  it('shows a custom logo in both themes', () => {
    vi.stubEnv('VITE_BRAND_LOGO', '/branding/logo.svg');
    expect(getBranding().logoDark).toBeUndefined();
  });

  it.each([
    ['logo', 'VITE_BRAND_LOGO', '/branding/logo.svg'],
    ['name', 'VITE_BRAND_NAME', 'Example Corp'],
  ])('drops the built-in manifest and app icon with a custom %s', (_setting, variable, value) => {
    vi.stubEnv(variable, value);
    expect(getBranding()).toMatchObject({ manifest: undefined, appIcon: undefined });
  });

  it('uses the manifest and app icon of the deployment', () => {
    vi.stubEnv('VITE_BRAND_NAME', 'Example Corp');
    vi.stubEnv('VITE_BRAND_MANIFEST', '/branding/manifest.webmanifest');
    vi.stubEnv('VITE_BRAND_APP_ICON', '/branding/app-icon.png');
    expect(getBranding()).toMatchObject({
      manifest: '/branding/manifest.webmanifest',
      appIcon: '/branding/app-icon.png',
    });
  });

  it('reads trimmed VITE_BRAND_* settings and ignores blank ones', () => {
    vi.stubEnv('VITE_BRAND_NAME', ' Example Corp ');
    vi.stubEnv('VITE_BRAND_WORDMARK', '/branding/wordmark.svg');
    vi.stubEnv('VITE_BRAND_LOGO', '   ');
    expect(getBranding()).toMatchObject({
      name: 'Example Corp',
      wordmark: '/branding/wordmark.svg',
      logo: '/logo.svg',
    });
  });
});

describe('applyBranding', () => {
  const href = (rel: string) =>
    document.head.querySelector(`link[rel="${rel}"]`)?.getAttribute('href') ?? null;

  beforeEach(() => {
    document.head.innerHTML =
      '<link rel="icon" type="image/svg+xml" href="/logo.svg" />' +
      '<link rel="manifest" href="/manifest.webmanifest" />' +
      '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />';
    document.title = 'Default';
  });

  it('changes nothing without branding', async () => {
    const head = document.head.innerHTML;
    await applyBranding(getBranding());
    expect(document.title).toBe('Default');
    expect(document.head.innerHTML).toBe(head);
  });

  it('points the installed app at the manifest and icon of the deployment', async () => {
    await applyBranding({
      ...getBranding(),
      manifest: '/branding/manifest.webmanifest',
      appIcon: '/branding/app-icon.png',
    });
    expect(href('manifest')).toBe('/branding/manifest.webmanifest');
    expect(href('apple-touch-icon')).toBe('/branding/app-icon.png');
  });

  it('does not install a branded deployment under the built-in name and icon', async () => {
    vi.stubEnv('VITE_BRAND_LOGO', '/branding/logo.svg');
    await applyBranding(getBranding());
    vi.unstubAllEnvs();
    expect(href('manifest')).toBeNull();
    expect(href('apple-touch-icon')).toBeNull();
    expect(href('icon')).toBe('/branding/logo.svg');
  });

  it('sets the title and favicon', async () => {
    await applyBranding({
      ...getBranding(),
      title: 'Example AI-DLC',
      favicon: '/branding/icon.png',
    });
    expect(document.title).toBe('Example AI-DLC');
    const icon = document.head.querySelector('link[rel="icon"]');
    expect(icon?.getAttribute('href')).toBe('/branding/icon.png');
    expect(icon?.hasAttribute('type')).toBe(false);
  });

  it('appends the stylesheet last and waits for it to load', async () => {
    document.head.insertAdjacentHTML(
      'beforeend',
      '<link rel="stylesheet" href="/assets/app.css" />',
    );
    let settled = false;
    const pending = applyBranding({ ...getBranding(), stylesheet: '/branding/brand.css' }).then(
      () => {
        settled = true;
      },
    );
    const link = brandLink();
    expect(link?.getAttribute('href')).toBe('/branding/brand.css');
    expect(document.head.lastElementChild).toBe(link);
    await Promise.resolve();
    expect(settled).toBe(false);
    link?.dispatchEvent(new Event('load'));
    await pending;
    expect(settled).toBe(true);
  });

  it('carries on when the stylesheet fails to load', async () => {
    const pending = applyBranding({ ...getBranding(), stylesheet: '/branding/missing.css' });
    brandLink()?.dispatchEvent(new Event('error'));
    await expect(pending).resolves.toBeUndefined();
  });

  it('stops waiting after the timeout', async () => {
    vi.useFakeTimers();
    const pending = applyBranding(
      { ...getBranding(), stylesheet: '/branding/slow.css' },
      document,
      50,
    );
    vi.advanceTimersByTime(50);
    await expect(pending).resolves.toBeUndefined();
    vi.useRealTimers();
  });
});
