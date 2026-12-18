import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getBranding } from './branding';

// The installed app's name and icons live in static files that nothing in the
// bundle imports: a renamed or missing one fails silently, as an app without
// its icon. These tests tie index.html, the manifest and the files together.
const frontend = path.resolve(import.meta.dirname, '../..');
const publicFile = (url: string) => path.join(frontend, 'public', url);
const html = readFileSync(path.join(frontend, 'index.html'), 'utf8');
const linkHref = (rel: string) =>
  new RegExp(`<link rel="${rel}" href="([^"]+)"`).exec(html)?.[1] ?? null;

/** Width and height from the IHDR chunk of a PNG. */
function pngSize(file: string): string {
  const data = readFileSync(file);
  expect(data.subarray(1, 4).toString('latin1')).toBe('PNG');
  return `${data.readUInt32BE(16)}x${data.readUInt32BE(20)}`;
}

/** PNG colour type 6 (RGBA) and 4 (grey + alpha) can be transparent. */
const hasAlphaChannel = (file: string) => [4, 6].includes(readFileSync(file)[25]);

describe('web app manifest', () => {
  const manifestHref = linkHref('manifest');
  const manifest = JSON.parse(readFileSync(publicFile(manifestHref ?? ''), 'utf8')) as {
    name: string;
    start_url: string;
    scope: string;
    display: string;
    icons: { src: string; sizes: string; type: string; purpose?: string }[];
  };

  it('is linked from index.html and opens the app in its own window', () => {
    expect(manifestHref).toBe('/manifest.webmanifest');
    expect(manifest.name).toBeTruthy();
    // iOS only delivers web push to an app that was added to the Home Screen
    // and runs standalone.
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
  });

  it('lists icons that exist in the declared size', () => {
    for (const icon of manifest.icons) {
      expect(icon.type).toBe('image/png');
      expect(pngSize(publicFile(icon.src)), icon.src).toBe(icon.sizes);
    }
    const sizes = (purpose: string) =>
      manifest.icons.filter((icon) => (icon.purpose ?? 'any') === purpose).map((i) => i.sizes);
    // Chrome asks for 192 px and 512 px; Android crops a maskable icon itself.
    expect(sizes('any')).toEqual(expect.arrayContaining(['192x192', '512x512']));
    expect(sizes('maskable')).toContain('512x512');
  });

  it('gives iOS a home-screen icon that it can put on a tile of its own', () => {
    const icon = linkHref('apple-touch-icon');
    expect(icon).toBe('/apple-touch-icon.png');
    expect(existsSync(publicFile(icon ?? ''))).toBe(true);
    expect(pngSize(publicFile(icon ?? ''))).toBe('180x180');
    // iOS (seen on 27.2) puts a transparent icon on a white tile, on a dark
    // one in the dark icon style and on glass in the clear and tinted styles.
    // An icon with a background of its own keeps that in every style.
    expect(hasAlphaChannel(publicFile(icon ?? ''))).toBe(true);
  });
});

describe('logo files', () => {
  it('exist for the light and the dark theme', () => {
    const { logo, logoDark } = getBranding();
    expect([logo, logoDark]).toEqual(['/logo.svg', '/logo-dark.svg']);
    expect(existsSync(publicFile(logo))).toBe(true);
    expect(existsSync(publicFile(logoDark ?? ''))).toBe(true);
  });

  it('draw the same mark, in different colours', () => {
    // The dark logo is the light one in lighter colours. A shape changed in
    // one file only would make the logo jump when the theme changes.
    // Compared: everything that places or sizes a shape, in document order.
    const shape = (url: string) =>
      readFileSync(publicFile(url), 'utf8').match(
        /\b(?:viewBox|d|cx|cy|r|x1|y1|x2|y2|offset|transform|stroke-width)="[^"]*"/g,
      ) ?? [];
    expect(shape('/logo.svg').length).toBeGreaterThan(20);
    expect(shape('/logo-dark.svg')).toEqual(shape('/logo.svg'));
  });
});
