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
    expect(commonConversationLanguages()).toContainEqual({
      tag: 'pt-BR',
      label: 'Brazilian Portuguese — português (Brasil)',
    });
    expect(commonConversationLanguages()).toContainEqual({ tag: 'en', label: 'English' });
  });
});
