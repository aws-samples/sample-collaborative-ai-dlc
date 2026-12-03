import { describe, it, expect } from 'vitest';
import { DEFAULT_AIDLC_REPOSITORY } from '../aidlc-source.js';
import {
  AIDLC_METHODOLOGY,
  DEFAULT_NATIVE_METHODOLOGY,
  describeNativeMethodology,
  normalizeNativeMethodology,
  parseStoredNativeMethodology,
} from '../native-methodology.js';

// Built into the URLs below, so no credential-shaped literal is in this file.
const SECRET = 'hunter2secret';

const FORK = { provider: 'github', repository: 'acme/aidlc-fork', ref: 'v3' };

const valueOf = (raw) => {
  const result = normalizeNativeMethodology(raw);
  expect(result.issues).toEqual([]);
  expect(result.valid).toBe(true);
  return result.value;
};

const issuesOf = (raw) => {
  const result = normalizeNativeMethodology(raw);
  expect(result.valid).toBe(false);
  expect(result.value).toBeNull();
  return result.issues;
};

describe('normalizeNativeMethodology: nothing set', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty object', {}],
    ['the default methodology alone', { id: 'aidlc' }],
    ['settings that are null', { id: 'aidlc', settings: null }],
    ['settings that set nothing', { settings: { repository: '', ref: '', plugins: [] } }],
  ])('reads %s as unset: AI-DLC with its default source', (_name, raw) => {
    expect(valueOf(raw)).toBeNull();
  });

  it('refuses a value that is not an object', () => {
    expect(issuesOf('aidlc')).toEqual([{ path: '', message: 'Must be an object or null.' }]);
    expect(issuesOf([{ id: 'aidlc' }])).toEqual([
      { path: '', message: 'Must be an object or null.' },
    ]);
  });
});

describe('normalizeNativeMethodology: the methodology', () => {
  it('is AI-DLC when the setting names none', () => {
    expect(DEFAULT_NATIVE_METHODOLOGY).toBe(AIDLC_METHODOLOGY);
    expect(valueOf({ settings: FORK })).toEqual({
      id: 'aidlc',
      settings: { ...FORK, plugins: [] },
    });
  });

  it.each([['other'], ['AIDLC'], [' aidlc'], [7], [{ name: 'aidlc' }], [['aidlc']]])(
    'refuses a methodology it does not know: %j',
    (id) => {
      expect(issuesOf({ id, settings: FORK })).toEqual([
        { path: 'id', message: 'Must be: aidlc.' },
      ]);
    },
  );

  it('does not judge the settings of a methodology it does not know', () => {
    expect(issuesOf({ id: 'other', settings: { repository: 'file:///etc' } })).toEqual([
      { path: 'id', message: 'Must be: aidlc.' },
    ]);
  });

  it('refuses a key it does not know, so a setting sent in the old flat form is not saved', () => {
    expect(issuesOf({ id: 'aidlc', repository: 'acme/aidlc-fork', provider: 'github' })).toEqual([
      { path: 'repository', message: 'Unknown key. Allowed: id, settings.' },
      { path: 'provider', message: 'Unknown key. Allowed: id, settings.' },
    ]);
  });
});

describe('normalizeNativeMethodology: the settings', () => {
  it('stores the settings as the rules of the AI-DLC source normalize them', () => {
    expect(
      valueOf({
        id: 'aidlc',
        settings: {
          repository: 'https://GitHub.com/acme/aidlc-fork/',
          ref: ' v2.11.5 ',
          plugins: [{ provider: 'github', repository: 'acme/plugin', ref: '' }],
        },
      }),
    ).toEqual({
      id: 'aidlc',
      settings: {
        repository: 'https://github.com/acme/aidlc-fork',
        ref: 'v2.11.5',
        plugins: [{ provider: 'github', repository: 'acme/plugin', ref: '' }],
      },
    });
  });

  it('names every issue of the settings by its path below `settings`', () => {
    expect(
      issuesOf({
        id: 'aidlc',
        settings: {
          repository: 'http://github.com/acme/fork',
          plugins: [{ repository: 'https://github.com/acme/plugin' }, { ref: 'v1' }],
        },
      }),
    ).toEqual([
      { path: 'settings.repository', message: 'Must be an https:// URL.' },
      { path: 'settings.plugins[1].repository', message: 'A plugin needs a repository.' },
    ]);
  });

  it('names the settings themselves when they are not an object', () => {
    expect(issuesOf({ id: 'aidlc', settings: 'acme/aidlc-fork' })).toEqual([
      { path: 'settings', message: 'Must be an object or null.' },
    ]);
  });

  it('never repeats a refused value in an issue', () => {
    const issues = issuesOf({
      settings: { repository: `https://someone:${SECRET}@github.com/acme/fork` },
    });
    expect(issues).toEqual([
      {
        path: 'settings.repository',
        message: 'Must not contain a user name, a password or a token.',
      },
    ]);
    expect(JSON.stringify(issues)).not.toContain(SECRET);
  });
});

describe('describeNativeMethodology', () => {
  it('reports AI-DLC with its default source for an unset setting', () => {
    expect(describeNativeMethodology(null)).toEqual({
      id: 'aidlc',
      settings: { repository: DEFAULT_AIDLC_REPOSITORY, ref: '', isDefault: true, plugins: [] },
    });
  });

  it('reports what the space set and marks it as not the default', () => {
    expect(describeNativeMethodology(valueOf({ id: 'aidlc', settings: FORK }))).toEqual({
      id: 'aidlc',
      settings: { ...FORK, isDefault: false, plugins: [] },
    });
  });
});

describe('parseStoredNativeMethodology', () => {
  it('returns what normalizeNativeMethodology stored', () => {
    const value = valueOf({
      id: 'aidlc',
      settings: {
        provider: 'gitlab',
        repository: 'gitlab:git.example.com/acme/fork',
        ref: 'main',
        plugins: [{ provider: 'github', repository: 'acme/plugin', ref: 'v1' }],
      },
    });
    expect(parseStoredNativeMethodology(JSON.stringify(value))).toEqual({ value, invalid: false });
  });

  it.each([
    ['nothing', undefined],
    ['an empty string', ''],
  ])('reads %s as unset', (_name, stored) => {
    expect(parseStoredNativeMethodology(stored)).toEqual({ value: null, invalid: false });
  });

  // A reader that acts on the setting can tell "the space set nothing" from
  // "the space set something the rules no longer take", and refuse the second.
  it.each([
    ['text that is not JSON', '{not json'],
    ['a methodology that is not known', JSON.stringify({ id: 'other', settings: FORK })],
    [
      'the flat form of an AI-DLC source, without the methodology around it',
      JSON.stringify({ ...FORK, plugins: [] }),
    ],
    [
      'settings that do not pass validation',
      JSON.stringify({ id: 'aidlc', settings: { repository: 'file:///etc' } }),
    ],
    [
      'a stored URL with a credential',
      JSON.stringify({
        id: 'aidlc',
        settings: { repository: `https://someone:${SECRET}@github.com/acme/fork` },
      }),
    ],
    [
      'a valid source with one plugin that does not pass',
      JSON.stringify({
        id: 'aidlc',
        settings: { ...FORK, plugins: [{ repository: 'http://github.com/acme/plugin' }] },
      }),
    ],
  ])('reports %s as invalid, without a value', (_name, stored) => {
    expect(parseStoredNativeMethodology(stored)).toEqual({ value: null, invalid: true });
  });

  // What a save answers with is what the next read reports: a value that
  // passes is stored in a form that passes again, unchanged.
  it.each([
    [{ repository: 'https://GitHub.com/acme/aidlc-fork/', ref: ' v2.11.5 ' }],
    [{ repository: 'https:github.com/acme/fork' }],
    [{ repository: 'https://bücher.example/acme/fork' }],
    [{ repository: `https://${'ü.'.repeat(40)}example/acme/fork` }],
    [{ repository: `https://github.com/acme/${'a'.repeat(470)}` }],
    [{ provider: 'gitlab', repository: ' gitlab:git.example.com/acme/fork ', ref: 'main' }],
    [{ ref: 'v2.11.3', plugins: [{ repository: 'https://example.com:8443/scm/~team/p.git/' }] }],
  ])('reads back every setting it accepts, unchanged: %j', (settings) => {
    const value = valueOf({ id: 'aidlc', settings });
    expect(parseStoredNativeMethodology(JSON.stringify(value))).toEqual({ value, invalid: false });
  });
});
