import { createInstance, type i18n } from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '@/locales/en.json';
import ja from '@/locales/ja.json';

const DEFAULT_LANGUAGE = 'en';
const STORAGE_KEY = 'aidlc.uiLanguage';
const NAMESPACE = 'translation';

type MessageCatalog = {
  [Group in keyof typeof en]?: Partial<Record<keyof (typeof en)[Group], string>>;
};

const catalogs = { en, ja } satisfies Record<string, MessageCatalog>;
export type UiLanguage = keyof typeof catalogs;

export function isUiLanguage(value: string): value is UiLanguage {
  return Object.hasOwn(catalogs, value);
}

// Keep language names in their own language so the control is always usable.
export const uiLanguageLabels = {
  en: 'English',
  ja: '日本語',
} satisfies Record<UiLanguage, string>;

export function readUiLanguage(): UiLanguage {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value && isUiLanguage(value) ? value : DEFAULT_LANGUAGE;
  } catch {
    return DEFAULT_LANGUAGE;
  }
}

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: typeof NAMESPACE;
    resources: { translation: typeof en };
    strictKeyChecks: true;
  }
}

const resources = Object.fromEntries(
  Object.entries(catalogs).map(([locale, catalog]) => [locale, { [NAMESPACE]: catalog }]),
);

export function createUiI18n(language: UiLanguage, instance = createInstance()): i18n {
  // Bundled catalogs initialize synchronously without a network request.
  void instance.init({
    resources,
    lng: language,
    supportedLngs: Object.keys(catalogs),
    fallbackLng: DEFAULT_LANGUAGE,
    defaultNS: NAMESPACE,
    initAsync: false,
    // React escapes these values when rendering text and attributes.
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  return instance;
}

export function syncUiLanguage(instance: i18n): () => void {
  const update = (language: string) => {
    if (!isUiLanguage(language)) return;
    document.documentElement.lang = language;
    try {
      window.localStorage.setItem(STORAGE_KEY, language);
    } catch {
      // Blocked storage does not prevent switching in the current page.
    }
  };
  update(instance.resolvedLanguage ?? DEFAULT_LANGUAGE);
  instance.on('languageChanged', update);
  return () => instance.off('languageChanged', update);
}

export const uiI18n = createUiI18n(readUiLanguage(), createInstance().use(initReactI18next));
