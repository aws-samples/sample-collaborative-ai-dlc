import { createContext, useContext } from 'react';
import { japaneseUiMessages } from './uiLanguageJa';

export type UiLanguage = 'en' | 'ja';
type UiMessage = keyof typeof japaneseUiMessages;
const STORAGE_KEY = 'aidlc.uiLanguage';

export function isUiLanguage(value: string): value is UiLanguage {
  return value === 'en' || value === 'ja';
}

export function readUiLanguage(): UiLanguage {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value && isUiLanguage(value) ? value : 'en';
  } catch {
    return 'en';
  }
}

export function persistUiLanguage(language: UiLanguage): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, language);
  } catch {
    // Some browsers disable storage; the current page can still switch languages.
  }
}

// Replace placeholders in a single pass. The inserted value is not interpreted as a message.
export function translator(language: UiLanguage) {
  return (message: UiMessage, values?: Readonly<Record<string, string>>): string => {
    const text = language === 'ja' ? japaneseUiMessages[message] : message;
    return values
      ? text.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (token, name: string) => values[name] ?? token)
      : text;
  };
}

export const UiLanguageContext = createContext<{
  language: UiLanguage;
  setLanguage: (language: UiLanguage) => void;
  t: ReturnType<typeof translator>;
}>({
  language: 'en',
  setLanguage: () => {},
  t: translator('en'),
});

export function useUiLanguage() {
  return useContext(UiLanguageContext);
}
