import { describe, expect, it } from 'vitest';
import { commonConversationLanguages, resolveConversationLanguage } from './conversationLanguage';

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

  it('keeps the variants of a language together, with the variant in the native name', () => {
    const languages = commonConversationLanguages();
    const labelOf = (tag: string) => languages.find((l) => l.tag === tag)?.label;
    expect(labelOf('pt-BR')).toBe('Portuguese — português (Brasil)');
    expect(labelOf('pt-PT')).toBe('Portuguese — português (Portugal)');
    expect(labelOf('es')).toBe('Spanish — español');
    expect(labelOf('es-419')).toMatch(/^Spanish — español \(/);
    expect(labelOf('zh-Hans')).toMatch(/^Chinese — /);
    expect(labelOf('zh-Hant')).toMatch(/^Chinese — /);
    const labels = languages.map((l) => l.label);
    const index = (tag: string) => labels.indexOf(labelOf(tag)!);
    expect(Math.abs(index('pt-BR') - index('pt-PT'))).toBe(1);
    expect(
      labels.some((l) => /^(Brazilian|European|Latin American|Simplified|Traditional)/.test(l)),
    ).toBe(false);
  });
});
