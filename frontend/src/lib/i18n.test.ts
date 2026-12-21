import { describe, expect, it } from 'vitest';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';
import { createUiI18n, readUiLanguage } from './i18n';

function messages(catalog: Record<string, Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(catalog).flatMap(([group, entries]) =>
      Object.entries(entries).map(([key, value]) => [`${group}.${key}`, value]),
    ),
  );
}

describe('display translations', () => {
  it('keeps the English and Japanese keys and interpolation tokens in sync', () => {
    const english = messages(en);
    const japanese = messages(ja);
    expect(Object.keys(japanese).toSorted()).toEqual(Object.keys(english).toSorted());
    for (const [key, value] of Object.entries(english)) {
      const placeholders = (text: string) => text.match(/\{\{\w+\}\}/g)?.toSorted() ?? [];
      expect(placeholders(japanese[key]), key).toEqual(placeholders(value));
    }
  });

  it('uses English when no valid preference is stored or a locale is unsupported', async () => {
    const key = 'aidlc.uiLanguage';
    const previous = window.localStorage.getItem(key);
    try {
      window.localStorage.removeItem(key);
      expect(readUiLanguage()).toBe('en');
      window.localStorage.setItem(key, 'unsupported');
      expect(readUiLanguage()).toBe('en');
      const instance = createUiI18n(readUiLanguage());
      await instance.changeLanguage('unsupported');
      expect(instance.t('gate.approve')).toBe('Approve');
    } finally {
      if (previous === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, previous);
    }
  });

  it('uses English plurals and Japanese counters for work and elapsed time', () => {
    const english = createUiI18n('en');
    const japanese = createUiI18n('ja');
    expect(english.t('counts.question', { count: 1 })).toBe('1 question');
    expect(english.t('counts.question', { count: 2 })).toBe('2 questions');
    expect(japanese.t('counts.question', { count: 2 })).toBe('質問 2 件');
    expect(japanese.t('counts.month', { count: 3 })).toBe('3か月');
  });

  it('renders interpolated workflow stage names as literal text', () => {
    const english = createUiI18n('en');
    const japanese = createUiI18n('ja');
    const stage = 'Build & Test <draft> $t(gate.approve)';
    expect(english.t('gate.approveContinueTo', { stage })).toBe(`Approve — continue to ${stage}`);
    expect(japanese.t('gate.approveContinueTo', { stage })).toBe(`承認して ${stage} に進む`);
  });
});
