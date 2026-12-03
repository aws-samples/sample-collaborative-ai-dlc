import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commonConversationLanguages,
  conversationLanguageLabel,
  resolveConversationLanguage,
} from './conversationLanguage';

describe('resolveConversationLanguage', () => {
  it('resolves a language the backend accepts', () => {
    expect(resolveConversationLanguage('ko')).toMatchObject({
      value: { tag: 'ko', englishName: 'Korean' },
    });
  });

  it.each(['zxx', 'mul', 'mul-Latn', 'und'])(
    'rejects %s like the backend, which names no language for prose',
    (tag) => {
      expect(resolveConversationLanguage(tag)).toHaveProperty('error');
    },
  );
});

describe('commonConversationLanguages', () => {
  it('offers only tags the backend rules accept, each once, sorted by name', () => {
    const languages = commonConversationLanguages();
    expect(languages.length).toBeGreaterThan(20);
    for (const { tag } of languages) {
      expect(resolveConversationLanguage(tag)).toMatchObject({ value: { tag } });
    }
    expect(new Set(languages.map((l) => l.tag)).size).toBe(languages.length);
    const labels = languages.map((l) => l.label);
    expect(labels).toEqual(labels.toSorted((a, b) => a.localeCompare(b, 'en')));
  });

  it('names each language in English and in itself', () => {
    expect(commonConversationLanguages()).toContainEqual({ tag: 'en', label: 'English' });
    expect(commonConversationLanguages()).toContainEqual({ tag: 'ko', label: 'Korean — 한국어' });
  });

  it('keeps the variants of a language together and names the variant in both parts', () => {
    const languages = commonConversationLanguages();
    const labelOf = (tag: string) => languages.find((l) => l.tag === tag)?.label;
    expect(labelOf('pt-BR')).toBe('Portuguese (Brazil) — português (Brasil)');
    expect(labelOf('pt-PT')).toBe('Portuguese (Portugal) — português (Portugal)');
    expect(labelOf('es')).toBe('Spanish — español');
    expect(labelOf('es-419')).toMatch(/^Spanish \(Latin America\) — español \(/);
    expect(labelOf('zh-Hans')).toMatch(/^Chinese \(Simplified\) — /);
    expect(labelOf('zh-Hant')).toMatch(/^Chinese \(Traditional\) — /);
    const labels = languages.map((l) => l.label);
    const index = (tag: string) => labels.indexOf(labelOf(tag)!);
    expect(Math.abs(index('pt-BR') - index('pt-PT'))).toBe(1);
    expect(
      labels.some((l) => /^(Brazilian|European|Latin American|Simplified|Traditional)/.test(l)),
    ).toBe(false);
  });
});

describe('conversationLanguageLabel', () => {
  it('reads a saved value the same way the picker names it', () => {
    expect(
      conversationLanguageLabel({
        tag: 'pt-BR',
        englishName: 'Brazilian Portuguese',
        nativeName: 'português (Brasil)',
      }),
    ).toBe('Portuguese (Brazil) — português (Brasil)');
    expect(
      conversationLanguageLabel({ tag: 'ca', englishName: 'Catalan', nativeName: 'català' }),
    ).toBe('Catalan — català');
    expect(
      conversationLanguageLabel({ tag: 'en', englishName: 'English', nativeName: 'English' }),
    ).toBe('English');
  });

  it('is null for no value', () => {
    expect(conversationLanguageLabel(null)).toBeNull();
    expect(conversationLanguageLabel(undefined)).toBeNull();
  });
});

describe('without Intl.DisplayNames languageDisplay support', () => {
  const Real = Intl.DisplayNames;
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    // An older runtime ignores the option and names variants by dialect.
    vi.spyOn(Intl, 'DisplayNames').mockImplementation(function (
      locales?: string | string[],
      options?: Intl.DisplayNamesOptions,
    ) {
      const { languageDisplay: _ignored, ...rest } = options ?? ({} as Intl.DisplayNamesOptions);
      return new Real(locales, rest as Intl.DisplayNamesOptions);
    } as unknown as typeof Intl.DisplayNames);
  });

  it('still groups the variants under the language and never throws', () => {
    const labels = commonConversationLanguages().map((l) => l.label);
    expect(labels.filter((l) => l.startsWith('Portuguese — '))).toHaveLength(2);
    expect(labels.filter((l) => l.startsWith('Spanish'))).toHaveLength(2);
    expect(labels.filter((l) => l.startsWith('Chinese — '))).toHaveLength(2);
  });

  it('still tells the Portuguese variants apart', () => {
    const languages = commonConversationLanguages();
    const labelOf = (tag: string) => languages.find((l) => l.tag === tag)?.label;
    expect(labelOf('pt-BR')).toBe('Portuguese — português (Brasil)');
    expect(labelOf('pt-PT')).toBe('Portuguese — português europeu');
  });
});
