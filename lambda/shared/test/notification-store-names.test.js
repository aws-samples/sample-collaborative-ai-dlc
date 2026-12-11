// The notification store stays apart from the outbound event feed of
// `notification-events.js` and from everything else: this test reads the three
// modules as text and checks their names, their imports, the one environment
// variable they read, and that they neither log nor scan.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sourceOf = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

const RECORD = 'notification-store-record.js';
const RETENTION = 'notification-store-retention.js';
const STORE = 'notification-store.js';
const MODULES = [RECORD, RETENTION, STORE];

const importsOf = (source) =>
  [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)]
    .map(([, specifier]) => specifier)
    .sort();

describe('notification store names and imports', () => {
  it('names its modules after the store and not after the event feed', () => {
    for (const file of MODULES) {
      expect(file.startsWith('notification-store')).toBe(true);
      expect(file.startsWith('notification-events')).toBe(false);
      expect(sourceOf(file).length).toBeGreaterThan(0);
    }
  });

  it('imports in one direction: store, retention setting, record model', () => {
    expect(importsOf(sourceOf(RECORD))).toEqual(['node:crypto']);
    expect(importsOf(sourceOf(RETENTION))).toEqual([
      './notification-store-record.js',
      '@aws-sdk/lib-dynamodb',
    ]);
    expect(importsOf(sourceOf(STORE))).toEqual([
      './notification-store-record.js',
      './notification-store-retention.js',
      '@aws-sdk/lib-dynamodb',
    ]);
  });

  it('imports no event feed, workspace, logger or process store', () => {
    for (const file of MODULES) {
      for (const specifier of importsOf(sourceOf(file))) {
        expect(specifier).not.toMatch(/notification-events|v2-process-store|logger|powertools/i);
        // Nothing outside lambda/shared, so no workspace.
        expect(specifier.startsWith('../')).toBe(false);
      }
    }
  });

  it('is not imported by the event feed', () => {
    expect(sourceOf('notification-events.js')).not.toContain('notification-store');
  });

  it('reads the environment variable NOTIFICATION_STORE_TABLE only', () => {
    const read = MODULES.flatMap((file) =>
      [...sourceOf(file).matchAll(/process\.env(?:\.(\w+)|\[\s*['"]?([^\]'"]*))?/g)].map(
        ([, dotted, bracketed]) => dotted ?? bracketed ?? '',
      ),
    );
    expect(read).toEqual(['NOTIFICATION_STORE_TABLE']);
    for (const file of MODULES) expect(sourceOf(file)).not.toContain('NOTIFICATION_EVENT');
  });

  it('writes no log line', () => {
    for (const file of MODULES) {
      expect(sourceOf(file)).not.toMatch(/\bconsole\b|process\.std(?:out|err)/);
    }
  });

  it('builds no Scan request', () => {
    for (const file of MODULES) expect(sourceOf(file)).not.toContain('ScanCommand');
    expect(sourceOf(RECORD)).not.toContain('@aws-sdk');
  });
});
