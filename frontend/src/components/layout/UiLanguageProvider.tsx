import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { persistUiLanguage, readUiLanguage, translator, UiLanguageContext } from '@/lib/uiLanguage';

export function UiLanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState(readUiLanguage);
  const context = useMemo(() => ({ language, setLanguage, t: translator(language) }), [language]);

  useEffect(() => {
    document.documentElement.lang = language;
    persistUiLanguage(language);
  }, [language]);

  return <UiLanguageContext.Provider value={context}>{children}</UiLanguageContext.Provider>;
}
