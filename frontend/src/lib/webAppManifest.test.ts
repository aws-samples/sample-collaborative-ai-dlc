import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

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

  it('gives iOS an opaque home-screen icon', () => {
    const icon = linkHref('apple-touch-icon');
    expect(icon).toBe('/apple-touch-icon.png');
    expect(existsSync(publicFile(icon ?? ''))).toBe(true);
    expect(pngSize(publicFile(icon ?? ''))).toBe('180x180');
    // iOS paints transparent pixels black.
    expect(hasAlphaChannel(publicFile(icon ?? ''))).toBe(false);
  });
});
